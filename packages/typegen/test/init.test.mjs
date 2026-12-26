import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'vite';
import { planInit } from '../dist/init.js';
import { applyInit } from '../dist/init-write.js';
import { replaceGenerated } from '../dist/replace.js';
import { connectVite } from '../dist/init-vite.js';

const repository = fileURLToPath(new URL('../../../', import.meta.url));
const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));

async function fixture(t, config = "import { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [], server: { port: 5199 } });\n") {
  const parent = path.join(repository, '.release');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'init-test-'));
  t.after(async () => {
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('init-test-'));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module', devDependencies: { vite: '8' } }));
  await writeFile(path.join(root, 'vite.config.mjs'), config);
  const run = args => spawnSync(process.execPath, [cli, 'init', ...args], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const snapshot = async () => {
    const files = await readdir(root, { recursive: true, withFileTypes: true });
    return Promise.all(files.filter(file => file.isFile()).map(async file => [
      path.relative(root, path.join(file.parentPath, file.name)), await readFile(path.join(file.parentPath, file.name), 'utf8'),
    ]));
  };
  return { root, run, snapshot };
}

test('init preserves escaped plugin bindings and remains idempotent after applying', async t => {
  const existing = '__sayloPl\\u0075gin';
  const declaration = 'const ' + existing + ' = { name: "existing" };';
  const f = await fixture(t, declaration + '\nexport default { plugins: [' + existing + '] };\n');
  const plan = planInit(f.root);
  await applyInit(plan);
  const patched = await readFile(path.join(f.root, 'vite.config.mjs'), 'utf8');
  assert.ok(patched.includes(declaration));
  assert.ok(patched.includes("import __sayloPlugin_ from './saylo.vite.mjs'"));
  assert.ok(patched.includes('plugins: [__sayloPlugin_, ' + existing + ']'));
  assert.deepEqual(planInit(f.root).changes, []);
});

test('init rejects malformed config bytes before planning and before applying a stale plan', async t => {
  const prefix = 'export default { define: { label: "';
  const suffix = '" } };\n';
  const valid = prefix + '\uFFFD' + suffix;
  const malformed = Buffer.concat([Buffer.from(prefix), Buffer.from([0xff]), Buffer.from(suffix)]);
  const f = await fixture(t, valid);
  const config = path.join(f.root, 'vite.config.mjs');
  await writeFile(path.join(f.root, 'bun.lockb'), Buffer.from([0xff, 0]));
  const plan = planInit(f.root);
  await writeFile(config, malformed);
  const before = await f.snapshot();
  await assert.rejects(applyInit(plan), /Invalid UTF-8 in vite\.config\.mjs/);
  const result = f.run(['--apply', '--json']);
  assert.equal(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr + result.stdout, /Invalid UTF-8 in vite\.config\.mjs/);
  assert.deepEqual(await readFile(config), malformed);
  assert.deepEqual(await f.snapshot(), before);
  await writeFile(config, valid);
  await applyInit(plan);
  assert.ok((await readFile(config, 'utf8')).includes('label: "\uFFFD"'));
});

test('init previews exact contents, applies once, and reruns without touching existing app or package files', async t => {
  const f = await fixture(t);
  const before = await f.snapshot();
  const preview = f.run(['--json']);
  assert.equal(preview.status, 0, preview.stderr + preview.stdout);
  const report = JSON.parse(preview.stdout);
  assert.equal(report.dryRun, true);
  assert.equal(report.changes.length, 7);
  assert.match(report.changes.find(file => file.file === 'src/saylo/i18n.ts').after, /createAppI18n/);
  assert.deepEqual(await f.snapshot(), before);
  const applied = f.run(['--apply', '--json']);
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  assert.equal(JSON.parse(applied.stdout).writtenFiles.length, 7);
  assert.equal(await readFile(path.join(f.root, 'package.json'), 'utf8'), before.find(([file]) => file === 'package.json')[1]);
  assert.match(await readFile(path.join(f.root, 'vite.config.mjs'), 'utf8'), /port: 5199/);
  const after = await f.snapshot();
  const again = f.run(['--apply', '--json']);
  assert.equal(again.status, 0, again.stderr + again.stdout);
  assert.deepEqual(JSON.parse(again.stdout).writtenFiles, []);
  assert.deepEqual(await f.snapshot(), after);
});

test('init rejects invalid usage, locale, dynamic/ambiguous configs and conflicting integration files before writing', async t => {
  const f = await fixture(t);
  for (const args of [['--apply', '--dry-run'], ['--base-locale', '../ko'], ['--config', 'other.json']]) {
    const before = await f.snapshot();
    assert.equal(f.run(args).status, 2);
    assert.deepEqual(await f.snapshot(), before);
  }
  await writeFile(path.join(f.root, 'saylo.config.json'), '{"user":"keep"}');
  const before = await f.snapshot();
  assert.equal(f.run(['--apply']).status, 2);
  assert.deepEqual(await f.snapshot(), before);
  for (const source of [
    'export default () => ({ plugins: [] })',
    'export default { ...base, plugins: [] }',
    'export default { plugins: getPlugins() }',
    'export default { [key]: true, plugins: [] }',
    'export default { plugins: [], plugins: [] }',
  ]) assert.throws(() => connectVite(source), /init/);
  await rm(path.join(f.root, 'saylo.config.json'));
  await writeFile(path.join(f.root, 'vite.config.ts'), 'export default {}');
  assert.throws(() => planInit(f.root), /exactly one/);
});

test('init keeps aliases, TypeScript, comments and existing plugin order without executing source', () => {
  const source = `import { defineConfig as config } from 'vite';
const neverExecuted = (() => { throw new Error('do not execute'); });
export default config({ plugins: [framework(), /* retain */ custom()], server: { port: 5000 } } satisfies UserConfig);`;
  const patched = connectVite(source);
  assert.match(patched, /plugins: \[__sayloPlugin, framework\(\), \/\* retain \*\/ custom\(\)\]/);
  assert.match(patched, /satisfies UserConfig/);
  assert.equal(connectVite(patched), patched);
  assert.match(connectVite('export default { server: { port: 5000 } }'), /plugins: \[__sayloPlugin\]/);
});

test('init detects an edit after preview, handles cancellation and serializes competing initializers', async t => {
  const f = await fixture(t);
  const plan = planInit(f.root);
  await writeFile(path.join(f.root, 'vite.config.mjs'), 'export default {}');
  await assert.rejects(applyInit(plan), error => {
    assert.match(error.message, /File changed/);
    assert.deepEqual(error.writtenFiles, []);
    return true;
  });
  const next = planInit(f.root);
  await assert.rejects(applyInit(next, AbortSignal.abort(new Error('cancelled'))), /cancelled/);
  const outcomes = await Promise.allSettled([applyInit(next), applyInit(next)]);
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
  assert.match(outcomes.find(outcome => outcome.status === 'rejected').reason.message, /locked/);
  assert.ok(!(await readdir(f.root)).includes('.saylo-init.lock'));
});

test('init retries Windows config replacement up to the existing retry limit', async t => {
  for (const busyAttempts of [4, 5, 6]) await t.test(`${busyAttempts} busy attempts`, async t => {
    const f = await fixture(t), plan = planInit(f.root);
    const config = plan.changes.at(-1);
    assert.equal(config.file, 'vite.config.mjs');
    const busy = Object.assign(new Error('config is temporarily busy'), { code: 'EBUSY' });
    let attempts = 0;
    const waits = [];
    const replacing = applyInit(plan, undefined, { createId: () => 'fixed', replace: (temp, target, current, _ops, signal) =>
      replaceGenerated(temp, target, current, {
        platform: 'win32',
        async rename(from, to) {
          if (++attempts <= busyAttempts) throw busy;
          await rename(from, to);
        },
        async wait(ms) { waits.push(ms); },
      }, signal) });
    if (busyAttempts === 6) {
      await assert.rejects(replacing, { cause: busy, writtenFiles: plan.changes.slice(0, -1).map(change => change.file) });
    } else {
      assert.deepEqual(await replacing, plan.changes.map(change => change.file));
    }
    assert.equal(attempts, Math.min(busyAttempts + 1, 6));
    assert.deepEqual(waits, [20, 40, 80, 160, 320].slice(0, busyAttempts));
    assert.equal(await readFile(path.join(f.root, config.file), 'utf8'), busyAttempts === 6 ? config.before : config.after);
    assert.ok(!(await readdir(f.root)).some(name => name.includes('.saylo-init')));
  });
});

test('init rechecks cancellation and config contents before retrying a busy replacement', async t => {
  for (const interruption of ['abort', 'edit']) await t.test(interruption, async t => {
    const f = await fixture(t), plan = planInit(f.root);
    const controller = new AbortController(), cancelled = new Error('init was cancelled');
    const config = plan.changes.at(-1), edited = 'export default { server: { port: 5500 } };\n';
    const filename = path.join(f.root, config.file);
    let attempts = 0;
    await assert.rejects(applyInit(plan, controller.signal, { createId: () => 'fixed',
      replace: (temp, target, current, _ops, signal) => replaceGenerated(temp, target, current, {
        platform: 'win32',
        async rename() { attempts++; throw Object.assign(new Error('busy'), { code: 'EPERM' }); },
        async wait() {
          if (interruption === 'abort') controller.abort(cancelled);
          else await writeFile(filename, edited);
        },
      }, signal),
    }), error => {
      assert.deepEqual(error.writtenFiles, plan.changes.slice(0, -1).map(change => change.file));
      if (interruption === 'abort') assert.equal(error.cause, cancelled);
      else assert.match(error.message, /File changed during init: vite\.config\.mjs/);
      return true;
    });
    assert.equal(attempts, 1);
    assert.equal(await readFile(filename, 'utf8'), interruption === 'abort' ? config.before : edited);
    assert.ok(!(await readdir(f.root)).some(name => name.includes('.saylo-init')));
  });
});

test('init refuses linked source directories and never writes into the linked destination', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, 'linked-destination');
  await mkdir(outside);
  await rm(path.join(f.root, 'src'), { recursive: true });
  await symlink(outside, path.join(f.root, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => planInit(f.root), /symlink|junction/);
  assert.deepEqual(await readdir(outside), []);
});

