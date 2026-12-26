import { parseArgs } from 'node:util';

export const catalogHelp = `Usage: saylo <init|bindings|doctor|migrate|registry|check|sync|snapshot|export|import|approve|refresh|review-report|crowdin-check> [--config saylo.config.json] [--json]

Commands:
  migrate                   Convert one i18next JSON-v4 namespace; migrate --help lists options.
  registry                  Initialize stable IDs or convert legacy review files; see registry --help.
  init                      Preview existing Vite app integration; init --help lists its own options.
  bindings                  Check or write Vite declarations with --v2 --check or --v2 --write.
  doctor                    Diagnose installed packages, project config, catalogs and generated types without writing.
  check                     Validate catalogs, contracts and translation completeness; never writes files.
  sync --dry-run            Preview missing keys, review work and retained orphan translations; never writes files.
  snapshot                  Print a JSON source-hash comparison checkpoint; optionally save with --out-file.
  export                    Print missing/review translation tasks as editable JSON to stdout.
  import --file <work.json>  Validate completed translations; requires --dry-run or --apply.
  approve --file <work.json> Approve current source/translation pairs; requires --reviews and --dry-run or --apply.
  refresh --file <work.json> Print a refreshed workfile and conflict report as JSON; optionally save with --out-file.
  review                    Open a local translation review server; review --help lists options.
  review-report             Report source changes, approval status and workfile conflicts; requires a baseline.
  crowdin-check             Diagnose a returned XLIFF against its original checkpoint; see crowdin-check --help.

Options:
  --config <file.json>       Defaults to saylo.config.json in cwd when present.
  --locales-dir <directory>  Override catalog path relative to cwd.
  --base-locale <locale>     Override the base BCP 47 locale.
  --locales <en,fr>          Completeness targets; otherwise configured/discovered locales.
  --baseline <file.json>     Compare base text/rich contracts with a saved snapshot.
  --reviews <file.json>      Track explicit approvals per locale and message.
  --dry-run                 Preview sync, import, approval or init without writing files.
  --diff                    Show a unified file diff; only with import --dry-run (optional --json).
  --plan-id                 Include a plan ID with import --dry-run --json.
  --expect-plan <sha256>    Require the preview's plan ID with import --apply.
  --apply                   Apply init/import (atomic per file) or atomically update approval JSON.
  --file <workfile>          Translation workfile input; repeat with import to plan a batch.
  --batch-manifest <file.json> Import an explicit batch of workfiles and optional XLIFF checkpoints.
  --batch-checkpoint <file.json> Record a manifest import for recovery and separate review approval.
  --resume                  Preview or apply only remaining changes from a batch checkpoint.
  --with-context            Include advisory argument types and allowed tags in new workfiles.
  --workfile-only           Print or save a conflict-free refreshed JSON workfile (refresh only).
  --metadata <file.json>    Include translation notes, glossary, screenshots and limits in new workfiles.
  --format <json|po|xliff>   Format for export or a handoff. Single-file XLIFF export requires one target.
  --xliff-checkpoint <file.json> Export a separate checkpoint with --out-file or read it with one XLIFF workfile.
  --xliff-profile <crowdin>  Interpret a Crowdin return with its separate XLIFF checkpoint.
  --key-usage <file.json>    Attach Vite inspectKeyUsage evidence to review-report.
  --route-report <file>      Filter --select-work by one or more --route <id> values from a route recommendation.
  --select-work              Emit the review's translation selection as JSON (review-report only).
  --handoff <new-directory> Save a snapshot, selection and per-locale workfiles from review-report.
  --handoff-xliff-profile <crowdin> Declare how to read XLIFF returns in the generated batch manifest.
  --selection <file.json>    Scope export/refresh/import or review-report --require-approved.
  --require-approved        Require current approval for every selected entry (review-report only).
  --reviewer <name>         Record operator-supplied reviewer context with approve; not authentication.
  --reviewed-at <ISO>       Optional canonical timestamp with --reviewer; defaults to the current time.
  --out-file <new-file>     Save export, snapshot, refresh or review-report --select-work output exclusively.
  --json                    Emit one machine-readable JSON result on stdout.
  --help, -h                Show help without reading files.

Exit codes: doctor/check 0 clean/1 issues; sync/export/import/approve/refresh/review-report 0 ready/1 blocked; snapshot 0 valid/1 invalid catalogs.
All commands use exit 2 for usage/config/filesystem failures. init --apply creates a first catalog;
only import --apply updates translations in existing catalogs.
approve --apply writes only the reviews ledger. Import/snapshot never approve translations.
Apply/--out-file/--handoff commands wait for cleanup on SIGINT/SIGTERM, then exit 130/143 and report already written files.`;
export class CatalogUsageError extends Error {}

const commands = ['check', 'sync', 'snapshot', 'export', 'import', 'approve', 'refresh', 'review-report'] as const;
export type CatalogCommand = typeof commands[number];

