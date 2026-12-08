import { createSayloVue } from '@0disoft/saylo-vue';
import { catalogNamespacesForRoute } from 'virtual:saylo/route-catalog-scopes';

export const { createPlugin, useI18n } = createSayloVue();
export const localeFor = locale => locale === 'fr' ? 'fr' : 'en';
export const scopeFor = (pathname, source) =>
  catalogNamespacesForRoute(pathname.replace(/\/$/, '') || '/', source.readManifest().availableNamespaces);
