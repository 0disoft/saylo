#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { catalogHelp, CatalogUsageError, parseCatalogArguments } from './catalog-cli-options.js';
import { loadProjectConfig, resolveProjectConfig } from './config.js';
import { inspectProject } from './catalog-audit.js';
import type { CatalogCheckReport } from './catalog-audit.js';
import { compareReviewBaseline, createReviewBaseline, encodeManagedBaseline, readReviewBaseline } from './catalog-review.js';
import { isBlockingIssue, planCatalogSync } from './catalog-sync.js';
import { readTranslationWorkfile, readTranslationWorkfiles, renderTranslationWorkfile } from './catalog-workfile.js';
import { readTranslationBatch } from './catalog-work-batch.js';
import { createCatalogWorkIndex } from './catalog-work-index.js';
import { encodeManagedSelection, readTranslationSelection, readTranslationSelectionEntries } from './catalog-work-selection.js';
import { planTranslationImport, planTranslationImportBatch, translationImportPlanId } from './catalog-import.js';
import { createImportDiff } from './catalog-diff.js';
import { applyTranslationImport, TranslationApplyError, TranslationImportPlanChangedError } from './catalog-apply.js';
import { applyReviewApprovals, readReviewApprovals } from './catalog-approvals.js';
import { planReviewApproval } from './catalog-approve.js';
import { writeReviewApproval, ReviewApprovalWriteError } from './review-write.js';
import { refreshTranslationWorkfile } from './catalog-refresh.js';
import { CommandInterruptedError, createCliCancellation } from './cli-cancellation.js';
import { CatalogOutputError, writeCatalogOutput, writeCatalogTextOutput, writeXliffExchangeOutput } from './catalog-output.js';
import { InitApplyError } from './init-error.js';
import { readTranslationMetadata } from './translation-metadata.js';
import { serializeTranslationPo } from './catalog-po.js';
import { catalogMessageKeys, managedWorkfile, readMessageRegistry,
  resolveManagedWorkfile, resolveManagedWorkfiles, sha256 } from './message-registry.js';
import type { TranslationWorkfile } from './catalog-workfile.js';

let json = process.argv.includes('--json');
let cancellation: ReturnType<typeof createCliCancellation> | undefined;

function printCheckReport(report: CatalogCheckReport): string {
  const lines = report.diagnostics.map(issue => `${issue.severity} ${issue.code} ${issue.sourceName}${issue.id === undefined ? '' : ` [${issue.id}]`}: ${issue.message}`);
  lines.push(`[saylo:check] ${report.summary.errors} error(s), ${report.summary.warnings} warning(s).`);
  if (report.reviewTracking === 'not-configured') lines.push('Source change review is unavailable without --baseline or --reviews.');
  return lines.join('\n');
}

