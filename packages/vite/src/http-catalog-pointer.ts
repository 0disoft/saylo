import { CatalogLoadError } from '@0disoft/saylo-core/runtime';
import { createHttpCatalogDeployment } from './http-catalog-source.js';
import type { CatalogReleaseContract, HttpCatalogDeploymentOptions, HttpCatalogRelease } from './http-catalog-source.js';
import { timeoutDuration } from './scheduling.js';

export interface HttpCatalogPointerOptions extends HttpCatalogDeploymentOptions {
  /** Deadline for reading the pointer, including its body. Defaults to 5000 ms. */
  readonly pointerTimeoutMs?: number;
  /** Reuse the last selection until this interval has elapsed. Defaults to 0 (check on every selection). */
  readonly refreshIntervalMs?: number;
  /** Send the ETag of the last successfully activated pointer. Defaults to false. */
  readonly conditionalRequests?: boolean;
  /** Observe a failed check or activation. The last verified release remains available. */
  readonly onError?: (error: unknown) => void;
}

export interface HttpCatalogSelectionOptions {
  /** Serve the active release while the pointer is checked. Cold selections still wait. */
  readonly background?: boolean;
  /** Keep a newly started background check alive on hosts with request-scoped execution. */
  readonly waitUntil?: (task: Promise<HttpCatalogRelease | undefined>) => void;
}

const entityTag = /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/;

/** Manage one trusted deployment pointer. Create one instance per pointer URL and app contract. */
export function createHttpCatalogPointer(contract: CatalogReleaseContract, pointerUrl: string | URL,
  options: HttpCatalogPointerOptions = {}) {
  const { pointerTimeoutMs, refreshIntervalMs = 0, conditionalRequests = false, onError, ...releaseOptions } = options;
  const timeout = pointerTimeoutMs === undefined ? 5000 : timeoutDuration(pointerTimeoutMs);
  const interval = refreshIntervalMs === 0 ? 0 : timeoutDuration(refreshIntervalMs);
  const address = String(pointerUrl);
  const request = releaseOptions.fetch ?? globalThis.fetch.bind(globalThis);
  const deployment = createHttpCatalogDeployment(contract, releaseOptions);
  let checking: Promise<HttpCatalogRelease | undefined> | undefined;
  let checkedAt = -Infinity;
  let verifiedEtag: string | undefined;

  function report(error: unknown) {
    try { onError?.(error); } catch { /* A diagnostic observer does not change release selection. */ }
  }

  async function check() {
    try {
      let pointer: URL;
      try { pointer = new URL(address); }
      catch { throw new CatalogLoadError('CATALOG_POINTER_URL', 'Catalog pointer needs an absolute HTTP(S) URL.'); }
      if (!['http:', 'https:'].includes(pointer.protocol) || pointer.username || pointer.password)
        throw new CatalogLoadError('CATALOG_POINTER_URL', 'Catalog pointer needs an absolute HTTP(S) URL.');
      const signal = AbortSignal.timeout(timeout);
      const response = await request(pointer, { cache: 'no-store', redirect: 'error', credentials: 'omit', signal,
        ...(verifiedEtag ? { headers: { 'If-None-Match': verifiedEtag } } : {}) });
      if (response.status === 304 && verifiedEtag) return deployment.readActive();
      if (!response.ok) {
        try { await response.body?.cancel(); } catch { /* The HTTP status remains authoritative. */ }
        throw new CatalogLoadError('CATALOG_POINTER_STATUS', `Catalog release pointer returned HTTP ${response.status}.`);
      }
      const document = await response.json() as { manifest?: unknown } | null;
      signal.throwIfAborted();
      if (typeof document?.manifest !== 'string')
        throw new CatalogLoadError('CATALOG_POINTER_FORMAT', 'Catalog release pointer needs a manifest URL.');
      const manifest = new URL(document.manifest, pointer);
      if (manifest.origin !== pointer.origin)
        throw new CatalogLoadError('CATALOG_POINTER_ORIGIN', 'Catalog release manifest must share the pointer origin.');
      const release = await deployment.activate(manifest);
      const tag = conditionalRequests ? response.headers.get('etag') : null;
      verifiedEtag = tag && entityTag.test(tag) ? tag : undefined;
      return release;
    } catch (error) {
      report(error);
      return deployment.readActive();
    }
  }

  function refresh(): Promise<HttpCatalogRelease | undefined> {
    checking ??= check().finally(() => { checkedAt = performance.now(); checking = undefined; });
    return checking;
  }

  function select(options: HttpCatalogSelectionOptions = {}): Promise<HttpCatalogRelease | undefined> {
    const active = deployment.readActive();
    const due = performance.now() - checkedAt >= interval;
    if (!options.background || !active) return checking ?? (due ? refresh() : Promise.resolve(active));
    if (!checking && due) {
      const task = refresh();
      try { options.waitUntil?.(task); }
      catch (error) {
        report(error);
        return task;
      }
    }
    return Promise.resolve(active);
  }

  return Object.freeze({
    readActive: deployment.readActive,
    refresh,
    select,
  });
}
