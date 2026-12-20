import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { ParsedCatalog, ParsedMessage } from '@0disoft/saylo-core';
import { readManagedApprovals } from './managed-approvals.js';
import type { ApprovalManagement } from './managed-approvals.js';
import type { MessageRegistry } from './message-registry.js';
import { catalogPairKey, createCatalogWorkIndex } from './catalog-work-index.js';
import { reportIssues } from './catalog-audit.js';
import type { CatalogCheckReport, CatalogIssue } from './catalog-audit.js';
import type { CatalogInspection } from './catalog-files.js';
import type { TranslationWorkIdentity } from './catalog-work-selection.js';
import type { CatalogReviewBaseline } from './catalog-review.js';

export interface ReviewApproval {
  readonly locale: string;
  readonly namespace: string;
  readonly id: string;
  readonly sourceHash: string;
  readonly translationHash: string;
  /** Operator-supplied audit context; not an authenticated identity. */
  readonly reviewer?: string;
  readonly reviewedAt?: string;
}
export interface ReviewApprovals {
  readonly format: 'saylo-review-approvals/v1';
  readonly baseLocale: string;
  readonly entries: readonly ReviewApproval[];
}
export interface ApprovalFile {
  readonly file: string;
  readonly source: string | null;
  readonly approvals: ReviewApprovals;
  readonly managed?: ApprovalManagement;
}
export const approvalIdentity = (entry: Pick<ReviewApproval, 'locale' | 'namespace' | 'id'>) => JSON.stringify([entry.locale, entry.namespace, entry.id]);
export const translationHash = (message: ParsedMessage) =>
  createHash('sha256').update(JSON.stringify([message.source, message.richTextTags ?? null])).digest('hex');

export function reviewApprovalStatus(approved: ReviewApproval | undefined, sourceHash: string, message: ParsedMessage) {
  if (!approved) return 'unapproved';
  if (approved.sourceHash !== sourceHash) return 'stale-source';
  return approved.translationHash === translationHash(message) ? 'approved' : 'stale-translation';
}

/** Evaluate just the requested locale/key identities against the current catalogs and ledger. */
export function checkSelectedApprovals(input: CatalogInspection, report: CatalogCheckReport,
  selection: readonly TranslationWorkIdentity[], approvals?: ReviewApprovals,
  index = createCatalogWorkIndex(input.files, report.baseLocale)) {
  const { baseLocale } = report;
  const targets = new Set(report.locales.filter(locale => locale !== baseLocale));
  const unavailable = new Set(input.invalidCatalogs.map(file => catalogPairKey(file.locale, file.namespace)));
  const current = index.sourceHashes();
  const ledger = new Map(approvals?.entries.map(entry => [approvalIdentity(entry), entry]));
  const entries = selection.map(entry => {
    const { locale, namespace, id } = entry;
    const pair = catalogPairKey(locale, namespace);
    if (!targets.has(locale)) return { ...entry, status: 'outside-target' as const };
    if (unavailable.has(pair) || unavailable.has(catalogPairKey(baseLocale, namespace)))
      return { ...entry, status: 'unavailable' as const };
    const hash = current[`${namespace}:${id}`];
    if (!hash) return { ...entry, status: 'removed' as const };
    const message = index.pairs.get(pair)?.messages[id];
    if (!message) return { ...entry, status: 'missing-translation' as const };
    return { ...entry, status: reviewApprovalStatus(ledger.get(approvalIdentity(entry)), hash, message) };
  });
  return { passed: entries.every(entry => entry.status === 'approved'), entries };
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value: Record<string, unknown>, names: readonly string[]) =>
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function parseReviewApprovals(source: string, baseLocale: string): ReviewApprovals {
  const value: unknown = JSON.parse(source.replace(/^\uFEFF/, ''));
  if (!record(value) || !fields(value, ['format', 'baseLocale', 'entries']) ||
      value.format !== 'saylo-review-approvals/v1' || value.baseLocale !== baseLocale || !Array.isArray(value.entries))
    throw new TypeError('Invalid review approvals format or base locale.');
  const identities = new Set<string>();
  for (const entry of value.entries) {
    if (!record(entry) || !fields(entry, ['locale', 'namespace', 'id', 'sourceHash', 'translationHash',
      ...(Object.hasOwn(entry, 'reviewer') ? ['reviewer'] : []), ...(Object.hasOwn(entry, 'reviewedAt') ? ['reviewedAt'] : [])]) ||
        !validReviewAttribution(entry) ||
        typeof entry.locale !== 'string' || !entry.locale || Intl.getCanonicalLocales(entry.locale)[0] !== entry.locale || entry.locale === baseLocale ||
        typeof entry.namespace !== 'string' || !entry.namespace || entry.namespace.startsWith('.') || /[:/\\\x00-\x1f]/.test(entry.namespace) ||
        typeof entry.id !== 'string' || !entry.id || entry.id.includes(':') || !hash(entry.sourceHash) || !hash(entry.translationHash))
      throw new TypeError('Invalid review approval entry.');
    const identity = approvalIdentity(entry as unknown as ReviewApproval);
    if (identities.has(identity)) throw new TypeError(`Duplicate review approval: ${identity}`);
    identities.add(identity);
  }
  return value as unknown as ReviewApprovals;
}

