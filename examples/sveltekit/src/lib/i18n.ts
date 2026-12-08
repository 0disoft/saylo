import { createSayloSvelte } from '@0disoft/saylo-svelte';
import { createBootClient } from '@0disoft/saylo-vite/client';
import type { AppSchema } from './generated';

// Only the typed context key is shared. Every layout creates its own instance.
export const { setSayloContext, getI18n } = createSayloSvelte<AppSchema>();

export const createBootInstance = createBootClient<AppSchema>;
