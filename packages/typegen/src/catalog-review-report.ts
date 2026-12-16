import { readFile } from 'node:fs/promises';
import type { CatalogReviewBaseline } from './catalog-review.js';
import { approvalIdentity, checkSelectedApprovals, reviewApprovalStatus } from './catalog-approvals.js';
import type { ReviewApprovals } from './catalog-approvals.js';
import { planCatalogSync } from './catalog-sync.js';
import type { CatalogSyncChange, CatalogSyncPlan } from './catalog-sync.js';
import { reviewWorkConflicts } from './catalog-refresh.js';
import type { TranslationRefreshConflict } from './catalog-refresh.js';
import type { TranslationWorkfile } from './catalog-workfile.js';
import type { CatalogInspection } from './catalog-files.js';
import type { CatalogCheckReport, CatalogIssue } from './catalog-audit.js';
import { createTranslationSelection } from './catalog-work-selection.js';
import type { TranslationWorkIdentity } from './catalog-work-selection.js';
import { catalogPairKey, createCatalogWorkIndex } from './catalog-work-index.js';

interface UsageLocation { readonly file: string; readonly line?: number; readonly column?: number }
interface Usage { readonly key: string; readonly kind: 'call' | 'literal' | 'template'; readonly location: UsageLocation }
interface UsageIssue { readonly key?: string; readonly code: string; readonly message: string; readonly blocking: boolean; readonly location?: UsageLocation }
interface UsageEvidence { readonly blocked: boolean; readonly usages: readonly Usage[]; readonly diagnostics: readonly UsageIssue[] }

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const keyText = (value: unknown): value is string => typeof value === 'string' && /^[^:]+:[^:]+$/.test(value);
const invalidUsage = () => new TypeError('Expected a valid saylo-key-usage/v1 report with the project base locale.');
function location(value: unknown): UsageLocation {
  if (!object(value) || typeof value.file !== 'string' || !value.file || /[\x00-\x1f]/.test(value.file) ||
      (value.line !== undefined && !positive(value.line)) ||
      (value.column !== undefined && (!positive(value.column) || value.line === undefined))) throw invalidUsage();
  return { file: value.file, ...(value.line === undefined ? {} : { line: value.line }),
    ...(value.column === undefined ? {} : { column: value.column }) };
}

/** Typegen consumes the versioned Vite report as data and does not load Vite. */
export async function readReviewUsage(file: string, baseLocale: string): Promise<UsageEvidence> {
  const value: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!object(value) || value.format !== 'saylo-key-usage/v1' || value.baseLocale !== baseLocale || typeof value.blocked !== 'boolean' ||
      !Array.isArray(value.usages) || !Array.isArray(value.diagnostics)) throw invalidUsage();
  const usages = value.usages.map((entry: unknown): Usage => {
    if (!object(entry) || !keyText(entry.key) || (entry.kind !== 'call' && entry.kind !== 'literal' && entry.kind !== 'template')) throw invalidUsage();
    return { key: entry.key, kind: entry.kind, location: location(entry) };
  });
  const diagnostics = value.diagnostics.map((entry: unknown): UsageIssue => {
    if (!object(entry) || typeof entry.code !== 'string' || typeof entry.message !== 'string' ||
        typeof entry.blocking !== 'boolean' || (entry.key !== undefined && typeof entry.key !== 'string')) throw invalidUsage();
    return { code: entry.code, message: entry.message, blocking: entry.blocking,
      ...(entry.key === undefined ? {} : { key: entry.key }), ...(entry.location === undefined ? {} : { location: location(entry.location) }) };
  });
  return { blocked: value.blocked || diagnostics.some(diagnostic => diagnostic.blocking), usages, diagnostics };
}

type SourceChange = 'added' | 'changed' | 'removed' | 'unchanged' | 'untracked' | 'unavailable';
interface ReviewTarget {
  tasks: { action: CatalogSyncChange['action']; reason: string; sourceName: string }[];
  conflicts: TranslationRefreshConflict[];
  diagnostics: CatalogIssue[];
}
interface ReviewRow { sourceChange: SourceChange; targets: Map<string, ReviewTarget> }
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const splitKey = (key: string) => { const at = key.indexOf(':'); return [key.slice(0, at), key.slice(at + 1)] as const; };

function classifySource(previous: string | undefined, current: string | undefined, unavailable: boolean): SourceChange {
  if (unavailable) return 'unavailable';
  if (previous === undefined) return current === undefined ? 'untracked' : 'added';
  if (current === undefined) return 'removed';
  return previous === current ? 'unchanged' : 'changed';
}

