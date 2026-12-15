import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { validateStoreCatalogs } from '@0disoft/saylo-core';
import { findIncludedKeys, readAutoKeys } from './auto-keys.js';
import { KeySourceCache } from './auto-key-cache.js';
import type { SourceFacts, SourceRegistrationDeclaration } from './auto-key-analysis.js';
import type { AutoIncludeKeys } from './auto-keys.js';
import type { ImportResolver } from './auto-key-modules.js';
import { baseCatalogKeys } from './build-keys.js';
import { scanCatalogsStrict } from './catalog-files.js';
import type { SayloViteOptions } from './types.js';

export interface KeyUsageOptions extends Pick<SayloViteOptions, 'localesDir' | 'baseLocale' | 'richText'> {
  /** Project directory. Paths in the report are relative to this directory. */
  readonly root?: string;
  readonly includeKeys: AutoIncludeKeys;
  /** Resolve app-owned aliases to files in the scan. Return undefined for non-alias imports. */
  readonly resolveImport?: ImportResolver;
}

export interface KeyUsageLocation {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
}

export interface KeyUsage extends KeyUsageLocation {
  readonly key: string;
  /** A call is recognized by the analyzer. Literals and template matches are conservative selection evidence. */
  readonly kind: 'call' | 'literal' | 'template';
}

export interface KeyUsageDiagnostic {
  readonly code: 'DYNAMIC_KEY' | 'TRANSLATOR_ESCAPE' | 'UNKNOWN_KEY' | 'UNMATCHED_TEMPLATE' | 'UNSUPPORTED_SOURCE' | 'UNRESOLVED_IMPORT';
  readonly location?: KeyUsageLocation;
  readonly key?: string;
  readonly blocking: boolean;
  readonly message: string;
}

export interface KeyUsageReport {
  readonly format: 'saylo-key-usage/v1';
  readonly baseLocale: string;
  readonly files: readonly string[];
  /** May be partial when blocked. */
  readonly selectedKeys: readonly string[];
  readonly declaredDynamicKeys: readonly string[];
  readonly usages: readonly KeyUsage[];
  readonly diagnostics: readonly KeyUsageDiagnostic[];
  readonly blocked: boolean;
  /** Advisory keys outside the selection, withheld when the analysis is blocked. */
  readonly unreferencedCandidates: readonly string[];
}

export interface KeyUsageObserver {
  read(file: string, source: string): void;
  use(use: Pick<KeyUsage, 'file' | 'key' | 'kind'> & { offset: number }): void;
  issue(issue: Omit<KeyUsageDiagnostic, 'location'> & { file?: string; offset?: number }): void;
  declaration?(file: string, declaration: SourceRegistrationDeclaration): void;
  modules?(sources: readonly SourceFacts[], resolved: ReadonlyMap<string, string>): void;
}

type LocatedDeclaration = SourceRegistrationDeclaration & { readonly location: KeyUsageLocation };
type LocatedDependency = { readonly specifier?: string; readonly location: KeyUsageLocation };
interface KeyUsageDependencies {
  readonly modules: readonly { file: string; imports: readonly LocatedDependency[] }[];
  readonly resolved: ReadonlyMap<string, string>;
}

