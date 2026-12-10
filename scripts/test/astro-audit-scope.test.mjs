import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { changedAuditScope } from '../../examples/astro-starter/scripts/audit-scope.mjs';
import { planRouteChanges, approveRouteRedirects } from '../../examples/astro-starter/scripts/route-plan.mjs';

const audit = fileURLToPath(new URL('../../examples/astro-starter/scripts/audit-site.mjs', import.meta.url));
const exec = promisify(execFile);
const oldPath = '/en/articles/old/';
const newPath = '/en/articles/new/';
const alternatePath = '/ko/articles/%EC%82%B0%EC%B1%85/';
const unrelatedPath = '/ja/articles/solo/';

function indexes(origin) {
  const publication = (english, digest) => {
    const url = (locale, path) => ({ locale, url: origin + path });
    const pair = [url('en', english), url('ko', alternatePath)];
    const standalone = url('ja', unrelatedPath);
    const localePages = ['en', 'ko', 'ja'].map(locale => url(locale, `/${locale}/`));
    return { format: 'saylo-route-index/v1', origin, pages: [
      { kind: 'home', ...url('en', '/'), alternates: [], htmlSha256: 'a'.repeat(64) },
      ...localePages.map(page => ({ kind: 'locale', ...page, alternates: localePages, htmlSha256: 'b'.repeat(64) })),
      ...pair.map((page, i) => ({ kind: 'article', articleId: 'pair', ...page, alternates: pair, contentSha256: 'c'.repeat(64),
        htmlSha256: (i ? 'd' : digest).repeat(64) })),
      { kind: 'article', articleId: 'solo', ...standalone, alternates: [standalone], contentSha256: 'e'.repeat(64), htmlSha256: 'f'.repeat(64) },
    ] };
  };
  return { before: publication(oldPath, '1'), after: publication(newPath, '2') };
}

test('scope includes reciprocal pages and HTML-only edits, with full fallback for v1.22 indexes', () => {
  const origin = 'https://journeys.example.test';
  const { before, after } = indexes(origin);
  const scope = changedAuditScope(before, after, origin);
  assert.equal(scope.mode, 'changed');
  assert.deepEqual(scope.urls, [newPath, alternatePath].map(url => origin + url));
  after.pages.at(-1).htmlSha256 = '8'.repeat(64);
  assert.ok(changedAuditScope(before, after, origin).urls.includes(origin + unrelatedPath));
  for (const page of after.pages) page.htmlSha256 = '9'.repeat(64);
  assert.equal(changedAuditScope(before, after, origin).mode, 'full');
  for (const page of before.pages) delete page.htmlSha256;
  assert.equal(changedAuditScope(before, after, origin).reason, 'missing-html-fingerprints');
  assert.equal(changedAuditScope(before, after, origin).urls.length, after.pages.length);
});

test('scope accepts only redirects tied to the reviewed plan and preserves v1.22 plan IDs', () => {
  const origin = 'https://journeys.example.test';
  const { before, after } = indexes(origin);
  const plan = planRouteChanges(before, after, { status: 308 });
  const approved = approveRouteRedirects(plan, plan.planId);
  const clean = structuredClone({ before, after });
  for (const index of Object.values(clean)) for (const page of index.pages) delete page.htmlSha256;
  assert.equal(planRouteChanges(clean.before, clean.after, { status: 308 }).planId, plan.planId);
  assert.deepEqual(changedAuditScope(before, after, origin, approved).redirects, [{ from: origin + oldPath, to: origin + newPath, status: 308 }]);
  const empty = planRouteChanges(after, after, { status: 308 });
  assert.deepEqual(changedAuditScope(after, after, origin, approveRouteRedirects(empty, empty.planId)).urls, []);
  assert.throws(() => changedAuditScope(before, after, origin, { ...approved, planId: 'stale' }), /differs from the reviewed plan/);
  assert.throws(() => changedAuditScope(before, after, origin, { ...approved, redirects: [] }), /differ from the reviewed route plan/);
});