export function createCatalogReviewReport(input: CatalogInspection, checked: CatalogCheckReport, baseline: CatalogReviewBaseline | undefined, options: {
  approvals?: ReviewApprovals; work?: TranslationWorkfile; usage?: UsageEvidence; approvalSelection?: readonly TranslationWorkIdentity[];
  syncPlan?: CatalogSyncPlan;
} = {}, index = createCatalogWorkIndex(input.files, checked.baseLocale)) {
  const { approvals, work, usage, approvalSelection } = options;
  const { baseLocale } = checked;
  const current = index.sourceHashes();
  const previous = baseline?.messages ?? current;
  const targets = checked.locales.filter(locale => locale !== baseLocale);
  const plan = options.syncPlan ?? planCatalogSync(input, checked, index);
  const refresh = work ? reviewWorkConflicts(checked, work, index) : undefined;
  const { bases, pairs } = index;
  const unavailable = new Set(input.invalidCatalogs.map(file => catalogPairKey(file.locale, file.namespace)));
  const ledger = new Map(approvals?.entries.map(entry => [approvalIdentity(entry), entry]));
  const rows = new Map<string, ReviewRow>();
  const row = (key: string) => {
    let value = rows.get(key);
    if (!value) {
      const [namespace] = splitKey(key);
      const sourceChange = classifySource(previous[key], current[key], unavailable.has(catalogPairKey(baseLocale, namespace)));
      value = { sourceChange, targets: new Map() };
      rows.set(key, value);
    }
    return value;
  };
  const target = (key: string, locale: string) => {
    const result = row(key);
    let value = result.targets.get(locale);
    if (!value) { value = { tasks: [], conflicts: [], diagnostics: [] }; result.targets.set(locale, value); }
    return value;
  };

  if (baseline) for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    if (previous[key] === current[key]) continue;
    for (const locale of targets) target(key, locale);
    row(key);
  }
  for (const { namespace, id, locale, action, reason, sourceName } of plan.changes)
    target(`${namespace}:${id}`, locale).tasks.push({ action, reason, sourceName });
  for (const issue of checked.diagnostics) {
    if (issue.locale !== baseLocale && issue.id !== undefined) target(`${issue.namespace}:${issue.id}`, issue.locale).diagnostics.push(issue);
  }
  for (const conflict of refresh?.conflicts ?? []) {
    const { namespace, id, locale } = conflict.previous;
    target(`${namespace}:${id}`, locale).conflicts.push(conflict);
  }

  const locationsByKey = new Map<string, Usage[]>();
  for (const found of usage?.usages ?? []) {
    let values = locationsByKey.get(found.key);
    if (!values) { values = []; locationsByKey.set(found.key, values); }
    values.push(found);
  }
  const changes = [...rows].sort(([a], [b]) => compare(a, b)).map(([key, value]) => {
    const [namespace, id] = splitKey(key);
    const base = bases.get(namespace);
    const hash = current[key];
    const locales = [...value.targets].sort(([a], [b]) => compare(a, b)).map(([locale, entry]) => {
      const pairId = catalogPairKey(locale, namespace);
      const message = pairs.get(pairId)?.messages[id];
      const approved = ledger.get(approvalIdentity({ locale, namespace, id }));
      const approval = !approvals ? 'not-tracked' : unavailable.has(pairId) || value.sourceChange === 'unavailable' ? 'unavailable'
        : !hash ? approved ? 'obsolete' : 'not-applicable' : !message ? approved ? 'stale-translation' : 'not-applicable'
        : reviewApprovalStatus(approved, hash, message);
      return { locale, approval, translation: message?.source ?? null, ...entry };
    });
    return { key, sourceChange: value.sourceChange, previousSourceHash: previous[key] ?? null, sourceHash: hash ?? null,
      source: base?.messages[id]?.source ?? null, ...(base?.messages[id] ? { sourceName: base.sourceName, position: base.messages[id]!.position } : {}),
      locales, usages: locationsByKey.get(key) ?? [] };
  });
  const summary = { added: 0, changed: 0, removed: 0, unchanged: 0, untracked: 0, unavailable: 0, conflicts: refresh?.conflicts.length ?? 0 };
  for (const entry of changes) summary[entry.sourceChange]++;
  const gate = approvalSelection === undefined ? undefined : checkSelectedApprovals(input, checked, approvalSelection, approvals, index);
  const approvalGate = gate && { passed: gate.passed, entries: gate.entries.map(entry => {
    if (entry.status !== 'missing-translation') return entry;
    const task = rows.get(`${entry.namespace}:${entry.id}`)?.targets.get(entry.locale)?.tasks.find(task => task.action === 'add');
    return task ? { ...entry, reason: task.reason } : entry;
  }) };
  return { format: 'saylo-review-report/v1' as const, baseLocale, locales: targets, reviewTracking: checked.reviewTracking,
    blocked: plan.blocked || refresh?.blocked === true || approvalGate?.passed === false, summary, changes,
    diagnostics: checked.diagnostics.filter(issue => issue.id === undefined || issue.locale === baseLocale),
    keyUsage: { status: usage ? usage.blocked ? 'partial' as const : 'reported' as const : 'not-provided' as const,
      diagnostics: usage?.diagnostics ?? [] }, ...(approvalGate === undefined ? {} : { approvalGate }) };
}

