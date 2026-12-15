import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inspectCatalogs } from '../dist/catalog-files.js';
import { createReviewBaseline } from '../dist/catalog-review.js';
import { parseTranslationPo, serializeTranslationPo } from '../dist/catalog-po.js';
import { parseTranslationXliff, parseTranslationXliffExchange, serializeTranslationXliff, serializeTranslationXliffExchange } from '../dist/catalog-xliff.js';
import { startReviewServer } from '../dist/review-server.js';

const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
const exec = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-managed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { baseLocale: 'en', localesDir: 'locales', reviews: 'reviews.json' };
  for (const locale of ['en', 'ko']) await mkdir(path.join(root, 'locales', locale), { recursive: true });
  const absolute = file => path.join(root, file);
  const save = (path, value) => writeFile(absolute(path), JSON.stringify(value));
  const read = async file => JSON.parse(await readFile(absolute(file), 'utf8'));
  const run = async (expected, ...args) => {
    try {
      const result = await exec(process.execPath, [cli, ...args, '--json'], { cwd: root, windowsHide: true, timeout: 20000 });
      assert.equal(expected, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    } catch (error) {
      assert.equal(error.code, expected, (error.stdout ?? '') + (error.stderr ?? '') + error.stack);
      return JSON.parse(error.stdout);
    }
  };
  await save('saylo.config.json', config);
  await save('locales/en/common.json', { kept: 'Saved {name}', pending: 'New {name}' });
  await save('locales/ko/common.json', { kept: '기존 {name}' });
  const { messages } = createReviewBaseline(await inspectCatalogs(absolute('locales')), 'en');
  const work = (id, source, target) => ({ format: 'saylo-translation-work/v1', baseLocale: 'en', entries: [
    { locale: 'ko', namespace: 'common', id, reason: target === null ? 'add' : 'review', source,
      sourceHash: messages['common:' + id], originalTranslation: target, translation: target },
  ] });
  return { root, absolute, save, read, run, work, config };
}

