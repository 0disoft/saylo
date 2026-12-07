import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

/** Exercise the installed CLI in an existing app, using the same tarballs as the release checks. */
export async function verifyVueInit(app, packs, majors, npm, env) {
  const selected = packs.filter(pack => /^@0disoft\/saylo-(?:core|typegen|vite|vue)$/.test(pack.name));
  assert.equal(selected.length, 4);
  const tools = JSON.parse(await readFile(new URL('../../tools/vue/package-lock.json', import.meta.url), 'utf8')).packages;
  await mkdir(path.join(app, 'src'), { recursive: true });
  const files = {
    'package.json': JSON.stringify({ name: 'saylo-packed-vue-init', private: true, type: 'module',
      dependencies: { vue: majors.vue, ...Object.fromEntries(selected.map(pack => [pack.name, `file:../packs/${pack.filename}`])) },
      devDependencies: { vite: majors.vite, '@vitejs/plugin-vue': majors['@vitejs/plugin-vue'],
        typescript: tools['node_modules/typescript'].version, 'vue-tsc': tools['node_modules/vue-tsc'].version },
      scripts: { typecheck: 'vue-tsc --noEmit -p tsconfig.json', build: 'vite build',
        'build:demo': 'vite build --config saylo.demo.config.mjs' } }, null, 2),
    'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler',
      lib: ['ES2022', 'DOM'], strict: true, skipLibCheck: true }, include: ['src/**/*.ts', 'src/**/*.vue'] }),
    'index.html': '<!doctype html><div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
    'src/main.ts': "import { createApp, h } from 'vue';\ncreateApp({ render: () => h('main', 'Existing Vue app') }).mount('#app');\n",
  };
  for (const [file, source] of Object.entries(files)) await writeFile(path.join(app, file), source);
  await writeFile(path.join(app, 'vite.config.mjs'),
    "import { defineConfig } from 'vite';\nimport vue from '@vitejs/plugin-vue';\nexport default defineConfig({ plugins: [vue()] });\n");
  await npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--workspaces=false'], app);
  const lock = JSON.parse(await readFile(path.join(app, 'package-lock.json'), 'utf8'));
  for (const pack of selected) {
    const installed = lock.packages[`node_modules/${pack.name}`];
    assert.equal(installed.version, pack.version);
    assert.equal(installed.integrity, pack.integrity);
    assert.equal((await lstat(path.join(app, 'node_modules', pack.name))).isSymbolicLink(), false);
  }
  const cliDirectory = path.join(app, 'node_modules/@0disoft/saylo-typegen');
  const cli = JSON.parse(await readFile(path.join(cliDirectory, 'package.json'), 'utf8')).bin.saylo;
  const exec = promisify(execFile);
  const init = async (...args) => JSON.parse((await exec(process.execPath,
    [path.join(cliDirectory, cli), 'init', '--framework', 'vue', '--json', ...args],
    { cwd: app, env, windowsHide: true })).stdout);
  const preview = await init();
  assert.equal(preview.dryRun, true);
  assert.ok(preview.changes.some(change => change.file === 'src/saylo/SayloDemo.vue'));
  assert.deepEqual((await init('--apply')).writtenFiles, preview.changes.map(change => change.file));
  assert.deepEqual((await init('--apply')).writtenFiles, []);
  for (const [file, source] of Object.entries(files))
    assert.equal(await readFile(path.join(app, file), 'utf8'), source);
  await npm(['run', 'typecheck'], app);
  await npm(['run', 'build'], app);
  await npm(['run', 'build:demo'], app);
  assert.match(await readFile(path.join(app, 'dist/index.html'), 'utf8'), /id="app"/);
  assert.match(await readFile(path.join(app, 'dist-saylo-demo/saylo.html'), 'utf8'), /id="saylo-demo"/);
  console.log('[pack] Vue init: verified tarball install, preview/apply/rerun, Vue typecheck, app and isolated demo builds passed.');
}
