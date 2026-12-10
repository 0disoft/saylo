import { CatalogLoadError, createBaseSchema, decodeCatalog, validateCatalogManifest } from '@0disoft/saylo-core/runtime';
import type { CatalogKey, CatalogManifest, CatalogMetadata, CatalogOutcome, CatalogRevision, CatalogSource, CompactCatalog } from '@0disoft/saylo-core/runtime';
import { catalogArtifactUrl, releaseManifestPath } from './catalog-release-layout.js';
import { catalogContractIdentity, readNamespaceAssets, readRevisionProfiles } from './catalog-revision-document.js';
import type { RevisionProfile } from './catalog-revision-document.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { createStaticCatalogSource } from './static-catalog-source.js';

type Read = (url: URL, digest: string, signal?: AbortSignal, blob?: boolean) => Promise<unknown>;

const maxScopedManifests = 32;
const maxScopedMetadata = 2048;
const manifestWeight = ({ catalogs, availableLocales, availableNamespaces }: CatalogManifest) =>
  catalogs.length + availableLocales.length + availableNamespaces.length;

/** Each eager release and contract shares only validated manifests between SSR requests. */
export function scopeVerifiedRevision(revision: CatalogRevision, catalogSource: CatalogSource): CatalogRevision {
  const manifest = catalogSource.readManifest();
  const byNamespace = new Map(revision.namespaces.map(name => [name, [] as CatalogMetadata[]]));
  for (const row of manifest.catalogs) byNamespace.get(row.key.namespace)!.push(row);
  const recent = new Map<string, CatalogManifest>();
  let cachedMetadata = 0;

  function readScope(scope: ReadonlySet<string>): CatalogManifest {
    if (scope.size === byNamespace.size) return manifest;
    const names = [...scope].sort();
    const key = JSON.stringify(names);
    const previous = recent.get(key);
    if (previous) {
      recent.delete(key);
      recent.set(key, previous);
      return previous;
    }
    const scoped = validateCatalogManifest({ ...manifest, availableNamespaces: names,
      catalogs: names.flatMap(name => byNamespace.get(name)!) });
    const weight = manifestWeight(scoped);
    if (weight <= maxScopedMetadata) {
      for (const [oldKey, oldScope] of recent) {
        if (recent.size < maxScopedManifests && cachedMetadata + weight <= maxScopedMetadata) break;
        recent.delete(oldKey);
        cachedMetadata -= manifestWeight(oldScope);
      }
      recent.set(key, scoped);
      cachedMetadata += weight;
    }
    return scoped;
  }

  return Object.freeze({
    ...revision,
    async openScope(names: readonly string[], signal?: AbortSignal) {
      signal?.throwIfAborted();
      const scope = new Set(names);
      if (!scope.size || scope.size !== names.length || names.some(name => !byNamespace.has(name)))
        throw new CatalogLoadError('CATALOG_REVISION_SCOPE', 'Unknown or duplicate revision namespace.');
      const scoped = readScope(scope);
      return Object.freeze({
        readManifest: () => scoped,
        loadCatalog(locale: string, namespace: string, signal?: AbortSignal) {
          if (!scope.has(namespace))
            throw new CatalogLoadError('CATALOG_REVISION_SCOPE', 'Catalog is outside the opened namespace scope.');
          return catalogSource.loadCatalog(locale, namespace, signal);
        },
      });
    },
  });
}

