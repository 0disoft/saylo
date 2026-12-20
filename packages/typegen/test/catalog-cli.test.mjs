import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { planCatalogSync } from '../dist/catalog-sync.js';
import { serializeTranslationPo } from '../dist/catalog-po.js';

const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
async function fixture(t, settings = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-audit-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('saylo-audit-'));
    await rm(root, { recursive: true, force: true });
  });
  const config = { localesDir: 'locales', baseLocale: 'ko', ...settings };
  await mkdir(path.join(root, 'locales/ko'), { recursive: true });
  await writeFile(path.join(root, 'saylo.config.json'), JSON.stringify(config));
  const write = async (locale, namespace, source) => {
    await mkdir(path.join(root, 'locales', locale), { recursive: true });
    await writeFile(path.join(root, 'locales', locale, namespace + '.json'), typeof source === 'string' ? source : JSON.stringify(source));
  };
  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const snapshot = async () => {
    const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter(item => item.isFile())
      .map(item => path.join(item.parentPath, item.name)).sort();
    return Promise.all(files.map(async file => [path.relative(root, file), (await readFile(file)).toString('base64')]));
  };
  return { root, config, write, run, snapshot };
}

test('export emits deterministic missing/review work with original values and source hashes without writing', async t => {
  const f = await fixture(t, { checkLocales: ['en-US', 'fr'] });
  await f.write('ko', 'common', { title: 'Old', empty: '', added: 'New' });
  await f.write('en-us', 'common', { title: 'English', empty: '' });
  const baseline = f.run(['snapshot']);
  await writeFile(path.join(f.root, 'review.json'), baseline.stdout);
  await f.write('ko', 'common', { title: 'Changed', empty: '', added: 'New' });
  const before = await f.snapshot();
  const result = f.run(['export', '--baseline', 'review.json']);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const work = JSON.parse(result.stdout);
  assert.equal(work.format, 'saylo-translation-work/v1');
  const review = work.entries.find(entry => entry.locale === 'en-US' && entry.id === 'title');
  assert.equal(review.source, 'Changed'); assert.equal(review.originalTranslation, 'English');
  assert.equal(review.translation, 'English'); assert.equal(review.reason, 'review');
  assert.match(review.sourceHash, /^[a-f0-9]{64}$/);
  assert.ok(work.entries.some(entry => entry.id === 'added' && entry.translation === null));
  assert.ok(work.entries.some(entry => entry.locale === 'fr' && entry.id === 'empty'));
  assert.ok(!work.entries.some(entry => entry.locale === 'en-US' && entry.id === 'empty'));
  assert.equal(f.run(['export', '--baseline', 'review.json']).stdout, result.stdout);
  assert.deepEqual(await f.snapshot(), before);
  await f.write('en-us', 'common', '{');
  const broken = f.run(['export']);
  assert.equal(broken.status, 1); assert.equal(JSON.parse(broken.stdout).format, 'saylo-check/v1');
});

test('import previews and applies partial completed work, preserves unrelated keys, and is idempotent', async t => {
  const f = await fixture(t, { checkLocales: ['en-US', 'fr'] });
  await f.write('ko', 'common', { title: '제목', empty: '', pending: '대기', '__proto__.title': '리터럴' });
  await f.write('en-us', 'common', { pending: 'Existing' });
  const work = JSON.parse(f.run(['export']).stdout);
  for (const entry of work.entries) if (entry.locale === 'en-US') entry.translation = entry.id === 'empty' ? '' : 'English';
  work.entries.find(entry => entry.locale === 'fr' && entry.id === 'title').translation = 'Français';
  await writeFile(path.join(f.root, 'work.json'), JSON.stringify(work));
  await f.write('en-us', 'common', { pending: 'Edited unrelated text', orphan: 'Keep me' });
  const before = await f.snapshot();
  const preview = f.run(['import', '--file', 'work.json', '--dry-run', '--json']);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.equal(JSON.parse(preview.stdout).changes.length, 4);
  assert.deepEqual(await f.snapshot(), before);
  const applied = f.run(['import', '--file', 'work.json', '--apply', '--json']);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout).writtenFiles, ['en-us/common.json', 'fr/common.json']);
  const english = JSON.parse(await readFile(path.join(f.root, 'locales/en-us/common.json'), 'utf8'));
  assert.equal(english.title, 'English'); assert.equal(english.empty, '');
  assert.equal(english.orphan, 'Keep me'); assert.equal(english.pending, 'Edited unrelated text');
  assert.equal(english['__proto__.title'], 'English');
  assert.deepEqual(JSON.parse(await readFile(path.join(f.root, 'locales/fr/common.json'), 'utf8')), { title: 'Français' });
  const after = await f.snapshot();
  const again = f.run(['import', '--file', 'work.json', '--apply', '--json']);
  assert.equal(again.status, 0, again.stdout); assert.deepEqual(JSON.parse(again.stdout).writtenFiles, []);
  assert.deepEqual(await f.snapshot(), after);
});

