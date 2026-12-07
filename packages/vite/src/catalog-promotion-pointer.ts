import { CatalogLoadError } from '@0disoft/saylo-core';

export interface CatalogPointer {
  readonly manifest: string | null;
  readonly revision: string | null;
}

const manifestPath = /^releases\/[a-f0-9]{64}\/manifest\.json(?![\s\S])/;
const artifactPath = /^(?:releases\/[a-f0-9]{64}\/(?:manifest|[a-f0-9]{64})|blobs\/[a-f0-9]{64})\.json(?![\s\S])/;

export const samePointer = (a: CatalogPointer, b: CatalogPointer) => a.manifest === b.manifest && a.revision === b.revision;
export const stalePointer = () => new CatalogLoadError('CATALOG_POINTER_CHANGED', 'Catalog pointer changed. Create a new plan.');

export function assertPromotionManifest(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !manifestPath.test(value))
    throw new TypeError('Expected a catalog path in the form releases/<sha256>/manifest.json.');
}

export function assertPromotionArtifact(value: string): void {
  if (!artifactPath.test(value)) throw new TypeError('Invalid catalog artifact path.');
}

export function assertPointer(value: CatalogPointer): void {
  if (value?.revision === null && value.manifest === null) return;
  assertPromotionManifest(value?.manifest);
  if (typeof value.revision !== 'string' || !value.revision) throw new TypeError('Invalid catalog pointer revision.');
}
