import { CatalogLoadError, createBaseSchema, decodeCatalog, validateCatalogManifest } from '@0disoft/saylo-core/runtime';
import type { BootSnapshot, CatalogOutcome, CatalogSource, CompactCatalog, ParsedCatalog } from '@0disoft/saylo-core/runtime';
import { catalogId, matches } from './catalog-outcome.js';
import { assertReleaseCompatibility, readCatalogReleaseDocument, readCatalogReleasePairs } from './catalog-release.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { catalogArtifactUrl, releaseManifestDigest, releaseManifestPath } from './catalog-release-layout.js';
import { verifyCatalogPairs } from './catalog-release-preflight.js';
import type { CatalogVerificationOrder } from './catalog-release-preflight.js';
import { timeoutDuration } from './scheduling.js';
import { createStaticCatalogSource } from './static-catalog-source.js';

export type { CatalogReleaseContract } from './catalog-release.js';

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
}

export interface HttpCatalogDecodeCacheOptions {
  /** Maximum v2 blobs indexed per verified release. Defaults to 64. */
  readonly maxEntries?: number;
  /** Sum of encoded sizes indexed per verified release. Defaults to 4 MiB. */
  readonly maxEncodedBytes?: number;
}

export interface HttpCatalogDeploymentOptions extends Omit<HttpCatalogReleaseOptions, 'contract' | 'initialSnapshot' | 'signal'> {
  /** Optional deadline for the manifest and all pairs together. Each request still has its own deadline. */
  readonly activationTimeoutMs?: number;
  /** Start translations after their own base is verified. Defaults to a barrier across all base catalogs. */
  readonly verificationOrder?: CatalogVerificationOrder;
  /** Reuse live, immutable v2 catalogs after verifying the bytes again. False disables reuse. */
  readonly decodedCatalogCache?: HttpCatalogDecodeCacheOptions | false;
}

type DecodedCatalogs = ReadonlyMap<string, WeakRef<ParsedCatalog>>;
interface ActivationDecoder {
  read: ((url: string, bytes: ArrayBuffer) => ParsedCatalog) | undefined;
}

function address(value: string | URL) {
  const url = new URL(value);
  const digest = releaseManifestDigest(url.pathname);
  if (!digest || !['https:', 'http:'].includes(url.protocol) || url.search || url.hash || url.username || url.password)
    throw new CatalogLoadError('CATALOG_RELEASE_URL', 'Catalog release URL must be an absolute HTTP(S) URL ending in /<sha256>/manifest.json.');
  return { url, digest };
}

async function readArtifact(url: URL, digest: string, request: typeof fetch, signal?: AbortSignal): Promise<ArrayBuffer> {
  try {
    const response = await request(url, { signal: signal ?? null, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new CatalogLoadError('CATALOG_HTTP_STATUS', `Catalog release request returned HTTP ${response.status}.`);
    const bytes = await response.arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    signal?.throwIfAborted();
    if (Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('') !== digest)
      throw new CatalogLoadError('CATALOG_INTEGRITY', 'Catalog release artifact does not match its SHA-256 address.');
    return bytes;
  } catch (cause) {
    if (cause instanceof CatalogLoadError) throw cause;
    if (signal?.aborted) throw new CatalogLoadError(signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED',
      'Catalog release request expired or was cancelled.', { cause });
    throw new CatalogLoadError('CATALOG_HTTP', 'Unable to read the catalog release artifact.', { cause });
  }
}

function parseArtifact(bytes: ArrayBuffer): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch (cause) { throw new CatalogLoadError('CATALOG_HTTP', 'Unable to read the catalog release artifact.', { cause }); }
}

function cacheLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`decodedCatalogCache.${name} must be a nonnegative safe integer.`);
  return value;
}

