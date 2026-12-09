import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { JSDOM } from 'jsdom';
import { prepareLocalStarter } from './prepare-local-starter.mjs';

const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'Run with npm run verify:starter:astro.');
const directory = await mkdtemp(path.join(os.tmpdir(), 'saylo-astro-starter-'));
const origin = 'https://journal.example.test';
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !['npm_config_allow_scripts', 'node_path'].includes(name.toLowerCase())));
const exec = promisify(execFile);
const npm = (args, site = origin) => exec(process.execPath, [npmCli, ...args], {
  cwd: directory, env: { ...env, SAYLO_SITE_URL: site, ASTRO_TELEMETRY_DISABLED: '1' },
  windowsHide: true, timeout: 240000, maxBuffer: 4 * 1024 * 1024,
});

const enArticle = '/en/articles/kyoto-morning/';
const koArticle = '/ko/articles/교토-아침-산책/';
const jaArticle = '/ja/articles/雨の日の京都/';
const translatedArticle = '/ja/articles/kyoto-morning/';
const localePaths = { en: '/en/', ko: '/ko/', ja: '/ja/' };
const morning = { en: enArticle, ko: koArticle };
const url = relative => new URL(relative, origin).href;
const urls = paths => Object.fromEntries(Object.entries(paths).map(([locale, relative]) => [locale, url(relative)]));
const xhtml = 'http://www.w3.org/1999/xhtml';
const sitemapNamespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';

async function verifyOutput(pages) {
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
        assert.deepEqual(switcher.map(link => [link.hreflang, link.href]), relative === '/' ? Object.entries(urls(localePaths)) : expected);
        if (relative.includes('/articles/')) {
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

const astroBuild = () => npm(['exec', '--offline', '--', 'astro', 'build']);
const publicationReport = async () => JSON.parse((await npm(['run', '--silent', 'publication:report'])).stdout);
const strictBuild = () => npm(['run', 'build:strict']);
const rejectStrict = message => assert.rejects(strictBuild(), error => message.test(error.stdout + error.stderr));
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

  await writeFile(enFile, base + '\nAdditional source paragraph.\n');
  const edited = await publicationReport();
  assert.equal(edited.blocked, true);
  assert.notEqual(article(edited, 'ko').sourceRevision, article(ready, 'ko').sourceRevision);
  assert.deepEqual(article(edited, 'ko').issues, ['article-review-stale']);
  await rejectStrict(/kyoto-morning\/ko article-review-stale/);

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

try {
  const manifest = await prepareLocalStarter('astro', directory);
  assert.deepEqual(manifest.packages.map(pack => pack.name).sort(),
    ['@0disoft/saylo-core', '@0disoft/saylo-typegen', '@0disoft/saylo-vite']);
  assert.equal(new Set(manifest.packages.map(pack => pack.version)).size, 1);
  for (const pack of manifest.packages) {
    const bytes = await readFile(path.join(directory, pack.file));
    assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), pack.integrity);
  }
  await assert.rejects(prepareLocalStarter('astro', directory), /Destination must be empty/);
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
  const draft = path.join(directory, 'src/content/articles/ja/kyoto-morning.md');
  const draftSource = await readFile(draft, 'utf8');
  // Published translations can share a slug on different locale paths.
  await writeFile(draft, draftSource.replace('draft: true', 'draft: false').replace('slug: 京都の朝散歩', 'slug: kyoto-morning'));
  await astroBuild();
  await verifyOutput(pagesFor({ ...morning, ja: translatedArticle }));
  await writeFile(draft, draftSource);
  await astroBuild();
  await verifyOutput(pagesFor(morning));
  console.log('[astro-starter] Generated HTML, language links and the sitemap follow the same published URLs.');
  await verifyPublication();

  await expectRejectedArticle({ articleId: 'different', locale: 'en', slug: 'Kyoto-Morning' }, /Duplicate article URL/);
  await expectRejectedArticle({ articleId: 'kyoto-morning', locale: 'en', slug: 'second' }, /Duplicate article translation/);
  await expectRejectedArticle({ articleId: 'different', locale: 'en', slug: 'a%2Fb' }, /slug/);
  await expectRejectedArticle({ articleId: 'different', locale: 'en-US', slug: 'extra' }, /locale/);
  await assert.rejects(npm(['exec', '--offline', '--', 'astro', 'build'], 'https://example.test/blog'),
    error => /Set SAYLO_SITE_URL/.test(error.stdout + error.stderr));
  console.log('[astro-starter] Duplicate routes, duplicate translations, invalid slugs, unknown locales and invalid origins rejected.');
} catch (error) {
  if (error.stdout) console.error(error.stdout.trim());
  if (error.stderr) console.error(error.stderr.trim());
  throw error;
} finally {
  assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
