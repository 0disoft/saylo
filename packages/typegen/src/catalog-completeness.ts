import type { ParsedCatalog } from '@0disoft/saylo-core';

export type MissingTranslation = {
  readonly locale: string;
  readonly namespace: string;
  readonly sourceName: string;
  readonly baseSourceName: string;
} & ({ readonly code: 'MISSING_NAMESPACE' } | { readonly code: 'MISSING_MESSAGE'; readonly id: string });

export function completenessTargets(baseLocale: string, locales: Iterable<string>, initialLocale?: string): string[] {
  const targets = new Set(locales);
  if (initialLocale !== undefined) targets.add(initialLocale);
  targets.delete(baseLocale);
  return [...targets].sort();
}

const pair = (locale: string, namespace: string): string => JSON.stringify([locale, namespace]);

/** Compare parsed catalogs independently of build policy and diagnostic presentation. */
export function findMissingTranslations(bases: ReadonlyMap<string, ParsedCatalog>, catalogs: readonly ParsedCatalog[],
  targets: readonly string[], directories: ReadonlyMap<string, string>,
  invalidCatalogs: readonly { readonly locale: string; readonly namespace: string }[] = []): MissingTranslation[] {
  const byPair = new Map(catalogs.map(catalog => [pair(catalog.locale, catalog.namespace), catalog]));
  const invalid = new Set(invalidCatalogs.map(catalog => pair(catalog.locale, catalog.namespace)));
  const orderedBases = [...bases].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([namespace, base]) => ({ namespace, base, ids: Object.keys(base.messages).sort() }));
  const missing: MissingTranslation[] = [];
  for (const locale of targets) for (const { namespace, base, ids } of orderedBases) {
    const key = pair(locale, namespace);
    if (invalid.has(key)) continue;
    const translation = byPair.get(key);
    const context = { locale, namespace, baseSourceName: base.sourceName,
      sourceName: translation?.sourceName ?? `${directories.get(locale) ?? locale}/${namespace}.json` };
    if (!translation) missing.push({ ...context, code: 'MISSING_NAMESPACE' });
    else for (const id of ids) if (!Object.hasOwn(translation.messages, id))
      missing.push({ ...context, code: 'MISSING_MESSAGE', id });
  }
  return missing;
}
