import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stateFile = process.env.SAYLO_TEST_PUBLICATION_STATE;
assert.ok(stateFile);
const state = JSON.parse(await readFile(stateFile, 'utf8'));
const save = () => writeFile(stateFile, JSON.stringify(state));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // The actual publication command launches this fixture as its npm executable.
  const [command, file, ...flags] = process.argv.slice(2);
  assert.equal(command, 'publish');
  assert.deepEqual(flags, ['--access', 'public', '--tag', state.tag, '--provenance=false',
    '--ignore-scripts', '--registry', 'https://registry.npmjs.org/']);
  const pack = state.packs.find(candidate => candidate.filename === path.basename(file));
  assert.ok(pack);
  const integrity = 'sha512-' + createHash('sha512').update(await readFile(file)).digest('base64');
  assert.equal(integrity, pack.integrity);
  assert.equal(state.published[pack.name], undefined, 'An already published package must not be submitted again.');
  state.events.push(['publish', pack.name]);
  const failed = state.failOnce === pack.name;
  if (failed) state.failOnce = undefined;
  else state.published[pack.name] = { integrity, tag: state.tag };
  await save();
  if (failed) throw new Error('Simulated publish interruption');
} else {
  // Preloaded before the release command. Any unexpected request fails locally.
  globalThis.fetch = async input => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://registry.npmjs.org');
    const name = decodeURIComponent(url.pathname.slice(1));
    assert.ok(state.packs.some(pack => pack.name === name));
    const current = JSON.parse(await readFile(stateFile, 'utf8'));
    current.events.push(['lookup', name]);
    await writeFile(stateFile, JSON.stringify(current));
    const published = current.published[name];
    return published ? Response.json({
      versions: { [state.version]: { dist: { integrity: published.integrity } } },
      'dist-tags': { [published.tag]: state.version },
    }) : new Response(null, { status: 404 });
  };
}
