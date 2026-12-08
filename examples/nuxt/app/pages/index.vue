<script setup>
import { useI18n } from '../saylo.mjs';
const i18n = useI18n();
</script>

<template>
  <h1>{{ i18n.t('common:hello') }}</h1>
</template>
