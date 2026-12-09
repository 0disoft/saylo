import { isBlockingIssue, planCatalogSync } from './catalog-sync.js';
import { catalogPairKey, createCatalogWorkIndex } from './catalog-work-index.js';
import type { CatalogWorkIndex } from './catalog-work-index.js';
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

function contextOptions(previous: TranslationWorkfile, options: TranslationWorkOptions) {
  const withMetadata = options.metadata !== undefined || previous.format === 'saylo-translation-work/v3' ||
    (previous.format === 'saylo-translation-work/v4' && previous.entries.some(entry => entry.context?.metadata !== undefined));
  return { withMetadata, withContext: withMetadata || options.withContext === true || previous.format !== 'saylo-translation-work/v1' };
}

function* workCheckpoints(previous: TranslationWorkfile, report: CatalogCheckReport, index: CatalogWorkIndex,
  options: TranslationWorkOptions, { withContext, withMetadata } = contextOptions(previous, options)) {
  const hashes = index.sourceHashes();
  const { bases, pairs } = index;
  const targets = new Set(report.locales.filter(locale => locale !== report.baseLocale));
  for (const entry of previous.entries) {
    const key = workIdentity(entry);
    const targetExists = targets.has(entry.locale);
    const source = targetExists ? bases.get(entry.namespace)?.messages[entry.id] : undefined;
    if (!source) {
      const code = targetExists ? 'SOURCE_REMOVED' as const : 'UNKNOWN_TARGET' as const;
      yield { key, entry, current: null, conflict: { code, previous: structuredClone(entry), current: null } };
      continue;
    }
    const sourceHash = hashes[`${entry.namespace}:${entry.id}`]!;
    const translation = pairs.get(catalogPairKey(entry.locale, entry.namespace))?.messages[entry.id]?.source ?? null;
    const current: TranslationWorkEntry = {
      locale: entry.locale, namespace: entry.namespace, id: entry.id, reason: translation === null ? 'add' : 'review',
      source: source.source, sourceHash, originalTranslation: translation, translation: null,
      ...(withContext ? { context: createTranslationWorkContext(source, withMetadata
        ? options.metadata?.messages[`${entry.namespace}:${entry.id}`] ?? (options.metadata ? null : entry.context?.metadata ?? null) : undefined) } : {}),
    };
    const code = checkpointConflict(entry, current);
    yield { key, entry, current, conflict: code ? { code, previous: structuredClone(entry), current } : undefined };
  }
}

/** Review reports need the old drafts' conflicts but no replacement workfile. */
export function reviewWorkConflicts(report: CatalogCheckReport, previous: TranslationWorkfile, index: CatalogWorkIndex) {
  const blocked = report.diagnostics.some(issue => issue.severity === 'error' &&
    !REMOVAL_DIAGNOSTICS.has(issue.code) && isBlockingIssue(issue.code));
  const conflicts: Keyed<TranslationRefreshConflict>[] = [];
  if (!blocked) for (const { key, conflict } of workCheckpoints(previous, report, index, {}))
    if (conflict) conflicts.push([key, conflict]);
  return { blocked: blocked || conflicts.length > 0, conflicts: orderedValues(conflicts) };
}

/** Preserve drafts only across matching checkpoints; unresolved conflicts never enter the candidate. */
export function refreshTranslationWorkfile(input: CatalogInspection, report: CatalogCheckReport,
  previous: TranslationWorkfile, options: TranslationWorkOptions = {},
  index = createCatalogWorkIndex(input.files, report.baseLocale)): TranslationRefreshReport {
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
  const plan = planCatalogSync(input, diagnostics.length === report.diagnostics.length ? report : { ...report, diagnostics }, index);
  if (plan.blocked)
    return { ...result, blocked: true, workfile: null, conflicts: [], alreadyApplied: [] };
  const context = contextOptions(previous, options);
  const fresh = renderTranslationWorkfile(plan, index, { ...options, ...context });
  const entries = new Map(fresh.entries.map(entry => [workIdentity(entry), entry]));
  const conflicts: Keyed<TranslationRefreshConflict>[] = [], alreadyApplied: Keyed<TranslationWorkEntry>[] = [];
  for (const { key, entry, current, conflict } of workCheckpoints(previous, report, index, options, context)) {
    entries.delete(key); // A fresh export must not silently replace a conflicting draft.
    if (conflict) { conflicts.push([key, conflict]); continue; }
    if (!current) continue;
    if (entry.translation !== null && entry.translation !== entry.originalTranslation && current.originalTranslation === entry.translation)
      alreadyApplied.push([key, structuredClone(entry)]);
    entries.set(key, { ...current, translation: entry.translation });
  }
  return { ...result, blocked: conflicts.length > 0, workfile: { ...fresh, entries: orderedValues([...entries]) },
    conflicts: orderedValues(conflicts), alreadyApplied: orderedValues(alreadyApplied) };
}
