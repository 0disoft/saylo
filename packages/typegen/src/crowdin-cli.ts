import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspectCrowdinXliffReturn } from './catalog-xliff.js';
import { CatalogUsageError } from './catalog-cli-options.js';
import { readTranslationBatchManifest } from './catalog-work-batch.js';
import { mapFileTasks } from './file-tasks.js';

const help = `Usage: saylo crowdin-check --file <returned.xliff> --xliff-checkpoint <original.json> [--json]
       saylo crowdin-check --batch-manifest <file.json> [--json]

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

async function readPair(file: string, checkpoint: string) {
  const [xml, original] = await Promise.all([readFile(file), readFile(checkpoint)]);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const report = inspectCrowdinXliffReturn(decoder.decode(xml), decoder.decode(original));
  const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  return { ...report, inputSha256: { file: sha256(xml), checkpoint: sha256(original) } };
}

async function checkBatch(filename: string, json: boolean) {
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
      const report = await readPair(file, xliffCheckpoint);
      return { file: name, checkpoint, status: report.outcome, report } as const;
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      return { file: name, checkpoint, status: 'error', error } as const;
    }
  });
  const outcome = files.some(file => file.status === 'error') ? 'error'
    : files.some(file => file.status === 'blocked') ? 'blocked' : 'compatible';
  if (json) console.log(JSON.stringify({
    format: 'saylo-crowdin-return-batch/v1', outcome, manifestSha256: manifest.sha256, files,
  }));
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
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(help); return; }
  const manifest = values['batch-manifest'];
  const checkpoint = values['xliff-checkpoint'];
  if (manifest !== undefined) {
    if (!manifest.trim() || values.file !== undefined || checkpoint !== undefined)
      throw new CatalogUsageError('Use --batch-manifest without --file or --xliff-checkpoint.');
    return checkBatch(manifest, Boolean(values.json));
  }
  if (!values.file || !/\.(?:xlf|xliff)$/i.test(values.file) || !checkpoint?.endsWith('.json'))
    throw new CatalogUsageError('crowdin-check requires an .xlf or .xliff --file and the original .json --xliff-checkpoint.');
  const report = await readPair(values.file, checkpoint);
  console.log(values.json ? JSON.stringify(report) : printReport(report));
  process.exitCode = report.outcome === 'blocked' ? 1 : 0;
}
