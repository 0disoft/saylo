<script setup>
import { useRoute } from '#app';
import { useI18n } from './saylo.mjs';

const route = useRoute();
const i18n = useI18n();
</script>

<template>
  <main :lang="i18n.locale">
    <nav aria-label="Navigation">
      <NuxtLink id="home" :to="{ path: '/', query: route.query }">{{ i18n.t('common:home') }}</NuxtLink>
      <NuxtLink id="about" :to="{ path: '/about', query: route.query }">{{ i18n.t('common:about') }}</NuxtLink>
      <NuxtLink id="english" :to="{ path: route.path, query: { lang: 'en' } }">English</NuxtLink>
      <NuxtLink id="french" :to="{ path: route.path, query: { lang: 'fr' } }">Français</NuxtLink>
    </nav>
    <NuxtPage />
  </main>
</template>

<style scoped>
main { max-width: 48rem; margin: 3rem auto; padding: 0 1rem; font-family: system-ui, sans-serif; }
nav { display: flex; flex-wrap: wrap; gap: 1rem; }
</style>
