import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseInput, repository } from './release-check.mjs';
import { readVerifiedTarballs } from './pack-tarballs.mjs';
import { assertReleaseVerification } from './release-artifacts.mjs';
import { verifyPublishedRegistryRelease } from './registry-release.mjs';

export async function verifyPublishedArtifacts(input, directory, { expectedManifestSha256, verify = verifyPublishedRegistryRelease } = {}) {
  assert.equal(input.publish, false, 'Public npm verification never publishes.');
  const { packs, manifest } = await readVerifiedTarballs(directory, input.version);
  const manifestSha256 = createHash('sha256').update(manifest).digest('hex');
  if (expectedManifestSha256 !== undefined)
    assert.equal(manifestSha256, expectedManifestSha256, 'Public npm verification requires the original tarball manifest.');
  await assertReleaseVerification(directory, input, manifest);

  console.log(`[registry] Checking ${packs.length} public packages at ${input.version} (${input.tag}); manifest SHA-256 ${manifestSha256}`);
  const results = await verify(packs, input.tag, {
    onPackage({ name, status, message }) {
      console.log(`[registry] ${name} ${status}${message ? ` (${message})` : ''}`);
    },
  });
  if (results.some(result => result.status === 'failed')) {
    console.error('[registry] Public npm verification failed. See package errors above.');
    return { outcome: 'failed', exitCode: 1, results };
  }
  if (results.some(result => result.status === 'unconfirmed')) {
    console.error('[registry] Public npm verification is incomplete. Rerun this command with the same artifacts.');
    return { outcome: 'unconfirmed', exitCode: 2, results };
  }
  console.log('[registry] All tags and public tarball hashes match the verified release.');
  return { outcome: 'verified', exitCode: 0, results };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const input = releaseInput(undefined, { allowNuxt: true, allowAstro: true, allowTarballsDir: true });
  const directory = input.tarballsDir ? path.resolve(input.tarballsDir) : path.join(repository, '.release', 'npm');
  process.exitCode = (await verifyPublishedArtifacts(input, directory)).exitCode;
}
