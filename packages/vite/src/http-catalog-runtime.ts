import { CatalogLoadError, createBaseSchema, decodeCatalog, validateCatalogManifest } from '@0disoft/saylo-core/runtime';
import type { BootSnapshot, RevisionBootSnapshot, CatalogRevision, CatalogOutcome, CatalogSource, CompactCatalog, ParsedCatalog } from '@0disoft/saylo-core/runtime';
import { catalogId, matches } from './catalog-outcome.js';
import { assertReleaseCompatibility, readCatalogReleaseDocument, readCatalogReleasePairs } from './catalog-release.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { catalogArtifactUrl, releaseManifestDigest, releaseManifestPath } from './catalog-release-layout.js';
import { readCatalogVerificationConcurrency, verifyCatalogPairs } from './catalog-release-preflight.js';
import type { CatalogVerificationOrder } from './catalog-release-preflight.js';
import { timeoutDuration } from './scheduling.js';
import { createStaticCatalogSource } from './static-catalog-source.js';
import { createActivationMeasurement, measureCatalogStage } from './http-catalog-metrics.js';
import type { ActivationMeasurement, HttpCatalogActivationMetrics } from './http-catalog-metrics.js';

import { openRevisionPayload, scopeVerifiedRevision } from './http-catalog-revision.js';
import { isRevisionDocument } from './catalog-revision-document.js';
import { stageRevisionVerification } from './catalog-revision-verification.js';
import type { RevisionVerificationReceipt } from './catalog-revision-verification.js';
import { createActivationReadBudget, readActivationLimits } from './http-catalog-read-budget.js';
import type { HttpCatalogActivationReadLimits } from './http-catalog-read-budget.js';

export type { HttpCatalogActivationReadLimits } from './http-catalog-read-budget.js';
export type { CatalogReleaseContract } from './catalog-release.js';
export type { HttpCatalogActivationMetrics } from './http-catalog-metrics.js';

export interface HttpCatalogReleaseOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly maxCachedCatalogs?: number;
  readonly contract?: CatalogReleaseContract;
  /** SSR boot supplies the exact manifest and already loaded pairs to the browser. */
  readonly initialSnapshot?: BootSnapshot;
  readonly signal?: AbortSignal;
}

export interface HttpCatalogRelease {
  readonly manifestUrl: string;
  readonly catalogSource: CatalogSource;
  /** Present for a revision-format release. Use it to build a scoped SSR boot snapshot. */
  readonly catalogRevision?: CatalogRevision;
}

type RevisionReleaseOptions = Omit<HttpCatalogReleaseOptions, 'initialSnapshot'> & { readonly contractId?: string };
type AuditCacheOptions = { readonly cacheAuditArtifacts?: boolean };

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

type DecodedCatalogs = ReadonlyMap<string, WeakRef<ParsedCatalog>>;
interface CachedBlob {
  readonly bytes: ArrayBuffer;
  readonly etag: string;
}
interface BlobRevalidation {
  readonly previous: ReadonlyMap<string, CachedBlob> | undefined;
  stage(url: string, blob: CachedBlob): void;
}
interface Activation {
  readonly requiredReleaseFormat: HttpCatalogDeploymentOptions['requiredReleaseFormat'];
  budget: ReturnType<typeof createActivationReadBudget> | undefined;
  blobs?: BlobRevalidation | undefined;
  read: ((url: string, bytes: ArrayBuffer) => ParsedCatalog) | undefined;
  metrics: ActivationMeasurement | undefined;
  revision?: ReturnType<typeof stageRevisionVerification> | undefined;
}

function address(value: string | URL) {
  const url = new URL(value);
  const digest = releaseManifestDigest(url.pathname);
  if (!digest || !['https:', 'http:'].includes(url.protocol) || url.search || url.hash || url.username || url.password)
    throw new CatalogLoadError('CATALOG_RELEASE_URL', 'Catalog release URL must be an absolute HTTP(S) URL ending in /<sha256>/manifest.json.');
  return { url, digest };
}

const strongEtag = /^"[\x21\x23-\x7e\x80-\xff]*"$/;

function reusableEtag(response: Response) {
  const etag = response.headers.get('etag');
  const vary = response.headers.get('vary');
  if (!etag || !strongEtag.test(etag) ||
      response.headers.get('cache-control')?.split(',').some(value => value.trim().toLowerCase() === 'no-store') ||
      (vary && vary.split(',').some(value => value.trim().toLowerCase() !== 'accept-encoding'))) return;
  return etag;
}

