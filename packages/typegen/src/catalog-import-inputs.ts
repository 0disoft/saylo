import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readTranslationBatch, type TranslationBatchManifest } from './catalog-work-batch.js';
import { parseTranslationSelectionEntries, readTranslationSelection, workIdentity } from './catalog-work-selection.js';
import { readTranslationWorkfile, readTranslationWorkfiles } from './catalog-workfile.js';
import { resolveManagedWorkfiles, sha256 } from './message-registry.js';
import type { MessageRegistry } from './message-registry.js';
import type { BatchInputDigest } from './review-batch-checkpoint.js';
import type { XliffProfile } from './catalog-xliff.js';

interface ImportInputs {
  readonly baseLocale: string;
  readonly files: readonly string[];
  readonly manifest?: string | TranslationBatchManifest | undefined;
  readonly snapshot?: ReadonlyMap<string, Uint8Array>;
  readonly selectionFile?: string | undefined;
  readonly xliffCheckpoint?: string | undefined;
  readonly xliffProfile?: XliffProfile | undefined;
  readonly registry?: MessageRegistry | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly mode: 'cli' | 'review' | 'checkpoint';
}

async function readSelection({ selectionFile, baseLocale, registry, signal, mode }: ImportInputs):
  Promise<{ selection?: ReadonlySet<string>; digest?: BatchInputDigest }> {
  if (selectionFile === undefined) return {};
  if (mode !== 'checkpoint') return { selection: await readTranslationSelection(selectionFile, baseLocale, undefined, registry) };
  const bytes = await readFile(selectionFile, { signal });
  const entries = parseTranslationSelectionEntries(bytes.toString('utf8'), baseLocale, undefined, registry);
  return { selection: new Set(entries.map(workIdentity)),
    digest: { file: path.resolve(selectionFile), sha256: createHash('sha256').update(bytes).digest('hex') } };
}

export async function prepareTranslationImportInputs(options: ImportInputs) {
  const { manifest, files, xliffCheckpoint, xliffProfile, baseLocale, registry, signal, mode } = options;
  // Preserve the CLI's selection validation order.
  const selectionResult = mode === 'cli' ? await readSelection(options) : readSelection(options);
  const [batch, workfiles, { selection, digest }] = await Promise.all([
    manifest === undefined ? undefined : readTranslationBatch(manifest, baseLocale, signal, options.snapshot),
    manifest !== undefined ? undefined : xliffCheckpoint === undefined ? readTranslationWorkfiles(files, baseLocale, signal)
      : readTranslationWorkfile(files[0]!, baseLocale, xliffCheckpoint, xliffProfile, options.snapshot).then(work => [{ file: files[0]!, work }]),
    selectionResult,
  ]);
  const inputs = batch?.workfiles ?? workfiles!;
  signal?.throwIfAborted();
  // Managed CLI previews predate the review checkpoint and hash tuples. Both formats are in use.
  const fingerprint = registry ? sha256(JSON.stringify([registry.guard.source, batch?.fingerprint ?? null,
    mode === 'cli' ? inputs.map(input => [input.file, input.work]) : inputs]))
    : batch?.fingerprint;
  const checkpoint = mode === 'checkpoint' && batch ? {
    fingerprint: sha256(JSON.stringify([fingerprint, digest ?? null, selection === undefined ? null : [...selection].sort()])),
    inputDigests: [...batch.inputDigests, ...(digest === undefined ? [] : [digest])],
  } : undefined;
  return { ...resolveManagedWorkfiles(inputs, registry), selection, fingerprint, checkpoint };
}

export type PreparedTranslationImportInputs = Awaited<ReturnType<typeof prepareTranslationImportInputs>>;
