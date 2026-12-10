import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { applyBaseCatalogRegistration, CatalogRegistrationWriteError, planBaseCatalogRegistration } from '@0disoft/saylo-typegen/catalog-registration';
import type { BaseCatalogAddition } from '@0disoft/saylo-typegen/catalog-registration';
import type { CatalogFile } from './catalog-files.js';
import { scanKeyUsage } from './key-usage.js';
import type { KeyUsageLocation, KeyUsageOptions, KeyUsageReport } from './key-usage.js';

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const sha256 = (source: string) => createHash('sha256').update(source).digest('hex');

export function readRegistrationInput(file: string): string | null {
  try { return readFileSync(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return null; }
}

function readAdditions(source: string): BaseCatalogAddition[] {
  const input: unknown = JSON.parse(source.replace(/^\uFEFF/, ''));
  if (!Array.isArray(input)) throw new TypeError('Registration source must be a JSON array of { key, source } entries.');
  const entries = new Map<string, string>();
  for (const row of input) {
    if (row === null || typeof row !== 'object' || Object.keys(row).length !== 2 ||
        typeof row.key !== 'string' || !/^[^:]+:[^:]+$/.test(row.key) || typeof row.source !== 'string') {
      throw new TypeError('Each registration entry must have a namespace:id key and an explicit ICU source string.');
    }
    if (entries.has(row.key)) throw new TypeError(`Duplicate registration key: ${row.key}`);
    entries.set(row.key, row.source);
  }
  return [...entries].sort(([a], [b]) => compare(a, b)).map(([key, source]) => ({ key, source }));
}

interface RegistrationDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly blocking: boolean;
  readonly key?: string;
  readonly location?: KeyUsageLocation;
}

function registrationEvidence(files: readonly CatalogFile[], report: KeyUsageReport) {
  const unknown = new Map<string, KeyUsageLocation[]>();
  for (const issue of report.diagnostics) {
    if (issue.code !== 'UNKNOWN_KEY' || !issue.key || !issue.location) continue;
    const locations = unknown.get(issue.key) ?? [];
    locations.push(issue.location);
    unknown.set(issue.key, locations);
  }
  const existing = new Map<string, string>(files.filter(item => item.catalog.locale === report.baseLocale)
    .flatMap(({ catalog }) => Object.entries(catalog.messages)
      .map(([id, message]) => [`${catalog.namespace}:${id}`, message.source] as const)));
  return { existing, unknown };
}

function registrationIssues(report: KeyUsageReport, plannedKeys: ReadonlySet<string>): RegistrationDiagnostic[] {
  return report.diagnostics
    .filter(issue => issue.code !== 'UNKNOWN_KEY' || !issue.key || !issue.location || !plannedKeys.has(issue.key))
    // Dynamic and missing-source diagnostics are advisory for explicitly selected static calls.
    .map(issue => ({ ...issue, blocking: issue.code === 'UNRESOLVED_IMPORT' || issue.code === 'UNSUPPORTED_SOURCE' }));
}

