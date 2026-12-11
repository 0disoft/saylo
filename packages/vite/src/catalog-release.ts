import { CatalogLoadError } from '@0disoft/saylo-core/runtime';
import type { CatalogKey, CatalogManifest } from '@0disoft/saylo-core/runtime';
import { catalogId, catalogMetadata } from './catalog-outcome.js';
import { SHA256 } from './catalog-release-layout.js';
import type { CatalogReleaseFormat } from './catalog-release-layout.js';

export type { CatalogReleaseFormat } from './catalog-release-layout.js';

export const CONTRACT_FORMAT = 'saylo-catalog-contract-v1';
export const RELEASE_FORMAT = 'saylo-catalog-release-v1';
export const SHARED_RELEASE_FORMAT = 'saylo-catalog-release-v2';

export function readCatalogReleaseFormat(value: unknown, managed = false): CatalogReleaseFormat {
  if (value === undefined) return managed ? 'v3' : 'v1';
  if (value !== 'v1' && value !== 'v2' && value !== 'v3') throw new TypeError('Catalog release format must be v1, v2 or v3.');
  return value;
}

interface ReleaseDocument {
  readonly format: typeof RELEASE_FORMAT | typeof SHARED_RELEASE_FORMAT;
  readonly manifest: CatalogManifest;
  readonly assets: readonly { readonly key: CatalogKey; readonly sha256: string }[];
}

export function readCatalogReleaseDocument(value: unknown) {
  const document = value as ReleaseDocument;
  if ((document?.format !== RELEASE_FORMAT && document?.format !== SHARED_RELEASE_FORMAT) || !Array.isArray(document.assets))
    throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'Invalid catalog release manifest format.');
  const format: CatalogReleaseFormat = document.format === SHARED_RELEASE_FORMAT ? 'v2' : 'v1';
  return { format, manifest: document.manifest, assets: document.assets };
}

export function readCatalogReleasePairs(manifest: CatalogManifest, assets: ReleaseDocument['assets']) {
  const metadata = catalogMetadata(manifest);
  const seen = new Set<string>();
  const pairs = assets.map(asset => {
    const pair = asset?.key && catalogId(asset.key);
    const sha256 = asset?.sha256;
    const meta = pair && metadata.get(pair);
    if (!pair || seen.has(pair) || typeof sha256 !== 'string' || !SHA256.test(sha256) || !meta || meta.status !== 'present')
      throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'Invalid or duplicate catalog release asset.');
    seen.add(pair);
    return { pair, meta, sha256 };
  });
  if (manifest.catalogs.some(meta => meta.status === 'present' && !seen.has(catalogId(meta.key))))
    throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'HTTP catalog release is missing an asset entry.');
  return pairs;
}

export interface CatalogReleaseContract {
  readonly format: typeof CONTRACT_FORMAT;
  readonly baseLocale: string;
  readonly initialLocale: string;
  readonly locales: readonly string[];
  readonly schemas: readonly { readonly namespace: string; readonly fingerprint: string }[];
  /** Null includes all keys. An array is the resolved build selection, including dynamic keys. */
  readonly selectedKeys: readonly string[] | null;
  readonly requireCompleteTranslations: boolean;
  readonly requireReviewedTranslations: boolean;
  readonly checkLocales?: readonly string[];
  /** Persistent identities for exactly the base keys exposed to this build. */
  readonly messageProject?: { readonly projectId: string; readonly keys: readonly (readonly [string, string])[] };
}

export const releaseSchemas = (manifest: CatalogManifest) => manifest.catalogs.flatMap(meta =>
  meta.key.locale === manifest.baseLocale && meta.status === 'present'
    ? [{ namespace: meta.key.namespace, fingerprint: meta.namespaceSchemaFingerprint }] : []);

export function assertReleaseCompatibility(contract: CatalogReleaseContract, manifest: CatalogManifest) {
  if (contract?.format !== CONTRACT_FORMAT || contract.baseLocale !== manifest.baseLocale ||
      JSON.stringify(contract.locales) !== JSON.stringify(manifest.availableLocales))
    throw new CatalogLoadError('CATALOG_CONTRACT', 'Catalog release locales differ from the app contract.');
  const expected = new Map(contract.schemas.map(schema => [schema.namespace, schema.fingerprint]));
  const actual = releaseSchemas(manifest);
  const changed = actual.find(schema => expected.get(schema.namespace) !== schema.fingerprint);
  if (changed || actual.length !== expected.size)
    throw new CatalogLoadError('CATALOG_CONTRACT', changed
      ? `Catalog schema differs from the app contract for namespace ${JSON.stringify(changed.namespace)}.`
      : 'Catalog release namespaces differ from the app contract.');
}
