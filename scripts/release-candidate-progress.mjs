import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';

const format = 'saylo.release-candidate-progress/v1';
const packSteps = ['install', 'check', 'release-metadata', 'pack'];
const consumerSteps = ['pack-sveltekit', 'pack-nuxt', 'pack-astro'];
const progressFile = 'artifact-progress.json';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function withCandidateLock(candidate, run) {
  const lock = path.join(candidate, 'validation.lock');
  const handle = await open(lock, 'wx').catch(error => {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Candidate is locked by another verification. Inspect ${lock} before removing a stale lock.`, { cause: error });
  });
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, host: hostname() }) + '\n');
    return await run();
  } finally {
    await handle.close();
    await rm(lock);
  }
}

export async function writeCandidateJson(filename, value) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  try { await rename(temporary, filename); }
  catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readRegular(file) {
  try {
    return (await lstat(file)).isFile() ? await readFile(file) : undefined;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function candidateCheckpoint({ output, previous, identity, checks }) {
  const saved = path.join(output, progressFile);
  const logPath = (directory, name) => path.join(directory, `${name}.log`);
  const steps = {};
  let manifestSha256;
  const flush = () => writeCandidateJson(saved, { format, identity, manifestSha256, steps });
  if (previous) {
    const bytes = await readRegular(path.join(previous, progressFile));
    assert.ok(bytes, 'No completed pack to resume. Run candidate verification without --resume.');
    const record = JSON.parse(bytes);
    assert.equal(record.format, format, 'Unsupported candidate progress format.');
    assert.deepEqual(record.identity, identity, 'Candidate inputs, toolchain or verification options changed. Start a fresh verification without --resume.');
    assert.match(record.manifestSha256, /^[a-f\d]{64}$/);
    manifestSha256 = record.manifestSha256;
    for (const name of [...packSteps, ...consumerSteps]) {
      const entry = record.steps[name];
      const log = entry && await readRegular(logPath(previous, name));
      if (!log || entry.check?.name !== name || entry.check.exitCode !== 0 || sha256(log) !== entry.logSha256) continue;
      steps[name] = entry;
      await writeFile(logPath(output, name), log, { flag: 'wx' });
    }
    assert.ok(packSteps.every(name => steps[name]), 'A completed pack or prerequisite log is missing or has changed. Start a fresh verification without --resume.');
    await flush();
  }

  async function recordCheck(name, proofSha256) {
    const check = checks.find(entry => entry.name === name);
    assert.equal(check?.exitCode, 0, `No successful ${name} check to checkpoint.`);
    const log = await readFile(logPath(output, name));
    steps[name] = { check, logSha256: sha256(log), ...(proofSha256 === undefined ? {} : { proofSha256 }) };
  }

  return {
    resuming: Boolean(previous),
    async recordPack(digest) {
      if (previous) {
        assert.equal(digest, manifestSha256, 'Candidate tarball manifest changed. Start a fresh verification without --resume.');
        for (const name of packSteps) checks.push(steps[name].check);
        console.log('[candidate] Reusing verified pack and its source checks.');
      } else {
        manifestSha256 = digest;
        for (const name of packSteps) await recordCheck(name);
      }
      await flush();
    },
    async checkConsumer(name, command, proof, run) {
      const entry = steps[name];
      const proofBytes = entry && proof ? await readRegular(proof) : undefined;
      if (entry && JSON.stringify(entry.check.command) === JSON.stringify(command) &&
          (proof ? proofBytes && sha256(proofBytes) === entry.proofSha256 : entry.proofSha256 === undefined)) {
        checks.push(entry.check);
        console.log(`[candidate] Reusing ${name}.`);
        return;
      }
      if (entry) {
        delete steps[name];
        await flush();
      }
      if (proof) await rm(proof, { force: true });
      await run();
      const verified = proof ? await readRegular(proof) : undefined;
      assert.ok(!proof || verified, `${name} proof is missing.`);
      await recordCheck(name, verified === undefined ? undefined : sha256(verified));
      await flush();
    },
  };
}
