import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter, on } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'vite';
import { CatalogError, parseCatalog } from '@0disoft/saylo-core';
import saylo, { loadProjectConfig } from '../dist/index.js';
import { createStaticCatalogSource } from '../dist/client.js';
import { CatalogRegistry } from '../dist/catalog-registry.js';
import { RESOLVED_LAZY, renderVirtualModule } from '../dist/virtual-modules.js';
import { scheduler } from '../../../scripts/test/helpers/scheduler.mjs';
import { inspectProject } from '../../typegen/dist/catalog-audit.js';

function registry() {
  const catalog = (locale, namespace, text) => parseCatalog(JSON.stringify({ title: text }), { locale, namespace });
  return new CatalogRegistry('build', 'ko', [catalog('ko', 'demo', 'BOOT_KO'), catalog('en', 'demo', 'LAZY_EN'),
    catalog('ko', 'help', 'FALLBACK_HELP')]);
}
const entries = r => r.manifest().catalogs.filter(m => m.status === 'present' && m.key.locale !== 'ko')
  .map(m => ({ key: m.key, load: async () => r.load(m.key.locale, m.key.namespace) }));
const boot = r => [r.load('ko', 'demo'), r.load('ko', 'help')];

test('Vite reads the shared JSON settings independently of its project root', async t => {
  const root = await completeFixture(t);
  const file = path.join(root, 'saylo.config.json');
  await writeFile(file, JSON.stringify({ localesDir: 'locales', baseLocale: 'ko', richText: { demo: { hello: ['link'] } } }));
  await writeFile(path.join(root, 'locales/ko/demo.json'), '{"hello":"<lnik>bad</lnik>"}');
  const plugin = saylo(loadProjectConfig(file));
  try { await assert.rejects(plugin.configResolved({ root: os.tmpdir(), command: 'build' }), error => error.diagnostics?.[0].code === 'INVALID_RICH_TEXT'); }
  finally { await plugin.closeBundle(); }
});

test('misspelled rich policy keys fail before replacing generated declarations', async t => {
  const root = await completeFixture(t);
  const out = path.join(root, 'generated.d.ts');
  await writeFile(out, '// last good types');
  for (const richText of [{ missing: { hello: ['link'] } }, { demo: { typo: ['link'] } }]) {
    const plugin = saylo({ localesDir: 'locales', baseLocale: 'ko', richText, typegen: { outFile: 'generated.d.ts' } });
    try { await assert.rejects(plugin.configResolved({ root, command: 'build' }), /absent from the base catalogs/); }
    finally { await plugin.closeBundle(); }
    assert.equal(await readFile(out, 'utf8'), '// last good types');
  }
});

for (const includeKeys of [undefined, ['demo:hello']]) {
  test(`production watch refreshes catalog-only edits (${includeKeys ? 'manual keys' : 'all keys'})`, { timeout: 20000 }, async t => {
    const root = await completeFixture(t);
    await writeFile(path.join(root, 'main.js'), "export { initialCatalogs } from 'virtual:saylo';");
    const outputs = [], failures = [];
    const watcher = await build({ configFile: false, root, logLevel: 'silent',
      plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', includeKeys, typegen: { outFile: 'generated.d.ts' } }),
        { name: 'watch-output', generateBundle(_options, bundle) {
          outputs.push(Object.values(bundle).filter(value => value.type === 'chunk').map(value => value.code).join('\n'));
        } }],
      resolve: { alias: { '@0disoft/saylo-vite/client': fileURLToPath(new URL('../dist/client.js', import.meta.url)) } },
      build: { outDir: 'out', watch: {}, minify: false,
        rolldownOptions: { input: path.join(root, 'main.js'), preserveEntrySignatures: 'strict' } } });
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
      const before = outputs.length;
      await writeFile(path.join(root, 'locales/ko/demo.json'), '{"hello":"WATCH_REFRESHED","added":"new type"}');
      await waitFor(before + 1);
      assert.match(outputs.at(-1), /WATCH_REFRESHED/);
      assert.doesNotMatch(outputs.at(-1), /ko \{name\}/);
      assert.match(await readFile(path.join(root, 'generated.d.ts'), 'utf8'), /demo:added/);
      if (includeKeys) assert.doesNotMatch(outputs.at(-1), /new type/);
    } finally { await watcher.close(); }
  });
}

test('nested production builds release typegen ownership before the outer closeBundle and refresh on rebuild', async t => {
  const root = await completeFixture(t);
  const outer = saylo({ localesDir: 'locales', baseLocale: 'ko', typegen: { outFile: 'generated.d.ts' } });
  const inner = saylo({ localesDir: 'locales', baseLocale: 'ko', typegen: { outFile: 'generated.d.ts' } });
  const context = { addWatchFile() {} };
  try {
    await outer.configResolved({ root, command: 'build' });
    await outer.buildStart.call(context);
    await inner.configResolved({ root, command: 'build' });
    await inner.buildStart.call(context); // SvelteKit starts client build from SSR writeBundle.
    await writeFile(path.join(root, 'locales/ko/demo.json'), '{"hello":"ko {name}","added":"new"}');
    await outer.buildStart.call(context);
    assert.match(await readFile(path.join(root, 'generated.d.ts'), 'utf8'), /demo:added/);
  } finally { await inner.closeBundle(); await outer.closeBundle(); }
});

test('static cancellation is per caller and abandoned imports cannot overwrite a new flight', async () => {
  const r = registry(), clock = scheduler(), loads = [];
  const source = createStaticCatalogSource(r.manifest(), boot(r), [{ key: { locale: 'en', namespace: 'demo' },
    load: signal => new Promise((resolve, reject) => loads.push({ resolve, reject, signal })) }], { timeoutMs: 100, schedule: clock.schedule });
  const a = new AbortController(), b = new AbortController(), reason = new Error('navigation');
  const first = assert.rejects(source.loadCatalog('en', 'demo', a.signal), e => e.code === 'ABORTED' && e.cause === reason);
  const second = source.loadCatalog('en', 'demo', b.signal);
  const secondFailure = assert.rejects(second, { code: 'ABORTED' });
  await Promise.resolve(); a.abort(reason); await first;
  assert.equal(loads.length, 1);
  assert.equal(loads[0].signal.aborted, false);
  b.abort(); await secondFailure;
  assert.equal(loads[0].signal.reason.code, 'ABORTED');
  const fresh = source.loadCatalog('en', 'demo'); await Promise.resolve();
  loads[0].resolve(r.load('en', 'demo'));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(source.getCatalogs().length, 2);
  const joined = source.loadCatalog('en', 'demo'); await Promise.resolve();
  assert.equal(loads.length, 2);
  loads[1].resolve(r.load('en', 'demo'));
  assert.equal(await fresh, await joined);
  assert.equal(clock.size, 0);
});

