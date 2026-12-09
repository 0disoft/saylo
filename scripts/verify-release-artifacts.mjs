import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { releaseInput, repository } from './release-check.mjs';
import { verifyReleaseArtifacts } from './release-artifacts.mjs';

const input = releaseInput(undefined, { allowNuxt: true, allowAstro: true });
assert.equal(input.publish, false, 'Artifact verification never publishes.');
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'Run with npm run release:verify-artifacts.');
const root = await realpath(repository);
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => name.toLowerCase() !== 'npm_config_allow_scripts'));
const browser = process.env.CHROME_BIN ? path.resolve(process.env.CHROME_BIN) : undefined;

await verifyReleaseArtifacts({ directory: path.join(root, '.release', 'npm'), input, browser,
  async check(name, args, runner = 'npm') {
    console.log(`[release] ${name}`);
    const child = spawnSync(process.execPath, runner === 'npm' ? [npmCli, ...args] : args,
      { cwd: root, env, stdio: 'inherit', windowsHide: true });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, `${name} failed (${child.signal ?? child.status}).`);
  },
});
