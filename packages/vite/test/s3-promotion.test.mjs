import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createServerI18n, parseCatalog } from '@0disoft/saylo-core';
import { CatalogRegistry } from '../dist/catalog-registry.js';
import { buildReleaseAssets, createReleaseContract } from '../dist/catalog-release-build.js';
import { createHttpCatalogDeployment } from '../dist/http-catalog-source.js';
import { applyCatalogPromotion, collectS3CatalogStorageListing, createS3CatalogPromotionStore,
  planCatalogPromotion, planCatalogRetention, planCatalogRollback }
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

const releaseObjects = release => [...release.sharedBlobs, ...[...release.blobs].map(([name, body]) =>
  [`releases/${release.releaseId}/${name}`, body])];

test('S3 pointer reads bound the response with no dependency on Content-Length', async () => {
  const { a } = releases();
  let mode = 'valid', reads = 0, cancelled = false;
  const store = createS3CatalogPromotionStore({
    baseUrl: 'https://s3.example.test/pointers/',
    maxPointerBytes: 256,
    async fetch(url, init) {
      assert.equal(url.pathname, '/pointers/current.json');
      assert.equal(init.redirect, 'error');
      if (mode === 'valid') return Response.json({ manifest: 'releases/' + a.releaseId + '/manifest.json',
        operationId: 'test-operation' }, { headers: { etag: '"pointer"' } });
      return new Response(new ReadableStream({
        pull(controller) {
          if (reads++ === 4) controller.close();
          else controller.enqueue(new Uint8Array(128));
        },
        cancel() { cancelled = true; },
      }), { headers: { etag: '"pointer"' } });
    },
  });
  const active = await store.readPointer();
  assert.equal(active.revision, '"pointer"');
  mode = 'oversized';
  await assert.rejects(store.readPointer(), { code: 'CATALOG_POINTER_LIMIT' });
  assert.ok(cancelled);
  assert.ok(reads < 5);
  mode = 'valid';
  assert.deepEqual(await store.readPointer(), active);
});

