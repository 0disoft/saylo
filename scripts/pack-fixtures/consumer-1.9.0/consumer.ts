import { createI18n, decodeBootSnapshot, decodeRevisionBootSnapshot, hydrateRevisionI18n } from '@0disoft/saylo-core/runtime';
import { connectHttpCatalogRevision, openHttpCatalogRelease } from '@0disoft/saylo-vite/http';
import type { AppSchema } from './generated.js';

export async function restoreBoot(manifest: URL, encoded: string, fetch: typeof globalThis.fetch, revision: boolean) {
  if (revision) {
    const boot = decodeRevisionBootSnapshot(encoded);
    return hydrateRevisionI18n<AppSchema>(connectHttpCatalogRevision(manifest, boot, { fetch }), boot);
  }
  const boot = decodeBootSnapshot(encoded);
  const { catalogSource } = await openHttpCatalogRelease(manifest, { initialSnapshot: boot, fetch });
  return createI18n<AppSchema>({ initialSnapshot: boot, catalogSource });
}

export function translate(instance: Awaited<ReturnType<typeof restoreBoot>>) {
  return {
    greeting: instance.t('common:greeting', { name: 'Saylo' }),
    items: instance.t('common:items', { count: 0 }),
  };
}

export function checkTypes(instance: Awaited<ReturnType<typeof restoreBoot>>) {
  // @ts-expect-error Numeric plural arguments must retain their types.
  instance.t('common:items', { count: '0' });
  // @ts-expect-error A key outside the generated schema must be rejected.
  instance.t('common:missing');
}
