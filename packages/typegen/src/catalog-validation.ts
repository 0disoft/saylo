import type { ParsedCatalog } from '@0disoft/saylo-core';
import { completenessTargets, findMissingTranslations } from './catalog-completeness.js';
import type { CatalogInspection } from './catalog-files.js';
import type { RichTextPolicies } from './config.js';

type ValidationInput = Pick<CatalogInspection, 'files' | 'localeDirectories'> & Partial<Pick<CatalogInspection, 'invalidCatalogs'>>;

export function baseCatalogsByNamespace(catalogs: readonly ParsedCatalog[], baseLocale: string): ReadonlyMap<string, ParsedCatalog> {
  return new Map(catalogs.filter(catalog => catalog.locale === baseLocale).map(catalog => [catalog.namespace, catalog]));
}

/** CLI checks and strict builds share the catalog set and completeness calculation. */
export function catalogValidation(input: ValidationInput, options: {
  readonly baseLocale: string;
  readonly initialLocale?: string | undefined;
  readonly checkLocales?: readonly string[] | undefined;
}) {
  const { baseLocale, initialLocale, checkLocales } = options;
  const catalogs = input.files.map(file => file.catalog);
  const bases = baseCatalogsByNamespace(catalogs, baseLocale);
  const baseUnavailable = new Set(input.invalidCatalogs?.filter(file => file.locale === baseLocale).map(file => file.namespace));
  const targets = completenessTargets(baseLocale, checkLocales ?? input.localeDirectories.keys(), initialLocale);
  return {
    catalogs, bases, targets, baseUnavailable,
    missingTranslations: () => findMissingTranslations(bases, catalogs, targets, input.localeDirectories, input.invalidCatalogs),
  };
}

export function* unknownRichTextKeys(bases: ReadonlyMap<string, ParsedCatalog>, richText?: RichTextPolicies,
  unavailable?: ReadonlySet<string>): Generator<{ readonly namespace: string; readonly id?: string }> {
  for (const [namespace, messages] of Object.entries(richText ?? {})) {
    if (unavailable?.has(namespace)) continue;
    const base = bases.get(namespace);
    if (!base) yield { namespace };
    else for (const id of Object.keys(messages)) if (!Object.hasOwn(base.messages, id)) yield { namespace, id };
  }
}
