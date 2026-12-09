import { defineNuxtRouteMiddleware, useNuxtApp } from '#app';
import { resolveRequestLocale } from '@0disoft/saylo-core/runtime';
import { catalogSource } from 'virtual:saylo/lazy';
import { catalogRoute } from '../saylo.mjs';

export default defineNuxtRouteMiddleware(async to => {
  if (import.meta.server) return;
  const { isHydrating, $saylo } = useNuxtApp();
  if (isHydrating) return;
  const route = catalogRoute(to.path, to.query.lang);
  const manifest = catalogSource.readManifest();
  const locale = resolveRequestLocale(manifest, route.locale);
  await $saylo.setNamespaces(route.catalogNamespacesForRoute(route.routeId, manifest.availableNamespaces));
  if ($saylo.getSnapshot().locale !== locale) await $saylo.setLocale(locale);
});
