import { prepareRequestBoot } from '@0disoft/saylo-core/runtime';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';
import { catalogNamespacesForRoute } from 'virtual:saylo/route-catalog-scopes';
import type { LayoutServerLoad } from './$types';
import type { AppSchema } from '#lib/generated.d.ts';

export const load: LayoutServerLoad = async ({ locals, url, route, request, setHeaders }) => {
  // SvelteKit must rerun this layout load when the URL locale changes during navigation.
  url.searchParams.get('locale');
  setHeaders({ 'cache-control': 'no-store' });
  const release = locals.sayloRelease;
  const scope = { catalogSource: release?.catalogSource ?? catalogSource, locale: locals.locale, routeId: route.id,
    catalogNamespacesForRoute, ...(release ? { signal: request.signal } : {}) };
  const revision = release?.catalogRevision;
  const prepared = await prepareRequestBoot<AppSchema>({ ...scope, ...(revision ? { revision } : {
    createServer: ({ catalogSource, ...options }) => createRequestI18n<AppSchema>(options, catalogSource),
  }) });
  if (process.env.SAYLO_CATALOG_BOOT_AUDIT === '1' && request.method === 'GET' && url.searchParams.get('__saylo_audit') === '1')
    locals.sayloAuditBoot = { manifestUrl: release?.manifestUrl ?? null, boot: prepared.boot };
  const data = { sayloBoot: prepared.boot, sayloLocale: prepared.locale, sayloRoute: route.id };
  if (prepared.format === 'revision' && release)
    return { ...data, sayloBootFormat: 'revision' as const, sayloManifestUrl: release.manifestUrl };
  return { ...data,
    ...(release ? { sayloManifestUrl: release.manifestUrl } : {}) };
};
