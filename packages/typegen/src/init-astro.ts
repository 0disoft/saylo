import { connectVite } from './init-vite.js';

export function astroConfig(file: string, source: string | null) {
  try {
    return { after: connectVite(source ?? 'export default {};\n', true) };
  } catch (cause) {
    return { blocked: [
      `Cannot safely edit ${file}. ${cause instanceof Error ? cause.message : String(cause)}`,
      "Merge import sayloPlugin from './saylo.vite.mjs' and vite: { plugins: [sayloPlugin] } into the Astro config manually.",
      'Apply the previewed files manually or simplify the configuration and rerun init.',
    ] };
  }
}

export const astroSteps = [
  'Regenerate types with saylo-typegen --config saylo.config.json and run astro build.',
  'Run astro build --config saylo.demo.config.mjs for the isolated multilingual page in dist-saylo-demo/.',
  'Use getGreeting(locale) from src/saylo/i18n.ts in your own Astro page.',
  'Optional publication check with your own approved report and route index:',
  'saylo-catalog-release create-deployment-build --site https://example.org --publication publication.json --route-index route-index.json --output-dir dist > deployment-build.json',
  'node saylo.audit.mjs deployment-build.json dist',
];

export function astroFiles(base: string, alternate: string) {
  return {
    'src/saylo/i18n.ts': `import { createRequestI18n } from 'virtual:saylo/server';
import type { AppSchema } from './generated';

export async function getGreeting(locale: string) {
  const i18n = await createRequestI18n<AppSchema>({ locale, initialNamespaces: ['saylo'] });
  try {
    return i18n.t('saylo:greeting', { name: 'Saylo' });
  } finally {
    i18n.dispose();
  }
}
`,
    'saylo.demo.config.mjs': `import { defineConfig } from 'astro/config';
import sayloPlugin from './saylo.vite.mjs';

export default defineConfig({
  srcDir: './saylo-demo/',
  outDir: './dist-saylo-demo/',
  vite: { plugins: [sayloPlugin] },
});
`,
    'saylo-demo/pages/index.astro': `---
import { getGreeting } from '../../src/saylo/i18n';

const greetings = await Promise.all(${JSON.stringify([base, alternate])}.map(async locale =>
  ({ locale, text: await getGreeting(locale) })));
---
<!doctype html>
<html lang="${base}">
  <head><meta charset="utf-8" /><title>Saylo</title></head>
  <body><main>{greetings.map(({ locale, text }) => <p lang={locale}>{text}</p>)}</main></body>
</html>
`,
    'saylo.audit.mjs': `import { readFile } from 'node:fs/promises';
import { auditDeploymentOutput } from '@0disoft/saylo-vite/site-deployment';

const [file, outDir = 'dist'] = process.argv.slice(2);
if (!file) throw new Error('Usage: node saylo.audit.mjs deployment-build.json [dist]');
const report = await auditDeploymentOutput(JSON.parse(await readFile(file, 'utf8')), outDir);
console.log(JSON.stringify(report, null, 2));
if (!report.passed) process.exitCode = 1;
`,
  };
}
