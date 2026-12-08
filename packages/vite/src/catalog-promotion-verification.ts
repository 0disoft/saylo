import { createHash } from 'node:crypto';
import { CatalogLoadError } from '@0disoft/saylo-core';
import { assertPromotionArtifact } from './catalog-promotion-pointer.js';
import type { CatalogPromotionStore } from './catalog-promotion.js';
import { timeoutDuration } from './scheduling.js';

export interface CatalogPromotionReadLimits {
  /** Maximum bytes received for one artifact, including the root. */
  readonly maxArtifactBytes?: number;
  /** Maximum bytes received across one verification attempt. */
  readonly maxTotalBytes?: number;
}

interface ReadCounts {
  storeReads: number;
  reusedReads: number;
  receivedBytes: number;
}

type VerificationStage = 'root' | 'profile' | 'catalogs' | 'policy';

interface VerificationResult extends Readonly<ReadCounts> {
  readonly failure?: { readonly stage: VerificationStage; readonly code: string; readonly artifact?: string };
}

export interface CatalogPromotionVerificationReport {
  readonly format: 'saylo-catalog-promotion-verification/v1';
  readonly manifest: string;
  readonly outcome: 'verified' | 'rejected';
  readonly durationMs: number;
  readonly root: VerificationResult;
  readonly profiles: readonly (VerificationResult & { readonly contractId: string })[];
}

export interface CatalogPromotionVerificationOptions {
  /** Optional cap on physical reads. Buffered adapters are checked after each read resolves. */
  readonly verificationReadLimits?: CatalogPromotionReadLimits;
  /** Optional verification deadline in milliseconds. Excludes pointer reads and writes. */
  readonly verificationTimeoutMs?: number;
  /** Observe one completed verification attempt, independently of the outcome of any pointer write. */
  readonly onVerification?: (report: CatalogPromotionVerificationReport) => void | Promise<void>;
}

const MAX_CACHE_ENTRIES = 128;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const counts = (): ReadCounts => ({ storeReads: 0, reusedReads: 0, receivedBytes: 0 });

function readLimits(limits?: CatalogPromotionReadLimits) {
  if (limits === undefined) return;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits))
    throw new TypeError('verificationReadLimits must be an object.');
  const { maxArtifactBytes, maxTotalBytes } = limits;
  for (const [name, value] of Object.entries({ maxArtifactBytes, maxTotalBytes })) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw new RangeError(`verificationReadLimits.${name} must be a nonnegative safe integer.`);
  }
  if (maxArtifactBytes !== undefined || maxTotalBytes !== undefined) return { maxArtifactBytes, maxTotalBytes };
}

