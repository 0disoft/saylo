import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { approvedRegistryRelease, readApprovedRegistryTarball, verifyPublishedRegistryRelease,
  verifyRegistryVersion } from '../registry-release.mjs';

test('historical registry verification follows approved bytes after alpha moves', async () => {
  const packs = await approvedRegistryRelease('0.1.0-alpha.1');
  assert.equal(packs.length, 4);
  assert.ok(packs.every(pack => pack.name !== '@0disoft/saylo-svelte'));
  const pack = packs[0];
  const published = { version: pack.version, dist: { integrity: pack.integrity } };
  const metadata = { 'dist-tags': { alpha: '0.1.0-alpha.2' }, versions: { [pack.version]: published } };
  assert.equal(verifyRegistryVersion(pack, metadata), published);
  assert.throws(() => verifyRegistryVersion(pack, { versions: {} }), /approved version missing/);
  assert.throws(() => verifyRegistryVersion(pack, { versions: {
    [pack.version]: { version: pack.version, dist: { integrity: 'sha512-tampered' } },
  } }), /published bytes differ/);
});

test('registry release selectors reject traversal and unpublished versions', async () => {
  await assert.rejects(approvedRegistryRelease('../package'), /registry-version/);
  await assert.rejects(approvedRegistryRelease('999.999.999-alpha.0'), /ENOENT/);
});

test('five-package historical approvals stay unchanged after Vue joins the release targets', async () => {
  const packs = await approvedRegistryRelease('0.1.0-alpha.9');
  assert.equal(packs.length, 5);
  assert.ok(packs.every(pack => pack.name !== '@0disoft/saylo-vue'));
});

const content = Buffer.from('historical tarball bytes');
const pack = { name: '@0disoft/saylo-core', version: '1.9.0',
  integrity: 'sha512-' + createHash('sha512').update(content).digest('base64') };
const registry = 'https://registry.npmjs.org';
const url = registry + '/@0disoft/saylo-core/-/saylo-core-1.9.0.tgz';
const entry = { version: pack.version, dist: { integrity: pack.integrity, tarball: url } };
const packument = (version = entry) => Response.json({ versions: { [pack.version]: version } });

test('public npm verification retries propagation and transfers and hashes the actual bytes', async () => {
  const attempts = [], waits = [];
  const responses = [Response.json({ versions: {} }), packument(), new Response(null, { status: 503 }),
    new Response(null, { status: 404 }), new Response(content)];
  const result = await readApprovedRegistryTarball(pack, {
    async request(address, options) {
      attempts.push(address);
      assert.equal(options.redirect, 'manual');
      assert.ok(options.signal instanceof AbortSignal);
      return responses.shift();
    },
    async wait(ms) { waits.push(ms); },
  });
  assert.deepEqual(result, { version: entry, bytes: content });
  const metadata = registry + '/%400disoft%2Fsaylo-core';
  assert.deepEqual(attempts, [metadata, metadata, url, url, url]);
  assert.deepEqual(waits, [500, 500, 1000]);
});

test('public npm retry stops after four requests and never retries inconsistent bytes or metadata', async () => {
  let attempts = 0;
  const wait = async () => {};
  await assert.rejects(readApprovedRegistryTarball(pack, {
    async request() { attempts++; return new Response(null, { status: 429 }); }, wait,
  }), /HTTP 429/);
  assert.equal(attempts, 4);
  for (const [response, message] of [
    [packument({ ...entry, dist: { ...entry.dist, integrity: 'changed' } }), /published bytes differ/],
    [packument({ ...entry, dist: { ...entry.dist, tarball: 'https://example.test/alternate.tgz' } }), /unexpected public tarball URL/],
    [new Response(null, { status: 403 }), /HTTP 403/],
    [new Response('<html/>'), /Unexpected token/],
  ]) {
    attempts = 0;
    await assert.rejects(readApprovedRegistryTarball(pack, { async request() { attempts++; return response; }, wait }), message);
    assert.equal(attempts, 1);
  }
  attempts = 0;
  await assert.rejects(readApprovedRegistryTarball(pack, {
    async request() { return ++attempts === 1 ? packument() : new Response('different bytes'); }, wait,
  }), /downloaded tarball integrity differs/);
  assert.equal(attempts, 2);
});

const taggedPackument = (tagVersion = pack.version, version = entry) => Response.json({
  'dist-tags': { latest: tagVersion }, versions: { [pack.version]: version },
});

test('post-publication verification waits for the tag and tarball without rechecking confirmed packages', async () => {
  const other = { ...pack, name: '@0disoft/saylo-vue' };
  const otherUrl = url.replaceAll('saylo-core', 'saylo-vue');
  const coreMetadata = registry + '/%400disoft%2Fsaylo-core';
  const vueMetadata = registry + '/%400disoft%2Fsaylo-vue';
  const responses = new Map([
    [coreMetadata, [taggedPackument('1.8.0'), taggedPackument(), taggedPackument()]],
    [url, [new Response(null, { status: 404 }), new Response(content)]],
    [vueMetadata, [taggedPackument(other.version, { ...entry, dist: { ...entry.dist, tarball: otherUrl } })]],
    [otherUrl, [new Response(content)]],
  ]);
  const updates = [], waits = [];
  const results = await verifyPublishedRegistryRelease([pack, other], 'latest', {
    async request(address, options) {
      assert.equal(options.cache, 'no-cache');
      assert.ok(options.signal instanceof AbortSignal);
      const response = responses.get(address)?.shift();
      assert.ok(response, address);
      return response;
    },
    async wait(ms) { waits.push(ms); },
    onPackage(update) { updates.push(update); },
  });
  assert.deepEqual(results, [pack, other].map(({ name }) => ({ name, status: 'verified' })));
  assert.deepEqual(waits, [1000, 2000]);
  assert.deepEqual(updates.filter(update => update.name === pack.name).map(update => update.status), ['waiting', 'waiting', 'verified']);
  assert.ok(updates.some(update => update.message?.includes('dist-tag latest')));
  assert.ok(updates.some(update => update.message?.includes('HTTP 404')));
});

test('a publication deadline cancels an in-flight registry read and distinguishes it from tampering', async () => {
  const other = { ...pack, name: '@0disoft/saylo-vue' };
  const deadline = new AbortController();
  let downloads = 0;
  const results = await verifyPublishedRegistryRelease([pack, other], 'latest', {
    signal: deadline.signal,
    async request(address, { signal }) {
      if (address === url) {
        downloads++;
        return new Response('tampered bytes');
      }
      if (address.endsWith('saylo-core')) return taggedPackument();
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
    onPackage({ status }) {
      if (status === 'failed') deadline.abort(new DOMException('Test deadline', 'TimeoutError'));
    },
  });
  assert.equal(downloads, 1);
  assert.equal(results[0].status, 'failed');
  assert.match(results[0].message, /downloaded tarball integrity differs/);
  assert.equal(results[1].status, 'unconfirmed');
});

test('a stale dist-tag cannot mask an approved version with different integrity', async () => {
  const [result] = await verifyPublishedRegistryRelease([pack], 'latest', {
    async request(address) {
      assert.notEqual(address, url);
      return taggedPackument('1.8.0', { ...entry, dist: { ...entry.dist, integrity: 'different' } });
    },
    async wait() { assert.fail('A metadata integrity mismatch must never be retried.'); },
  });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /published bytes differ/);
});
