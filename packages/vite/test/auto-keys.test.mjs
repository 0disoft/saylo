import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'vite';
import { parseCatalog } from '@0disoft/saylo-core';
import saylo, { inspectKeyUsage } from '../dist/index.js';
import { findIncludedKeys, readAutoKeys } from '../dist/auto-keys.js';
import { KeySourceCache } from '../dist/auto-key-cache.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { compileTemplateKey } from '../dist/auto-key-pattern.js';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

test('official Svelte syntax preserves keys in await branches, quoted each delimiters and nested expressions', async t => {
  const root = await fixture(t);
  const file = path.join(root, 'src/View.svelte');
  for (const [source, expected] of [
    [`{#await promise then value}<p>{t('demo:title')} {value}</p>{/await}`, ['demo:title']],
    [`{#await promise catch error}<p>{t('demo:two')} {error}</p>{/await}`, ['demo:two']],
    [`{#each [" as ", t('demo:one')] as item (t('demo:two'))}<p>{item}</p>{/each}`, ['demo:one', 'demo:two']],
    [`{#if /}/.test('x')}<p>{t('demo:title')}</p>{/if}`, ['demo:title']],
    [`{#if true}{@const label = t('demo:two')}<p title={t('demo:one')}>{label}</p>{/if}`, ['demo:one', 'demo:two']],
    [`<script lang="ts">const translate = i18n.t; const marker: string = '<!--';</script><p>{translate('demo:title')}</p>`, ['demo:title']],
    [`<style>p { --label: 'demo:unused'; color: var(--ink); }</style><p>{t('demo:title')}</p>`, ['demo:title']],
  ]) {
    assert.doesNotThrow(() => compile(source, { generate: 'server', filename: file }));
    await writeFile(file, source);
    assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), expected, source);
  }
  await writeFile(file, `{#await promise then value}<p>{t(key)}</p>{/await}`);
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/);
  await writeFile(file, `{#await promise then value}<p>{t('demo:two')}</p>`);
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Cannot analyze/);
});

test('Svelte block bindings preserve translator aliases and dynamic-key validation', async t => {
  const root = await fixture(t);
  const file = path.join(root, 'src/View.svelte');
  for (const source of [
    '{#each stores as { t: msg }}{msg(`demo:t${suffix}`)}{/each}',
    '{#each stores as { ["t"]: msg }}{msg(`demo:t${suffix}`)}{/each}',
    '{#each stores as [{ nested: { tParts: msg } }]}{msg(`demo:t${suffix}`)}{/each}',
    '{#await pending then { t: msg }}{msg(`demo:t${suffix}`)}{/await}',
    '{#await pending catch { ["tParts"]: msg }}{msg(`demo:t${suffix}`)}{/await}',
    '{#each translators as t}{t(`demo:t${suffix}`)}{/each}',
    '{#await pending then t}{t(`demo:t${suffix}`)}{/await}',
  ]) {
    assert.doesNotThrow(() => compile(source, { generate: 'server', filename: file }));
    await writeFile(file, source);
    assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), ['demo:title', 'demo:two'], source);
  }
  for (const source of [
    '{#each stores as { ["t"]: msg }}{msg(key)}{/each}',
    '{#await pending then { ["tParts"]: msg }}{msg(key)}{/await}',
  ]) {
    await writeFile(file, source);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/);
    assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'], dynamicKeys: ['demo:two'] }), ['demo:two']);
  }
  await writeFile(file, '{#each rows as { label = t("demo:one") }}{label}{t("demo:two")}{/each}');
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), ['demo:one', 'demo:two']);
});

test('production Svelte block aliases retain template keys through SSR rendering', async t => {
  const root = await fixture(t);
  await mkdir(path.join(root, 'locales/ko'), { recursive: true });
  await writeFile(path.join(root, 'locales/ko/demo.json'), JSON.stringify(messages));
  await writeFile(path.join(root, 'src/View.svelte'), `<script>export let stores; export let suffix;</script>
{#each stores as { ["t"]: msg }}<p>{msg(\`demo:t\${suffix}\`)}</p>{/each}`);
  await writeFile(path.join(root, 'src/main.ts'), `import { createStore } from '@0disoft/saylo-core/runtime';
import { initialCatalogs, baseLocale, initialLocale } from 'virtual:saylo';
export { default as View } from './View.svelte';
export const store = createStore({ catalogs: initialCatalogs, baseLocale, locale: initialLocale });`);
  const result = await build({ configFile: false, root, logLevel: 'silent',
    plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', includeKeys: { from: ['src'] },
      typegen: { outFile: 'generated.d.ts' } }),
    { name: 'compile-svelte-ssr', transform(source, id) {
      if (id.endsWith('.svelte')) return { code: compile(source, { generate: 'server', filename: id }).js.code, map: null };
    } }],
    resolve: { alias: { '@0disoft/saylo-core/runtime': fileURLToPath(new URL('../../core/dist/runtime.js', import.meta.url)) } },
    build: { ssr: true, outDir: 'out', minify: false,
      rolldownOptions: { input: path.join(root, 'src/main.ts'), preserveEntrySignatures: 'strict' } } });
  const chunks = result.output.filter(value => value.type === 'chunk');
  assert.ok(chunks.every(chunk => !chunk.code.includes('UNUSED_AUTO_KEY_MARKER')));
  const app = await import(pathToFileURL(path.join(root, 'out', chunks.find(chunk => chunk.isEntry).fileName)));
  t.after(() => app.store.dispose());
  assert.match(render(app.View, { props: { stores: [app.store], suffix: 'itle' } }).body, /<p>Hello<\/p>/);
  assert.match(render(app.View, { props: { stores: [app.store], suffix: 'wo' } }).body, /<p>Two<\/p>/);
  assert.throws(() => app.store.t('demo:unused'), { name: 'UnknownMessageError' });
});

