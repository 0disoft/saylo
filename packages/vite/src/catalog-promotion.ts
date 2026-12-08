import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CatalogLoadError } from '@0disoft/saylo-core';
import { validateBuildCatalogs } from './build-validation.js';
import type { CatalogFile } from './catalog-files.js';
import { CONTRACT_FORMAT } from './catalog-release.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { readCheckLocales } from './complete-translations.js';
import { readMessageRegistry } from '@0disoft/saylo-typegen/review-check';
import { selectMessageProject } from './catalog-release-build.js';
import { readCatalogVerificationConcurrency, verifyCatalogPairs } from './catalog-release-preflight.js';
import { openHttpCatalogRelease } from './http-catalog-source.js';
import { assertPointer, assertPromotionArtifact, assertPromotionManifest as assertManifest,
  samePointer, stalePointer as stale } from './catalog-promotion-pointer.js';
import type { CatalogPointer } from './catalog-promotion-pointer.js';
export { createS3CatalogPromotionStore } from './catalog-promotion-s3.js';
export type { S3CatalogPromotionStoreOptions } from './catalog-promotion-s3.js';
export { readCatalogReleaseInventory } from './catalog-release-inventory.js';
export type { CatalogReleaseInventory } from './catalog-release-inventory.js';
export { planCatalogRetention } from './catalog-retention.js';
export type { CatalogRetentionOptions, CatalogRetentionPlan, CatalogStorageListing } from './catalog-retention.js';
export { collectFileCatalogStorageListing, collectS3CatalogStorageListing } from './catalog-storage-listing.js';
export type { S3CatalogStorageListingOptions, S3CatalogStoragePage } from './catalog-storage-listing.js';

export interface CatalogPromotionStore {
  readonly id: string;
  readPointer(): Promise<CatalogPointer>;
  readArtifact(relativePath: string, signal?: AbortSignal): Promise<Uint8Array | undefined>;
  /** Compare the expected revision and replace the pointer as one operation. */
  compareAndSwap(expected: CatalogPointer, manifest: string, signal?: AbortSignal): Promise<CatalogPointer>;
}

export interface CatalogPromotionPlan {
  readonly format: 'saylo-catalog-promotion/v1';
  readonly store: string;
  readonly contract: string;
  readonly expected: CatalogPointer;
  readonly manifest: string;
}

export interface CatalogPromotionReceipt {
  readonly format: 'saylo-catalog-promotion-receipt/v1';
  readonly plan: CatalogPromotionPlan;
  readonly current: CatalogPointer;
}

interface PromotionOptions {
  readonly store: CatalogPromotionStore;
  readonly contract: CatalogReleaseContract;
  readonly reviews?: string;
  readonly messageRegistry?: string;
  readonly signal?: AbortSignal;
  /** Maximum concurrent pair reads during verification, 1–32. Defaults to 8. */
  readonly verificationConcurrency?: number;
}

const origin = 'https://saylo-catalog.invalid/';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function contractId(contract: CatalogReleaseContract): string {
  if (contract?.format !== CONTRACT_FORMAT || typeof contract.requireCompleteTranslations !== 'boolean' ||
      typeof contract.requireReviewedTranslations !== 'boolean') throw new TypeError('Invalid app catalog contract.');
  return digest(JSON.stringify([contract.format, contract.baseLocale, contract.initialLocale, contract.locales,
    contract.schemas, contract.selectedKeys, contract.requireCompleteTranslations, contract.requireReviewedTranslations, contract.checkLocales, ...(contract.messageProject ? [contract.messageProject] : [])]));
}

async function verifyCandidate(options: PromotionOptions, manifest: string) {
  const { store, reviews, signal } = options;
  const concurrency = readCatalogVerificationConcurrency(options.verificationConcurrency);
  const contract = structuredClone(options.contract);
  assertManifest(manifest);
  if (contract.requireReviewedTranslations && !reviews?.trim()) throw new TypeError('This catalog contract requires a review ledger.');
  signal?.throwIfAborted();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const relativePath = new URL(String(input)).pathname.slice(1);
    assertPromotionArtifact(relativePath);
    const bytes = await store.readArtifact(relativePath, init?.signal ?? undefined);
    return bytes === undefined ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(bytes));
  };
  const verified = await openHttpCatalogRelease(new URL(manifest, origin), {
    fetch, contract, ...(signal ? { signal } : {}),
  });
  const registry = options.messageRegistry === undefined ? undefined : await readMessageRegistry(options.messageRegistry, undefined, signal);
  if (!!contract.messageProject !== !!registry) throw new TypeError('A managed app catalog contract requires its message registry.');
  const files: CatalogFile[] | undefined = contract.requireCompleteTranslations || contract.requireReviewedTranslations || registry ? [] : undefined;
  await verifyCatalogPairs(verified.catalogSource, signal, files && ((catalog, index) => {
    files[index] = { file: catalog.sourceName, source: '', catalog };
  }), { concurrency });
  if (files) {
    // Keep manifest order for policy diagnostics, skipping missing pairs.
    const catalogs = files.flat();
    if (JSON.stringify(selectMessageProject(catalogs.map(file => file.catalog), contract.baseLocale, registry)) !==
        JSON.stringify(contract.messageProject))
      throw new TypeError('Persistent message IDs do not match the app catalog contract.');
    await validateBuildCatalogs(catalogs, new Map(contract.locales.map(locale => [locale, locale])), {
      baseLocale: contract.baseLocale, initialLocale: contract.initialLocale,
      requireComplete: contract.requireCompleteTranslations || contract.requireReviewedTranslations,
      checkLocales: readCheckLocales(contract.checkLocales), ...(reviews === undefined ? {} : { reviews }),
      ...(registry ? { messageRegistry: registry } : {}),
    });
  }
  signal?.throwIfAborted();
}

