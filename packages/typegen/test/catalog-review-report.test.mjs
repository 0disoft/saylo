import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectProject } from '../dist/catalog-audit.js';
import { translationHash } from '../dist/catalog-approvals.js';
import { createReviewBaseline } from '../dist/catalog-review.js';
import { readTranslationWorkfile } from '../dist/catalog-workfile.js';
import { readTranslationBatch } from '../dist/catalog-work-batch.js';
import { writeTranslationHandoff } from '../dist/catalog-handoff.js';
import { createCatalogReviewReport } from '../dist/catalog-review-report.js';
import { createCatalogWorkIndex } from '../dist/catalog-work-index.js';
import { planCatalogSync } from '../dist/catalog-sync.js';

const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-review-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { localesDir: 'locales', baseLocale: 'en', checkLocales: ['fr', 'ko'], baseline: 'baseline.json', reviews: 'reviews.json' };
  const write = (name, value) => writeFile(path.join(root, name), JSON.stringify(value));
  const files = ['locales/en/common.json', 'locales/fr/common.json', 'locales/ko/common.json'];
  for (const file of files) await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await write('saylo.config.json', config);
  await write(files[0], { title: 'Before', removed: 'Remove me', same: 'Unchanged' });
  await write(files[1], { title: 'Avant', removed: 'Supprimer', same: 'Même' });
  await write(files[2], { title: '이전', removed: '삭제', same: '그대로' });
  const { inspection } = await inspectProject({ ...config, localesDir: path.join(root, 'locales') });
  const baseline = createReviewBaseline(inspection, 'en');
  await write('baseline.json', baseline);
  const entries = inspection.files.filter(file => file.catalog.locale !== 'en').flatMap(({ catalog }) => {
    return Object.entries(catalog.messages).map(([id, message]) => ({
      locale: catalog.locale, namespace: 'common', id, sourceHash: baseline.messages['common:' + id], translationHash: translationHash(message),
    }));
  });
  await write('reviews.json', { format: 'saylo-review-approvals/v1', baseLocale: 'en', entries });
  const command = (expected, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return args.includes('--json') ? JSON.parse(result.stdout) : result.stdout;
  };
  return { root, config, files, write, baseline, command, run: (expected, ...args) => command(expected, 'review-report', ...args) };
}