test('managed workfiles bind stable IDs in JSON, PO and both XLIFF profiles through guarded apply and explicit approval', async t => {
  const f = await fixture(t);
  await f.save('legacy.json', f.work('kept', 'Saved {name}', '기존 {name}'));
  assert.equal((await f.run(0, 'approve', '--file', 'legacy.json', '--apply')).changes.length, 1);
  const registry = await f.run(0, 'registry', '--project', 'test-workspace');
  assert.deepEqual(await f.run(0, 'registry', '--project', 'test-workspace'), registry);
  await f.run(0, 'registry', '--project', 'test-workspace', '--out-file', 'ids.json');
  await f.save('saylo.config.json', { ...f.config, messageRegistry: 'ids.json' });

  const wrong = await f.run(2, 'export');
  assert.match(wrong.error.message, /managed approval ledger/);
  const converted = await f.run(0, 'registry', '--convert', 'approvals', '--file', 'reviews.json',
    '--confirm-current-keys', '--out-file', 'managed-reviews.json');
  assert.deepEqual(converted.requiresReview, []);
  assert.equal((await f.read('reviews.json')).format, 'saylo-review-approvals/v1');
  await f.save('saylo.config.json', { ...f.config, messageRegistry: 'ids.json', reviews: 'managed-reviews.json' });

  const snapshot = await f.run(0, 'snapshot');
  assert.equal(snapshot.format, 'saylo-review-baseline/v2');
  assert.equal(snapshot.projectId, registry.projectId);
  const work = await f.run(0, 'export');
  assert.equal(work.format, 'saylo-translation-work/v4');
  assert.deepEqual(work.entries.map(entry => entry.id), ['pending']);
  const pending = serializeTranslationXliffExchange(work, 'ko');
  await writeFile(f.absolute('pending.xlf'), pending.source);
  await f.save('pending.json', pending.checkpoint);
  const pair = ['--file', 'pending.xlf', '--xliff-checkpoint', 'pending.json'];
  const selected = await f.run(0, 'crowdin-check', ...pair, '--preview-import', '--emit-review-selection');
  assert.deepEqual(selected, { format: 'saylo-translation-selection/v2', baseLocale: 'en', projectId: registry.projectId,
    entries: [{ locale: 'ko', messageId: work.entries[0].messageId }] });
  await f.save('routes.json', { format: 'saylo-route-catalog-recommendations/v1', baseLocale: 'en',
    routes: [{ routeId: '/', status: 'ready', diagnostics: [], evidence: [] }] });
  assert.deepEqual(await f.run(0, 'crowdin-check', ...pair, '--preview-import', '--emit-review-selection',
    '--route-report', 'routes.json', '--route', '/'), { ...selected, entries: [] });
  await f.save('selection.json', selected);
  assert.deepEqual(await f.run(0, 'export', '--selection', 'selection.json'), work);
  const checked = await f.run(0, 'crowdin-check', ...pair, '--preview-import');
  const planned = await f.run(0, 'import', ...pair, '--xliff-profile', 'crowdin', '--dry-run', '--plan-id');
  assert.equal(checked.importPreview.planId, planned.planId);
  work.entries[0].translation = '신규 {name}';
  assert.deepEqual(parseTranslationPo(serializeTranslationPo(work), 'en'), work);
  assert.deepEqual(parseTranslationXliff(serializeTranslationXliff(work, 'ko'), 'en'), work);
  const { source, checkpoint } = serializeTranslationXliffExchange(work, 'ko');
  assert.deepEqual(parseTranslationXliffExchange(source, JSON.stringify(checkpoint), 'en'), work);
  await writeFile(f.absolute('work.xlf'), source);
  await f.save('checkpoint.json', checkpoint);
  await f.save('batch.json', { format: 'saylo-translation-batch/v1', files: [{ file: 'work.xlf', xliffCheckpoint: 'checkpoint.json' }] });

  assert.match((await f.run(2, 'import', '--file', 'legacy.json', '--dry-run')).error.message, /persistent identities/);
  await f.save('forged.json', { ...work, entries: [{ ...work.entries[0], messageId: registry.entries.find(row => row.key === 'common:kept').messageId }] });
  assert.match((await f.run(2, 'import', '--file', 'forged.json', '--dry-run')).error.message, /no longer matches/);
  const preview = await f.run(0, 'import', '--batch-manifest', 'batch.json', '--dry-run', '--plan-id');
  assert.equal((await f.read('locales/ko/common.json')).pending, undefined);
  await writeFile(f.absolute('ids.json'), JSON.stringify(registry) + '\n\n');
  assert.equal((await f.run(1, 'import', '--batch-manifest', 'batch.json', '--apply', '--expect-plan', preview.planId)).diagnostics[0].code, 'IMPORT_PLAN_CHANGED');
  const fresh = await f.run(0, 'import', '--batch-manifest', 'batch.json', '--dry-run', '--plan-id');
  await f.run(0, 'import', '--batch-manifest', 'batch.json', '--apply', '--expect-plan', fresh.planId);
  assert.equal((await f.read('locales/ko/common.json')).pending, '신규 {name}');
  assert.equal((await f.read('managed-reviews.json')).entries.length, 1);
  await f.run(0, 'approve', '--file', 'work.xlf', '--xliff-checkpoint', 'checkpoint.json', '--apply');
  assert.equal((await f.read('managed-reviews.json')).entries.length, 2);
});