test('import rejects invalid UTF-8 bytes in JSON and PO without corrupting translations', async t => {
  const f = await fixture(t, { checkLocales: ['fr'] });
  await f.write('ko', 'common', { title: 'Title' });
  const work = JSON.parse(f.run(['export']).stdout);
  work.entries[0].translation = 'Titre';
  for (const [file, source] of [['work.json', JSON.stringify(work)], ['work.po', serializeTranslationPo(work)]]) {
    const bytes = Buffer.from(source);
    const start = bytes.indexOf('Titre');
    assert.ok(start >= 0);
    bytes[start] = 0xff;
    await writeFile(path.join(f.root, file), bytes);
    const before = await f.snapshot();
    const result = f.run(['import', '--file', file, '--apply', '--json']);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr + result.stdout, /utf-8/i);
    assert.deepEqual(await f.snapshot(), before);
  }
});

test('batch import merges JSON and PO proposals into one diff and applies each catalog once', async t => {
  const f = await fixture(t, { checkLocales: ['fr'] });
  await f.write('ko', 'common', { title: 'Title', summary: 'Summary' });
  const work = JSON.parse(f.run(['export']).stdout);
  const [summary, title] = work.entries;
  const translated = { ...title, translation: 'Titre' };
  await writeFile(path.join(f.root, 'team one.json'), JSON.stringify({ ...work, entries: [summary, translated] }));
  await writeFile(path.join(f.root, 'team-two.po'), serializeTranslationPo({
    ...work, entries: [{ ...summary, translation: '' }, translated],
  }));
  await writeFile(path.join(f.root, 'selection.json'), JSON.stringify({
    format: 'saylo-translation-selection/v1', baseLocale: 'ko', entries: [{ locale: 'fr', namespace: 'common', id: 'title' }],
  }));
  const files = ['import', '--file', 'team one.json', '--file=team-two.po'];
  const before = await f.snapshot();
  const outside = f.run([...files, '--selection', 'selection.json', '--apply', '--json']);
  assert.equal(outside.status, 1, outside.stdout + outside.stderr);
  assert.deepEqual(JSON.parse(outside.stdout).diagnostics.map(issue => [issue.code, issue.id]), [['OUTSIDE_SELECTION', 'common:summary']]);
  const preview = f.run([...files, '--dry-run', '--diff', '--json']);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  const report = JSON.parse(preview.stdout);
  assert.equal(report.format, 'saylo-translation-import/v1');
  assert.deepEqual(report.changes.map(({ id, translation }) => [id, translation]), [['summary', ''], ['title', 'Titre']]);
  assert.equal(report.diff.match(/^\+\+\+ b\/fr\/common.json$/gm)?.length, 1);
  assert.deepEqual(await f.snapshot(), before);
  const applied = f.run([...files, '--apply', '--json']);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout).writtenFiles, ['fr/common.json']);
  const target = path.join(f.root, 'locales/fr/common.json');
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { summary: '', title: 'Titre' });
  const again = f.run([...files, '--apply', '--json']);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).writtenFiles, []);
});