test('promotion cancels the pending S3 pointer request and skips pre-aborted reads', { timeout: 3_000 }, async () => {
  const { contract, a } = releases();
  const started = defer();
  let reads = 0;
  const store = createS3CatalogPromotionStore({ baseUrl: 'https://s3.example.test/pointers/', async fetch(url, { signal }) {
    assert.equal(url.pathname, '/pointers/current.json');
    reads++;
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const controller = new AbortController();
  const reason = new Error('Promotion cancelled');
  const options = { contract, store, signal: controller.signal };
  const checked = assert.rejects(planCatalogPromotion(options, a.manifestPath), error => error === reason);
  const requestSignal = await started.promise;
  controller.abort(reason);
  await checked;
  assert.equal(requestSignal.reason, reason);
  await assert.rejects(planCatalogPromotion(options, a.manifestPath), error => error === reason);
  assert.equal(reads, 1);
});

test('S3 read deadlines cover an unresponsive signed fetch and an unresponsive artifact body', { timeout: 3_000 }, async t => {
  const { a } = releases();
  const late = defer(), discarded = defer(), bodyCancelled = defer();
  const keepAlive = setTimeout(() => {}, 3_000);
  t.after(() => clearTimeout(keepAlive));
  const store = createS3CatalogPromotionStore({
    baseUrl: 'https://s3.example.test/pointers/',
    timeoutMs: 30,
    async fetch(url) {
      if (url.pathname.endsWith('/current.json')) return late.promise;
      return new Response(new ReadableStream({ cancel(reason) { bodyCancelled.resolve(reason); } }));
    },
  });

  await assert.rejects(store.readPointer(), { name: 'TimeoutError' });
  late.resolve(new Response(new ReadableStream({ cancel() { discarded.resolve(); } })));
  await discarded.promise;
  await assert.rejects(store.readArtifact(a.manifestPath), { name: 'TimeoutError' });
  assert.equal((await bodyCancelled.promise).name, 'TimeoutError');
});

test('streamed S3 promotion verification keeps the store deadline after response headers', { timeout: 3000 }, async t => {
  const { a, contract } = releases();
  const timeoutMs = 12_345;
  const rootDeadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => ms === timeoutMs ? rootDeadline.signal : timeout(ms));
  const started = defer(), cancelled = defer();
  const reason = new DOMException('The S3 read deadline expired', 'TimeoutError');
  const keepAlive = setTimeout(() => {}, 3000);
  t.after(() => clearTimeout(keepAlive));
  const store = createS3CatalogPromotionStore({ baseUrl: 'https://s3.example.test/bucket/', timeoutMs,
    async fetch(url) {
      if (url.pathname.endsWith('/current.json')) return new Response(null, { status: 404 });
      return new Response(new ReadableStream({
        pull() { started.resolve(); },
        cancel(error) { cancelled.resolve(error); },
      }, { highWaterMark: 0 }));
    },
  });
  const reports = [];
  const check = assert.rejects(planCatalogPromotion({ store, contract, verificationTimeoutMs: 400,
    verificationReadLimits: { maxArtifactBytes: 128 }, onVerification: report => reports.push(report),
  }, a.manifestPath), error => error.code === 'TIMEOUT' && error.cause === reason);
  await started.promise;
  rootDeadline.abort(reason);
  await check;
  assert.equal(await cancelled.promise, reason);
  assert.deepEqual(reports[0].profiles[0].failure, { stage: 'profile', code: 'TIMEOUT', artifact: a.manifestPath });
});

test('apply stops waiting for a legacy pointer adapter without ever invoking compare-and-swap', { timeout: 3_000 }, async () => {
  const { contract, a } = releases();
  const objects = new Map(releaseObjects(a));
  let swaps = 0;
  const store = { id: 'legacy', async readPointer() { return { manifest: null, revision: null }; },
    async readArtifact(file) { return Buffer.from(objects.get(file)); },
    async compareAndSwap() { swaps++; },
  };
  const plan = await planCatalogPromotion({ contract, store }, a.manifestPath);
  const started = defer(), stalled = defer();
  const controller = new AbortController();
  const reason = new Error('Apply cancelled');
  const checked = assert.rejects(applyCatalogPromotion({ contract, signal: controller.signal, store: {
    ...store,
    readPointer() { started.resolve(); return stalled.promise; },
  } }, plan), error => error === reason);
  await started.promise;
  controller.abort(reason);
  await checked;
  stalled.resolve(plan.expected);
  assert.equal(swaps, 0);
});

test('promotion cancels an oversized storage stream and reports the failing object without writing the pointer', async () => {
  const { contract, a } = releases();
  const base = new URL('https://s3.example.test/streaming/');
  let pulls = 0, cancelled = false;
  const calls = [];
  const store = createS3CatalogPromotionStore({ baseUrl: base, async fetch(url, init) {
    calls.push([url.pathname, init.method ?? 'GET']);
    if (url.pathname.endsWith('/current.json')) return new Response(null, { status: 404 });
    return new Response(new ReadableStream({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(4)); },
      cancel() { cancelled = true; },
    }));
  } });
  const reports = [];
  await assert.rejects(planCatalogPromotion({ store, contract, verificationReadLimits: { maxArtifactBytes: 3 },
    onVerification: report => reports.push(report) }, a.manifestPath), { code: 'CATALOG_ARTIFACT_LIMIT' });
  assert.ok(cancelled);
  assert.ok(pulls <= 2);
  assert.deepEqual(calls.map(([, method]) => method), ['GET', 'GET']);
  assert.equal(reports[0].root.receivedBytes, 4);
  assert.equal(reports[0].profiles[0].failure.artifact, a.manifestPath);
});