test('many template substitutions cannot stall source selection on a short nonmatching key', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'src/main.js'),
    'export const label = (a,b,c,d,e,f,g,h) => t(`demo:${a}${b}${c}${d}${e}${f}${g}${h}missing`);');
  const source = `
    import { findIncludedKeys } from ${JSON.stringify(new URL('../dist/auto-keys.js', import.meta.url).href)};
    import { parseCatalog } from '@0disoft/saylo-core';
    const messages = { ['a'.repeat(80)]: 'Unused', ['b'.repeat(80) + 'missing']: 'Used' };
    const catalogs = [parseCatalog(JSON.stringify(messages), { locale: 'ko', namespace: 'demo' })];
    const started = performance.now();
    const keys = await findIncludedKeys(process.argv[1], catalogs, 'ko', { from: ['src'] });
    console.log(JSON.stringify({ keys, elapsedMs: performance.now() - started }));
  `;
  // The child deadline also bounds the regression when synchronous regex work blocks the event loop.
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source, root],
    { timeout: 10000, windowsHide: true });
  const result = JSON.parse(stdout);
  assert.deepEqual(result.keys, ['demo:' + 'b'.repeat(80) + 'missing']);
  t.diagnostic(`Template selection finished in ${result.elapsedMs.toFixed(3)}ms`);
});

test('template matching preserves literal order, empty substitutions and non-overlapping anchors', () => {
  for (const [pieces, key, expected] of [
    [['ab', 'ab'], 'ab', false], [['ab', 'ab'], 'abab', true],
    [['', 'x', '', 'x', ''], 'x', false], [['', 'x', '', 'x', ''], 'xx', true],
    [['demo:', 'a', 'a'], 'demo:aa', true], [['demo:', 'a', 'a'], 'demo:a', false],
    [['demo:', 'aba', 'ba'], 'demo:ababa', true], [['demo:', 'aba', 'ba'], 'demo:aba', false],
    [['demo:', '.', '+[x]$'], 'demo:a.b+[x]$', true],
    [['demo:', 'end'], 'demo:end\n', false],
    [['demo:', '終'], 'demo:🙂\n終', true],
  ]) assert.equal(compileTemplateKey(pieces)(key), expected, JSON.stringify({ pieces, key }));

  const literals = ['', 'a', '.', '\n'];
  for (const first of literals) for (const middle of literals) for (const last of literals) {
    const pieces = [first, middle, last];
    const pattern = pieces.map(piece => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    const oracle = new RegExp('^' + pattern + '$(?![\\s\\S])', 's');
    const matches = compileTemplateKey(pieces);
    for (const key of ['', 'a', 'aa', '.', '..', 'a.a', '\n', '\na\n', 'a\n', 'a.\na'])
      assert.equal(matches(key), oracle.test(key), JSON.stringify({ pieces, key }));
  }
});

test('resolved aliases follow named reexports and namespace members while preserving dynamic-call diagnostics', async t => {
  const root = await fixture(t);
  const main = path.join(root, 'src/main.ts');
  const translator = path.join(root, 'src/translators.ts');
  const bridge = path.join(root, 'src/bridge.ts');
  await writeFile(translator, 'const translate = i18n.t; export { translate as message };');
  await writeFile(bridge, `export { message as text } from '@/translators';`);
  const calls = [];
  const resolve = async (id, importer) => {
    calls.push([id, importer]);
    return id === '@/translators' ? translator : id === '$lib/bridge' ? bridge : undefined;
  };
  for (const source of [
    `import { text as msg } from '$lib/bridge'; msg(key);`,
    `import * as messages from '$lib/bridge'; messages.text(key);`,
    `import * as messages from '$lib/bridge'; const { text: msg } = messages; msg(key);`,
  ]) {
    await writeFile(main, source);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }, undefined, resolve), /Dynamic translation keys/);
    assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'], dynamicKeys: ['demo:two'] }, undefined, resolve), ['demo:two']);
  }
  await writeFile(main, "import { text as msg } from '$lib/bridge'; msg(`demo:t${suffix}`);");
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }, undefined, resolve), ['demo:title', 'demo:two']);
  assert.ok(calls.some(([id, importer]) => id === '@/translators' && importer === bridge));
  await writeFile(translator, 'export const message = (key: string) => key;');
  await writeFile(main, "import * as helpers from '$lib/bridge'; helpers.text(key);");
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }, undefined, resolve), []);
});