export function validReviewAttribution(value: { readonly reviewer?: unknown; readonly reviewedAt?: unknown }): boolean {
  if (value.reviewer === undefined && value.reviewedAt === undefined) return true;
  if (typeof value.reviewer !== 'string' || !value.reviewer.trim() || value.reviewer.length > 200 || /[\x00-\x1f]/.test(value.reviewer) ||
      typeof value.reviewedAt !== 'string') return false;
  try { return new Date(value.reviewedAt).toISOString() === value.reviewedAt; } catch { return false; }
}

export async function readReviewApprovals(file: string, baseLocale: string, allowMissing = false, registry?: MessageRegistry): Promise<ApprovalFile> {
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file)); }
  catch (cause) {
    if (allowMissing && (cause as NodeJS.ErrnoException).code === 'ENOENT')
      return { file, source: null, approvals: { format: 'saylo-review-approvals/v1', baseLocale, entries: [] },
        ...(registry ? { managed: { registry, retired: [] } } : {}) };
    throw new Error(`Unable to read review approvals: ${file}`, { cause });
  }
  try {
    return registry ? { file, source, ...readManagedApprovals(source, baseLocale, registry, parseReviewApprovals) }
      : { file, source, approvals: parseReviewApprovals(source, baseLocale) };
  }
  catch (cause) { throw new Error(`Invalid review approvals: ${file}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }); }
}

type CatalogIssues = (base: ParsedCatalog, translation: ParsedCatalog, build: () => CatalogIssue[]) => readonly CatalogIssue[];

/** Opt-in approval tracking is per locale/key and cannot be reset by replacing a global baseline. */
export function applyReviewApprovals(input: Pick<CatalogInspection, 'files'>, report: CatalogCheckReport, approvals: ReviewApprovals,
  index = createCatalogWorkIndex(input.files, report.baseLocale),
  { baseline, catalogIssues }: { baseline?: CatalogReviewBaseline | undefined; catalogIssues?: CatalogIssues } = {}): CatalogCheckReport {
  const sourceIssue = (issue: CatalogIssue) => issue.code === 'SOURCE_CHANGED' || issue.code === 'SOURCE_ADDED';
  const sourceIssues = new Map(report.diagnostics.filter(sourceIssue).map(issue => [approvalIdentity({ ...issue, id: issue.id! }), issue]));
  const diagnostics: CatalogIssue[] = report.diagnostics.filter(issue => !sourceIssue(issue));
  const records = new Map(approvals.entries.map(entry => [approvalIdentity(entry), entry]));
  const hashes = index.sourceHashes();
  const targets = new Set(report.locales.filter(locale => locale !== report.baseLocale));
  function evaluate(catalog: ParsedCatalog) {
    const issues: CatalogIssue[] = [];
    for (const [id, message] of Object.entries(catalog.messages)) {
      const key = `${catalog.namespace}:${id}`;
      const sourceHash = hashes[key];
      if (!sourceHash) continue;
      const identity = approvalIdentity({ locale: catalog.locale, namespace: catalog.namespace, id });
      const status = reviewApprovalStatus(records.get(identity), sourceHash, message);
      if (status === 'approved') continue;
      const baselineCode = baseline && baseline.messages[key] !== sourceHash
        ? Object.hasOwn(baseline.messages, key) ? 'SOURCE_CHANGED' : 'SOURCE_ADDED' : undefined;
      const code = status === 'stale-source' ? 'SOURCE_CHANGED' : status === 'stale-translation' ? 'TRANSLATION_CHANGED'
        : sourceIssues.get(identity)?.code ?? baselineCode ?? 'REVIEW_REQUIRED';
      issues.push({ code, severity: 'warning', locale: catalog.locale, namespace: catalog.namespace, id,
        sourceName: catalog.sourceName, position: message.position, message: 'Current source and translation need explicit review approval.' });
    }
    return issues;
  }
  for (const { catalog } of input.files) {
    if (!targets.has(catalog.locale)) continue;
    const base = index.bases.get(catalog.namespace);
    if (!base) continue;
    const issues = catalogIssues ? catalogIssues(base, catalog, () => evaluate(catalog)) : evaluate(catalog);
    for (const issue of issues) diagnostics.push(issue);
  }
  return { ...reportIssues(report.baseLocale, report.locales, diagnostics),
    reviewTracking: baseline || report.reviewTracking === 'baseline' ? 'baseline-and-approvals' : 'approvals' };
}
