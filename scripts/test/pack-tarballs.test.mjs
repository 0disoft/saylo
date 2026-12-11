import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { packageIds } from '../release-check.mjs';
import { copyVerifiedTarballs } from '../pack-tarballs.mjs';
import { assertReleaseVerification, astroVerificationFile, browserReportFile, nuxtVerificationFile, releaseVerificationFile,
  verifyReleaseArtifacts } from '../release-artifacts.mjs';
import { expectedSvelteKitChecks } from '../pack-fixtures/sveltekit-scenario.mjs';
import { candidateCheckpoint, sha256 } from '../release-candidate-progress.mjs';
import { checkPublication, locatePublication, resumePublication, sealPublication } from '../release-publication.mjs';
import { verifyPublishedArtifacts } from '../verify-published-release.mjs';

async function fixture(t, version = '0.1.0-alpha.5') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-tarballs-'));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('saylo-tarballs-'));
    await rm(root, { recursive: true, force: true });
  });
  const destination = path.join(root, 'consumer');
  await mkdir(destination);
  const packs = [];
  for (const id of packageIds) {
    const bytes = Buffer.from(`frozen ${id}`);
    const filename = `0disoft-saylo-${id}-${version}.tgz`;
    packs.push({ name: `@0disoft/saylo-${id}`, version, filename,
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` });
    await writeFile(path.join(root, filename), bytes);
  }
  const manifest = async () => writeFile(path.join(root, 'manifest.json'), JSON.stringify(packs));
  await manifest();
  return { root, destination, packs, manifest };
}

test('a completed publication can resume public verification with the original artifacts after a run retry', async t => {
  const version = '1.30.0';
  const f = await fixture(t, version);
  const input = { version, tag: 'latest', publish: false, nuxt: true, astro: true };
  const repo = { full_name: '0disoft/saylo' };
  const run = { id: 130, path: '.github/workflows/release.yml', event: 'workflow_dispatch', head_branch: 'main',
    repository: repo, head_repository: repo, head_sha: 'a'.repeat(40), run_attempt: 2 };
  const artifact = { id: 230, name: 'saylo-npm-1.30.0', expired: false,
    workflow_run: { id: run.id, head_sha: run.head_sha, head_branch: 'main' } };
  const release = { name: 'release', status: 'completed',
    steps: [{ name: 'Publish verified artifacts through OIDC', conclusion: 'success' }] };
  const records = {
    'runs/130': run,
    'runs/130/artifacts?per_page=100': { total_count: 1, artifacts: [artifact] },
    'runs/130/attempts/1/jobs': { jobs: [release] },
  };
  const read = async endpoint => {
    assert.ok(Object.hasOwn(records, endpoint), endpoint);
    return records[endpoint];
  };
  const manifestSha256 = createHash('sha256').update(await readFile(path.join(f.root, 'manifest.json'))).digest('hex');
  const checks = expectedSvelteKitChecks({ richChecks: true, supportChecks: true });
  await verifyReleaseArtifacts({ directory: f.root, input, async check(name) {
    if (name !== 'pack-sveltekit') return;
    await writeFile(path.join(f.root, browserReportFile), JSON.stringify({
      schema: 'saylo.sveltekit-browser-verification/v1', version, manifestSha256, browsers: [
        { engine: 'chromium', userAgent: 'HeadlessChrome/150.0', checks },
        { engine: 'firefox', userAgent: 'Firefox/150.0', checks },
      ],
    }));
  } });
  await sealPublication(f.root, input, {
    GITHUB_REPOSITORY: repo.full_name, GITHUB_WORKFLOW_REF: `${repo.full_name}/${run.path}@refs/heads/main`,
    GITHUB_SHA: run.head_sha, GITHUB_RUN_ID: '130', GITHUB_RUN_ATTEMPT: '1',
  });
  const sourcePath = path.join(f.root, 'publication-source.json');
  const source = JSON.parse(await readFile(sourcePath, 'utf8'));
  assert.equal(source.manifestSha256, manifestSha256);
  assert.deepEqual(await locatePublication('130', read), { run, artifact });

  let registryChecks = 0;
  let registryStatus = 'unconfirmed';
  const verify = (options, directory, gate) => {
    assert.deepEqual(options, input);
    return verifyPublishedArtifacts(options, directory, { ...gate, async verify(packs, tag) {
      registryChecks++;
      assert.deepEqual(packs, f.packs);
      assert.equal(tag, 'latest');
      return packs.map(({ name }) => ({ name, status: registryStatus }));
    } });
  };
  const resume = () => checkPublication(f.root, '130', '230', read, verify);
  assert.equal((await resume()).exitCode, 2);
  registryStatus = 'verified';
  const completed = await resume();
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.source.attempt, '1');

  await assert.rejects(checkPublication(f.root, '130', '999', read, verify), /downloaded artifact differs/);
  artifact.expired = true;
  await assert.rejects(resume(), /artifact expired/);
  artifact.expired = false;
  release.steps[0].conclusion = 'skipped';
  await assert.rejects(resume(), /did not finish publishing/);
  release.steps[0].conclusion = 'success';
  await writeFile(sourcePath, JSON.stringify({ ...source, commit: 'b'.repeat(40) }));
  await assert.rejects(resume(), /original run and source commit/);
  await writeFile(sourcePath, JSON.stringify({ ...source, manifestSha256: 'b'.repeat(64) }));
  await assert.rejects(resume(), /requires the original tarball manifest/);
  assert.equal(registryChecks, 2);
});

test('an interrupted publish resumes from the verified upload and binds the new attempt to the same bytes', async t => {
  const f = await fixture(t);
  const version = f.packs[0].version;
  const input = { version, tag: 'alpha', publish: false, nuxt: true, astro: true };
  const repo = { full_name: '0disoft/saylo' };
  const head = 'a'.repeat(40);
  const env = { GITHUB_REPOSITORY: repo.full_name,
    GITHUB_WORKFLOW_REF: '0disoft/saylo/.github/workflows/release.yml@refs/heads/main',
    GITHUB_SHA: head, GITHUB_RUN_ID: '439', GITHUB_RUN_ATTEMPT: '1' };
  const run = { id: 438, path: '.github/workflows/release.yml', event: 'workflow_dispatch', head_branch: 'main',
    repository: repo, head_repository: repo, head_sha: head, status: 'completed', run_attempt: 2 };
  const artifact = { id: 534, name: 'saylo-npm-' + version, expired: false,
    workflow_run: { id: run.id, head_sha: head, head_branch: 'main' } };
  const verified = { name: 'Verify one set of release tarballs with the selected consumers', conclusion: 'success' };
  const upload = { name: 'Upload verified release artifacts', conclusion: 'success' };
  const publish = { name: 'Publish verified artifacts through OIDC', conclusion: 'failure' };
  const job = { name: 'release', status: 'completed', steps: [verified, upload, publish] };
  const records = {
    'runs/438': run,
    'runs/438/artifacts?per_page=100': { total_count: 1, artifacts: [artifact] },
    'runs/438/attempts/2/jobs': { jobs: [job] },
  };
  const read = async endpoint => {
    assert.ok(Object.hasOwn(records, endpoint), endpoint);
    return records[endpoint];
  };
  await verifyReleaseArtifacts({ directory: f.root, input, async check() {} });
  const original = await sealPublication(f.root, input, { ...env, GITHUB_RUN_ID: '438', GITHUB_RUN_ATTEMPT: '2' });
  const proofPath = path.join(f.root, astroVerificationFile);
  const sourcePath = path.join(f.root, 'publication-source.json');
  const originalBytes = await readFile(sourcePath);
  const proofs = [releaseVerificationFile, nuxtVerificationFile, astroVerificationFile, 'manifest.json',
    ...f.packs.map(pack => pack.filename)];
  const contents = await Promise.all(proofs.map(file => readFile(path.join(f.root, file))));
  const resume = (expected = input, execution = env, id = '534') =>
    resumePublication(f.root, '438', id, expected, execution, read);

  await assert.rejects(resume({ ...input, version: '0.2.0-alpha.5' }), /original release version/);
  await assert.rejects(resume({ ...input, tag: 'next' }), /original dist-tag/);
  await assert.rejects(resume({ ...input, nuxt: false }), /original Nuxt profile/);
  await assert.rejects(resume({ ...input, astro: false }), /original Astro profile/);
  await assert.rejects(resume(input, { ...env, GITHUB_SHA: 'b'.repeat(40) }), /original release commit/);
  await assert.rejects(resume(input, { ...env, GITHUB_RUN_ID: '438' }), /new release run/);
  await assert.rejects(resume(input, env, '999'), /downloaded artifact differs/);
  run.status = 'in_progress';
  await assert.rejects(resume(), /finish/);
  run.status = 'completed';
  upload.conclusion = 'skipped';
  await assert.rejects(resume(), /verify and upload/);
  upload.conclusion = 'success';
  publish.conclusion = 'success';
  await assert.rejects(resume(), /use public npm verification/);
  publish.conclusion = 'failure';
  await assert.rejects(checkPublication(f.root, '438', '534', read), /did not finish publishing/);

  await writeFile(proofPath, '{}');
  await assert.rejects(resume(), /Astro verification differs/);
  await writeFile(proofPath, contents[2]);
  const tarball = path.join(f.root, f.packs.at(-1).filename);
  await writeFile(tarball, 'changed');
  await assert.rejects(resume(), /integrity differs/);
  await writeFile(tarball, contents.at(-1));
  await writeFile(path.join(f.root, 'manifest.json'), Buffer.concat([contents[3], Buffer.from(' ')]));
  await assert.rejects(resume(), /original tarball manifest/);
  await writeFile(path.join(f.root, 'manifest.json'), contents[3]);
  assert.deepEqual(await readFile(sourcePath), originalBytes);

  const { source } = await resume();
  assert.deepEqual(source, { ...original, runId: '439', attempt: '1' });
  assert.deepEqual(JSON.parse(await readFile(sourcePath, 'utf8')), source);
  assert.deepEqual(await Promise.all(proofs.map(file => readFile(path.join(f.root, file)))), contents);

  records['runs/439'] = { ...run, id: 439, run_attempt: 1 };
  records['runs/439/artifacts?per_page=100'] = { total_count: 1, artifacts: [
    { ...artifact, id: 535, workflow_run: { ...artifact.workflow_run, id: 439 } },
  ] };
  const resumedJob = { ...job, steps: [{ name: 'Verify original artifacts for publication resume', conclusion: 'success' }, upload, publish] };
  records['runs/439/attempts/1/jobs'] = { jobs: [resumedJob] };
  const again = await resumePublication(f.root, '439', '535', input, { ...env, GITHUB_RUN_ID: '440' }, read);
  assert.deepEqual(again.source, { ...source, runId: '440' });
  await writeFile(sourcePath, JSON.stringify(source));
  publish.conclusion = 'success';
  const result = await checkPublication(f.root, '439', '535', read, async (options, directory, gate) => {
    assert.deepEqual(options, input);
    assert.equal(directory, f.root);
    assert.equal(gate.expectedManifestSha256, original.manifestSha256);
    return { exitCode: 0 };
  });
  assert.equal(result.exitCode, 0);
});

test('publication restarts skip packages already written and reject conflicting registry state before any write', async t => {
  const f = await fixture(t);
  const version = f.packs[0].version, tag = 'alpha';
  const artifacts = path.join(f.root, '.release', 'npm');
  const scriptDir = path.join(f.root, 'scripts'), support = path.join(scriptDir, 'pack-fixtures');
  await Promise.all([mkdir(artifacts, { recursive: true }), mkdir(support, { recursive: true }),
    ...packageIds.map(id => mkdir(path.join(f.root, 'packages', id), { recursive: true }))]);
  const copy = (name, file) => copyFile(new URL(name, import.meta.url), file);
  await Promise.all([
    writeFile(path.join(f.root, 'package.json'), '{"private":true}'),
    ...['release-publish.mjs', 'release-check.mjs', 'pack-tarballs.mjs', 'release-artifacts.mjs', 'registry-release.mjs']
      .map(file => copy('../' + file, path.join(scriptDir, file))),
    copy('../pack-fixtures/sveltekit-scenario.mjs', path.join(support, 'sveltekit-scenario.mjs')),
    ...[f.root, ...packageIds.map(id => path.join(f.root, 'packages', id))].flatMap(directory =>
      ['LICENSE', 'NOTICE'].map(file => copy('../../' + file, path.join(directory, file)))),
    ...packageIds.map(id => writeFile(path.join(f.root, 'packages', id, 'package.json'), JSON.stringify({
      name: '@0disoft/saylo-' + id, version, license: 'Apache-2.0', engines: { node: '24.x' },
      publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/', tag },
    }))),
    ...['manifest.json', ...f.packs.map(pack => pack.filename)].map(file =>
      copyFile(path.join(f.root, file), path.join(artifacts, file))),
  ]);
  const proof = await verifyReleaseArtifacts({ directory: artifacts, input: { version, tag }, async check() {} });
  const file = path.join(f.root, 'registry.json');
  const boundary = new URL('./helpers/publication-fixture.mjs', import.meta.url);
  const exec = promisify(execFile);
  const publish = () => exec(process.execPath, ['--import', boundary.href, path.join(scriptDir, 'release-publish.mjs'),
    '--version', version, '--tag', tag, '--publish'], { cwd: f.root, windowsHide: true, timeout: 15000, env: {
    SystemRoot: process.env.SystemRoot, Path: process.env.Path, TMP: f.destination, TEMP: f.destination, TMPDIR: f.destination,
    GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: '0disoft/saylo', GITHUB_REF: 'refs/heads/main',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'fixture-only', NPM_CONFIG_PROVENANCE: 'false', npm_execpath: fileURLToPath(boundary),
    RELEASE_MANIFEST_SHA256: sha256(proof.manifest), SAYLO_TEST_PUBLICATION_STATE: file,
  } });
  const state = { version, tag, packs: f.packs, events: [], published: {} };
  const write = value => writeFile(file, JSON.stringify(value));
  const read = async () => JSON.parse(await readFile(file, 'utf8'));
  const lookups = f.packs.map(pack => ['lookup', pack.name]);
  const submissions = (...packs) => packs.map(pack => ['publish', pack.name]);
  const last = f.packs.at(-1);
  for (const [stored, message] of [
    [{ integrity: 'sha512-incompatible', tag }, /already exists with different bytes/],
    [{ integrity: last.integrity, tag: 'next' }, /existing version has a different dist-tag/],
  ]) {
    await write({ ...state, published: { [last.name]: stored } });
    await assert.rejects(publish(), message);
    assert.deepEqual((await read()).events, lookups);
    assert.deepEqual(await readdir(f.destination), []);
  }

  const [already, react, svelte, vue, failed, vite] = f.packs;
  await write({ ...state, published: { [already.name]: { integrity: already.integrity, tag } }, failOnce: failed.name });
  await assert.rejects(publish(), /Simulated publish interruption/);
  const partial = await read();
  assert.deepEqual(partial.events, [...lookups, ...submissions(react, svelte, vue, failed)]);
  assert.deepEqual(Object.keys(partial.published), [already, react, svelte, vue].map(pack => pack.name));
  assert.deepEqual(await readdir(f.destination), []);

  await write({ ...partial, events: [] });
  await publish();
  const complete = await read();
  assert.deepEqual(complete.events, [...lookups, ...submissions(failed, vite)]);
  assert.deepEqual(complete.published, Object.fromEntries(f.packs.map(pack => [pack.name, { integrity: pack.integrity, tag }])));
  assert.deepEqual(await readdir(f.destination), []);
});

test('copies exactly the verified artifacts without repacking or changing the input manifest', async t => {
  const f = await fixture(t);
  const before = await readFile(path.join(f.root, 'manifest.json'), 'utf8');
  assert.deepEqual(await copyVerifiedTarballs(f.root, f.destination), f.packs);
  for (const pack of f.packs) assert.deepEqual(await readFile(path.join(f.destination, pack.filename)),
    await readFile(path.join(f.root, pack.filename)));
  assert.equal(await readFile(path.join(f.root, 'manifest.json'), 'utf8'), before);
});

test('a requested consumer manifest digest is checked before copying any artifact', async t => {
  const f = await fixture(t);
  const manifest = await readFile(path.join(f.root, 'manifest.json'));
  const expectedSha256 = createHash('sha256').update(manifest).digest('hex');
  await writeFile(path.join(f.root, 'manifest.json'), Buffer.concat([manifest, Buffer.from('\n')]));
  await assert.rejects(copyVerifiedTarballs(f.root, f.destination, expectedSha256), /manifest differs/);
  assert.deepEqual(await readdir(f.destination), []);
  await writeFile(path.join(f.root, 'manifest.json'), manifest);
  assert.deepEqual(await copyVerifiedTarballs(f.root, f.destination, expectedSha256), f.packs);
});

test('the Nuxt profile uses the same tarballs and requires its own matching verification', async t => {
  const f = await fixture(t);
  const standard = { version: f.packs[0].version, tag: 'alpha' };
  const input = { ...standard, nuxt: true };
  const previous = await verifyReleaseArtifacts({ directory: f.root, input: standard, async check() {} });
  assert.equal(Object.hasOwn(previous, 'nuxtRecord'), false);
  await assert.rejects(assertReleaseVerification(f.root, input, previous.manifest), /before publishing with the Nuxt profile/);

  const calls = [];
  const result = await verifyReleaseArtifacts({ directory: f.root, input, browser: 'test-chrome',
    async check(name, args, runner) { calls.push([name, args, runner]); } });
  const sha = createHash('sha256').update(result.manifest).digest('hex');
  assert.deepEqual(calls.map(([name]) => name), ['pack', 'pack-sveltekit', 'pack-nuxt', 'publish-plan']);
  assert.deepEqual(calls[2], ['pack-nuxt', ['scripts/pack-nuxt.mjs', '--tarballs-dir', f.root,
    '--manifest-sha256', sha, '--browser', 'test-chrome'], 'node']);
  assert.equal(calls[3][1].at(-1), '--nuxt');
  assert.equal(result.record, previous.record);
  await assertReleaseVerification(f.root, input, result.manifest);

  const filename = path.join(f.root, nuxtVerificationFile);
  assert.equal(await readFile(filename, 'utf8'), result.nuxtRecord);
  const consumer = JSON.parse(result.nuxtRecord);
  await writeFile(filename, JSON.stringify({ ...consumer, manifestSha256: '0'.repeat(64) }));
  await assert.rejects(assertReleaseVerification(f.root, input, result.manifest), /Nuxt verification differs/);
  await assertReleaseVerification(f.root, standard, result.manifest);
});

test('a failed Nuxt check clears stale proofs and prevents the publication dry run', async t => {
  const f = await fixture(t), input = { version: f.packs[0].version, tag: 'alpha', nuxt: true };
  await verifyReleaseArtifacts({ directory: f.root, input, async check() {} });
  const calls = [];
  await assert.rejects(verifyReleaseArtifacts({ directory: f.root, input, async check(name) {
    calls.push(name);
    if (name === 'pack-nuxt') throw new Error('Nuxt rejected release');
  } }), /Nuxt rejected release/);
  assert.deepEqual(calls, ['pack', 'pack-sveltekit', 'pack-nuxt']);
  await assert.rejects(readFile(path.join(f.root, releaseVerificationFile)), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(f.root, nuxtVerificationFile)), { code: 'ENOENT' });
});

test('standard revalidation removes an earlier Nuxt proof', async t => {
  const f = await fixture(t), input = { version: f.packs[0].version, tag: 'alpha' };
  await verifyReleaseArtifacts({ directory: f.root, input: { ...input, nuxt: true }, async check() {} });
  const standard = await verifyReleaseArtifacts({ directory: f.root, input, async check() {} });
  await assertReleaseVerification(f.root, input, standard.manifest);
  await assert.rejects(readFile(path.join(f.root, nuxtVerificationFile)), { code: 'ENOENT' });
});

test('Astro uses the frozen manifest and can be required together with Nuxt', async t => {
  const f = await fixture(t);
  const input = { version: f.packs[0].version, tag: 'alpha', nuxt: true, astro: true };
  const calls = [];
  const result = await verifyReleaseArtifacts({ directory: f.root, input,
    async check(name, args, runner) { calls.push([name, args, runner]); } });
  const digest = createHash('sha256').update(result.manifest).digest('hex');
  assert.deepEqual(calls.map(([name]) => name), ['pack', 'pack-sveltekit', 'pack-nuxt', 'pack-astro', 'publish-plan']);
  assert.deepEqual(calls[3], ['pack-astro', ['scripts/verify-astro-starter.mjs', '--tarballs-dir', f.root,
    '--manifest-sha256', digest], 'node']);
  assert.deepEqual(calls[4][1].slice(-2), ['--nuxt', '--astro']);
  assert.equal(await readFile(path.join(f.root, astroVerificationFile), 'utf8'), result.astroRecord);
  await assertReleaseVerification(f.root, input, result.manifest);
  await assert.rejects(verifyReleaseArtifacts({ directory: f.root, input, async check(name) {
    if (name === 'pack-astro') throw new Error('Astro rejected release');
  } }), /Astro rejected release/);
  for (const filename of [releaseVerificationFile, nuxtVerificationFile, astroVerificationFile])
    await assert.rejects(readFile(path.join(f.root, filename)), { code: 'ENOENT' });
});

test('selecting Astro packages checks the complete manifest before copying only the selected files', async t => {
  const f = await fixture(t);
  const names = ['core', 'vite', 'typegen'].map(id => `@0disoft/saylo-${id}`);
  const selected = f.packs.filter(pack => names.includes(pack.name));
  const vue = f.packs.find(pack => pack.name === '@0disoft/saylo-vue');
  const file = path.join(f.root, vue.filename);
  const bytes = await readFile(file);
  await writeFile(file, 'changed');
  await assert.rejects(copyVerifiedTarballs(f.root, f.destination, undefined, names), /integrity differs/);
  assert.deepEqual(await readdir(f.destination), []);
  await writeFile(file, bytes);
  assert.deepEqual(await copyVerifiedTarballs(f.root, f.destination, undefined, names), selected);
  assert.deepEqual((await readdir(f.destination)).sort(), selected.map(pack => pack.filename).sort());
});

test('rejects corrupted artifacts before copying any packages', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, f.packs.at(-1).filename), 'changed');
  await assert.rejects(copyVerifiedTarballs(f.root, f.destination), /integrity differs/);
  assert.deepEqual(await readdir(f.destination), []);
});

test('rejects missing or duplicate packages, mixed versions and path overrides', async t => {
  const f = await fixture(t), original = structuredClone(f.packs);
  for (const change of [packs => packs.pop(), packs => { packs[1] = packs[0]; },
    packs => { packs[0].version = '0.1.0-alpha.4'; },
    packs => { packs[0].filename = '../outside.tgz'; }]) {
    f.packs.splice(0, f.packs.length, ...structuredClone(original));
    change(f.packs); await f.manifest();
    await assert.rejects(copyVerifiedTarballs(f.root, f.destination));
    assert.deepEqual(await readdir(f.destination), []);
  }
});

test('the shared release path packs once and seals the manifest checked by both consumers and the dry run', async t => {
  const f = await fixture(t), input = { version: f.packs[0].version, tag: 'alpha' };
  const calls = [];
  const result = await verifyReleaseArtifacts({ directory: f.root, input, browser: 'test-chrome',
    async check(name, args) { calls.push([name, ...args]); } });
  assert.deepEqual(calls, [
    ['pack', 'scripts/pack-smoke.mjs', '--save-release'],
    ['pack-sveltekit', 'scripts/pack-sveltekit.mjs', '--tarballs-dir', f.root, '--browser', 'test-chrome'],
    ['publish-plan', 'run', 'release:publish', '--', '--version', input.version, '--tag', input.tag],
  ]);
  assert.deepEqual(result.packs, f.packs);
  await assertReleaseVerification(f.root, input, result.manifest);
  await assert.rejects(assertReleaseVerification(f.root, { ...input, tag: 'next' }, result.manifest), /differs/);
});

test('a failed consumer check invalidates the previous seal and prevents the publication dry run', async t => {
  const f = await fixture(t), input = { version: f.packs[0].version, tag: 'alpha' };
  const previous = await verifyReleaseArtifacts({ directory: f.root, input, async check() {} });
  const calls = [];
  await assert.rejects(verifyReleaseArtifacts({ directory: f.root, input, async check(name) {
    calls.push(name);
    if (name === 'pack-sveltekit') throw new Error('SvelteKit rejected release');
  } }), /SvelteKit rejected release/);
  assert.deepEqual(calls, ['pack', 'pack-sveltekit']);
  await assert.rejects(assertReleaseVerification(f.root, input, previous.manifest), /Run release:verify-artifacts/);
});

test('1.19 seals the same candidate with both browser results and rejects missing or altered upgrade evidence', async t => {
  const f = await fixture(t, '1.19.0');
  const input = { version: '1.19.0', tag: 'latest' };
  const checks = expectedSvelteKitChecks({ richChecks: true, supportChecks: true });
  const browsers = [
    { engine: 'chromium', userAgent: 'HeadlessChrome/150.0', checks },
    { engine: 'firefox', userAgent: 'Firefox/150.0', checks },
  ];
  const manifest = await readFile(path.join(f.root, 'manifest.json'));
  const manifestSha256 = createHash('sha256').update(manifest).digest('hex');
  const proof = { schema: 'saylo.sveltekit-browser-verification/v1', version: input.version, manifestSha256, browsers };
  const reportFile = path.join(f.root, browserReportFile);
  const expect = ['scripts/pack-sveltekit.mjs', '--tarballs-dir', f.root, '--manifest-sha256', manifestSha256,
    '--with-firefox', '--browser-report', reportFile];
  const check = browserProof => async (name, args) => {
    if (name === 'pack-sveltekit') {
      assert.deepEqual(args, expect);
      await writeFile(reportFile, JSON.stringify(browserProof));
    }
  };
  const valid = await verifyReleaseArtifacts({ directory: f.root, input, check: check(proof) });
  const evidence = JSON.parse(valid.record).compatibility;
  assert.equal(evidence.baseline, '1.9.0');
  assert.ok(evidence.checks.includes('consumer-0.1.4') && evidence.checks.includes('consumer-1.9.0'));
  assert.deepEqual(await readFile(reportFile, 'utf8'), valid.browserRecord);
  await assertReleaseVerification(f.root, input, manifest);
  await writeFile(reportFile, JSON.stringify({ ...proof, browsers: [{ ...browsers[0], userAgent: 'Chrome/151.0' }, browsers[1]] }));
  await assert.rejects(assertReleaseVerification(f.root, input, manifest), /differs from the verified artifacts/);
  await assert.rejects(verifyReleaseArtifacts({ directory: f.root, input, check: check({
    ...proof, manifestSha256: '0'.repeat(64),
  }) }), /different tarball manifest/);
  await assert.rejects(verifyReleaseArtifacts({ directory: f.root, input, check: check({ ...proof, browsers: [browsers[0]] }) }));
  await assert.rejects(verifyReleaseArtifacts({ directory: f.root, input, async check() {} }), /report is missing/);
  await assert.rejects(assertReleaseVerification(f.root, input, manifest), /Run release:verify-artifacts/);
});

test('a matching replacement manifest and tarball cannot replace the set verified by the consumers', async t => {
  const f = await fixture(t), input = { version: f.packs[0].version, tag: 'alpha' };
  const replace = async () => {
    const bytes = 'new package';
    await writeFile(path.join(f.root, f.packs[0].filename), bytes);
    f.packs[0].integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    await f.manifest();
  };
  await assert.rejects(verifyReleaseArtifacts({ directory: f.root, input, async check(name) {
    if (name === 'pack-sveltekit') await replace();
  } }), /manifest changed after consumer verification/);
  await assert.rejects(readFile(path.join(f.root, releaseVerificationFile)), { code: 'ENOENT' });
  const approved = await verifyReleaseArtifacts({ directory: f.root, input, async check() {} });
  await writeFile(path.join(f.root, 'manifest.json'), Buffer.concat([approved.manifest, Buffer.from('\n')]));
  const changed = await readFile(path.join(f.root, 'manifest.json'));
  await assert.rejects(assertReleaseVerification(f.root, input, changed), /differs/);
});

test('candidate resume pins the pack, reruns unfinished checks and seals the same v1 records', async t => {
  const version = '1.40.0';
  const f = await fixture(t, version);
  const input = { version, tag: 'latest', nuxt: true, astro: true };
  const identity = { ...input, sourceCommit: 'a'.repeat(40), toolchain: { node: 'v24.0.0', npm: '11.0.0' } };
  const manifest = await readFile(path.join(f.root, 'manifest.json'));
  const browserFile = path.join(f.root, browserReportFile);
  const browserChecks = expectedSvelteKitChecks({ richChecks: true, supportChecks: true });
  const calls = [];

  async function attempt(previous, { failAstro = false, fingerprint = identity } = {}) {
    const output = await mkdtemp(path.join(f.root, 'validation-'));
    const checks = [];
    const checkpoint = await candidateCheckpoint({ output, previous, identity: fingerprint, checks });
    async function check(name, args = [], runner = 'npm') {
      calls.push(name);
      if (name === 'pack-astro' && failAstro) throw new Error('Astro interrupted');
      if (name === 'pack-sveltekit') await writeFile(browserFile, JSON.stringify({
        schema: 'saylo.sveltekit-browser-verification/v1', version, manifestSha256: sha256(manifest), browsers: [
          { engine: 'chromium', userAgent: 'HeadlessChrome/150.0', checks: browserChecks },
          { engine: 'firefox', userAgent: 'Firefox/150.0', checks: browserChecks },
        ],
      }), { flag: 'wx' });
      await writeFile(path.join(output, `${name}.log`), `${name} completed`);
      checks.push({ name, command: [runner, ...args], exitCode: 0, durationMs: 1 });
    }
    if (!previous) for (const name of ['install', 'check', 'release-metadata']) await check(name);
    return { output, checks, run: () => verifyReleaseArtifacts({ directory: f.root, input, check, checkpoint }) };
  }

  const first = await attempt(undefined, { failAstro: true });
  await assert.rejects(first.run(), /Astro interrupted/);
  assert.deepEqual(calls, ['install', 'check', 'release-metadata', 'pack', 'pack-sveltekit', 'pack-nuxt', 'pack-astro']);
  await assert.rejects(readFile(path.join(f.root, releaseVerificationFile)), { code: 'ENOENT' });
  await assert.rejects(attempt(first.output, { fingerprint: { ...identity, astro: false } }), /verification options changed/);
  await assert.rejects(attempt(first.output, { fingerprint: { ...identity, toolchain: { node: 'v24.1.0' } } }), /toolchain/);

  calls.length = 0;
  const second = await attempt(first.output);
  const release = await second.run();
  assert.deepEqual(calls, ['pack-astro', 'publish-plan']);
  assert.deepEqual(second.checks.map(check => check.name),
    ['install', 'check', 'release-metadata', 'pack', 'pack-sveltekit', 'pack-nuxt', 'pack-astro', 'publish-plan']);
  assert.deepEqual(release.manifest, manifest);
  await assertReleaseVerification(f.root, input, manifest);

  await writeFile(browserFile, 'stale browser evidence');
  await writeFile(path.join(second.output, 'pack-nuxt.log'), 'stale log');
  calls.length = 0;
  const third = await attempt(second.output);
  await third.run();
  assert.deepEqual(calls, ['pack-sveltekit', 'pack-nuxt', 'publish-plan']);
  await assertReleaseVerification(f.root, input, manifest);

  await writeFile(path.join(f.root, 'manifest.json'), Buffer.concat([manifest, Buffer.from('\n')]));
  calls.length = 0;
  const changed = await attempt(third.output);
  await assert.rejects(changed.run(), /tarball manifest changed/);
  assert.deepEqual(calls, []);
  await writeFile(path.join(f.root, 'manifest.json'), manifest);
  await writeFile(path.join(f.root, f.packs[0].filename), 'changed tarball');
  const corrupt = await attempt(third.output);
  await assert.rejects(corrupt.run(), /integrity differs/);
  assert.deepEqual(calls, []);
});
