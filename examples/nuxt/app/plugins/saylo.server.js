import { defineNuxtPlugin, useRequestURL, useState } from '#app';
import { prepareRequestI18n } from '@0disoft/saylo-core/runtime';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';
import { catalogRoute, createPlugin } from '../saylo.mjs';

export default defineNuxtPlugin({
  name: 'saylo',
  async setup(app) {
    const url = useRequestURL();
    const boot = useState('saylo-boot', () => '');
    const { instance, boot: serialized, dispose } = await prepareRequestI18n({
      ...catalogRoute(url.pathname, url.searchParams.get('lang')),
      catalogSource,
      createServer: ({ catalogSource, ...options }) => createRequestI18n(options, catalogSource),
    });
    try {
      app.hook('app:rendered', dispose);
      app.hook('app:error', dispose);
      boot.value = serialized;
      app.vueApp.use(createPlugin(instance));
      return { provide: { saylo: instance } };
    } catch (error) {
      dispose();
      throw error;
    }
  },
});