test('review handoff freezes a multi-locale XLIFF batch for guarded return and separate approval', async t => {
  const f = await fixture(t);
  const read = name => readFile(path.join(f.root, name), 'utf8');
  const json = async name => JSON.parse(await read(name));
  const [base, fr, ko] = f.files;
  await f.write(base, { title: 'Before', removed: 'Remove me', same: 'Unchanged', welcome: 'Welcome {name}' });
  await f.write('notes.json', { format: 'saylo-translation-metadata/v1', messages: { 'common:welcome': { description: 'A greeting' } } });
  const args = ['--format', 'xliff', '--locales', 'ko,fr', '--handoff-xliff-profile', 'crowdin', '--metadata', 'notes.json', '--json'];
  const original = await Promise.all([...f.files, 'baseline.json', 'reviews.json'].map(read));
  const result = f.run(0, '--handoff', 'outgoing', ...args);
  assert.equal(result.outcome, 'ready');
  assert.equal(result.writtenFiles.at(-1), path.join(f.root, 'outgoing', 'batch.json'));
  const receipt = await json('outgoing/handoff.json');
  assert.equal(receipt.format, 'saylo-translation-handoff/v1');
  assert.equal(receipt.baseLocale, 'en');
  assert.deepEqual(receipt.tasks.map(({ locale, count, xliffProfile }) => [locale, count, xliffProfile]), [
    ['fr', 1, 'crowdin'], ['ko', 1, 'crowdin'],
  ]);
  assert.deepEqual((await readdir(path.join(f.root, 'outgoing'))).sort(), [...receipt.files.map(entry => entry.file), 'handoff.json'].sort());
  for (const { file, sha256 } of receipt.files) assert.equal(createHash('sha256').update(await read('outgoing/' + file)).digest('hex'), sha256);
  const fresh = createReviewBaseline((await inspectProject({ ...f.config, localesDir: path.join(f.root, 'locales') })).inspection, 'en');
  assert.deepEqual(await json('outgoing/baseline.json'), fresh);
  const selection = await json('outgoing/selection.json');
  assert.deepEqual(selection.entries, ['fr', 'ko'].map(locale => ({ locale, namespace: 'common', id: 'welcome' })));
  const { workfiles } = await readTranslationBatch(path.join(f.root, 'outgoing/batch.json'), 'en');
  for (const { work } of workfiles) {
    assert.equal(work.entries[0].sourceHash, fresh.messages['common:welcome']);
    assert.equal(work.entries[0].translation, null);
    assert.equal(work.entries[0].context.metadata.description, 'A greeting');
  }
  assert.deepEqual(await Promise.all([...f.files, 'baseline.json', 'reviews.json'].map(read)), original);
  f.run(0, '--handoff', 'again', ...args);
  for (const file of await readdir(path.join(f.root, 'outgoing'))) assert.equal(await read('again/' + file), await read('outgoing/' + file));

  await cp(path.join(f.root, 'outgoing'), path.join(f.root, 'returned'), { recursive: true });
  for (const [locale, translation] of [['fr', 'Bienvenue {name}'], ['ko', '환영합니다 {name}']]) {
    const file = `returned/work-${locale}.xlf`;
    const edited = (await read(file)).replace('state="initial"', 'state="final"')
      .replace('</source>', `</source><target xml:space="preserve">${translation}</target>`);
    await writeFile(path.join(f.root, file), edited);
  }
  const importArgs = ['import', '--batch-manifest', 'returned/batch.json', '--selection', 'returned/selection.json', '--json'];
  const preview = f.command(0, ...importArgs, '--dry-run', '--plan-id');
  assert.equal(preview.changes.length, 2);
  assert.deepEqual(await Promise.all(f.files.map(read)), original.slice(0, 3));
  f.command(0, ...importArgs, '--apply', '--expect-plan', preview.planId);
  assert.equal((await json(fr)).welcome, 'Bienvenue {name}');
  assert.equal((await json(ko)).welcome, '환영합니다 {name}');
  assert.equal(await read('reviews.json'), original[4]);
  const approval = f.command(0, 'approve', '--file', 'returned/work-fr.xlf', '--xliff-checkpoint', 'returned/work-fr.checkpoint.json',
    '--xliff-profile', 'crowdin', '--apply', '--json');
  assert.deepEqual(approval.changes.map(change => [change.locale, change.id]), [['fr', 'welcome']]);
});

test('handoff exports existing JSON and PO contracts with managed identities', async t => {
  const f = await fixture(t);
  await f.write(f.files[0], { title: 'Before', removed: 'Remove me', same: 'Unchanged', added: 'New' });
  f.command(0, 'registry', '--project', 'handoff-test', '--out-file', 'registry.json', '--json');
  await f.write('saylo.config.json', { ...f.config, messageRegistry: 'registry.json', baseline: 'managed.json', reviews: undefined });
  f.command(0, 'snapshot', '--out-file', 'managed.json', '--json');
  const json = async name => JSON.parse(await readFile(path.join(f.root, name), 'utf8'));
  const registry = await json('registry.json');
  const { messageId } = registry.entries.find(entry => entry.key === 'common:added');
  for (const format of ['json', 'po']) {
    const result = f.run(0, '--handoff', format, '--format', format, '--locales', 'fr', '--json');
    assert.equal(result.outcome, 'ready');
    assert.deepEqual(await json(format + '/batch.json'), {
      format: 'saylo-translation-batch/v1', files: [{ file: 'work-fr.' + format }],
    });
    assert.deepEqual(await json(format + '/baseline.json'), await json('managed.json'));
    assert.deepEqual(await json(format + '/selection.json'), { format: 'saylo-translation-selection/v2',
      baseLocale: 'en', projectId: registry.projectId, entries: [{ locale: 'fr', messageId }] });
    const { workfiles: [{ work }] } = await readTranslationBatch(path.join(f.root, format, 'batch.json'), 'en');
    assert.equal(work.format, 'saylo-translation-work/v4');
    assert.equal(work.entries[0].messageId, messageId);
    const report = f.command(0, 'import', '--batch-manifest', format + '/batch.json', '--selection', format + '/selection.json',
      '--dry-run', '--json');
    assert.deepEqual(report.changes, []);
  }
});

