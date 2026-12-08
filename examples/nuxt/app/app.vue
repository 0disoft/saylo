<script setup>
import { useRoute } from '#app';
import { computed } from 'vue';
import { catalogLinks } from './route-locales.mjs';
import { useI18n } from './saylo.mjs';

const route = useRoute();
const i18n = useI18n();
const links = computed(() => catalogLinks(route.path, route.query));
</script>

<template>
  <main :lang="i18n.locale">
    <nav aria-label="Navigation">
      <NuxtLink id="home" :to="links.page('/')">{{ i18n.t('common:home') }}</NuxtLink>
      <NuxtLink id="about" :to="links.page('/about')">{{ i18n.t('common:about') }}</NuxtLink>
      <NuxtLink id="english" :to="links.language('en')">English</NuxtLink>
      <NuxtLink id="french" :to="links.language('fr')">Français</NuxtLink>
    </nav>
    <NuxtPage />
  </main>
</template>

<style scoped>
main { max-width: 48rem; margin: 3rem auto; padding: 0 1rem; font-family: system-ui, sans-serif; }
nav { display: flex; flex-wrap: wrap; gap: 1rem; }
</style>