test('a buffered legacy store honors the attempt deadline and total read budget before CAS', async t => {
  const { contract, a } = releases();
  const objects = new Map(releaseObjects(a));
  const reports = [];
  let swaps = 0, stopped;
  const store = { id: 'buffered', readPointer: async () => ({ revision: null, manifest: null }),
    async readArtifact(file, signal) {
      if (!stopped && file === a.manifestPath) {
        stopped = signal;
        await new Promise(resolve => { const timer = setTimeout(resolve, 600); t.after(() => clearTimeout(timer)); });
      }
      const text = objects.get(file);
      return text === undefined ? undefined : Buffer.from(text);
    },
    async compareAndSwap() { swaps++; throw new Error('Unexpected pointer write'); },
  };
  const manifestSize = Buffer.byteLength(objects.get(a.manifestPath));
  const options = { store, contract, onVerification: report => reports.push(report) };
  const baseline = { ...options, store: { ...store, async readArtifact(file) {
    const text = objects.get(file);
    return text === undefined ? undefined : Buffer.from(text);
  } } };
  const plan = await planCatalogPromotion(baseline, a.manifestPath);
  await assert.rejects(applyCatalogPromotion({ ...baseline, verificationReadLimits: { maxTotalBytes: manifestSize } }, plan),
    { code: 'CATALOG_PROMOTION_LIMIT' });
  const limited = reports.at(-1);
  assert.equal(limited.outcome, 'rejected');
  assert.equal(limited.profiles[0].failure.stage, 'catalogs');
  assert.ok(limited.profiles[0].receivedBytes > 0);
  await assert.rejects(applyCatalogPromotion({ ...options, verificationTimeoutMs: 150 }, plan), { code: 'TIMEOUT' });
  assert.ok(stopped?.aborted);
  assert.equal(swaps, 0);
});

test('S3 storage listing follows opaque continuation tokens and protects manifests across pages', async () => {
  const { a, b } = releases();
  const base = new URL('https://s3.example.test/tenant/catalogs/');
  const storage = objectStorage();
  const prefix = 'tenant/catalogs/';
  const assets = [...releaseObjects(a), ...releaseObjects(b)];
  for (const [name, body] of assets) await storage(new URL(name, base), { method: 'PUT', body });
  await storage(new URL('current.json', base), { method: 'PUT', body: JSON.stringify({ manifest: b.manifestPath }) });
  const modified = new Date('2026-01-01T00:00:00Z');
  const orphan = 'blobs/' + 'a'.repeat(64) + '.json';
  const ordinal = 'opaque+/= token';
  const calls = [];
  const signal = new AbortController().signal;
  const options = { prefix, signal, async listPage(request, usedSignal) {
    calls.push(request);
    assert.equal(usedSignal, signal);
    const info = paths => paths.map(path => ({ Key: prefix + path, LastModified: modified }));
    if (request.ContinuationToken === undefined) return { Prefix: prefix, IsTruncated: true,
      NextContinuationToken: ordinal, Contents: info([orphan, 'current.json', ...assets.slice(0, 2).map(([name]) => name)]) };
    assert.equal(request.ContinuationToken, ordinal);
    return { Prefix: prefix, IsTruncated: false, Contents: info(assets.slice(2).map(([name]) => name)) };
  } };
  const listing = await collectS3CatalogStorageListing(options);
  assert.deepEqual(calls, [{ Prefix: prefix }, { Prefix: prefix, ContinuationToken: ordinal }]);
  assert.equal(listing.complete, true);
  const names = [...assets.map(([name]) => name), orphan].sort();
  assert.deepEqual(listing.objects, names.map(path => ({ path, modifiedAt: modified.toISOString() })));
  const reads = [];
  const store = createS3CatalogPromotionStore({ baseUrl: base, fetch(url, init) {
    assert.equal(init.method, undefined);
    reads.push(url.href);
    return storage(url, init);
  } });
  const retentionOptions = { listing, minimumAgeMs: 86400000, retainedManifests: [a.manifestPath] };
  const report = await planCatalogRetention(store, retentionOptions);
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.objects.filter(entry => entry.disposition === 'unreferenced-candidate').map(entry => entry.path), [orphan]);
  assert.deepEqual(reads, ['current.json', ...[a.manifestPath, b.manifestPath].sort(), 'current.json']
    .map(file => new URL(file, base).href));

  const partial = await collectS3CatalogStorageListing({ ...options, async listPage(request, signal) {
    if (request.ContinuationToken) throw new Error('Second page unavailable');
    return options.listPage(request, signal);
  } });
  const deferred = await planCatalogRetention(store, { ...retentionOptions, listing: partial });
  assert.ok(deferred.issues.some(issue => issue.code === 'incomplete-listing'));
  assert.equal(deferred.objects.find(entry => entry.path === orphan).reason, 'incomplete-evidence');
  assert.ok(deferred.objects.every(entry => entry.disposition !== 'unreferenced-candidate'));
});

