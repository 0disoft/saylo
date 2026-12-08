import { createI18n } from '@0disoft/saylo-core/runtime';
import type { BootSnapshot, CatalogCacheOptions, CatalogSource, I18n, PrefetchingI18n, Schema } from '@0disoft/saylo-core';
import { createDevCatalogSource } from './catalog-source.js';
import type { DevCatalogSource } from './catalog-source.js';
import { connectLazyDev } from './lazy-connection.js';
import type { ConnectLazyDevOptions } from './lazy-connection.js';

export interface BootClientOptions extends Pick<ConnectLazyDevOptions, 'onDiagnostic' | 'onSyncState'> {
  readonly hot?: ImportMeta['hot'];
  readonly loadSource: (signal: AbortSignal) => CatalogSource | Promise<CatalogSource>;
}

export interface BootClientConnection {
  /** Resolves false if stopped before the source is ready. */
  readonly ready: Promise<boolean>;
  stop(): void;
}

export interface BootClient<S extends Schema> {
  readonly instance: I18n<S>;
  connect(options: BootClientOptions): BootClientConnection;
}

export interface PrefetchingBootClient<S extends Schema> extends BootClient<S> {
  readonly instance: PrefetchingI18n<S>;
}

/** Create a layout-owned instance from decoded SSR boot data. Connect it after mount. */
export function createBootClient<S extends Schema>(boot: BootSnapshot, options: CatalogCacheOptions = {}): PrefetchingBootClient<S> {
  let source: CatalogSource = {
    readManifest: () => boot.manifest,
    loadCatalog: async (locale, namespace) => boot.catalogOutcomes.find(outcome =>
      outcome.key.locale === locale && outcome.key.namespace === namespace)
      ?? { status: 'failed', code: 'SSR_SCOPE', message: 'Catalog is outside the prepared SSR scope.' },
  };
  const instance = createI18n<S>({ ...options, initialSnapshot: boot, catalogSource: {
    readManifest: () => source.readManifest(),
    loadCatalog: (locale, namespace, signal) => source.loadCatalog(locale, namespace, signal),
  } });
  let stopCurrent: (() => void) | undefined;

  return { instance, connect(options) {
    const previous = stopCurrent;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let owned: DevCatalogSource | undefined;
    let disconnect: (() => void) | undefined;
    const stop = () => {
      if (signal.aborted) return;
      if (stopCurrent === stop) stopCurrent = undefined;
      forgetDispose();
      lifetime.abort();
      try { disconnect?.(); } finally { owned?.dispose(); }
    };
    const forgetDispose = instance.onDispose(stop);
    stopCurrent = stop;

    const stopped = new Promise<false>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }));
    const binding = Promise.resolve().then(async () => {
      if (signal.aborted) return false;
      const { hot, onDiagnostic, onSyncState } = options;
      if (hot) {
        const current = instance.getBootSnapshot();
        owned = createDevCatalogSource(current.manifest, current.catalogOutcomes, { hot });
      }
      const next = owned ?? await options.loadSource(signal);
      if (signal.aborted) return false;
      source = next;
      if (owned) {
        const release = connectLazyDev(instance, { catalogSource: owned,
          ...(onDiagnostic ? { onDiagnostic } : {}), ...(onSyncState ? { onSyncState } : {}) });
        if (signal.aborted) { release(); return false; }
        disconnect = release;
      }
      await instance.refresh({ signal });
      return !signal.aborted;
    });
    const ready = Promise.race([binding, stopped]).catch(error => {
      try { stop(); }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'SSR boot connection and cleanup failed.', { cause: error }); }
      throw error;
    });
    try { previous?.(); }
    catch (error) { stop(); throw error; }
    return { ready, stop };
  } };
}
