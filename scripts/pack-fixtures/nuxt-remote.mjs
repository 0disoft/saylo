import assert from 'node:assert/strict';
import { cp, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function verifyNuxtRemoteCatalogs({ app, root, modules, browser, startNuxt, verifySSR }) {
  const vite = path.join(modules, '@0disoft/saylo-vite/dist');
  const { writeCatalogRelease } = await import(pathToFileURL(path.join(vite, 'index.js')));
  const { applyCatalogPromotion, createFileCatalogPromotionStore, planCatalogPromotion, planCatalogRollback,
    readCatalogReleaseInventory, verifyCatalogDeployment } = await import(pathToFileURL(path.join(vite, 'catalog-promotion.js')));
  const contract = JSON.parse(await readFile(path.join(app, '.nuxt/dist/client/saylo-catalogs/contract.json'), 'utf8'));
  const outDir = path.join(root, 'cdn');
  await cp(path.join(app, 'locales'), path.join(root, 'locales'), { recursive: true });

  async function publish(label, releaseFormat = 'v3') {
    for (const locale of ['en', 'fr']) {
      for (const [namespace, key] of [['common', 'hello'], ['about', 'title']]) {
        const file = path.join(root, 'locales', locale, namespace + '.json');
        const entries = JSON.parse(await readFile(file, 'utf8'));
        entries[key] = `Release ${label} ${locale.toUpperCase()} ${namespace === 'common' ? 'home' : 'about'}`;
        await writeFile(file, JSON.stringify(entries));
      }
    }
    return writeCatalogRelease({ root, localesDir: 'locales', outDir, contract, releaseFormat });
  }

  const a = await publish('A');
  const b = await publish('B');
  const partial = await publish('Partial');
  const legacy = await publish('Legacy', 'v2');
  const store = await createFileCatalogPromotionStore(outDir);
  const inventory = release => readCatalogReleaseInventory(store, release.manifestPath);
  const aInventory = await inventory(a);
  const bInventory = await inventory(b);
  const partialInventory = await inventory(partial);
  const legacyInventory = await inventory(legacy);
  const previous = new Set([...aInventory.artifacts, ...bInventory.artifacts, ...legacyInventory.artifacts].map(item => item.path));
  const missing = partialInventory.artifacts.find(item => item.kind === 'catalog' && !previous.has(item.path));
  assert.ok(missing, 'The partial upload needs an artifact exclusive to its release.');
  await unlink(path.join(outDir, missing.path));
  const files = new Set(['current.json', ...previous, ...partialInventory.artifacts.map(item => item.path)]);
  const promotion = { store, contract };
  const promote = async release => applyCatalogPromotion(promotion, await planCatalogPromotion(promotion, release.manifestPath));
  let unverifiedPointer;
  const cdn = createServer(async (request, response) => {
    response.setHeader('access-control-allow-origin', '*');
    response.setHeader('cache-control', 'no-store');
    response.setHeader('content-type', 'application/json');
    const file = request.url.slice(1);
    if (file === 'current.json' && unverifiedPointer) {
      response.end(JSON.stringify({ manifest: unverifiedPointer }));
      return;
    }
    if (files.has(file)) {
      try { response.end(await readFile(path.join(outDir, file))); return; }
      catch (error) {
        if (error.code !== 'ENOENT') { response.writeHead(500).end(); return; }
      }
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => { cdn.once('error', reject); cdn.listen(0, '127.0.0.1', resolve); });

  try {
    const cdnOrigin = `http://127.0.0.1:${cdn.address().port}`;
    const pointerUrl = cdnOrigin + '/current.json';
    const origin = await startNuxt(pointerUrl);
    const headers = await verifySSR(origin, '/?lang=fr', /<h1>Bonjour depuis Nuxt<\/h1>/, 'common');
    assert.equal(headers.get('cache-control'), 'no-store');
    unverifiedPointer = legacy.manifestPath;
    const legacyHeaders = await verifySSR(origin, '/fr/about', /<h1>À propos de Saylo<\/h1>/, 'about,common');
    assert.equal(legacyHeaders.get('cache-control'), 'no-store');
    unverifiedPointer = undefined;
    const verifyLocales = (release, label) => Promise.all([
      verifySSR(origin, '/?lang=en', new RegExp(`<h1>Release ${label} EN home</h1>`), 'common', release.releaseId),
      verifySSR(origin, '/fr?lang=en', new RegExp(`<h1>Release ${label} FR home</h1>`), 'common', release.releaseId),
      verifySSR(origin, '/en/about?lang=fr', new RegExp(`<h1>Release ${label} EN about</h1>`), 'about,common', release.releaseId),
      verifySSR(origin, '/about?lang=fr', new RegExp(`<h1>Release ${label} FR about</h1>`), 'about,common', release.releaseId),
    ]);

    await promote(a);
    await verifyLocales(a, 'A');
    const page = await browser.newPage();
    const problems = [];
    const reads = [];
    page.on('pageerror', error => problems.push(error.message));
    page.on('console', message => { if (/hydration.*mismatch/i.test(message.text())) problems.push(message.text()); });
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === cdnOrigin) reads.push(url.pathname.slice(1));
    });
    const gate = Promise.withResolvers();
    await page.route(url => url.origin === origin && url.pathname.startsWith('/_nuxt/') && url.pathname.endsWith('.js'),
      async route => { await gate.promise; await route.continue(); });
    const heading = page.locator('h1');
    const html = page.locator('html');
    let receipt;
    try {
      const response = await page.goto(origin + '/fr?lang=en', { waitUntil: 'commit' });
      assert.equal(response.headers()['x-saylo-release'], a.releaseId);
      await heading.filter({ hasText: 'Release A FR home' }).waitFor();
      assert.equal(await html.getAttribute('data-ready'), null);
      receipt = await promote(b);
      await verifyLocales(b, 'B');
    } finally {
      gate.resolve();
    }

    await page.waitForSelector('html[data-ready="1"]');
    assert.equal(await html.getAttribute('data-release'), a.releaseId);
    assert.equal(await heading.textContent(), 'Release A FR home');
    assert.equal(await html.getAttribute('data-scope'), 'common');

    // Keep the older navigation in the middleware while the newer route finishes.
    await page.evaluate(() => window.sayloTestNavigate('/fr?lang=en&prime=1'));
    const manifest = JSON.parse(await readFile(path.join(outDir, a.manifestPath), 'utf8'));
    const about = manifest.profiles[0].namespaces.find(row => row.namespace === 'about');
    const aboutIndex = cdnOrigin + '/blobs/' + about.sha256 + '.json';
    const aboutRequest = page.waitForRequest(aboutIndex);
    const releaseAbout = Promise.withResolvers();
    await page.route(aboutIndex, async route => { await releaseAbout.promise; await route.continue(); });
    const obsolete = page.evaluate(() => window.sayloTestNavigate('/fr/about'))
      .then(cancelled => ({ cancelled }), error => ({ error: error.message }));
    try {
      await aboutRequest;
      assert.equal(await page.evaluate(() => window.sayloTestNavigate('/en')), false);
      await page.waitForURL('**/en');
      await heading.filter({ hasText: 'Release A EN home' }).waitFor();
    } finally {
      releaseAbout.resolve();
    }
    assert.deepEqual(await obsolete, { cancelled: true });
    await page.unroute(aboutIndex);
    await page.evaluate(() => window.sayloTestNavigate('/fr?lang=en'));
    await heading.filter({ hasText: 'Release A FR home' }).waitFor();
    assert.equal(await html.getAttribute('data-scope'), 'common');

    await page.locator('#about').click();
    await heading.filter({ hasText: 'Release A FR about' }).waitFor();
    assert.equal(await html.getAttribute('data-scope'), 'about,common');
    await page.locator('#english').click();
    await heading.filter({ hasText: 'Release A EN about' }).waitFor();
    assert.ok(reads.includes(a.manifestPath));
    const aPaths = new Set(aInventory.artifacts.map(item => item.path));
    assert.ok(reads.every(file => aPaths.has(file)), 'A browser session must only fetch its own immutable release artifacts.');

    const endpoints = { format: 'saylo-catalog-deployment-targets/v1', targets: [{
      id: 'nuxt', pointerUrl, routes: [
        { url: origin + '/?lang=en&__saylo_audit=1', locale: 'en', namespaces: ['common'] },
        { url: origin + '/fr/about?lang=en&__saylo_audit=1', locale: 'fr', namespaces: ['about', 'common'] },
      ],
    }] };
    const audit = await verifyCatalogDeployment(receipt, endpoints);
    assert.equal(audit.outcome, 'verified', JSON.stringify(audit));

    const before = await store.readPointer();
    await assert.rejects(planCatalogPromotion(promotion, partial.manifestPath), { code: 'CATALOG_HTTP_STATUS' });
    assert.deepEqual(await store.readPointer(), before);
    // An externally written pointer can expose an upload that failed promotion checks.
    unverifiedPointer = partial.manifestPath;
    await verifyLocales(b, 'B');
    unverifiedPointer = undefined;
    await applyCatalogPromotion(promotion, await planCatalogRollback(promotion, receipt));
    await verifyLocales(a, 'A');
    await promote(legacy);
    await verifyLocales(a, 'A');
    assert.equal(await heading.textContent(), 'Release A EN about');
    assert.deepEqual(problems, []);
    await page.close();
    console.log('[pack:nuxt] v3 HTTP SSR, cold fallback, pinned hydration and navigation, incomplete upload, legacy pointer retention and rollback passed.');
  } finally {
    cdn.closeAllConnections();
    await new Promise(resolve => cdn.close(resolve));
  }
}