test('init selects the existing package manager and canonicalizes locale directories', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'pnpm-lock.yaml'), 'lockfileVersion: 9');
  const plan = planInit(f.root, 'en-us');
  assert.ok(plan.changes.some(change => change.file === 'locales/en-US/saylo.json'));
  assert.match(plan.nextSteps[0], /^pnpm add /);
});

test('SvelteKit init previews a complete isolated route, preserves app files and reruns idempotently', async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.root, 'src/routes'));
  await writeFile(path.join(f.root, 'package.json'), JSON.stringify({ type: 'module',
    devDependencies: { vite: '8', svelte: '5', '@sveltejs/kit': '3' } }));
  const existing = { 'src/hooks.server.ts': '// application hooks',
    'src/routes/+layout.svelte': '<main>{@render children()}</main>', 'src/routes/+page.svelte': '<h1>Existing home</h1>' };
  for (const [file, text] of Object.entries(existing)) await writeFile(path.join(f.root, file), text);
  const before = await f.snapshot();
  const result = f.run(['--framework', 'sveltekit', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.changes.length, 12);
  assert.deepEqual(await f.snapshot(), before);
  assert.match(plan.nextSteps[0], /saylo-svelte@latest/);
  const applied = f.run(['--framework', 'sveltekit', '--apply', '--json']);
  assert.equal(applied.status, 0, applied.stderr);
  for (const [file, text] of Object.entries(existing)) assert.equal(await readFile(path.join(f.root, file), 'utf8'), text);
  const again = f.run(['--framework', 'sveltekit', '--apply', '--json']);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).writtenFiles, []);
  const server = await readFile(path.join(f.root, 'src/routes/saylo/+layout.server.ts'), 'utf8');
  assert.match(server, /finally \{ instance.dispose\(\); \}/);
  assert.match(server, /signal: request.signal/);
  assert.match(server, /compact: true/);
  const korean = await fixture(t);
  await mkdir(path.join(korean.root, 'src/routes'));
  await writeFile(path.join(korean.root, 'package.json'), await readFile(path.join(f.root, 'package.json')));
  const localized = planInit(korean.root, 'ko', { framework: 'sveltekit' });
  assert.equal(JSON.parse(localized.changes.find(change => change.file === 'locales/ko/saylo.json').after).greeting, '안녕하세요 {name}');
  assert.equal(JSON.parse(localized.changes.find(change => change.file === 'locales/en/saylo.json').after).greeting, 'Hello {name}');
});

