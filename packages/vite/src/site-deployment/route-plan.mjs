import { createHash } from 'node:crypto';
import { linksMatch, parseSiteIndex, parseSitePages } from './audit-index.mjs';
import { siteOrigin } from './site-origin.mjs';

const indexFormat = 'saylo-route-index/v1';
const nestedFormat = 'saylo-route-index/v2';
export const isRouteFormat = format => format === indexFormat || format === nestedFormat;
const planFormat = 'saylo-route-plan/v1';
const hash = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const orderedLinks = links => [...links].sort(([left], [right]) => compare(left, right));
const identity = page => page.kind === 'home' ? 'home' : `${page.kind}:${page.articleId ?? ''}:${page.locale}`;
const group = page => page.kind === 'article' ? `article:${page.articleId}` : page.kind;

// The starter serves directory-index paths with NFC slugs and a trailing slash.
function pathname(value) {
  if (value === '/') return value;
  if (typeof value !== 'string' || !value.startsWith('/') || !value.endsWith('/')) return;
  try {
    const segments = value.slice(1, -1).split('/').map(decodeURIComponent);
    if (segments.every(segment => /^[\p{L}\p{M}\p{N}-]+$/u.test(segment) && segment.normalize('NFC') === segment)) {
      return `/${segments.map(encodeURIComponent).join('/')}/`;
    }
  } catch { /* Reject malformed percent encoding. */ }
}

const pathKey = value => decodeURIComponent(value).toLowerCase().normalize('NFC');
const absolutePage = origin => value => {
  if (typeof value !== 'string' || !value.startsWith(origin + '/')) return;
  const path = pathname(value.slice(origin.length));
  if (path) return origin + path;
};

export function readRouteIndex(index, origin) {
  if (!isRouteFormat(index?.format) || index.origin !== origin || !Array.isArray(index.pages) || !index.pages.length) {
    throw new Error(`Expected a nonempty ${indexFormat} for ${origin}.`);
  }
  const seo = parseSitePages(index.pages, absolutePage(origin));
  const pages = new Map(), byPath = new Map(), groups = new Map(), htmlByPath = new Map();
  for (const row of index.pages) {
    const { kind, locale, articleId, contentSha256, htmlSha256, url } = row;
    const path = url.slice(origin.length);
    const depth = path.split('/').length - 2;
    if (Intl.getCanonicalLocales(locale)[0] !== locale ||
      !(kind === 'home' && depth === 0 ||
        (kind === 'locale' || kind === 'article') && (index.format === nestedFormat ? depth > 0 : depth === (kind === 'locale' ? 1 : 3))) ||
      (kind === 'article' ? typeof articleId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(articleId) ||
        typeof contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(contentSha256) : articleId !== undefined || contentSha256 !== undefined)) {
      throw new Error(`Invalid route index identity for ${path}.`);
    }
    const { links } = seo.get(url);
    const page = { kind, locale, path, links: orderedLinks(links),
      ...(kind === 'article' ? { articleId, contentSha256 } : {}) };
    if (pages.has(identity(page)) || byPath.has(pathKey(path))) throw new Error(`Duplicate route identity or canonical path: ${path}.`);
    pages.set(identity(page), page);
    byPath.set(pathKey(path), page);
    if (htmlSha256 !== undefined) {
      if (typeof htmlSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(htmlSha256)) throw new Error(`Invalid HTML fingerprint for ${path}.`);
      htmlByPath.set(path, htmlSha256);
    }
    if (kind !== 'home') {
      const members = groups.get(group(page)) ?? new Map();
      members.set(locale.toLowerCase(), url);
      groups.set(group(page), members);
    }
  }
  if (!pages.has('home')) throw new Error('The route index must contain the home page.');
  for (const page of pages.values()) {
    if (!linksMatch(new Map(page.links), groups.get(group(page)) ?? new Map())) {
      throw new Error(`Alternate URLs do not match the route identity for ${page.path}.`);
    }
  }
  // Keep the route approval digest independent of the HTML used to select audit coverage.
  return { pages, byPath, seo, htmlByPath, digest: hash([...pages].sort(([left], [right]) => compare(left, right))) };
}

function describeChanges(previous, current) {
  return [...new Set([...previous.keys(), ...current.keys()])].sort(compare).flatMap(key => {
    const before = previous.get(key), after = current.get(key);
    const { kind, locale, articleId } = after ?? before;
    const contentChanged = before?.contentSha256 !== after?.contentSha256;
    const alternatesChanged = before?.locale !== after?.locale || JSON.stringify(before?.links) !== JSON.stringify(after?.links);
    const action = !before ? 'added' : !after ? 'removed' : before.path !== after.path ? 'moved' :
      contentChanged || alternatesChanged ? 'updated' : undefined;
    return action ? [{ action, kind, locale, ...(articleId === undefined ? {} : { articleId }),
      ...(before ? { from: before.path } : {}), ...(after ? { to: after.path } : {}),
      ...(before && after ? { contentChanged, alternatesChanged } : {}) }] : [];
  });
}

