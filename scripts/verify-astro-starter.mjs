import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { JSDOM } from 'jsdom';
import { prepareLocalStarter } from './prepare-local-starter.mjs';
import { verifyAstroBrowser, withAstroOutput } from './astro-browser.mjs';
import { verifyAstroDeployment } from './pack-fixtures/astro-deployment.mjs';

const { values } = parseArgs({ options: {
  'tarballs-dir': { type: 'string' }, 'manifest-sha256': { type: 'string' }, 'browser-check': { type: 'boolean' },
  browser: { type: 'string' }, 'max-layout-shift': { type: 'string', default: '0.01' },
  'max-catalog-bytes': { type: 'string', default: '0' },
} });
assert.ok(!values['manifest-sha256'] || values['tarballs-dir'], '--manifest-sha256 requires --tarballs-dir.');
const browserCheck = values['browser-check'] || values.browser || values['tarballs-dir'];
const maxShift = Number(values['max-layout-shift']);
const maxCatalogBytes = Number(values['max-catalog-bytes']);
assert.ok(values['max-layout-shift'].trim() && Number.isFinite(maxShift) && maxShift >= 0, 'Invalid --max-layout-shift.');
assert.ok(values['max-catalog-bytes'].trim() && Number.isSafeInteger(maxCatalogBytes) && maxCatalogBytes >= 0, 'Invalid --max-catalog-bytes.');

const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'Run with npm run verify:starter:astro.');
const directory = await mkdtemp(path.join(os.tmpdir(), 'saylo-astro-starter-'));
const origin = 'https://journal.example.test';
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !/^(npm_config_allow_scripts|node_path|saylo_ad.*|saylo_(site|route)_index|saylo_deployment_evidence)$/i.test(name)));
const exec = promisify(execFile);
const run = (args, site = origin, settings = {}) => exec(process.execPath, args, {
  cwd: directory, env: { ...env, SAYLO_SITE_URL: site, ASTRO_TELEMETRY_DISABLED: '1', ...settings },
  windowsHide: true, timeout: 240000, maxBuffer: 4 * 1024 * 1024,
});
const npm = (args, site, settings) => run([npmCli, ...args], site, settings);

const enArticle = '/en/articles/kyoto-morning/';
const koArticle = '/ko/articles/교토-아침-산책/';
const jaArticle = '/ja/articles/雨の日の京都/';
const translatedArticle = '/ja/articles/kyoto-morning/';
const localePaths = { en: '/en/', ko: '/ko/', ja: '/ja/' };
const morning = { en: enArticle, ko: koArticle };
const routeIndex = path.join(directory, '.saylo/route-index.json');
const previousRouteIndex = path.join(directory, '.saylo/previous-route-index.json');
const url = relative => new URL(relative, origin).href;
const urls = paths => Object.fromEntries(Object.entries(paths).map(([locale, relative]) => [locale, url(relative)]));
const xhtml = 'http://www.w3.org/1999/xhtml';
const sitemapNamespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const adSense = {
  SAYLO_AD_PROVIDER: 'adsense',
  SAYLO_ADSENSE_CLIENT: 'ca-pub-1234567890123456',
  SAYLO_ADSENSE_SLOT: '0123456789',
};

