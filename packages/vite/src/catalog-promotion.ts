import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CatalogLoadError } from '@0disoft/saylo-core';
import type { CatalogSource } from '@0disoft/saylo-core';
import { validateBuildCatalogs } from './build-validation.js';
import type { CatalogFile } from './catalog-files.js';
import { CONTRACT_FORMAT } from './catalog-release.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { readCheckLocales } from './complete-translations.js';
import { readMessageRegistry } from '@0disoft/saylo-typegen/review-check';
import { selectMessageProject } from './catalog-release-build.js';
import { readCatalogVerificationConcurrency, verifyCatalogPairs } from './catalog-release-preflight.js';
import { openHttpCatalogRelease } from './http-catalog-source.js';
import { catalogContractIdentity, isRevisionDocument, readRevisionProfiles } from './catalog-revision-document.js';
import { openRevisionPayload } from './http-catalog-revision.js';
import { releaseManifestDigest } from './catalog-release-layout.js';
import { timeoutDuration } from './scheduling.js';
import { createPromotionVerification } from './catalog-promotion-verification.js';
import type { CatalogPromotionVerificationOptions } from './catalog-promotion-verification.js';
import { assertPointer, assertPromotionArtifact, assertPromotionManifest as assertManifest,
  samePointer, stalePointer as stale } from './catalog-promotion-pointer.js';
import type { CatalogPointer } from './catalog-promotion-pointer.js';
export { createS3CatalogPromotionStore } from './catalog-promotion-s3.js';
export type { S3CatalogPromotionStoreOptions } from './catalog-promotion-s3.js';
export { readCatalogReleaseInventory } from './catalog-release-inventory.js';
export type { CatalogReleaseInventory } from './catalog-release-inventory.js';
export { planCatalogRetention } from './catalog-retention.js';
export type { CatalogRetentionOptions, CatalogRetentionPlan, CatalogStorageListing } from './catalog-retention.js';
export type { CatalogPromotionReadLimits, CatalogPromotionVerificationOptions, CatalogPromotionVerificationReport } from './catalog-promotion-verification.js';
export { collectFileCatalogStorageListing, collectS3CatalogStorageListing } from './catalog-storage-listing.js';
export type { S3CatalogStorageListingOptions, S3CatalogStoragePage } from './catalog-storage-listing.js';