export async function openRevisionPayload(payload: unknown, url: URL, releaseId: string, read: Read,
  options: { readonly contract?: CatalogReleaseContract; readonly contractId?: string; readonly maxCachedCatalogs?: number;
    readonly timeoutMs: number; readonly recordPair?: (key: CatalogKey, asset: string, base: string) => void }): Promise<CatalogRevision> {
  if (!url.pathname.endsWith('/' + releaseManifestPath(releaseId)))
    throw new CatalogLoadError('CATALOG_RELEASE_URL', 'A revision must be under /releases/<sha256>/manifest.json.');
  const profiles = readRevisionProfiles(payload);
  const expected = options.contract ? await digest(catalogContractIdentity(options.contract)) : options.contractId;
  if (options.contractId !== undefined && expected !== options.contractId)
    throw new CatalogLoadError('CATALOG_CONTRACT', 'The supplied app contract does not match the requested contract ID.');
  const selected = expected === undefined && profiles.length === 1 ? profiles[0] : profiles.find(p => p.contractId === expected);
  if (!selected) throw new CatalogLoadError('CATALOG_CONTRACT', 'Catalog release does not define the requested app contract.');
  const profile: RevisionProfile = selected;
  const { contractId, baseLocale } = profile;
  const sessionId = releaseId + ':' + contractId;
  const references = new Map(profile.namespaces.map(ref => [ref.namespace, ref]));
  const namespaces = Object.freeze([...references.keys()].sort());
  if (options.contract && (!same([...profile.locales].sort(), [...options.contract.locales].sort()) ||
      options.contract.baseLocale !== baseLocale || options.contract.schemas.length !== references.size ||
      options.contract.schemas.some(({ namespace, fingerprint }) => references.get(namespace)?.fingerprint !== fingerprint)))
    throw new CatalogLoadError('CATALOG_CONTRACT', 'The revision profile does not match the app schema or locales.');

  async function openScope(requested: readonly string[], signal?: AbortSignal): Promise<CatalogSource> {
    signal?.throwIfAborted();
    if (!requested.length || new Set(requested).size !== requested.length || requested.some(name => !references.has(name)))
      throw new CatalogLoadError('CATALOG_REVISION_SCOPE', 'Unknown or duplicate revision namespace.');
    const groups: Awaited<ReturnType<typeof openIndex>>[] = [];
    for (let offset = 0; offset < requested.length; offset += 8)
      groups.push(...await Promise.all(requested.slice(offset, offset + 8).map(name => openIndex(name, signal))));
    const entries = groups.flat();
    const manifest = validateCatalogManifest({ sessionId, registryRevision: 0, baseLocale,
      availableLocales: profile.locales, availableNamespaces: requested, catalogs: entries.map(({ metadata }) => metadata) });
    return createStaticCatalogSource(manifest, [], entries, {
      timeoutMs: options.timeoutMs, ...(options.maxCachedCatalogs === undefined ? {} : { maxCachedCatalogs: options.maxCachedCatalogs }),
    });
  }

  async function openIndex(namespace: string, signal?: AbortSignal) {
    const { fingerprint, sha256 } = references.get(namespace)!;
    const body = await read(catalogArtifactUrl('v3', sha256, url), sha256, signal, true);
    const assets = readNamespaceAssets(body, profile, namespace);
    const base = options.recordPair && assets.find(asset => asset.locale === baseLocale);
    const baseUrl = base && catalogArtifactUrl('v3', base.sha256, url).href;
    return assets.map(({ locale, sha256 }) => {
      const key = { locale, namespace };
      if (baseUrl) options.recordPair?.(key, catalogArtifactUrl('v3', sha256, url).href, baseUrl);
      const metadata = { status: 'present' as const, key, catalogVersion: 1, namespaceSchemaFingerprint: fingerprint };
      return { key, metadata, async load(signal?: AbortSignal): Promise<CatalogOutcome> {
        const payload = await read(catalogArtifactUrl('v3', sha256, url), sha256, signal, true);
        const catalog = decodeCatalog(payload as CompactCatalog);
        if (catalog.locale !== locale || catalog.namespace !== namespace ||
            (locale === baseLocale && createBaseSchema(catalog).fingerprint !== fingerprint))
          throw new CatalogLoadError('CATALOG_RELEASE_PAIR', 'Revision catalog does not match the requested pair or schema.');
        return { ...metadata, sessionId, catalog };
      } };
    });
  }

  return Object.freeze({ releaseId, contractId, namespaces, openScope });
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
async function digest(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
