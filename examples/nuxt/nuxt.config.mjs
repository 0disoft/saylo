import { fileURLToPath } from 'node:url';
import { defineNuxtConfig } from 'nuxt/config';
import saylo from '@0disoft/saylo-vite';

export default defineNuxtConfig({
  compatibilityDate: '2026-12-08',
  telemetry: false,
  devtools: { enabled: false },
  vite: {
    plugins: [saylo({
      localesDir: fileURLToPath(new URL('./locales', import.meta.url)),
      baseLocale: 'en',
      initialNamespaces: ['common'],
      routeCatalogScopes: { shared: ['common'], routes: { '/about': ['about'] } },
    })],
  },
});
