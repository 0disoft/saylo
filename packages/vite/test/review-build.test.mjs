import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import saylo, { loadProjectConfig, writeCatalogRelease } from '../dist/index.js';
import { TranslationReviewError } from '@0disoft/saylo-typegen/review-check';
import { inspectProject } from '../../typegen/dist/catalog-audit.js';
import { applyReviewApprovals, readReviewApprovals } from '../../typegen/dist/catalog-approvals.js';
import { createTranslationWorkfile } from '../../typegen/dist/catalog-workfile.js';
import { planReviewApproval } from '../../typegen/dist/catalog-approve.js';
import { writeReviewApproval } from '../../typegen/dist/review-write.js';

async function replace(target, source) {
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.tmp`);
  await writeFile(temp, source); await rename(temp, target);
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-review-build-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('saylo-review-build-'));
    await rm(root, { recursive: true, force: true });
  });
  const config = { localesDir: path.join(root, 'locales'), baseLocale: 'ko' };
  const reviews = path.join(root, 'reviews.json');
  const write = async (locale, messages) => {
    await mkdir(path.join(config.localesDir, locale), { recursive: true });
    await writeFile(path.join(config.localesDir, locale, 'demo.json'), JSON.stringify(messages));
  };
  await write('ko', { title: 'ko title', hidden: 'ko hidden' });
  await write('en', { title: 'en title', hidden: 'en hidden' });
  await writeFile(path.join(root, 'main.js'), 'export const marker = "built";');
  const approve = async (filter = () => true, extra = {}) => {
    const inspected = await inspectProject({ ...config, ...extra });
    const ledger = await readReviewApprovals(reviews, 'ko', true);
    const report = applyReviewApprovals(inspected.inspection, inspected.report, ledger.approvals);
    const work = createTranslationWorkfile(inspected.inspection, report);
    await writeReviewApproval(planReviewApproval(inspected.inspection, inspected.report,
      { ...work, entries: work.entries.filter(filter) }, ledger));
  };
  const options = (extra = {}) => ({ configFile: false, root, logLevel: 'silent',
    plugins: [saylo({ localesDir: 'locales', baseLocale: 'ko', reviews: 'reviews.json',
      requireReviewedTranslations: true, typegen: { outFile: 'generated.d.ts' }, ...extra })],
    build: { write: false, rolldownOptions: { input: path.join(root, 'main.js') } },
  });
  return { root, reviews, config, write, approve, options };
}

test('review enforcement is opt-in and dev does not read the ledger', async t => {
  const f = await fixture(t);
  for (const requireReviewedTranslations of [undefined, false])
    await build(f.options({ requireReviewedTranslations })); // The configured ledger is absent.
  const plugin = saylo({ localesDir: 'locales', baseLocale: 'ko', reviews: 'absent.json', requireReviewedTranslations: true });
  try { await plugin.configResolved({ root: f.root, command: 'serve' }); }
  finally { await plugin.closeBundle(); }
  for (const extra of [{ requireReviewedTranslations: 'true' }, { requireReviewedTranslations: true },
    { reviews: '' }, { reviews: 42 }])
    assert.throws(() => saylo({ localesDir: 'locales', baseLocale: 'ko', ...extra }), TypeError);
});

test('builds reject unapproved pruned keys, preserve types, and recover after source/translation/rich reapproval', async t => {
  const f = await fixture(t);
  await f.approve(entry => entry.id === 'title');
  const out = path.join(f.root, 'generated.d.ts');
  await writeFile(out, '// last good types');
  await assert.rejects(build(f.options({ includeKeys: ['demo:title'] })), error => {
    assert.ok(error instanceof TranslationReviewError);
    assert.deepEqual(error.diagnostics.map(issue => [issue.code, issue.locale, issue.id]), [['REVIEW_REQUIRED', 'en', 'hidden']]);
    return true;
  });
  assert.equal(await readFile(out, 'utf8'), '// last good types');
  await f.approve();
  const ledger = await readFile(f.reviews, 'utf8');
  await build(f.options());
  assert.equal(await readFile(f.reviews, 'utf8'), ledger);
  await f.write('ko', { title: 'edited source', hidden: 'ko hidden' });
  await assert.rejects(build(f.options()), error => error.diagnostics?.some(issue => issue.code === 'SOURCE_CHANGED'));
  await f.approve(); await build(f.options());
  await f.write('en', { title: 'edited translation', hidden: 'en hidden' });
  await assert.rejects(build(f.options()), error => error.diagnostics?.some(issue => issue.code === 'TRANSLATION_CHANGED'));
  await f.approve(); await build(f.options());
  const richText = { demo: { title: ['link'] } };
  await assert.rejects(build(f.options({ richText })), error => error.diagnostics?.some(issue => issue.code === 'SOURCE_CHANGED'));
  await f.approve(undefined, { richText }); await build(f.options({ richText }));
});

test('strict review builds reject absent, malformed and wrong-base ledgers with their causes', async t => {
  const f = await fixture(t);
  await assert.rejects(build(f.options()), error => /Unable to read review approvals/.test(error.message) && error.cause?.code === 'ENOENT');
  for (const source of ['broken json', JSON.stringify({ format: 'saylo-review-approvals/v1', baseLocale: 'fr', entries: [] })]) {
    await writeFile(f.reviews, source);
    await assert.rejects(build(f.options()), error => /Invalid review approvals/.test(error.message) && error.cause instanceof Error);
  }
});

test('review enforcement requires completeness even when the completeness option is false', async t => {
  const f = await fixture(t);
  await f.approve();
  await f.write('en', { title: 'en title' });
  await assert.rejects(build(f.options({ requireCompleteTranslations: false, includeKeys: [] })),
    error => error.diagnostics?.some(issue => issue.code === 'MISSING_MESSAGE' && issue.id === 'hidden'));
  await f.write('en', { title: 'en title', hidden: 'en hidden' });
  await assert.rejects(build(f.options({ initialLocale: 'fr' })),
    error => error.diagnostics?.some(issue => issue.code === 'MISSING_NAMESPACE' && issue.locale === 'fr'));
});

test('CLI, production build and catalog release preserve validation order and their own review scope', async t => {
  const f = await fixture(t);
  await f.approve();
  const out = await build(f.options({ emitCatalogRelease: true, checkLocales: ['en'], includeKeys: ['demo:title'] }));
  const contract = JSON.parse(out.output.find(asset => asset.fileName === 'saylo-catalogs/contract.json').source);
  const produce = () => build(f.options({ checkLocales: ['en'], includeKeys: ['demo:title'] }));
  const release = () => writeCatalogRelease({ root: f.root, localesDir: 'locales', outDir: 'release', contract, reviews: 'reviews.json' });
  const cli = fileURLToPath(new URL('../../typegen/dist/catalog-cli.js', import.meta.url));
  const check = (...args) => {
    const result = spawnSync(process.execPath, [cli, 'check', '--json', '--locales-dir', 'locales',
      '--base-locale', 'ko', '--locales', 'en', '--reviews', 'reviews.json', ...args],
    { cwd: f.root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
    return { status: result.status, report: JSON.parse(result.stdout) };
  };
  const originalLedger = await readFile(f.reviews);
  const en = path.join(f.root, 'locales/en/demo.json');
  await f.write('fr', { title: 'fr title' });
  assert.deepEqual(check().report.diagnostics, []);
  for (const run of [produce, release]) await assert.rejects(run(), error => {
    assert.ok(error instanceof TranslationReviewError);
    assert.deepEqual(error.diagnostics.map(issue => [issue.code, issue.locale, issue.id]), [['REVIEW_REQUIRED', 'fr', 'title']]);
    return true;
  });

  await f.write('en', { title: 'Changed target' });
  const expected = ['MISSING_MESSAGE', 'TRANSLATION_CHANGED'];
  const missing = check();
  assert.equal(missing.status, 1);
  assert.deepEqual(missing.report.diagnostics.map(issue => issue.code), expected);
  for (const run of [produce, release]) await assert.rejects(run(), error => {
    assert.deepEqual(error.diagnostics.map(issue => [issue.code, issue.locale, issue.id]), [['MISSING_MESSAGE', 'en', 'hidden']]);
    return true;
  });

  await writeFile(en, '{broken');
  const invalid = check();
  assert.equal(invalid.status, 1);
  assert.deepEqual(invalid.report.diagnostics.map(issue => issue.code), ['INVALID_JSON']);
  for (const run of [produce, release]) await assert.rejects(run(), error => {
    assert.deepEqual(error.diagnostics.map(issue => issue.code), ['INVALID_JSON']);
    return true;
  });
  assert.deepEqual(await readFile(f.reviews), originalLedger);
});

function checkReleaseBuild(root, ...args) {
  const cli = fileURLToPath(new URL('../dist/catalog-promotion-cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'check-build', '--contract', 'contract.json', ...args],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  return { status: result.status, report: JSON.parse(result.stdout) };
}

test('check-build accepts config-relative paths and predicts the exact immutable release without writing inputs or outputs', async t => {
  const f = await fixture(t);
  const richText = { demo: { title: ['link'] } };
  await f.approve(undefined, { richText });
  const output = await build(f.options({ richText, emitCatalogRelease: true }));
  const contract = JSON.parse(output.output.find(asset => asset.fileName === 'saylo-catalogs/contract.json').source);
  await writeFile(path.join(f.root, 'contract.json'), JSON.stringify(contract));
  await mkdir(path.join(f.root, 'config'));
  await writeFile(path.join(f.root, 'config/saylo.json'), JSON.stringify({
    baseLocale: 'ko', localesDir: '../locales', reviews: '../reviews.json', richText,
  }));
  const pointer = path.join(f.root, 'current.json');
  await writeFile(pointer, '{"manifest":"previous"}');
  const inputs = [pointer, f.reviews, path.join(f.config.localesDir, 'en/demo.json'), path.join(f.root, 'contract.json')];
  const snapshots = await Promise.all(inputs.map(file => readFile(file)));
  const initialFiles = await readdir(f.root);
  const candidates = [undefined, 'v2', 'v3'].map(releaseFormat => ({
    releaseFormat, ...checkReleaseBuild(f.root, '--config', 'config/saylo.json',
      ...(releaseFormat === undefined ? [] : ['--release-format', releaseFormat])),
  }));
  assert.deepEqual(await readdir(f.root), initialFiles);
  assert.deepEqual(await Promise.all(inputs.map(file => readFile(file))), snapshots);
  for (const { releaseFormat, status, report } of candidates) {
    assert.equal(status, 0);
    const release = await writeCatalogRelease({ root: f.root, localesDir: 'locales', outDir: 'release',
      contract, richText, reviews: 'reviews.json', releaseFormat });
    assert.deepEqual(report, { format: 'saylo-catalog-build-check/v1', outcome: 'ready', ...release, diagnostics: [] });
  }
});

test('check-build exposes the release writer’s blocking diagnostics and retains its validation order', async t => {
  const f = await fixture(t);
  await f.approve();
  const output = await build(f.options({ emitCatalogRelease: true, includeKeys: ['demo:title'] }));
  const contract = JSON.parse(output.output.find(asset => asset.fileName === 'saylo-catalogs/contract.json').source);
  await writeFile(path.join(f.root, 'contract.json'), JSON.stringify(contract));
  const release = () => writeCatalogRelease({ root: f.root, localesDir: 'locales', outDir: 'release', contract, reviews: 'reviews.json' });
  const assertBlocked = async expected => {
    const { status, report } = checkReleaseBuild(f.root, '--locales-dir', 'locales', '--reviews', 'reviews.json');
    assert.equal(status, 1);
    assert.equal(report.format, 'saylo-catalog-build-check/v1');
    assert.equal(report.outcome, 'blocked');
    assert.equal(report.releaseId, undefined);
    assert.deepEqual(report.diagnostics.map(({ code, locale, namespace, id }) => [code, locale, namespace, id]), expected);
    await assert.rejects(release(), error => {
      assert.deepEqual(report.diagnostics, error.diagnostics ?? [{ code: error.code, message: error.message }]);
      return true;
    });
  };
  await f.write('en', { title: 'edited title' });
  await assertBlocked([['MISSING_MESSAGE', 'en', 'demo', 'hidden']]);
  await f.write('en', { title: 'en title', hidden: 'edited hidden' });
  await assertBlocked([['TRANSLATION_CHANGED', 'en', 'demo', 'hidden']]);
  await f.write('ko', { title: 'ko title {name}', hidden: 'ko hidden' });
  await f.write('en', { title: 'en title {name}', hidden: 'en hidden' });
  await f.approve();
  await assertBlocked([['CATALOG_CONTRACT', undefined, undefined, undefined]]);
  assert.ok(!(await readdir(f.root)).includes('release'));
});

test('check-build explains flag, config and contract inputs and checks only shared release settings', async t => {
  const f = await fixture(t);
  const root = f.root;
  const richText = { demo: { title: ['link'] } };
  await f.approve(undefined, { richText });
  const output = await build(f.options({ richText, emitCatalogRelease: true, checkLocales: ['en'],
    timeZone: 'Asia/Seoul', configReportSources: true }));
  const contract = output.output.find(asset => asset.fileName === 'saylo-catalogs/contract.json').source;
  const viteFile = '.saylo-vite-config.json';
  const vitePath = path.join(root, viteFile);
  const viteReport = JSON.parse(await readFile(vitePath, 'utf8'));
  await writeFile(path.join(root, 'contract.json'), contract);
  await writeFile(path.join(root, 'project.json'), JSON.stringify({
    localesDir: 'absent', baseLocale: 'fr', checkLocales: ['fr'], reviews: 'absent.json', richText,
    requireCompleteTranslations: false, requireReviewedTranslations: false,
  }));
  const inputs = ['--config', 'project.json', '--locales-dir', 'locales', '--reviews', 'reviews.json', '--release-format', 'v2'];
  const initialFiles = await readdir(root);
  const legacy = checkReleaseBuild(root, ...inputs);
  assert.equal(legacy.status, 0);
  assert.equal(legacy.report.configuration, undefined);
  assert.equal(legacy.report.vite, undefined);
  const result = checkReleaseBuild(root, ...inputs, '--explain-config', '--vite-report', viteFile);
  assert.equal(result.status, 0);
  const { configuration, vite, ...buildCheck } = result.report;
  assert.deepEqual(buildCheck, legacy.report);
  assert.equal(vite.status, 'match');
  assert.equal(vite.sources.requireCompleteTranslations, 'review-policy');
  assert.deepEqual(configuration.releaseFormat, { value: 'v2', source: 'cli-flag' });
  assert.equal(configuration.settings.baseLocale, 'ko');
  assert.deepEqual(configuration.settings.checkLocales, ['en']);
  assert.equal(configuration.settings.requireReviewedTranslations, true);
  assert.equal(configuration.checksReviewLedger, true);
  assert.equal(configuration.sources.localesDir, 'cli-flag');
  assert.equal(configuration.sources.reviews, 'cli-flag');
  assert.equal(configuration.sources.richTextSha256, 'project-config');
  assert.equal(configuration.sources.baseLocale, 'app-contract');
  assert.equal(configuration.sources.checkLocales, 'app-contract');
  assert.equal(configuration.sources.requireCompleteTranslations, 'review-policy');
  assert.ok(!Object.hasOwn(configuration.settings, 'timeZone'));
  assert.deepEqual(await readdir(root), initialFiles);
  assert.deepEqual(JSON.parse(await readFile(vitePath, 'utf8')), viteReport);
  assert.equal(checkReleaseBuild(root, ...inputs, '--vite-report', 'missing.json').report.diagnostics[0].code, 'VITE_REPORT_MISSING');
  await writeFile(vitePath, JSON.stringify({ format: 'saylo-vite-config/v1', command: viteReport.command, settings: viteReport.settings }));
  const legacyVite = checkReleaseBuild(root, ...inputs, '--explain-config', '--vite-report', viteFile);
  assert.equal(legacyVite.status, 0);
  assert.equal(legacyVite.report.vite.status, 'match');
  assert.equal(legacyVite.report.vite.sources, null);
  await writeFile(vitePath, JSON.stringify({ ...viteReport, settings: { ...viteReport.settings, localesDir: null } }));
  assert.equal(checkReleaseBuild(root, ...inputs, '--vite-report', viteFile).report.vite.status, 'unverified');
  await writeFile(vitePath, JSON.stringify({ ...viteReport, settings: { ...viteReport.settings, requireReviewedTranslations: false } }));
  const drift = checkReleaseBuild(root, ...inputs, '--vite-report', viteFile);
  assert.equal(drift.status, 1);
  assert.equal(drift.report.outcome, 'blocked');
  assert.equal(drift.report.vite.status, 'different');
  assert.deepEqual(drift.report.diagnostics.map(({ code, field }) => [code, field]),
    [['VITE_SETTING_MISMATCH', 'requireReviewedTranslations']]);
  assert.ok(!Object.hasOwn(drift.report, 'releaseId'));
});

test('shared review paths stay relative to the JSON config instead of Vite root', async t => {
  const f = await fixture(t);
  await f.approve();
  const file = path.join(f.root, 'saylo.config.json');
  await writeFile(file, JSON.stringify({ localesDir: 'locales', baseLocale: 'ko', reviews: 'reviews.json', requireReviewedTranslations: true }));
  const plugin = saylo(loadProjectConfig(file));
  try { await plugin.configResolved({ root: os.tmpdir(), command: 'build' }); }
  finally { await plugin.closeBundle(); }
});

test('watch builds reject ledger-only revocation and recover after approvals are restored', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  await f.approve();
  const ledger = await readFile(f.reviews, 'utf8');
  const config = f.options(); config.build.watch = {};
  const watcher = await build(config);
  let completed = 0;
  const errors = [];
  watcher.on('event', event => {
    if (event.code === 'ERROR') errors.push(event.error);
    if (event.code === 'BUNDLE_END') { completed++; void event.result.close(); }
  });
  async function until(predicate) {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(predicate(), `Watch state: ${completed} completed, ${errors.length} errors`);
  }
  try {
    await until(() => completed >= 1);
    await replace(f.reviews, JSON.stringify({ format: 'saylo-review-approvals/v1', baseLocale: 'ko', entries: [] }));
    await until(() => errors.length >= 1);
    assert.match(errors.at(-1).message, /REVIEW_REQUIRED/);
    const before = completed;
    await replace(f.reviews, ledger);
    await until(() => completed > before);
    await replace(path.join(f.config.localesDir, 'en', 'demo.json'), JSON.stringify({ title: 'watch changed', hidden: 'en hidden' }));
    await until(() => errors.some(error => /TRANSLATION_CHANGED/.test(error.message)));
    assert.match(errors.at(-1).message, /TRANSLATION_CHANGED/);
    const beforeApproval = completed;
    await f.approve();
    await until(() => completed > beforeApproval);
  } finally { await watcher.close(); }
});
