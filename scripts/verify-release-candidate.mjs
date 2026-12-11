import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { releaseInput } from './release-check.mjs';
import { inspectCandidateSource } from './release-candidate-source.mjs';
import { findReleaseBrowser } from './release-browser-paths.mjs';
import { candidateCheckpoint, sha256, withCandidateLock, writeCandidateJson } from './release-candidate-progress.mjs';
import { astroVerificationFile, browserReportFile, nuxtVerificationFile, releaseVerificationFile,
  requiresUpgradeProof, verifyReleaseArtifacts } from './release-artifacts.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
const verifierFiles = ['verify-release-candidate.mjs', 'release-artifacts.mjs', 'release-browser-paths.mjs',
  'release-candidate-progress.mjs', 'release-candidate-source.mjs'];
const { values } = parseArgs({ options: { candidate: { type: 'string' }, browser: { type: 'string' }, nuxt: { type: 'boolean' },
  astro: { type: 'boolean' }, resume: { type: 'boolean' } } });
assert.ok(values.candidate, 'Supply --candidate with the prepared candidate directory.');
const candidate = await realpath(path.resolve(repository, values.candidate));
const parent = path.join(await realpath(repository), '.release');
assert.equal(path.dirname(candidate), parent, 'Candidate must be a direct child of .release.');
assert.ok(path.basename(candidate).startsWith('candidate-'), 'Unexpected candidate directory.');
await withCandidateLock(candidate, () => verifyCandidate(candidate));

async function toolchain(npmCli, source, version, browser, env, signal) {
  const { stdout } = await promisify(execFile)(process.execPath, [npmCli, '--version'],
    { cwd: source, env, signal, windowsHide: true });
  const consumers = ['sveltekit', ...(values.nuxt ? ['nuxt'] : []), ...(values.astro ? ['astro'] : [])];
  async function executable(engine, explicit, consumer) {
    const filename = await findReleaseBrowser(engine, explicit, { consumer, cwd: source });
    if (!filename) return null;
    const info = await stat(filename);
    return { filename, size: info.size, mtimeMs: info.mtimeMs };
  }
  const browsers = {};
  if (requiresUpgradeProof(version)) browsers.firefox = await executable('firefox', undefined, 'sveltekit');
  for (const consumer of consumers) browsers[consumer] = await executable('chromium', browser, consumer);
  return { node: process.version, npm: stdout.trim(), platform: process.platform, arch: process.arch, browsers,
    nodeOptionsSha256: sha256(env.NODE_OPTIONS ?? '') };
}

