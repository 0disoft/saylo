import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertReleaseVerification } from './release-artifacts.mjs';
import { releaseInput } from './release-check.mjs';
import { readVerifiedTarballs } from './pack-tarballs.mjs';
import { verifyPublishedArtifacts } from './verify-published-release.mjs';

const repository = '0disoft/saylo';
const workflow = '.github/workflows/release.yml';
const sourceFile = 'publication-source.json';
const schema = 'saylo.npm-publication-source/v1';
const idPattern = /^[1-9]\d*$/;
const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const publishStep = 'Publish verified artifacts through OIDC';
const verifyStep = 'Verify one set of release tarballs with the selected consumers';
const resumeStep = 'Verify original artifacts for publication resume';
const uploadStep = 'Upload verified release artifacts';

function validId(value) {
  return idPattern.test(value ?? '') && Number.isSafeInteger(Number(value));
}

function githubReader(token) {
  assert.ok(token, 'GitHub Actions read permission is required.');
  return async endpoint => {
    const response = await fetch(`https://api.github.com/repos/${repository}/actions/${endpoint}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    assert.ok(response.ok, `Unable to read GitHub Actions ${endpoint} (HTTP ${response.status}).`);
    return response.json();
  };
}

export async function locatePublication(runId, read) {
  assert.ok(validId(runId), 'Supply a numeric release run ID.');
  const run = await read(`runs/${runId}`);
  assert.ok(String(run.id) === runId && run.path === workflow && run.event === 'workflow_dispatch' &&
    run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
    run.head_branch === 'main' && commitPattern.test(run.head_sha ?? '') && validId(run.run_attempt),
  'Expected an original Saylo release.yml run on main.');
  const response = await read(`runs/${runId}/artifacts?per_page=100`);
  assert.equal(response.artifacts.length, response.total_count, 'Unable to examine every artifact in the release run.');
  const artifacts = response.artifacts.filter(artifact => artifact.name.startsWith('saylo-npm-'));
  assert.equal(artifacts.length, 1, 'Expected exactly one tarball artifact from the release run.');
  const [artifact] = artifacts;
  const origin = artifact.workflow_run;
  assert.ok(!artifact.expired && validId(artifact.id) && origin?.id === run.id &&
    origin.head_sha === run.head_sha && origin.head_branch === 'main',
  'The tarball artifact expired or belongs to a different source run.');
  return { run, artifact };
}

function assertReleaseWorkflow(env) {
  assert.ok(env.GITHUB_REPOSITORY === repository && env.GITHUB_WORKFLOW_REF === `${repository}/${workflow}@refs/heads/main` &&
    commitPattern.test(env.GITHUB_SHA ?? '') && validId(env.GITHUB_RUN_ID) && validId(env.GITHUB_RUN_ATTEMPT),
  'Publication evidence must be created by the release workflow on main.');
}

function publicationSource(input, env, manifestSha256) {
  return {
    schema, runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, commit: env.GITHUB_SHA,
    version: input.version, tag: input.tag, nuxt: Boolean(input.nuxt), astro: Boolean(input.astro),
    manifestSha256,
  };
}

async function writeSource(directory, source, flag) {
  await writeFile(path.join(directory, sourceFile), JSON.stringify(source, null, 2) + '\n', { flag });
}

export async function sealPublication(directory, input, env) {
  assertReleaseWorkflow(env);
  const { manifest } = await readVerifiedTarballs(directory, input.version);
  await assertReleaseVerification(directory, input, manifest);
  const source = publicationSource(input, env, createHash('sha256').update(manifest).digest('hex'));
  await writeSource(directory, source, 'wx');
  return source;
}

async function readPublication(directory, { run, artifact }, runId, artifactId) {
  assert.equal(String(artifact.id), artifactId, 'The downloaded artifact differs from the release run artifact.');
  const source = JSON.parse(await readFile(path.join(directory, sourceFile), 'utf8'));
  assert.ok(source?.schema === schema && source.runId === runId && source.commit === run.head_sha &&
    typeof source.attempt === 'string' && validId(source.attempt) && Number(source.attempt) <= run.run_attempt &&
    typeof source.nuxt === 'boolean' && typeof source.astro === 'boolean' && digestPattern.test(source.manifestSha256 ?? ''),
  'Invalid publication evidence for the original run and source commit.');
  const input = releaseInput(['--version', source.version, '--tag', source.tag,
    ...(source.nuxt ? ['--nuxt'] : []), ...(source.astro ? ['--astro'] : [])], { allowNuxt: true, allowAstro: true });
  assert.equal(input.tag, source.tag, 'The original publication tag is required.');
  assert.equal(artifact.name, `saylo-npm-${input.version}`, 'The artifact version differs from the original publication.');
  return { source, input };
}

async function completedReleaseJob(runId, attempt, read) {
  const { jobs } = await read(`runs/${runId}/attempts/${attempt}/jobs`);
  return jobs.find(job => job.name === 'release' && job.status === 'completed');
}

function stepConclusion(job, name) {
  return job?.steps?.find(step => step.name === name)?.conclusion;
}

export async function checkPublication(directory, runId, artifactId, read, verify = verifyPublishedArtifacts) {
  const original = await locatePublication(runId, read);
  const { source, input } = await readPublication(directory, original, runId, artifactId);
  const job = await completedReleaseJob(runId, source.attempt, read);
  assert.equal(stepConclusion(job, publishStep), 'success', 'The original release attempt did not finish publishing.');
  const result = await verify(input, directory, { expectedManifestSha256: source.manifestSha256 });
  return { source, ...result };
}

async function locateResume(runId, env, read) {
  assertReleaseWorkflow(env);
  assert.notEqual(runId, env.GITHUB_RUN_ID, 'Start a new release run to resume publication.');
  const original = await locatePublication(runId, read);
  assert.equal(original.run.status, 'completed', 'Wait for the original release run to finish.');
  assert.equal(original.run.head_sha, env.GITHUB_SHA, 'Resume from the original release commit on main.');
  return original;
}

export async function resumePublication(directory, runId, artifactId, expected, env, read) {
  const original = await locateResume(runId, env, read);
  const { source, input } = await readPublication(directory, original, runId, artifactId);
  assert.equal(input.version, expected.version, 'Resume requires the original release version.');
  assert.equal(input.tag, expected.tag, 'Resume requires the original dist-tag.');
  assert.equal(Boolean(input.nuxt), Boolean(expected.nuxt), 'Resume requires the original Nuxt profile.');
  assert.equal(Boolean(input.astro), Boolean(expected.astro), 'Resume requires the original Astro profile.');
  const job = await completedReleaseJob(runId, source.attempt, read);
  assert.ok((stepConclusion(job, verifyStep) === 'success' || stepConclusion(job, resumeStep) === 'success') &&
    stepConclusion(job, uploadStep) === 'success', 'The original release attempt did not verify and upload its artifacts.');
  assert.ok(['failure', 'cancelled'].includes(stepConclusion(job, publishStep)),
    'Resume requires a failed or cancelled publish step. For completed publication, use public npm verification.');

  const { manifest } = await readVerifiedTarballs(directory, input.version);
  assert.equal(createHash('sha256').update(manifest).digest('hex'), source.manifestSha256,
    'Resume requires the original tarball manifest.');
  await assertReleaseVerification(directory, input, manifest);
  const resumed = publicationSource(input, env, source.manifestSha256);
  // Only the downloaded copy's run envelope changes. Its tarballs and verification records stay byte-for-byte.
  await writeSource(directory, resumed, 'w');
  return { original: source, source: resumed };
}

async function main([command, directory, ...args], env) {
  if (command === 'seal') {
    const input = releaseInput(args, { allowNuxt: true, allowAstro: true });
    assert.equal(input.publish, false);
    const source = await sealPublication(path.resolve(directory), input, env);
    await appendFile(env.GITHUB_OUTPUT, `manifest_sha256=${source.manifestSha256}\n`);
    return;
  }
  const read = githubReader(env.GH_TOKEN);
  if (command === 'locate') {
    const { artifact } = await locatePublication(env.RELEASE_RUN_ID, read);
    await appendFile(env.GITHUB_OUTPUT, `artifact_id=${artifact.id}\n`);
    return;
  }
  if (command === 'locate-resume') {
    const { artifact } = await locateResume(env.RELEASE_RESUME_RUN_ID, env, read);
    await appendFile(env.GITHUB_OUTPUT, `artifact_id=${artifact.id}\n`);
    return;
  }
  if (command === 'resume') {
    const expected = releaseInput(args, { allowNuxt: true, allowAstro: true });
    assert.equal(expected.publish, false);
    const { original, source } = await resumePublication(path.resolve(directory), env.RELEASE_RESUME_RUN_ID,
      env.RELEASE_ARTIFACT_ID, expected, env, read);
    await appendFile(env.GITHUB_OUTPUT, `manifest_sha256=${source.manifestSha256}\n`);
    await appendFile(env.GITHUB_STEP_SUMMARY, [
      '## Resumed npm publication', '',
      `- Verified source run: \`${original.runId}\` attempt \`${original.attempt}\``,
      `- Source commit: \`${source.commit}\``,
      `- Manifest SHA-256: \`${source.manifestSha256}\``, '', '',
    ].join('\n'));
    return;
  }
  assert.equal(command, 'verify');
  const { source, outcome, exitCode } = await checkPublication(path.resolve(directory), env.RELEASE_RUN_ID, env.RELEASE_ARTIFACT_ID, read);
  await appendFile(env.GITHUB_STEP_SUMMARY, [
    '## Public npm verification', '',
    `- Result: **${outcome}**`,
    `- Release: \`${source.version}\` (\`${source.tag}\`)`,
    `- Original run: \`${source.runId}\` attempt \`${source.attempt}\``,
    `- Source commit: \`${source.commit}\``,
    `- Manifest SHA-256: \`${source.manifestSha256}\``,
    '', '',
  ].join('\n'));
  process.exitCode = exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv.slice(2), process.env);