test('batch conflicts identify their workfiles and prevent all writes, including disjoint work', async t => {
  const f = await fixture(t, { checkLocales: ['fr'] });
  await f.write('ko', 'common', { added: 'New', other: 'Other', title: 'Title' });
  const work = JSON.parse(f.run(['export']).stdout);
  const [added, other, title] = work.entries.map(entry => ({ ...entry, translation: `fr ${entry.source}` }));
  const save = (file, entries) => writeFile(path.join(f.root, file), JSON.stringify({ ...work, entries }));
  await save('first.json', [added, other, title]);
  await save('second.json', [{ ...title, translation: 'Un autre titre' }]);
  await save('stale.json', [{ ...added, originalTranslation: 'Old', translation: null }]);
  await save('invalid.json', [{ ...title, sourceHash: 'invalid' }]);
  const args = ['import', '--file', 'first.json', '--file', 'second.json'];
  const before = await f.snapshot();
  const preview = f.run([...args, '--dry-run', '--diff', '--json']);
  assert.equal(preview.status, 1, preview.stdout + preview.stderr);
  assert.equal(JSON.parse(preview.stdout).diff, null);
  const blocked = f.run([...args, '--file', 'stale.json', '--apply', '--json']);
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  const report = JSON.parse(blocked.stdout);
  assert.deepEqual(report.diagnostics.map(({ code, id, files }) => [code, id, files]), [
    ['BATCH_CHECKPOINT_CONFLICT', 'common:added', ['first.json', 'stale.json']],
    ['BATCH_TRANSLATION_CONFLICT', 'common:title', ['first.json', 'second.json']],
  ]);
  assert.deepEqual(report.writtenFiles, []);
  assert.deepEqual(report.changes.map(change => change.id), ['other']);
  const invalid = f.run([...args, '--file', 'invalid.json', '--apply', '--json']);
  assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
  assert.match(JSON.parse(invalid.stdout).error.message, /invalid\.json/);
  assert.deepEqual(await f.snapshot(), before);
});

test('a guarded import applies the exact preview and refuses changed edits, selection or guarded catalog bytes', async t => {
  const f = await fixture(t, { checkLocales: ['fr'] });
  await f.write('ko', 'common', { added: 'New', title: 'Title', unassigned: 'Other' });
  await f.write('fr', 'common', '{}');
  const work = JSON.parse(f.run(['export']).stdout);
  const [added, title] = work.entries.map(entry => ({ ...entry, translation: `fr ${entry.source}` }));
  const save = (name, value) => writeFile(path.join(f.root, name), JSON.stringify(value));
  const selection = entries => save('scope.json', { format: 'saylo-translation-selection/v1', baseLocale: 'ko',
    entries: entries.map(({ locale, namespace, id }) => ({ locale, namespace, id })) });
  const second = entry => save('second.json', { ...work, entries: [entry] });
  await save('first.json', { ...work, entries: [added] });
  await second(title);
  await selection([title, added]);
  const args = ['import', '--file', 'first.json', '--file', 'second.json', '--selection', 'scope.json'];
  const invoke = (status, ...extra) => {
    const result = f.run([...args, ...extra, '--json']);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const preview = invoke(0, '--dry-run', '--diff', '--plan-id');
  assert.match(preview.planId, /^[a-f0-9]{64}$/);
  assert.match(preview.diff, /fr\/common.json/);
  assert.equal(Object.hasOwn(invoke(0, '--dry-run'), 'planId'), false);
  await selection([added, title]);
  assert.equal(invoke(0, '--dry-run', '--plan-id').planId, preview.planId);
  function rejectsPlan() {
    const report = invoke(1, '--apply', '--expect-plan', preview.planId);
    assert.deepEqual(report.diagnostics.map(issue => issue.code), ['IMPORT_PLAN_CHANGED']);
    assert.deepEqual(report.writtenFiles, []);
  }
  await second({ ...title, translation: 'Nouveau titre' });
  rejectsPlan();
  await second(title);
  await selection([added, title, work.entries[2]]);
  rejectsPlan();
  await selection([added, title]);
  await f.write('ko', 'common', '{ "added": "New", "title": "Title", "unassigned": "Other" }');
  rejectsPlan();
  await f.write('ko', 'common', { added: 'New', title: 'Title', unassigned: 'Other' });
  await f.write('fr', 'common', '{ }');
  rejectsPlan();
  const target = path.join(f.root, 'locales/fr/common.json');
  assert.equal(await readFile(target, 'utf8'), '{ }');
  await f.write('fr', 'common', '{}');
  assert.deepEqual(invoke(0, '--apply', '--expect-plan', preview.planId).writtenFiles, ['fr/common.json']);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { added: 'fr New', title: 'fr Title' });
  rejectsPlan();
  assert.deepEqual(invoke(0, '--apply').writtenFiles, []);
  assert.match(invoke(2, '--apply', '--expect-plan', 'invalid').error.message, /SHA-256/);
  assert.match(invoke(2, '--apply', '--plan-id').error.message, /--dry-run --json/);
});