test('a static source deadline releases hung imports and keeps other consumers active', async () => {
  const r = registry(), clock = scheduler(), loads = [];
  const source = createStaticCatalogSource(r.manifest(), boot(r), [{ key: { locale: 'en', namespace: 'demo' },
    load: () => new Promise((resolve, reject) => loads.push({ resolve, reject })) }], { timeoutMs: 100, schedule: clock.schedule });
  const a = new AbortController();
  const cancelled = assert.rejects(source.loadCatalog('en', 'demo', a.signal), { code: 'ABORTED' });
  const timeout = assert.rejects(source.loadCatalog('en', 'demo'), { code: 'TIMEOUT' });
  await Promise.resolve(); a.abort(); await cancelled;
  clock.tick(99); assert.equal(loads.length, 1);
  clock.tick(1); await timeout;
  const recovered = source.loadCatalog('en', 'demo'); await Promise.resolve();
  loads[0].reject(new Error('late import rejection'));
  loads[1].resolve(r.load('en', 'demo')); await recovered;
  assert.equal(clock.size, 0);
});

test('static catalog results honor elapsed time even when the timeout callback is delayed', async t => {
  for (const elapsed of [99, 100, 101]) await t.test(`${elapsed}ms`, async () => {
    for (const fails of [false, true]) {
      const r = registry(), clock = scheduler(), loads = [];
      let now = 0;
      const cause = new Error('import failed');
      const outcome = r.load('en', 'demo');
      const source = createStaticCatalogSource(r.manifest(), boot(r), [{ key: outcome.key,
        load() { const pending = Promise.withResolvers(); loads.push(pending); return pending.promise; },
      }], { timeoutMs: 100, schedule: clock.schedule, now: () => now });
      const pending = source.loadCatalog('en', 'demo');
      const checked = elapsed >= 100 ? assert.rejects(pending, { code: 'TIMEOUT' })
        : fails ? assert.rejects(pending, error => error === cause) : pending;
      await Promise.resolve();
      now = elapsed; // The clock advances without dispatching the deferred timer.
      if (fails) loads[0].reject(cause); else loads[0].resolve(outcome);
      await checked;
      assert.equal(source.getCatalogs().length, elapsed < 100 && !fails ? 3 : 2);
      const retry = source.loadCatalog('en', 'demo');
      await Promise.resolve();
      if (elapsed >= 100 || fails) {
        assert.equal(loads.length, 2, 'a rejected result must be fetched again');
        loads[1].resolve(outcome);
      } else assert.equal(loads.length, 1, 'an accepted result is cached');
      assert.deepEqual(await retry, outcome);
      assert.equal(clock.size, 0);
    }
  });
});

test('static catalog imports start only within a waiting caller’s deadline', async t => {
  for (const elapsed of [99, 100, 101]) await t.test(`${elapsed}ms`, async () => {
    const r = registry(), clock = scheduler();
    const outcome = r.load('en', 'demo');
    let now = 0, calls = 0;
    const source = createStaticCatalogSource(r.manifest(), boot(r), [{ key: outcome.key,
      async load() { calls++; return outcome; },
    }], { timeoutMs: 100, schedule: clock.schedule, now: () => now });
    const pending = source.loadCatalog('en', 'demo');
    assert.equal(clock.size, 1);
    now = elapsed; // The timer stays queued while elapsed time advances before dispatch.
    if (elapsed < 100) {
      assert.deepEqual(await pending, outcome);
      assert.equal(calls, 1);
    } else {
      await assert.rejects(pending, { code: 'TIMEOUT' });
      assert.equal(calls, 0);
      assert.equal(source.getCatalogs().length, 2);
      assert.deepEqual(await source.loadCatalog('en', 'demo'), outcome);
      assert.equal(calls, 1);
    }
    assert.equal(clock.size, 0);
  });
});

test('an expired static caller can share its import with a caller still inside the deadline', async () => {
  const r = registry(), clock = scheduler(), pending = Promise.withResolvers();
  const outcome = r.load('en', 'demo');
  let now = 0, calls = 0;
  const source = createStaticCatalogSource(r.manifest(), boot(r), [{ key: outcome.key,
    load() { calls++; return pending.promise; },
  }], { timeoutMs: 100, schedule: clock.schedule, now: () => now });
  const expired = assert.rejects(source.loadCatalog('en', 'demo'), { code: 'TIMEOUT' });
  now = 1;
  const active = source.loadCatalog('en', 'demo');
  now = 100;
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(clock.size, 1, 'the expired caller is released before the shared import settles');
  await expired;
  pending.resolve(outcome);
  assert.deepEqual(await active, outcome);
  assert.deepEqual(await source.loadCatalog('en', 'demo'), outcome);
  assert.equal(calls, 1);
  assert.equal(clock.size, 0);
});

test('static catalog loads avoid dispatch after the last caller leaves before the import', async () => {
  const r = registry(), clock = scheduler(), abort = new AbortController();
  const outcome = r.load('en', 'demo');
  let calls = 0, throwOnSchedule = false;
  const cause = new Error('scheduler unavailable');
  const source = createStaticCatalogSource(r.manifest(), boot(r), [{ key: outcome.key,
    async load() { calls++; return outcome; },
  }], { schedule(ms, callback) {
    if (throwOnSchedule) throw cause;
    return clock.schedule(ms, callback);
  } });
  const cancelled = assert.rejects(source.loadCatalog('en', 'demo', abort.signal), { code: 'ABORTED' });
  abort.abort();
  await cancelled;
  assert.equal(calls, 0);
  throwOnSchedule = true;
  await assert.rejects(source.loadCatalog('en', 'demo'), error => error === cause);
  assert.equal(calls, 0);
  throwOnSchedule = false;
  assert.deepEqual(await source.loadCatalog('en', 'demo'), outcome);
  assert.equal(calls, 1);
  assert.equal(clock.size, 0);
});