test('React preset creates an isolated typed demo and preserves existing app entries', async t => {
  const f = await fixture(t);
  assert.throws(() => planInit(f.root, 'en', { framework: 'react' }), /react-dom/);
  await writeFile(path.join(f.root, 'package.json'), JSON.stringify({ type: 'module', dependencies: {
    react: '19', 'react-dom': '19' }, devDependencies: { vite: '8' } }));
  await writeFile(path.join(f.root, 'src/main.tsx'), '// existing application entry');
  const before = await f.snapshot();
  const plan = planInit(f.root, 'ko', { framework: 'react' });
  assert.equal(plan.changes.length, 12);
  assert.deepEqual(await f.snapshot(), before);
  assert.ok(plan.changes.some(change => change.file === 'saylo.html'));
  await applyInit(plan);
  assert.equal(await readFile(path.join(f.root, 'src/main.tsx'), 'utf8'), '// existing application entry');
  assert.deepEqual(planInit(f.root, 'ko', { framework: 'react' }).changes, []);
  assert.equal(JSON.parse(await readFile(path.join(f.root, 'locales/ko/saylo.json'), 'utf8')).greeting, '안녕하세요 {name}');
  const collision = await fixture(t);
  await writeFile(path.join(collision.root, 'package.json'), await readFile(path.join(f.root, 'package.json')));
  await writeFile(path.join(collision.root, 'saylo.html'), 'Keep this demo');
  const checkpoint = await collision.snapshot();
  assert.throws(() => planInit(collision.root, 'en', { framework: 'react' }), /will not overwrite/);
  assert.deepEqual(await collision.snapshot(), checkpoint);
});

