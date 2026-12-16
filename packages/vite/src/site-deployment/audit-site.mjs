import { siteOrigin } from './site-origin.mjs';
import { resolveOutputFile } from './output-file.js';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parse } from 'parse5';
import { AuditLimitError, createAuditReaderWithLimit } from './audit-http.mjs';
import { languageTag, linksMatch, readSiteIndex } from './audit-index.mjs';
import { changedAuditScope } from './audit-scope.mjs';
import { inspectAdsTxt } from './check-ads.mjs';
import { readDeploymentBuild, readEvidence, scopeDeploymentBuild, sha256 } from './deployment-evidence.mjs';
import { htmlEvidencePolicy, selectHtmlObservations } from './html-evidence.mjs';

// Saxes is a CommonJS runtime whose declarations fail under TypeScript 7.
const { SaxesParser } = createRequire(import.meta.url)('saxes');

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

const numericOptions = {
  concurrency: [4, 32],
  'max-requests': [5000, Number.MAX_SAFE_INTEGER],
  'max-duration-ms': [120000, 2147483647],
  'max-response-bytes': [8 * 1024 * 1024, Number.MAX_SAFE_INTEGER],
  'max-total-bytes': [256 * 1024 * 1024, Number.MAX_SAFE_INTEGER],
};
export const auditOptions = { live: { type: 'boolean' }, strict: { type: 'boolean' }, ads: { type: 'boolean' },
  'site-index': { type: 'string' }, 'changed-from': { type: 'string' }, 'route-index': { type: 'string' }, redirects: { type: 'string' },
  'build-evidence': { type: 'string' },
  ...Object.fromEntries(Object.keys(numericOptions).map(name => [name, { type: 'string' }])) };

/**
 * @param {Record<string, string | boolean | undefined>} values
 * @param {{ readOrigin: () => string, sharedReader?: ReturnType<typeof createAuditReaderWithLimit>, outDir?: string, localIndex?: ReturnType<typeof readDeploymentBuild>["index"], adsConfig?: () => object | undefined, acquireRequest?: import('../scheduling.js').AcquireRequestSlot }} options
 * @param {ReturnType<typeof scopeDeploymentBuild> & { resumeHtml?: boolean, previousHtml?: Map<string, {url: string, htmlSha256: string, verifiedAt: number}> }} [prepared]
 */
