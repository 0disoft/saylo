import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { releaseInput, repository } from './release-check.mjs';
import { readVerifiedTarballs } from './pack-tarballs.mjs';
import { assertReleaseVerification } from './release-artifacts.mjs';
import { verifyPublishedRegistryRelease } from './registry-release.mjs';

const input = releaseInput(undefined, { allowNuxt: true, allowAstro: true, allowTarballsDir: true });
assert.equal(input.publish, false, 'Public npm verification never publishes.');
const directory = input.tarballsDir ? path.resolve(input.tarballsDir) : path.join(repository, '.release', 'npm');
const { packs, manifest } = await readVerifiedTarballs(directory, input.version);
await assertReleaseVerification(directory, input, manifest);

console.log(`[registry] Checking ${packs.length} public packages at ${input.version} (${input.tag}); manifest SHA-256 ${createHash('sha256').update(manifest).digest('hex')}`);
const results = await verifyPublishedRegistryRelease(packs, input.tag, {
  onPackage({ name, status, message }) {
    console.log(`[registry] ${name} ${status}${message ? ` (${message})` : ''}`);
  },
});
if (results.some(result => result.status === 'failed')) {
  console.error('[registry] Public npm verification failed. See package errors above.');
  process.exitCode = 1;
} else if (results.some(result => result.status === 'unconfirmed')) {
  console.error('[registry] Public npm verification is incomplete. Rerun this command with the same artifacts.');
  process.exitCode = 2;
} else {
  console.log('[registry] All tags and public tarball hashes match the verified release.');
}
