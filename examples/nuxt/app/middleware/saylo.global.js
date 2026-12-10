import { defineNuxtRouteMiddleware, useNuxtApp } from '#app';
import { resolveRequestLocale } from '@0disoft/saylo-core/runtime';
import { catalogRoute } from '../saylo.mjs';

const pendingNavigation = new WeakMap();

export default defineNuxtRouteMiddleware(async to => {
  if (import.meta.server) return;
  const { isHydrating, $saylo } = useNuxtApp();
  if (isHydrating) return;
  const route = catalogRoute(to.path, to.query.lang);
  const manifest = $saylo.getSnapshot();
  const locale = resolveRequestLocale(manifest, route.locale);
  const namespaces = route.catalogNamespacesForRoute(route.routeId, manifest.availableNamespaces);
  const navigation = new AbortController();
  pendingNavigation.get($saylo)?.abort();
  pendingNavigation.set($saylo, navigation);
  const { signal } = navigation;
  try {
    await $saylo.setNamespaces(namespaces, { signal });
    if (!signal.aborted && $saylo.getSnapshot().locale !== locale) await $saylo.setLocale(locale, { signal });
  } catch (error) {
    // A newer guard owns the route. Let Vue Router settle the obsolete navigation.
    if (!signal.aborted) throw error;
  } finally {
    if (pendingNavigation.get($saylo) === navigation) pendingNavigation.delete($saylo);
  }
});