test('import diff previews exact planned files and preserves the default JSON report and disk', async t => {
  const f = await fixture(t, { checkLocales: ['en', 'fr'] });
  await f.write('ko', 'common', { title: 'Old' });
  await f.write('en', 'common', '{\r\n\t"title": "English"\r\n}');
  await writeFile(path.join(f.root, 'review.json'), f.run(['snapshot']).stdout);
  await f.write('ko', 'common', { title: 'New' });
  const work = JSON.parse(f.run(['export', '--baseline', 'review.json']).stdout);
  work.entries.forEach(entry => { entry.translation = entry.locale === 'en' ? '' : 'French'; });
  await writeFile(path.join(f.root, 'work.json'), JSON.stringify(work));
  const before = await f.snapshot();
  const args = ['import', '--file', 'work.json', '--dry-run'];
  const ordinary = JSON.parse(f.run([...args, '--json']).stdout);
  assert.equal(Object.hasOwn(ordinary, 'diff'), false);
  const preview = f.run([...args, '--diff']);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /^--- a\/en\/common.json\n/);
  assert.match(preview.stdout, /\+\t"title": ""\r\n/);
  assert.match(preview.stdout, /\\ No newline at end of file/);
  assert.match(preview.stdout, /--- \/dev\/null\n\+\+\+ b\/fr\/common.json/);
  assert.ok(!preview.stdout.includes('[saylo:import]'));
  const jsonPreview = f.run([...args, '--diff', '--json']);
  assert.equal(jsonPreview.status, 0, jsonPreview.stdout);
  const { diff, ...report } = JSON.parse(jsonPreview.stdout);
  assert.equal(diff, preview.stdout);
  assert.deepEqual(report, ordinary);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.run(['import', '--file', 'work.json', '--apply', '--json']).status, 0);
  const applied = await f.snapshot();
  const unchanged = f.run([...args, '--diff']);
  assert.equal(unchanged.status, 0); assert.equal(unchanged.stdout, '');
  assert.equal(JSON.parse(f.run([...args, '--diff', '--json']).stdout).diff, '');
  assert.deepEqual(await f.snapshot(), applied);
});

