import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

export async function verifyAstroInit(app, packs, npm, env) {
  const selected = packs.filter(pack => /^@0disoft\/saylo-(?:core|typegen|vite)$/.test(pack.name));
  assert.equal(selected.length, 3);
  const read = file => readFile(path.join(app, file), 'utf8');
  const write = (file, value) => writeFile(path.join(app, file), typeof value === 'string' ? value : JSON.stringify(value));
  const origin = 'https://example.org';
  await mkdir(path.join(app, 'src/pages'), { recursive: true });
  await mkdir(path.join(app, 'public'));
  await write('package.json', { name: 'saylo-packed-astro-init', private: true, type: 'module',
    dependencies: { astro: '7', ...Object.fromEntries(selected.map(pack => [pack.name, `file:../packs/${pack.filename}`])) },
    scripts: { build: 'astro build', demo: 'astro build --config saylo.demo.config.mjs',
      typegen: 'saylo-typegen --config saylo.config.json' } });
  await write('astro.config.mjs', "import { defineConfig } from 'astro/config';\nexport default defineConfig({ site: 'https://example.org', vite: { plugins: [] } });");
  const home = '<html lang="en"><head><link rel="canonical" href="https://example.org/" /></head><body>Existing site</body></html>';
  await write('src/pages/index.astro', home);
  await write('public/sitemap.xml', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.org/</loc></url></urlset>');
  await npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--workspaces=false'], app);
  const lock = JSON.parse(await read('package-lock.json'));
  for (const pack of selected) assert.equal(lock.packages['node_modules/' + pack.name].integrity, pack.integrity);
  async function run(script, ...args) {
    const { stdout } = await promisify(execFile)(process.execPath, [script, ...args], { cwd: app, env, windowsHide: true });
    return JSON.parse(stdout);
  }
  const init = (...args) => run('node_modules/@0disoft/saylo-typegen/dist/catalog-cli.js', 'init', '--framework', 'astro', '--json', ...args);
  const preview = await init('--dry-run');
  assert.equal(preview.dryRun, true);
  assert.deepEqual((await init('--apply')).writtenFiles, preview.changes.map(row => row.file));
  assert.deepEqual((await init('--apply')).writtenFiles, []);
  assert.equal(await read('src/pages/index.astro'), home);
  await npm(['run', 'typegen'], app);
  await npm(['run', 'build'], app);
  await npm(['run', 'demo'], app);
  const demo = await read('dist-saylo-demo/index.html');
  assert.match(demo, /Hello Saylo/);
  assert.match(demo, /안녕하세요 Saylo/);
  assert.match(await read('dist/index.html'), /Existing site/);
  await write('routes.json', { format: 'saylo-route-index/v1', origin,
    pages: [{ kind: 'home', locale: 'en', url: origin + '/', alternates: [] }] });
  await write('publication.json', { format: 'saylo-publication-report/v1', blocked: false, uiApprovals: { passed: true }, articles: [] });
  const build = await run('node_modules/@0disoft/saylo-vite/dist/catalog-promotion-cli.js', 'create-deployment-build',
    '--site', origin, '--publication', 'publication.json', '--route-index', 'routes.json', '--output-dir', 'dist');
  await write('build.json', build);
  const audit = await run('saylo.audit.mjs', 'build.json', 'dist');
  assert.equal(audit.passed, true);
  assert.equal(audit.auditedPages, 1);
  await write('dist/index.html', home + 'changed');
  await assert.rejects(run('saylo.audit.mjs', 'build.json'), /Built HTML differs/);
  console.log('[pack] Astro init preview, apply, rerun, typegen, static site, isolated demo and publication audit passed.');
}
