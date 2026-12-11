import type { ParsedCatalog } from '@0disoft/saylo-core';
import type { MessageRegistry } from '@0disoft/saylo-typegen/review-check';
import { validateBuildCatalogs } from './build-validation.js';
import type { CatalogFile } from './catalog-files.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { readCheckLocales } from './complete-translations.js';

export function validateCatalogContractPolicy(files: readonly CatalogFile[], directories: ReadonlyMap<string, string>,
  contract: CatalogReleaseContract, references: { readonly reviews?: string; readonly messageRegistry?: MessageRegistry }) {
  return validateBuildCatalogs(files, directories, {
    baseLocale: contract.baseLocale, initialLocale: contract.initialLocale,
    requireComplete: contract.requireCompleteTranslations || contract.requireReviewedTranslations,
    checkLocales: readCheckLocales(contract.checkLocales), ...references,
  });
}

export function selectMessageProject(catalogs: readonly ParsedCatalog[], baseLocale: string, registry: MessageRegistry | undefined) {
  if (!registry) return;
  const keys = catalogs.filter(catalog => catalog.locale === baseLocale)
    .flatMap(catalog => Object.keys(catalog.messages).map(id => catalog.namespace + ':' + id)).sort();
  return { projectId: registry.document.projectId, keys: keys.map(key => {
    const id = registry.byKey.get(key);
    if (!id) throw new TypeError('Missing persistent message ID for ' + key + '.');
    return [key, id] as const;
  }) };
}

export function assertCatalogMessageProject(catalogs: readonly ParsedCatalog[], contract: CatalogReleaseContract,
  registry: MessageRegistry | undefined) {
  const project = selectMessageProject(catalogs, contract.baseLocale, registry);
  if (JSON.stringify(project) !== JSON.stringify(contract.messageProject))
    throw new TypeError('Persistent message IDs do not match the app catalog contract.');
}
