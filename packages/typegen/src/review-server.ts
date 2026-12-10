import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { analyzeCatalogs } from './catalog-audit.js';
import { inspectCatalogs } from './catalog-files.js';
import { applyReviewApprovals, readReviewApprovals } from './catalog-approvals.js';
import { readTranslationWorkfile, readTranslationWorkfiles } from './catalog-workfile.js';
import { readTranslationBatch, readTranslationBatchManifest } from './catalog-work-batch.js';
import { parseTranslationSelectionEntries, readTranslationSelection, workIdentity } from './catalog-work-selection.js';
import { createCatalogWorkIndex } from './catalog-work-index.js';
import { planTranslationImport, planTranslationImportBatch, translationImportPlanId } from './catalog-import.js';
import type { TranslationImportReport } from './catalog-import.js';
import { createImportDiff } from './catalog-diff.js';
import { applyTranslationImport, TranslationApplyError, TranslationImportPlanChangedError } from './catalog-apply.js';
import type { TranslationApplyOptions } from './catalog-apply.js';
import { assertCurrent } from './catalog-io.js';
import { planReviewApproval } from './catalog-approve.js';
import { catalogMessageKeys, readMessageRegistry, resolveManagedWorkfile, resolveManagedWorkfiles, sha256 } from './message-registry.js';
import type { MessageRegistry, WorkRelocation } from './message-registry.js';
import { writeReviewApproval } from './review-write.js';
import type { ReviewWriteOptions } from './review-write.js';
import { readTranslationMetadata } from './translation-metadata.js';
import { reviewPage } from './review-page.js';
import { readReviewBaseline } from './catalog-review.js';
import { createCatalogReviewReport, readReviewUsage } from './catalog-review-report.js';
import { createReviewCatalogPreparation } from './review-catalogs.js';
import { createReviewRows, indexReviewRows, listReviewRows, reviewConflictVersion, reviewIdentity } from './review-state.js';
import type { ReviewRowCache } from './review-state.js';
import { openReviewResolutions, reviewResolutionVersion } from './review-resolutions.js';
import type { ReviewResolution, ReviewResolutionsSnapshot } from './review-resolutions.js';
import { canResumeBatch, openReviewBatchCheckpoint, planBatchResume, prepareBatchCheckpoint, recoverBatchCheckpoint } from './review-batch-checkpoint.js';
import type { BatchInputDigest, BatchRecovery, ReviewBatchCheckpointSnapshot } from './review-batch-checkpoint.js';
import type { TranslationRefreshConflict } from './catalog-refresh.js';
import type { SayloProjectConfig } from './config.js';
import type { CatalogInspection, CatalogScanOptions } from './catalog-files.js';
import type { NamedTranslationWorkfile, TranslationWorkEntry, TranslationWorkfile } from './catalog-workfile.js';

const REVIEW_LIMITS = {
  bodyBytes: 256 * 1024,
  pendingRequests: 32,
  pageSize: 200,
  queryLength: 200,
  requestTimeoutMs: 10_000,
  headersTimeoutMs: 15_000,
  keepAliveTimeoutMs: 3_000,
} as const;
const TOKEN_BYTES = 32, CSP_NONCE_BYTES = 16;
type ReviewAction = 'state' | 'preview' | 'save' | 'approve' | 'resolve' | 'batch-preview' | 'batch-apply' | 'batch-approve';
interface ReviewBatch {
  workfiles: readonly NamedTranslationWorkfile[];
  selection: ReadonlySet<string> | undefined;
  relocations: readonly WorkRelocation[];
  fingerprint?: string;
  checkpointFingerprint?: string;
  inputDigests?: readonly BatchInputDigest[];
}
interface ReviewState {
  inspection: CatalogInspection;
  report: ReturnType<typeof analyzeCatalogs>;
  ledger: Awaited<ReturnType<typeof readReviewApprovals>>;
  work: TranslationWorkfile | undefined;
  rows: ReturnType<typeof createReviewRows>;
  view?: ReturnType<typeof indexReviewRows>;
  resolutions: ReviewResolutionsSnapshot | undefined;
  catalogs: NonNullable<CatalogScanOptions['previousCatalogs']>;
  revision: string;
  batch: ReviewBatch | undefined;
  batchCheckpoint: ReviewBatchCheckpointSnapshot | undefined;
  batchRecovery: BatchRecovery | { readonly status: 'approved' } | undefined;
}

