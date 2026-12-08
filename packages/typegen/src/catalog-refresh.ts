import { planCatalogSync } from './catalog-sync.js';
import type { CatalogSyncPlan } from './catalog-sync.js';
import { catalogPairKey, createCatalogWorkIndex } from './catalog-work-index.js';
import { renderTranslationWorkfile } from './catalog-workfile.js';
import type { CatalogCheckReport } from './catalog-audit.js';
import type { CatalogInspection } from './catalog-files.js';
import type { TranslationWorkEntry, TranslationWorkfile, TranslationWorkOptions } from './catalog-workfile.js';
import { createTranslationWorkContext } from './catalog-work-context.js';
import { workIdentity } from './catalog-work-selection.js';

export interface TranslationRefreshConflict {
  readonly code: 'UNKNOWN_TARGET' | 'SOURCE_REMOVED' | 'SOURCE_CONFLICT' | 'TRANSLATION_CONFLICT' | 'OUTSIDE_SELECTION';
  readonly previous: TranslationWorkEntry;
  /** A fresh checkpoint with no proposed translation, or null for a removed source/target. */
  readonly current: TranslationWorkEntry | null;
}
export interface TranslationRefreshReport {
  readonly format: 'saylo-translation-refresh/v1';
  readonly blocked: boolean;
  readonly workfile: TranslationWorkfile | null;
  readonly conflicts: readonly TranslationRefreshConflict[];
  readonly alreadyApplied: readonly TranslationWorkEntry[];
  readonly report: CatalogCheckReport;
}
const REMOVAL_DIAGNOSTICS = new Set(['UNKNOWN_MESSAGE', 'NAMESPACE_MISMATCH']);
type Keyed<T> = readonly [key: string, value: T];

function orderedValues<T>(items: Keyed<T>[]): T[] {
  items.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return items.map(([, value]) => value);
}

function checkpointConflict(previous: TranslationWorkEntry, current: TranslationWorkEntry): TranslationRefreshConflict['code'] | undefined {
  if (current.source !== previous.source || current.sourceHash !== previous.sourceHash) return 'SOURCE_CONFLICT';
  const translation = current.originalTranslation;
  if (translation !== previous.originalTranslation && (previous.translation === null || translation !== previous.translation))
    return 'TRANSLATION_CONFLICT';
}

/** Preserve drafts only across matching checkpoints; unresolved conflicts never enter the candidate. */
export function refreshTranslationWorkfile(input: CatalogInspection, report: CatalogCheckReport,
  previous: TranslationWorkfile, options: TranslationWorkOptions = {},
  index = createCatalogWorkIndex(input.files, report.baseLocale), reviewPlan?: CatalogSyncPlan): TranslationRefreshReport {
  const result = { format: 'saylo-translation-refresh/v1' as const, report };
  if (options.selection !== undefined) {
    const conflicts: Keyed<TranslationRefreshConflict>[] = [];
    for (const entry of previous.entries) {
      const key = workIdentity(entry);
      if (!options.selection.has(key)) conflicts.push([key, { code: 'OUTSIDE_SELECTION', previous: structuredClone(entry), current: null }]);
    }
    if (conflicts.length) return { ...result, blocked: true, workfile: null, conflicts: orderedValues(conflicts), alreadyApplied: [] };
  }
  // Removed source keys/namespaces commonly leave orphan translations. Retain their diagnostics
  // in the report, but let refresh describe the removal instead of blocking before draft comparison.
  const diagnostics = report.diagnostics.filter(issue =>
    !REMOVAL_DIAGNOSTICS.has(issue.code));
  const plan = diagnostics.length === report.diagnostics.length
    ? reviewPlan ?? planCatalogSync(input, report, index)
    : planCatalogSync(input, { ...report, diagnostics }, index);
  if (plan.blocked)
    return { ...result, blocked: true, workfile: null, conflicts: [], alreadyApplied: [] };
  const withMetadata = options.metadata !== undefined || previous.format === 'saylo-translation-work/v3' ||
    (previous.format === 'saylo-translation-work/v4' && previous.entries.some(entry => entry.context?.metadata !== undefined));
  const withContext = withMetadata || options.withContext === true || previous.format !== 'saylo-translation-work/v1';
  const fresh = renderTranslationWorkfile(plan, index, { ...options, withContext, withMetadata });
  const entries = new Map(fresh.entries.map(entry => [workIdentity(entry), entry]));
  const hashes = index.sourceHashes();
  const { bases, pairs } = index;
  const targets = new Set(report.locales.filter(locale => locale !== report.baseLocale));
  const conflicts: Keyed<TranslationRefreshConflict>[] = [], alreadyApplied: Keyed<TranslationWorkEntry>[] = [];
  for (const entry of previous.entries) {
    const key = workIdentity(entry);
    entries.delete(key); // A fresh export must not silently replace a conflicting draft.
    const targetExists = targets.has(entry.locale);
    const source = targetExists ? bases.get(entry.namespace)?.messages[entry.id] : undefined;
    if (!source) {
      conflicts.push([key, { code: targetExists ? 'SOURCE_REMOVED' : 'UNKNOWN_TARGET', previous: structuredClone(entry), current: null }]);
      continue;
    }
    const sourceHash = hashes[`${entry.namespace}:${entry.id}`]!;
    const translation = pairs.get(catalogPairKey(entry.locale, entry.namespace))?.messages[entry.id]?.source ?? null;
    const current: TranslationWorkEntry = {
      locale: entry.locale, namespace: entry.namespace, id: entry.id, reason: translation === null ? 'add' : 'review',
      source: source.source, sourceHash,
      originalTranslation: translation, translation: null,
      ...(withContext ? { context: createTranslationWorkContext(source, withMetadata
        ? options.metadata?.messages[`${entry.namespace}:${entry.id}`] ?? (options.metadata ? null : entry.context?.metadata ?? null) : undefined) } : {}),
    };
    const code = checkpointConflict(entry, current);
    if (code) { conflicts.push([key, { code, previous: structuredClone(entry), current }]); continue; }
    if (entry.translation !== null && entry.translation !== entry.originalTranslation && translation === entry.translation)
      alreadyApplied.push([key, structuredClone(entry)]);
    entries.set(key, { ...current, translation: entry.translation });
  }
  return { ...result, blocked: conflicts.length > 0, workfile: { ...fresh, entries: orderedValues([...entries]) },
    conflicts: orderedValues(conflicts), alreadyApplied: orderedValues(alreadyApplied) };
}
