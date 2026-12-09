import { applyReviewApprovals, checkSelectedApprovals, readReviewApprovals } from './catalog-approvals.js';
import { inspectProject, reportIssues } from './catalog-audit.js';
import type { CatalogIssue } from './catalog-audit.js';
import { catalogMessageKeys, readMessageRegistry } from './message-registry.js';
import type { MessageRegistry } from './message-registry.js';
export { catalogMessageKeys, readMessageRegistry };
export type { MessageRegistry };
import type { CatalogFile } from './catalog-files.js';
import type { TranslationWorkIdentity } from './catalog-work-selection.js';
import type { SayloProjectConfig } from './config.js';

/** Read the configured ledgers and report approval status only for the selected translations. */
export async function inspectSelectedTranslationApprovals(config: SayloProjectConfig, selection: readonly TranslationWorkIdentity[]) {
  const { inspection, report } = await inspectProject(config);
  const registry = config.messageRegistry === undefined ? undefined : await readMessageRegistry(config.messageRegistry,
    catalogMessageKeys(inspection, config.baseLocale));
  const ledger = config.reviews === undefined ? undefined : await readReviewApprovals(config.reviews, config.baseLocale, true, registry);
  return checkSelectedApprovals(inspection, report, selection, ledger?.approvals);
}

export class TranslationReviewError extends Error {
  constructor(readonly diagnostics: readonly CatalogIssue[]) {
    super(diagnostics.map(issue => `${issue.sourceName} [${issue.id}]: ${issue.code}: ${issue.message}`).join('\n'));
    this.name = 'TranslationReviewError';
  }
}

/** Check the same parsed catalogs that will be built; completeness is the caller's separate prerequisite. */
export async function requireReviewedTranslations(files: readonly CatalogFile[], baseLocale: string, reviews: string, registry?: MessageRegistry): Promise<void> {
  const ledger = await readReviewApprovals(reviews, baseLocale, false, registry);
  const locales = [...new Set(files.map(file => file.catalog.locale))].sort();
  const report = applyReviewApprovals({ files }, reportIssues(baseLocale, locales, []), ledger.approvals);
  if (report.diagnostics.length) throw new TranslationReviewError(report.diagnostics);
}