export async function auditSite(values, { readOrigin, outDir, adsConfig, acquireRequest, localIndex, sharedReader }, prepared) {
  if (localIndex && (values.live || prepared)) throw new Error("Local index requires offline audit.");
  function budgetOption(name) {
    const [fallback, maximum] = numericOptions[name];
    if (values[name] === undefined) return fallback;
    const value = Number(values[name]);
    if (!values.live || !/^\d+$/.test(values[name]) || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
      throw new Error(`--${name} requires --live and an integer between 1 and ${maximum}.`);
    }
    return value;
  }
  const concurrency = budgetOption('concurrency');
  const maxRequests = budgetOption('max-requests');
  const maxDurationMs = budgetOption('max-duration-ms');
  const maxResponseBytes = budgetOption('max-response-bytes');
  const maxTotalBytes = budgetOption('max-total-bytes');
  const origin = readOrigin();
  const issues = [];
  const issue = (code, details = {}) => issues.push({ code, ...details });
  const sharedLimits = new Set(['audit-request-limit', 'audit-time-limit', 'audit-total-byte-limit']);
  const changed = prepared?.scope !== undefined || values['changed-from'] !== undefined ||
    values['route-index'] !== undefined || values.redirects !== undefined;
  const exactBuild = prepared !== undefined || values['build-evidence'] !== undefined;
  if (exactBuild && (!values.live || values['site-index'] !== undefined || values['route-index'] !== undefined ||
    (values.redirects !== undefined && !values['changed-from'])))
    throw new Error('--build-evidence requires --live. Use --changed-from to scope it and --redirects to check approved redirects.');
  if (!exactBuild && changed && (!values.live || !values['changed-from'] || !values['route-index'] || values['site-index'] !== undefined)) {
    throw new Error('Changed audit requires --live, --changed-from and --route-index. Use --site-index for the full audit.');
  }

  function pageUrl(value) {
    const url = typeof value === 'string' ? URL.parse(value) : undefined;
    return url?.origin === origin && !url.username && !url.password && !url.search && !url.hash ? url.href : undefined;
  }

  function reportedUrl(value) {
    if (value === undefined) return;
    const url = URL.parse(value, origin);
    return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url.origin + url.pathname : '[invalid HTTP URL]';
  }

  let expected, scope, buildSha256, htmlByPath;
  if (exactBuild) {
    let build;
    try {
      if (prepared) build = prepared.build;
      else {
        const bytes = await readFile(values['build-evidence']);
        buildSha256 = sha256(bytes);
        build = readDeploymentBuild({ data: JSON.parse(bytes.toString('utf8')), sha256: buildSha256 }, origin);
      }
      buildSha256 = build.sha256;
      expected = build.index.seo;
      htmlByPath = build.index.htmlByPath;
    } catch (error) { issue('invalid-build-evidence', { message: error.message }); }
    if (build && changed) {
      try {
        if (prepared) scope = prepared.scope;
        else {
          const [before, redirects] = await Promise.all([readEvidence(values['changed-from']),
            values.redirects === undefined ? undefined : readEvidence(values.redirects)]);
          ({ scope } = scopeDeploymentBuild(build, origin, { routeIndex: before.data }, redirects?.data));
        }
      } catch (error) { issue('invalid-audit-scope', { message: error.message }); }
    }
  } else if (changed) {
    const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
    try {
      const [before, after, redirects] = await Promise.all([readJson(values['changed-from']), readJson(values['route-index']),
        values.redirects === undefined ? undefined : readJson(values.redirects)]);
      scope = changedAuditScope(before, after, origin, redirects);
      expected = scope.expected;
    } catch (error) { issue('invalid-audit-scope', { message: error.message }); }
  } else if (localIndex) {
    expected = localIndex.seo;
    htmlByPath = localIndex.htmlByPath;
  } else if (values['site-index'] !== undefined) {
    try { expected = await readSiteIndex(values['site-index'], origin, pageUrl); }
    catch (error) { issue('invalid-site-index', { message: error.message }); }
  }
  const inputValid = changed ? scope !== undefined : (!exactBuild && values['site-index'] === undefined) || expected !== undefined;
  const http = values.live && inputValid
    ? sharedReader ?? createAuditReaderWithLimit({ maxRequests, maxDurationMs, maxResponseBytes, maxTotalBytes }, undefined, acquireRequest) : undefined;
  const indexReport = localIndex || (changed && !exactBuild) || values['site-index'] !== undefined ? { expectedPages: expected?.size ?? 0 } : {};

  async function readOutput(url, file, type, reportIssue, fingerprint = false) {
    try {
      if (!values.live) {
        const filename = await resolveOutputFile(await realpath(outDir), file, 'Site output');
        const bytes = await readFile(filename);
        return { body: bytes.toString('utf8'), ...(localIndex ? { sha256: sha256(bytes) } : {}) };
      }
      const response = await http.read(url, contentType => type.test(contentType ?? ''), { fingerprint });
      if (response.body !== undefined) return response;
      reportIssue(response.status === 200 ? 'unexpected-content-type' : 'http-status', { url, status: response.status });
    } catch (error) {
      if (error instanceof AuditLimitError) reportIssue(error.code, { url });
      else reportIssue('output-unreadable', { url, message: error.code ?? error.message });
    }
  }

  function alternates(links, url, source, reportIssue = issue) {
    const byLocale = new Map();
    for (const [tag, raw] of links) {
      const locale = languageTag(tag, true);
      const target = pageUrl(raw);
      if (!locale || !target) reportIssue('invalid-alternate',
        { url, source, locale: locale ?? tag?.trim().toLowerCase(), target: reportedUrl(raw) });
      else if (byLocale.has(locale)) reportIssue('duplicate-hreflang', { url, source, locale });
      else byLocale.set(locale, target);
    }
    return byLocale;
  }

  const sitemapUrl = new URL('/sitemap.xml', origin).href;
  const sitemap = inputValid ? (await readOutput(sitemapUrl, http ? undefined : path.join(outDir, 'sitemap.xml'), /^(?:text|application)\/xml(?:\s*;|$)/i, issue))?.body : undefined;
  const listed = new Map();
  let sitemapChecked = false;
  if (sitemap !== undefined) {
    try {
      for (const { locations, links } of sitemapRows(sitemap)) {
        const url = pageUrl(locations[0]);
        if (locations.length !== 1 || !url) issue('invalid-sitemap-url', { locations: locations.map(reportedUrl) });
        else if (listed.has(url)) issue('duplicate-sitemap-url', { url });
        else listed.set(url, alternates(links, url, 'sitemap'));
      }
      if (!listed.size) issue('empty-sitemap', { url: sitemapUrl });
      sitemapChecked = true;
    } catch (error) { issue('invalid-sitemap', { url: sitemapUrl, message: error.message }); }
  }

  const files = new Map();
  if (!values.live && inputValid) {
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
  if (expected && (!changed || sitemapChecked)) {
    for (const [url, page] of expected) {
      if (!listed.has(url)) issue('expected-page-missing-from-sitemap', { url });
      else if (!linksMatch(listed.get(url), page.links)) issue('index-hreflang-mismatch', { url, source: 'sitemap' });
    }
    for (const url of listed.keys()) {
      if (!expected.has(url)) issue('unexpected-sitemap-page', { url });
    }
  }
  const carried = inputValid && prepared?.previousHtml
    ? selectHtmlObservations(expected, htmlByPath, new Set(prepared.resumeHtml ? [] : scope?.urls ?? expected.keys()), prepared.previousHtml, Date.now())
    : undefined;
  const urls = inputValid ? carried?.urls ?? scope?.urls ?? [...new Set([...(expected?.keys() ?? []), ...listed.keys()])] : [];
  const scopedUrls = (scope || carried) && new Set(urls);
  const observations = carried && new Map(carried.inherited);

  async function auditPage(url) {
    const findings = [];
    const reportIssue = (code, details = {}) => findings.push({ code, ...details });
    if (!values.live && !files.has(url)) {
      reportIssue(listed.has(url) ? 'sitemap-page-missing' : 'expected-page-missing', { url });
      return { findings };
    }
    const output = await readOutput(url, files.get(url), htmlType, reportIssue, exactBuild);
    if (output === undefined) return { findings };
    const expectedSha256 = htmlByPath?.get(new URL(url).pathname);
    if (expectedSha256 && output.sha256 !== expectedSha256)
      reportIssue('build-html-mismatch', { url, expectedSha256, foundSha256: output.sha256 });
    const page = htmlPage(output.body);
    if (page.canonical.length !== 1 || pageUrl(page.canonical[0]) !== url)
      reportIssue('invalid-canonical', { url, found: page.canonical.map(reportedUrl) });
    if (!page.locale) reportIssue('missing-html-lang', { url });
    const links = alternates(page.links, url, 'html', reportIssue);
    const sitemapLinks = listed.get(url);
    if (sitemapLinks && !linksMatch(links, sitemapLinks)) reportIssue('sitemap-hreflang-mismatch', { url });
    if (links.size && links.get(page.locale) !== url) reportIssue('missing-self-hreflang', { url, locale: page.locale });
    const builtPage = expected?.get(url);
    if (builtPage) {
      if (page.locale !== builtPage.locale) reportIssue('index-language-mismatch', { url, expected: builtPage.locale, found: page.locale });
      if (!linksMatch(links, builtPage.links)) reportIssue('index-hreflang-mismatch', { url, source: 'html' });
    }
    const observation = observations && expectedSha256 && findings.length === 0
      ? { url, htmlSha256: expectedSha256, verifiedAt: Date.now() } : undefined;
    return { findings, page: { locale: page.locale, links }, observation };
  }

  async function auditTargets(targets, audit) {
    const results = [];
    let next = 0;
    async function auditBatch() {
      while (!http?.stopped && next < targets.length) {
        const index = next++;
        results[index] = await audit(targets[index]);
      }
    }
    await Promise.all(Array.from({ length: Math.min(targets.length, http ? concurrency : 1) }, auditBatch));
    return results;
  }
  const results = await auditTargets(urls, auditPage);
  for (const [index, { findings, page, observation }] of results.entries()) {
    for (const finding of findings) issues.push(finding);
    if (page) pages.set(urls[index], page);
    if (observation) observations.set(observation.url, observation);
  }

  for (const [url, page] of pages) {
    for (const [locale, target] of page.links) {
      const linked = pages.get(target);
      if (!linked && !http?.stopped && (!scopedUrls || scopedUrls.has(target) || !expected.has(target)))
        issue('unavailable-alternate', { url, locale, target });
      else if (linked) {
        if (locale !== 'x-default' && linked.locale !== locale) issue('alternate-language-mismatch', { url, locale, target });
        if (linked.links.get(page.locale) !== url) issue('missing-reciprocal-hreflang', { url, locale, target });
      }
    }
  }

  async function auditRedirect({ from, to, status }) {
    try {
      const response = await http.read(from, () => false);
      const target = typeof response.location === 'string' ? pageUrl(URL.parse(response.location, from)?.href) : undefined;
      if ((status === undefined ? ![301, 308].includes(response.status) : response.status !== status) || target !== to) {
        return { checked: true, issue: { code: 'unexpected-route-redirect', url: from, status: response.status,
          expectedUrl: to, expectedStatus: status ?? [301, 308], ...(target === undefined ? {} : { foundUrl: target }) } };
      }
      return { checked: true };
    } catch (error) {
      const code = error instanceof AuditLimitError ? error.code : 'redirect-unreadable';
      return { checked: false, issue: { code, url: from } };
    }
  }
  const redirectResults = scope ? await auditTargets(scope.redirects, auditRedirect) : [];
  for (const result of redirectResults) if (result.issue) issues.push(result.issue);
  const checkedRedirects = redirectResults.filter(result => result.checked).length;

  let ads;
  if (values.ads && inputValid) {
    ads = await inspectAdsTxt({
      origin: values.live ? origin : undefined,
      label: 'dist/ads.txt',
      file: http ? undefined : path.join(outDir, 'ads.txt'),
      ads: adsConfig?.(),
      readHttp: http && (async (url, accepts, options) => {
        try { return await http.read(url, accepts, options); }
        catch (error) {
          if (error instanceof AuditLimitError) issue(error.code, { url });
          throw error;
        }
      }),
    });
    if (!ads.passed) issue('ads-txt-check-failed', { url: new URL('/ads.txt', origin).href });
  }
  const passed = issues.length === 0;
  const coverage = changed || carried ? {
    mode: carried ? (carried.inherited.size ? 'changed' : 'full') : scope?.mode ?? 'unverified',
    ...(scope?.reason ? { reason: scope.reason } : {}), sitemapChecked,
    html: { selected: urls.length, checked: pages.size, unverified: urls.length - pages.size, skipped: (expected?.size ?? 0) - urls.length,
      ...(carried ? { inherited: carried.inherited.size } : {}) },
    redirects: { selected: scope?.redirects.length ?? 0, checked: checkedRedirects, unverified: (scope?.redirects.length ?? 0) - checkedRedirects },
    requests: http?.requests ?? 0, responseBytes: http?.bytes ?? 0 } : undefined;
  const seenLimits = new Set();
  const findings = issues.filter(({ code }) => {
    if (!sharedLimits.has(code)) return true;
    if (seenLimits.has(code)) return false;
    seenLimits.add(code);
    return true;
  });
  const htmlEvidence = passed && observations?.size === expected?.size && observations
    ? { format: htmlEvidencePolicy.format, origin, buildSha256, pages: [...expected.keys()].map(url => observations.get(url)) }
    : undefined;
  return { format: 'saylo-site-audit/v1', origin, input: values.live ? 'http' : 'dist',
    sitemapPages: listed.size, auditedPages: pages.size, ...indexReport, ...(coverage ? { coverage } : {}),
    ...(exactBuild ? { build: { sha256: buildSha256, expectedPages: expected?.size ?? 0, publicationApproved: inputValid } } : {}),
    ...(ads ? { ads } : {}), ...(htmlEvidence ? { htmlEvidence } : {}), passed, issues: findings };
}

/** Verify exact local HTML bytes and run the full offline site audit without writing an index. */
export async function auditDeploymentOutput(build, outDir = 'dist') {
  const origin = siteOrigin(build?.routeIndex?.origin);
  const { index } = readDeploymentBuild({ data: build, sha256: sha256(JSON.stringify(build)) }, origin);
  const report = await auditSite({}, { readOrigin: () => origin, outDir, localIndex: index });
  if (report.issues.some(issue => issue.code === 'build-html-mismatch'))
    throw new Error('Built HTML differs from the supplied evidence.');
  return report;
}
