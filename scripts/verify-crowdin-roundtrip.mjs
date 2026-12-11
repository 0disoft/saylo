import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../packages/typegen/dist/catalog-cli.js', import.meta.url));
const sourceFile = 'saylo-crowdin-probe.xliff';
const seedFile = 'saylo-crowdin-translations.xliff';
const checkpointFile = 'saylo-crowdin-probe.checkpoint.json';
const returnFile = 'returned.xliff';
const ledger = 'reviews.json';
const source = {
  common: {
    greeting: 'Hello {name} & welcome',
    pending: 'Draft not ready',
    fallback: 'Copy of source text',
  },
  help: { blank: 'Optional help label' },
};
const expected = { common: { greeting: 'Bonjour {name} & bienvenue' }, help: { blank: '' } };
const catalog = (locale, namespace) => `locales/${locale}/${namespace}.json`;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function run(cwd, ...args) {
  const child = spawnSync(process.execPath, [cli, ...args, '--json'], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 20000,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`saylo ${args[0]} failed (${child.signal ?? child.status}): ${child.stderr || child.stdout}`);
  return JSON.parse(child.stdout);
}

const writeJson = (root, filename, value) => writeFile(path.join(root, filename), JSON.stringify(value, null, 2) + '\n');
const readJson = async (root, filename) => JSON.parse(await readFile(path.join(root, filename), 'utf8'));

async function initialize(root) {
  for (const locale of ['en', 'fr']) await mkdir(path.join(root, 'locales', locale), { recursive: true });
  for (const [namespace, messages] of Object.entries(source)) {
    await writeJson(root, catalog('en', namespace), messages);
    await writeJson(root, catalog('fr', namespace), {});
  }
  await writeJson(root, 'saylo.config.json', { localesDir: 'locales', baseLocale: 'en', reviews: ledger });
}

function addTarget(xml, original, translation, state, targetState) {
  const escape = text => text.replaceAll('&', '&amp;');
  const opening = '<segment state="initial">\n        <source xml:space="preserve">' + escape(original) + '</source>';
  assert.ok(xml.includes(opening), `Missing probe source ${original}.`);
  const segment = state ? `<segment state="${state}">` : '<segment>';
  const target = targetState ? `<target state="${targetState}">` : '<target>';
  return xml.replace(opening, () => opening.replace('<segment state="initial">', segment)
    + `\n        ${target}${escape(translation)}</target>`);
}

async function prepare(root) {
  run(root, 'export', '--format', 'xliff', '--locales', 'fr', '--out-file', sourceFile, '--xliff-checkpoint', checkpointFile);
  const xml = await readFile(path.join(root, sourceFile), 'utf8');
  const translated = addTarget(xml, source.common.greeting, expected.common.greeting, 'translated');
  await writeFile(path.join(root, seedFile), addTarget(translated, source.help.blank, '', 'translated'));
}