test('handoff reports empty and blocked reviews and reserves a new directory only for work', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.run(0, '--handoff', 'empty', '--json'), {
    format: 'saylo-translation-handoff-result/v1', outcome: 'no-work', writtenFiles: [],
  });
  await assert.rejects(readdir(path.join(f.root, 'empty')), { code: 'ENOENT' });
  assert.match(f.run(2, '--handoff', 'invalid', '--select-work', '--json').error.message, /--handoff/);
  assert.match(f.run(2, '--handoff', 'invalid', '--handoff-xliff-profile', 'crowdin', '--json').error.message, /--format xliff/);
  await f.write(f.files[0], { title: 'Before', removed: 'Remove me', same: 'Unchanged', added: 'New' });
  assert.match(f.run(2, '--handoff', 'locales/out', '--json').error.message, /outside the locales directory/);
  await mkdir(path.join(f.root, 'existing'));
  await f.write('existing/untouched.json', { value: 1 });
  assert.match(f.run(2, '--handoff', 'existing', '--json').error.message, /already exists/);
  assert.deepEqual(await readdir(path.join(f.root, 'existing')), ['untouched.json']);
  await writeFile(path.join(f.root, f.files[1]), '{');
  const blocked = f.run(1, '--handoff', 'blocked', '--json');
  assert.equal(blocked.format, 'saylo-review-report/v1');
  assert.equal(blocked.blocked, true);
  await assert.rejects(readdir(path.join(f.root, 'blocked')), { code: 'ENOENT' });
});

test('handoff never exposes a batch manifest after a partial publish', async t => {
  const f = await fixture(t);
  await f.write(f.files[0], { title: 'Before', removed: 'Remove me', same: 'Unchanged', added: 'New' });
  const localesDir = path.join(f.root, 'locales');
  const { inspection, report } = await inspectProject({ ...f.config, localesDir });
  const index = createCatalogWorkIndex(inspection.files, 'en');
  const plan = planCatalogSync(inspection, report, index);
  const review = createCatalogReviewReport(inspection, report, f.baseline, { syncPlan: plan }, index);
  const directory = path.join(f.root, 'handoff');
  const failure = new Error('Receipt filesystem write failed');
  const { link } = await import('node:fs/promises');
  await assert.rejects(writeTranslationHandoff(directory, review, plan, index, {
    format: 'json', baseline: createReviewBaseline(inspection, 'en', index), work: {},
    output: { localesDir, async publish(temp, target) {
      if (path.basename(target) === 'handoff.json') throw failure;
      await link(temp, target);
    } },
  }), error => {
    assert.equal(error.cause, failure);
    assert.deepEqual(error.writtenFiles.map(file => path.basename(file)), ['baseline.json', 'selection.json', 'work-fr.json', 'work-ko.json']);
    return true;
  });
  assert.deepEqual((await readdir(directory)).sort(), ['baseline.json', 'selection.json', 'work-fr.json', 'work-ko.json']);
});

test('review report joins baseline deltas, locale tasks, approval drift, conflicts and Vite usage without writes', async t => {
  const f = await fixture(t);
  const [base, fr, ko] = f.files;
  await f.write('work.json', { format: 'saylo-translation-work/v1', baseLocale: 'en', entries: [{
    locale: 'fr', namespace: 'common', id: 'title', reason: 'review', source: 'Before',
    sourceHash: f.baseline.messages['common:title'], originalTranslation: 'Avant', translation: 'Brouillon',
  }] });
  await f.write(base, { title: 'After', added: 'New', same: 'Unchanged' });
  await f.write(fr, { title: 'Avant', removed: 'Supprimer', same: 'Modifié' });
  const location = { file: 'src/App.ts', line: 12, column: 7 };
  await f.write('usage.json', { format: 'saylo-key-usage/v1', baseLocale: 'en', blocked: true,
    usages: [{ key: 'common:title', kind: 'call', ...location }],
    diagnostics: [{ key: 'common:removed', code: 'UNKNOWN_KEY', message: 'Removed key is referenced', blocking: true, location }],
  });
  const names = [...f.files, 'baseline.json', 'reviews.json', 'usage.json', 'work.json'];
  const read = () => Promise.all(names.map(name => readFile(path.join(f.root, name), 'utf8')));
  const original = await read();
  const args = ['--file', 'work.json', '--key-usage', 'usage.json'];
  const report = f.run(1, ...args, '--json');
  assert.equal(report.format, 'saylo-review-report/v1');
  assert.deepEqual(report.summary, { added: 1, changed: 1, removed: 1, unchanged: 1, untracked: 0, unavailable: 0, conflicts: 1 });
  const byKey = new Map(report.changes.map(change => [change.key, change]));
  const title = byKey.get('common:title');
  assert.equal(title.previousSourceHash, f.baseline.messages['common:title']);
  assert.notEqual(title.sourceHash, title.previousSourceHash);
  assert.equal(title.source, 'After');
  assert.deepEqual(title.locales.map(target => [target.locale, target.approval]), [['fr', 'stale-source'], ['ko', 'stale-source']]);
  assert.equal(title.locales[0].conflicts[0].code, 'SOURCE_CONFLICT');
  assert.deepEqual(title.usages, [{ key: 'common:title', kind: 'call', location }]);
  assert.equal(byKey.get('common:same').locales[0].approval, 'stale-translation');
  assert.equal(byKey.get('common:added').locales[0].tasks[0].action, 'add');
  assert.equal(byKey.get('common:removed').locales[0].approval, 'obsolete');
  assert.equal(report.keyUsage.status, 'partial');
  assert.equal(report.keyUsage.diagnostics[0].key, 'common:removed');
  assert.match(f.run(1, ...args), /call src\/App\.ts:12:7/);
  assert.deepEqual(await read(), original);
});

