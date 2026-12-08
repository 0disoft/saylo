import { defineNuxtRouteMiddleware, useNuxtApp } from '#app';
import { catalogSource } from 'virtual:saylo/lazy';
import { catalogRoute } from '../saylo.mjs';

export default defineNuxtRouteMiddleware(async to => {
  if (import.meta.server) return;
  const { isHydrating, $saylo } = useNuxtApp();
  if (isHydrating) return;
  const { initialNamespaces, locale } = catalogRoute(to.path, to.query.lang, catalogSource);
  await $saylo.setNamespaces(initialNamespaces);
  if ($saylo.getSnapshot().locale !== locale) await $saylo.setLocale(locale);
});