async function verifyCandidate(candidate) {
  const descriptorFile = path.join(candidate, 'candidate.json');
  const descriptor = JSON.parse(await readFile(descriptorFile, 'utf8'));
  const { version, tag } = releaseInput(['--version', descriptor.proposedVersion, '--tag', descriptor.tag]);
  assert.equal(await realpath(descriptor.destination), candidate);
  const source = path.join(candidate, 'source');
  assert.equal((await lstat(source)).isSymbolicLink(), false);
  assert.equal(await realpath(source), source);
  assert.equal(await realpath(descriptor.sourceDirectory), source);
  assert.match(descriptor.sourceCommit, /^[a-f\d]{40}$/);
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, 'Run with npm run release:candidate:verify.');
  const exec = promisify(execFile);
  const childEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.toLowerCase() !== 'npm_config_allow_scripts'));
  const browser = values.browser === undefined ? undefined : path.resolve(values.browser);
  let previous;
  if (values.resume) {
    assert.equal(typeof descriptor.validationDirectory, 'string', 'No prior verification to resume.');
    previous = await realpath(descriptor.validationDirectory);
    assert.equal(path.dirname(previous), candidate, 'Previous validation must be a direct child of the candidate.');
    assert.ok(path.basename(previous).startsWith('validation-'), 'Unexpected previous validation directory.');
  }
  const output = await mkdtemp(path.join(candidate, 'validation-'));
  const checks = [];
  const sourceArchiveSha256 = sha256(await readFile(path.join(candidate, 'source.zip')));
  const controller = new AbortController();
  const interrupt = signal => controller.abort(new Error(`Candidate validation interrupted (${signal}).`));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let started = false;
  async function start() {
    descriptor.state = 'validation running';
    descriptor.validationDirectory = output;
    delete descriptor.validationSha256;
    await writeCandidateJson(descriptorFile, descriptor);
    started = true;
  }
  async function check(name, args, runner = 'npm') {
    console.log(`[candidate] ${name} started; full output will be saved in ${output}`);
    const start = Date.now();
    const command = [runner, ...args];
    try {
      const result = await exec(process.execPath, runner === 'npm' ? [npmCli, ...args] : args, { cwd: source, env: childEnv, signal: controller.signal,
        windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      await writeFile(path.join(output, `${name}.log`), result.stdout + result.stderr);
      checks.push({ name, command, exitCode: 0, durationMs: Date.now() - start });
      console.log(`[candidate] ${name} passed (${checks.at(-1).durationMs}ms).`);
    } catch (error) {
      await writeFile(path.join(output, `${name}.log`), (error.stdout ?? '') + (error.stderr ?? ''));
      checks.push({ name, command, exitCode: error.code ?? null, durationMs: Date.now() - start });
      throw new Error(`${name} failed; inspect ${path.join(output, `${name}.log`)}`, { cause: error });
    }
  }
  try {
    if (!previous) await start();
    const inputs = await inspectCandidateSource(repository, source, descriptor.sourceCommit, version);
    const verifier = await Promise.all(verifierFiles.map(async file => sha256(await readFile(new URL(file, import.meta.url)))));
    const identity = { sourceCommit: descriptor.sourceCommit, sourceArchiveSha256, inputsSha256: sha256(JSON.stringify(inputs)),
      verifierSha256: sha256(JSON.stringify(verifier)), version, tag,
      nuxt: Boolean(values.nuxt), astro: Boolean(values.astro), browser: browser ?? null,
      toolchain: await toolchain(npmCli, source, version, browser, childEnv, controller.signal) };
    const checkpoint = await candidateCheckpoint({ output, previous, identity, checks });
    if (previous) await start();
    else {
      await check('install', ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
      await check('check', ['run', 'check']);
      await check('release-metadata', ['run', 'release:check', '--', '--version', version, '--tag', tag]);
    }
    // This output belongs to the isolated source tree, never the original .release/npm.
    const { packs: artifacts, files, manifest, record, browserRecord, nuxtRecord, astroRecord } = await verifyReleaseArtifacts({
      directory: path.join(source, '.release', 'npm'), input: { version, tag, nuxt: values.nuxt, astro: values.astro }, check, browser, checkpoint,
      async beforeSeal() {
        assert.deepEqual(await inspectCandidateSource(repository, source, descriptor.sourceCommit, version), inputs,
          'Candidate inputs changed while validating; prepare and validate a fresh snapshot.');
        assert.equal(sha256(await readFile(path.join(candidate, 'source.zip'))), sourceArchiveSha256,
          'Candidate source archive changed while validating.');
        assert.deepEqual(await toolchain(npmCli, source, version, browser, childEnv, controller.signal), identity.toolchain,
          'Candidate verification toolchain changed while validating.');
        controller.signal.throwIfAborted();
      },
    });
    for (const { filename, bytes } of files) await writeFile(path.join(output, filename), bytes, { flag: 'wx' });
    await writeFile(path.join(output, 'manifest.json'), manifest);
    await writeFile(path.join(output, releaseVerificationFile), record);
    if (browserRecord !== undefined) await writeFile(path.join(output, browserReportFile), browserRecord);
    if (nuxtRecord !== undefined) await writeFile(path.join(output, nuxtVerificationFile), nuxtRecord);
    if (astroRecord !== undefined) await writeFile(path.join(output, astroVerificationFile), astroRecord);
    const evidence = { schema: 'saylo.release-candidate-validation/v1', sourceCommit: descriptor.sourceCommit,
      proposedVersion: version, tag, sourceArchiveSha256, checkedAt: new Date().toISOString(), checks, inputs,
      artifacts, ...(browserRecord === undefined ? {} : { browserVerificationSha256: sha256(browserRecord) }),
      ...(nuxtRecord === undefined ? {} : { nuxtVerificationSha256: sha256(nuxtRecord) }),
      ...(astroRecord === undefined ? {} : { astroVerificationSha256: sha256(astroRecord) }),
      state: 'local candidate validated; not published',
      limits: ['No source version bump, push, OIDC exchange or workflow dispatch.',
        'source.zip is the original Git archive; all six public package versions and internal dependency refs use the proposed version.',
        'Publication labels describe the existing published release. Update release documentation before publication.',
        'Local JS/TS, SvelteKit SSR and HTTP catalogs used the same tarballs. Registry and assistive-technology checks are separate.'] };
    await writeFile(path.join(output, 'validation.json'), JSON.stringify(evidence, null, 2) + '\n');
    descriptor.state = evidence.state;
    descriptor.validationDirectory = output;
    descriptor.validationSha256 = sha256(await readFile(path.join(output, 'validation.json')));
    await writeCandidateJson(descriptorFile, descriptor);
    console.log(`[candidate] Verified ${artifacts.length} artifacts and saved manifest, logs and validation.json in ${output}`);
  } catch (error) {
    await writeFile(path.join(output, 'failure.json'), JSON.stringify({ proposedVersion: version, checks,
      state: 'validation failed', error: error.message }, null, 2) + '\n');
    if (started) {
      descriptor.state = 'validation failed';
      delete descriptor.validationSha256;
      await writeCandidateJson(descriptorFile, descriptor);
    }
    throw error;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
