import { parseCatalog } from '@0disoft/saylo-core';

const vite = import.meta.resolve('@0disoft/saylo-vite');
const { CatalogRegistry } = await import(new URL('./catalog-registry.js', vite));
const { buildReleaseAssets, createReleaseContract } = await import(new URL('./catalog-release-build.js', vite));

export function createActivationFixture(format, { namespaces = 16, messagesPerCatalog = 32 } = {}) {
  const locales = ['en', 'fr', 'ja', 'ko'];
  function catalog(locale, namespace, update) {
    return parseCatalog(JSON.stringify(Object.fromEntries(
      Array.from({ length: messagesPerCatalog }, (_, i) => [`key${i}`,
        `${locale} ${namespace} ${i} • ${update && i === 0 ? update : 'Original'} for {name}`]))),
    { locale, namespace });
  }
  const original = locales.flatMap(locale => Array.from({ length: namespaces }, (_, i) => catalog(locale, `section-${i}`)));
  const contract = createReleaseContract(new CatalogRegistry('bench', 'en', original).manifest(), 'fr', undefined, true, false);
  return { contract, messagesPerCatalog, catalogs: original.length,
    release(update) {
      const entries = update ? original.map(entry => entry.locale === 'fr' && entry.namespace === 'section-0'
        ? catalog(entry.locale, entry.namespace, update) : entry) : original;
      return buildReleaseAssets(entries, contract, format);
    },
  };
}
