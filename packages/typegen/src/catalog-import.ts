import path from 'node:path';
import { createHash } from 'node:crypto';
import { CatalogError, createBaseSchema, parseCatalog, validateTranslation } from '@0disoft/saylo-core';
import type { ParsedMessage } from '@0disoft/saylo-core';
import { reviewSourceHash } from './catalog-review.js';
import { editCatalogJson } from './catalog-json-edit.js';
import type { CatalogFile, CatalogInspection } from './catalog-files.js';
import type { CatalogCheckReport } from './catalog-audit.js';
import type { SayloProjectConfig } from './config.js';
import type { NamedTranslationWorkfile, TranslationWorkEntry, TranslationWorkfile } from './catalog-workfile.js';
import { workIdentity } from './catalog-work-selection.js';
import type { TranslationWorkIdentity } from './catalog-work-selection.js';

export interface ImportGuard { readonly file: string; readonly source: string | null }
export interface ImportFile extends ImportGuard { readonly nextSource: string; readonly sourceName: string; readonly baseFile: string }
export interface TranslationImportReport {
  readonly format: 'saylo-translation-import/v1';
  readonly dryRun: boolean;
  readonly blocked: boolean;
  readonly changes: readonly { readonly locale: string; readonly namespace: string; readonly id: string;
    readonly previousTranslation: string | null; readonly translation: string }[];
  readonly diagnostics: readonly { readonly code: string; readonly message: string; readonly id?: string;
    readonly files?: readonly string[] }[];
  readonly writtenFiles: readonly string[];
}
export interface TranslationImportPlan {
  readonly root: string;
  readonly files: readonly ImportFile[];
  readonly guards: readonly ImportGuard[];
  readonly batchFingerprint?: string;
  readonly report: TranslationImportReport;
}
const pair = (locale: string, namespace: string) => JSON.stringify([locale, namespace]);
const IMPORT_REPAIRABLE_ISSUES = new Set(['MISSING_MESSAGE', 'MISSING_NAMESPACE', 'UNKNOWN_MESSAGE', 'NAMESPACE_MISMATCH']);
const NEW_CATALOG_INDENT = 2;

type ImportChange = TranslationImportReport['changes'][number];
type ImportDiagnostic = TranslationImportReport['diagnostics'][number];
interface ImportPatch {
  readonly locale: string;
  readonly namespace: string;
  readonly base: CatalogFile;
  readonly current: CatalogFile | undefined;
  readonly values: Record<string, string>;
}

interface BatchEntry {
  entry: TranslationWorkEntry;
  readonly files: Set<string>;
  checkpointConflict: boolean;
  translationConflict: boolean;
}

function editedTranslation(entry: TranslationWorkEntry): string | null {
  return entry.translation === entry.originalTranslation ? null : entry.translation;
}

function selectImportChange(entry: TranslationWorkEntry, targets: ReadonlySet<string>, bases: ReadonlyMap<string, CatalogFile>,
  pairs: ReadonlyMap<string, CatalogFile>, sourceHash: (message: ParsedMessage) => string) {
  const translation = editedTranslation(entry);
  if (translation === null) return;
  const { locale, namespace, id, originalTranslation } = entry;
  const key = `${namespace}:${id}`;
  const fail = (code: string, message: string) => ({ error: { code, id: key, message: `${locale} ${key}: ${message}` } });
  if (!targets.has(locale)) return fail('UNKNOWN_TARGET', 'Locale is not a current translation target.');
  const base = bases.get(namespace);
  const message = base && Object.hasOwn(base.catalog.messages, id) ? base.catalog.messages[id] : undefined;
  if (!base || !message || sourceHash(message) !== entry.sourceHash || message.source !== entry.source)
    return fail('SOURCE_CONFLICT', 'Base text or rich contract changed; export fresh work.');
  const identity = pair(locale, namespace);
  const current = pairs.get(identity);
  const previousTranslation = current?.catalog.messages[id]?.source ?? null;
  if (previousTranslation === translation) return; // Reimporting already applied work is a no-op.
  if (previousTranslation !== originalTranslation)
    return fail('TRANSLATION_CONFLICT', 'Translation changed since export; export fresh work.');
  return { base, current, identity, change: { locale, namespace, id, previousTranslation, translation } };
}