function lineLocator(source: string) {
  const starts = [0, ...Array.from(source.matchAll(/\r\n|[\n\r\u2028\u2029]/g), match => match.index + match[0].length)];
  return (offset: number) => {
    let left = 0, right = starts.length;
    while (left + 1 < right) {
      const middle = Math.floor((left + right) / 2);
      if (starts[middle]! <= offset) left = middle;
      else right = middle;
    }
    return { line: left + 1, column: offset - starts[left]! + 1 };
  };
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const compareLocation = (a?: KeyUsageLocation, b?: KeyUsageLocation) => compare(a?.file ?? '', b?.file ?? '') ||
  (a?.line ?? 0) - (b?.line ?? 0) || (a?.column ?? 0) - (b?.column ?? 0);
const keySourceCache = new KeySourceCache();

/** Run the selector without bundling an app, generating types or writing catalogs. */
export async function inspectKeyUsage(options: KeyUsageOptions): Promise<KeyUsageReport> {
  return (await scanKeyUsage(options)).report;
}

export async function scanKeyUsage(options: KeyUsageOptions,
  { moduleCache, onRead, collectDeclarations = false, collectModules = false }:
  { moduleCache?: KeySourceCache; onRead?: KeyUsageObserver['read']; collectDeclarations?: boolean; collectModules?: boolean } = {}) {
  const config = readAutoKeys(options.includeKeys);
  if (!config) throw new TypeError('inspectKeyUsage requires automatic includeKeys options.');
  const root = await realpath(options.root ?? process.cwd());
  const baseLocale = Intl.getCanonicalLocales(options.baseLocale)[0];
  if (!baseLocale) throw new RangeError('baseLocale must not be empty.');
  const input = await scanCatalogsStrict(path.resolve(root, options.localesDir), options.richText);
  const { files } = input;
  const catalogs = files.map(file => file.catalog);
  validateStoreCatalogs({ baseLocale, locale: baseLocale, catalogs });

  const relative = (file: string) => path.relative(root, file).split(path.sep).join('/');
  const locators = new Map<string, ReturnType<typeof lineLocator>>();
  const location = (file: string, offset?: number): KeyUsageLocation => ({ file: relative(file),
    ...(offset === undefined ? {} : locators.get(file)?.(offset)) });
  const usages = new Map<string, KeyUsage>();
  const diagnostics = new Map<string, KeyUsageDiagnostic>();
  const declarations: LocatedDeclaration[] = [];
  let dependencies: KeyUsageDependencies | undefined;
  const observer: KeyUsageObserver = {
    read(file, source) { locators.set(file, lineLocator(source)); onRead?.(file, source); },
    use({ file, offset, key, kind }) {
      const usage = { ...location(file, offset), key, kind };
      usages.set(JSON.stringify(usage), usage);
    },
    issue({ file, offset, message, ...details }) {
      const issue = { ...details, ...(file ? { location: location(file, offset) } : {}),
        message: file ? message.replaceAll(file, relative(file)) : message };
      diagnostics.set(JSON.stringify(issue), issue);
    },
  };
  if (collectDeclarations) observer.declaration = (file, declaration) => {
    declarations.push({ ...declaration, location: location(file, declaration.offset) });
  };
  if (collectModules) observer.modules = (sources, resolved) => {
    dependencies = { resolved, modules: sources.map(({ file, dependencies }) => ({ file,
      imports: (dependencies ?? []).map(({ specifier, offset }) =>
        ({ ...(specifier === undefined ? {} : { specifier }), location: location(file, offset) })),
    })) };
  };
  // Registration needs fresh reads for the exact preview/apply guards.
  const selectedKeys = await findIncludedKeys(root, catalogs, baseLocale, config, undefined, options.resolveImport, observer,
    onRead || collectDeclarations ? undefined : collectModules ? moduleCache : keySourceCache);
  const blocked = [...diagnostics.values()].some(issue => issue.blocking);
  const selected = new Set(selectedKeys);
  const report: KeyUsageReport = { format: 'saylo-key-usage/v1', baseLocale, files: [...locators.keys()].map(relative).sort(), selectedKeys,
    declaredDynamicKeys: [...new Set(config.dynamicKeys)].sort(), blocked,
    usages: [...usages.values()].sort((a, b) => compareLocation(a, b) || compare(a.key, b.key) || compare(a.kind, b.kind)),
    diagnostics: [...diagnostics.values()].sort((a, b) => compareLocation(a.location, b.location) ||
      compare(a.code, b.code) || compare(a.key ?? '', b.key ?? '') || compare(a.message, b.message)),
    unreferencedCandidates: blocked ? [] : [...baseCatalogKeys(catalogs, baseLocale)].filter(key => !selected.has(key)).sort() };
  return { root, input, report, dependencies, declarations: declarations.sort((a, b) => compareLocation(a.location, b.location)) };
}