test('review report requires matching evidence and treats unreadable base namespaces as unavailable', async t => {
  const f = await fixture(t);
  const clean = f.run(0, '--json');
  assert.deepEqual(clean.changes, []);
  assert.equal(clean.keyUsage.status, 'not-provided');
  await f.write('usage.json', { format: 'saylo-key-usage/v1', baseLocale: 'fr', blocked: false, usages: [], diagnostics: [] });
  assert.match(f.run(2, '--key-usage', 'usage.json', '--json').error.message, /project base locale/);
  await writeFile(path.join(f.root, f.files[0]), '{invalid');
  const report = f.run(1, '--json');
  assert.equal(report.summary.unavailable, 3);
  assert.equal(report.summary.removed, 0);
  assert.ok(report.diagnostics.some(issue => issue.locale === 'en'));
});

test('a malformed approval ID cannot approve a valid replacement-character key', async t => {
  const f = await fixture(t);
  const file = path.join(f.root, 'reviews.json');
  const ledger = JSON.parse(await readFile(file, 'utf8'));
  const entry = ledger.entries.find(e => e.locale === 'fr' && e.id === 'same');
  const id = 'caf\uFFFD';
  await f.write(f.files[0], { [id]: 'Unchanged' });
  await f.write(f.files[1], { [id]: 'Même' });
  await f.write(f.files[2], { [id]: '그대로' });
  await f.write('team.json', { format: 'saylo-translation-selection/v1', baseLocale: 'en',
    entries: [{ locale: 'fr', namespace: 'common', id }] });
  const args = ['--selection', 'team.json', '--require-approved', '--json'];
  const valid = JSON.stringify({ ...ledger, entries: [{ ...entry, id }] });
  await writeFile(file, valid);
  assert.equal(f.run(0, ...args).approvalGate.entries[0].status, 'approved');
  const malformed = Buffer.from(valid.replace(id, 'cafX'));
  malformed[malformed.indexOf('cafX') + 3] = 0xe9;
  assert.equal(malformed.toString('utf8'), valid);
  await writeFile(file, malformed);
  assert.match(f.run(2, ...args).error.message, /Unable to read review approvals/);
});

test('malformed selection bytes cannot redirect approval checks or checkpoint imports', async t => {
  const f = await fixture(t);
  const { prepareTranslationImportInputs } = await import('../dist/catalog-import-inputs.js');
  const selectionFile = path.join(f.root, 'team.json');
  const bytes = Buffer.from(JSON.stringify({ format: 'saylo-translation-selection/v1', baseLocale: 'en',
    entries: [{ locale: 'fr', namespace: 'common', id: 'cafX' }] }));
  bytes[bytes.indexOf('cafX') + 3] = 0xe9;
  await writeFile(selectionFile, bytes);
  const result = f.run(2, '--selection', 'team.json', '--require-approved', '--json');
  assert.match(result.error.message, /utf-8/i);
  await assert.rejects(prepareTranslationImportInputs({ mode: 'checkpoint', baseLocale: 'en',
    files: [], selectionFile }), /utf-8/i);
});