function planImportFile(input: CatalogInspection, config: SayloProjectConfig, patch: ImportPatch) {
  const { current, base, locale, namespace, values: updates } = patch;
  const sourceName = `${input.localeDirectories.get(locale) ?? locale}/${namespace}.json`;
  const values: Record<string, string> = Object.create(null);
  for (const [id, message] of Object.entries(current?.catalog.messages ?? {})) values[id] = message.source;
  Object.assign(values, updates);
  const nextSource = current ? editCatalogJson(current.source, updates) : JSON.stringify(values, null, NEW_CATALOG_INDENT) + '\n';
  const file: ImportFile = { file: path.join(input.root, ...sourceName.split('/')), sourceName,
    baseFile: base.file, source: current?.source ?? null, nextSource };
  const options = { locale, namespace, sourceName, richText: config.richText?.[namespace] };
  try {
    const merged = parseCatalog(nextSource, options, current?.catalog);
    if (Object.keys(merged.messages).length !== Object.keys(values).length
      || Object.entries(values).some(([id, value]) => merged.messages[id]?.source !== value)) {
      throw new CatalogError([{ ...options, code: 'INVALID_CATALOG',
        message: 'Catalog edit did not preserve the expected message values; import blocked.' }]);
    }
    // Retained orphan keys passed parsing. Only changed IDs need base validation.
    const messages = Object.fromEntries(Object.keys(updates).map(id => [id, merged.messages[id]!]));
    validateTranslation(createBaseSchema(base.catalog), { ...merged, messages });
    return { file, diagnostics: [] };
  } catch (error) {
    if (!(error instanceof CatalogError)) throw error;
    return { file, diagnostics: error.diagnostics.map(issue => ({ code: issue.code, message: `${sourceName}: ${issue.message}`,
      ...(issue.id === undefined ? {} : { id: issue.id }) })) };
  }
}

/** Validate the entire candidate before any I/O mutation; merge only explicit completed translations. */
export function planTranslationImport(input: CatalogInspection, checked: CatalogCheckReport,
  config: SayloProjectConfig, work: TranslationWorkfile, selection?: ReadonlySet<string>): TranslationImportPlan {
  return planImportEntries(input, checked, config, work.entries, selection);
}

/** Merge proposals by work identity and validate them against one catalog inspection. */
export function planTranslationImportBatch(input: CatalogInspection, checked: CatalogCheckReport,
  config: SayloProjectConfig, workfiles: readonly NamedTranslationWorkfile[], selection?: ReadonlySet<string>,
  batchFingerprint?: string): TranslationImportPlan {
  const groups = new Map<string, BatchEntry>();
  for (const { file, work } of workfiles) for (const entry of work.entries) {
    const identity = workIdentity(entry);
    const group = groups.get(identity);
    if (!group) {
      groups.set(identity, { entry, files: new Set([file]), checkpointConflict: false, translationConflict: false });
      continue;
    }
    group.files.add(file);
    const prior = group.entry;
    if (entry.sourceHash !== prior.sourceHash || entry.source !== prior.source || entry.originalTranslation !== prior.originalTranslation) {
      group.checkpointConflict = true;
      continue;
    }
    const translation = editedTranslation(entry);
    if (translation === null) continue;
    const previous = editedTranslation(prior);
    if (previous === null) group.entry = entry;
    else if (translation !== previous) group.translationConflict = true;
  }
  const entries: TranslationWorkEntry[] = [], conflicts: ImportDiagnostic[] = [];
  for (const group of groups.values()) {
    const { entry, checkpointConflict, translationConflict } = group;
    if (!checkpointConflict && !translationConflict) {
      entries.push(entry);
      continue;
    }
    const { locale, namespace, id: messageId } = entry;
    const id = `${namespace}:${messageId}`;
    const files = [...group.files];
    const reason = checkpointConflict ? 'different source or original translation checkpoints' : 'different proposed translations';
    conflicts.push({ code: checkpointConflict ? 'BATCH_CHECKPOINT_CONFLICT' : 'BATCH_TRANSLATION_CONFLICT', id, files,
      message: `${locale} ${id}: Workfiles have ${reason}: ${files.map(file => JSON.stringify(file)).join(', ')}.` });
  }
  const plan = planImportEntries(input, checked, config, entries, selection, conflicts, groups);
  return batchFingerprint === undefined ? plan : { ...plan, batchFingerprint };
}

