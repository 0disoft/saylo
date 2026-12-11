import { CatalogLoadError } from '@0disoft/saylo-core/runtime';
import { createHttpCatalogDeployment } from './http-catalog-deployment.js';
import type { HttpCatalogDeploymentOptions } from './http-catalog-deployment.js';
import type { CatalogReleaseContract, HttpCatalogActivationMetrics, HttpCatalogRelease } from './http-catalog-runtime.js';
import { timeoutDuration, untilAborted } from './scheduling.js';
import { cancelHttpResponse } from './http-catalog-read-budget.js';
import { pointerBodyLimit, readHttpCatalogPointer, resolveHttpCatalogPointerManifest } from './http-catalog-pointer-document.js';

export type { HttpCatalogActivationMetrics } from './http-catalog-source.js';

export interface HttpCatalogPointerRefreshEvent {
  readonly outcome: 'unchanged' | 'activated' | 'retained' | 'unavailable';
  /** Elapsed time spent reading and validating the pointer, in milliseconds. */
  readonly pointerMs: number;
  /** Elapsed time in deployment activation, when the pointer check reached it. */
  readonly activationMs?: number;
  /** Opt-in aggregate work for an activation that read release artifacts. */
  readonly activationMetrics?: HttpCatalogActivationMetrics;
  /** Elapsed time for the complete check, before observers run. */
  readonly durationMs: number;
  /** Code from a Saylo catalog error, when available. */
  readonly errorCode?: string;
}

export interface HttpCatalogPointerOptions extends Omit<HttpCatalogDeploymentOptions, 'onActivationMetrics'> {
  /** Deadline for reading the pointer, including its body. Defaults to 5000 ms. */
  readonly pointerTimeoutMs?: number;
  /** Maximum decoded bytes in the pointer response. Defaults to 64 KiB. */
  readonly maxPointerBytes?: number;
  /** Reuse the last selection until this interval has elapsed. Defaults to 0 (check on every selection). */
  readonly refreshIntervalMs?: number;
  /** Serve warm selections during refresh by default. Override per selection with background. */
  readonly backgroundRefresh?: boolean;
  /** Send the ETag of the last successfully activated pointer. Defaults to false. */
  readonly conditionalRequests?: boolean;
  /** Observe a failed check or activation. The last verified release remains available. */
  readonly onError?: (error: unknown) => void;
  /** Observe each completed check once. The manager does not await the observer. */
  readonly onRefresh?: (event: HttpCatalogPointerRefreshEvent) => void | Promise<void>;
  /** Include artifact work in onRefresh events when a release was verified or attempted. */
  readonly activationMetrics?: boolean;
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
  const { pointerTimeoutMs, maxPointerBytes, refreshIntervalMs = 0, backgroundRefresh = false, conditionalRequests = false, onError, onRefresh,
    activationMetrics = false, ...releaseOptions } = options;
  const timeout = pointerTimeoutMs === undefined ? 5000 : timeoutDuration(pointerTimeoutMs);
  const limit = pointerBodyLimit(maxPointerBytes);
  const interval = refreshIntervalMs === 0 ? 0 : timeoutDuration(refreshIntervalMs);
  const address = String(pointerUrl);
  const request = releaseOptions.fetch ?? globalThis.fetch.bind(globalThis);
  let measured: HttpCatalogActivationMetrics | undefined;
  const deployment = createHttpCatalogDeployment(contract, { ...releaseOptions,
    // A pointer owns only one activation. Its measurement is published before activate settles.
    ...(activationMetrics && onRefresh ? { onActivationMetrics: metrics => { measured = metrics; } } : {}) });
  let checking: Promise<HttpCatalogRelease | undefined> | undefined;
  let checkedAt = -Infinity;
  let verifiedEtag: string | undefined;

  function report(error: unknown) {
    try { onError?.(error); } catch { /* A diagnostic observer does not change release selection. */ }
  }

  function observe(outcome: HttpCatalogPointerRefreshEvent['outcome'], startedAt: number, activationAt?: number, error?: unknown) {
    if (!onRefresh) return;
    const finishedAt = performance.now();
    const event: HttpCatalogPointerRefreshEvent = Object.freeze({
      outcome, durationMs: finishedAt - startedAt, pointerMs: (activationAt ?? finishedAt) - startedAt,
      ...(activationAt === undefined ? {} : { activationMs: finishedAt - activationAt }),
      ...(measured === undefined ? {} : { activationMetrics: measured }),
      ...(error instanceof CatalogLoadError ? { errorCode: error.code } : {}),
    });
    // Publish after the in-flight promise has been assigned, even for synchronous failures.
    queueMicrotask(() => {
      try { void Promise.resolve(onRefresh(event)).catch(() => {}); }
      catch { /* A diagnostic observer does not change release selection. */ }
    });
  }

  async function check() {
    measured = undefined;
    const startedAt = performance.now();
    let activationAt: number | undefined;
    try {
      let pointer: URL;
      try { pointer = new URL(address); }
      catch { throw new CatalogLoadError('CATALOG_POINTER_URL', 'Catalog pointer needs an absolute HTTP(S) URL.'); }
      if (!['http:', 'https:'].includes(pointer.protocol) || pointer.username || pointer.password)
        throw new CatalogLoadError('CATALOG_POINTER_URL', 'Catalog pointer needs an absolute HTTP(S) URL.');
      const signal = AbortSignal.timeout(timeout);
      const pending = request(pointer, { cache: 'no-store', redirect: 'error', credentials: 'omit', signal,
        ...(verifiedEtag ? { headers: { 'If-None-Match': verifiedEtag } } : {}) });
      const response = await untilAborted(pending, signal, cancelHttpResponse);
      if (response.status === 304 && verifiedEtag) {
        observe('unchanged', startedAt);
        return deployment.readActive();
      }
      if (!response.ok) {
        void cancelHttpResponse(response);
        throw new CatalogLoadError('CATALOG_POINTER_STATUS', `Catalog release pointer returned HTTP ${response.status}.`);
      }
      const document = await readHttpCatalogPointer(response, limit, signal);
      signal.throwIfAborted();
      const manifest = resolveHttpCatalogPointerManifest(document, pointer);
      const previous = deployment.readActive();
      activationAt = performance.now();
      const release = await deployment.activate(manifest);
      const tag = conditionalRequests ? response.headers.get('etag') : null;
      verifiedEtag = tag && entityTag.test(tag) ? tag : undefined;
      observe(release === previous ? 'unchanged' : 'activated', startedAt, activationAt);
      return release;
    } catch (error) {
      observe(deployment.readActive() ? 'retained' : 'unavailable', startedAt, activationAt, error);
      report(error);
      return deployment.readActive();
    }
  }

  function refresh(): Promise<HttpCatalogRelease | undefined> {
    checking ??= check().finally(() => { checkedAt = performance.now(); checking = undefined; });
    return checking;
  }

  function select({ background = backgroundRefresh, waitUntil }: HttpCatalogSelectionOptions = {}): Promise<HttpCatalogRelease | undefined> {
    const active = deployment.readActive();
    const due = performance.now() - checkedAt >= interval;
    if (!background || !active) return checking ?? (due ? refresh() : Promise.resolve(active));
    if (!checking && due) {
      const task = refresh();
      try { waitUntil?.(task); }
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
