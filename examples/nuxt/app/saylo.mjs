import { resolveLocale } from '@0disoft/saylo-core/runtime';
import { createSayloVue } from '@0disoft/saylo-vue';
import { catalogNamespacesForRoute } from 'virtual:saylo/route-catalog-scopes';
import { readLocalizedPath, routeLocales } from './route-locales.mjs';

export const { createPlugin, useI18n } = createSayloVue();

export function catalogRoute(pathname, queryLocale, source) {
  const { prefix, path } = readLocalizedPath(pathname);
  const query = Array.isArray(queryLocale) ? queryLocale[0] : queryLocale;
  const candidate = prefix ?? (routeLocales.includes(query) ? query : '');
  return {
    locale: resolveLocale([candidate], routeLocales, 'en'),
    initialNamespaces: catalogNamespacesForRoute(path, source.readManifest().availableNamespaces),
  };
}
