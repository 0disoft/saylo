import { CatalogLoadError, createBaseSchema, decodeCatalog, validateCatalogManifest } from '@0disoft/saylo-core/runtime';
import type { BootSnapshot, CatalogKey, CatalogManifest, CatalogOutcome, CatalogSource, CompactCatalog } from '@0disoft/saylo-core/runtime';
import { catalogId, catalogMetadata, matches } from './catalog-outcome.js';
import { assertReleaseCompatibility, RELEASE_FORMAT, SHA256, sharedCatalogPath, SHARED_RELEASE_FORMAT } from './catalog-release.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { verifyCatalogPairs } from './catalog-release-preflight.js';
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

export interface HttpCatalogDeploymentOptions extends Omit<HttpCatalogReleaseOptions, 'contract' | 'initialSnapshot' | 'signal'> {
  /** Optional deadline for the manifest and all pairs together. Each request still has its own deadline. */
  readonly activationTimeoutMs?: number;
}

interface ReleaseDocument {
  readonly format: typeof RELEASE_FORMAT | typeof SHARED_RELEASE_FORMAT;
  readonly manifest: CatalogManifest;
  readonly assets: readonly { readonly key: CatalogKey; readonly sha256: string }[];
}

function address(value: string | URL) {
  const url = new URL(value);
  const digest = /\/([a-f0-9]{64})\/manifest\.json$/.exec(url.pathname)?.[1];
  if (!digest || !['https:', 'http:'].includes(url.protocol) || url.search || url.hash || url.username || url.password)
    throw new CatalogLoadError('CATALOG_RELEASE_URL', 'Catalog release URL must be an absolute HTTP(S) URL ending in /<sha256>/manifest.json.');
  return { url, digest };
}

async function readArtifact(url: URL, digest: string, request: typeof fetch, signal?: AbortSignal): Promise<unknown> {
  try {
    const response = await request(url, { signal: signal ?? null, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new CatalogLoadError('CATALOG_HTTP_STATUS', `Catalog release request returned HTTP ${response.status}.`);
    const bytes = await response.arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    signal?.throwIfAborted();
    if (Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('') !== digest)
      throw new CatalogLoadError('CATALOG_INTEGRITY', 'Catalog release artifact does not match its SHA-256 address.');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (cause) {
    if (cause instanceof CatalogLoadError) throw cause;
    if (signal?.aborted) throw new CatalogLoadError(signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED',
      'Catalog release request expired or was cancelled.', { cause });
    throw new CatalogLoadError('CATALOG_HTTP', 'Unable to read the catalog release artifact.', { cause });
  }
}

/** Open exactly one immutable release. Opening only fetches the manifest, not the pairs. */
export async function openHttpCatalogRelease(manifestUrl: string | URL, options: HttpCatalogReleaseOptions = {}): Promise<HttpCatalogRelease> {
  const { url, digest } = address(manifestUrl);
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = timeoutDuration(options.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const document = await readArtifact(url, digest, request, signal) as ReleaseDocument;
  if ((document?.format !== RELEASE_FORMAT && document?.format !== SHARED_RELEASE_FORMAT) || !Array.isArray(document.assets))
    throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'Invalid catalog release manifest format.');
  const shared = document.format === SHARED_RELEASE_FORMAT;
  if (shared && !url.pathname.endsWith(`/releases/${digest}/manifest.json`))
    throw new CatalogLoadError('CATALOG_RELEASE_URL', 'A v2 catalog release must be under /releases/<sha256>/manifest.json.');
  const manifest = validateCatalogManifest(document.manifest);
  if (options.contract) assertReleaseCompatibility(options.contract, manifest);
  const boot = options.initialSnapshot;
  if (boot && JSON.stringify(validateCatalogManifest(boot.manifest)) !== JSON.stringify(manifest))
    throw new CatalogLoadError('CATALOG_BOOT_RELEASE', 'HTTP catalog release does not match the SSR boot manifest.');
  const metadata = catalogMetadata(manifest);
  const seen = new Set<string>();
  const entries = document.assets.map(asset => {
    const pair = asset?.key && catalogId(asset.key);
    const sha256 = asset?.sha256;
    const meta = pair && metadata.get(pair);
    if (!pair || seen.has(pair) || typeof sha256 !== 'string' || !SHA256.test(sha256) || !meta || meta.status !== 'present')
      throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'Invalid or duplicate catalog release asset.');
    seen.add(pair);
    const assetUrl = new URL(shared ? `../../${sharedCatalogPath(sha256)}` : `${sha256}.json`, url);
    const key = meta.key;
    return { key, async load(loadSignal?: AbortSignal): Promise<CatalogOutcome> {
      const artifact = await readArtifact(assetUrl, sha256, request, loadSignal);
      let compact = artifact as CompactCatalog;
      if (!shared) {
        const wire = artifact as Extract<CatalogOutcome, { status: 'present' }>;
        if (wire?.status !== 'present' || !wire.key || catalogId(wire.key) !== pair || !matches(manifest, wire))
          throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'HTTP catalog outcome does not match its manifest pair.');
        compact = wire.catalog as unknown as CompactCatalog;
      }
      // Shared bytes carry no release stamps. The verified manifest supplies those stamps.
      const catalog = decodeCatalog(compact);
      if (catalog.locale !== key.locale || catalog.namespace !== key.namespace ||
          (key.locale === manifest.baseLocale && createBaseSchema(catalog).fingerprint !== meta.namespaceSchemaFingerprint))
        throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'HTTP catalog payload does not match its manifest pair or schema.');
      return { status: 'present', key, sessionId: manifest.sessionId, catalogVersion: meta.catalogVersion,
        namespaceSchemaFingerprint: meta.namespaceSchemaFingerprint, catalog };
    } };
  });
  if (manifest.catalogs.some(meta => meta.status === 'present' && !seen.has(catalogId(meta.key))))
    throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'HTTP catalog release is missing an asset entry.');
  const catalogSource = createStaticCatalogSource(manifest, boot?.catalogOutcomes ?? [], entries, {
    timeoutMs, ...(options.maxCachedCatalogs === undefined ? {} : { maxCachedCatalogs: options.maxCachedCatalogs }),
  });
  return Object.freeze({ manifestUrl: url.href, catalogSource });
}

/** Keep the last verified source active. Requests holding an older release keep their pinned source. */
export function createHttpCatalogDeployment(contract: CatalogReleaseContract, options: HttpCatalogDeploymentOptions = {}) {
  const { activationTimeoutMs, ...release } = options;
  const duration = activationTimeoutMs === undefined ? undefined : timeoutDuration(activationTimeoutMs);
  const releaseOptions = { ...release, contract: structuredClone(contract) };
  let current: HttpCatalogRelease | undefined;
  let pending: AbortController | undefined;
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
      try {
        const release = await openHttpCatalogRelease(url, { ...releaseOptions, signal: lifetime });
        await verifyCatalogPairs(release.catalogSource, lifetime);
        lifetime.throwIfAborted();
        current = release;
        return release;
      } catch (error) {
        candidate.abort(error);
        if (deadline?.aborted && lifetime.reason === deadline.reason)
          throw new CatalogLoadError('TIMEOUT', 'Catalog release activation timed out.', { cause: error });
        throw error;
      } finally {
        if (pending === candidate) pending = undefined;
      }
    },
  });
}
