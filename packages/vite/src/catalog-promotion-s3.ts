import { randomUUID } from 'node:crypto';
import { CatalogLoadError } from '@0disoft/saylo-core';
import { assertPointer, assertPromotionArtifact, assertPromotionManifest, samePointer, stalePointer } from './catalog-promotion-pointer.js';
import type { CatalogPointer, CatalogPromotionStore } from './catalog-promotion-pointer.js';
import { pointerBodyLimit, readHttpCatalogPointer } from './http-catalog-pointer-document.js';
import { createActivationReadBudget } from './http-catalog-read-budget.js';
import { untilAborted } from './scheduling.js';

export interface S3CatalogPromotionStoreOptions {
  /** Absolute S3 data endpoint for the bucket and optional key prefix, with a trailing slash. */
  readonly baseUrl: string | URL;
  /** SigV4-authenticated fetch. It must preserve conditional headers and avoid automatic PUT retries. */
  readonly fetch: typeof globalThis.fetch;
  /** Per-request deadline including reading the body. Defaults to 10000 ms. */
  readonly timeoutMs?: number;
  /** Maximum decoded bytes in the pointer response. Defaults to 64 KiB. */
  readonly maxPointerBytes?: number;
}

const strongEtag = /^"[\x21\x23-\x7e\x80-\xff]*"$/;

function revision(response: Response) {
  const tag = response.headers.get('etag');
  if (tag === null || !strongEtag.test(tag))
    throw new CatalogLoadError('CATALOG_POINTER_ETAG', 'S3 did not return a strong catalog pointer ETag.');
  return tag;
}

const httpError = (action: string, status: number) =>
  new CatalogLoadError('CATALOG_S3_STATUS', `S3 ${action} returned HTTP ${status}.`);

function releaseResponse(response: Response) {
  void response.body?.cancel().catch(() => {});
}

/** Keep versioned release objects immutable and only conditionally PUT the deployment pointer. */
export function createS3CatalogPromotionStore(options: S3CatalogPromotionStoreOptions): CatalogPromotionStore {
  const base = new URL(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const limit = pointerBodyLimit(options.maxPointerBytes);
  const fetch = options.fetch;
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash ||
      !base.pathname.endsWith('/')) throw new TypeError('S3 catalog baseUrl must be an HTTP(S) directory URL.');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    throw new RangeError('S3 request timeoutMs must be a positive timer duration.');
  if (typeof fetch !== 'function') throw new TypeError('S3 catalog store requires an authenticated fetch function.');

  function request(path: string, init?: RequestInit, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(timeoutMs);
    const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const pending = fetch(new URL(path, base), { ...init, cache: 'no-store', redirect: 'error', credentials: 'omit',
      signal: lifetime });
    return { lifetime, response: untilAborted(pending, lifetime, releaseResponse) };
  }

  async function readS3Pointer(signal?: AbortSignal): Promise<{ pointer: CatalogPointer; operationId?: unknown }> {
    const pending = request('current.json', undefined, signal);
    const response = await pending.response;
    if (response.status === 404) {
      releaseResponse(response);
      return { pointer: { manifest: null, revision: null } };
    }
    if (!response.ok) {
      releaseResponse(response);
      throw httpError('pointer read', response.status);
    }
    const document = await readHttpCatalogPointer(response, limit, pending.lifetime);
    const value = document !== null && typeof document === 'object' && 'manifest' in document ? document : undefined;
    assertPromotionManifest(value?.manifest);
    return { pointer: { manifest: value.manifest, revision: revision(response) }, operationId: 'operationId' in value ? value.operationId : undefined };
  }

  async function confirmWrite(manifest: string, operationId: string, failure: unknown, conflict: boolean): Promise<CatalogPointer> {
    // Once a PUT was sent, reconcile with a fresh deadline even if its original signal expired.
    try {
      const observed = await readS3Pointer();
      if (observed.operationId === operationId && observed.pointer.manifest === manifest) return observed.pointer;
    } catch (error) {
      if (!conflict) throw new CatalogLoadError('CATALOG_POINTER_WRITE_UNKNOWN',
        'S3 pointer write could not be confirmed. Read the current pointer before making another plan.',
        { cause: new AggregateError([failure, error]) });
    }
    if (conflict) throw stalePointer();
    throw new CatalogLoadError('CATALOG_POINTER_WRITE_UNKNOWN',
      'S3 pointer write could not be confirmed. Read the current pointer before making another plan.', { cause: failure });
  }

  async function artifactResponse(relativePath: string, signal?: AbortSignal) {
    assertPromotionArtifact(relativePath);
    const pending = request(relativePath, undefined, signal);
    const response = await pending.response;
    if (response.ok) return { response, lifetime: pending.lifetime };
    releaseResponse(response);
    if (response.status !== 404) throw httpError('artifact read', response.status);
  }

  return {
    id: `s3:${base.href}`,
    async readPointer(signal) { return (await readS3Pointer(signal)).pointer; },
    async readArtifact(relativePath, signal) {
      const artifact = await artifactResponse(relativePath, signal);
      if (!artifact) return;
      const bytes = await createActivationReadBudget({ maxArtifactBytes: undefined, maxTotalBytes: undefined })
        .read(artifact.response, artifact.lifetime);
      return new Uint8Array(bytes);
    },
    async openArtifact(relativePath, signal) {
      const artifact = await artifactResponse(relativePath, signal);
      if (!artifact) return;
      const { response, lifetime } = artifact;
      return response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: lifetime })
        ?? new ReadableStream<Uint8Array>({ start: controller => controller.close() });
    },
    async compareAndSwap(expected, manifest, signal) {
      assertPointer(expected);
      assertPromotionManifest(manifest);
      const { pointer } = await readS3Pointer(signal);
      if (!samePointer(pointer, expected)) throw stalePointer();
      if (pointer.manifest === manifest) return pointer;
      const operationId = randomUUID();
      const conditional = pointer.revision === null ? { 'If-None-Match': '*' } : { 'If-Match': pointer.revision };
      signal?.throwIfAborted();
      let response: Response;
      try {
        response = await request('current.json', { method: 'PUT',
          headers: { ...conditional, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
          body: JSON.stringify({ manifest, operationId }) + '\n' }, signal).response;
      } catch (error) { return confirmWrite(manifest, operationId, error, false); }
      releaseResponse(response);
      if (response.ok) {
        try { return { manifest, revision: revision(response) }; }
        catch (error) { return confirmWrite(manifest, operationId, error, false); }
      }
      const status = response.status;
      const error = httpError('pointer write', status);
      if (status === 409 || status === 412 || (status === 404 && pointer.revision !== null))
        return confirmWrite(manifest, operationId, error, true);
      if (status === 408 || status >= 500) return confirmWrite(manifest, operationId, error, false);
      throw error;
    },
  };
}
