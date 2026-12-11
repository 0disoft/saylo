import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { inspectCrowdinXliffReturn } from './catalog-xliff.js';
import { CatalogUsageError } from './catalog-cli-options.js';

const help = `Usage: saylo crowdin-check --file <returned.xliff> --xliff-checkpoint <original.json> [--json]

Compare a Crowdin return with its original Saylo checkpoint. Both files are read locally.
Use --json for per-unit completion state, missing or altered sources, and exact input hashes.
Exit 0 means the pair is compatible, 1 means the report has blocking diagnostics, and 2 means invalid options or unreadable inputs.`;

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

export async function runCrowdinCheck(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: {
    file: { type: 'string' }, 'xliff-checkpoint': { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(help); return; }
  const checkpoint = values['xliff-checkpoint'];
  if (!values.file || !/\.(?:xlf|xliff)$/i.test(values.file) || !checkpoint?.endsWith('.json'))
    throw new CatalogUsageError('crowdin-check requires an .xlf or .xliff --file and the original .json --xliff-checkpoint.');
  const [xml, original] = await Promise.all([readFile(values.file), readFile(checkpoint)]);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const report = inspectCrowdinXliffReturn(decoder.decode(xml), decoder.decode(original));
  if (values.json) {
    const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    console.log(JSON.stringify({ ...report, inputSha256: { file: sha256(xml), checkpoint: sha256(original) } }));
  } else console.log(printReport(report));
  process.exitCode = report.outcome === 'blocked' ? 1 : 0;
}