export function planRouteChanges(before, after, { aliases = [], status = 301 } = {}) {
  return compareRouteIndexes(before, after, { aliases, status }).plan;
}

// A deployment audit can pass the indexes it already validated from these same documents.
export function compareRouteIndexes(before, after, { aliases = [], status = 301 } = {}, parsed) {
  if (status !== 301 && status !== 308) throw new Error('Redirect status must be 301 or 308.');
  if (!Array.isArray(aliases) || aliases.some(row => !row || typeof row.from !== 'string' || typeof row.to !== 'string' ||
    Object.keys(row).length !== 2)) throw new Error('Aliases must be an array of {from, to} paths.');
  const origin = siteOrigin(after?.origin);
  const current = parsed?.current ?? readRouteIndex(after, origin);
  const legacy = before?.format === 'saylo-site-index/v1';
  if (before?.origin !== origin) throw new Error('Both indexes must use the same site origin.');
  const previous = legacy ? undefined : (parsed?.previous ?? readRouteIndex(before, origin));
  const legacyPages = legacy ? parseSiteIndex(before, origin, absolutePage(origin)) : undefined;
  if (legacy && !aliases.length) throw new Error('A v1 site index has no stable route identities. Supply explicit aliases or start from a route index.');

  const changes = previous ? describeChanges(previous.pages, current.pages) : [];
  const beforeSha256 = previous?.digest ?? hash([...legacyPages].sort(([left], [right]) => compare(left, right))
    .map(([url, { locale, links }]) => [url, locale, orderedLinks(links)]));
  const candidates = new Map();
  const issues = [];
  for (const page of previous?.pages.values() ?? []) {
    const replacement = current.byPath.get(pathKey(page.path));
    if (replacement && identity(page) !== identity(replacement)) issues.push({ code: 'canonical-path-reassigned', from: page.path });
  }
  for (const change of changes) if (change.action === 'moved') {
    candidates.set(change.from, new Set([change.to]));
  }
  for (const alias of aliases) {
    const from = pathname(alias.from), to = pathname(alias.to);
    if (!from || !to || from === '/' || to === '/') {
      issues.push({ code: 'invalid-alias-path', from: alias.from, to: alias.to });
      continue;
    }
    const targets = candidates.get(from) ?? new Set();
    targets.add(to);
    candidates.set(from, targets);
  }

  const sourceKeys = new Set([...candidates.keys()].map(pathKey));
  const redirects = [];
  for (const [from, targets] of [...candidates].sort(([left], [right]) => compare(left, right))) {
    if (targets.size > 1) issues.push({ code: 'conflicting-redirects', from, targets: [...targets].sort(compare) });
    if (current.byPath.has(pathKey(from))) issues.push({ code: 'canonical-path-in-use', from });
    const oldPage = previous?.byPath.get(pathKey(from));
    const oldLocale = legacyPages?.get(origin + from)?.locale ?? (oldPage?.path === from ? oldPage.locale.toLowerCase() : undefined);
    if (!oldLocale) issues.push({ code: 'unknown-previous-path', from });
    for (const to of [...targets].sort(compare)) {
      if (sourceKeys.has(pathKey(to))) issues.push({ code: 'redirect-chain', from, to });
      const target = current.byPath.get(pathKey(to));
      if (target?.path !== to) issues.push({ code: 'unknown-canonical-target', from, to });
      else if (oldLocale && oldLocale !== target.locale.toLowerCase()) issues.push({ code: 'locale-mismatch', from, to });
      else if (oldPage && identity(oldPage) !== identity(target)) issues.push({ code: 'identity-mismatch', from, to });
      else if (legacy && from.split('/').length !== to.split('/').length) issues.push({ code: 'route-kind-mismatch', from, to });
      redirects.push({ from, to, status });
    }
  }

  issues.sort((left, right) => compare(JSON.stringify(left), JSON.stringify(right)));
  const plan = { format: planFormat, origin, baseline: legacy ? 'site-index/v1' : before.format,
    beforeSha256, afterSha256: current.digest, status, changes, redirects, issues, blocked: issues.length > 0 };
  return { previous, current, plan: { ...plan, planId: hash(plan) } };
}

export function approveRouteRedirects(plan, expectedPlanId) {
  if (plan.planId !== expectedPlanId) throw new Error('Route plan differs from the reviewed plan. Preview it again.');
  if (plan.blocked) throw new Error('Resolve the route plan issues before exporting redirects.');
  return { format: 'saylo-route-redirects/v1', origin: plan.origin, planId: plan.planId, redirects: plan.redirects };
}
