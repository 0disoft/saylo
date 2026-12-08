import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ParsedCatalog } from '@0disoft/saylo-core';
import { analyzeSource, resolveAliases, isTranslator } from './auto-key-analysis.js';
import { mapFileTasks } from './catalog-files.js';
import { resolveModuleImports } from './auto-key-modules.js';
import { compileTemplateKey } from './auto-key-pattern.js';
import { baseCatalogKeys } from './build-keys.js';
import type { ImportResolver } from './auto-key-modules.js';
import type { KeyUsageObserver } from './key-usage.js';

export interface AutoIncludeKeys {
  /** Files or directories relative to Vite root. Directories are scanned recursively. */
  readonly from: readonly string[];
  /** Explicit keys used by calls whose key cannot be determined statically. */
  readonly dynamicKeys?: readonly string[];
}

const ignored = new Set(['node_modules', '.git', '.release', 'dist', 'build', '.svelte-kit', 'coverage']);
export function readAutoKeys(value: unknown): AutoIncludeKeys | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const config = value as AutoIncludeKeys;
  if (!Array.isArray(config.from) || !config.from.length || config.from.some(file => typeof file !== 'string' || !file.trim()) ||
      (config.dynamicKeys !== undefined && (!Array.isArray(config.dynamicKeys) || config.dynamicKeys.some(key => typeof key !== 'string' || !/^[^:]+:[^:]+$/.test(key)))))
    throw new TypeError('Automatic includeKeys needs nonempty from paths and optional namespace:messageId dynamicKeys.');
  return Object.freeze({ from: Object.freeze([...config.from]),
    ...(config.dynamicKeys ? { dynamicKeys: Object.freeze([...config.dynamicKeys]) } : {}) });
}