async function verifyOutput(pages, ads = new Map(), indexes = localePaths) {
  const dist = path.join(directory, 'dist');
  const files = await readdir(dist, { withFileTypes: true, recursive: true });
  const actual = files.filter(file => file.isFile() && file.name === 'index.html')
    .map(file => path.relative(dist, file.parentPath).split(path.sep).filter(Boolean).join('/'))
    .map(relative => relative ? '/' + relative + '/' : '/');
  assert.deepEqual(actual.sort(), [...pages.keys()].sort(), 'Every sitemap page must have a generated page.');
  const sitemap = new JSDOM(await readFile(path.join(dist, 'sitemap.xml'), 'utf8'), { contentType: 'application/xml' }).window;
  try {
    const root = sitemap.document.documentElement;
    assert.equal(root.namespaceURI, sitemapNamespace);
    assert.equal(root.localName, 'urlset');
    const rows = [...root.getElementsByTagNameNS(sitemapNamespace, 'url')];
    assert.deepEqual(rows.map(row => row.getElementsByTagNameNS(sitemapNamespace, 'loc')[0].textContent).sort(),
      [...pages.keys()].map(url).sort(), 'Only generated URLs belong in the sitemap.');

    for (const [relative, { locale, paths }] of pages) {
      const file = path.join(dist, ...relative.split('/').filter(Boolean), 'index.html');
      const html = new JSDOM(await readFile(file, 'utf8'), { url: url(relative) }).window;
      try {
        const document = html.document;
        const provider = ads.get(relative);
        const slots = [...document.querySelectorAll('[data-saylo-ad-slot]')];
        const scripts = [...document.querySelectorAll('script')];
        assert.equal(slots.length, provider ? 1 : 0, relative);
        assert.equal(scripts.length, provider === 'adsense' ? 2 : 0, relative);
        if (provider === 'adsense') {
          assert.equal(document.head.querySelectorAll('script[src*="adsbygoogle.js"]').length, 1, relative);
          assert.equal(scripts[0].src, 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=' + adSense.SAYLO_ADSENSE_CLIENT);
          assert.ok(scripts[0].hasAttribute('async'));
          assert.equal(slots[0].querySelector('ins.adsbygoogle')?.getAttribute('data-ad-slot'), adSense.SAYLO_ADSENSE_SLOT);
          assert.match(scripts[1].textContent, /adsbygoogle.*\.push\(\{\}\)/);
          const style = [...document.querySelectorAll('style')].find(style => style.textContent.includes('#article-ad'));
          assert.ok(style);
          assert.ok(style.compareDocumentPosition(scripts[1]) & html.Node.DOCUMENT_POSITION_FOLLOWING);
          assert.match(style.textContent, /inline-size: 250px; block-size: 250px/);
          assert.match(style.textContent, /inline-size: 468px; block-size: 60px/);
        }
        assert.equal(document.documentElement.lang, locale, relative);
        const canonical = [...document.querySelectorAll('head link[rel="canonical"]')];
        assert.deepEqual(canonical.map(link => link.href), [url(relative)], relative);
        const expected = Object.entries(urls(paths));
        const alternateLinks = [...document.querySelectorAll('head link[rel="alternate"][hreflang]')];
        assert.deepEqual(alternateLinks.map(link => [link.hreflang, link.href]), expected, relative);
        const sitemapRow = rows.find(row => row.getElementsByTagNameNS(sitemapNamespace, 'loc')[0].textContent === url(relative));
        const sitemapLinks = [...sitemapRow.getElementsByTagNameNS(xhtml, 'link')];
        assert.deepEqual(sitemapLinks.map(link => [link.getAttribute('hreflang'), link.getAttribute('href')]), expected, relative);
        const switcher = [...document.querySelectorAll('nav a[hreflang]')];
        assert.ok(switcher.every(link => link.getAttribute('href').startsWith('/')), 'Language links work in local preview.');
        assert.deepEqual(switcher.map(link => [link.hreflang, link.href]), relative === '/' ? Object.entries(urls(indexes)) : expected);
        if (relative !== '/' && relative !== indexes[locale]) {
          assert.equal(document.querySelector('header > a')?.href, url(indexes[locale]), relative);
          assert.ok(document.querySelector('article p')?.textContent.trim(), relative);
          assert.equal(document.title, document.querySelector('article h1')?.textContent.trim(), relative);
        }
      } finally {
        html.close();
      }
    }
  } finally {
    sitemap.close();
  }
}

function pagesFor(morningPaths) {
  return new Map([
    ['/', { locale: 'en', paths: {} }],
    ...Object.entries(localePaths).map(([locale, relative]) => [relative, { locale, paths: localePaths }]),
    ...Object.entries(morningPaths).map(([locale, relative]) => [relative, { locale, paths: morningPaths }]),
    [jaArticle, { locale: 'ja', paths: { ja: jaArticle } }],
  ]);
}

async function verifyConfiguredRoutes() {
  const project = path.join(directory, 'saylo.config.json');
  const astro = path.join(directory, 'astro.config.mjs');
  const sourceConfig = await readFile(project, 'utf8');
  const sourceAstro = await readFile(astro, 'utf8');
  const catalog = path.join(directory, 'locales/pt-BR');
  const article = path.join(directory, 'src/content/articles/pt-BR');
  const probe = path.join(directory, 'src/pages/test-published-index.json.ts');
  const customIndexes = { 'pt-BR': '/br/', en: '/en/', ko: '/kr/', ja: '/ja/' };
  const customMorning = { 'pt-BR': '/br/guias/manhã/', en: '/en/guias/kyoto-morning/', ko: '/kr/guias/교토-아침-산책/' };
  const customJapan = '/ja/guias/雨の日の京都/';

  try {
    await mkdir(catalog);
    const baseMessages = JSON.parse(await readFile(path.join(directory, 'locales/en/common.json'), 'utf8'));
    await writeFile(path.join(catalog, 'common.json'), JSON.stringify({
      ...baseMessages,
      siteTitle: 'Caderno de viagens', siteDescription: 'Relatos de viagem', languageLabel: 'Idioma',
    }));
    await mkdir(article);
    const sourceArticle = await readFile(path.join(directory, 'src/content/articles/en/kyoto-morning.md'), 'utf8');
    await writeFile(path.join(article, 'morning.md'), sourceArticle.replace('locale: en', 'locale: pt-BR')
      .replace('slug: kyoto-morning', 'slug: manhã'));
    await writeFile(project, JSON.stringify({ ...JSON.parse(sourceConfig), baseLocale: 'pt-BR', checkLocales: ['en', 'ko', 'ja'] }));
    await writeFile(astro, sourceAstro.replace('publicationRoutes(config)', `publicationRoutes(config, {
      articleSegment: 'guias', localePrefixes: { 'pt-BR': 'br', ko: 'kr' },
    })`));
    await writeFile(probe, `import { getPublishedSite } from '../lib/articles';
      export async function GET() {
        const index = getPublishedSite();
        const { pages } = await index;
        return Response.json({ shared: index === getPublishedSite(), frozen: Object.isFrozen(pages) });
      }`);
    await npm(['run', 'build'], origin, { SAYLO_ROUTE_INDEX: '1' });
    await verifyOutput(new Map([
      ['/', { locale: 'pt-BR', paths: {} }],
      ...Object.entries(customIndexes).map(([locale, relative]) => [relative, { locale, paths: customIndexes }]),
      ...Object.entries(customMorning).map(([locale, relative]) => [relative, { locale, paths: customMorning }]),
      [customJapan, { locale: 'ja', paths: { ja: customJapan } }],
    ]), new Map(), customIndexes);
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, 'dist/test-published-index.json'), 'utf8')),
      { shared: true, frozen: true });
    assert.match(await readFile(path.join(directory, 'dist/index.html'), 'utf8'), /<title>Caderno de viagens<\/title>/);
    assert.equal(JSON.parse((await npm(['run', '--silent', 'site:audit', '--', '--strict'])).stdout).passed, true);
    const routeArgs = ['run', '--silent', 'site:routes', '--', '--before', previousRouteIndex, '--after', routeIndex, '--status', '308'];
    const plan = JSON.parse((await npm(routeArgs)).stdout);
    assert.equal(plan.blocked, false);
    assert.deepEqual(plan.redirects, [
      { from: enArticle, to: customMorning.en, status: 308 },
      { from: new URL(jaArticle, origin).pathname, to: new URL(customJapan, origin).pathname, status: 308 },
      { from: localePaths.ko, to: customIndexes.ko, status: 308 },
      { from: new URL(koArticle, origin).pathname, to: new URL(customMorning.ko, origin).pathname, status: 308 },
    ]);
    assert.ok(plan.changes.some(row => row.articleId === 'kyoto-morning' && row.locale === 'pt-BR' && row.action === 'added'));
    const approved = JSON.parse((await npm([...routeArgs, '--approve-plan', plan.planId])).stdout);
    assert.equal(approved.format, 'saylo-route-redirects/v1');
    assert.deepEqual(approved.redirects, plan.redirects);
    await assert.rejects(npm([...routeArgs, '--approve-plan', 'stale']), error => /differs from the reviewed plan/.test(error.stderr));
    console.log('[astro-starter] Previous and current builds produced a reviewed URL migration plan for the configured prefix and section.');
    for (const [overrides, issue] of [
      [`localePrefixes: { ko: 'en' }`, /Duplicate locale URL prefix/],
      [`localePrefixes: { fr: 'fr' }`, /undeclared locale/],
      [`articleSegment: 'nested/path'`, /one lowercase URL segment/],
    ]) {
      await writeFile(astro, sourceAstro.replace('publicationRoutes(config)', `publicationRoutes(config, { ${overrides} })`));
      await assert.rejects(astroBuild(), error => issue.test(error.stderr + error.stdout));
    }
  } finally {
    await writeFile(astro, sourceAstro);
    await writeFile(project, sourceConfig);
    await rm(probe, { force: true });
    await rm(path.join(article, 'morning.md'), { force: true });
    await rm(path.join(catalog, 'common.json'), { force: true });
    // Empty locale directories can still be discovered by catalog validation.
    await Promise.all([rmdir(catalog), rmdir(article)]);
  }
  console.log('[astro-starter] Configured BCP 47 locale, URL prefixes, shared build index and sitemap verified.');
}

