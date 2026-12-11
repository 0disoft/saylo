import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { decodeBootSnapshot, decodeRevisionBootSnapshot } from '@0disoft/saylo-core/runtime';
import { writeCatalogRelease } from '@0disoft/saylo-vite';
import { applyCatalogPromotion, createCatalogDeploymentTargets, createFileCatalogPromotionStore, planCatalogPromotion, planCatalogRollback,
  readCatalogReleaseInventory, verifyCatalogDeployment } from '@0disoft/saylo-vite/catalog-promotion';

const root = fileURLToPath(new URL('.', import.meta.url));
const { values } = parseArgs({ options: {
  'release-format': { type: 'string', default: 'v1' }, browser: { type: 'string' }, 'background-refresh': { type: 'boolean' },
} });
const releaseFormat = values['release-format'];
assert.ok(['v1', 'v2', 'v3'].includes(releaseFormat), 'Choose --release-format v1, v2 or v3.');
const scratch = await mkdtemp(path.join(os.tmpdir(), 'saylo-sveltekit-http-'));
const routeCatalogScopesDocument = JSON.parse(await readFile(new URL('./src/lib/catalog-route-scopes.json', import.meta.url), 'utf8'));
const browserFile = await readFile(new URL('./test/http-catalogs-browser.mjs', import.meta.url));
const catalogDir = path.join(scratch, 'cdn');
const artifactDir = path.join(scratch, 'output');
const request = globalThis.fetch.bind(globalThis);
let cdn, app, browser, timeout;
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
async function stopBrowser() {
  if (!browser?.pid || browser.exitCode !== null || browser.signalCode !== null) return;
  const ended = new Promise(resolve => browser.once('exit', resolve));
  if (process.platform === 'win32') {
    try { await promisify(execFile)('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { windowsHide: true }); }
    catch { browser.kill(); }
  } else browser.kill('SIGTERM');
  let timer;
  await Promise.race([ended, new Promise(resolve => { timer = setTimeout(() => { browser.kill('SIGKILL'); resolve(); }, 3000); })]);
  clearTimeout(timer);
}

try {
  await cp(path.join(root, 'locales'), path.join(scratch, 'locales'), { recursive: true });
  const contract = JSON.parse(await readFile(path.join(root, 'build/client/saylo-catalogs/contract.json'), 'utf8'));
  async function makeRelease(label) {
    for (const locale of ['ko', 'en']) for (const namespace of ['demo', 'about']) {
      // Preserve one v2 object so B must load it from A's upload.
      if (label === 'B' && locale === 'ko' && namespace === 'about') continue;
      const file = path.join(scratch, 'locales', locale, `${namespace}.json`);
      const messages = JSON.parse(await readFile(file, 'utf8'));
      messages.heading = `Release ${label} ${locale.toUpperCase()} ${namespace === 'demo' ? 'home' : 'about'}`;
      if (namespace === 'about' && locale === 'ko') messages.body = `Release ${label} KO fallback`;
      if (namespace === 'about' && locale === 'en') delete messages.body;
      await writeFile(file, JSON.stringify(messages));
    }
    return writeCatalogRelease({ root: scratch, localesDir: 'locales', outDir: artifactDir, contract, releaseFormat });
  }
  const a = await makeRelease('A');
  const b = await makeRelease('B');
  assert.notEqual(a.releaseId, b.releaseId);
  const buildStore = await createFileCatalogPromotionStore(artifactDir);
  const availableUrls = new Set();
  async function upload(release, against) {
    const { artifacts } = await readCatalogReleaseInventory(buildStore, release.manifestPath,
      against ? { against: against.manifestPath } : undefined);
    assert.equal(artifacts.filter(item => item.disposition === 'reuse-candidate').length, against && releaseFormat !== 'v1' ? 1 : 0);
    for (const item of artifacts) {
      if (item.disposition === 'reuse-candidate') {
        assert.ok(availableUrls.has('/' + item.path));
        continue;
      }
      const destination = path.join(catalogDir, item.path);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(path.join(artifactDir, item.path), destination);
      availableUrls.add('/' + item.path);
    }
    const manifest = JSON.parse(await readFile(path.join(catalogDir, release.manifestPath), 'utf8'));
    const catalogPaths = new Map(artifacts.filter(item => item.kind === 'catalog').map(item => [item.sha256, item.path]));
    if (releaseFormat === 'v3') {
      const pairs = new Map();
      for (const { namespace, sha256 } of manifest.profiles[0].namespaces) {
        const file = 'blobs/' + sha256 + '.json';
        const index = JSON.parse(await readFile(path.join(catalogDir, file), 'utf8'));
        pairs.set('index/' + namespace, '/' + file);
        for (const asset of index.assets) pairs.set(asset.locale + '/' + namespace, '/' + catalogPaths.get(asset.sha256));
      }
      return pairs;
    }
    return new Map(manifest.assets.map(({ key, sha256 }) => [`${key.locale}/${key.namespace}`, '/' + catalogPaths.get(sha256)]));
  }
  const aUrls = await upload(a);
  const bUrls = await upload(b, a);
  const promotion = { store: await createFileCatalogPromotionStore(catalogDir), contract };
  const aEn = aUrls.get('en/demo');
  const bEn = bUrls.get('en/demo');
  const pinnedUrls = new Set([`/${a.manifestPath}`, ...aUrls.values()]);
  let pointer = a;
  let browserPromotion;
  let missing;
  let stalled;
  let held;
  let appOrigin;
  const browserReads = [];
  let browserTimedOut = false;
  cdn = createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-type', 'application/json');
    if (req.headers.origin === appOrigin) browserReads.push(req.url);
    if (req.url === '/current.json' && pointer) { res.end(JSON.stringify({ manifest: pointer.manifestPath })); return; }
    if (req.url === stalled) {
      if (req.headers.origin === appOrigin) res.once('close', () => { browserTimedOut = true; });
      return;
    }
    if (req.url === missing || (req.url !== '/current.json' && !availableUrls.has(req.url))) {
      res.writeHead(404).end(); return;
    }
    if (held && held.url === req.url) { held.response.resolve(res); return; }
    void readFile(path.join(catalogDir, req.url.slice(1))).then(bytes => res.end(bytes), () => res.writeHead(404).end());
  });
  const cdnOrigin = await listen(cdn);
  process.env.SAYLO_CATALOG_RELEASE_POINTER = `${cdnOrigin}/current.json`;
  process.env.SAYLO_CATALOG_BOOT_AUDIT = '1';
  if (values['background-refresh']) process.env.SAYLO_CATALOG_REFRESH_MODE = 'background';
  else delete process.env.SAYLO_CATALOG_REFRESH_MODE;
  let handler;
  let acceptReport, rejectReport;
  const report = new Promise((resolve, reject) => { acceptReport = resolve; rejectReport = reject; });
  void report.catch(() => {});
  async function check(page, locale, label, release) {
    const endpoint = new URL(page, appOrigin);
    endpoint.searchParams.set('locale', locale);
    const html = await request(endpoint, { signal: AbortSignal.timeout(15000) });
    assert.equal(html.status, 200);
    const heading = `Release ${label} ${locale.toUpperCase()} ${page === '/' ? 'home' : 'about'}`;
    const rendered = await html.text();
    assert.ok(rendered.includes(heading), `Expected SSR heading ${heading}`);
    if (page === '/about' && locale === 'en') assert.ok(rendered.includes('Release A KO fallback'));
    endpoint.pathname = `${page === '/' ? '' : page}/__data.json`;
    const wire = await request(endpoint, { signal: AbortSignal.timeout(15000) });
    assert.equal(wire.status, 200);
    const body = await wire.json();
    const data = body.nodes.find(node => node?.data?.[0]?.sayloBoot !== undefined).data;
    assert.equal(data[data[0].sayloManifestUrl], `${cdnOrigin}/${release.manifestPath}`);
    const encoded = data[data[0].sayloBoot];
    const boot = releaseFormat === 'v3' ? decodeRevisionBootSnapshot(encoded).snapshot : decodeBootSnapshot(encoded);
    if (releaseFormat === 'v3') assert.deepEqual(boot.manifest.availableNamespaces, boot.loadedNamespaces);
    assert.equal(boot.locale, locale);
    assert.deepEqual(boot.loadedNamespaces, page === '/about' ? ['about', 'demo'] : ['demo']);
    assert.ok(boot.catalogOutcomes.every(outcome => outcome.sessionId === boot.manifest.sessionId));
    return boot.manifest.sessionId;
  }
  app = createServer((req, res) => {
    const url = new URL(req.url, appOrigin);
    if (url.pathname === '/__catalog_browser.mjs') { res.setHeader('content-type', 'text/javascript'); res.end(browserFile); return; }
    if (['/__catalog_action', '/__catalog_result'].includes(url.pathname) && req.method === 'POST') {
      void (async () => {
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 8192) throw new Error('Oversized probe message.'); }
        if (url.pathname === '/__catalog_result') acceptReport(JSON.parse(body));
        else if (body === 'check-b') await check('/', 'en', 'B', b);
        else if (body === 'hide-a-en') missing = aEn;
        else if (body === 'stall-a-en') { missing = undefined; stalled = aEn; }
        else if (body === 'restore-a-en') { missing = undefined; stalled = undefined; }
        else throw new Error('Unknown browser probe action.');
        res.end('ok');
      })().catch(error => { rejectReport(error); res.writeHead(500).end(); });
      return;
    }
    if (url.pathname === '/' && url.searchParams.has('http-check')) {
      url.searchParams.delete('http-check');
      void request(url, { signal: AbortSignal.timeout(15000) }).then(async html => {
        const body = await html.text();
        // Exercise hydration after the pointer moved, with A already in the HTML.
        await applyCatalogPromotion(promotion, browserPromotion);
        res.writeHead(html.status, { 'content-type': 'text/html' }).end(body.replace('</head>',
          '<script type="module" src="/__catalog_browser.mjs"></script></head>'));
      }).catch(error => { rejectReport(error); res.writeHead(500).end(); });
      return;
    }
    handler(req, res);
  });
  appOrigin = await listen(app);
  process.env.ORIGIN = appOrigin;
  ({ handler } = await import('./build/handler.js'));

  const aSession = await check('/', 'ko', 'A', a);
  if (values['background-refresh']) {
    const response = Promise.withResolvers();
    held = { url: bEn, response };
    pointer = b;
    const started = performance.now();
    const requested = Promise.race([response.promise, delay(15000, undefined, { ref: false }).then(() =>
      assert.fail('The background check did not request the held pair.'))]);
    const [heldResponse, session] = await Promise.all([requested, check('/', 'en', 'A', a)]);
    assert.equal(session, aSession);
    assert.equal(heldResponse.destroyed, false, 'Warm SSR waited until the delayed catalog request expired.');
    const warmMs = Math.round(performance.now() - started);
    held = undefined;
    heldResponse.end(await readFile(path.join(catalogDir, bEn.slice(1))));
    const deadline = AbortSignal.timeout(15000);
    while (!(await (await request(`${appOrigin}/?locale=en`, { signal: deadline })).text()).includes('Release B EN home'))
      await delay(10, undefined, { signal: deadline });
    assert.notEqual(await check('/', 'en', 'B', b), aSession);
    console.log(`[sveltekit:http] Background refresh served warm SSR and boot in ${warmMs}ms with a pair held, then adopted the ${releaseFormat} release.`);
  } else {
    pointer = b;
    missing = bEn;
    assert.deepEqual(await Promise.all([check('/', 'ko', 'A', a), check('/about', 'en', 'A', a)]), [aSession, aSession]);
    missing = undefined;
    stalled = bEn;
    assert.equal(await check('/', 'en', 'A', a), aSession);
    stalled = undefined;
    const bSessions = await Promise.all([check('/', 'ko', 'B', b), check('/about', 'en', 'B', b)]);
    assert.equal(bSessions[0], bSessions[1]);
    assert.notEqual(bSessions[0], aSession);
    pointer = a;
    assert.equal(await check('/', 'en', 'A', a), aSession);
    console.log('[sveltekit:http] Concurrent SSR, partial upload, timeout, promotion and rollback passed.');

    await applyCatalogPromotion(promotion, await planCatalogPromotion(promotion, a.manifestPath));
    pointer = undefined; // Serve the atomically replaced current.json for the remaining checks.
    const plan = await planCatalogPromotion(promotion, b.manifestPath);
    assert.equal(await check('/', 'en', 'A', a), aSession);
    const receipt = await applyCatalogPromotion(promotion, plan);
    assert.equal(await check('/about', 'en', 'B', b), bSessions[0]);
    const endpoints = createCatalogDeploymentTargets([{
      id: 'sveltekit', origin: appOrigin, pointerUrl: process.env.SAYLO_CATALOG_RELEASE_POINTER, contract, releaseFormat,
      routeCatalogScopesDocument, routes: [
        { routeId: '/(saylo)', path: '/?locale=ko&__saylo_audit=1', locale: 'ko' },
        { routeId: '/(saylo)/about', path: '/about?locale=en&__saylo_audit=1', locale: 'en' },
      ],
    }]);
    assert.deepEqual(endpoints.targets[0].routes.map(route => route.namespaces), [['demo'], ['about', 'demo']]);
    const audit = await verifyCatalogDeployment(receipt, endpoints);
    assert.equal(audit.outcome, 'verified', JSON.stringify(audit));
    await applyCatalogPromotion(promotion, await planCatalogRollback(promotion, receipt));
    assert.equal(await check('/about', 'en', 'A', a), aSession);
    browserPromotion = await planCatalogPromotion(promotion, b.manifestPath);
    console.log('[sveltekit:http] Local promotion plan, atomic apply and receipt-based rollback passed.');

    const executable = values.browser ?? process.env.SAYLO_CHROME ?? (process.platform === 'win32'
      ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : process.platform === 'darwin'
        ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium');
    browser = spawn(executable, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', `--user-data-dir=${path.join(scratch, 'browser')}`, `${appOrigin}/?locale=ko&http-check=1`],
    { windowsHide: true, stdio: 'ignore' });
    browser.once('error', rejectReport);
    browser.once('exit', code => rejectReport(new Error(`Chromium exited before reporting (${code}).`)));
    timeout = setTimeout(() => rejectReport(new Error('HTTP catalog browser verification timed out.')), 45000);
    const result = await report;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.checks, ['hydration-pinned', 'last-good-on-missing-pair', 'last-good-on-timeout', 'pinned-route-and-fallback']);
    assert.equal(browserTimedOut, true, 'The expired browser request did not cancel its HTTP read');
    assert.ok(browserReads.includes(`/${a.manifestPath}`) && browserReads.includes(aEn));
    assert.ok(browserReads.every(url => pinnedUrls.has(url)));
    console.log(`[sveltekit:http] Chromium ${releaseFormat} pinned hydration and route loading, fallback, and last-good snapshot passed.`);
  }
} finally {
  clearTimeout(timeout);
  await stopBrowser();
  await Promise.all([close(app), close(cdn)]);
  assert.equal(path.dirname(scratch), os.tmpdir());
  assert.ok(path.basename(scratch).startsWith('saylo-sveltekit-http-'));
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
