import { freeze } from './diagnostics.js';
import { CatalogLoadError } from './loading-errors.js';
import { normalizeFallbackLocales } from './locale-chain.js';
import { acceptOutcome, canonicalLocale, keyId, manifestMembership, readManifest, scopeKeys } from './loading-registry.js';
import { createBaseSchema, validateTranslation } from './schema.js';
import { decodeCatalog, encodeCatalog } from './catalog-codec.js';
import { readPseudoLocale } from './pseudo-locale.js';
import type { CompactCatalog } from './catalog-codec.js';
import type { CatalogManifest, CatalogOutcome } from './loading-types.js';
import type { CatalogSchema, PseudoLocaleOptions } from './types.js';

/** Versioned wire data from the same trusted parser/build as CatalogSource. No functions or Maps. */
export interface BootSnapshot extends PseudoLocaleOptions {
  readonly format: 'saylo-boot-v1';
  readonly manifest: CatalogManifest;
  readonly locale: string;
  readonly timeZone: string;
  readonly stateRevision: number;
  readonly loadedNamespaces: readonly string[];
  /** Explicit parent chain configured by the instance; absent in older boot payloads. */
  readonly fallbackLocales?: readonly string[];
  readonly baseSchemas: readonly CatalogSchema[];
  /** Every loaded base+target pair, including explicit versioned missing outcomes. */
  readonly catalogOutcomes: readonly CatalogOutcome[];
}

export type BootSnapshotInput = Omit<BootSnapshot, 'format' | 'baseSchemas'>;

// Only canonical, fully validated snapshots built here may skip validation.
// External frozen objects and decoded JSON must still pass every check.
const acceptedSnapshots = new WeakSet<BootSnapshot>();

export function createBootSnapshot(input: BootSnapshotInput): BootSnapshot {
  let pseudoLocale;
  try { pseudoLocale = readPseudoLocale(input.pseudoLocale); }
  catch (cause) { throw new CatalogLoadError('INVALID_BOOT', 'Invalid boot pseudo locale mode.', { cause }); }
  const manifest = readManifest(input.manifest);
  const locale = canonicalLocale(input.locale);
  if (locale !== input.locale || !manifestMembership(manifest).locales.has(locale) ||
      !Number.isSafeInteger(input.stateRevision) || input.stateRevision < 0 ||
      !Array.isArray(input.loadedNamespaces) || !Array.isArray(input.catalogOutcomes))
    throw new CatalogLoadError('INVALID_BOOT', 'Invalid boot locale, revision or loaded scope.');
  const timeZone = new Intl.DateTimeFormat('en', { timeZone: input.timeZone }).resolvedOptions().timeZone;
  if (typeof input.timeZone !== 'string' || timeZone !== input.timeZone)
    throw new CatalogLoadError('INVALID_BOOT', 'Boot timeZone must be explicit and resolved.');
  const namespaces = [...input.loadedNamespaces].sort();
  if (new Set(namespaces).size !== namespaces.length || namespaces.some(n => !manifestMembership(manifest).namespaces.has(n)))
    throw new CatalogLoadError('INVALID_BOOT', 'Boot namespaces must be unique and available.');
  const fallbackLocales = normalizeFallbackLocales(input.fallbackLocales);
  const unavailableFallback = fallbackLocales.find(value => !manifestMembership(manifest).locales.has(value));
  if (unavailableFallback) throw new CatalogLoadError('INVALID_BOOT', 'Boot fallback locales must be available.');
  const keys = scopeKeys(manifest, locale, namespaces, fallbackLocales);
  const keyIndex = new Map(keys.map(key => [keyId(key), key]));
  const supplied = new Map<string, CatalogOutcome>();
  for (const outcome of input.catalogOutcomes) {
    const key = outcome?.key && keyIndex.get(keyId(outcome.key));
    if (!key || supplied.has(keyId(key))) throw new CatalogLoadError('INVALID_BOOT', 'Unexpected or duplicate boot pair.');
    supplied.set(keyId(key), acceptOutcome(manifest, key, outcome));
  }
  if (supplied.size !== keys.length) throw new CatalogLoadError('INVALID_BOOT', 'Boot must explicitly include every base and target outcome.');
  const outcomes = keys.map(k => supplied.get(keyId(k))!);
  const baseSchemas = new Map<string, CatalogSchema>();
  for (const outcome of outcomes) {
    if (outcome.status === 'present' && outcome.key.locale === manifest.baseLocale)
      baseSchemas.set(outcome.key.namespace, createBaseSchema(outcome.catalog));
  }
  // The validated scope contains a present base for each loaded namespace.
  for (const outcome of outcomes) {
    if (outcome.status === 'present' && outcome.key.locale !== manifest.baseLocale)
      validateTranslation(baseSchemas.get(outcome.key.namespace)!, outcome.catalog);
  }
  const snapshot: BootSnapshot = freeze({ format: 'saylo-boot-v1', manifest, locale, timeZone, stateRevision: input.stateRevision,
    loadedNamespaces: namespaces, fallbackLocales, baseSchemas: [...baseSchemas.values()], catalogOutcomes: outcomes,
    ...(pseudoLocale ? { pseudoLocale } : {}) });
  acceptedSnapshots.add(snapshot);
  return snapshot;
}

