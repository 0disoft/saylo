import type { ParsedCatalog } from '@0disoft/saylo-core';
import { applyReviewApprovals } from './catalog-approvals.js';
import type { ApprovalFile } from './catalog-approvals.js';
import type { CatalogCheckReport, CatalogIssue } from './catalog-audit.js';
import type { CatalogInspection } from './catalog-files.js';
import type { CatalogReviewBaseline } from './catalog-review.js';
import { isBlockingIssue } from './catalog-sync.js';
import { createTranslationWorkContext } from './catalog-work-context.js';
import { catalogPairKey, catalogSourceHashes, createCatalogWorkIndex } from './catalog-work-index.js';
import type { CatalogWorkIndex } from './catalog-work-index.js';
import { renderTranslationWorkEntry } from './catalog-workfile.js';
import type { TranslationWorkEntry, TranslationWorkfile } from './catalog-workfile.js';
import type { TranslationMetadata } from './translation-metadata.js';

const ordered = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

interface CatalogWork {
  readonly base: ParsedCatalog;
  readonly translation: ParsedCatalog | undefined;
  readonly entries: readonly TranslationWorkEntry[];
}

/** Reuse only derived data from parsed catalog identities, never the on-disk inspection or write guards. */
export function createReviewCatalogPreparation() {
  const hashes = new WeakMap<ParsedCatalog, ReturnType<typeof catalogSourceHashes>>();
  let approvalEvidence: string | undefined;
  let approvals = new WeakMap<ParsedCatalog, WeakMap<ParsedCatalog, readonly CatalogIssue[]>>();
  let metadataEvidence: string | undefined;
  let workPairs = new Map<string, CatalogWork>();

  function index(inspection: CatalogInspection, baseLocale: string) {
    return createCatalogWorkIndex(inspection.files, baseLocale, catalog => {
      const saved = hashes.get(catalog);
      if (saved) return saved;
      const fresh = catalogSourceHashes(catalog);
      hashes.set(catalog, fresh);
      return fresh;
    });
  }

  function report(inspection: CatalogInspection, analyzed: CatalogCheckReport, ledger: ApprovalFile, workIndex: CatalogWorkIndex,
    baseline: CatalogReviewBaseline | undefined) {
    const evidence = JSON.stringify([ledger.source, ledger.managed?.registry.guard.source ?? null, baseline ?? null]);
    if (approvalEvidence !== evidence) {
      approvalEvidence = evidence;
      approvals = new WeakMap();
    }
    return applyReviewApprovals(inspection, analyzed, ledger.approvals, workIndex, { baseline, catalogIssues(base, translation, build) {
      let byTranslation = approvals.get(base);
      if (!byTranslation) { byTranslation = new WeakMap(); approvals.set(base, byTranslation); }
      const cached = byTranslation.get(translation);
      if (cached) return cached;
      const issues = build();
      byTranslation.set(translation, issues);
      return issues;
    } });
  }

  function work(analyzed: CatalogCheckReport, workIndex: CatalogWorkIndex, metadata: TranslationMetadata | undefined,
    reuse: boolean): TranslationWorkfile | undefined {
    if (analyzed.diagnostics.some(issue => issue.severity === 'error' && isBlockingIssue(issue.code))) {
      if (reuse) workPairs.clear();
      return;
    }
    const sourceHashes = workIndex.sourceHashes();
    for (const key of Object.keys(metadata?.messages ?? {}))
      if (!Object.hasOwn(sourceHashes, key)) throw new RangeError(`Unknown source key in translation metadata: ${key}`);
    if (reuse) {
      const evidence = metadata && JSON.stringify(metadata);
      if (metadataEvidence !== evidence) { metadataEvidence = evidence; workPairs.clear(); }
    }

    const next = new Map<string, CatalogWork>();
    for (const locale of analyzed.locales) {
      if (locale === analyzed.baseLocale) continue;
      for (const [namespace, base] of workIndex.bases) {
        const key = catalogPairKey(locale, namespace);
        const translation = workIndex.pairs.get(key);
        const old = reuse ? workPairs.get(key) : undefined;
        if (old && old.base === base && old.translation === translation) next.set(key, old);
        else {
          // The editor has always used an empty ledger to include every base message for each target.
          const ids = Object.keys(base.messages).map(id => [id, JSON.stringify(id)] as const)
            .sort(([, a], [, b]) => ordered(a, b)).map(([id]) => id);
          const entries = ids.map(id => {
            const baseMessage = base.messages[id]!;
            const translated = translation?.messages[id]?.source ?? null;
            const sourceKey = `${namespace}:${id}`;
            return renderTranslationWorkEntry({ locale, namespace, id, baseSource: baseMessage.source,
              action: translated === null ? 'add' : 'review', translation: translated }, sourceHashes[sourceKey]!,
              createTranslationWorkContext(baseMessage, metadata ? metadata.messages[sourceKey] ?? null : undefined));
          });
          next.set(key, { base, translation, entries });
        }
      }
    }
    if (reuse) workPairs = next;
    const entries = [...next.keys()].sort(ordered).flatMap(key => next.get(key)!.entries);
    return { format: metadata ? 'saylo-translation-work/v3' : 'saylo-translation-work/v2', baseLocale: analyzed.baseLocale, entries };
  }

  return { index, report, work };
}
