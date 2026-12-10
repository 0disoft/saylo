import { readFile } from 'node:fs/promises';

export function languageTag(value, allowDefault = false) {
  if (typeof value !== 'string') return;
  const tag = value.trim().toLowerCase();
  if (allowDefault && tag === 'x-default') return tag;
  try { if (Intl.getCanonicalLocales(tag)[0]) return tag; } catch {}
}

export function linksMatch(actual, expected) {
  return actual.size === expected.size && [...actual].every(([locale, url]) => expected.get(locale) === url);
}

export async function readSiteIndex(file, origin, pageUrl) {
  const index = JSON.parse(await readFile(file, 'utf8'));
  return parseSiteIndex(index, origin, pageUrl);
}

export function parseSiteIndex(index, origin, pageUrl) {
  if (index?.format !== 'saylo-site-index/v1' || index.origin !== origin || !Array.isArray(index.pages) || !index.pages.length) {
    throw new Error('Expected a nonempty saylo-site-index/v1 for SAYLO_SITE_URL.');
  }
  return parseSitePages(index.pages, pageUrl);
}

export function parseSitePages(pages, pageUrl) {
  const expected = new Map();
  for (const row of pages) {
    const url = pageUrl(row?.url);
    const locale = languageTag(row?.locale);
    if (!url || url !== row.url || !locale || expected.has(url) || !Array.isArray(row.alternates)) {
      throw new Error('Site index contains an invalid or duplicate page.');
    }
    const links = new Map();
    for (const alternate of row.alternates) {
      const tag = languageTag(alternate?.locale, true);
      const target = pageUrl(alternate?.url);
      if (!tag || !target || target !== alternate.url || links.has(tag)) {
        throw new Error('Site index contains an invalid or duplicate alternate.');
      }
      links.set(tag, target);
    }
    expected.set(url, { locale, links });
  }
  for (const [url, { locale, links }] of expected) {
    if (links.size && links.get(locale) !== url) throw new Error('Site index page is missing its self alternate.');
    for (const [tag, target] of links) {
      const alternate = expected.get(target);
      if (!alternate || tag !== 'x-default' && alternate.locale !== tag || alternate.links.get(locale) !== url) {
        throw new Error('Site index contains an inconsistent alternate group.');
      }
    }
  }
  return expected;
}
