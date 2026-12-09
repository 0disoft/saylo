import { createSayloVue } from '@0disoft/saylo-vue';
import { catalogNamespacesForRoute } from 'virtual:saylo/route-catalog-scopes';
import { readLocalizedPath, routeLocales } from './route-locales.mjs';

export const { createPlugin, useI18n } = createSayloVue();

export function catalogRoute(pathname, queryLocale) {
  const { prefix, path } = readLocalizedPath(pathname);
  const query = Array.isArray(queryLocale) ? queryLocale[0] : queryLocale;
  const candidate = prefix ?? (routeLocales.includes(query) ? query : '');
  return {
    routeId: path,
    locale: { candidates: [candidate], supportedLocales: routeLocales, fallbackLocale: 'en' },
    catalogNamespacesForRoute,
  };
}
