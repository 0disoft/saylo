import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { CatalogError, createBaseSchema, parseCatalog, validateTranslation } from '@0disoft/saylo-core';
import { assertSafePath } from './catalog-io.js';
import { CatalogOutputError, writeCatalogOutput } from './catalog-output.js';
import { migrateI18next } from './migrate-i18next.js';
import type { MigrationIssue } from './migrate-i18next.js';

export interface DirectoryMigrationIssue {
  readonly code: string;
  readonly file?: string;
  readonly message: string;
}

export interface DirectoryMigrationFile {
  readonly locale: string;
  readonly localeDirectory: string;
  readonly namespace: string;
  readonly sourceFile: string;
  readonly targetFile: string;
  readonly sourceHash: string;
  readonly catalogHash: string | null;
  readonly blocked: boolean;
  readonly catalog: Readonly<Record<string, string>> | null;
  readonly issues: readonly MigrationIssue[];
  /** Base message IDs absent from this translation in explicit base-locale mode. */
  readonly missingIds?: readonly string[];
  readonly mappings: readonly { readonly sourceKeys: readonly string[]; readonly targetKey: string }[];
}

export interface DirectoryMigrationCheckpointEntry {
  readonly sourceFile: string;
  readonly targetFile: string;
  readonly sourceHash: string;
  readonly catalogHash: string | null;
  readonly status: 'ready' | 'blocked' | 'written';
}

export interface DirectoryMigrationCheckpoint {
  readonly format: 'saylo-directory-checkpoint/v1';
  readonly entries: readonly DirectoryMigrationCheckpointEntry[];
}

export interface DirectoryMigrationPlan {
  readonly format: 'saylo-directory-migration/v1';
  readonly from: 'i18next-json-v4';
  readonly fromDir: string;
  readonly outDir: string;
  readonly dryRun: true;
  readonly namespaces?: readonly string[];
  readonly baseLocale?: string;
  readonly blocked: boolean;
  readonly files: readonly DirectoryMigrationFile[];
  readonly issues: readonly DirectoryMigrationIssue[];
  readonly checkpoint: DirectoryMigrationCheckpoint;
  readonly writtenFiles: readonly string[];
}

export interface DirectoryMigrationReport extends Omit<DirectoryMigrationPlan, 'dryRun'> {
  readonly dryRun: false;
  readonly checkpoint: DirectoryMigrationCheckpoint;
  readonly writtenFiles: readonly string[];
}

export interface DirectoryMigrationOptions {
  readonly fromDir: string;
  readonly outDir: string;
  readonly escapeValue?: false;
  /** Optional exact namespace names. Each is required in every input locale directory. */
  readonly namespaces?: readonly string[];
  /** Validate against this input locale using Saylo's runtime translation contract. */
  readonly baseLocale?: string;
  readonly signal?: AbortSignal;
  readonly readDirectory?: (directory: string) => Promise<readonly Dirent[]>;
  readonly readSource?: (file: string, signal?: AbortSignal) => Promise<string>;
}

export interface DirectoryMigrationApplyOptions {
  readonly signal?: AbortSignal;
  readonly write?: typeof writeCatalogOutput;
  readonly readSource?: (file: string, signal?: AbortSignal) => Promise<string>;
  /** Creates one output locale directory exclusively. Defaults to fs.mkdir. */
  readonly createDirectory?: (directory: string) => Promise<void>;
}

export class DirectoryMigrationApplyError extends CatalogOutputError {
  constructor(message: string, writtenFiles: readonly string[], cause: unknown,
    readonly report: DirectoryMigrationReport) {
    super(message, writtenFiles, cause);
  }
}

function hash(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return Boolean(relative) && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function fileIssue(code: string, file: string, message: string): DirectoryMigrationIssue {
  return { code, file, message };
}

async function assertRootDirectory(value: string, label: string): Promise<string> {
  const resolved = path.resolve(value);
  const info = await lstat(resolved);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(label + ' must be an existing, non-symlink directory.');
  const actual = await realpath(resolved);
  if (path.relative(resolved, actual)) throw new Error(label + ' must not traverse a symlink or junction.');
  return actual;
}

function catalogText(catalog: Readonly<Record<string, string>>): string {
  return JSON.stringify(catalog, null, 2) + '\n';
}

function selectedNamespaces(input: readonly string[] | undefined): readonly string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || !input.length || input.some(name =>
    typeof name !== 'string' || !name || name.trim() !== name || name === '.' || name === '..' || /[:/\\\x00-\x1f]/.test(name)))
    throw new TypeError('--include-namespace expects a namespace name without a path or colon.');
  return [...new Set(input)];
}

