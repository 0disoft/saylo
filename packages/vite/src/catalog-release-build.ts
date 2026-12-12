import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { encodeCatalog, validateCatalogManifest } from '@0disoft/saylo-core';
import type { CatalogManifest, CompactCatalog, ParsedCatalog } from '@0disoft/saylo-core';
import { catalogMessageKeys, readMessageRegistry } from '@0disoft/saylo-typegen/review-check';
import { assertRichTextKeys } from '@0disoft/saylo-typegen/config';
import { assertReleaseCompatibility, CONTRACT_FORMAT, readCatalogReleaseFormat, RELEASE_FORMAT, releaseSchemas,
  SHARED_RELEASE_FORMAT } from './catalog-release.js';
import type { CatalogReleaseContract, CatalogReleaseFormat } from './catalog-release.js';
import { catalogArtifactPath, releaseManifestName, releaseManifestPath, releasesDirectory,
  sharedBlobsDirectory } from './catalog-release-layout.js';
import { catalogContractIdentity, namespaceFormat, readRevisionProfiles, revisionFormat } from './catalog-revision-document.js';
import type { RevisionProfile } from './catalog-revision-document.js';
import { CatalogRegistry } from './catalog-registry.js';
import { readIncludedKeys, selectBuildCatalogs } from './build-keys.js';
import { assertCatalogMessageProject, validateCatalogContractPolicy } from './catalog-contract-policy.js';
import { scanCatalogsStrict } from './catalog-files.js';
import type { SayloViteOptions } from './types.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const encode = (value: unknown) => JSON.stringify(value);
type PackedAssets = WeakMap<CompactCatalog, { body: string; sha256: string }>;

function packedAsset(catalog: CompactCatalog, assets: PackedAssets) {
  const cached = assets.get(catalog);
  if (cached) return cached;
  const body = encode(catalog);
  const asset = { body, sha256: digest(body) };
  assets.set(catalog, asset);
  return asset;
}

export function createReleaseContract(manifest: CatalogManifest, initialLocale: string, selectedKeys: readonly string[] | undefined,
  requireCompleteTranslations: boolean, requireReviewedTranslations: boolean, checkLocales?: readonly string[],
  messageProject?: CatalogReleaseContract['messageProject']): CatalogReleaseContract {
  return { format: CONTRACT_FORMAT, baseLocale: manifest.baseLocale, initialLocale, locales: manifest.availableLocales,
    schemas: releaseSchemas(manifest), selectedKeys: selectedKeys === undefined ? null : [...selectedKeys].sort(),
    requireCompleteTranslations, requireReviewedTranslations, ...(checkLocales ? { checkLocales } : {}), ...(messageProject ? { messageProject } : {}) };
}

function prepareRelease(catalogs: readonly ParsedCatalog[], contract: CatalogReleaseContract, assets?: PackedAssets) {
  const packed = [...catalogs].sort((a, b) => a.locale.localeCompare(b.locale) || a.namespace.localeCompare(b.namespace))
    .map(catalog => encodeCatalog(catalog));
  const session = createHash('sha256');
  for (const catalog of packed) session.update(assets ? packedAsset(catalog, assets).sha256 : digest(encode(catalog)));
  const sessionId = `saylo-http:${session.digest('hex')}`;
  const registry = new CatalogRegistry(sessionId, contract.baseLocale, catalogs);
  const manifest = validateCatalogManifest(registry.manifest());
  assertReleaseCompatibility(contract, manifest);
  return { packed, registry, manifest };
}

