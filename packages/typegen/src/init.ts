import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createBaseSchema, parseCatalog } from '@0disoft/saylo-core';
import { assertSafePath } from './catalog-io.js';
import { resolveProjectConfig } from './config.js';
import { initFrameworks, initPresets, type InitFramework, type InitPreset } from './init-presets.js';
import { astroConfig } from './init-astro.js';
import { connectVite } from './init-vite.js';
import {v2Starter} from './init-v2.js';
import { declarationPath, markDeclaration } from './vite-declarations.js';
import { renderTypes } from './render.js';

export const initFrameworkError = `init framework must be ${initFrameworks.slice(0, -1).join(', ')} or ${initFrameworks.at(-1)}.`;
export function isInitFramework(value: string): value is InitFramework {
  return initFrameworks.some(framework => framework === value);
}

export interface InitOptions { readonly v2?:boolean; readonly routes?:boolean; readonly framework?: InitFramework }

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
    if (file.startsWith('vite.config.') || file.startsWith('astro.config.')) {
      const bytes = readFileSync(target);
      try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch (cause) { throw new Error('Invalid UTF-8 in ' + file, { cause }); }
    }
    return readFileSync(target, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/** Plan a bounded Vite integration, preserving all application and route code. */
export function planInit(directory: string, baseLocale = 'en', options: InitOptions = {}): InitPlan {
  if(options.routes&&!options.v2)throw new Error('--routes requires --v2.');
  const framework = options.framework ?? 'vite';
  if (!isInitFramework(framework)) throw new TypeError(initFrameworkError);
  if(framework==='svelte'&&!options.v2)throw new Error('Use --v2 for standalone Svelte.');
  const root = realpathSync(directory);
  const base = resolveProjectConfig({ localesDir: 'locales', baseLocale }, root).baseLocale;
  const packageSource = readInitFile(root, 'package.json');
  if (packageSource === null) throw new Error('init requires an existing Vite app with package.json.');
  const manifest = JSON.parse(packageSource) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; packageManager?: string };
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  const preset: InitPreset = initPresets[framework];
  const astro = preset.config === 'astro';
  if (!astro && !dependencies.vite) throw new Error('init requires Vite in dependencies or devDependencies.');
  preset.validate?.(dependencies, root);
  const candidates = ['ts', 'mts', 'js', 'mjs', 'cts', 'cjs'].map(extension => {
    const file = `${preset.config}.config.${extension}`;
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
    if (options.v2 && file === declarationPath && before !== null) {
      const normalized = before.replaceAll('\r\n', '\n');
      if (normalized === after || markDeclaration(normalized) === after) return;
    }
    if (before !== null) throw new Error(`init will not overwrite ${file}. Keep the existing integration or choose an empty integration path.`);
    changes.push({ file, before, after });
  };
  const catalog = JSON.stringify({ greeting: preset.bilingual && base.split('-')[0] === 'ko'
    ? '안녕하세요 {name}' : 'Hello {name}' }, null, 2) + '\n';
  if(options.v2){
    if(astro)throw new Error('Use the Astro content preset without --v2.');
    v2Starter(root,base,catalog,readInitFile(root,'saylo.registry.json'),add,preset.adapter,options.routes?viteFile:undefined);
  }else{
  const parsed = parseCatalog(catalog, { locale: base, namespace: 'saylo' });
  add('saylo.config.json', JSON.stringify({ format: 'saylo-project/v1', localesDir: 'locales', baseLocale: base,
    timeZone: 'UTC', typegen: { outFile: 'src/saylo/generated.d.ts' } }, null, 2) + '\n');
  add(`locales/${base}/saylo.json`, catalog);
  const alternate = base === 'en' ? 'ko' : 'en';
  if (preset.bilingual) {
    add(`locales/${alternate}/saylo.json`, JSON.stringify({ greeting: alternate === 'ko' ? '안녕하세요 {name}' : 'Hello {name}' }, null, 2) + '\n');
  }
  add('saylo.vite.mjs', `import { fileURLToPath } from 'node:url';
import saylo, { loadProjectConfig } from '@0disoft/saylo-vite';

export default saylo(loadProjectConfig(fileURLToPath(new URL('./saylo.config.json', import.meta.url))));
`);
  for (const [file, source] of Object.entries(preset.files({ configFile: viteFile, base, alternate }))) add(file, source);
  add('src/saylo/generated.d.ts', renderTypes([createBaseSchema(parsed)]));
  add('src/saylo/env.d.ts', `/// <reference types="vite/client" />
/// <reference types="@0disoft/saylo-vite/virtual" />
`);
  if (preset.includeStore) add('src/saylo/i18n.ts', `import { createStore } from '@0disoft/saylo-core';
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
  }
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
  const { adapter } = preset;
  return { root, changes, guards, nextSteps: [
    `${install} @0disoft/saylo-core@latest${adapter === undefined ? '' : ` @0disoft/saylo-${adapter}@latest`}`,
    `${install} -D @0disoft/saylo-vite@latest @0disoft/saylo-typegen@latest`,
    ...(options.routes?['Run saylo bindings --v2 --check, then vite build --config saylo.demo.config.mjs and vite preview --config saylo.demo.config.mjs. Open /saylo.html.']:[]),
    ...(options.v2?['Open /saylo.html and edit locales/'+base+'/saylo.json. Import createAppI18n from src/saylo/i18n.ts and dispose on unmount.']:preset.steps),
    'Run your existing dev/build commands. No route, provider, URL, or SEO code was rewritten.',
  ] };
}