test('blocked import diff never presents the valid subset as an applicable patch', async t => {
  const f = await fixture(t, { checkLocales: ['en', 'fr'] });
  await f.write('ko', 'common', { title: '{name}' });
  const work = JSON.parse(f.run(['export']).stdout);
  work.entries.forEach(entry => { entry.translation = entry.locale === 'en' ? 'Hello {name}' : '{wrong}'; });
  await writeFile(path.join(f.root, 'work.json'), JSON.stringify(work));
  const before = await f.snapshot();
  for (const asJson of [false, true]) {
    const result = f.run(['import', '--file', 'work.json', '--dry-run', '--diff', ...(asJson ? ['--json'] : [])]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(!result.stdout.includes('--- a/'));
    assert.ok(!result.stdout.includes('--- /dev/null'));
    if (asJson) {
      const report = JSON.parse(result.stdout);
      assert.equal(report.diff, null); assert.equal(report.blocked, true);
      assert.ok(report.diagnostics.length);
    } else assert.match(result.stdout, /blocked/);
  }
  assert.deepEqual(await f.snapshot(), before);
});

test('diff flags are checked before filesystem access and are restricted to import dry-run', async t => {
  const f = await fixture(t);
  for (const args of [ ['check', '--diff'], ['sync', '--dry-run', '--diff'], ['export', '--diff'],
    ['import', '--file', 'missing.json', '--diff'], ['import', '--file', 'missing.json', '--apply', '--diff'],
    ['import', '--file', 'missing.json', '--apply', '--dry-run', '--diff'] ]) {
    const result = f.run([...args, '--config', 'missing.json', '--json']);
    assert.equal(result.status, 2);
    assert.match(JSON.parse(result.stdout).error.message, /--diff is only supported with import --dry-run/);
  }
  const help = f.run(['--help']);
  assert.equal(help.status, 0); assert.match(help.stdout, /--diff/);
});

test('import rejects stale source/rich contracts and edited target translations before any catalog writes', async t => {
  const f = await fixture(t, { checkLocales: ['en'], richText: { common: { title: ['link'] } } });
  await f.write('ko', 'common', { title: '<link>원문</link>', other: 'Original' });
  await f.write('en', 'common', { title: '<link>Old</link>' });
  const baseline = f.run(['snapshot']); await writeFile(path.join(f.root, 'review.json'), baseline.stdout);
  await f.write('ko', 'common', { title: '<link>새 원문</link>', other: 'Original' });
  const originalWork = JSON.parse(f.run(['export', '--baseline', 'review.json']).stdout);
  for (const entry of originalWork.entries) entry.translation = entry.id === 'title' ? '<link>New</link>' : 'Other';
  await writeFile(path.join(f.root, 'work.json'), JSON.stringify(originalWork));
  await f.write('en', 'common', { title: '<link>Concurrent</link>' });
  let before = await f.snapshot();
  let result = f.run(['import', '--file', 'work.json', '--apply', '--json']);
  assert.equal(result.status, 1, result.stdout);
  assert.ok(JSON.parse(result.stdout).diagnostics.some(issue => issue.code === 'TRANSLATION_CONFLICT'));
  assert.deepEqual(await f.snapshot(), before);
  await f.write('en', 'common', { title: '<link>Old</link>' });
  f.config.richText.common.title.push('strong');
  await writeFile(path.join(f.root, 'saylo.config.json'), JSON.stringify(f.config));
  before = await f.snapshot();
  result = f.run(['import', '--file', 'work.json', '--apply', '--json']);
  assert.equal(result.status, 1); assert.ok(JSON.parse(result.stdout).diagnostics.some(issue => issue.code === 'SOURCE_CONFLICT'));
  assert.deepEqual(await f.snapshot(), before);
  f.config.richText.common.title.pop();
  await writeFile(path.join(f.root, 'saylo.config.json'), JSON.stringify(f.config));
  await f.write('ko', 'common', { title: '<link>Edited after export</link>', other: 'Original' });
  before = await f.snapshot();
  result = f.run(['import', '--file', 'work.json', '--apply', '--json']);
  assert.equal(result.status, 1); assert.ok(JSON.parse(result.stdout).diagnostics.some(issue => issue.code === 'SOURCE_CONFLICT'));
  assert.deepEqual(await f.snapshot(), before);
});

test('import validates ICU, argument and rich contracts for all candidates before applying any file', async t => {
  const f = await fixture(t, { checkLocales: ['en', 'fr'], richText: { common: { title: ['link'] } } });
  await f.write('ko', 'common', { title: '<link>{name}</link>' });
  const initial = JSON.parse(f.run(['export']).stdout);
  for (const invalid of ['{', '{newArgument}', '<lnik>{name}</lnik>']) {
    const work = structuredClone(initial);
    work.entries.forEach(entry => { entry.translation = entry.locale === 'en' ? '<link>{name}</link>' : invalid; });
    await writeFile(path.join(f.root, 'work.json'), JSON.stringify(work));
    const before = await f.snapshot();
    const result = f.run(['import', '--file', 'work.json', '--apply', '--json']);
    assert.equal(result.status, 1, result.stdout); assert.equal(JSON.parse(result.stdout).blocked, true);
    assert.deepEqual(await f.snapshot(), before);
  }
});

test('import rejects malformed identities, duplicate tasks and unsafe flags without writing', async t => {
  const f = await fixture(t, { checkLocales: ['en'] });
  await f.write('ko', 'common', { title: '기준' });
  const original = JSON.parse(f.run(['export']).stdout);
  for (const alter of [work => { work.entries[0].namespace = '../outside'; }, work => { work.entries[0].locale = 'ko'; },
    work => { work.entries.push({ ...work.entries[0] }); }, work => { work.entries[0].translation = 42; },
    work => { work.entries[0].sourceHash = 'invalid'; }, work => { work.entries[0].file = '../../target'; }]) {
    const work = structuredClone(original); alter(work);
    await writeFile(path.join(f.root, 'work.json'), JSON.stringify(work));
    const before = await f.snapshot();
    assert.equal(f.run(['import', '--file', 'work.json', '--apply', '--json']).status, 2);
    assert.deepEqual(await f.snapshot(), before);
  }
  for (const args of [['import', '--file', 'work.json'], ['import', '--apply'],
    ['import', '--file', 'work.json', '--apply', '--dry-run'], ['check', '--apply'], ['export', '--file', 'work.json']])
    assert.equal(f.run([...args, '--json']).status, 2);
});

test('import refuses a symlink target and never replaces it or modifies its destination', async t => {
  const f = await fixture(t, { checkLocales: ['en'] });
  await f.write('ko', 'common', { title: '기준' });
  const work = JSON.parse(f.run(['export']).stdout); work.entries[0].translation = 'English';
  await writeFile(path.join(f.root, 'work.json'), JSON.stringify(work));
  await mkdir(path.join(f.root, 'locales/en'));
  await writeFile(path.join(f.root, 'locales/inside.json'), '{}');
  await symlink(path.join(f.root, 'locales/inside.json'), path.join(f.root, 'locales/en/common.json'));
  const before = await f.snapshot();
  const result = f.run(['import', '--file', 'work.json', '--apply', '--json']);
  assert.equal(result.status, 2, result.stdout);
  assert.match(JSON.parse(result.stdout).error.message, /symlink or junction/);
  assert.deepEqual(await f.snapshot(), before);
});

test('check aggregates parse, rich, argument, unknown-key and completeness issues without changing any files', async t => {
  const f = await fixture(t, { checkLocales: ['en', 'fr'], richText: { rich: { terms: ['link'] } } });
  await f.write('ko', 'common', { hello: '{name}', empty: '' });
  await f.write('ko', 'rich', { terms: '<link>약관</link>' });
  await f.write('en', 'common', { hello: '{count}', extra: 'orphan' });
  await f.write('en', 'rich', { terms: '<lnik>Terms</lnik>' });
  await f.write('en', 'broken', '{');
  await mkdir(path.join(f.root, 'locales/fr'));
  await writeFile(path.join(f.root, 'generated.d.ts'), '// unchanged');
  const before = await f.snapshot();
  const result = f.run(['check', '--json']);
  assert.equal(result.status, 1, result.stderr); assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.format, 'saylo-check/v1');
  const codes = new Set(report.diagnostics.map(issue => issue.code));
  for (const code of ['INVALID_JSON', 'INVALID_RICH_TEXT', 'UNKNOWN_ARGUMENT', 'UNKNOWN_MESSAGE', 'MISSING_MESSAGE', 'MISSING_NAMESPACE'])
    assert.ok(codes.has(code), code);
  assert.ok(report.diagnostics.some(issue => issue.locale === 'fr' && issue.code === 'MISSING_NAMESPACE'));
  assert.ok(!report.diagnostics.some(issue => issue.locale === 'en' && issue.namespace === 'rich' && issue.code.startsWith('MISSING_')));
  assert.equal(report.summary.errors, report.diagnostics.length);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.run(['check', '--json']).stdout, result.stdout);
});

