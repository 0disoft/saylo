import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readTranslationWorkfileWithFingerprint } from './catalog-workfile.js';
import { mapFileTasks } from './file-tasks.js';
import type { XliffProfile } from './catalog-xliff.js';

interface BatchInput {
  readonly file: string;
  readonly xliffCheckpoint?: string;
  readonly xliffProfile?: XliffProfile;
}

export const translationBatchFormat = 'saylo-translation-batch/v1';
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isPath = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && !value.includes('\0');

export async function readTranslationBatchManifest(filename: string, signal?: AbortSignal) {
  const file = path.resolve(filename);
  try {
    const bytes = await readFile(file, { signal });
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!record(value) || value.format !== translationBatchFormat || !Array.isArray(value.files) || !value.files.length ||
        Object.keys(value).length !== 2)
      throw new TypeError('Expected a saylo-translation-batch/v1 object with a nonempty files array.');
    const directory = path.dirname(file);
    const seen = new Set<string>();
    const inputs = value.files.map((entry: unknown, index: number): BatchInput => {
      if (!record(entry) || !isPath(entry.file) || !Object.keys(entry).every(key => key === 'file' || key === 'xliffCheckpoint' || key === 'xliffProfile'))
        throw new TypeError('Invalid batch workfile at files[' + index + '].');
      const work = path.resolve(directory, entry.file);
      const identity = process.platform === 'win32' ? work.toLowerCase() : work;
      if (seen.has(identity)) throw new TypeError('Duplicate batch workfile: ' + work);
      seen.add(identity);
      if (Object.hasOwn(entry, 'xliffProfile') &&
          (entry.xliffProfile !== 'crowdin' || !Object.hasOwn(entry, 'xliffCheckpoint')))
        throw new TypeError('xliffProfile must be "crowdin" with a separate xliffCheckpoint at files[' + index + '].');
      if (!Object.hasOwn(entry, 'xliffCheckpoint')) return { file: work };
      if (!/\.(?:xlf|xliff)$/i.test(work) || !isPath(entry.xliffCheckpoint) || !entry.xliffCheckpoint.endsWith('.json'))
        throw new TypeError('An xliffCheckpoint requires an XLIFF workfile and a .json checkpoint at files[' + index + '].');
      return { file: work, xliffCheckpoint: path.resolve(directory, entry.xliffCheckpoint),
        ...(entry.xliffProfile === 'crowdin' ? { xliffProfile: entry.xliffProfile } : {}) };
    });
    return { file, inputs, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (cause) {
    signal?.throwIfAborted();
    throw new Error('Unable to read translation batch manifest: ' + file + ': ' +
      (cause instanceof Error ? cause.message : String(cause)), { cause });
  }
}

export type TranslationBatchManifest = Awaited<ReturnType<typeof readTranslationBatchManifest>>;

export async function readTranslationBatch(input: string | TranslationBatchManifest, baseLocale: string, signal?: AbortSignal,
  snapshot?: ReadonlyMap<string, Uint8Array>) {
  const manifest = typeof input === 'string' ? await readTranslationBatchManifest(input, signal) : input;
  const loaded = await mapFileTasks(manifest.inputs, ({ file, xliffCheckpoint, xliffProfile }) =>
    readTranslationWorkfileWithFingerprint(file, baseLocale, xliffCheckpoint, signal, xliffProfile, snapshot), signal ? { signal } : {});
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([translationBatchFormat, manifest.file, manifest.sha256, loaded.map(input => input.fingerprint)]))
    .digest('hex');
  return { workfiles: loaded.map(({ file, work }) => ({ file, work })), fingerprint,
    inputDigests: [{ file: manifest.file, sha256: manifest.sha256 }, ...loaded.flatMap(input => input.inputDigests)] };
}
