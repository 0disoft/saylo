import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from './catalog-io.js';
import { writeReviewRecord } from './review-write.js';
import type { ReviewWriteOptions } from './review-write.js';

const format = 'saylo-review-resolutions/v1';
const sha256 = /^[a-f0-9]{64}$/;
const digest = (source: string) => createHash('sha256').update(source).digest('hex');

export const reviewResolutionVersion = digest;

export interface ReviewResolution {
  readonly key: string;
  readonly version: string;
  readonly choice: 'keep' | 'save';
  readonly state: 'resolved' | 'pending';
}

export interface ReviewResolutionsSnapshot {
  readonly source: string | null;
  readonly entries: ReadonlyMap<string, ReviewResolution>;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function actualPath(file: string) {
  try { return await realpath(file); }
  catch (error) { if (missing(error)) return path.resolve(file); throw error; }
}

function decode(source: string, scope: string): ReadonlyMap<string, ReviewResolution> {
  const value: unknown = JSON.parse(source.replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || !('format' in value) || value.format !== format ||
      !('scope' in value) || value.scope !== scope || !('entries' in value) || !Array.isArray(value.entries))
    throw new Error('Invalid review resolutions file or wrong work file or catalog directory.');
  const entries = new Map<string, ReviewResolution>();
  for (const record of value.entries) {
    if (!record || typeof record !== 'object' || typeof record.key !== 'string' || !record.key ||
        typeof record.version !== 'string' || !sha256.test(record.version) ||
        (record.choice !== 'keep' && record.choice !== 'save') ||
        !(record.state === 'resolved' || (record.state === 'pending' && record.choice === 'save')) || entries.has(record.key))
      throw new Error('Invalid review resolution entry.');
    entries.set(record.key, { key: record.key, version: record.version, choice: record.choice, state: record.state });
  }
  return entries;
}

/** One opt-in record per work file and catalog directory. Only checkpoint hashes are persisted. */
export async function openReviewResolutions(file: string, config: { localesDir: string; baseLocale: string },
  workFile: string, protectedFiles: readonly (string | undefined)[]) {
  const target = path.resolve(file);
  const parent = await realpath(path.dirname(target));
  const root = await realpath(config.localesDir);
  if (!target.endsWith('.json') || path.relative(path.dirname(target), parent) ||
      inside(root, target) || inside(path.resolve(config.localesDir), target))
    throw new Error('Review resolutions require a .json file outside locales with an existing, non-symlink parent directory.');
  const work = path.resolve(workFile);
  const protectedPaths = (await Promise.all([work, ...protectedFiles.filter((input): input is string => input !== undefined)]
    .map(async input => [path.resolve(input), await actualPath(input)]))).flat();
  const validateTarget = () => {
    assertSafePath(parent, target);
    if (protectedPaths.some(input => !path.relative(target, input)))
      throw new Error('Review resolutions must use a separate file from review inputs and approvals.');
  };
  validateTarget();
  const scope = digest(JSON.stringify([root, config.baseLocale, work]));

  async function read(signal?: AbortSignal): Promise<ReviewResolutionsSnapshot> {
    signal?.throwIfAborted();
    validateTarget();
    let source: string;
    try {
      if (!(await lstat(target)).isFile()) throw new Error('Review resolutions must be a regular file.');
      source = await readFile(target, { encoding: 'utf8', ...(signal ? { signal } : {}) });
    } catch (error) {
      if (missing(error)) return { source: null, entries: new Map() };
      throw error;
    }
    return { source, entries: decode(source, scope) };
  }

  await read();
  return { read, async write(previous: ReviewResolutionsSnapshot, entry: ReviewResolution, options: ReviewWriteOptions) {
    const entries = new Map(previous.entries).set(entry.key, entry);
    const payload = { format, scope, entries: [...entries.values()] };
    await writeReviewRecord(target, previous.source, payload, validateTarget, options, 'Review resolution', 0o600);
    return { source: JSON.stringify(payload, null, 2) + '\n', entries };
  } };
}
