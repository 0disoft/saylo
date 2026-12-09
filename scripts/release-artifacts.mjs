import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readVerifiedTarballs } from './pack-tarballs.mjs';

export const releaseVerificationFile = 'release-verification.json';
export const nuxtVerificationFile = 'release-nuxt-verification.json';
export const astroVerificationFile = 'release-astro-verification.json';
const consumerFiles = { nuxt: nuxtVerificationFile, astro: astroVerificationFile };

function verification(input, manifest) {
  return { schema: 'saylo.release-artifacts/v1', version: input.version, tag: input.tag,
    manifestSha256: createHash('sha256').update(manifest).digest('hex') };
}

function consumerVerification(release, consumer) {
  return { ...release, schema: 'saylo.release-consumer-verification/v1', consumer };
}

export async function assertReleaseVerification(directory, input, manifest) {
  const file = path.join(directory, releaseVerificationFile);
  const record = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('Run release:verify-artifacts before publishing.', { cause: error });
    throw error;
  });
  const expected = verification(input, manifest);
  assert.deepEqual(JSON.parse(record), expected, 'The release version, tag or tarball manifest differs from the verified artifacts.');
  for (const [consumer, filename] of Object.entries(consumerFiles)) {
    if (!input[consumer]) continue;
    const label = consumer === 'nuxt' ? 'Nuxt' : 'Astro';
    const proof = await readFile(path.join(directory, filename), 'utf8').catch(error => {
      if (error.code === 'ENOENT') throw new Error(`Run release:verify-artifacts -- --version <version> --${consumer} before publishing with the ${label} profile.`, { cause: error });
      throw error;
    });
    assert.deepEqual(JSON.parse(proof), consumerVerification(expected, consumer), `The ${label} verification differs from the release version, tag or tarball manifest.`);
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
    for (const filename of Object.values(consumerFiles)) await rm(path.join(directory, filename), { force: true });
  }
  await check('pack', ['scripts/pack-smoke.mjs', '--save-release'], 'node');
  const { manifest } = await readVerifiedTarballs(directory, input.version);
  const browserArgs = browser === undefined ? [] : ['--browser', browser];
  const release = verification(input, manifest);
  await check('pack-sveltekit', ['scripts/pack-sveltekit.mjs', '--tarballs-dir', directory, ...browserArgs], 'node');
  const consumers = Object.keys(consumerFiles).filter(consumer => input[consumer]);
  for (const consumer of consumers) {
    const script = consumer === 'nuxt' ? 'scripts/pack-nuxt.mjs' : 'scripts/verify-astro-starter.mjs';
    await check(`pack-${consumer}`, [script, '--tarballs-dir', directory,
      '--manifest-sha256', release.manifestSha256, ...browserArgs], 'node');
  }
  await check('publish-plan', ['run', 'release:publish', '--', '--version', input.version, '--tag', input.tag,
    ...consumers.map(consumer => `--${consumer}`)]);
  const verified = await readVerifiedTarballs(directory, input.version);
  assert.deepEqual(verified.manifest, manifest, 'Tarball manifest changed after consumer verification.');
  const record = JSON.stringify(release, null, 2) + '\n';
  const consumerRecords = {};
  for (const consumer of consumers) {
    const proof = JSON.stringify(consumerVerification(release, consumer), null, 2) + '\n';
    await writeFile(path.join(directory, consumerFiles[consumer]), proof, { flag: 'wx' });
    consumerRecords[`${consumer}Record`] = proof;
  }
  await writeFile(receipt, record, { flag: 'wx' });
  return { ...verified, record, ...consumerRecords };
}
