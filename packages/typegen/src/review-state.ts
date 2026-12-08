import type { CatalogCheckReport } from './catalog-audit.js';
import type { TranslationRefreshConflict } from './catalog-refresh.js';
import type { createCatalogReviewReport } from './catalog-review-report.js';
import type { TranslationWorkEntry, TranslationWorkfile } from './catalog-workfile.js';
import type { WorkRelocation } from './message-registry.js';

type ReviewReport = ReturnType<typeof createCatalogReviewReport>;
type Change = ReviewReport['changes'][number];
type Target = Change['locales'][number];

export const reviewIdentity = (entry: { locale: unknown; namespace: unknown; id: unknown }) =>
  JSON.stringify([entry.locale, entry.namespace, entry.id]);

interface ReviewRow extends TranslationWorkEntry {
  readonly status: string;
  readonly editable: boolean;
  readonly sourceChange?: Change['sourceChange'];
  readonly approval?: Target['approval'];
  readonly usages?: Change['usages'];
  readonly conflict?: TranslationRefreshConflict;
  readonly workDraft?: string;
  readonly movedFrom?: string;
}

interface IndexedReviewRow {
  readonly row: ReviewRow;
  readonly searchText: string;
}

export function reviewConflictVersion(conflict: TranslationRefreshConflict, translation = conflict.current?.originalTranslation) {
  return JSON.stringify([conflict.code, conflict.previous, conflict.current?.sourceHash ?? null, translation ?? null]);
}

export function createReviewRows(work: TranslationWorkfile | undefined, diagnostics: CatalogCheckReport['diagnostics'],
  queue: ReviewReport | undefined, drafts: TranslationWorkfile | undefined, relocations: readonly WorkRelocation[] = []) {
  const statuses = new Map(diagnostics.filter(issue => issue.id !== undefined)
    .map(issue => [reviewIdentity({ ...issue, id: issue.id }), issue.code]));
  const draftEntries = new Map(drafts?.entries.filter(entry => entry.translation !== null && entry.translation !== entry.originalTranslation)
    .map(entry => [reviewIdentity(entry), entry.translation!]));
  const details = new Map<string, { change: Change; target: Target }>();
  for (const change of queue?.changes ?? []) {
    const split = change.key.indexOf(':');
    const namespace = change.key.slice(0, split), id = change.key.slice(split + 1);
    for (const target of change.locales) details.set(reviewIdentity({ locale: target.locale, namespace, id }), { change, target });
  }
  const rows = new Map<string, IndexedReviewRow>();
  const moves = new Map(relocations.map(move => [JSON.stringify([move.locale, move.to]), move.from]));
  function addRow(key: string, row: ReviewRow) {
    const movedFrom = moves.get(JSON.stringify([row.locale, row.namespace + ':' + row.id]));
    const searchText = `${row.locale} ${row.namespace}:${row.id} ${row.source} ${row.originalTranslation ?? ''} ${row.workDraft ?? ''} ${movedFrom ?? ''}`;
    rows.set(key, { row: movedFrom === undefined ? row : { ...row, movedFrom }, searchText: searchText.toLowerCase() });
  }
  for (const entry of work?.entries ?? []) {
    const key = reviewIdentity(entry);
    const detail = details.get(key);
    const workDraft = draftEntries.get(key);
    const conflict = detail?.target.conflicts[0];
    const status = entry.originalTranslation === null ? 'untranslated' : statuses.get(key) ?? 'approved';
    addRow(key, { ...entry, editable: true, status, ...(workDraft === undefined ? {} : { workDraft }),
      ...(conflict ? { conflict } : {}), ...(detail ? { sourceChange: detail.change.sourceChange, approval: detail.target.approval,
        usages: detail.change.usages } : {}) });
  }
  for (const [key, { change, target }] of details) {
    if (rows.has(key)) continue;
    const conflict = target.conflicts[0];
    if (!conflict && change.sourceChange !== 'removed') continue;
    const split = change.key.indexOf(':');
    const entry: TranslationWorkEntry = conflict?.current ?? { locale: target.locale, namespace: change.key.slice(0, split),
      id: change.key.slice(split + 1), reason: 'review', sourceHash: change.sourceHash ?? change.previousSourceHash ?? '',
      source: change.source ?? '', originalTranslation: target.translation, translation: null };
    addRow(key, { ...entry, editable: false, status: conflict?.code ?? 'SOURCE_REMOVED', ...(conflict ? { conflict } : {}), sourceChange: change.sourceChange,
      approval: target.approval, usages: change.usages });
  }
  return rows;
}

export function listReviewRows(rows: ReadonlyMap<string, IndexedReviewRow>,
  isResolved: (key: string, conflict: TranslationRefreshConflict) => boolean,
  diagnostics: CatalogCheckReport['diagnostics'], parameters: URLSearchParams, pageSize: number, queryLength: number) {
  const query = (parameters.get('q') ?? '').slice(0, queryLength).toLowerCase();
  const filter = parameters.get('filter');
  const requested = Number(parameters.get('page') ?? 1);
  const matches: ReviewRow[] = [];
  for (const [key, { row: entry, searchText }] of rows) {
    if (query && !searchText.includes(query)) continue;
    const conflict = entry.conflict;
    const unresolved = conflict !== undefined && !isResolved(key, conflict);
    if (filter === 'changed' && entry.sourceChange !== 'added' && entry.sourceChange !== 'changed' && entry.sourceChange !== 'removed') continue;
    if (filter === 'approval' && !['REVIEW_REQUIRED', 'SOURCE_CHANGED', 'TRANSLATION_CHANGED', 'SOURCE_ADDED'].includes(entry.status)) continue;
    if (filter === 'conflict' && !unresolved) continue;
    if (filter !== 'changed' && filter !== 'conflict' && !entry.editable) continue;
    if (conflict && !unresolved) {
      const { conflict: _resolved, workDraft: _older, ...entryWithoutConflict } = entry;
      matches.push(entryWithoutConflict);
    } else matches.push(entry);
  }
  const total = matches.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Number.isSafeInteger(requested) ? Math.max(1, Math.min(requested, pages)) : 1;
  return { rows: matches.slice((page - 1) * pageSize, page * pageSize), total, page, pages, diagnostics: diagnostics.slice(0, pageSize) };
}