class RequestError extends Error {
  constructor(readonly status: number, message: string, readonly writtenFiles?: readonly string[]) { super(message); }
}
async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, 'Use application/json.');
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size <= REVIEW_LIMITS.bodyBytes) chunks.push(bytes);
  }
  if (size > REVIEW_LIMITS.bodyBytes) throw new RequestError(413, 'Draft request is too large.');
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, 'Invalid draft request.');
  return value as Record<string, unknown>;
}

function authorizeReviewApi(headers: IncomingMessage['headers'], expected: Buffer, origin: string,
  method: string | undefined, pathname: string): ReviewAction {
  const supplied = Buffer.from(headers.authorization ?? '');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    throw new RequestError(403, 'Review authorization required.');
  if (headers.origin !== undefined && headers.origin !== origin) throw new RequestError(403, 'Invalid review origin.');
  if (method === 'GET' && pathname === '/api/state') return 'state';
  const action = pathname.slice('/api/'.length);
  if (method !== 'POST' || !pathname.startsWith('/api/') ||
      (action !== 'preview' && action !== 'save' && action !== 'approve' && action !== 'resolve' &&
       action !== 'batch-preview' && action !== 'batch-apply' && action !== 'batch-approve'))
    throw new RequestError(404, 'Unknown review endpoint.');
  if (headers.origin !== origin) throw new RequestError(403, 'Review writes require the same origin.');
  return action;
}

function requireRevision(body: Readonly<Record<string, unknown>> | undefined, revision: string):
  asserts body is Readonly<Record<string, unknown>> {
  if (!body || body.revision !== revision) throw new RequestError(409, 'Catalogs, metadata or approvals changed. Refresh before saving.');
}

function readDraft(body: Readonly<Record<string, unknown>> | undefined, revision: string) {
  requireRevision(body, revision);
  const input = body.entry;
  if (!input || typeof input !== 'object' || Array.isArray(input) || !('locale' in input) || !('namespace' in input) || !('id' in input) ||
      !('translation' in input) || typeof input.translation !== 'string') throw new RequestError(400, 'Invalid translation draft.');
  return { key: reviewIdentity(input), translation: input.translation };
}

function prepareReviewDraft({ key, translation }: ReturnType<typeof readDraft>, work: TranslationWorkfile | undefined): TranslationWorkfile {
  const original = work?.entries.find(entry => reviewIdentity(entry) === key);
  if (!original || !work) throw new RequestError(409, 'The selected message is no longer available.');
  return { ...work, entries: [{ ...original, translation }] };
}

function workForBatchApproval(workfiles: readonly NamedTranslationWorkfile[], report: TranslationImportReport,
  baseLocale: string): TranslationWorkfile {
  const changed = new Map(report.changes.map(change => [workIdentity(change), change.translation]));
  const entries: TranslationWorkEntry[] = [];
  for (const { work } of workfiles) for (const { context, ...entry } of work.entries) {
    const key = workIdentity(entry);
    if (changed.get(key) !== entry.translation) continue;
    entries.push(entry);
    changed.delete(key);
  }
  if (changed.size) throw new Error('Cannot match the applied translations to the batch workfiles.');
  return { format: 'saylo-translation-work/v1', baseLocale, entries };
}

