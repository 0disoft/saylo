import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import saylo, { loadProjectConfig } from '@0disoft/saylo-vite';
import { articleAds, publicationRoutes, siteOrigin } from './scripts/site-config.mjs';

const configFile = fileURLToPath(new URL('./saylo.config.json', import.meta.url));
const config = loadProjectConfig(configFile);
const routes = publicationRoutes(config);

export default defineConfig({
  site: siteOrigin(process.env.SAYLO_SITE_URL),
  output: 'static',
  trailingSlash: 'always',
  integrations: [{
    name: 'saylo-publication-routes',
    hooks: {
      'astro:config:setup': ({ command, updateConfig }) => updateConfig({
        vite: { define: { 'import.meta.env.SAYLO_PRERENDER': JSON.stringify(command === 'build') } },
      }),
    },
  }],
  vite: {
    plugins: [saylo(config)],
    define: {
      'import.meta.env.SAYLO_PROJECT_CONFIG': JSON.stringify(configFile),
      'import.meta.env.SAYLO_PUBLICATION_ROUTES': JSON.stringify(routes),
      'import.meta.env.SAYLO_ARTICLE_ADS': JSON.stringify(articleAds(process.env)),
    },
  },
});
