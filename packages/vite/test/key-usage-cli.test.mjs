import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import saylo, { inspectKeyUsage, inspectRouteCatalogScopes } from '../dist/index.js';

const cli = fileURLToPath(new URL('../dist/key-usage-cli.js', import.meta.url));
async function fixture(t, parent = os.tmpdir()) {
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'saylo-key-usage-cli-'));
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

test('route analysis follows explicit entries, aliases, side effects, reexports and literal lazy imports without replacing manual scopes', async t => {
  const f = await fixture(t, fileURLToPath(new URL('../../../.release/', import.meta.url)));
  for (const namespace of ['product', 'side', 'lazy', 'deep', 'manual', 'pinned', 'other']) {
    await f.write(`locales/en/${namespace}.json`, '{"title":"Title"}');
  }
  await f.write('src/layout.ts', "store.t('common:title');");
  await f.write('src/home.ts', [
    "import Widget from '@app/widget.svelte';",
    "import './side.js';",
    "import type { Ignore } from './type-only';",
    "import { type Other } from './other-types';",
    "import { marker } from 'trusted-library';",
    "export const home = [Widget, marker, () => import('./lazy.js')];",
  ].join('\n'));
  await f.write('src/widget.svelte', "<script>import './barrel'; const label = store.t('product:title');</script>{label}");
  await f.write('src/barrel.ts', "export { marker as nested } from './deep';");
  await f.write('src/deep.ts', "import './barrel'; export const marker = store.t('deep:title');");
  await f.write('src/side.ts', "store.t('side:title');");
  await f.write('src/lazy.ts', "export const label = store.t('lazy:title');");
  await f.write('src/other.ts', "store.t('other:title');");
  await f.write('src/invalid.ts', 'export ???');
  const routeEntries = { format: 'saylo-route-catalog-entries/v1', shared: ['src/layout.ts'], external: ['trusted-library'],
    routes: { '/home': ['src/home.ts'], '/other': ['src/other.ts'] },
    configuredScopes: { shared: ['manual'], routes: { '/home': ['pinned'] } } };
  await f.write('routes.json', JSON.stringify(routeEntries));
  const before = await readdir(f.root);
  const cliReport = f.run(['--root', f.root, '--from', 'src', '--alias', '@app=src', '--route-entries', 'routes.json'], os.tmpdir());
  assert.equal(cliReport.status, 0, cliReport.stderr || cliReport.stdout);
  assert.equal(cliReport.stderr, '');
  const report = JSON.parse(cliReport.stdout);
  assert.deepEqual(report, await inspectRouteCatalogScopes({ root: f.root, localesDir: 'locales', baseLocale: 'en',
    includeKeys: { from: ['src'] }, routeEntries,
    resolveImport: async name => {
      const file = new Map([['@app/translate', 'src/translate.ts'], ['@app/widget.svelte', 'src/widget.svelte']]).get(name);
      return file === undefined ? undefined : path.join(f.root, file);
    },
  }));
  assert.equal(report.format, 'saylo-route-catalog-recommendations/v1');
  assert.equal(report.blocked, false);
  const [home, other] = report.routes;
  assert.equal(home.routeId, '/home');
  assert.deepEqual(home.files, ['src/barrel.ts', 'src/deep.ts', 'src/home.ts', 'src/layout.ts', 'src/lazy.ts', 'src/side.ts', 'src/widget.svelte']);
  assert.deepEqual(home.configuredNamespaces, ['manual', 'pinned']);
  assert.deepEqual(home.suggestedNamespaces, ['common', 'deep', 'lazy', 'manual', 'pinned', 'product', 'side']);
  assert.ok(home.evidence.find(item => item.namespace === 'product').usages.some(use => use.file === 'src/widget.svelte' && use.line === 1));
  assert.deepEqual(other.suggestedNamespaces, ['common', 'manual', 'other']);
  const draft = f.run(['--from', 'src', '--alias', '@app=src', '--route-entries', 'routes.json', '--emit-route-scopes']);
  assert.equal(draft.status, 0, draft.stderr || draft.stdout);
  assert.equal(draft.stderr, '');
  assert.deepEqual(JSON.parse(draft.stdout), { format: 'saylo-route-catalog-scopes/v1', baseLocale: 'en',
    shared: ['manual'], routes: { '/home': ['common', 'deep', 'lazy', 'pinned', 'product', 'side'], '/other': ['common', 'other'] } });
  assert.deepEqual(await readdir(f.root), before);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.root, 'routes.json'), 'utf8')), routeEntries);
});

