import { createHash } from 'node:crypto';
import { catalogArtifactSource, writeCatalogOutputDirectory } from './catalog-output.js';
import type { CatalogArtifact, CatalogOutputOptions } from './catalog-output.js';
import { selectReviewWork } from './catalog-review-report.js';
import type { createCatalogReviewReport } from './catalog-review-report.js';
import { encodeManagedBaseline } from './catalog-review.js';
import type { CatalogReviewBaseline } from './catalog-review.js';
import type { CatalogSyncPlan } from './catalog-sync.js';
import type { CatalogWorkIndex } from './catalog-work-index.js';
import { translationBatchFormat } from './catalog-work-batch.js';
import { encodeManagedSelection, workIdentity } from './catalog-work-selection.js';
import { renderTranslationWorkfile } from './catalog-workfile.js';
import type { TranslationWorkEntry, TranslationWorkOptions } from './catalog-workfile.js';
import { serializeTranslationPo } from './catalog-po.js';
import { serializeTranslationXliffExchange } from './catalog-xliff.js';
import type { XliffProfile } from './catalog-xliff.js';
import { managedWorkfile } from './message-registry.js';
import type { MessageRegistry } from './message-registry.js';

interface HandoffOptions {
  readonly format: CatalogArtifact['format'];
  readonly profile?: XliffProfile;
  readonly registry?: MessageRegistry;
  readonly baseline: CatalogReviewBaseline;
  readonly work: TranslationWorkOptions;
  readonly output: CatalogOutputOptions;
}

export async function writeTranslationHandoff(directory: string, review: ReturnType<typeof createCatalogReviewReport>,
  plan: CatalogSyncPlan, index: CatalogWorkIndex, options: HandoffOptions) {
  if (review.blocked) throw new Error('A blocked review cannot be exported as a translation handoff.');
  const format = 'saylo-translation-handoff-result/v1';
  const selected = selectReviewWork(review);
  if (selected.entries.length === 0) return { format, outcome: 'no-work', writtenFiles: [] };

  const { registry, format: exchangeFormat, profile } = options;
  const baseline = { filename: 'baseline.json', format: 'json',
    value: registry ? encodeManagedBaseline(options.baseline, registry) : options.baseline } as const;
  const selection = { filename: 'selection.json', format: 'json',
    value: registry ? encodeManagedSelection(review.baseLocale, selected.entries, registry) : selected } as const;
  const work = renderTranslationWorkfile(plan, index, { ...options.work,
    selection: new Set(selected.entries.map(workIdentity)) });
  const byLocale = new Map<string, TranslationWorkEntry[]>();
  for (const entry of work.entries) {
    let entries = byLocale.get(entry.locale);
    if (!entries) { entries = []; byLocale.set(entry.locale, entries); }
    entries.push(entry);
  }
  const artifacts: CatalogArtifact[] = [baseline, selection];
  const tasks = [...byLocale.keys()].sort().map(locale => {
    const entries = byLocale.get(locale)!;
    const workfile = registry ? managedWorkfile({ ...work, entries }, registry) : { ...work, entries };
    const file = `work-${locale}.${exchangeFormat === 'xliff' ? 'xlf' : exchangeFormat}`;
    if (exchangeFormat === 'xliff') {
      const { source, checkpoint } = serializeTranslationXliffExchange(workfile, locale);
      const xliffCheckpoint = `work-${locale}.checkpoint.json`;
      artifacts.push({ filename: file, format: 'xliff', value: source },
        { filename: xliffCheckpoint, format: 'json', value: checkpoint });
      return { locale, count: entries.length, input: { file, xliffCheckpoint, ...(profile && { xliffProfile: profile }) } };
    }
    artifacts.push({ filename: file, format: exchangeFormat,
      value: exchangeFormat === 'po' ? serializeTranslationPo(workfile) : workfile });
    return { locale, count: entries.length, input: { file } };
  });
  const batch = { filename: 'batch.json', format: 'json',
    value: { format: translationBatchFormat, files: tasks.map(task => task.input) } } as const;
  const receipt = { format: 'saylo-translation-handoff/v1', baseLocale: review.baseLocale, exchangeFormat,
    baseline: baseline.filename, selection: selection.filename, batchManifest: batch.filename,
    tasks: tasks.map(({ locale, count, input }) => ({ locale, count, ...input })),
    files: [...artifacts, batch].map(artifact => ({
      file: artifact.filename, sha256: createHash('sha256').update(catalogArtifactSource(artifact)).digest('hex'),
    })) };
  // Publish the import entry point last, after all of its dependencies exist.
  const writtenFiles = await writeCatalogOutputDirectory(directory, [...artifacts,
    { filename: 'handoff.json', format: 'json', value: receipt }, batch], options.output);
  return { format, outcome: 'ready', receipt: 'handoff.json', batchManifest: batch.filename, writtenFiles };
}
