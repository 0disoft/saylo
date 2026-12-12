import { applyTranslationImport } from './catalog-apply.js';
import type { TranslationApplyOptions } from './catalog-apply.js';
import { planTranslationImport, planTranslationImportBatch, type ImportIssueObserver } from './catalog-import.js';
import type { TranslationImportPlan } from './catalog-import.js';
import type { PreparedTranslationImportInputs } from './catalog-import-inputs.js';
import type { CatalogCheckReport } from './catalog-audit.js';
import type { CatalogInspection } from './catalog-files.js';
import type { SayloProjectConfig } from './config.js';
import type { MessageRegistry } from './message-registry.js';
import { canResumeBatch, checkpointedBatchWriteOptions, planBatchResume, recoverBatchCheckpoint,
  workForBatchApproval } from './review-batch-checkpoint.js';
import type { BatchRecovery, ResumableBatch, ReviewBatchCheckpointSnapshot, openReviewBatchCheckpoint } from './review-batch-checkpoint.js';

interface BatchResume {
  readonly recovery: ResumableBatch;
  readonly checkpointSource: string;
}

interface ImportApplyOptions {
  readonly signal: AbortSignal;
  readonly expectPlan?: string | undefined;
  readonly registry?: MessageRegistry | undefined;
  readonly replace?: TranslationApplyOptions['replace'];
  readonly resume?: BatchResume | undefined;
  readonly checkpoint?: {
    readonly persistence: Awaited<ReturnType<typeof openReviewBatchCheckpoint>>;
    readonly previous: ReviewBatchCheckpointSnapshot;
  } | undefined;
}

export function readBatchRecovery(previous: ReviewBatchCheckpointSnapshot | undefined, inputs: PreparedTranslationImportInputs | undefined,
  inspection: CatalogInspection, baseLocale: string): BatchRecovery | undefined {
  if (!previous?.checkpoint || !inputs) return undefined;
  return recoverBatchCheckpoint(previous.checkpoint, inputs.checkpoint?.fingerprint, inspection, inputs.workfiles, baseLocale);
}

export function selectBatchResume(requested: boolean, previous: ReviewBatchCheckpointSnapshot | undefined,
  recovery: BatchRecovery | { readonly status: 'approved' } | undefined): BatchResume | undefined {
  if (!requested || !previous?.source || !canResumeBatch(recovery)) return undefined;
  return { recovery, checkpointSource: previous.source };
}

export function planCliImport(inspection: CatalogInspection, report: CatalogCheckReport, config: SayloProjectConfig,
  inputs: PreparedTranslationImportInputs, resume?: BatchResume, onIssue?: ImportIssueObserver) {
  const { workfiles, selection, fingerprint } = inputs;
  // Managed and manifest imports always have a fingerprint, including single-file batches.
  if (fingerprint === undefined && workfiles.length === 1)
    return planTranslationImport(inspection, report, config, workfiles[0]!.work, selection, onIssue);
  return planPreparedTranslationBatch(inspection, report, config, inputs, resume, onIssue);
}

export function planPreparedTranslationBatch(inspection: CatalogInspection, report: CatalogCheckReport, config: SayloProjectConfig,
  inputs: PreparedTranslationImportInputs, resume?: BatchResume, onIssue?: ImportIssueObserver): TranslationImportPlan {
  const { workfiles, selection, fingerprint } = inputs;
  if (resume) return planBatchResume(resume.recovery, resume.checkpointSource, workfiles, inspection, report, config, selection);
  return planTranslationImportBatch(inspection, report, config, workfiles, selection, fingerprint, onIssue);
}

export function applyPreparedTranslationImport(plan: TranslationImportPlan, inputs: PreparedTranslationImportInputs,
  baseLocale: string, options: ImportApplyOptions) {
  const { signal, expectPlan, registry, replace, resume, checkpoint } = options;
  const assertRegistry = registry ? () => registry.assertCurrent(signal) : undefined;
  let writeOptions: TranslationApplyOptions = { signal, ...(assertRegistry ? { assertInputs: assertRegistry } : {}) };
  if (checkpoint && plan.files.length) {
    if (expectPlan === undefined || inputs.checkpoint === undefined)
      throw new Error('A checkpointed import requires batch input digests and a preview plan ID.');
    writeOptions = checkpointedBatchWriteOptions(plan, expectPlan, {
      ...checkpoint, inputs: inputs.checkpoint, resume: resume?.recovery,
      work: resume ? undefined : workForBatchApproval(inputs.workfiles, plan.report, baseLocale),
      signal, assertRegistry,
    });
  }
  return applyTranslationImport(plan, { ...writeOptions, ...(replace ? { replace } : {}),
    ...(expectPlan === undefined ? {} : { expectPlan, ...(inputs.selection ? { selection: inputs.selection } : {}) }) });
}