test('alias resolution never reads unscanned files and preserves resolver failure causes', async t => {
  const root = await fixture(t);
  const main = path.join(root, 'src/main.ts');
  await writeFile(main, "import { message as msg } from '@/hidden'; msg(key);");
  const outside = path.join(root, 'hidden.ts');
  await writeFile(outside, 'this is intentionally not parseable JavaScript');
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }, undefined, async () => outside),
    error => /outside scanned sources/.test(error.message) && error.message.includes(main) && error.message.includes(outside));
  const failure = new Error('Resolver failed');
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }, undefined, async () => { throw failure; }),
    error => error === failure);
});

test('type-only aliased imports and reexports never resolve or retain runtime keys', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'src/main.ts'), `import type * as types from '@/types';
import type { Message } from '@/types'; import { type Other } from '@/types';
export type { Message } from '@/types'; export { type Other } from '@/types';
export type * from '@/types';`);
  const resolve = async () => { assert.fail('Type-only alias reached the runtime resolver'); };
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }, undefined, resolve), []);
});

const parent = fileURLToPath(new URL('../../../.release/', import.meta.url));
async function fixture(t) {
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'auto-keys-'));
  t.after(async () => {
    assert.equal(path.dirname(root), parent.replace(/[\\/]$/, ''));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  return root;
}
const messages = { title: 'Hello', rich: '<b>Rich</b>', one: 'One', two: 'Two', fallback: 'Base only', unused: 'UNUSED_AUTO_KEY_MARKER' };
const catalogs = [parseCatalog(JSON.stringify(messages), { locale: 'ko', namespace: 'demo' })];

test('incremental selection rereads only edited files and relinks aliases against current source and catalogs', async t => {
  const root = await fixture(t);
  const main = path.join(root, 'src/main.ts');
  const helper = path.join(root, 'src/helper.ts');
  await writeFile(main, "import * as labels from './helper.js'; labels.translate(`demo:t${suffix}`); const marker = 'demo:new';");
  await writeFile(helper, 'export const translate = store.other;');
  await writeFile(path.join(root, 'src/ignored.astro'), 'This Astro file is outside the default scan.');
  const reads = [];
  const cache = new KeySourceCache(async file => {
    reads.push(path.basename(file));
    return readFile(file, 'utf8');
  });
  const scan = (input = catalogs) => findIncludedKeys(root, input, 'ko', { from: ['src'] }, undefined, undefined, undefined, cache);
  assert.deepEqual(await scan(), []);
  assert.deepEqual(await scan(), []);
  assert.deepEqual(reads.sort(), ['helper.ts', 'main.ts']);
  reads.length = 0;
  await writeFile(helper, 'export const translate = store.t;');
  assert.deepEqual(await scan(), ['demo:title', 'demo:two']);
  assert.deepEqual(reads, ['helper.ts']);
  reads.length = 0;
  const updated = [parseCatalog(JSON.stringify({ ...messages, new: 'New' }), { locale: 'ko', namespace: 'demo' })];
  assert.deepEqual(await scan(updated), ['demo:new', 'demo:title', 'demo:two']);
  assert.deepEqual(reads, []);
  await rm(helper);
  await assert.rejects(scan(), /cannot be resolved within scanned sources/);
});

test('read-only key report shares build selection and preserves original JS, Vue and Svelte positions', async t => {
  const root = await fixture(t);
  const locales = path.join(root, 'locales/ko');
  const base = JSON.stringify(messages);
  await mkdir(locales, { recursive: true });
  await writeFile(path.join(locales, 'demo.json'), base);
  const ts = "import { translate as tr } from '@app/translate';\r\nconst marker = 'demo:rich';\r\ntr('demo:one');\r\ntr(`demo:t${suffix}`);\r\ntr(runtimeKey);";
  const vue = `<script setup>\nconst label = t('demo:one');\n</script>\n<!-- ignore -->\n<template>\n  <p v-if="&quot;ok&quot; && t('demo:title')">{{ t('demo:two') }}</p>\n</template>`;
  const svelte = `<script>\nconst label = t('demo:one');\n</script>\n{#each rows as { label = t('demo:rich') }}{label}{t('demo:two')}{/each}`;
  await Promise.all([writeFile(path.join(root, 'src/main.ts'), ts), writeFile(path.join(root, 'src/View.vue'), vue),
    writeFile(path.join(root, 'src/View.svelte'), svelte), writeFile(path.join(root, 'src/translate.ts'), 'export const translate = store.t;')]);
  const resolveImport = async specifier => specifier === '@app/translate' ? path.join(root, 'src/translate.ts') : undefined;
  const includeKeys = { from: ['src'], dynamicKeys: ['demo:fallback'] };
  const options = { root, localesDir: 'locales', baseLocale: 'ko', includeKeys, resolveImport };
  const report = await inspectKeyUsage(options);
  assert.equal(report.format, 'saylo-key-usage/v1');
  assert.equal(report.blocked, false);
  assert.deepEqual(report.selectedKeys, await findIncludedKeys(root, catalogs, 'ko', includeKeys, undefined, resolveImport));
  assert.deepEqual(report.declaredDynamicKeys, ['demo:fallback']);
  assert.deepEqual(report.unreferencedCandidates, ['demo:unused']);
  assert.deepEqual(report.diagnostics, [{ code: 'DYNAMIC_KEY', location: { file: 'src/main.ts', line: 5, column: 1 }, blocking: false,
    message: 'The translation key cannot be determined statically.' }]);
  for (const [file, source, line, text, key, kind] of [
    ['src/main.ts', ts, 2, "'demo:rich'", 'demo:rich', 'literal'],
    ['src/main.ts', ts, 3, 'tr(', 'demo:one', 'call'],
    ['src/main.ts', ts, 4, 'tr(', 'demo:two', 'template'],
    ['src/View.vue', vue, 2, 't(', 'demo:one', 'call'],
    ['src/View.vue', vue, 6, "t('demo:title')", 'demo:title', 'call'],
    ['src/View.vue', vue, 6, "t('demo:two')", 'demo:two', 'call'],
    ['src/View.svelte', svelte, 4, "t('demo:rich')", 'demo:rich', 'call'],
  ]) {
    const column = source.split(/\r?\n/)[line - 1].indexOf(text) + 1;
    assert.ok(report.usages.some(usage => usage.file === file && usage.line === line && usage.column === column &&
      usage.key === key && usage.kind === kind), `${file}:${line}:${column} ${kind} ${key}`);
  }
  assert.deepEqual(await inspectKeyUsage(options), report);
  assert.equal(await readFile(path.join(locales, 'demo.json'), 'utf8'), base);
  await assert.rejects(readFile(path.join(root, 'generated.d.ts')), { code: 'ENOENT' });
});

test('key report preserves evidence while marking invalid sources, unresolved imports and dynamic keys as blocking', async t => {
  const root = await fixture(t);
  await mkdir(path.join(root, 'locales/ko'), { recursive: true });
  await writeFile(path.join(root, 'locales/ko/demo.json'), JSON.stringify(messages));
  await writeFile(path.join(root, 'src/broken.ts'), 'const broken = (');
  await writeFile(path.join(root, 'src/main.ts'), `import { translate } from './missing.js';\nt('demo:one');\nt('demo:absent');\nt(runtimeKey);\nconsume(t);`);
  const report = await inspectKeyUsage({ root, localesDir: 'locales', baseLocale: 'ko', includeKeys: { from: ['src'] } });
  assert.equal(report.blocked, true);
  assert.deepEqual(report.unreferencedCandidates, []);
  assert.ok(report.usages.some(usage => usage.key === 'demo:one' && usage.kind === 'call'));
  assert.deepEqual(report.diagnostics.map(({ code, location, blocking }) => [code, location?.file, location?.line, location?.column, blocking]), [
    ['UNSUPPORTED_SOURCE', 'src/broken.ts', undefined, undefined, true],
    ['UNRESOLVED_IMPORT', 'src/main.ts', 1, 27, true],
    ['UNKNOWN_KEY', 'src/main.ts', 3, 1, true],
    ['DYNAMIC_KEY', 'src/main.ts', 4, 1, true],
    ['TRANSLATOR_ESCAPE', 'src/main.ts', 5, 1, true],
  ]);
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Cannot analyze/);
});