async function outputIssue(outDir: string, targetFile: string): Promise<DirectoryMigrationIssue | undefined> {
  if (!inside(outDir, targetFile)) return fileIssue('TARGET_OUTSIDE_ROOT', targetFile, 'Target path escapes --out-dir.');
  const directory = path.dirname(targetFile);
  try {
    assertSafePath(outDir, targetFile);
  } catch (error) {
    return fileIssue('UNSAFE_OUTPUT_PATH', targetFile, error instanceof Error ? error.message : String(error));
  }
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      return fileIssue('UNSAFE_OUTPUT_DIRECTORY', directory, 'Output locale path must be a non-symlink directory.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return fileIssue('OUTPUT_CHECK', directory,
      error instanceof Error ? error.message : String(error));
  }
  try {
    await lstat(targetFile);
    return fileIssue('TARGET_EXISTS', targetFile, 'Output already exists; directory migration never overwrites files.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return fileIssue('OUTPUT_CHECK', targetFile,
      error instanceof Error ? error.message : String(error));
  }
  return undefined;
}

function emptyFile(locale: string, localeDirectory: string, namespace: string, sourceFile: string,
  targetFile: string, source: string, issues: readonly MigrationIssue[]): DirectoryMigrationFile {
  return {
    locale, localeDirectory, namespace, sourceFile, targetFile, sourceHash: hash(source), catalogHash: null,
    blocked: true, catalog: null, issues, mappings: [],
  };
}

function validateBaseLocaleContracts(files: DirectoryMigrationFile[], baseLocale: string, issues: DirectoryMigrationIssue[],
  signal?: AbortSignal) {
  const bases = files.filter(file => file.locale === baseLocale);
  if (!bases.length) {
    issues.push({ code: 'BASE_LOCALE_MISSING', message: `No catalog inputs for base locale ${baseLocale}.` });
    return;
  }
  const parse = (file: DirectoryMigrationFile) => parseCatalog(catalogText(file.catalog!), {
    locale: file.locale, namespace: file.namespace, sourceName: file.sourceFile,
  });
  const schemas = new Map(bases.filter(file => file.catalog).map(file => [file.namespace, createBaseSchema(parse(file))]));
  for (const [index, file] of files.entries()) {
    signal?.throwIfAborted();
    if (file.locale === baseLocale || !file.catalog) continue;
    const schema = schemas.get(file.namespace);
    if (!schema) {
      files[index] = { ...file, blocked: true, issues: [...file.issues, { code: 'BASE_NAMESPACE_MISSING', key: '',
        message: `Namespace ${file.namespace} needs a convertible catalog in base locale ${baseLocale}.` }] };
      continue;
    }
    const translation = parse(file);
    const missingIds = Object.keys(schema.keys).filter(id => !Object.hasOwn(translation.messages, id)).sort();
    const contractIssues: MigrationIssue[] = [];
    try { validateTranslation(schema, translation); }
    catch (error) {
      if (!(error instanceof CatalogError)) throw error;
      contractIssues.push(...error.diagnostics.map(issue => ({ code: issue.code, key: issue.id ?? '', message: issue.message })));
    }
    files[index] = { ...file, ...(missingIds.length ? { missingIds } : {}),
      blocked: file.blocked || contractIssues.length > 0, issues: [...file.issues, ...contractIssues] };
  }
}