test('live audit checks all sitemap entries, only selected HTML, redirects without following, and shared budgets', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'saylo-audit-scope-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('saylo-audit-scope-'));
    await rm(directory, { recursive: true, force: true });
  });
  const seen = [];
  let site, after, dropped, wrongSitemapAlternate, wrongRedirect, wrongHtmlAlternate;
  const server = createServer((request, response) => {
    seen.push(request.url);
    if (request.url === oldPath) {
      response.writeHead(wrongRedirect ? 301 : 308, { location: wrongRedirect ? '/next-hop/' : newPath }).end();
    } else if (request.url === '/ads.txt') {
      response.writeHead(200, { 'Content-Type': 'text/plain' }).end('example.test, seller, DIRECT');
    } else if (request.url === '/sitemap.xml') {
      const rows = after.pages.filter(page => !dropped || page.url !== site + unrelatedPath).map(page =>
        `<url><loc>${page.url}</loc>${page.alternates.map(link => `<xhtml:link rel="alternate" hreflang="${link.locale}" href="${
          wrongSitemapAlternate && page.url === site + unrelatedPath ? site + '/' : link.url}"/>`).join('')}</url>`);
      response.writeHead(200, { 'Content-Type': 'application/xml' }).end(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${rows.join('')}</urlset>`);
    } else {
      const page = after.pages.find(page => page.url === site + request.url);
      if (!page) return response.writeHead(404).end();
      const links = page.alternates.filter(link => !wrongHtmlAlternate || request.url !== alternatePath || link.locale !== 'en');
      response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<html lang="${page.locale}"><head><link rel="canonical" href="${page.url}">${
        links.map(link => `<link rel="alternate" hreflang="${link.locale}" href="${link.url}">`).join('')}</head><body></body></html>`);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  site = `http://127.0.0.1:${server.address().port}`;
  const fixture = indexes(site);
  after = fixture.after;
  const beforeFile = path.join(directory, 'before.json');
  const afterFile = path.join(directory, 'after.json');
  const approvedFile = path.join(directory, 'redirects.json');
  const indexFile = path.join(directory, 'site-index.json');
  const plan = planRouteChanges(fixture.before, after, { status: 308 });
  await Promise.all([
    writeFile(beforeFile, JSON.stringify(fixture.before)), writeFile(afterFile, JSON.stringify(after)),
    writeFile(approvedFile, JSON.stringify(approveRouteRedirects(plan, plan.planId))),
    writeFile(indexFile, JSON.stringify({ format: 'saylo-site-index/v1', origin: site, pages: after.pages })),
  ]);
  const run = async (...args) => {
    seen.length = 0;
    const result = await exec(process.execPath, [audit, '--live', '--strict', ...args], {
      env: { ...process.env, SAYLO_SITE_URL: site, SAYLO_AD_PROVIDER: 'off' }, windowsHide: true,
    }).catch(error => { if (error.code !== 1 || !error.stdout) throw error; return error; });
    return JSON.parse(result.stdout);
  };
  const scope = ['--changed-from', beforeFile, '--route-index', afterFile, '--redirects', approvedFile];
  const full = await run('--site-index', indexFile);
  assert.equal(full.auditedPages, 7);
  assert.equal(Object.hasOwn(full, 'coverage'), false);
  const scoped = await run(...scope, '--ads');
  assert.equal(scoped.passed, true);
  assert.equal(scoped.sitemapPages, 7);
  assert.equal(scoped.coverage.mode, 'changed');
  assert.deepEqual(scoped.coverage.html, { selected: 2, checked: 2, unverified: 0, skipped: 5 });
  assert.deepEqual(scoped.coverage.redirects, { selected: 1, checked: 1, unverified: 0 });
  assert.deepEqual(seen.toSorted(), ['/sitemap.xml', newPath, alternatePath, oldPath, '/ads.txt'].toSorted());
  assert.equal(scoped.coverage.requests, seen.length);

  dropped = wrongRedirect = true;
  const broken = await run(...scope);
  assert.equal(broken.passed, false);
  assert.ok(broken.issues.some(issue => issue.code === 'expected-page-missing-from-sitemap' && issue.url === site + unrelatedPath));
  assert.ok(broken.issues.some(issue => issue.code === 'unexpected-route-redirect' && issue.expectedStatus === 308));
  assert.equal(seen.includes('/next-hop/'), false);
  assert.equal(seen.includes(unrelatedPath), false);

  dropped = wrongRedirect = false;
  wrongSitemapAlternate = wrongHtmlAlternate = true;
  const links = await run(...scope);
  assert.ok(links.issues.some(issue => issue.code === 'index-hreflang-mismatch' && issue.source === 'sitemap' && issue.url === site + unrelatedPath));
  assert.ok(links.issues.some(issue => issue.code === 'missing-reciprocal-hreflang'));
  wrongSitemapAlternate = wrongHtmlAlternate = false;

  const limited = await run(...scope, '--concurrency', '1', '--max-requests', '2');
  assert.equal(limited.passed, false);
  assert.equal(limited.coverage.html.unverified, 1);
  assert.equal(limited.coverage.redirects.unverified, 1);
  assert.equal(limited.coverage.requests, 2);
  assert.ok(limited.issues.some(issue => issue.code === 'audit-request-limit'));
  const noChanges = await run('--changed-from', afterFile, '--route-index', afterFile);
  assert.equal(noChanges.passed, true);
  assert.equal(noChanges.coverage.sitemapChecked, true);
  assert.deepEqual(noChanges.coverage.html, { selected: 0, checked: 0, unverified: 0, skipped: 7 });
  assert.deepEqual(seen, ['/sitemap.xml']);
});
