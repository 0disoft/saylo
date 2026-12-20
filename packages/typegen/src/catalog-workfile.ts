import { planCatalogSync } from './catalog-sync.js';
import type { CatalogSyncChange, CatalogSyncPlan } from './catalog-sync.js';
import { createCatalogWorkIndex } from './catalog-work-index.js';
import type { CatalogWorkIndex } from './catalog-work-index.js';
import type { CatalogInspection } from './catalog-files.js';
import type { CatalogCheckReport } from './catalog-audit.js';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createTranslationWorkContext, isTranslationWorkContext } from './catalog-work-context.js';
import type { TranslationWorkContext } from './catalog-work-context.js';
import type { TranslationMetadata } from './translation-metadata.js';
import { isWorkIdentity, workIdentity } from './catalog-work-selection.js';
import type { TranslationWorkIdentity } from './catalog-work-selection.js';
import { identityDigest } from './message-registry.js';
import { mapFileTasks } from './file-tasks.js';
import type { XliffProfile } from './catalog-xliff.js';

export interface TranslationWorkEntry extends TranslationWorkIdentity {
  readonly messageId?: string;
  readonly reason: 'add' | 'review';
  readonly source: string;
  readonly sourceHash: string;
  readonly originalTranslation: string | null;
  readonly translation: string | null;
  /** Present only in v2. Never used as an authoritative contract. */
  readonly context?: TranslationWorkContext;
}
export interface TranslationWorkfile {
  readonly format: 'saylo-translation-work/v1' | 'saylo-translation-work/v2' | 'saylo-translation-work/v3' | 'saylo-translation-work/v4';
  readonly projectId?: string;
  readonly baseLocale: string;
  readonly entries: readonly TranslationWorkEntry[];
}

export interface NamedTranslationWorkfile {
  readonly file: string;
  readonly work: TranslationWorkfile;
}
export interface TranslationWorkOptions {
  readonly withContext?: boolean;
  readonly metadata?: TranslationMetadata;
  readonly withMetadata?: boolean;
  readonly selection?: ReadonlySet<string>;
}

/** A separate translator document; null is a pending task, never a runtime catalog value. */
export function createTranslationWorkfile(input: CatalogInspection, report: CatalogCheckReport, options: TranslationWorkOptions = {}): TranslationWorkfile {
  const index = createCatalogWorkIndex(input.files, report.baseLocale);
  return renderTranslationWorkfile(planCatalogSync(input, report, index), index, options);
}

export function renderTranslationWorkEntry(change: Pick<CatalogSyncChange, 'locale' | 'namespace' | 'id' | 'baseSource' | 'action' | 'translation'>,
  sourceHash: string, context?: TranslationWorkContext): TranslationWorkEntry {
  return { locale: change.locale, namespace: change.namespace, id: change.id, reason: change.action as 'add' | 'review',
    source: change.baseSource!, sourceHash, originalTranslation: change.translation, translation: change.translation,
    ...(context ? { context } : {}) };
}