function stageDecodedCatalogs(previous: DecodedCatalogs | undefined, maxEntries: number, maxEncodedBytes: number) {
  const next = new Map<string, WeakRef<ParsedCatalog>>();
  let indexedBytes = 0;
  return { next, read(url: string, bytes: ArrayBuffer) {
    const catalog = previous?.get(url)?.deref() ?? decodeCatalog(parseArtifact(bytes) as CompactCatalog);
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

async function openRelease(manifestUrl: string | URL, options: HttpCatalogReleaseOptions,
  decoder?: ActivationDecoder): Promise<HttpCatalogRelease> {
  const { url, digest } = address(manifestUrl);
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = timeoutDuration(options.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const document = readCatalogReleaseDocument(parseArtifact(await readArtifact(url, digest, request, signal)));
  const shared = document.format === 'v2';
  if (shared && !url.pathname.endsWith('/' + releaseManifestPath(digest)))
    throw new CatalogLoadError('CATALOG_RELEASE_URL', 'A v2 catalog release must be under /releases/<sha256>/manifest.json.');
  const manifest = validateCatalogManifest(document.manifest);
  if (options.contract) assertReleaseCompatibility(options.contract, manifest);
  const boot = options.initialSnapshot;
  if (boot && JSON.stringify(validateCatalogManifest(boot.manifest)) !== JSON.stringify(manifest))
    throw new CatalogLoadError('CATALOG_BOOT_RELEASE', 'HTTP catalog release does not match the SSR boot manifest.');
  const entries = readCatalogReleasePairs(manifest, document.assets).map(({ pair, meta, sha256 }) => {
    const assetUrl = catalogArtifactUrl(document.format, sha256, url);
    const key = meta.key;
    return { key, async load(loadSignal?: AbortSignal): Promise<CatalogOutcome> {
      const bytes = await readArtifact(assetUrl, sha256, request, loadSignal);
      let catalog: ParsedCatalog;
      if (shared) {
        catalog = decoder?.read?.(assetUrl.href, bytes) ?? decodeCatalog(parseArtifact(bytes) as CompactCatalog);
      } else {
        const wire = parseArtifact(bytes) as Extract<CatalogOutcome, { status: 'present' }>;
        if (wire?.status !== 'present' || !wire.key || catalogId(wire.key) !== pair || !matches(manifest, wire))
          throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'HTTP catalog outcome does not match its manifest pair.');
        catalog = decodeCatalog(wire.catalog as unknown as CompactCatalog);
      }
      // Shared bytes carry no release stamps. The verified manifest supplies those stamps.
      if (catalog.locale !== key.locale || catalog.namespace !== key.namespace ||
          (key.locale === manifest.baseLocale && createBaseSchema(catalog).fingerprint !== meta.namespaceSchemaFingerprint))
        throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'HTTP catalog payload does not match its manifest pair or schema.');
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
  const { activationTimeoutMs, verificationOrder = 'base-first', decodedCatalogCache = {}, ...release } = options;
  if (verificationOrder !== 'base-first' && verificationOrder !== 'namespace')
    throw new TypeError('verificationOrder must be base-first or namespace.');
  const duration = activationTimeoutMs === undefined ? undefined : timeoutDuration(activationTimeoutMs);
  const maxDecodedEntries = decodedCatalogCache === false ? 0 : cacheLimit(decodedCatalogCache.maxEntries ?? 64, 'maxEntries');
  const maxEncodedBytes = decodedCatalogCache === false ? 0
    : cacheLimit(decodedCatalogCache.maxEncodedBytes ?? 4 * 1024 * 1024, 'maxEncodedBytes');
  const reuseDecoded = maxDecodedEntries > 0 && maxEncodedBytes > 0 && typeof WeakRef === 'function';
  const releaseOptions = { ...release, contract: structuredClone(contract) };
  let current: HttpCatalogRelease | undefined;
  let pending: AbortController | undefined;
  let decoded: DecodedCatalogs | undefined;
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
      const staged = reuseDecoded ? stageDecodedCatalogs(decoded, maxDecodedEntries, maxEncodedBytes) : undefined;
      const decoder: ActivationDecoder = { read: staged?.read };
      try {
        const release = await openRelease(url, { ...releaseOptions, signal: lifetime }, decoder);
        await verifyCatalogPairs(release.catalogSource, lifetime, undefined, verificationOrder);
        lifetime.throwIfAborted();
        decoded = staged?.next;
        current = release;
        return release;
      } catch (error) {
        candidate.abort(error);
        if (deadline?.aborted && lifetime.reason === deadline.reason)
          throw new CatalogLoadError('TIMEOUT', 'Catalog release activation timed out.', { cause: error });
        throw error;
      } finally {
        // Pinned sources keep their own lazy loaders. Detach this activation's staging state.
        decoder.read = undefined;
        if (pending === candidate) pending = undefined;
      }
    },
  });
}
