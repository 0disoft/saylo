import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { access, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyNuxtRemoteCatalogs } from './pack-fixtures/nuxt-remote.mjs';
import { repository } from './release-check.mjs';
import { copyVerifiedTarballs } from './pack-tarballs.mjs';

const { values } = parseArgs({ options: { 'tarballs-dir': { type: 'string' }, browser: { type: 'string' },
  'manifest-sha256': { type: 'string' } } });
assert.ok(values['tarballs-dir'], 'Supply --tarballs-dir with the verified Saylo artifact directory.');
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run through npm run verify:pack:nuxt.');
const env = { ...process.env, NODE_PATH: '', NUXT_TELEMETRY_DISABLED: '1', SAYLO_NUXT_PREFIX_ROUTES: '1',
  SAYLO_NUXT_HTTP_CATALOGS: '1', SAYLO_CATALOG_RELEASE_POINTER: '' };
const exec = promisify(execFile);
const browsers = values.browser ? [values.browser] : process.platform === 'win32' ? [
  path.join(process.env.PROGRAMFILES ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
] : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
const executablePath = (await Promise.all(browsers.map(async file => {
  try { await access(file); return path.resolve(file); } catch {}
}))).find(Boolean);
assert.ok(executablePath, 'No installed Chromium browser found; pass --browser <executable>.');

const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-pack-nuxt-'));
const packsDir = path.join(root, 'packs');
const app = path.join(root, 'app');
let browser, server, finished;
let serverLog = '';
async function runNpm(...args) {
  try {
    return (await exec(process.execPath, [npm, ...args], { cwd: app, env, windowsHide: true,
      maxBuffer: 8 * 1024 * 1024, timeout: 300_000 })).stdout;
  } catch (error) {
    throw new Error('Nuxt consumer npm ' + args.join(' ') + ' failed\n' + error.stdout + '\n' + error.stderr, { cause: error });
  }
}

async function stopNuxt() {
  if (server?.exitCode === null && server.signalCode === null) server.kill();
  await finished;
}

async function startNuxt(pointerUrl = '') {
  await stopNuxt();
  const socket = createServer();
  const port = await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => resolve(socket.address().port));
  });
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  const origin = 'http://127.0.0.1:' + port;
  server = spawn(process.execPath, ['.output/server/index.mjs'], { cwd: app, windowsHide: true, env: { ...env,
    NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port), SAYLO_CATALOG_RELEASE_POINTER: pointerUrl,
    SAYLO_CATALOG_BOOT_AUDIT: pointerUrl ? '1' : '' } });
  finished = new Promise(resolve => {
    server.once('exit', resolve);
    server.once('error', error => { serverLog += error.message; resolve(); });
  });
  for (const channel of [server.stdout, server.stderr]) channel.on('data', bytes => { serverLog = (serverLog + bytes).slice(-20_000); });
  const until = Date.now() + 20_000;
  while (Date.now() < until && server.exitCode === null && server.signalCode === null) {
    const ready = await fetch(origin, { signal: AbortSignal.timeout(1_000) })
      .then(response => { void response.body?.cancel().catch(() => {}); return response.ok; }, () => false);
    if (ready) return origin;
    await delay(150);
  }
  throw new Error('Nuxt server did not respond.');
}

