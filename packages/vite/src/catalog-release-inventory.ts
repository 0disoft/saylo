import { createHash } from 'node:crypto';
import { CatalogLoadError, validateCatalogManifest } from '@0disoft/saylo-core/runtime';
import type { CatalogPromotionStore } from './catalog-promotion-pointer.js';
import { assertPromotionManifest } from './catalog-promotion-pointer.js';
import { readCatalogReleaseDocument, readCatalogReleasePairs } from './catalog-release.js';
import { isRevisionDocument, readNamespaceAssets, readRevisionProfiles } from './catalog-revision-document.js';
import { catalogArtifactPath, releaseDirectoryPath, releaseManifestDigest } from './catalog-release-layout.js';
import type { CatalogReleaseFormat } from './catalog-release-layout.js';

export interface CatalogReleaseInventory {
  readonly format: 'saylo-catalog-inventory/v1';
  readonly releaseFormat: CatalogReleaseFormat;
  readonly manifest: string;
  readonly against: string | null;
  readonly artifacts: readonly {
    readonly kind: 'catalog' | 'index' | 'manifest';
    readonly path: string;
    readonly sha256: string;
    readonly disposition: 'upload' | 'reuse-candidate';
  }[];
}

/** Read the object addresses named by a digest-verified release manifest. */
export async function readCatalogReleaseReferences(store: Pick<CatalogPromotionStore, 'readArtifact'>,
  manifest: string, signal?: AbortSignal) {
  assertPromotionManifest(manifest);
  signal?.throwIfAborted();
  const releaseId = releaseManifestDigest(manifest)!;
  const bytes = await store.readArtifact(manifest, signal);
  signal?.throwIfAborted();
  if (bytes === undefined) throw new CatalogLoadError('CATALOG_RELEASE_MISSING', `Catalog manifest is missing: ${manifest}`);
  if (createHash('sha256').update(bytes).digest('hex') !== releaseId)
    throw new CatalogLoadError('CATALOG_INTEGRITY', `Catalog manifest does not match its SHA-256 address: ${manifest}`);
  const reader = new TextDecoder('utf-8', { fatal: true });
  const payload: unknown = JSON.parse(reader.decode(bytes));
  if (isRevisionDocument(payload)) {
    const catalogs = new Map<string, string>();
    const indexes = new Set<string>();
    const documents = new Map<string, unknown>();
    for (const profile of readRevisionProfiles(payload)) for (const ref of profile.namespaces) {
      const file = catalogArtifactPath('v3', ref.sha256);
      if (!documents.has(file)) {
        const body = await store.readArtifact(file, signal);
        signal?.throwIfAborted();
        if (body === undefined)
          throw new CatalogLoadError('CATALOG_RELEASE_MISSING', 'Catalog namespace index is missing: ' + file);
        if (createHash('sha256').update(body).digest('hex') !== ref.sha256)
          throw new CatalogLoadError('CATALOG_INTEGRITY', 'Catalog namespace index does not match its SHA-256 address.');
        documents.set(file, JSON.parse(reader.decode(body)));
      }
      const assets = readNamespaceAssets(documents.get(file), profile, ref.namespace);
      indexes.add(file);
      catalogs.set(file, ref.sha256);
      for (const asset of assets) catalogs.set(catalogArtifactPath('v3', asset.sha256), asset.sha256);
    }
    return { releaseId, format: 'v3' as const, catalogs, indexes };
  }
  const document = readCatalogReleaseDocument(payload);
  const pairs = readCatalogReleasePairs(validateCatalogManifest(document.manifest), document.assets);
  const catalogs = new Map(pairs.map(({ sha256 }) =>
    [catalogArtifactPath(document.format, sha256, releaseDirectoryPath(releaseId)), sha256]));
  return { releaseId, format: document.format, catalogs };
}

/** List objects from verified manifest bytes. Reuse still requires the destination to have the object. */
export async function readCatalogReleaseInventory(store: Pick<CatalogPromotionStore, 'readArtifact'>, manifest: string,
  options: { readonly against?: string; readonly signal?: AbortSignal } = {}): Promise<CatalogReleaseInventory> {
  const { against, signal } = options;
  assertPromotionManifest(manifest);
  if (against !== undefined) assertPromotionManifest(against);

  const current = await readCatalogReleaseReferences(store, manifest, signal);
  const previous = against === undefined ? undefined : against === manifest ? current : await readCatalogReleaseReferences(store, against, signal);
  const artifacts: CatalogReleaseInventory['artifacts'][number][] = [];
  for (const path of [...current.catalogs.keys()].sort()) {
    const sha256 = current.catalogs.get(path)!;
    artifacts.push({ kind: current.indexes?.has(path) ? 'index' : 'catalog', path, sha256,
      disposition: previous?.catalogs.get(path) === sha256 ? 'reuse-candidate' : 'upload' });
  }
  artifacts.push({ kind: 'manifest', path: manifest, sha256: current.releaseId, disposition: 'upload' });
  return { format: 'saylo-catalog-inventory/v1', releaseFormat: current.format, manifest, against: against ?? null, artifacts };
}
