import { inspectProject } from './catalog-audit.js';
import { prepareTranslationImportInputs } from './catalog-import-inputs.js';
import { planCliImport } from './catalog-import-batch.js';
import { translationImportPlanId } from './catalog-import.js';
import { createTranslationSelection, encodeManagedSelection, workIdentity } from './catalog-work-selection.js';
import type { TranslationWorkIdentity } from './catalog-work-selection.js';
import type { TranslationBatchManifest } from './catalog-work-batch.js';
import { readExchangeCheckpoint, type inspectCrowdinXliffReturn } from './catalog-xliff.js';
import { loadProjectConfig, resolveProjectConfig } from './config.js';
import { catalogMessageKeys, readMessageRegistry, resolveManagedWorkfile } from './message-registry.js';

type CrowdinPairReport = ReturnType<typeof inspectCrowdinXliffReturn>;
interface CrowdinBatchReport {
  readonly outcome: 'compatible' | 'blocked' | 'error';
  readonly files: readonly { readonly status: string; readonly report?: CrowdinPairReport }[];
}

type Preview = {
  snapshot: ReadonlyMap<string, Uint8Array>;
  config: string | undefined;
  locales: string | undefined;
  routes: { file: string; ids: string[] } | undefined;
  emit: boolean | undefined;
} & ({ manifest: TranslationBatchManifest; checks: CrowdinBatchReport }
  | { file: string; checkpoint: string; checks: CrowdinPairReport });

async function preview(input: Preview) {
  const project = loadProjectConfig(input.config ?? 'saylo.config.json');
  const config = input.locales === undefined ? project : resolveProjectConfig({ ...project, checkLocales: input.locales.split(',') });
  const { baseLocale } = config;
  const { inspection, report } = await inspectProject(config);
  const keys = catalogMessageKeys(inspection, baseLocale);
  const registry = config.messageRegistry === undefined ? undefined : await readMessageRegistry(config.messageRegistry, keys);
  const current = new Set(keys);
  const targets = new Set(report.locales);
  const review = new Map<string, TranslationWorkIdentity>();
  const unresolved = new Map<string, TranslationWorkIdentity>();
  function select({ locale, namespace, id }: TranslationWorkIdentity) {
    const identity = { locale, namespace, id };
    const selected = targets.has(locale) && current.has(namespace + ':' + id) ? review : unresolved;
    selected.set(workIdentity(identity), identity);
  }

  const inputs = input.checks.outcome === 'compatible' ? await prepareTranslationImportInputs({
    mode: 'cli', baseLocale, registry, snapshot: input.snapshot,
    ...('manifest' in input ? { manifest: input.manifest, files: [] }
      : { files: [input.file], xliffCheckpoint: input.checkpoint, xliffProfile: 'crowdin' }),
  }) : undefined;

  // Even when import is blocked, a verified checkpoint can identify missing or altered units.
  function collect(pair: CrowdinPairReport, checkpoint: string, index: number) {
    if (!pair.units.length) return;
    let work = inputs?.workfiles[index]?.work;
    if (!work) {
      const source = new TextDecoder('utf-8', { fatal: true }).decode(input.snapshot.get(checkpoint)!);
      const original = readExchangeCheckpoint(source, baseLocale, pair.locale);
      work = resolveManagedWorkfile(original.work, registry).work;
    }
    const disputed = new Set(pair.diagnostics.map(issue => issue.unitId));
    for (const [position, unit] of pair.units.entries()) {
      if (unit.outcome !== 'completed' || disputed.has(unit.unitId)) select(work.entries[position]!);
    }
  }
  if ('manifest' in input) {
    for (const [index, row] of input.checks.files.entries()) {
      if (row.report) collect(row.report, input.manifest.inputs[index]!.xliffCheckpoint!, index);
    }
  } else collect(input.checks, input.checkpoint, 0);

  let importPreview = null;
  if (inputs) {
    const plan = planCliImport(inspection, report, config, inputs, undefined, select);
    importPreview = { ...plan.report, changeCount: plan.report.changes.length,
      planId: translationImportPlanId(plan), relocations: inputs.relocations };
  }
  const allowed = input.routes && await (await import('./catalog-review-report.js'))
    .readRouteReviewKeys(input.routes.file, input.routes.ids, baseLocale, inspection, registry);
  const entries = [...review.values()].filter(row => !allowed || allowed.has(row.namespace + ':' + row.id));
  const selection = registry ? encodeManagedSelection(baseLocale, entries, registry) : createTranslationSelection(baseLocale, entries);
  return { importPreview, selection, unresolved: [...unresolved.values()] };
}

export async function previewCrowdinImport(input: Preview) {
  const header = { format: 'saylo-crowdin-preview/v1', checks: input.checks };
  try {
    const result = await preview(input);
    const outcome = input.checks.outcome === 'error' ? 'error' : result.importPreview && !result.importPreview.blocked ? 'ready' : 'blocked';
    const report = JSON.stringify({ ...header, outcome, ...result });
    if (input.emit) {
      if (outcome !== 'error') console.log(JSON.stringify(result.selection, null, 2));
      if (outcome !== 'ready' || result.unresolved.length) console.error(report);
    } else console.log(report);
    process.exitCode = outcome === 'error' ? 2 : outcome === 'blocked' ? 1 : 0;
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    const report = JSON.stringify({ ...header, outcome: 'error', importPreview: null, error });
    if (input.emit) console.error(report);
    else console.log(report);
    process.exitCode = 2;
  }
}
