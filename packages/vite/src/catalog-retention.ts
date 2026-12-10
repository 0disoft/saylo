import { assertPointer, assertPromotionManifest, readPromotionPointer, samePointer } from './catalog-promotion-pointer.js';
import type { CatalogPointer } from './catalog-promotion-pointer.js';
import type { CatalogPromotionStore, CatalogRolloutReceipt } from './catalog-promotion.js';
import { isReleaseArtifactPath, releaseManifestDigest } from './catalog-release-layout.js';
import { readCatalogReleaseReferences } from './catalog-release-inventory.js';
import { readCatalogTimestamp, validateCatalogTransitionReceipt } from './catalog-transition-plan.js';
import type { CatalogTransitionReceipt } from './catalog-transition-plan.js';

export interface CatalogStorageListing {
  readonly format: 'saylo-catalog-storage-list/v1';
  readonly asOf: string;
  readonly complete: boolean;
  readonly objects: readonly { readonly path: string; readonly modifiedAt?: string | null }[];
}

export interface CatalogRetentionOptions {
  readonly listing: CatalogStorageListing;
  readonly minimumAgeMs: number;
  /** Manifests pinned by rollback procedures, older browser sessions, or other deployments. */
  readonly retainedManifests?: readonly string[];
  /** Same-store rollout receipts whose applied and prior roots are still needed. */
  readonly retainedRolloutReceipts?: readonly CatalogRolloutReceipt[];
  /** Same-store transition receipts pin both roots up to their retained-until time. */
  readonly retainedTransitionReceipts?: readonly CatalogTransitionReceipt[];
  readonly signal?: AbortSignal;
}

type Protection = 'active' | 'explicit' | 'within-minimum-age' | 'unknown-age';
type RetentionIssue =
  | { readonly code: 'incomplete-listing' | 'pointer-unavailable' | 'pointer-changed' | 'no-active-manifest' }
  | { readonly code: 'protected-manifest-unavailable' | 'protected-object-not-listed'; readonly path: string };

export interface CatalogRetentionPlan {
  readonly format: 'saylo-catalog-retention/v1';
  readonly asOf: string;
  readonly minimumAgeMs: number;
  readonly pointer: CatalogPointer | null;
  readonly protectedManifests: readonly { readonly manifest: string; readonly reasons: readonly Protection[] }[];
  readonly issues: readonly RetentionIssue[];
  readonly objects: readonly ({
    readonly path: string;
    readonly modifiedAt: string | null;
  } & (
    | { readonly disposition: 'protected'; readonly manifests: readonly string[] }
    | { readonly disposition: 'deferred'; readonly reason: 'incomplete-evidence' | 'within-minimum-age' | 'unknown-age' }
    | { readonly disposition: 'unreferenced-candidate' }
  ))[];
}

function rolloutPins(receipt: CatalogRolloutReceipt, storeId: string | undefined): string[] {
  if (receipt?.format !== 'saylo-catalog-rollout-receipt/v1' || receipt.plan?.format !== 'saylo-catalog-rollout/v1')
    throw new TypeError('Expected a catalog rollout receipt.');
  const { plan, current } = receipt;
  if (!storeId || plan.store !== storeId) throw new TypeError('Retention receipt belongs to a different catalog store.');
  const ids = plan.contractIds;
  if (!Array.isArray(ids) || ids.length < 2 || !Array.from(ids).every((id, index) =>
    typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) && (index === 0 || ids[index - 1]! < id)))
    throw new TypeError('Invalid catalog rollout receipt contract IDs.');
  assertPointer(plan.expected);
  assertPointer(current);
  assertPromotionManifest(plan.manifest);
  if (current.manifest !== plan.manifest) throw new TypeError('Catalog rollout receipt does not match its applied root.');
  return plan.expected.manifest === null ? [plan.manifest] : [plan.manifest, plan.expected.manifest];
}

