import { createHash } from 'node:crypto';
import type { ParsedCatalog, ParsedMessage } from '@0disoft/saylo-core';
import type { CatalogFile } from './catalog-files.js';

export const catalogPairKey = (locale: string, namespace: string) => JSON.stringify([locale, namespace]);

export const reviewSourceHash = (message: ParsedMessage) =>
  createHash('sha256').update(JSON.stringify([message.source, message.richTextTags ?? null])).digest('hex');

export const catalogSourceHashes = (catalog: ParsedCatalog) => Object.entries(catalog.messages)
  .map(([id, message]) => [`${catalog.namespace}:${id}`, reviewSourceHash(message)] as const);

/** Share derived data only among consumers of a single disk inspection. */
export function createCatalogWorkIndex(files: readonly CatalogFile[], baseLocale: string,
  hashCatalog: (catalog: ParsedCatalog) => ReturnType<typeof catalogSourceHashes> = catalogSourceHashes) {
  let catalogs: { bases: ReadonlyMap<string, ParsedCatalog>; pairs: ReadonlyMap<string, ParsedCatalog> } | undefined;
  let hashes: Readonly<Record<string, string>> | undefined;

  function indexCatalogs() {
    if (catalogs) return catalogs;
    const bases = new Map<string, ParsedCatalog>(), pairs = new Map<string, ParsedCatalog>();
    for (const { catalog } of files) {
      pairs.set(catalogPairKey(catalog.locale, catalog.namespace), catalog);
      if (catalog.locale === baseLocale) bases.set(catalog.namespace, catalog);
    }
    return catalogs = { bases, pairs };
  }

  return {
    get bases() { return indexCatalogs().bases; },
    get pairs() { return indexCatalogs().pairs; },
    sourceHashes(): Readonly<Record<string, string>> {
      if (hashes) return hashes;
      const entries = [...indexCatalogs().bases.values()].flatMap(hashCatalog);
      entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      return hashes = Object.fromEntries(entries);
    },
  };
}

export type CatalogWorkIndex = ReturnType<typeof createCatalogWorkIndex>;