const astroBuild = (settings, site = origin) => npm(['exec', '--offline', '--', 'astro', 'build'], site, settings);
const publicationReport = async () => JSON.parse((await npm(['run', '--silent', 'publication:report'])).stdout);
const strictBuild = () => npm(['run', 'build:strict']);
const rejectStrict = message => assert.rejects(run(['scripts/publication.mjs', '--strict']),
  error => message.test(error.stdout + error.stderr));
const alternate = path.join(directory, 'src/content/articles/en/conflict.md');
async function expectRejectedArticle(fields, message) {
  await writeFile(alternate, `---\narticleId: ${fields.articleId}\nlocale: ${fields.locale}\nslug: "${fields.slug}"\n`
    + 'title: Conflict\ndescription: A fixture that should not build.\ndraft: false\n---\n\nConflict.\n', { flag: 'wx' });
  try {
    await assert.rejects(astroBuild(), error => message.test(error.stdout + error.stderr));
  } finally {
    await rm(alternate);
  }
}

async function verifyPublication() {
  const enFile = path.join(directory, 'src/content/articles/en/kyoto-morning.md');
  const koFile = path.join(directory, 'src/content/articles/ko/kyoto-morning.md');
  const base = await readFile(enFile, 'utf8');
  const ko = await readFile(koFile, 'utf8');
  const article = (report, locale) => report.articles.find(row => row.articleId === 'kyoto-morning' && row.locale === locale);
  const sitemap = path.join(directory, 'dist/sitemap.xml');
  const originalSitemap = await readFile(sitemap, 'utf8');
  const privateReport = path.join(directory, 'dist/__saylo-publication-report.json');
  const reviews = path.join(directory, 'reviews.json');

  const initial = await publicationReport();
  assert.equal(initial.format, 'saylo-publication-report/v1');
  assert.equal(initial.blocked, true);
  assert.deepEqual(article(initial, 'ko').issues, ['article-review-required']);
  assert.match(article(initial, 'ko').reviewRevision, /^[0-9a-f]{64}$/);
  assert.equal(article(initial, 'ja').draft, true);
  const standalone = initial.articles.find(row => row.articleId === 'kyoto-rain');
  assert.equal(standalone.sourceLocale, 'ja');
  assert.deepEqual(standalone.issues, []);
  assert.equal(initial.uiApprovals.entries.length, 6);
  assert.ok(initial.uiApprovals.entries.every(entry => entry.status === 'unapproved'));
  assert.equal(await readFile(sitemap, 'utf8'), originalSitemap);
  await assert.rejects(lstat(privateReport), { code: 'ENOENT' });
  await assert.rejects(lstat(reviews), { code: 'ENOENT' });
  await rejectStrict(/kyoto-morning\/ko article-review-required/);

  const checkpointed = ko.replace('draft: false', `draft: false\nreviewedRevision: ${article(initial, 'ko').reviewRevision}`);
  await writeFile(koFile, checkpointed);
  // Unused messages may be present independently of the publication selection.
  for (const locale of ['en', 'ko', 'ja']) {
    const file = path.join(directory, 'locales', locale, 'common.json');
    const messages = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...messages, unused: 'Outside the article UI' }));
  }
  const exportWork = await npm(['exec', '--offline', '--', 'saylo', 'export', '--reviews', 'reviews.json']);
  const work = JSON.parse(exportWork.stdout);
  assert.equal(work.entries.length, 8);
  work.entries = work.entries.filter(entry => entry.id !== 'unused');
  await writeFile(path.join(directory, 'ui-work.json'), JSON.stringify(work));
  await npm(['exec', '--offline', '--', 'saylo', 'approve', '--reviews', 'reviews.json', '--file', 'ui-work.json', '--apply']);
  const ledger = await readFile(reviews, 'utf8');

  const ready = await publicationReport();
  assert.equal(ready.blocked, false);
  assert.equal(ready.uiApprovals.passed, true);
  assert.deepEqual(article(ready, 'ko').issues, []);
  await strictBuild();
  await verifyOutput(pagesFor(morning));
  await assert.rejects(lstat(privateReport), { code: 'ENOENT' });
  await verifyAstroDeployment({ directory, run,
    build: site => npm(['run', 'build:strict'], site, { SAYLO_DEPLOYMENT_EVIDENCE: '1' }) });

  await writeFile(enFile, base + '\nAdditional source paragraph.\n');
  const edited = await publicationReport();
  assert.equal(edited.blocked, true);
  assert.notEqual(article(edited, 'ko').sourceRevision, article(ready, 'ko').sourceRevision);
  assert.deepEqual(article(edited, 'ko').issues, ['article-review-stale']);
  await rejectStrict(/kyoto-morning\/ko article-review-stale/);
  await assert.rejects(run(['scripts/publication.mjs', '--strict'], origin, { SAYLO_DEPLOYMENT_EVIDENCE: '1' }),
    error => /Saylo publication check failed/.test(error.stdout + error.stderr));
  await assert.rejects(lstat(path.join(directory, '.saylo/deployment-build.json')), { code: 'ENOENT' });

  await writeFile(enFile, base);
  await writeFile(koFile, checkpointed + '\n번역 문단을 추가했습니다.\n');
  assert.deepEqual(article(await publicationReport(), 'ko').issues, ['article-review-stale']);
  const bodyless = checkpointed.split(/\r?\n---\r?\n/)[0] + '\n---\n\n<!-- editorial note -->\n';
  await writeFile(koFile, bodyless);
  const empty = await publicationReport();
  assert.equal(empty.blocked, true);
  assert.deepEqual(article(empty, 'ko').issues, ['body-missing']);
  await writeFile(koFile, checkpointed);

  const catalog = path.join(directory, 'locales/ko/common.json');
  const original = JSON.parse(await readFile(catalog, 'utf8'));
  await writeFile(catalog, JSON.stringify({ ...original, siteTitle: '다른 사이트 제목' }));
  const staleUi = await publicationReport();
  assert.equal(staleUi.blocked, true);
  assert.deepEqual(staleUi.uiApprovals.entries.filter(entry => entry.status !== 'approved'), [
    { locale: 'ko', namespace: 'common', id: 'siteTitle', status: 'stale-translation' },
  ]);
  await rejectStrict(/ko common:siteTitle stale-translation/);
  await astroBuild();
  await verifyOutput(pagesFor(morning));
  assert.equal(await readFile(reviews, 'utf8'), ledger);
  console.log('[astro-starter] Scoped publication reports, editorial checkpoints, opt-in blocking and existing routes verified.');
}