/** Report retention evidence from the pointer, protected roots and their namespace indexes. */
export async function planCatalogRetention(store: Pick<CatalogPromotionStore, 'readPointer' | 'readArtifact'> &
  Partial<Pick<CatalogPromotionStore, 'id'>>,
  options: CatalogRetentionOptions): Promise<CatalogRetentionPlan> {
  const { listing, minimumAgeMs, retainedManifests = [], retainedRolloutReceipts = [], retainedTransitionReceipts = [], signal } = options;
  if (!Number.isSafeInteger(minimumAgeMs) || minimumAgeMs < 0)
    throw new TypeError('minimumAgeMs must be a nonnegative safe integer.');
  if (listing?.format !== 'saylo-catalog-storage-list/v1' || typeof listing.complete !== 'boolean' || !Array.isArray(listing.objects))
    throw new TypeError('Expected a saylo-catalog-storage-list/v1 listing.');
  const { asOf } = listing;
  const capturedAt = readCatalogTimestamp(asOf);
  if (capturedAt === undefined || capturedAt > Date.now()) throw new TypeError('Listing asOf must be a valid UTC timestamp in the past or present.');
  const cutoff = capturedAt - minimumAgeMs;
  const objects = new Map<string, { modifiedAt: string | null; age: 'old-enough' | 'within-minimum-age' | 'unknown-age' }>();
  for (const entry of listing.objects) {
    if (typeof entry?.path !== 'string' || !entry.path) throw new TypeError('Expected a storage object path.');
    if (!isReleaseArtifactPath(entry.path)) continue;
    if (objects.has(entry.path)) throw new TypeError(`Duplicate catalog object: ${entry.path}`);
    const time = readCatalogTimestamp(entry.modifiedAt);
    const known = time !== undefined && time <= capturedAt;
    objects.set(entry.path, { modifiedAt: known ? entry.modifiedAt! : null,
      age: !known ? 'unknown-age' : time > cutoff ? 'within-minimum-age' : 'old-enough' });
  }

  const protectedManifests = new Map<string, Protection[]>();
  function protect(manifest: string, reason: Protection) {
    const reasons = protectedManifests.get(manifest);
    if (!reasons) protectedManifests.set(manifest, [reason]);
    else if (!reasons.includes(reason)) reasons.push(reason);
  }
  if (!Array.isArray(retainedManifests)) throw new TypeError('retainedManifests must be an array of manifest paths.');
  for (const manifest of retainedManifests) {
    assertPromotionManifest(manifest);
    protect(manifest, 'explicit');
  }
  if (!Array.isArray(retainedRolloutReceipts)) throw new TypeError('retainedRolloutReceipts must be an array of rollout receipts.');
  for (const receipt of retainedRolloutReceipts) {
    for (const manifest of rolloutPins(receipt, store.id)) protect(manifest, 'explicit');
  }
  if (!Array.isArray(retainedTransitionReceipts)) throw new TypeError('retainedTransitionReceipts must be an array of transition receipts.');
  for (const receipt of retainedTransitionReceipts) {
    const { plan } = validateCatalogTransitionReceipt(receipt, store.id);
    if (capturedAt <= readCatalogTimestamp(plan.retainUntil)!) {
      protect(plan.manifest, 'explicit');
      protect(plan.expected.manifest!, 'explicit');
    }
  }
  for (const [objectPath, { age }] of objects) {
    if (age !== 'old-enough' && releaseManifestDigest(objectPath)) protect(objectPath, age);
  }

  const issues: RetentionIssue[] = [];
  if (!listing.complete) issues.push({ code: 'incomplete-listing' });
  async function readPointer(): Promise<CatalogPointer | null> {
    signal?.throwIfAborted();
    try {
      const pointer = await readPromotionPointer(store, signal);
      signal?.throwIfAborted();
      assertPointer(pointer);
      return { manifest: pointer.manifest, revision: pointer.revision };
    } catch {
      signal?.throwIfAborted();
      issues.push({ code: 'pointer-unavailable' });
      return null;
    }
  }
  const pointer = await readPointer();
  if (pointer?.manifest) protect(pointer.manifest, 'active');
  else if (pointer) issues.push({ code: 'no-active-manifest' });

  const paths = new Map<string, string[]>();
  function reference(objectPath: string, manifest: string) {
    const manifests = paths.get(objectPath);
    if (manifests) manifests.push(manifest);
    else paths.set(objectPath, [manifest]);
  }
  const manifests = [...protectedManifests.keys()].sort();
  for (const manifest of manifests) {
    reference(manifest, manifest);
    try {
      const release = await readCatalogReleaseReferences(store, manifest, signal);
      for (const objectPath of release.catalogs.keys()) reference(objectPath, manifest);
    } catch {
      signal?.throwIfAborted();
      issues.push({ code: 'protected-manifest-unavailable', path: manifest });
    }
  }
  for (const path of [...paths.keys()].sort()) {
    if (!objects.has(path)) issues.push({ code: 'protected-object-not-listed', path });
  }
  if (pointer) {
    const after = await readPointer();
    if (after && !samePointer(pointer, after)) issues.push({ code: 'pointer-changed' });
  }
  signal?.throwIfAborted();

  return { format: 'saylo-catalog-retention/v1', asOf, minimumAgeMs, pointer,
    protectedManifests: manifests.map(manifest => ({ manifest, reasons: protectedManifests.get(manifest)! })),
    issues, objects: [...objects.keys()].sort().map((path): CatalogRetentionPlan['objects'][number] => {
      const { modifiedAt, age } = objects.get(path)!;
      const manifests = paths.get(path);
      if (manifests) return { path, modifiedAt, disposition: 'protected', manifests };
      if (age !== 'old-enough') return { path, modifiedAt, disposition: 'deferred', reason: age };
      if (issues.length) return { path, modifiedAt, disposition: 'deferred', reason: 'incomplete-evidence' };
      return { path, modifiedAt, disposition: 'unreferenced-candidate' };
    }) };
}
