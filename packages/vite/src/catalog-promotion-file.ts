import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CatalogLoadError } from '@0disoft/saylo-core';
import { assertPromotionArtifact, assertPromotionManifest as assertManifest, samePointer, stalePointer as stale } from './catalog-promotion-pointer.js';
import type { CatalogPointer, CatalogPromotionStore } from './catalog-promotion-pointer.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Single-directory, local filesystem store. Cooperating writers share one lock. */
export async function createFileCatalogPromotionStore(directory: string): Promise<CatalogPromotionStore> {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new TypeError('Catalog store must be a directory.');
  const pointer = path.join(root, 'current.json');
  const lock = path.join(root, '.saylo-promotion.lock');
  async function readPointer(signal?: AbortSignal): Promise<CatalogPointer> {
    signal?.throwIfAborted();
    try {
      if (!(await lstat(pointer)).isFile()) throw new TypeError('Catalog pointer must be a regular file.');
      signal?.throwIfAborted();
      const handle = await open(pointer, 'r');
      try {
        const info = await handle.stat({ bigint: true });
        const source = await handle.readFile({ encoding: 'utf8', ...(signal ? { signal } : {}) });
        const after = await handle.stat({ bigint: true });
        signal?.throwIfAborted();
        if (info.ctimeNs !== after.ctimeNs || info.mtimeNs !== after.mtimeNs || info.size !== after.size) throw stale();
        const manifest: unknown = JSON.parse(source.replace(/^\uFEFF/, ''))?.manifest;
        assertManifest(manifest);
        const revision = digest(`${info.dev}:${info.ino}:${info.birthtimeNs}:${info.ctimeNs}:${source}`);
        return { manifest, revision };
      } finally { await handle.close(); }
    } catch (error) {
      signal?.throwIfAborted();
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
      let published = false;
      let result: CatalogPointer | undefined;
      const errors: unknown[] = [];
      try {
        const current = await readPointer(signal);
        if (!samePointer(current, expected)) throw stale();
        if (current.manifest === manifest) result = current;
        else {
          await writeFile(temporary, JSON.stringify({ manifest }) + '\n', { flag: 'wx', ...(signal ? { signal } : {}) });
          if (!samePointer(await readPointer(signal), expected)) throw stale();
          signal?.throwIfAborted();
          await rename(temporary, pointer);
          published = true;
          const observed = await readPointer();
          if (observed.manifest !== manifest) throw stale();
          result = observed;
        }
      } catch (error) { errors.push(error); }
      const operationErrors = errors.length;
      try { await rm(temporary, { force: true }); } catch (error) { errors.push(error); }
      try { await rmdir(lock); } catch (error) { errors.push(error); }
      if (result && !errors.length) return result;

      const cause = errors.length > 1
        ? new AggregateError(errors, 'Local catalog promotion and cleanup encountered multiple errors.', { cause: errors[0] })
        : errors[0];
      const cleanup = errors.length > operationErrors ? ` Promotion lock cleanup failed at ${lock}.` : '';
      if (published && !result) {
        throw new CatalogLoadError('CATALOG_POINTER_WRITE_UNKNOWN',
          'Local catalog pointer was replaced, but its revision could not be confirmed. Read the current pointer before retrying.' + cleanup, { cause });
      }
      if (cleanup) {
        const outcome = published ? 'Local catalog pointer was updated.' : 'Local catalog pointer was not updated.';
        throw new CatalogLoadError('CATALOG_POINTER_CLEANUP', outcome + cleanup + ' Check the current pointer and lock before retrying.', { cause });
      }
      throw cause;
    },
  };
}