async function completeFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-complete-'));
  t.after(async () => {
    const target = path.resolve(root);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('saylo-complete-'));
    await rm(target, { recursive: true, force: true });
  });
  await mkdir(path.join(root, 'locales', 'ko'), { recursive: true });
  await writeFile(path.join(root, 'locales', 'ko', 'demo.json'), '{"hello":"ko {name}","empty":"","__proto__":"literal"}');
  await writeFile(path.join(root, 'locales', 'ko', 'help.json'), '{"title":"Help"}');
  await writeFile(path.join(root, 'main.js'), 'export const marker = "built";');
  return root;
}

const completeConfig = (root, options = {}) => ({ configFile: false, root, logLevel: 'silent',
  plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', initialNamespaces: ['demo'],
    typegen: { outFile: 'generated.d.ts' }, ...options })],
  build: { write: false, rolldownOptions: { input: path.join(root, 'main.js') } },
});

test('the opt-in Vite config report matches a JSON config in a different directory and flags overrides', async t => {
  const root = await completeFixture(t);
  const filename = path.join(root, '.saylo-vite-config.json');
  const configFile = path.join(root, 'config', 'project.json');
  await mkdir(path.dirname(configFile));
  await writeFile(configFile, JSON.stringify({ localesDir: '../locales', baseLocale: 'KO', initialNamespaces: ['demo'],
    typegen: { outFile: '../generated.d.ts' }, richText: { demo: { hello: ['strong', 'link'] } } }));
  const { richText, ...settings } = loadProjectConfig(configFile);
  await build(completeConfig(root, { ...settings, richText }));
  await assert.rejects(readFile(filename), { code: 'ENOENT' });

  const diagnose = (...args) => {
    const cli = fileURLToPath(new URL('../../typegen/dist/catalog-cli.js', import.meta.url));
    const result = spawnSync(process.execPath, [cli, 'doctor', '--config', configFile, '--vite-report', filename, '--json', ...args],
      { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(result.stderr, '');
    return [result.status, JSON.parse(result.stdout)];
  };
  await build(completeConfig(root, { ...settings, configReport: true, requireCompleteTranslations: true,
    richText: { demo: { hello: ['link', 'strong'] } } }));
  const source = await readFile(filename, 'utf8');
  const report = JSON.parse(source);
  assert.equal(report.format, 'saylo-vite-config/v1');
  assert.equal(Object.hasOwn(report, 'sources'), false);
  assert.equal(report.command, 'build');
  assert.equal(report.settings.localesDir, 'locales');
  assert.equal(report.settings.typegenOutFile, 'generated.d.ts');
  assert.equal(report.settings.initialLocale, 'ko');
  assert.equal(report.settings.timeZone, 'UTC');
  assert.ok(!/ko \{name\}|strong|hello|locales\\/.test(source));
  const [healthy, matched] = diagnose();
  assert.equal(healthy, 0);
  assert.equal(matched.vite.status, 'match');
  assert.deepEqual(matched.vite.notes.map(note => note.field), ['requireCompleteTranslations']);

  await build(completeConfig(root, { ...settings, configReportSources: true, richText, timeZone: 'Asia/Seoul' }));
  const detailed = JSON.parse(await readFile(filename, 'utf8'));
  assert.equal(detailed.format, 'saylo-vite-config/v2');
  assert.equal(detailed.sources.typegenOutFile, 'vite-option');
  assert.equal(detailed.sources.timeZone, 'vite-option');
  assert.equal(detailed.sources.initialLocale, 'base-locale');
  const [failed, changed] = diagnose('--explain-config');
  assert.equal(failed, 1);
  assert.equal(changed.vite.status, 'different');
  assert.deepEqual(changed.diagnostics.map(issue => issue.code), ['VITE_SETTING_MISMATCH']);
  assert.equal(changed.diagnostics[0].field, 'timeZone');
  assert.equal(changed.configuration.sources.timeZone, 'default');
  assert.equal(changed.vite.sources.timeZone, 'vite-option');
  await writeFile(filename, JSON.stringify({ ...detailed, sources: { ...detailed.sources, timeZone: '/private/source' } }));
  const [invalidStatus, invalid] = diagnose('--explain-config');
  assert.equal(invalidStatus, 1);
  assert.equal(invalid.vite.status, 'invalid');
  assert.ok(!JSON.stringify(invalid).includes('/private/source'));
  await build(completeConfig(root, { ...settings, configReport: true, richText }));
  assert.equal(JSON.parse(await readFile(filename, 'utf8')).format, 'saylo-vite-config/v1');
});

test('Vite redacts paths outside its root and preserves unrelated report files', async t => {
  const root = await completeFixture(t);
  const app = path.join(root, 'app');
  await mkdir(app);
  const filename = path.join(app, '.saylo-vite-config.json');
  const plugin = saylo({ localesDir: '../locales', baseLocale: 'ko', configReport: true });
  try {
    await plugin.configResolved({ root: app, command: 'serve' });
    const report = JSON.parse(await readFile(filename, 'utf8'));
    assert.equal(report.command, 'serve');
    assert.equal(report.settings.localesDir, null);
    await writeFile(filename, 'unrelated existing file');
    await assert.rejects(plugin.configResolved({ root: app, command: 'serve' }), /already used/);
    assert.equal(await readFile(filename, 'utf8'), 'unrelated existing file');
  } finally { await plugin.closeBundle(); }
});

test('real builds report all incomplete namespaces/keys before generation, and pass after repair', async t => {
  const root = await completeFixture(t);
  await mkdir(path.join(root, 'locales', 'en'));
  await writeFile(path.join(root, 'locales', 'en', 'demo.json'), '{"empty":""}');
  for (const requireCompleteTranslations of [undefined, false]) {
    await build(completeConfig(root, { requireCompleteTranslations }));
  }
  const out = path.join(root, 'generated.d.ts');
  await writeFile(out, '// Keep last generated types');
  await assert.rejects(build(completeConfig(root, { requireCompleteTranslations: true })), error => {
    assert.ok(error instanceof CatalogError);
    assert.deepEqual(error.diagnostics.map(d => [d.code, d.locale, d.namespace, d.sourceName, d.id]), [
      ['MISSING_MESSAGE', 'en', 'demo', 'en/demo.json', '__proto__'],
      ['MISSING_MESSAGE', 'en', 'demo', 'en/demo.json', 'hello'],
      ['MISSING_NAMESPACE', 'en', 'help', 'en/help.json', undefined],
    ]);
    assert.ok(error.message.includes('en/demo.json [hello]'));
    assert.ok(error.message.includes('locale "en"'));
    assert.ok(error.message.includes('demo:__proto__'));
    assert.ok(error.diagnostics.every(d => d.position === undefined));
    return true;
  });
  assert.equal(await readFile(out, 'utf8'), '// Keep last generated types');
  await writeFile(path.join(root, 'locales', 'en', 'demo.json'), '{"hello":"Translated without interpolation","empty":"","__proto__":""}');
  await writeFile(path.join(root, 'locales', 'en', 'help.json'), '{"title":""}');
  await build(completeConfig(root, { requireCompleteTranslations: true }));
  assert.ok((await readFile(out, 'utf8')).includes('demo:hello'));
});

test('build completeness covers empty directories and absent initial locales using actual folder names', async t => {
  const root = await completeFixture(t);
  await mkdir(path.join(root, 'locales', 'en-us'));
  await assert.rejects(build(completeConfig(root, { requireCompleteTranslations: true, initialLocale: 'fr' })), error => {
    assert.ok(error instanceof CatalogError);
    assert.deepEqual(error.diagnostics.map(d => [d.code, d.locale, d.sourceName]), [
      ['MISSING_NAMESPACE', 'en-US', 'en-us/demo.json'], ['MISSING_NAMESPACE', 'en-US', 'en-us/help.json'],
      ['MISSING_NAMESPACE', 'fr', 'fr/demo.json'], ['MISSING_NAMESPACE', 'fr', 'fr/help.json'],
    ]);
    return true;
  });
  await writeFile(path.join(root, 'locales', 'en-us', 'demo.json'), '{"hello":"Hello","empty":"","__proto__":""}');
  await writeFile(path.join(root, 'locales', 'en-us', 'help.json'), '{"title":"Help"}');
  await build(completeConfig(root, { requireCompleteTranslations: true, initialLocale: 'en-us' }));
});

test('strict builds retain ordinary schema errors and reject non-boolean configuration', async t => {
  const root = await completeFixture(t);
  assert.throws(() => saylo({ localesDir: 'locales', baseLocale: 'ko', requireCompleteTranslations: 'true' }), TypeError);
  await mkdir(path.join(root, 'locales', 'en'));
  await writeFile(path.join(root, 'locales', 'en', 'demo.json'), '{"hello":"{newArgument}"}');
  await assert.rejects(build(completeConfig(root, { requireCompleteTranslations: true })), error => {
    assert.ok(error instanceof CatalogError);
    assert.ok(error.diagnostics.some(d => d.code === 'UNKNOWN_ARGUMENT'));
    assert.ok(error.diagnostics.every(d => d.code !== 'MISSING_MESSAGE' && d.code !== 'MISSING_NAMESPACE'));
    return true;
  });
});

test('JSON-config release locales match CLI targets even when entire directories are absent', async t => {
  const root = await completeFixture(t);
  await mkdir(path.join(root, 'locales', 'en'));
  await writeFile(path.join(root, 'locales', 'en', 'demo.json'), '{}');
  const configPath = path.join(root, 'saylo.config.json');
  await writeFile(configPath, JSON.stringify({ localesDir: 'locales', baseLocale: 'ko', initialLocale: 'fr',
    checkLocales: ['ko', 'ja'], requireCompleteTranslations: true }));
  const config = loadProjectConfig(configPath);
  const { report } = await inspectProject(config);
  const identities = diagnostics => diagnostics.map(d => [d.code, d.locale, d.namespace, d.id]);
  assert.deepEqual(report.locales, ['ko', 'fr', 'ja']);
  const generated = path.join(root, 'generated.d.ts');
  await writeFile(generated, '// retain existing declarations');
  await assert.rejects(build(completeConfig(root, config)), error => {
    assert.ok(error instanceof CatalogError);
    assert.deepEqual(identities(error.diagnostics), identities(report.diagnostics));
    assert.deepEqual(error.diagnostics.map(d => d.sourceName), ['fr/demo.json', 'fr/help.json', 'ja/demo.json', 'ja/help.json']);
    return true;
  });
  assert.equal(await readFile(generated, 'utf8'), '// retain existing declarations');
  for (const locale of ['fr', 'ja']) {
    await mkdir(path.join(root, 'locales', locale));
    for (const namespace of ['demo', 'help']) await writeFile(path.join(root, 'locales', locale, `${namespace}.json`),
      await readFile(path.join(root, 'locales', 'ko', `${namespace}.json`)));
  }
  await build(completeConfig(root, config));
  assert.equal((await inspectProject(config)).report.summary.errors, 0);
});

test('direct completeness targets are validated, canonicalized and detached from caller arrays', async t => {
  for (const checkLocales of ['en', [null], [''], ['not_locale'], ['en-us', 'en-US']]) {
    assert.throws(() => saylo({ localesDir: 'locales', baseLocale: 'ko', checkLocales }));
  }
  const root = await completeFixture(t);
  const targets = ['en-us'];
  const config = completeConfig(root, { requireCompleteTranslations: true, checkLocales: targets });
  targets.length = 0;
  await assert.rejects(build(config), error => error.diagnostics?.every(d => d.locale === 'en-US')
    && error.diagnostics.length === 2);
  await build(completeConfig(root, { requireCompleteTranslations: true, checkLocales: [] }));
});

test('static imports dedupe across consumers, cache immutable outcomes, and honor pre-abort', async () => {
  const r = registry();
  let count = 0;
  let release;
  const source = createStaticCatalogSource(r.manifest(), boot(r), [{ key: { locale: 'en', namespace: 'demo' }, load: () => {
    count++;
    return new Promise(resolve => { release = resolve; });
  } }]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(source.loadCatalog('en', 'demo', controller.signal), { code: 'ABORTED' });
  const first = source.loadCatalog('en', 'demo');
  const second = source.loadCatalog('en', 'demo');
  await Promise.resolve();
  assert.equal(count, 1);
  release(r.load('en', 'demo'));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.ok(Object.isFrozen(a.catalog.messages.title.ast));
  assert.equal(await source.loadCatalog('en', 'demo'), a);
  assert.equal(count, 1);
});

test('static cache budgets keep boot outcomes pinned and evict only settled imports', async () => {
  const catalog = (locale, namespace, text) => parseCatalog(JSON.stringify({ title: text }), { locale, namespace });
  const r = new CatalogRegistry('budget', 'ko', [catalog('ko', 'demo', 'BOOT'), catalog('en', 'demo', 'EN_DEMO'),
    catalog('ko', 'help', 'HELP'), catalog('en', 'help', 'EN_HELP'), catalog('ko', 'extra', 'EXTRA'),
    catalog('en', 'extra', 'EN_EXTRA')]);
  const counts = new Map();
  const allLoaders = r.manifest().catalogs.filter(meta => meta.status === 'present').map(entry => ({ key: entry.key, load: async () => {
    const pair = `${entry.key.locale}/${entry.key.namespace}`;
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
    return r.load(entry.key.locale, entry.key.namespace);
  } }));
  const loaders = allLoaders.filter(entry => !(entry.key.locale === 'ko' && entry.key.namespace === 'demo'));
  const initial = [r.load('ko', 'demo')];
  const zero = createStaticCatalogSource(r.manifest(), initial, loaders, { maxCachedCatalogs: 0 });
  await zero.loadCatalog('en', 'demo');
  assert.equal(zero.getCatalogs().length, 1, 'the unpinned import is not retained');
  await zero.loadCatalog('en', 'demo');
  assert.equal(counts.get('en/demo'), 2);
  assert.equal((await zero.loadCatalog('ko', 'demo')).catalog.messages.title.source, 'BOOT');

  counts.clear();
  const one = createStaticCatalogSource(r.manifest(), [], allLoaders, { maxCachedCatalogs: 1 });
  await one.loadCatalog('en', 'demo');
  await one.loadCatalog('en', 'help');
  await one.loadCatalog('en', 'help');
  assert.equal(counts.get('en/help'), 1, 'the recent catalog remains cached');
  await one.loadCatalog('en', 'demo');
  await one.loadCatalog('en', 'help');
  assert.equal(counts.get('en/demo'), 2);
  assert.equal(counts.get('en/help'), 2, 'the former LRU entry was reloaded');
  assert.equal(one.getCatalogs().length, 1);

  counts.clear();
  const recent = createStaticCatalogSource(r.manifest(), initial, loaders, { maxCachedCatalogs: 3 });
  await recent.loadCatalog('en', 'demo');
  await recent.loadCatalog('en', 'help');
  await recent.loadCatalog('en', 'demo'); // Touch the older eviction candidate.
  await recent.loadCatalog('en', 'extra');
  await recent.loadCatalog('en', 'demo');
  assert.equal(counts.get('en/demo'), 1, 'a cache hit refreshes candidate recency');
  await recent.loadCatalog('en', 'help');
  assert.equal(counts.get('en/help'), 2, 'the untouched candidate was evicted');
  assert.equal(recent.getCatalogs().length, 3);
  assert.equal(recent.getCatalogs()[0].locale, 'ko', 'the boot pin remains first and cannot be evicted');

  let active = 0;
  let release;
  const dedupedLoaders = allLoaders.map(entry => entry.key.locale === 'en' && entry.key.namespace === 'demo'
    ? { key: entry.key, load: () => { active++; return new Promise(resolve => { release = resolve; }); } } : entry);
  const deduped = createStaticCatalogSource(r.manifest(), [], dedupedLoaders, { maxCachedCatalogs: 0 });
  const first = deduped.loadCatalog('en', 'demo');
  const second = deduped.loadCatalog('en', 'demo');
  await Promise.resolve();
  assert.equal(active, 1);
  release(r.load('en', 'demo'));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(deduped.getCatalogs().length, 0);

  for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => createStaticCatalogSource(r.manifest(), [], allLoaders, { maxCachedCatalogs: invalid }), RangeError);
});

test('static eviction work stays linear when inline boot pins exceed the cache budget', async t => {
  const pinnedCount = 256, imports = 8;
  const catalog = (locale, namespace) => parseCatalog('{"title":"value"}', { locale, namespace });
  const r = new CatalogRegistry('pin-cost', 'ko', [
    ...Array.from({ length: pinnedCount }, (_, i) => catalog('ko', `pin${i}`)),
    catalog('ko', 'extra'), catalog('en', 'extra'),
  ]);
  const initial = r.manifest().catalogs.filter(meta => meta.key.locale === 'ko')
    .map(meta => r.load(meta.key.locale, meta.key.namespace));
  let loads = 0, checks = 0;
  const source = createStaticCatalogSource(r.manifest(), initial, [{ key: { locale: 'en', namespace: 'extra' },
    load: async () => { loads++; return r.load('en', 'extra'); } }], { maxCachedCatalogs: 0 });
  const nativeHas = Set.prototype.has;
  const probe = t.mock.method(Set.prototype, 'has', function (value) {
    if (typeof value === 'string' && value.startsWith('["')) checks++;
    return nativeHas.call(this, value);
  });
  try {
    for (let i = 0; i < imports; i++) assert.equal((await source.loadCatalog('en', 'extra')).status, 'present');
  } finally { probe.mock.restore(); }
  assert.ok(checks <= pinnedCount + imports, `cache bookkeeping made ${checks} pair membership checks`);
  assert.equal(loads, imports, 'budget zero still evicts each settled unpinned import');
  assert.deepEqual(source.getCatalogs(), initial.map(outcome => outcome.catalog), 'boot pins and their order survive');
});

test('production lazy codegen emits the static cache budget only when configured', () => {
  const r = registry();
  const chunks = new Map(entries(r).map(entry => [`virtual:saylo/catalog/${entry.key.locale}/${entry.key.namespace}`,
    r.load(entry.key.locale, entry.key.namespace)]));
  const context = { production: true, sessionId: 'codegen', baseLocale: 'ko', initialLocale: 'ko', timeZone: 'UTC',
    initialNamespaces: ['demo'], registry: r, chunks, catalogs: [], buildCatalogs: [] };
  const omitted = renderVirtualModule(RESOLVED_LAZY, context);
  assert.ok(!omitted.includes('maxCachedCatalogs'));
  const emitted = renderVirtualModule(RESOLVED_LAZY, { ...context, maxCachedCatalogs: 0 });
  assert.match(emitted, /createStaticCatalogSource\([\s\S]+, \{ maxCachedCatalogs: 0 \}\)/);
});

test('missing pairs keep manifest tombstones without importing', async () => {
  const r = registry();
  r.replace(boot(r).map(o => o.catalog));
  const source = createStaticCatalogSource(r.manifest(), boot(r), []);
  assert.deepEqual(await source.loadCatalog('en', 'demo'), r.load('en', 'demo'));
  assert.ok((await source.loadCatalog('en', 'demo')).catalogVersion > 0);
  assert.equal((await source.loadCatalog('ja', 'help')).catalogVersion, 0);
});

test('failed or mismatched chunk loads leave the cache untouched and can be retried', async () => {
  const r = registry();
  let count = 0;
  const source = createStaticCatalogSource(r.manifest(), boot(r), [{ key: { locale: 'en', namespace: 'demo' }, load: () => {
    count++;
    if (count === 1) throw new Error('network unavailable');
    const result = r.load('en', 'demo');
    if (count === 2) return Promise.resolve({ ...result, sessionId: 'old-build' });
    if (count === 3) return Promise.resolve(r.load('ko', 'demo'));
    return Promise.resolve(result);
  } }]);
  await assert.rejects(source.loadCatalog('en', 'demo'), /network unavailable/);
  await assert.rejects(source.loadCatalog('en', 'demo'), { code: 'INVALID_STATIC_CATALOG' });
  await assert.rejects(source.loadCatalog('en', 'demo'), { code: 'INVALID_STATIC_CATALOG' });
  assert.equal(source.getCatalogs().length, 2);
  assert.equal((await source.loadCatalog('en', 'demo')).catalog.messages.title.source, 'LAZY_EN');
  assert.equal(source.getCatalogs().length, 3);
  assert.throws(() => createStaticCatalogSource(r.manifest(), boot(r), []), { code: 'INVALID_STATIC_CATALOG' });
  assert.throws(() => createStaticCatalogSource(r.manifest(), [{ ...boot(r)[0], catalogVersion: 9 }], entries(r)),
    { code: 'INVALID_STATIC_CATALOG' });
});

test('real production build emits scoped AST chunks, executes lazy imports, and rejects fresh invalid disk', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-production-'));
  t.after(async () => {
    const target = path.resolve(root);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('saylo-production-'));
    await rm(target, { recursive: true, force: true });
  });
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  for (const locale of ['ko', 'en']) {
    await mkdir(path.join(root, 'locales', locale), { recursive: true });
    for (const namespace of ['demo', 'help']) await writeFile(path.join(root, 'locales', locale, `${namespace}.json`),
      JSON.stringify({ title: `${locale === 'ko' && namespace === 'demo' ? 'BOOT' : 'LAZY'}_${locale}_${namespace}`,
        number: '{n, number}', date: '{at, date, short}', time: '{at, time, ::HHmm}',
        plural: '{n, plural, offset:1 =0 {None} one {# one} other {# many}}',
        ordinal: '{n, selectordinal, one {#st} other {#th}}',
        select: '{who, select, a {A} other {Other}}',
        nested: '{n, plural, one {{who, select, a {OneA} other {OneOther}}} other {Other #}}',
        tag: '<b>{name}</b>', rich: '<link>{n, plural, one {<strong># item</strong>} other {<strong># items</strong>}}</link>' }));
  }
  await writeFile(path.join(root, 'locales', 'en', 'help.json'), '{}'); // Key fallback inside a present chunk.
  await writeFile(path.join(root, 'main.js'), `import { createI18n } from '@0disoft/saylo-core/runtime';
import { catalogSource, initialCatalogs, initialLocale, initialNamespaces } from 'virtual:saylo/lazy';
export const source = catalogSource;
export const instance = createI18n({ catalogSource, initialCatalogs, locale: initialLocale, initialNamespaces });`);
  const config = (astRuntime = true) => ({ configFile: false, root, logLevel: 'silent',
    plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', initialNamespaces: ['demo'], timeZone: 'UTC', astRuntime,
      richText: { demo: { rich: ['link', 'strong'] }, help: { rich: ['link', 'strong'] } },
      typegen: { outFile: 'generated.d.ts' } })],
    resolve: { alias: { '@0disoft/saylo-core/runtime': fileURLToPath(new URL('../../core/dist/runtime.js', import.meta.url)),
      '@0disoft/saylo-core': fileURLToPath(new URL('../../core/dist/index.js', import.meta.url)),
      'intl-messageformat': fileURLToPath(import.meta.resolve('intl-messageformat')),
      '@0disoft/saylo-vite/client': fileURLToPath(new URL('../dist/client.js', import.meta.url)) } },
    build: { minify: false, modulePreload: false,
      rolldownOptions: { input: path.join(root, 'main.js'), preserveEntrySignatures: 'strict' } } });
  const result = await build(config());
  const chunks = result.output.filter(o => o.type === 'chunk');
  const entry = chunks.find(o => o.isEntry);
  const lazy = chunks.filter(o => o.isDynamicEntry);
  assert.equal(lazy.length, 3);
  assert.equal(entry.dynamicImports.length, 3);
  for (const marker of ['LAZY_en_demo', 'LAZY_ko_help']) {
    assert.ok(!entry.code.includes(marker));
    assert.equal(lazy.filter(chunk => chunk.code.includes(marker)).length, 1);
  }
  assert.ok(entry.code.includes('BOOT_ko_demo'));
  assert.ok(!chunks.some(chunk => chunk.code.includes('vite:ws:') || chunk.code.includes('saylo:request-catalog')));
  assert.ok(!chunks.some(chunk => chunk.code.includes('EXPECT_ARGUMENT_CLOSING_BRACE')), 'AST runtime must not include the ICU parser');
  assert.match(await readFile(path.join(root, 'generated.d.ts'), 'utf8'), /help:title/);
  // Run exactly the emitted modules, not the plugin's pre-bundle strings.
  const { instance, source } = await import(pathToFileURL(path.join(root, 'dist', entry.fileName)));
  t.after(() => instance.dispose());
  assert.equal(source.getCatalogs().length, 1);
  await instance.setLocale('en');
  assert.equal(instance.t('demo:title'), 'LAZY_en_demo');
  await instance.loadNamespace('help');
  assert.equal(instance.t('help:title'), 'LAZY_ko_help');
  assert.equal(source.getCatalogs().length, 4);
  assert.deepEqual(instance.tParts('demo:rich', { n: 3 }), [{ type: 'tag', name: 'link', children: [
    { type: 'tag', name: 'strong', children: [{ type: 'text', value: '3 items' }] },
  ] }]);
  assert.deepEqual(instance.tParts('help:tag', { name: '<script>literal</script>' }), [
    { type: 'tag', name: 'b', children: [{ type: 'text', value: '<script>literal</script>' }] },
  ]);
  const vectors = [
    ['number', { n: 1234.5 }], ['date', { at: new Date('2024-01-02T03:04:00Z') }],
    ['time', { at: new Date('2024-01-02T03:04:00Z') }], ['plural', { n: 3 }],
    ['ordinal', { n: 1 }], ['select', { who: 'a' }], ['nested', { n: 1, who: 'a' }], ['tag', { name: 'Ada' }],
  ];
  const actual = vectors.map(([id, args]) => instance.t(`demo:${id}`, args));
  const baseline = await build(config(false));
  const normalChunks = baseline.output.filter(o => o.type === 'chunk');
  assert.ok(normalChunks.some(chunk => chunk.code.includes('EXPECT_ARGUMENT_CLOSING_BRACE')));
  const normalEntry = normalChunks.find(o => o.isEntry);
  const normal = await import(pathToFileURL(path.join(root, 'dist', normalEntry.fileName)));
  t.after(() => normal.instance.dispose());
  await normal.instance.setLocale('en');
  assert.deepEqual(normal.instance.tParts('demo:rich', { n: 3 }), instance.tParts('demo:rich', { n: 3 }));
  assert.deepEqual(vectors.map(([id, args]) => normal.instance.t(`demo:${id}`, args)), actual);
  const bytes = values => values.reduce((total, chunk) => total + Buffer.byteLength(chunk.code), 0);
  assert.ok(bytes(chunks) < bytes(normalChunks));
  console.log(`[ast-runtime] fixture unminified JS: ${bytes(normalChunks)} -> ${bytes(chunks)} bytes`);

  // A separate string-based FormatJS user must still have its parser, even with Saylo optimization enabled.
  await writeFile(path.join(root, 'main.js'), `import { IntlMessageFormat } from 'intl-messageformat';
import { createI18n } from '@0disoft/saylo-core/runtime';
import { catalogSource, initialCatalogs, initialLocale, initialNamespaces } from 'virtual:saylo/lazy';
export const externalText = new IntlMessageFormat('Hello {name}', 'en').format({ name: 'Ada' });
export const instance = createI18n({ catalogSource, initialCatalogs, locale: initialLocale, initialNamespaces });`);
  const mixed = await build(config());
  const mixedEntry = mixed.output.find(o => o.type === 'chunk' && o.isEntry);
  const other = await import(pathToFileURL(path.join(root, 'dist', mixedEntry.fileName)));
  t.after(() => other.instance.dispose());
  assert.equal(other.externalText, 'Hello Ada');
  assert.ok(mixed.output.some(o => o.type === 'chunk' && o.code.includes('EXPECT_ARGUMENT_CLOSING_BRACE')));
  await writeFile(path.join(root, 'locales', 'en', 'demo.json'), '{"rich":"<lnik>typo</lnik>"}');
  await assert.rejects(build(config()), error => error.diagnostics?.[0].code === 'INVALID_RICH_TEXT');
  await writeFile(path.join(root, 'locales', 'en', 'demo.json'), '{"rich":"<link>unclosed"}');
  await assert.rejects(build(config()), error => error.diagnostics?.[0].code === 'INVALID_RICH_TEXT');
  await writeFile(path.join(root, 'locales', 'en', 'demo.json'), '{');
  await assert.rejects(build(config()));
});
test('route scopes are shared by browser and server and reject missing base namespaces in production', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-route-scopes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'locales/ko'), { recursive: true });
  for (const ns of ['shared', 'details,extra'])
    await writeFile(path.join(root, 'locales/ko', ns + '.json'), '{"title":"Title"}');
  const settings = { shared: ['shared'], routes: { '/details': ['details,extra', 'shared'] } };
  const options = { localesDir: 'locales', baseLocale: 'ko' };
  for (const invalid of [{ routes: { '/': ['../path'] } }, { routes: { '/': ['shared', 'shared'] } }, { routes: { '': [] } }])
    assert.throws(() => saylo({ ...options, routeCatalogScopes: invalid }), /routeCatalogScopes/);
  const plugin = saylo({ ...options, routeCatalogScopes: settings });
  settings.shared.push('mutated');
  settings.routes['/details'].length = 0;
  try {
    await plugin.configResolved({ root, command: 'build' });
    const id = plugin.resolveId('virtual:saylo/route-catalog-scopes');
    const client = plugin.load.call({ environment: { name: 'client' } }, id);
    const server = plugin.load.call({ environment: { name: 'ssr' } }, id);
    assert.equal(client, server);
    const { catalogNamespacesForRoute: scope } = await import('data:text/javascript,' + encodeURIComponent(client));
    const { readRouteCatalogScopes, resolveRouteScope } = await import('../dist/route-catalog-scopes.js');
    const normalized = readRouteCatalogScopes({ shared: ['shared'], routes: { '/details': ['details,extra', 'shared'] } });
    for (const id of ['/details', 'constructor', '/unknown'])
      assert.deepEqual(scope(id), resolveRouteScope(normalized, id).namespaces);
    assert.deepEqual(scope('/details'), ['details,extra', 'shared']);
    assert.deepEqual(scope('/details', ['shared']), ['shared']);
    assert.deepEqual(scope('/constructor'), ['shared']);
    assert.deepEqual(scope(null, []), []);
    assert.equal(Object.isFrozen(scope('/details')), true);
    const mutable = ['shared'];
    assert.deepEqual(scope('/details', mutable), ['shared']);
    mutable[0] = 'details,extra';
    assert.deepEqual(scope('/details', mutable), ['details,extra']);
    let reads = 0;
    const names = Array.from({ length: 1024 }, (_, i) => 'section-' + i);
    const directory = new Proxy(Object.freeze([...names, 'shared', 'details,extra']), {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    assert.equal(scope('/details', directory), scope('/details'));
    const coldReads = reads;
    assert.ok(coldReads > 0);
    for (let i = 0; i < 32; i++) {
      assert.deepEqual(scope('/details', directory), ['details,extra', 'shared']);
      assert.deepEqual(scope(null, directory), ['shared']);
    }
    assert.equal(reads, coldReads, 'repeated SSR and fallback scopes must not rescan a frozen directory');
    const next = scope('/details', Object.freeze([...names, 'shared']));
    assert.deepEqual(next, ['shared']);
    assert.ok(Object.isFrozen(next));
  } finally { await plugin.closeBundle(); }

  const invalid = saylo({ ...options, routeCatalogScopes: { routes: { '/missing': ['absent'] } } });
  try {
    await assert.rejects(invalid.configResolved({ root, command: 'build' }), /namespaces absent.*"absent"/);
    await invalid.configResolved({ root, command: 'serve' }); // Live catalog recovery can restore missing namespaces.
  } finally { await invalid.closeBundle(); }
});