async function matchesDigest(bytes: ArrayBuffer, digest: string, signal?: AbortSignal, metrics?: ActivationMeasurement) {
  const started = metrics ? performance.now() : undefined;
  try {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    signal?.throwIfAborted();
    return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('') === digest;
  } finally {
    if (metrics && started !== undefined) metrics.integrityMs += performance.now() - started;
  }
}

async function readArtifact(url: URL, digest: string, request: typeof fetch, signal?: AbortSignal,
  metrics?: ActivationMeasurement, revalidation?: BlobRevalidation, budget?: Activation['budget']): Promise<ArrayBuffer> {
  const urlKey = url.href;
  const cached = revalidation?.previous?.get(urlKey);

  async function download(etag?: string) {
    signal?.throwIfAborted();
    const started = metrics ? performance.now() : undefined;
    if (metrics) metrics.requests++;
    try {
      const response = await request(url, { signal: signal ?? null, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        ...(revalidation ? { cache: 'no-store' as const } : {}),
        ...(etag ? { headers: { 'If-None-Match': etag } } : {}) });
      if (response.status === 304 && revalidation) {
        if (metrics) metrics.notModifiedResponses = (metrics.notModifiedResponses ?? 0) + 1;
        return { response };
      }
      if (!response.ok) {
        try { await response.body?.cancel(); } catch { /* Keep the HTTP status. */ }
        throw new CatalogLoadError('CATALOG_HTTP_STATUS', `Catalog release request returned HTTP ${response.status}.`);
      }
      const bytes = await (budget ? budget.read(response, signal) : response.arrayBuffer());
      if (metrics && !budget) metrics.receivedBytes += bytes.byteLength;
      return { response, bytes };
    } finally {
      if (metrics && started !== undefined) metrics.downloadMs += performance.now() - started;
    }
  }

  try {
    let downloaded = await download(cached?.etag);
    if (downloaded.response.status === 304) {
      const tag = reusableEtag(downloaded.response);
      if (cached && tag === cached.etag && downloaded.response.body === null &&
          await matchesDigest(cached.bytes, digest, signal, metrics)) {
        revalidation?.stage(urlKey, cached);
        return cached.bytes;
      }
      try { await downloaded.response.body?.cancel(); } catch { /* Retry without the validator. */ }
      downloaded = await download();
    }
    const { bytes, response } = downloaded;
    if (!bytes) throw new CatalogLoadError('CATALOG_HTTP_STATUS', 'Catalog release request returned HTTP 304 without a verified representation.');
    if (!await matchesDigest(bytes, digest, signal, metrics))
      throw new CatalogLoadError('CATALOG_INTEGRITY', 'Catalog release artifact does not match its SHA-256 address.');
    if (revalidation && response.status === 200) {
      const etag = reusableEtag(response);
      if (etag) revalidation.stage(urlKey, { bytes, etag });
    }
    return bytes;
  } catch (cause) {
    if (cause instanceof CatalogLoadError) throw cause;
    if (signal?.aborted) throw new CatalogLoadError(signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED',
      'Catalog release request expired or was cancelled.', { cause });
    throw new CatalogLoadError('CATALOG_HTTP', 'Unable to read the catalog release artifact.', { cause });
  }
}