async function runCatalog(args: readonly string[]): Promise<void> {
  const invocation = parseCatalogArguments(args);
  json = invocation.values.json ?? false;
  if (invocation.kind === 'help') console.log(catalogHelp);
  else {
    const { command, values, writesFiles, xliffProfile } = invocation;
    if (writesFiles) cancellation = createCliCancellation();
    json ||= values['select-work'] === true || ['snapshot', 'export', 'refresh'].includes(command);
    const filename = values.config ?? (existsSync('saylo.config.json') ? 'saylo.config.json' : undefined);
    const loaded = filename === undefined ? {} : loadProjectConfig(filename);
    const config = resolveProjectConfig({ ...loaded,
      ...(values['locales-dir'] === undefined ? {} : { localesDir: values['locales-dir'] }),
      ...(values['base-locale'] === undefined ? {} : { baseLocale: values['base-locale'] }),
      ...(values.locales === undefined ? {} : { checkLocales: values.locales.split(',') }),
      ...(values.baseline === undefined ? {} : { baseline: values.baseline }),
      ...(values.reviews === undefined ? {} : { reviews: values.reviews }),
    });
    if (command === 'approve' && !config.reviews) throw new CatalogUsageError('approve requires --reviews <file.json> or config.reviews.');
    if (command === 'review-report' && !config.baseline) throw new CatalogUsageError('review-report requires --baseline <file.json> or config.baseline.');
    if (values['require-approved'] && !config.reviews) throw new CatalogUsageError('--require-approved requires --reviews <file.json> or config.reviews.');
    const xliffLocale = values.format === 'xliff' ? config.checkLocales?.[0] : undefined;
    if (values.format === 'xliff' && (!xliffLocale || xliffLocale === config.baseLocale))
      throw new CatalogUsageError('XLIFF export requires a target locale different from the base locale.');
    const inspected = await inspectProject(config);
    const registry = config.messageRegistry === undefined ? undefined : await readMessageRegistry(config.messageRegistry,
      catalogMessageKeys(inspected.inspection, config.baseLocale), cancellation?.signal);
    if (registry && command === 'import' && values.apply && !values['expect-plan'])
      throw new CatalogUsageError('Managed import requires --expect-plan from a dry-run preview.');
    const baseline = !['snapshot', 'import', 'approve'].includes(command) && config.baseline
      ? await readReviewBaseline(config.baseline, config.baseLocale, registry) : undefined;
    const index = createCatalogWorkIndex(inspected.inspection.files, config.baseLocale);
    const compared = baseline ? compareReviewBaseline(inspected.inspection, inspected.report, baseline, index) : inspected.report;
    const approvals = ['check', 'sync', 'export', 'approve', 'refresh', 'review-report'].includes(command) && config.reviews
      ? await readReviewApprovals(config.reviews, config.baseLocale, ['export', 'approve', 'refresh'].includes(command), registry) : undefined;
    const report = approvals && command !== 'approve' ? applyReviewApprovals(inspected.inspection, compared, approvals.approvals, index) : compared;
    const metadata = values.metadata === undefined ? undefined : await readTranslationMetadata(values.metadata);
    const selection = values.selection === undefined || command === 'review-report' ? undefined
      : await readTranslationSelection(values.selection, config.baseLocale, command === 'export' ? report.locales : undefined, registry);
    const workOptions = { withContext: values['with-context'] === true || xliffLocale !== undefined,
      ...(metadata ? { metadata } : {}), ...(selection === undefined ? {} : { selection }) };
    const xliffCheckpoint = values['xliff-checkpoint'];
    const encodeWork = (work: TranslationWorkfile) => registry ? managedWorkfile(work, registry) : work;
    const readWork = (file: string) => readTranslationWorkfile(file, config.baseLocale, xliffCheckpoint, xliffProfile);
    const readResolvedWork = async (file: string) => resolveManagedWorkfile(await readWork(file), registry);
    cancellation?.throwIfCancelled();
    const emitJson = async (value: unknown, blocked: boolean, canSave: boolean) => {
      const po = command === 'export' && values.format === 'po' && canSave;
      const outputText = po ? serializeTranslationPo(value as TranslationWorkfile) : canSave && xliffLocale && xliffCheckpoint === undefined
        ? (await import('./catalog-xliff.js')).serializeTranslationXliff(value as TranslationWorkfile, xliffLocale) : undefined;
      if (values['out-file'] === undefined || !canSave) {
        cancellation?.throwIfCancelled();
        if (outputText !== undefined && xliffLocale) process.stdout.write(outputText);
        else console.log(outputText ?? JSON.stringify(value));
        return;
      }
      const protectedFiles = [filename, config.messageRegistry, values.file, values.metadata, values.selection, values['key-usage'],
        command === 'export' ? undefined : xliffCheckpoint,
        command === 'snapshot' ? undefined : config.baseline, approvals?.file]
        .filter((file): file is string => file !== undefined);
      const options = { localesDir: config.localesDir, protectedFiles, signal: cancellation!.signal,
        ...(registry ? { beforePublish: async () => registry.assertCurrent(cancellation?.signal) } : {}) };
      let writtenFiles: readonly string[];
      if (xliffLocale && xliffCheckpoint !== undefined) {
        const { serializeTranslationXliffExchange } = await import('./catalog-xliff.js');
        const exchange = serializeTranslationXliffExchange(value as TranslationWorkfile, xliffLocale);
        writtenFiles = await writeXliffExchangeOutput(values['out-file'], exchange.source, xliffCheckpoint, exchange.checkpoint, options);
      } else writtenFiles = outputText === undefined ? await writeCatalogOutput(values['out-file'], value, options)
        : await writeCatalogTextOutput(values['out-file'], outputText, options, xliffLocale ? 'xliff' : 'po');
      cancellation!.throwIfCancelled(writtenFiles);
      console.log(JSON.stringify({ format: 'saylo-file-output/v1', command, writtenFiles, blocked }));
    };
    if (command === 'review-report') {
      const { createCatalogReviewReport, printCatalogReviewReport, readReviewUsage, selectReviewWork } = await import('./catalog-review-report.js');
      const [resolved, usage, approvalSelection] = await Promise.all([
        values.file === undefined ? undefined : readResolvedWork(values.file),
        values['key-usage'] === undefined ? undefined : readReviewUsage(values['key-usage'], config.baseLocale),
        values['require-approved'] ? readTranslationSelectionEntries(values.selection!, config.baseLocale, undefined, registry) : undefined,
      ]);
      const work = resolved?.work;
      const result = createCatalogReviewReport(inspected.inspection, report, baseline!, {
        ...(approvals ? { approvals: approvals.approvals } : {}), ...(work ? { work } : {}), ...(usage ? { usage } : {}),
        ...(approvalSelection ? { approvalSelection } : {}),
      }, index);
      if (values['select-work']) {
        if (result.blocked) await emitJson(result, true, false);
        else {
          const selected = selectReviewWork(result);
          await emitJson(registry ? encodeManagedSelection(config.baseLocale, selected.entries, registry) : selected, false, true);
        }
      }
      else {
        const relocations = resolved?.relocations ?? [];
        console.log(json ? JSON.stringify({ ...result, ...(relocations.length ? { relocations } : {}) })
          : [printCatalogReviewReport(result), ...relocations.map(move => `${move.locale} ${move.from} -> ${move.to}`)].join('\n'));
      }
      process.exitCode = result.blocked ? 1 : 0;
    } else if (command === 'refresh') {
      const { work, relocations } = await readResolvedWork(values.file!);
      const refreshed = refreshTranslationWorkfile(inspected.inspection, report, work, workOptions, index);
      const result = relocations.length ? { ...refreshed, relocations } : refreshed;
      const output = result.workfile && encodeWork(result.workfile);
      if (values['workfile-only']) {
        const ready = result.blocked ? null : output;
        await emitJson(ready ?? result, result.blocked, ready !== null);
      } else await emitJson({ ...result, workfile: output }, result.blocked, output !== null);
      process.exitCode = result.blocked ? 1 : 0;
    } else if (command === 'approve') {
      const { work, relocations } = await readResolvedWork(values.file!);
      cancellation?.throwIfCancelled();
      const plan = planReviewApproval(inspected.inspection, report, work, approvals!, values.reviewer === undefined ? {} : {
        reviewer: values.reviewer, reviewedAt: values['reviewed-at'] ?? new Date().toISOString() });
      const result = values.apply && !plan.report.blocked ? await writeReviewApproval(plan, { signal: cancellation!.signal }) : plan.report;
      cancellation?.throwIfCancelled(result.writtenFiles);
      console.log(json ? JSON.stringify({ ...result, ...(relocations.length ? { relocations } : {}) })
        : `${result.diagnostics.map(issue => `${issue.code}: ${issue.message}`).join('\n')}\n[saylo:approve] ${result.blocked ? 'blocked' : result.dryRun ? 'dry-run' : 'approved'}; ${result.changes.length} approval(s); ${result.writtenFiles.length} ledger file(s) written.`);
      process.exitCode = result.blocked ? 1 : 0;
    } else if (command === 'import') {
      const batch = values['batch-manifest'] === undefined ? undefined
        : await readTranslationBatch(values['batch-manifest'], config.baseLocale, cancellation?.signal);
      const inputs = batch?.workfiles ?? (xliffCheckpoint === undefined
        ? await readTranslationWorkfiles(invocation.files, config.baseLocale, cancellation?.signal)
        : [{ file: values.file!, work: await readWork(values.file!) }]);
      cancellation?.throwIfCancelled();
      const { workfiles: work, relocations } = resolveManagedWorkfiles(inputs, registry);
      const fingerprint = registry ? sha256(JSON.stringify([registry.guard.source, batch?.fingerprint ?? null,
        inputs.map(input => [input.file, input.work])])) : batch?.fingerprint;
      const plan = batch === undefined && work.length === 1 && !registry
        ? planTranslationImport(inspected.inspection, report, config, work[0]!.work, selection)
        : planTranslationImportBatch(inspected.inspection, report, config, work, selection, fingerprint);
      let result = plan.report;
      if (values.apply && !result.blocked) {
        try {
          result = await applyTranslationImport(plan, { signal: cancellation!.signal,
            ...(registry ? { assertInputs: () => registry.assertCurrent(cancellation?.signal) } : {}),
            ...(values['expect-plan'] === undefined ? {} : { expectPlan: values['expect-plan'], ...(selection ? { selection } : {}) }) });
        } catch (error) {
          if (!(error instanceof TranslationImportPlanChangedError)) throw error;
          result = { ...result, blocked: true, diagnostics: [{ code: 'IMPORT_PLAN_CHANGED', message: error.message }] };
        }
      }
      cancellation?.throwIfCancelled(result.writtenFiles);
      const diff = values.diff ? createImportDiff(plan) : undefined;
      if (json) console.log(JSON.stringify({ ...result, ...(relocations.length ? { relocations } : {}), ...(values.diff ? { diff } : {}),
        ...(values['plan-id'] ? { planId: translationImportPlanId(plan, selection) } : {}) }));
      else if (typeof diff === 'string') process.stdout.write(diff);
      else console.log([...relocations.map(move => `${move.locale} ${move.from} -> ${move.to}`),
        ...result.diagnostics.map(issue => `${issue.code}: ${issue.message}`),
        `[saylo:import] ${result.blocked ? 'blocked' : result.dryRun ? 'dry-run' : 'applied'}; ${result.changes.length} message(s); ${result.writtenFiles.length} file(s) written.`].join('\n'));
      process.exitCode = result.blocked ? 1 : 0;
    } else if (command === 'export') {
      const plan = planCatalogSync(inspected.inspection, report, index);
      await emitJson(plan.blocked ? report : encodeWork(renderTranslationWorkfile(plan, index, workOptions)), plan.blocked, !plan.blocked);
      process.exitCode = plan.blocked ? 1 : 0;
    } else if (command === 'snapshot') {
      const blocked = report.diagnostics.some(issue => issue.severity === 'error' && isBlockingIssue(issue.code));
      const snapshot = createReviewBaseline(inspected.inspection, config.baseLocale, index);
      await emitJson(blocked ? report : registry ? encodeManagedBaseline(snapshot, registry) : snapshot, blocked, !blocked);
      process.exitCode = blocked ? 1 : 0;
    } else if (command === 'sync') {
      const plan = planCatalogSync(inspected.inspection, report, index);
      console.log(json ? JSON.stringify(plan) : `${printCheckReport(report)}\n${plan.changes.map(change =>
        `${change.action} ${change.sourceName} [${change.id}]: ${change.reason}`).join('\n')}\n[saylo:sync] dry-run; ${plan.changes.length} planned item(s); blocked=${plan.blocked}.`);
      process.exitCode = plan.blocked ? 1 : 0;
    } else {
      console.log(json ? JSON.stringify(report) : printCheckReport(report));
      process.exitCode = report.diagnostics.length ? 1 : 0;
    }
  }
}

