import { fileURLToPath } from 'node:url';
import { defineNuxtConfig } from 'nuxt/config';
import saylo from '@0disoft/saylo-vite';
import { localizedPath, routeLocales } from './app/route-locales.mjs';

export default defineNuxtConfig({
  compatibilityDate: '2026-12-08',
  telemetry: false,
  devtools: { enabled: false },
  hooks: {
    'pages:extend'(pages) {
      if (process.env.SAYLO_NUXT_PREFIX_ROUTES !== '1') return;
      for (const page of pages) {
        if (page.path !== '/' && page.path !== '/about') continue;
        page.alias = [...(Array.isArray(page.alias) ? page.alias : page.alias ? [page.alias] : []),
          ...routeLocales.map(locale => localizedPath(locale, page.path))];
      }
    },
  },
  vite: {
    plugins: [saylo({
      localesDir: fileURLToPath(new URL('./locales', import.meta.url)),
      baseLocale: 'en',
      initialNamespaces: ['common'],
      routeCatalogScopes: { shared: ['common'], routes: { '/about': ['about'] } },
      emitCatalogRelease: process.env.SAYLO_NUXT_HTTP_CATALOGS === '1',
      catalogReleaseFormat: 'v3',
    })],
  },
});
