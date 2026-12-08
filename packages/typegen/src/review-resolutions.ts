import { createHash } from 'node:crypto';
import path from 'node:path';
import { openLocalReviewRecord } from './review-record.js';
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
  const work = path.resolve(workFile);
  const record = await openLocalReviewRecord(file, config.localesDir, 'Review resolutions', [work, ...protectedFiles]);
  const scope = digest(JSON.stringify([record.root, config.baseLocale, work]));

  async function read(signal?: AbortSignal): Promise<ReviewResolutionsSnapshot> {
    const source = await record.read(signal);
    return { source, entries: source === null ? new Map() : decode(source, scope) };
  }

  await read();
  return { read, async write(previous: ReviewResolutionsSnapshot, entry: ReviewResolution, options: ReviewWriteOptions) {
    const entries = new Map(previous.entries).set(entry.key, entry);
    const payload = { format, scope, entries: [...entries.values()] };
    const source = await record.write(previous.source, payload, options, 'Review resolution');
    return { source, entries };
  } };
}
