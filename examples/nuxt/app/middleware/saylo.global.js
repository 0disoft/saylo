import { defineNuxtRouteMiddleware, useNuxtApp } from '#app';
import { catalogSource } from 'virtual:saylo/lazy';
import { localeFor, scopeFor } from '../saylo.mjs';

export default defineNuxtRouteMiddleware(async to => {
  if (import.meta.server) return;
  const { isHydrating, $saylo } = useNuxtApp();
  if (isHydrating) return;
  await $saylo.setNamespaces(scopeFor(to.path, catalogSource));
  const locale = localeFor(to.query.lang);
  if ($saylo.getSnapshot().locale !== locale) await $saylo.setLocale(locale);
});