test('SvelteKit discovery emits reusable entries and compares effective files by runtime ID', async t => {
  const f = await fixture(t, fileURLToPath(new URL('../../../.release/', import.meta.url)));
  for (const dir of ['hooks.client', 'routes/(shop)/[id]', 'routes/api', 'routes/[[lang]]/[...slug]'])
    await mkdir(path.join(f.root, 'src', dir), { recursive: true });
  await f.write('svelte.config.js', 'throw new Error("Discovery executed app config");');
  await f.write('src/hooks.server.ts', 'export const handle = () => {};');
  await f.write('src/hooks.client/index.js', 'export const handleError = () => {};');
  await f.write('src/routes/+layout.ts', "store.t('common:title');");
  await f.write('src/routes/+page.server.ts', 'export const load = () => ({});');
  await f.write('src/routes/api/+server.ts', 'export const GET = () => {};');
  await f.write('src/routes/api/+page.test.ts', '');
  await f.write('src/routes/(shop)/+layout.server.js', '');
  await f.write('src/routes/(shop)/[id]/+page.ts', '');
  await f.write('src/routes/(shop)/[id]/+page.svelte', '<p>Item</p>');
  await f.write('src/routes/[[lang]]/[...slug]/+page.svelte', '<p>Catch all</p>');
  const args = ['--root', f.root, '--from', 'src', '--discover-routes', 'sveltekit'];
  const draft = f.run([...args, '--emit-route-entries'], os.tmpdir());
  assert.equal(draft.status, 0, draft.stderr);
  const entries = JSON.parse(draft.stdout);
  assert.deepEqual(entries, { format: 'saylo-route-catalog-entries/v1',
    shared: ['src/hooks.client/index.js', 'src/hooks.server.ts', 'src/routes/+layout.ts'],
    routes: {
      '/': ['src/routes/+page.server.ts'],
      '/(shop)/[id]': ['src/routes/(shop)/+layout.server.js', 'src/routes/(shop)/[id]/+page.svelte', 'src/routes/(shop)/[id]/+page.ts'],
      '/[[lang]]/[...slug]': ['src/routes/[[lang]]/[...slug]/+page.svelte'],
    } });
  await f.write('entries.json', draft.stdout);
  const analyze = f.run(['--from', 'src', '--route-entries', 'entries.json', '--explain-route', '/(shop)/[id]']);
  assert.equal(analyze.status, 0, analyze.stderr + analyze.stdout);
  assert.deepEqual(JSON.parse(analyze.stdout).observedNamespaces, ['common']);
  const compare = [...args, '--route-entries', 'entries.json'];
  entries.routes['/(shop)/[id]'].reverse();
  await f.write('entries.json', JSON.stringify(entries));
  assert.equal(f.run(compare).status, 0);
  delete entries.routes['/'];
  entries.routes['/old'] = ['src/routes/old/+page.ts'];
  await f.write('entries.json', JSON.stringify(entries));
  await f.write('src/routes/(shop)/+layout.svelte', '<slot/>');
  const drift = f.run(compare);
  assert.equal(drift.status, 1, drift.stderr);
  assert.deepEqual(JSON.parse(drift.stdout).changes, { added: ['/'], removed: ['/old'], changed: ['/(shop)/[id]'] });
  assert.deepEqual(JSON.parse(await readFile(path.join(f.root, 'entries.json'), 'utf8')), entries);
});

