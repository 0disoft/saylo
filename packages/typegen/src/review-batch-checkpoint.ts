import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { openLocalReviewRecord } from './review-record.js';
import { workIdentity } from './catalog-work-selection.js';
import { planTranslationImportBatch } from './catalog-import.js';
import type { CatalogCheckReport } from './catalog-audit.js';
import type { CatalogInspection } from './catalog-files.js';
import type { ImportGuard, TranslationImportPlan } from './catalog-import.js';
import type { NamedTranslationWorkfile, TranslationWorkEntry, TranslationWorkfile } from './catalog-workfile.js';
import type { SayloProjectConfig } from './config.js';
import type { ReviewWriteOptions } from './review-write.js';

const format = 'saylo-review-batch-checkpoint/v1';
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

interface BatchGuard {
  readonly pathHash: string;
  readonly before: string | null;
  readonly after: string | null;
}
interface BatchCheckpoint {
  readonly planId: string;
  readonly fingerprint: string;
  readonly entries: readonly string[];
  readonly guards: readonly BatchGuard[];
}

export interface ReviewBatchCheckpointSnapshot {
  readonly source: string | null;
  readonly checkpoint?: BatchCheckpoint;
}

export interface BatchInputDigest {
  readonly file: string;
  readonly sha256: string;
}

export interface ResumableBatch {
  readonly status: 'not-applied' | 'partially-applied';
  readonly work: TranslationWorkfile;
  readonly guards: readonly ImportGuard[];
  readonly pending: ReadonlyMap<string, BatchGuard>;
}

export type BatchRecovery =
  | { readonly status: 'inputs-changed' | 'catalogs-changed' }
  | { readonly status: 'ready'; readonly work: TranslationWorkfile; readonly guards: readonly ImportGuard[] }
  | ResumableBatch;

