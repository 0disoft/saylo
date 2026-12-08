import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readVerifiedTarballs } from '../scripts/pack-tarballs.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const writeJson = (file, value) => writeFile(file, JSON.stringify(value) + '\n', { flag: 'wx' });
const applications = [{ key: 'headline', argument: 'name', name: 'Current' }, { key: 'heading', argument: 'person', name: 'Next' }];

async function installCandidate(root, tarballs, browser) {
  const { packs, manifest, files } = await readVerifiedTarballs(tarballs);
  const npm = process.env.npm_execpath;
  assert.ok(npm, 'Run v3 through npm run bench:http-catalog:staging.');
  for (const { filename, bytes } of files) await writeFile(path.join(root, filename), bytes, { flag: 'wx' });
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
  await writeJson(path.join(root, 'package.json'), { private: true, type: 'module', dependencies: {
    ...Object.fromEntries(packs.map(pack => [pack.name, 'file:./' + pack.filename])),
    vite: lock.packages['node_modules/vite'].version,
    ...(browser ? { 'playwright-core': '1.65.2' } : {}),
  } });
  try {
    await promisify(execFile)(process.execPath, [npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
      cwd: root, windowsHide: true, timeout: 300_000, env: { ...process.env, NODE_PATH: '' },
    });
  } catch (error) {
    throw new Error('Installing staging consumer failed.\n' + (error.stderr ?? error.message), { cause: error });
  }
  const installed = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  for (const pack of packs)
    assert.equal(installed.packages['node_modules/' + pack.name]?.integrity, pack.integrity, pack.name);
  const modules = {
    core: '@0disoft/saylo-core', writer: '@0disoft/saylo-vite', pointer: '@0disoft/saylo-vite/http-server',
    promotion: '@0disoft/saylo-vite/catalog-promotion', ...(browser ? { browser: 'playwright-core' } : {}),
  };
  const loader = path.join(root, 'packages.mjs');
  await writeFile(loader, Object.entries(modules).map(([name, specifier]) => 'export * as ' + name + ' from ' + JSON.stringify(specifier) + ';').join('\n'), { flag: 'wx' });
  let sourceCommit;
  try {
    const validation = JSON.parse(await readFile(path.join(tarballs, 'validation.json'), 'utf8'));
    assert.equal(validation.proposedVersion, packs[0].version);
    assert.deepEqual(validation.artifacts, packs);
    assert.match(validation.sourceCommit, /^[a-f0-9]{40}$/);
    sourceCommit = validation.sourceCommit;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { api: await import(pathToFileURL(loader)), candidate: { version: packs[0].version,
    manifestSha256: sha(manifest), ...(sourceCommit ? { sourceCommit } : {}) } };
}

async function createFixture(root, { core, writer, promotion }) {
  const profiles = [];
  for (const app of applications) {
    const localesDir = path.join(root, app.name);
    for (const locale of ['ko', 'en']) await mkdir(path.join(localesDir, locale), { recursive: true });
    const base = { demo: { [app.key]: '기본 {' + app.argument + '}' }, help: { label: '도움말' } };
    const schemas = [];
    for (const [namespace, messages] of Object.entries(base)) {
      await writeJson(path.join(localesDir, 'ko', namespace + '.json'), messages);
      schemas.push({ namespace, fingerprint: core.createBaseSchema(core.parseCatalog(JSON.stringify(messages), { locale: 'ko', namespace })).fingerprint });
    }
    profiles.push({ localesDir, contract: { format: 'saylo-catalog-contract-v1', baseLocale: 'ko', initialLocale: 'en',
      locales: ['en', 'ko'], schemas, selectedKeys: null, requireCompleteTranslations: true, requireReviewedTranslations: false } });
  }
  const outDir = path.join(root, 'artifacts');
  await mkdir(outDir);
  const files = await promotion.createFileCatalogPromotionStore(outDir);
  const releases = {};
  for (const stage of ['before', 'updated', 'partial']) {
    for (const [index, { localesDir }] of profiles.entries()) {
      const app = applications[index];
      await writeFile(path.join(localesDir, 'en/demo.json'), JSON.stringify({ [app.key]: app.name + ' ' + stage + ' {' + app.argument + '}' }));
      await writeFile(path.join(localesDir, 'en/help.json'), JSON.stringify({ label: stage + ' shared help' }));
    }
    releases[stage] = await writer.writeCatalogRevision({ root, outDir, profiles });
    await writeJson(path.join(outDir, stage + '.json'), { manifest: releases[stage].manifestPath });
  }
  const [before, updated, partial] = await Promise.all(Object.values(releases)
    .map(release => promotion.readCatalogReleaseInventory(files, release.manifestPath)));
  const omitted = await findMissingCatalog(files, partial);
  assert.ok([before, updated].every(inventory => inventory.artifacts.every(item => item.path !== omitted)),
    'Omitted object must be exclusive to the partial candidate.');
  const paths = new Set([before, updated, partial].flatMap(inventory => inventory.artifacts.map(item => item.path)));
  paths.delete(omitted);
  for (const stage of Object.keys(releases)) paths.add(stage + '.json');
  return { files, profiles, releases, omitted, paths, read: file => readFile(path.join(outDir, file)) };
}

async function findMissingCatalog(files, inventory) {
  for (const artifact of inventory.artifacts.filter(item => item.kind === 'catalog')) {
    const body = await files.readArtifact(artifact.path);
    if (new TextDecoder().decode(body).includes('Next partial')) return artifact.path;
  }
  assert.fail('No catalog found for the next app in the partial release.');
}

async function listen(servers, handler) {
  const server = createServer((request, response) => {
    void handler(request, response).catch(error => {
      console.error(error);
      if (response.headersSent) response.destroy(error);
      else response.writeHead(500).end();
    });
  });
  servers.push(server);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return new URL('http://127.0.0.1:' + server.address().port + '/');
}

const browserSource = `
import { decodeRevisionBootSnapshot, hydrateRevisionI18n } from '@0disoft/saylo-core/runtime';
import { connectHttpCatalogRevision } from '@0disoft/saylo-vite/http';
const { url, encoded, key, args } = JSON.parse(document.querySelector('#boot').textContent);
const boot = decodeRevisionBootSnapshot(encoded);
const app = hydrateRevisionI18n(connectHttpCatalogRevision(url, boot), boot);
document.querySelector('h1').textContent = app.t(key, args);
document.querySelector('button').addEventListener('click', async () => {
  await app.setNamespaces(['help']);
  document.querySelector('#help').textContent = app.t('help:label');
});
document.body.dataset.ready = boot.releaseId + ':' + boot.contractId;
`;

async function bundleBrowser(root) {
  await writeFile(path.join(root, 'browser.mjs'), browserSource, { flag: 'wx' });
  // Let the child release the native bundler before removing its temporary install on Windows.
  const code = `import { build } from 'vite';
const result = await build({ configFile: false, logLevel: 'silent',
  build: { write: false, lib: { entry: 'browser.mjs', formats: ['es'] } } });
console.log([result].flat().flatMap(output => output.output).find(output => output.type === 'chunk').code);`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], {
    cwd: root, windowsHide: true, maxBuffer: 4 * 1024 ** 2, timeout: 60_000,
  });
  return stdout;
}

