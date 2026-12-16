import { CatalogError, createBaseSchema, validateTranslation } from '@0disoft/saylo-core';
import type { CatalogDiagnostic, DiagnosticCode } from '@0disoft/saylo-core';
import { inspectCatalogs } from './catalog-files.js';
import type { CatalogInspection, CatalogScanOptions } from './catalog-files.js';
import type { SayloProjectConfig } from './config.js';
import { catalogValidation, unknownRichTextKeys } from './catalog-validation.js';

export type CatalogIssue = Omit<CatalogDiagnostic, 'code'> & {
  readonly code: DiagnosticCode | 'MISSING_BASE_CATALOG' | 'UNKNOWN_RICH_POLICY' | 'SOURCE_CHANGED' | 'SOURCE_ADDED' | 'TRANSLATION_CHANGED' | 'REVIEW_REQUIRED';
  readonly severity: 'error' | 'warning';
};
export interface CatalogCheckReport {
  readonly format: 'saylo-check/v1';
  readonly baseLocale: string;
  readonly locales: readonly string[];
  readonly reviewTracking: 'not-configured' | 'baseline' | 'approvals' | 'baseline-and-approvals';
  readonly summary: { readonly errors: number; readonly warnings: number };
  readonly diagnostics: readonly CatalogIssue[];
}

export function reportIssues(baseLocale: string, locales: readonly string[], diagnostics: readonly CatalogIssue[]): CatalogCheckReport {
  const issues = [...diagnostics].sort((a, b) => {
    const left = JSON.stringify([a.sourceName, a.id ?? '', a.code, a.argument ?? '']);
    const right = JSON.stringify([b.sourceName, b.id ?? '', b.code, b.argument ?? '']);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return { format: 'saylo-check/v1', baseLocale, locales, reviewTracking: 'not-configured',
    summary: { errors: issues.filter(issue => issue.severity === 'error').length,
      warnings: issues.filter(issue => issue.severity === 'warning').length }, diagnostics: issues };
}

/** Pure schema/completeness analysis over one consistent, read-only disk inspection. */
export function analyzeCatalogs(config: SayloProjectConfig, input: CatalogInspection, validated?:CatalogScanOptions["validated"]): CatalogCheckReport {
  const baseLocale = config.baseLocale;
  const diagnostics: CatalogIssue[] = input.diagnostics.map(diagnostic => ({ ...diagnostic, severity: 'error' }));
  const { catalogs, bases, targets, baseUnavailable, missingTranslations } = catalogValidation(input, config);
  const schemas = new Map([...bases].map(([namespace, catalog]) => [namespace, createBaseSchema(catalog)]));
  if (!bases.size && !baseUnavailable.size) {
    diagnostics.push({ code: 'MISSING_BASE_CATALOG', severity: 'error', locale: baseLocale, namespace: '',
      sourceName: input.localeDirectories.get(baseLocale) ?? baseLocale, message: 'The base locale must contain at least one catalog.' });
  }
  for (const { namespace, id } of unknownRichTextKeys(bases, config.richText, baseUnavailable)) {
    diagnostics.push({ code: 'UNKNOWN_RICH_POLICY', severity: 'error', locale: baseLocale, namespace,
      ...(id === undefined ? {} : { id }),
      sourceName: `${input.localeDirectories.get(baseLocale) ?? baseLocale}/${namespace}.json`,
      message: id === undefined ? 'Rich text policy references a namespace absent from the base catalogs.'
        : 'Rich text policy references a message absent from the base catalogs.' });
  }
  for (const catalog of catalogs) {
    if (catalog.locale === baseLocale || baseUnavailable.has(catalog.namespace)) continue;
    const schema = schemas.get(catalog.namespace);
    if (!schema) {
      diagnostics.push({ code: 'NAMESPACE_MISMATCH', severity: 'error', locale: catalog.locale, namespace: catalog.namespace,
        sourceName: catalog.sourceName, message: 'Translation namespace has no base catalog.' });
      continue;
    }
    const base=bases.get(catalog.namespace)!;
    if(validated?.get(catalog)===base)continue;
    try { validateTranslation(schema, catalog); validated?.set(catalog,base); }
    catch (error) {
      if (!(error instanceof CatalogError)) throw error;
      diagnostics.push(...error.diagnostics.map(diagnostic => ({ ...diagnostic, severity: 'error' as const })));
    }
  }
  for (const issue of missingTranslations()) {
    const { code, locale, namespace } = issue;
    const sourceName = `${input.localeDirectories.get(locale) ?? locale}/${namespace}.json`;
    if (code === 'MISSING_NAMESPACE') diagnostics.push({ code, severity: 'error', locale, namespace, sourceName,
      message: 'Translation namespace is missing.' });
    else diagnostics.push({ code, severity: 'error', locale, namespace, sourceName, id: issue.id,
      message: 'Translation message is missing.' });
  }
  return reportIssues(baseLocale, [baseLocale, ...targets], diagnostics);
}

export async function inspectProject(config: SayloProjectConfig,
  options: CatalogScanOptions = {}): Promise<{ inspection: CatalogInspection; report: CatalogCheckReport }> {
  const inspection = await inspectCatalogs(config.localesDir, config.richText, options);
  options.signal?.throwIfAborted();
  return { inspection, report: analyzeCatalogs(config, inspection, options.validated) };
}
