import type { BootClient, DevSyncState, LiveDiagnostic } from '@0disoft/saylo-vite/client';
import type { BootSnapshot } from '@0disoft/saylo-core';
import type { AppSchema } from './generated';

export function connectBootClient(options: {
  boot: BootSnapshot;
  client: BootClient<AppSchema>;
  hot?: NonNullable<ImportMeta['hot']>;
  manifestUrl?: string;
  onDiagnostic?: (value: LiveDiagnostic) => void;
  onSyncState?: (value: DevSyncState) => void;
}) {
  const { client, boot, manifestUrl, hot, onDiagnostic, onSyncState } = options;
  return client.connect({
    hot: manifestUrl ? undefined : hot,
    ...(onDiagnostic ? { onDiagnostic } : {}),
    ...(onSyncState ? { onSyncState } : {}),
    loadSource: signal => manifestUrl
      ? import('@0disoft/saylo-vite/http').then(async ({ openHttpCatalogRelease }) =>
        (await openHttpCatalogRelease(manifestUrl, { initialSnapshot: boot, signal })).catalogSource)
      : import('virtual:saylo/lazy').then(module => module.catalogSource),
  });
}
