import type { APIRoute } from 'astro';
import { getPublishedSite } from '../lib/articles';

const xmlEscapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const escapeXml = (value: string) =>
  value.replace(/[&<>"']/g, character => xmlEscapes[character as keyof typeof xmlEscapes]);

export const GET: APIRoute = async () => {
  const { home, localePages, articles } = await getPublishedSite();
  const pages = [home, ...localePages.map(page => page.seo), ...articles.map(article => article.seo)];
  const entries = pages.map(({ url, alternates }) => [
    '  <url>',
    `    <loc>${escapeXml(url)}</loc>`,
    ...alternates.map(link =>
      `    <xhtml:link rel="alternate" hreflang="${escapeXml(link.locale)}" href="${escapeXml(link.url)}" />`),
    '  </url>',
  ].join('\n'));
  return new Response([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...entries,
    '</urlset>',
    '',
  ].join('\n'), { headers: { 'content-type': 'application/xml; charset=utf-8' } });
};