/** Content-addressed output. The manifest pins pair bytes as well as Saylo's pair stamps. */
export function buildReleaseAssets(catalogs: readonly ParsedCatalog[], contract: CatalogReleaseContract, format: CatalogReleaseFormat = 'v1') {
  const packedAssets: PackedAssets = new WeakMap();
  const { packed, registry, manifest } = prepareRelease(catalogs, contract, format === 'v1' ? undefined : packedAssets);
  if (contract.messageProject && format !== 'v3') throw new TypeError('A managed catalog contract requires v3 releases.');
  if (format === 'v3') return buildRevisionAssets(packed, manifest, contract, packedAssets);
  const blobs = new Map<string, string>();
  const sharedBlobs = new Map<string, string>();
  const assets = packed.map(catalog => {
    const outcome = registry.load(catalog.locale, catalog.namespace);
    if (outcome.status !== 'present') throw new Error('Release asset has no present catalog.');
    if (format === 'v2') {
      const { body, sha256 } = packedAsset(catalog, packedAssets);
      sharedBlobs.set(catalogArtifactPath(format, sha256), body);
      return { key: outcome.key, sha256 };
    }
    const body = encode({ ...outcome, catalog });
    const sha256 = digest(body);
    blobs.set(catalogArtifactPath(format, sha256), body);
    return { key: outcome.key, sha256 };
  });
  const descriptor = encode({ format: format === 'v2' ? SHARED_RELEASE_FORMAT : RELEASE_FORMAT, manifest, assets });
  const releaseId = digest(descriptor);
  blobs.set(releaseManifestName, descriptor);
  return { releaseId, blobs, sharedBlobs, manifestPath: releaseManifestPath(releaseId) };
}

function buildRevisionAssets(catalogs: readonly CompactCatalog[], manifest: CatalogManifest,
  contract: CatalogReleaseContract, packedAssets: PackedAssets) {
  const sharedBlobs = new Map<string, string>();
  const profile = buildRevisionProfile(catalogs, manifest, contract, sharedBlobs, packedAssets);
  return { ...buildRevisionRoot([profile], sharedBlobs), contractId: profile.contractId };
}

function buildRevisionProfile(catalogs: readonly CompactCatalog[], manifest: CatalogManifest,
  contract: CatalogReleaseContract, sharedBlobs: Map<string, string>, packedAssets: PackedAssets): RevisionProfile {
  const contractId = digest(catalogContractIdentity(contract));
  const byNamespace = new Map<string, { locale: string; sha256: string }[]>();
  const store = (value: unknown) => {
    const body = encode(value);
    const sha256 = digest(body);
    sharedBlobs.set(catalogArtifactPath('v3', sha256), body);
    return sha256;
  };
  for (const catalog of catalogs) {
    const { body, sha256 } = packedAsset(catalog, packedAssets);
    sharedBlobs.set(catalogArtifactPath('v3', sha256), body);
    const assets = byNamespace.get(catalog.namespace) ?? [];
    assets.push({ locale: catalog.locale, sha256 });
    byNamespace.set(catalog.namespace, assets);
  }
  const namespaces = releaseSchemas(manifest).map(({ namespace, fingerprint }) => ({ namespace, fingerprint,
    sha256: store({ format: namespaceFormat, namespace, assets: byNamespace.get(namespace) }) }));
  return { contractId, baseLocale: manifest.baseLocale, locales: manifest.availableLocales, namespaces };
}

function buildRevisionRoot(profiles: readonly RevisionProfile[], sharedBlobs: Map<string, string>) {
  const descriptor = encode({ format: revisionFormat, profiles });
  const releaseId = digest(descriptor);
  const blobs = new Map([[releaseManifestName, descriptor]]);
  return { releaseId, blobs, sharedBlobs, manifestPath: releaseManifestPath(releaseId) };
}