function record(requests, url, response) {
  const row = { path: url.pathname, status: response.status,
    cacheControl: response.headers.get('cache-control'), age: response.headers.get('age'),
    cacheStatus: response.headers.get('cf-cache-status') ?? response.headers.get('x-cache'),
    etag: response.headers.get('etag') };
  requests.push(row);
  return row;
}

async function runScenario(root, api, fixture, options) {
  const { profiles, files, releases, omitted } = fixture;
  const servers = [];
  let browser;
  try {
    const origin = options.origin ? new URL(options.origin) : await listen(servers, async (request, response) => {
      const file = request.url.slice(1);
      if (!fixture.paths.has(file)) { response.writeHead(404, { 'cache-control': 'no-store' }).end(); return; }
      const body = await fixture.read(file);
      const etag = '"' + sha(body) + '"';
      const status = request.headers['if-none-match'] === etag ? 304 : 200;
      response.writeHead(status, { 'access-control-allow-origin': '*', 'content-type': 'application/json', etag,
        'cache-control': file.includes('/') ? 'public, max-age=31536000, immutable' : 'no-cache' })
        .end(status === 304 ? undefined : body);
    });
    const pointer = new URL('current.json', origin);
    const stageFor = new Map(Object.entries(releases).map(([stage, release]) => [release.manifestPath, stage]));
    const promotionReads = [];
    const verification = [];
    const store = { ...files, async readArtifact(file, signal) {
      const url = new URL(file, origin);
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]) });
      const row = record(promotionReads, url, response);
      if (response.status === 404) { await response.body?.cancel(); return; }
      assert.ok(response.ok, file + ' returned HTTP ' + response.status);
      const bytes = new Uint8Array(await response.arrayBuffer());
      row.bodyBytes = bytes.byteLength;
      return bytes;
    } };
    const config = { store, profiles, verificationConcurrency: options.concurrency,
      onVerification: report => verification.push(report) };
    const promotionSteps = {};
    async function phase(name, task) {
      const start = performance.now();
      const first = promotionReads.length;
      const firstVerification = verification.length;
      const result = await task();
      promotionSteps[name] = { durationMs: performance.now() - start, requests: promotionReads.slice(first),
        ...(verification.length > firstVerification ? { verification: verification.slice(firstVerification) } : {}) };
      return result;
    }
    const before = await phase('baseline', async () => api.promotion.applyCatalogRollout(config,
      await api.promotion.planCatalogRollout(config, releases.before.manifestPath)));
    const script = await bundleBrowser(root);
    const apps = await Promise.all(profiles.map(async ({ contract }, index) => {
      let refresh, requests = [];
      const manager = api.pointer.createHttpCatalogPointer(contract, pointer, {
        activationMetrics: true, conditionalRequests: true, incrementalVerification: {},
        verificationConcurrency: options.concurrency, timeoutMs: 20_000, activationTimeoutMs: 60_000,
        onRefresh: event => { refresh = event; },
        async fetch(url, init) {
          const destination = url.href === pointer.href
            ? new URL(stageFor.get((await files.readPointer()).manifest) + '.json', origin) : url;
          const response = await fetch(destination, init);
          record(requests, destination, response);
          return response;
        },
      });
      return listen(servers, async (request, response) => {
        if (request.url === '/browser.mjs') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(script); return; }
        if (request.url !== '/') { response.writeHead(404).end(); return; }
        requests = [];
        const release = await manager.refresh();
        assert.ok(release?.catalogRevision);
        const i18n = await api.core.createRevisionI18n({ revision: release.catalogRevision, locale: 'en', initialNamespaces: ['demo'] });
        try {
          const boot = i18n.getRevisionBootSnapshot();
          const app = applications[index], key = 'demo:' + app.key, args = { [app.argument]: 'Lia' };
          const payload = JSON.stringify({ url: release.manifestUrl, encoded: api.core.serializeRevisionBootSnapshot(boot), key, args })
            .replaceAll('<', '\\u003c');
          const title = i18n.t(key, args);
          const evidence = Buffer.from(JSON.stringify({ releaseId: boot.releaseId, contractId: boot.contractId, title,
            outcome: refresh.outcome, durationMs: refresh.durationMs, artifactBytes: refresh.activationMetrics?.receivedBytes ?? 0, requests })).toString('base64');
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-fixture-evidence': evidence })
            .end('<!doctype html><meta charset="utf-8"><h1>' + title + '</h1><button>Help</button><p id="help"></p>' +
              '<script type="application/json" id="boot">' + payload + '</script><script type="module" src="/browser.mjs"></script>');
        } finally { i18n.dispose(); }
      });
    }));
    browser = await api.browser.chromium.launch(options.browser ? { executablePath: path.resolve(options.browser) } : { channel: 'chrome' });
    const errors = [], observations = {}, navigations = {};
    let contractIds;
    async function show(name, stage, outcome) {
      const views = await Promise.all(apps.map(async (url, index) => {
        const page = await browser.newPage();
        page.on('pageerror', error => errors.push(error.message));
        const response = await page.goto(url.href, { timeout: 60_000 });
        assert.equal(response.status(), 200);
        const evidence = JSON.parse(Buffer.from(response.headers()['x-fixture-evidence'], 'base64').toString());
        assert.equal(evidence.releaseId, releases[stage].releaseId);
        assert.equal(evidence.outcome, outcome);
        assert.equal(evidence.title, applications[index].name + ' ' + stage + ' Lia');
        await page.waitForFunction(identity => document.body.dataset.ready === identity, evidence.releaseId + ':' + evidence.contractId);
        assert.equal(await page.locator('h1').textContent(), evidence.title);
        return { page, evidence };
      }));
      const ids = views.map(view => view.evidence.contractId);
      assert.deepEqual([...ids].sort(), releases[stage].contractIds);
      if (contractIds) assert.deepEqual(ids, contractIds);
      else contractIds = ids;
      observations[name] = views.map(view => view.evidence);
      return views.map(view => view.page);
    }
    async function navigate(pages, stage) {
      navigations[stage] = await Promise.all(pages.map(async (page, index) => {
        const result = [];
        const observe = response => {
          const url = new URL(response.url());
          if (url.origin === origin.origin && url.pathname.startsWith(origin.pathname))
            result.push({ path: url.pathname, status: response.status(), cacheControl: response.headers()['cache-control'] ?? null,
              cacheStatus: response.headers()['cf-cache-status'] ?? response.headers()['x-cache'] ?? null });
        };
        page.on('response', observe);
        const started = performance.now();
        await page.getByRole('button', { name: 'Help' }).click();
        await page.waitForFunction(label => document.querySelector('#help').textContent === label, stage + ' shared help');
        page.off('response', observe);
        assert.ok(result.some(request => request.status === 200 && request.path.includes('/blobs/')));
        return { contractId: contractIds[index], releaseId: releases[stage].releaseId, durationMs: performance.now() - started, requests: result };
      }));
    }
    const original = await show('cold', 'before', 'activated');
    for (const page of await show('warm', 'before', 'unchanged')) await page.close();
    const partial = await api.promotion.planCatalogRollout({ ...config, store: files }, releases.partial.manifestPath);
    await phase('partial', () => assert.rejects(api.promotion.applyCatalogRollout(config, partial), { code: 'CATALOG_HTTP_STATUS' }));
    assert.ok(promotionSteps.partial.requests.some(read => read.path === new URL(omitted, origin).pathname && read.status === 404),
      'The destination must return HTTP 404 for the intentionally omitted catalog.');
    assert.deepEqual(await files.readPointer(), before.current);
    for (const page of await show('afterRejection', 'before', 'unchanged')) await page.close();
    const receipt = await phase('rollout', async () => api.promotion.applyCatalogRollout(config,
      await api.promotion.planCatalogRollout(config, releases.updated.manifestPath)));
    const updated = await show('rollout', 'updated', 'activated');
    await navigate(original, 'before');
    await phase('rollback', async () => api.promotion.applyCatalogRollout(config, await api.promotion.planCatalogRolloutRollback(config, receipt)));
    await show('rollback', 'before', 'activated');
    await navigate(updated, 'updated');
    assert.deepEqual(errors, []);
    return { environment: options.origin ? 'external-http' : 'loopback', origin: origin.href,
      pointerMode: 'local-cas-with-http-pointer-snapshots', browser: await browser.version(),
      omitted, observations, promotion: promotionSteps, pinnedBrowserNavigation: navigations };
  } finally {
    try { await browser?.close(); }
    finally { await Promise.all(servers.map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }))); }
  }
}

export async function runCoordinatedStaging(options) {
  if (options.origin) {
    const url = new URL(options.origin);
    assert.ok(['http:', 'https:'].includes(url.protocol) && url.pathname.endsWith('/') &&
      !url.username && !url.password && !url.search && !url.hash, 'Use an HTTP(S) fixture URL ending in /.');
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-staging-v3-'));
  try {
    const { api, candidate } = await installCandidate(root, path.resolve(options['tarballs-dir']), !options.prepare);
    const fixture = await createFixture(root, api);
    const result = { format: 'v3', schema: 'saylo-catalog-staging/v3', candidate, node: process.version,
      platform: process.platform, verificationConcurrency: options.concurrency,
      releases: fixture.releases };
    if (!options.prepare) return { ...result, ...await runScenario(root, api, fixture, options) };
    const directory = path.resolve(options.prepare);
    await mkdir(directory);
    for (const file of fixture.paths) {
      const target = path.join(directory, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, await fixture.read(file), { flag: 'wx' });
    }
    return { ...result, directory, omitted: fixture.omitted };
  } finally { await rm(root, { recursive: true, force: true }); }
}
