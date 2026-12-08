import { lstat, readFile, realpath } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { assertCurrent, assertSafePath } from './catalog-io.js';
import { writeReviewRecord } from './review-write.js';
import type { ReviewWriteOptions } from './review-write.js';

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

/** Open a guarded JSON record that cannot replace catalog or review input files. */
export async function openLocalReviewRecord(file: string, localesDir: string, label: string, protectedFiles: readonly (string | undefined)[]) {
  const target = path.resolve(file);
  const parent = await realpath(path.dirname(target));
  const root = await realpath(localesDir);
  if (!target.endsWith('.json') || path.relative(path.dirname(target), parent) ||
      inside(root, target) || inside(path.resolve(localesDir), target))
    throw new Error(label + ' require a .json file outside locales with an existing, non-symlink parent directory.');

  function validate(additional: readonly string[] = []) {
    assertSafePath(parent, target);
    for (const input of [...protectedFiles, ...additional]) {
      if (input === undefined) continue;
      let actual: string;
      try { actual = realpathSync(input); }
      catch (error) { if (!missing(error)) throw error; actual = path.resolve(input); }
      if (!path.relative(target, path.resolve(input)) || !path.relative(target, actual))
        throw new Error(label + ' must use a separate file from review inputs and approvals.');
    }
  }
  validate();
  return {
    root, validate,
    async read(signal?: AbortSignal): Promise<string | null> {
      signal?.throwIfAborted();
      validate();
      try {
        if (!(await lstat(target)).isFile()) throw new Error(label + ' must be a regular file.');
        return await readFile(target, { encoding: 'utf8', ...(signal ? { signal } : {}) });
      } catch (error) { if (missing(error)) return null; throw error; }
    },
    assertCurrent(source: string | null, signal?: AbortSignal) { validate(); assertCurrent(parent, [{ file: target, source }], signal); },
    async write(previous: string | null, value: object, options: ReviewWriteOptions, operation: string,
      assertInputs: () => void = () => {}) {
      await writeReviewRecord(target, previous, value, () => { validate(); assertInputs(); }, options, operation, 0o600);
      return JSON.stringify(value, null, 2) + '\n';
    },
  };
}
