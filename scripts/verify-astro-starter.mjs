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