test('reviewed scope files resolve against the Vite root and use the inline normalizer on both build sides', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-route-scopes-file-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'locales/en'), { recursive: true });
  for (const ns of ['common', 'details']) await writeFile(path.join(root, 'locales/en', ns + '.json'), '{"title":"Title"}');
  const scopeFile = path.join(root, 'approved.json');
  const options = { localesDir: 'locales', baseLocale: 'en', routeCatalogScopesFile: 'approved.json' };
  const scopes = { shared: ['common'], routes: { '/details': ['common', 'details'] } };
  const document = { format: 'saylo-route-catalog-scopes/v1', baseLocale: 'en', ...scopes };
  const save = value => writeFile(scopeFile, '\uFEFF' + JSON.stringify(value));
  const resolved = { root, command: 'build' };
  assert.throws(() => saylo({ ...options, routeCatalogScopes: scopes }), /either routeCatalogScopes or routeCatalogScopesFile/);
  const filePlugin = saylo(options);
  const inline = saylo({ ...options, routeCatalogScopesFile: undefined, routeCatalogScopes: scopes });
  try {
    await save(document);
    await Promise.all([filePlugin.configResolved(resolved), inline.configResolved(resolved)]);
    const id = filePlugin.resolveId('virtual:saylo/route-catalog-scopes');
    const watched = new Set();
    const context = name => ({ environment: { name }, addWatchFile: file => watched.add(file) });
    const inlineCode = inline.load.call(context('client'), id);
    for (const name of ['client', 'ssr']) assert.equal(filePlugin.load.call(context(name), id), inlineCode);
    assert.ok(watched.has(scopeFile));
    await filePlugin.buildStart.call(context('client'));
    await save({ ...document, routes: { '/checkout': ['details'] } });
    await filePlugin.buildStart.call(context('client'));
    const code = filePlugin.load.call(context('client'), id);
    assert.equal(code, filePlugin.load.call(context('ssr'), id));
    const { catalogNamespacesForRoute } = await import('data:text/javascript,' + encodeURIComponent(code));
    assert.deepEqual(catalogNamespacesForRoute('/checkout'), ['common', 'details']);
    assert.deepEqual(catalogNamespacesForRoute('/details'), ['common']);
    await save({ ...document, baseLocale: 'ko' });
    await assert.rejects(filePlugin.configResolved(resolved), /approved\.json.*baseLocale/);
    await save({ ...document, routes: { '/details': ['missing'] } });
    await assert.rejects(filePlugin.configResolved(resolved), /namespaces absent.*"missing"/);
  } finally { await Promise.all([filePlugin.closeBundle(), inline.closeBundle()]); }
});

