import { CatalogLoadError } from '@0disoft/saylo-core/runtime';
import type { CatalogReleaseContract } from './catalog-release.js';
import { readCatalogVerificationConcurrency, verifyCatalogPairs } from './catalog-release-preflight.js';
import type { CatalogVerificationOrder } from './catalog-release-preflight.js';
import { stageRevisionVerification } from './catalog-revision-verification.js';
import type { RevisionVerificationReceipt } from './catalog-revision-verification.js';
import { createActivationMeasurement } from './http-catalog-metrics.js';
import type { HttpCatalogActivationMetrics } from './http-catalog-metrics.js';
import { createActivationReadBudget, readActivationLimits } from './http-catalog-read-budget.js';
import type { HttpCatalogActivationReadLimits } from './http-catalog-read-budget.js';
import { openRelease, readReleaseAddress, stageDecodedCatalogs } from './http-catalog-runtime.js';
import type { Activation, CachedBlob, DecodedCatalogs, HttpCatalogRelease, HttpCatalogReleaseOptions } from './http-catalog-runtime.js';
import { timeoutDuration } from './scheduling.js';

export interface HttpCatalogDecodeCacheOptions {
  /** Maximum v2 blobs indexed per verified release. Defaults to 64. */
  readonly maxEntries?: number;
  /** Sum of encoded sizes indexed per verified release. Defaults to 4 MiB. */
  readonly maxEncodedBytes?: number;
}

export interface HttpCatalogConditionalBlobCacheOptions {
  /** Maximum number of blobs retained from the last verified release. Defaults to 64. */
  readonly maxEntries?: number;
  /** Maximum number of encoded bytes retained from the last verified release. Defaults to 4 MiB. */
  readonly maxEncodedBytes?: number;
}

export interface HttpCatalogIncrementalVerificationOptions {
  /** Maximum v3 index and catalog artifacts retained per release. Defaults to 64. */
  readonly maxEntries?: number;
  /** Maximum total encoded bytes retained per release. Defaults to 4 MiB. */
  readonly maxEncodedBytes?: number;
}

export interface HttpCatalogDeploymentOptions extends Omit<HttpCatalogReleaseOptions, 'contract' | 'initialSnapshot' | 'signal'> {
  /** Accept only revision-format releases. Other formats remain available by default. */
  readonly requiredReleaseFormat?: 'v3';
  /** Optional deadline for the manifest and all pairs together. Each request still has its own deadline. */
  readonly activationTimeoutMs?: number;
  /** Start translations after their own base is verified. Defaults to a barrier across all base catalogs. */
  readonly verificationOrder?: CatalogVerificationOrder;
  /** Maximum concurrent pair reads during activation, 1–32. Defaults to 8. */
  readonly verificationConcurrency?: number;
  /** Reuse live, immutable v2 catalogs after verifying the bytes again. False disables reuse. */
  readonly decodedCatalogCache?: HttpCatalogDecodeCacheOptions | false;
  /** Revalidate verified v2 blob bytes with strong ETags. Defaults to false. */
  readonly conditionalBlobCache?: HttpCatalogConditionalBlobCacheOptions | false;
  /** Reuse available verified v3 artifacts at their immutable URLs. Defaults to false. */
  readonly incrementalVerification?: HttpCatalogIncrementalVerificationOptions | false;
  /** Optional limits on streamed artifact bodies read by one server activation. */
  readonly activationReadLimits?: HttpCatalogActivationReadLimits;
  /** Observe work completed by each actual activation attempt. The observer is not awaited. */
  readonly onActivationMetrics?: (metrics: HttpCatalogActivationMetrics) => void | Promise<void>;
}

function cacheLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} must be a nonnegative safe integer.`);
  return value;
}

/** Keep the last verified source active. Requests holding an older release keep their pinned source. */
export function createHttpCatalogDeployment(contract: CatalogReleaseContract, options: HttpCatalogDeploymentOptions = {}) {
  const { requiredReleaseFormat, activationTimeoutMs, verificationOrder = 'base-first', verificationConcurrency, decodedCatalogCache = {},
    conditionalBlobCache = false, incrementalVerification = false, activationReadLimits, onActivationMetrics, ...release } = options;
  const readLimits = readActivationLimits(activationReadLimits);
  if (requiredReleaseFormat !== undefined && requiredReleaseFormat !== 'v3')
    throw new TypeError('requiredReleaseFormat must be v3.');
  if (verificationOrder !== 'base-first' && verificationOrder !== 'namespace')
    throw new TypeError('verificationOrder must be base-first or namespace.');
  const concurrency = readCatalogVerificationConcurrency(verificationConcurrency);
  const duration = activationTimeoutMs === undefined ? undefined : timeoutDuration(activationTimeoutMs);
  const maxDecodedEntries = decodedCatalogCache === false ? 0 : cacheLimit(decodedCatalogCache.maxEntries ?? 64, 'decodedCatalogCache.maxEntries');
  const maxEncodedBytes = decodedCatalogCache === false ? 0
    : cacheLimit(decodedCatalogCache.maxEncodedBytes ?? 4 * 1024 * 1024, 'decodedCatalogCache.maxEncodedBytes');
  const reuseDecoded = maxDecodedEntries > 0 && maxEncodedBytes > 0 && typeof WeakRef === 'function';
  const blobEntries = conditionalBlobCache === false ? 0
    : cacheLimit(conditionalBlobCache.maxEntries ?? 64, 'conditionalBlobCache.maxEntries');
  const blobBytes = conditionalBlobCache === false ? 0
    : cacheLimit(conditionalBlobCache.maxEncodedBytes ?? 4 * 1024 * 1024, 'conditionalBlobCache.maxEncodedBytes');
  const reuseBlobs = blobEntries > 0 && blobBytes > 0;
  const revisionEntries = incrementalVerification === false ? 0
    : cacheLimit(incrementalVerification.maxEntries ?? 64, 'incrementalVerification.maxEntries');
  const revisionBytes = incrementalVerification === false ? 0
    : cacheLimit(incrementalVerification.maxEncodedBytes ?? 4 * 1024 * 1024, 'incrementalVerification.maxEncodedBytes');
  const releaseOptions = { ...release, contract: structuredClone(contract) };
  let current: HttpCatalogRelease | undefined;
  let pending: AbortController | undefined;
  let decoded: DecodedCatalogs | undefined;
  let blobs: Map<string, CachedBlob> | undefined;
  let revisionReceipt: RevisionVerificationReceipt | undefined;
  return Object.freeze({
    readActive: () => current,
    async activate(value: string | URL, signal?: AbortSignal): Promise<HttpCatalogRelease> {
      signal?.throwIfAborted();
      const { url } = readReleaseAddress(value);
      const superseded = new CatalogLoadError('CATALOG_RELEASE_SUPERSEDED', 'A newer catalog activation was requested.');
      pending?.abort(superseded);
      pending = undefined;
      if (current?.manifestUrl === url.href) return current;
      const candidate = new AbortController();
      pending = candidate;
      const deadline = duration === undefined ? undefined : AbortSignal.timeout(duration);
      const lifetime = AbortSignal.any([candidate.signal, ...(signal ? [signal] : []), ...(deadline ? [deadline] : [])]);
      const metrics = onActivationMetrics ? createActivationMeasurement() : undefined;
      const staged = reuseDecoded ? stageDecodedCatalogs(decoded, maxDecodedEntries, maxEncodedBytes, metrics) : undefined;
      const stagedBlobs = reuseBlobs ? new Map<string, CachedBlob>() : undefined;
      let indexedBlobBytes = 0;
      const budget = readLimits ? createActivationReadBudget(readLimits, metrics) : undefined;
      const activation: Activation = { requiredReleaseFormat, budget, read: staged?.read, metrics };
      if (revisionEntries && revisionBytes)
        activation.revision = stageRevisionVerification(revisionReceipt, revisionEntries, revisionBytes, metrics);
      if (stagedBlobs) {
        if (metrics) { metrics.notModifiedResponses = 0; metrics.cachedBlobBytes = 0; }
        activation.blobs = { previous: blobs, stage(url, blob) {
          if (stagedBlobs.size >= blobEntries || blob.bytes.byteLength > blobBytes - indexedBlobBytes || stagedBlobs.has(url)) return;
          stagedBlobs.set(url, blob);
          indexedBlobBytes += blob.bytes.byteLength;
        } };
      }
      try {
        const release = await openRelease(url, { ...releaseOptions, signal: lifetime }, activation);
        await verifyCatalogPairs(release.catalogSource, lifetime, undefined,
          { order: verificationOrder, concurrency, ...(metrics ? { metrics } : {}),
            ...(release.catalogRevision && activation.revision ? { skipVerified: activation.revision.skip } : {}) });
        lifetime.throwIfAborted();
        decoded = staged?.next;
        blobs = stagedBlobs;
        revisionReceipt = release.catalogRevision ? activation.revision?.finish() : undefined;
        if (metrics && stagedBlobs) metrics.cachedBlobBytes = indexedBlobBytes;
        current = release;
        return release;
      } catch (error) {
        candidate.abort(error);
        if (deadline?.aborted && lifetime.reason === deadline.reason)
          throw new CatalogLoadError('TIMEOUT', 'Catalog release activation timed out.', { cause: error });
        throw error;
      } finally {
        // Pinned sources keep their own lazy loaders. Detach this activation's staging state.
        activation.budget = undefined;
        activation.read = undefined;
        activation.blobs = undefined;
        activation.metrics = undefined;
        activation.revision = undefined;
        if (pending === candidate) pending = undefined;
        if (onActivationMetrics && metrics) {
          const snapshot = Object.freeze({ ...metrics });
          queueMicrotask(() => {
            try { void Promise.resolve(onActivationMetrics(snapshot)).catch(() => {}); }
            catch { /* A metrics observer does not affect activation. */ }
          });
        }
      }
    },
  });
}
