import { CatalogLoadError, createBaseSchema, validateTranslation } from '@0disoft/saylo-core/runtime';
import type { CatalogKey, CatalogSchema, CatalogSource, ParsedCatalog } from '@0disoft/saylo-core/runtime';
import { measureCatalogStage } from './http-catalog-metrics.js';
import type { ActivationMeasurement } from './http-catalog-metrics.js';

const DEFAULT_CONCURRENCY = 8;
const MAX_CONCURRENCY = 32;

export type CatalogVerificationOrder = 'base-first' | 'namespace';

interface CatalogPairVerificationOptions {
  readonly order?: CatalogVerificationOrder;
  readonly concurrency?: number;
  readonly metrics?: ActivationMeasurement;
  /** May only reuse proof backed by immutable artifacts from a successful activation. */
  readonly skipVerified?: (key: CatalogKey) => boolean;
}

export function readCatalogVerificationConcurrency(value = DEFAULT_CONCURRENCY, name = 'verificationConcurrency'): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONCURRENCY)
    throw new RangeError(`${name} must be an integer between 1 and ${MAX_CONCURRENCY}.`);
  return value;
}

interface Pair {
  readonly key: CatalogKey;
  readonly index: number;
  readonly base: boolean;
}

/** Verify the bytes exposed by this release's source, retaining pairs only when the caller needs them. */
export async function verifyCatalogPairs(source: CatalogSource, signal?: AbortSignal,
  accept?: (catalog: ParsedCatalog, index: number) => void, options: CatalogPairVerificationOptions = {}): Promise<void> {
  const { order = 'base-first', metrics, skipVerified } = options;
  const concurrency = readCatalogVerificationConcurrency(options.concurrency);
  const manifest = source.readManifest();
  const schemas = new Map<string, CatalogSchema>();
  const controller = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let bases: Pair[] = [];
  const targets: Pair[] = [];
  for (const [index, entry] of manifest.catalogs.entries()) {
    if (entry.status !== 'present') continue;
    const base = entry.key.locale === manifest.baseLocale;
    if (!base && skipVerified?.(entry.key)) continue;
    (base ? bases : targets).push({ key: entry.key, index, base });
  }
  if (skipVerified) {
    const needsSchema = new Set(targets.map(pair => pair.key.namespace));
    bases = bases.filter(pair => needsSchema.has(pair.key.namespace) || !skipVerified(pair.key));
  }

  async function verify({ key, index, base }: Pair) {
    lifetime.throwIfAborted();
    const result = await source.loadCatalog(key.locale, key.namespace, lifetime);
    lifetime.throwIfAborted();
    if (result.status !== 'present')
      throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'Expected a present release catalog.');
    const { catalog } = result;
    measureCatalogStage(metrics, 'validationMs', () => {
      if (base) schemas.set(catalog.namespace, createBaseSchema(catalog));
      else {
        const schema = schemas.get(key.namespace);
        if (!schema) throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'Expected a verified base catalog.');
        validateTranslation(schema, catalog);
      }
    });
    accept?.(catalog, index);
  }

  function run(ready: Pair[], waiting?: Map<string, Pair[]>) {
    return new Promise<void>((resolve, reject) => {
      let next = 0;
      let active = 0;
      function admit() {
        if (lifetime.aborted) { reject(lifetime.reason); return; }
        while (active < concurrency && next < ready.length) {
          const pair = ready[next++]!;
          active++;
          void verify(pair).then(() => {
            if (pair.base && waiting) {
              const group = waiting.get(pair.key.namespace);
              if (group) {
                for (const target of group) ready.push(target);
                waiting.delete(pair.key.namespace);
              }
            }
            active--;
            admit();
          }).catch(error => {
            reject(error);
            controller.abort(error);
          });
        }
        if (active === 0) resolve();
      }
      admit();
    });
  }

  try {
    lifetime.throwIfAborted();
    if (order === 'namespace') {
      const waiting = new Map<string, Pair[]>();
      for (const target of targets) {
        const group = waiting.get(target.key.namespace);
        if (group) group.push(target);
        else waiting.set(target.key.namespace, [target]);
      }
      await run(bases, waiting);
      if (waiting.size) throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'Expected a verified base catalog.');
    } else {
      await run(bases);
      await run(targets);
    }
    lifetime.throwIfAborted();
  } catch (error) {
    controller.abort(error);
    throw error;
  }
}
