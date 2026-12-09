import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import saylo, { loadProjectConfig } from '@0disoft/saylo-vite';

const site = URL.parse(process.env.SAYLO_SITE_URL ?? '');
if (!site || !['https:', 'http:'].includes(site.protocol) ||
    site.pathname !== '/' || site.search || site.hash || site.username || site.password) {
  throw new Error('Set SAYLO_SITE_URL to the public HTTP(S) origin, such as https://example.com.');
}

const config = loadProjectConfig(fileURLToPath(new URL('./saylo.config.json', import.meta.url)));

export default defineConfig({
  site: site.origin,
  output: 'static',
  trailingSlash: 'always',
  vite: { plugins: [saylo(config)] },
});
