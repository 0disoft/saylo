import { CatalogLoadError } from '@0disoft/saylo-core';
import { isReleaseArtifactPath, releaseManifestDigest, releaseManifestPath } from './catalog-release-layout.js';
import { untilAborted } from './scheduling.js';

export interface CatalogPointer {
  readonly manifest: string | null;
  readonly revision: string | null;
}

export interface CatalogPromotionStore {
  readonly id: string;
  readPointer(signal?: AbortSignal): Promise<CatalogPointer>;
  readArtifact(relativePath: string, signal?: AbortSignal): Promise<Uint8Array | undefined>;
  /** Optional byte stream for bounded artifact reads. The consumer cancels on failure or abort. */
  openArtifact?(relativePath: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | undefined>;
  /** Compare the expected revision and replace the pointer as one operation. */
  compareAndSwap(expected: CatalogPointer, manifest: string, signal?: AbortSignal): Promise<CatalogPointer>;
}

export const samePointer = (a: CatalogPointer, b: CatalogPointer) => a.manifest === b.manifest && a.revision === b.revision;
export const stalePointer = () => new CatalogLoadError('CATALOG_POINTER_CHANGED', 'Catalog pointer changed. Create a new plan.');

export function readPromotionPointer(store: Pick<CatalogPromotionStore, 'readPointer'>, signal?: AbortSignal): Promise<CatalogPointer> {
  if (!signal) return store.readPointer();
  signal.throwIfAborted();
  return untilAborted(store.readPointer(signal), signal);
}

export function assertPromotionManifest(value: unknown): asserts value is string {
  const digest = typeof value === 'string' ? releaseManifestDigest(value) : undefined;
  if (!digest || releaseManifestPath(digest) !== value)
    throw new TypeError('Expected a catalog path in the form releases/<sha256>/manifest.json.');
}

export function assertPromotionArtifact(value: string): void {
  if (!isReleaseArtifactPath(value)) throw new TypeError('Invalid catalog artifact path.');
}

export function assertPointer(value: CatalogPointer): void {
  if (value?.revision === null && value.manifest === null) return;
  assertPromotionManifest(value?.manifest);
  if (typeof value.revision !== 'string' || !value.revision) throw new TypeError('Invalid catalog pointer revision.');
}
