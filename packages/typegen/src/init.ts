import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createBaseSchema, parseCatalog } from '@0disoft/saylo-core';
import { assertSafePath } from './catalog-io.js';
import { resolveProjectConfig } from './config.js';
import { astroConfig, astroFiles, astroSteps } from './init-astro.js';
import { connectVite } from './init-vite.js';
import { renderTypes } from './render.js';
import { svelteKitFiles } from './init-sveltekit.js';
import { reactFiles } from './init-react.js';
import { vueFiles } from './init-vue.js';

const initFrameworks = ['vite', 'react', 'vue', 'sveltekit', 'astro'] as const;
type InitFramework = typeof initFrameworks[number];
export const initFrameworkError = 'init framework must be vite, react, vue, sveltekit or astro.';
export function isInitFramework(value: string): value is InitFramework {
  return initFrameworks.some(framework => framework === value);
}

export interface InitOptions { readonly framework?: InitFramework }

export interface InitChange { readonly file: string; readonly before: string | null; readonly after: string }
export interface InitPlan {
  readonly blocked?: true;
  readonly root: string;
  readonly changes: readonly InitChange[];
  readonly guards: readonly { readonly file: string; readonly source: string | null }[];
  readonly nextSteps: readonly string[];
}

export function readInitFile(root: string, file: string): string | null {
  const target = path.join(root, file);
  assertSafePath(root, target);
  try {
    if (!lstatSync(target).isFile()) throw new Error(`Expected a regular file: ${file}`);
    return readFileSync(target, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/** Plan a bounded Vite integration, preserving all application and route code. */
export function planInit(directory: string, baseLocale = 'en', options: InitOptions = {}): InitPlan {
  const framework = options.framework ?? 'vite';
  if (!isInitFramework(framework)) throw new TypeError(initFrameworkError);
  const root = realpathSync(directory);
  const base = resolveProjectConfig({ localesDir: 'locales', baseLocale }, root).baseLocale;
  const packageSource = readInitFile(root, 'package.json');
  if (packageSource === null) throw new Error('init requires an existing Vite app with package.json.');
  const manifest = JSON.parse(packageSource) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; packageManager?: string };
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  const astro = framework === 'astro';
  if (astro && !dependencies.astro) throw new Error('The astro preset requires an existing Astro app with astro installed.');
  if (!astro && !dependencies.vite) throw new Error('init requires Vite in dependencies or devDependencies.');
  if (framework === 'react' && (!dependencies.react || !dependencies['react-dom']))
    throw new Error('The react preset requires an existing React 19 client app with react and react-dom.');
  if (framework === 'vue' && (!dependencies.vue || !dependencies['@vitejs/plugin-vue']))
    throw new Error('The vue preset requires an existing Vue 3 client app with vue and @vitejs/plugin-vue in its Vite config.');
  if (framework === 'sveltekit' && (!dependencies['@sveltejs/kit'] || !dependencies.svelte))
    throw new Error('The sveltekit preset requires an existing SvelteKit app with Svelte 5.');
  if (framework === 'sveltekit' && dependencies['@sveltejs/adapter-static'])
    throw new Error('The sveltekit SSR preset requires a server adapter, not adapter-static.');
  if (framework === 'sveltekit') {
    assertSafePath(root, path.join(root, 'src/routes'));
    if (!lstatSync(path.join(root, 'src/routes')).isDirectory()) throw new Error('The sveltekit preset requires standard src/routes.');
  }
  const candidates = ['ts', 'mts', 'js', 'mjs', 'cts', 'cjs'].map(extension => {
    const file = `${astro ? 'astro' : 'vite'}.config.${extension}`;
    return { file, source: readInitFile(root, file) };
  });
  const configs = candidates.filter(candidate => candidate.source !== null);
  if (configs.length > 1 || (!astro && !configs.length) || (configs.length && /\.(?:cjs|cts)$/.test(configs[0]!.file)))
    throw new Error(astro ? 'Astro init supports at most one ESM astro.config.ts/mts/js/mjs.'
      : 'init requires exactly one ESM vite.config.ts/mts/js/mjs.');
  const { file: viteFile, source: viteSource } = configs[0] ?? { file: 'astro.config.mjs', source: null };
  assertSafePath(root, path.join(root, 'src'));
  if (!lstatSync(path.join(root, 'src')).isDirectory()) throw new Error('init requires the app source directory src/.');
  const changes: InitChange[] = [];
  const guards: InitPlan['guards'][number][] = [
    { file: 'package.json', source: packageSource }, ...candidates,
  ];
  const add = (file: string, after: string) => {
    const before = readInitFile(root, file);
    guards.push({ file, source: before });
    if (before === after) return;
    if (before !== null) throw new Error(`init will not overwrite ${file}. Keep the existing integration or choose an empty integration path.`);
    changes.push({ file, before, after });
  };
  const catalog = JSON.stringify({ greeting: framework !== 'vite' && base.split('-')[0] === 'ko'
    ? '안녕하세요 {name}' : 'Hello {name}' }, null, 2) + '\n';
  const parsed = parseCatalog(catalog, { locale: base, namespace: 'saylo' });
  add('saylo.config.json', JSON.stringify({ format: 'saylo-project/v1', localesDir: 'locales', baseLocale: base,
    timeZone: 'UTC', typegen: { outFile: 'src/saylo/generated.d.ts' } }, null, 2) + '\n');
  add(`locales/${base}/saylo.json`, catalog);
  const alternate = base === 'en' ? 'ko' : 'en';
  if (framework !== 'vite') {
    add(`locales/${alternate}/saylo.json`, JSON.stringify({ greeting: alternate === 'ko' ? '안녕하세요 {name}' : 'Hello {name}' }, null, 2) + '\n');
  }
  add('saylo.vite.mjs', `import { fileURLToPath } from 'node:url';
import saylo, { loadProjectConfig } from '@0disoft/saylo-vite';

export default saylo(loadProjectConfig(fileURLToPath(new URL('./saylo.config.json', import.meta.url))));
`);
  const presetFiles: Record<InitFramework, () => Readonly<Record<string, string>>> = { react: () => reactFiles(viteFile), vue: () => vueFiles(viteFile),
    sveltekit: svelteKitFiles, astro: () => astroFiles(base, alternate), vite: () => ({}) };
  for (const [file, source] of Object.entries(presetFiles[framework]())) add(file, source);
  add('src/saylo/generated.d.ts', renderTypes([createBaseSchema(parsed)]));
  add('src/saylo/env.d.ts', `/// <reference types="vite/client" />
/// <reference types="@0disoft/saylo-vite/virtual" />
`);
  if (framework !== 'sveltekit' && !astro) add('src/saylo/i18n.ts', `import { createStore } from '@0disoft/saylo-core';
import { connectDev } from '@0disoft/saylo-vite/client';
import { initialCatalogs, baseLocale, initialLocale, timeZone } from 'virtual:saylo';
import type { AppSchema } from './generated';

const active = new Set<() => void>();
if (import.meta.hot) import.meta.hot.dispose(() => { for (const dispose of active) dispose(); });

// Create one instance per app tree or SSR request, then dispose when its owner ends.
export function createAppI18n(locale = initialLocale) {
  const store = createStore<AppSchema>({ catalogs: initialCatalogs, baseLocale, locale, timeZone });
  const disconnect = !import.meta.env.SSR && import.meta.hot ? connectDev(store, { hot: import.meta.hot }) : undefined;
  const dispose = () => { disconnect?.(); store.dispose(); active.delete(dispose); };
  if (!import.meta.env.SSR && import.meta.hot) active.add(dispose);
  return { store, dispose };
}
`);
  const config = astro ? astroConfig(viteFile, viteSource) : { after: connectVite(viteSource!) };
  if ('blocked' in config && config.blocked) return { root, changes, guards, blocked: true, nextSteps: config.blocked };
  const patched = config.after;
  if (patched !== viteSource) changes.push({ file: viteFile, before: viteSource, after: patched });
  const managers = ['bun', 'pnpm', 'yarn', 'npm'] as const;
  const locks = ['bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'];
  const packageManager = manifest.packageManager?.split('@')[0];
  const detected = locks.flatMap((file, index) => readInitFile(root, file) === null ? [] : [index < 2 ? 'bun' : index === 2 ? 'pnpm' : index === 3 ? 'yarn' : 'npm']);
  const manager = managers.includes(packageManager as typeof managers[number]) ? packageManager! : [...new Set(detected)].length === 1 ? detected[0]! : 'npm';
  const install = manager === 'npm' ? 'npm install' : `${manager} add`;
  const adapter = astro ? 'vite' : framework === 'sveltekit' ? 'svelte' : framework;
  return { root, changes, guards, nextSteps: [
    `${install} @0disoft/saylo-core@latest${adapter === 'vite' ? '' : ` @0disoft/saylo-${adapter}@latest`}`,
    `${install} -D @0disoft/saylo-vite@latest @0disoft/saylo-typegen@latest`,
    ...(astro ? astroSteps : framework === 'sveltekit' ? [
      'Open /saylo after starting the dev server. The isolated route includes request-local SSR, hydration, language selection and an HTTP-only locale cookie.',
      'Edit locales/<locale>/saylo.json while the demo input and dialog are open. Existing routes and hooks are unchanged.',
    ] : framework === 'react' ? ['Open /saylo.html on the dev server; the isolated React demo has a provider, language selector and browser persistence.',
      'Build the isolated demo with vite build --config saylo.demo.config.mjs; output is dist-saylo-demo/.',
      'For your application, use SayloProvider/useI18n from src/saylo/react.tsx and createAppI18n from src/saylo/i18n.ts; the app owner disposes its instance.']
      : framework === 'vue' ? ['Open /saylo.html on the dev server to try typed translation and language selection in Vue.',
        'Build the isolated demo with vite build --config saylo.demo.config.mjs; output is dist-saylo-demo/.',
        'For your application, use createAppI18n from src/saylo/i18n.ts and app.use(createPlugin(store)) from src/saylo/vue.ts; dispose when the app unmounts.']
      : ['Create createAppI18n() from src/saylo/i18n.ts in your app owner; subscribe to store changes and call dispose() when unmounting. For SSR, create and dispose one instance per request.',
      "Try store.getSnapshot().t('saylo:greeting', { name: 'Saylo' })."]),
    'Run your existing dev/build commands. No route, provider, URL, or SEO code was rewritten.',
  ] };
}