test('S3 storage listing marks malformed, repeated or scoped pages incomplete and preserves cancellation', async () => {
  const path = 'blobs/' + 'b'.repeat(64) + '.json';
  const entry = { Key: 'app/' + path };
  const page = { IsTruncated: true, Contents: [entry], NextContinuationToken: 'next' };
  const scenarios = [
    [{ IsTruncated: true, Contents: [entry] }],
    [page, { ...page, Contents: [] }],
    [page, { IsTruncated: false, Contents: [entry] }],
    [{ IsTruncated: false, NextContinuationToken: 'unexpected', Contents: [entry] }],
    [{ IsTruncated: false, Contents: [entry, { Key: 'other/' + path }] }],
    [{ Prefix: 'other/', IsTruncated: false, Contents: [] }],
    [{ IsTruncated: false, CommonPrefixes: [{ Prefix: 'app/releases/' }] }],
    [{ Contents: [entry] }],
  ];
  for (const pages of scenarios) {
    let reads = 0;
    const listing = await collectS3CatalogStorageListing({ prefix: 'app/', async listPage() {
      return pages[reads++];
    } });
    assert.equal(reads, pages.length);
    assert.equal(listing.complete, false);
    assert.ok(listing.objects.length <= 1);
  }
  assert.deepEqual((await collectS3CatalogStorageListing({ prefix: 'app/', async listPage() {
    return { IsTruncated: false, Contents: [entry] };
  } })).objects, [{ path, modifiedAt: null }]);
  assert.equal((await collectS3CatalogStorageListing({ async listPage() { return { IsTruncated: false }; } })).complete, true);
  const cancel = new AbortController();
  await assert.rejects(collectS3CatalogStorageListing({ signal: cancel.signal, async listPage() {
    cancel.abort(); return { IsTruncated: false };
  } }), { name: 'AbortError' });
  await assert.rejects(collectS3CatalogStorageListing({ prefix: 'app', async listPage() {
    assert.fail('Invalid prefixes should be rejected before calling S3');
  } }), /must end in/);
});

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
    for (const [name, body] of releaseObjects(release)) {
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

test('S3 promotion reconciles a committed PUT even if the signed fetch stays pending after abort', { timeout: 3_000 }, async () => {
  const { contract, a } = releases();
  const base = new URL('https://s3.example.test/cancel-after-write/');
  const pointerUrl = new URL('current.json', base);
  const storage = objectStorage();
  for (const [file, body] of releaseObjects(a)) {
    const uploaded = await storage(new URL(file, base), { method: 'PUT', body });
    assert.equal(uploaded.ok, true);
  }
  const controller = new AbortController();
  const late = defer();
  const cancellation = new Error('Apply cancelled after the pointer was written');
  const confirmations = [];
  let writes = 0;
  const store = createS3CatalogPromotionStore({ baseUrl: base, async fetch(url, init) {
    if (init.method === 'PUT') {
      writes++;
      const committed = await storage(url, init);
      assert.equal(committed.status, 200);
      controller.abort(cancellation);
      await late.promise;
      return committed;
    }
    if (writes && url.href === pointerUrl.href) confirmations.push(init.signal.aborted);
    return storage(url, init);
  } });
  const plan = await planCatalogPromotion({ store, contract }, a.manifestPath);
  const receipt = await applyCatalogPromotion({ store, contract, signal: controller.signal }, plan).finally(late.resolve);
  assert.equal(controller.signal.reason, cancellation);
  assert.equal(writes, 1);
  assert.deepEqual(confirmations, [false]);
  assert.deepEqual(receipt.plan, plan);
  assert.equal(receipt.current.manifest, a.manifestPath);
  assert.deepEqual(await store.readPointer(), receipt.current);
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