export interface CatalogPromotionStore {
  readonly id: string;
  readPointer(): Promise<CatalogPointer>;
  readArtifact(relativePath: string, signal?: AbortSignal): Promise<Uint8Array | undefined>;
  /** Optional byte stream for bounded artifact reads. The consumer cancels on failure or abort. */
  openArtifact?(relativePath: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | undefined>;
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

interface PromotionStoreOptions extends CatalogPromotionVerificationOptions {
  readonly store: CatalogPromotionStore;
  readonly signal?: AbortSignal;
  /** Maximum concurrent pair reads during verification, 1–32. Defaults to 8. */
  readonly verificationConcurrency?: number;
}

export interface CatalogPromotionProfile {
  readonly contract: CatalogReleaseContract;
  readonly reviews?: string;
  readonly messageRegistry?: string;
}

interface PromotionOptions extends PromotionStoreOptions, CatalogPromotionProfile {}

export interface CatalogRolloutOptions extends PromotionStoreOptions {
  /** Every app contract advertised by the shared v3 root. */
  readonly profiles: readonly CatalogPromotionProfile[];
}

export interface CatalogRolloutPlan {
  readonly format: 'saylo-catalog-rollout/v1';
  readonly store: string;
  readonly contractIds: readonly string[];
  readonly expected: CatalogPointer;
  readonly manifest: string;
}

export interface CatalogRolloutReceipt {
  readonly format: 'saylo-catalog-rollout-receipt/v1';
  readonly plan: CatalogRolloutPlan;
  readonly current: CatalogPointer;
}

const origin = 'https://saylo-catalog.invalid/';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function contractId(contract: CatalogReleaseContract): string {
  if (contract?.format !== CONTRACT_FORMAT || typeof contract.requireCompleteTranslations !== 'boolean' ||
      typeof contract.requireReviewedTranslations !== 'boolean') throw new TypeError('Invalid app catalog contract.');
  return digest(JSON.stringify([contract.format, contract.baseLocale, contract.initialLocale, contract.locales,
    contract.schemas, contract.selectedKeys, contract.requireCompleteTranslations, contract.requireReviewedTranslations, contract.checkLocales, ...(contract.messageProject ? [contract.messageProject] : [])]));
}

function prepareRollout(inputs: readonly CatalogPromotionProfile[]) {
  if (!Array.isArray(inputs) || inputs.length < 2)
    throw new TypeError('A catalog rollout needs at least two app contracts.');
  const profiles = inputs.map(snapshotProfile);
  const contractIds = profiles.map(({ contract }) => {
    contractId(contract);
    return digest(catalogContractIdentity(contract));
  }).sort();
  if (new Set(contractIds).size !== contractIds.length) throw new TypeError('A catalog rollout has duplicate app contracts.');
  return { profiles, contractIds };
}

async function verifyCandidate(options: PromotionStoreOptions, manifest: string, profiles: readonly CatalogPromotionProfile[],
  contractIds?: readonly string[]) {
  const concurrency = readCatalogVerificationConcurrency(options.verificationConcurrency);
  assertManifest(manifest);
  const attempt = createPromotionVerification(options, manifest);
  const { signal } = attempt;
  const url = new URL(manifest, origin);
  const releaseId = releaseManifestDigest(manifest)!;
  try {
    signal.throwIfAborted();
    if (contractIds) {
      const payload = await attempt.verified(manifest, releaseId, attempt.root);
      assertCandidateProfiles(payload, contractIds);
      for (const profile of profiles) {
        const id = digest(catalogContractIdentity(profile.contract));
        await attempt.profile(id, async (stats, stage) => {
          if (profile.contract.requireReviewedTranslations && !profile.reviews?.trim())
            throw new TypeError('This catalog contract requires a review ledger.');
          const revision = await openRevisionPayload(payload, url, releaseId,
            (asset, hash, abort) => attempt.verified(asset.pathname.slice(1), hash, stats, abort),
            { contract: profile.contract, timeoutMs: timeoutDuration(), maxCachedCatalogs: 0 });
          const source = await revision.openScope(revision.namespaces, signal);
          await verifyProfilePolicies(source, profile, concurrency, stage, signal);
        });
      }
    } else {
      const profile = profiles[0]!;
      await attempt.profile(contractId(profile.contract), async (stats, stage) => {
        if (profile.contract.requireReviewedTranslations && !profile.reviews?.trim())
          throw new TypeError('This catalog contract requires a review ledger.');
        let root: Uint8Array | undefined;
        const verified = await openHttpCatalogRelease(url, { contract: profile.contract, signal, async fetch(input, init) {
          const path = new URL(String(input)).pathname.slice(1);
          const body = await attempt.read(path, path === manifest ? attempt.root : stats, init?.signal ?? undefined);
          if (path === manifest) root = body;
          return body ? new Response(body) : new Response(null, { status: 404 });
        } });
        assertCandidateProfiles(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(root)));
        await verifyProfilePolicies(verified.catalogSource, profile, concurrency, stage, signal);
      });
    }
    signal.throwIfAborted();
    attempt.report('verified');
  } catch (error) {
    const rejected = attempt.normalize(error);
    attempt.report('rejected', rejected);
    throw rejected;
  }
}

function assertCandidateProfiles(document: unknown, expected?: readonly string[]) {
  if (!isRevisionDocument(document)) {
    if (expected) throw new CatalogLoadError('CATALOG_RELEASE_FORMAT', 'A catalog rollout needs a v3 revision.');
    return;
  }
  const actual = readRevisionProfiles(document).map(profile => profile.contractId).sort();
  if (!expected) {
    if (actual.length !== 1)
      throw new CatalogLoadError('CATALOG_CONTRACT', 'Use coordinated promotion with every app contract in this revision.');
    return;
  }
  if (actual.length !== expected.length || actual.some((id, index) => id !== expected[index]))
    throw new CatalogLoadError('CATALOG_CONTRACT', 'The catalog revision must contain exactly the app contracts in the rollout.');
}

async function verifyProfilePolicies(source: CatalogSource, { contract, reviews, messageRegistry }: CatalogPromotionProfile,
  concurrency: number, stage: (stage: 'catalogs' | 'policy') => void, signal?: AbortSignal) {
  stage('policy');
  const registry = messageRegistry === undefined ? undefined : await readMessageRegistry(messageRegistry, undefined, signal);
  if (!!contract.messageProject !== !!registry) throw new TypeError('A managed app catalog contract requires its message registry.');
  const files: CatalogFile[] | undefined = contract.requireCompleteTranslations || contract.requireReviewedTranslations || registry ? [] : undefined;
  stage('catalogs');
  await verifyCatalogPairs(source, signal, files && ((catalog, index) => {
    files[index] = { file: catalog.sourceName, source: '', catalog };
  }), { concurrency });
  if (files) {
    stage('policy');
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
}

async function makePlan(options: PromotionOptions, expected: CatalogPointer, manifest: string): Promise<CatalogPromotionPlan> {
  assertPointer(expected);
  const contract = contractId(options.contract);
  const checkpoint = { ...expected };
  await verifyCandidate(options, manifest, [snapshotProfile(options)]);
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
  const current = await commitCandidate(options, plan, [snapshotProfile(options)]);
  return { format: 'saylo-catalog-promotion-receipt/v1', plan, current };
}

/** Plan the reverse of an applied promotion using its recorded pointer revision. */
export async function planCatalogRollback(options: PromotionOptions, receipt: CatalogPromotionReceipt): Promise<CatalogPromotionPlan> {
  if (receipt?.format !== 'saylo-catalog-promotion-receipt/v1') throw new TypeError('Expected a catalog promotion receipt.');
  assertPlan(options, receipt.plan);
  const previous = await rollbackTarget(options.store, receipt.plan, receipt.current, 'promotion');
  return makePlan(options, receipt.current, previous);
}

type PointerChange = Pick<CatalogPromotionPlan, 'expected' | 'manifest'>;

async function commitCandidate(options: PromotionStoreOptions, plan: PointerChange,
  profiles: readonly CatalogPromotionProfile[], contractIds?: readonly string[]) {
  if (!samePointer(await options.store.readPointer(), plan.expected)) throw stale();
  await verifyCandidate(options, plan.manifest, profiles, contractIds);
  return options.store.compareAndSwap(plan.expected, plan.manifest, options.signal);
}

async function rollbackTarget(store: CatalogPromotionStore, plan: PointerChange, current: CatalogPointer,
  operation: 'promotion' | 'rollout') {
  assertPointer(current);
  if (current.manifest !== plan.manifest) throw new TypeError('Invalid catalog ' + operation + ' receipt.');
  const previous = plan.expected.manifest;
  if (previous === null || previous === current.manifest) throw new Error('This ' + operation + ' has no earlier manifest to restore.');
  if (!samePointer(await store.readPointer(), current)) throw stale();
  return previous;
}

function snapshotProfile({ contract, reviews, messageRegistry }: CatalogPromotionProfile): CatalogPromotionProfile {
  return { contract: structuredClone(contract), ...(reviews === undefined ? {} : { reviews }),
    ...(messageRegistry === undefined ? {} : { messageRegistry }) };
}

async function makeRolloutPlan(options: PromotionStoreOptions, rollout: ReturnType<typeof prepareRollout>,
  expected: CatalogPointer, manifest: string): Promise<CatalogRolloutPlan> {
  assertPointer(expected);
  const checkpoint = { ...expected };
  await verifyCandidate(options, manifest, rollout.profiles, rollout.contractIds);
  return { format: 'saylo-catalog-rollout/v1', store: options.store.id, contractIds: rollout.contractIds, expected: checkpoint, manifest };
}

/** Verify every advertised app contract without changing the shared deployment pointer. */
export async function planCatalogRollout(options: CatalogRolloutOptions, manifest: string): Promise<CatalogRolloutPlan> {
  const rollout = prepareRollout(options.profiles);
  return makeRolloutPlan(options, rollout, await options.store.readPointer(), manifest);
}

function assertRolloutPlan(plan: CatalogRolloutPlan, store: string, contracts: readonly string[]) {
  if (plan?.format !== 'saylo-catalog-rollout/v1' || plan.store !== store || !Array.isArray(plan.contractIds) ||
      plan.contractIds.length !== contracts.length || contracts.some((id, index) => plan.contractIds[index] !== id))
    throw new TypeError('Rollout plan belongs to a different store or app contract set.');
  assertPointer(plan.expected);
  assertManifest(plan.manifest);
}

/** Check all destination profiles again, then atomically replace the shared pointer. */
export async function applyCatalogRollout(options: CatalogRolloutOptions, input: CatalogRolloutPlan): Promise<CatalogRolloutReceipt> {
  const rollout = prepareRollout(options.profiles);
  const plan = structuredClone(input);
  assertRolloutPlan(plan, options.store.id, rollout.contractIds);
  const current = await commitCandidate(options, plan, rollout.profiles, rollout.contractIds);
  return { format: 'saylo-catalog-rollout-receipt/v1', plan, current };
}

/** Restore a prior root that still supports every live app contract. */
export async function planCatalogRolloutRollback(options: CatalogRolloutOptions, input: CatalogRolloutReceipt): Promise<CatalogRolloutPlan> {
  const rollout = prepareRollout(options.profiles);
  const receipt = structuredClone(input);
  if (receipt?.format !== 'saylo-catalog-rollout-receipt/v1') throw new TypeError('Expected a catalog rollout receipt.');
  assertRolloutPlan(receipt.plan, options.store.id, rollout.contractIds);
  const previous = await rollbackTarget(options.store, receipt.plan, receipt.current, 'rollout');
  return makeRolloutPlan(options, rollout, receipt.current, previous);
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
  async function artifactPath(relativePath: string) {
    assertPromotionArtifact(relativePath);
    const resolved = await realpath(path.join(root, relativePath));
    if (path.relative(root, resolved).split(path.sep).join('/') !== relativePath || !(await lstat(resolved)).isFile())
      throw new TypeError('Catalog artifacts must be regular files in the release directory.');
    return resolved;
  }
  return {
    id: root, readPointer,
    async readArtifact(relativePath, signal) {
      try {
        return await readFile(await artifactPath(relativePath), signal ? { signal } : {});
      } catch (error) { if (!missing(error)) throw error; }
    },
    async openArtifact(relativePath, signal) {
      try {
        const file = await artifactPath(relativePath);
        signal?.throwIfAborted();
        const handle = await open(file, 'r');
        try {
          signal?.throwIfAborted();
          // Node and DOM declare BYOB readers differently, but the default reader yields the same bytes.
          return handle.readableWebStream({ autoClose: true }) as unknown as ReadableStream<Uint8Array>;
        } catch (error) { await handle.close(); throw error; }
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
