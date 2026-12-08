import { defineNuxtPlugin, useState } from '#app';
import { createI18n, decodeBootSnapshot } from '@0disoft/saylo-core';
import { catalogSource } from 'virtual:saylo/lazy';
import { createPlugin } from '../saylo.mjs';

export default defineNuxtPlugin({
  name: 'saylo',
  setup(app) {
    const boot = useState('saylo-boot');
    const instance = createI18n({ catalogSource, initialSnapshot: decodeBootSnapshot(boot.value) });
    const pagehide = event => { if (!event.persisted) stop(); };
    const stop = () => {
      window.removeEventListener('pagehide', pagehide);
      instance.dispose();
    };
    try {
      app.vueApp.use(createPlugin(instance));
      app.vueApp.onUnmount(stop);
      window.addEventListener('pagehide', pagehide);
      if (import.meta.hot) import.meta.hot.dispose(stop);
      return { provide: { saylo: instance } };
    } catch (error) {
      stop();
      throw error;
    }
  },
});
