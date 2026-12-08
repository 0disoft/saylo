import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import saylo, { inspectKeyUsage } from '../dist/index.js';

const cli = fileURLToPath(new URL('../dist/key-usage-cli.js', import.meta.url));
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-key-usage-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const messages = { title: 'Title', spare: 'Spare', dynamic: 'Dynamic' };
  const write = (file, source) => writeFile(path.join(root, file), source);
  await mkdir(path.join(root, 'locales/en'), { recursive: true });
  await mkdir(path.join(root, 'src'));
  await write('saylo.config.json', JSON.stringify({ localesDir: 'locales', baseLocale: 'en', typegen: { outFile: 'generated.d.ts' } }));
  await write('locales/en/common.json', JSON.stringify(messages));
  await write('src/translate.ts', 'export const tr = store.t;');
  await write('src/view.ts', "import { tr } from '@app/translate';\r\ntr('common:title');\r\ntr(runtimeKey);\r\n");
  await write('entry.js', 'export const entry = true;');
  await write('vite.config.js', 'throw new Error("The scan must not execute Vite configuration.")');
  const run = (args, cwd = root) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return { root, write, run, messages };
}

test('key usage CLI matches the analysis API and production pruning with the same alias and dynamic keys', async t => {
  const f = await fixture(t);
  const previous = await readdir(f.root);
  const args = ['--root', f.root, '--from', 'src/view.ts', '--from', 'src/translate.ts',
    '--alias', '@app=src', '--dynamic-key', 'common:dynamic'];
  const scanned = f.run(args, os.tmpdir());
  assert.equal(scanned.status, 0, scanned.stdout + scanned.stderr);
  assert.equal(scanned.stderr, '');
  const report = JSON.parse(scanned.stdout);
  const includeKeys = { from: ['src/view.ts', 'src/translate.ts'], dynamicKeys: ['common:dynamic'] };
  const options = { root: f.root, localesDir: 'locales', baseLocale: 'en', includeKeys };
  assert.deepEqual(report, await inspectKeyUsage({ ...options,
    resolveImport: async specifier => specifier === '@app/translate' ? path.join(f.root, 'src/translate.ts') : undefined }));
  assert.deepEqual(report.usages, [
    { file: 'src/view.ts', line: 2, column: 1, key: 'common:title', kind: 'call' },
    { file: 'src/view.ts', line: 2, column: 4, key: 'common:title', kind: 'literal' },
  ]);
  assert.deepEqual(report.unreferencedCandidates, ['common:spare']);
  const result = await build({ configFile: false, root: f.root, logLevel: 'silent',
    resolve: { alias: { '@app': path.join(f.root, 'src') } },
    plugins: [saylo({ ...options, emitCatalogRelease: true })],
    build: { write: false, rolldownOptions: { input: path.join(f.root, 'entry.js') } } });
  const contract = JSON.parse(result.output.find(output => output.fileName === 'saylo-catalogs/contract.json').source);
  assert.deepEqual(contract.selectedKeys, report.selectedKeys);
  assert.deepEqual(await readdir(f.root), previous);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.root, 'locales/en/common.json'), 'utf8')), f.messages);
});

test('key usage CLI emits partial reports for dynamic or unresolved calls and fails invalid input separately', async t => {
  const f = await fixture(t);
  const dynamic = f.run(['--from', 'src', '--alias', '@app=src']);
  assert.equal(dynamic.status, 1, dynamic.stdout + dynamic.stderr);
  const partial = JSON.parse(dynamic.stdout);
  assert.equal(partial.blocked, true);
  assert.deepEqual(partial.unreferencedCandidates, []);
  assert.ok(partial.diagnostics.some(issue => issue.code === 'DYNAMIC_KEY' && issue.blocking));
  const alias = f.run(['--from', 'src/view.ts', '--alias', '@app=src']);
  assert.equal(alias.status, 1);
  assert.ok(JSON.parse(alias.stdout).diagnostics.some(issue => issue.code === 'UNRESOLVED_IMPORT'
    && issue.location.file === 'src/view.ts' && issue.location.line === 1));
  const bad = f.run(['--from', 'src', '--alias', '@app=../outside']);
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /inside the project root/);
  assert.equal(f.run([]).status, 2);
  const help = f.run(['--help', '--config', 'absent.json']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /saylo-key-usage/);
});

