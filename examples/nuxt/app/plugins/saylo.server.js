import { defineNuxtPlugin, useRequestURL, useState } from '#app';
import { serializeBootSnapshot } from '@0disoft/saylo-core';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';
import { createPlugin, localeFor, scopeFor } from '../saylo.mjs';

export default defineNuxtPlugin({
  name: 'saylo',
  async setup(app) {
    const url = useRequestURL();
    const boot = useState('saylo-boot', () => '');
    const instance = await createRequestI18n({ locale: localeFor(url.searchParams.get('lang')),
      initialNamespaces: scopeFor(url.pathname, catalogSource) });
    try {
      app.hook('app:rendered', instance.dispose);
      app.hook('app:error', instance.dispose);
      boot.value = serializeBootSnapshot(instance.getBootSnapshot());
      app.vueApp.use(createPlugin(instance));
      return { provide: { saylo: instance } };
    } catch (error) {
      instance.dispose();
      throw error;
    }
  },
});