test('production watch rebuilds the route scope module when only the approved document changes', { timeout: 20000 }, async t => {
  const root = await completeFixture(t);
  const main = path.join(root, 'main.js');
  const scopeFile = path.join(root, 'approved.json');
  const saveRoutes = routes => writeFile(scopeFile, JSON.stringify({
    format: 'saylo-route-catalog-scopes/v1', baseLocale: 'ko', shared: ['demo'], routes,
  }));
  await writeFile(main, "export { catalogNamespacesForRoute } from 'virtual:saylo/route-catalog-scopes';");
  await saveRoutes({ '/before': ['help'] });

  const watcher = await build({
    configFile: false, root, logLevel: 'silent',
    plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', routeCatalogScopesFile: 'approved.json' })],
    build: { outDir: 'out', watch: {}, rolldownOptions: {
      input: main, preserveEntrySignatures: 'strict', output: { entryFileNames: 'scope.mjs' },
    } },
  });
  const builds = new EventEmitter();
  const events = on(builds, 'event', { signal: t.signal });
  watcher.on('event', event => { builds.emit('event', event); });
  async function readNextScope() {
    while (true) {
      const { value, done } = await events.next();
      assert.equal(done, false, 'The watcher closed before emitting the route scope bundle');
      const [event] = value;
      if (event.code === 'ERROR') throw event.error;
      if (event.code === 'BUNDLE_END') {
        await event.result.close();
        const code = await readFile(path.join(root, 'out', 'scope.mjs'), 'utf8');
        const module = await import('data:text/javascript,' + encodeURIComponent(code));
        return module.catalogNamespacesForRoute;
      }
    }
  }
  try {
    const before = await readNextScope();
    assert.deepEqual(before('/before'), ['demo', 'help']);
    assert.deepEqual(before('/after'), ['demo']);

    await saveRoutes({ '/after': ['help'] });

    const after = await readNextScope();
    assert.deepEqual(after('/before'), ['demo']);
    assert.deepEqual(after('/after'), ['demo', 'help']);
  } finally {
    await events.return();
    await watcher.close();
  }
});
