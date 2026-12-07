import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createServerI18n, parseCatalog } from '@0disoft/saylo-core';
import { CatalogRegistry } from '../dist/catalog-registry.js';
import { buildReleaseAssets, createReleaseContract } from '../dist/catalog-release-build.js';
import { createHttpCatalogDeployment } from '../dist/http-catalog-source.js';
import { applyCatalogPromotion, createS3CatalogPromotionStore, planCatalogPromotion, planCatalogRollback }
  from '@0disoft/saylo-vite/catalog-promotion';

function defer() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function objectStorage() {
  const objects = new Map();
  return async (url, init = {}) => {
    const key = String(url);
    const object = objects.get(key);
    if (init.method !== 'PUT') return object
      ? new Response(object.body, { headers: { ETag: object.etag } }) : new Response(null, { status: 404 });
    const headers = new Headers(init.headers);
    if ((headers.get('if-none-match') === '*' && object) ||
        (headers.has('if-match') && headers.get('if-match') !== object?.etag)) return new Response(null, { status: 412 });
    const etag = '"' + createHash('md5').update(init.body).digest('hex') + '"';
    objects.set(key, { body: init.body, etag });
    return new Response(null, { headers: { ETag: etag } });
  };
}

const backends = [{ name: 'S3 wire fixture', base: 'https://s3.example.test/bucket/', fetch: objectStorage() }];
if (process.env.SAYLO_TEST_S3_BASE && process.env.SAYLO_TEST_S3_FETCH_MODULE) {
  const base = new URL(process.env.SAYLO_TEST_S3_BASE);
  assert.equal(base.hostname, '127.0.0.1', 'Only a local isolated S3 test service is supported');
  const { fetch: signedFetch } = await import(pathToFileURL(process.env.SAYLO_TEST_S3_FETCH_MODULE).href);
  backends.push({ name: 'local S3-compatible service', base: base.href, fetch: signedFetch });
}

function releases() {
  const catalogs = label => ['ko', 'en'].map(locale =>
    parseCatalog(JSON.stringify({ title: label + ' ' + locale }), { locale, namespace: 'home' }));
  const contract = createReleaseContract(new CatalogRegistry('fixture', 'ko', catalogs('A')).manifest(), 'en', undefined, false, false);
  return { contract, a: buildReleaseAssets(catalogs('A'), contract), b: buildReleaseAssets(catalogs('B'), contract, 'v2') };
}

