import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectCrowdinXliffReturn, parseTranslationXliff, parseTranslationXliffExchange,
  serializeTranslationXliff, serializeTranslationXliffExchange } from '../dist/catalog-xliff.js';

import { inspectCatalogs } from '../dist/catalog-files.js';
import { createReviewBaseline } from '../dist/catalog-review.js';
import { serializeTranslationPo } from '../dist/catalog-po.js';

const icu = ' \t한글 😀 "\r\n<link>{count, plural, one {one} other {#}}</link> & help ';
const work = () => ({
  format: 'saylo-translation-work/v3', baseLocale: 'en',
  entries: [null, '', icu].map((translation, i) => ({
    locale: 'fr', namespace: 'common', id: 'message.' + i, reason: 'review', source: icu,
    sourceHash: 'a'.repeat(64), originalTranslation: '\r\noriginal', translation,
    context: { arguments: { count: ['number'] }, richTextTags: ['link'], metadata: { description: 'Line & context', maxLength: 100 } },
  })),
});

test('XLIFF roundtrip retains ICU, whitespace, context and the distinction between empty and pending', () => {
  const original = work();
  const xml = serializeTranslationXliff(original, 'fr');
  assert.match(xml, /&lt;link&gt;.*&lt;\/link&gt; &amp; help/);
  assert.match(xml, /<note category="key">common:message\.0<\/note>/);
  assert.match(xml, /<note category="description">Line &amp; context<\/note>/);
  assert.deepEqual(parseTranslationXliff(xml.replaceAll('mda:', 'ctx:').replace('xmlns:mda', 'xmlns:ctx'), 'en'), original);
  assert.equal(parseTranslationXliff(xml.replaceAll('state="translated"', 'state="initial"'), 'en').entries[2].translation, null);
  original.entries[0].source = 'New source';
  original.entries[0].translation = 'New target';
  const unitIds = input => [...input.matchAll(/<unit id="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(unitIds(serializeTranslationXliff(original, 'fr')), unitIds(xml));
});

test('XLIFF rejects incompatible structure, altered identity and XML outside the profile', () => {
  const original = work();
  const xml = serializeTranslationXliff(original, 'fr');
  for (const [input, error] of [
    [xml.replace('<xliff ', '<!DOCTYPE xliff><xliff '), /Document type/],
    [xml.replace('document:2.0', 'document:1.2'), /Unsupported/],
    [xml.replace('trgLang="fr"', 'trgLang="de"'), /identity/],
    [xml.replace(/<mda:metadata>.*?<\/mda:metadata>/, ''), /metadata/],
    [xml.replace('</source>', '<ph id="1"/></source>'), /Unsupported/],
    [xml.replace('</segment>', '</segment><segment><source>Extra</source></segment>'), /one <segment>/],
    [xml.replace('state="initial"', 'state="final"'), /Invalid segment state/],
    [xml.replace(/(<unit .+?<\/unit>)/s, '$1$1'), /Duplicate translation workfile entry/],
  ]) assert.throws(() => parseTranslationXliff(input, 'en'), error);
  assert.throws(() => serializeTranslationXliff(original, 'ko'), /no translation tasks/);
  original.entries[0].source = '\x00';
  assert.throws(() => serializeTranslationXliff(original, 'fr'), /XML 1.0 cannot represent/);
});

test('plain XLIFF binds the local checkpoint and retains empty, pending and ICU targets', () => {
  const original = work();
  const { source, checkpoint } = serializeTranslationXliffExchange(original, 'fr');
  const read = (xml = source, local = checkpoint) => parseTranslationXliffExchange(xml, JSON.stringify(local), 'en');
  const units = input => [...input.matchAll(/<unit .*?<\/unit>/gs)].map(match => match[0]);
  const ids = input => [...input.matchAll(/<unit id="([^"]+)"/g)].map(match => match[1]);
  assert.doesNotMatch(source, /mda:|originalTranslation|sourceHash/);
  assert.deepEqual(checkpoint.work.entries.map(entry => entry.translation), [null, null, null]);
  assert.deepEqual(read(), original);
  assert.deepEqual(ids(source), ids(serializeTranslationXliff(original, 'fr')));
  const blocks = units(source);
  const reordered = source.replace(/<unit .*<\/unit>/s, blocks.toReversed().join('\n'));
  assert.deepEqual(read(reordered.replaceAll(/<notes>[\s\S]*?<\/notes>/g, '')), original);
  assert.throws(() => parseTranslationXliff(source, 'en'), /separate checkpoint/);
  assert.throws(() => read(serializeTranslationXliff(original, 'fr')), /does not match/);
  assert.throws(() => read(source.replace(blocks[0], blocks[1])), /duplicate/);
  assert.throws(() => read(source.replace(blocks[0], '')), /missing expected/);
  assert.throws(() => read(source.replace(ids(source)[0], 'unknown')), /unknown/i);
  assert.throws(() => read(source.replace('trgLang="fr"', 'trgLang="de"')), /target language/);
  assert.throws(() => read(source.replace(' &amp; help ', ' &amp; changed ')), /Source differs/);
  original.entries[0].originalTranslation = 'Updated in another export';
  const other = serializeTranslationXliffExchange(original, 'fr');
  assert.deepEqual(ids(source), ids(other.source));
  assert.throws(() => read(source, other.checkpoint), /does not match/);
});

test('Crowdin return accepts documented notes and states while preserving the paired work', () => {
  const original = work();
  original.entries[2].originalTranslation = icu;
  original.entries.push({ ...original.entries[0], id: 'message.3', translation: 'Salut {count}', originalTranslation: 'Bonjour {count}' });
  const { source, checkpoint } = serializeTranslationXliffExchange(original, 'fr');
  const notes = '<notes><note id="context">File context</note></notes>';
  const returned = source
    .replace(/(<file id="[^"]+">)/, '$1' + notes)
    .replace(/<segment state="initial">\s*(<source [^>]+>([^<]*)<\/source>)/, '<segment>$1<target state="needs-translation">$2</target>')
    .replace('<target xml:space="preserve"></target>', '<target xml:space="preserve" state="translated"></target>')
    .replace('>Salut {count}</target>', ' state="final">Salut {count}</target>')
    .replace(/<segment state="translated">(\s*<source [^>]+>[^<]*<\/source>\s*<target [^>]+state="final">)/, '<segment>$1');
  const read = xml => parseTranslationXliffExchange(xml, JSON.stringify(checkpoint), 'en', 'crowdin');
  assert.deepEqual(read(returned), original);
  const filledFromSource = returned.replace('state="needs-translation"', 'state="final"');
  assert.deepEqual(read(filledFromSource), original);
  assert.throws(() => parseTranslationXliffExchange(returned, JSON.stringify(checkpoint), 'en'), /Unsupported <notes>/);
  for (const [input, error] of [
    [returned.replace(/<file id="[^"]+"/, '<file id="other"'), /external checkpoint/],
    [returned.replace(/<unit .*?<\/unit>/s, ''), /missing expected work units/],
    [returned.replace(/<unit id="[^"]+"/, '<unit id="other"'), /Unknown or duplicate external work unit/],
    [returned.replace(' &amp; help ', ' &amp; changed '), /Source differs/],
    [returned.replace('trgLang="fr"', 'trgLang="de"'), /target language/],
    [returned.replace('<segment>', '<segment state="final">'), /segment and target states disagree/],
    [returned.replace(notes, notes + notes), /at most one <notes>/],
    [returned.replace('</source>', '<ph id="1"/></source>'), /Unsupported <ph>/],
  ]) assert.throws(() => read(input), error);
});

function crowdinReturnFixture() {
  const rows = [
    ['pending', null, null], ['pending-empty', null, null], ['copied', null, 'Source copied'],
    ['kept', 'Source kept', 'Source kept'], ['empty', null, ''], ['translated', null, 'Traduit'],
  ];
  const exported = serializeTranslationXliffExchange({ format: 'saylo-translation-work/v1', baseLocale: 'en',
    entries: rows.map(([id, originalTranslation, translation]) => ({
      locale: 'fr', namespace: 'common', id, source: 'Source ' + id, sourceHash: 'a'.repeat(64),
      reason: originalTranslation === null ? 'add' : 'review', originalTranslation, translation,
    })) }, 'fr');
  const xml = exported.source.replaceAll('state="translated"', 'state="final"')
    .replace('Source pending-empty</source>', 'Source pending-empty</source><target state="needs-translation"/>');
  return { xml, checkpoint: JSON.stringify(exported.checkpoint) };
}

test('Crowdin diagnostics distinguish pending, source copies, kept identical text and completed empty targets', () => {
  const { xml, checkpoint } = crowdinReturnFixture();
  const report = inspectCrowdinXliffReturn(xml, checkpoint);
  assert.equal(report.outcome, 'compatible');
  assert.equal(report.format, 'saylo-crowdin-return/v1');
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.units.map(({ id, outcome, state, target, targetMatchesSource }) => [id, outcome, state, target, targetMatchesSource]), [
    ['pending', 'pending', 'initial', 'absent', false],
    ['pending-empty', 'pending', 'initial', 'empty', false],
    ['copied', 'source-copy', 'final', 'text', true],
    ['kept', 'completed', 'final', 'text', true],
    ['empty', 'completed', 'final', 'empty', false],
    ['translated', 'completed', 'final', 'text', false],
  ]);
  assert.equal(report.summary.emptyTargets, 2);
  assert.equal(report.summary.completedEmptyTargets, 1);
  assert.deepEqual(report.summary.outcomes, { missing: 0, invalid: 0, 'source-changed': 0, pending: 2, 'source-copy': 1, completed: 3 });
  assert.deepEqual(parseTranslationXliffExchange(xml, checkpoint, 'en', 'crowdin').entries
    .filter(entry => entry.translation !== null).map(entry => entry.id), report.units.filter(unit => unit.outcome === 'completed').map(unit => unit.id));
});

test('Crowdin diagnostics collect missing, duplicate and altered units without relaxing strict import', () => {
  const { xml, checkpoint } = crowdinReturnFixture();
  const blocks = [...xml.matchAll(/<unit\b[\s\S]*?<\/unit>/g)].map(match => match[0]);
  const bad = xml.replace(blocks[0], '').replace(blocks[1], blocks[1] + blocks[1])
    .replace('Source copied</source>', 'Changed source</source>')
    .replace('<target xml:space="preserve">Source kept</target>', '')
    .replace(blocks[4], blocks[4] + blocks[4].replace(/<unit id="[^"]+"/, '<unit id="unknown"'));
  const report = inspectCrowdinXliffReturn(bad, checkpoint);
  assert.equal(report.outcome, 'blocked');
  assert.deepEqual(report.diagnostics.map(issue => issue.code), [
    'DUPLICATE_UNIT', 'SOURCE_CHANGED', 'INVALID_UNIT', 'UNKNOWN_UNIT', 'MISSING_UNIT',
  ]);
  assert.deepEqual(report.units.map(({ id, outcome }) => [id, outcome]), [
    ['pending', 'missing'], ['pending-empty', 'pending'], ['copied', 'source-changed'], ['kept', 'invalid'],
    ['empty', 'completed'], ['translated', 'completed'],
  ]);
  assert.throws(() => parseTranslationXliffExchange(bad, checkpoint, 'en', 'crowdin'), /Unknown or duplicate/);
  const allMissing = inspectCrowdinXliffReturn(xml.replace(/<unit\b[\s\S]*?<\/unit>/g, ''), checkpoint);
  assert.equal(allMissing.summary.returnedUnits, 0);
  assert.equal(allMissing.summary.outcomes.missing, 6);
  for (const [returned, local, code] of [
    [xml.replace(/<file id="[^"]+"/, '<file id="other"'), checkpoint, 'CHECKPOINT_MISMATCH'],
    [xml.replace('trgLang="fr"', 'trgLang="de"'), checkpoint, 'CHECKPOINT_MISMATCH'],
    [xml.replace('<xliff ', '<!DOCTYPE xliff><xliff '), checkpoint, 'INVALID_XLIFF'],
    [xml, '{broken', 'INVALID_CHECKPOINT'],
  ]) {
    const blocked = inspectCrowdinXliffReturn(returned, local);
    assert.equal(blocked.outcome, 'blocked');
    assert.equal(blocked.summary, null);
    assert.deepEqual(blocked.units, []);
    assert.deepEqual(blocked.diagnostics.map(issue => issue.code), [code]);
  }
});

test('crowdin-check works outside a project, hashes the original bytes and only reads its inputs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-crowdin-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'crowdin-check', ...args],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const { xml, checkpoint } = crowdinReturnFixture();
  const returned = path.join(root, 'returned.xlf'), original = path.join(root, 'original.json');
  const bytes = Buffer.from('\uFEFF' + checkpoint);
  await writeFile(returned, xml);
  await writeFile(original, bytes);
  const args = ['--file', 'returned.xlf', '--xliff-checkpoint', 'original.json'];
  const result = run(...args, '--json');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const digest = value => createHash('sha256').update(value).digest('hex');
  assert.deepEqual(JSON.parse(result.stdout), { ...inspectCrowdinXliffReturn(xml, checkpoint),
    inputSha256: { file: digest(xml), checkpoint: digest(bytes) } });
  assert.match(run(...args).stdout, /common:copied source-copy/);
  assert.deepEqual(await readdir(root), ['original.json', 'returned.xlf']);
  assert.deepEqual(await readFile(original), bytes);
  assert.equal(await readFile(returned, 'utf8'), xml);
  assert.equal(run(...args, '--apply', '--json').status, 2);
  assert.equal(run('--file', 'returned.xlf', '--json').status, 2);
  assert.equal(run('--file', 'absent.xlf', '--xliff-checkpoint', 'original.json', '--json').status, 2);
  await writeFile(returned, xml.replace('Source copied</source>', 'Different</source>'));
  const blocked = run(...args, '--json');
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  assert.equal(JSON.parse(blocked.stdout).diagnostics[0].code, 'SOURCE_CHANGED');
});

test('Crowdin batch uses manifest-relative files, reports all results in order and never writes inputs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-crowdin-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const batch = path.join(root, 'batch');
  await mkdir(batch);
  const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'crowdin-check', ...args],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const { xml, checkpoint } = crowdinReturnFixture();
  const blocked = xml.replace('Source copied</source>', 'Different</source>');
  const inputs = { 'original.json': checkpoint, 'valid.xlf': xml, 'blocked.xlf': blocked };
  for (const [file, bytes] of Object.entries(inputs)) await writeFile(path.join(batch, file), bytes);
  const entry = file => ({ file, xliffCheckpoint: 'original.json', xliffProfile: 'crowdin' });
  const files = [entry('blocked.xlf'), { file: 'other.po' }, entry('valid.xlf'), entry('missing.xlf')];
  const manifestPath = path.join(batch, 'manifest.json');
  const writeManifest = async entries => {
    const bytes = JSON.stringify({ format: 'saylo-translation-batch/v1', files: entries });
    await writeFile(manifestPath, bytes);
    return bytes;
  };
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const args = ['--batch-manifest', 'batch/manifest.json'];
  const manifest = await writeManifest(files);
  const failed = run(...args, '--json');
  assert.equal(failed.status, 2, failed.stdout + failed.stderr);
  const report = JSON.parse(failed.stdout);
  assert.equal(report.format, 'saylo-crowdin-return-batch/v1');
  assert.equal(report.outcome, 'error');
  assert.equal(report.manifestSha256, digest(manifest));
  assert.deepEqual(report.files.map(({ file, status }) => [file, status]),
    [['blocked.xlf', 'blocked'], ['other.po', 'skipped'], ['valid.xlf', 'compatible'], ['missing.xlf', 'error']]);
  assert.equal(report.files[0].report.diagnostics[0].code, 'SOURCE_CHANGED');
  assert.equal(report.files[2].report.locale, 'fr');
  assert.deepEqual(report.files[2].report.inputSha256, { file: digest(xml), checkpoint: digest(checkpoint) });
  assert.match(report.files[3].error, /missing\.xlf/);
  assert.equal(await readFile(manifestPath, 'utf8'), manifest);
  for (const [file, bytes] of Object.entries(inputs)) assert.equal(await readFile(path.join(batch, file), 'utf8'), bytes);

  await writeManifest(files.slice(0, 3));
  const diagnostics = run(...args);
  assert.equal(diagnostics.status, 1, diagnostics.stdout + diagnostics.stderr);
  assert.match(diagnostics.stdout, /blocked\.xlf \(fr\)[\s\S]+other\.po: skipped[\s\S]+valid\.xlf \(fr\)/);
  await writeManifest(files.slice(1, 3));
  assert.equal(run(...args, '--json').status, 0);
  assert.equal(run(...args, '--file', 'batch/valid.xlf').status, 2);
  assert.equal(run(...args, '--emit-review-selection').status, 2);
  await mkdir(path.join(root, 'locales/en'), { recursive: true });
  await mkdir(path.join(root, 'locales/fr'), { recursive: true });
  await writeFile(path.join(root, 'saylo.config.json'), JSON.stringify({ localesDir: 'locales', baseLocale: 'en' }));
  await writeFile(path.join(root, 'locales/en/common.json'), JSON.stringify({ copied: 'Source copied', pending: 'Source pending' }));
  await writeFile(path.join(root, 'locales/fr/common.json'), '{}');
  await writeManifest([entry('blocked.xlf')]);
  const rejected = run(...args, '--preview-import', '--emit-review-selection');
  assert.equal(rejected.status, 1, rejected.stderr);
  const rejectedReport = JSON.parse(rejected.stderr);
  assert.equal(rejectedReport.checks.outcome, 'blocked');
  assert.equal(rejectedReport.importPreview, null);
  assert.deepEqual(rejectedReport.unresolved, [{ locale: 'fr', namespace: 'common', id: 'pending-empty' }]);
  assert.deepEqual(JSON.parse(rejected.stdout), { format: 'saylo-translation-selection/v1', baseLocale: 'en',
    entries: ['pending', 'copied'].map(id => ({ locale: 'fr', namespace: 'common', id })) });
  await writeManifest([entry('valid.xlf'), { file: 'absent.po' }]);
  const failedPreview = run(...args, '--preview-import', '--json');
  assert.equal(failedPreview.status, 2);
  assert.equal(JSON.parse(failedPreview.stdout).checks.outcome, 'compatible');
  assert.equal(JSON.parse(failedPreview.stdout).importPreview, null);
  await writeManifest([{ file: 'other.po' }]);
  assert.equal(run(...args, '--json').status, 2);
});

test('XLIFF CLI checks both checkpoints, previews ICU changes and keeps approval explicit', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-xliff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'locales', 'en'), { recursive: true });
  await mkdir(path.join(root, 'locales', 'fr'), { recursive: true });
  const write = (name, value) => writeFile(path.join(root, name), JSON.stringify(value));
  const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
  const run = (expected, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const source = 'Hello {name} & help';
  const current = 'Bonjour {name}';
  const translation = 'Salut {name} & aide';
  const base = 'locales/en/common.json', target = 'locales/fr/common.json';
  await write('saylo.config.json', { localesDir: 'locales', baseLocale: 'en', reviews: 'reviews.json' });
  await write(base, { title: source });
  await write(target, { title: current });
  assert.match(run(2, 'export', '--format', 'xliff', '--locales', 'fr,de').error.message, /one target locale/);
  const exported = run(0, 'export', '--format', 'xliff', '--locales', 'fr', '--out-file', 'work.xliff');
  assert.deepEqual(exported.writtenFiles, [path.join(root, 'work.xliff')]);
  const xml = await readFile(path.join(root, 'work.xliff'), 'utf8');
  assert.equal(parseTranslationXliff(xml, 'en').entries[0].originalTranslation, current);
  const edited = xml.replace(current + '</target>', 'Salut {name} &amp; aide</target>').replace('state="translated"', 'state="final"');
  await writeFile(path.join(root, 'work.xlf'), edited);
  const preview = run(0, 'import', '--file', 'work.xlf', '--dry-run', '--diff');
  assert.deepEqual(preview.writtenFiles, []);
  assert.match(preview.diff, /Salut \{name\} & aide/);
  await write(base, { title: 'Changed {name}' });
  assert.equal(run(1, 'import', '--file', 'work.xlf', '--apply').diagnostics[0].code, 'SOURCE_CONFLICT');
  assert.equal(JSON.parse(await readFile(path.join(root, target), 'utf8')).title, current);
  await write(base, { title: source });
  await write(target, { title: 'Newer {name}' });
  assert.equal(run(1, 'import', '--file', 'work.xlf', '--apply').diagnostics[0].code, 'TRANSLATION_CONFLICT');
  await write(target, { title: current });
  assert.equal(run(0, 'import', '--file', 'work.xlf', '--apply').changes[0].translation, translation);
  await assert.rejects(readFile(path.join(root, 'reviews.json')), { code: 'ENOENT' });
  assert.equal(run(0, 'approve', '--file', 'work.xlf', '--apply').changes.length, 1);
  assert.equal(run(0, 'check').diagnostics.length, 0);
  await writeFile(path.join(root, 'broken.xlf'), Uint8Array.of(0xC0, 0xAF));
  assert.match(run(2, 'import', '--file', 'broken.xlf', '--dry-run').error.message, /UTF-8|utf-8/);
});

test('plain XLIFF CLI pairs files before writing and requires a fresh import plan and explicit approval', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-xliff-exchange-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const locale of ['en', 'fr']) await mkdir(path.join(root, 'locales', locale), { recursive: true });
  const write = (name, value) => writeFile(path.join(root, name), JSON.stringify(value));
  const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
  const run = (expected, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const en = 'locales/en/common.json';
  const fr = 'locales/fr/common.json';
  const source = '{count, plural, one {One cart} other {# carts}}';
  const old = '{count, plural, one {Un panier} other {# paniers}}';
  const edited = '{count, plural, one {Un article} other {# articles}}';
  const checkpoint = ['--xliff-checkpoint', 'work.checkpoint.json'];
  const exportArgs = ['--format', 'xliff', '--locales', 'fr'];
  const readArgs = ['--file', 'work.xlf', ...checkpoint];
  await write('saylo.config.json', { localesDir: 'locales', baseLocale: 'en', reviews: 'reviews.json' });
  await write(en, { blank: 'Display label', pending: 'Pending action', plural: source });
  await write(fr, { blank: '', plural: old });
  assert.match(run(2, 'export', ...exportArgs, ...checkpoint).error.message, /out-file/);
  await write('work.checkpoint.json', { existing: true });
  assert.match(run(2, 'export', ...exportArgs, '--out-file', 'work.xlf', ...checkpoint).error.message, /exists/);
  await assert.rejects(readFile(path.join(root, 'work.xlf')), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'work.checkpoint.json'), 'utf8')), { existing: true });
  await rm(path.join(root, 'work.checkpoint.json'));
  assert.deepEqual(run(0, 'export', ...exportArgs, '--out-file', 'work.xlf', ...checkpoint).writtenFiles.map(file => path.basename(file)), ['work.checkpoint.json', 'work.xlf']);
  assert.match(run(2, 'export', ...exportArgs, '--out-file', 'work.xlf', '--xliff-checkpoint', 'other.json').error.message, /exists/);
  await assert.rejects(readFile(path.join(root, 'other.json')), { code: 'ENOENT' });
  assert.match(run(2, 'import', '--file', 'work.xlf', '--file', 'other.xlf', ...checkpoint, '--dry-run').error.message, /exactly one/);
  assert.match(run(2, 'import', '--file', 'work.xlf', '--dry-run').error.message, /separate checkpoint/);
  const returned = await readFile(new URL('./fixtures/weblate-2026.12.1-fr.xlf', import.meta.url), 'utf8');
  const xmlWith = translation => returned.replace(edited + '</target>', translation + '</target>');
  await writeFile(path.join(root, 'work.xlf'), xmlWith(edited));
  const preview = run(0, 'import', ...readArgs, '--dry-run', '--diff', '--plan-id');
  assert.equal(preview.changes.length, 1);
  assert.ok(preview.diff.includes(edited));
  assert.deepEqual(preview.writtenFiles, []);
  await writeFile(path.join(root, 'work.xlf'), xmlWith(edited.replace('article', 'objet')));
  assert.equal(run(1, 'import', ...readArgs, '--apply', '--expect-plan', preview.planId).diagnostics[0].code, 'IMPORT_PLAN_CHANGED');
  await writeFile(path.join(root, 'work.xlf'), xmlWith(edited));
  await write(en, { blank: 'Display label', pending: 'Pending action', plural: 'Revised ' + source });
  assert.equal(run(1, 'import', ...readArgs, '--apply').diagnostics[0].code, 'SOURCE_CONFLICT');
  await write(en, { blank: 'Display label', pending: 'Pending action', plural: source });
  await write(fr, { blank: '', plural: 'Revised ' + old });
  assert.equal(run(1, 'import', ...readArgs, '--apply').diagnostics[0].code, 'TRANSLATION_CONFLICT');
  await write(fr, { blank: '', plural: old });
  assert.equal(run(0, 'import', ...readArgs, '--apply', '--expect-plan', preview.planId).changes[0].translation, edited);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, fr), 'utf8')), { blank: '', plural: edited });
  await assert.rejects(readFile(path.join(root, 'reviews.json')), { code: 'ENOENT' });
  assert.equal(run(0, 'approve', ...readArgs, '--apply').changes.length, 2);
  await writeFile(path.join(root, 'invalid.json'), Uint8Array.of(0xC0, 0xAF));
  assert.match(run(2, 'import', '--file', 'work.xlf', '--xliff-checkpoint', 'invalid.json', '--dry-run').error.message, /UTF-8|utf-8/);
});