test('a managed review follows an explicit move and keeps a retired identity out of a recreated key', async t => {
  const f = await fixture(t);
  await f.run(0, 'registry', '--project', 'rename-workspace', '--out-file', 'ids.json');
  const config = { baseLocale: 'en', localesDir: f.absolute('locales'), messageRegistry: f.absolute('ids.json'), reviews: f.absolute('managed.json') };
  const previous = await f.read('ids.json');
  const old = previous.entries.find(row => row.key === 'common:kept').messageId;
  const server = await startReviewServer(config);
  const headers = { Authorization: 'Bearer ' + new URL(server.launchUrl).hash.slice(1), Origin: server.url, 'Content-Type': 'application/json' };
  try {
    const state = await (await fetch(server.url + '/api/state', { headers })).json();
    const entry = state.rows.find(row => row.id === 'kept');
    const result = await fetch(server.url + '/api/approve', { method: 'POST', headers, body: JSON.stringify({
      revision: state.revision, entry: { ...entry, translation: '기존 {name}' }, reviewer: 'Reviewer',
    }) });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).changes.length, 1);
    assert.equal((await f.read('managed.json')).entries[0].messageId, old);
  } finally { await server.close(); }

  await f.save('locales/en/common.json', { renamed: 'Saved {name}', pending: 'New {name}' });
  await f.save('locales/ko/common.json', { renamed: '기존 {name}' });
  assert.match((await f.run(2, 'registry', '--from', 'ids.json')).error.message, /explicit move or retirement/);
  await f.run(0, 'registry', '--from', 'ids.json', '--move', 'common:kept=common:renamed', '--out-file', 'moved.json');
  assert.equal((await f.read('moved.json')).entries.find(row => row.key === 'common:renamed').messageId, old);
  await f.save('saylo.config.json', { ...f.config, messageRegistry: 'moved.json', reviews: 'managed.json' });
  assert.deepEqual((await f.run(0, 'export')).entries.map(entry => entry.id), ['pending']);

  await f.save('locales/en/common.json', { pending: 'New {name}' });
  await f.save('locales/ko/common.json', {});
  await f.run(0, 'registry', '--from', 'moved.json', '--retire', 'common:renamed', '--out-file', 'retired.json');
  await f.save('locales/en/common.json', { pending: 'New {name}', kept: 'Saved {name}' });
  await f.save('locales/ko/common.json', { kept: '기존 {name}' });
  await f.run(0, 'registry', '--from', 'retired.json', '--out-file', 'recreated.json');
  const recreate = await f.read('recreated.json');
  assert.equal(recreate.entries.find(row => row.messageId === old).key, null);
  assert.notEqual(recreate.entries.find(row => row.key === 'common:kept').messageId, old);
  await f.save('saylo.config.json', { ...f.config, messageRegistry: 'recreated.json', reviews: 'managed.json' });
  assert.deepEqual((await f.run(0, 'export')).entries.map(entry => entry.id).sort(), ['kept', 'pending']);
});

