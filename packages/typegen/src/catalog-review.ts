import { readFile } from 'node:fs/promises';
import type { MessageRegistry } from './message-registry.js';
import type { CatalogInspection } from './catalog-files.js';
import { reportIssues } from './catalog-audit.js';
import type { CatalogCheckReport, CatalogIssue } from './catalog-audit.js';
import { createCatalogWorkIndex } from './catalog-work-index.js';

export { reviewSourceHash } from './catalog-work-index.js';

/** Explicit comparison checkpoint, not a claim that translations have been approved. */
export interface CatalogReviewBaseline {
  readonly format: 'saylo-review-baseline/v1';
  readonly baseLocale: string;
  readonly messages: Readonly<Record<string, string>>;
}

export function createReviewBaseline(input: Pick<CatalogInspection, 'files'>, baseLocale: string,
  index = createCatalogWorkIndex(input.files, baseLocale)): CatalogReviewBaseline {
  return { format: 'saylo-review-baseline/v1', baseLocale, messages: index.sourceHashes() };
}

export function encodeManagedBaseline(baseline: CatalogReviewBaseline, registry: MessageRegistry) {
  const messages = Object.fromEntries(Object.entries(baseline.messages).flatMap(([key, hash]) => {
    const identity = registry.byKey.get(key);
    return identity ? [[identity, hash]] : [];
  }));
  return { ...baseline, format: 'saylo-review-baseline/v2', projectId: registry.document.projectId, messages };
}

export async function readReviewBaseline(filename: string, baseLocale: string, registry?: MessageRegistry): Promise<CatalogReviewBaseline> {
  let value: CatalogReviewBaseline;
  try { value = JSON.parse((await readFile(filename, 'utf8')).replace(/^\uFEFF/, '')) as CatalogReviewBaseline; }
  catch (cause) { throw new Error(`Unable to read review baseline: ${filename}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }); }
  if (registry) {
    const managed = value as Omit<CatalogReviewBaseline, 'format'> & { format: string; projectId: string };
    if (!managed || managed.format !== 'saylo-review-baseline/v2' || managed.projectId !== registry.document.projectId ||
        managed.baseLocale !== baseLocale || !managed.messages || typeof managed.messages !== 'object' ||
        Array.isArray(managed.messages) || Object.keys(managed).length !== 4)
      throw new TypeError('Expected a managed baseline for this project.');
    const messages = Object.create(null) as Record<string, string>;
    for (const [id, hash] of Object.entries(managed.messages)) {
      if (!registry.byId.has(id) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
        throw new TypeError('Invalid managed baseline message hash.');
      const key = registry.byId.get(id);
      if (key !== null && key !== undefined) messages[key] = hash;
    }
    value = { format: 'saylo-review-baseline/v1', baseLocale, messages };
  }
  if (!value || value.format !== 'saylo-review-baseline/v1' || value.baseLocale !== baseLocale ||
      !value.messages || typeof value.messages !== 'object' || Array.isArray(value.messages) ||
      Object.keys(value).some(name => !['format', 'baseLocale', 'messages'].includes(name))) throw new TypeError('Invalid review baseline format or base locale.');
  for (const [key, hash] of Object.entries(value.messages)) {
    const separator = key.indexOf(':');
    const namespace = key.slice(0, separator);
    if (separator <= 0 || separator === key.length - 1 || key.indexOf(':', separator + 1) !== -1 || namespace === '.' || namespace === '..' ||
        /[/\\\x00-\x1f]/.test(namespace) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
      throw new TypeError('Invalid review baseline message hash.');
  }
  return value;
}

export function compareReviewBaseline(input: CatalogInspection, report: CatalogCheckReport, baseline: CatalogReviewBaseline,
  index = createCatalogWorkIndex(input.files, report.baseLocale)): CatalogCheckReport {
  const current = index.sourceHashes();
  const targets = new Set(report.locales.filter(locale => locale !== report.baseLocale));
  const diagnostics: CatalogIssue[] = [...report.diagnostics];
  for (const { catalog } of input.files) {
    if (!targets.has(catalog.locale)) continue;
    for (const [id, message] of Object.entries(catalog.messages)) {
      const key = `${catalog.namespace}:${id}`;
      if (!Object.hasOwn(current, key) || baseline.messages[key] === current[key]) continue;
      diagnostics.push({ code: Object.hasOwn(baseline.messages, key) ? 'SOURCE_CHANGED' : 'SOURCE_ADDED', severity: 'warning',
        locale: catalog.locale, namespace: catalog.namespace, id, sourceName: catalog.sourceName, position: message.position,
        message: 'Base text or rich contract differs from the comparison checkpoint; review the existing translation.' });
    }
  }
  return { ...reportIssues(report.baseLocale, report.locales, diagnostics), reviewTracking: 'baseline' };
}