function planImportEntries(input: CatalogInspection, checked: CatalogCheckReport, config: SayloProjectConfig,
  entries: readonly TranslationWorkEntry[], selection?: ReadonlySet<string>, conflicts: readonly ImportDiagnostic[] = [],
  groups?: ReadonlyMap<string, BatchEntry>): TranslationImportPlan {
  const diagnostics: ImportDiagnostic[] = checked.diagnostics
    .filter(issue => issue.severity === 'error' && !IMPORT_REPAIRABLE_ISSUES.has(issue.code))
    .map(issue => ({ code: issue.code, message: `${issue.sourceName}: ${issue.message}` }));
  for (const conflict of conflicts) diagnostics.push(conflict);
  const changes: ImportChange[] = [], files: ImportFile[] = [];
  const guards = new Map<string, ImportGuard>(), patches = new Map<string, ImportPatch>();
  const targets = new Set(checked.locales);
  const bases = new Map(input.files.filter(file => file.catalog.locale === config.baseLocale).map(file => [file.catalog.namespace, file]));
  const pairs = new Map(input.files.map(file => [pair(file.catalog.locale, file.catalog.namespace), file]));
  const hashes = new Map<ParsedMessage, string>();
  const sourceHash = (message: ParsedMessage) => {
    const cached = hashes.get(message);
    if (cached !== undefined) return cached;
    const hash = reviewSourceHash(message);
    hashes.set(message, hash);
    return hash;
  };
  function addDiagnostic(issue: ImportDiagnostic, entry: TranslationWorkIdentity) {
    const group = groups?.get(workIdentity(entry));
    if (!group) { diagnostics.push(issue); return; }
    const files = [...group.files];
    diagnostics.push({ ...issue, files, message: `${issue.message} Workfiles: ${files.map(file => JSON.stringify(file)).join(', ')}.` });
  }
  for (const entry of entries) {
    if (selection !== undefined && !selection.has(workIdentity(entry))) {
      const id = `${entry.namespace}:${entry.id}`;
      addDiagnostic({ code: 'OUTSIDE_SELECTION', id, message: `${entry.locale} ${id}: Work entry is outside the translation selection.` }, entry);
      continue;
    }
    const selected = selectImportChange(entry, targets, bases, pairs, sourceHash);
    if (!selected) continue;
    if ('error' in selected) { addDiagnostic(selected.error, entry); continue; }
    const { base, current, identity, change } = selected;
    let patch = patches.get(identity);
    if (!patch) {
      patch = { locale: change.locale, namespace: change.namespace, base, current, values: Object.create(null) };
      patches.set(identity, patch);
    }
    patch.values[change.id] = change.translation;
    guards.set(base.file, { file: base.file, source: base.source });
    changes.push(change);
  }
  for (const patch of patches.values()) {
    const { file, diagnostics: issues } = planImportFile(input, config, patch);
    for (const issue of issues) {
      if (issue.id !== undefined) addDiagnostic(issue, { locale: patch.locale, namespace: patch.namespace, id: issue.id });
      else diagnostics.push(issue);
    }
    guards.set(file.file, { file: file.file, source: file.source });
    files.push(file);
  }
  return { root: input.root, files, guards: [...guards.values()], report: { format: 'saylo-translation-import/v1', dryRun: true,
    changes, diagnostics, writtenFiles: [], blocked: diagnostics.length > 0 } };
}

/** Bind the preview to its workspace, selected identities, exact edits and guarded source bytes. */
export function translationImportPlanId(plan: TranslationImportPlan, selection?: ReadonlySet<string>): string | null {
  if (plan.report.blocked) return null;
  const hash = createHash('sha256');
  const add = (value: unknown) => { hash.update(JSON.stringify(value)).update('\n'); };
  add(['saylo-translation-import-plan/v1', plan.root, selection === undefined ? null : [...selection].sort()]);
  if (plan.batchFingerprint !== undefined) add(['batch-inputs', plan.batchFingerprint]);
  for (const guard of plan.guards) add(['before', guard.file, guard.source]);
  for (const file of plan.files) add(['after', file.file, file.baseFile, file.nextSource]);
  return hash.digest('hex');
}
