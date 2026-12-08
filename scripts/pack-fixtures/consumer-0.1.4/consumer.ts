import { createI18n, createStore, decodeBootSnapshot, serializeBootSnapshot } from '@0disoft/saylo-core/runtime';
import type { I18n } from '@0disoft/saylo-core';
import { initialCatalogs } from 'virtual:saylo';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';
import type { AppSchema } from './generated.js';

export function createEager() {
  return createStore<AppSchema>({ baseLocale: 'en', locale: 'ja', fallbackLocales: ['fr'], catalogs: initialCatalogs });
}

export async function renderBoot(compact?: boolean) {
  const instance = await createRequestI18n<AppSchema>({ locale: 'ja', fallbackLocales: ['fr'] });
  try { return serializeBootSnapshot(instance.getBootSnapshot(), compact ? { compact } : undefined); }
  finally { instance.dispose(); }
}

export function rehydrate(json: string) {
  return createI18n<AppSchema>({ catalogSource, initialSnapshot: decodeBootSnapshot(json) });
}

export function checkTypes(instance: I18n<AppSchema>) {
  instance.t('demo:items', { count: 0 });
  // @ts-expect-error The base catalog requires a numeric count.
  instance.t('demo:items', { count: '0' });
  // @ts-expect-error The base catalog requires the argument object.
  instance.t('demo:items');
  // @ts-expect-error Unknown keys are rejected by generated declarations.
  instance.t('demo:missing');
}
