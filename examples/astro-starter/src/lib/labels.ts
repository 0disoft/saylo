import { createRequestI18n } from 'virtual:saylo/server';
import type { AppSchema } from './generated';
import type { Locale } from './locales';

export const siteUiKeys = {
  siteTitle: 'common:siteTitle',
  siteDescription: 'common:siteDescription',
  languageLabel: 'common:languageLabel',
} as const;

export async function getLabels(locale: Locale) {
  const i18n = await createRequestI18n<AppSchema>({ locale, initialNamespaces: ['common'] });
  try {
    return {
      siteTitle: i18n.t(siteUiKeys.siteTitle),
      siteDescription: i18n.t(siteUiKeys.siteDescription),
      languageLabel: i18n.t(siteUiKeys.languageLabel),
    };
  } finally {
    i18n.dispose();
  }
}

export function languageName(locale: Locale) {
  return new Intl.DisplayNames(locale, { type: 'language' }).of(locale) ?? locale;
}
