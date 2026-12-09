import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { CollectionEntry } from 'astro:content';
import { loadProjectConfig } from '@0disoft/saylo-typegen/config';
import { inspectSelectedTranslationApprovals } from '@0disoft/saylo-typegen/review-check';
import { siteUiKeys } from './labels';
import { locales } from './locales';

type Article = CollectionEntry<'articles'>;
type ArticleIssue = 'body-missing' | 'source-ambiguous' | 'source-missing' | 'source-draft'
  | 'source-body-missing' | 'article-review-required' | 'article-review-stale';

const requiredUi = Object.values(siteUiKeys).map(key => {
  const separator = key.indexOf(':');
  return { namespace: key.slice(0, separator), id: key.slice(separator + 1) };
});

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function inspectContent(entry: Article) {
  const body = (entry.body ?? '').replace(/\r\n?/g, '\n').trim();
  return {
    entry,
    present: body.replace(/<!--[\s\S]*?-->/g, '').trim().length > 0,
    revision: hash([entry.data.title, entry.data.description, body]),
  };
}

function inspectArticles(entries: readonly Article[], baseLocale: string) {
  const groups = new Map<string, Article[]>();
  for (const entry of entries) {
    const group = groups.get(entry.data.articleId) ?? [];
    group.push(entry);
    groups.set(entry.data.articleId, group);
  }

  return [...groups].sort(([left], [right]) => left.localeCompare(right, 'en')).flatMap(([articleId, group]) => {
    group.sort((left, right) => locales.indexOf(left.data.locale) - locales.indexOf(right.data.locale));
    const published = group.filter(entry => !entry.data.draft);
    const declarations = new Set(published.map(entry => entry.data.sourceLocale).filter(locale => locale !== undefined));
    const base = group.find(entry => entry.data.locale === baseLocale);
    const defaultSource = declarations.size > 1 ? undefined : [...declarations][0] ?? base?.data.locale ??
      (published.length === 1 ? published[0].data.locale : group.length === 1 ? group[0].data.locale : undefined);
    const content = new Map(group.map(entry => [entry.data.locale, inspectContent(entry)]));

    return group.map(entry => {
      const { locale, draft, reviewedRevision } = entry.data;
      const ambiguous = declarations.size > 1 && !draft;
      const sourceLocale = ambiguous ? undefined : entry.data.sourceLocale ?? defaultSource;
      const issues: ArticleIssue[] = [];
      const current = content.get(locale)!;
      if (!current.present) issues.push('body-missing');
      const sourceContent = sourceLocale === undefined ? undefined : content.get(sourceLocale);
      const sourceRevision = sourceContent?.revision;
      let reviewRevision: string | undefined;
      if (sourceLocale === undefined) issues.push('source-ambiguous');
      else if (!sourceContent) issues.push('source-missing');
      else if (sourceContent.entry !== entry) {
        if (sourceContent.entry.data.draft && !draft) issues.push('source-draft');
        if (!sourceContent.present) issues.push('source-body-missing');
        if (current.present && sourceContent.present) {
          reviewRevision = hash(['saylo-article-review/v1', articleId, sourceLocale, sourceRevision, locale, current.revision]);
          if (reviewedRevision === undefined) issues.push('article-review-required');
          else if (reviewedRevision !== reviewRevision) issues.push('article-review-stale');
        }
      }
      return { articleId, locale, file: entry.id, draft, sourceLocale, sourceRevision, reviewRevision, reviewedRevision, issues };
    });
  });
}

export async function createPublicationReport(entries: readonly Article[]) {
  const configFile: string = import.meta.env.SAYLO_PROJECT_CONFIG;
  const config = loadProjectConfig(configFile);
  const reviews = config.reviews ?? resolve(dirname(configFile), 'reviews.json');
  const articles = inspectArticles(entries, config.baseLocale);
  const publishedLocales = new Set(articles.filter(article => !article.draft).map(article => article.locale));
  const selection = locales.filter(locale => locale !== config.baseLocale && publishedLocales.has(locale))
    .flatMap(locale => requiredUi.map(key => ({ locale, ...key })));
  const uiApprovals = selection.length
    ? await inspectSelectedTranslationApprovals({ ...config, reviews }, selection)
    : { passed: true, entries: [] };
  const blocked = articles.some(article => !article.draft && article.issues.length > 0) || !uiApprovals.passed;
  return { format: 'saylo-publication-report/v1', blocked, articles, uiApprovals };
}

let publicationCheck: Promise<void> | undefined;

export function requirePublication(entries: readonly Article[]) {
  return publicationCheck ??= createPublicationReport(entries).then(report => {
    if (!report.blocked) return;
    const issues = report.articles.filter(article => !article.draft && article.issues.length)
      .map(article => `${article.articleId}/${article.locale} ${article.issues.join(', ')}`);
    const ui = report.uiApprovals.entries.filter(entry => entry.status !== 'approved')
      .map(entry => `${entry.locale} ${entry.namespace}:${entry.id} ${entry.status}`);
    throw new Error(['Saylo publication check failed. Run npm run publication:report.', ...issues, ...ui].join('\n'));
  });
}
