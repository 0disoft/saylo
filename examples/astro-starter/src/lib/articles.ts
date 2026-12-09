import { getCollection, type CollectionEntry } from 'astro:content';
import { locales, publicationRoutes } from './locales';

export interface LocalizedUrl {
  readonly locale: string;
  readonly url: string;
}

export interface PageSeo extends LocalizedUrl {
  readonly alternates: readonly LocalizedUrl[];
}

interface Article {
  readonly entry: CollectionEntry<'articles'>;
  readonly url: string;
  readonly params: Readonly<{ locale: string; section: string; slug: string }>;
  readonly localeUrl: string;
}

export interface ArticlePage extends Article {
  readonly seo: PageSeo;
}

export interface LocalePage extends LocalizedUrl {
  readonly params: Readonly<{ locale: string }>;
  readonly articles: readonly ArticlePage[];
  readonly seo: PageSeo;
}

const localePath = (prefix: string) => `/${prefix}/`;
const articleParams = (locale: string, slug: string) => ({
  locale: publicationRoutes.prefixes[locale],
  section: publicationRoutes.articleSegment,
  slug,
});
const articlePath = ({ locale, section, slug }: ReturnType<typeof articleParams>) =>
  `${localePath(locale)}${section}/${encodeURIComponent(slug)}/`;
const absolute = (path: string) => new URL(path, import.meta.env.SITE).href;
const alternate = (locale: string, url: string): LocalizedUrl => Object.freeze({ locale, url });

async function loadArticles() {
  const entries = await getCollection('articles');
  const seenPaths = new Set<string>();
  const seenTranslations = new Set<string>();

  for (const entry of entries) {
    const { articleId, locale, slug } = entry.data;
    const routeKey = articlePath(articleParams(locale, slug.toLowerCase().normalize('NFC')));
    const translationKey = `${articleId}/${locale}`;
    if (seenPaths.has(routeKey)) throw new Error(`Duplicate article URL: ${articlePath(articleParams(locale, slug))}`);
    if (seenTranslations.has(translationKey)) throw new Error(`Duplicate article translation: ${translationKey}`);
    seenPaths.add(routeKey);
    seenTranslations.add(translationKey);
  }

  return Object.freeze(entries);
}

let buildArticles: ReturnType<typeof loadArticles> | undefined;
export function readArticles() {
  return import.meta.env.SAYLO_PRERENDER === true ? (buildArticles ??= loadArticles()) : loadArticles();
}

async function createPublishedSite() {
  const entries = await readArticles();
  if (import.meta.env.SAYLO_STRICT_PUBLICATION === true) {
    const { requirePublication } = await import('./publication');
    await requirePublication(entries);
  }
  const byArticle = new Map<string, Article[]>();
  for (const entry of entries) {
    const { articleId, locale, slug, draft } = entry.data;
    if (draft) continue;

    const params = Object.freeze(articleParams(locale, slug));
    const group = byArticle.get(articleId) ?? [];
    group.push({ entry, params, url: absolute(articlePath(params)), localeUrl: localePath(params.locale) });
    byArticle.set(articleId, group);
  }

  const articlesByLocale = new Map<string, ArticlePage[]>(locales.map(locale => [locale, []]));
  for (const [, group] of [...byArticle].sort(([left], [right]) => left.localeCompare(right, 'en'))) {
    const alternates = Object.freeze(group
      .map(({ entry, url }) => alternate(entry.data.locale, url))
      .sort((left, right) => locales.indexOf(left.locale) - locales.indexOf(right.locale)));
    for (const article of group) {
      articlesByLocale.get(article.entry.data.locale)!.push(Object.freeze({
        ...article, seo: Object.freeze({ locale: article.entry.data.locale, url: article.url, alternates }),
      }));
    }
  }

  const indexes = Object.freeze(locales.filter(locale => articlesByLocale.get(locale)!.length)
    .map(locale => alternate(locale, absolute(localePath(publicationRoutes.prefixes[locale])))));
  const localePages: readonly LocalePage[] = Object.freeze(indexes.map(index => Object.freeze({
    ...index,
    params: Object.freeze({ locale: publicationRoutes.prefixes[index.locale] }),
    articles: Object.freeze(articlesByLocale.get(index.locale)!),
    seo: Object.freeze({ ...index, alternates: indexes }),
  })));
  const articles = Object.freeze(localePages.flatMap(page => page.articles));
  const home = Object.freeze({ locale: publicationRoutes.defaultLocale, url: absolute('/'), alternates: Object.freeze([]) });
  const pages = Object.freeze([home, ...localePages.map(page => page.seo), ...articles.map(article => article.seo)]);
  return Object.freeze({ home, localePages, articles, pages });
}

let buildSite: ReturnType<typeof createPublishedSite> | undefined;
export function getPublishedSite() {
  return import.meta.env.SAYLO_PRERENDER === true ? (buildSite ??= createPublishedSite()) : createPublishedSite();
}