/** HTML-safe JSON text for a script[type=application/json]; does not emit a script element. */
export function serializeBootSnapshot(snapshot: BootSnapshot, options: { readonly compact?: boolean } = {}): string {
  if (options.compact !== undefined && typeof options.compact !== 'boolean') throw new TypeError('compact must be a boolean.');
  const accepted = validateBootSnapshot(snapshot);
  const { baseSchemas, catalogOutcomes, ...metadata } = accepted;
  const wire = options.compact ? { ...metadata, format: 'saylo-boot-v2', catalogOutcomes: catalogOutcomes.map(outcome =>
    outcome.status === 'present' ? { ...outcome, catalog: encodeCatalog(outcome.catalog) } : outcome) } : accepted;
  return JSON.stringify(wire).replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function decodeBootSnapshot(json: string): BootSnapshot {
  let input: unknown;
  try { input = JSON.parse(json); }
  catch (cause) { throw invalidBootPayload(cause); }
  return decodeBootPayload(input);
}

function invalidBootPayload(cause: unknown) {
  return new CatalogLoadError('INVALID_BOOT', 'Unable to decode Saylo boot snapshot.', { cause });
}

export function decodeBootPayload(value: unknown): BootSnapshot {
  try {
    const input = value as BootSnapshot | (BootSnapshotInput & { readonly format: 'saylo-boot-v2' });
    if (input?.format !== 'saylo-boot-v2') return validateBootSnapshot(input);
    if (!Array.isArray(input.catalogOutcomes) || Object.hasOwn(input, 'baseSchemas')) throw new Error('Invalid compact boot structure.');
    return createBootSnapshot({ ...input, catalogOutcomes: input.catalogOutcomes.map((outcome: CatalogOutcome) =>
      outcome?.status === 'present' ? { ...outcome, catalog: decodeCatalog(outcome.catalog as unknown as CompactCatalog) } : outcome) });
  }
  catch (cause) { throw invalidBootPayload(cause); }
}

export function validateBootSnapshot(input: BootSnapshot): BootSnapshot {
  if (acceptedSnapshots.has(input)) return input;
  if (!input || input.format !== 'saylo-boot-v1' || !Array.isArray(input.baseSchemas))
    throw new CatalogLoadError('INVALID_BOOT', 'Unsupported or malformed Saylo boot snapshot.');
  const accepted = createBootSnapshot(input);
  const schemas = new Map(input.baseSchemas.map(schema => [schema?.namespace, schema]));
  // Compare canonical schemas, including actual keys and accepted argument types, rather than just a supplied stamp.
  if (input.baseSchemas.length !== accepted.baseSchemas.length || accepted.baseSchemas.some(schema => {
    const supplied = schemas.get(schema.namespace);
    return !supplied || supplied.baseLocale !== schema.baseLocale || supplied.fingerprint !== schema.fingerprint ||
      JSON.stringify(supplied.keys) !== JSON.stringify(schema.keys) ||
      JSON.stringify(supplied.richTextTags) !== JSON.stringify(schema.richTextTags);
  })) throw new CatalogLoadError('INVALID_BOOT', 'Boot base schemas do not match their catalogs.');
  return accepted;
}