test('SvelteKit discovery blocks ambiguous inheritance and invalid output combinations', async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.root, 'src/routes/(app)/child'), { recursive: true });
  const args = ['--from', 'src', '--discover-routes', 'sveltekit'];
  const emit = [...args, '--emit-route-entries'];
  const empty = f.run(emit);
  assert.equal(empty.status, 1);
  assert.equal(empty.stdout, '');
  assert.deepEqual(JSON.parse(empty.stderr).entries.routes, {});
  await f.write('src/routes/+page.svelte', '');
  await f.write('src/routes/(app)/+layout@.svelte', '');
  await f.write('src/routes/(app)/child/+page@(app).svelte', '');
  const blocked = f.run(emit);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, '');
  const report = JSON.parse(blocked.stderr);
  assert.equal(report.format, 'saylo-route-discovery/v1');
  assert.equal(report.blocked, true);
  assert.deepEqual(report.review, [{ routeId: '/(app)/child',
    files: ['src/routes/(app)/+layout@.svelte', 'src/routes/(app)/child/+page@(app).svelte'] }]);
  for (const flags of [['--from', 'src', '--emit-route-entries'], [...emit, '--route-entries', 'entries.json'],
    [...args, '--register', 'keys.json'], [...args, '--astro'], ['--from', 'src', '--discover-routes', 'other']]) {
    const invalid = f.run(flags);
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /--discover-routes|--emit-route-entries/);
  }
});

test('explanations distinguish configured, shared and observed names and isolate route diagnostics', async t => {
  const f = await fixture(t);
  await f.write('locales/en/manual.json', '{"title":"Manual"}');
  await f.write('src/ready.ts', "store.t('common:title');");
  const entries = { format: 'saylo-route-catalog-entries/v1',
    routes: { '/ready': ['src/ready.ts'], '/dynamic': ['src/view.ts'], '/empty': ['src/ready.ts'] },
    configuredScopes: { shared: ['manual'], routes: { '/ready': ['manual', 'common'], '/empty': [] } } };
  await f.write('routes.json', JSON.stringify(entries));
  const args = ['--from', 'src', '--alias', '@app=src', '--route-entries', 'routes.json'];
  const explain = (id, status) => {
    const result = f.run([...args, '--explain-route', id]);
    assert.equal(result.status, status, result.stderr || result.stdout);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  };
  const ready = explain('/ready', 0);
  assert.equal(ready.format, 'saylo-route-catalog-explanation/v1');
  assert.equal(ready.baseLocale, 'en');
  assert.equal(ready.routeId, '/ready');
  assert.equal(ready.scopeSource, 'explicit');
  assert.deepEqual(ready.sharedNamespaces, ['manual']);
  assert.deepEqual(ready.declaredNamespaces, ['common', 'manual']);
  assert.deepEqual(ready.observedNamespaces, ['common']);
  assert.deepEqual(ready.suggestedNamespaces, ['common', 'manual']);
  assert.equal(ready.evidence[0].usages[0].file, 'src/ready.ts');
  assert.equal(ready.evidence[0].usages[0].line, 1);
  assert.equal(explain('/empty', 0).scopeSource, 'explicit');
  const dynamic = explain('/dynamic', 1);
  assert.equal(dynamic.scopeSource, 'shared');
  assert.deepEqual(dynamic.configuredNamespaces, ['manual']);
  assert.deepEqual(dynamic.declaredNamespaces, []);
  assert.equal(dynamic.status, 'needs-review');
  assert.ok(dynamic.diagnostics.some(issue => issue.location?.file === 'src/view.ts' && issue.location.line === 3));
  assert.ok(!Object.hasOwn(dynamic, 'suggestedNamespaces'));
  assert.deepEqual(JSON.parse(await readFile(path.join(f.root, 'routes.json'), 'utf8')), entries);
  await f.write('routes.json', JSON.stringify({ format: entries.format, routes: entries.routes }));
  const unconfigured = explain('/ready', 0);
  assert.equal(unconfigured.scopeSource, 'unconfigured');
  assert.ok(!Object.hasOwn(unconfigured, 'configuredNamespaces'));
  assert.deepEqual(unconfigured.suggestedNamespaces, ['common']);
  for (const flags of [
    ['--from', 'src', '--explain-route', '/ready'],
    [...args, '--explain-route', 'constructor'],
    [...args, '--explain-route', ' '],
    [...args, '--explain-route', '/ready', '--emit-route-scopes'],
  ]) {
    const result = f.run(flags);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--explain-route|Unknown route ID/);
  }
});