test('Vue init previews and applies an isolated demo without changing the app entry or Vue plugin', async t => {
  const f = await fixture(t, "import vue from '@vitejs/plugin-vue';\nexport default { plugins: [vue()] };\n");
  assert.throws(() => planInit(f.root, 'en', { framework: 'vue' }), /Vue 3 client app/);
  const packageSource = JSON.stringify({ type: 'module', dependencies: { vue: '3' },
    devDependencies: { vite: '8', '@vitejs/plugin-vue': '6' }, packageManager: 'pnpm@10' });
  await writeFile(path.join(f.root, 'package.json'), packageSource);
  await writeFile(path.join(f.root, 'src/main.ts'), '// existing application entry');
  const before = await f.snapshot();
  const args = ['--framework', 'vue', '--base-locale', 'ko', '--json'];
  const preview = f.run(args);
  assert.equal(preview.status, 0, preview.stderr);
  const plan = JSON.parse(preview.stdout);
  assert.deepEqual(await f.snapshot(), before);
  assert.match(plan.nextSteps[0], /^pnpm add .*saylo-vue@latest/);
  assert.ok(plan.changes.some(change => change.file === 'src/saylo/SayloDemo.vue'));
  assert.ok(plan.changes.some(change => change.file === 'src/saylo/vue.ts'));
  const apply = f.run([...args, '--apply']);
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(await readFile(path.join(f.root, 'src/main.ts'), 'utf8'), '// existing application entry');
  assert.equal(await readFile(path.join(f.root, 'package.json'), 'utf8'), packageSource);
  assert.match(await readFile(path.join(f.root, 'vite.config.mjs'), 'utf8'), /plugins: \[__sayloPlugin, vue\(\)\]/);
  assert.match(await readFile(path.join(f.root, 'saylo.html'), 'utf8'), /src\/saylo\/demo\.ts/);
  const rerun = f.run([...args, '--apply']);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.deepEqual(JSON.parse(rerun.stdout).writtenFiles, []);
  await writeFile(path.join(f.root, 'src/saylo/SayloDemo.vue'), 'Keep edited demo');
  const conflict = await f.snapshot();
  assert.equal(f.run([...args, '--apply']).status, 2);
  assert.deepEqual(await f.snapshot(), conflict);
});

