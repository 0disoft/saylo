import { describeProjectSettings } from '@0disoft/saylo-typegen/config';
import type { ProjectSettingField, SayloProjectConfig } from '@0disoft/saylo-typegen/config';
import type { CatalogRevisionProfileInput, prepareCatalogRelease } from './catalog-release-build.js';
import { CONTRACT_FORMAT, readCatalogReleaseFormat } from './catalog-release.js';
import { readCheckLocales } from './complete-translations.js';

// The release writer doesn't consume Vite-only runtime or type-generation settings.
export const catalogBuildSettingFields = ['localesDir', 'reviews', 'messageRegistry', 'baseLocale', 'initialLocale',
  'richTextSha256', 'checkLocales', 'requireCompleteTranslations', 'requireReviewedTranslations'] as const satisfies readonly ProjectSettingField[];

export function resolveCatalogBuildProfile(contract: CatalogRevisionProfileInput['contract'],
  paths: { localesDir?: string | undefined; reviews?: string | undefined; messageRegistry?: string | undefined },
  config?: SayloProjectConfig): CatalogRevisionProfileInput {
  const { localesDir = config?.localesDir ?? 'locales', reviews = config?.reviews, messageRegistry = config?.messageRegistry } = paths;
  return { contract, localesDir,
    ...(config?.richText === undefined ? {} : { richText: config.richText }),
    ...(reviews === undefined ? {} : { reviews }), ...(messageRegistry === undefined ? {} : { messageRegistry }) };
}

export function describeCatalogBuildSettings(options: Parameters<typeof prepareCatalogRelease>[1], root: string,
  flags: Partial<Record<'locales-dir' | 'reviews' | 'message-registry', string>>,
  hasConfiguredLocales: boolean) {
  const { contract, localesDir, releaseFormat, richText, reviews, messageRegistry } = options;
  if (contract?.format !== CONTRACT_FORMAT || typeof contract.baseLocale !== 'string' || typeof contract.initialLocale !== 'string' ||
      typeof contract.requireCompleteTranslations !== 'boolean' || typeof contract.requireReviewedTranslations !== 'boolean') return;
  const checkLocales = readCheckLocales(contract.checkLocales);
  const normalized = describeProjectSettings({ localesDir, baseLocale: contract.baseLocale, initialLocale: contract.initialLocale,
    requireCompleteTranslations: contract.requireCompleteTranslations, requireReviewedTranslations: contract.requireReviewedTranslations,
    ...(checkLocales === undefined ? {} : { checkLocales }), ...(richText === undefined ? {} : { richText }),
    ...(reviews === undefined ? {} : { reviews }), ...(messageRegistry === undefined ? {} : { messageRegistry }),
  }, root);
  const { timeZone, initialNamespaces, typegenOutFile, ...settings } = normalized;
  const source = (flag: string | undefined, configured: boolean) => flag !== undefined ? 'cli-flag' : configured ? 'project-config' : 'default';
  return { settings, sources: {
    localesDir: source(flags['locales-dir'], hasConfiguredLocales),
    reviews: source(flags.reviews, reviews !== undefined),
    messageRegistry: source(flags['message-registry'], messageRegistry !== undefined),
    baseLocale: 'app-contract', initialLocale: 'app-contract', richTextSha256: source(undefined, richText !== undefined),
    checkLocales: checkLocales === undefined ? 'default' : 'app-contract',
    requireCompleteTranslations: !contract.requireCompleteTranslations && contract.requireReviewedTranslations ? 'review-policy' : 'app-contract',
    requireReviewedTranslations: 'app-contract',
  }, releaseFormat: { value: readCatalogReleaseFormat(releaseFormat, contract.messageProject !== undefined),
    source: releaseFormat !== undefined ? 'cli-flag' : contract.messageProject !== undefined ? 'app-contract' : 'default' },
  checksReviewLedger: Boolean(reviews) };
}