test('route analysis withholds only scopes affected by unresolved modules, dynamic loaders or uncertain keys', async t => {
  const f = await fixture(t);
  await f.write('src/ready.ts', "store.t('common:title');");
  await f.write('src/invalid.ts', 'export ???');
  await f.write('src/unsupported.ts', "import '@app/invalid';");
  await f.write('src/loaders.ts', [
    'import(routeModule);',
    "import.meta.glob('./pages/*.ts');",
    "const widget = require('./not-in-scan');",
    "import './unseen.js';",
    "import { helper } from '$unmapped';",
  ].join('\n'));
  await f.write('locales/en/manual.json', '{"title":"Manual"}');
  const routeEntries = { format: 'saylo-route-catalog-entries/v1',
    configuredScopes: { shared: ['manual'], routes: { '/loaders': ['common'], '/unscanned': [] } },
    routes: {
    '/dynamic': ['src/view.ts'], '/loaders': ['src/loaders.ts'], '/missing': ['src/not-scanned.ts'], '/ready': ['src/ready.ts'],
    '/unsupported': ['src/unsupported.ts'],
  } };
  await f.write('routes.json', JSON.stringify(routeEntries));
  const args = ['--from', 'src', '--alias', '@app=src', '--dynamic-key', 'common:dynamic', '--route-entries', 'routes.json'];
  const scan = f.run(args);
  assert.equal(scan.status, 1, scan.stderr || scan.stdout);
  assert.equal(scan.stderr, '');
  const { blocked, routes } = JSON.parse(scan.stdout);
  assert.equal(blocked, true);
  const [dynamic, loaders, missing, ready, unsupported] = routes;
  const draft = f.run([...args, '--emit-route-scopes']);
  assert.equal(draft.status, 1, draft.stdout + draft.stderr);
  assert.deepEqual(JSON.parse(draft.stderr), JSON.parse(scan.stdout));
  assert.deepEqual(JSON.parse(draft.stdout), { format: 'saylo-route-catalog-scopes/v1', baseLocale: 'en',
    shared: ['manual'], routes: { '/loaders': ['common'], '/ready': ['common'], '/unscanned': [] } });
  const invalid = f.run(['--from', 'src', '--emit-route-scopes']);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /requires --route-entries/);
  for (const route of [dynamic, loaders, missing, unsupported]) {
    assert.equal(route.status, 'needs-review');
    assert.equal(Object.hasOwn(route, 'suggestedNamespaces'), false);
  }
  assert.ok(dynamic.diagnostics.some(issue => issue.code === 'DYNAMIC_KEY' && issue.location.line === 3));
  assert.deepEqual(loaders.diagnostics.map(issue => [issue.code, issue.location.line]), [
    ['DYNAMIC_IMPORT', 1], ['DYNAMIC_IMPORT', 2], ['UNRESOLVED_IMPORT', 3], ['UNRESOLVED_IMPORT', 4], ['UNRESOLVED_IMPORT', 5],
  ]);
  assert.equal(missing.diagnostics[0].code, 'ENTRY_NOT_SCANNED');
  assert.deepEqual(ready.suggestedNamespaces, ['common', 'manual']);
  assert.deepEqual(unsupported.diagnostics.map(issue => [issue.code, issue.location.file]), [['UNSUPPORTED_SOURCE', 'src/invalid.ts']]);

  await f.write('routes.json', JSON.stringify({ ...routeEntries, shared: ['src/loaders.ts'] }));
  assert.ok(JSON.parse(f.run(args).stdout).routes.every(route => route.status === 'needs-review'));
  await f.write('routes.json', JSON.stringify({ ...routeEntries, shared: ['../outside.ts'] }));
  const outside = f.run(args);
  assert.equal(outside.status, 2);
  assert.equal(outside.stdout, '');
  assert.match(outside.stderr, /relative to and inside/);
  assert.equal(f.run([...args, '--draft-registration']).status, 2);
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

test('source declarations produce a reusable add-only registration draft without evaluating JavaScript or TypeScript', async t => {
  const f = await fixture(t);
  const greeting = 'Hello {name}';
  const items = '{count, plural, one {# item} other {# items}}';
  await f.write('src/messages.js', `throw new Error('Source files must never run');
export const sayloMessages = { 'common:greeting': '${greeting}' };`);
  await f.write('src/view.ts', [
    "import { tr } from '@app/translate';",
    "tr('common:items');",
    "tr('common:greeting');",
    "tr('common:missingCopy');",
    'tr(runtimeKey);',
    'export const sayloMessages = {',
    `  ['common:items']: \`${items}\`,`,
    `  'common:greeting': "${greeting}",`,
    "  'common:title': 'Title',",
    "  'common:unused': 'Still requires a call',",
    '} as const;',
  ].join('\r\n'));
  const target = path.join(f.root, 'locales/en/common.json');
  const args = ['--from', 'src', '--alias', '@app=src'];
  const result = f.run([...args, '--draft-registration']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    { key: 'common:greeting', source: greeting }, { key: 'common:items', source: items },
  ]);
  const report = JSON.parse(result.stderr);
  assert.equal(report.blocked, false);
  assert.deepEqual(report.diagnostics.map(issue => [issue.code, issue.key, issue.location.line]), [
    ['NO_STATIC_CALL', 'common:unused', 10],
    ['UNKNOWN_KEY', 'common:missingCopy', 4],
    ['DYNAMIC_KEY', undefined, 5],
  ]);
  assert.equal(await readFile(target, 'utf8'), JSON.stringify(f.messages));
  assert.equal(f.run([...args, '--draft-registration', '--register', 'draft.json']).status, 2);
  assert.equal(f.run([...args, '--draft-registration', '--apply']).status, 2);

  await f.write('draft.json', result.stdout);
  const register = [...args, '--register', 'draft.json'];
  const preview = f.run(register);
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  const { planId } = JSON.parse(preview.stdout);
  assert.equal(await readFile(target, 'utf8'), JSON.stringify(f.messages));
  const applied = f.run([...register, '--apply', '--expect-plan', planId]);
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { ...f.messages, greeting, items });
  assert.deepEqual(JSON.parse(f.run([...args, '--draft-registration']).stdout), []);
});

