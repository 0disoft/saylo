import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse } from 'parse5';
import { SaxesParser } from 'saxes';
import { inspectAdsTxt } from './check-ads.mjs';
import { articleAds, siteOrigin } from './site-config.mjs';

const sitemapNs = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const xhtmlNs = 'http://www.w3.org/1999/xhtml';

function sitemapRows(source) {
  const rows = [];
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0, row, loc;
  parser.on('opentag', tag => {
    depth++;
    if (depth === 1 && (tag.uri !== sitemapNs || tag.local !== 'urlset')) throw new Error('Expected a sitemap urlset.');
    if (depth === 2 && tag.uri === sitemapNs && tag.local === 'url') row = { locations: [], links: [] };
    if (!row || depth !== 3) return;
    if (tag.uri === sitemapNs && tag.local === 'loc') loc = '';
    if (tag.uri === xhtmlNs && tag.local === 'link' && tag.attributes.rel?.value === 'alternate')
      row.links.push([tag.attributes.hreflang?.value, tag.attributes.href?.value]);
  });
  const append = text => { if (loc !== undefined) loc += text; };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (depth === 3 && loc !== undefined) {
      row.locations.push(loc.trim());
      loc = undefined;
    }
    if (depth === 2 && row) {
      rows.push(row);
      row = undefined;
    }
    depth--;
  });
  parser.write(source).close();
  return rows;
}

const attrs = node => Object.fromEntries((node?.attrs ?? []).map(({ name, value }) => [name, value]));

function htmlPage(source) {
  const html = parse(source).childNodes.find(node => node.tagName === 'html');
  const head = html?.childNodes.find(node => node.tagName === 'head');
  const links = (head?.childNodes ?? []).filter(node => node.tagName === 'link').map(attrs);
  const hasRel = (link, relation) => link.rel?.toLowerCase().split(/\s+/).includes(relation);
  return {
    locale: attrs(html).lang?.toLowerCase(),
    canonical: links.filter(link => hasRel(link, 'canonical')).map(link => link.href),
    links: links.filter(link => Object.hasOwn(link, 'hreflang') && hasRel(link, 'alternate')).map(link => [link.hreflang, link.href]),
  };
}

const { values } = parseArgs({ options: { live: { type: 'boolean' }, strict: { type: 'boolean' }, ads: { type: 'boolean' } } });
const origin = siteOrigin(process.env.SAYLO_SITE_URL);
const outDir = fileURLToPath(new URL('../dist/', import.meta.url));
const issues = [];
const issue = (code, details = {}) => issues.push({ code, ...details });

function pageUrl(value) {
  const url = URL.parse(value ?? '');
  return url?.origin === origin && !url.username && !url.password && !url.search && !url.hash ? url.href : undefined;
}

async function readOutput(url, file, type) {
  try {
    if (!values.live) return await readFile(file, 'utf8');
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    if (response.status === 200 && type.test(response.headers.get('content-type') ?? '')) return await response.text();
    issue(response.status === 200 ? 'unexpected-content-type' : 'http-status', { url, status: response.status });
    await response.body?.cancel();
  } catch (error) {
    issue('output-unreadable', { url, message: error.code ?? error.message });
  }
}

function alternates(links, url, source) {
  const byLocale = new Map();
  for (const [tag, raw] of links) {
    const locale = tag?.trim().toLowerCase();
    const target = pageUrl(raw);
    let validLocale = locale === 'x-default';
    if (!validLocale) {
      try { validLocale = Boolean(locale && Intl.getCanonicalLocales(locale)[0]); } catch {}
    }
    if (!validLocale || !target) issue('invalid-alternate', { url, source, locale, target: raw });
    else if (byLocale.has(locale)) issue('duplicate-hreflang', { url, source, locale });
    else byLocale.set(locale, target);
  }
  return byLocale;
}

const sitemapUrl = new URL('/sitemap.xml', origin).href;
const sitemap = await readOutput(sitemapUrl, path.join(outDir, 'sitemap.xml'), /^(?:text|application)\/xml(?:\s*;|$)/i);
const listed = new Map();
if (sitemap !== undefined) {
  try {
    for (const { locations, links } of sitemapRows(sitemap)) {
      const url = pageUrl(locations[0]);
      if (locations.length !== 1 || !url) issue('invalid-sitemap-url', { locations });
      else if (listed.has(url)) issue('duplicate-sitemap-url', { url });
      else listed.set(url, alternates(links, url, 'sitemap'));
    }
    if (!listed.size) issue('empty-sitemap', { url: sitemapUrl });
  } catch (error) { issue('invalid-sitemap', { url: sitemapUrl, message: error.message }); }
}

const files = new Map();
if (!values.live) {
  try {
    const entries = await readdir(outDir, { withFileTypes: true, recursive: true });
    for (const entry of entries.filter(entry => entry.isFile() && entry.name === 'index.html')) {
      const route = path.relative(outDir, entry.parentPath).split(path.sep).filter(Boolean).map(encodeURIComponent);
      const url = new URL(route.length ? '/' + route.join('/') + '/' : '/', origin).href;
      files.set(url, path.join(entry.parentPath, entry.name));
    }
  } catch (error) { issue('output-directory-unreadable', { message: error.code ?? error.message }); }
  for (const url of [...files.keys()].sort())
    if (!listed.has(url)) issue('page-missing-from-sitemap', { url });
}

const pages = new Map();
const htmlType = /^text\/html(?:\s*;|$)/i;
for (const [url, sitemapLinks] of listed) {
  if (!values.live && !files.has(url)) {
    issue('sitemap-page-missing', { url });
    continue;
  }
  const source = await readOutput(url, files.get(url), htmlType);
  if (source === undefined) continue;
  const page = htmlPage(source);
  if (page.canonical.length !== 1 || pageUrl(page.canonical[0]) !== url)
    issue('invalid-canonical', { url, found: page.canonical });
  if (!page.locale) issue('missing-html-lang', { url });
  const links = alternates(page.links, url, 'html');
  pages.set(url, { locale: page.locale, links });
  if (links.size !== sitemapLinks.size || [...links].some(([locale, target]) => sitemapLinks.get(locale) !== target))
    issue('sitemap-hreflang-mismatch', { url });
  if (links.size && links.get(page.locale) !== url) issue('missing-self-hreflang', { url, locale: page.locale });
}

for (const [url, page] of pages) {
  for (const [locale, target] of page.links) {
    const linked = pages.get(target);
    if (!linked) issue('unavailable-alternate', { url, locale, target });
    else {
      if (locale !== 'x-default' && linked.locale !== locale) issue('alternate-language-mismatch', { url, locale, target });
      if (linked.links.get(page.locale) !== url) issue('missing-reciprocal-hreflang', { url, locale, target });
    }
  }
}

let ads;
if (values.ads) {
  ads = await inspectAdsTxt({
    origin: values.live ? origin : undefined,
    label: 'dist/ads.txt',
    file: path.join(outDir, 'ads.txt'),
    ads: articleAds(process.env),
  });
  if (!ads.passed) issue('ads-txt-check-failed', { url: new URL('/ads.txt', origin).href });
}
const passed = issues.length === 0;
console.log(JSON.stringify({ format: 'saylo-site-audit/v1', origin, input: values.live ? 'http' : 'dist',
  sitemapPages: listed.size, auditedPages: pages.size, ...(ads ? { ads } : {}), passed, issues }, null, 2));
if (values.strict && !passed) process.exitCode = 1;
