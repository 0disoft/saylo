import { CatalogError, isDeepFrozen } from './diagnostics.js';
import { nextRevision } from './loading-runtime.js';
import { fallbackLocaleChain, normalizeFallbackLocales } from './locale-chain.js';
import { createTextFormatter } from './formatters.js';
import { createBaseSchema, validateTranslation } from './schema.js';
import { createBoundTranslator } from './translator.js';
import { captureErrorPolicy } from './translation-policy.js';
import { catalogSignature, sameLoadedSignature } from './snapshot-signature.js';
import { createSnapshotPublisher } from './snapshot-publisher.js';
import { readPseudoLocale } from './pseudo-locale.js';
import { createDevSchemaRecovery } from './dev-schema-recovery.js';
import type { PseudoLocaleMode } from './pseudo-locale.js';
import type { ParsedCatalog, Schema, Store, StoreOptions, StoreSnapshot, Translate, TranslateParts } from './types.js';

interface Registry {
  readonly catalogs: readonly ParsedCatalog[];
  readonly locales: readonly string[];
  readonly namespaces: readonly string[];
  readonly immutable: boolean;
}

function canonicalLocale(locale: string): string {
  const canonical = Intl.getCanonicalLocales(locale)[0];
  if (!canonical) throw new RangeError('Locale must not be empty.');
  return canonical;
}

function resolveTimeZone(timeZone: string | undefined): string {
  return new Intl.DateTimeFormat('en', { timeZone: timeZone ?? 'UTC' }).resolvedOptions().timeZone;
}

function initialLocale(locale: string, registry: Registry): string {
  const canonical = canonicalLocale(locale);
  if (!registry.locales.includes(canonical)) throw new RangeError('Initial locale is outside the eager registry.');
  return canonical;
}

function validateRegistry(catalogs: readonly ParsedCatalog[], baseLocale: string): Registry {
  const bases = catalogs.filter(c => c.locale === baseLocale);
  if (!bases.length) throw new RangeError('The eager registry must retain at least one base catalog.');
  const schemas = new Map(bases.map(c => [c.namespace, createBaseSchema(c)]));
  const seen = new Set<string>();
  for (const catalog of catalogs) {
    const key = JSON.stringify([catalog.locale, catalog.namespace]);
    const context = { sourceName: catalog.sourceName, locale: catalog.locale, namespace: catalog.namespace };
    if (seen.has(key)) throw new CatalogError([{ ...context, code: 'DUPLICATE_CATALOG', message: 'Duplicate locale and namespace in eager registry.' }]);
    seen.add(key);
    const schema = schemas.get(catalog.namespace);
    if (!schema) throw new CatalogError([{ ...context, code: 'NAMESPACE_MISMATCH', message: 'Every translation namespace needs a base catalog.' }]);
    if (catalog.locale !== baseLocale) validateTranslation(schema, catalog);
  }
  return {
    catalogs: Object.freeze([...catalogs]),
    locales: Object.freeze([...new Set(catalogs.map(c => c.locale))].sort()),
    namespaces: Object.freeze([...schemas.keys()].sort()),
    immutable: catalogs.every(isDeepFrozen),
  };
}

function visibleSignature(registry: Registry, baseLocale: string, locale: string,
  fallbackLocales: readonly string[], pseudoLocale?: PseudoLocaleMode) {
  const locales = new Set(fallbackLocaleChain(locale, fallbackLocales, baseLocale));
  const catalogs = registry.catalogs.filter(c => locales.has(c.locale));
  catalogs.sort((a, b) => JSON.stringify([a.locale, a.namespace]).localeCompare(JSON.stringify([b.locale, b.namespace])));
  const scope = JSON.stringify([locale, registry.locales, registry.namespaces, ...(pseudoLocale ? [pseudoLocale] : [])]);
  return { scope, catalogs: catalogs.map(catalogSignature) };
}

/** Validate an eager catalog input without constructing a translator or store. */
export function validateStoreCatalogs(options: Pick<StoreOptions, 'baseLocale' | 'locale' | 'catalogs' | 'timeZone'>): void {
  const baseLocale = canonicalLocale(options.baseLocale);
  resolveTimeZone(options.timeZone);
  const registry = validateRegistry(options.catalogs, baseLocale);
  initialLocale(options.locale, registry);
}

