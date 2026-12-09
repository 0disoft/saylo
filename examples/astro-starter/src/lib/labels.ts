import { createRequestI18n } from 'virtual:saylo/server';
import type { AppSchema } from './generated';
import type { Locale } from './locales';

export async function getLabels(locale: Locale) {
  const i18n = await createRequestI18n<AppSchema>({ locale, initialNamespaces: ['common'] });
  try {
    return {
      siteTitle: i18n.t('common:siteTitle'),
      siteDescription: i18n.t('common:siteDescription'),
      languageLabel: i18n.t('common:languageLabel'),
    };
  } finally {
    i18n.dispose();
  }
}

export function languageName(locale: Locale) {
  return new Intl.DisplayNames(locale, { type: 'language' }).of(locale) ?? locale;
}
