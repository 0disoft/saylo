import { createHash } from 'node:crypto';
import { CatalogLoadError, validateCatalogManifest } from '@0disoft/saylo-core/runtime';
import type { CatalogPromotionStore } from './catalog-promotion.js';
import { assertPromotionManifest } from './catalog-promotion-pointer.js';
import { readCatalogReleaseDocument, readCatalogReleasePairs } from './catalog-release.js';
import { catalogArtifactPath, releaseDirectoryPath, releaseManifestDigest } from './catalog-release-layout.js';
import type { CatalogReleaseFormat } from './catalog-release-layout.js';

export interface CatalogReleaseInventory {
  readonly format: 'saylo-catalog-inventory/v1';
  readonly releaseFormat: CatalogReleaseFormat;
  readonly manifest: string;
  readonly against: string | null;
  readonly artifacts: readonly {
    readonly kind: 'catalog' | 'manifest';
    readonly path: string;
    readonly sha256: string;
    readonly disposition: 'upload' | 'reuse-candidate';
  }[];
}

/** List objects from verified manifest bytes. Reuse still requires the destination to have the object. */
export async function readCatalogReleaseInventory(store: Pick<CatalogPromotionStore, 'readArtifact'>, manifest: string,
  options: { readonly against?: string; readonly signal?: AbortSignal } = {}): Promise<CatalogReleaseInventory> {
  const { against, signal } = options;
  assertPromotionManifest(manifest);
  if (against !== undefined) assertPromotionManifest(against);

  async function inventory(relativePath: string) {
    signal?.throwIfAborted();
    const releaseId = releaseManifestDigest(relativePath)!;
    const bytes = await store.readArtifact(relativePath, signal);
    signal?.throwIfAborted();
    if (bytes === undefined) throw new CatalogLoadError('CATALOG_RELEASE_MISSING', `Catalog manifest is missing: ${relativePath}`);
    if (createHash('sha256').update(bytes).digest('hex') !== releaseId)
      throw new CatalogLoadError('CATALOG_INTEGRITY', `Catalog manifest does not match its SHA-256 address: ${relativePath}`);
    const document = readCatalogReleaseDocument(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    const pairs = readCatalogReleasePairs(validateCatalogManifest(document.manifest), document.assets);
    const catalogs = new Map(pairs.map(({ sha256 }) =>
      [catalogArtifactPath(document.format, sha256, releaseDirectoryPath(releaseId)), sha256]));
    return { releaseId, format: document.format, catalogs };
  }

  const current = await inventory(manifest);
  const previous = against === undefined ? undefined : against === manifest ? current : await inventory(against);
  const artifacts: CatalogReleaseInventory['artifacts'][number][] = [];
  for (const path of [...current.catalogs.keys()].sort()) {
    const sha256 = current.catalogs.get(path)!;
    artifacts.push({ kind: 'catalog', path, sha256,
      disposition: previous?.catalogs.get(path) === sha256 ? 'reuse-candidate' : 'upload' });
  }
  artifacts.push({ kind: 'manifest', path: manifest, sha256: current.releaseId, disposition: 'upload' });
  return { format: 'saylo-catalog-inventory/v1', releaseFormat: current.format, manifest, against: against ?? null, artifacts };
}