async function verifyAdvertising() {
  const seller = 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0';
  const check = (site, settings, args = []) => npm(['run', '--silent', 'ads:check', '--', ...args], site, settings);
  const adsFile = path.join(directory, 'public/ads.txt');
  const deployedFile = path.join(directory, 'dist/ads.txt');
  await assert.rejects(check(origin, adSense), error => JSON.parse(error.stdout).issues[0].code === 'file-missing');
  await assert.rejects(lstat(deployedFile), { code: 'ENOENT' });
  await mkdir(path.dirname(adsFile), { recursive: true });
  const malformed = '# sellers\ngoogle.com, bad, OTHER\n';
  await writeFile(adsFile, malformed);
  await assert.rejects(check(origin, adSense), error => {
    assert.deepEqual(JSON.parse(error.stdout).issues.map(issue => issue.code),
      ['invalid-seller-record', 'no-sellers-or-referrals', 'adsense-direct-record-missing']);
    return true;
  });
  assert.equal(await readFile(adsFile, 'utf8'), malformed);
  const supplied = `# Operator-supplied file\nOWNERDOMAIN=example.test\n${seller}\n`;
  await writeFile(adsFile, supplied);
  assert.equal(JSON.parse((await check(origin, adSense)).stdout).sellers, 1);

  const excluded = path.join(directory, 'src/content/articles/ja/kyoto-rain.md');
  const source = await readFile(excluded, 'utf8');
  await writeFile(excluded, source.replace('draft: false', 'draft: false\nads: false'));
  const liveArticles = [enArticle, koArticle];
  try {
    await assert.rejects(astroBuild({ ...adSense, SAYLO_ADSENSE_CLIENT: 'invalid' }),
      error => /Set SAYLO_ADSENSE_CLIENT and SAYLO_ADSENSE_SLOT/.test(error.stdout + error.stderr));
    await astroBuild(adSense);
    await verifyOutput(pagesFor(morning), new Map(liveArticles.map(page => [page, 'adsense'])));
    assert.equal(await readFile(deployedFile, 'utf8'), supplied);
    assert.equal(await readFile(adsFile, 'utf8'), supplied);
    await verifyDeploymentAudit();
    await astroBuild({ SAYLO_AD_PROVIDER: 'custom' });
    await verifyOutput(pagesFor(morning), new Map(liveArticles.map(page => [page, 'custom'])));
    await astroBuild({ ...adSense, SAYLO_AD_PROVIDER: 'off' });
    await verifyOutput(pagesFor(morning));
  } finally {
    await writeFile(excluded, source);
  }

  let htmlFallback = false;
  const server = createServer((request, response) => {
    if (request.url === '/ads.txt') {
      response.writeHead(302, { location: '/managed/ads.txt' }).end();
    } else if (request.url === '/managed/ads.txt' && !htmlFallback) {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(supplied);
    } else {
      response.writeHead(200, { 'content-type': 'text/html' }).end('<html>Fallback</html>');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const site = `http://127.0.0.1:${server.address().port}`;
    const live = JSON.parse((await check(site, adSense, ['--live'])).stdout);
    assert.equal(live.source, `${site}/ads.txt`);
    assert.equal(live.finalUrl, `${site}/managed/ads.txt`);
    assert.equal(live.status, 200);
    assert.equal(live.passed, true);
    htmlFallback = true;
    await assert.rejects(check(site, adSense, ['--live']),
      error => JSON.parse(error.stdout).issues[0].code === 'expected-text-plain');
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  console.log('[astro-starter] Opt-in article ads, responsive slots and read-only root ads.txt checks verified.');
}

async function verifyDeploymentAudit() {
  const audit = (site, args) => run(['scripts/audit-site.mjs', '--ads', ...args], site, adSense);
  const local = JSON.parse((await audit(origin, ['--strict'])).stdout);
  assert.equal(local.passed, true);
  assert.equal(local.auditedPages, pagesFor(morning).size);
  assert.equal(local.ads.passed, true);

  const koPage = path.join(directory, 'dist', koArticle.slice(1), 'index.html');
  const html = await readFile(koPage, 'utf8');
  const dom = new JSDOM(html);
  try {
    dom.window.document.querySelector('head link[hreflang=en]').remove();
    const broken = dom.serialize();
    await writeFile(koPage, broken);
    const reported = JSON.parse((await audit(origin, [])).stdout);
    assert.equal(reported.passed, false);
    assert.ok(reported.issues.some(issue => issue.code === 'missing-reciprocal-hreflang'));
    assert.ok(reported.issues.some(issue => issue.code === 'sitemap-hreflang-mismatch'));
    await assert.rejects(audit(origin, ['--strict']), error => error.code === 1 && !JSON.parse(error.stdout).passed);
    assert.equal(await readFile(koPage, 'utf8'), broken);
  } finally {
    dom.window.close();
    await writeFile(koPage, html);
  }

  await withAstroOutput(directory, async site => {
    await astroBuild({ ...adSense, SAYLO_SITE_INDEX: '1', SAYLO_ROUTE_INDEX: '1' }, site);
    const options = ['--live', '--strict'];
    const indexFile = path.join(directory, '.saylo/site-index.json');
    const savedIndex = await readFile(indexFile, 'utf8');
    assert.equal(JSON.parse(savedIndex).origin, site);
    assert.equal(JSON.parse(savedIndex).format, 'saylo-site-index/v1');
    const savedRoutes = await readFile(routeIndex, 'utf8');
    const routes = JSON.parse(savedRoutes);
    assert.equal(routes.format, 'saylo-route-index/v1');
    assert.equal(routes.origin, site);
    assert.deepEqual(routes.pages.map(({ locale, url, alternates }) => ({ locale, url, alternates })), JSON.parse(savedIndex).pages);
    assert.equal(routes.pages.some(page => page.articleId === 'kyoto-morning' && page.locale === 'ja'), false);
    assert.ok(routes.pages.filter(page => page.kind === 'article').every(page => /^[a-f0-9]{64}$/.test(page.contentSha256)));
    for (const { url, htmlSha256 } of routes.pages) {
      const relative = decodeURIComponent(new URL(url).pathname).slice(1);
      const bytes = await readFile(path.join(directory, 'dist', relative, 'index.html'));
      assert.equal(htmlSha256, createHash('sha256').update(bytes).digest('hex'));
    }
    await assert.rejects(lstat(path.join(directory, 'dist/__saylo-build-site-index.json')), { code: 'ENOENT' });
    await assert.rejects(lstat(path.join(directory, 'dist/__saylo-build-route-index.json')), { code: 'ENOENT' });
    await npm(['run', '--silent', 'publication:report'], origin, { SAYLO_SITE_INDEX: '1', SAYLO_ROUTE_INDEX: '1' });
    assert.equal(await readFile(indexFile, 'utf8'), savedIndex);
    assert.equal(await readFile(routeIndex, 'utf8'), savedRoutes);
    const live = JSON.parse((await audit(site, options)).stdout);
    assert.equal(live.passed, true);
    assert.equal(live.auditedPages, local.auditedPages);
    assert.equal(live.ads.finalUrl, site + '/ads.txt');
    const indexed = [...options, '--site-index', indexFile];
    assert.equal(JSON.parse((await audit(site, indexed)).stdout).expectedPages, live.auditedPages);
    assert.equal(JSON.parse((await audit(site, ['--strict', '--site-index', indexFile])).stdout).passed, true);
    await assert.rejects(audit(origin, ['--strict', '--site-index', indexFile]), error =>
      JSON.parse(error.stdout).issues.some(issue => issue.code === 'invalid-site-index'));
    await assert.rejects(audit(site, [...indexed, '--concurrency', '2', '--max-requests', '2']), error =>
      JSON.parse(error.stdout).issues.some(issue => issue.code === 'audit-request-limit'));
    await assert.rejects(audit(site, [...indexed, '--max-response-bytes', '32']), error =>
      JSON.parse(error.stdout).issues.some(issue => issue.code === 'audit-response-byte-limit'));

    const sitemapFile = path.join(directory, 'dist/sitemap.xml');
    const originalSitemap = await readFile(sitemapFile, 'utf8');
    await assert.rejects(audit(site, [...indexed, '--max-total-bytes', String(Buffer.byteLength(originalSitemap) + 16)]),
      error => JSON.parse(error.stdout).issues.some(issue => issue.code === 'audit-total-byte-limit'));
    const omittedFile = path.join(directory, 'dist', jaArticle.slice(1), 'index.html');
    const omittedPage = await readFile(omittedFile, 'utf8');
    const xml = new JSDOM(originalSitemap, { contentType: 'application/xml' });
    try {
      const omittedUrl = new URL(jaArticle, site).href;
      const loc = [...xml.window.document.getElementsByTagNameNS(sitemapNamespace, 'loc')].find(node => node.textContent === omittedUrl);
      loc.parentNode.remove();
      await writeFile(sitemapFile, xml.serialize());
      await rm(omittedFile);
      assert.equal(JSON.parse((await audit(site, options)).stdout).passed, true);
      await assert.rejects(audit(site, indexed), error => {
        const { issues } = JSON.parse(error.stdout);
        return issues.some(issue => issue.code === 'expected-page-missing-from-sitemap' && issue.url === omittedUrl) &&
          issues.some(issue => issue.code === 'http-status' && issue.status === 404 && issue.url === omittedUrl);
      });
      assert.equal(await readFile(indexFile, 'utf8'), savedIndex);
    } finally {
      xml.window.close();
      await writeFile(sitemapFile, originalSitemap);
      await writeFile(omittedFile, omittedPage);
    }
    if (browserCheck) await verifyAstroBrowser({ directory, origin: site, enArticle, koArticle,
      browser: values.browser, maxShift, maxCatalogBytes });

    const beforeFile = path.join(directory, '.saylo/before-audit.json');
    await writeFile(beforeFile, savedRoutes);
    const scopedArgs = [...options, '--changed-from', beforeFile, '--route-index', routeIndex];
    const unchanged = JSON.parse((await audit(site, scopedArgs)).stdout);
    assert.deepEqual(unchanged.coverage.html, { selected: 0, checked: 0, unverified: 0, skipped: routes.pages.length });
    const sourceFile = path.join(directory, 'src/content/articles/en/kyoto-morning.md');
    const originalSource = await readFile(sourceFile, 'utf8');
    try {
      await writeFile(sourceFile, originalSource + '\n\nA small change to this article.\n');
      await astroBuild({ ...adSense, SAYLO_ROUTE_INDEX: '1' }, site);
      const changed = JSON.parse((await audit(site, scopedArgs)).stdout);
      assert.deepEqual(changed.coverage.html, { selected: 2, checked: 2, unverified: 0, skipped: routes.pages.length - 2 });
      assert.equal(changed.sitemapPages, routes.pages.length);
      assert.equal(changed.coverage.requests, 4); // Sitemap, two language variants and ads.txt.
    } finally {
      await writeFile(sourceFile, originalSource);
      await astroBuild({ ...adSense, SAYLO_ROUTE_INDEX: '1' }, site);
    }
    console.log('[astro-starter] Scoped deployment audit checked the whole sitemap and both language variants of the changed article.');

    await rm(koPage);
    await assert.rejects(audit(site, options), error => {
      const report = JSON.parse(error.stdout);
      return report.issues.some(issue => issue.code === 'http-status' && issue.status === 404) &&
        report.issues.some(issue => issue.code === 'unavailable-alternate');
    });
    await rm(path.join(directory, 'dist/ads.txt'));
    await assert.rejects(audit(site, options), error => JSON.parse(error.stdout).ads.status === 404);
  });
  console.log('[astro-starter] Read-only local/HTTP audit and strict failures for broken links and missing deployed files verified.');
}

async function verifyAstroKeySelection() {
  const route = 'src/pages/key-scan';
  const file = route + '/index.astro';
  const page = path.join(directory, file);
  const config = path.join(directory, 'astro.config.mjs');
  const generated = path.join(directory, 'dist/key-scan/index.html');
  const added = { astroFrontmatter: 'Title from frontmatter', astroAttribute: 'Title from an attribute',
    astroTemplate: 'Text from an Astro expression', astroScript: 'Browser script key', astroComment: 'Unused comment key' };
  for (const locale of ['en', 'ko', 'ja']) {
    const filename = path.join(directory, 'locales', locale, 'common.json');
    const original = JSON.parse(await readFile(filename, 'utf8'));
    await writeFile(filename, JSON.stringify({ ...original, ...added }));
  }
  const source = [
    '---',
    "import { createRequestI18n } from 'virtual:saylo/server';",
    "import contract from 'virtual:saylo/catalog-release-contract';",
    "const i18n = await createRequestI18n({ locale: 'en', initialNamespaces: ['common'] });",
    'const { t: msg } = i18n;',
    "const title = msg('common:astroFrontmatter');",
    '---',
    '<h1 data-scan={JSON.stringify(contract?.selectedKeys)}>{title}</h1>',
    "<p title={msg('common:astroAttribute')}>한글😀 {true ? <strong>{msg('common:astroTemplate')}</strong> : null}</p>",
    "<script is:inline>function t(key) { return key; } t('common:astroScript');</script>",
    "<!-- {msg('common:astroComment')} -->",
  ].join('\r\n');
  await mkdir(path.dirname(page));
  await writeFile(page, source);
  const original = await readFile(config, 'utf8');
  const keys = ['common:languageLabel', 'common:siteDescription', 'common:siteTitle'];
  const from = ['src'];
  await writeFile(config, original.replace('saylo(config)', `saylo({ ...config, emitCatalogRelease: true,
    includeKeys: { from: ${JSON.stringify(from)}, astro: true, dynamicKeys: ${JSON.stringify(keys)} } })`));

  const cli = args => npm(['exec', '--offline', '--', 'saylo-key-usage', ...args]);
  const report = JSON.parse((await cli(['--astro', ...from.flatMap(value => ['--from', value]),
    ...keys.flatMap(key => ['--dynamic-key', key])])).stdout);
  assert.deepEqual(report.selectedKeys, [
    'common:astroAttribute', 'common:astroFrontmatter', 'common:astroScript', 'common:astroTemplate', ...keys,
  ]);
  assert.ok(report.unreferencedCandidates.includes('common:astroComment'));
  const line = source.split('\r\n')[8];
  assert.deepEqual(report.usages.find(use => use.key === 'common:astroTemplate' && use.kind === 'call'),
    { key: 'common:astroTemplate', kind: 'call', file, line: 9, column: line.indexOf("msg('common:astroTemplate')") + 1 });

  await astroBuild();
  const result = new JSDOM(await readFile(generated, 'utf8'));
  try {
    assert.deepEqual(JSON.parse(result.window.document.querySelector('h1').dataset.scan), report.selectedKeys);
    assert.equal(result.window.document.querySelector('strong').textContent, added.astroTemplate);
  } finally { result.window.close(); }

  await writeFile(page, source + '\r\n<p>{msg(Astro.url.pathname)}</p>');
  const dynamic = JSON.parse((await cli(['--from', file])).stdout);
  assert.equal(dynamic.blocked, false);
  assert.ok(dynamic.diagnostics.some(issue => issue.code === 'DYNAMIC_KEY' && !issue.blocking));
  assert.ok(dynamic.selectedKeys.includes('common:astroComment'));
  assert.deepEqual(dynamic.unreferencedCandidates, []);

  await writeFile(page, '---\nconst invalid = ;\n---');
  await assert.rejects(cli(['--from', file]), error => error.code === 1 &&
    JSON.parse(error.stdout).diagnostics.some(issue => issue.code === 'UNSUPPORTED_SOURCE'));
  console.log('[astro-starter] Astro key usage, original positions, selected SSR catalog and dynamic fallback verified.');
}

try {
  const manifest = await prepareLocalStarter('astro', directory, {
    tarballsDirectory: values['tarballs-dir'] && path.resolve(values['tarballs-dir']),
    manifestSha256: values['manifest-sha256'],
  });
  assert.deepEqual(manifest.packages.map(pack => pack.name).sort(),
    ['@0disoft/saylo-core', '@0disoft/saylo-typegen', '@0disoft/saylo-vite']);
  assert.equal(new Set(manifest.packages.map(pack => pack.version)).size, 1);
  for (const pack of manifest.packages) {
    const bytes = await readFile(path.join(directory, pack.file));
    assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), pack.integrity);
  }
  await assert.rejects(prepareLocalStarter('astro', directory), /Destination must be empty/);
  if (browserCheck) {
    const file = path.join(directory, 'package.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    manifest.devDependencies['playwright-core'] = '1.65.2';
    await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
  }
  await npm(['install', '--workspaces=false', '--ignore-scripts', '--no-audit', '--no-fund']);
  const lock = JSON.parse(await readFile(path.join(directory, 'package-lock.json'), 'utf8'));
  for (const pack of manifest.packages) {
    const location = `node_modules/${pack.name}`;
    assert.equal(lock.packages[location].integrity, pack.integrity);
    assert.ok(lock.packages[location].resolved.startsWith('file:vendor/'));
    assert.equal((await lstat(path.join(directory, location))).isSymbolicLink(), false);
  }
  console.log('[astro-starter] Exported packages installed independently.');

  console.log((await npm(['run', 'build'])).stdout.trim());
  await verifyOutput(pagesFor(morning));
  await assert.rejects(lstat(routeIndex), { code: 'ENOENT' });
  const draft = path.join(directory, 'src/content/articles/ja/kyoto-morning.md');
  const draftSource = await readFile(draft, 'utf8');
  // Published translations can share a slug on different locale paths.
  await writeFile(draft, draftSource.replace('draft: true', 'draft: false').replace('slug: 京都の朝散歩', 'slug: kyoto-morning'));
  await astroBuild();
  await verifyOutput(pagesFor({ ...morning, ja: translatedArticle }));
  await writeFile(draft, draftSource);
  await astroBuild({ SAYLO_ROUTE_INDEX: '1' });
  await verifyOutput(pagesFor(morning));
  await writeFile(previousRouteIndex, await readFile(routeIndex));
  console.log('[astro-starter] Generated HTML, language links and the sitemap follow the same published URLs.');
  await verifyAdvertising();
  await verifyPublication();

  await expectRejectedArticle({ articleId: 'different', locale: 'en', slug: 'Kyoto-Morning' }, /Duplicate article URL/);
  await expectRejectedArticle({ articleId: 'kyoto-morning', locale: 'en', slug: 'second' }, /Duplicate article translation/);
  await expectRejectedArticle({ articleId: 'different', locale: 'en', slug: 'a%2Fb' }, /slug/);
  await expectRejectedArticle({ articleId: 'different', locale: 'en-US', slug: 'extra' }, /locale/);
  await assert.rejects(npm(['exec', '--offline', '--', 'astro', 'build'], 'https://example.test/blog'),
    error => /Set SAYLO_SITE_URL/.test(error.stdout + error.stderr));
  console.log('[astro-starter] Duplicate routes, duplicate translations, invalid slugs, unknown locales and invalid origins rejected.');
  await verifyConfiguredRoutes();
  await verifyAstroKeySelection();
} catch (error) {
  if (error.stdout) console.error(error.stdout.trim());
  if (error.stderr) console.error(error.stderr.trim());
  throw error;
} finally {
  assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