/** Atomic eager snapshots. Transport, lazy loading and quarantine are later stages. */
export function createStore<S extends Schema = Schema>(options: StoreOptions): Store<S> {
  let pseudoLocale = readPseudoLocale(options.pseudoLocale);
  const baseLocale = canonicalLocale(options.baseLocale);
  const timeZone = resolveTimeZone(options.timeZone);
  const formatter = createTextFormatter(timeZone);
  const policy = captureErrorPolicy(options);
  const recovery = createDevSchemaRecovery(options.devSchemaRecovery);
  const fallbackLocales = normalizeFallbackLocales(options.fallbackLocales);
  let registry = validateRegistry(options.catalogs, baseLocale);
  let locale = initialLocale(options.locale, registry);
  function assertFallbackLocales(next: Registry) {
    const unavailable = fallbackLocales.find(locale => !next.locales.includes(locale));
    if (unavailable) throw new RangeError(`Fallback locale is outside the eager registry: ${unavailable}`);
  }
  assertFallbackLocales(registry);
  let signature = visibleSignature(registry, baseLocale, locale, fallbackLocales, pseudoLocale);
  function snapshot(registry: Registry, locale: string, stateRevision: number, mode?: PseudoLocaleMode): StoreSnapshot<S> {
    const recoveryScope = recovery?.bind(locale, baseLocale, timeZone);
    const chain = fallbackLocaleChain(locale, fallbackLocales, baseLocale);
    const translator = createBoundTranslator<S>({ locale, timeZone,
      baseCatalogs: registry.catalogs.filter(c => c.locale === baseLocale),
      translations: registry.catalogs.filter(c => c.locale !== baseLocale && chain.includes(c.locale)),
      fallbackLocales,
      ...(mode ? { pseudoLocale: mode } : {}),
      ...(policy ?? {}),
    }, formatter, recoveryScope);
    if (recoveryScope) recovery!.track(translator.t, recoveryScope.scope);
    return Object.freeze({ ...translator, stateRevision,
      availableLocales: registry.locales, availableNamespaces: registry.namespaces, loadedNamespaces: registry.namespaces });
  }
  let planned = snapshot(registry, locale, 0, pseudoLocale);
  recovery?.activate(planned.t);
  const snapshots = createSnapshotPublisher(planned, current => recovery?.activate(current.t),
    'Subscriber failures after store commit; committed snapshots are retained.');
  let disposed = false;
  const disposers = new Set<{ callback: () => void }>();
  function assertActive() { if (disposed) throw new Error('Store is disposed.'); }
  function publish(nextRegistry: Registry, nextLocale: string, nextPseudoLocale: PseudoLocaleMode | undefined) {
    const nextSignature = visibleSignature(nextRegistry, baseLocale, nextLocale, fallbackLocales, nextPseudoLocale);
    const next = sameLoadedSignature(signature, nextSignature) ? planned
      : snapshot(nextRegistry, nextLocale, nextRevision(planned.stateRevision), nextPseudoLocale);
    registry = nextRegistry;
    locale = nextLocale;
    pseudoLocale = nextPseudoLocale;
    signature = nextSignature;
    planned = next;
    const error = snapshots.publish(next);
    if (error) throw error;
  }
  return Object.freeze({
    t: ((key: string, args?: Record<string, unknown>) => (snapshots.getSnapshot().t as Translate<Schema>)(key, args)) as Translate<S>,
    tParts: ((key: string, args?: Record<string, unknown>) => (snapshots.getSnapshot().tParts as TranslateParts<Schema>)(key, args)) as TranslateParts<S>,
    getSnapshot: snapshots.getSnapshot,
    subscribe: (callback: (snapshot: StoreSnapshot<S>) => void) => {
      assertActive();
      return snapshots.subscribe(callback);
    },
    onDispose: (callback: () => void) => {
      assertActive();
      const listener = { callback };
      disposers.add(listener);
      return () => { disposers.delete(listener); };
    },
    replaceCatalogs: (catalogs: readonly ParsedCatalog[]) => {
      assertActive();
      const nextRegistry = validateRegistry(catalogs, baseLocale);
      assertFallbackLocales(nextRegistry);
      publish(nextRegistry, nextRegistry.locales.includes(locale) ? locale : baseLocale, pseudoLocale);
    },
    setLocale: (nextLocale: string) => {
      assertActive();
      const canonical = canonicalLocale(nextLocale);
      if (!registry.locales.includes(canonical)) throw new RangeError('Locale is outside the eager registry.');
      // locale includes queued reentrant selections. Only proven immutable
      // catalogs make an unchanged selection safe without a content scan.
      if (registry.immutable && canonical === locale) return;
      publish(registry, canonical, pseudoLocale);
    },
    setPseudoLocale: (mode?: PseudoLocaleMode) => {
      assertActive();
      const next = readPseudoLocale(mode);
      if (next === pseudoLocale) return;
      publish(registry, locale, next);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      recovery?.clear();
      snapshots.clear();
      const errors: unknown[] = [];
      for (const listener of [...disposers]) {
        if (!disposers.has(listener)) continue;
        disposers.delete(listener);
        try { listener.callback(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Failures during store disposal; all owned cleanup was attempted.');
    },
  });
}
