import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { describeProjectSettings, loadProjectConfig, viteConfigReportFormat } from '../dist/config.js';

const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
const typegen = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, value) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const run = (args, bin = cli) => spawnSync(process.execPath, [bin, ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  });
  const diagnose = (...args) => {
    const result = run(['doctor', '--json', ...args]);
    assert.equal(result.stderr, '');
    return { status: result.status, report: JSON.parse(result.stdout) };
  };
  return { root, write, run, diagnose };
}

test('doctor resolves paths from the config and compares types without writing them', async t => {
  const { root, write, run, diagnose } = await fixture(t);
  const config = 'config/project.json';
  const out = path.join(root, 'config/output/generated.d.ts');
  await write(config, { localesDir: 'translations', baseLocale: 'en', typegen: { outFile: 'output/generated.d.ts' } });
  await write('config/translations/en/common.json', { greeting: 'Hello {name}' });
  const missing = diagnose('--config', config);
  assert.equal(missing.status, 1);
  assert.deepEqual(missing.report.typegen, { status: 'missing', file: 'config/output/generated.d.ts' });
  assert.deepEqual((await readdir(path.join(root, 'config'))).sort(), ['project.json', 'translations']);

  assert.equal(run(['--config', config], typegen).status, 0);
  const expected = await readFile(out, 'utf8');
  const healthy = diagnose('--config', config);
  assert.equal(healthy.status, 0);
  assert.equal(healthy.report.format, 'saylo-doctor/v1');
  assert.equal(healthy.report.ok, true);
  assert.equal(Object.hasOwn(healthy.report, 'vite'), false);
  assert.equal(healthy.report.typegen.status, 'current');
  assert.equal(healthy.report.environment.saylo, version);
  assert.equal(diagnose('--config', config).report.typegen.status, 'current');

  await write('config/translations/en/common.json', { greeting: 'Hello {person}' });
  const stale = diagnose('--config', config);
  assert.equal(stale.status, 1);
  assert.equal(stale.report.typegen.status, 'stale');
  assert.equal(await readFile(out, 'utf8'), expected);
  assert.deepEqual(await readdir(path.dirname(out)), ['generated.d.ts']);
});

test('doctor reads only the opt-in JSON report and distinguishes invalid input from redacted settings', async t => {
  const { root, write, diagnose } = await fixture(t);
  await write('saylo.config.json', { localesDir: 'locales', baseLocale: 'en', requireCompleteTranslations: true });
  await write('locales/en/common.json', { hello: 'Hello' });
  const filename = '.saylo-vite-config.json';
  const args = ['--vite-report', filename];
  assert.equal(diagnose(...args).report.vite.status, 'missing');
  await write('vite.config.mjs', 'throw new Error("doctor must not execute Vite config");');
  const settings = describeProjectSettings(loadProjectConfig(path.join(root, 'saylo.config.json')), root);
  const report = { format: viteConfigReportFormat, command: 'serve', settings };
  await write(filename, { ...report, settings: { ...settings, localesDir: '/private/should-not-appear' } });
  const invalid = diagnose(...args);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.report.vite.status, 'invalid');
  assert.ok(!JSON.stringify(invalid.report).includes('should-not-appear'));
  await write(filename, { ...report, settings: { ...settings, localesDir: null } });
  const hidden = diagnose(...args);
  assert.equal(hidden.status, 0);
  assert.equal(hidden.report.vite.status, 'unverified');
  assert.deepEqual(hidden.report.vite.notes.map(note => note.field), ['localesDir']);
  assert.equal(Object.hasOwn(hidden.report, 'configuration'), false);
  const explained = diagnose(...args, '--explain-config').report;
  assert.deepEqual(explained.configuration.settings, JSON.parse(JSON.stringify(settings)));
  assert.equal(explained.configuration.sources.initialLocale, 'base-locale');
  assert.equal(explained.configuration.sources.requireCompleteTranslations, 'project-config');
  assert.equal(explained.configuration.sources.timeZone, 'default');
  assert.equal(explained.vite.sources, null);
  assert.equal(explained.vite.settings.localesDir, null);
  await write(filename, { ...report, settings: { ...settings, requireCompleteTranslations: false } });
  const weaker = diagnose(...args);
  assert.equal(weaker.status, 1);
  assert.equal(weaker.report.vite.status, 'different');
  assert.match(weaker.report.diagnostics[0].message, /requireCompleteTranslations/);
});

test('doctor reports mismatched and missing dependencies independently of catalog findings', async t => {
  const { write, diagnose } = await fixture(t);
  await write('package.json', { dependencies: { '@0disoft/saylo-core': version, '@0disoft/saylo-vue': version },
    devDependencies: { '@0disoft/saylo-vite': version } });
  for (const [id, installedVersion] of [['core', version], ['vue', '0.0.1']]) {
    const name = `@0disoft/saylo-${id}`;
    await write(`node_modules/${name}/package.json`, { name, version: installedVersion, exports: {} });
  }
  await write('saylo.config.json', { localesDir: 'locales', baseLocale: 'en', checkLocales: ['fr'] });
  await write('locales/en/common.json', { hello: 'Hello' });
  const { status, report } = diagnose();
  assert.equal(status, 1);
  assert.equal(report.typegen.status, 'not-configured');
  assert.equal(report.catalogs.status, 'invalid');
  assert.deepEqual(report.packages, [
    { name: '@0disoft/saylo-core', version, status: 'installed' },
    { name: '@0disoft/saylo-vue', version: '0.0.1', status: 'installed' },
    { name: '@0disoft/saylo-vite', status: 'missing' },
  ].sort((a, b) => a.name.localeCompare(b.name)));
  assert.deepEqual(report.diagnostics.map(issue => issue.code),
    ['PACKAGE_MISSING', 'PACKAGE_VERSION_MISMATCH', 'MISSING_NAMESPACE']);
  assert.equal(report.diagnostics.at(-1).file, 'locales/fr/common.json');
});

test('doctor reports missing and invalid inputs and rejects write options before reading', async t => {
  const { write, run, diagnose } = await fixture(t);
  const missing = diagnose();
  assert.equal(missing.status, 1);
  assert.equal(missing.report.config.status, 'missing');
  assert.equal(missing.report.catalogs.status, 'skipped');
  const malformed = 'not-json-private-content';
  await write('saylo.config.json', malformed);
  const invalid = diagnose();
  assert.equal(invalid.status, 1);
  assert.equal(invalid.report.config.status, 'invalid');
  assert.ok(!JSON.stringify(invalid.report).includes(malformed));
  assert.match(run(['doctor', '-h']).stdout, /Usage: saylo doctor/);
  const badArguments = diagnose('--apply');
  assert.equal(badArguments.status, 2);
  assert.equal(badArguments.report.format, 'saylo-command-error/v1');

  await write('saylo.config.json', { localesDir: 'locales', baseLocale: 'en', typegen: { outFile: 'generated.d.ts' } });
  assert.equal(diagnose().report.catalogs.status, 'unreadable');
  await write('locales/en/common.json', '{');
  const badBase = diagnose();
  assert.equal(badBase.status, 1);
  assert.equal(badBase.report.catalogs.status, 'invalid');
  assert.equal(badBase.report.typegen.status, 'skipped');
});
