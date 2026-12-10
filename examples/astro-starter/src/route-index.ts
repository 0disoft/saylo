import type { APIRoute } from 'astro';
import { inspectArticleContent } from './lib/article-content';
import { getPublishedSite } from './lib/articles';

export const GET: APIRoute = async () => {
  const { home, localePages, articles } = await getPublishedSite();
  return Response.json({
    format: 'saylo-route-index/v1',
    origin: new URL(home.url).origin,
    pages: [
      { kind: 'home', ...home },
      ...localePages.map(page => ({ kind: 'locale', ...page.seo })),
      ...articles.map(({ entry, seo }) => ({ kind: 'article', articleId: entry.data.articleId,
        ...seo, contentSha256: inspectArticleContent(entry).revision })),
    ],
  });
};