export function renderTranslationWorkfile(plan: CatalogSyncPlan, index: CatalogWorkIndex,
  options: TranslationWorkOptions = {}): TranslationWorkfile {
  if (plan.blocked) throw new Error('Invalid catalogs block translation export. Run saylo check.');
  const hashes = index.sourceHashes();
  const withMetadata = options.metadata !== undefined || options.withMetadata === true;
  for (const key of Object.keys(options.metadata?.messages ?? {}))
    if (!Object.hasOwn(hashes, key)) throw new RangeError(`Unknown source key in translation metadata: ${key}`);
  const bases = options.withContext || withMetadata ? index.bases : undefined;
  return { format: withMetadata ? 'saylo-translation-work/v3' : options.withContext ? 'saylo-translation-work/v2' : 'saylo-translation-work/v1', baseLocale: plan.report.baseLocale,
    entries: plan.changes.filter(change => change.action !== 'retain' &&
      (options.selection === undefined || options.selection.has(workIdentity(change)))).map(change =>
      renderTranslationWorkEntry(change, hashes[`${change.namespace}:${change.id}`]!,
        bases ? createTranslationWorkContext(bases.get(change.namespace)!.messages[change.id]!,
          withMetadata ? options.metadata?.messages[`${change.namespace}:${change.id}`] ?? null : undefined) : undefined)) };
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactFields = (value: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
/** Paths never come from this document. Namespace/locale identities are validated before planning. */
export function parseTranslationWorkfile(source: string, baseLocale: string): TranslationWorkfile {
  const value: unknown = JSON.parse(source.replace(/^\uFEFF/, ''));
  const managed = record(value) && value.format === 'saylo-translation-work/v4';
  if (!record(value) || !exactFields(value, ['format', 'baseLocale', 'entries', ...(managed ? ['projectId'] : [])]) ||
      typeof value.format !== 'string' || (!managed && !['saylo-translation-work/v1', 'saylo-translation-work/v2', 'saylo-translation-work/v3'].includes(value.format)) ||
      (managed && (typeof value.projectId !== 'string' || !identityDigest.test(value.projectId))) ||
      value.baseLocale !== baseLocale || !Array.isArray(value.entries))
    throw new TypeError('Invalid translation workfile format or base locale.');
  const withContext = value.format === 'saylo-translation-work/v2' || value.format === 'saylo-translation-work/v3';
  const fields = ['locale', 'namespace', 'id', 'reason', 'source', 'sourceHash', 'originalTranslation', 'translation',
    ...(managed ? ['messageId'] : [])];
  const identities = new Set<string>();
  const managedIdentities = new Set<string>();
  for (const entry of value.entries) {
    if (!record(entry)) throw new TypeError('Invalid translation workfile entry.');
    const context = withContext || (managed && Object.hasOwn(entry, 'context'));
    if (!exactFields(entry, [...fields, ...(context ? ['context'] : [])]) || (context && !isTranslationWorkContext(entry.context)) ||
        (managed && (typeof entry.messageId !== 'string' || !identityDigest.test(entry.messageId))) ||
        (value.format === 'saylo-translation-work/v3' && !Object.hasOwn(entry.context as object, 'metadata')) ||
        (value.format === 'saylo-translation-work/v2' && Object.hasOwn(entry.context as object, 'metadata')) ||
        !isWorkIdentity(entry, baseLocale) || (entry.reason !== 'add' && entry.reason !== 'review') ||
        typeof entry.source !== 'string' || typeof entry.sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sourceHash) ||
        !(entry.originalTranslation === null || typeof entry.originalTranslation === 'string') ||
        !(entry.translation === null || typeof entry.translation === 'string')) throw new TypeError('Invalid translation workfile entry.');
    const identity = workIdentity(entry);
    if (identities.has(identity)) throw new TypeError(`Duplicate translation workfile entry: ${identity}`);
    identities.add(identity);
    if (managed) {
      const key = JSON.stringify([entry.locale, entry.messageId]);
      if (managedIdentities.has(key)) throw new TypeError('Duplicate managed workfile entry.');
      managedIdentities.add(key);
    }
  }
  return value as unknown as TranslationWorkfile;
}

async function loadTranslationWorkfile(filename: string, baseLocale: string, xliffCheckpoint: string | undefined,
  read: (file: string) => Promise<Uint8Array>, xliffProfile?: XliffProfile): Promise<TranslationWorkfile> {
  try {
    if (xliffProfile !== undefined && xliffCheckpoint === undefined)
      throw new Error('An XLIFF profile requires a separate checkpoint.');
    if (/\.(?:xlf|xliff)$/i.test(filename)) {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const source = decoder.decode(await read(filename));
      const xliff = await import('./catalog-xliff.js');
      return xliffCheckpoint === undefined ? xliff.parseTranslationXliff(source, baseLocale)
        : xliff.parseTranslationXliffExchange(source, decoder.decode(await read(xliffCheckpoint)), baseLocale, xliffProfile);
    }
    if (xliffCheckpoint !== undefined) throw new Error('A separate XLIFF checkpoint requires an .xlf or .xliff input.');
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await read(filename));
    return filename.endsWith('.po') ? (await import('./catalog-po.js')).parseTranslationPo(source, baseLocale)
      : parseTranslationWorkfile(source, baseLocale);
  }
  catch (cause) { throw new Error(`Unable to read translation workfile: ${filename}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }); }
}

export function readTranslationWorkfile(filename: string, baseLocale: string, xliffCheckpoint?: string,
  xliffProfile?: XliffProfile, snapshot?: ReadonlyMap<string, Uint8Array>): Promise<TranslationWorkfile> {
  return loadTranslationWorkfile(filename, baseLocale, xliffCheckpoint, async file => snapshot?.get(file) ?? readFile(file), xliffProfile);
}

export async function readTranslationWorkfileWithFingerprint(file: string, baseLocale: string, xliffCheckpoint?: string, signal?: AbortSignal,
  xliffProfile?: XliffProfile, snapshot?: ReadonlyMap<string, Uint8Array>) {
  const hash = createHash('sha256');
  const inputDigests: { file: string; sha256: string }[] = [];
  const work = await loadTranslationWorkfile(file, baseLocale, xliffCheckpoint, async filename => {
    const bytes = snapshot?.get(filename) ?? await readFile(filename, { signal });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    inputDigests.push({ file: filename, sha256 });
    hash.update(JSON.stringify([filename, sha256])).update('\n');
    return bytes;
  }, xliffProfile);
  return { file, work, fingerprint: hash.digest('hex'), inputDigests };
}

export function readTranslationWorkfiles(files: readonly string[], baseLocale: string, signal?: AbortSignal):
  Promise<readonly NamedTranslationWorkfile[]> {
  return mapFileTasks(files, async file => ({ file, work: await readTranslationWorkfile(file, baseLocale) }),
    signal ? { signal } : {});
}