async function verifySSR(origin, url, heading, scope, releaseId = null) {
  const response = await fetch(origin + url, { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-saylo-disposed'), '1');
  assert.equal(response.headers.get('x-saylo-scope'), scope);
  assert.equal(response.headers.get('x-saylo-release'), releaseId);
  assert.match(await response.text(), heading);
  return response.headers;
}

try {
  await mkdir(packsDir);
  const packs = await copyVerifiedTarballs(path.resolve(values['tarballs-dir']), packsDir, values['manifest-sha256']);
  await mkdir(app);
  for (const file of ['app', 'server', 'locales', 'nuxt.config.mjs', 'package.json'])
    await cp(path.join(repository, 'examples/nuxt', file), path.join(app, file), { recursive: true });
  const pkg = path.join(app, 'package.json');
  const manifest = JSON.parse(await readFile(pkg, 'utf8'));
  for (const pack of packs) manifest.dependencies[pack.name] = 'file:../packs/' + pack.filename;
  manifest.devDependencies['playwright-core'] = '1.65.2';
  await writeFile(pkg, JSON.stringify(manifest, null, 2));
  await writeFile(path.join(app, 'app/plugins/test-lifecycle.js'), `
import { defineNuxtPlugin, useRequestEvent } from '#app';
import { setResponseHeader } from 'h3';
import { isNavigationFailure, NavigationFailureType } from 'vue-router';
export default defineNuxtPlugin({
  name: 'test-lifecycle',
  dependsOn: ['saylo'],
  setup(app) {
    const instance = app.$saylo;
    const release = instance.getRevisionBootSnapshot?.().releaseId;
    if (import.meta.server) {
      const event = useRequestEvent();
      setResponseHeader(event, 'x-saylo-scope', [...new Set(instance.getBootSnapshot().catalogOutcomes.map(entry => entry.key.namespace))].sort().join(','));
      if (release) setResponseHeader(event, 'x-saylo-release', release);
      instance.onDispose(() => setResponseHeader(event, 'x-saylo-disposed', '1'));
    } else {
      window.sayloTestNavigate = async to => isNavigationFailure(await app.$router.push(to), NavigationFailureType.cancelled);
      const reflectScope = snapshot => { document.documentElement.dataset.scope = [...snapshot.loadedNamespaces].sort().join(','); };
      const unsubscribe = instance.subscribe(reflectScope);
      app.hook('app:mounted', () => {
        reflectScope(instance.getSnapshot());
        if (release) document.documentElement.dataset.release = release;
        document.documentElement.dataset.ready = '1';
      });
      instance.onDispose(() => { unsubscribe(); document.documentElement.dataset.disposed = '1'; });
    }
  },
});
`);
  console.log('[pack:nuxt] Installing Nuxt ' + manifest.dependencies.nuxt + ' and ' + packs.length + ' verified Saylo tarballs.');
  await runNpm('install', '--workspaces=false', '--ignore-scripts', '--no-audit', '--no-fund');
  const modules = await realpath(path.join(app, 'node_modules'));
  for (const pack of packs) {
    const installed = path.join(modules, pack.name);
    assert.equal((await lstat(installed)).isSymbolicLink(), false);
    assert.equal(await realpath(installed), installed);
    assert.equal(JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8')).version, pack.version);
  }
  console.log((await runNpm('run', 'build')).trim());
  const origin = await startNuxt();
  await verifySSR(origin, '/?lang=en&__saylo_audit=1', /<h1>Hello from Nuxt<\/h1>/, 'common');
  await Promise.all(Array.from({ length: 4 }, () => Promise.all([
    verifySSR(origin, '/?lang=en', /<h1>Hello from Nuxt<\/h1>/, 'common'),
    verifySSR(origin, '/about?lang=fr', /<h1>À propos de Saylo<\/h1>/, 'about,common'),
    verifySSR(origin, '/fr?lang=en', /<h1>Bonjour depuis Nuxt<\/h1>/, 'common'),
    verifySSR(origin, '/en/about?lang=fr', /<h1>About Saylo<\/h1>/, 'about,common'),
    verifySSR(origin, '/fr/about/', /<h1>À propos de Saylo<\/h1>/, 'about,common'),
  ])));
  console.log('[pack:nuxt] Concurrent en/fr SSR, query and prefix route scopes, and per-request disposal passed.');

  const { chromium } = await import(pathToFileURL(path.join(modules, 'playwright-core', 'index.mjs')));
  browser = await chromium.launch({ executablePath });
  const page = await browser.newPage();
  const problems = [];
  page.on('pageerror', error => problems.push(error.message));
  page.on('console', message => { if (/hydration.*mismatch/i.test(message.text())) problems.push(message.text()); });
  const heading = page.locator('h1');
  await page.goto(origin + '/?lang=fr');
  await page.waitForSelector('html[data-ready="1"]');
  assert.equal(await heading.textContent(), 'Bonjour depuis Nuxt');
  assert.equal(await page.locator('html').getAttribute('data-scope'), 'common');
  await page.locator('#about').click();
  await heading.filter({ hasText: 'À propos de Saylo' }).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-scope'), 'about,common');
  await page.locator('#english').click();
  await heading.filter({ hasText: 'About Saylo' }).waitFor();
  await page.locator('#home').click();
  await heading.filter({ hasText: 'Hello from Nuxt' }).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-scope'), 'common');
  await page.waitForURL('**/?lang=en');

  await page.goto(origin + '/fr/about?lang=en&campaign=sample');
  await page.waitForSelector('html[data-ready="1"]');
  assert.equal(await heading.textContent(), 'À propos de Saylo');
  assert.equal(await page.locator('html').getAttribute('data-scope'), 'about,common');
  await page.locator('#english').click();
  await page.waitForURL('**/en/about?campaign=sample');
  await heading.filter({ hasText: 'About Saylo' }).waitFor();
  await page.locator('#home').click();
  await page.waitForURL('**/en?campaign=sample');
  await heading.filter({ hasText: 'Hello from Nuxt' }).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-scope'), 'common');
  await page.goBack();
  await heading.filter({ hasText: 'About Saylo' }).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-scope'), 'about,common');
  await page.goBack();
  await page.waitForURL('**/fr/about?lang=en&campaign=sample');
  await heading.filter({ hasText: 'À propos de Saylo' }).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-scope'), 'about,common');
  assert.equal(await page.locator('html').getAttribute('data-disposed'), null);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  assert.equal(await page.locator('html').getAttribute('data-disposed'), null);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await page.waitForSelector('html[data-disposed="1"]');
  assert.deepEqual(problems, []);
  await page.close();
  console.log('[pack:nuxt] Chromium hydration, query and prefix navigation, history, route scopes and disposal passed.');

  await verifyNuxtRemoteCatalogs({ app, root, modules, browser, startNuxt, verifySSR });
} catch (error) {
  if (serverLog) console.error(serverLog);
  throw error;
} finally {
  try { await browser?.close(); }
  finally {
    await stopNuxt();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}