test('check respects canonical physical directory names, empty translations and explicit absent locale targets', async t => {
  const f = await fixture(t);
  await f.write('ko', 'common', { empty: '' });
  await f.write('en-us', 'common', { empty: '' });
  const clean = f.run(['check', '--json']);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.deepEqual(JSON.parse(clean.stdout).locales, ['ko', 'en-US']);
  const missing = f.run(['check', '--locales', 'en-US,fr', '--json']);
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).diagnostics[0].sourceName, 'fr/common.json');
});

test('usage, config and filesystem errors return a JSON failure, never a clean audit', async t => {
  const f = await fixture(t);
  for (const args of [['check', '--unknown', '--json'], ['check', '--config', 'missing.json', '--json'],
    ['check', '--locales-dir', 'missing', '--json'], ['other', '--json'], ['check', '--config', '', '--json'],
    ['check', '--locales-dir', '', '--json'], ['check', '--baseline', '', '--json']]) {
    const result = f.run(args);
    assert.equal(result.status, 2); assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).format, 'saylo-command-error/v1');
  }
  const before = await f.snapshot();
  const help = f.run(['--help', '--config', 'missing.json']);
  assert.equal(help.status, 0); assert.match(help.stdout, /Exit codes/);
  assert.deepEqual(await f.snapshot(), before);
  const empty = f.run(['check', '--json']);
  assert.equal(empty.status, 1);
  assert.equal(JSON.parse(empty.stdout).diagnostics[0].code, 'MISSING_BASE_CATALOG');
});

test('inspection rejects duplicate canonical locale directories', async t => {
  const f = await fixture(t);
  await f.write('ko', 'common', { title: '기준' });
  await f.write('en-US', 'common', { title: 'A' });
  await f.write('en-us', 'common', { title: 'B' });
  // Case-insensitive filesystems may merge these two names; canonical aliases remain distinct.
  await f.write('iw', 'common', { title: 'A' });
  await f.write('he', 'common', { title: 'B' });
  const result = f.run(['check', '--json']);
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stdout).error.message, /Duplicate canonical locale/);
});