test('a draft is withheld for source conflicts, computed values and invalid catalog entries', async t => {
  const f = await fixture(t);
  await f.write('src/messages.js', "export const sayloMessages = { 'common:conflict': 'Different', 'common:ready': 'Ready' };");
  await f.write('src/view.ts', [
    "t('common:conflict'); t('common:bad'); t('new:label'); t('common:ready');",
    'export const sayloMessages = {',
    "  'common:conflict': 'Original',",
    "  'common:title': 'Would overwrite',",
    "  'common:bad': '{count, plural, one {One}}',",
    "  'new:label': 'Missing namespace',",
    "  'common:computed': `Hello ${name}`,",
    "  [runtimeKey]: 'Dynamic key',",
    '  ...other,',
    "  badKey: 'A key without a namespace',",
    '};',
  ].join('\n'));
  const args = ['--from', 'src'];
  const result = f.run([...args, '--draft-registration']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  const { blocked, diagnostics } = JSON.parse(result.stderr);
  assert.equal(blocked, true);
  assert.deepEqual(new Set(diagnostics.map(issue => issue.code)),
    new Set(['DECLARATION_CONFLICT', 'KEY_EXISTS', 'INVALID_ICU', 'NO_BASE_CATALOG', 'DYNAMIC_DECLARATION', 'INVALID_DECLARATION_KEY']));
  assert.deepEqual(diagnostics.filter(issue => issue.code === 'DYNAMIC_DECLARATION').map(issue => issue.location.line), [7, 8, 9]);
  const conflict = diagnostics.find(issue => issue.code === 'DECLARATION_CONFLICT');
  assert.deepEqual(conflict.location, { file: 'src/view.ts', line: 3, column: 3 });
  assert.match(conflict.message, /src\/messages\.js:1:/);
  assert.equal(diagnostics.find(issue => issue.code === 'INVALID_ICU').location.line, 5);
  assert.equal(await readFile(path.join(f.root, 'locales/en/common.json'), 'utf8'), JSON.stringify(f.messages));

  const previous = f.run(args);
  const usage = JSON.parse(previous.stdout);
  assert.equal(usage.format, 'saylo-key-usage/v1');
  assert.ok(usage.diagnostics.every(issue => issue.code === 'UNKNOWN_KEY'));
  assert.equal(previous.stderr, '');
});

test('route sessions reparse changed files and resolve current imports', async t => {
  const { createRouteAnalysisSession } = await import('../dist/index.js');
  const { root, write } = await fixture(t);
  for (let i = 0; i < 12; i++) await write('src/m'+i+'.ts', "store.t('common:title')");
  const options = { root, localesDir: 'locales', baseLocale: 'en', includeKeys: { from: ['src'] },
    routeEntries: { format: 'saylo-route-catalog-entries/v1', routes: { '/': ['src/m0.ts'] } } };
  const session = createRouteAnalysisSession();
  const first = await session.inspect(options);
  await write('src/m0.ts', "import './m1'; store.t('common:spare')");
  const next = await session.inspect(options);
  assert.equal(next.metrics.parsed, 1);
  assert.equal(next.metrics.hits, first.metrics.parsed - 1);
  assert.deepEqual(next.report, await inspectRouteCatalogScopes(options));
  await rm(path.join(root,'src/m1.ts'));
  assert.deepEqual((await session.inspect(options)).report, await inspectRouteCatalogScopes(options));
});

test('Astro discovery keeps dynamic templates for review and detects drift', async t => {
  const { root, run, write } = await fixture(t);
  await mkdir(path.join(root,'src/pages/news'), { recursive: true });
  await write('src/pages/news/index.astro', '<p>News</p>');
  const args = ['--from','src','--discover-routes','astro'];
  const draft = run([...args,'--emit-route-entries']);
  assert.equal(draft.status, 0, draft.stderr);
  assert.deepEqual(JSON.parse(draft.stdout).routes, { '/news': ['src/pages/news/index.astro'] });
  await write('baseline.json', draft.stdout);
  await write('src/pages/[id].astro', '---\nthrow Error()\n---');
  const next = run([...args,'--route-entries','baseline.json']);
  assert.equal(next.status, 1);
  assert.deepEqual(JSON.parse(next.stdout).changes.added, ['/[id]']);
  assert.equal(JSON.parse(next.stdout).review[0].routeId, '/[id]');
});

test('scope check distinguishes missing, reserved and retired routes', async t => {
  const { write, run } = await fixture(t);
  await write('src/page.ts', "store.t('common:title')");
  await write('routes.json', JSON.stringify({ format: 'saylo-route-catalog-entries/v1',
    routes: { '/': ['src/page.ts'], '/empty': ['entry.js'] },
    configuredScopes: { routes: { '/gone': [], '/empty': ['common'] } } }));
  const args = ['--from','src/page.ts','--from','entry.js','--route-entries','routes.json','--check-scopes'];
  const result = run(args);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const diff = JSON.parse(result.stdout);
  assert.deepEqual(diff.stale, ['/gone']);
  assert.deepEqual(diff.routes[0].missing, ['common']);
  assert.deepEqual(diff.routes[1].extra, ['common']);
  assert.equal(run([...args,'--fail-missing']).status, 1);
});
