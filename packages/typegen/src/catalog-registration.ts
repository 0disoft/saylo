import path from 'node:path';
import { CatalogError, parseCatalog, validateStoreCatalogs } from '@0disoft/saylo-core';
import { writeCatalogEdits } from './catalog-apply.js';
import type { CatalogFile, CatalogInspection } from './catalog-files.js';
import type { ImportFile, ImportGuard } from './catalog-import.js';
import { editCatalogJson } from './catalog-json-edit.js';
import type { SayloProjectConfig } from './config.js';

export { TranslationApplyError as CatalogRegistrationWriteError } from './catalog-apply.js';

export interface BaseCatalogAddition {
  readonly key: string;
  readonly source: string;
}

export interface BaseCatalogRegistration {
  readonly root: string;
  readonly files: readonly ImportFile[];
  readonly guards: readonly ImportGuard[];
  readonly diagnostics: readonly { readonly code: string; readonly message: string; readonly key?: string }[];
}

/** Stage add-only edits to existing base catalog files and validate the full catalog contract. */
export function planBaseCatalogRegistration(input: CatalogInspection,
  config: Pick<SayloProjectConfig, 'baseLocale' | 'richText'>, additions: readonly BaseCatalogAddition[]): BaseCatalogRegistration {
  const { baseLocale, richText } = config;
  const bases = new Map(input.files.filter(file => file.catalog.locale === baseLocale).map(file => [file.catalog.namespace, file]));
  const patches = new Map<CatalogFile, Record<string, string>>();
  const diagnostics: BaseCatalogRegistration['diagnostics'][number][] = [];
  for (const { key, source } of additions) {
    const [namespace, id, extra] = key.split(':');
    const base = namespace === undefined ? undefined : bases.get(namespace);
    if (!id || extra !== undefined || !base) {
      diagnostics.push({ code: 'NO_BASE_CATALOG', message: 'The key must name an existing base catalog namespace.', key });
      continue;
    }
    let patch = patches.get(base);
    if (!patch) { patch = Object.create(null) as Record<string, string>; patches.set(base, patch); }
    if (Object.hasOwn(base.catalog.messages, id) || Object.hasOwn(patch, id)) {
      diagnostics.push({ code: 'KEY_EXISTS', message: 'Registration can only add a key once.', key });
      continue;
    }
    patch[id] = source;
  }

  const files: ImportFile[] = [];
  const replacements = new Map<CatalogFile, CatalogFile['catalog']>();
  try {
    for (const [base, patch] of patches) {
      const namespace = base.catalog.namespace;
      const sourceName = path.relative(input.root, base.file).split(path.sep).join('/');
      const nextSource = editCatalogJson(base.source, patch);
      const catalog = parseCatalog(nextSource, { locale: baseLocale, namespace, sourceName,
        richText: richText && Object.hasOwn(richText, namespace) ? richText[namespace] : undefined }, base.catalog);
      if (Object.keys(catalog.messages).length !== Object.keys(base.catalog.messages).length + Object.keys(patch).length ||
          Object.entries(base.catalog.messages).some(([id, previous]) => catalog.messages[id]?.source !== previous.source) ||
          Object.entries(patch).some(([id, source]) => catalog.messages[id]?.source !== source)) {
        diagnostics.push({ code: 'INVALID_EDIT', message: `${sourceName}: registration did not preserve the existing catalog.` });
        continue;
      }
      replacements.set(base, catalog);
      files.push({ file: base.file, baseFile: base.file, sourceName, source: base.source, nextSource });
    }
    validateStoreCatalogs({ baseLocale, locale: baseLocale,
      catalogs: input.files.map(file => replacements.get(file) ?? file.catalog) });
  } catch (error) {
    if (!(error instanceof CatalogError)) throw error;
    for (const issue of error.diagnostics) {
      diagnostics.push({ code: issue.code, message: `${issue.sourceName}: ${issue.message}`,
        ...(issue.id === undefined ? {} : { key: `${issue.namespace}:${issue.id}` }) });
    }
  }
  return { root: input.root, files, diagnostics,
    guards: input.files.map(({ file, source }) => ({ file, source })) };
}

export function applyBaseCatalogRegistration(plan: BaseCatalogRegistration, assertInputs: () => void): Promise<readonly string[]> {
  if (plan.diagnostics.length) throw new Error('Cannot apply a blocked catalog registration.');
  return writeCatalogEdits(plan, { assertInputs }, 'Catalog registration');
}
