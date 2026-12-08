import { createRevisionI18n, serializeBootSnapshot, serializeRevisionBootSnapshot } from '@0disoft/saylo-core';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';
import { catalogNamespacesForRoute } from 'virtual:saylo/route-catalog-scopes';
import type { LayoutServerLoad } from './$types';
import type { AppSchema } from '#lib/generated.d.ts';

export const load: LayoutServerLoad = async ({ locals, url, route, request, setHeaders }) => {
  // SvelteKit must rerun this layout load when the URL locale changes during navigation.
  url.searchParams.get('locale');
  setHeaders({ 'cache-control': 'no-store' });
  const release = locals.sayloRelease;
  const source = release?.catalogSource ?? catalogSource;
  const scope = { locale: locals.locale, initialNamespaces: catalogNamespacesForRoute(route.id, source.readManifest().availableNamespaces) };
  const revision = release?.catalogRevision;
  if (release && revision) {
    const instance = await createRevisionI18n<AppSchema>({ ...scope, revision, signal: request.signal });
    try {
      return { sayloBoot: serializeRevisionBootSnapshot(instance.getRevisionBootSnapshot()), sayloBootFormat: 'revision' as const,
        sayloLocale: scope.locale, sayloRoute: route.id, sayloManifestUrl: release.manifestUrl };
    } finally { instance.dispose(); }
  }
  const instance = release ? await createRequestI18n<AppSchema>({ ...scope, signal: request.signal }, source)
    : await createRequestI18n<AppSchema>(scope);
  try {
    const boot = instance.getBootSnapshot();
    return { sayloBoot: serializeBootSnapshot(boot), sayloLocale: boot.locale, sayloRoute: route.id,
      ...(release ? { sayloManifestUrl: release.manifestUrl } : {}) };
  }
  finally { instance.dispose(); }
};