async function makePlan(options: PromotionOptions, expected: CatalogPointer, manifest: string): Promise<CatalogPromotionPlan> {
  assertPointer(expected);
  const contract = contractId(options.contract);
  const checkpoint = { ...expected };
  await verifyCandidate(options, manifest);
  return { format: 'saylo-catalog-promotion/v1', store: options.store.id, contract, expected: checkpoint, manifest };
}

/** Check the store and all candidate artifacts without replacing the pointer. */
export async function planCatalogPromotion(options: PromotionOptions, manifest: string): Promise<CatalogPromotionPlan> {
  return makePlan(options, await options.store.readPointer(), manifest);
}

function assertPlan(options: PromotionOptions, plan: CatalogPromotionPlan) {
  if (plan?.format !== 'saylo-catalog-promotion/v1' || plan.store !== options.store.id || plan.contract !== contractId(options.contract))
    throw new TypeError('Promotion plan belongs to a different store or catalog contract.');
  assertPointer(plan.expected);
  assertManifest(plan.manifest);
}

/** Recheck candidate files and commit only if the stored pointer still matches the plan. */
export async function applyCatalogPromotion(options: PromotionOptions, input: CatalogPromotionPlan): Promise<CatalogPromotionReceipt> {
  const plan = structuredClone(input);
  assertPlan(options, plan);
  if (!samePointer(await options.store.readPointer(), plan.expected)) throw stale();
  await verifyCandidate(options, plan.manifest);
  const current = await options.store.compareAndSwap(plan.expected, plan.manifest, options.signal);
  return { format: 'saylo-catalog-promotion-receipt/v1', plan, current };
}

/** Plan the reverse of an applied promotion using its recorded pointer revision. */
export async function planCatalogRollback(options: PromotionOptions, receipt: CatalogPromotionReceipt): Promise<CatalogPromotionPlan> {
  if (receipt?.format !== 'saylo-catalog-promotion-receipt/v1') throw new TypeError('Expected a catalog promotion receipt.');
  assertPlan(options, receipt.plan);
  assertPointer(receipt.current);
  if (receipt.current.manifest !== receipt.plan.manifest) throw new TypeError('Invalid catalog promotion receipt.');
  const previous = receipt.plan.expected.manifest;
  if (previous === null || previous === receipt.current.manifest) throw new Error('This promotion has no earlier manifest to restore.');
  if (!samePointer(await options.store.readPointer(), receipt.current)) throw stale();
  return makePlan(options, receipt.current, previous);
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Single-directory, local filesystem store. Cooperating writers share one lock. */
export async function createFileCatalogPromotionStore(directory: string): Promise<CatalogPromotionStore> {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new TypeError('Catalog store must be a directory.');
  const pointer = path.join(root, 'current.json');
  const lock = path.join(root, '.saylo-promotion.lock');
  async function readPointer(): Promise<CatalogPointer> {
    try {
      if (!(await lstat(pointer)).isFile()) throw new TypeError('Catalog pointer must be a regular file.');
      const handle = await open(pointer, 'r');
      try {
        const info = await handle.stat({ bigint: true });
        const source = await handle.readFile('utf8');
        const after = await handle.stat({ bigint: true });
        if (info.ctimeNs !== after.ctimeNs || info.mtimeNs !== after.mtimeNs || info.size !== after.size) throw stale();
        const manifest: unknown = JSON.parse(source.replace(/^\uFEFF/, ''))?.manifest;
        assertManifest(manifest);
        const revision = digest(`${info.dev}:${info.ino}:${info.birthtimeNs}:${info.ctimeNs}:${source}`);
        return { manifest, revision };
      } finally { await handle.close(); }
    } catch (error) {
      if (missing(error)) return { manifest: null, revision: null };
      throw error;
    }
  }
  return {
    id: root, readPointer,
    async readArtifact(relativePath, signal) {
      assertPromotionArtifact(relativePath);
      try {
        const file = path.join(root, relativePath);
        const resolved = await realpath(file);
        if (path.relative(root, resolved).split(path.sep).join('/') !== relativePath || !(await lstat(resolved)).isFile())
          throw new TypeError('Catalog artifacts must be regular files in the release directory.');
        return await readFile(resolved, signal ? { signal } : {});
      } catch (error) { if (!missing(error)) throw error; }
    },
    async compareAndSwap(expected, manifest, signal) {
      assertManifest(manifest);
      signal?.throwIfAborted();
      await mkdir(lock).catch(cause => {
        if ((cause as NodeJS.ErrnoException).code === 'EEXIST')
          throw new CatalogLoadError('CATALOG_POINTER_BUSY', 'Another catalog promotion holds the pointer lock.', { cause });
        throw cause;
      });
      const temporary = path.join(lock, randomUUID());
      try {
        const current = await readPointer();
        if (!samePointer(current, expected)) throw stale();
        if (current.manifest === manifest) return current;
        await writeFile(temporary, JSON.stringify({ manifest }) + '\n', { flag: 'wx', ...(signal ? { signal } : {}) });
        if (!samePointer(await readPointer(), expected)) throw stale();
        signal?.throwIfAborted();
        await rename(temporary, pointer);
        return await readPointer();
      } finally {
        try { await rm(temporary, { force: true }); } finally { await rmdir(lock); }
      }
    },
  };
}
