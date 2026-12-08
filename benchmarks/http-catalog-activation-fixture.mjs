import { parseCatalog } from '@0disoft/saylo-core';
import { CatalogRegistry } from '../packages/vite/dist/catalog-registry.js';
import { buildReleaseAssets, createReleaseContract } from '../packages/vite/dist/catalog-release-build.js';

export function createActivationFixture(format) {
  const locales = ['en', 'fr', 'ja', 'ko'];
  const namespaces = 16;
  const messagesPerCatalog = 32;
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