/** Read explicit source declarations into the same JSON array used by --register. */
export async function draftKeyRegistration(options: KeyUsageOptions) {
  const { input, report, declarations } = await scanKeyUsage(options, { collectDeclarations: true });
  const { existing, unknown } = registrationEvidence(input.files, report);
  const definitions = new Map<string, BaseCatalogAddition & { location: KeyUsageLocation }>();
  const diagnostics: RegistrationDiagnostic[] = [];
  for (const declaration of declarations) {
    const { location } = declaration;
    if ('code' in declaration) {
      diagnostics.push({ code: declaration.code, message: declaration.message, location, blocking: true });
      continue;
    }
    const { key, source } = declaration;
    const prior = definitions.get(key);
    if (prior === undefined) definitions.set(key, { key, source, location });
    else if (prior.source !== source) {
      const first = prior.location;
      diagnostics.push({ code: 'DECLARATION_CONFLICT', key, location, blocking: true,
        message: `This source differs from the declaration at ${first.file}:${first.line}:${first.column}.` });
    }
  }
  const entries: BaseCatalogAddition[] = [];
  for (const { key, source, location } of definitions.values()) {
    const current = existing.get(key);
    if (current !== undefined) {
      if (current !== source) diagnostics.push({ code: 'KEY_EXISTS', key, location, blocking: true,
        message: 'The existing base catalog contains a different source for this key.' });
    } else if (!unknown.has(key)) {
      diagnostics.push({ code: 'NO_STATIC_CALL', key, location, blocking: false,
        message: 'Add a statically resolved translation call for this key before registering it.' });
    } else entries.push({ key, source });
  }
  entries.sort((a, b) => compare(a.key, b.key));
  const plan = planBaseCatalogRegistration(input, { baseLocale: report.baseLocale,
    ...(options.richText ? { richText: options.richText } : {}) }, entries);
  diagnostics.push(...registrationIssues(report, new Set(entries.map(entry => entry.key))));
  for (const issue of plan.diagnostics) {
    const location = issue.key === undefined ? undefined : definitions.get(issue.key)?.location;
    diagnostics.push({ ...issue, blocking: true, ...(location ? { location } : {}) });
  }
  return { entries, diagnostics, blocked: diagnostics.some(issue => issue.blocking) };
}

/** Discover the plan again on apply and require the exact preview identity. */
export async function registerKeys(options: KeyUsageOptions, file: string, configGuard: readonly [string, string | null],
  expectedPlan?: string) {
  const definitions = readFileSync(file, 'utf8');
  const requested = readAdditions(definitions);
  const guards = new Map<string, string | null>([configGuard, [file, definitions]]);
  const { root, input, report } = await scanKeyUsage(options, {
    onRead(filename, source) {
      if (guards.has(filename) && guards.get(filename) !== source) throw new Error(`Registration input changed: ${filename}`);
      guards.set(filename, source);
    },
  });
  const { existing, unknown } = registrationEvidence(input.files, report);
  const issues: RegistrationDiagnostic[] = [];
  const changes = requested.flatMap(entry => {
    const locations = unknown.get(entry.key);
    if (locations) return [{ ...entry, locations }];
    issues.push({ code: existing.has(entry.key) ? 'KEY_EXISTS' : 'NO_STATIC_CALL', key: entry.key, blocking: true,
      message: existing.has(entry.key) ? 'Registration can only add new base keys.' : 'No statically resolved missing call uses this key.' });
    return [];
  });
  issues.push(...registrationIssues(report, new Set(changes.map(entry => entry.key))));
  const plan = planBaseCatalogRegistration(input, { baseLocale: report.baseLocale,
    ...(options.richText ? { richText: options.richText } : {}) }, changes);
  issues.push(...plan.diagnostics.map(issue => ({ ...issue, blocking: true })));
  const blocked = issues.some(issue => issue.blocking);
  const sources = [...guards, ...plan.guards.map(({ file, source }) => [file, source] as const)]
    .map(([file, source]) => [file, source === null ? null : sha256(source)] as const)
    .sort(([a], [b]) => compare(a, b));
  const planId = sha256(JSON.stringify({ root, sources, baseLocale: report.baseLocale, richText: options.richText, changes, issues }));
  const preview = { format: 'saylo-key-registration/v1', dryRun: true, planId, baseLocale: report.baseLocale, blocked,
    changes, diagnostics: issues, writtenFiles: [] as readonly string[] };
  if (expectedPlan === undefined) return preview;
  if (planId !== expectedPlan) throw new Error('Registration plan changed. Preview the current inputs and review the new plan ID.');
  if (blocked) return preview;
  try {
    const writtenFiles = await applyBaseCatalogRegistration(plan, () => {
      for (const [file, source] of guards) {
        if (readRegistrationInput(file) !== source) throw new Error(`Registration input changed: ${file}`);
      }
    });
    return { ...preview, dryRun: false, writtenFiles };
  } catch (error) {
    if (!(error instanceof CatalogRegistrationWriteError)) throw error;
    return { ...preview, dryRun: false, blocked: true, writtenFiles: error.writtenFiles,
      diagnostics: [...issues, { code: 'WRITE_FAILED', message: error.message, blocking: true }] };
  }
}