/** Conservative source selection: matching literals may retain extra keys, never execute app code. */
export async function findIncludedKeys(root: string, catalogs: readonly ParsedCatalog[], baseLocale: string, config: AutoIncludeKeys,
  onSource: (file: string) => void = () => {}, resolveImport?: ImportResolver, observer?: KeyUsageObserver): Promise<readonly string[]> {
  const available = baseCatalogKeys(catalogs, baseLocale);
  const selected = new Set(config.dynamicKeys ?? []);
  const paths = new Set<string>();
  const resolvedRoot = await realpath(root);
  const inside = (file: string) => { const relative = path.relative(resolvedRoot, file); return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep); };
  async function scan(file: string) {
    if (!inside(file)) throw new Error(`[saylo:auto-keys] Source escapes Vite root: ${file}`);
    const info = await lstat(file);
    if (info.isSymbolicLink()) throw new Error(`[saylo:auto-keys] Source symlinks are not supported: ${file}`);
    if (!inside(await realpath(file))) throw new Error(`[saylo:auto-keys] Source resolves outside Vite root: ${file}`);
    onSource(file);
    if (info.isDirectory()) {
      for (const entry of (await readdir(file, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!ignored.has(entry.name) && !entry.name.startsWith('.')) await scan(path.join(file, entry.name));
      }
    } else if (info.isFile() && /\.(?:[cm]?[jt]sx?|vue|svelte)$/.test(file) && !/\.d\.[cm]?ts$/.test(file)) paths.add(file);
  }
  for (const entry of config.from) await scan(path.resolve(resolvedRoot, entry));
  if (!paths.size) throw new Error('[saylo:auto-keys] No JavaScript, TypeScript, Vue or Svelte source files were found.');
  const scanned = await mapFileTasks([...paths], async file => {
    const source = await readFile(file, 'utf8');
    observer?.read(file, source);
    try { return analyzeSource(source, file, available, observer !== undefined); }
    catch (error) {
      if (!observer) throw error;
      observer.issue({ code: 'UNSUPPORTED_SOURCE', file, blocking: true, message: error instanceof Error ? error.message : String(error) });
    }
  });
  const sources = scanned.filter(source => source !== undefined);
  const importOffsets = observer && new Map(sources.map(source => [source.file, source.importOffsets]));
  const onUnresolved = observer && ((file: string, specifier: string, message: string) => {
    const offset = importOffsets?.get(file)?.get(specifier);
    observer.issue({ code: 'UNRESOLVED_IMPORT', file, message, blocking: true, ...(offset === undefined ? {} : { offset }) });
  });
  const aliases = resolveAliases(sources, await resolveModuleImports(sources, resolveImport, onUnresolved), onUnresolved);
  const byNamespace = new Map<string, string[]>();
  for (const key of available) {
    const namespace = key.slice(0, key.indexOf(':'));
    let keys = byNamespace.get(namespace);
    if (!keys) { keys = []; byNamespace.set(namespace, keys); }
    keys.push(key);
  }
  const matchedPatterns = new Map<string, readonly string[]>();
  const dynamic = new Set<string>();
  const blockingDynamic = !config.dynamicKeys?.length;
  for (const source of sources) {
    const file = source.file;
    const markDynamic = (code: 'DYNAMIC_KEY' | 'TRANSLATOR_ESCAPE', offset: number) => {
      dynamic.add(path.relative(root, file));
      observer?.issue({ code, file, offset, blocking: blockingDynamic,
        message: code === 'DYNAMIC_KEY' ? 'The translation key cannot be determined statically.' : 'The translator leaves the analyzed call graph.' });
    };
    for (const key of source.literals) selected.add(key);
    if (observer) for (const use of source.literalUses) observer.use({ ...use, file, kind: 'literal' });
    for (const { ref, offset } of source.escapes) if (isTranslator(ref, aliases)) {
      markDynamic('TRANSLATOR_ESCAPE', offset);
      if (!observer) break;
    }
    for (const call of source.calls) {
      const { offset } = call;
      if (call.arguments.some(ref => isTranslator(ref, aliases))) markDynamic('TRANSLATOR_ESCAPE', offset);
      if (!isTranslator(call.callee, aliases)) continue;
      if (call.key !== undefined) {
        const key = call.key;
        if (/^[^:]+:[^:]+$/.test(key)) {
          selected.add(key);
          if (observer) {
            if (available.has(key)) observer.use({ key, file, offset, kind: 'call' });
            else observer.issue({ code: 'UNKNOWN_KEY', key, file, offset, blocking: true,
              message: 'The translation key is absent from the base catalogs.' });
          }
        }
        continue;
      }
      const pieces = call.pieces;
      if (!pieces || !pieces.every((p): p is string => p !== null) || !pieces.some(p => p.length > 0)) {
        markDynamic('DYNAMIC_KEY', offset);
        continue;
      }
      const identity = JSON.stringify(pieces);
      let matched = matchedPatterns.get(identity);
      if (!matched) {
        const matches = compileTemplateKey(pieces);
        const first = pieces[0] ?? '', separator = first.indexOf(':');
        const candidates = separator >= 0 ? byNamespace.get(first.slice(0, separator)) ?? [] : available;
        matched = [...candidates].filter(candidate => matches(candidate));
        matchedPatterns.set(identity, matched);
      }
      for (const key of matched) {
        selected.add(key);
        observer?.use({ key, file, offset, kind: 'template' });
      }
      if (!matched.length) observer?.issue({ code: 'UNMATCHED_TEMPLATE', file, offset, blocking: false,
        message: 'The translation key pattern did not match any base-catalog key.' });
    }
  }
  if (!observer && dynamic.size && blockingDynamic) throw new Error(`[saylo:auto-keys] Dynamic translation keys in ${[...dynamic].join(', ')}. Supply includeKeys.dynamicKeys or use an explicit includeKeys list.`);
  if (observer) for (const key of new Set(config.dynamicKeys)) if (!available.has(key))
    observer.issue({ code: 'UNKNOWN_KEY', key, blocking: true, message: 'A declared dynamic key is absent from the base catalogs.' });
  return Object.freeze([...selected].sort());
}
