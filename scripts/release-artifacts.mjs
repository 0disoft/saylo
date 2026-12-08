import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readVerifiedTarballs } from './pack-tarballs.mjs';

export const releaseVerificationFile = 'release-verification.json';

function verification(input, manifest) {
  return { schema: 'saylo.release-artifacts/v1', version: input.version, tag: input.tag,
    manifestSha256: createHash('sha256').update(manifest).digest('hex') };
}

export async function assertReleaseVerification(directory, input, manifest) {
  const file = path.join(directory, releaseVerificationFile);
  const record = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('Run release:verify-artifacts before publishing.', { cause: error });
    throw error;
  });
  assert.deepEqual(JSON.parse(record), verification(input, manifest),
    'The release version, tag or tarball manifest differs from the verified artifacts.');
}

/** Pack once and authorize these exact artifacts only after both consumer checks and the dry run pass. */
export async function verifyReleaseArtifacts({ directory, input, check, browser }) {
  const receipt = path.join(directory, releaseVerificationFile);
  const existing = await lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    assert.ok(existing.isDirectory() && await realpath(directory) === directory, 'Unsafe release artifact directory.');
    await rm(receipt, { force: true });
  }
  await check('pack', ['scripts/pack-smoke.mjs', '--save-release'], 'node');
  const { manifest } = await readVerifiedTarballs(directory, input.version);
  await check('pack-sveltekit', ['scripts/pack-sveltekit.mjs', '--tarballs-dir', directory,
    ...(browser === undefined ? [] : ['--browser', browser])], 'node');
  await check('publish-plan', ['run', 'release:publish', '--', '--version', input.version, '--tag', input.tag]);
  const verified = await readVerifiedTarballs(directory, input.version);
  assert.deepEqual(verified.manifest, manifest, 'Tarball manifest changed after consumer verification.');
  const record = JSON.stringify(verification(input, manifest), null, 2) + '\n';
  await writeFile(receipt, record, { flag: 'wx' });
  return { ...verified, record };
}