test('class field translator references require explicit dynamic preservation', async t => {
  const root = await fixture(t);
  const file = path.join(root, 'src/main.ts');
  for (const source of [
    'class View { translate = i18n.t; render(key) { return this.translate(key); } }',
    'class View { parts = i18n.tParts; render(key) { return this.parts(key); } }',
    'class View { #translate = i18n.t; render(key) { return this.#translate(key); } }',
    'class View { static translate = i18n.t; static render(key) { return this.translate(key); } }',
    'class View { readonly translate = (i18n.t as typeof i18n.t)!; render(key) { return this.translate(key); } }',
    'const message = i18n.t; class View { translate = message; render(key) { return this.translate(key); } }',
    'class View { [field] = i18n.t; render(key) { return this[field](key); } }',
  ]) {
    await writeFile(file, source);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/, source);
    assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'], dynamicKeys: ['demo:two'] }), ['demo:two']);
  }
  await writeFile(file, 'class View { translate = helper.format; render(key) { return this.translate(key); } }');
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), []);
});

test('production class field aliases fail before typegen and explicit keys preserve runtime translation', async t => {
  const root = await fixture(t);
  for (const locale of ['ko', 'en']) {
    await mkdir(path.join(root, 'locales', locale), { recursive: true });
    await writeFile(path.join(root, 'locales', locale, 'demo.json'),
      JSON.stringify({ two: locale === 'ko' ? '기준 문구' : 'Second', unused: 'CLASS_UNUSED_MARKER' }));
  }
  await writeFile(path.join(root, 'src/main.ts'), `import { createStore } from '@0disoft/saylo-core/runtime';
import { initialCatalogs, baseLocale, initialLocale } from 'virtual:saylo';
export const store = createStore({ catalogs: initialCatalogs, baseLocale, locale: initialLocale });
class View { #translate = store.t; render(key: string) { return this.#translate(key); } }
export const view = new View();`);
  const generated = path.join(root, 'generated.d.ts');
  await writeFile(generated, '// Preserve previous types');
  const bundle = includeKeys => build({ configFile: false, root, logLevel: 'silent',
    plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', initialLocale: 'en', includeKeys,
      typegen: { outFile: 'generated.d.ts' } })],
    resolve: { alias: { '@0disoft/saylo-core/runtime': fileURLToPath(new URL('../../core/dist/runtime.js', import.meta.url)) } },
    build: { outDir: 'out', minify: false,
      rolldownOptions: { input: path.join(root, 'src/main.ts'), preserveEntrySignatures: 'strict' } } });
  await assert.rejects(bundle({ from: ['src'] }), /Dynamic translation keys/);
  assert.equal(await readFile(generated, 'utf8'), '// Preserve previous types');
  const result = await bundle({ from: ['src'], dynamicKeys: ['demo:two'] });
  const chunks = result.output.filter(value => value.type === 'chunk');
  assert.ok(chunks.every(chunk => !chunk.code.includes('CLASS_UNUSED_MARKER')));
  const entry = chunks.find(chunk => chunk.isEntry);
  const app = await import(pathToFileURL(path.join(root, 'out', entry.fileName)));
  t.after(() => app.store.dispose());
  assert.equal(app.view.render('demo:two'), 'Second');
  app.store.setLocale('ko');
  assert.equal(app.view.render('demo:two'), '기준 문구');
  assert.throws(() => app.view.render('demo:unused'), { name: 'UnknownMessageError' });
});