function parseArtifact(bytes: ArrayBuffer, metrics?: ActivationMeasurement): unknown {
  try { return measureCatalogStage(metrics, 'decodeMs', () => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
  catch (cause) { throw new CatalogLoadError('CATALOG_HTTP', 'Unable to read the catalog release artifact.', { cause }); }
}

function decodeArtifact(catalog: CompactCatalog, metrics?: ActivationMeasurement): ParsedCatalog {
  const decoded = measureCatalogStage(metrics, 'decodeMs', () => decodeCatalog(catalog));
  if (metrics) metrics.decodedCatalogs++;
  return decoded;
}

function cacheLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} must be a nonnegative safe integer.`);
  return value;
}

function stageDecodedCatalogs(previous: DecodedCatalogs | undefined, maxEntries: number, maxEncodedBytes: number,
  metrics?: ActivationMeasurement) {
  const next = new Map<string, WeakRef<ParsedCatalog>>();
  let indexedBytes = 0;
  return { next, read(url: string, bytes: ArrayBuffer) {
    const cached = previous?.get(url)?.deref();
    if (cached && metrics) metrics.reusedCatalogs++;
    const catalog = cached ?? decodeArtifact(parseArtifact(bytes, metrics) as CompactCatalog, metrics);
    if (next.size < maxEntries && bytes.byteLength <= maxEncodedBytes - indexedBytes && !next.has(url)) {
      indexedBytes += bytes.byteLength;
      next.set(url, new WeakRef(catalog));
    }
    return catalog;
  } };
}

/** Open exactly one immutable release. Opening only fetches the manifest, not the pairs. */
export function openHttpCatalogRelease(manifestUrl: string | URL, options: HttpCatalogReleaseOptions = {}): Promise<HttpCatalogRelease> {
  return openRelease(manifestUrl, options);
}

/** Open just the immutable root; namespace indexes and pairs are read on demand. */
export function openHttpCatalogRevision(manifestUrl: string | URL, options: RevisionReleaseOptions = {}): Promise<CatalogRevision> {
  return openPinnedRevision(manifestUrl, options);
}

async function openPinnedRevision(manifestUrl: string | URL, options: RevisionReleaseOptions & AuditCacheOptions): Promise<CatalogRevision> {
  const { payload, openRevision } = await readRelease(manifestUrl, options);
  if (!isRevisionDocument(payload))
    throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'A pinned revision requires a v3 catalog release.');
  return openRevision(options.contractId);
}

/** Keep the verified v3 artifacts for one audit target, with no cache shared across targets. */
export async function openHttpCatalogAuditRelease(manifestUrl: string | URL, options: RevisionReleaseOptions):
  Promise<{ readonly catalogSource?: CatalogSource; readonly catalogRevision?: CatalogRevision }> {
  if (options.contractId === undefined) return openRelease(manifestUrl, options);
  return { catalogRevision: await openPinnedRevision(manifestUrl, { ...options, cacheAuditArtifacts: true }) };
}

/** Create a lazy, pinned browser handle using the trusted SSR root and contract metadata. */
export function connectHttpCatalogRevision(manifestUrl: string | URL, boot: RevisionBootSnapshot,
  options: Omit<HttpCatalogReleaseOptions, 'initialSnapshot'> = {}): CatalogRevision {
  const { url, digest } = address(manifestUrl);
  if (digest !== boot.releaseId)
    throw new CatalogLoadError('CATALOG_BOOT_RELEASE', 'Browser manifest address differs from the SSR release.');
  let opened: Promise<CatalogRevision> | undefined;
  return Object.freeze({
    releaseId: boot.releaseId, contractId: boot.contractId, namespaces: boot.namespaces,
    async openScope(names, signal) {
      opened ??= openHttpCatalogRevision(url, { ...options, contractId: boot.contractId }).then(revision => {
        if (JSON.stringify(revision.namespaces) !== JSON.stringify(boot.namespaces))
          throw new CatalogLoadError('CATALOG_BOOT_RELEASE', 'Browser namespace directory differs from the SSR release.');
        return revision;
      }).catch(error => { opened = undefined; throw error; });
      const revision = await opened;
      return revision.openScope(names, signal);
    },
  } satisfies CatalogRevision);
}

async function readRelease(manifestUrl: string | URL, options: HttpCatalogReleaseOptions & AuditCacheOptions, activation?: Activation) {
  const { url, digest } = address(manifestUrl);
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = timeoutDuration(options.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const metrics = activation?.metrics;
  const payload = parseArtifact(await readArtifact(url, digest, request, signal, metrics, undefined, activation?.budget), metrics);
  // Each released source can still supply the artifacts it relied on during
  // preflight, including after the decoded catalog LRU evicts them.
  const retained = activation?.revision?.artifacts;
  const openRevision = (contractId?: string) => openRevisionPayload(payload, url, digest, async (asset, hash, abort, blob) => {
    abort?.throwIfAborted();
    const staging = activation?.revision;
    const cached = staging ? staging.read(asset.href) : retained?.get(asset.href);
    if (cached) return { payload: cached.payload, byteLength: cached.bytes.byteLength };
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = abort ? AbortSignal.any([abort, deadline]) : deadline;
    const metrics = activation?.metrics;
    const bytes = await readArtifact(asset, hash, request, signal, metrics, blob ? activation?.blobs : undefined,
      activation?.budget);
    const parsed = parseArtifact(bytes, metrics);
    signal.throwIfAborted();
    staging?.keep(asset.href, { bytes, payload: parsed });
    return { payload: parsed, byteLength: bytes.byteLength };
  }, { ...options, timeoutMs, ...(contractId === undefined ? {} : { contractId }),
    ...(activation?.revision ? { recordPair: (key, file, base) => activation.revision?.record(key, file, base) } : {}) });
  return { url, digest, request, timeoutMs, metrics, payload, openRevision };
}

async function openRelease(manifestUrl: string | URL, options: HttpCatalogReleaseOptions,
  activation?: Activation): Promise<HttpCatalogRelease> {
  const { url, digest, request, timeoutMs, metrics, payload, openRevision } = await readRelease(manifestUrl, options, activation);
  if (isRevisionDocument(payload)) {
    if (options.initialSnapshot)
      throw new CatalogLoadError('CATALOG_BOOT_RELEASE', 'A v3 release requires a revision boot snapshot.');
    const revision = await openRevision();
    const catalogSource = await revision.openScope(revision.namespaces, options.signal);
    // SSR scopes reuse the same verified release cache as the deployment. Browsers still open only their scopes.
    const catalogRevision = scopeVerifiedRevision(revision, catalogSource);
    return Object.freeze({ manifestUrl: url.href, catalogSource, catalogRevision });
  }
  if (options.contract?.messageProject)
    throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'A managed catalog contract requires v3 releases.');
  if (activation?.requiredReleaseFormat === 'v3')
    throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'This catalog deployment requires v3 releases.');
  const { format, manifest, boot, pairs } = measureCatalogStage(metrics, 'validationMs', () => {
    const document = readCatalogReleaseDocument(payload);
    if (document.format === 'v2' && !url.pathname.endsWith('/' + releaseManifestPath(digest)))
      throw new CatalogLoadError('CATALOG_RELEASE_URL', 'A v2 catalog release must be under /releases/<sha256>/manifest.json.');
    const manifest = validateCatalogManifest(document.manifest);
    if (options.contract) assertReleaseCompatibility(options.contract, manifest);
    const boot = options.initialSnapshot;
    if (boot && JSON.stringify(validateCatalogManifest(boot.manifest)) !== JSON.stringify(manifest))
      throw new CatalogLoadError('CATALOG_BOOT_RELEASE', 'HTTP catalog release does not match the SSR boot manifest.');
    return { format: document.format, manifest, boot, pairs: readCatalogReleasePairs(manifest, document.assets) };
  });
  const shared = format === 'v2';
  const entries = pairs.map(({ pair, meta, sha256 }) => {
    const assetUrl = catalogArtifactUrl(format, sha256, url);
    const key = meta.key;
    return { key, async load(loadSignal?: AbortSignal): Promise<CatalogOutcome> {
      const metrics = activation?.metrics;
      const bytes = await readArtifact(assetUrl, sha256, request, loadSignal, metrics, shared ? activation?.blobs : undefined,
        activation?.budget);
      let catalog: ParsedCatalog;
      if (shared) {
        catalog = activation?.read?.(assetUrl.href, bytes) ?? decodeArtifact(parseArtifact(bytes, metrics) as CompactCatalog, metrics);
      } else {
        const wire = parseArtifact(bytes, metrics) as Extract<CatalogOutcome, { status: 'present' }>;
        measureCatalogStage(metrics, 'validationMs', () => {
          if (wire?.status !== 'present' || !wire.key || catalogId(wire.key) !== pair || !matches(manifest, wire))
            throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'HTTP catalog outcome does not match its manifest pair.');
        });
        catalog = decodeArtifact(wire.catalog as unknown as CompactCatalog, metrics);
      }
      measureCatalogStage(metrics, 'validationMs', () => {
        // Shared bytes carry no release stamps. The verified manifest supplies those stamps.
        if (catalog.locale !== key.locale || catalog.namespace !== key.namespace ||
            (key.locale === manifest.baseLocale && createBaseSchema(catalog).fingerprint !== meta.namespaceSchemaFingerprint))
          throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'HTTP catalog payload does not match its manifest pair or schema.');
      });
      return { status: 'present', key, sessionId: manifest.sessionId, catalogVersion: meta.catalogVersion,
        namespaceSchemaFingerprint: meta.namespaceSchemaFingerprint, catalog };
    } };
  });
  const catalogSource = createStaticCatalogSource(manifest, boot?.catalogOutcomes ?? [], entries, {
    timeoutMs, ...(options.maxCachedCatalogs === undefined ? {} : { maxCachedCatalogs: options.maxCachedCatalogs }),
  });
  return Object.freeze({ manifestUrl: url.href, catalogSource });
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
      const { url } = address(value);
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
