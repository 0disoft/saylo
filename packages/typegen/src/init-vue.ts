import { clientDemoFiles } from './init-demo.js';

export function vueFiles(viteFile: string): Readonly<Record<string, string>> {
  return {
    'src/saylo/vue.ts': `import { createSayloVue } from '@0disoft/saylo-vue';
import type { AppSchema } from './generated';

export const { createPlugin, provideI18n, useI18n, useI18nSelector } = createSayloVue<AppSchema>();
`,
    'src/saylo/SayloDemo.vue': `<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from './vue';

const i18n = useI18n();
const name = ref('Saylo');
const pending = ref<string>();
const error = ref('');

async function selectLocale(event: Event) {
  const locale = (event.currentTarget as HTMLSelectElement).value;
  pending.value = locale;
  error.value = '';
  try { await i18n.value.setLocale(locale); }
  catch (cause) { error.value = String(cause); }
  finally { pending.value = undefined; }
}
</script>

<template>
  <main :lang="i18n.locale">
    <label lang="en">
      Language
      <select id="saylo-locale" :disabled="pending !== undefined" :value="pending ?? i18n.locale" @change="selectLocale">
        <option v-for="locale in i18n.availableLocales" :key="locale" :value="locale">{{ locale }}</option>
      </select>
    </label>
    <label lang="en">Name <input id="saylo-name" v-model="name" /></label>
    <h1 id="saylo-greeting">{{ i18n.t('saylo:greeting', { name }) }}</h1>
    <p v-if="error" role="alert">{{ error }}</p>
  </main>
</template>
`,
    'src/saylo/demo.ts': `import { createApp } from 'vue';
import { createAppI18n } from './i18n';
import { createPlugin } from './vue';
import SayloDemo from './SayloDemo.vue';

const root = document.getElementById('saylo-demo');
if (!root) throw new Error('Missing Saylo demo root.');
const { store, dispose } = createAppI18n();
const app = createApp(SayloDemo).use(createPlugin(store));
try { app.mount(root); } catch (cause) { dispose(); throw cause; }

let stopped = false;
function stop() {
  if (stopped) return;
  stopped = true;
  window.removeEventListener('pagehide', onPageHide);
  try { app.unmount(); } finally { dispose(); }
}
function onPageHide(event: PageTransitionEvent) { if (!event.persisted) stop(); }
window.addEventListener('pagehide', onPageHide);
if (import.meta.hot) import.meta.hot.dispose(stop);
`,
    ...clientDemoFiles(viteFile, 'Vue', 'demo.ts'),
  };
}