test('reverse alias chains and cross-file cycles retain dynamic-call detection', async t => {
  const root = await fixture(t);
  const chain = Array.from({ length: 1500 }, (_, i) => `const alias${i} = ${i === 1499 ? 'i18n.t' : `alias${i + 1}`};`).join('\n');
  await writeFile(path.join(root, 'src/a.ts'), 'let cycleA = cycleB; let cycleB = cycleA; cycleA = alias0; cycleB(key);');
  await writeFile(path.join(root, 'src/z.ts'), chain);
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys in src[\\/]a.ts/);
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'], dynamicKeys: ['demo:title'] }), ['demo:title']);
  await writeFile(path.join(root, 'src/a.ts'), 'let cycleA = cycleB; let cycleB = cycleA; cycleB(key);');
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src/a.ts'] }), []);
});

test('repeated template patterns preserve literal regex characters, namespace scope, and sorted unique keys', async t => {
  const root = await fixture(t);
  const data = ['demo', 'help'].map(namespace => parseCatalog('{"part.1":"A","part+2":"B","other":"C"}', { locale: 'ko', namespace }));
  await writeFile(path.join(root, 'src/a.ts'), Array.from({ length: 50 }, () => 't(`demo:part.${suffix}`);').join('\n'));
  await writeFile(path.join(root, 'src/b.ts'), 't(`${namespace}:part.${suffix}`);');
  assert.deepEqual(await findIncludedKeys(root, data, 'ko', { from: ['src/a.ts'] }), ['demo:part.1']);
  assert.deepEqual(await findIncludedKeys(root, data, 'ko', { from: ['src'] }), ['demo:part.1', 'help:part.1']);
});

test('automatic selection parses TS/JSX, aliases, Vue expressions and Svelte control blocks without executing sources', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'src/translator.ts'), 'export const t = i18n.t;');
  await writeFile(path.join(root, 'src/code.tsx'), `import { t as tr } from './translator';
const { tParts: parts } = useI18n(); const translate = i18n.t;
export const view = <div>{tr('demo:title')}{parts('demo:rich')}{translate('demo:one')}</div>;
// t('demo:unused') must not count as usage.
throw new Error('Sources must never execute during analysis');`);
  await writeFile(path.join(root, 'src/View.vue'), `<script setup lang="ts">const n: number = 1;</script>
<template><p :title="t('demo:two')" :data="{ value: t('demo:one'), n: 1 }" @click="n++; t('demo:two')">{{ t('demo:one') }}</p></template>`);
  await writeFile(path.join(root, 'src/View.svelte'), `<script lang="ts">let name: string = 'x';</script>
{#if name}<p>{t('demo:fallback')}</p>{:else}<p>{tParts('demo:rich')}</p>{/if}`);
  await mkdir(path.join(root, 'src/node_modules'));
  await writeFile(path.join(root, 'src/node_modules/ignored.ts'), `t('demo:unused')`);
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }),
    ['demo:fallback', 'demo:one', 'demo:rich', 'demo:title', 'demo:two']);
});

test('template patterns conservatively preserve every matching key and unresolved dynamic aliases require an explicit list', async t => {
  const root = await fixture(t);
  const file = path.join(root, 'src/main.ts');
  await writeFile(file, 'const a = i18n.t(`demo:${suffix}`);');
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), Object.keys(messages).map(key => `demo:${key}`).sort());
  await writeFile(file, 'const translate = i18n.t; translate(key);');
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/);
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'], dynamicKeys: ['demo:two'] }), ['demo:two']);
  await writeFile(file, `const key: 'demo:one' | 'demo:two' = choose(); t(key);`);
  // Declared dynamic behavior remains explicit even when literal types are visible.
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'], dynamicKeys: ['demo:one', 'demo:two'] }), ['demo:one', 'demo:two']);
});

