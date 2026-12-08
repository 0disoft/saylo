import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { encodeCatalog, validateCatalogManifest } from '@0disoft/saylo-core';
import type { CatalogManifest, ParsedCatalog } from '@0disoft/saylo-core';
import { assertRichTextKeys } from '@0disoft/saylo-typegen/config';
import { assertReleaseCompatibility, CONTRACT_FORMAT, RELEASE_FORMAT, releaseSchemas } from './catalog-release.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { CatalogRegistry } from './catalog-registry.js';
import { readIncludedKeys, selectBuildCatalogs } from './build-keys.js';
import { validateBuildCatalogs } from './build-validation.js';
import { scanCatalogsStrict } from './catalog-files.js';
import { readCheckLocales } from './complete-translations.js';
import type { SayloViteOptions } from './types.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const encode = (value: unknown) => JSON.stringify(value);

export function createReleaseContract(manifest: CatalogManifest, initialLocale: string, selectedKeys: readonly string[] | undefined,
  requireCompleteTranslations: boolean, requireReviewedTranslations: boolean, checkLocales?: readonly string[]): CatalogReleaseContract {
  return { format: CONTRACT_FORMAT, baseLocale: manifest.baseLocale, initialLocale, locales: manifest.availableLocales,
    schemas: releaseSchemas(manifest), selectedKeys: selectedKeys === undefined ? null : [...selectedKeys].sort(),
    requireCompleteTranslations, requireReviewedTranslations, ...(checkLocales ? { checkLocales } : {}) };
}

/** Content-addressed output. The manifest pins pair bytes as well as Saylo's pair stamps. */
export function buildReleaseAssets(catalogs: readonly ParsedCatalog[], contract: CatalogReleaseContract) {
  const packed = [...catalogs].sort((a, b) => a.locale.localeCompare(b.locale) || a.namespace.localeCompare(b.namespace))
    .map(catalog => encodeCatalog(catalog));
  const session = createHash('sha256');
  for (const catalog of packed) session.update(digest(encode(catalog)));
  const sessionId = `saylo-http:${session.digest('hex')}`;
  const registry = new CatalogRegistry(sessionId, contract.baseLocale, catalogs);
  const manifest = validateCatalogManifest(registry.manifest());
  assertReleaseCompatibility(contract, manifest);
  const blobs = new Map<string, string>();
  const assets = packed.map(catalog => {
    const outcome = registry.load(catalog.locale, catalog.namespace);
    if (outcome.status !== 'present') throw new Error('Release asset has no present catalog.');
    const body = encode({ ...outcome, catalog });
    const sha256 = digest(body);
    blobs.set(`${sha256}.json`, body);
    return { key: outcome.key, sha256 };
  });
  const descriptor = encode({ format: RELEASE_FORMAT, manifest, assets });
  const releaseId = digest(descriptor);
  blobs.set('manifest.json', descriptor);
  return { releaseId, blobs, manifestPath: `releases/${releaseId}/manifest.json` };
}

export interface WriteCatalogReleaseOptions {
  readonly root?: string;
  readonly localesDir: string;
  readonly outDir: string;
  readonly contract: CatalogReleaseContract;
  readonly richText?: SayloViteOptions['richText'];
  /** Required if the app contract requires review. Relative to root. */
  readonly reviews?: string;
}

/** Generate a release without invoking the app's JavaScript build or changing a deployment pointer. */
export async function writeCatalogRelease(options: WriteCatalogReleaseOptions) {
  const { root = process.cwd(), localesDir, outDir, reviews } = options;
  const contract = structuredClone(options.contract);
  const richText = structuredClone(options.richText);
  if (contract?.format !== CONTRACT_FORMAT || typeof contract.requireCompleteTranslations !== 'boolean' ||
      typeof contract.requireReviewedTranslations !== 'boolean' ||
      (contract.requireReviewedTranslations && !reviews?.trim()) ||
      (contract.selectedKeys !== null && !Array.isArray(contract.selectedKeys)))
    throw new Error('A valid app catalog contract and its required review ledger must be supplied.');
  const selectedKeys = contract.selectedKeys === null ? undefined : readIncludedKeys(contract.selectedKeys);
  const scanned = await scanCatalogsStrict(path.resolve(root, localesDir), richText);
  await validateBuildCatalogs(scanned.files, scanned.localeDirectories, {
    baseLocale: contract.baseLocale, initialLocale: contract.initialLocale,
    requireComplete: contract.requireCompleteTranslations || contract.requireReviewedTranslations,
    checkLocales: readCheckLocales(contract.checkLocales), ...(reviews ? { reviews: path.resolve(root, reviews) } : {}),
  });
  const catalogs = scanned.files.map(file => file.catalog);
  assertRichTextKeys(catalogs, contract.baseLocale, richText);
  const release = buildReleaseAssets(selectBuildCatalogs(catalogs, contract.baseLocale, selectedKeys), contract);
  const parent = path.resolve(root, outDir, 'releases');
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
