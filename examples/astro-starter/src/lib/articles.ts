import { getCollection, type CollectionEntry } from 'astro:content';
import { locales, type Locale } from './locales';

export interface LocalizedUrl {
  locale: Locale;
  url: string;
}

export interface PageSeo {
  url: string;
  alternates: readonly LocalizedUrl[];
}

interface Article {
  entry: CollectionEntry<'articles'>;
  url: string;
}

export interface ArticlePage extends Article {
  seo: PageSeo;
}

export interface LocalePage extends LocalizedUrl {
  articles: readonly ArticlePage[];
  seo: PageSeo;
}

export async function readArticles() {
  const entries = await getCollection('articles');
  const seenPaths = new Set<string>();
  const seenTranslations = new Set<string>();

  for (const entry of entries) {
    const { articleId, locale, slug } = entry.data;
    const routeKey = `${locale}/${slug.toLowerCase().normalize('NFC')}`;
    const translationKey = `${articleId}/${locale}`;
    if (seenPaths.has(routeKey)) throw new Error(`Duplicate article URL: ${articlePath(locale, slug)}`);
    if (seenTranslations.has(translationKey)) throw new Error(`Duplicate article translation: ${translationKey}`);
    seenPaths.add(routeKey);
    seenTranslations.add(translationKey);
  }
  return entries;
}

const articlePath = (locale: Locale, slug: string) => `/${locale}/articles/${encodeURIComponent(slug)}/`;

export async function getPublishedSite() {
  const entries = await readArticles();
  if (import.meta.env.SAYLO_STRICT_PUBLICATION === true) {
    const { requirePublication } = await import('./publication');
    await requirePublication(entries);
  }
  const absolute = (path: string) => new URL(path, import.meta.env.SITE).href;
  const byArticle = new Map<string, Article[]>();

  for (const entry of entries) {
    const { articleId, locale, slug, draft } = entry.data;
    if (draft) continue;

    const group = byArticle.get(articleId) ?? [];
    group.push({ entry, url: absolute(articlePath(locale, slug)) });
    byArticle.set(articleId, group);
  }

  const articlesByLocale = new Map<Locale, ArticlePage[]>(locales.map(locale => [locale, []]));
  for (const [, group] of [...byArticle].sort(([left], [right]) => left.localeCompare(right, 'en'))) {
    const alternates = group
      .map(({ entry, url }) => ({ locale: entry.data.locale, url }))
      .sort((left, right) => locales.indexOf(left.locale) - locales.indexOf(right.locale));
    for (const article of group) {
      articlesByLocale.get(article.entry.data.locale)!.push({ ...article, seo: { url: article.url, alternates } });
    }
  }

  const indexes = locales.filter(locale => articlesByLocale.get(locale)!.length)
    .map(locale => ({ locale, url: absolute(`/${locale}/`) }));
  const localePages: LocalePage[] = indexes.map(index => ({
    ...index,
    articles: articlesByLocale.get(index.locale)!,
    seo: { url: index.url, alternates: indexes },
  }));
  const articles = localePages.flatMap(page => page.articles);
  const home: PageSeo = { url: absolute('/'), alternates: [] };
  return { home, localePages, articles };
}
