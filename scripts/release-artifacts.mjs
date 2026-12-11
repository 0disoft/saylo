import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readVerifiedTarballs } from './pack-tarballs.mjs';
import { approvedRegistryRelease } from './registry-release.mjs';
import { expectedSvelteKitChecks, matchesSvelteKitBrowser } from './pack-fixtures/sveltekit-scenario.mjs';

export const releaseVerificationFile = 'release-verification.json';
export const nuxtVerificationFile = 'release-nuxt-verification.json';
export const astroVerificationFile = 'release-astro-verification.json';
export const browserReportFile = 'release-browser-verification.json';
const consumerFiles = { nuxt: nuxtVerificationFile, astro: astroVerificationFile };
const upgradeBaseline = '1.9.0';
const browserChecks = expectedSvelteKitChecks({ richChecks: true, supportChecks: true });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function requiresUpgradeProof(version) {
  const [major, minor] = version.split('.').map(Number);
  return major > 1 || (major === 1 && minor >= 19);
}

function verification(input, manifest) {
  return { schema: 'saylo.release-artifacts/v1', version: input.version, tag: input.tag,
    manifestSha256: sha256(manifest) };
}

function consumerVerification(release, consumer) {
  const { version, tag, manifestSha256 } = release;
  return { schema: 'saylo.release-consumer-verification/v1', version, tag, manifestSha256, consumer };
}

async function upgradeVerification(directory, release) {
  const bytes = await readFile(path.join(directory, browserReportFile)).catch(error => {
    if (error.code === 'ENOENT') throw new Error('The Chromium and Firefox verification report is missing.', { cause: error });
    throw error;
  });
  const report = JSON.parse(bytes);
  assert.equal(report.schema, 'saylo.sveltekit-browser-verification/v1');
  assert.equal(report.version, release.version, 'Browser verification belongs to a different release version.');
  assert.equal(report.manifestSha256, release.manifestSha256, 'Browser verification belongs to a different tarball manifest.');
  assert.deepEqual(report.browsers.map(result => result.engine), ['chromium', 'firefox']);
  for (const { engine, userAgent, checks } of report.browsers) {
    assert.ok(matchesSvelteKitBrowser(engine, userAgent), `Expected ${engine} in browser verification.`);
    assert.deepEqual(checks, browserChecks, `${engine} did not complete the full SvelteKit consumer scenario.`);
  }
  const approval = await approvedRegistryRelease(upgradeBaseline);
  return { browserRecord: bytes.toString('utf8'), compatibility: {
    baseline: upgradeBaseline, baselineApprovalSha256: sha256(JSON.stringify(approval)),
    checks: ['consumer-0.1.4', 'consumer-1.9.0', 'catalog-v1-v2-v3', 'boot-v1-v2-revision'],
    browserReportSha256: sha256(bytes),
  } };
}

export async function assertReleaseVerification(directory, input, manifest) {
  const file = path.join(directory, releaseVerificationFile);
  const record = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('Run release:verify-artifacts before publishing.', { cause: error });
    throw error;
  });
  const expected = verification(input, manifest);
  if (requiresUpgradeProof(input.version)) expected.compatibility = (await upgradeVerification(directory, expected)).compatibility;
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
export async function verifyReleaseArtifacts({ directory, input, check, browser, checkpoint, beforeSeal }) {
  const receipt = path.join(directory, releaseVerificationFile);
  const existing = await lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    assert.ok(existing.isDirectory() && await realpath(directory) === directory, 'Unsafe release artifact directory.');
  }
  async function clearReceipts() {
    if (existing) {
      await rm(receipt, { force: true });
      for (const filename of Object.values(consumerFiles)) await rm(path.join(directory, filename), { force: true });
    }
  }
  if (!checkpoint?.resuming) {
    await clearReceipts();
    if (existing) await rm(path.join(directory, browserReportFile), { force: true });
    await check('pack', ['scripts/pack-smoke.mjs', '--save-release'], 'node');
  }
  const { manifest } = await readVerifiedTarballs(directory, input.version);
  const browserArgs = browser === undefined ? [] : ['--browser', browser];
  const release = verification(input, manifest);
  await checkpoint?.recordPack(release.manifestSha256);
  if (checkpoint?.resuming) await clearReceipts();
  const checkConsumer = (name, args, output, validate) => {
    const run = async () => {
      await check(name, args, 'node');
      await validate?.();
    };
    return checkpoint ? checkpoint.checkConsumer(name, ['node', ...args], output, run) : run();
  };
  const upgrade = requiresUpgradeProof(input.version);
  const manifestArgs = upgrade ? ['--manifest-sha256', release.manifestSha256] : [];
  const upgradeArgs = upgrade ? ['--with-firefox', '--browser-report', path.join(directory, browserReportFile)] : [];
  let proof;
  const verifyUpgrade = upgrade ? async () => { proof = await upgradeVerification(directory, release); } : undefined;
  await checkConsumer('pack-sveltekit', ['scripts/pack-sveltekit.mjs', '--tarballs-dir', directory, ...browserArgs, ...manifestArgs, ...upgradeArgs],
    upgrade ? path.join(directory, browserReportFile) : undefined, verifyUpgrade);
  if (!proof) await verifyUpgrade?.();
  if (proof) release.compatibility = proof.compatibility;
  const consumers = Object.keys(consumerFiles).filter(consumer => input[consumer]);
  for (const consumer of consumers) {
    const script = consumer === 'nuxt' ? 'scripts/pack-nuxt.mjs' : 'scripts/verify-astro-starter.mjs';
    await checkConsumer(`pack-${consumer}`, [script, '--tarballs-dir', directory,
      '--manifest-sha256', release.manifestSha256, ...browserArgs]);
  }
  await check('publish-plan', ['run', 'release:publish', '--', '--version', input.version, '--tag', input.tag,
    ...consumers.map(consumer => `--${consumer}`)]);
  const verified = await readVerifiedTarballs(directory, input.version);
  assert.deepEqual(verified.manifest, manifest, 'Tarball manifest changed after consumer verification.');
  await beforeSeal?.();
  const record = JSON.stringify(release, null, 2) + '\n';
  const consumerRecords = {};
  for (const consumer of consumers) {
    const proof = JSON.stringify(consumerVerification(release, consumer), null, 2) + '\n';
    await writeFile(path.join(directory, consumerFiles[consumer]), proof, { flag: 'wx' });
    consumerRecords[`${consumer}Record`] = proof;
  }
  await writeFile(receipt, record, { flag: 'wx' });
  return { ...verified, record, ...(proof ? { browserRecord: proof.browserRecord } : {}), ...consumerRecords };
}
