import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { packageIds, repository } from './release-check.mjs';

export async function approvedRegistryRelease(version) {
  assert.match(version ?? '', /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/, 'Supply --registry-version for an approved release.');
  const packs = JSON.parse(await readFile(path.join(repository, 'releases', `${version}.json`), 'utf8'));
  assert.ok(Array.isArray(packs) && packs.length > 0, 'Approved release must contain packages.');
  const names = new Set();
  for (const pack of packs) {
    assert.ok(packageIds.some(id => pack.name === `@0disoft/saylo-${id}`), 'Unknown approved package.');
    assert.ok(!names.has(pack.name), 'Duplicate approved package.');
    names.add(pack.name);
    assert.equal(pack.version, version);
    assert.equal(pack.filename, `${pack.name.slice(1).replace('/', '-')}-${version}.tgz`, 'Invalid approved filename.');
    assert.match(pack.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, 'Invalid approved integrity.');
  }
  return packs;
}

export function verifyRegistryVersion(pack, metadata) {
  // Historical artifacts stay valid when a newer release moves the alpha tag.
  const version = metadata.versions?.[pack.version];
  assert.ok(version, `${pack.name}: approved version missing`);
  assert.equal(version.version, pack.version);
  assert.equal(version.dist?.integrity, pack.integrity, `${pack.name}: published bytes differ from approved artifact`);
  return version;
}

const registry = 'https://registry.npmjs.org';
const retryableStatus = new Set([404, 408, 429, 500, 502, 503, 504]);

async function readWithRetry(url, read, { request, wait }, available = () => true) {
  for (let attempt = 0; ; attempt++) {
    let failure;
    try {
      const response = await request(url, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        failure = new Error(`Public npm returned HTTP ${response.status} for ${url}`);
        if (!retryableStatus.has(response.status)) throw failure;
      } else {
        const result = await read(response);
        if (available(result)) return result;
        failure = new Error(`Approved version missing at ${url}`);
      }
    } catch (cause) {
      // Malformed metadata and unexpected status codes are deterministic failures.
      if (!(cause instanceof TypeError) && !['TimeoutError', 'AbortError'].includes(cause?.name)) throw cause;
      failure = cause;
    }
    if (attempt === 3) throw failure;
    await wait(500 * 2 ** attempt);
  }
}

export function assertRegistryTarball(pack, bytes) {
  assert.equal(`sha512-${createHash('sha512').update(bytes).digest('base64')}`, pack.integrity,
    `${pack.name}: downloaded tarball integrity differs from approved artifact`);
}

/** Verify the named version and read its exact published bytes, regardless of dist-tags. */
export async function readApprovedRegistryTarball(pack, { request = globalThis.fetch, wait = delay } = {}) {
  const network = { request, wait };
  const endpoint = `${registry}/${encodeURIComponent(pack.name)}`;
  const metadata = await readWithRetry(endpoint, response => response.json(), network,
    value => Object.hasOwn(value?.versions ?? {}, pack.version));
  const version = verifyRegistryVersion(pack, metadata);
  const name = pack.name.slice(pack.name.indexOf('/') + 1);
  const url = new URL(version.dist.tarball);
  assert.equal(url.href, `${registry}/${pack.name}/-/${name}-${pack.version}.tgz`, `${pack.name}: unexpected public tarball URL`);
  const bytes = await readWithRetry(url.href, async response => Buffer.from(await response.arrayBuffer()), network);
  assertRegistryTarball(pack, bytes);
  return { version, bytes };
}

export async function downloadApprovedRegistryRelease(packs, directory, options) {
  const downloads = await Promise.all(packs.map(pack => readApprovedRegistryTarball(pack, options)));
  await Promise.all(downloads.map(({ bytes }, index) => writeFile(path.join(directory, packs[index].filename), bytes, { flag: 'wx' })));
  return downloads.map(({ version }, index) => [packs[index].name, version]);
}
