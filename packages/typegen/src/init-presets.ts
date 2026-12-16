import { lstatSync } from 'node:fs';
import path from 'node:path';
import { assertSafePath } from './catalog-io.js';
import { astroFiles, astroSteps } from './init-astro.js';
import { reactFiles } from './init-react.js';
import { svelteKitFiles } from './init-sveltekit.js';
import { vueFiles } from './init-vue.js';

export interface InitPreset {
  config: 'vite' | 'astro';
  adapter?: 'react' | 'vue' | 'svelte';
  includeStore: boolean;
  bilingual: boolean;
  validate?(dependencies: Record<string, string>, root: string): void;
  files(options: { configFile: string; base: string; alternate: string }): Readonly<Record<string, string>>;
  steps: readonly string[];
}

export const initPresets = {
  vite: {
    config: 'vite', includeStore: true, bilingual: false,
    files: () => ({}),
    steps: [
      'Create createAppI18n() from src/saylo/i18n.ts in your app owner; subscribe to store changes and call dispose() when unmounting. For SSR, create and dispose one instance per request.',
      "Try store.getSnapshot().t('saylo:greeting', { name: 'Saylo' }).",
    ],
  },
  react: {
    config: 'vite', adapter: 'react', includeStore: true, bilingual: true,
    validate(dependencies) {
      if (!dependencies.react || !dependencies['react-dom'])
        throw new Error('The react preset requires an existing React 19 client app with react and react-dom.');
    },
    files: ({ configFile }) => reactFiles(configFile),
    steps: [
      'Open /saylo.html on the dev server; the isolated React demo has a provider, language selector and browser persistence.',
      'Build the isolated demo with vite build --config saylo.demo.config.mjs; output is dist-saylo-demo/.',
      'For your application, use SayloProvider/useI18n from src/saylo/react.tsx and createAppI18n from src/saylo/i18n.ts; the app owner disposes its instance.',
    ],
  },
  vue: {
    config: 'vite', adapter: 'vue', includeStore: true, bilingual: true,
    validate(dependencies) {
      if (!dependencies.vue || !dependencies['@vitejs/plugin-vue'])
        throw new Error('The vue preset requires an existing Vue 3 client app with vue and @vitejs/plugin-vue in its Vite config.');
    },
    files: ({ configFile }) => vueFiles(configFile),
    steps: [
      'Open /saylo.html on the dev server to try typed translation and language selection in Vue.',
      'Build the isolated demo with vite build --config saylo.demo.config.mjs; output is dist-saylo-demo/.',
      'For your application, use createAppI18n from src/saylo/i18n.ts and app.use(createPlugin(store)) from src/saylo/vue.ts; dispose when the app unmounts.',
    ],
  },
  svelte: {
    config:'vite', adapter:'svelte', includeStore:false, bilingual:false,
    validate(dependencies){if(!dependencies.svelte)throw new Error('Expected Svelte in dependencies.');},
    files:()=>({}),steps:[]
  },
  sveltekit: {
    config: 'vite', adapter: 'svelte', includeStore: false, bilingual: true,
    validate(dependencies, root) {
      if (!dependencies['@sveltejs/kit'] || !dependencies.svelte)
        throw new Error('The sveltekit preset requires an existing SvelteKit app with Svelte 5.');
      if (dependencies['@sveltejs/adapter-static'])
        throw new Error('The sveltekit SSR preset requires a server adapter, not adapter-static.');
      const routes = path.join(root, 'src/routes');
      assertSafePath(root, routes);
      if (!lstatSync(routes).isDirectory()) throw new Error('The sveltekit preset requires standard src/routes.');
    },
    files: svelteKitFiles,
    steps: [
      'Open /saylo after starting the dev server. The isolated route includes request-local SSR, hydration, language selection and an HTTP-only locale cookie.',
      'Edit locales/<locale>/saylo.json while the demo input and dialog are open. Existing routes and hooks are unchanged.',
    ],
  },
  astro: {
    config: 'astro', includeStore: false, bilingual: true,
    validate(dependencies) {
      if (!dependencies.astro) throw new Error('The astro preset requires an existing Astro app with astro installed.');
    },
    files: ({ base, alternate }) => astroFiles(base, alternate),
    steps: astroSteps,
  },
} satisfies Record<string, InitPreset>;

export type InitFramework = keyof typeof initPresets;
export const initFrameworks = Object.keys(initPresets);