export function canResumeBatch(recovery: BatchRecovery | { readonly status: 'approved' } | undefined): recovery is ResumableBatch {
  return recovery?.status === 'partially-applied' || recovery?.status === 'not-applied';
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const sourceHash = (source: string | null) => source === null ? null : sha256(source);
const pathHash = (root: string, file: string) => sha256(path.relative(root, file).split(path.sep).join('/'));
const entryHash = (entry: TranslationWorkEntry) => sha256(JSON.stringify([workIdentity(entry), entry.sourceHash, entry.translation]));

function decode(source: string, scope: string): BatchCheckpoint {
  const data: unknown = JSON.parse(source.replace(/^\uFEFF/, ''));
  if (!record(data) || data.format !== format || data.scope !== scope || !isDigest(data.planId) || !isDigest(data.fingerprint) ||
      !Array.isArray(data.entries) || !data.entries.length || !data.entries.every(isDigest) ||
      new Set(data.entries).size !== data.entries.length || !Array.isArray(data.guards) || !data.guards.length)
    throw new TypeError('Invalid batch approval checkpoint or wrong catalog project or manifest.');
  const guards = new Map<string, BatchGuard>();
  for (const guard of data.guards) {
    if (!record(guard) || !isDigest(guard.pathHash) || (guard.before !== null && !isDigest(guard.before)) ||
        (guard.after !== null && !isDigest(guard.after)) || guards.has(guard.pathHash))
      throw new TypeError('Invalid batch approval checkpoint guard.');
    guards.set(guard.pathHash, { pathHash: guard.pathHash, before: guard.before, after: guard.after });
  }
  const values = [...guards.values()];
  if (!values.some(guard => guard.before !== guard.after)) throw new TypeError('Batch approval checkpoint has no catalog changes.');
  return { planId: data.planId, fingerprint: data.fingerprint, entries: data.entries, guards: values };
}

export function prepareBatchCheckpoint(plan: TranslationImportPlan, planId: string, fingerprint: string, work: TranslationWorkfile): BatchCheckpoint {
  const writes = new Map(plan.files.map(file => [file.file, sha256(file.nextSource)]));
  const guards = plan.guards.map(guard => {
    const before = sourceHash(guard.source);
    return { pathHash: pathHash(plan.root, guard.file), before, after: writes.get(guard.file) ?? before };
  });
  return { planId, fingerprint, entries: work.entries.map(entryHash), guards };
}

export function recoverBatchCheckpoint(checkpoint: BatchCheckpoint, fingerprint: string | undefined,
  inspection: CatalogInspection, workfiles: readonly NamedTranslationWorkfile[], baseLocale: string): BatchRecovery {
  if (checkpoint.fingerprint !== fingerprint) return { status: 'inputs-changed' };
  const observed = new Map(inspection.files.map(file => [pathHash(inspection.root, file.file), file]));
  const invalid = new Set(inspection.invalidCatalogs.map(file => pathHash(inspection.root, file.file)));
  const guards: ImportGuard[] = [];
  const pending = new Map<string, BatchGuard>();
  let written = 0;
  for (const guard of checkpoint.guards) {
    if (invalid.has(guard.pathHash)) return { status: 'catalogs-changed' };
    const file = observed.get(guard.pathHash);
    const actual = file === undefined ? null : sha256(file.source);
    if (actual !== guard.before && actual !== guard.after) return { status: 'catalogs-changed' };
    if (guard.before !== guard.after) {
      if (actual === guard.after) written++;
      else pending.set(guard.pathHash, guard);
    }
    if (file) guards.push({ file: file.file, source: file.source });
  }
  const remaining = new Set(checkpoint.entries);
  const entries: TranslationWorkEntry[] = [];
  for (const { work } of workfiles) for (const { context, ...entry } of work.entries) {
    if (remaining.delete(entryHash(entry))) entries.push(entry);
  }
  if (remaining.size) return { status: 'inputs-changed' };
  const work: TranslationWorkfile = { format: 'saylo-translation-work/v1', baseLocale, entries };
  return pending.size ? { status: written ? 'partially-applied' : 'not-applied', guards, work, pending }
    : { status: 'ready', guards, work };
}

export function planBatchResume(recovery: ResumableBatch, checkpointSource: string, workfiles: readonly NamedTranslationWorkfile[],
  inspection: CatalogInspection, report: CatalogCheckReport, config: SayloProjectConfig, selection?: ReadonlySet<string>): TranslationImportPlan {
  const identities = new Set(recovery.work.entries.map(workIdentity));
  // Keep each identity's first occurrence so repeated proposals preserve the original JSON key order.
  const checkpointWorkfiles = workfiles.map(({ file, work }) => ({ file,
    work: { ...work, entries: work.entries.filter(entry => identities.has(workIdentity(entry))) },
  }));
  const plan = planTranslationImportBatch(inspection, report, config, checkpointWorkfiles, selection, sha256(checkpointSource));
  if (plan.report.blocked) return plan;
  const pendingMatch = plan.files.length === recovery.pending.size && plan.files.every(file => {
    const pending = recovery.pending.get(pathHash(plan.root, file.file));
    return pending !== undefined && pending.before === sourceHash(file.source) && pending.after === sha256(file.nextSource);
  });
  if (!pendingMatch) return { ...plan, files: [], report: { ...plan.report, blocked: true, changes: [], diagnostics: [
    { code: 'BATCH_CHECKPOINT_CHANGED', message: 'The pending edits differ from the checkpoint. Refresh the batch before applying.' },
  ] } };
  const guards = new Map(recovery.guards.map(guard => [guard.file, guard]));
  for (const guard of plan.guards) guards.set(guard.file, guard);
  return { ...plan, guards: [...guards.values()] };
}

export async function openReviewBatchCheckpoint(file: string, config: { localesDir: string; baseLocale: string }, manifest: string,
  protectedFiles: readonly (string | undefined)[]) {
  const record = await openLocalReviewRecord(file, config.localesDir, 'Batch approval checkpoints', [manifest, ...protectedFiles]);
  const scope = sha256(JSON.stringify([record.root, config.baseLocale, path.resolve(manifest)]));
  async function read(signal?: AbortSignal): Promise<ReviewBatchCheckpointSnapshot> {
    const source = await record.read(signal);
    return source === null ? { source } : { source, checkpoint: decode(source, scope) };
  }
  await read();
  function assertInputs(inputs: readonly BatchInputDigest[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    record.validate(inputs.map(input => input.file));
    for (const input of inputs) {
      if (sha256(readFileSync(input.file)) !== input.sha256)
        throw new Error('Batch inputs changed. Refresh the preview before applying or approving.');
    }
  }
  return { read, assertCurrent: record.assertCurrent, assertInputs,
    async write(previous: ReviewBatchCheckpointSnapshot, checkpoint: BatchCheckpoint, inputs: readonly BatchInputDigest[],
      options: ReviewWriteOptions): Promise<ReviewBatchCheckpointSnapshot> {
      const source = await record.write(previous.source, { format, scope, ...checkpoint }, options,
        'Batch approval checkpoint', () => assertInputs(inputs, options.signal));
      return { source, checkpoint };
    },
  };
}
