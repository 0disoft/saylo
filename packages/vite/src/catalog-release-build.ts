import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { encodeCatalog, validateCatalogManifest } from '@0disoft/saylo-core';
import type { CatalogManifest, ParsedCatalog } from '@0disoft/saylo-core';
import { catalogMessageKeys, readMessageRegistry } from '@0disoft/saylo-typegen/review-check';
import type { MessageRegistry } from '@0disoft/saylo-typegen/review-check';
import { assertRichTextKeys } from '@0disoft/saylo-typegen/config';
import { assertReleaseCompatibility, CONTRACT_FORMAT, readCatalogReleaseFormat, RELEASE_FORMAT, releaseSchemas,
  SHARED_RELEASE_FORMAT } from './catalog-release.js';
import type { CatalogReleaseContract, CatalogReleaseFormat } from './catalog-release.js';
import { catalogArtifactPath, releaseManifestName, releaseManifestPath, releasesDirectory,
  sharedBlobsDirectory } from './catalog-release-layout.js';
import { catalogContractIdentity, namespaceFormat, revisionFormat } from './catalog-revision-document.js';
import { CatalogRegistry } from './catalog-registry.js';
import { readIncludedKeys, selectBuildCatalogs } from './build-keys.js';
import { validateBuildCatalogs } from './build-validation.js';
import { scanCatalogsStrict } from './catalog-files.js';
import { readCheckLocales } from './complete-translations.js';
import type { SayloViteOptions } from './types.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const encode = (value: unknown) => JSON.stringify(value);

export function createReleaseContract(manifest: CatalogManifest, initialLocale: string, selectedKeys: readonly string[] | undefined,
  requireCompleteTranslations: boolean, requireReviewedTranslations: boolean, checkLocales?: readonly string[],
  messageProject?: CatalogReleaseContract['messageProject']): CatalogReleaseContract {
  return { format: CONTRACT_FORMAT, baseLocale: manifest.baseLocale, initialLocale, locales: manifest.availableLocales,
    schemas: releaseSchemas(manifest), selectedKeys: selectedKeys === undefined ? null : [...selectedKeys].sort(),
    requireCompleteTranslations, requireReviewedTranslations, ...(checkLocales ? { checkLocales } : {}), ...(messageProject ? { messageProject } : {}) };
}

export function selectMessageProject(catalogs: readonly ParsedCatalog[], baseLocale: string, registry: MessageRegistry | undefined) {
  if (!registry) return;
  const keys = catalogs.filter(catalog => catalog.locale === baseLocale)
    .flatMap(catalog => Object.keys(catalog.messages).map(id => catalog.namespace + ':' + id)).sort();
  return { projectId: registry.document.projectId, keys: keys.map(key => {
    const id = registry.byKey.get(key);
    if (!id) throw new TypeError('Missing persistent message ID for ' + key + '.');
    return [key, id] as const;
  }) };
}

/** Content-addressed output. The manifest pins pair bytes as well as Saylo's pair stamps. */
export function buildReleaseAssets(catalogs: readonly ParsedCatalog[], contract: CatalogReleaseContract, format: CatalogReleaseFormat = 'v1') {
  const packed = [...catalogs].sort((a, b) => a.locale.localeCompare(b.locale) || a.namespace.localeCompare(b.namespace))
    .map(catalog => encodeCatalog(catalog));
  const session = createHash('sha256');
  for (const catalog of packed) session.update(digest(encode(catalog)));
  const sessionId = `saylo-http:${session.digest('hex')}`;
  const registry = new CatalogRegistry(sessionId, contract.baseLocale, catalogs);
  const manifest = validateCatalogManifest(registry.manifest());
  assertReleaseCompatibility(contract, manifest);
  if (contract.messageProject && format !== 'v3') throw new TypeError('A managed catalog contract requires v3 releases.');
  if (format === 'v3') return buildRevisionAssets(packed, manifest, contract);
  const blobs = new Map<string, string>();
  const sharedBlobs = new Map<string, string>();
  const assets = packed.map(catalog => {
    const outcome = registry.load(catalog.locale, catalog.namespace);
    if (outcome.status !== 'present') throw new Error('Release asset has no present catalog.');
    const body = format === 'v2' ? encode(catalog) : encode({ ...outcome, catalog });
    const sha256 = digest(body);
    const files = format === 'v2' ? sharedBlobs : blobs;
    files.set(catalogArtifactPath(format, sha256), body);
    return { key: outcome.key, sha256 };
  });
  const descriptor = encode({ format: format === 'v2' ? SHARED_RELEASE_FORMAT : RELEASE_FORMAT, manifest, assets });
  const releaseId = digest(descriptor);
  blobs.set(releaseManifestName, descriptor);
  return { releaseId, blobs, sharedBlobs, manifestPath: releaseManifestPath(releaseId) };
}

