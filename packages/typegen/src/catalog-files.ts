import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { CatalogError, parseCatalog } from '@0disoft/saylo-core';
import type { CatalogDiagnostic, CatalogOptions, ParsedCatalog } from '@0disoft/saylo-core';
import { mapFileTasks } from './file-tasks.js';
export { mapFileTasks, FileTaskQueue, FILE_IO_CONCURRENCY } from './file-tasks.js';

export interface CatalogFile {
  readonly file: string;
  readonly source: string;
  readonly catalog: ParsedCatalog;
}

export interface CatalogInspection {
  readonly root: string;
  readonly files: readonly CatalogFile[];
  /** Canonical locale -> physical directory name, including empty directories. */
  readonly localeDirectories: ReadonlyMap<string, string>;
  readonly invalidCatalogs: readonly { readonly file: string; readonly locale: string; readonly namespace: string }[];
  readonly diagnostics: readonly CatalogDiagnostic[];
}

export interface CatalogScanOptions {
  readonly cachedFiles?:ReadonlyMap<string,{stamp:string;data:CatalogFile}>;
  readonly collected?:Map<string,{stamp:string;data:CatalogFile}>;
  readonly validated?:WeakMap<ParsedCatalog,ParsedCatalog>;
  readonly signal?: AbortSignal;
  readonly read?: (file: string, signal?: AbortSignal) => Promise<string>;
  /** Prior parsed catalogs, matched by file. The current scan still reads and checks disk bytes. */
  readonly previousCatalogs?: ReadonlyMap<string, ParsedCatalog>;
}

/** Only direct locale/namespace JSON files are owned by Saylo. */
export function catalogLocation(root: string, file: string): { locale: string; namespace: string } | undefined {
  const parts = path.relative(root, path.resolve(file)).split(path.sep);
  if (parts.length !== 2 || parts.some(part => !part || part.startsWith('.')) || !parts[1]!.endsWith('.json')) return;
  return { locale: parts[0]!, namespace: parts[1]!.slice(0, -5) };
}

export async function assertInside(root: string, file: string): Promise<void> {
  const relative = path.relative(root, await realpath(file));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Catalog path escapes locales root: ${file}`);
  }
}

async function readCatalogText(file: string, signal?: AbortSignal): Promise<string> {
  const bytes = await readFile(file, signal ? { signal } : undefined);
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (cause) { throw new Error('Invalid UTF-8 in catalog: ' + file, { cause }); }
}

export async function readCatalogFile(root: string, file: string, locale: string, namespace: string, read: () => string | Promise<string> = () => readCatalogText(file), previous?: ParsedCatalog,
  options: Pick<CatalogOptions, 'richText'> = {}): Promise<CatalogFile> {
  await assertInside(root, file);
  const source = await read();
  const catalog = parseCatalog(source, { ...options, locale, namespace, sourceName: path.relative(root, file).split(path.sep).join('/') }, previous);
  return { file, source, catalog };
}

export async function scanCatalogs(directory: string, richText?: Readonly<Record<string, NonNullable<CatalogOptions['richText']>>>): Promise<{ root: string; files: CatalogFile[] }> {
  const result = await scanCatalogsStrict(directory, richText);
  return { root: result.root, files: [...result.files] };
}

/** Preserve strict parse failures while returning directory names from the same scan. */
export function scanCatalogsStrict(directory: string, richText?: Readonly<Record<string, NonNullable<CatalogOptions['richText']>>>): Promise<CatalogInspection> {
  return scanDirectory(directory, richText, false);
}

/** Collect catalog diagnostics in disk order; filesystem/containment failures still reject. */
export function inspectCatalogs(directory: string, richText?: Readonly<Record<string, NonNullable<CatalogOptions['richText']>>>,
  options: CatalogScanOptions = {}): Promise<CatalogInspection> {
  return scanDirectory(directory, richText, true, options);
}

async function scanDirectory(directory: string, richText: Readonly<Record<string, NonNullable<CatalogOptions['richText']>>> | undefined,
  collectErrors: boolean, options: CatalogScanOptions = {}): Promise<CatalogInspection> {
  const { signal, read = readCatalogText } = options;
  signal?.throwIfAborted();
  const root = await realpath(directory);
  signal?.throwIfAborted();
  const files: CatalogFile[] = [];
  const locales = new Set<string>();
  const localeDirectories = new Map<string, string>();
  const invalidCatalogs: { file: string; locale: string; namespace: string }[] = [];
  const diagnostics: CatalogDiagnostic[] = [];
  const directories = await readdir(root, { withFileTypes: true });
  directories.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of directories) {
    signal?.throwIfAborted();
    if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
    const directory = path.join(root, entry.name);
    await assertInside(root, directory);
    signal?.throwIfAborted();
    if (!(await stat(directory)).isDirectory()) continue;
    signal?.throwIfAborted();
    const locale = Intl.getCanonicalLocales(entry.name)[0];
    if (!locale) throw new Error(`Invalid locale directory: ${entry.name}`);
    if (locales.has(locale)) throw new Error(`Duplicate canonical locale directory: ${entry.name}`);
    locales.add(locale);
    localeDirectories.set(locale, entry.name);
    const names = (await readdir(directory)).sort().filter(name => !name.startsWith('.') && name.endsWith('.json'));
    const loaded = await mapFileTasks(names, async name => {
      const file = path.join(directory, name);
      if (!(await stat(file)).isFile()) throw new Error(`Catalog is not a file: ${file}`);
      const namespace = name.slice(0, -5);
      const stamp=async()=>{
        const info=await stat(file,{bigint:true});
        return [info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
      };
      const version=options.collected?await stamp():'';
      const old=options.cachedFiles?.get(file);
      if(old && old.stamp===version && old.data.catalog.locale===locale){
        await assertInside(root,file);
        options.collected?.set(file,old);
        return {file:old.data};
      }
      try {
        const data=await readCatalogFile(root, file, locale, namespace, async () => {
          signal?.throwIfAborted();
          const source = await read(file, signal);
          signal?.throwIfAborted();
          return source;
        }, options.previousCatalogs?.get(file),
          { richText: richText && Object.hasOwn(richText, namespace) ? richText[namespace] : undefined });
        if(options.collected){
          if(await stamp()!==version)throw new Error('Catalog changed during scan: '+file);
          options.collected.set(file,{stamp:version,data});
        }
        return {file:data};
      } catch (error) {
        if (!collectErrors || !(error instanceof CatalogError)) throw error;
        return { invalid: { file, locale, namespace }, diagnostics: error.diagnostics };
      }
    }, signal ? { signal } : {});
    for (const item of loaded) {
      if (item.file) files.push(item.file);
      else { invalidCatalogs.push(item.invalid!); diagnostics.push(...item.diagnostics!); }
    }
  }
  signal?.throwIfAborted();
  return { root, files, localeDirectories, invalidCatalogs, diagnostics };
}