test('registration previews explicit static additions and requires the exact plan before editing base catalogs', async t => {
  const f = await fixture(t);
  const source = "import { tr } from '@app/translate';\r\ntr('common:new');\r\ntr('common:withoutSource');\r\ntr(runtimeKey);\r\n";
  await f.write('src/view.ts', source);
  const before = '{\r\n\t"title" : "Title",\r\n\t"spare" : "Spare",\r\n\t"dynamic" : "Dynamic"\r\n}\r\n';
  const target = path.join(f.root, 'locales/en/common.json');
  await f.write('locales/en/common.json', before);
  await mkdir(path.join(f.root, 'locales/ko'));
  await f.write('locales/ko/common.json', '{"title":"제목"}');
  await f.write('additions.json', '[{"key":"common:new","source":"Hello {name}"}]');
  const args = ['--from', 'src', '--alias', '@app=src', '--register', 'additions.json'];
  const preview = f.run(args);
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  const plan = JSON.parse(preview.stdout);
  assert.equal(plan.format, 'saylo-key-registration/v1');
  assert.equal(plan.dryRun, true);
  assert.deepEqual(plan.changes, [{ key: 'common:new', source: 'Hello {name}', locations: [{ file: 'src/view.ts', line: 2, column: 1 }] }]);
  assert.ok(plan.diagnostics.some(d => d.code === 'UNKNOWN_KEY' && d.key === 'common:withoutSource'));
  assert.ok(plan.diagnostics.some(d => d.code === 'DYNAMIC_KEY' && !d.blocking));
  assert.equal(await readFile(target, 'utf8'), before);
  assert.equal(f.run([...args, '--apply']).status, 2);

  await f.write('src/view.ts', source + '// edit at another location\r\n');
  const apply = [...args, '--apply', '--expect-plan', plan.planId];
  const staleSource = f.run(apply);
  assert.equal(staleSource.status, 2);
  assert.match(staleSource.stderr, /plan changed/);
  await f.write('src/view.ts', source);
  await f.write('locales/en/common.json', before.replace('Spare', 'Edited'));
  assert.equal(f.run(apply).status, 2);
  assert.match(await readFile(target, 'utf8'), /Edited/);
  await f.write('locales/en/common.json', before);
  const applied = f.run(apply);
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  assert.deepEqual(JSON.parse(applied.stdout).writtenFiles, ['en/common.json']);
  assert.equal(await readFile(target, 'utf8'), before.replace('Dynamic"\r\n', 'Dynamic",\r\n\t"new" : "Hello {name}"\r\n'));
  assert.equal(await readFile(path.join(f.root, 'locales/ko/common.json'), 'utf8'), '{"title":"제목"}');
  assert.equal(f.run(apply).status, 2);
});

test('registration rejects overwrites, non-calls, and invalid ICU before any write', async t => {
  const f = await fixture(t);
  await f.write('src/view.ts', "import { tr } from '@app/translate'; tr('common:new'); const text = 'common:literal';");
  await f.write('additions.json', JSON.stringify([
    { key: 'common:new', source: '{count, plural, one {One}}' },
    { key: 'common:title', source: 'Would overwrite' },
    { key: 'common:literal', source: 'Not a translation call' },
  ]));
  const args = ['--from', 'src', '--alias', '@app=src', '--register', 'additions.json'];
  const result = f.run(args);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(new Set(plan.diagnostics.map(d => d.code)), new Set(['INVALID_ICU', 'KEY_EXISTS', 'NO_STATIC_CALL']));
  const refused = f.run([...args, '--apply', '--expect-plan', plan.planId]);
  assert.equal(refused.status, 1);
  assert.deepEqual(JSON.parse(refused.stdout).writtenFiles, []);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.root, 'locales/en/common.json'), 'utf8')), f.messages);
});