function buildRevisionAssets(catalogs: readonly ReturnType<typeof encodeCatalog>[], manifest: CatalogManifest,
  contract: CatalogReleaseContract) {
  const blobs = new Map<string, string>();
  const sharedBlobs = new Map<string, string>();
  const contractId = digest(catalogContractIdentity(contract));
  const byNamespace = new Map<string, { locale: string; sha256: string }[]>();
  const store = (value: unknown) => {
    const body = encode(value);
    const sha256 = digest(body);
    sharedBlobs.set(catalogArtifactPath('v3', sha256), body);
    return sha256;
  };
  for (const catalog of catalogs) {
    const assets = byNamespace.get(catalog.namespace) ?? [];
    assets.push({ locale: catalog.locale, sha256: store(catalog) });
    byNamespace.set(catalog.namespace, assets);
  }
  const namespaces = releaseSchemas(manifest).map(({ namespace, fingerprint }) => ({ namespace, fingerprint,
    sha256: store({ format: namespaceFormat, namespace, assets: byNamespace.get(namespace) }) }));
  const descriptor = encode({ format: revisionFormat,
    profiles: [{ contractId, baseLocale: manifest.baseLocale, locales: manifest.availableLocales, namespaces }] });
  const releaseId = digest(descriptor);
  blobs.set(releaseManifestName, descriptor);
  return { releaseId, contractId, blobs, sharedBlobs, manifestPath: releaseManifestPath(releaseId) };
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

export interface WriteCatalogReleaseOptions {
  readonly root?: string;
  readonly localesDir: string;
  readonly outDir: string;
  readonly contract: CatalogReleaseContract;
  /** Legacy contracts default to v1. Managed contracts require and default to the v3 revision format. */
  readonly releaseFormat?: CatalogReleaseFormat;
  readonly richText?: SayloViteOptions['richText'];
  /** Required if the app contract requires review. Relative to root. */
  readonly reviews?: string;
  readonly messageRegistry?: string;
}

/** Generate a release without invoking the app's JavaScript build or changing a deployment pointer. */
export async function writeCatalogRelease(options: WriteCatalogReleaseOptions) {
  const { root = process.cwd(), localesDir, outDir, reviews } = options;
  const contract = structuredClone(options.contract);
  const format = readCatalogReleaseFormat(options.releaseFormat ?? (contract?.messageProject === undefined ? undefined : 'v3'));
  const richText = structuredClone(options.richText);
  if (contract?.format !== CONTRACT_FORMAT || typeof contract.requireCompleteTranslations !== 'boolean' ||
      typeof contract.requireReviewedTranslations !== 'boolean' ||
      (contract.requireReviewedTranslations && !reviews?.trim()) ||
      (contract.selectedKeys !== null && !Array.isArray(contract.selectedKeys)))
    throw new Error('A valid app catalog contract and its required review ledger must be supplied.');
  const selectedKeys = contract.selectedKeys === null ? undefined : readIncludedKeys(contract.selectedKeys);
  const scanned = await scanCatalogsStrict(path.resolve(root, localesDir), richText);
  const messageRegistry = options.messageRegistry === undefined ? undefined : await readMessageRegistry(path.resolve(root, options.messageRegistry),
    catalogMessageKeys(scanned, contract.baseLocale));
  await validateBuildCatalogs(scanned.files, scanned.localeDirectories, {
    baseLocale: contract.baseLocale, initialLocale: contract.initialLocale,
    requireComplete: contract.requireCompleteTranslations || contract.requireReviewedTranslations,
    checkLocales: readCheckLocales(contract.checkLocales), ...(reviews ? { reviews: path.resolve(root, reviews) } : {}),
    ...(messageRegistry ? { messageRegistry } : {}),
  });
  const catalogs = scanned.files.map(file => file.catalog);
  assertRichTextKeys(catalogs, contract.baseLocale, richText);
  const selected = selectBuildCatalogs(catalogs, contract.baseLocale, selectedKeys);
  if (JSON.stringify(selectMessageProject(selected, contract.baseLocale, messageRegistry)) !== JSON.stringify(contract.messageProject))
    throw new TypeError('Persistent message IDs do not match the app catalog contract.');
  const release = buildReleaseAssets(selected, contract, format);
  const output = path.resolve(root, outDir);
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
        const saved = await readFile(path.join(destination, file), 'utf8').catch(() => undefined);
        if (saved !== contents) throw new Error(`Unable to publish immutable catalog release ${release.releaseId}.`, { cause });
      }
    }
  } finally {
    if (path.dirname(stage) !== parent || !path.basename(stage).startsWith('.saylo-')) throw new Error('Unexpected release staging path.');
    await rm(stage, { recursive: true, force: true });
  }
  return { releaseId: release.releaseId, manifestPath: release.manifestPath };
}