test('Astro init preserves existing pages and plugins, previews, applies once and guards conflicting edits', async t => {
  const f = await fixture(t);
  const options = { framework: 'astro' };
  assert.throws(() => planInit(f.root, 'en', options), /existing Astro/);
  const write = (file, text) => writeFile(path.join(f.root, file), text);
  await write('package.json', JSON.stringify({ dependencies: { astro: '7' } }));
  await mkdir(path.join(f.root, 'src/pages'));
  await write('src/pages/index.astro', '<p>Existing page</p>');
  const source = "import { defineConfig as configure } from 'astro/config';\n" +
    "export default configure({ integrations: [seo()], vite: { resolve: aliases, plugins: [other()] } });";
  const config = 'astro.config.ts';
  await write(config, source);
  const args = ['--framework', 'astro', '--base-locale', 'ko', '--json'];
  const before = await f.snapshot();
  const preview = f.run([...args, '--dry-run']);
  assert.equal(preview.status, 0, preview.stderr);
  const plan = JSON.parse(preview.stdout);
  assert.deepEqual(await f.snapshot(), before);
  assert.doesNotMatch(plan.nextSteps.join(' '), /saylo-astro/);
  assert.match(plan.changes.find(row => row.file === config).after,
    /integrations: \[seo\(\)\], vite: \{ resolve: aliases, plugins: \[__sayloPlugin, other\(\)\]/);
  assert.ok(plan.changes.every(row => !row.file.startsWith('src/pages/') && row.file !== 'vite.config.mjs'));
  const applied = f.run([...args, '--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout).writtenFiles, plan.changes.map(row => row.file));
  assert.deepEqual(JSON.parse(f.run([...args, '--apply']).stdout).writtenFiles, []);
  await write('saylo-demo/pages/index.astro', 'keep this');
  assert.throws(() => planInit(f.root, 'ko', options), /will not overwrite/);
});

test('Astro init blocks unsafe merges without executing config or writing partial files', async t => {
  const f = await fixture(t);
  const options = { framework: 'astro' };
  await writeFile(path.join(f.root, 'package.json'), JSON.stringify({ devDependencies: { astro: '7' } }));
  const fresh = planInit(f.root, 'en', options);
  assert.match(fresh.changes.find(row => row.file === 'astro.config.mjs').after, /vite: \{ plugins:/);
  const config = path.join(f.root, 'astro.config.js');
  await writeFile(config, 'export default { vite: { define: {} } };');
  await assert.rejects(applyInit(fresh), /changed during init/);
  assert.match(planInit(f.root, 'en', options).changes.at(-1).after, /plugins: \[__sayloPlugin\], define/);
  for (const setting of ['...other', 'vite: makeConfig()', 'vite: { ...other }', 'vite: { plugins: getPlugins() }',
    'vite: {}, vite: {}', '[key]: true', 'vite: { [key]: true }']) {
    await writeFile(config, `throw new Error("never execute"); export default { ${setting} };`);
    const before = await f.snapshot();
    const plan = planInit(f.root, 'en', options);
    assert.equal(plan.blocked, true);
    assert.match(plan.nextSteps.join(' '), /vite: \{ plugins: \[sayloPlugin\]/);
    await assert.rejects(applyInit(plan), /Cannot safely edit/);
    assert.deepEqual(await f.snapshot(), before);
  }
  const args = ['--framework', 'astro', '--json'];
  assert.equal(JSON.parse(f.run(args).stdout).blocked, true);
  assert.equal(f.run([...args, '--apply']).status, 2);
});

test('SvelteKit preset rejects unsupported apps and route conflicts before writing', async t => {
  const f = await fixture(t);
  const before = await f.snapshot();
  assert.equal(f.run(['--framework', 'unknown']).status, 2);
  assert.equal(f.run(['--framework', 'sveltekit', '--apply']).status, 2);
  assert.deepEqual(await f.snapshot(), before);
  await mkdir(path.join(f.root, 'src/routes'), { recursive: true });
  const manifest = { type: 'module', devDependencies: { vite: '8', svelte: '5', '@sveltejs/kit': '3' } };
  await writeFile(path.join(f.root, 'package.json'), JSON.stringify({ ...manifest,
    devDependencies: { ...manifest.devDependencies, '@sveltejs/adapter-static': '3' } }));
  assert.throws(() => planInit(f.root, 'en', { framework: 'sveltekit' }), /server adapter/);
  await writeFile(path.join(f.root, 'package.json'), JSON.stringify(manifest));
  await mkdir(path.join(f.root, 'src/routes/saylo'));
  await writeFile(path.join(f.root, 'src/routes/saylo/+page.svelte'), 'Keep existing route');
  const conflict = await f.snapshot();
  assert.equal(f.run(['--framework', 'sveltekit', '--apply']).status, 2);
  assert.deepEqual(await f.snapshot(), conflict);
});

test('an initialized app builds for browser and SSR and isolates request-owned stores', async t => {
  const f = await fixture(t);
  await applyInit(planInit(f.root));
  await writeFile(path.join(f.root, 'index.html'), '<script type="module" src="/src/main.ts"></script>');
  await writeFile(path.join(f.root, 'src/main.ts'), `import { createAppI18n } from './saylo/i18n';
const app = createAppI18n(); document.body.textContent = app.store.getSnapshot().t('saylo:greeting', { name: 'Browser' }); app.dispose();`);
  await build({ root: f.root, logLevel: 'silent', build: { minify: false } });
  const assets = await readdir(path.join(f.root, 'dist/assets'));
  assert.ok(assets.some(file => file.endsWith('.js')));
  await writeFile(path.join(f.root, 'src/server.ts'), `export { createAppI18n } from './saylo/i18n';`);
  await build({ root: f.root, logLevel: 'silent', build: { ssr: 'src/server.ts', outDir: 'server-build', minify: false } });
  const { createAppI18n } = await import(pathToFileURL(path.join(f.root, 'server-build/server.js')).href);
  const first = createAppI18n(), second = createAppI18n();
  assert.notEqual(first.store, second.store);
  assert.equal(first.store.getSnapshot().t('saylo:greeting', { name: 'SSR' }), 'Hello SSR');
  first.dispose();
  assert.equal(second.store.getSnapshot().t('saylo:greeting', { name: 'Second' }), 'Hello Second');
  second.dispose();
});

test('v2 bindings check is read-only and write updates only generated declarations', async t => {
  const f = await fixture(t);
  await applyInit(planInit(f.root, 'en', { v2: true }));
  const file = path.join(f.root, 'src/saylo/generated.d.ts');
  const catalog = path.join(f.root, 'locales/en/saylo.json');
  const run = (status, ...args) => {
    const result = spawnSync(process.execPath, [cli, 'bindings', ...args, '--json'],
      { cwd: f.root, encoding: 'utf8' });
    assert.equal(result.status, status, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const check = status => run(status, '--v2', '--check').status;
  const write = () => run(0, '--v2', '--write').status;
  const original = await readFile(file, 'utf8');
  assert.equal(check(0), 'current');
  run(2, '--v2', '--write', '--check');
  run(2, '--write');
  run(2, '--v2');
  await writeFile(file, original.slice(original.indexOf('\n') + 1));
  assert.deepEqual(planInit(f.root, 'en', { v2: true }).changes, []);
  assert.equal(check(1), 'unmarked');
  assert.deepEqual(run(1,'--v2','--check').difference,{line:1,column:1});
  assert.equal(write(), 'written');
  assert.equal(await readFile(file, 'utf8'), original);
  await writeFile(file, original.replaceAll('\n', '\r\n'));
  assert.equal(check(0), 'current');
  await writeFile(catalog, JSON.stringify({ greeting: 'Welcome {name}' }));
  assert.equal(check(0), 'current');
  await writeFile(catalog, JSON.stringify({ greeting: 'Welcome {person}' }));
  const before = await f.snapshot();
  assert.equal(check(1), 'stale');
  const position=run(1,'--v2','--check').difference;
  assert.equal(original.split('\n')[position.line-1].slice(position.column-1,position.column+3),'name');
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(write(), 'written');
  const updated = await readFile(file, 'utf8');
  assert.match(updated, /"person":/);
  assert.equal(write(), 'current');
  assert.equal(await readFile(file, 'utf8'), updated);
  for (const edited of [updated + '// custom', 'export type Manual = string;']) {
    await writeFile(file, edited);
    assert.match(run(2, '--v2', '--write').error.message, /Refusing/);
    assert.equal(await readFile(file, 'utf8'), edited);
  }
  await rm(file);
  assert.equal(check(1), 'missing');
  assert.equal(write(), 'written');
  assert.equal(await readFile(file, 'utf8'), updated);
  await writeFile(catalog, JSON.stringify({ other: 'Unregistered' }));
  run(2, '--v2', '--write');
  assert.equal(await readFile(file, 'utf8'), updated);
});

test('v2 routes starter builds typed pages and requests only the active route over HTTP',async t=>{
  const f=await fixture(t), before=await f.snapshot();
  assert.notEqual(f.run(['--routes','--apply']).status,0);
  const preview=f.run(['--v2','--routes','--preview','--json']);
  assert.equal(preview.status,0,preview.stderr);
  assert.deepEqual(await f.snapshot(),before);
  const applied=f.run(['--v2','--routes','--apply','--json']);
  assert.equal(applied.status,0,applied.stderr);
  assert.deepEqual(planInit(f.root,'en',{v2:true,routes:true}).changes,[]);
  const check=spawnSync(process.execPath,[cli,'bindings','--v2','--check'],{cwd:f.root,encoding:'utf8'});
  assert.equal(check.status,0,check.stdout+check.stderr);
  await writeFile(path.join(f.root,'tsconfig.json'),JSON.stringify({compilerOptions:{
    module:'ESNext',moduleResolution:'Bundler',target:'ES2022',strict:true,noEmit:true,noUncheckedIndexedAccess:true
  },include:['src']}));
  const types=spawnSync(process.execPath,[path.join(repository,'node_modules/typescript/bin/tsc'),'-p',f.root],{encoding:'utf8'});
  assert.equal(types.status,0,types.stdout+types.stderr);

  const options={root:f.root,configFile:path.join(f.root,'saylo.demo.config.mjs'),logLevel:'silent'};
  const {createServer}=await import('vite');
  const dev=await createServer({root:f.root,logLevel:'silent',server:{middlewareMode:true,hmr:false},
    optimizeDeps:{noDiscovery:true}});
  try{
    const {createAppI18n,messages}=await dev.ssrLoadModule('/src/saylo/i18n.ts');
    const app=await createAppI18n();
    try{
      assert.equal(app.runtime.getSnapshot().has(messages.detail.title),false);
      await app.prefetch('/detail');
      assert.equal(app.runtime.getSnapshot().t(messages.home.title),'Home page');
      assert.equal(app.runtime.getSnapshot().t(messages.detail.title),'Detail page');
      await app.navigate('/detail','ko');
      assert.equal(app.runtime.getSnapshot().t(messages.detail.title),'상세 페이지');
      assert.equal(app.runtime.getSnapshot().has(messages.home.title),false);
    }finally{app.dispose();}
  }finally{await dev.close();}
  await build(options);
  const dist=path.join(f.root,'dist-saylo-demo');
  const asset=async file=>JSON.parse(await readFile(path.join(dist,'saylo',file),'utf8'));
  assert.equal((await asset('delivery-report.json')).scope,'resolver');
  const index=await asset('routes.json');
  const {buildMessageProject,routeReviewImpact}=await import('../dist/v2.js');
  const {routeEvidence}=await import('@0disoft/saylo-vite/v2');
  const {startReviewServer}=await import('../dist/review-server.js');
  const {reviewImpactSource}=await import('../dist/review-cli.js');
  const {loadProjectConfig}=await import('../dist/config.js');
  const config=path.join(f.root,'saylo.config.json');
  const project=await buildMessageProject(config);
  const scope=routeEvidence(project.contract,Object.fromEntries(index.routes.map(row=>
    [row.route,row.bindings.map(key=>project.refs[key])])));
  const impact=path.join(f.root,'impact.json');
  const saveImpact=previous=>writeFile(impact,JSON.stringify(routeReviewImpact(project,scope,project,previous)));
  await saveImpact(routeEvidence(project.contract,{}));
  const review=await startReviewServer(loadProjectConfig(config),await reviewImpactSource(impact));
  try{
    const headers={Authorization:'Bearer '+new URL(review.launchUrl).hash.slice(1),Origin:review.url};
    const refresh=async()=> (await fetch(review.url+'/api/state?facets=1',{headers})).json();
    const initial=await refresh();
    assert.equal(initial.impactStatus,'matched');
    assert.deepEqual(initial.facets.routes,['/','/detail']);
    await saveImpact(scope);
    assert.deepEqual((await refresh()).facets.routes,[]);
    const row=initial.rows.find(r=>r.locale==='ko'&&r.namespace==='detail'&&r.id==='title');
    assert.ok(row);
    const approval=await fetch(review.url+'/api/approve',{method:'POST',
      headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({revision:initial.revision,reviewer:'Reviewer',entry:{...row,translation:'상세 페이지'}})});
    assert.equal(approval.status,200);
    assert.equal((await approval.json()).blocked,false);
    assert.equal((await refresh()).impactStatus,'stale');
    const updated=await buildMessageProject(config);
    assert.equal(updated.reviewed,1);
    await writeFile(impact,JSON.stringify(routeReviewImpact(updated,scope,project,scope)));
    const renewed=await refresh();
    assert.equal(renewed.impactStatus,'matched');
    assert.deepEqual(renewed.facets.routes,['/detail']);
    assert.deepEqual(renewed.facets.reasons,['approval']);
  }finally{await review.close();}
  const descriptor=route=>index.routes.find(r=>r.route===route).variants.find(v=>v.locale==='en').file;
  const detail=await asset(descriptor('/detail')),home=await asset(descriptor('/'));
  const exclusive=detail.release.assets.filter(a=>!home.release.assets.some(b=>a.segment===b.segment));
  assert.ok(exclusive.length>0);
  const {preview:serve}=await import('vite');
  const {JSDOM}=await import('jsdom');
  let stallDetail=true;
  const server=await serve({...options,preview:{host:'127.0.0.1',port:0,open:false},
    plugins:[{name:'stall-first-detail',configurePreviewServer(server){
      server.middlewares.use((req,res,next)=>{
        if(!stallDetail||req.url!=='/saylo/'+descriptor('/detail'))return next();
        stallDetail=false;
        res.writeHead(200,{'Content-Type':'application/json'});
        res.write('{');
        const timer=setTimeout(()=>res.end('}'),10000);
        res.once('close',()=>clearTimeout(timer));
      });
    }}]});
  const requests=[];
  server.httpServer.on('request',req=>requests.push(req.url));
  try{
    const url='http://127.0.0.1:'+server.httpServer.address().port+'/saylo.html';
    const dom=new JSDOM(await (await fetch(url)).text(),{url});
    const {window}=dom,{document}=window;
    const globals={window,document,Option:window.Option,MutationObserver:window.MutationObserver};
    const previous=Object.getOwnPropertyDescriptors(globalThis);
    try{
      Object.assign(globalThis,globals);
      const script=document.querySelector('script[type=module]').getAttribute('src');
      const ready=new Promise((resolve,reject)=>{
        const observer=new window.MutationObserver(()=>{
          if(document.querySelector('h1')?.textContent){observer.disconnect();resolve();}
          else if(!document.querySelector('h1')&&document.body.textContent.trim()){
            observer.disconnect();reject(new Error(document.body.textContent));
          }
        });
        observer.observe(document.body,{childList:true,subtree:true});
        window.setTimeout(()=>{observer.disconnect();reject(new Error('Route demo did not render'));},10000);
      });
      await Promise.all([import(pathToFileURL(path.join(dist,script)).href),ready]);
      assert.equal(document.querySelector('h1').textContent,'Home page');
      assert.ok(requests.includes('/saylo/'+descriptor('/')));
      assert.ok(!requests.includes('/saylo/'+descriptor('/detail')));
      const detailRequested=()=>requests.some(url=>exclusive.some(a=>url==='/saylo/'+a.segment+'.json'));
      assert.equal(detailRequested(),false);
      await document.querySelector('#detail').onclick();
      assert.equal(stallDetail,false);
      assert.match(document.querySelector('output').textContent,/timeout|abort/i);
      assert.equal(document.querySelector('#detail').disabled,false);
      assert.equal(document.querySelector('h1').textContent,'Home page');
      await document.querySelector('#prefetch').onclick();
      assert.equal(document.querySelector('output').textContent,'Prefetched');
      assert.equal(detailRequested(),true);
      const count=requests.length;
      await document.querySelector('#detail').onclick();
      assert.equal(document.querySelector('h1').textContent,'Detail page');
      assert.equal(requests.length,count);
      const language=document.querySelector('select');
      language.value='ko';
      await language.onchange();
      assert.equal(document.querySelector('h1').textContent,'상세 페이지');
      assert.equal(document.querySelector('p').textContent,'안녕하세요 Saylo');
      await document.querySelector('#home').onclick();
      assert.equal(document.querySelector('h1').textContent,'홈 페이지');
    }finally{
      window.dispatchEvent(new window.Event('pagehide'));
      window.close();
      for(const key of Object.keys(globals)){
        if(previous[key])Object.defineProperty(globalThis,key,previous[key]);
        else delete globalThis[key];
      }
    }
  }finally{await server.close();}
});

test('v2 init previews, applies, typechecks and builds real virtual bindings',async t=>{
  const f=await fixture(t);
  const before=await f.snapshot();
  const preview=f.run(['--v2','--preview','--json']);
  assert.equal(preview.status,0,preview.stderr);
  assert.deepEqual(await f.snapshot(),before);
  const applied=f.run(['--v2','--apply','--json']);
  assert.equal(applied.status,0,applied.stderr);
  assert.deepEqual(planInit(f.root,'en',{v2:true}).changes,[]);
  await writeFile(path.join(f.root,'tsconfig.json'),JSON.stringify({compilerOptions:{module:'ESNext',moduleResolution:'Bundler',target:'ES2022',strict:true,noEmit:true},include:['src']}));
  const check=spawnSync(process.execPath,[path.join(repository,'node_modules/typescript/bin/tsc'),'-p',f.root],{encoding:'utf8'});
  assert.equal(check.status,0,check.stdout+check.stderr);
  const result=await build({root:f.root,logLevel:'silent',build:{write:false,rollupOptions:{input:path.join(f.root,'saylo.html')}}});
  assert.ok(result.output.some(row=>row.fileName==='saylo/release.json'));
});

test('v2 starter reports stalled release and segment reads and renders on a fresh load',async t=>{
  const f=await fixture(t);
  await applyInit(planInit(f.root,'en',{v2:true}));
  const options={root:f.root,logLevel:'silent'};
  await build({...options,build:{rollupOptions:{input:path.join(f.root,'saylo.html')}}});
  const dist=path.join(f.root,'dist');
  const release=JSON.parse(await readFile(path.join(dist,'saylo/release.json'),'utf8'));
  const manifest='/saylo/release.json',segment='/saylo/'+release.assets[0].segment+'.json';
  const {preview}=await import('vite');
  const {JSDOM}=await import('jsdom');
  let stalled;
  const requests=[];
  const server=await preview({...options,preview:{host:'127.0.0.1',port:0,open:false},
    plugins:[{name:'stall-catalog-read',configurePreviewServer(server){
      server.middlewares.use((req,res,next)=>{
        if(req.url===manifest||req.url===segment)requests.push(req.url);
        if(req.url!==stalled)return next();
        res.writeHead(200,{'Content-Type':'application/json'});
        res.write('{');
        const timer=setTimeout(()=>res.end('}'),10000);
        res.once('close',()=>clearTimeout(timer));
      });
    }}]});
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.httpServer.address().port+'/saylo.html';
  const html=await (await fetch(url)).text();
  for(const [scenario,file] of [['release',manifest],['segment',segment],['healthy',null]]){
    stalled=file;
    requests.length=0;
    const {window}=new JSDOM(html,{url});
    const {document,MutationObserver}=window;
    const previous=Object.getOwnPropertyDescriptors(globalThis);
    try{
      Object.assign(globalThis,{window,document,MutationObserver});
      const target=document.getElementById('greeting');
      const rendered=new Promise((resolve,reject)=>{
        const observer=new MutationObserver(()=>{
          if(target.textContent){observer.disconnect();resolve(target.textContent);}
        });
        observer.observe(target,{childList:true});
        window.setTimeout(()=>{observer.disconnect();reject(new Error('No startup result: '+scenario));},15000);
      });
      const script=document.querySelector('script[type=module]').getAttribute('src');
      const entry=pathToFileURL(path.join(dist,script));
      entry.searchParams.set('scenario',scenario);
      const [,text]=await Promise.all([import(entry.href),rendered]);
      assert.deepEqual(requests,file===manifest?[manifest]:[manifest,segment]);
      if(file)assert.match(text,/timeout|abort/i,scenario);
      else assert.equal(text,'Hello Saylo');
    }finally{
      window.dispatchEvent(new window.Event('pagehide'));
      window.close();
      for(const key of ['window','document','MutationObserver']){
        if(previous[key])Object.defineProperty(globalThis,key,previous[key]);
        else delete globalThis[key];
      }
    }
  }
});

test('v2 framework presets generate matching typed selector adapters',async t=>{
  for(const framework of ['react','vue','svelte']){
    const f=await fixture(t);
    await writeFile(path.join(f.root,'package.json'),JSON.stringify({type:'module',dependencies:{vite:'8',react:'19','react-dom':'19',vue:'3','@vitejs/plugin-vue':'6',svelte:'5'}}));
    await applyInit(planInit(f.root,'en',{v2:true,framework}));
    const adapter=await readFile(path.join(f.root,'src/saylo/adapter.ts'),'utf8');
    assert.ok(adapter.includes('@0disoft/saylo-'+framework));
    await writeFile(path.join(f.root,'tsconfig.json'),JSON.stringify({compilerOptions:{module:'ESNext',moduleResolution:'Bundler',target:'ES2022',strict:true,noEmit:true},include:['src']}));
    const check=spawnSync(process.execPath,[path.join(repository,'node_modules/typescript/bin/tsc'),'-p',f.root],{encoding:'utf8'});
    assert.equal(check.status,0,check.stdout+check.stderr);
  }
});