test('in-flight v4 XLIFF follows a cross-namespace move through guarded preview, apply and separate approval', async t => {
  const f = await fixture(t);
  await f.run(0, 'registry', '--project', 'exchange', '--out-file', 'ids.json');
  const config = { ...f.config, messageRegistry: 'ids.json' };
  await f.save('saylo.config.json', config);
  const exported = await f.run(0, 'export', '--with-context');
  const original = exported.entries.find(entry => entry.id === 'kept');
  const translation = '이어서 번역 {name}';
  const draft = { ...exported, entries: [{ ...original, translation }] };
  await f.save('work.json', draft);
  const { source, checkpoint } = serializeTranslationXliffExchange(draft, 'ko');
  await writeFile(f.absolute('work.xlf'), source);
  await f.save('checkpoint.json', checkpoint);
  await f.save('batch.json', { format: 'saylo-translation-batch/v1', files: [{ file: 'work.xlf', xliffCheckpoint: 'checkpoint.json' }] });

  await f.save('locales/en/common.json', { pending: 'New {name}' });
  await f.save('locales/ko/common.json', {});
  await f.save('locales/en/checkout.json', { saved: original.source });
  await f.save('locales/ko/checkout.json', { saved: original.originalTranslation });
  await f.run(0, 'registry', '--from', 'ids.json', '--move', 'common:kept=checkout:saved', '--out-file', 'moved.json');
  await f.save('saylo.config.json', { ...config, messageRegistry: 'moved.json' });
  const relocations = [{ messageId: original.messageId, locale: 'ko', from: 'common:kept', to: 'checkout:saved' }];
  const refreshed = await f.run(0, 'refresh', '--file', 'work.json');
  assert.deepEqual(refreshed.relocations, relocations);
  assert.equal(refreshed.workfile.entries.find(entry => entry.messageId === original.messageId).translation, translation);
  const preview = await f.run(0, 'import', '--batch-manifest', 'batch.json', '--dry-run', '--plan-id', '--diff');
  assert.deepEqual(preview.relocations, relocations);
  assert.match(preview.diff, /ko\/checkout\.json/);

  const server = await startReviewServer({ ...config, localesDir: f.absolute('locales'),
    reviews: f.absolute('reviews.json'), messageRegistry: f.absolute('moved.json') },
  { workFile: f.absolute('work.json'), batchManifest: f.absolute('batch.json') });
  t.after(() => server.close());
  const headers = { Authorization: 'Bearer ' + new URL(server.launchUrl).hash.slice(1), Origin: server.url, 'Content-Type': 'application/json' };
  const state = async (query = '') => (await fetch(server.url + '/api/state' + query, { headers })).json();
  const action = async (name, body) => (await fetch(server.url + '/api/' + name,
    { method: 'POST', headers, body: JSON.stringify(body) })).json();
  const row = view => view.rows.find(entry => entry.id === 'saved');
  const before = await state('?q=common%3Akept');
  assert.equal(row(before).movedFrom, 'common:kept');
  assert.equal(row(before).conflict, undefined);
  assert.equal(row(before).workDraft, translation);

  await f.save('locales/en/checkout.json', { saved: 'Changed {name}' });
  const changed = await state('?filter=conflict');
  assert.equal(row(changed).movedFrom, 'common:kept');
  assert.equal(row(changed).conflict.code, 'SOURCE_CONFLICT');
  const blocked = await action('batch-preview', { revision: changed.revision });
  assert.deepEqual(blocked.relocations, relocations);
  assert.equal(blocked.planId, null);
  assert.equal(blocked.diagnostics[0].code, 'SOURCE_CONFLICT');
  await f.save('locales/en/checkout.json', { saved: original.source });
  await f.save('locales/ko/checkout.json', { saved: '다른 초안 {name}' });
  const changedTarget = await f.run(1, 'import', '--batch-manifest', 'batch.json', '--dry-run');
  assert.equal(changedTarget.diagnostics[0].code, 'TRANSLATION_CONFLICT');
  await f.save('locales/ko/checkout.json', { saved: original.originalTranslation });

  const current = await state();
  const ready = await action('batch-preview', { revision: current.revision });
  assert.deepEqual(ready.relocations, relocations);
  assert.ok(ready.planId);
  assert.equal((await action('batch-apply', { revision: current.revision, planId: '0'.repeat(64) })).error.includes('plan'), true);
  const applied = await action('batch-apply', { revision: current.revision, planId: ready.planId });
  assert.deepEqual(applied.relocations, relocations);
  assert.equal((await f.read('locales/ko/checkout.json')).saved, translation);
  await assert.rejects(f.read('reviews.json'), { code: 'ENOENT' });
  const after = await state();
  assert.equal(after.batchApprovalCount, 1);
  const approved = await action('batch-approve', { revision: after.revision, reviewer: 'Reviewer' });
  assert.equal(approved.changes[0].id, 'saved');
  assert.equal((await f.read('reviews.json')).entries[0].messageId, original.messageId);
  assert.equal(await readFile(f.absolute('work.xlf'), 'utf8'), source);
  assert.deepEqual(await f.read('checkpoint.json'), checkpoint);
  assert.deepEqual(await f.read('work.json'), draft);
});