export function printCatalogReviewReport(report: ReturnType<typeof createCatalogReviewReport>) {
  const lines: string[] = [];
  for (const change of report.changes) {
    lines.push(`${change.sourceChange} ${change.key}`);
    for (const target of change.locales) {
      const reasons = new Set([...target.tasks.map(task => task.reason), ...target.diagnostics.map(issue => issue.code),
        ...target.conflicts.map(conflict => conflict.code)]);
      lines.push(`  ${target.locale} ${target.approval}${reasons.size ? ` (${[...reasons].join(', ')})` : ''}`);
    }
    for (const { kind, location: where } of change.usages)
      lines.push(`  ${kind} ${where.file}${where.line === undefined ? '' : `:${where.line}${where.column === undefined ? '' : `:${where.column}`}`}`);
  }
  for (const issue of report.diagnostics) lines.push(`${issue.severity} ${issue.code} ${issue.sourceName}: ${issue.message}`);
  for (const issue of report.keyUsage.diagnostics) lines.push(`usage ${issue.code}${issue.key ? ` ${issue.key}` : ''}: ${issue.message}`);
  if (report.approvalGate) {
    for (const entry of report.approvalGate.entries) {
      if (entry.status !== 'approved') lines.push(`approval ${entry.locale} ${entry.namespace}:${entry.id} ${entry.status}`);
    }
    lines.push(`[saylo:approval-gate] ${report.approvalGate.passed ? 'passed' : 'blocked'}; ${report.approvalGate.entries.length} selected item(s).`);
  }
  lines.push(`[saylo:review-report] ${report.changes.length} key(s), ${report.summary.conflicts} conflict(s), key usage ${report.keyUsage.status}, blocked=${report.blocked}.`);
  return lines.join('\n');
}

export async function readRouteReviewKeys(file: string, ids: readonly string[], baseLocale: string,
  inspection?:CatalogInspection, registry?:import('./message-registry.js').MessageRegistry) {
  const data: unknown = JSON.parse(await readFile(file, 'utf8'));
  if(inspection && object(data) && data.format==='saylo-route-scope-evidence/v2')
    return (await import('./route-review.js')).managedRouteKeys(data,ids,baseLocale,inspection,registry);
  if (!object(data) || data.format !== 'saylo-route-catalog-recommendations/v1' ||
    data.baseLocale !== baseLocale || !Array.isArray(data.routes)) throw new TypeError('Expected matching route recommendations.');
  const keys = new Set<string>();
  for (const id of new Set(ids)) {
    const matches: unknown[] = data.routes.filter(row => object(row) && row.routeId === id);
    const row = matches[0];
    if (matches.length !== 1 || !object(row) || row.status !== 'ready' || !Array.isArray(row.evidence) ||
        !Array.isArray(row.diagnostics) || row.diagnostics.length) throw new Error('Unknown or unresolved route: ' + id);
    for (const group of row.evidence) {
      if (!object(group) || typeof group.namespace !== 'string' || !group.namespace || group.namespace.includes(':') ||
          !Array.isArray(group.usages) || !group.usages.length) throw new Error('Invalid route evidence.');
      for (const use of group.usages) {
        if (!object(use) || typeof use.key !== 'string' || !use.key.startsWith(group.namespace + ':') ||
            use.key.length <= group.namespace.length + 1) throw new Error('Invalid route usage.');
        keys.add(use.key);
      }
    }
  }
  return keys;
}

export function selectReviewWork(report: ReturnType<typeof createCatalogReviewReport>, keys?: ReadonlySet<string>) {
  const targets = new Set(report.locales);
  const entries = report.changes.flatMap(change => {
    if (keys && !keys.has(change.key)) return [];
    const [namespace, id] = splitKey(change.key);
    return change.locales.filter(target => targets.has(target.locale) && target.tasks.some(task => task.action !== 'retain'))
      .map(({ locale }) => ({ locale, namespace, id }));
  });
  return createTranslationSelection(report.baseLocale, entries);
}