export function createPromotionVerification(options: CatalogPromotionVerificationOptions & {
  readonly store: CatalogPromotionStore; readonly signal?: AbortSignal;
}, manifest: string) {
  const started = performance.now();
  const { store, onVerification } = options;
  const limits = readLimits(options.verificationReadLimits);
  const stop = new AbortController();
  const deadline = options.verificationTimeoutMs === undefined
    ? undefined : AbortSignal.timeout(timeoutDuration(options.verificationTimeoutMs));
  const signal = AbortSignal.any([stop.signal, ...(options.signal ? [options.signal] : []), ...(deadline ? [deadline] : [])]);
  let total = 0, cachedBytes = 0;
  const cache = new Map<string, { payload: unknown; byteLength: number }>();
  const pending = new Map<string, Promise<unknown>>();
  const paths = new WeakMap<object, string>();
  const root = counts();
  let rootFailure: VerificationResult['failure'];
  const profiles: CatalogPromotionVerificationReport['profiles'][number][] = [];

  function normalize(error: unknown): unknown {
    if (stop.signal.reason instanceof CatalogLoadError) return stop.signal.reason;
    if (deadline?.aborted && signal.reason === deadline.reason && !(error instanceof CatalogLoadError && error.code === 'TIMEOUT')) {
      const timeout = new CatalogLoadError('TIMEOUT', 'Catalog promotion verification timed out.', { cause: error });
      const path = error instanceof Error && paths.get(error);
      if (path) paths.set(timeout, path);
      return timeout;
    }
    return error;
  }

  function failure(error: unknown, stage: VerificationStage): NonNullable<VerificationResult['failure']> {
    const artifact = error instanceof Error ? paths.get(error) : undefined;
    const code = error instanceof CatalogLoadError ? error.code
      : deadline?.aborted && error === deadline.reason ? 'TIMEOUT' : 'CATALOG_VALIDATION';
    return { stage, code, ...(artifact === undefined ? {} : { artifact }) };
  }

  async function read(path: string, stats: ReadCounts, abort?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | undefined> {
    assertPromotionArtifact(path);
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(timeoutDuration()), ...(abort ? [abort] : [])]);
    let length = 0;
    function receive(bytes: number) {
      lifetime.throwIfAborted();
      length += bytes;
      total += bytes;
      stats.receivedBytes += bytes;
      const field = limits?.maxArtifactBytes !== undefined && length > limits.maxArtifactBytes ? 'maxArtifactBytes'
        : limits?.maxTotalBytes !== undefined && total > limits.maxTotalBytes ? 'maxTotalBytes' : undefined;
      if (field) {
        const error = new CatalogLoadError(field === 'maxArtifactBytes' ? 'CATALOG_ARTIFACT_LIMIT' : 'CATALOG_PROMOTION_LIMIT',
          `Catalog promotion exceeded verificationReadLimits.${field}.`);
        paths.set(error, path);
        stop.abort(error);
        throw error;
      }
    }
    try {
      lifetime.throwIfAborted();
      stats.storeReads++;
      if (limits && store.openArtifact) {
        const stream = await untilAborted(store.openArtifact(path, lifetime), lifetime, late => {
          void late?.cancel(lifetime.reason).catch(() => {});
        });
        if (!stream) { lifetime.throwIfAborted(); return; }
        return await readStream(stream, receive, lifetime);
      }
      const bytes = await untilAborted(store.readArtifact(path, lifetime), lifetime);
      lifetime.throwIfAborted();
      if (!bytes) return;
      receive(bytes.byteLength);
      return Uint8Array.from(bytes);
    } catch (cause) {
      const error = cause instanceof CatalogLoadError ? cause : new CatalogLoadError(
        lifetime.aborted ? lifetime.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED' : 'CATALOG_HTTP',
        lifetime.aborted ? 'Catalog release request expired or was cancelled.' : 'Unable to read the catalog release artifact.', { cause });
      if (!paths.has(error)) paths.set(error, path);
      throw error;
    }
  }

  async function verified(path: string, digest: string, stats: ReadCounts, abort?: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    abort?.throwIfAborted();
    const key = path + ':' + digest;
    const hit = cache.get(key);
    if (hit) {
      stats.reusedReads++;
      return hit.payload;
    }
    const active = pending.get(key);
    if (active) {
      stats.reusedReads++;
      const payload = await active;
      abort?.throwIfAborted();
      return payload;
    }
    const load = (async () => {
      const bytes = await read(path, stats, abort);
      try {
        if (!bytes) throw new CatalogLoadError('CATALOG_HTTP_STATUS', 'Catalog release request returned HTTP 404.');
        if (createHash('sha256').update(bytes).digest('hex') !== digest)
          throw new CatalogLoadError('CATALOG_INTEGRITY', 'Catalog release artifact does not match its SHA-256 address.');
        let payload: unknown;
        try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
        catch (cause) { throw new CatalogLoadError('CATALOG_HTTP', 'Unable to read the catalog release artifact.', { cause }); }
        if (bytes.byteLength <= MAX_CACHE_BYTES) {
          for (const [oldest, item] of cache) {
            if (cache.size < MAX_CACHE_ENTRIES && bytes.byteLength <= MAX_CACHE_BYTES - cachedBytes) break;
            cache.delete(oldest);
            cachedBytes -= item.byteLength;
          }
          cache.set(key, { payload, byteLength: bytes.byteLength });
          cachedBytes += bytes.byteLength;
        }
        return payload;
      } catch (error) {
        if (error instanceof Error) paths.set(error, path);
        throw error;
      }
    })();
    pending.set(key, load);
    try { return await load; } finally { pending.delete(key); }
  }

  return {
    signal, root, read, verified, normalize,
    async profile(contractId: string, verify: (stats: ReadCounts, stage: (next: VerificationStage) => void) => Promise<void>) {
      const stats = counts();
      let stage: VerificationStage = 'profile';
      try { await untilAborted(verify(stats, next => { stage = next; }), signal); }
      catch (error) {
        const rejected = normalize(error);
        profiles.push({ contractId, ...stats, failure: failure(rejected, stage) });
        throw rejected;
      }
      profiles.push({ contractId, ...stats });
    },
    report(outcome: 'verified' | 'rejected', error?: unknown) {
      stop.abort(error);
      if (outcome === 'rejected' && !profiles.some(profile => profile.failure)) rootFailure = failure(error, 'root');
      if (!onVerification) return;
      const report: CatalogPromotionVerificationReport = { format: 'saylo-catalog-promotion-verification/v1',
        manifest, outcome, durationMs: performance.now() - started,
        root: { ...root, ...(rootFailure === undefined ? {} : { failure: rootFailure }) }, profiles };
      try { void Promise.resolve(onVerification(report)).catch(() => {}); }
      catch { /* Verification observers do not change promotion outcomes. */ }
    },
  };
}

function untilAborted<T>(task: Promise<T>, signal: AbortSignal, discard?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void task.then(value => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) discard?.(value);
      else resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

async function readStream(stream: ReadableStream<Uint8Array>, receive: (length: number) => void, signal: AbortSignal) {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      receive(value.byteLength);
      if (value.byteLength) chunks.push(value);
      length += value.byteLength;
    }
    const result = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
    return result;
  } catch (cause) {
    void reader.cancel(cause).catch(() => {});
    throw cause;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
