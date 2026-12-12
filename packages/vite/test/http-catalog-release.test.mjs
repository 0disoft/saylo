import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createBaseSchema, decodeBootSnapshot, createI18n, createServerI18n, parseCatalog, serializeBootSnapshot } from '@0disoft/saylo-core';
import { createRevisionI18n, decodeRevisionBootSnapshot, hydrateRevisionI18n, serializeRevisionBootSnapshot } from '@0disoft/saylo-core';
import { prepareRequestBoot, validateCatalogManifest } from '@0disoft/saylo-core/runtime';
import { connectHttpCatalogRevision, createHttpCatalogDeployment, openHttpCatalogRelease, openHttpCatalogRevision } from '@0disoft/saylo-vite/http';
import { createHttpCatalogPointer } from '@0disoft/saylo-vite/http-server';
import { build } from 'vite';
import saylo, { CatalogRevisionProfileError, inspectRouteCatalogScopes, prepareCatalogRevision, writeCatalogRelease, writeCatalogRevision } from '../dist/index.js';
import { applyCatalogPromotion, applyCatalogRollout, applyCatalogTransition, collectFileCatalogStorageListing,
  createCatalogDeploymentTargets, createFileCatalogPromotionStore, getCatalogRevisionContractId, planCatalogTransition, planCatalogTransitionRollback,
  planCatalogPromotion, planCatalogRollback, planCatalogRollout, planCatalogRolloutRollback,
  planCatalogRetention, readCatalogReleaseInventory, verifyCatalogDeployment } from '@0disoft/saylo-vite/catalog-promotion';
import { verifyCatalogPairs } from '../dist/catalog-release-preflight.js';
import { CatalogRegistry } from '../dist/catalog-registry.js';
import { buildReleaseAssets, createReleaseContract } from '../dist/catalog-release-build.js';
import { openRevisionPayload, scopeVerifiedRevision } from '../dist/http-catalog-revision.js';
import { createActivationFixture } from '../../../benchmarks/http-catalog-activation-fixture.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const origin = 'https://catalog.test/';

async function fixture(t, extra = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-http-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = (locale, namespace) => path.join(root, 'locales', locale, `${namespace}.json`);
  const save = (locale, namespace, messages) => writeFile(local(locale, namespace), JSON.stringify(messages));
  for (const locale of ['ko', 'en']) await mkdir(path.dirname(local(locale, 'demo')), { recursive: true });
  await save('ko', 'demo', { headline: 'A Korean {name}', unused: 'not bundled' });
  await save('en', 'demo', { headline: 'A English {name}' });
  await save('ko', 'help', { label: 'A fallback' });
  const entry = path.join(root, 'entry.mjs');
  await writeFile(entry, "export const keys = ['demo:headline', 'help:label'];");
  const config = (emitCatalogRelease, catalogReleaseFormat, server = false) => build({ root, configFile: false, logLevel: 'silent',
    plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', initialLocale: 'en', emitCatalogRelease,
      catalogReleaseFormat, includeKeys: { from: ['entry.mjs'] }, ...extra })], build: { write: false, ...(server && { ssr: entry, emitAssets: true }), lib: { entry, formats: ['es'] } } });
  const assets = output => [output].flat().flatMap(result => result.output.filter(asset => asset.type === 'asset'));
  const emitted = assets(await config(true));
  const contract = JSON.parse(emitted.find(asset => asset.fileName === 'saylo-catalogs/contract.json').source);
  const blobs = new Map(emitted.filter(asset => asset.fileName.includes('/releases/'))
    .map(asset => [new URL(asset.fileName.replace('saylo-catalogs/', ''), origin).href, asset.source]));
  const a = [...blobs.keys()].find(key => key.endsWith('/manifest.json'));
  assert.ok(a);
  const publish = (overrides = {}) => writeCatalogRelease({ root, localesDir: 'locales', outDir: 'publish', contract, ...overrides });
  const add = async release => {
    const directory = path.join(root, 'publish', path.dirname(release.manifestPath));
    for (const file of await readdir(directory)) {
      blobs.set(new URL(`${path.posix.dirname(release.manifestPath)}/${file}`, origin).href, await readFile(path.join(directory, file), 'utf8'));
    }
    return new URL(release.manifestPath, origin).href;
  };
  return { root, config, assets, contract, blobs, a, save, publish, add, local };
}

test('opt-in Vite assets and standalone releases enforce the resolved app key and schema contract', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.contract.selectedKeys, ['demo:headline', 'help:label']);
  assert.equal(f.assets(await f.config(false)).some(asset => asset.fileName.startsWith('saylo-catalogs/')), false);
  assert.equal(await f.add(await f.publish()), f.a, 'Independent publication reproduces the app build release');
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const [b, repeated] = await Promise.all([f.publish(), f.publish()]);
  assert.deepEqual(b, repeated);
  assert.notEqual(await f.add(b), f.a);
  assert.deepEqual((await readdir(path.join(f.root, 'publish/releases'))).sort(), [new URL(f.a).pathname.split('/')[2], b.releaseId].sort());
  await assert.rejects(f.publish({ contract: { ...f.contract, requireReviewedTranslations: true } }), /review ledger/);
  await assert.rejects(f.publish({ contract: { ...f.contract, requireCompleteTranslations: true } }), /Missing namespace/);
  await f.save('ko', 'demo', { unused: 'key deletion' });
  await f.save('en', 'demo', {});
  await assert.rejects(f.publish(), /includeKeys contains keys absent/);
  await f.save('ko', 'demo', { headline: 'Uses {name, number}' });
  await assert.rejects(f.publish(), { code: 'CATALOG_CONTRACT' });
});

test('republication retains the rename and verification errors and permits a clean retry', async t => {
  const f = await fixture(t);
  const release = await f.publish();
  const directory = path.join(f.root, 'publish', 'releases');
  const manifest = path.join(f.root, 'publish', release.manifestPath);
  const original = fs.readFile;
  const failure = Object.assign(new Error('fixture read failed'), { code: 'EIO' });
  const mock = t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (file === manifest) throw failure;
    return original(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.publish(), error => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /manifest\.json.*fixture read failed/);
      assert.equal(error.cause.syscall, 'rename');
      assert.deepEqual(error.errors, [error.cause, failure]);
      return true;
    });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readdir(directory), [release.releaseId]);
  assert.equal(hash(await readFile(manifest)), release.releaseId);
  assert.deepEqual(await f.publish(), release);
});

test('release inventory lists the upload set and compares immutable paths without reading pair bodies or the pointer', async t => {
  const f = await fixture(t);
  const output = path.join(f.root, 'publish');
  const shared = { releaseFormat: 'v2' };
  const oldV1 = await f.publish();
  const oldV2 = await f.publish(shared);
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const newV1 = await f.publish();
  const newV2 = await f.publish(shared);
  const store = await createFileCatalogPromotionStore(output);
  const reads = [];
  const source = { readArtifact(file) { reads.push(file); return store.readArtifact(file); } };
  const expected = await readCatalogReleaseInventory(source, newV2.manifestPath, { against: oldV2.manifestPath });
  assert.deepEqual(reads, [newV2.manifestPath, oldV2.manifestPath]);
  assert.equal(expected.format, 'saylo-catalog-inventory/v1');
  assert.equal(expected.releaseFormat, 'v2');
  assert.deepEqual(expected.artifacts.at(-1), { kind: 'manifest', path: newV2.manifestPath,
    sha256: newV2.releaseId, disposition: 'upload' });
  const sharedArtifacts = expected.artifacts.filter(a => a.kind === 'catalog');
  assert.equal(sharedArtifacts.length, 3);
  assert.equal(sharedArtifacts.filter(a => a.disposition === 'reuse-candidate').length, 2);
  assert.deepEqual(sharedArtifacts.map(a => a.path), sharedArtifacts.map(a => a.path).sort());
  for (const asset of expected.artifacts) assert.equal(hash(await readFile(path.join(output, asset.path))), asset.sha256);
  const legacy = await readCatalogReleaseInventory(store, newV1.manifestPath, { against: oldV1.manifestPath });
  assert.equal(legacy.releaseFormat, 'v1');
  assert.ok(legacy.artifacts.every(a => a.disposition === 'upload' && a.path.startsWith(`releases/${newV1.releaseId}/`)));
  const mixed = await readCatalogReleaseInventory(store, newV2.manifestPath, { against: newV1.manifestPath });
  assert.ok(mixed.artifacts.every(a => a.disposition === 'upload'));

  const missing = sharedArtifacts.find(a => a.disposition === 'reuse-candidate');
  await rm(path.join(output, missing.path));
  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, 'inventory', '--store', output, ...args]);
  const result = await run('--manifest', newV2.manifestPath, '--against', oldV2.manifestPath);
  assert.deepEqual(JSON.parse(result.stdout), expected);
  await assert.rejects(planCatalogPromotion({ store, contract: f.contract }, newV2.manifestPath), { code: 'CATALOG_HTTP_STATUS' });
  assert.deepEqual(await store.readPointer(), { manifest: null, revision: null });
  await assert.rejects(run('--manifest', newV2.manifestPath, '--against', '../manifest.json'), /catalog path/);
  await assert.rejects(run('--manifest', newV2.manifestPath, '--contract', 'ignored.json'), /inventory requires/);
});

test('release inventory rejects invalid manifest digests and mismatched asset lists', async t => {
  const f = await fixture(t);
  const output = path.join(f.root, 'publish');
  const { manifestPath } = await f.publish({ releaseFormat: 'v2' });
  const bytes = await readFile(path.join(output, manifestPath));
  function inspect(text) {
    const bytes = Buffer.from(text);
    return readCatalogReleaseInventory({ async readArtifact() { return bytes; } }, `releases/${hash(bytes)}/manifest.json`);
  }
  await assert.rejects(readCatalogReleaseInventory({ async readArtifact() { return Buffer.from('{}'); } }, manifestPath),
    { code: 'CATALOG_INTEGRITY' });
  await assert.rejects(readCatalogReleaseInventory({ async readArtifact() {} }, manifestPath),
    { code: 'CATALOG_RELEASE_MISSING' });
  const original = JSON.parse(bytes);
  for (const assets of [original.assets.slice(1), [...original.assets, original.assets[0]],
    [{ ...original.assets[0], sha256: '../manifest.json' }, ...original.assets.slice(1)]]) {
    await assert.rejects(inspect(JSON.stringify({ ...original, assets })), { code: 'CATALOG_RELEASE_FORMAT' });
  }
  let reads = 0;
  const source = { async readArtifact() { reads++; return bytes; } };
  const result = await readCatalogReleaseInventory(source, manifestPath, { against: manifestPath });
  assert.equal(reads, 1);
  assert.equal(result.artifacts.filter(a => a.disposition === 'reuse-candidate').length, original.assets.length);
});

test('retention protects active, rollback and recent browser releases across v1 and shared v2 assets', async t => {
  const f = await fixture(t);
  const output = path.join(f.root, 'publish');
  const v2 = { releaseFormat: 'v2' };
  const rollback = await f.publish();
  const expired = await f.publish(v2);
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const browser = await f.publish(v2);
  await f.save('en', 'demo', { headline: 'C English {name}' });
  const active = await f.publish(v2);
  await f.save('en', 'demo', { headline: 'D English {name}' });
  const recent = await f.publish(v2);
  const store = await createFileCatalogPromotionStore(output);
  await store.compareAndSwap(await store.readPointer(), active.manifestPath);
  const entries = (await readdir(output, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  const listing = { format: 'saylo-catalog-storage-list/v1', complete: true, asOf: '2026-02-10T00:00:00Z',
    objects: entries.map(entry => {
      const file = path.relative(output, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
      return { path: file, modifiedAt: file === recent.manifestPath ? '2026-02-09T12:00:00Z' : '2026-02-01T00:00:00Z' };
    }) };
  const loose = ['blobs/' + 'a'.repeat(64) + '.json', 'blobs/' + 'b'.repeat(64) + '.json'];
  listing.objects.push({ path: loose[0], modifiedAt: '2026-02-10T00:00:01Z' },
    { path: loose[1], modifiedAt: '2026-02-09T12:00:00Z' });
  const retainedManifests = [rollback.manifestPath, browser.manifestPath];
  const minimumAgeMs = 86400000;
  const reads = [];
  const report = await planCatalogRetention({ readPointer: store.readPointer, readArtifact(file) {
    reads.push(file); return store.readArtifact(file);
  } }, { listing, retainedManifests, minimumAgeMs });
  assert.deepEqual(report.issues, []);
  assert.deepEqual(reads, [...retainedManifests, active.manifestPath, recent.manifestPath].sort());
  const records = new Map(report.objects.map(object => [object.path, object]));
  const manifests = new Map(report.protectedManifests.map(object => [object.manifest, object.reasons]));
  assert.deepEqual(manifests.get(recent.manifestPath), ['within-minimum-age']);
  assert.deepEqual(manifests.get(active.manifestPath), ['active']);
  assert.deepEqual(manifests.get(browser.manifestPath), ['explicit']);
  assert.equal(records.has('current.json'), false);
  assert.equal(records.get(expired.manifestPath).disposition, 'unreferenced-candidate');
  assert.equal(records.get(loose[0]).reason, 'unknown-age');
  assert.equal(records.get(loose[1]).reason, 'within-minimum-age');
  const artifact = async (release, locale, namespace) => {
    const document = JSON.parse(await readFile(path.join(output, release.manifestPath), 'utf8'));
    const { sha256 } = document.assets.find(item => item.key.locale === locale && item.key.namespace === namespace);
    return (release === rollback ? path.posix.dirname(release.manifestPath) + '/' : 'blobs/') + sha256 + '.json';
  };
  assert.deepEqual(records.get(await artifact(active, 'ko', 'help')).manifests,
    [active.manifestPath, browser.manifestPath, recent.manifestPath].sort());
  assert.deepEqual(records.get(await artifact(recent, 'en', 'demo')).manifests, [recent.manifestPath]);
  assert.equal(records.get(await artifact(rollback, 'en', 'demo')).disposition, 'protected');
  assert.equal(records.get(await artifact(expired, 'en', 'demo')).disposition, 'unreferenced-candidate');

  const listingFile = path.join(f.root, 'storage.json');
  await writeFile(listingFile, JSON.stringify(listing));
  const pointer = await readFile(path.join(output, 'current.json'), 'utf8');
  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, 'retention', '--store', output,
    '--listing', listingFile, '--minimum-age-ms', String(minimumAgeMs), ...args]);
  const result = await run('--retain-manifest', rollback.manifestPath, '--retain-manifest', browser.manifestPath);
  assert.deepEqual(JSON.parse(result.stdout), report);
  assert.equal(await readFile(path.join(output, 'current.json'), 'utf8'), pointer);
  assert.equal((await readdir(output, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).length, entries.length);
  await assert.rejects(run('--retain-manifest', '../manifest.json'), /catalog path/);
});

test('retention defers candidates when manifest, object listing, or pointer evidence is incomplete', async t => {
  const f = await fixture(t);
  const release = await f.publish();
  const output = path.join(f.root, 'publish');
  const store = await createFileCatalogPromotionStore(output);
  const active = await store.compareAndSwap(await store.readPointer(), release.manifestPath);
  const { artifacts } = await readCatalogReleaseInventory(store, release.manifestPath);
  const date = '2026-01-01T00:00:00Z';
  const orphan = 'blobs/' + 'c'.repeat(64) + '.json';
  const listing = { format: 'saylo-catalog-storage-list/v1', complete: true, asOf: '2026-02-01T00:00:00Z',
    objects: [...artifacts.map(({ path }) => ({ path, modifiedAt: date })), { path: orphan, modifiedAt: date }] };
  const plan = (storage = store, overrides = {}) => planCatalogRetention(storage, { listing, minimumAgeMs: 86400000, ...overrides });
  const deferred = (report, code) => {
    assert.ok(report.issues.some(issue => issue.code === code));
    assert.equal(report.objects.find(object => object.path === orphan).reason, 'incomplete-evidence');
    assert.ok(report.objects.every(object => object.disposition !== 'unreferenced-candidate'));
  };
  deferred(await plan(store, { listing: { ...listing, complete: false } }), 'incomplete-listing');
  deferred(await plan(store, { listing: { ...listing, objects: listing.objects.slice(1) } }), 'protected-object-not-listed');
  deferred(await plan({ ...store, async readArtifact() {} }), 'protected-manifest-unavailable');
  deferred(await plan({ ...store, async readArtifact() { return Buffer.from('{}'); } }), 'protected-manifest-unavailable');
  deferred(await plan({ ...store, async readPointer() { throw new Error('read failed'); } }), 'pointer-unavailable');
  deferred(await plan({ ...store, async readPointer() { return { manifest: null, revision: null }; } }), 'no-active-manifest');
  let pointerReads = 0;
  deferred(await plan({ ...store, async readPointer() {
    return pointerReads++ === 0 ? active : { ...active, revision: 'replacement' };
  } }), 'pointer-changed');
  const missing = 'releases/' + 'd'.repeat(64) + '/manifest.json';
  const unknownAge = await plan(store, { listing: { ...listing, objects: [...listing.objects, { path: missing }] } });
  deferred(unknownAge, 'protected-manifest-unavailable');
  assert.deepEqual(unknownAge.protectedManifests.find(object => object.manifest === missing).reasons, ['unknown-age']);
  await assert.rejects(plan(store, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(plan(store, { minimumAgeMs: -1 }), /minimumAgeMs/);
  await assert.rejects(plan(store, { listing: { ...listing, asOf: '2026-02-30T00:00:00Z' } }), /asOf/);
  await assert.rejects(plan(store, { listing: { ...listing, objects: [...listing.objects, listing.objects[0]] } }), /Duplicate/);
});

test('local storage-list collects v1 and v2 metadata for retention without following linked release directories', async t => {
  const f = await fixture(t);
  const legacy = await f.publish();
  const active = await f.publish({ releaseFormat: 'v2' });
  const output = path.join(f.root, 'publish');
  const store = await createFileCatalogPromotionStore(output);
  const pointer = await store.compareAndSwap(await store.readPointer(), active.manifestPath);
  const artifacts = await Promise.all([legacy, active].map(release => readCatalogReleaseInventory(store, release.manifestPath)));
  const expectedPaths = artifacts.flatMap(report => report.artifacts.map(entry => entry.path)).sort();
  await writeFile(path.join(output, 'blobs', 'unrelated.txt'), 'ignored');
  const older = new Date('2026-01-01T00:00:00Z');
  await Promise.all(expectedPaths.map(file => utimes(path.join(output, file), older, older)));
  const listing = await collectFileCatalogStorageListing(output);
  assert.equal(listing.complete, true);
  assert.deepEqual(listing.objects, expectedPaths.map(path => ({ path, modifiedAt: older.toISOString() })));
  assert.equal(new Date(listing.asOf).toISOString(), listing.asOf);
  await assert.rejects(collectFileCatalogStorageListing(output, { signal: AbortSignal.abort() }), { name: 'AbortError' });

  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args]);
  const result = await run('storage-list', '--store', output);
  assert.deepEqual({ ...JSON.parse(result.stdout), asOf: listing.asOf }, listing);
  await assert.rejects(run('storage-list', '--store', output, '--fail-on-incomplete'), /storage-list requires/);
  const listingFile = path.join(f.root, 'listing.json');
  await writeFile(listingFile, result.stdout);
  const retain = (...args) => run('retention', '--store', output, '--listing', listingFile, '--minimum-age-ms',
    '86400000', '--retain-manifest', legacy.manifestPath, ...args);
  const clean = JSON.parse((await retain('--fail-on-incomplete')).stdout);
  assert.deepEqual(clean.issues, []);
  assert.ok(clean.objects.every(entry => entry.disposition === 'protected'));

  const linkedPath = path.join(output, 'releases', 'f'.repeat(64));
  await symlink(path.join(output, 'releases', legacy.releaseId), linkedPath, process.platform === 'win32' ? 'junction' : 'dir');
  const partial = await collectFileCatalogStorageListing(output);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.objects, listing.objects);
  await writeFile(listingFile, JSON.stringify(partial));
  const report = JSON.parse((await retain()).stdout);
  assert.deepEqual(report.issues, [{ code: 'incomplete-listing' }]);
  assert.ok(report.objects.every(entry => entry.disposition !== 'unreferenced-candidate'));
  await assert.rejects(retain('--fail-on-incomplete'), error => {
    assert.equal(error.code, 1);
    assert.deepEqual(JSON.parse(error.stdout), report);
    return true;
  });
  assert.deepEqual(await store.readPointer(), pointer);
});

test('retention CI check flags unknown age while accepting a known minimum-age deferral', async t => {
  const f = await fixture(t);
  const release = await f.publish({ releaseFormat: 'v2' });
  const output = path.join(f.root, 'publish');
  const store = await createFileCatalogPromotionStore(output);
  await store.compareAndSwap(await store.readPointer(), release.manifestPath);
  const listing = await collectFileCatalogStorageListing(output);
  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const listingFile = path.join(f.root, 'listing.json');
  const run = () => promisify(execFile)(process.execPath, [cli, 'retention', '--store', output, '--listing', listingFile,
    '--minimum-age-ms', '86400000', '--fail-on-incomplete']);
  const loose = 'blobs/' + 'a'.repeat(64) + '.json';
  await writeFile(listingFile, JSON.stringify({ ...listing, objects: [...listing.objects, { path: loose, modifiedAt: listing.asOf }] }));
  assert.equal(JSON.parse((await run()).stdout).objects.find(entry => entry.path === loose).reason, 'within-minimum-age');
  await writeFile(listingFile, JSON.stringify({ ...listing, objects: [...listing.objects, { path: loose, modifiedAt: null }] }));
  await assert.rejects(run(), error => {
    assert.equal(error.code, 1);
    const report = JSON.parse(error.stdout);
    assert.deepEqual(report.issues, []);
    assert.equal(report.objects.find(entry => entry.path === loose).reason, 'unknown-age');
    return true;
  });
});

test('v2 shares byte-identical pair objects across releases and serves both boot encodings', async t => {
  const f = await fixture(t);
  const storage = path.join(f.root, 'publish');
  const oldFormat = await f.publish();
  const v2 = { releaseFormat: 'v2' };
  const [a, repeated] = await Promise.all([f.publish(v2), f.publish(v2)]);
  assert.deepEqual(a, repeated);
  assert.equal(await f.add(oldFormat), f.a);
  assert.equal(JSON.parse(f.blobs.get(f.a)).format, 'saylo-catalog-release-v1');
  const emitted = f.assets(await f.config(true, 'v2'));
  assert.equal(emitted.find(asset => asset.fileName === 'saylo-catalogs/' + a.manifestPath).source,
    await readFile(path.join(storage, a.manifestPath), 'utf8'));
  const descriptor = async release => JSON.parse(await readFile(path.join(storage, release.manifestPath), 'utf8'));
  const first = await descriptor(a);
  assert.equal(first.format, 'saylo-catalog-release-v2');
  const blob = sha => 'blobs/' + sha + '.json';
  const original = new Map();
  for (const { sha256 } of first.assets) {
    const file = blob(sha256);
    const bytes = await readFile(path.join(storage, file), 'utf8');
    assert.equal(hash(bytes), sha256);
    assert.equal(JSON.parse(bytes).format, 'saylo-catalog-v1');
    assert.equal(emitted.find(asset => asset.fileName === 'saylo-catalogs/' + file).source, bytes);
    original.set(file, bytes);
  }
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.publish(v2);
  const second = await descriptor(b);
  assert.notEqual(a.releaseId, b.releaseId);
  assert.notEqual(first.manifest.sessionId, second.manifest.sessionId);
  const updated = second.assets.find(asset => asset.key.locale === 'en');
  assert.ok(!original.has(blob(updated.sha256)));
  assert.deepEqual(second.assets.filter(asset => asset !== updated), first.assets.filter(asset => asset.key.locale !== 'en'));
  assert.deepEqual((await readdir(path.join(storage, 'blobs'))).sort(),
    [...original.keys(), blob(updated.sha256)].map(file => path.basename(file)).sort());
  for (const [file, bytes] of original) assert.equal(await readFile(path.join(storage, file), 'utf8'), bytes);

  const store = await createFileCatalogPromotionStore(storage);
  const options = { store, contract: f.contract };
  const urls = [];
  const fetch = async url => {
    urls.push(url.href);
    const bytes = await store.readArtifact(url.pathname.slice('/tenant/'.length));
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  };
  const urlFor = release => new URL(release.manifestPath, origin + 'tenant/').href;
  const deployment = createHttpCatalogDeployment(f.contract, { fetch });
  const previous = await deployment.activate(urlFor(a));
  const server = await createServerI18n({ catalogSource: previous.catalogSource, locale: 'en', initialNamespaces: ['demo'] });
  t.after(() => server.dispose());
  assert.equal(server.t('demo:headline', { name: 'Ada' }), 'A English Ada');

  const receipt = await applyCatalogPromotion(options, await planCatalogPromotion(options, oldFormat.manifestPath));
  const reused = blob(second.assets.find(asset => asset.key.namespace === 'help').sha256);
  const file = path.join(storage, reused);
  await rm(file);
  await assert.rejects(planCatalogPromotion(options, b.manifestPath), { code: 'CATALOG_HTTP_STATUS' });
  await assert.rejects(deployment.activate(urlFor(b)), { code: 'CATALOG_HTTP_STATUS' });
  assert.equal(deployment.readActive(), previous);
  await writeFile(file, original.get(reused));
  const valid = await planCatalogPromotion(options, b.manifestPath);
  await writeFile(file, '{}');
  await assert.rejects(applyCatalogPromotion(options, valid), { code: 'CATALOG_INTEGRITY' });
  await assert.rejects(f.publish(v2), /Existing immutable catalog blob/);
  assert.equal(await readFile(file, 'utf8'), '{}');
  assert.deepEqual(await store.readPointer(), receipt.current);
  await writeFile(file, original.get(reused));
  const next = await applyCatalogPromotion(options, valid);
  const active = await deployment.activate(urlFor(b));
  const loaded = await active.catalogSource.loadCatalog('ko', 'help');
  assert.equal(loaded.sessionId, second.manifest.sessionId);
  assert.equal(loaded.catalog.messages.label.source, 'A fallback');

  for (const compact of [false, true]) {
    const boot = decodeBootSnapshot(serializeBootSnapshot(server.getBootSnapshot(), { compact }));
    await assert.rejects(openHttpCatalogRelease(urlFor(b), { fetch, initialSnapshot: boot }), { code: 'CATALOG_BOOT_RELEASE' });
    const before = urls.length;
    const pinned = await openHttpCatalogRelease(urlFor(a), { fetch, initialSnapshot: boot });
    assert.deepEqual(urls.slice(before), [urlFor(a)]);
    const client = createI18n({ catalogSource: pinned.catalogSource, initialSnapshot: boot });
    try {
      await client.setNamespaces(['demo', 'help']);
      assert.equal(client.t('demo:headline', { name: 'Ada' }), 'A English Ada');
      assert.equal(client.t('help:label'), 'A fallback');
      assert.ok(urls.slice(before + 1).some(url => url === origin + 'tenant/' + reused));
    } finally { client.dispose(); }
  }
  const restored = await applyCatalogPromotion(options, await planCatalogRollback(options, next));
  assert.equal(restored.current.manifest, oldFormat.manifestPath);
  const legacy = await deployment.activate(urlFor(oldFormat));
  assert.equal((await legacy.catalogSource.loadCatalog('en', 'demo')).catalog.messages.headline.source, 'A English {name}');
});

test('v2 activation reuses decoded blobs only after the new fetch verifies their bytes', async t => {
  const f = await fixture(t);
  const storage = path.join(f.root, 'publish');
  await f.save('en', 'help', { label: 'A help' });
  const a = await f.publish({ releaseFormat: 'v2' });
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.publish({ releaseFormat: 'v2' });
  const store = await createFileCatalogPromotionStore(storage);
  const readRelease = async release => JSON.parse(await readFile(path.join(storage, release.manifestPath), 'utf8'));
  const first = await readRelease(a), second = await readRelease(b);
  const blob = asset => `blobs/${asset.sha256}.json`;
  const unchanged = second.assets.filter(asset => first.assets.some(previous => previous.sha256 === asset.sha256));
  assert.equal(second.assets.length, 4);
  assert.equal(unchanged.length, 3);
  const baseSizes = await Promise.all(first.assets.filter(asset => asset.key.locale === 'ko')
    .map(async asset => (await readFile(path.join(storage, blob(asset)))).byteLength));
  const sizes = new Map(await Promise.all(unchanged.map(async asset =>
    [asset.sha256, (await readFile(path.join(storage, blob(asset)))).byteLength])));
  const urlFor = (release, prefix = 'tenant') => new URL(`${prefix}/${release.manifestPath}`, origin);
  const reads = [];
  let unavailable, corrupt;
  const fetch = async url => {
    reads.push(url.href);
    const file = url.pathname.split('/').slice(2).join('/');
    if (file === unavailable) return new Response(null, { status: 404 });
    if (file === corrupt) return new Response('{}');
    const bytes = await store.readArtifact(file);
    return bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes);
  };
  const load = (release, asset) => release.catalogSource.loadCatalog(asset.key.locale, asset.key.namespace);
  const reused = async (previous, current) => {
    const hits = [];
    for (const asset of unchanged) {
      const before = await load(previous, asset);
      const after = await load(current, asset);
      assert.notEqual(before.sessionId, after.sessionId);
      if (before.catalog === after.catalog) hits.push(asset);
    }
    return hits;
  };

  const measurements = [];
  const deployment = createHttpCatalogDeployment(f.contract, { fetch, verificationOrder: 'namespace',
    onActivationMetrics(sample) {
      measurements.push(sample);
      if (measurements.length === 1) throw new Error('A metrics observer cannot block the first activation');
      if (measurements.length === 2) return Promise.reject(new Error('A metrics observer cannot change activation failure'));
    },
  });
  const previous = await deployment.activate(urlFor(a));
  assert.equal(await deployment.activate(urlFor(a)), previous);
  const [cold] = measurements;
  assert.equal(measurements.length, 1, 'An active manifest does not start a new measurement');
  assert.equal(Object.isFrozen(cold), true);
  assert.equal(cold.requests, 5);
  assert.equal(cold.decodedCatalogs, 4);
  assert.equal(cold.reusedCatalogs, 0);
  const shared = blob(unchanged[0]);
  unavailable = shared;
  await assert.rejects(deployment.activate(urlFor(b)), { code: 'CATALOG_HTTP_STATUS' });
  assert.equal(deployment.readActive(), previous);
  unavailable = undefined;
  corrupt = shared;
  await assert.rejects(deployment.activate(urlFor(b)), { code: 'CATALOG_INTEGRITY' });
  assert.equal(deployment.readActive(), previous);
  corrupt = undefined;
  reads.length = 0;
  const current = await deployment.activate(urlFor(b));
  const changedSample = measurements.at(-1);
  assert.equal(measurements.length, 4);
  assert.equal(changedSample.requests, 5);
  const expectedBytes = await Promise.all([b.manifestPath, ...second.assets.map(blob)]
    .map(file => readFile(path.join(storage, file))));
  assert.equal(changedSample.receivedBytes, expectedBytes.reduce((total, body) => total + body.byteLength, 0));
  assert.equal(changedSample.decodedCatalogs, 1);
  assert.equal(changedSample.reusedCatalogs, 3);
  for (const phase of ['downloadMs', 'integrityMs', 'decodeMs', 'validationMs']) {
    assert.ok(Number.isFinite(changedSample[phase]) && changedSample[phase] >= 0);
  }
  assert.deepEqual(reads.sort(), [urlFor(b).href, ...second.assets.map(asset => new URL('tenant/' + blob(asset), origin).href)].sort());
  assert.deepEqual(await reused(previous, current), unchanged);
  const changed = second.assets.find(asset => !unchanged.includes(asset));
  const oldCopy = await load(previous, changed), newCopy = await load(current, changed);
  assert.notEqual(oldCopy.catalog, newCopy.catalog);
  assert.equal(oldCopy.catalog.messages.headline.source, 'A English {name}');
  assert.equal(newCopy.catalog.messages.headline.source, 'B English {name}');

  const restored = await deployment.activate(urlFor(a));
  assert.equal(measurements.at(-1).reusedCatalogs, 3);
  assert.deepEqual(await reused(current, restored), unchanged);
  const differentPrefix = await deployment.activate(urlFor(b, 'other-tenant'));
  assert.deepEqual(await reused(restored, differentPrefix), []);

  const byteBudget = Math.max(...baseSizes);
  for (const [options, expected] of [
    [false, 0], [{ maxEntries: 0 }, 0], [{ maxEncodedBytes: 0 }, 0], [{ maxEntries: 1 }, 1], [{ maxEncodedBytes: byteBudget }, undefined],
  ]) {
    const bounded = createHttpCatalogDeployment(f.contract, { fetch, decodedCatalogCache: options });
    const before = await bounded.activate(urlFor(a)), after = await bounded.activate(urlFor(b));
    const hits = await reused(before, after);
    if (expected !== undefined) assert.equal(hits.length, expected);
    else {
      assert.ok(hits.length > 0 && hits.length < unchanged.length);
      assert.ok(hits.reduce((sum, asset) => sum + sizes.get(asset.sha256), 0) <= byteBudget);
    }
  }
  assert.throws(() => createHttpCatalogDeployment(f.contract, { decodedCatalogCache: { maxEntries: -1 } }), /maxEntries/);
  assert.throws(() => createHttpCatalogDeployment(f.contract, { decodedCatalogCache: { maxEncodedBytes: 0.5 } }), /maxEncodedBytes/);
});


