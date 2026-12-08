import { validateStoreCatalogs } from '@0disoft/saylo-core';
import { catalogValidation } from '@0disoft/saylo-typegen/catalog-validation';
import type { MessageRegistry } from '@0disoft/saylo-typegen/review-check';
import { requireReviewedTranslations } from '@0disoft/saylo-typegen/review-check';
import { assertCompleteTranslations } from './complete-translations.js';
import type { CatalogFile } from './catalog-files.js';

export async function validateBuildCatalogs(files: readonly CatalogFile[], directories: ReadonlyMap<string, string>, options: {
  baseLocale: string;
  initialLocale: string;
  timeZone?: string;
  requireComplete: boolean;
  checkLocales?: readonly string[] | undefined;
  reviews?: string;
  messageRegistry?: MessageRegistry;
}) {
  const { baseLocale, initialLocale, timeZone, requireComplete, reviews } = options;
  const { catalogs, missingTranslations } = catalogValidation({ files, localeDirectories: directories }, options);
  // Strict builds let completeness report absent initial locales with a file diagnostic.
  validateStoreCatalogs({ baseLocale, locale: requireComplete ? baseLocale : initialLocale, catalogs,
    ...(timeZone === undefined ? {} : { timeZone }) });
  if (requireComplete) assertCompleteTranslations(missingTranslations());
  if (reviews !== undefined) await requireReviewedTranslations(files, baseLocale, reviews, options.messageRegistry);
}
