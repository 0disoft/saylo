import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isReleaseArtifactPath, releasesDirectory, SHA256, sharedBlobsDirectory } from './catalog-release-layout.js';
import type { CatalogStorageListing } from './catalog-retention.js';

type StorageObject = CatalogStorageListing['objects'][number];

function listing(asOf: string, complete: boolean, objects: StorageObject[]): CatalogStorageListing {
  objects.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { format: 'saylo-catalog-storage-list/v1', asOf, complete, objects };
}

/** Read metadata from the release and blob directories of a local catalog store. */
export async function collectFileCatalogStorageListing(directory: string,
  { signal }: { readonly signal?: AbortSignal } = {}): Promise<CatalogStorageListing> {
  signal?.throwIfAborted();
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new TypeError('Catalog store must be a directory.');
  const asOf = new Date().toISOString();
  const objects: StorageObject[] = [];
  let complete = true;

  async function scan(relative: string, visit: (relative: string, name: string) => Promise<void>) {
    signal?.throwIfAborted();
    const target = path.join(root, relative);
    try {
      const before = await lstat(target, { bigint: true });
      if (!before.isDirectory() || await realpath(target) !== target) {
        complete = false;
        return;
      }
      for (const name of await readdir(target)) {
        signal?.throwIfAborted();
        await visit(relative, name);
      }
      const after = await lstat(target, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino ||
          before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) complete = false;
    } catch {
      signal?.throwIfAborted();
      complete = false;
    }
  }

  async function object(parent: string, name: string) {
    const relative = parent + '/' + name;
    if (!isReleaseArtifactPath(relative)) return;
    const target = path.join(root, relative);
    try {
      const info = await lstat(target);
      if (!info.isFile() || await realpath(target) !== target) {
        complete = false;
        return;
      }
      objects.push({ path: relative, modifiedAt: info.mtime.toISOString() });
    } catch {
      signal?.throwIfAborted();
      complete = false;
    }
  }

  await scan('', async (_, name) => {
    if (name === sharedBlobsDirectory) await scan(name, object);
    if (name === releasesDirectory) await scan(name, async (parent, id) => {
      if (SHA256.test(id)) await scan(parent + '/' + id, object);
    });
  });
  signal?.throwIfAborted();
  return listing(asOf, complete, objects);
}

export interface S3CatalogStoragePage {
  readonly Prefix?: string;
  readonly Delimiter?: string;
  readonly CommonPrefixes?: readonly { readonly Prefix?: string }[];
  readonly IsTruncated?: boolean;
  readonly NextContinuationToken?: string;
  readonly Contents?: readonly { readonly Key?: string; readonly LastModified?: Date }[];
}

export interface S3CatalogStorageListingOptions {
  /** Raw key prefix for the same store used to read the pointer. Nonempty prefixes end in /. */
  readonly prefix?: string;
  /** Return one ListObjectsV2 response for the supplied prefix and continuation token. */
  readonly listPage: (request: { readonly Prefix: string; readonly ContinuationToken?: string },
    signal?: AbortSignal) => Promise<S3CatalogStoragePage>;
  readonly signal?: AbortSignal;
}

/** Collect metadata through a caller-owned S3 client and preserve partial results on listing errors. */
export async function collectS3CatalogStorageListing(options: S3CatalogStorageListingOptions): Promise<CatalogStorageListing> {
  const { prefix = '', listPage, signal } = options;
  if (typeof prefix !== 'string' || (prefix && !prefix.endsWith('/')))
    throw new TypeError('A nonempty S3 catalog key prefix must end in /.');
  if (typeof listPage !== 'function') throw new TypeError('S3 catalog listing requires a ListObjectsV2 page reader.');
  const asOf = new Date().toISOString();
  const objects = new Map<string, StorageObject>();
  const tokens = new Set<string>();
  let token: string | undefined;
  let complete = true;
  while (true) {
    signal?.throwIfAborted();
    let page: S3CatalogStoragePage;
    try {
      page = await listPage({ Prefix: prefix, ...(token === undefined ? {} : { ContinuationToken: token }) }, signal);
    } catch {
      signal?.throwIfAborted();
      return listing(asOf, false, [...objects.values()]);
    }
    signal?.throwIfAborted();
    if (!page || (page.Prefix !== undefined && page.Prefix !== prefix) || page.Delimiter ||
        (page.CommonPrefixes !== undefined && (!Array.isArray(page.CommonPrefixes) || page.CommonPrefixes.length > 0)) ||
        (page.Contents !== undefined && !Array.isArray(page.Contents)))
      return listing(asOf, false, [...objects.values()]);
    for (const entry of page.Contents ?? []) {
      const key = entry?.Key;
      if (typeof key !== 'string' || !key || !key.startsWith(prefix)) {
        complete = false;
        continue;
      }
      const relative = key.slice(prefix.length);
      if (!isReleaseArtifactPath(relative)) continue;
      if (objects.has(relative)) {
        complete = false;
        continue;
      }
      const modified = entry.LastModified;
      const modifiedAt = modified instanceof Date && Number.isFinite(modified.getTime()) ? modified.toISOString() : null;
      objects.set(relative, { path: relative, modifiedAt });
    }

    const next = page.NextContinuationToken;
    if (page.IsTruncated === false && next === undefined) break;
    if (page.IsTruncated !== true || typeof next !== 'string' || !next || tokens.has(next)) {
      complete = false;
      break;
    }
    tokens.add(next);
    token = next;
  }
  return listing(asOf, complete, [...objects.values()]);
}