async function writeSharedCatalogBlobs(root: string, blobs: ReadonlyMap<string, string>): Promise<void> {
  const directory = path.join(root, sharedBlobsDirectory);
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory()) throw new TypeError('Catalog blob directory must not be a symlink.');
  for (const [file, contents] of blobs) {
    const destination = path.join(root, file);
    const bytes = Buffer.from(contents);
    const matchesExisting = async () => {
      const info = await lstat(destination).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info) return false;
      if (!info.isFile() || info.size !== bytes.length || !bytes.equals(await readFile(destination)))
        throw new Error(`Existing immutable catalog blob does not match ${file}.`);
      return true;
    };
    if (await matchesExisting()) continue;
    const temporary = path.join(directory, `.saylo-${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx');
    try {
      try { await handle.writeFile(bytes); }
      finally { await handle.close(); }
      try { await link(temporary, destination); }
      catch (error) {
        // A concurrent writer may already have published these same immutable bytes.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !await matchesExisting()) throw error;
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

export interface CatalogRevisionProfileInput {
  readonly localesDir: string;
  readonly contract: CatalogReleaseContract;
  readonly richText?: SayloViteOptions['richText'];
  /** Required if the app contract requires review. Relative to root. */
  readonly reviews?: string;
  readonly messageRegistry?: string;
}

export interface WriteCatalogReleaseOptions extends CatalogRevisionProfileInput {
  readonly root?: string;
  readonly outDir: string;
  /** Legacy contracts default to v1. Managed contracts require and default to the v3 revision format. */
  readonly releaseFormat?: CatalogReleaseFormat;
}

export interface PrepareCatalogRevisionOptions {
  readonly root?: string;
  /** At least two distinct app contracts and their catalog source snapshots. */
  readonly profiles: readonly CatalogRevisionProfileInput[];
}

export interface WriteCatalogRevisionOptions extends PrepareCatalogRevisionOptions {
  readonly outDir: string;
}

/** Error from preparing a profile, with its zero-based input position. */
export class CatalogRevisionProfileError extends Error {
  override readonly name = 'CatalogRevisionProfileError';
  constructor(readonly profileIndex: number, cause: unknown) {
    super(`Catalog revision profile ${profileIndex + 1}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

async function prepareProfile(root: string, { localesDir, contract, richText, reviews, messageRegistry: registryFile }:
  CatalogRevisionProfileInput, scan = scanCatalogsStrict) {
  if (contract?.format !== CONTRACT_FORMAT || typeof contract.requireCompleteTranslations !== 'boolean' ||
      typeof contract.requireReviewedTranslations !== 'boolean' ||
      (contract.requireReviewedTranslations && !reviews?.trim()) ||
      (contract.selectedKeys !== null && !Array.isArray(contract.selectedKeys)))
    throw new Error('A valid app catalog contract and its required review ledger must be supplied.');
  const selectedKeys = contract.selectedKeys === null ? undefined : readIncludedKeys(contract.selectedKeys);
  const scanned = await scan(path.resolve(root, localesDir), richText);
  const messageRegistry = registryFile === undefined ? undefined : await readMessageRegistry(path.resolve(root, registryFile),
    catalogMessageKeys(scanned, contract.baseLocale));
  await validateCatalogContractPolicy(scanned.files, scanned.localeDirectories, contract, {
    ...(reviews ? { reviews: path.resolve(root, reviews) } : {}),
    ...(messageRegistry ? { messageRegistry } : {}),
  });
  const catalogs = scanned.files.map(file => file.catalog);
  assertRichTextKeys(catalogs, contract.baseLocale, richText);
  const selected = selectBuildCatalogs(catalogs, contract.baseLocale, selectedKeys);
  assertCatalogMessageProject(selected, contract, messageRegistry);
  return selected;
}

/** Run the release writer's input checks and prepare the immutable assets without touching its destination. */
export async function prepareCatalogRelease(root: string, options: Omit<WriteCatalogReleaseOptions, 'outDir' | 'root'>) {
  const { localesDir, releaseFormat, contract, richText, reviews, messageRegistry } = options;
  const input = { localesDir, contract: structuredClone(contract),
    ...(richText === undefined ? {} : { richText: structuredClone(richText) }),
    ...(reviews === undefined ? {} : { reviews }), ...(messageRegistry === undefined ? {} : { messageRegistry }) };
  const format = readCatalogReleaseFormat(releaseFormat ?? undefined, input.contract?.messageProject !== undefined);
  const catalogs = await prepareProfile(root, input);
  return buildReleaseAssets(catalogs, input.contract, format);
}

/** Generate a release without invoking the app's JavaScript build or changing a deployment pointer. */
export async function writeCatalogRelease(options: WriteCatalogReleaseOptions) {
  const { root = process.cwd(), outDir } = options;
  const release = await prepareCatalogRelease(root, options);
  return publishRelease(path.resolve(root, outDir), release);
}

async function prepareRevisionAssets(root: string, inputs: readonly CatalogRevisionProfileInput[]) {
  if (!Array.isArray(inputs) || inputs.length < 2)
    throw new TypeError('A coordinated catalog revision needs at least two app contracts.');
  const profiles = structuredClone(inputs);
  const scans = new Map<string, { policy: CatalogRevisionProfileInput['richText'];
    snapshot: Awaited<ReturnType<typeof scanCatalogsStrict>> }[]>();
  const scan: typeof scanCatalogsStrict = async (directory, policy) => {
    const canonical = await realpath(directory);
    const entries = scans.get(canonical) ?? [];
    const cached = entries.find(entry => isDeepStrictEqual(entry.policy, policy));
    if (cached) return cached.snapshot;
    const snapshot = await scanCatalogsStrict(canonical, policy);
    entries.push({ policy, snapshot });
    scans.set(canonical, entries);
    return snapshot;
  };

  const sharedBlobs = new Map<string, string>();
  const packedAssets: PackedAssets = new WeakMap();
  const revisions: RevisionProfile[] = [];
  for (const [index, profile] of profiles.entries()) {
    try {
      const catalogs = await prepareProfile(root, profile, scan);
      const { packed, manifest } = prepareRelease(catalogs, profile.contract, packedAssets);
      revisions.push(buildRevisionProfile(packed, manifest, profile.contract, sharedBlobs, packedAssets));
    } catch (error) { throw new CatalogRevisionProfileError(index, error); }
  }
  revisions.sort((a, b) => a.contractId.localeCompare(b.contractId));
  readRevisionProfiles({ format: revisionFormat, profiles: revisions });
  return { release: buildRevisionRoot(revisions, sharedBlobs), contractIds: revisions.map(profile => profile.contractId) };
}

/** Validate a coordinated v3 revision and report its content addresses without writing files. */
export async function prepareCatalogRevision({ root = process.cwd(), profiles }: PrepareCatalogRevisionOptions) {
  const { release: { releaseId, manifestPath }, contractIds } = await prepareRevisionAssets(root, profiles);
  return { releaseId, manifestPath, contractIds };
}

/** Publish one immutable v3 root for multiple app builds, deduplicating identical blobs. */
export async function writeCatalogRevision({ root = process.cwd(), profiles, outDir }: WriteCatalogRevisionOptions) {
  const { release, contractIds } = await prepareRevisionAssets(root, profiles).catch(error => {
    // Keep the writer's established errors, including catalog diagnostics and codes.
    throw error instanceof CatalogRevisionProfileError ? error.cause : error;
  });
  return { ...await publishRelease(path.resolve(root, outDir), release), contractIds };
}

async function publishRelease(output: string, release: ReturnType<typeof buildReleaseAssets>) {
  if (release.sharedBlobs.size) await writeSharedCatalogBlobs(output, release.sharedBlobs);
  const parent = path.join(output, releasesDirectory);
  const destination = path.join(parent, release.releaseId);
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(path.join(parent, '.saylo-'));
  try {
    for (const [file, contents] of release.blobs) await writeFile(path.join(stage, file), contents);
    try { await rename(stage, destination); }
    catch (cause) {
      // Publishing the same immutable release is idempotent, including concurrent writers.
      for (const [file, contents] of release.blobs) {
        const saved = await readFile(path.join(destination, file), 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw new AggregateError([cause, error],
            `Unable to publish immutable catalog release ${release.releaseId}. Failed to verify ${file}: ${error.message}`, { cause });
        });
        if (saved !== contents) throw new Error(`Unable to publish immutable catalog release ${release.releaseId}.`, { cause });
      }
    }
  } finally {
    if (path.dirname(stage) !== parent || !path.basename(stage).startsWith('.saylo-')) throw new Error('Unexpected release staging path.');
    await rm(stage, { recursive: true, force: true });
  }
  return { releaseId: release.releaseId, manifestPath: release.manifestPath };
}