test('the scoped approval gate checks every selection entry against the current catalogs and ledger', async t => {
  const f = await fixture(t);
  const [base, fr, ko] = f.files;
  const ledger = path.join(f.root, 'reviews.json');
  const approvals = JSON.parse(await readFile(ledger, 'utf8'));
  await f.write('reviews.json', { ...approvals, entries: approvals.entries.filter(entry => !(entry.locale === 'fr' && entry.id === 'same')) });
  await f.write(base, { title: 'After', same: 'Unchanged', added: 'New' });
  await f.write('locales/en/extra.json', { details: 'Details' });
  await f.write(fr, { title: 'Avant', same: 'Même' });
  await f.write(ko, { title: '이전', same: '수정' });
  const assign = entries => f.write('team.json', { format: 'saylo-translation-selection/v1', baseLocale: 'en',
    entries: entries.map(([locale, id, namespace = 'common']) => ({ locale, namespace, id })) });
  await assign([['fr', 'title'], ['fr', 'added'], ['fr', 'same'], ['ko', 'same'], ['fr', 'removed'],
    ['fr', 'details', 'extra'], ['de', 'title']]);
  const args = ['--selection', 'team.json', '--require-approved'];
  const readInputs = () => Promise.all([...f.files, 'reviews.json', 'baseline.json', 'team.json'].map(file =>
    readFile(path.join(f.root, file), 'utf8')));
  const before = await readInputs();
  const failed = f.run(1, ...args, '--json');
  assert.equal(failed.format, 'saylo-review-report/v1');
  assert.equal(failed.blocked, true);
  assert.equal(failed.approvalGate.passed, false);
  assert.deepEqual(failed.approvalGate.entries.map(entry => [entry.locale, entry.id, entry.status, entry.reason]), [
    ['fr', 'title', 'stale-source', undefined], ['fr', 'added', 'missing-translation', 'MISSING_MESSAGE'],
    ['fr', 'same', 'unapproved', undefined], ['ko', 'same', 'stale-translation', undefined], ['fr', 'removed', 'removed', undefined],
    ['fr', 'details', 'missing-translation', 'MISSING_NAMESPACE'], ['de', 'title', 'outside-target', undefined],
  ]);
  assert.match(f.run(1, ...args), /approval fr common:title stale-source/);
  const ordinary = f.run(0, '--json');
  assert.equal(Object.hasOwn(ordinary, 'approvalGate'), false);
  assert.deepEqual(await readInputs(), before);

  await f.write(ko, { title: '이전', same: '그대로' });
  await assign([['ko', 'same']]);
  const passed = f.run(0, ...args, '--json');
  assert.deepEqual(passed.approvalGate, { passed: true, entries: [
    { locale: 'ko', namespace: 'common', id: 'same', status: 'approved' },
  ] });
  assert.ok(!passed.changes.some(change => change.key === 'common:same' && change.locales.some(entry => entry.locale === 'ko')));

  await writeFile(path.join(f.root, ko), '{');
  assert.equal(f.run(1, ...args, '--json').approvalGate.entries[0].status, 'unavailable');
});

test('the approval gate requires its explicit selection and a configured ledger', async t => {
  const f = await fixture(t);
  assert.match(f.run(2, '--require-approved', '--json').error.message, /--selection/);
  assert.match(f.run(2, '--selection', 'team.json', '--json').error.message, /--require-approved/);
  assert.match(f.run(2, '--selection', 'team.json', '--require-approved', '--select-work', '--json').error.message, /--select-work/);
  await f.write('saylo.config.json', { localesDir: 'locales', baseLocale: 'en', baseline: 'baseline.json' });
  await f.write('team.json', { format: 'saylo-translation-selection/v1', baseLocale: 'en', entries: [] });
  const args = ['--selection', 'team.json', '--require-approved', '--json'];
  assert.match(f.run(2, ...args).error.message, /--reviews/);
  assert.deepEqual(f.run(0, ...args, '--reviews', 'reviews.json').approvalGate, { passed: true, entries: [] });
});