test('invalid paths, unsupported syntax and incomplete automatic configuration fail before pruning', async t => {
  const root = await fixture(t);
  for (const config of [{}, { from: [] }, { from: [1] }, { from: ['src'], dynamicKeys: ['bad'] }])
    assert.throws(() => readAutoKeys(config), /Automatic includeKeys/);
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /No JavaScript/);
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['../'] }), /escapes Vite root/);
  await writeFile(path.join(root, 'src/broken.ts'), 'const =');
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Cannot analyze/);
});

test('bound translators and call/apply aliases cannot silently drop dynamic keys', async t => {
  const root = await fixture(t), file = path.join(root, 'src/main.ts');
  for (const code of ['const msg = i18n.t.bind(i18n); msg(key);', 'i18n.t.call(i18n, key);', 'i18n.t.apply(i18n, values);', 'items.map(i18n.t);']) {
    await writeFile(file, code);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/);
  }
  await writeFile(file, `i18n.t.call(i18n, 'demo:one'); i18n.t.apply(i18n, ['demo:two']);`);
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), ['demo:one', 'demo:two']);
  await rm(file);
  await writeFile(path.join(root, 'src/View.svelte'), `{#each items as item (t('demo:title'))}<p>{item}</p>{/each}`);
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), ['demo:title']);
  await writeFile(path.join(root, 'src/View.svelte'), `{#snippet row(label = t('demo:two'))}<p>{label}</p>{/snippet}`);
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), ['demo:two']);
  await writeFile(path.join(root, 'src/View.vue'), '<template src="./external.html" />');
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /External SFC/);
});

test('typed and inline-bound translator calls preserve dynamic-key diagnostics', async t => {
  const root = await fixture(t), file = path.join(root, 'src/main.tsx');
  for (const source of [
    'const translate = i18n.t as typeof i18n.t; translate(key);',
    'const translate = i18n.t!; translate(key);',
    '(i18n.t satisfies Function)(key);',
    'i18n.t.bind(i18n)(key);',
    '(i18n.t as Function).call(i18n, key);',
    'i18n.t.apply(i18n, values as [string]);',
    'function render({ t: translate }) { return translate(key); }',
    'const { nested: { tParts: parts } } = context; parts(key);',
  ]) {
    await writeFile(file, source);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/, source);
    assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'], dynamicKeys: ['demo:one'] }), ['demo:one']);
  }
  await writeFile(file, 'const translate = i18n.t as typeof i18n.t; translate(`demo:${suffix}` as string);');
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), Object.keys(messages).map(key => `demo:${key}`).sort());
  await writeFile(file, "(i18n.t as Function).apply(i18n, ['demo:two'] as const);");
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), ['demo:two']);
});

test('translator callbacks passed through JSX, defaults and logical expressions need explicit dynamic preservation', async t => {
  const root = await fixture(t), file = path.join(root, 'src/main.tsx');
  for (const source of [
    'const view = <Widget translate={i18n.t} />;',
    'const view = <Widget translate={i18n.t as Function} />;',
    'const translate = i18n.t || fallback; translate(key);',
    'function render(translate = i18n.t) { return translate(key); }',
    'const translate = (0, i18n.t); translate(key);',
    'const view = new Widget(i18n.t);',
    'const translate = i18n.t; export { translate as default };',
  ]) {
    await writeFile(file, source);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/, source);
    assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'], dynamicKeys: ['demo:two'] }), ['demo:two']);
  }
  await rm(file);
  for (const [name, source] of [
    ['View.svelte', '<Widget translate={i18n.t} />'],
    ['View.vue', '<template><Widget :translate="i18n.t" /></template>'],
  ]) {
    const component = path.join(root, 'src', name);
    await writeFile(component, source);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/, name);
    await rm(component);
  }
});

test('template substitutions retain keys containing escaped line terminators', async t => {
  const root = await fixture(t);
  const ids = ['line\nbreak', 'line\rbreak', 'line\u2028break', 'line\u2029break'];
  const data = [parseCatalog(JSON.stringify(Object.fromEntries(ids.map(id => [id, 'Hello']))), { locale: 'ko', namespace: 'demo' })];
  await writeFile(path.join(root, 'src/main.ts'), 't(`demo:${suffix}`);');
  assert.deepEqual(await findIncludedKeys(root, data, 'ko', { from: ['src'] }), ids.map(id => `demo:${id}`).sort());
});