test('a batch manifest pairs Crowdin and plain XLIFF documents and binds all input bytes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-xliff-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = ['fr', 'de', 'ja', 'ko', 'es'];
  const locales = path.join(root, 'locales');
  const exchange = path.join(root, 'exchange');
  await mkdir(exchange);
  for (const locale of ['en', ...files]) await mkdir(path.join(locales, locale), { recursive: true });
  const write = (name, value) => writeFile(path.join(root, name), JSON.stringify(value));
  const catalog = locale => 'locales/' + locale + '/common.json';
  const source = 'Hello {name}';
  await write('saylo.config.json', { localesDir: 'locales', baseLocale: 'en' });
  await write(catalog('en'), { title: source });
  for (const locale of files) await write(catalog(locale), {});
  const baseline = createReviewBaseline(await inspectCatalogs(locales), 'en');
  const translations = ['Bonjour {name}', 'Hallo {name}', 'こんにちは {name}', '안녕 {name}', 'Hola {name}'];
  const work = (locale, translation) => ({ format: 'saylo-translation-work/v1', baseLocale: 'en', entries: [{
    locale, namespace: 'common', id: 'title', reason: 'add', source,
    sourceHash: baseline.messages['common:title'], originalTranslation: null, translation,
  }] });
  const manifest = { format: 'saylo-translation-batch/v1', files: [] };
  for (const [i, locale] of files.slice(0, 2).entries()) {
    const { source: xml, checkpoint } = serializeTranslationXliffExchange(work(locale, translations[i]), locale);
    const xliffProfile = locale === 'fr' ? 'crowdin' : undefined;
    const returned = xliffProfile ? xml.replace(/(<file id="[^"]+">)/, '$1<notes><note>File context</note></notes>')
      .replace('<segment state="translated">', '<segment>').replace('<target ', '<target state="final" ') : xml;
    await writeFile(path.join(exchange, locale + '.xlf'), returned);
    await write('exchange/' + locale + '.checkpoint.json', checkpoint);
    manifest.files.push({ file: locale + '.xlf', xliffCheckpoint: locale + '.checkpoint.json', xliffProfile });
  }
  await write('exchange/ja.json', work('ja', translations[2]));
  await writeFile(path.join(exchange, 'ko.po'), serializeTranslationPo(work('ko', translations[3])));
  await writeFile(path.join(exchange, 'es.xliff'), serializeTranslationXliff(work('es', translations[4]), 'es'));
  manifest.files.push({ file: 'ja.json' }, { file: 'ko.po' }, { file: 'es.xliff' });
  const filename = 'exchange/batch.json';
  await write(filename, manifest);
  const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
  const cliRun = (expected, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'],
      { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const run = (expected, ...args) => cliRun(expected, 'import', '--batch-manifest', filename, ...args);
  const fr = ['--file', 'exchange/fr.xlf'];
  const checkpoint = ['--xliff-checkpoint', 'exchange/fr.checkpoint.json'];
  const profile = ['--xliff-profile', 'crowdin'];
  const check = (status, ...args) => cliRun(status, 'crowdin-check', '--preview-import', ...args);
  const single = check(0, ...fr, ...checkpoint);
  assert.equal(single.format, 'saylo-crowdin-preview/v1');
  assert.equal(single.outcome, 'ready');
  assert.equal(single.checks.outcome, 'compatible');
  assert.equal(single.importPreview.planId, cliRun(0, 'import', ...fr, ...checkpoint, ...profile, '--dry-run', '--plan-id').planId);
  assert.deepEqual(single.selection.entries, []);
  const conflict = work('fr', 'Autre {name}');
  await write('exchange/conflict.json', conflict);
  await write(filename, { ...manifest, files: [...manifest.files, { file: 'conflict.json' }] });
  const blocked = check(1, '--batch-manifest', filename);
  assert.equal(blocked.checks.outcome, 'compatible');
  assert.equal(blocked.importPreview.planId, null);
  assert.equal(blocked.importPreview.diagnostics[0].code, 'BATCH_TRANSLATION_CONFLICT');
  assert.deepEqual(blocked.selection.entries, [{ locale: 'fr', namespace: 'common', id: 'title' }]);
  await write(filename, manifest);
  assert.match(cliRun(2, 'import', ...fr, ...profile, '--dry-run').error.message, /--xliff-checkpoint/);
  assert.match(cliRun(2, 'import', ...fr, ...checkpoint, '--xliff-profile', 'unknown', '--dry-run').error.message, /profile is crowdin/);
  assert.match(cliRun(2, 'import', ...fr, ...checkpoint, '--dry-run').error.message, /Unsupported <notes>/);
  assert.equal(cliRun(0, 'import', ...fr, ...checkpoint, ...profile, '--dry-run').changes[0].translation, translations[0]);
  await write(catalog('en'), { title: 'Changed {name}' });
  const stale = check(1, ...fr, ...checkpoint);
  assert.equal(stale.outcome, 'blocked');
  assert.equal(stale.importPreview.diagnostics[0].code, 'SOURCE_CONFLICT');
  assert.deepEqual(stale.selection, blocked.selection);
  assert.equal(cliRun(1, 'import', ...fr, ...checkpoint, ...profile, '--apply').diagnostics[0].code, 'SOURCE_CONFLICT');
  await write(catalog('en'), { title: source });
  assert.match(run(2, '--apply').error.message, /--expect-plan/);
  assert.match(run(2, '--file', 'exchange/ja.json', '--dry-run').error.message, /without --file/);
  await write(filename, { ...manifest, files: [...manifest.files, { file: './ja.json' }] });
  assert.match(run(2, '--dry-run').error.message, /Duplicate batch workfile/);
  await write(filename, { ...manifest, files: [{ ...manifest.files[0], xliffCheckpoint: 'de.checkpoint.json' }, ...manifest.files.slice(1)] });
  assert.match(run(2, '--dry-run').error.message, /checkpoint/i);
  await write(filename, { ...manifest, files: [{ file: 'fr.xlf', xliffProfile: 'crowdin' }] });
  assert.match(run(2, '--dry-run').error.message, /xliffProfile.*xliffCheckpoint/);
  await write(filename, manifest);
  const preview = () => run(0, '--dry-run', '--diff', '--plan-id');
  const first = preview();
  const combined = check(0, '--batch-manifest', filename);
  assert.equal(combined.importPreview.planId, first.planId);
  assert.deepEqual(combined.importPreview.changes, first.changes);
  assert.equal(combined.importPreview.changeCount, files.length);
  assert.deepEqual(combined.importPreview.writtenFiles, []);
  assert.deepEqual(first.changes.map(change => change.locale).sort(), [...files].sort());
  assert.ok(first.diff.includes(translations[0]));
  assert.deepEqual(first.writtenFiles, []);
  for (const locale of files) assert.equal(await readFile(path.join(root, catalog(locale)), 'utf8'), '{}');

  const checkpointPath = path.join(exchange, 'fr.checkpoint.json');
  await writeFile(checkpointPath, (await readFile(checkpointPath, 'utf8')) + '\n');
  assert.equal(run(1, '--apply', '--expect-plan', first.planId).diagnostics[0].code, 'IMPORT_PLAN_CHANGED');
  const revised = preview();
  await writeFile(path.join(root, filename), JSON.stringify(manifest, null, 2));
  assert.equal(run(1, '--apply', '--expect-plan', revised.planId).diagnostics[0].code, 'IMPORT_PLAN_CHANGED');

  const finalPreview = check(0, '--batch-manifest', filename);
  assert.equal(finalPreview.importPreview.planId, preview().planId);
  const applied = run(0, '--apply', '--expect-plan', finalPreview.importPreview.planId);
  assert.equal(applied.writtenFiles.length, files.length);
  for (const [i, locale] of files.entries()) {
    assert.deepEqual(JSON.parse(await readFile(path.join(root, catalog(locale)), 'utf8')), { title: translations[i] });
  }
  const reviewFile = 'reviews.json';
  await assert.rejects(readFile(path.join(root, reviewFile)), { code: 'ENOENT' });
  const approved = cliRun(0, 'approve', ...fr, ...checkpoint, ...profile, '--reviews', reviewFile, '--apply');
  assert.deepEqual(approved.changes.map(({ locale, id }) => [locale, id]), [['fr', 'title']]);
});