try {
  const args = process.argv.slice(2);
  if (args[0] === 'init') await (await import('./init-cli.js')).runInit(args.slice(1));
  else if (args[0] === 'doctor') await (await import('./doctor-cli.js')).runDoctor(args.slice(1));
  else if (args[0] === 'migrate') await (await import('./migrate-cli.js')).runMigration(args.slice(1));
  else if (args[0] === 'registry') await (await import('./message-registry-cli.js')).runMessageRegistry(args.slice(1));
  else if (args[0] === 'review') await (await import('./review-cli.js')).runReview(args.slice(1));
  else await runCatalog(args);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const interrupted = error instanceof CommandInterruptedError ? error
    : cancellation?.signal.reason instanceof CommandInterruptedError ? cancellation.signal.reason : undefined;
  const writtenFiles = error instanceof TranslationApplyError || error instanceof ReviewApprovalWriteError || error instanceof CommandInterruptedError || error instanceof CatalogOutputError || error instanceof InitApplyError
    ? error.writtenFiles : interrupted ? [] : undefined;
  if (json) console.log(JSON.stringify({ format: 'saylo-command-error/v1', error: { message,
    ...(writtenFiles ? { writtenFiles } : {}), ...(interrupted ? { cancelled: true, signal: interrupted.signalName } : {}) } }));
  else console.error(`[saylo] ${message}${writtenFiles ? `\nAlready written: ${writtenFiles.join(', ') || '(none)'}` : ''}${interrupted ? '' : '\nRun saylo --help for options.'}`);
  process.exitCode = interrupted?.exitCode ?? 2;
} finally { cancellation?.dispose(); }
