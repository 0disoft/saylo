import type { AuditArtifactReader } from './catalog-audit-cache.js';
import { CatalogLoadError, createBaseSchema, decodeCatalog, validateCatalogManifest } from '@0disoft/saylo-core/runtime';
import type { BootSnapshot, RevisionBootSnapshot, CatalogRevision, CatalogOutcome, CatalogSource, CompactCatalog, ParsedCatalog } from '@0disoft/saylo-core/runtime';
import { catalogId, matches } from './catalog-outcome.js';
import { assertReleaseCompatibility, readCatalogReleaseDocument, readCatalogReleasePairs } from './catalog-release.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { catalogArtifactUrl, releaseManifestDigest, releaseManifestPath } from './catalog-release-layout.js';
import { timeoutDuration, untilAborted } from './scheduling.js';
import { createStaticCatalogSource } from './static-catalog-source.js';
import { measureCatalogStage } from './http-catalog-metrics.js';
import type { ActivationMeasurement } from './http-catalog-metrics.js';

import { openRevisionPayload, scopeVerifiedRevision } from './http-catalog-revision.js';
import { isRevisionDocument } from './catalog-revision-document.js';
import type { stageRevisionVerification } from './catalog-revision-verification.js';
import { cancelHttpResponse, createActivationReadBudget } from './http-catalog-read-budget.js';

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
const auditReader = Symbol('auditReader');
type AuditCacheOptions = {
  readonly [auditReader]?: AuditArtifactReader;
  readonly cacheAuditArtifacts?: boolean;
  readonly auditReadSignal?: AbortSignal;
};

export type DecodedCatalogs = ReadonlyMap<string, WeakRef<ParsedCatalog>>;
export interface CachedBlob {
  readonly bytes: ArrayBuffer;
  readonly etag: string;
}
interface BlobRevalidation {
  readonly previous: ReadonlyMap<string, CachedBlob> | undefined;
  stage(url: string, blob: CachedBlob): void;
}
export interface Activation {
  readonly requiredReleaseFormat: 'v3' | undefined;
  budget: ReturnType<typeof createActivationReadBudget> | undefined;
  blobs?: BlobRevalidation | undefined;
  read: ((url: string, bytes: ArrayBuffer) => ParsedCatalog) | undefined;
  metrics: ActivationMeasurement | undefined;
  revision?: ReturnType<typeof stageRevisionVerification> | undefined;
}

export function readReleaseAddress(value: string | URL) {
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

async function readArtifactBody(response: Response, signal?: AbortSignal): Promise<ArrayBuffer> {
  if (!signal) return response.arrayBuffer();
  if (response.arrayBuffer === Response.prototype.arrayBuffer)
    return createActivationReadBudget({ maxArtifactBytes: undefined, maxTotalBytes: undefined }).read(response, signal);
  // A custom fetch may provide its own body reader. Preserve it and bound the caller's wait.
  try { return await untilAborted(response.arrayBuffer(), signal); }
  finally { if (signal.aborted) void cancelHttpResponse(response); }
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
      const pending = request(url, { signal: signal ?? null, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        ...(revalidation ? { cache: 'no-store' as const } : {}),
        ...(etag ? { headers: { 'If-None-Match': etag } } : {}) });
      const response = await (signal ? untilAborted(pending, signal, cancelHttpResponse) : pending);
      if (response.status === 304 && revalidation) {
        if (metrics) metrics.notModifiedResponses = (metrics.notModifiedResponses ?? 0) + 1;
        return { response };
      }
      if (!response.ok) {
        void cancelHttpResponse(response);
        throw new CatalogLoadError('CATALOG_HTTP_STATUS', `Catalog release request returned HTTP ${response.status}.`);
      }
      const bytes = await (budget ? budget.read(response, signal) : readArtifactBody(response, signal));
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
      void cancelHttpResponse(downloaded.response);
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

export function stageDecodedCatalogs(previous: DecodedCatalogs | undefined, maxEntries: number, maxEncodedBytes: number,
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

/** Decoded v3 artifacts remain local to one audit target. */
export async function openHttpCatalogAuditRelease(manifestUrl: string | URL, input: RevisionReleaseOptions & AuditCacheOptions &
  { readonly readAuditArtifact?: AuditArtifactReader }):
  Promise<{ readonly catalogSource?: CatalogSource; readonly catalogRevision?: CatalogRevision }> {
  const options = input.readAuditArtifact ? { ...input, [auditReader]: input.readAuditArtifact } : input;
  if (options.contractId === undefined) return openRelease(manifestUrl, options);
  return { catalogRevision: await openPinnedRevision(manifestUrl, { ...options, cacheAuditArtifacts: true }) };
}

/** Create a lazy, pinned browser handle using the trusted SSR root and contract metadata. */
export function connectHttpCatalogRevision(manifestUrl: string | URL, boot: RevisionBootSnapshot,
  options: Omit<HttpCatalogReleaseOptions, 'initialSnapshot'> = {}): CatalogRevision {
  const { url, digest } = readReleaseAddress(manifestUrl);
  if (digest !== boot.releaseId)
    throw new CatalogLoadError('CATALOG_BOOT_RELEASE', 'Browser manifest address differs from the SSR release.');
  let opened: Promise<CatalogRevision> | undefined;
  return Object.freeze({
    releaseId: boot.releaseId, contractId: boot.contractId, namespaces: boot.namespaces,
    async openScope(names, signal) {
      signal?.throwIfAborted();
      opened ??= openHttpCatalogRevision(url, { ...options, contractId: boot.contractId }).then(revision => {
        if (JSON.stringify(revision.namespaces) !== JSON.stringify(boot.namespaces))
          throw new CatalogLoadError('CATALOG_BOOT_RELEASE', 'Browser namespace directory differs from the SSR release.');
        return revision;
      }).catch(error => { opened = undefined; throw error; });
      const revision = await (signal ? untilAborted(opened, signal) : opened);
      return revision.openScope(names, signal);
    },
  } satisfies CatalogRevision);
}

async function readRelease(manifestUrl: string | URL, options: HttpCatalogReleaseOptions & AuditCacheOptions, activation?: Activation) {
  const { url, digest } = readReleaseAddress(manifestUrl);
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = timeoutDuration(options.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const metrics = activation?.metrics;
  const reader = options[auditReader];
  const read = (address: URL, hash: string, lifetime?: AbortSignal, blobs?: BlobRevalidation) => {
    const download = () => readArtifact(address, hash, request, lifetime, metrics, blobs, activation?.budget);
    return reader ? reader(address.href, hash, lifetime, download) : download();
  };
  const payload = parseArtifact(await read(url, digest, signal), metrics);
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
    const bytes = await read(asset, hash, signal, blob ? activation?.blobs : undefined);
    const parsed = parseArtifact(bytes, metrics);
    signal.throwIfAborted();
    staging?.keep(asset.href, { bytes, payload: parsed });
    return { payload: parsed, byteLength: bytes.byteLength };
  }, { ...options, timeoutMs, ...(contractId === undefined ? {} : { contractId }),
    ...(activation?.revision ? { recordPair: (key, file, base) => activation.revision?.record(key, file, base) } : {}) });
  return { url, digest, read, timeoutMs, metrics, payload, openRevision };
}

export async function openRelease(manifestUrl: string | URL, options: HttpCatalogReleaseOptions,
  activation?: Activation): Promise<HttpCatalogRelease> {
  const { url, digest, read, timeoutMs, metrics, payload, openRevision } = await readRelease(manifestUrl, options, activation);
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
      const bytes = await read(assetUrl, sha256, loadSignal, shared ? activation?.blobs : undefined);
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
