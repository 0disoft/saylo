import { defineNuxtPlugin, useRequestEvent, useRequestURL, useState } from '#app';
import { useResponseHeader } from '#imports';
import { prepareRequestI18n } from '@0disoft/saylo-core/runtime';
import { createHttpCatalogPointer } from '@0disoft/saylo-vite/http-server';
import contract from 'virtual:saylo/catalog-release-contract';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';
import { catalogRoute, createPlugin } from '../saylo.mjs';

const pointerUrl = process.env.SAYLO_CATALOG_RELEASE_POINTER;
const pointer = contract && pointerUrl ? createHttpCatalogPointer(contract, pointerUrl, {
  requiredReleaseFormat: 'v3',
  onError(error) { console.warn('[saylo] Catalog release unavailable:', error instanceof Error ? error.message : String(error)); },
}) : undefined;

export default defineNuxtPlugin({
  name: 'saylo',
  async setup(app) {
    const url = useRequestURL();
    const audit = process.env.SAYLO_CATALOG_BOOT_AUDIT === '1' && url.searchParams.get('__saylo_audit') === '1'
      ? useRequestEvent() : undefined;
    const boot = useState('saylo-boot', () => '');
    const revisionUrl = useState('saylo-revision-url', () => null);
    if (pointer) useResponseHeader('cache-control').value = 'no-store';
    const release = await pointer?.select();
    const { instance, boot: serialized, dispose } = await prepareRequestI18n({
      ...catalogRoute(url.pathname, url.searchParams.get('lang')),
      ...(release ? {
        catalogSource: release.catalogSource,
        revision: release.catalogRevision,
      } : {
        catalogSource,
        createServer: ({ catalogSource, ...options }) => createRequestI18n(options, catalogSource),
      }),
    });
    try {
      app.hook('app:rendered', dispose);
      app.hook('app:error', dispose);
      boot.value = serialized;
      if (release) revisionUrl.value = release.manifestUrl;
      if (audit?.method === 'GET') audit.context.sayloAuditBoot = { manifestUrl: revisionUrl.value, boot: serialized };
      app.vueApp.use(createPlugin(instance));
      return { provide: { saylo: instance } };
    } catch (error) {
      dispose();
      throw error;
    }
  },
});
