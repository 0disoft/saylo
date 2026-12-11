import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import saylo, { loadProjectConfig } from '@0disoft/saylo-vite';
import { createDeploymentBuildEvidence, fingerprintRouteIndex } from '@0disoft/saylo-vite/site-deployment';
import { articleAds, publicationRoutes, siteOrigin } from './scripts/site-config.mjs';

const configFile = fileURLToPath(new URL('./saylo.config.json', import.meta.url));
const config = loadProjectConfig(configFile);
const routes = publicationRoutes(config);
const indexes = [
  ['site-index', process.env.SAYLO_SITE_INDEX],
  ['route-index', process.env.SAYLO_ROUTE_INDEX],
  ['deployment-build', process.env.SAYLO_DEPLOYMENT_EVIDENCE],
].filter(([, flag]) => flag === '1').map(([name]) => ({
  route: `__saylo-build-${name}.json`, entrypoint: new URL(`./src/${name}.ts`, import.meta.url), file: `${name}.json`,
}));
const privateDirectory = new URL('./.saylo/', import.meta.url);
const origin = siteOrigin(process.env.SAYLO_SITE_URL);

export default defineConfig({
  site: origin,
  output: 'static',
  trailingSlash: 'always',
  integrations: [{
    name: 'saylo-publication-routes',
    hooks: {
      'astro:config:setup': async ({ command, injectRoute, updateConfig }) => {
        updateConfig({ vite: { define: { 'import.meta.env.SAYLO_PRERENDER': JSON.stringify(command === 'build') } } });
        if (command === 'build') for (const { route, entrypoint } of indexes) {
          injectRoute({ pattern: `/${route}`, entrypoint, prerender: true });
        }
        if (command === 'build' && process.env.SAYLO_DEPLOYMENT_EVIDENCE === '1')
          await rm(new URL('deployment-build.json', privateDirectory), { force: true });
      },
      'astro:build:done': async ({ dir }) => {
        if (!indexes.length) return;
        try {
          await mkdir(privateDirectory, { recursive: true });
          for (const { route, file } of indexes) {
            const staged = new URL(route, dir);
            if (file === 'route-index.json') {
              const routeIndex = JSON.parse(await readFile(staged, 'utf8'));
              const result = await fingerprintRouteIndex({ origin, routeIndex, outputDirectory: dir });
              await writeFile(staged, JSON.stringify(result));
            }
            if (file === 'deployment-build.json') {
              const { publication, routeIndex } = JSON.parse(await readFile(staged, 'utf8'));
              const evidence = await createDeploymentBuildEvidence({ origin, publication, routeIndex, outputDirectory: dir });
              await writeFile(staged, JSON.stringify(evidence));
            }
            await rename(staged, new URL(file, privateDirectory));
          }
        } finally {
          await Promise.all(indexes.map(({ route }) => rm(new URL(route, dir), { force: true })));
        }
      },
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