/** Preflight every catalog in scope before any output path is written. */
export async function planDirectoryMigration(options: DirectoryMigrationOptions): Promise<DirectoryMigrationPlan> {
  const { signal, readDirectory = (directory) => readdir(directory, { withFileTypes: true }),
    readSource = (file, activeSignal) => readFile(file, activeSignal ? { encoding: 'utf8', signal: activeSignal } : 'utf8') } = options;
  signal?.throwIfAborted();
  const namespaces = selectedNamespaces(options.namespaces);
  const baseLocale = options.baseLocale === undefined ? undefined : Intl.getCanonicalLocales(options.baseLocale)[0];
  if (options.baseLocale !== undefined && !baseLocale) throw new TypeError('--base-locale must be a BCP 47 locale.');
  const selectedFiles = namespaces && new Set(namespaces.map(namespace => namespace + '.json'));
  const fromDir = await assertRootDirectory(options.fromDir, '--from-dir');
  signal?.throwIfAborted();
  const outDir = await assertRootDirectory(options.outDir, '--out-dir');
  const issues: DirectoryMigrationIssue[] = [];
  const sources: { localeDirectory: string; namespace: string; sourceFile: string }[] = [];
  const localeNames = new Map<string, string>();
  const targetNames = new Map<string, string>();

  const list = async (directory: string) => {
    signal?.throwIfAborted();
    try {
      const entries = await readDirectory(directory);
      signal?.throwIfAborted();
      return entries;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  };
  const localeEntries = (await list(fromDir))
    .filter(entry => !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const localeEntry of localeEntries) {
    const localePath = path.join(fromDir, localeEntry.name);
    if (localeEntry.isSymbolicLink()) {
      issues.push(fileIssue('UNSAFE_SYMLINK', localePath, 'Directory migration refuses symbolic links and junctions.'));
      continue;
    }
    if (!localeEntry.isDirectory()) {
      issues.push(fileIssue('INVALID_LAYOUT', localePath, 'Expected <from-dir>/<locale>/<namespace>.json.'));
      continue;
    }
    const namespaceEntries = (await list(localePath)).filter(entry => !selectedFiles || selectedFiles.has(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (selectedFiles) {
      const existing = new Set(namespaceEntries.map(entry => entry.name));
      for (const name of selectedFiles) if (!existing.has(name))
        issues.push(fileIssue('SELECTED_NAMESPACE_MISSING', path.join(localePath, name),
          'The selected namespace is required in every input locale directory.'));
    }
    for (const namespaceEntry of namespaceEntries) {
      const sourceFile = path.join(localePath, namespaceEntry.name);
      if (namespaceEntry.isSymbolicLink()) {
        issues.push(fileIssue('UNSAFE_SYMLINK', sourceFile, 'Directory migration refuses symbolic links and junctions.'));
        continue;
      }
      if (namespaceEntry.isDirectory()) {
        issues.push(fileIssue('INVALID_LAYOUT', sourceFile, 'Nested directories are not part of the namespace layout.'));
        continue;
      }
      if (!namespaceEntry.isFile() || path.extname(namespaceEntry.name) !== '.json') continue;
      const namespace = path.basename(namespaceEntry.name, '.json');
      if (!namespace || namespace.includes(':')) {
        issues.push(fileIssue('INVALID_NAMESPACE', sourceFile, 'Namespace file names must be nonempty and cannot contain colons.'));
        continue;
      }
      sources.push({ localeDirectory: localeEntry.name, namespace, sourceFile });
    }
  }
  if (!sources.length) issues.push({ code: 'NO_INPUT_FILES', message: 'No <locale>/<namespace>.json inputs were found.' });

  const files: DirectoryMigrationFile[] = [];
  const contracts = new Map<string, { sourceFile: string; fingerprint: string }>();
  for (const source of sources) {
    signal?.throwIfAborted();
    let sourceText = '';
    try { sourceText = await readSource(source.sourceFile, signal); }
    catch (error) {
      signal?.throwIfAborted();
      issues.push(fileIssue('READ_FAILED', source.sourceFile, error instanceof Error ? error.message : String(error)));
      files.push(emptyFile(source.localeDirectory, source.localeDirectory, source.namespace, source.sourceFile,
        path.join(outDir, source.localeDirectory, source.namespace + '.json'), '',
        [{ code: 'READ_FAILED', key: '', message: 'Input could not be read.' }]));
      continue;
    }
    signal?.throwIfAborted();
    let canonicalLocale = source.localeDirectory;
    try {
      const canonical = Intl.getCanonicalLocales(source.localeDirectory)[0];
      if (!canonical) throw new Error('Locale directory must be a BCP 47 locale.');
      canonicalLocale = canonical;
      const previous = localeNames.get(canonical);
      if (previous && previous !== source.localeDirectory)
        issues.push(fileIssue('LOCALE_COLLISION', source.localeDirectory,
          'Locale directories ' + previous + ' and ' + source.localeDirectory + ' canonicalize to ' + canonical + '.'));
      else localeNames.set(canonical, source.localeDirectory);
    } catch (error) {
      issues.push(fileIssue('INVALID_LOCALE', source.localeDirectory, error instanceof Error ? error.message : String(error)));
    }
    const targetFile = path.join(outDir, source.localeDirectory, source.namespace + '.json');
    const targetKey = process.platform === 'win32' ? targetFile.toLowerCase() : targetFile;
    const previousTarget = targetNames.get(targetKey);
    if (previousTarget && previousTarget !== source.sourceFile)
      issues.push(fileIssue('TARGET_COLLISION', targetFile, 'Two inputs target the same output file.'));
    targetNames.set(targetKey, source.sourceFile);
    const targetProblem = await outputIssue(outDir, targetFile);
    signal?.throwIfAborted();
    if (targetProblem) issues.push(targetProblem);
    try {
      const result = migrateI18next(sourceText, {
        locale: canonicalLocale, namespace: source.namespace,
        ...(options.escapeValue === false ? { escapeValue: false } : {}),
      });
      const catalog = result.catalog as Readonly<Record<string, string>> | null;
      let incompatible: MigrationIssue | undefined;
      if (namespaces && baseLocale === undefined && catalog) {
        const fingerprint = createBaseSchema(parseCatalog(catalogText(catalog), {
          locale: canonicalLocale, namespace: source.namespace, sourceName: source.sourceFile,
        })).fingerprint;
        const reference = contracts.get(source.namespace);
        if (!reference) contracts.set(source.namespace, { sourceFile: source.sourceFile, fingerprint });
        else if (reference.fingerprint !== fingerprint) incompatible = {
          code: 'SELECTED_NAMESPACE_CONTRACT', key: '',
          message: 'Converted message IDs and interpolation contracts must match ' + reference.sourceFile + '.',
        };
      }
      files.push({
        locale: result.locale, localeDirectory: source.localeDirectory, namespace: result.namespace,
        sourceFile: source.sourceFile, targetFile, sourceHash: hash(sourceText),
        catalogHash: catalog ? hash(catalogText(catalog)) : null,
        blocked: result.blocked || Boolean(targetProblem) || Boolean(incompatible), catalog,
        issues: incompatible ? [...result.issues, incompatible] : result.issues, mappings: result.mappings,
      });
    } catch (error) {
      files.push(emptyFile(canonicalLocale, source.localeDirectory, source.namespace, source.sourceFile, targetFile,
        sourceText, [{ code: 'CATALOG_PARSE', key: '', message: error instanceof Error ? error.message : String(error) }]));
    }
  }
  signal?.throwIfAborted();
  if (baseLocale !== undefined) validateBaseLocaleContracts(files, baseLocale, issues, signal);
  const blocked = issues.length > 0 || files.some(file => file.blocked);
  return {
    format: 'saylo-directory-migration/v1', from: 'i18next-json-v4', fromDir, outDir,
    ...(namespaces ? { namespaces } : {}),
    ...(baseLocale === undefined ? {} : { baseLocale }),
    dryRun: true, blocked, files, issues,
    checkpoint: { format: 'saylo-directory-checkpoint/v1', entries: files.map(file => ({
      sourceFile: file.sourceFile, targetFile: file.targetFile, sourceHash: file.sourceHash,
      catalogHash: file.catalogHash, status: file.blocked ? 'blocked' : 'ready',
    })) },
    writtenFiles: [],
  };
}

async function assertSourceCurrent(file: DirectoryMigrationFile,
  readSource: NonNullable<DirectoryMigrationApplyOptions['readSource']>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const info = await lstat(file.sourceFile);
  signal?.throwIfAborted();
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Input changed type after preflight: ' + file.sourceFile);
  let source: string;
  try { source = await readSource(file.sourceFile, signal); }
  catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  signal?.throwIfAborted();
  if (hash(source) !== file.sourceHash) throw new Error('Input changed after preflight: ' + file.sourceFile);
}

async function ensureOutputDirectories(plan: DirectoryMigrationPlan, created: string[],
  createDirectory: NonNullable<DirectoryMigrationApplyOptions['createDirectory']> = mkdir,
  signal?: AbortSignal): Promise<void> {
  const directories = [...new Set(plan.files.map(file => path.dirname(file.targetFile)))].sort();
  for (const directory of directories) {
    signal?.throwIfAborted();
    assertSafePath(plan.outDir, path.join(directory, '.probe'));
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Output locale path is not a safe directory: ' + directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      signal?.throwIfAborted();
      try { await createDirectory(directory); created.push(directory); }
      catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError; }
      // Take ownership before observing cancellation of the completed mkdir.
      signal?.throwIfAborted();
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Output locale path is not a safe directory: ' + directory);
    }
  }
}

function reportFor(plan: DirectoryMigrationPlan, writtenFiles: readonly string[]): DirectoryMigrationReport {
  return {
    ...plan, dryRun: false, writtenFiles,
    checkpoint: { ...plan.checkpoint, entries: plan.checkpoint.entries.map(entry => ({
      ...entry, status: writtenFiles.includes(entry.targetFile) ? 'written' as const : entry.status,
    })) },
  };
}

/** Write all catalogs after a fresh preflight; per-file commits are reported if a later write fails. */
export async function applyDirectoryMigration(plan: DirectoryMigrationPlan,
  options: DirectoryMigrationApplyOptions = {}): Promise<DirectoryMigrationReport> {
  if (plan.blocked) throw new Error('Cannot apply a blocked directory migration.');
  const { signal, readSource = (file, activeSignal) =>
    readFile(file, activeSignal ? { encoding: 'utf8', signal: activeSignal } : 'utf8') } = options;
  const outDir = await assertRootDirectory(plan.outDir, '--out-dir');
  const lockFile = path.join(outDir, '.saylo-migrate.lock');
  assertSafePath(outDir, lockFile);
  const writtenFiles: string[] = [];
  const created: string[] = [];
  let lock: Awaited<ReturnType<typeof open>> | undefined;
  let failed = false, failure: unknown;
  const cleanupErrors: unknown[] = [];
  try {
    options.signal?.throwIfAborted();
    try { lock = await open(lockFile, 'wx', 0o600); }
    catch (cause) { throw new Error('Cannot acquire directory migration lock: ' + lockFile + '. Verify its owner has stopped before removing a stale lock.', { cause }); }
    await lock.writeFile(JSON.stringify({ pid: process.pid }));
    for (const file of plan.files) await assertSourceCurrent(file, readSource, signal);
    for (const file of plan.files) {
      const problem = await outputIssue(outDir, file.targetFile);
      if (problem) throw new Error(problem.message + ' ' + (problem.file ?? file.targetFile));
    }
    await ensureOutputDirectories(plan, created, options.createDirectory, options.signal);
    const sourceFiles = plan.files.map(file => file.sourceFile);
    for (const file of plan.files) {
      options.signal?.throwIfAborted();
      try {
        writtenFiles.push(...await (options.write ?? writeCatalogOutput)(file.targetFile, file.catalog!, {
          protectedFiles: sourceFiles, ...(options.signal === undefined ? {} : { signal: options.signal }),
          beforePublish: () => assertSourceCurrent(file, readSource, signal),
        }));
      } catch (error) {
        if (error instanceof CatalogOutputError)
          for (const written of error.writtenFiles) if (!writtenFiles.includes(written)) writtenFiles.push(written);
        throw error;
      }
    }
  } catch (error) { failed = true; failure = error; }
  if (failed) for (const directory of created.reverse()) try { await rmdir(directory); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) cleanupErrors.push(error); }
  if (lock) {
    try { await lock.close(); } catch (error) { cleanupErrors.push(error); }
    try { await rm(lockFile, { force: true }); } catch (error) { cleanupErrors.push(error); }
  }
  if (failed || cleanupErrors.length) {
    const cause = cleanupErrors.length ? new AggregateError([...(failed ? [failure] : []), ...cleanupErrors],
      'Directory migration cleanup failed') : failure;
    throw new DirectoryMigrationApplyError('Directory migration failed: ' +
      (failure instanceof Error ? failure.message : 'Resource cleanup failed'), writtenFiles, cause, reportFor(plan, writtenFiles));
  }
  return reportFor(plan, writtenFiles);
}