test('conditional v2 activation counts 304, bounds retained bytes and preserves the last good release on fallback failure', async t => {
  const f = await fixture(t);
  const storage = path.join(f.root, 'publish');
  await f.save('en', 'help', { label: 'A help' });
  const a = await f.publish({ releaseFormat: 'v2' });
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.publish({ releaseFormat: 'v2' });
  const legacy = await f.publish({ releaseFormat: 'v1' });
  const store = await createFileCatalogPromotionStore(storage);
  const first = JSON.parse(await store.readArtifact(a.manifestPath));
  const second = JSON.parse(await store.readArtifact(b.manifestPath));
  const shared = second.assets.filter(asset => first.assets.some(old => old.sha256 === asset.sha256));
  const special = 'blobs/' + shared[0].sha256 + '.json';
  const alternate = 'blobs/' + shared[1].sha256 + '.json';
  const change = second.assets.find(asset => !shared.includes(asset));
  const urlFor = (release, prefix = 'tenant') => new URL(prefix + '/' + release.manifestPath, origin);
  const traces = [], metrics = [];
  let unusual304, corrupt, weak, varying, notStored, unexpected, capture, capturedBytes;
  const fetch = async (url, options) => {
    const [, prefix, ...parts] = url.pathname.split('/');
    const file = parts.join('/');
    const tag = new Headers(options.headers).get('if-none-match');
    traces.push({ prefix, file, tag, cache: options.cache });
    const body = await store.readArtifact(file);
    if (body === undefined) return new Response(null, { status: 404 });
    if (file === unexpected) return new Response(null, { status: 304 });
    const etag = '"' + hash(body) + '"';
    if (tag === etag) {
      const headers = file === special && unusual304 ? unusual304 : { etag };
      return new Response(null, { status: 304, headers });
    }
    const headers = { etag: file === weak ? 'W/' + etag : etag };
    if (file === varying) headers.vary = 'User-Agent';
    if (file === notStored) headers['cache-control'] = 'private, no-store';
    const response = new Response(file === corrupt ? '{}' : body, { headers });
    if (capture && file === special) {
      capturedBytes = Uint8Array.from(body);
      response.arrayBuffer = async () => capturedBytes.buffer;
    }
    return response;
  };
  const deployment = createHttpCatalogDeployment(f.contract, { fetch, conditionalBlobCache: {},
    onActivationMetrics: sample => metrics.push(sample) });
  const previous = await deployment.activate(urlFor(a));
  assert.equal(metrics.at(-1).notModifiedResponses, 0);
  assert.ok(metrics.at(-1).cachedBlobBytes > 0);
  assert.ok(traces.every(read => read.tag === null));
  assert.equal(traces.find(read => read.file === a.manifestPath).cache, undefined);
  assert.ok(traces.filter(read => read.file.startsWith('blobs/')).every(read => read.cache === 'no-store'));

  const expectedBytes = (await store.readArtifact(b.manifestPath)).byteLength +
    (await store.readArtifact('blobs/' + change.sha256 + '.json')).byteLength;
  for (const headers of [{}, { etag: '"other"' }, { etag: 'W/"weak"' }, { etag: '"ignored"', 'cache-control': 'no-store' }]) {
    unusual304 = headers;
    corrupt = special;
    traces.length = 0;
    await assert.rejects(deployment.activate(urlFor(b)), { code: 'CATALOG_INTEGRITY' });
    assert.equal(deployment.readActive(), previous);
    assert.deepEqual(traces.filter(read => read.file === special).map(read => read.tag === null), [false, true]);
    assert.equal(metrics.at(-1).cachedBlobBytes, 0);
  }
  unusual304 = corrupt = undefined;
  const after = await deployment.activate(urlFor(b));
  assert.equal(metrics.at(-1).notModifiedResponses, 3);
  assert.equal(metrics.at(-1).requests, 5);
  assert.equal(metrics.at(-1).receivedBytes, expectedBytes);
  assert.equal((await after.catalogSource.loadCatalog('en', 'demo')).catalog.messages.headline.source, 'B English {name}');
  assert.equal((await previous.catalogSource.loadCatalog('en', 'demo')).catalog.messages.headline.source, 'A English {name}');
  await deployment.activate(urlFor(a));
  assert.equal(metrics.at(-1).notModifiedResponses, 3);
  await deployment.activate(urlFor(b, 'other-tenant'));
  assert.equal(metrics.at(-1).notModifiedResponses, 0);
  traces.length = 0;
  await deployment.activate(urlFor(legacy));
  assert.equal(metrics.at(-1).cachedBlobBytes, 0);
  assert.ok(traces.every(read => read.tag === null && read.cache === undefined));

  const byteLimit = (await store.readArtifact(special)).byteLength;
  for (const [options, expected] of [[false, undefined], [{ maxEntries: 0 }, undefined], [{ maxEntries: 1 }, 1],
    [{ maxEncodedBytes: byteLimit }, undefined]]) {
    const limited = createHttpCatalogDeployment(f.contract, { fetch, conditionalBlobCache: options,
      onActivationMetrics: sample => metrics.push(sample) });
    await limited.activate(urlFor(a));
    await limited.activate(urlFor(b));
    assert.ok((metrics.at(-1).cachedBlobBytes ?? 0) <= (options?.maxEncodedBytes ?? Infinity));
    if (expected !== undefined || options === false || options.maxEntries === 0)
      assert.equal(metrics.at(-1).notModifiedResponses, expected);
  }
  assert.throws(() => createHttpCatalogDeployment(f.contract, { conditionalBlobCache: { maxEntries: -1 } }), /conditionalBlobCache.maxEntries/);

  const rehash = createHttpCatalogDeployment(f.contract, { fetch, conditionalBlobCache: {},
    onActivationMetrics: sample => metrics.push(sample) });
  capture = true;
  await rehash.activate(urlFor(a));
  capture = false;
  capturedBytes[0] ^= 1;
  traces.length = 0;
  await rehash.activate(urlFor(b));
  assert.deepEqual(traces.filter(read => read.file === special).map(read => read.tag === null), [false, true]);
  assert.equal(metrics.at(-1).receivedBytes, expectedBytes + (await store.readArtifact(special)).byteLength);

  weak = special;
  varying = alternate;
  notStored = 'blobs/' + shared[2].sha256 + '.json';
  const ineligible = createHttpCatalogDeployment(f.contract, { fetch, conditionalBlobCache: {},
    onActivationMetrics: sample => metrics.push(sample) });
  await ineligible.activate(urlFor(a));
  await ineligible.activate(urlFor(b));
  assert.equal(metrics.at(-1).notModifiedResponses, 0);
  unexpected = special;
  await assert.rejects(ineligible.activate(urlFor(a)), { code: 'CATALOG_HTTP_STATUS' });
  assert.equal(ineligible.readActive().manifestUrl, urlFor(b).href);
});