/** Validate usage before config/catalog I/O, preserving the command error precedence. */
export function parseCatalogArguments(args: readonly string[]) {
  const { values: parsed, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
    config: { type: 'string' }, 'locales-dir': { type: 'string' }, 'base-locale': { type: 'string' },
    locales: { type: 'string' }, json: { type: 'boolean' }, diff: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    baseline: { type: 'string' }, reviews: { type: 'string' }, 'dry-run': { type: 'boolean' },
    file: { type: 'string', multiple: true }, 'batch-manifest': { type: 'string' }, 'batch-checkpoint': { type: 'string' },
    resume: { type: 'boolean' }, apply: { type: 'boolean' }, 'with-context': { type: 'boolean' }, 'out-file': { type: 'string' },
    'workfile-only': { type: 'boolean' },
    metadata: { type: 'string' }, reviewer: { type: 'string' }, 'reviewed-at': { type: 'string' },
    format: { type: 'string' }, 'xliff-checkpoint': { type: 'string' }, 'xliff-profile': { type: 'string' }, 'key-usage': { type: 'string' },
    'route-report': { type: 'string' }, route: { type: 'string', multiple: true },
    'select-work': { type: 'boolean' }, selection: { type: 'string' },
    handoff: { type: 'string' }, 'handoff-xliff-profile': { type: 'string' },
    'require-approved': { type: 'boolean' },
    'plan-id': { type: 'boolean' }, 'expect-plan': { type: 'string' },
  } });
  const { file: files = [], 'xliff-profile': xliffProfile, ...otherValues } = parsed;
  if (parsed.help) return { kind: 'help' as const, values: { json: parsed.json } };
  const command = positionals[0] as CatalogCommand | undefined;
  if (positionals.length !== 1 || !command || !commands.includes(command))
    throw new CatalogUsageError('Choose a command: saylo check, sync --dry-run, snapshot, export, import, approve, refresh, or review-report.');
  if (xliffProfile !== undefined && xliffProfile !== 'crowdin')
    throw new CatalogUsageError('The supported XLIFF profile is crowdin.');
  if (xliffProfile !== undefined && (parsed['xliff-checkpoint'] === undefined || command === 'export'))
    throw new CatalogUsageError('--xliff-profile crowdin requires reading one XLIFF workfile with --xliff-checkpoint.');
  const values = { ...otherValues, file: files.at(-1) };
  const handoff = values.handoff !== undefined;
  const handoffProfile = values['handoff-xliff-profile'];
  if (handoff && (command !== 'review-report' || !values.handoff?.trim() || values['select-work'] ||
      values['require-approved'] || values['out-file'] !== undefined))
    throw new CatalogUsageError('--handoff requires review-report and a new directory, separate from --select-work, --require-approved and --out-file.');
  if (handoffProfile !== undefined && (!handoff || values.format !== 'xliff' || handoffProfile !== 'crowdin'))
    throw new CatalogUsageError('--handoff-xliff-profile crowdin requires --handoff and --format xliff.');
  if (command === 'sync' && !values['dry-run']) throw new CatalogUsageError('sync requires --dry-run; applying changes is not supported.');
  if (values.diff && (command !== 'import' || !values['dry-run'] || values.apply))
    throw new CatalogUsageError('--diff is only supported with import --dry-run.');
  if (values['plan-id'] && (command !== 'import' || !values['dry-run'] || !values.json || values.apply))
    throw new CatalogUsageError('--plan-id requires import --dry-run --json.');
  if (values['expect-plan'] !== undefined && (command !== 'import' || !values.apply || values['dry-run'] ||
      !/^[a-f0-9]{64}$/.test(values['expect-plan'])))
    throw new CatalogUsageError('--expect-plan requires import --apply and a SHA-256 plan ID.');
  if (values['with-context'] && !['export', 'refresh'].includes(command) && !handoff)
    throw new CatalogUsageError('--with-context is only supported with export or refresh.');
  if (values['workfile-only'] && command !== 'refresh')
    throw new CatalogUsageError('--workfile-only is only supported with refresh.');
  if (values.format !== undefined && ((command !== 'export' && !handoff) || !['json', 'po', 'xliff'].includes(values.format)))
    throw new CatalogUsageError(handoff ? 'Handoff format must be json, po or xliff.' : '--format json|po|xliff is only supported with export.');
  if (command === 'export' && values.format === 'po' && values.json && values['out-file'] === undefined)
    throw new CatalogUsageError('PO stdout cannot also be JSON. Use --out-file for a JSON write report.');
  if (command === 'export' && values.format === 'xliff' && (!values.locales?.trim() || values.locales.includes(',')))
    throw new CatalogUsageError('XLIFF export requires exactly one target locale with --locales.');
  if (command === 'export' && values.format === 'xliff' && values.json && values['out-file'] === undefined)
    throw new CatalogUsageError('XLIFF stdout cannot also be JSON. Use --out-file for a JSON write report.');
  if (values['xliff-checkpoint'] !== undefined) {
    if (!values['xliff-checkpoint'].endsWith('.json')) throw new CatalogUsageError('--xliff-checkpoint must name a .json file.');
    if (command === 'export') {
      if (values.format !== 'xliff' || !values['out-file'])
        throw new CatalogUsageError('Exporting a separate XLIFF checkpoint requires --format xliff and --out-file.');
    } else if (!['import', 'approve', 'refresh', 'review-report'].includes(command) || files.length !== 1 ||
        !/\.(?:xlf|xliff)$/i.test(files[0]!))
      throw new CatalogUsageError('--xliff-checkpoint requires exactly one .xlf or .xliff --file on import, approve, refresh or review-report.');
  }
  if (values['key-usage'] !== undefined && command !== 'review-report')
    throw new CatalogUsageError('--key-usage is only supported with review-report.');
  if ((values['route-report'] !== undefined || values.route) &&
      (!values['select-work'] || !values['route-report']?.trim() || !values.route?.every(id => id.trim())))
    throw new CatalogUsageError('--route-report requires --select-work and at least one --route.');
  if (values['select-work'] && command !== 'review-report')
    throw new CatalogUsageError('--select-work is only supported with review-report.');
  if (values['require-approved'] && (command !== 'review-report' || !values.selection || values['select-work']))
    throw new CatalogUsageError('--require-approved requires review-report with --selection and cannot be combined with --select-work.');
  if (values.selection !== undefined && !['export', 'refresh', 'import'].includes(command) && !values['require-approved'])
    throw new CatalogUsageError('--selection is only supported with export, refresh, import or review-report --require-approved.');
  if (values.metadata !== undefined && !['export', 'refresh'].includes(command) && !handoff)
    throw new CatalogUsageError('--metadata is only supported with export or refresh.');
  if ((values.reviewer !== undefined || values['reviewed-at'] !== undefined) && command !== 'approve')
    throw new CatalogUsageError('Review attribution is only supported with approve.');
  if (values['reviewed-at'] !== undefined && values.reviewer === undefined) throw new CatalogUsageError('--reviewed-at requires --reviewer.');
  if (values['out-file'] !== undefined && !['export', 'snapshot', 'refresh'].includes(command) && !values['select-work'])
    throw new CatalogUsageError('--out-file is only supported with export, snapshot, refresh or review-report --select-work.');
  if (values['out-file'] !== undefined && (values.format === 'xliff' ? !/\.(?:xlf|xliff)$/i.test(values['out-file'])
    : !values['out-file'].endsWith(values.format === 'po' ? '.po' : '.json')))
    throw new CatalogUsageError('--out-file must name a new .json, .po or .xlf/.xliff file matching the output format.');
  const batchManifest = values['batch-manifest'];
  const batchCheckpoint = values['batch-checkpoint'];
  if (batchCheckpoint !== undefined && (!batchCheckpoint.trim() || command !== 'import' || batchManifest === undefined))
    throw new CatalogUsageError('--batch-checkpoint requires a file path and import --batch-manifest.');
  if (values.resume && batchCheckpoint === undefined)
    throw new CatalogUsageError('--resume requires --batch-checkpoint.');
  if (batchManifest !== undefined) {
    if (command !== 'import' || files.length > 0 || values['xliff-checkpoint'] !== undefined || !batchManifest.trim())
      throw new CatalogUsageError('--batch-manifest requires a file path and import without --file or --xliff-checkpoint.');
    if (values.apply && values['expect-plan'] === undefined)
      throw new CatalogUsageError('Applying a batch manifest requires --expect-plan from a dry-run preview.');
  }
  const usesWorkfile = ['import', 'approve'].includes(command);
  if (!['sync', 'import', 'approve'].includes(command) && values['dry-run']) throw new CatalogUsageError('--dry-run is only supported with sync, import or approve.');
  if (batchManifest !== undefined && !!values.apply === !!values['dry-run'])
    throw new CatalogUsageError('import --batch-manifest requires exactly one of --dry-run or --apply.');
  if (usesWorkfile && batchManifest === undefined && (!values.file || !!values.apply === !!values['dry-run']))
    throw new CatalogUsageError(`${command} requires --file and exactly one of --dry-run or --apply.`);
  if (command === 'import' && files.includes('')) throw new CatalogUsageError('Each --file must name a translation workfile.');
  if (command === 'refresh' && !values.file) throw new CatalogUsageError('refresh requires --file.');
  if (!usesWorkfile && values.apply) throw new CatalogUsageError('--apply is only supported with import or approve.');
  if (!usesWorkfile && !['refresh', 'review-report'].includes(command) && values.file !== undefined)
    throw new CatalogUsageError('--file is only supported with import, approve, refresh or review-report.');
  if (usesWorkfile && values.baseline) throw new CatalogUsageError(`${command} uses workfile checkpoints; --baseline is not supported.`);
  if (['import', 'snapshot'].includes(command) && values.reviews)
    throw new CatalogUsageError('--reviews is supported with check, sync, export, approve, refresh or review-report.');
  if (command === 'snapshot' && values.baseline) throw new CatalogUsageError('snapshot prints a new checkpoint; --baseline is a comparison input, not an output path.');
  return { kind: 'command', command, values, files, xliffProfile, handoffProfile,
    writesFiles: (usesWorkfile && values.apply === true) || values['out-file'] !== undefined || handoff } as const;
}
