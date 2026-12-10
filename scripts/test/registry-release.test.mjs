import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { approvedRegistryRelease, readApprovedRegistryTarball, verifyRegistryVersion } from '../registry-release.mjs';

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