test('inspection rejects a locale junction or symlink outside the catalog root', async t => {
  const f = await fixture(t);
  await f.write('ko', 'common', { title: '기준' });
  const outside = path.join(f.root, 'outside'); await mkdir(outside);
  await writeFile(path.join(outside, 'common.json'), '{"title":"must not be read"}');
  await symlink(outside, path.join(f.root, 'locales/en'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = f.run(['check', '--json']);
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stdout).error.message, /escapes locales root/);
});

test('sync previews untranslated additions, preserves orphans and never edits catalogs or declarations', async t => {
  const f = await fixture(t, { checkLocales: ['en-US', 'fr'] });
  await f.write('ko', 'common', { title: '기준', added: '추가', empty: '' });
  await f.write('ko', 'help', { title: '도움말' });
  await f.write('en-us', 'common', { title: 'Existing', empty: '', extra: 'keep me' });
  await f.write('en-us', 'old', { legacy: 'keep namespace' });
  await writeFile(path.join(f.root, 'generated.d.ts'), '// keep types');
  const before = await f.snapshot();
  const result = f.run(['sync', '--dry-run', '--json']);
  assert.equal(result.status, 1); // Schema errors mark the preview blocked; the plan remains inspectable.
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.format, 'saylo-sync-plan/v1'); assert.equal(plan.dryRun, true); assert.equal(plan.blocked, true);
  assert.equal(plan.report.reviewTracking, 'not-configured');
  const addition = plan.changes.find(change => change.locale === 'en-US' && change.id === 'added');
  assert.equal(addition.sourceName, 'en-us/common.json');
  assert.equal(addition.translation, null); assert.equal(addition.baseSource, '추가');
  assert.ok(plan.changes.some(change => change.action === 'retain' && change.translation === 'keep me'));
  assert.ok(plan.changes.some(change => change.action === 'retain' && change.translation === 'keep namespace'));
  assert.ok(plan.changes.some(change => change.locale === 'fr' && change.sourceName === 'fr/help.json' && change.action === 'add'));
  assert.ok(!plan.changes.some(change => change.locale === 'en-US' && change.id === 'empty'));
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.run(['sync', '--dry-run', '--json']).stdout, result.stdout);
});

test('sync keeps serialized key order and stable ties with read-only inputs', () => {
  const ids = ['aa', 'a\\', 'a\n', '2', '10', 'a', 'a"'];
  const messages = Object.freeze(Object.fromEntries(ids.map(id => [id, Object.freeze({ source: 'Source' })])));
  const base = Object.freeze({ locale: 'ko', namespace: 'common', messages });
  const translated = Object.freeze({ locale: 'en', namespace: 'common', sourceName: 'en/common.json',
    messages: Object.freeze({ a: Object.freeze({ source: 'Translation' }) }) });
  const files = Object.freeze([Object.freeze({ catalog: base }), Object.freeze({ catalog: translated })]);
  const diagnostics = Object.freeze(['SOURCE_ADDED', 'SOURCE_CHANGED'].map(code =>
    Object.freeze({ code, severity: 'warning', locale: 'en', namespace: 'common', id: 'a' })));
  const report = Object.freeze({ baseLocale: 'ko', locales: Object.freeze(['ko', 'en']), diagnostics });
  const plan = planCatalogSync(Object.freeze({ files, localeDirectories: new Map() }), report);
  assert.deepEqual(plan.changes.map(({ id, reason }) => [id, reason]), [
    ['10', 'MISSING_MESSAGE'], ['2', 'MISSING_MESSAGE'], ['a', 'SOURCE_ADDED'], ['a', 'SOURCE_CHANGED'],
    ['a"', 'MISSING_MESSAGE'], ['a\\', 'MISSING_MESSAGE'], ['a\n', 'MISSING_MESSAGE'], ['aa', 'MISSING_MESSAGE'],
  ]);
  assert.equal(plan.blocked, false);
});

