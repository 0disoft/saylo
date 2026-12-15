import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspectCrowdinXliffReturn } from './catalog-xliff.js';
import { CatalogUsageError } from './catalog-cli-options.js';
import { readTranslationBatchManifest } from './catalog-work-batch.js';
import { previewCrowdinImport } from './crowdin-preview.js';
import { mapFileTasks } from './file-tasks.js';

const help = `Usage: saylo crowdin-check --file <returned.xliff> --xliff-checkpoint <original.json> [--json]
       saylo crowdin-check --batch-manifest <file.json> [--json]

Add --preview-import [--config saylo.config.json] [--locales fr,de] to preview the full import as JSON.
Use --route-report <file> with repeated --route <id> to filter emitted selections.
Add --emit-review-selection to the preview to print a reusable selection instead.

Compare a Crowdin return with its original Saylo checkpoint. Both files are read locally.
A batch checks entries with the crowdin profile in manifest order. Other entries are reported as skipped.
Use --json for per-unit completion state, missing or altered sources, and exact input hashes.
Exit 0 means the checked pairs are compatible, 1 means the report has blocking diagnostics, and 2 means invalid options or unreadable inputs.`;

type ReturnReport = ReturnType<typeof inspectCrowdinXliffReturn>;

function printReport(report: ReturnReport): string {
  const lines = report.diagnostics.map(issue => `${issue.code} ${issue.message}${issue.unitId ? ` (${issue.unitId})` : ''}`);
  for (const unit of report.units) {
    if (unit.outcome === 'completed' && unit.target !== 'empty') continue;
    lines.push(`${unit.namespace}:${unit.id} ${unit.outcome}${unit.state === undefined ? '' : ` [${unit.state}, ${unit.target} target]`}`);
  }
  const summary = report.summary
    ? `${report.summary.returnedUnits}/${report.summary.expectedUnits} units, ${report.summary.outcomes.completed} completed, ${report.summary.completedEmptyTargets} completed empty.`
    : 'Unit counts unavailable.';
  lines.push(`[saylo:crowdin-check] ${report.outcome}. ${summary}`);
  return lines.join('\n');
}

async function readPair(file: string, checkpoint: string, snapshot?: Map<string, Uint8Array>) {
  async function read(filename: string) {
    if (!snapshot) return readFile(filename);
    const bytes = snapshot.get(filename) ?? await readFile(filename);
    // Several returns may share a checkpoint. Use the first completed read for all of them.
    if (!snapshot.has(filename)) snapshot.set(filename, bytes);
    return snapshot.get(filename)!;
  }
  const [xml, original] = await Promise.all([read(file), read(checkpoint)]);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const report = inspectCrowdinXliffReturn(decoder.decode(xml), decoder.decode(original));
  const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  return { ...report, inputSha256: { file: sha256(xml), checkpoint: sha256(original) } };
}

async function checkBatch(filename: string, snapshot?: Map<string, Uint8Array>) {
  const manifest = await readTranslationBatchManifest(filename);
  if (!manifest.inputs.some(input => input.xliffProfile === 'crowdin'))
    throw new CatalogUsageError('The batch manifest must contain a workfile with xliffProfile "crowdin".');
  const relative = (file: string) => path.relative(path.dirname(manifest.file), file).split(path.sep).join('/');
  const files = await mapFileTasks(manifest.inputs, async ({ file, xliffCheckpoint, xliffProfile }) => {
    const name = relative(file);
    if (xliffProfile !== 'crowdin' || xliffCheckpoint === undefined)
      return { file: name, status: 'skipped' } as const;
    const checkpoint = relative(xliffCheckpoint);
    try {
      const report = await readPair(file, xliffCheckpoint, snapshot);
      return { file: name, checkpoint, status: report.outcome, report } as const;
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      return { file: name, checkpoint, status: 'error', error } as const;
    }
  });
  const outcome = files.some(file => file.status === 'error') ? 'error'
    : files.some(file => file.status === 'blocked') ? 'blocked' : 'compatible';
  return { manifest, report: { format: 'saylo-crowdin-return-batch/v1', outcome, manifestSha256: manifest.sha256, files } as const };
}

function printBatch(report: Awaited<ReturnType<typeof checkBatch>>['report'], json: boolean) {
  const { outcome, files } = report;
  if (json) console.log(JSON.stringify(report));
  else {
    for (const file of files) {
      if ('report' in file) {
        console.log(`${file.file}${file.report.locale ? ` (${file.report.locale})` : ''}\n${printReport(file.report)}`);
      } else console.log(`${file.file}: ${'error' in file ? file.error : 'skipped (not a Crowdin workfile)'}`);
    }
    console.log(`[saylo:crowdin-check] Batch: ${outcome}.`);
  }
  process.exitCode = outcome === 'error' ? 2 : outcome === 'blocked' ? 1 : 0;
}

export async function runCrowdinCheck(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: {
    file: { type: 'string' }, 'xliff-checkpoint': { type: 'string' }, 'batch-manifest': { type: 'string' },
    'route-report': { type: 'string' }, route: { type: 'string', multiple: true },
    'preview-import': { type: 'boolean' }, 'emit-review-selection': { type: 'boolean' },
    config: { type: 'string' }, locales: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(help); return; }
  const preview = values['preview-import'];
  const emit = values['emit-review-selection'];
  if (!preview && (emit || values.config !== undefined || values.locales !== undefined))
    throw new CatalogUsageError('--emit-review-selection, --config and --locales require --preview-import.');
  const routes = values['route-report'] && values.route?.every(id => id.trim())
    ? { file: values['route-report'], ids: values.route } : undefined;
  if ((values['route-report'] !== undefined || values.route) && (!routes || !emit))
    throw new CatalogUsageError('Route filtering requires --route-report, --route and --emit-review-selection.');
  const snapshot = preview ? new Map<string, Uint8Array>() : undefined;
  const manifest = values['batch-manifest'];
  const checkpoint = values['xliff-checkpoint'];
  if (manifest !== undefined) {
    if (!manifest.trim() || values.file !== undefined || checkpoint !== undefined)
      throw new CatalogUsageError('Use --batch-manifest without --file or --xliff-checkpoint.');
    const batch = await checkBatch(manifest, snapshot);
    if (!snapshot) return printBatch(batch.report, Boolean(values.json));
    return previewCrowdinImport({ snapshot, manifest: batch.manifest, checks: batch.report,
      config: values.config, locales: values.locales, routes, emit });
  }
  if (!values.file || !/\.(?:xlf|xliff)$/i.test(values.file) || !checkpoint?.endsWith('.json'))
    throw new CatalogUsageError('crowdin-check requires an .xlf or .xliff --file and the original .json --xliff-checkpoint.');
  const report = await readPair(values.file, checkpoint, snapshot);
  if (snapshot) return previewCrowdinImport({ snapshot, file: values.file, checkpoint, checks: report,
    config: values.config, locales: values.locales, routes, emit });
  console.log(values.json ? JSON.stringify(report) : printReport(report));
  process.exitCode = report.outcome === 'blocked' ? 1 : 0;
}