async function simulate(root) {
  const seed = await readFile(path.join(root, seedFile), 'utf8');
  const approved = seed.replace('state="translated"', 'state="final"');
  const pending = addTarget(approved, source.common.pending, 'Brouillon', undefined, 'needs-translation');
  const filled = addTarget(pending, source.common.fallback, source.common.fallback, 'final');
  await writeFile(path.join(root, returnFile), filled.replace(/(<file id="[^"]+">)/, '$1\n    <notes><note>Simulated return</note></notes>'));
}

async function verify(root, input) {
  const preflight = run(root, 'crowdin-check', '--file', returnFile, '--xliff-checkpoint', checkpointFile);
  assert.equal(preflight.outcome, 'compatible');
  assert.equal(preflight.summary.completedEmptyTargets, 1);
  assert.deepEqual(preflight.units.filter(unit => unit.outcome === 'completed').map(({ namespace, id }) => [namespace, id]), [
    ['common', 'greeting'], ['help', 'blank'],
  ]);
  assert.deepEqual(preflight.units.filter(unit => unit.outcome !== 'completed').map(({ namespace, id }) => [namespace, id]), [
    ['common', 'fallback'], ['common', 'pending'],
  ]);
  const pair = ['--file', returnFile, '--xliff-checkpoint', checkpointFile, '--xliff-profile', 'crowdin'];
  await writeJson(root, 'batch.json', {
    format: 'saylo-translation-batch/v1',
    files: [{ file: returnFile, xliffCheckpoint: checkpointFile, xliffProfile: 'crowdin' }],
  });
  const batch = ['--batch-manifest', 'batch.json'];
  const preview = run(root, 'import', ...batch, '--dry-run', '--diff', '--plan-id');
  const single = run(root, 'import', ...pair, '--dry-run', '--diff', '--plan-id');
  assert.deepEqual(preview.changes, single.changes, 'Single-file and batch previews differ.');
  assert.deepEqual(preview.changes.map(({ locale, namespace, id, translation }) => [locale, namespace, id, translation]), [
    ['fr', 'common', 'greeting', expected.common.greeting],
    ['fr', 'help', 'blank', expected.help.blank],
  ], 'Expected only the ICU edit and the completed empty target. Pending and source-filled targets must stay unchanged.');
  assert.match(preview.planId, /^[0-9a-f]{64}$/);
  const noApproval = () => assert.rejects(readFile(path.join(root, ledger)), { code: 'ENOENT' });
  for (const namespace of Object.keys(source)) assert.deepEqual(await readJson(root, catalog('fr', namespace)), {});
  await noApproval();

  const applied = run(root, 'import', ...batch, '--apply', '--expect-plan', preview.planId);
  assert.deepEqual(applied.writtenFiles, Object.keys(expected).map(namespace => `fr/${namespace}.json`));
  for (const [namespace, messages] of Object.entries(expected)) {
    assert.deepEqual(await readJson(root, catalog('fr', namespace)), messages);
    assert.deepEqual(await readJson(root, catalog('en', namespace)), source[namespace]);
  }
  await noApproval();

  const approved = run(root, 'approve', ...pair, '--apply');
  const identities = changes => changes.map(({ locale, namespace, id }) => [locale, namespace, id]);
  assert.deepEqual(identities(approved.changes), identities(preview.changes));
  assert.deepEqual(identities((await readJson(root, ledger)).entries), identities(preview.changes));
  console.log(JSON.stringify({
    input,
    sha256: {
      checkpoint: sha256(await readFile(path.join(root, checkpointFile))),
      returnedXliff: sha256(await readFile(path.join(root, returnFile))),
    },
    imported: identities(preview.changes),
    writtenFiles: applied.writtenFiles,
    approved: identities(approved.changes),
  }, null, 2));
}

const [mode, filename, checkpoint, ...extra] = process.argv.slice(2);
const valid = !extra.length && (
  (mode === 'prepare' && filename && checkpoint === undefined) ||
  (mode === 'verify' && filename && checkpoint) ||
  (mode === 'simulate' && filename === undefined)
);
if (!valid) throw new Error('Usage: verify-crowdin-roundtrip.mjs prepare <new-directory> | verify <returned.xliff> <checkpoint.json> | simulate');

const parent = tmpdir();
const root = await mkdtemp(path.join(parent, 'saylo-crowdin-roundtrip-'));
try {
  await initialize(root);
  if (mode === 'prepare') {
    await prepare(root);
    const directory = path.resolve(filename);
    await mkdir(path.dirname(directory), { recursive: true });
    await mkdir(directory);
    for (const file of [sourceFile, seedFile, checkpointFile]) await copyFile(path.join(root, file), path.join(directory, file));
    console.log(JSON.stringify({ directory, files: [sourceFile, seedFile, checkpointFile] }, null, 2));
  } else if (mode === 'verify') {
    await copyFile(path.resolve(filename), path.join(root, returnFile));
    await copyFile(path.resolve(checkpoint), path.join(root, checkpointFile));
    await verify(root, 'provided-xliff');
  } else {
    await prepare(root);
    await simulate(root);
    await verify(root, 'simulated');
  }
} finally {
  assert.equal(path.dirname(root), path.resolve(parent));
  assert.ok(path.basename(root).startsWith('saylo-crowdin-roundtrip-'));
  await rm(root, { recursive: true, force: true });
}
