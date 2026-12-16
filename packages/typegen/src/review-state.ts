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

function indexedRow(row: ReviewRow): IndexedReviewRow {
  const searchText = `${row.locale} ${row.namespace}:${row.id} ${row.source} ${row.originalTranslation ?? ''} ${row.workDraft ?? ''} ${row.movedFrom ?? ''}`;
  return { row, searchText: searchText.toLowerCase() };
}

export type ReviewRowCache = WeakMap<TranslationWorkEntry, { readonly key: string; readonly item: IndexedReviewRow }>;

export function reviewConflictVersion(conflict: TranslationRefreshConflict, translation = conflict.current?.originalTranslation) {
  return JSON.stringify([conflict.code, conflict.previous, conflict.current?.sourceHash ?? null, translation ?? null]);
}

const approvalStatuses = new Set(['REVIEW_REQUIRED', 'SOURCE_CHANGED', 'TRANSLATION_CHANGED', 'SOURCE_ADDED']);
const changes = new Set(['added', 'changed', 'removed']);

function addToIndex(index: Map<string, IndexedReviewRow[]>, key: string, item: IndexedReviewRow) {
  const group = index.get(key);
  if (group) group.push(item);
  else index.set(key, [item]);
}

export function createReviewRows(work: TranslationWorkfile | undefined, diagnostics: CatalogCheckReport['diagnostics'],
  queue: ReviewReport | undefined, drafts: TranslationWorkfile | undefined, relocations: readonly WorkRelocation[] = [],
  cache?: ReviewRowCache) {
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
    rows.set(key, indexedRow(movedFrom === undefined ? row : { ...row, movedFrom }));
  }
  for (const entry of work?.entries ?? []) {
    const cached = cache?.get(entry);
    const key = cached?.key ?? reviewIdentity(entry);
    const detail = details.get(key);
    const workDraft = draftEntries.get(key);
    const conflict = detail?.target.conflicts[0];
    const status = entry.originalTranslation === null ? 'untranslated' : statuses.get(key) ?? 'approved';
    const cacheable = cache && !detail && workDraft === undefined && moves.size === 0;
    if (cacheable && cached?.item.row.status === status) {
      rows.set(key, cached.item);
      continue;
    }
    addRow(key, { ...entry, editable: true, status, ...(workDraft === undefined ? {} : { workDraft }),
      ...(conflict ? { conflict } : {}), ...(detail ? { sourceChange: detail.change.sourceChange, approval: detail.target.approval,
        usages: detail.change.usages } : {}) });
    if (cacheable) cache.set(entry, { key, item: rows.get(key)! });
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

/** Build once per visible revision. Bucket order is the original review row order. */
export function indexReviewRows(rows: ReadonlyMap<string, IndexedReviewRow>,
  isResolved: (key: string, conflict: TranslationRefreshConflict) => boolean,impact?:ReadonlyMap<string,{route:string;reason:string}[]>) {
  const locales = new Map<string, IndexedReviewRow[]>(), namespaces = new Map<string, IndexedReviewRow[]>();
  const all: IndexedReviewRow[] = [], changed: IndexedReviewRow[] = [], approval: IndexedReviewRow[] = [], conflict: IndexedReviewRow[] = [];
  for (const [key, source] of rows) {
    let item = source;
    const row = source.row;
    if (row.conflict && isResolved(key, row.conflict)) {
      const { conflict: _resolved, workDraft: _older, ...display } = row;
      item = indexedRow(display);
    }
    if (row.editable) {
      all.push(item);
      if (approvalStatuses.has(row.status)) approval.push(item);
    }
    if (row.sourceChange && changes.has(row.sourceChange)) changed.push(item);
    if (item.row.conflict) conflict.push(item);
    addToIndex(locales, row.locale, item);
    addToIndex(namespaces, row.namespace, item);
  }
  return { impact,locales, namespaces, all, changed, approval, conflict,
    facets: { ...(impact?{routes:[...new Set([...impact.values()].flat().map(r=>r.route))].sort(),
      reasons:[...new Set([...impact.values()].flat().map(r=>r.reason))].sort()}:{}),locales: [...locales.keys()].sort(), namespaces: [...namespaces.keys()].sort() } };
}

export function listReviewRows(view: ReturnType<typeof indexReviewRows>,
  diagnostics: CatalogCheckReport['diagnostics'], parameters: URLSearchParams, pageSize: number, queryLength: number) {
  const query = (parameters.get('q') ?? '').slice(0, queryLength).toLowerCase();
  const filter = parameters.get('filter');
  const route=parameters.get('route'),reason=parameters.get('reason');
  const locale = parameters.get('locale'), namespace = parameters.get('namespace');
  const requested = Number(parameters.get('page') ?? 1);
  let desired = Number.isSafeInteger(requested) ? Math.max(1, requested) : 1;
  const queue = filter === 'changed' ? view.changed : filter === 'conflict' ? view.conflict
    : filter === 'approval' ? view.approval : view.all;
  const localeRows = locale ? view.locales.get(locale) ?? [] : queue;
  const namespaceRows = namespace ? view.namespaces.get(namespace) ?? [] : queue;
  const candidates = [queue, localeRows, namespaceRows].reduce((smallest, group) => group.length < smallest.length ? group : smallest);
  const inQueue = (row: ReviewRow) => filter === 'changed' ? row.sourceChange !== undefined && changes.has(row.sourceChange)
    : filter === 'conflict' ? row.conflict !== undefined
    : row.editable && (filter !== 'approval' || approvalStatuses.has(row.status));
  const matches = ({ row, searchText }: IndexedReviewRow) => (candidates === queue || inQueue(row)) &&
    ((!route&&!reason)||!!view.impact?.get(JSON.stringify([row.locale,row.namespace+':'+row.id]))?.some(
      item=>(!route||item.route===route)&&(!reason||item.reason===reason))) &&
    (!locale || row.locale === locale) && (!namespace || row.namespace === namespace) && (!query || searchText.includes(query));
  const locate = parameters.get('locate');
  if (locate && locale && namespace) {
    let position = 0;
    for (const item of candidates) {
      if (!matches(item)) continue;
      if (item.row.namespace + ':' + item.row.id === locate) {
        desired = Math.floor(position / pageSize) + 1;
        break;
      }
      position++;
    }
  }
  const sliceQueue = !route && !reason && !locale && !namespace && !query;
  let total = sliceQueue ? queue.length : 0;
  let rows: ReviewRow[] = [];
  const start = (desired - 1) * pageSize;
  if (!sliceQueue) for (const item of candidates) {
    if (!matches(item)) continue;
    if (total >= start && rows.length < pageSize) rows.push(item.row);
    total++;
  }
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(desired, pages);
  if (sliceQueue) rows = queue.slice((page - 1) * pageSize, page * pageSize).map(item => item.row);
  else if (desired > page && total > 0) {
    // Only an out-of-range request needs a second pass. Start from the last match.
    const tailSize = total - (page - 1) * pageSize;
    for (let index = candidates.length - 1; index >= 0 && rows.length < tailSize; index--) {
      const item = candidates[index]!;
      if (matches(item)) rows.push(item.row);
    }
    rows.reverse();
  }
  return { rows, total, page, pages, diagnostics: diagnostics.slice(0, pageSize) };
}