/** Loopback-only, authenticated local editor; all writes reuse guarded CLI import/approval plans. */
export async function startReviewServer(config: SayloProjectConfig,
  options: { readonly port?: number; readonly metadataFile?: string; readonly signal?: AbortSignal;
    readonly workFile?: string; readonly keyUsageFile?: string; readonly readCatalog?: CatalogScanOptions['read'];
    readonly batchFiles?: readonly string[]; readonly batchSelectionFile?: string; readonly batchManifest?: string;
    readonly batchCheckpointFile?: string; readonly replaceBatchImport?: NonNullable<TranslationApplyOptions['replace']>;
    readonly resolutionsFile?: string; readonly replaceResolution?: NonNullable<ReviewWriteOptions['replace']> } = {}) {
  options.signal?.throwIfAborted();
  const token = randomBytes(TOKEN_BYTES).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const controller = new AbortController();
  const reviews = config.reviews ?? path.join(path.dirname(config.localesDir), '.saylo-reviews.json');
  const batchFiles = [...(options.batchFiles ?? [])], { batchManifest, batchSelectionFile } = options;
  const hasBatch = batchManifest !== undefined || batchFiles.length > 0;
  if (batchManifest !== undefined && (!batchManifest.trim() || batchFiles.length))
    throw new TypeError('Review batch manifests require a file path and cannot be combined with batch workfile paths.');
  if (batchFiles.some(file => !file.trim()) || (batchSelectionFile !== undefined && (!hasBatch || !batchSelectionFile.trim())))
    throw new TypeError('Review batches require workfile paths or a manifest and an optional selection file.');
  if (options.resolutionsFile !== undefined && (!options.resolutionsFile.trim() || !options.workFile?.trim()))
    throw new TypeError('Review resolutions require a file path and --file <workfile>.');
  if (options.batchCheckpointFile !== undefined && (!options.batchCheckpointFile.trim() || batchManifest === undefined))
    throw new TypeError('Review batch approval checkpoints require a file path and --batch-manifest.');
  const manifestInputs = batchManifest !== undefined && (options.resolutionsFile !== undefined || options.batchCheckpointFile !== undefined)
    ? (await readTranslationBatchManifest(batchManifest, options.signal)).inputs.flatMap(input => [input.file, input.xliffCheckpoint])
    : [];
  const protectedFiles = [reviews, config.baseline, config.messageRegistry, options.metadataFile, options.keyUsageFile,
    ...batchFiles, batchSelectionFile, batchManifest, ...manifestInputs];
  const persistence = options.resolutionsFile === undefined ? undefined
    : await openReviewResolutions(options.resolutionsFile, config, options.workFile!,
      [...protectedFiles, options.batchCheckpointFile]);
  const batchPersistence = options.batchCheckpointFile === undefined ? undefined
    : await openReviewBatchCheckpoint(options.batchCheckpointFile, config, batchManifest!,
      [...protectedFiles, options.workFile, options.resolutionsFile]);
  let queue = Promise.resolve(), pending = 0, origin = '';
  const acknowledged = new Map<string, string>();
  const preparation = createReviewCatalogPreparation();
  const displayRows: ReviewRowCache = new WeakMap();
  let cached: ReviewState | undefined;
  let canQueryCachedView = false;
  let appliedBatch: { fingerprint: string; work: TranslationWorkfile } | undefined;
  function acknowledge(key: string, version: string) {
    acknowledged.set(key, version);
    if (cached) delete cached.view;
  }
  async function readBatch(signal: AbortSignal, registry?: MessageRegistry): Promise<ReviewBatch | undefined> {
    if (!hasBatch) return;
    const readSelection = async () => {
      if (batchSelectionFile === undefined) return {};
      if (!batchPersistence) return { selection: await readTranslationSelection(batchSelectionFile, config.baseLocale, undefined, registry) };
      const bytes = await readFile(batchSelectionFile, { signal });
      const entries = parseTranslationSelectionEntries(bytes.toString('utf8'), config.baseLocale, undefined, registry);
      return { selection: new Set(entries.map(workIdentity)),
        digest: { file: path.resolve(batchSelectionFile), sha256: createHash('sha256').update(bytes).digest('hex') } };
    };
    const [batch, { selection, digest }] = await Promise.all([
      batchManifest === undefined ? readTranslationWorkfiles(batchFiles, config.baseLocale, signal).then(workfiles => ({ workfiles }))
        : readTranslationBatch(batchManifest, config.baseLocale, signal),
      readSelection(),
    ]);
    const resolved = resolveManagedWorkfiles(batch.workfiles, registry);
    const sourceFingerprint = 'fingerprint' in batch && typeof batch.fingerprint === 'string' ? batch.fingerprint : undefined;
    const fingerprint = registry ? sha256(JSON.stringify([registry.guard.source, sourceFingerprint ?? null, batch.workfiles])) : sourceFingerprint;
    const inputDigests = batchPersistence && 'inputDigests' in batch
      ? [...batch.inputDigests as readonly BatchInputDigest[], ...(digest ? [digest] : [])] : undefined;
    const checkpointFingerprint = inputDigests && sha256(JSON.stringify([fingerprint, digest ?? null,
      selection === undefined ? null : [...selection].sort()]));
    return { ...resolved, selection, ...(fingerprint === undefined ? {} : { fingerprint }),
      ...(inputDigests === undefined ? {} : { inputDigests }), ...(checkpointFingerprint === undefined ? {} : { checkpointFingerprint }) };
  }
  async function approveWork(current: ReviewState, work: TranslationWorkfile, reviewer: unknown, signal: AbortSignal,
    assertInputs?: () => void) {
    if (typeof reviewer !== 'string') throw new RequestError(400, 'A reviewer name is required.');
    const plan = planReviewApproval(current.inspection, current.report, work, current.ledger,
      { reviewer, reviewedAt: new Date().toISOString() });
    if (plan.report.blocked) return plan.report;
    canQueryCachedView = false;
    return writeReviewApproval(plan, { signal, ...(assertInputs ? { assertInputs } : {}) });
  }
  async function buildState(signal: AbortSignal, reuse: boolean): Promise<ReviewState> {
    signal.throwIfAborted();
    const inspection = await inspectCatalogs(config.localesDir, config.richText, { signal,
      ...(options.readCatalog ? { read: options.readCatalog } : {}), ...(reuse && cached ? { previousCatalogs: cached.catalogs } : {}) });
    signal.throwIfAborted();
    const registry = config.messageRegistry === undefined ? undefined : await readMessageRegistry(config.messageRegistry,
      catalogMessageKeys(inspection, config.baseLocale), signal);
    const [ledger, metadata, baseline, draftFile, usage, resolutions, batch, batchCheckpoint] = await Promise.all([
      readReviewApprovals(reviews, config.baseLocale, true, registry),
      options.metadataFile === undefined ? undefined : readTranslationMetadata(options.metadataFile),
      config.baseline === undefined ? undefined : readReviewBaseline(config.baseline, config.baseLocale, registry),
      options.workFile === undefined ? undefined : readTranslationWorkfile(options.workFile, config.baseLocale),
      options.keyUsageFile === undefined ? undefined : readReviewUsage(options.keyUsageFile, config.baseLocale),
      persistence?.read(signal),
      readBatch(signal, registry),
      batchPersistence?.read(signal),
    ]);
    const resolved = draftFile && resolveManagedWorkfile(draftFile, registry);
    const drafts = resolved?.work;
    signal.throwIfAborted();
    const revision = createHash('sha256').update(JSON.stringify([config, inspection.root, [...inspection.localeDirectories],
      inspection.files.map(file => [file.file, file.source]), inspection.diagnostics, ledger.source, metadata, baseline, draftFile, usage,
      ...(registry ? [registry.guard.source] : []),
      ...(resolutions ? [resolutions.source] : []),
      ...(batchCheckpoint ? [batchCheckpoint.source, batch?.checkpointFingerprint] : []),
      ...(batch ? [[batch.workfiles, batch.selection ? [...batch.selection].sort() : null,
        ...(batch.fingerprint === undefined ? [] : [batch.fingerprint])]] : [])])).digest('hex');
    if (reuse && cached?.revision === revision) return cached;
    const analyzed = analyzeCatalogs(config, inspection);
    const index = reuse ? preparation.index(inspection, config.baseLocale) : createCatalogWorkIndex(inspection.files, config.baseLocale);
    const report = reuse ? preparation.report(inspection, analyzed, ledger, index, baseline)
      : applyReviewApprovals(inspection, analyzed, ledger.approvals, index, { baseline });
    const work = preparation.work(analyzed, index, metadata, reuse);
    const review = baseline || drafts || usage ? createCatalogReviewReport(inspection, report, baseline,
      { approvals: ledger.approvals, ...(drafts ? { work: drafts } : {}), ...(usage ? { usage } : {}) }, index) : undefined;
    const rows = createReviewRows(work, report.diagnostics, review, drafts, resolved?.relocations, reuse ? displayRows : undefined);
    const catalogs = new Map(inspection.files.map(file => [file.file, file.catalog]));
    let batchRecovery: ReviewState['batchRecovery'];
    if (batchCheckpoint?.checkpoint && batch) {
      batchRecovery = recoverBatchCheckpoint(batchCheckpoint.checkpoint, batch.checkpointFingerprint, inspection, batch.workfiles, config.baseLocale);
      if (batchRecovery.status === 'ready') {
        const preview = planReviewApproval(inspection, report, batchRecovery.work, ledger).report;
        if (preview.blocked) batchRecovery = { status: 'catalogs-changed' };
        else if (!preview.changes.length) batchRecovery = { status: 'approved' };
      }
    }
    return { inspection, report, ledger, work, rows, catalogs, revision, resolutions, batch, batchCheckpoint, batchRecovery };
  }

  const runReviewAction = async (action: ReviewAction, body: Record<string, unknown> | undefined,
    url: URL, signal: AbortSignal) => {
    signal.throwIfAborted();
    const batchAction = action === 'batch-preview' || action === 'batch-apply';
    if (batchAction && !hasBatch) throw new RequestError(404, 'No review batch is configured.');
    if (action === 'batch-approve' && batchManifest === undefined) throw new RequestError(404, 'No batch manifest is configured for approval.');
    const viewRevision = action === 'state' ? url.searchParams.get('snapshot') : null;
    let current: ReviewState;
    if (viewRevision === null) {
      current = await buildState(signal, action === 'state');
    } else {
      if (!canQueryCachedView || cached?.revision !== viewRevision)
        throw new RequestError(409, 'Review snapshot expired. Refresh to read the current catalogs.');
      current = cached;
    }
    const resolutionVersion = (key: string, conflict: TranslationRefreshConflict, translation?: string) =>
      reviewResolutionVersion(reviewConflictVersion(conflict,
        translation ?? current.rows.get(key)?.row.originalTranslation ?? null));
    const isResolved = (key: string, conflict: TranslationRefreshConflict) => {
      return acknowledged.get(key) === reviewConflictVersion(conflict) ||
        current.resolutions?.entries.get(key)?.version === resolutionVersion(key, conflict);
    };
    const recovered = current.batchRecovery?.status === 'ready' ? current.batchRecovery : undefined;
    const pendingApproval = batchPersistence ? recovered
      : appliedBatch?.fingerprint === current.batch?.fingerprint ? appliedBatch : undefined;
    if (action === 'state') {
      const view = current.view ??= indexReviewRows(current.rows, isResolved);
      cached = current;
      canQueryCachedView = true;
      return { revision: current.revision, ...listReviewRows(view, current.report.diagnostics,
        url.searchParams, REVIEW_LIMITS.pageSize, REVIEW_LIMITS.queryLength),
        ...(url.searchParams.get('facets') === '1' ? { facets: view.facets } : {}), ...(current.batch ? { batchAvailable: true } : {}),
        ...(pendingApproval ? { batchApprovalCount: pendingApproval.work.entries.length } : {}),
        ...(current.batchRecovery ? { batchCheckpointStatus: current.batchRecovery.status } : {}) };
    }
    if (action === 'batch-approve') {
      requireRevision(body, current.revision);
      if (!pendingApproval) throw new RequestError(409, 'Apply a current batch before approving its translations.');
      const assertInputs = batchPersistence && recovered ? () => {
        batchPersistence.assertInputs(current.batch!.inputDigests!, signal);
        batchPersistence.assertCurrent(current.batchCheckpoint!.source, signal);
        assertCurrent(current.inspection.root, recovered.guards, signal);
      } : undefined;
      const result = await approveWork(current, pendingApproval.work, body.reviewer, signal, assertInputs);
      if (!result.blocked) appliedBatch = undefined;
      return result;
    }
    if (batchAction) {
      requireRevision(body, current.revision);
      if (body.resume !== undefined && typeof body.resume !== 'boolean') throw new RequestError(400, 'Invalid batch resume option.');
      const { workfiles, selection, fingerprint, relocations, checkpointFingerprint, inputDigests } = current.batch!;
      const recovery = current.batchRecovery;
      const resume = body.resume === true && canResumeBatch(recovery) ? recovery : undefined;
      const previousCheckpoint = current.batchCheckpoint;
      if (body.resume === true && (!resume || !previousCheckpoint?.source))
        throw new RequestError(409, 'The batch checkpoint cannot be resumed. Refresh the review.');
      const plan = resume ? planBatchResume(resume, previousCheckpoint!.source!, workfiles, current.inspection, current.report, config, selection)
        : planTranslationImportBatch(current.inspection, current.report, config, workfiles, selection, fingerprint);
      const planId = translationImportPlanId(plan, selection);
      if (action === 'batch-preview') return { ...plan.report, revision: current.revision,
        planId, diff: createImportDiff(plan), ...(relocations.length ? { relocations } : {}) };
      if (typeof body.planId !== 'string' || !/^[a-f0-9]{64}$/.test(body.planId))
        throw new RequestError(400, 'Preview the batch before applying it.');
      if (plan.report.blocked) throw new RequestError(409, 'The batch is blocked. Generate a new preview.');
      if (body.planId !== planId) throw new RequestError(409, 'Translation import plan changed. Generate a new preview before applying.');
      const reviewed = !resume && fingerprint !== undefined && plan.report.changes.length > 0
        ? { fingerprint, work: workForBatchApproval(workfiles, plan.report, config.baseLocale) } : undefined;
      canQueryCachedView = false;
      try {
        const nextCheckpoint = batchPersistence && reviewed && checkpointFingerprint
          ? prepareBatchCheckpoint(plan, body.planId, checkpointFingerprint, reviewed.work) : undefined;
        let activeCheckpoint = previousCheckpoint;
        const beforeCommit = batchPersistence && nextCheckpoint ? async () => {
          activeCheckpoint = await batchPersistence.write(previousCheckpoint!, nextCheckpoint, inputDigests!, { signal });
        } : undefined;
        const pendingFiles = new Set(resume ? plan.files.map(file => file.file) : []);
        const unchangedGuards = resume?.guards.filter(guard => !pendingFiles.has(guard.file));
        const registry = current.ledger.managed?.registry;
        const assertInputs = () => {
          if (batchPersistence && (resume || nextCheckpoint)) {
            batchPersistence.assertCurrent(activeCheckpoint!.source, signal);
            batchPersistence.assertInputs(inputDigests!, signal);
          }
          registry?.assertCurrent(signal);
          if (unchangedGuards) assertCurrent(plan.root, unchangedGuards, signal);
        };
        const result = await applyTranslationImport(plan, { signal, expectPlan: body.planId,
          assertInputs, ...(beforeCommit ? { beforeCommit } : {}), ...(selection ? { selection } : {}),
          ...(options.replaceBatchImport ? { replace: options.replaceBatchImport } : {}) });
        if (!batchPersistence) appliedBatch = reviewed;
        return relocations.length ? { ...result, relocations } : result;
      } catch (error) {
        if (error instanceof TranslationImportPlanChangedError) throw new RequestError(409, error.message);
        if (error instanceof TranslationApplyError) {
          appliedBatch = undefined;
          throw new RequestError(400, error.message, error.writtenFiles);
        }
        throw error;
      }
    }

    const draft = readDraft(body, current.revision);
    const conflict = current.rows.get(draft.key)?.row.conflict;
    const assertInputs = current.ledger.managed ? () => current.ledger.managed!.registry.assertCurrent(signal) : undefined;
    const writeOptions = { signal, ...(assertInputs ? { assertInputs } : {}), ...(options.replaceResolution ? { replace: options.replaceResolution } : {}) };
    if (action === 'resolve') {
      if (!conflict || isResolved(draft.key, conflict))
        throw new RequestError(409, 'The selected conflict is no longer open. Refresh the queue.');
      if (body?.choice === 'keep') {
        canQueryCachedView = false;
        if (persistence && current.resolutions) await persistence.write(current.resolutions, {
          key: draft.key, version: resolutionVersion(draft.key, conflict), choice: 'keep', state: 'resolved',
        }, writeOptions);
        else acknowledge(draft.key, reviewConflictVersion(conflict));
        return { blocked: false, resolution: 'kept-current' };
      }
      if (body?.choice !== 'save') throw new RequestError(400, 'Choose whether to keep the current translation or save the draft.');
    }
    const work = prepareReviewDraft(draft, current.work);
    if (action === 'approve') return approveWork(current, work, body?.reviewer, signal);

    const plan = planTranslationImport(current.inspection, current.report, config, work);
    if (action === 'preview' || plan.report.blocked) return plan.report;
    // A write may partially succeed. The next view must come from a fresh disk read.
    canQueryCachedView = false;
    if (action === 'resolve' && conflict && persistence && current.resolutions) {
      // Record the expected saved translation first. A pending checkpoint only
      // matches when a later catalog read actually observes that translation.
      const resolution: ReviewResolution = { key: draft.key, choice: 'save', state: 'pending',
        version: resolutionVersion(draft.key, conflict, draft.translation) };
      const pending = await persistence.write(current.resolutions, resolution, writeOptions);
      const result = await applyTranslationImport(plan, { signal, ...(assertInputs ? { assertInputs } : {}) });
      try { await persistence.write(pending, { ...resolution, state: 'resolved' }, writeOptions); }
      catch {
        return { ...result, resolution: 'saved-record-pending',
          resolutionWarning: 'The catalog was saved. Review will verify the pending resolution against the current catalog.' };
      }
      return result;
    }
    const result = await applyTranslationImport(plan, { signal, ...(assertInputs ? { assertInputs } : {}) });
    if (action === 'resolve' && conflict) acknowledge(draft.key, reviewConflictVersion(conflict, draft.translation));
    return result;
  };

  const server = createServer(async (request, response) => {
    const send = (status: number, value: unknown) => {
      if (response.destroyed) return;
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      response.end(JSON.stringify(value));
    };
    const aborted = new AbortController();
    const abort = () => { if (!response.writableEnded) aborted.abort(new Error('Review client disconnected.')); };
    request.once('aborted', abort); response.once('close', abort);
    let admitted = false;
    try {
      if (request.headers.host !== new URL(origin).host) throw new RequestError(403, 'Invalid review host.');
      const url = new URL(request.url ?? '/', origin);
      if (request.method === 'GET' && url.pathname === '/') {
        const nonce = randomBytes(CSP_NONCE_BYTES).toString('hex');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
          'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
          'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` });
        response.end(reviewPage(token, nonce)); return;
      }
      const action = authorizeReviewApi(request.headers, expected, origin, request.method, url.pathname);
      if (pending >= REVIEW_LIMITS.pendingRequests) throw new RequestError(503, 'Review queue is busy.');
      pending++; admitted = true;
      const body = action === 'state' ? undefined : await readBody(request);
      const signal = AbortSignal.any([controller.signal, aborted.signal]);
      const result = queue.then(() => runReviewAction(action, body, url, signal));
      queue = result.then(() => undefined, () => undefined);
      send(200, await result);
    } catch (error) {
      send(error instanceof RequestError ? error.status : 400, { error: error instanceof Error ? error.message : String(error),
        ...(error instanceof RequestError && error.writtenFiles ? { writtenFiles: error.writtenFiles } : {}) });
    }
    finally { if (admitted) pending--; request.off('aborted', abort); response.off('close', abort); }
  });
  server.requestTimeout = REVIEW_LIMITS.requestTimeoutMs;
  server.headersTimeout = REVIEW_LIMITS.headersTimeoutMs;
  server.keepAliveTimeout = REVIEW_LIMITS.keepAliveTimeoutMs;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    controller.abort(new Error('Review server stopped.'));
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await queue;
    options.signal?.removeEventListener('abort', onAbort);
  })();
  const onAbort = () => { void close(); };
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') { await close(); throw new Error('Cannot resolve review address.'); }
  origin = `http://127.0.0.1:${address.port}`;
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) { await close(); options.signal.throwIfAborted(); }
  return { url: origin, close };
}