test('review selections keep JSON, PO and XLIFF work scoped through refresh and import', async t => {
  const f = await fixture(t);
  const [base, fr, ko] = f.files;
  const read = async name => JSON.parse(await readFile(path.join(f.root, name), 'utf8'));
  const keys = work => work.entries.map(({ locale, namespace, id }) => [locale, namespace, id]);
  const select = ['--selection', 'team.json'];
  const assigned = [['fr', 'common', 'added']];
  await f.write(base, { title: 'Updated', removed: 'Remove me', same: 'Unchanged', added: 'New' });
  const report = f.run(0, '--locales', 'fr', '--select-work', '--out-file', 'team.json', '--json');
  assert.equal(report.writtenFiles.length, 1);
  const team = await read('team.json');
  assert.equal(team.format, 'saylo-translation-selection/v1');
  assert.equal(team.baseLocale, 'en');
  assert.deepEqual(keys(team), [...assigned, ['fr', 'common', 'title']]);
  await f.write('team.json', { ...team, entries: team.entries.filter(entry => entry.id === 'added') });
  await f.write('metadata.json', { format: 'saylo-translation-metadata/v1', messages: { 'common:added': { description: 'Team task' } } });

  for (const [format, file] of [['json', 'work.json'], ['po', 'work.po'], ['xliff', 'work.xlf']]) {
    f.command(0, 'export', ...select, '--format', format, '--locales', 'fr', '--metadata', 'metadata.json', '--out-file', file, '--json');
    const work = await readTranslationWorkfile(path.join(f.root, file), 'en');
    assert.equal(work.format, 'saylo-translation-work/v3');
    assert.deepEqual(keys(work), assigned);
    f.command(0, 'import', ...select, '--file', file, '--dry-run', '--json');
  }
  const draft = await read('work.json');
  draft.entries[0].translation = 'Nouveau';
  await f.write('work.json', draft);
  await f.write(base, { title: 'Updated', removed: 'Remove me', same: 'Unchanged', added: 'New', unrelated: 'Another task' });
  const refresh = f.command(0, 'refresh', ...select, '--file', 'work.json', '--json');
  assert.deepEqual(keys(refresh.workfile), assigned);
  assert.equal(refresh.workfile.entries[0].translation, 'Nouveau');
  assert.equal(refresh.workfile.entries[0].context.metadata.description, 'Team task');
  const global = f.command(0, 'refresh', '--file', 'work.json', '--json');
  assert.ok(global.workfile.entries.some(entry => entry.id === 'unrelated'));

  const unrelated = global.workfile.entries.find(entry => entry.locale === 'ko' && entry.id === 'unrelated');
  await f.write('injected.json', { ...refresh.workfile, entries: [...refresh.workfile.entries, unrelated] });
  const refused = f.command(1, 'refresh', ...select, '--file', 'injected.json', '--out-file', 'refused.json', '--json');
  assert.equal(refused.workfile, null);
  assert.deepEqual(refused.conflicts.map(entry => entry.code), ['OUTSIDE_SELECTION']);
  await assert.rejects(read('refused.json'), { code: 'ENOENT' });
  const importRejected = f.command(1, 'import', ...select, '--file', 'injected.json', '--apply', '--json');
  assert.equal(importRejected.diagnostics[0].code, 'OUTSIDE_SELECTION');
  assert.deepEqual(importRejected.writtenFiles, []);
  assert.equal((await read(fr)).added, undefined);
  await f.write('team-draft.json', refresh.workfile);
  const imported = f.command(0, 'import', ...select, '--file', 'team-draft.json', '--apply', '--json');
  assert.equal(imported.writtenFiles.length, 1);
  assert.equal((await read(fr)).added, 'Nouveau');
  assert.equal((await read(fr)).unrelated, undefined);
  assert.equal((await read(ko)).added, undefined);

  await f.write('team.json', { ...team, entries: [team.entries[0], team.entries[0]] });
  assert.match(f.command(2, 'export', ...select, '--json').error.message, /Duplicate translation selection/);
  await f.write('team.json', { ...team, entries: [] });
  assert.deepEqual(f.command(0, 'export', ...select, '--json').entries, []);
});

test('route review filters exact changed keys and blocks unresolved routes', async t => {
  const f = await fixture(t);
  await f.write(f.files[0], { title: 'Changed', added: 'New', same: 'Unchanged', removed: 'Remove me' });
  const evidence = [{ namespace: 'common', usages: [{ key: 'common:added' }] }];
  await f.write('routes.json', { format: 'saylo-route-catalog-recommendations/v1', baseLocale: 'en',
    routes: ['a','b','c'].map(routeId => ({ routeId, evidence, diagnostics: [], status: routeId === 'c' ? 'needs-review' : 'ready' })) });
  const args = ['--locales','fr','--select-work','--route-report','routes.json','--route','a','--json'];
  assert.deepEqual(f.run(0,...args,'--route','b').entries, [{ locale: 'fr', namespace: 'common', id: 'added' }]);
  assert.match(f.run(2,...args,'--route','c').error.message, /unresolved route/);
});