for (const backend of backends) test(`conditional S3 promotion on ${backend.name} rejects races and keeps SSR releases pinned`, { timeout: 45_000 }, async t => {
  const { contract, a, b } = releases();
  const base = new URL(randomUUID() + '/', backend.base);
  const pointer = new URL('current.json', base);
  const requests = [];
  let race, dropResponse = false;
  const handle = async (url, init = {}) => {
    if (url.href !== pointer.href || init.method !== 'PUT') return backend.fetch(url, init);
    const headers = new Headers(init.headers);
    requests.push(headers);
    assert.equal(init.redirect, 'error');
    assert.equal(headers.get('cache-control'), 'no-store');
    if (race) {
      const pending = race;
      if (++pending.ready === 2) pending.gate.resolve();
      await pending.gate.promise;
    }
    const response = await backend.fetch(url, init);
    if (response.ok && dropResponse) {
      dropResponse = false;
      throw new Error('Fixture lost the successful PUT response');
    }
    return response;
  };
  const store = createS3CatalogPromotionStore({ baseUrl: base, fetch: handle });
  const peer = createS3CatalogPromotionStore({ baseUrl: base, fetch: handle });
  const options = { store, contract };
  const upload = async (release, skip) => {
    const objects = [...release.sharedBlobs, ...[...release.blobs].map(([name, body]) =>
      [`releases/${release.releaseId}/${name}`, body])];
    for (const [name, body] of objects) {
      if (name === skip) continue;
      const response = await backend.fetch(new URL(name, base), { method: 'PUT', body });
      assert.equal(response.ok, true, `upload ${name}: HTTP ${response.status}`);
    }
  };
  async function competing(plan) {
    race = { gate: defer(), ready: 0 };
    try {
      const results = await Promise.allSettled([applyCatalogPromotion(options, plan), applyCatalogPromotion({ store: peer, contract }, plan)]);
      const winner = results.find(result => result.status === 'fulfilled');
      assert.ok(winner);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(results.find(result => result.status === 'rejected').reason.code, 'CATALOG_POINTER_CHANGED');
      return winner.value;
    } finally { race = undefined; }
  }
  await upload(a);
  const initial = await planCatalogPromotion(options, a.manifestPath);
  assert.deepEqual(initial.expected, { manifest: null, revision: null });
  const first = await competing(initial);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(headers => headers.get('if-none-match') === '*' && !headers.has('if-match')));

  await upload(b, [...b.sharedBlobs.keys()][0]);
  await assert.rejects(planCatalogPromotion(options, b.manifestPath), { code: 'CATALOG_HTTP_STATUS' });
  assert.deepEqual(await store.readPointer(), first.current);
  await upload(b);
  const plan = await planCatalogPromotion(options, b.manifestPath);
  dropResponse = true;
  const receipt = await competing(plan);
  assert.equal(dropResponse, false);
  assert.ok(requests.slice(2).every(headers => headers.get('if-match') === first.current.revision));
  assert.deepEqual(await store.readPointer(), receipt.current, 'Recovered exactly the operation whose PUT response was lost');

  const deploy = createHttpCatalogDeployment(contract, { fetch: backend.fetch });
  const mounted = await deploy.activate(new URL(receipt.current.manifest, base));
  const awaiting = defer(), completeRequest = defer();
  const inFlight = createServerI18n({ locale: 'en', initialNamespaces: ['home'], catalogSource: {
    readManifest: () => mounted.catalogSource.readManifest(),
    async loadCatalog(...args) {
      awaiting.resolve();
      await completeRequest.promise;
      return mounted.catalogSource.loadCatalog(...args);
    },
  } });
  t.after(() => { completeRequest.resolve(); });
  inFlight.catch(() => {});
  await awaiting.promise;
  const rollback = await planCatalogRollback(options, receipt);
  const restored = await applyCatalogPromotion(options, rollback);
  assert.equal(restored.current.manifest, a.manifestPath);
  assert.notEqual(restored.current.revision, first.current.revision, 'The pointer token survives A → B → A');
  const active = await deploy.activate(new URL(restored.current.manifest, base));
  completeRequest.resolve();
  const [oldRequest, newRequest] = await Promise.all([inFlight,
    createServerI18n({ catalogSource: active.catalogSource, locale: 'en', initialNamespaces: ['home'] })]);
  try {
    assert.equal(oldRequest.t('home:title'), 'B en');
    assert.equal(newRequest.t('home:title'), 'A en');
  } finally { oldRequest.dispose(); newRequest.dispose(); }
  await assert.rejects(applyCatalogPromotion(options, plan), { code: 'CATALOG_POINTER_CHANGED' });
  await assert.rejects(planCatalogRollback(options, receipt), { code: 'CATALOG_POINTER_CHANGED' });
});

test('S3 accepts a legacy manual pointer and rejects unconfirmed writes without retrying', async () => {
  const base = new URL('https://s3.example.test/bucket/');
  const manifest = `releases/${'a'.repeat(64)}/manifest.json`;
  const next = `releases/${'b'.repeat(64)}/manifest.json`;
  const fetch = objectStorage();
  await fetch(new URL('current.json', base), { method: 'PUT', body: JSON.stringify({ manifest }) });
  let writes = 0;
  const store = createS3CatalogPromotionStore({ baseUrl: base, fetch(url, init) {
    if (init.method === 'PUT') { writes++; throw new Error('Transport disconnected before confirming write'); }
    return fetch(url, init);
  } });
  const current = await store.readPointer();
  assert.equal(current.manifest, manifest);
  assert.deepEqual(await store.compareAndSwap(current, manifest), current);
  assert.equal(writes, 0);
  await assert.rejects(store.compareAndSwap(current, next), { code: 'CATALOG_POINTER_WRITE_UNKNOWN' });
  assert.equal(writes, 1);
  assert.deepEqual(await store.readPointer(), current);
  await assert.rejects(store.readArtifact('../current.json'), /artifact path/);
  await assert.rejects(createS3CatalogPromotionStore({ baseUrl: base, fetch: async () =>
    new Response(JSON.stringify({ manifest }), { headers: { ETag: 'W/"weak"' } })
  }).readPointer(), { code: 'CATALOG_POINTER_ETAG' });
});