test('source checkpoints detect changed and added sources without treating a snapshot as translation approval', async t => {
  const f = await fixture(t, { checkLocales: ['en'] });
  await f.write('ko', 'common', { title: 'old' });
  await f.write('en', 'common', { title: 'English' });
  const saved = f.run(['snapshot']);
  assert.equal(saved.status, 0, saved.stdout + saved.stderr);
  const baseline = JSON.parse(saved.stdout);
  assert.equal(baseline.format, 'saylo-review-baseline/v1');
  assert.match(baseline.messages['common:title'], /^[a-f0-9]{64}$/);
  await writeFile(path.join(f.root, 'review.json'), saved.stdout);
  assert.equal(f.run(['check', '--baseline', 'review.json', '--json']).status, 0);
  await f.write('ko', 'common', { title: 'new', imported: 'new base', missing: 'needs translation' });
  await f.write('en', 'common', { title: 'English', imported: 'already imported' });
  const before = await f.snapshot();
  const checked = f.run(['check', '--baseline', 'review.json', '--json']);
  assert.equal(checked.status, 1);
  const report = JSON.parse(checked.stdout);
  assert.equal(report.reviewTracking, 'baseline');
  assert.ok(report.diagnostics.some(issue => issue.id === 'title' && issue.code === 'SOURCE_CHANGED'));
  assert.ok(report.diagnostics.some(issue => issue.id === 'imported' && issue.code === 'SOURCE_ADDED'));
  const result = f.run(['sync', '--dry-run', '--baseline', 'review.json', '--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.blocked, false);
  assert.equal(plan.changes.filter(change => change.action === 'review').length, 2);
  assert.equal(plan.changes.filter(change => change.action === 'add').length, 1);
  assert.deepEqual(await f.snapshot(), before);
});

test('review hashing ignores source positions and policy ordering but catches rich-contract-only changes', async t => {
  const f = await fixture(t, { richText: { common: { title: ['link', 'strong'] } } });
  await f.write('ko', 'common', { title: '<link>약관</link>', other: '다른 문구' });
  await f.write('en', 'common', { title: '<link>Terms</link>', other: 'Other' });
  const snapshot = f.run(['snapshot']); assert.equal(snapshot.status, 0);
  await writeFile(path.join(f.root, 'review.json'), snapshot.stdout);
  await f.write('ko', 'common', '{\n "other": "다른 문구",\n "title": "<link>약관</link>"\n}');
  assert.equal(f.run(['check', '--baseline', 'review.json', '--json']).status, 0);
  f.config.richText.common.title = ['strong', 'link'];
  f.config.baseline = 'review.json';
  await writeFile(path.join(f.root, 'saylo.config.json'), JSON.stringify(f.config));
  assert.equal(f.run(['check', '--json']).status, 0);
  f.config.richText.common.title.push('em');
  await writeFile(path.join(f.root, 'saylo.config.json'), JSON.stringify(f.config));
  const changed = f.run(['check', '--json']);
  assert.equal(changed.status, 1);
  assert.deepEqual(JSON.parse(changed.stdout).diagnostics.map(issue => issue.code), ['SOURCE_CHANGED']);
});

test('invalid catalogs block snapshots and sync never proposes replacement for a broken file', async t => {
  const f = await fixture(t, { checkLocales: ['en'] });
  await f.write('ko', 'common', { title: '기준' });
  await f.write('en', 'common', '{');
  const before = await f.snapshot();
  const result = f.run(['sync', '--dry-run', '--json']);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).blocked, true);
  assert.deepEqual(JSON.parse(result.stdout).changes, []);
  const saved = f.run(['snapshot']);
  assert.equal(saved.status, 1);
  assert.equal(JSON.parse(saved.stdout).format, 'saylo-check/v1');
  assert.deepEqual(await f.snapshot(), before);
});

test('sync requires dry-run and baseline input errors never pass silently', async t => {
  const f = await fixture(t);
  await f.write('ko', 'common', { title: '기준' });
  for (const args of [['sync', '--json'], ['sync', '--apply', '--json'], ['check', '--dry-run', '--json'],
    ['check', '--baseline', 'missing.json', '--json'], ['snapshot', '--baseline', 'review.json', '--json']])
    assert.equal(f.run(args).status, 2);
  const file = path.join(f.root, 'review.json');
  for (const baseline of [{}, { format: 'saylo-review-baseline/v1', baseLocale: 'en', messages: {} },
    { format: 'saylo-review-baseline/v1', baseLocale: 'ko', messages: { 'common:title': 'bad hash' } }]) {
    await writeFile(file, JSON.stringify(baseline));
    const result = f.run(['check', '--baseline', 'review.json', '--json']);
    assert.equal(result.status, 2); assert.equal(JSON.parse(result.stdout).format, 'saylo-command-error/v1');
  }
});