test('SFC comment removal never erases script code and rejects ambiguous template markers', async t => {
  const root = await fixture(t);
  for (const extension of ['vue', 'svelte']) {
    const file = path.join(root, 'src', `View.${extension}`);
    await writeFile(file, '<script>const opening = "<!--"; t(key); const closing = "-->";</script>');
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/, extension);
    await writeFile(file, '<!-- <script>t(key);</script> --><script>const title = "demo:title";</script>');
    assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), ['demo:title']);
    await writeFile(file, '<script SRC="./external.ts"></script>');
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /External SFC/, extension);
    await writeFile(file, extension === 'vue'
      ? `<template><p>{{ '<!--' + t(key) + '-->' }}</p></template>`
      : `<p>{'<!--' + t(key) + '-->'}</p>`);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /explicit includeKeys/, extension);
    await writeFile(file, extension === 'vue'
      ? `<template><p :title="'<!--' + t(key) + '-->'"></p></template>`
      : `<p title={'<!--' + t(key) + '-->'}></p>`);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /explicit includeKeys/, extension);
    await rm(file);
  }
});

test('real automatic production builds prune unused messages and preserve translation, fallback, types and dynamic overrides', async t => {
  const root = await fixture(t);
  for (const locale of ['ko', 'en']) {
    await mkdir(path.join(root, 'locales', locale), { recursive: true });
    await writeFile(path.join(root, 'locales', locale, 'demo.json'), JSON.stringify(locale === 'ko' ? messages : { title: 'English', two: 'Second' }));
  }
  await writeFile(path.join(root, 'src/main.ts'), `import { createStore } from '@0disoft/saylo-core/runtime';
import { initialCatalogs, baseLocale, initialLocale } from 'virtual:saylo';
export const store = createStore({ catalogs: initialCatalogs, baseLocale, locale: initialLocale });
export const title = () => store.t('demo:title');
export const fallback = () => store.t('demo:fallback');
export const dynamic = (key: string) => store.t(key);`);
  const result = await build({ configFile: false, root, logLevel: 'silent',
    plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', includeKeys: { from: ['src'], dynamicKeys: ['demo:two'] }, typegen: { outFile: 'generated.d.ts' } })],
    resolve: { alias: { '@0disoft/saylo-core/runtime': fileURLToPath(new URL('../../core/dist/runtime.js', import.meta.url)),
      '@0disoft/saylo-vite/client': fileURLToPath(new URL('../dist/client.js', import.meta.url)) } },
    build: { outDir: 'out', minify: false, rolldownOptions: { input: path.join(root, 'src/main.ts'), preserveEntrySignatures: 'strict' } } });
  const chunks = result.output.filter(value => value.type === 'chunk');
  assert.ok(chunks.every(chunk => !chunk.code.includes('UNUSED_AUTO_KEY_MARKER')));
  const entry = chunks.find(chunk => chunk.isEntry);
  const app = await import(pathToFileURL(path.join(root, 'out', entry.fileName)));
  t.after(() => app.store.dispose());
  app.store.setLocale('en');
  assert.equal(app.title(), 'English');
  assert.equal(app.fallback(), 'Base only');
  assert.equal(app.dynamic('demo:two'), 'Second');
  assert.throws(() => app.dynamic('demo:unused'), { name: 'UnknownMessageError' });
  assert.match(await readFile(path.join(root, 'generated.d.ts'), 'utf8'), /demo:unused/);
});

test('exported named aliases are followed and escaping translator references require dynamic preservation', async t => {
  const root = await fixture(t), file = path.join(root, 'src/translators.ts');
  await writeFile(file, `const { t } = useI18n(); export { t as message };`);
  await writeFile(path.join(root, 'src/main.ts'), `import { message as msg } from './translators'; msg(key);`);
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/);
  await rm(path.join(root, 'src/main.ts'));
  for (const source of ['export default i18n.t;', 'function translator() { return i18n.t; }', 'function translator() { return i18n.t.bind(i18n); }',
    'consume(i18n.t.bind(i18n));', 'const api = { message: i18n.t };', 'const values = [i18n.t];']) {
    await writeFile(file, source);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/);
    assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'], dynamicKeys: ['demo:one'] }), ['demo:one']);
  }
});

test('namespace imports retain exported translator aliases without treating unrelated object methods as translators', async t => {
  const root = await fixture(t), file = path.join(root, 'src/main.ts');
  await writeFile(path.join(root, 'src/translators.ts'), 'const translate = i18n.t; export { translate as message };');
  for (const source of [
    "import * as messages from './translators'; messages.message(key);",
    "messages.message(key); import * as messages from './translators';",
    "import * as messages from './translators'; const { message: msg } = messages; msg(key);",
    "import * as messages from './translators'; const msg = messages.message; msg(key);",
    "import * as messages from './translators'; messages.message.bind(messages)(key);",
    "import * as messages from './translators'; const alias = messages; alias.message(key);",
    "import * as messages from './translators'; const first = messages; const alias = first; alias.message(key);",
    "import * as messages from './translators'; const alias = messages; const { message: msg } = alias; msg(key);",
    "import * as messages from './translators'; passToConsumer(messages);",
    "import * as messages from './translators'; export const forwarded = messages;",
    "import * as messages from './translators'; const copy = { ...messages }; copy.message(key);",
    "import * as messages from './translators'; const { ...copy } = messages; copy.message(key);",
    "import * as messages from './translators'; const { [member]: msg } = messages; msg(key);",
    "import * as messages from './translators'; messages[member](key);",
  ]) {
    await writeFile(file, source);
    await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/, source);
  }
  await writeFile(file, "import * as messages from './translators'; const { message: msg } = messages; msg(`demo:${suffix}`);");
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), Object.keys(messages).map(key => `demo:${key}`).sort());
  await writeFile(file, 'const logger = getLogger(); logger.message(key);');
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), []);
});