test('conditional v2 activation revalidates shared blobs over real HTTP', async t => {
  const f = await fixture(t);
  const a = await f.publish({ releaseFormat: 'v2' });
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.publish({ releaseFormat: 'v2' });
  const store = await createFileCatalogPromotionStore(path.join(f.root, 'publish'));
  const statuses = [];
  const server = createServer(async (request, response) => {
    const file = request.url.slice(1);
    const bytes = await store.readArtifact(file);
    if (!bytes) { response.writeHead(404).end(); return; }
    const etag = '"' + hash(bytes) + '"';
    const status = request.headers['if-none-match'] === etag ? 304 : 200;
    statuses.push([file.startsWith('blobs/'), status]);
    response.writeHead(status, { etag }).end(status === 304 ? undefined : bytes);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const serverOrigin = 'http://127.0.0.1:' + server.address().port;
  const metrics = [];
  const deployment = createHttpCatalogDeployment(f.contract, { conditionalBlobCache: {},
    onActivationMetrics: result => metrics.push(result) });
  await deployment.activate(new URL(a.manifestPath, serverOrigin));
  assert.ok(statuses.every(([, status]) => status === 200));
  statuses.length = 0;
  await deployment.activate(new URL(b.manifestPath, serverOrigin));
  assert.deepEqual(statuses.filter(([, status]) => status === 304), [[true, 304], [true, 304]]);
  assert.equal(metrics.at(-1).notModifiedResponses, 2);
});

test('a stream without Content-Length is cancelled at the artifact limit and can be retried', async t => {
  const f = await fixture(t);
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.add(await f.publish());
  const badUrl = new URL(JSON.parse(f.blobs.get(b)).assets.find(asset => asset.key.locale === 'en').sha256 + '.json', b).href;
  const limit = Math.max(...[...f.blobs.values()].map(body => Buffer.byteLength(body)));
  const aborted = Promise.withResolvers();
  let oversized = false;
  const server = createServer((request, response) => {
    const key = new URL(request.url, origin).href;
    if (oversized && key === badUrl) {
      response.on('close', () => aborted.resolve());
      response.writeHead(200);
      response.write(Buffer.alloc(limit, 'x'));
      response.write('x');
    } else response.end(f.blobs.get(key));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const originUrl = 'http://127.0.0.1:' + server.address().port;
  const url = key => new URL(new URL(key).pathname, originUrl);
  const metrics = [];
  const deployment = createHttpCatalogDeployment(f.contract, { activationReadLimits: { maxArtifactBytes: limit },
    onActivationMetrics: result => metrics.push(result) });
  const original = await deployment.activate(url(f.a));
  assert.equal(metrics.at(-1).readLimitExceeded, undefined);
  oversized = true;
  await assert.rejects(deployment.activate(url(b)), { code: 'CATALOG_ARTIFACT_LIMIT' });
  const notice = AbortSignal.timeout(2000);
  await Promise.race([aborted.promise, new Promise((_, reject) =>
    notice.addEventListener('abort', () => reject(notice.reason), { once: true }))]);
  assert.equal(deployment.readActive(), original);
  assert.equal(metrics.at(-1).readLimitExceeded, 'artifact');
  assert.ok(metrics.at(-1).receivedBytes > limit);
  oversized = false;
  assert.equal((await deployment.activate(url(b))).manifestUrl, url(b).href);
  assert.equal(metrics.at(-1).readLimitExceeded, undefined);
});

test('one activation budget accounts for parallel reads and the manifest, cancels siblings and resets for retry', async t => {
  const f = await fixture(t);
  const size = manifest => {
    const body = f.blobs.get(manifest);
    return Buffer.byteLength(body) + JSON.parse(body).assets.reduce((sum, asset) =>
      sum + Buffer.byteLength(f.blobs.get(new URL(asset.sha256 + '.json', manifest).href)), 0);
  };
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.add(await f.publish());
  const budget = size(b);
  assert.equal(size(f.a), budget);
  const basePaths = new Set(JSON.parse(f.blobs.get(b)).assets.filter(asset => asset.key.locale === 'ko')
    .map(asset => new URL(asset.sha256 + '.json', b).href));
  assert.equal(basePaths.size, 2);
  const pointer = new URL('current.json', origin).href;
  const streams = [], canceled = new Set(), metrics = [];
  let selected = f.a, burst = false;
  const manager = createHttpCatalogPointer(f.contract, pointer, {
    activationReadLimits: { maxTotalBytes: budget }, verificationConcurrency: 2,
    activationMetrics: true, onRefresh(event) { metrics.push(event); },
    async fetch(url) {
      if (url.href === pointer) return Response.json({ manifest: selected });
      if (!burst || !basePaths.has(url.href)) return new Response(f.blobs.get(url.href));
      return new Response(new ReadableStream({
        start(controller) {
          streams.push(controller);
          if (streams.length === 2) {
            const half = Math.floor((budget - Buffer.byteLength(f.blobs.get(b))) / 2) + 1;
            for (const stream of streams) stream.enqueue(new Uint8Array(half));
          }
        },
        cancel() { canceled.add(url.href); },
      }));
    },
  });
  assert.equal((await manager.refresh()).manifestUrl, f.a);
  assert.equal(metrics.at(-1).activationMetrics.receivedBytes, budget);
  selected = b;
  burst = true;
  assert.equal((await manager.refresh()).manifestUrl, f.a);
  assert.deepEqual(canceled, basePaths);
  assert.equal(metrics.at(-1).outcome, 'retained');
  assert.equal(metrics.at(-1).errorCode, 'CATALOG_ACTIVATION_LIMIT');
  assert.equal(metrics.at(-1).activationMetrics.readLimitExceeded, 'activation');
  assert.equal(metrics.at(-1).activationMetrics.requests, 3);
  assert.ok(metrics.at(-1).activationMetrics.receivedBytes > budget);
  burst = false;
  assert.equal((await manager.refresh()).manifestUrl, b);
  assert.equal(metrics.at(-1).activationMetrics.receivedBytes, budget);
  assert.equal(metrics.at(-1).activationMetrics.readLimitExceeded, undefined);
  for (const maxArtifactBytes of [-1, NaN, 1.5, Infinity]) {
    assert.throws(() => createHttpCatalogDeployment(f.contract, { activationReadLimits: { maxArtifactBytes } }), /maxArtifactBytes/);
  }
  assert.throws(() => createHttpCatalogDeployment(f.contract, { activationReadLimits: { maxTotalBytes: '1000' } }), /maxTotalBytes/);
});

test('v2 read limits count conditional fallbacks and exclude verified cached bodies from the activation budget', async t => {
  const f = await fixture(t);
  const a = await f.publish({ releaseFormat: 'v2' });
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.publish({ releaseFormat: 'v2' });
  const files = await createFileCatalogPromotionStore(path.join(f.root, 'publish'));
  const aManifest = await files.readArtifact(a.manifestPath);
  const assets = JSON.parse(aManifest).assets;
  const total = aManifest.byteLength + (await Promise.all(assets.map(({ sha256 }) =>
    files.readArtifact('blobs/' + sha256 + '.json')))).reduce((sum, body) => sum + body.byteLength, 0);
  const metrics = [], requests = [];
  let mismatched304 = false;
  const deployment = createHttpCatalogDeployment(f.contract, { activationReadLimits: { maxTotalBytes: total },
    conditionalBlobCache: {}, onActivationMetrics: event => metrics.push(event),
    async fetch(url, init) {
      const file = url.pathname.slice(1);
      const body = await files.readArtifact(file);
      const etag = '"' + hash(body) + '"';
      const conditional = file.startsWith('blobs/') && new Headers(init.headers).get('if-none-match') === etag;
      requests.push({ file, conditional });
      return conditional ? new Response(null, { status: 304, headers: { etag: mismatched304 ? '"changed"' : etag } })
        : new Response(body, { headers: { etag } });
    },
  });
  const open = release => deployment.activate(new URL(release.manifestPath, origin));
  await open(a);
  assert.equal(metrics.at(-1).receivedBytes, total);
  await open(b);
  assert.equal(metrics.at(-1).notModifiedResponses, assets.length - 1);
  assert.ok(metrics.at(-1).receivedBytes < total);
  mismatched304 = true;
  requests.length = 0;
  await open(a);
  assert.equal(metrics.at(-1).notModifiedResponses, assets.length - 1);
  assert.equal(metrics.at(-1).receivedBytes, total);
  assert.equal(requests.length, 2 * assets.length);
});

test('v3 releases pin one app contract and hydrate scoped boot before loading the next namespace', async t => {
  const f = await fixture(t);
  const a = await f.publish({ releaseFormat: 'v3' });
  const files = await createFileCatalogPromotionStore(path.join(f.root, 'publish'));
  const read = [];
  const fetch = async url => {
    const key = url.pathname.slice(1);
    read.push(key);
    const body = await files.readArtifact(key);
    return new Response(body ?? null, { status: body ? 200 : 404 });
  };
  const manifestUrl = new URL(a.manifestPath, origin);
  const revision = await openHttpCatalogRevision(manifestUrl, { contract: f.contract, fetch });
  assert.deepEqual(read, [a.manifestPath]);
  assert.deepEqual(revision.namespaces, ['demo', 'help']);
  const ssr = await createRevisionI18n({ revision, locale: 'en', initialNamespaces: ['demo'] });
  t.after(() => ssr.dispose());
  assert.equal(ssr.t('demo:headline', { name: 'Lia' }), 'A English Lia');
  const boot = serializeRevisionBootSnapshot(ssr.getRevisionBootSnapshot());
  assert.deepEqual(decodeRevisionBootSnapshot(boot).snapshot.manifest.availableNamespaces, ['demo']);
  assert.deepEqual(decodeRevisionBootSnapshot(boot).snapshot.manifest.catalogs.map(row => row.key.namespace), ['demo', 'demo']);
  assert.equal(read.length, 4, 'SSR reads the root, one index and the two rendered catalogs');
  assert.throws(() => decodeBootSnapshot(boot), { code: 'INVALID_BOOT' });
  const decoded = decodeRevisionBootSnapshot(boot);
  assert.throws(() => connectHttpCatalogRevision(new URL(f.a), decoded, { fetch }), { code: 'CATALOG_BOOT_RELEASE' });
  await assert.rejects(openHttpCatalogRevision(manifestUrl, { fetch, contractId: '0'.repeat(64) }), { code: 'CATALOG_CONTRACT' });
  read.length = 0;
  const client = hydrateRevisionI18n(connectHttpCatalogRevision(manifestUrl, decoded, { fetch }), decoded);
  t.after(() => client.dispose());
  assert.equal(client.t('demo:headline', { name: 'Lia' }), 'A English Lia');
  assert.deepEqual(read, []);
  await client.setNamespaces(['help']);
  assert.equal(client.t('help:label'), 'A fallback');
  assert.deepEqual(client.getRevisionBootSnapshot().snapshot.manifest.availableNamespaces, ['help']);
  assert.ok(read.every(file => file.startsWith('blobs/') || file === a.manifestPath));
  assert.equal(read.length, 3, 'Navigation reads the pinned root, the help index and its base');
  await assert.rejects(openHttpCatalogRelease(manifestUrl, { initialSnapshot: decoded.snapshot, fetch }), { code: 'CATALOG_BOOT_RELEASE' });

  const inventory = await readCatalogReleaseInventory(files, a.manifestPath);
  assert.equal(inventory.releaseFormat, 'v3');
  assert.equal(inventory.artifacts.filter(row => row.kind === 'index').length, 2);
  const deployment = createHttpCatalogDeployment(f.contract, { fetch });
  const first = await deployment.activate(manifestUrl);
  const options = { store: files, contract: f.contract };
  await applyCatalogPromotion(options, await planCatalogPromotion(options, a.manifestPath));
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.publish({ releaseFormat: 'v3' });
  const bRoot = JSON.parse(await files.readArtifact(b.manifestPath));
  const demoPath = 'blobs/' + bRoot.profiles[0].namespaces.find(entry => entry.namespace === 'demo').sha256 + '.json';
  const storedIndex = await files.readArtifact(demoPath);
  await rm(path.join(f.root, 'publish', demoPath));
  await assert.rejects(deployment.activate(new URL(b.manifestPath, origin)), { code: 'CATALOG_HTTP_STATUS' });
  await assert.rejects(planCatalogPromotion(options, b.manifestPath), { code: 'CATALOG_HTTP_STATUS' });
  assert.equal(deployment.readActive(), first);
  await writeFile(path.join(f.root, 'publish', demoPath), storedIndex);
  assert.equal((await deployment.activate(new URL(b.manifestPath, origin))).manifestUrl, new URL(b.manifestPath, origin).href);
  const promoted = await applyCatalogPromotion(options, await planCatalogPromotion(options, b.manifestPath));
  const rolled = await applyCatalogPromotion(options, await planCatalogRollback(options, promoted));
  assert.equal(rolled.current.manifest, a.manifestPath);
});

test('hydrated v3 navigation keeps the latest scope when an earlier index arrives late', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const published = await f.publish({ releaseFormat: 'v3' });
  const store = await createFileCatalogPromotionStore(path.join(f.root, 'publish'));
  const root = JSON.parse(await store.readArtifact(published.manifestPath));
  const help = root.profiles[0].namespaces.find(row => row.namespace === 'help');
  const helpIndex = 'blobs/' + help.sha256 + '.json';
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const reads = [];
  const fetch = async url => {
    const file = url.pathname.slice(1);
    reads.push(file);
    if (file === helpIndex) {
      started.resolve();
      await release.promise;
    }
    const bytes = await store.readArtifact(file);
    return new Response(bytes ?? null, { status: bytes ? 200 : 404 });
  };
  const url = new URL(published.manifestPath, origin);
  const revision = await openHttpCatalogRevision(url, { contract: f.contract, fetch });
  const server = await createRevisionI18n({ revision, locale: 'en', initialNamespaces: ['demo'] });
  t.after(() => server.dispose());
  const boot = decodeRevisionBootSnapshot(serializeRevisionBootSnapshot(server.getRevisionBootSnapshot()));
  const client = hydrateRevisionI18n(connectHttpCatalogRevision(url, boot, { fetch }), boot);
  t.after(() => client.dispose());

  const superseded = assert.rejects(client.setNamespaces(['help']), { code: 'SCOPE_SUPERSEDED' });
  await started.promise;
  await client.setNamespaces(['demo']);
  const latest = client.getSnapshot();
  const readsBeforeRelease = [...reads];
  release.resolve();
  await superseded;

  assert.equal(client.getSnapshot(), latest);
  assert.deepEqual(client.getRevisionBootSnapshot().snapshot.loadedNamespaces, ['demo']);
  assert.equal(client.t('demo:headline', { name: 'Lia' }), 'A English Lia');
  assert.deepEqual(reads, readsBeforeRelease, 'the obsolete selection must not fetch any catalog bodies');
  await client.setNamespaces(['help']);
  assert.equal(client.t('help:label'), 'A fallback');
  assert.deepEqual(client.getRevisionBootSnapshot().snapshot.loadedNamespaces, ['help']);
});

test('a connected v3 scope can cancel its wait for a shared root without cancelling other callers', { timeout: 5_000 }, async t => {
  const fixture = createActivationFixture('v3', { namespaces: 1, messagesPerCatalog: 1 });
  const { manifestPath, blobs, sharedBlobs } = fixture.release();
  const url = new URL(manifestPath, origin);
  const fetchArtifact = async asset => new Response(asset.href === url.href
    ? blobs.get('manifest.json') : sharedBlobs.get(asset.pathname.slice(1)));
  const revision = await openHttpCatalogRevision(url, { contract: fixture.contract, fetch: fetchArtifact });
  const server = await createRevisionI18n({ revision, locale: 'fr', initialNamespaces: ['section-0'] });
  t.after(() => server.dispose());
  const boot = decodeRevisionBootSnapshot(serializeRevisionBootSnapshot(server.getRevisionBootSnapshot()));

  const started = Promise.withResolvers();
  const root = Promise.withResolvers();
  t.after(() => root.resolve(new Response(blobs.get('manifest.json'))));
  let roots = 0;
  const connected = connectHttpCatalogRevision(url, boot, {
    timeoutMs: 10_000,
    fetch: async asset => {
      if (asset.href !== url.href) return fetchArtifact(asset);
      roots++;
      started.resolve();
      return root.promise;
    },
  });
  const reason = new Error('Navigation cancelled');
  await assert.rejects(connected.openScope(['section-0'], AbortSignal.abort(reason)), error => error === reason);
  assert.equal(roots, 0);

  const caller = new AbortController();
  const cancelled = assert.rejects(connected.openScope(['section-0'], caller.signal), error => error === reason);
  await started.promise;
  const continuing = connected.openScope(['section-0']);
  caller.abort(reason);
  await cancelled;
  assert.equal(roots, 1);

  root.resolve(await fetchArtifact(url));
  const source = await continuing;
  const outcome = await source.loadCatalog('fr', 'section-0');
  assert.equal(outcome.status, 'present');
  assert.equal(outcome.catalog.messages.key0.source, 'fr section-0 0 • Original for {name}');
  assert.equal(roots, 1);
});

test('verified v3 request scopes share frozen metadata within one release and evict the least recently used scope', async () => {
  const others = Array.from({ length: 31 }, (_, i) => 'section-' + i);
  const names = ['a,b', 'c', 'a', 'b,c', ...others];
  const catalogs = names.map(namespace => parseCatalog(JSON.stringify({ label: namespace }), { locale: 'en', namespace }));
  const contract = createReleaseContract(new CatalogRegistry('fixture', 'en', catalogs).manifest(), 'en', undefined, true, false);
  const files = new Map();
  const serve = entries => {
    const { manifestPath, blobs, sharedBlobs } = buildReleaseAssets(entries, contract, 'v3');
    for (const [file, text] of sharedBlobs) files.set(file, text);
    files.set(manifestPath, blobs.get('manifest.json'));
    return new URL(manifestPath, origin);
  };
  const initial = serve(catalogs);
  const updated = serve(catalogs.map(catalog => catalog.namespace === 'c'
    ? parseCatalog('{"label":"New copy"}', { locale: 'en', namespace: 'c' }) : catalog));
  let block, artifactReads = 0;
  const fetch = async (url, init) => {
    artifactReads++;
    const body = files.get(url.pathname.slice(1));
    if (block && JSON.parse(body)?.locale === 'en') {
      block.started.resolve();
      await block.release.promise;
      init.signal.throwIfAborted();
    }
    return new Response(body);
  };
  const { catalogSource, catalogRevision: revision } = await openHttpCatalogRelease(initial, { fetch, contract });
  const openedReads = artifactReads;
  const requested = ['c', 'a,b'];
  const left = await revision.openScope(requested);
  const leftManifest = left.readManifest();
  const sameScope = await revision.openScope(['a,b', 'c']);
  const right = await revision.openScope(['a', 'b,c']);
  requested.push('a');
  assert.notEqual(left, sameScope);
  assert.equal(leftManifest, sameScope.readManifest());
  assert.ok(Object.isFrozen(leftManifest.catalogs[0].key));
  assert.deepEqual(leftManifest.availableNamespaces, ['a,b', 'c']);
  assert.deepEqual(right.readManifest().availableNamespaces, ['a', 'b,c']);
  assert.deepEqual(validateCatalogManifest({ ...catalogSource.readManifest(), availableNamespaces: ['a,b', 'c'],
    catalogs: catalogSource.readManifest().catalogs.filter(row => ['a,b', 'c'].includes(row.key.namespace)) }), leftManifest);
  assert.equal((await revision.openScope([...names].reverse())).readManifest(), catalogSource.readManifest());
  for (const invalid of [[], ['a', 'a'], ['unknown']])
    await assert.rejects(revision.openScope(invalid), { code: 'CATALOG_REVISION_SCOPE' });
  assert.throws(() => left.loadCatalog('en', 'a'), { code: 'CATALOG_REVISION_SCOPE' });
  assert.equal(artifactReads, openedReads, 'Opening request scopes uses only verified metadata');

  for (const namespace of others.slice(0, 30)) await revision.openScope([namespace]);
  assert.equal((await revision.openScope(['c', 'a,b'])).readManifest(), leftManifest);
  await revision.openScope([others[30]]);
  assert.equal((await revision.openScope(['c', 'a,b'])).readManifest(), leftManifest);
  assert.notEqual((await revision.openScope(['a', 'b,c'])).readManifest(), right.readManifest());

  const controller = new AbortController();
  block = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  const cancelled = assert.rejects(left.loadCatalog('en', 'c', controller.signal), { code: 'ABORTED' });
  const live = sameScope.loadCatalog('en', 'c');
  try {
    await Promise.race([block.started.promise, live.then(() => assert.fail('Expected a deferred catalog read'))]);
  } finally {
    controller.abort();
    block.release.resolve();
  }
  await cancelled;
  assert.equal((await live).catalog.messages.label.source, 'c');
  await assert.rejects(revision.openScope(['c', 'a,b'], controller.signal), { name: 'AbortError' });
  block = undefined;

  const next = await openHttpCatalogRelease(updated, { fetch, contract });
  const nextScope = await next.catalogRevision.openScope(['a,b', 'c']);
  assert.notEqual(nextScope.readManifest().sessionId, leftManifest.sessionId);
  assert.equal((await nextScope.loadCatalog('en', 'c')).catalog.messages.label.source, 'New copy');
  assert.equal((await left.loadCatalog('en', 'c')).catalog.messages.label.source, 'c');
});

test('verified scope reuse is bounded by metadata size as well as scope count', async () => {
  const namespaces = ['a', 'b', 'c', 'd', 'e', 'f'];
  const locales = Array.from({ length: 256 }, (_, i) => 'en-x-l' + i);
  const manifest = validateCatalogManifest({ sessionId: 'test', registryRevision: 0, baseLocale: locales[0],
    availableNamespaces: namespaces, availableLocales: locales,
    catalogs: namespaces.flatMap(namespace => locales.map(locale => ({ key: { locale, namespace },
      status: 'present', catalogVersion: 1, namespaceSchemaFingerprint: 'fixture' }))) });
  const revision = scopeVerifiedRevision({ releaseId: 'release', contractId: 'contract', namespaces },
    { readManifest: () => manifest });
  const first = (await revision.openScope(['a', 'b', 'c'])).readManifest();
  assert.equal((await revision.openScope(['c', 'a', 'b'])).readManifest(), first);
  await revision.openScope(['d', 'e', 'f']);
  assert.notEqual((await revision.openScope(['a', 'b', 'c'])).readManifest(), first);
});

test('v3 incremental verification reuses available immutable artifacts and checks changed base dependencies', async t => {
  const f = await fixture(t);
  await f.save('en', 'help', { label: 'A English help' });
  const publish = () => f.publish({ releaseFormat: 'v3' });
  const a = await publish();
  const store = await createFileCatalogPromotionStore(path.join(f.root, 'publish'));
  const requests = [], metrics = [];
  let missing;
  const fetch = async url => {
    const key = url.pathname.slice(1);
    requests.push(key);
    const bytes = key === missing ? undefined : await store.readArtifact(key);
    return new Response(bytes ?? null, { status: bytes ? 200 : 404 });
  };
  const full = createHttpCatalogDeployment(f.contract, { fetch });
  const warm = createHttpCatalogDeployment(f.contract, { fetch, maxCachedCatalogs: 0, incrementalVerification: {},
    onActivationMetrics: value => { metrics.push(value); } });
  const url = release => new URL(release.manifestPath, origin);
  const activate = async (deployment, release) => {
    requests.length = 0;
    return { release: await deployment.activate(url(release)), requests: [...requests] };
  };
  const cold = await activate(warm, a);
  assert.equal(cold.requests.length, 7);
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await publish();
  const inventory = await readCatalogReleaseInventory(store, b.manifestPath, { against: a.manifestPath });
  const uploads = inventory.artifacts.filter(row => row.disposition === 'upload').map(row => row.path).sort();
  assert.equal(uploads.length, 3);
  const delta = await activate(warm, b);
  assert.deepEqual(delta.requests.sort(), uploads);
  assert.equal(metrics.at(-1).reusedRevisionPairs, 2, 'Only the changed target and its base require validation.');
  assert.ok(metrics.at(-1).cachedRevisionBytes > 0);
  const checked = await activate(full, b);
  assert.equal(checked.requests.length, 7);
  assert.deepEqual(delta.release.catalogSource.readManifest(), checked.release.catalogSource.readManifest());
  requests.length = 0;
  for (const { key } of checked.release.catalogSource.readManifest().catalogs)
    assert.deepEqual(await delta.release.catalogSource.loadCatalog(key.locale, key.namespace),
      await checked.release.catalogSource.loadCatalog(key.locale, key.namespace));
  assert.deepEqual(requests, [], 'Reused artifacts are still served after decoded-cache eviction.');
  assert.equal((await cold.release.catalogSource.loadCatalog('en', 'demo')).catalog.messages.headline.source, 'A English {name}');

  await f.save('ko', 'demo', { headline: 'C Korean {name}', unused: 'not bundled' });
  const c = await publish();
  const changedBase = await activate(warm, c);
  assert.equal(changedBase.requests.length, 3, 'The unchanged target bytes can be reused.');
  assert.equal(metrics.at(-1).reusedRevisionPairs, 2, 'The target is validated again against the changed base.');
  const restarted = createHttpCatalogDeployment(f.contract, { fetch, incrementalVerification: {} });
  assert.equal((await activate(restarted, c)).requests.length, 7);
  const bounded = createHttpCatalogDeployment(f.contract, { fetch, incrementalVerification: { maxEncodedBytes: 1 } });
  await activate(bounded, b);
  assert.equal((await activate(bounded, c)).requests.length, 7, 'Unavailable cache entries take the full verification path.');

  await f.save('en', 'help', { label: 'D English help' });
  const d = await publish();
  const next = await readCatalogReleaseInventory(store, d.manifestPath, { against: c.manifestPath });
  missing = next.artifacts.find(row => row.kind === 'catalog' && row.disposition === 'upload').path;
  await assert.rejects(warm.activate(url(d)), { code: 'CATALOG_HTTP_STATUS' });
  assert.equal(warm.readActive(), changedBase.release);
  missing = undefined;
  assert.equal((await activate(warm, d)).requests.length, 3, 'The last successful receipt survives a failed activation.');
  assert.ok(metrics.at(-1).receivedBytes < metrics[0].receivedBytes);
});

async function rolloutFixture(t) {
  const f = await fixture(t);
  const nextDir = 'next-locales';
  const saveNext = async (locale, namespace, messages) => {
    const directory = path.join(f.root, nextDir, locale);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, namespace + '.json'), JSON.stringify(messages));
  };
  const nextBase = { heading: 'Next Korean {person}' };
  await saveNext('ko', 'demo', nextBase);
  await saveNext('en', 'demo', { heading: 'Next English A {person}' });
  await saveNext('ko', 'help', { label: 'A fallback' });
  const next = { ...f.contract, selectedKeys: ['demo:heading', 'help:label'],
    schemas: f.contract.schemas.map(schema => schema.namespace === 'demo'
      ? { ...schema, fingerprint: createBaseSchema(parseCatalog(JSON.stringify(nextBase), { locale: 'ko', namespace: 'demo' })).fingerprint }
      : schema) };
  const profiles = [{ localesDir: 'locales', contract: f.contract }, { localesDir: nextDir, contract: next }];
  const publish = (inputs = profiles) => writeCatalogRevision({ root: f.root, outDir: 'publish', profiles: inputs });
  return { ...f, next, saveNext, profiles, publish };
}

test('revision preflight predicts the same root as the writer and preserves the existing v3 bytes', async t => {
  const f = await rolloutFixture(t);
  const initialFiles = await readdir(f.root);
  const prepared = await prepareCatalogRevision({ root: f.root, profiles: f.profiles });
  assert.deepEqual(await prepareCatalogRevision({ root: f.root, profiles: [...f.profiles].reverse() }), prepared);
  assert.deepEqual(await readdir(f.root), initialFiles);

  const singleProfiles = [];
  for (const input of f.profiles) {
    const release = await writeCatalogRelease({ root: f.root, outDir: 'publish', ...input, releaseFormat: 'v3' });
    const document = JSON.parse(await readFile(path.join(f.root, 'publish', release.manifestPath)));
    singleProfiles.push(document.profiles[0]);
  }
  singleProfiles.sort((a, b) => a.contractId.localeCompare(b.contractId));
  const expected = JSON.stringify({ format: 'saylo-catalog-release-v3', profiles: singleProfiles });
  const published = await f.publish();
  assert.deepEqual(published, prepared);
  assert.equal(prepared.releaseId, hash(expected));
  assert.deepEqual(prepared.contractIds, singleProfiles.map(profile => profile.contractId));
  assert.equal(await readFile(path.join(f.root, 'publish', prepared.manifestPath), 'utf8'), expected);
  await assert.rejects(prepareCatalogRevision({ root: f.root, profiles: [f.profiles[0], f.profiles[0]] }), /Duplicate app contract/);
});

test('revision scans share a canonical source only with the same parser policy and keep profile checks independent', async t => {
  const f = await fixture(t);
  const file = f.local('ko', 'demo');
  const canonicalFile = await fs.realpath(file);
  await symlink(path.join(f.root, 'locales'), path.join(f.root, 'alias'), 'junction');
  const primary = { localesDir: 'locales', contract: f.contract };
  const secondary = { localesDir: 'alias', contract: { ...f.contract, initialLocale: 'ko' } };
  const plain = { root: f.root, profiles: [primary, secondary] };
  const richText = { demo: { headline: [] } };
  const richBase = parseCatalog('{"headline":"A Korean {name}"}', { locale: 'ko', namespace: 'demo', richText: richText.demo });
  const rich = { ...secondary, richText, contract: { ...secondary.contract,
    schemas: f.contract.schemas.map(schema => schema.namespace === 'demo'
      ? { ...schema, fingerprint: createBaseSchema(richBase).fingerprint } : schema) } };

  let reads = 0;
  const original = fs.readFile;
  const mock = t.mock.method(fs, 'readFile', (target, ...args) => {
    if (target === canonicalFile) reads++;
    return original(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    const first = await prepareCatalogRevision(plain);
    assert.equal(reads, 1);
    await f.save('ko', 'demo', { headline: 'Updated Korean {name}' });
    assert.notEqual((await prepareCatalogRevision(plain)).releaseId, first.releaseId);
    assert.equal(reads, 2, 'Each invocation scans its own inputs.');
    await prepareCatalogRevision({ root: f.root, profiles: [primary, rich] });
    assert.equal(reads, 4, 'Different rich-text policies scan separately.');
    const invalid = { root: f.root, profiles: [primary, { ...secondary, reviews: 'missing-reviews.json' }] };
    await assert.rejects(prepareCatalogRevision(invalid), error => error instanceof CatalogRevisionProfileError &&
      error.profileIndex === 1 && /Unable to read review approvals/.test(error.cause.message));
    assert.equal(reads, 5, 'Second-profile policy validation still runs against the shared source.');
    await assert.rejects(writeCatalogRevision({ ...invalid, outDir: 'blocked' }),
      error => !(error instanceof CatalogRevisionProfileError) && /Unable to read review approvals/.test(error.message));
    assert.equal(reads, 6, 'The writer reuses scans and keeps its original error contract.');
    assert.ok(!(await readdir(f.root)).includes('blocked'));
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('check-build profiles use manifest-relative files and report the failing profile without writing a release', async t => {
  const f = await rolloutFixture(t);
  const directory = path.join(f.root, 'inputs');
  await mkdir(path.join(directory, 'config'), { recursive: true });
  const save = (filename, input) => writeFile(path.join(directory, filename), JSON.stringify(input));
  await save('old.json', f.contract);
  await save('new.json', f.next);
  await save('config/old.json', { localesDir: '../../locales', baseLocale: 'ko' });
  await save('config/new.json', { localesDir: 'missing-locales', reviews: 'missing-reviews.json', baseLocale: 'ko' });
  const filename = path.join(directory, 'build.json');
  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const exec = promisify(execFile);
  const preflight = async () => {
    const args = [cli, 'check-build', '--profiles', filename];
    try {
      const { stdout, stderr } = await exec(process.execPath, args, { cwd: directory, windowsHide: true });
      assert.equal(stderr, '');
      return { status: 0, report: JSON.parse(stdout) };
    } catch (error) {
      assert.equal(error.code, 1);
      assert.equal(error.stderr, '');
      return { status: 1, report: JSON.parse(error.stdout) };
    }
  };
  const format = 'saylo-catalog-revision-build-check/v1';
  const build = { format: 'saylo-catalog-revision-build-profiles/v1', profiles: [
    { contract: 'old.json', config: 'config/old.json' },
    { contract: 'new.json', config: 'config/new.json', localesDir: '../next-locales' },
  ] };
  const initialFiles = await readdir(f.root);
  await save('build.json', build);
  const blocked = await preflight();
  assert.equal(blocked.status, 1);
  assert.equal(blocked.report.outcome, 'blocked');
  assert.equal(blocked.report.format, format);
  assert.equal(blocked.report.diagnostics[0].profileIndex, 1);
  assert.match(blocked.report.diagnostics[0].message, /Unable to read review approvals/);
  assert.ok(!Object.hasOwn(blocked.report, 'releaseId'));

  await save('config/new.json', { localesDir: 'missing-locales', baseLocale: 'ko' });
  assert.deepEqual(await preflight(), { status: 0, report: {
    format, outcome: 'ready', ...await prepareCatalogRevision({ root: f.root, profiles: f.profiles }), diagnostics: [],
  } });
  await save('build.json', { ...build, format: 'saylo-catalog-rollout-profiles/v1' });
  const wrongFormat = await preflight();
  assert.equal(wrongFormat.status, 1);
  assert.match(wrongFormat.report.diagnostics[0].message, /revision-build-profiles\/v1/);
  assert.deepEqual(await readdir(f.root), initialFiles);
});

async function listenOnLoopback(t, handle) {
  const server = createServer((request, response) => {
    void handle(request, response).catch(error => response.writeHead(500).end(String(error)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return 'http://127.0.0.1:' + server.address().port + '/';
}

test('matrix artifact cache isolates digests, bounds retention and retries after an owner fails', async () => {
  const { createCatalogAuditCache } = await import('../dist/catalog-audit-cache.js');
  const cache = createCatalogAuditCache(2, 5);
  let charged = 0;
  const read = cache.reader(size => { charged += size; });
  const load = (key, size) => read(origin, key, undefined, async () => new ArrayBuffer(size));
  await load('a', 2);
  await load('b', 2);
  await load('a', 2);
  await load('c', 1);
  await load('b', 2);
  assert.equal(charged, 2);
  await load('d', 5);
  await load('e', 6);
  await load('e', 6);
  await load('d', 5);
  assert.equal(cache.stats.peakCacheBytes, 5);
  assert.equal(cache.stats.reusedBytes, 7);
  const pending = Promise.withResolvers();
  const owner = read(origin, 'f', undefined, () => pending.promise);
  const controller = new AbortController();
  const waiter = read(origin, 'f', controller.signal, () => assert.fail('cancelled waiter started a request'));
  controller.abort();
  await assert.rejects(waiter, { name: 'AbortError' });
  const retry = load('f', 3);
  pending.reject(new Error('owner failed'));
  await assert.rejects(owner, /owner failed/);
  assert.equal((await retry).byteLength, 3);
  assert.equal(charged, 7);
  await load('f', 3);
  assert.equal(charged, 10);
});

test('route scope evidence binds real client and SSR builds to targets and offline approval', async t => {
  const { prepareDeploymentPlan } = await import('../dist/site-deployment/deployment-plan.mjs');
  const { readApprovedDeployment } = await import('../dist/site-deployment/deployment-verification.mjs');
  const { getPromotionContractId } = await import('../dist/catalog-contract-id.js');
  const scopes = { shared: ['demo'], routes: { '/about': ['help', 'demo'] } };
  assert.throws(() => saylo({ baseLocale: 'ko', localesDir: 'locales', emitRouteScopeEvidence: true }), /requires emitCatalogRelease/);
  const f = await fixture(t, { routeCatalogScopes: scopes, emitRouteScopeEvidence: true });
  const client = f.assets(await f.config(true, 'v3'));
  const server = f.assets(await f.config(true, 'v3', true));
  const asset = (assets, name) => JSON.parse(assets.find(item => item.fileName === 'saylo-catalogs/' + name).source);
  const evidence = asset(client, 'route-scope-evidence.json');
  const ssr = asset(server, 'route-scope-evidence.ssr.json');
  assert.equal(evidence.consumer, 'client');
  assert.equal(evidence.contractSha256, hash(JSON.stringify(f.contract)));
  assert.deepEqual(evidence.routes, { '/about': ['demo', 'help'] });
  assert.deepEqual(ssr, { ...evidence, consumer: 'server' });
  assert.ok(!server.some(item => item.fileName === 'saylo-catalogs/contract.json'));

  const site = 'https://shop.example.test';
  const file = name => path.join(f.root, name + '.json');
  const save = (name, data) => writeFile(file(name), JSON.stringify(data));
  const app = { id: 'shop', origin: site, pointerUrl: origin + 'current.json', releaseFormat: 'v3',
    contract: 'contract.json', routeScopeEvidenceFile: 'client.json', ssrRouteScopeEvidenceFile: 'server.json',
    routeCatalogScopesFile: 'scopes.json', routes: [{ routeId: '/about', path: '/boot' }] };
  const manifest = 'releases/' + 'c'.repeat(64) + '/manifest.json';
  await Promise.all([
    save('contract', f.contract), save('client', evidence), save('server', ssr),
    save('scopes', { format: 'saylo-route-catalog-scopes/v1', baseLocale: 'ko', ...scopes }),
    save('deployment-map', { format: 'saylo-catalog-deployment-map/v1', apps: [app] }),
    save('build', { format: 'saylo-deployment-build/v1', routeIndex: { format: 'saylo-route-index/v1', origin: site,
      pages: [{ kind: 'home', locale: 'en', url: site + '/', alternates: [], htmlSha256: 'a'.repeat(64) }] },
      publication: { format: 'saylo-publication-report/v1', blocked: false, uiApprovals: { passed: true }, articles: [] } }),
    save('receipt', { format: 'saylo-catalog-promotion-receipt/v1',
      plan: { format: 'saylo-catalog-promotion/v1', store: 'fixture', expected: { manifest: null, revision: null },
        manifest, contract: getPromotionContractId(f.contract) }, current: { manifest, revision: 'applied' } }),
  ]);
  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const result = await promisify(execFile)(process.execPath, [cli, 'create-deployment-targets', '--deployment-map', file('deployment-map')]);
  const targets = JSON.parse(result.stdout);
  assert.equal(targets.targets[0].contractId, getCatalogRevisionContractId(f.contract));
  assert.deepEqual(targets.targets[0].routes[0].namespaces, ['demo', 'help']);
  await save('endpoints', targets);
  const values = Object.fromEntries(['build', 'receipt', 'endpoints', 'deployment-map', 'plan'].map(name => [name, file(name)]));
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected request'); });
  const { plan } = await prepareDeploymentPlan(values, site);
  assert.equal(plan.format, 'saylo-deployment-plan/v2');
  assert.equal(plan.artifacts.routeScopeEvidence.apps[0].serverSha256, hash(JSON.stringify(ssr)));
  const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [cli, ...args])).stdout);
  const flags = ['--site', site, '--build', values.build, '--receipt', values.receipt,
    '--endpoints', values.endpoints, '--deployment-map', values['deployment-map']];
  assert.deepEqual(await run('verify-site-deployment', ...flags, '--create-plan'), plan);
  await save('matrix', { format: 'saylo-deployment-matrix/v1', sites: [{ id: 'shop', origin: site,
    build: 'build.json', receipt: 'receipt.json', endpoints: 'endpoints.json', deploymentMap: 'deployment-map.json' }] });
  const matrix = await run('plan-site-deployments', '--matrix', file('matrix'));
  assert.deepEqual(matrix.sites[0].plan, plan);
  await save('plan', plan);
  const verify = () => readApprovedDeployment(values, site);
  await assert.rejects(readApprovedDeployment({ ...values, 'deployment-map': undefined }, site), /differ from the approved plan/);
  assert.deepEqual((await verify()).plan, plan);
  for (const name of ['deployment-map', 'contract', 'scopes', 'client', 'server']) {
    await t.test(`approval binds exact ${name} bytes, even when parsed JSON is unchanged`, async () => {
      const original = await readFile(file(name));
      await fs.appendFile(file(name), ' ');
      const changed = await prepareDeploymentPlan(values, site);
      assert.deepEqual(changed.plan.catalog, plan.catalog);
      assert.notEqual(changed.plan.planId, plan.planId);
      await assert.rejects(verify(), /differ from the approved plan/);
      await writeFile(file(name), original);
      assert.deepEqual((await verify()).plan, plan);
    });
  }
  await t.test('a valid receipt for a different contract cannot authorize a new plan', async () => {
    const receipt = JSON.parse(await readFile(values.receipt, 'utf8'));
    const otherId = getPromotionContractId({ ...f.contract, initialLocale: f.contract.baseLocale });
    assert.notEqual(otherId, receipt.plan.contract);
    await save('receipt', { ...receipt, plan: { ...receipt.plan, contract: otherId } });
    await assert.rejects(prepareDeploymentPlan(values, site), /map contract differs from the promotion receipt/);
    await save('receipt', receipt);
    assert.deepEqual((await verify()).plan, plan);
  });
  await save('server', evidence);
  await assert.rejects(verify(), /consumer/);
  await save('server', { ...ssr, routes: { '/about': ['other'] } });
  await assert.rejects(verify(), /server.*about missing \["help"\], added \["other"\]/);
  await save('server', { ...ssr, scopeSha256: '0'.repeat(64) });
  await assert.rejects(verify(), /invalid digest/);
  await save('server', { ...ssr, contractSha256: '0'.repeat(64) });
  await assert.rejects(verify(), /build contract/);
  await save('server', ssr);
  targets.targets[0].routes[0].namespaces = ['demo'];
  await save('endpoints', targets);
  await assert.rejects(verify(), /targets differ/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('deployment target generation maps configured scopes and ready source recommendations into the existing format', async t => {
  const f = await fixture(t);
  const save = (file, value) => writeFile(path.join(f.root, file), JSON.stringify(value));
  await writeFile(path.join(f.root, 'about.ts'), "store.t('help:label');");
  await writeFile(path.join(f.root, 'dynamic.ts'), 'import(runtimeModule);');
  const recommendations = await inspectRouteCatalogScopes({ root: f.root, localesDir: 'locales', baseLocale: 'ko',
    includeKeys: { from: ['about.ts', 'dynamic.ts'] }, routeEntries: { format: 'saylo-route-catalog-entries/v1',
      routes: { '/about': ['about.ts'], '/dynamic': ['dynamic.ts'] },
      configuredScopes: { shared: ['demo'], routes: {} } },
  });
  assert.equal(recommendations.blocked, true);
  const mapped = { id: 'shop', contract: f.contract, releaseFormat: 'v3', origin: 'https://shop.example.invalid',
    pointerUrl: 'https://cdn.example.invalid/store/current.json', routeRecommendations: recommendations,
    routes: [{ routeId: '/about', path: '/en/about?__saylo_audit=1' }, { routeId: '/about', path: '/ko/about?__saylo_audit=1', locale: 'ko' }] };
  const legacy = { id: 'legacy', contract: f.contract, releaseFormat: 'v2', origin: 'https://legacy.example.invalid/',
    pointerUrl: 'https://cdn.example.invalid/legacy/current.json', routeCatalogScopes: { shared: ['demo'], routes: { '/(layout)': ['help', 'demo'] } },
    routes: [{ routeId: '/(layout)', path: '/probe' }] };
  const expected = { format: 'saylo-catalog-deployment-targets/v1', targets: [
    { id: 'shop', pointerUrl: mapped.pointerUrl, contractId: getCatalogRevisionContractId(f.contract), routes: [
      { url: 'https://shop.example.invalid/en/about?__saylo_audit=1', locale: 'en', namespaces: ['demo', 'help'] },
      { url: 'https://shop.example.invalid/ko/about?__saylo_audit=1', locale: 'ko', namespaces: ['demo', 'help'] },
    ] },
    { id: 'legacy', pointerUrl: legacy.pointerUrl, routes: [{ url: 'https://legacy.example.invalid/probe', locale: 'en', namespaces: ['demo', 'help'] }] },
  ] };
  const v3 = f.assets(await f.config(true, 'v3')).find(asset => asset.fileName.endsWith('/manifest.json'));
  assert.equal(JSON.parse(v3.source).profiles[0].contractId, expected.targets[0].contractId);
  assert.deepEqual(createCatalogDeploymentTargets([mapped, legacy]), expected);
  const { routeRecommendations, ...app } = mapped;
  const doc = { format: 'saylo-route-catalog-scopes/v1', baseLocale: f.contract.baseLocale,
    shared: ['demo'], routes: { '/about': ['help'] } };
  assert.deepEqual(createCatalogDeploymentTargets([{ ...app, routeCatalogScopesDocument: doc }, legacy]), expected);
  assert.throws(() => createCatalogDeploymentTargets([{ ...mapped, routeCatalogScopesDocument: doc }]), /exactly one/);
  assert.throws(() => createCatalogDeploymentTargets([{ ...app, routeCatalogScopesDocument: { ...doc, baseLocale: 'fr' } }]), /baseLocale/);
  assert.throws(() => createCatalogDeploymentTargets([{ ...app, routeCatalogScopesDocument: {
    ...doc, routes: { ...doc.routes, '/unmapped': ['missing'] },
  } }]), /namespaces absent.*"missing"/);
  await mkdir(path.join(f.root, 'maps'));
  await save('contract.json', f.contract);
  await save('maps/recommendations.json', recommendations);
  await save('maps/map.json', { format: 'saylo-catalog-deployment-map/v1', apps: [
    { ...mapped, contract: '../contract.json', routeRecommendations: 'recommendations.json' },
    { ...legacy, contract: '../contract.json' },
  ] });
  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const args = [cli, 'create-deployment-targets', '--deployment-map', path.join(f.root, 'maps/map.json')];
  await writeFile(path.join(f.root, 'approved.json'), '\uFEFF' + JSON.stringify(doc));
  const before = (await readdir(f.root, { recursive: true })).sort();
  const result = await promisify(execFile)(process.execPath, args, { cwd: os.tmpdir(), windowsHide: true });
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), expected);
  const map = { format: 'saylo-catalog-deployment-map/v1', apps: [
    { ...app, contract: '../contract.json', routeCatalogScopesFile: '../approved.json' },
    { ...legacy, contract: '../contract.json' },
  ] };
  await save('maps/map.json', map);
  const fromFile = await promisify(execFile)(process.execPath, args, { cwd: os.tmpdir(), windowsHide: true });
  assert.equal(fromFile.stderr, '');
  assert.deepEqual(JSON.parse(fromFile.stdout), expected);
  map.apps[0].routeRecommendations = 'recommendations.json';
  await save('maps/map.json', map);
  await assert.rejects(promisify(execFile)(process.execPath, args, { cwd: os.tmpdir(), windowsHide: true }), /exactly one/);
  assert.deepEqual((await readdir(f.root, { recursive: true })).sort(), before);
});

test('deployment targets and verification accept valid empty snapshot boot scopes', async () => {
  const fixtures = ['v1', 'v2'].map(format => [format, createActivationFixture(format, { namespaces: 1, messagesPerCatalog: 1 })]);
  const url = file => new URL(file, origin).href;
  const app = { id: 'legacy', origin: new URL(origin).origin, pointerUrl: url('current.json'),
    routeCatalogScopes: { routes: { '/home': [] } }, routes: [{ routeId: '/home', path: '/probe' }] };
  assert.throws(() => createCatalogDeploymentTargets([{ ...app, contract: fixtures[0][1].contract, releaseFormat: 'v3' }]),
    /revision route needs at least one namespace/);

  for (const [releaseFormat, fixture] of fixtures) {
    const { manifestPath, blobs } = fixture.release();
    const manifestUrl = url(manifestPath);
    const responses = new Map([[manifestUrl, blobs.get('manifest.json')],
      [app.pointerUrl, JSON.stringify({ manifest: manifestPath })]]);
    const fetch = async input => {
      const body = responses.get(input.href);
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    };
    const { catalogSource } = await openHttpCatalogRelease(manifestUrl, { fetch });
    const { boot } = await prepareRequestBoot({ catalogSource, locale: 'fr', catalogNamespacesForRoute: () => [] });
    assert.deepEqual(decodeBootSnapshot(boot).loadedNamespaces, []);
    responses.set(url('probe'), JSON.stringify({ manifestUrl, boot }));
    const receipt = { format: 'saylo-catalog-promotion-receipt/v1',
      plan: { format: 'saylo-catalog-promotion/v1', store: 'fixture', contract: 'a'.repeat(64),
        expected: { manifest: null, revision: null }, manifest: manifestPath },
      current: { manifest: manifestPath, revision: 'published' } };
    const targets = createCatalogDeploymentTargets([{ ...app, releaseFormat, contract: fixture.contract }]);
    assert.deepEqual(targets.targets[0].routes, [{ url: url('probe'), locale: 'fr', namespaces: [] }]);
    const report = await verifyCatalogDeployment(receipt, targets, { fetch });
    assert.equal(report.outcome, 'verified', releaseFormat);
    assert.equal(report.targets[0].requests, 3);
  }
});

test('deployment target generation rejects ambiguous scopes, malformed contracts and unmapped requests', async t => {
  const f = await fixture(t);
  const app = { id: 'app', contract: f.contract, releaseFormat: 'v1', origin: 'https://app.example.invalid',
    pointerUrl: 'https://cdn.example.invalid/current.json',
    routeCatalogScopes: { shared: ['demo'], routes: { '/home': [] } },
    routes: [{ routeId: '/home', path: '/home' }] };
  const route = overrides => [{ ...app.routes[0], ...overrides }];
  for (const [overrides, issue] of [
    [{ origin: 'https://app.example.invalid/subpath' }, /only scheme/],
    [{ pointerUrl: 'https://user@cdn.example.invalid/current.json' }, /without credentials/],
    [{ releaseFormat: undefined }, /explicit releaseFormat/],
    [{ contract: { ...app.contract, initialLocale: 'fr' } }, /build-emitted/],
    [{ routes: route({ routeId: '/typo' }) }, /no explicit catalog scope/],
    [{ routes: route({ locale: 'fr' }) }, /locale absent/],
    [{ routes: route({ path: '//elsewhere.invalid' }) }, /origin-relative path/],
    [{ routes: route({ path: '/home#fragment' }) }, /without a fragment/],
    [{ routes: [...app.routes, { routeId: '/home', path: '/nested/../home' }] }, /URLs must be distinct/],
    [{ routeCatalogScopes: { routes: { '/home': ['missing'] } } }, /namespaces absent/],
    [{ routeRecommendations: {} }, /exactly one/],
    [{ routeCatalogScopes: undefined, routeRecommendations: {
      format: 'saylo-route-catalog-recommendations/v1', baseLocale: 'ko', routes: [{ routeId: '/home', status: 'needs-review' }],
    } }, /needs review/],
  ]) assert.throws(() => createCatalogDeploymentTargets([{ ...app, ...overrides }]), issue);
  assert.throws(() => createCatalogDeploymentTargets([app, app]), /unique id/);
});

test('deployment verification separates a stale pointer, stale route and wrong boot content across v3 apps', async t => {
  const f = await rolloutFixture(t);
  const [oldId, newId] = f.profiles.map(profile => getCatalogRevisionContractId(profile.contract));
  const original = await writeCatalogRelease({ root: f.root, outDir: 'publish', ...f.profiles[0], releaseFormat: 'v3' });
  const bridge = await f.publish();
  const store = await createFileCatalogPromotionStore(path.join(f.root, 'publish'));
  const first = { store, contract: f.contract };
  await applyCatalogPromotion(first, await planCatalogPromotion(first, original.manifestPath));
  const options = { store, profiles: f.profiles, liveContractIds: [oldId] };
  const transition = await applyCatalogTransition(options, await planCatalogTransition(options, {
    phase: 'expand', manifest: bridge.manifestPath, currentContractIds: [oldId], targetContractIds: [oldId, newId],
    retainUntil: new Date(Date.now() + 60_000).toISOString(),
  }));
  await f.saveNext('en', 'demo', { heading: 'Next English B {person}' });
  const desired = await f.publish();
  const rollout = await applyCatalogRollout(options, await planCatalogRollout(options, desired.manifestPath));
  const responses = new Map();
  const trace = [];
  const origin = await listenOnLoopback(t, async (request, response) => {
    trace.push({ path: request.url, method: request.method, cache: request.headers['cache-control'] });
    if (responses.has(request.url)) return response.end(JSON.stringify(responses.get(request.url)));
    const artifact = await store.readArtifact(request.url.slice(1));
    response.writeHead(artifact ? 200 : 404).end(artifact);
  });
  const url = rel => new URL(rel, origin).href;
  async function boot(manifest, contractId, namespaces = ['demo']) {
    const manifestUrl = url(manifest);
    const revision = await openHttpCatalogRevision(manifestUrl, { contractId });
    const catalogSource = await revision.openScope(namespaces);
    const result = await prepareRequestBoot({ revision, catalogSource, locale: 'en', catalogNamespacesForRoute: () => namespaces });
    return { manifestUrl, boot: result.boot };
  }
  const target = (id, contract, namespaces) => ({ id, contract, releaseFormat: 'v3', origin, pointerUrl: url(id + '/current.json'),
    routeCatalogScopes: { routes: { '/home': namespaces } },
    routes: [{ routeId: '/home', path: '/' + id + '/home', locale: 'en' }] });
  const manifest = createCatalogDeploymentTargets([
    target('east', f.profiles[0].contract, ['demo', 'help']), target('west', f.profiles[1].contract, ['demo']),
  ]);
  const pointAt = (id, release) => responses.set('/' + id + '/current.json', { manifest: '/' + release.manifestPath });
  const oldWest = await boot(bridge.manifestPath, newId);
  pointAt('east', bridge);
  pointAt('west', bridge);
  responses.set('/east/home', await boot(bridge.manifestPath, oldId, ['demo', 'help']));
  responses.set('/west/home', oldWest);
  assert.equal((await verifyCatalogDeployment(transition, manifest)).outcome, 'verified', 'Transition receipts accept their applied contract set.');
  await assert.rejects(verifyCatalogDeployment(rollout, { ...manifest, targets: [{ ...manifest.targets[0], contractId: '0'.repeat(64) }] }),
    /contractId must identify an app/);
  await assert.rejects(verifyCatalogDeployment({ ...rollout, current: transition.current }, manifest), /does not match its applied root/);

  pointAt('east', desired);
  responses.set('/east/home', await boot(desired.manifestPath, oldId, ['demo', 'help']));
  const stale = await verifyCatalogDeployment(rollout, manifest);
  assert.equal(stale.outcome, 'rejected');
  assert.equal(stale.expected.pointerRevision, rollout.current.revision);
  assert.equal(stale.targets[0].outcome, 'verified');
  assert.equal(stale.targets[1].pointer.code, 'CATALOG_POINTER_RELEASE');
  assert.equal(stale.targets[1].pointer.observed.releaseId, bridge.releaseId);
  assert.equal(stale.targets[1].routes[0].code, 'CATALOG_BOOT_RELEASE');
  assert.equal(stale.targets[1].routes[0].observed.contractId, newId);

  pointAt('west', desired);
  const lateRoute = await verifyCatalogDeployment(rollout, manifest);
  assert.equal(lateRoute.targets[1].pointer.outcome, 'verified');
  assert.equal(lateRoute.targets[1].routes[0].observed.bootReleaseId, bridge.releaseId);
  const freshWest = await boot(desired.manifestPath, newId);
  const wrongAddress = url('mirror/' + desired.manifestPath);
  responses.set('/west/home', { ...freshWest, manifestUrl: wrongAddress });
  const addressDrift = await verifyCatalogDeployment(rollout, manifest);
  assert.equal(addressDrift.outcome, 'rejected');
  assert.equal(addressDrift.targets[1].pointer.outcome, 'verified');
  const addressRoute = addressDrift.targets[1].routes[0];
  assert.equal(addressRoute.observed.bootReleaseId, desired.releaseId);
  assert.equal(addressRoute.observed.releaseId, desired.releaseId);
  assert.equal(addressRoute.observed.manifestUrl, wrongAddress);
  assert.equal(addressRoute.code, 'CATALOG_BOOT_RELEASE');

  responses.set('/west/home', await boot(desired.manifestPath, oldId));
  const profileDrift = await verifyCatalogDeployment(rollout, manifest);
  assert.equal(profileDrift.outcome, 'rejected');
  assert.equal(profileDrift.targets[1].pointer.outcome, 'verified');
  const profileRoute = profileDrift.targets[1].routes[0];
  assert.equal(profileRoute.observed.manifestUrl, freshWest.manifestUrl);
  assert.equal(profileRoute.observed.contractId, oldId);
  assert.equal(profileRoute.code, 'CATALOG_CONTRACT');

  const decoded = decodeRevisionBootSnapshot(freshWest.boot);
  const previous = decodeRevisionBootSnapshot(oldWest.boot).snapshot.catalogOutcomes;
  const altered = { ...decoded, snapshot: { ...decoded.snapshot, catalogOutcomes: decoded.snapshot.catalogOutcomes.map((pair, i) =>
    pair.status === 'present' && pair.key.locale === 'en' ? { ...pair, catalog: previous[i].catalog } : pair) } };
  responses.set('/west/home', { ...freshWest, boot: serializeRevisionBootSnapshot(altered) });
  const contentDrift = await verifyCatalogDeployment(rollout, manifest);
  assert.equal(contentDrift.targets[1].routes[0].observed.bootReleaseId, desired.releaseId);
  assert.equal(contentDrift.targets[1].routes[0].code, 'CATALOG_BOOT_CONTENT');

  responses.set('/west/home', freshWest);
  trace.length = 0;
  const settled = await verifyCatalogDeployment(rollout, manifest);
  assert.deepEqual(settled.targets.map(result => result.outcome), ['verified', 'verified']);
  assert.equal(settled.targets[0].routes[0].observed.sessionId, desired.releaseId + ':' + oldId);
  assert.ok(settled.targets.every(result => result.receivedBytes > 0 && result.requests > 3));
  assert.ok(trace.every(request => request.method === 'GET' && request.cache === undefined));
  assert.deepEqual(await store.readPointer(), rollout.current);
});

test('deployment audit holds shared request slots through body reads and cancels queued targets', { timeout: 5_000 }, async () => {
  const fixture = createActivationFixture('v3', { namespaces: 1, messagesPerCatalog: 1 });
  const { manifestPath } = fixture.release();
  const receipt = {
    format: 'saylo-catalog-promotion-receipt/v1',
    plan: { format: 'saylo-catalog-promotion/v1', contract: getCatalogRevisionContractId(fixture.contract), store: 'fixture',
      expected: { manifest: null, revision: null }, manifest: manifestPath },
    current: { manifest: manifestPath, revision: 'published' },
  };
  const ids = ['a', 'b', 'c'];
  const endpoints = { format: 'saylo-catalog-deployment-targets/v1', targets: ids.map(id => ({
    id, pointerUrl: new URL(id + '/pointer', origin).href,
    routes: [{ url: new URL(id + '/boot', origin).href, locale: 'fr', namespaces: ['section-0'] }],
  })) };

  const arrivals = [];
  const bodies = new Map();
  const fetch = async input => {
    const { pathname } = new URL(input);
    arrivals.push(pathname);
    if (pathname === '/a/pointer' || pathname === '/b/pointer') {
      return new Response(new ReadableStream({ start: controller => bodies.set(pathname, controller) }));
    }
    return new Response(null, { status: 429 });
  };
  const controller = new AbortController();
  const check = verifyCatalogDeployment(receipt, endpoints, {
    fetch, requestConcurrency: 2, signal: controller.signal,
  });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(arrivals, ['/a/pointer', '/b/pointer'], 'Returning headers must keep both slots occupied.');
    bodies.get('/b/pointer').close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(arrivals[2], '/c/pointer', 'An older queued target uses the released slot.');
    assert.equal(arrivals.includes('/a/boot'), false, 'The first target is still reading its pointer.');
  } finally {
    controller.abort();
  }
  const report = await check;
  assert.deepEqual(report.targets.map(target => target.id), ids);
  assert.deepEqual(report.targets.map(target => target.requests), [1, 2, 2]);
  assert.equal(report.targets[0].pointer.code, 'ABORTED');
  assert.equal(report.targets[0].routes[0].code, 'ABORTED');
  assert.equal(report.targets[2].pointer.httpStatus, 429);

  arrivals.length = 0;
  const abortQueued = new AbortController();
  const pending = verifyCatalogDeployment(receipt, endpoints, {
    fetch, requestConcurrency: 1, signal: abortQueued.signal,
  });
  await new Promise(resolve => setImmediate(resolve));
  abortQueued.abort();
  const aborted = await pending;
  assert.deepEqual(arrivals, ['/a/pointer']);
  assert.deepEqual(aborted.targets.map(target => target.requests), [1, 0, 0]);
  assert.deepEqual(aborted.targets.map(target => target.pointer.code), ['ABORTED', 'ABORTED', 'ABORTED']);
});

test('the shared audit slot survives cancelled catalog bodies and queued HTML deadlines', { timeout: 5_000 }, async t => {
  const [{ verifyCatalogDeploymentWithLimit }, { createRequestLimit }, { createAuditReaderWithLimit }] = await Promise.all([
    import('../dist/catalog-deployment-audit.js'), import('../dist/scheduling.js'), import('../dist/site-deployment/audit-http.mjs'),
  ]);
  const watchdog = setTimeout(() => {}, 6000);
  const cancelBody = Promise.withResolvers();
  const bodyStarted = Promise.withResolvers();
  const cancelling = Promise.withResolvers();
  const controller = new AbortController();
  t.after(() => { clearTimeout(watchdog); controller.abort(); cancelBody.resolve(); });
  const fixture = createActivationFixture('v3', { namespaces: 1, messagesPerCatalog: 1 });
  const { manifestPath } = fixture.release();
  const contract = getCatalogRevisionContractId(fixture.contract);
  const receipt = { format: 'saylo-catalog-promotion-receipt/v1',
    plan: { format: 'saylo-catalog-promotion/v1', contract, store: 'fixture', manifest: manifestPath,
      expected: { manifest: null, revision: null } },
    current: { manifest: manifestPath, revision: 'published' } };
  const endpoints = { format: 'saylo-catalog-deployment-targets/v1', targets: [{
    id: 'catalog', contractId: contract, pointerUrl: new URL('pointer', origin).href,
    routes: [{ url: new URL('boot', origin).href, locale: 'fr', namespaces: ['section-0'] }],
  }] };
  const acquire = createRequestLimit(1);
  const catalog = verifyCatalogDeploymentWithLimit(receipt, endpoints, {
    requestConcurrency: 1, signal: controller.signal,
    fetch: async () => new Response(new ReadableStream({
      pull() { bodyStarted.resolve(); },
      cancel() { cancelling.resolve(); return cancelBody.promise; },
    }, { highWaterMark: 0 })),
  }, acquire);
  await bodyStarted.promise;

  const requests = [];
  const request = async url => { requests.push(url); return new Response('HTML'); };
  const limits = { maxRequests: 1, maxDurationMs: 2000, maxResponseBytes: 128, maxTotalBytes: 128 };
  const expired = createAuditReaderWithLimit({ ...limits, maxDurationMs: 30 }, request, acquire);
  const healthy = createAuditReaderWithLimit(limits, request, acquire);
  const expiredAudit = assert.rejects(expired.read(origin + 'expired', () => true), { code: 'audit-time-limit' });
  const liveAudit = healthy.read(origin + 'healthy', () => true);
  controller.abort();
  await cancelling.promise;
  const { targets: [target] } = await catalog;
  assert.equal(target.pointer.code, 'ABORTED');
  assert.equal(target.requests, 1);
  await expiredAudit;
  assert.equal(expired.requests, 0);
  assert.deepEqual(requests, [], 'A cancelled body holds the shared slot until its cleanup finishes.');
  cancelBody.resolve();

  assert.equal((await liveAudit).body, 'HTML');
  assert.deepEqual(requests, [origin + 'healthy']);
  assert.equal(healthy.requests, 1);
});

test('standalone deployment audit holds its request slot until stalled body cleanup settles', { timeout: 5000 }, async t => {
  const f = createActivationFixture('v3', { namespaces: 1, messagesPerCatalog: 1 });
  const { manifestPath } = f.release();
  const receipt = { format: 'saylo-catalog-promotion-receipt/v1',
    plan: { format: 'saylo-catalog-promotion/v1', contract: getCatalogRevisionContractId(f.contract),
      store: 'fixture', manifest: manifestPath, expected: { manifest: null, revision: null } },
    current: { manifest: manifestPath, revision: 'published' } };
  const endpoints = { format: 'saylo-catalog-deployment-targets/v1', targets: ['a', 'b'].map(id => ({
    id, pointerUrl: new URL(id + '/pointer', origin).href,
    routes: [{ url: new URL(id + '/boot', origin).href, locale: 'fr', namespaces: ['section-0'] }],
  })) };
  for (const status of [200, 503]) await t.test('pending cancellation of HTTP ' + status, async t => {
    const timeoutMs = 13_579;
    const firstDeadline = new AbortController();
    const original = AbortSignal.timeout;
    let deadlines = 0;
    t.mock.method(AbortSignal, 'timeout', ms => ms === timeoutMs && deadlines++ === 0 ? firstDeadline.signal : original(ms));
    const bodyStarted = Promise.withResolvers();
    const cancelling = Promise.withResolvers();
    const cleanup = Promise.withResolvers();
    const shutdown = new AbortController();
    t.after(() => { shutdown.abort(); cleanup.resolve(); });
    const arrivals = [];
    const audit = verifyCatalogDeployment(receipt, endpoints, {
      timeoutMs, signal: shutdown.signal, concurrency: 2, requestConcurrency: 1,
      async fetch(input) {
        const { pathname } = new URL(input);
        arrivals.push(pathname);
        if (pathname !== '/a/pointer') return new Response(null, { status: 404 });
        return new Response(new ReadableStream({
          pull() { bodyStarted.resolve(); },
          cancel() { cancelling.resolve(); return cleanup.promise; },
        }, { highWaterMark: 0 }), { status });
      },
    });

    await (status === 200 ? bodyStarted.promise : cancelling.promise);
    firstDeadline.abort(new DOMException('Target deadline expired', 'TimeoutError'));
    await cancelling.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(arrivals, ['/a/pointer'], 'The next target must wait until body cancellation finishes.');
    cleanup.resolve();

    const { targets: [expired, next] } = await audit;
    assert.equal(expired.pointer.code, 'TIMEOUT');
    assert.equal(expired.requests, 1);
    assert.equal(next.pointer.httpStatus, 404);
    assert.equal(next.requests, 2);
    assert.deepEqual(arrivals, ['/a/pointer', '/b/pointer', '/b/boot']);
  });
});

test('deployment audit reports stalled headers without releasing an outstanding request slot', { timeout: 5_000 }, async t => {
  const watchdog = setTimeout(() => {}, 6000);
  t.after(() => clearTimeout(watchdog));
  const fixture = createActivationFixture('v3', { namespaces: 1, messagesPerCatalog: 1 });
  const { manifestPath, blobs, sharedBlobs } = fixture.release();
  const receipt = {
    format: 'saylo-catalog-promotion-receipt/v1',
    plan: { format: 'saylo-catalog-promotion/v1', contract: getCatalogRevisionContractId(fixture.contract), store: 'fixture',
      expected: { manifest: null, revision: null }, manifest: manifestPath },
    current: { manifest: manifestPath, revision: 'published' },
  };
  const endpoints = { format: 'saylo-catalog-deployment-targets/v1', targets: ['a', 'b'].map(id => ({
    id, pointerUrl: new URL(id + '/pointer', origin).href,
    routes: [{ url: new URL(id + '/boot', origin).href, locale: 'fr', namespaces: ['section-0'] }],
  })) };

  for (const code of ['TIMEOUT', 'ABORTED']) {
    const late = Promise.withResolvers();
    const started = Promise.withResolvers();
    const discarded = Promise.withResolvers();
    const controller = new AbortController();
    const arrivals = [];
    // A second target is admitted after the first report, with its own deadline.
    const report = verifyCatalogDeployment(receipt, endpoints, {
      concurrency: 1, requestConcurrency: 1, timeoutMs: 100, signal: controller.signal,
      fetch: async input => {
        const { pathname } = new URL(input);
        arrivals.push(pathname);
        if (pathname !== '/a/pointer') return new Response(null, { status: 503 });
        started.resolve();
        return late.promise;
      },
    });
    await started.promise;
    if (code === 'ABORTED') controller.abort();
    const result = await report;
    assert.equal(result.outcome, 'rejected');
    assert.deepEqual(arrivals, ['/a/pointer']);
    assert.deepEqual(result.targets.map(target => target.requests), [1, 0]);
    assert.deepEqual(result.targets.map(target => target.pointer.code), [code, code]);
    assert.deepEqual(result.targets.map(target => target.routes[0].code), [code, code]);
    late.resolve(new Response(new ReadableStream({ cancel: () => discarded.resolve() })));
    await discarded.promise;
  }

  await t.test('a completed late cancellation returns the slot to a healthy target', async t => {
    const manifestUrl = new URL(manifestPath, origin);
    const readArtifact = async url => new Response(url.href === manifestUrl.href
      ? blobs.get('manifest.json') : sharedBlobs.get(url.pathname.slice(1)));
    const revision = await openHttpCatalogRevision(manifestUrl, { contract: fixture.contract, fetch: readArtifact });
    const namespaces = ['section-0'];
    const catalogSource = await revision.openScope(namespaces);
    const { boot } = await prepareRequestBoot({ revision, catalogSource, locale: 'fr',
      catalogNamespacesForRoute: () => namespaces });

    const firstDeadline = new AbortController();
    const timeoutMs = 12_345;
    const timeout = AbortSignal.timeout;
    let firstTargetStarted = false;
    t.mock.method(AbortSignal, 'timeout', milliseconds => {
      if (milliseconds !== timeoutMs || firstTargetStarted) return timeout(milliseconds);
      firstTargetStarted = true;
      return firstDeadline.signal;
    });

    const late = Promise.withResolvers();
    const started = Promise.withResolvers();
    const cancelling = Promise.withResolvers();
    const cancellation = Promise.withResolvers();
    const shutdown = new AbortController();
    t.after(() => { cancellation.resolve(); shutdown.abort(); });
    const arrivals = [];
    const report = verifyCatalogDeployment(receipt, endpoints, {
      concurrency: 2, requestConcurrency: 1, timeoutMs, signal: shutdown.signal,
      fetch: async input => {
        const url = new URL(input);
        arrivals.push(url.pathname);
        if (url.pathname === '/a/pointer') {
          started.resolve();
          return late.promise;
        }
        if (url.pathname === '/b/pointer') return Response.json({ manifest: manifestUrl.href });
        if (url.pathname === '/b/boot') return Response.json({ manifestUrl: manifestUrl.href, boot });
        return readArtifact(url);
      },
    });
    await started.promise;
    firstDeadline.abort(new DOMException('Target deadline expired', 'TimeoutError'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(arrivals, ['/a/pointer']);

    late.resolve(new Response(new ReadableStream({ cancel() {
      cancelling.resolve();
      return cancellation.promise;
    } })));
    await cancelling.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(arrivals, ['/a/pointer'], 'The queued target must wait for the response cleanup to finish.');

    cancellation.resolve();
    const [expired, healthy] = (await report).targets;
    assert.equal(expired.pointer.code, 'TIMEOUT');
    assert.equal(expired.routes[0].code, 'TIMEOUT');
    assert.equal(expired.requests, 1);
    assert.equal(healthy.outcome, 'verified');
    assert.equal(healthy.pointer.outcome, 'verified');
    assert.equal(healthy.routes[0].outcome, 'verified');
    assert.equal(arrivals[1], '/b/pointer');
  });
});

test('deployment audit verifies overlapping v3 route scopes over HTTP', async t => {
  const fixture = createActivationFixture('v3', { namespaces: 9, messagesPerCatalog: 4 });
  const { manifestPath, blobs, sharedBlobs } = fixture.release();
  const contractId = getCatalogRevisionContractId(fixture.contract);
  const routes = new Map();
  const trace = [];
  let corrupt, blockFirst;
  const origin = await listenOnLoopback(t, async (request, response) => {
    const file = request.url.slice(1);
    trace.push(file);
    if (file === 'current.json') return response.end(JSON.stringify({ manifest: manifestPath }));
    if (routes.has(file)) {
      if (file === 'route-3' && blockFirst) await blockFirst.release.promise;
      if (file === 'route-6') blockFirst?.refilled.resolve();
      return response.end(JSON.stringify(routes.get(file)));
    }
    const asset = file === manifestPath ? blobs.get('manifest.json') : sharedBlobs.get(file);
    response.writeHead(asset === undefined ? 404 : 200).end(file === corrupt ? '{}' : asset);
  });
  const url = file => new URL(file, origin).href;
  const manifestUrl = url(manifestPath);
  const revision = await openHttpCatalogRevision(manifestUrl, { contractId });
  const endpoints = { format: 'saylo-catalog-deployment-targets/v1', targets: [
    { id: 'app', pointerUrl: url('current.json'), contractId, routes: [] },
  ] };
  for (let index = 3; index < 9; index++) {
    const file = 'route-' + index;
    const namespaces = ['section-0', 'section-1', 'section-2', 'section-' + index];
    const catalogSource = await revision.openScope(namespaces);
    const result = await prepareRequestBoot({ revision, catalogSource, locale: 'fr', catalogNamespacesForRoute: () => namespaces });
    routes.set(file, { manifestUrl, boot: result.boot });
    endpoints.targets[0].routes.push({ url: url(file), locale: 'fr', namespaces });
  }
  const receipt = {
    format: 'saylo-catalog-promotion-receipt/v1',
    plan: { format: 'saylo-catalog-promotion/v1', contract: contractId, store: 'fixture',
      expected: { manifest: null, revision: null }, manifest: manifestPath },
    current: { manifest: manifestPath, revision: 'published' },
  };
  trace.length = 0;
  const report = await verifyCatalogDeployment(receipt, endpoints);
  assert.equal(report.outcome, 'verified');
  const [target] = report.targets;
  const artifacts = trace.filter(file => file === manifestPath || file.startsWith('blobs/'));
  assert.equal(target.requests, trace.length);
  assert.deepEqual(trace.filter(file => routes.has(file)), [...routes.keys()]);
  assert.equal(artifacts.length, 28, 'Each of the nine namespace indexes and eighteen catalog pairs is read once, plus the root.');
  assert.equal(new Set(artifacts).size, artifacts.length);
  t.diagnostic(JSON.stringify({ requests: target.requests, artifactRequests: artifacts.length,
    receivedBytes: target.receivedBytes, durationMs: target.durationMs }));

  trace.length = 0;
  const blocked = { release: Promise.withResolvers(), refilled: Promise.withResolvers() };
  blockFirst = blocked;
  const check = verifyCatalogDeployment(receipt, endpoints, { routeConcurrency: 3, requestConcurrency: 2, timeoutMs: 8_000 });
  try {
    assert.equal(await Promise.race([blocked.refilled.promise.then(() => true), check.then(() => false)]), true,
      'Another worker must continue while the first route is held.');
    assert.ok(trace.includes('route-3'));
  } finally {
    blocked.release.resolve();
    blockFirst = undefined;
  }
  const parallel = await check;
  assert.equal(parallel.outcome, 'verified');
  assert.deepEqual(parallel.targets[0].routes, target.routes);
  assert.equal(parallel.targets[0].requests, target.requests);
  assert.equal(parallel.targets[0].receivedBytes, target.receivedBytes);
  assert.deepEqual(trace.filter(file => file === manifestPath || file.startsWith('blobs/')).sort(), [...artifacts].sort());

  const [requestLimited] = (await verifyCatalogDeployment(receipt, endpoints, {
    routeConcurrency: 3, requestConcurrency: 2, maxRequests: target.requests - 1,
  })).targets;
  assert.equal(requestLimited.requests, target.requests - 1);
  assert.deepEqual(requestLimited.routes.map(route => route.url), endpoints.targets[0].routes.map(route => route.url));
  assert.ok(requestLimited.routes.some(route => route.code === 'CATALOG_REQUEST_LIMIT'));
  const [byteLimited] = (await verifyCatalogDeployment(receipt, endpoints, {
    routeConcurrency: 3, requestConcurrency: 2, maxTotalBytes: target.receivedBytes - 1,
  })).targets;
  assert.ok(byteLimited.routes.some(route => route.code === 'CATALOG_ACTIVATION_LIMIT'));

  corrupt = artifacts.find(file => file.startsWith('blobs/'));
  assert.ok(corrupt);
  const next = await verifyCatalogDeployment(receipt, endpoints);
  assert.equal(next.outcome, 'rejected', 'A second audit must fetch its own artifacts.');
  assert.equal(next.targets[0].routes[0].code, 'CATALOG_INTEGRITY');

  const { createCatalogAuditCache } = await import('../dist/catalog-audit-cache.js');
  const { verifyCatalogDeploymentWithLimit } = await import('../dist/catalog-deployment-audit.js');
  const cache = createCatalogAuditCache();
  const audit = options => verifyCatalogDeploymentWithLimit(receipt, endpoints, options, undefined, cache);
  assert.equal((await audit({})).outcome, 'rejected');
  corrupt = undefined;
  trace.length = 0;
  assert.equal((await audit({})).outcome, 'verified');
  assert.ok(trace.includes(artifacts.find(file => file.startsWith('blobs/'))), 'failed integrity must not populate the cache');
  assert.ok(cache.stats.cacheHits > 0);
  const short = await audit({ maxRequests: target.requests - 1 });
  assert.ok(short.targets[0].routes.some(route => route.code === 'CATALOG_REQUEST_LIMIT'));
  const small = await audit({ maxTotalBytes: target.receivedBytes - 1 });
  assert.ok(small.targets[0].routes.some(route => route.code === 'CATALOG_ACTIVATION_LIMIT'));
});

test('parallel revision audit readers share current artifacts, isolate a caller abort and retry failed work', async () => {
  const fixture = createActivationFixture('v3', { namespaces: 1, messagesPerCatalog: 1 });
  const { manifestPath, releaseId, blobs, sharedBlobs } = fixture.release();
  const audit = new AbortController(), local = new AbortController();
  const index = Promise.withResolvers(), pair = Promise.withResolvers(), pairStarted = Promise.withResolvers();
  const reads = [];
  const revision = await openRevisionPayload(JSON.parse(blobs.get('manifest.json')), new URL(manifestPath, origin), releaseId,
    async (url, digest, signal) => {
      assert.equal(signal, audit.signal);
      const file = url.pathname.slice(1);
      reads.push(file);
      if (reads.length === 1) await index.promise;
      if (reads.length === 2) {
        pairStarted.resolve();
        await pair.promise;
      }
      const contents = sharedBlobs.get(file);
      assert.equal(hash(contents), digest);
      return { payload: JSON.parse(contents), byteLength: Buffer.byteLength(contents) };
    }, { cacheAuditArtifacts: true, auditReadSignal: audit.signal, timeoutMs: 5000 });

  const abandoned = assert.rejects(revision.openScope(['section-0'], local.signal), { name: 'AbortError' });
  const continuing = revision.openScope(['section-0'], audit.signal);
  local.abort();
  await abandoned;
  assert.equal(reads.length, 1);
  index.resolve();

  const scopes = await Promise.all([continuing, revision.openScope(['section-0'], audit.signal)]);
  const results = Promise.allSettled(scopes.map(scope => scope.loadCatalog('fr', 'section-0', audit.signal)));
  await pairStarted.promise;
  pair.reject(new Error('catalog temporarily unavailable'));
  assert.deepEqual((await results).map(item => item.status), ['rejected', 'rejected']);
  assert.equal(reads.length, 2, 'Both callers must share the failing physical read.');
  assert.equal((await scopes[0].loadCatalog('fr', 'section-0', audit.signal)).status, 'present');
  assert.equal(reads.length, 3);
  assert.equal(reads[1], reads[2]);
});

test('v3 audit scope reuse evicts the oldest verified indexes and catalogs at its entry limits', async () => {
  const fixture = createActivationFixture('v3', { namespaces: 33, messagesPerCatalog: 1 });
  const { manifestPath, releaseId, blobs, sharedBlobs } = fixture.release();
  const reads = [];
  const revision = await openRevisionPayload(JSON.parse(blobs.get('manifest.json')), new URL(manifestPath, origin), releaseId,
    async (url, digest) => {
      const file = url.pathname.slice(1);
      reads.push(file);
      const text = sharedBlobs.get(file);
      assert.equal(hash(text), digest);
      return { payload: JSON.parse(text), byteLength: Buffer.byteLength(text) };
    }, { cacheAuditArtifacts: true, timeoutMs: 5000 });

  async function readScope(index) {
    const namespace = 'section-' + index;
    const scope = await revision.openScope([namespace]);
    for (const locale of ['en', 'fr']) {
      const catalog = await scope.loadCatalog(locale, namespace);
      assert.equal(catalog.catalog.messages.key0.source, `${locale} ${namespace} 0 • Original for {name}`);
    }
  }
  for (let index = 0; index < 33; index++) await readScope(index);
  assert.equal(reads.length, 99);
  const oldest = reads.slice(0, 3);
  await readScope(32);
  assert.equal(reads.length, 99);
  await readScope(0);
  assert.deepEqual(reads.slice(99), oldest);
});

test('deployment CLI verifies existing boot formats and bounds failed HTTP observations', async t => {
  const f = await fixture(t);
  const root = path.join(f.root, 'publish');
  const original = await f.publish();
  const shared = await f.publish({ releaseFormat: 'v2' });
  const store = await createFileCatalogPromotionStore(root);
  const options = { store, contract: f.contract };
  const first = await applyCatalogPromotion(options, await planCatalogPromotion(options, original.manifestPath));
  const receipt = await applyCatalogPromotion(options, await planCatalogPromotion(options, shared.manifestPath));
  let selected = first.current.manifest;
  let currentBoot, redirected = false, stall = false, requestCount = 0;
  const responseStatuses = new Map();
  const origin = await listenOnLoopback(t, async (request, response) => {
    requestCount++;
    if (request.url === '/redirect-destination') throw new Error('Verifier followed a redirect.');
    const status = responseStatuses.get(request.url);
    if (status) return response.writeHead(status).end();
    if (request.url === '/current.json') return response.end(JSON.stringify({ manifest: selected }));
    if (request.url === '/home' || request.url === '/about') {
      if (redirected) return response.writeHead(302, { location: '/redirect-destination' }).end();
      if (stall) { response.writeHead(200).write('{'); return; }
      return response.end(JSON.stringify(currentBoot));
    }
    const asset = await store.readArtifact(request.url.slice(1));
    response.writeHead(asset ? 200 : 404).end(asset);
  });
  const url = rel => new URL(rel, origin).href;
  const target = { id: 'app', pointerUrl: url('current.json'),
    routes: [{ url: url('home'), locale: 'en', namespaces: ['demo', 'help'] }] };
  const endpoints = { format: 'saylo-catalog-deployment-targets/v1', targets: [target] };
  async function setBoot(compact) {
    const manifestUrl = url(selected);
    const { catalogSource } = await openHttpCatalogRelease(manifestUrl);
    const prepared = await prepareRequestBoot({ catalogSource, locale: 'en', catalogNamespacesForRoute: () => target.routes[0].namespaces });
    currentBoot = { manifestUrl, boot: compact ? serializeBootSnapshot(decodeBootSnapshot(prepared.boot), { compact }) : prepared.boot };
  }
  await setBoot(false);
  assert.equal((await verifyCatalogDeployment(first, endpoints)).outcome, 'verified');
  const multiple = { ...target, routes: [...target.routes, { ...target.routes[0], url: url('about') }] };
  assert.equal((await verifyCatalogDeployment(first, { ...endpoints, targets: [multiple] }, { routeConcurrency: 2 })).outcome, 'verified');
  selected = shared.manifestPath;
  await setBoot(true);
  const files = ['receipt.json', 'endpoints.json'];
  await Promise.all(files.map((file, index) => writeFile(path.join(f.root, file), JSON.stringify(index === 0 ? receipt : endpoints))));
  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const invoke = (...options) => promisify(execFile)(process.execPath, [cli, 'verify-deployment',
    '--receipt', files[0], '--endpoints', files[1], ...options], { cwd: f.root, windowsHide: true, timeout: 10_000 });
  const { stdout } = await invoke();
  const verified = JSON.parse(stdout);
  assert.equal(verified.outcome, 'verified');
  await writeFile(path.join(f.root, files[1]), JSON.stringify({ ...endpoints, targets: [multiple] }));
  const parallel = JSON.parse((await invoke('--verification-route-concurrency', '2', '--verification-request-concurrency', '1')).stdout);
  assert.equal(parallel.outcome, 'verified');
  assert.deepEqual(parallel.targets[0].routes.map(route => route.url), multiple.routes.map(route => route.url));
  await writeFile(path.join(f.root, files[1]), JSON.stringify(endpoints));
  const { requests, receivedBytes } = verified.targets[0];
  assert.equal((await verifyCatalogDeployment(receipt, endpoints, { maxTotalBytes: receivedBytes })).outcome, 'verified');
  await assert.rejects(invoke('--verification-max-requests', String(requests - 1)), failure => {
    const [result] = JSON.parse(failure.stdout).targets;
    assert.equal(result.requests, requests - 1);
    return failure.code === 1 && result.routes[0].code === 'CATALOG_REQUEST_LIMIT';
  });
  const [limited] = (await verifyCatalogDeployment(receipt, endpoints, { maxTotalBytes: receivedBytes - 1 })).targets;
  assert.equal(limited.routes[0].code, 'CATALOG_ACTIVATION_LIMIT');
  const [oversized] = (await verifyCatalogDeployment(receipt, endpoints, { maxArtifactBytes: 1 })).targets;
  assert.equal(oversized.pointer.code, 'CATALOG_ARTIFACT_LIMIT');
  assert.equal(oversized.requests, 1);
  const beforeInvalid = requestCount;
  await assert.rejects(invoke('--verification-route-concurrency', '33'), /--verification-route-concurrency/);
  await assert.rejects(verifyCatalogDeployment(receipt, endpoints, { routeConcurrency: 1.5 }), /routeConcurrency/);
  await assert.rejects(invoke('--verification-request-concurrency', '0'), /--verification-request-concurrency/);
  await assert.rejects(verifyCatalogDeployment(receipt, endpoints, { requestConcurrency: 2 ** 53 }), /requestConcurrency/);
  await assert.rejects(verifyCatalogDeployment(receipt, { ...endpoints, targets: [target, target] }), /unique id/);
  await assert.rejects(invoke('--store', root), /requires --receipt and --endpoints/);
  assert.equal(requestCount, beforeInvalid, 'Invalid input is rejected before fetching endpoints.');
  const [wrongLocale] = (await verifyCatalogDeployment(receipt, { ...endpoints,
    targets: [{ ...target, routes: [{ ...target.routes[0], locale: 'ko' }] }] })).targets;
  assert.equal(wrongLocale.routes[0].code, 'CATALOG_BOOT_SCOPE');
  const correctBoot = currentBoot;
  currentBoot = { ...correctBoot, manifestUrl: null };
  const [fallback] = (await verifyCatalogDeployment(receipt, endpoints)).targets;
  assert.equal(fallback.routes[0].code, 'CATALOG_BOOT_RELEASE');
  assert.equal(fallback.routes[0].observed.releaseId, null);
  currentBoot = correctBoot;
  redirected = true;
  const beforeRedirect = requestCount;
  assert.equal((await verifyCatalogDeployment(receipt, endpoints)).targets[0].routes[0].code, 'CATALOG_HTTP');
  assert.equal(requestCount - beforeRedirect, 3, 'Reads the pointer, root and route without following the redirect.');
  redirected = false;
  stall = true;
  assert.equal((await verifyCatalogDeployment(receipt, endpoints, { timeoutMs: 250 })).targets[0].routes[0].code, 'TIMEOUT');
  const [timedOut] = (await verifyCatalogDeployment(receipt, { ...endpoints, targets: [multiple] }, {
    timeoutMs: 500, routeConcurrency: 2, requestConcurrency: 1,
  })).targets;
  assert.deepEqual(timedOut.routes.map(route => route.code), ['TIMEOUT', 'TIMEOUT']);
  assert.equal(timedOut.requests, 3, 'Only the pointer, root and first route dispatched a GET.');
  stall = false;
  responseStatuses.set('/current.json', 503);
  responseStatuses.set('/home', 403);
  await assert.rejects(invoke(), failure => {
    const [result] = JSON.parse(failure.stdout).targets;
    assert.equal(failure.code, 1);
    assert.deepEqual(result.pointer, { outcome: 'unavailable', code: 'CATALOG_HTTP_STATUS', httpStatus: 503 });
    assert.equal(result.routes[0].code, 'CATALOG_HTTP_STATUS');
    assert.equal(result.routes[0].httpStatus, 403);
    return true;
  });
  responseStatuses.clear();
  responseStatuses.set('/' + shared.manifestPath, 404);
  const [missingManifest] = (await verifyCatalogDeployment(receipt, endpoints)).targets;
  assert.equal(missingManifest.pointer.code, 'CATALOG_HTTP_STATUS');
  assert.equal(missingManifest.pointer.httpStatus, 404);
  assert.equal(missingManifest.pointer.observed.releaseId, shared.releaseId);
  assert.deepEqual(await store.readPointer(), receipt.current);
});

test('v3 contract transitions expand, drain and roll back with current traffic and retained browser roots', async t => {
  const f = await rolloutFixture(t);
  const directory = path.join(f.root, 'publish');
  const single = profile => writeCatalogRelease({ root: f.root, outDir: 'publish', ...profile, releaseFormat: 'v3' });
  const original = await single(f.profiles[0]);
  const bridge = await f.publish();
  await f.saveNext('en', 'demo', { heading: 'Later {person}' });
  const replacement = await single(f.profiles[1]);
  const store = await createFileCatalogPromotionStore(directory);
  const initialOptions = { store, contract: f.contract };
  const initial = await applyCatalogPromotion(initialOptions, await planCatalogPromotion(initialOptions, original.manifestPath));
  const [oldId, newId] = f.profiles.map(profile => getCatalogRevisionContractId(profile.contract));
  const retainUntil = new Date(Date.now() + 86_400_000).toISOString();
  const expandOptions = { store, profiles: f.profiles, liveContractIds: [oldId] };
  const expandIntent = { phase: 'expand', manifest: bridge.manifestPath, retainUntil,
    currentContractIds: [oldId], targetContractIds: [newId, oldId] };
  await assert.rejects(planCatalogTransition(expandOptions,
    { ...expandIntent, manifest: replacement.manifestPath, targetContractIds: [newId] }), /expand or narrow/);
  const expand = await planCatalogTransition(expandOptions, expandIntent);
  await assert.rejects(applyCatalogTransition({ ...expandOptions, liveContractIds: [newId] }, expand), /confirmations changed/);
  assert.deepEqual(await store.readPointer(), initial.current);

  const origin = await listenOnLoopback(t, async (request, response) => {
    const asset = await store.readArtifact(request.url.slice(1));
    response.writeHead(asset ? 200 : 404).end(asset);
  });
  const originalRelease = await openHttpCatalogRevision(new URL(original.manifestPath, origin), { contract: f.contract });
  const ssr = await createRevisionI18n({ revision: originalRelease, locale: 'en', initialNamespaces: ['demo'] });
  const boot = ssr.getRevisionBootSnapshot();
  const pinned = hydrateRevisionI18n(connectHttpCatalogRevision(new URL(original.manifestPath, origin), boot), boot);
  t.after(() => { pinned.dispose(); ssr.dispose(); });
  const expanded = await applyCatalogTransition(expandOptions, expand);
  const liveNext = { ...expandOptions, liveContractIds: [newId] };
  await assert.rejects(planCatalogTransitionRollback(liveNext, expanded, retainUntil), /live app contract/);
  await assert.rejects(planCatalogTransitionRollback(expandOptions, expanded, retainUntil), /confirm every removed/);
  const drainIntent = { phase: 'drain', manifest: replacement.manifestPath, retainUntil,
    currentContractIds: [oldId, newId], targetContractIds: [newId] };
  await assert.rejects(planCatalogTransition(liveNext, drainIntent), /confirm every removed/);
  const draining = { ...liveNext, confirmedDrainedContractIds: [oldId] };
  const drain = await planCatalogTransition(draining, drainIntent);
  const inventory = await readCatalogReleaseInventory(store, replacement.manifestPath, { against: bridge.manifestPath });
  const missing = inventory.artifacts.find(item => item.kind === 'catalog' && item.disposition === 'upload').path;
  const saved = await store.readArtifact(missing);
  await rm(path.join(directory, missing));
  await assert.rejects(applyCatalogTransition(draining, drain), { code: 'CATALOG_HTTP_STATUS' });
  assert.deepEqual(await store.readPointer(), expanded.current);
  await writeFile(path.join(directory, missing), saved);
  const drained = await applyCatalogTransition(draining, drain);
  assert.equal(drained.current.manifest, replacement.manifestPath);
  await pinned.setNamespaces(['help']);
  assert.equal(pinned.t('help:label'), 'A fallback');

  const listing = await collectFileCatalogStorageListing(directory);
  const retained = { listing, minimumAgeMs: 0, retainedTransitionReceipts: [expanded, drained] };
  const retention = await planCatalogRetention(store, retained);
  assert.deepEqual(retention.issues, []);
  assert.deepEqual(retention.protectedManifests.map(root => root.manifest),
    [original.manifestPath, bridge.manifestPath, replacement.manifestPath].sort());
  const expired = await planCatalogRetention(store, { ...retained,
    retainedTransitionReceipts: [expanded, drained].map(receipt => ({ ...receipt,
      plan: { ...receipt.plan, retainUntil: new Date(Date.parse(listing.asOf) - 1).toISOString() } })) });
  assert.deepEqual(expired.protectedManifests.map(root => root.manifest), [replacement.manifestPath]);

  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const write = (name, value) => writeFile(path.join(f.root, name), JSON.stringify(value));
  await Promise.all(f.profiles.map(({ contract }, i) => write('contract-' + i + '.json', contract)));
  await write('profiles.json', { format: 'saylo-catalog-rollout-profiles/v1',
    profiles: f.profiles.map((_, i) => ({ contract: 'contract-' + i + '.json' })) });
  await write('drained.json', drained);
  await write('traffic.json', { format: 'saylo-catalog-transition-input/v1', liveContractIds: [newId], retainUntil });
  const run = async (command, ...args) => JSON.parse((await promisify(execFile)(process.execPath,
    [cli, command, '--store', directory, '--profiles', 'profiles.json', '--transition', 'traffic.json', ...args], { cwd: f.root })).stdout);
  const rollback = await run('transition-rollback', '--receipt', 'drained.json');
  assert.deepEqual(rollback, await planCatalogTransitionRollback(liveNext, drained, retainUntil));
  await write('rollback.json', rollback);
  const rolledBack = await run('transition-apply', '--plan', 'rollback.json');
  assert.equal(rolledBack.current.manifest, bridge.manifestPath);
  await assert.rejects(applyCatalogTransition(liveNext, rollback), { code: 'CATALOG_POINTER_CHANGED' });
});

test('one rollout serves two independent SSR apps, rejects partial uploads and rolls back while browsers stay pinned', async t => {
  const f = await rolloutFixture(t);
  const a = await f.publish();
  assert.deepEqual(await f.publish([...f.profiles].reverse()), a, 'Profile order does not change the root.');
  await assert.rejects(f.publish([f.profiles[0], f.profiles[0]]), /Duplicate app contract/);
  const directory = path.join(f.root, 'publish');
  const files = await createFileCatalogPromotionStore(directory);
  const reads = [];
  let swaps = 0;
  const store = { ...files, readArtifact(file, signal) { reads.push(file); return files.readArtifact(file, signal); },
    compareAndSwap(...args) { swaps++; return files.compareAndSwap(...args); } };
  const options = { store, profiles: f.profiles };
  const inventory = await readCatalogReleaseInventory(files, a.manifestPath);
  assert.equal(inventory.artifacts.filter(row => row.kind === 'index').length, 3, 'The common namespace index is stored once.');
  assert.equal(inventory.artifacts.filter(row => row.kind === 'catalog').length, 5);
  await assert.rejects(planCatalogPromotion({ store, contract: f.contract }, a.manifestPath), /Use coordinated promotion/);
  const oldOnly = await writeCatalogRelease({ root: f.root, outDir: 'publish', ...f.profiles[0], releaseFormat: 'v3' });
  await assert.rejects(planCatalogRollout(options, oldOnly.manifestPath), /exactly the app contracts/);
  await assert.rejects(planCatalogRollout({ store, profiles: [f.profiles[0], f.profiles[0]] }, a.manifestPath), /duplicate app contracts/);
  reads.length = 0;
  const reports = [];
  const observed = { ...options, onVerification: report => reports.push(report) };
  const aPlan = await planCatalogRollout(observed, a.manifestPath);
  assert.deepEqual(aPlan.contractIds, a.contractIds);
  const addresses = inventory.artifacts.map(item => item.path).sort();
  assert.deepEqual([...reads].sort(), addresses, 'Plan reads each addressed object once.');
  const physicalBytes = (await Promise.all(addresses.map(file => files.readArtifact(file))))
    .reduce((sum, bytes) => sum + bytes.byteLength, 0);
  assert.deepEqual(await planCatalogRollout({ ...observed, verificationReadLimits: { maxTotalBytes: physicalBytes } }, a.manifestPath),
    aPlan, 'Streaming reads count each stored object once, including addresses shared between contracts.');
  assert.equal(swaps, 0);
  const root = JSON.parse(await files.readArtifact(a.manifestPath));
  const [sharedId, secondId] = root.profiles.map(profile => profile.namespaces.find(entry => entry.namespace === 'help').sha256);
  assert.equal(sharedId, secondId);
  const shared = 'blobs/' + sharedId + '.json';
  const savedIndex = await files.readArtifact(shared);
  await rm(path.join(directory, shared));
  await assert.rejects(applyCatalogRollout(observed, aPlan), { code: 'CATALOG_HTTP_STATUS' });
  assert.equal(swaps, 0);
  assert.equal(reports.at(-1).profiles.at(-1).failure.artifact, shared);
  await writeFile(path.join(directory, shared), savedIndex);
  reads.length = 0;
  const aReceipt = await applyCatalogRollout(observed, aPlan);
  assert.deepEqual([...reads].sort(), addresses, 'Apply independently reads each addressed object once.');
  const report = reports.at(-1);
  assert.equal(report.outcome, 'verified');
  assert.equal(report.root.storeReads, 1);
  assert.equal(report.profiles.reduce((total, profile) => total + profile.reusedReads, 0), 2);
  assert.equal(report.profiles.reduce((total, profile) => total + profile.storeReads, 0), addresses.length - 1);
  assert.equal(swaps, 1);

  const cdn = await listenOnLoopback(t, async (request, response) => {
    if (request.url === '/current.json') {
      response.end(JSON.stringify({ manifest: (await files.readPointer()).manifest }));
      return;
    }
    const asset = await files.readArtifact(request.url.slice(1));
    response.writeHead(asset ? 200 : 404).end(asset);
  });
  const oldApp = { contract: f.contract, key: 'demo:headline', arg: { name: 'Ana' } };
  const nextApp = { contract: f.next, key: 'demo:heading', arg: { person: 'Ben' } };
  function appServer({ contract, key, arg }) {
    const manager = createHttpCatalogPointer(contract, new URL('current.json', cdn), { incrementalVerification: {} });
    return listenOnLoopback(t, async (_request, response) => {
      const release = await manager.select();
      const request = await createRevisionI18n({ revision: release.catalogRevision, locale: 'en', initialNamespaces: ['demo'] });
      try {
        response.end(JSON.stringify({ url: release.manifestUrl, label: request.t(key, arg),
          boot: serializeRevisionBootSnapshot(request.getRevisionBootSnapshot()) }));
      } finally { request.dispose(); }
    });
  }
  const apps = await Promise.all([appServer(oldApp), appServer(nextApp)]);
  const render = async () => Promise.all(apps.map(async url => {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    return response.json();
  }));
  const viewsA = await render();
  assert.deepEqual(viewsA.map(view => view.label), ['A English Ana', 'Next English A Ben']);
  assert.equal(viewsA[0].url, viewsA[1].url);
  assert.notEqual(decodeRevisionBootSnapshot(viewsA[0].boot).contractId, decodeRevisionBootSnapshot(viewsA[1].boot).contractId);
  const clients = viewsA.map(({ url, boot: encoded }) => {
    const boot = decodeRevisionBootSnapshot(encoded);
    const instance = hydrateRevisionI18n(connectHttpCatalogRevision(url, boot), boot);
    t.after(() => instance.dispose());
    return instance;
  });

  await f.save('en', 'demo', { headline: 'B English {name}' });
  await f.save('ko', 'help', { label: 'B fallback' });
  await f.saveNext('en', 'demo', { heading: 'Next English B {person}' });
  await f.saveNext('ko', 'help', { label: 'B fallback' });
  const b = await f.publish();
  const bRoot = JSON.parse(await files.readArtifact(b.manifestPath));
  const nextId = decodeRevisionBootSnapshot(viewsA[1].boot).contractId;
  const ref = bRoot.profiles.find(profile => profile.contractId === nextId).namespaces.find(namespace => namespace.namespace === 'demo');
  const index = JSON.parse(await files.readArtifact('blobs/' + ref.sha256 + '.json'));
  const missing = 'blobs/' + index.assets.find(asset => asset.locale === 'en').sha256 + '.json';
  const bPlan = await planCatalogRollout({ ...options, profiles: [...f.profiles].reverse() }, b.manifestPath);
  const saved = await files.readArtifact(missing);
  await rm(path.join(directory, missing));
  await assert.rejects(applyCatalogRollout(options, bPlan), { code: 'CATALOG_HTTP_STATUS' });
  await assert.rejects(planCatalogRollout(options, b.manifestPath), { code: 'CATALOG_HTTP_STATUS' });
  assert.equal(swaps, 1);
  assert.deepEqual(await files.readPointer(), aReceipt.current);
  assert.deepEqual((await render()).map(view => view.label), ['A English Ana', 'Next English A Ben']);
  await writeFile(path.join(directory, missing), saved);

  const bReceipt = await applyCatalogRollout(options, bPlan);
  assert.equal(swaps, 2);
  await assert.rejects(applyCatalogRollout(options, bPlan), { code: 'CATALOG_POINTER_CHANGED' });
  const viewsB = await render();
  assert.deepEqual(viewsB.map(view => view.label), ['B English Ana', 'Next English B Ben']);
  assert.ok(viewsB.every(view => view.url === new URL(b.manifestPath, cdn).href));
  await Promise.all(clients.map(client => client.setNamespaces(['help'])));
  assert.deepEqual(clients.map(client => client.t('help:label')), ['A fallback', 'A fallback']);

  const listing = await collectFileCatalogStorageListing(directory);
  const retention = await planCatalogRetention(files, { listing, minimumAgeMs: 0, retainedManifests: [a.manifestPath] });
  assert.deepEqual(retention.issues, []);
  const candidates = [inventory, await readCatalogReleaseInventory(files, b.manifestPath)];
  for (const candidate of candidates) for (const { path: address } of candidate.artifacts)
    assert.equal(retention.objects.find(object => object.path === address).disposition, 'protected');
  const receiptRetention = { listing, minimumAgeMs: 0, retainedRolloutReceipts: [bReceipt, aReceipt] };
  const byReceipt = await planCatalogRetention(files, receiptRetention);
  assert.deepEqual(byReceipt.objects, retention.objects);
  assert.deepEqual(byReceipt.issues, []);
  assert.deepEqual(byReceipt.protectedManifests.find(entry => entry.manifest === a.manifestPath).reasons, ['explicit']);
  await assert.rejects(planCatalogRetention({ ...files, id: 'other-prefix' }, receiptRetention), /different catalog store/);
  await assert.rejects(planCatalogRetention(files, { ...receiptRetention,
    retainedRolloutReceipts: [{ ...bReceipt, current: aReceipt.current }] }), /does not match its applied root/);
  const abandoned = 'blobs/' + hash('abandoned') + '.json';
  const withAbandoned = { ...listing, objects: [...listing.objects,
    { path: abandoned, modifiedAt: listing.asOf }] };
  const complete = await planCatalogRetention(files, { ...receiptRetention, listing: withAbandoned });
  assert.equal(complete.objects.find(entry => entry.path === abandoned).disposition, 'unreferenced-candidate');
  const incomplete = await planCatalogRetention(files, { ...receiptRetention, listing: { ...listing,
    objects: withAbandoned.objects.filter(entry => entry.path !== a.manifestPath) } });
  assert.ok(incomplete.issues.some(issue => issue.code === 'protected-object-not-listed' && issue.path === a.manifestPath));
  assert.equal(incomplete.objects.find(entry => entry.path === abandoned).reason, 'incomplete-evidence');
  const rollback = await planCatalogRolloutRollback(options, bReceipt);
  await applyCatalogRollout(options, rollback);
  assert.equal(swaps, 3);
  assert.ok((await render()).every(view => view.url === new URL(a.manifestPath, cdn).href));
});

test('coordinated CLI plans and applies every profile policy with persistent IDs and an attributed ledger', async t => {
  const f = await rolloutFixture(t);
  await f.saveNext('en', 'help', { label: 'English help' });
  const save = (file, value) => writeFile(path.join(f.root, file), JSON.stringify(value));
  const projectId = hash('coordinated-storefront');
  const movedMessage = hash('storefront-headline');
  const helpMessage = hash('storefront-help');
  const oldKeys = [['demo:headline', movedMessage], ['help:label', helpMessage]];
  const nextKeys = [['demo:heading', movedMessage], ['help:label', helpMessage]];
  function registry(keys) {
    return { format: 'saylo-message-registry/v1', projectId, entries: keys.map(([key, messageId]) => ({ key, messageId })) };
  }
  await save('old-ids.json', registry([...oldKeys, ['demo:unused', hash('unused')]]));
  await save('next-ids.json', registry(nextKeys));
  const old = { ...f.contract, messageProject: { projectId, keys: oldKeys } };
  const next = { ...f.next, messageProject: { projectId, keys: nextKeys }, requireReviewedTranslations: true };
  await save('saylo.config.json', { baseLocale: 'ko', localesDir: 'next-locales', messageRegistry: 'next-ids.json', reviews: 'reviews.json' });
  const typegen = fileURLToPath(new URL('../../typegen/dist/catalog-cli.js', import.meta.url));
  const exec = promisify(execFile);
  const cli = (file, args) => exec(process.execPath, [file, ...args], { cwd: f.root, windowsHide: true, timeout: 30000 });
  await cli(typegen, ['export', '--out-file', 'review-work.json', '--json']);
  await cli(typegen, ['approve', '--file', 'review-work.json', '--reviewer', 'Coordinator', '--apply', '--json']);
  const reviewBytes = await readFile(path.join(f.root, 'reviews.json'));
  const review = JSON.parse(reviewBytes);
  assert.equal(review.entries.find(entry => entry.messageId === movedMessage).reviewer, 'Coordinator');

  const inputs = [{ ...f.profiles[0], contract: old, messageRegistry: 'old-ids.json' },
    { ...f.profiles[1], contract: next, messageRegistry: 'next-ids.json', reviews: 'reviews.json' }];
  const a = await f.publish(inputs);
  await save('old-contract.json', old);
  await save('next-contract.json', next);
  await mkdir(path.join(f.root, 'rollout'));
  const profiles = { format: 'saylo-catalog-rollout-profiles/v1', profiles: [
    { contract: '../old-contract.json', messageRegistry: '../old-ids.json' },
    { contract: '../next-contract.json', messageRegistry: '../next-ids.json', reviews: '../reviews.json' },
  ] };
  await save('rollout/profiles.json', profiles);
  const promotion = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const run = (command, ...args) => cli(promotion, [command, '--store', 'publish', '--profiles', 'rollout/profiles.json', ...args]);
  const store = await createFileCatalogPromotionStore(path.join(f.root, 'publish'));
  const verifiedA = await run('plan', '--manifest', a.manifestPath, '--verification-report', '--verification-max-total-bytes', '20000');
  const planA = JSON.parse(verifiedA.stdout);
  const report = JSON.parse(verifiedA.stderr);
  assert.equal(report.format, 'saylo-catalog-promotion-verification/v1');
  assert.equal(report.outcome, 'verified');
  assert.deepEqual(report.profiles.map(profile => profile.contractId).sort(), a.contractIds);
  assert.deepEqual(planA.contractIds, a.contractIds);
  await assert.rejects(run('plan', '--manifest', a.manifestPath, '--verification-report', '--verification-max-artifact-bytes', '0'), error => {
    assert.equal(error.stdout, '');
    const rejected = JSON.parse(error.stderr.split(/\r?\n/)[0]);
    assert.equal(rejected.outcome, 'rejected');
    assert.deepEqual(rejected.root.failure, { stage: 'root', code: 'CATALOG_ARTIFACT_LIMIT', artifact: a.manifestPath });
    return true;
  });
  await save('plan.json', planA);
  await save('reviews.json', { ...review, entries: review.entries.filter(entry => entry.messageId !== movedMessage) });
  await assert.rejects(run('apply', '--plan', 'plan.json'), { stderr: /Review|approval|approved/i });
  assert.equal((await store.readPointer()).manifest, null);
  await writeFile(path.join(f.root, 'reviews.json'), reviewBytes);

  const wrongRegistry = registry([['demo:heading', hash('incorrect-lineage')], nextKeys[1]]);
  await save('next-ids.json', wrongRegistry);
  await assert.rejects(run('apply', '--plan', 'plan.json'), { stderr: /Persistent message IDs/ });
  assert.equal((await store.readPointer()).manifest, null);
  await save('next-ids.json', registry(nextKeys));
  await assert.rejects(run('plan', '--manifest', a.manifestPath, '--contract', 'old-contract.json'), { stderr: /supplies all app contracts/ });
  const aReceipt = JSON.parse((await run('apply', '--plan', 'plan.json')).stdout);
  assert.equal(aReceipt.current.manifest, a.manifestPath);

  await f.save('en', 'demo', { headline: 'Revised English {name}' });
  const b = await f.publish(inputs);
  await save('plan.json', JSON.parse((await run('plan', '--manifest', b.manifestPath)).stdout));
  const bReceipt = JSON.parse((await run('apply', '--plan', 'plan.json')).stdout);
  assert.equal(bReceipt.current.manifest, b.manifestPath);
  await save('receipt.json', bReceipt);
  await save('listing.json', await collectFileCatalogStorageListing(path.join(f.root, 'publish')));
  const retention = JSON.parse((await cli(promotion, ['retention', '--store', 'publish', '--listing', 'listing.json',
    '--minimum-age-ms', '0', '--retain-rollout-receipt', 'receipt.json', '--retain-manifest', a.manifestPath,
    '--fail-on-incomplete'])).stdout);
  assert.deepEqual(retention.issues, []);
  assert.deepEqual(retention.protectedManifests.map(root => root.manifest), [a.manifestPath, b.manifestPath].sort());
  const rollback = JSON.parse((await run('rollback', '--receipt', 'receipt.json')).stdout);
  assert.equal(rollback.manifest, a.manifestPath);
  await save('plan.json', rollback);
  await run('apply', '--plan', 'plan.json');
  assert.equal((await store.readPointer()).manifest, a.manifestPath);
});

test('promotion rechecks persisted plans, rejects competing changes, and supports pinned rollback', async t => {
  const f = await fixture(t);
  const a = await f.publish();
  const root = path.join(f.root, 'publish');
  const pointer = path.join(root, 'current.json');
  const store = await createFileCatalogPromotionStore(root);
  const options = { store, contract: f.contract };
  const initial = await planCatalogPromotion(options, a.manifestPath);
  assert.deepEqual(initial.expected, { manifest: null, revision: null });
  await assert.rejects(readFile(pointer), { code: 'ENOENT' });
  assert.deepEqual((await readdir(root)).sort(), ['releases']);
  const first = await applyCatalogPromotion(options, initial);
  assert.deepEqual(JSON.parse(await readFile(pointer, 'utf8')), { manifest: a.manifestPath });
  await assert.rejects(planCatalogRollback(options, first), /no earlier manifest/);
  await assert.rejects(planCatalogPromotion(options, a.manifestPath + '\n'), /catalog path/);

  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.publish();
  const manifest = JSON.parse(await readFile(path.join(root, b.manifestPath), 'utf8'));
  const asset = path.join(root, path.dirname(b.manifestPath), manifest.assets[0].sha256 + '.json');
  const original = await readFile(asset);
  await rm(asset);
  await assert.rejects(planCatalogPromotion(options, b.manifestPath), { code: 'CATALOG_HTTP_STATUS' });
  await writeFile(asset, original);
  const plan = await planCatalogPromotion(options, b.manifestPath);
  await writeFile(asset, '{}');
  await assert.rejects(applyCatalogPromotion(options, plan), { code: 'CATALOG_INTEGRITY' });
  assert.deepEqual(await store.readPointer(), first.current);
  await writeFile(asset, original);
  await assert.rejects(applyCatalogPromotion({ ...options, contract: { ...f.contract, requireCompleteTranslations: true } }, plan), /different store or catalog contract/);
  await assert.rejects(planCatalogPromotion({ ...options, contract: { ...f.contract, requireCompleteTranslations: true } }, b.manifestPath), /Missing namespace/);
  await assert.rejects(planCatalogPromotion({ ...options, contract: { ...f.contract, requireReviewedTranslations: true } }, b.manifestPath), /requires a review ledger/);

  const peer = { ...options, store: await createFileCatalogPromotionStore(root) };
  const applied = await Promise.allSettled([applyCatalogPromotion(options, plan), applyCatalogPromotion(peer, plan)]);
  assert.equal(applied.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = applied.find(result => result.status === 'rejected').reason;
  assert.match(rejected.code, /^CATALOG_POINTER_(CHANGED|BUSY)$/);
  const receipt = applied.find(result => result.status === 'fulfilled').value;
  const fetch = async url => {
    const bytes = await store.readArtifact(url.pathname.slice(1));
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  };
  const deploy = createHttpCatalogDeployment(f.contract, { fetch });
  const bRelease = await deploy.activate(new URL((await store.readPointer()).manifest, origin));
  const pinned = await createServerI18n({ catalogSource: bRelease.catalogSource, locale: 'en', initialNamespaces: ['demo'] });
  t.after(() => pinned.dispose());
  const rollback = await planCatalogRollback(options, receipt);
  assert.equal((await store.readPointer()).manifest, b.manifestPath);
  assert.equal((await applyCatalogPromotion(options, rollback)).current.manifest, a.manifestPath);
  const aRelease = await deploy.activate(new URL((await store.readPointer()).manifest, origin));
  const fresh = await createServerI18n({ catalogSource: aRelease.catalogSource, locale: 'en', initialNamespaces: ['demo'] });
  t.after(() => fresh.dispose());
  assert.equal(fresh.t('demo:headline', { name: 'Ada' }), 'A English Ada');
  assert.equal(pinned.t('demo:headline', { name: 'Ada' }), 'B English Ada');
  await assert.rejects(applyCatalogPromotion(options, plan), { code: 'CATALOG_POINTER_CHANGED' });
  await assert.rejects(planCatalogRollback(options, receipt), { code: 'CATALOG_POINTER_CHANGED' });
  assert.deepEqual((await readdir(root)).sort(), ['current.json', 'releases']);
});

test('file promotion distinguishes a failed confirmation from a failed write or lock cleanup', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'saylo-pointer-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = await fs.realpath(directory);
  const store = await createFileCatalogPromotionStore(root);
  const pointer = path.join(root, 'current.json');
  const lock = path.join(root, '.saylo-promotion.lock');
  const a = 'releases/' + 'a'.repeat(64) + '/manifest.json';
  const b = 'releases/' + 'b'.repeat(64) + '/manifest.json';
  await writeFile(pointer, JSON.stringify({ manifest: a }));
  const initial = await store.readPointer();
  const ioError = Object.assign(new Error('pointer read failed'), { code: 'EIO' });
  const lockError = Object.assign(new Error('lock removal failed'), { code: 'EBUSY' });
  const { open, rmdir } = fs;
  let reads = 0, failReadAt = 3, failCleanup = false;
  const readMock = t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === pointer && ++reads === failReadAt) throw ioError;
    return open(file, ...args);
  });
  const cleanupMock = t.mock.method(fs, 'rmdir', async (...args) => {
    if (args[0] === lock && failCleanup) throw lockError;
    return rmdir(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.compareAndSwap(initial, b),
      error => error.code === 'CATALOG_POINTER_WRITE_UNKNOWN' && error.cause === ioError);
    const published = await store.readPointer();
    assert.equal(published.manifest, b);
    assert.deepEqual(await readdir(root), ['current.json']);

    reads = 0;
    failReadAt = 2;
    failCleanup = true;
    await assert.rejects(store.compareAndSwap(published, a), error => {
      assert.equal(error.code, 'CATALOG_POINTER_CLEANUP');
      assert.match(error.message, /pointer was not updated/i);
      assert.deepEqual(error.cause.errors, [ioError, lockError]);
      return true;
    });
    assert.deepEqual(await store.readPointer(), published);
    await rmdir(lock);

    await assert.rejects(store.compareAndSwap(published, a), error => {
      assert.equal(error.code, 'CATALOG_POINTER_CLEANUP');
      assert.match(error.message, /pointer was updated/i);
      assert.equal(error.cause, lockError);
      return true;
    });
    assert.equal((await store.readPointer()).manifest, a);
    await rmdir(lock);
  } finally {
    readMock.mock.restore();
    cleanupMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('catalog release CLI plans and restores a manually configured pointer', async t => {
  const f = await fixture(t);
  const a = await f.publish();
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.publish();
  const root = path.join(f.root, 'publish'), pointer = path.join(root, 'current.json');
  const planFile = path.join(f.root, 'plan.json'), receiptFile = path.join(f.root, 'receipt.json');
  const contract = path.join(f.root, 'contract.json');
  await writeFile(contract, JSON.stringify(f.contract));
  await writeFile(pointer, JSON.stringify({ manifest: a.manifestPath }));
  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const run = async (command, ...args) => (await promisify(execFile)(process.execPath,
    [cli, command, '--store', root, '--contract', contract, ...args])).stdout;
  for (const invalid of ['0', '33', '1.5', '1e1']) await assert.rejects(
    run('plan', '--manifest', b.manifestPath, '--verification-concurrency', invalid), { stderr: /integer between 1 and 32/ });
  await writeFile(planFile, await run('plan', '--manifest', b.manifestPath, '--verification-concurrency', '1'));
  assert.equal(JSON.parse(await readFile(pointer, 'utf8')).manifest, a.manifestPath);
  await writeFile(receiptFile, await run('apply', '--plan', planFile, '--verification-concurrency', '2'));
  assert.equal(JSON.parse(await readFile(pointer, 'utf8')).manifest, b.manifestPath);
  await writeFile(planFile, await run('rollback', '--receipt', receiptFile, '--verification-concurrency', '32'));
  assert.equal(JSON.parse(await readFile(pointer, 'utf8')).manifest, b.manifestPath);
  await run('apply', '--plan', planFile);
  assert.equal(JSON.parse(await readFile(pointer, 'utf8')).manifest, a.manifestPath);
});

test('pointer deadlines release a stalled refresh and discard a late response', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const watchdog = setTimeout(() => {}, 6000);
  t.after(() => clearTimeout(watchdog));
  const pointerUrl = new URL('current.json', origin);
  const late = Promise.withResolvers();
  const discarded = Promise.withResolvers();
  const errors = [];
  let held = false;
  let manifest = new URL(f.a).pathname.slice(1);
  const pointer = createHttpCatalogPointer(f.contract, pointerUrl, {
    pointerTimeoutMs: 100,
    onError: error => errors.push(error),
    fetch: async url => url.href === pointerUrl.href
      ? (held ? late.promise : Response.json({ manifest }))
      : new Response(f.blobs.get(url.href)),
  });
  const original = await pointer.select();
  assert.equal(original.manifestUrl, f.a);
  held = true;
  assert.equal(await pointer.refresh(), original);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].name, 'TimeoutError');

  await f.save('en', 'demo', { headline: 'B English {name}' });
  const nextUrl = await f.add(await f.publish());
  held = false;
  manifest = new URL(nextUrl).pathname.slice(1);
  const next = await pointer.refresh();
  assert.equal(next.manifestUrl, nextUrl);
  late.resolve(new Response(new ReadableStream({ cancel: () => discarded.resolve() })));
  await discarded.promise;
  assert.equal(pointer.readActive(), next);
});

test('manifest deadlines stop waiting for headers and cancel a stalled body without read limits', { timeout: 5_000 }, async t => {
  const watchdog = setTimeout(() => {}, 6000);
  t.after(() => clearTimeout(watchdog));
  const { manifestPath } = createActivationFixture('v1').release();
  const url = new URL(manifestPath, origin);
  const late = Promise.withResolvers();
  const lateDiscarded = Promise.withResolvers();
  await assert.rejects(openHttpCatalogRelease(url, { timeoutMs: 50, fetch: () => late.promise }), { code: 'TIMEOUT' });
  late.resolve(new Response(new ReadableStream({ cancel: () => lateDiscarded.resolve() })));
  await lateDiscarded.promise;

  const bodyDiscarded = Promise.withResolvers();
  const body = new ReadableStream({ cancel: reason => bodyDiscarded.resolve(reason) });
  await assert.rejects(openHttpCatalogRelease(url, { timeoutMs: 50, fetch: async () => new Response(body) }), { code: 'TIMEOUT' });
  assert.equal((await bodyDiscarded.promise).name, 'TimeoutError');
  assert.equal(body.locked, false);

  const customDiscarded = Promise.withResolvers();
  const custom = new Response(new ReadableStream({ cancel: () => customDiscarded.resolve() }));
  const bytes = Promise.withResolvers();
  custom.arrayBuffer = () => bytes.promise;
  await assert.rejects(openHttpCatalogRelease(url, { timeoutMs: 50, fetch: async () => custom }), { code: 'TIMEOUT' });
  await customDiscarded.promise;
  bytes.resolve(new ArrayBuffer(0));
});

test('HTTP sources pin boot and lazy reads, reject malformed assets, and switch or roll back atomically', async t => {
  const f = await fixture(t);
  const requests = [];
  let interrupted;
  const fetch = async (url, init) => {
    const address = url.href;
    requests.push(address);
    if (address === interrupted) await new Promise((_, reject) => {
      if (init.signal.aborted) reject(init.signal.reason);
      else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
    return f.blobs.has(address) ? new Response(f.blobs.get(address)) : new Response(null, { status: 404 });
  };
  const deployment = createHttpCatalogDeployment(f.contract, { fetch, timeoutMs: 750 });
  const a = await deployment.activate(f.a);
  const server = await createServerI18n({ catalogSource: a.catalogSource, locale: 'en', initialNamespaces: ['demo'] });
  t.after(() => server.dispose());
  assert.equal(server.t('demo:headline', { name: 'Ada' }), 'A English Ada');
  await f.save('en', 'demo', { headline: 'B English {name}' });
  await f.save('ko', 'help', { label: 'B fallback' });
  const bUrl = await f.add(await f.publish());
  const bDescriptor = JSON.parse(f.blobs.get(bUrl));
  const asset = bDescriptor.assets.find(item => item.key.locale === 'en');
  const bAsset = new URL(`${asset.sha256}.json`, bUrl).href;
  const contents = f.blobs.get(bAsset);
  f.blobs.delete(bAsset);
  await assert.rejects(deployment.activate(bUrl), { code: 'CATALOG_HTTP_STATUS' });
  assert.equal(deployment.readActive(), a);
  f.blobs.set(bAsset, '{}');
  await assert.rejects(deployment.activate(bUrl), { code: 'CATALOG_INTEGRITY' });
  f.blobs.set(bAsset, contents);

  const wire = { ...JSON.parse(contents), sessionId: a.catalogSource.readManifest().sessionId };
  const invalidBytes = JSON.stringify(wire);
  asset.sha256 = hash(invalidBytes);
  const invalidDescriptor = JSON.stringify(bDescriptor);
  const invalidUrl = new URL(`releases/${hash(invalidDescriptor)}/manifest.json`, origin).href;
  f.blobs.set(invalidUrl, invalidDescriptor);
  for (const item of JSON.parse(f.blobs.get(bUrl)).assets) {
    f.blobs.set(new URL(`${item.sha256}.json`, invalidUrl).href, f.blobs.get(new URL(`${item.sha256}.json`, bUrl).href));
  }
  f.blobs.set(new URL(`${asset.sha256}.json`, invalidUrl).href, invalidBytes);
  await assert.rejects(deployment.activate(invalidUrl), { code: 'CATALOG_RELEASE_PAIR' });
  assert.equal(deployment.readActive(), a);

  interrupted = bAsset;
  const keepAlive = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(keepAlive));
  await assert.rejects(deployment.activate(bUrl), { code: 'TIMEOUT' });
  const superseded = deployment.activate(bUrl);
  const supersededError = assert.rejects(superseded);
  assert.equal(await deployment.activate(f.a), a);
  await supersededError;
  interrupted = undefined;
  const b = await deployment.activate(bUrl);
  assert.equal(deployment.readActive(), b);
  assert.equal(server.t('demo:headline', { name: 'Ada' }), 'A English Ada');
  for (const compact of [false, true]) {
    const boot = decodeBootSnapshot(serializeBootSnapshot(server.getBootSnapshot(), { compact }));
    await assert.rejects(openHttpCatalogRelease(bUrl, { fetch, initialSnapshot: boot }), { code: 'CATALOG_BOOT_RELEASE' });
    const before = requests.length;
    const pinned = await openHttpCatalogRelease(f.a, { fetch, initialSnapshot: boot });
    assert.deepEqual(requests.slice(before), [f.a]);
    const client = createI18n({ catalogSource: pinned.catalogSource, initialSnapshot: boot });
    try {
      await client.setNamespaces(['demo', 'help']);
      assert.equal(client.t('help:label'), 'A fallback');
      assert.equal(requests.slice(before).every(url => url.startsWith(new URL('./', f.a).href)), true);
    } finally { client.dispose(); }
  }
  const restored = await deployment.activate(f.a);
  assert.equal(restored.manifestUrl, f.a);
  assert.equal(deployment.readActive(), restored);
});

test('preflight keeps the read budget full behind a slow pair and finishes the bases before translations', { timeout: 5000 }, async () => {
  const keys = Array.from({ length: 10 }, (_, i) => ({ locale: 'en', namespace: 'ns' + i }));
  const bases = keys.map(key => ({ ...key, locale: 'ko' }));
  const slow = Promise.withResolvers();
  const baseDone = new Set(), accepted = new Map();
  let active = 0, peak = 0;
  const source = {
    readManifest: () => ({ baseLocale: 'ko', catalogs: [...keys, ...bases].map(key => ({ key, status: 'present' })) }),
    async loadCatalog(locale, namespace) {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      if (locale === 'ko') baseDone.add(namespace);
      else {
        assert.equal(baseDone.size, bases.length);
        if (namespace === 'ns8') slow.resolve();
        if (namespace === 'ns0') await slow.promise;
      }
      active--;
      return { status: 'present', catalog: parseCatalog('{"label":"Value {name}"}', { locale, namespace }) };
    },
  };
  await verifyCatalogPairs(source, undefined, (catalog, index) => accepted.set(index, catalog));
  assert.equal(peak, 8);
  assert.equal(active, 0);
  assert.deepEqual([...keys, ...bases], Array.from({ length: accepted.size }, (_, index) => {
    const { locale, namespace } = accepted.get(index);
    return { locale, namespace };
  }));
});

test('namespace verification starts uncoupled translations while a base is held and uses one read budget', { timeout: 5000 }, async () => {
  const slow = Promise.withResolvers(), independent = Promise.withResolvers();
  const fastTargets = Array.from({ length: 12 }, (_, index) => ({ locale: `en-x-t${index}`, namespace: 'ready' }));
  const keys = [...fastTargets, { locale: 'en', namespace: 'slow' }, { locale: 'ko', namespace: 'slow' },
    { locale: 'ko', namespace: 'ready' }];
  const bases = new Set(), started = new Set(), accepted = new Map();
  let active = 0, peak = 0;
  const source = {
    readManifest: () => ({ baseLocale: 'ko', catalogs: keys.map(key => ({ key, status: 'present' })) }),
    async loadCatalog(locale, namespace) {
      peak = Math.max(peak, ++active);
      started.add(`${locale}/${namespace}`);
      await new Promise(setImmediate);
      if (locale === 'ko') {
        if (namespace === 'slow') await slow.promise;
        bases.add(namespace);
      } else {
        assert.ok(bases.has(namespace));
        if (namespace === 'ready') independent.resolve();
      }
      active--;
      return { status: 'present', catalog: parseCatalog('{"label":"Value {name}"}', { locale, namespace }) };
    },
  };
  const pending = verifyCatalogPairs(source, undefined, (catalog, index) => accepted.set(index, catalog),
    { order: 'namespace', concurrency: 3 });
  try {
    await Promise.race([independent.promise, pending.then(() => assert.fail('verification completed with its base held'))]);
    assert.equal(bases.has('slow'), false);
    assert.equal(started.has('en/slow'), false);
    assert.equal(peak, 3);
  } finally { slow.resolve(); }
  await pending;
  assert.equal(active, 0);
  assert.deepEqual(keys, keys.map((_, index) => {
    const { locale, namespace } = accepted.get(index);
    return { locale, namespace };
  }));
});

test('namespace activation still checks every pair and aborts outstanding reads on a failed translation', async t => {
  const f = await fixture(t);
  await f.save('en', 'help', { label: 'English help' });
  const b = await f.add(await f.publish());
  const { assets } = JSON.parse(f.blobs.get(b));
  const urlFor = (locale, namespace) => new URL(assets.find(asset =>
    asset.key.locale === locale && asset.key.namespace === namespace).sha256 + '.json', b).href;
  const slowBase = urlFor('ko', 'demo');
  const failTarget = urlFor('en', 'help');
  const started = Promise.withResolvers(), fail = Promise.withResolvers(), aborted = Promise.withResolvers();
  const seen = new Set();
  let hold = true;
  const deployment = createHttpCatalogDeployment(f.contract, { verificationOrder: 'namespace', verificationConcurrency: 2, async fetch(url, { signal }) {
    seen.add(url.href);
    if (hold && url.href === slowBase) await new Promise((_, reject) => {
      signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason); }, { once: true });
      started.resolve();
    });
    if (hold && url.href === failTarget) {
      await fail.promise;
      return new Response(null, { status: 404 });
    }
    return new Response(f.blobs.get(url.href));
  } });
  const a = await deployment.activate(f.a);
  const next = deployment.activate(b);
  const rejected = assert.rejects(next, { code: 'CATALOG_HTTP_STATUS' });
  await started.promise;
  assert.equal(deployment.readActive(), a);
  fail.resolve();
  await rejected;
  await aborted.promise;
  assert.equal(seen.has(urlFor('en', 'demo')), false);
  assert.equal(deployment.readActive(), a);
  seen.clear();
  hold = false;
  const active = await deployment.activate(b);
  assert.equal(active, deployment.readActive());
  assert.equal(seen.size, assets.length + 1);
});

test('the global activation deadline aborts pair reads and preserves the previously verified release', async t => {
  const f = await fixture(t);
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.add(await f.publish());
  const newAssets = new URL('./', b).href;
  const held = Promise.withResolvers();
  const deployment = createHttpCatalogDeployment(f.contract, { activationTimeoutMs: 750, timeoutMs: 4000,
    async fetch(url, { signal }) {
      if (url.href.startsWith(newAssets) && url.href !== b) {
        await new Promise((_, reject) => signal.addEventListener('abort', () => {
          held.resolve(); reject(signal.reason);
        }, { once: true }));
      }
      return new Response(f.blobs.get(url.href));
    },
  });
  const initial = await deployment.activate(f.a);
  await assert.rejects(deployment.activate(b), { code: 'TIMEOUT', message: 'Catalog release activation timed out.' });
  await held.promise;
  assert.equal(deployment.readActive(), initial);
});

test('promotion applies completeness to the same parsed pair reads in each plan and apply', async t => {
  const f = await fixture(t);
  const contract = { ...f.contract, requireCompleteTranslations: true };
  await f.save('en', 'demo', { headline: 'A English {name}', unused: 'Not bundled either' });
  await f.save('en', 'help', { label: 'English help' });
  const release = await f.publish({ contract });
  const local = await createFileCatalogPromotionStore(path.join(f.root, 'publish'));
  const reads = new Map();
  let active = 0, peak = 0;
  const store = { ...local, async readArtifact(file, signal) {
    reads.set(file, (reads.get(file) ?? 0) + 1);
    peak = Math.max(peak, ++active);
    try { return await local.readArtifact(file, signal); }
    finally { active--; }
  } };
  const options = { store, contract, verificationConcurrency: 1 };
  await assert.rejects(planCatalogPromotion({ ...options, verificationConcurrency: -1 }, release.manifestPath), RangeError);
  assert.equal(reads.size, 0);
  const plan = await planCatalogPromotion(options, release.manifestPath);
  assert.equal(reads.size, 5);
  assert.ok([...reads.values()].every(value => value === 1));
  await applyCatalogPromotion(options, plan);
  assert.equal(reads.size, 5);
  assert.ok([...reads.values()].every(value => value === 2));
  assert.equal(peak, 1);
});

test('server pointer bounds decoded response bytes before parsing or activating', async t => {
  const f = await fixture(t);
  const pointer = new URL('current.json', origin).href;
  let reads = 0, cancelled = false, mode = 'valid';
  const errors = [];
  const manager = createHttpCatalogPointer(f.contract, pointer, {
    onError: error => errors.push(error),
    async fetch(url) {
      if (url.href !== pointer) {
        assert.equal(mode, 'valid', 'Rejected input must not start activation.');
        return new Response(f.blobs.get(url.href));
      }
      if (mode === 'valid') return Response.json({ manifest: f.a });
      if (mode === 'invalid') return new Response('invalid-json-fixture');
      return new Response(new ReadableStream({
        pull(controller) {
          if (reads++ === 4) controller.close();
          else controller.enqueue(new Uint8Array(32 * 1024));
        },
        cancel() { cancelled = true; },
      }));
    },
  });
  const active = await manager.select();
  assert.equal(active.manifestUrl, f.a);
  mode = 'oversized';
  assert.equal(await manager.refresh(), active);
  assert.equal(errors.at(-1).code, 'CATALOG_POINTER_LIMIT');
  assert.ok(cancelled);
  assert.ok(reads < 5);
  mode = 'invalid';
  assert.equal(await manager.refresh(), active);
  assert.equal(errors.at(-1).code, 'CATALOG_POINTER_FORMAT');
  assert.doesNotMatch(errors.at(-1).message, /invalid-json-fixture/);
  mode = 'valid';
  assert.equal(await manager.refresh(), active);
});

test('server pointer coalesces checks, reuses verified ETags and pins last-good state across failures and rollback', async t => {
  const f = await fixture(t);
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.add(await f.publish());
  const pointer = new URL('current.json', origin).href;
  const prefix = new URL('./', b).href;
  const reads = [], errors = [], events = [];
  let selected = f.a, etag = 'W/"a"', incomplete = false, pending;
  const fetch = async (url, init) => {
    if (url.href === pointer) {
      const previous = new Headers(init.headers).get('If-None-Match');
      reads.push(previous);
      assert.equal(init.cache, 'no-store');
      assert.equal(init.redirect, 'error');
      const headers = { etag };
      return previous === etag ? new Response(null, { status: 304, headers })
        : new Response(JSON.stringify({ manifest: selected }), { headers });
    }
    if (url.href.startsWith(prefix)) {
      if (incomplete && url.href !== b) return new Response(null, { status: 404 });
      if (pending && url.href === b) await pending.promise;
    }
    return new Response(f.blobs.get(url.href));
  };
  const manager = createHttpCatalogPointer(f.contract, pointer, {
    fetch, refreshIntervalMs: 60_000, conditionalRequests: true, onError: error => errors.push(error.code),
    activationMetrics: true, onRefresh: event => { events.push(event); },
  });
  for (const invalid of [0, 1.5, 33, NaN, Infinity, '8']) {
    assert.throws(() => createHttpCatalogPointer(f.contract, pointer, { verificationConcurrency: invalid }), RangeError);
  }
  const start = manager.select();
  assert.equal(manager.select(), start, 'simultaneous selections share one check');
  const a = await start;
  assert.equal(a.manifestUrl, f.a);
  assert.equal(await manager.select(), a);
  assert.deepEqual(reads, [null]);
  assert.deepEqual(events.map(event => event.outcome), ['activated']);
  assert.equal(await manager.refresh(), a);
  assert.deepEqual(reads, [null, 'W/"a"']);

  selected = b; etag = '"b"'; incomplete = true;
  assert.equal(await manager.refresh(), a);
  assert.deepEqual(errors, ['CATALOG_HTTP_STATUS']);
  assert.equal(reads.at(-1), 'W/"a"');
  incomplete = false;
  pending = Promise.withResolvers();
  const next = manager.refresh();
  assert.equal(manager.select(), next);
  assert.equal(manager.readActive(), a);
  assert.equal(events.length, 3, 'an unfinished check does not emit a result');
  pending.resolve();
  const active = await next;
  assert.equal(active.manifestUrl, b);
  assert.equal(reads.at(-1), 'W/"a"', 'a failed candidate ETag must not suppress its retry');
  assert.equal(await manager.refresh(), active);
  assert.equal(reads.at(-1), '"b"');

  selected = 'https://different.test/releases/invalid/manifest.json'; etag = '"other"';
  assert.equal(await manager.refresh(), active);
  assert.deepEqual(errors, ['CATALOG_HTTP_STATUS', 'CATALOG_POINTER_ORIGIN']);
  selected = f.a; etag = '"a-again"';
  const restored = await manager.refresh();
  assert.equal(restored.manifestUrl, f.a);
  assert.equal(active.manifestUrl, b, 'previous selections remain pinned');
  etag = '"same-url-new-etag"';
  assert.equal(await manager.refresh(), restored);
  assert.deepEqual(events.map(event => event.outcome),
    ['activated', 'unchanged', 'retained', 'activated', 'unchanged', 'retained', 'activated', 'unchanged']);
  assert.deepEqual(events.map(event => event.errorCode),
    [undefined, undefined, 'CATALOG_HTTP_STATUS', undefined, undefined, 'CATALOG_POINTER_ORIGIN', undefined, undefined]);
  assert.deepEqual(events.map(event => Object.hasOwn(event, 'activationMs')), [true, false, true, true, false, false, true, true]);
  assert.deepEqual(events.map(event => Object.hasOwn(event, 'activationMetrics')), [true, false, true, true, false, false, true, false]);
  const initialDocument = JSON.parse(f.blobs.get(f.a));
  const initialSample = events[0].activationMetrics;
  assert.equal(initialSample.requests, initialDocument.assets.length + 1);
  assert.equal(initialSample.decodedCatalogs, initialDocument.assets.length);
  assert.equal(initialSample.reusedCatalogs, 0);
  const initialFiles = [f.a, ...initialDocument.assets.map(asset => new URL(asset.sha256 + '.json', f.a).href)];
  assert.equal(initialSample.receivedBytes, initialFiles.reduce((total, file) => total + Buffer.byteLength(f.blobs.get(file)), 0));
  assert.equal(events[2].activationMetrics.receivedBytes, Buffer.byteLength(f.blobs.get(b)));
  assert.equal(events[2].activationMetrics.decodedCatalogs, 0);
  for (const { pointerMs, durationMs, activationMs } of events) {
    assert.ok(pointerMs >= 0 && durationMs >= pointerMs);
    if (activationMs !== undefined) assert.ok(activationMs >= 0 && durationMs >= activationMs);
  }
});

test('v3-only pointer selection rejects legacy releases before pair reads and keeps the last verified revision', async t => {
  const f = await fixture(t);
  const v1 = await f.publish();
  const v2 = await f.publish({ releaseFormat: 'v2' });
  const a = await f.publish({ releaseFormat: 'v3' });
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.publish({ releaseFormat: 'v3' });
  const store = await createFileCatalogPromotionStore(path.join(f.root, 'publish'));
  const reads = [], etags = [], events = [];
  let selected = v1, gate;
  const pointer = new URL('current.json', origin);
  const manager = createHttpCatalogPointer(f.contract, pointer, {
    requiredReleaseFormat: 'v3', backgroundRefresh: true, conditionalRequests: true,
    onRefresh: event => events.push([event.outcome, event.errorCode]),
    async fetch(url, init) {
      const file = url.pathname.slice(1);
      if (file === 'current.json') {
        etags.push(new Headers(init?.headers).get('If-None-Match'));
        return Response.json({ manifest: selected.manifestPath }, { headers: { etag: '"' + selected.releaseId + '"' } });
      }
      reads.push(file);
      if (file === b.manifestPath) await gate?.promise;
      const bytes = await store.readArtifact(file);
      return new Response(bytes ?? null, { status: bytes ? 200 : 404 });
    },
  });
  assert.throws(() => createHttpCatalogPointer(f.contract, pointer, { requiredReleaseFormat: 'v2' }), TypeError);
  assert.equal(await manager.select(), undefined);
  assert.equal(manager.readActive(), undefined);
  assert.deepEqual(reads.splice(0), [v1.manifestPath]);

  selected = a;
  const first = await manager.select();
  assert.equal(first.catalogRevision.releaseId, a.releaseId);
  reads.length = 0;
  selected = v2;
  assert.equal(await manager.refresh(), first);
  assert.equal(manager.readActive(), first);
  assert.deepEqual(reads.splice(0), [v2.manifestPath]);

  selected = b;
  gate = Promise.withResolvers();
  const tasks = [];
  const warm = manager.select({ waitUntil: task => tasks.push(task) });
  let blocking;
  try {
    blocking = manager.select({ background: false });
    assert.equal(tasks.length, 1);
    assert.equal(blocking, tasks[0]);
    assert.notEqual(warm, blocking);
    assert.equal(await warm, first);
    assert.equal(etags.at(-1), '"' + a.releaseId + '"', 'Legacy rejection leaves the verified ETag intact.');
  } finally {
    gate.resolve();
  }
  assert.equal((await blocking).catalogRevision.releaseId, b.releaseId);
  selected = a;
  assert.equal((await manager.refresh()).catalogRevision.releaseId, a.releaseId);
  assert.deepEqual(events, [
    ['unavailable', 'CATALOG_RELEASE_FORMAT'], ['activated', undefined],
    ['retained', 'CATALOG_RELEASE_FORMAT'], ['activated', undefined], ['activated', undefined],
  ]);
});

test('background pointer selection waits on cold start and serves the last good release during one host-owned refresh', async t => {
  const f = await fixture(t);
  await f.save('en', 'demo', { headline: 'B English {name}' });
  const b = await f.add(await f.publish());
  const pointer = new URL('current.json', origin).href;
  const tasks = [], requests = [], errors = [], events = [];
  let selected, etag, gate, missing = false;
  const manager = createHttpCatalogPointer(f.contract, pointer, { conditionalRequests: true,
    onRefresh: event => { events.push(event); },
    onError: error => errors.push(error), async fetch(url, init) {
      if (url.href === pointer) {
        requests.push(new Headers(init.headers).get('If-None-Match'));
        return selected ? new Response(JSON.stringify({ manifest: selected }), { headers: { etag } })
          : new Response(null, { status: 404 });
      }
      if (url.href === selected) await gate?.promise;
      if (missing && url.href.startsWith(new URL('./', b).href) && url.href !== b)
        return new Response(null, { status: 404 });
      return new Response(f.blobs.get(url.href));
    },
  });
  const options = { background: true, waitUntil: task => tasks.push(task) };
  assert.equal(await manager.select(options), undefined);
  assert.deepEqual(tasks, []);
  assert.deepEqual(events.map(event => [event.outcome, event.errorCode]), [['unavailable', 'CATALOG_POINTER_STATUS']]);

  selected = f.a; etag = '"a"'; gate = Promise.withResolvers();
  const first = manager.select(options);
  assert.equal(first, manager.select(options));
  assert.equal(manager.readActive(), undefined);
  assert.deepEqual(tasks, []);
  gate.resolve();
  const a = await first;
  assert.equal(a.manifestUrl, f.a);

  selected = b; etag = '"b"'; gate = Promise.withResolvers(); missing = true;
  assert.deepEqual(await Promise.all([manager.select(options), manager.select(options)]), [a, a]);
  assert.equal(tasks.length, 1);
  assert.equal(manager.select(), tasks[0]);
  assert.deepEqual(events.map(event => event.outcome), ['unavailable', 'activated']);
  gate.resolve();
  assert.equal(await tasks[0], a);
  assert.equal(errors.at(-1).code, 'CATALOG_HTTP_STATUS');
  assert.equal(requests.at(-1), '"a"');

  missing = false; gate = Promise.withResolvers();
  assert.equal(await manager.select(options), a);
  assert.equal(tasks.length, 2);
  assert.equal(requests.at(-1), '"a"', 'a failed release must not replace the last verified ETag');
  gate.resolve();
  const active = await tasks[1];
  assert.equal(active.manifestUrl, b);
  assert.equal(a.manifestUrl, f.a);

  selected = f.a; etag = '"restore"'; gate = Promise.withResolvers();
  const rejectedHook = new Error('host declined ownership');
  const fallback = manager.select({ background: true, waitUntil() { throw rejectedHook; } });
  assert.equal(manager.select(), fallback);
  gate.resolve();
  assert.equal((await fallback).manifestUrl, f.a);
  assert.equal(errors.at(-1), rejectedHook);
  assert.deepEqual(events.map(event => event.outcome), ['unavailable', 'activated', 'retained', 'activated', 'activated']);
});

test('a throwing or asynchronous pointer observer cannot change a completed check', async () => {
  const events = [], checks = [], errors = [];
  const hold = Promise.withResolvers();
  let requests = 0;
  const manager = createHttpCatalogPointer({}, new URL('current.json', origin), {
    async fetch() { requests++; return new Response(null, { status: 404 }); },
    onError(error) { errors.push(error.code); },
    onRefresh(event) {
      events.push(event);
      checks.push(manager.refresh());
      if (events.length === 1) throw Error('Observer threw');
      return hold.promise.then(() => { throw Error('Observer rejected'); });
    },
  });
  const a = manager.refresh();
  assert.equal(await a, undefined);
  assert.equal(checks[0], a);
  const b = manager.refresh();
  assert.equal(await b, undefined, 'a pending observer must not delay selection');
  assert.equal(checks[1], b);
  hold.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 2);
  assert.deepEqual(errors, ['CATALOG_POINTER_STATUS', 'CATALOG_POINTER_STATUS']);
  assert.deepEqual(events.map(event => event.outcome), ['unavailable', 'unavailable']);
});
