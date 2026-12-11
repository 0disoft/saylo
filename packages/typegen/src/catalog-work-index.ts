import { createHash } from 'node:crypto';
import type { ParsedCatalog, ParsedMessage } from '@0disoft/saylo-core';
import type { CatalogFile } from './catalog-files.js';

export const catalogPairKey = (locale: string, namespace: string) => JSON.stringify([locale, namespace]);

export const reviewSourceHash = (message: ParsedMessage) =>
  createHash('sha256').update(JSON.stringify([message.source, message.richTextTags ?? null])).digest('hex');

export const catalogSourceHashes = (catalog: ParsedCatalog) => Object.entries(catalog.messages)
  .map(([id, message]) => [`${catalog.namespace}:${id}`, reviewSourceHash(message)] as const);

function indexCatalogs<T>(files: readonly CatalogFile[], baseLocale: string, select: (file: CatalogFile) => T) {
  const bases = new Map<string, T>(), pairs = new Map<string, T>();
  for (const file of files) {
    const { locale, namespace } = file.catalog;
    const value = select(file);
    pairs.set(catalogPairKey(locale, namespace), value);
    if (locale === baseLocale) bases.set(namespace, value);
  }
  return { bases, pairs };
}

/** Share derived data only among consumers of a single disk inspection. */
export function createCatalogWorkIndex(files: readonly CatalogFile[], baseLocale: string,
  hashCatalog: (catalog: ParsedCatalog) => ReturnType<typeof catalogSourceHashes> = catalogSourceHashes) {
  let catalogs: { bases: ReadonlyMap<string, ParsedCatalog>; pairs: ReadonlyMap<string, ParsedCatalog> } | undefined;
  let hashes: Readonly<Record<string, string>> | undefined;

  function indexed() {
    return catalogs ??= indexCatalogs(files, baseLocale, file => file.catalog);
  }

  return {
    get bases() { return indexed().bases; },
    get pairs() { return indexed().pairs; },
    sourceHashes(): Readonly<Record<string, string>> {
      if (hashes) return hashes;
      const entries = [...indexed().bases.values()].flatMap(hashCatalog);
      entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      return hashes = Object.fromEntries(entries);
    },
  };
}

export type CatalogWorkIndex = ReturnType<typeof createCatalogWorkIndex>;

export function createWorkfileCatalogLookup(files: readonly CatalogFile[], baseLocale: string) {
  const { bases, pairs } = indexCatalogs(files, baseLocale, file => file);
  const hashes = new Map<ParsedMessage, string>();
  return {
    sourceFile(entry: {
      readonly namespace: string; readonly id: string; readonly sourceHash: string; readonly source: string;
    }) {
      const { namespace, id } = entry;
      const base = bases.get(namespace);
      const message = base && Object.hasOwn(base.catalog.messages, id) ? base.catalog.messages[id] : undefined;
      if (!message) return;
      let hash = hashes.get(message);
      if (hash === undefined) {
        hash = reviewSourceHash(message);
        hashes.set(message, hash);
      }
      return hash === entry.sourceHash && message.source === entry.source ? base : undefined;
    },
    targetFile(locale: string, namespace: string) { return pairs.get(catalogPairKey(locale, namespace)); },
  };
}

export type WorkfileCatalogLookup = ReturnType<typeof createWorkfileCatalogLookup>;
