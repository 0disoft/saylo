import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readVerifiedTarballs } from './pack-tarballs.mjs';

export const releaseVerificationFile = 'release-verification.json';
export const nuxtVerificationFile = 'release-nuxt-verification.json';

function verification(input, manifest) {
  return { schema: 'saylo.release-artifacts/v1', version: input.version, tag: input.tag,
    manifestSha256: createHash('sha256').update(manifest).digest('hex') };
}

function nuxtVerification(release) {
  return { ...release, schema: 'saylo.release-consumer-verification/v1', consumer: 'nuxt' };
}

export async function assertReleaseVerification(directory, input, manifest) {
  const file = path.join(directory, releaseVerificationFile);
  const record = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('Run release:verify-artifacts before publishing.', { cause: error });
    throw error;
  });
  const expected = verification(input, manifest);
  assert.deepEqual(JSON.parse(record), expected, 'The release version, tag or tarball manifest differs from the verified artifacts.');
  if (input.nuxt) {
    const consumer = await readFile(path.join(directory, nuxtVerificationFile), 'utf8').catch(error => {
      if (error.code === 'ENOENT') throw new Error('Run release:verify-artifacts -- --version <version> --nuxt before publishing with the Nuxt profile.', { cause: error });
      throw error;
    });
    assert.deepEqual(JSON.parse(consumer), nuxtVerification(expected), 'The Nuxt verification differs from the release version, tag or tarball manifest.');
  }
}

/** Pack once and record the exact artifacts after the selected consumer checks and the dry run pass. */
export async function verifyReleaseArtifacts({ directory, input, check, browser }) {
  const receipt = path.join(directory, releaseVerificationFile);
  const existing = await lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    assert.ok(existing.isDirectory() && await realpath(directory) === directory, 'Unsafe release artifact directory.');
    await rm(receipt, { force: true });
    await rm(path.join(directory, nuxtVerificationFile), { force: true });
  }
  await check('pack', ['scripts/pack-smoke.mjs', '--save-release'], 'node');
  const { manifest } = await readVerifiedTarballs(directory, input.version);
  const browserArgs = browser === undefined ? [] : ['--browser', browser];
  const release = verification(input, manifest);
  await check('pack-sveltekit', ['scripts/pack-sveltekit.mjs', '--tarballs-dir', directory, ...browserArgs], 'node');
  if (input.nuxt) await check('pack-nuxt', ['scripts/pack-nuxt.mjs', '--tarballs-dir', directory,
    '--manifest-sha256', release.manifestSha256, ...browserArgs], 'node');
  await check('publish-plan', ['run', 'release:publish', '--', '--version', input.version, '--tag', input.tag,
    ...(input.nuxt ? ['--nuxt'] : [])]);
  const verified = await readVerifiedTarballs(directory, input.version);
  assert.deepEqual(verified.manifest, manifest, 'Tarball manifest changed after consumer verification.');
  const record = JSON.stringify(release, null, 2) + '\n';
  const nuxtRecord = input.nuxt ? JSON.stringify(nuxtVerification(release), null, 2) + '\n' : undefined;
  if (nuxtRecord !== undefined) await writeFile(path.join(directory, nuxtVerificationFile), nuxtRecord, { flag: 'wx' });
  await writeFile(receipt, record, { flag: 'wx' });
  return { ...verified, record, ...(nuxtRecord === undefined ? {} : { nuxtRecord }) };
}
