import { CatalogLoadError, createBaseSchema, validateTranslation } from '@0disoft/saylo-core/runtime';
import type { CatalogKey, CatalogSchema, CatalogSource, ParsedCatalog } from '@0disoft/saylo-core/runtime';

const PREFLIGHT_CONCURRENCY = 8;

/** Verify the bytes exposed by this release's source, retaining pairs only when the caller needs them. */
export async function verifyCatalogPairs(source: CatalogSource, signal?: AbortSignal,
  accept?: (catalog: ParsedCatalog, index: number) => void): Promise<void> {
  const manifest = source.readManifest();
  const schemas = new Map<string, CatalogSchema>();
  const controller = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const bases: { key: CatalogKey; index: number }[] = [];
  const targets: typeof bases = [];
  for (const [index, entry] of manifest.catalogs.entries()) {
    if (entry.status === 'present') (entry.key.locale === manifest.baseLocale ? bases : targets).push({ key: entry.key, index });
  }

  async function run(group: typeof bases, base: boolean) {
    let next = 0;
    async function worker() {
      while (next < group.length) {
        lifetime.throwIfAborted();
        const { key, index } = group[next++]!;
        const result = await source.loadCatalog(key.locale, key.namespace, lifetime);
        lifetime.throwIfAborted();
        if (result.status !== 'present')
          throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'Expected a present release catalog.');
        const { catalog } = result;
        if (base) schemas.set(catalog.namespace, createBaseSchema(catalog));
        else validateTranslation(schemas.get(catalog.namespace)!, catalog);
        accept?.(catalog, index);
      }
    }
    await Promise.all(Array.from({ length: Math.min(PREFLIGHT_CONCURRENCY, group.length) }, worker));
  }

  try {
    lifetime.throwIfAborted();
    await run(bases, true);
    await run(targets, false);
    lifetime.throwIfAborted();
  } catch (error) {
    controller.abort(error);
    throw error;
  }
}
