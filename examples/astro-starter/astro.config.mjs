import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import saylo, { loadProjectConfig } from '@0disoft/saylo-vite';
import { articleAds, siteOrigin } from './scripts/site-config.mjs';

const configFile = fileURLToPath(new URL('./saylo.config.json', import.meta.url));
const config = loadProjectConfig(configFile);

export default defineConfig({
  site: siteOrigin(process.env.SAYLO_SITE_URL),
  output: 'static',
  trailingSlash: 'always',
  vite: {
    plugins: [saylo(config)],
    define: {
      'import.meta.env.SAYLO_PROJECT_CONFIG': JSON.stringify(configFile),
      'import.meta.env.SAYLO_ARTICLE_ADS': JSON.stringify(articleAds(process.env)),
    },
  },
});
