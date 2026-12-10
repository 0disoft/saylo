import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRelease, packageIds, releaseInput } from '../release-check.mjs';
import { promote } from '../release-candidate-source.mjs';

test('public release metadata includes Vue with the shared version and lockfile', async () => {
  assert.deepEqual(packageIds, ['core', 'react', 'svelte', 'vue', 'typegen', 'vite']);
  const { readFile } = await import('node:fs/promises');
  const core = JSON.parse(await readFile(new URL('../../packages/core/package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(await readFile(new URL('../../package-lock.json', import.meta.url), 'utf8'));
  for (const id of packageIds) assert.equal(lock.packages[`packages/${id}`].version, core.version);
  await checkRelease(releaseInput(['--version', core.version]));
});

test('release commands default stable versions to latest and prereleases to alpha', () => {
  assert.deepEqual(releaseInput(['--version', '0.1.0']),
    { version: '0.1.0', tag: 'latest', publish: false });
  assert.deepEqual(releaseInput(['--version', '0.1.0-alpha.9']),
    { version: '0.1.0-alpha.9', tag: 'alpha', publish: false });
  assert.deepEqual(releaseInput(['--version', '0.1.0', '--tag', 'next', '--publish']),
    { version: '0.1.0', tag: 'next', publish: true });
});

test('explicit distribution tags still reject incompatible release versions', () => {
  assert.throws(() => releaseInput(['--version', '0.1.0', '--nuxt']), /Unknown argument/);
  assert.deepEqual(releaseInput(['--version', '0.1.0', '--nuxt'], { allowNuxt: true }),
    { version: '0.1.0', tag: 'latest', publish: false, nuxt: true });
  assert.throws(() => releaseInput(['--version', '0.1.0', '--astro']), /Unknown argument/);
  assert.deepEqual(releaseInput(['--version', '0.1.0', '--nuxt', '--astro'], { allowNuxt: true, allowAstro: true }),
    { version: '0.1.0', tag: 'latest', publish: false, nuxt: true, astro: true });
  assert.throws(() => releaseInput(['--version', '0.1.0', '--tag', 'alpha']),
    /Stable releases cannot use alpha/);
  assert.throws(() => releaseInput(['--version', '1.20.0', '--tarballs-dir', 'artifacts']), /Unknown argument/);
  assert.equal(releaseInput(['--version', '1.20.0', '--tarballs-dir', 'artifacts'],
    { allowTarballsDir: true }).tarballsDir, 'artifacts');
  assert.throws(() => releaseInput(['--version', '1.20.0', '--tarballs-dir', '--publish'],
    { allowTarballsDir: true }), /Supply a directory/);
  assert.throws(() => releaseInput(['--version', '0.1.0-alpha.9', '--tag', 'latest']),
    /Prereleases cannot use latest/);
});

test('candidate promotion switches default publication channels and preserves private versions', () => {
  const manifest = { version: '0.1.0-alpha.9', publishConfig: { tag: 'alpha', access: 'public' } };
  promote(manifest, '0.1.0');
  assert.deepEqual(manifest.publishConfig, { tag: 'latest', access: 'public' });
  promote(manifest, '0.2.0-alpha.1');
  assert.equal(manifest.publishConfig.tag, 'alpha');
  promote(manifest, '0.2.0', { preserveVersion: true });
  assert.equal(manifest.version, '0.2.0-alpha.1');
  assert.equal(manifest.publishConfig.tag, 'alpha');
});
