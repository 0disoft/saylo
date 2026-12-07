import { CatalogLoadError } from '@0disoft/saylo-core';
import type { CatalogManifest } from '@0disoft/saylo-core';

export const CONTRACT_FORMAT = 'saylo-catalog-contract-v1';
export const RELEASE_FORMAT = 'saylo-catalog-release-v1';
export const SHARED_RELEASE_FORMAT = 'saylo-catalog-release-v2';
export const SHA256 = /^[a-f0-9]{64}$/;

export type CatalogReleaseFormat = 'v1' | 'v2';

export function readCatalogReleaseFormat(value: CatalogReleaseFormat | undefined): CatalogReleaseFormat {
  if (value === undefined) return 'v1';
  if (value !== 'v1' && value !== 'v2') throw new TypeError('Catalog release format must be v1 or v2.');
  return value;
}

export const sharedCatalogPath = (sha256: string) => `blobs/${sha256}.json`;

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