test('namespace tracking follows scanned module exports without classifying unrelated namespaces as translators', async t => {
  const root = await fixture(t), file = path.join(root, 'src/main.ts');
  await writeFile(path.join(root, 'src/translators.ts'), 'const translate = i18n.t; export { translate as message };');
  await writeFile(path.join(root, 'src/helpers.ts'), 'const message = (key: string) => key; export { message };');
  await writeFile(file, `import * as React from 'react'; import * as helpers from './helpers';
    const copy = { ...React }; passToConsumer(React); const { ...rest } = React;
    const local = { ...helpers }; helpers.message(key);`);
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), []);
  await writeFile(path.join(root, 'src/bridge.ts'), `import { message as msg } from './translators.js'; export { msg as text };`);
  await writeFile(file, `import * as messages from './bridge'; messages.text(key);`);
  await assert.rejects(findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), /Dynamic translation keys/);
  await writeFile(file, `import * as messages from './bridge'; messages.text(\`demo:\${suffix}\`);`);
  assert.deepEqual(await findIncludedKeys(root, catalogs, 'ko', { from: ['src'] }), Object.keys(messages).map(key => `demo:${key}`).sort());
});

test('Vite watch rebuilds reanalyze edited source keys and fresh catalog contents', { timeout: 20000 }, async t => {
  const root = await fixture(t);
  await mkdir(path.join(root, 'locales/ko'), { recursive: true });
  const catalog = path.join(root, 'locales/ko/demo.json');
  await writeFile(catalog, JSON.stringify({ title: 'WATCH_TITLE_MARKER', two: 'WATCH_TWO_MARKER', unused: 'WATCH_UNUSED_MARKER' }));
  const main = path.join(root, 'src/main.ts');
  await writeFile(path.join(root, 'src/translators.ts'), `import { createStore } from '@0disoft/saylo-core/runtime';
import { initialCatalogs, baseLocale, initialLocale } from 'virtual:saylo';
const store = createStore({ catalogs: initialCatalogs, baseLocale, locale: initialLocale });
const message = store.t; export { message };`);
  const entry = key => `import { message as msg } from '@/translators';
export const value = (suffix = ${JSON.stringify(key.at(-1))}) => msg(\`${key.slice(0, -1)}\${suffix}\`);`;
  await writeFile(main, entry('demo:title'));
  const outputs = [], failures = [];
  const watcher = await build({ configFile: false, root, logLevel: 'silent',
    plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', includeKeys: { from: ['src'] }, typegen: { outFile: 'generated.d.ts' } }),
      { name: 'watch-evidence', generateBundle(_options, bundle) { outputs.push(Object.values(bundle).filter(value => value.type === 'chunk').map(value => value.code).join('\n')); } }],
    resolve: { alias: { '@0disoft/saylo-core/runtime': fileURLToPath(new URL('../../core/dist/runtime.js', import.meta.url)),
      '@': path.join(root, 'src'),
      '@0disoft/saylo-vite/client': fileURLToPath(new URL('../dist/client.js', import.meta.url)) } },
    build: { outDir: 'out', watch: {}, minify: false, rolldownOptions: { input: main, preserveEntrySignatures: 'strict' } } });
  watcher.on('event', event => {
    if (event.code === 'ERROR') failures.push(event.error);
    if (event.code === 'BUNDLE_END') void event.result.close();
  });
  async function waitFor(count) {
    const deadline = Date.now() + 5000;
    while (outputs.length < count && !failures.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    if (failures.length) throw failures[0];
    assert.ok(outputs.length >= count, `Expected watch build ${count}; got ${outputs.length}`);
  }
  try {
    await waitFor(1);
    assert.match(outputs.at(-1), /WATCH_TITLE_MARKER/);
    assert.doesNotMatch(outputs.at(-1), /WATCH_TWO_MARKER|WATCH_UNUSED_MARKER/);
    const before = outputs.length;
    await writeFile(main, entry('demo:two'));
    await waitFor(before + 1);
    assert.match(outputs.at(-1), /WATCH_TWO_MARKER/);
    assert.doesNotMatch(outputs.at(-1), /WATCH_TITLE_MARKER|WATCH_UNUSED_MARKER/);
    const next = outputs.length;
    await writeFile(catalog, JSON.stringify({ title: 'WATCH_TITLE_MARKER', two: 'WATCH_UPDATED_MARKER', added: 'new type' }));
    await waitFor(next + 1);
    assert.match(outputs.at(-1), /WATCH_UPDATED_MARKER/);
    assert.doesNotMatch(outputs.at(-1), /WATCH_TWO_MARKER/);
    assert.match(await readFile(path.join(root, 'generated.d.ts'), 'utf8'), /demo:added/);
  } finally { await watcher.close(); }
});
