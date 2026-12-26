import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { request as httpRequest } from 'node:http';
import { startReviewServer } from '../dist/review-server.js';
import { inspectCatalogs } from '../dist/catalog-files.js';
import { compareReviewBaseline, createReviewBaseline } from '../dist/catalog-review.js';
import { analyzeCatalogs } from '../dist/catalog-audit.js';
import { applyReviewApprovals } from '../dist/catalog-approvals.js';
import { createTranslationWorkfile } from '../dist/catalog-workfile.js';
import { createReviewCatalogPreparation } from '../dist/review-catalogs.js';
import { applyBaseCatalogRegistration, planBaseCatalogRegistration } from '../dist/catalog-registration.js';
import { replaceGenerated } from '../dist/replace.js';
import { serializeTranslationPo } from '../dist/catalog-po.js';

import { serializeTranslationXliffExchange } from '../dist/catalog-xliff.js';

const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
const exec = promisify(execFile);

async function connectReview(server) {
  const html = await (await fetch(server.url)).text();
  const token = new URL(server.launchUrl).hash.slice(1);
  const headers = { Authorization: 'Bearer ' + token, Origin: server.url, 'Content-Type': 'application/json' };
  const state = async (parameters = {}) => (await fetch(server.url + '/api/state?' + new URLSearchParams(parameters), { headers })).json();
  const post = (action, data, extra = {}) => fetch(server.url + '/api/' + action,
    { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data) });
  return { server, html, headers, state, post };
}
async function fixture(t, options) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-review-server-'));
  const localesDir = path.join(root, 'locales');
  for (const locale of ['en', 'ko']) await mkdir(path.join(localesDir, locale), { recursive: true });
  await writeFile(path.join(localesDir, 'en/common.json'), JSON.stringify({ title: 'Hello {name}' }));
  await writeFile(path.join(localesDir, 'ko/common.json'), JSON.stringify({}));
  const config = { localesDir, baseLocale: 'en', checkLocales: ['ko'] };
  const configured = typeof options === 'function' ? await options(root, config) : options;
  const sessions = [];
  const open = async (override = {}) => {
    const server = await startReviewServer(config, { ...configured, ...override });
    sessions.push(server);
    return await connectReview(server);
  };
  t.after(async () => {
    await Promise.all(sessions.map(session => session.close()));
    assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('saylo-review-server-'));
    await rm(root, { recursive: true, force: true });
  });
  return { root, localesDir, open, ...await open() };
}
test('managed impact refresh replaces the view without changing write guards or reading during search',async t=>{
  const {reviewImpactSource}=await import('../dist/review-cli.js');
  const {routeReviewImpact,buildMessageProject}=await import('../dist/v2.js');
  const {digest,slotOf}=await import('@0disoft/saylo-core/v2');
  const projectId='a'.repeat(64),messageId=digest('common:title');
  let reads=0,file,report,save,translate,approve;
  const f=await fixture(t,async(root,config)=>{
    file=path.join(root,'impact.json');
    config.messageRegistry=path.join(root,'registry.json');
    config.reviews=path.join(root,'reviews.json');
    const json=(path,value)=>writeFile(path,JSON.stringify(value));
    save=data=>json(file,data);
    translate=title=>json(path.join(root,'locales/ko/common.json'),{title});
    approve=enabled=>json(config.reviews,{format:'saylo-review-approvals/v2',baseLocale:'en',projectId,
      entries:enabled?[{locale:'ko',messageId,sourceHash:digest(['Hello {name}',null]),translationHash:digest(['New {name}',null])}]:[]});
    await json(config.messageRegistry,{format:'saylo-message-registry/v2',projectId,entries:[{key:'common:title',messageId}]});
    await approve(false);
    const cfg=path.join(root,'saylo.config.json');
    await json(cfg,{baseLocale:'en',localesDir:'locales',messageRegistry:'registry.json',reviews:'reviews.json'});
    await translate('Previous {name}');
    const before=await buildMessageProject(cfg);
    const scope=(p,routes)=>({format:'saylo-route-scope-evidence/v2',contract:digest(p.contract),routes});
    report=async route=>{
      const p=await buildMessageProject(cfg);
      return routeReviewImpact(p,scope(p,{[route]:[slotOf(p.refs['common:title'],projectId)]}),before,scope(before,{}));
    };
    await translate('First {name}');
    await save(await report('/first'));
    const source=await reviewImpactSource(file);
    return {loadImpact:signal=>{reads++;return source.loadImpact(signal);}};
  });
  const refresh=()=>f.state({facets:1});
  const first=await refresh();
  assert.equal(first.impactStatus,'matched');
  assert.deepEqual(first.facets.routes,['/first']);
  const second=await report('/second');
  await save(second);
  const search=await f.state({route:'/first',snapshot:first.snapshot});
  assert.equal(search.total,1);
  assert.equal(reads,1);
  const next=await refresh();
  assert.equal(next.revision,first.revision);
  assert.notEqual(next.snapshot,first.snapshot);
  assert.deepEqual(next.facets.routes,['/second']);
  assert.equal((await fetch(f.server.url+'/api/state?snapshot='+first.snapshot,{headers:f.headers})).status,409);
  await writeFile(file,'{"changes":[');
  const failed=await refresh();
  assert.equal(failed.impactStatus,'stale');
  assert.equal(failed.impactIssue,'read');
  assert.deepEqual(failed.facets.routes,['/second']);
  assert.equal((await f.post('preview',draft(first,'Preview {name}'))).status,200);
  assert.equal(reads,3);
  await save({...second,changes:[]});
  assert.equal((await refresh()).impactIssue,'validate');
  assert.equal((await refresh()).impactStatus,'stale');
  await save(second);
  assert.equal((await refresh()).impactStatus,'matched');
  await translate('New {name}');
  assert.equal((await refresh()).impactStatus,'stale');
  assert.equal((await f.post('preview',draft(first,'Preview {name}'))).status,409);
  const cold=await f.open();
  assert.equal((await cold.state()).impactStatus,'unavailable');
  await approve(true);
  const approved=await report('/approved');
  await save(approved);
  assert.equal((await refresh()).impactStatus,'matched');
  assert.equal((await cold.state()).impactStatus,'matched');
  const limited=await startReviewServer({localesDir:f.localesDir,baseLocale:'en',checkLocales:['en'],
    messageRegistry:path.join(f.root,'registry.json'),reviews:path.join(f.root,'reviews.json')},await reviewImpactSource(file));
  try{
    const session=await connectReview(limited);
    assert.equal((await session.state()).impactStatus,'matched');
  }finally{await limited.close();}
  await approve(false);
  assert.equal((await refresh()).impactStatus,'stale');
  await save(await report('/updated'));
  assert.equal((await refresh()).impactStatus,'matched');
  const {changes,evidence}=approved;
  await save({changes,evidence});
  assert.equal((await refresh()).impactStatus,'stale');
  const legacy=await f.open({loadImpact:undefined,...await reviewImpactSource(file)});
  await save(second);
  const fixed=await legacy.state({facets:1});
  assert.equal(fixed.impactStatus,'static');
  assert.deepEqual(fixed.facets.routes,['/approved']);
});

const draft = (state, translation) => ({ revision: state.revision, entry: { ...state.rows[0], translation }, reviewer: 'Reviewer' });

async function resolutionFixture(t, options = {}) {
  return fixture(t, async (root, config) => {
    const input = await inspectCatalogs(config.localesDir);
    const additions = [{ key: 'common:registered', source: 'Registered {name}' }, { key: 'common:keep', source: 'Keep' }];
    await applyBaseCatalogRegistration(planBaseCatalogRegistration(input, config, additions), () => {});
    const baseline = createReviewBaseline(await inspectCatalogs(config.localesDir), 'en');
    const workFile = path.join(root, 'work.json');
    const target = path.join(config.localesDir, 'ko/common.json');
    await writeFile(workFile, JSON.stringify({ format: 'saylo-translation-work/v1', baseLocale: 'en', entries: [
      { locale: 'ko', namespace: 'common', id: 'registered', reason: 'review', source: 'Registered {name}',
        sourceHash: baseline.messages['common:registered'], originalTranslation: '기존 {name}', translation: '새 초안 {name}' },
      { locale: 'ko', namespace: 'common', id: 'keep', reason: 'review', source: 'Keep',
        sourceHash: baseline.messages['common:keep'], originalTranslation: '기존', translation: '유지 초안' },
    ] }));
    await writeFile(path.join(config.localesDir, 'en/common.json'), JSON.stringify({
      title: 'Hello {name}', registered: 'Changed after registration {name}', keep: 'Keep',
    }));
    await writeFile(target, JSON.stringify({ registered: '기존 {name}', keep: '현재' }));
    return { workFile, resolutionsFile: path.join(root, 'resolutions.json'), ...options };
  });
}

function resolveConflict(session, state, id, choice, translation) {
  return session.post('resolve', { revision: state.revision, choice, entry: { locale: 'ko', namespace: 'common', id, translation } });
}

test('local review authenticates API requests, rejects foreign origins/hosts, and bounds bodies', async t => {
  const f = await fixture(t);
  assert.match(f.html, /Translation review/);
  const launch = new URL(f.server.launchUrl);
  assert.equal(launch.origin, f.server.url);
  assert.match(launch.hash, /^#[a-f0-9]{64}$/);
  assert.ok(!f.html.includes(launch.hash.slice(1)));
  assert.equal((await fetch(f.server.url + '/api/save', { method: 'POST',
    headers: { Origin: f.server.url, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(f.server.url + '/api/state')).status, 403);
  const current = await f.state();
  assert.equal((await f.post('save', draft(current, '안녕 {name}'), { Origin: 'https://evil.test' })).status, 403);
  const foreignHost = await new Promise((resolve, reject) => {
    const request = httpRequest(f.server.url + '/api/state', { headers: { Host: 'evil.test' } }, response => {
      response.resume(); response.once('end', () => resolve(response.statusCode));
    }); request.once('error', reject); request.end();
  });
  assert.equal(foreignHost, 403);
  assert.equal((await f.post('preview', draft(current, 'x'.repeat(300000)))).status, 413);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.localesDir, 'ko/common.json'), 'utf8')), {});
});

test('local review batch previews bind the exact plan and editor revision before applying', async t => {
  let second, entry, selectionFile;
  const f = await fixture(t, async (root, config) => {
    const baseline = createReviewBaseline(await inspectCatalogs(config.localesDir), 'en');
    entry = { locale: 'ko', namespace: 'common', id: 'title', reason: 'add', source: 'Hello {name}',
      sourceHash: baseline.messages['common:title'], originalTranslation: null, translation: '안녕 {name}' };
    const first = path.join(root, 'first.json');
    second = path.join(root, 'second.po');
    selectionFile = path.join(root, 'team.json');
    await writeFile(first, JSON.stringify({ format: 'saylo-translation-work/v1', baseLocale: 'en', entries: [entry] }));
    await writeFile(second, serializeTranslationPo({ format: 'saylo-translation-work/v1', baseLocale: 'en', entries: [entry] }));
    await writeFile(selectionFile, JSON.stringify({ format: 'saylo-translation-selection/v1', baseLocale: 'en',
      entries: [{ locale: 'ko', namespace: 'common', id: 'title' }] }));
    return { batchFiles: [first, second], batchSelectionFile: selectionFile };
  });
  const target = path.join(f.localesDir, 'ko/common.json');
  const saveSecond = translation => writeFile(second, serializeTranslationPo({ format: 'saylo-translation-work/v1',
    baseLocale: 'en', entries: [{ ...entry, translation }] }));
  const initial = await f.state();
  assert.equal(initial.batchAvailable, true);
  assert.equal((await f.post('batch-preview', { revision: initial.revision }, { Origin: 'https://other.test' })).status, 403);
  assert.equal((await f.post('batch-preview', { revision: initial.revision }, { Authorization: '' })).status, 403);
  const preview = await (await f.post('batch-preview', { revision: initial.revision })).json();
  assert.match(preview.planId, /^[a-f0-9]{64}$/);
  assert.match(preview.diff, /ko\/common.json/);
  assert.equal(preview.changes.length, 1);
  assert.equal(await readFile(target, 'utf8'), '{}');
  assert.equal((await f.post('batch-apply', { revision: initial.revision })).status, 400);
  assert.equal((await f.post('batch-apply', { revision: initial.revision, planId: '0'.repeat(64) })).status, 409);

  await saveSecond('다른 {name}');
  assert.equal((await f.post('batch-apply', { revision: initial.revision, planId: preview.planId })).status, 409);
  const current = await f.state();
  const blocked = await (await f.post('batch-preview', { revision: current.revision })).json();
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.planId, null);
  assert.equal(blocked.diff, null);
  assert.deepEqual(blocked.diagnostics[0].files.map(file => path.basename(file)), ['first.json', 'second.po']);
  assert.equal(await readFile(target, 'utf8'), '{}');

  await saveSecond(entry.translation);
  await writeFile(target, '{ }');
  const latest = await f.state();
  const renewed = await (await f.post('batch-preview', { revision: latest.revision })).json();
  assert.notEqual(renewed.planId, preview.planId);
  assert.equal((await f.post('batch-apply', { revision: latest.revision, planId: preview.planId })).status, 409);
  const applied = await f.post('batch-apply', { revision: renewed.revision, planId: renewed.planId });
  assert.equal(applied.status, 200);
  assert.deepEqual((await applied.json()).writtenFiles, ['ko/common.json']);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { title: entry.translation });
  await assert.rejects(readFile(path.join(f.root, '.saylo-reviews.json')), { code: 'ENOENT' });
  assert.equal((await f.post('batch-apply', { revision: renewed.revision, planId: renewed.planId })).status, 409);
  const after = await f.state();
  const noOp = await (await f.post('batch-preview', { revision: after.revision })).json();
  assert.equal(noOp.diff, '');
  assert.deepEqual(noOp.changes, []);
  const existing = await f.open({ batchFiles: [], batchSelectionFile: undefined });
  assert.equal(Object.hasOwn(await existing.state(), 'batchAvailable'), false);
  assert.equal((await existing.post('batch-preview', {})).status, 404);
});

test('review manifest reports Crowdin and PO conflicts and requires a separate, current approval after apply', async t => {
  const source = 'Hello {name}', translation = '안녕 {name}';
  let manifest, checkpoint, second, work;
  const f = await fixture(t, async (root, config) => {
    const target = path.join(config.localesDir, 'ko/common.json');
    await writeFile(path.join(config.localesDir, 'en/common.json'), JSON.stringify({ title: source, saved: 'Saved', pending: 'Pending' }));
    await writeFile(target, JSON.stringify({ saved: '저장됨' }));
    const baseline = createReviewBaseline(await inspectCatalogs(config.localesDir), 'en');
    const entry = (id, source, originalTranslation, translation) => ({ locale: 'ko', namespace: 'common', id,
      reason: originalTranslation === null ? 'add' : 'review', source, sourceHash: baseline.messages['common:' + id],
      originalTranslation, translation });
    work = { format: 'saylo-translation-work/v1', baseLocale: 'en', entries: [
      entry('title', source, null, translation), entry('saved', 'Saved', '저장됨', '저장됨'), entry('pending', 'Pending', null, null),
    ] };
    const { source: xml, checkpoint: pair } = serializeTranslationXliffExchange(work, 'ko');
    manifest = path.join(root, 'batch.json');
    checkpoint = path.join(root, 'ko.checkpoint.json');
    second = path.join(root, 'second.po');
    const returned = xml.replace(/(<file id="[^"]+">)/, '$1<notes><note>File context</note></notes>')
      .replace('<segment state="translated">', '<segment state="final">');
    await writeFile(path.join(root, 'ko.xlf'), returned);
    await writeFile(checkpoint, JSON.stringify(pair));
    await writeFile(second, serializeTranslationPo({ ...work, entries: [{ ...work.entries[0], translation: '다른 {name}' }] }));
    await writeFile(manifest, JSON.stringify({ format: 'saylo-translation-batch/v1', files: [
      { file: 'ko.xlf', xliffCheckpoint: 'ko.checkpoint.json', xliffProfile: 'crowdin' }, { file: 'second.po' },
    ] }));
    return { batchManifest: manifest };
  });
  const target = path.join(f.localesDir, 'ko/common.json');
  const ledger = path.join(f.root, '.saylo-reviews.json');
  const approve = revision => f.post('batch-approve', { revision, reviewer: 'Batch reviewer' });
  const preview = async () => (await f.post('batch-preview', { revision: (await f.state()).revision })).json();
  const initial = await f.state();
  assert.equal(initial.batchAvailable, true);
  assert.equal((await approve(initial.revision)).status, 409);
  assert.equal((await f.post('batch-approve', { revision: initial.revision }, { Origin: 'https://other.test' })).status, 403);
  assert.deepEqual((await preview()).diagnostics[0].files.map(file => path.basename(file)), ['ko.xlf', 'second.po']);
  await writeFile(second, serializeTranslationPo({ ...work, entries: [work.entries[0]] }));

  const old = await preview();
  const bytes = await readFile(checkpoint, 'utf8');
  await writeFile(checkpoint, bytes + '\n');
  assert.equal((await f.post('batch-apply', { revision: old.revision, planId: old.planId })).status, 409);
  const fresh = await preview();
  const apply = await f.post('batch-apply', { revision: fresh.revision, planId: fresh.planId });
  assert.equal(apply.status, 200);
  assert.deepEqual((await apply.json()).changes.map(change => change.id), ['title']);
  await assert.rejects(readFile(ledger), { code: 'ENOENT' });
  assert.equal((await approve(fresh.revision)).status, 409);
  const applied = await f.state();
  assert.equal(applied.batchApprovalCount, 1);
  await writeFile(checkpoint, bytes);
  const differentInputs = await f.state();
  assert.equal(differentInputs.batchApprovalCount, undefined);
  assert.equal((await approve(differentInputs.revision)).status, 409);
  await writeFile(checkpoint, bytes + '\n');

  const saved = await readFile(target, 'utf8');
  await writeFile(target, JSON.stringify({ saved: '저장됨', title: '외부 변경 {name}' }));
  const drifted = await approve((await f.state()).revision);
  assert.equal(drifted.status, 200);
  assert.equal((await drifted.json()).blocked, true);
  assert.equal(JSON.parse(await readFile(target, 'utf8')).title, '외부 변경 {name}');
  await assert.rejects(readFile(ledger), { code: 'ENOENT' });

  await writeFile(target, saved);
  const approved = await approve((await f.state()).revision);
  assert.equal(approved.status, 200);
  assert.deepEqual((await approved.json()).changes.map(change => change.id), ['title']);
  assert.deepEqual(JSON.parse(await readFile(ledger, 'utf8')).entries.map(entry => [entry.id, entry.reviewer]), [['title', 'Batch reviewer']]);
  assert.equal(await readFile(target, 'utf8'), saved);
  const done = await f.state();
  assert.equal(done.batchApprovalCount, undefined);
  assert.equal((await approve(done.revision)).status, 409);
});

async function batchCheckpointFixture(t, { crowdin = false } = {}) {
  const identity = { locale: 'ko', namespace: 'common', id: 'title' };
  const f = await fixture(t, async (root, config) => {
    await writeFile(path.join(config.localesDir, 'en/help.json'), '{"label":"Help"}');
    await writeFile(path.join(config.localesDir, 'ko/help.json'), '{}');
    const baseline = createReviewBaseline(await inspectCatalogs(config.localesDir), 'en');
    const work = { format: 'saylo-translation-work/v1', baseLocale: 'en', entries: [
      { ...identity, reason: 'add', source: 'Hello {name}', sourceHash: baseline.messages['common:title'],
        originalTranslation: null, translation: '번역 {name}' },
      { ...identity, namespace: 'help', id: 'label', reason: 'add', source: 'Help', sourceHash: baseline.messages['help:label'],
        originalTranslation: null, translation: '도움말' },
    ] };
    let manifestEntry = { file: 'work.json' };
    if (crowdin) {
      const { source, checkpoint } = serializeTranslationXliffExchange(work, 'ko');
      manifestEntry = { file: 'work.xliff', xliffCheckpoint: 'work.checkpoint.json', xliffProfile: 'crowdin' };
      const returned = source.replaceAll('state="translated"', 'state="final"');
      await writeFile(path.join(root, manifestEntry.file), returned);
      await writeFile(path.join(root, manifestEntry.xliffCheckpoint), JSON.stringify(checkpoint));
    } else {
      await writeFile(path.join(root, manifestEntry.file), JSON.stringify(work));
    }
    await writeFile(path.join(root, 'selection.json'), JSON.stringify({ format: 'saylo-translation-selection/v1', baseLocale: 'en',
      entries: [identity, { ...identity, namespace: 'help', id: 'label' }] }));
    await writeFile(path.join(root, 'batch.json'), JSON.stringify({ format: 'saylo-translation-batch/v1', files: [manifestEntry] }));
    return { batchManifest: path.join(root, 'batch.json'), batchSelectionFile: path.join(root, 'selection.json'),
      batchCheckpointFile: path.join(root, 'approval-checkpoint.json') };
  });
  const preview = async (session, resume = false) => {
    const response = await session.post('batch-preview', { revision: (await session.state()).revision, ...(resume ? { resume } : {}) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const apply = async session => {
    const { revision, planId } = await preview(session);
    return session.post('batch-apply', { revision, planId });
  };
  const approve = async session => session.post('batch-approve', { revision: (await session.state()).revision, reviewer: 'Second operator' });
  const runImport = async (status, ...args) => {
    const result = await exec(process.execPath, [cli, 'import', '--locales-dir', 'locales', '--base-locale', 'en', '--locales', 'ko',
      '--batch-manifest', 'batch.json', '--selection', 'selection.json', '--batch-checkpoint', 'approval-checkpoint.json',
      '--json', ...args], { cwd: f.root, windowsHide: true, timeout: 20000 }).catch(error => error);
    assert.equal(result.code ?? 0, status, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  return { ...f, preview, apply, approve, runImport, checkpoint: path.join(f.root, 'approval-checkpoint.json'),
    ledger: path.join(f.root, '.saylo-reviews.json') };
}

test('a JSON batch checkpoint written by the CLI can be approved by the editor', async t => {
  const f = await batchCheckpointFixture(t);
  const preview = await f.runImport(0, '--dry-run', '--plan-id', '--diff');
  const ui = await f.preview(f);
  assert.equal(preview.planId, ui.planId);
  assert.equal(preview.diff, ui.diff);
  assert.equal(preview.checkpointStatus, 'missing');
  await assert.rejects(readFile(f.checkpoint), { code: 'ENOENT' });
  assert.equal((await f.runImport(1, '--dry-run', '--resume', '--plan-id')).planId, null);
  assert.match((await f.runImport(2, '--apply')).error.message, /--expect-plan/);

  const applied = await f.runImport(0, '--apply', '--expect-plan', preview.planId);
  assert.deepEqual(applied.writtenFiles, ['ko/common.json', 'ko/help.json']);
  assert.equal(applied.checkpointStatus, 'ready');
  const record = await readFile(f.checkpoint, 'utf8');
  assert.equal(JSON.parse(record).planId, preview.planId);
  assert.equal((await f.runImport(1, '--apply', '--expect-plan', preview.planId)).checkpointStatus, 'ready');
  assert.equal(await readFile(f.checkpoint, 'utf8'), record);
  await assert.rejects(readFile(f.ledger), { code: 'ENOENT' });

  assert.equal((await f.state()).batchApprovalCount, 2);
  const approved = await f.approve(f);
  assert.equal(approved.status, 200);
  assert.deepEqual((await approved.json()).changes.map(({ id }) => id), ['title', 'label']);
});

test('the CLI resumes a partial Crowdin batch from the editor with the same plan and guards', async t => {
  const f = await batchCheckpointFixture(t, { crowdin: true });
  let replacements = 0;
  const interrupted = await f.open({ replaceBatchImport(...args) {
    if (++replacements === 2) throw new Error('Interrupted after one catalog');
    return replaceGenerated(...args);
  } });
  const original = await f.preview(interrupted);
  const partial = await interrupted.post('batch-apply', { revision: original.revision, planId: original.planId });
  assert.equal(partial.status, 400);
  assert.deepEqual((await partial.json()).writtenFiles, ['ko/common.json']);
  await interrupted.server.close();
  const firstFile = path.join(f.localesDir, 'ko/common.json');
  const saved = await readFile(firstFile, 'utf8');
  const record = await readFile(f.checkpoint, 'utf8');
  const pendingFile = path.join(f.localesDir, 'ko/help.json');

  const preview = await f.runImport(0, '--resume', '--dry-run', '--plan-id', '--diff');
  const ui = await f.preview(f, true);
  assert.equal(preview.checkpointStatus, 'partially-applied');
  assert.equal(preview.planId, ui.planId);
  assert.equal(preview.diff, ui.diff);
  assert.deepEqual(preview.changes.map(({ id }) => id), ['label']);
  const apply = (status, planId) => f.runImport(status, '--resume', '--apply', '--expect-plan', planId);
  assert.equal((await apply(1, original.planId)).diagnostics[0].code, 'IMPORT_PLAN_CHANGED');
  const staleApply = await f.post('batch-apply', { revision: ui.revision, planId: original.planId, resume: true });
  assert.equal(staleApply.status, 409);
  assert.match((await staleApply.json()).error, /Translation import plan changed/);
  for (const input of ['selection.json', 'work.xliff', 'work.checkpoint.json']) {
    const file = path.join(f.root, input);
    const before = await readFile(file, 'utf8');
    await writeFile(file, before + '\n');
    const blocked = await apply(1, preview.planId);
    assert.equal(blocked.checkpointStatus, 'inputs-changed');
    assert.deepEqual(blocked.writtenFiles, []);
    assert.equal(await readFile(pendingFile, 'utf8'), '{}');
    await writeFile(file, before);
  }

  const externalEdit = '{"title":"External {name}"}';
  await writeFile(firstFile, externalEdit);
  const blockedPreview = await f.runImport(1, '--resume', '--dry-run', '--plan-id');
  assert.equal(blockedPreview.planId, null);
  const blockedApply = await apply(1, preview.planId);
  for (const blocked of [blockedPreview, blockedApply]) {
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.checkpointStatus, 'catalogs-changed');
    assert.equal(blocked.diagnostics[0].code, 'BATCH_CHECKPOINT_UNAVAILABLE');
    assert.deepEqual(blocked.writtenFiles, []);
  }
  assert.equal(await readFile(firstFile, 'utf8'), externalEdit);
  assert.equal(await readFile(pendingFile, 'utf8'), '{}');
  assert.equal(await readFile(f.checkpoint, 'utf8'), record);
  await assert.rejects(readFile(f.ledger), { code: 'ENOENT' });
  const changed = await f.state();
  assert.equal(changed.batchCheckpointStatus, 'catalogs-changed');
  const rejectedResume = await f.post('batch-preview', { revision: changed.revision, resume: true });
  assert.equal(rejectedResume.status, 409);
  assert.match((await rejectedResume.json()).error, /The batch checkpoint cannot be resumed/);
  await writeFile(firstFile, saved);

  const applied = await apply(0, preview.planId);
  assert.deepEqual(applied.writtenFiles, ['ko/help.json']);
  assert.equal(applied.checkpointStatus, 'ready');
  assert.equal(await readFile(firstFile, 'utf8'), saved);
  assert.equal(await readFile(f.checkpoint, 'utf8'), record);
  await assert.rejects(readFile(f.ledger), { code: 'ENOENT' });
  assert.equal((await f.state()).batchApprovalCount, 2);
  const approved = await f.approve(f);
  assert.equal(approved.status, 200);
  assert.deepEqual((await approved.json()).changes.map(({ id }) => id), ['title', 'label']);
});

test('batch checkpoints recover exact applied work after restart and keep approval separate and idempotent', async t => {
  const f = await batchCheckpointFixture(t);
  const pending = await f.preview(f);
  assert.equal((await f.post('batch-apply', { revision: pending.revision, planId: '0'.repeat(64) })).status, 409);
  await assert.rejects(readFile(f.checkpoint), { code: 'ENOENT' });
  const applied = await f.post('batch-apply', { revision: pending.revision, planId: pending.planId });
  assert.equal(applied.status, 200);
  assert.deepEqual((await applied.json()).writtenFiles, ['ko/common.json', 'ko/help.json']);
  const record = await readFile(f.checkpoint, 'utf8');
  assert.match(record, /saylo-review-batch-checkpoint\/v1/);
  assert.doesNotMatch(record, /번역|도움말|Hello|common\.json|work\.json/);
  await assert.rejects(readFile(f.ledger), { code: 'ENOENT' });

  await f.server.close();
  const resumed = await f.open();
  assert.equal((await resumed.state()).batchCheckpointStatus, 'ready');
  assert.equal((await resumed.state()).batchApprovalCount, 2);
  const selection = path.join(f.root, 'selection.json');
  const selected = await readFile(selection, 'utf8');
  await writeFile(selection, selected + '\n');
  assert.equal((await resumed.state()).batchCheckpointStatus, 'inputs-changed');
  assert.equal((await f.approve(resumed)).status, 409);
  await writeFile(selection, selected);
  const sourceFile = path.join(f.localesDir, 'en/help.json');
  const source = await readFile(sourceFile, 'utf8');
  await writeFile(sourceFile, '{"label":"Different source"}');
  assert.equal((await resumed.state()).batchCheckpointStatus, 'catalogs-changed');
  assert.equal((await f.approve(resumed)).status, 409);
  await writeFile(sourceFile, source);
  await assert.rejects(readFile(f.ledger), { code: 'ENOENT' });

  const approved = await f.approve(resumed);
  assert.equal(approved.status, 200);
  assert.deepEqual((await approved.json()).changes.map(entry => entry.id), ['title', 'label']);
  await resumed.server.close();
  const done = await f.open();
  assert.equal((await done.state()).batchCheckpointStatus, 'approved');
  assert.equal((await done.state()).batchApprovalCount, undefined);
  assert.equal((await f.approve(done)).status, 409);
  const { entries } = JSON.parse(await readFile(f.ledger, 'utf8'));
  assert.deepEqual(entries.map(({ id, reviewer }) => [id, reviewer]), [['title', 'Second operator'], ['label', 'Second operator']]);
});

test('an interrupted batch exposes partial changes but leaves approval unavailable until another reviewed apply', async t => {
  const f = await batchCheckpointFixture(t);
  await f.server.close();
  let replacements = 0;
  const interrupted = await f.open({ replaceBatchImport(...args) {
    if (++replacements === 2) throw new Error('Test interruption during the second write');
    return replaceGenerated(...args);
  } });
  const failure = await f.apply(interrupted);
  assert.equal(failure.status, 400);
  assert.deepEqual((await failure.json()).writtenFiles, ['ko/common.json']);
  await interrupted.server.close();
  const resumed = await f.open();
  assert.equal((await resumed.state()).batchCheckpointStatus, 'partially-applied');
  assert.equal((await f.approve(resumed)).status, 409);
  await assert.rejects(readFile(f.ledger), { code: 'ENOENT' });
  assert.equal((await f.apply(resumed)).status, 200);
  assert.equal((await resumed.state()).batchApprovalCount, 1);
  const approved = await f.approve(resumed);
  assert.equal(approved.status, 200);
  assert.deepEqual((await approved.json()).changes.map(entry => entry.id), ['label']);
});

test('a guarded Crowdin batch resume preserves both checkpoints and makes the whole applied batch available for explicit approval', async t => {
  const f = await batchCheckpointFixture(t, { crowdin: true });
  await f.server.close();
  let replacements = 0;
  const interrupted = await f.open({ replaceBatchImport(...args) {
    if (++replacements === 2) throw new Error('Interrupted after one catalog');
    return replaceGenerated(...args);
  } });
  const original = await f.preview(interrupted);
  assert.deepEqual((await (await interrupted.post('batch-apply', { revision: original.revision, planId: original.planId })).json()).writtenFiles,
    ['ko/common.json']);
  const record = await readFile(f.checkpoint, 'utf8');
  await interrupted.server.close();

  const firstFile = path.join(f.localesDir, 'ko/common.json');
  const pendingFile = path.join(f.localesDir, 'ko/help.json');
  const saved = await readFile(firstFile, 'utf8');
  const targets = [];
  let drift = false;
  const resumed = await f.open({ async replaceBatchImport(...args) {
    targets.push(args[1]);
    if (drift) await writeFile(firstFile, '{"title":"External {name}"}');
    return replaceGenerated(...args);
  } });
  const remaining = await f.preview(resumed, true);
  assert.notEqual(remaining.planId, original.planId);
  assert.deepEqual(remaining.changes.map(change => change.id), ['label']);
  assert.match(remaining.diff, /ko\/help.json/);
  assert.doesNotMatch(remaining.diff, /ko\/common.json/);
  assert.equal((await f.approve(resumed)).status, 409);
  const applyRemaining = (preview, planId = preview.planId) => resumed.post('batch-apply', { revision: preview.revision, planId, resume: true });
  assert.equal((await applyRemaining(remaining, original.planId)).status, 409);

  for (const input of ['work.xliff', 'work.checkpoint.json']) {
    const filename = path.join(f.root, input);
    const bytes = await readFile(filename, 'utf8');
    await writeFile(filename, bytes + '\n');
    const changed = await resumed.state();
    assert.equal(changed.batchCheckpointStatus, 'inputs-changed');
    assert.equal((await resumed.post('batch-preview', { revision: changed.revision, resume: true })).status, 409);
    assert.equal((await applyRemaining(remaining)).status, 409);
    await writeFile(filename, bytes);
  }

  const changedRecord = JSON.parse(record);
  const pendingHash = createHash('sha256').update('ko/help.json').digest('hex');
  changedRecord.guards.find(guard => guard.pathHash === pendingHash).after = '0'.repeat(64);
  await writeFile(f.checkpoint, JSON.stringify(changedRecord));
  const blocked = await f.preview(resumed, true);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.planId, null);
  assert.equal(blocked.diagnostics[0].code, 'BATCH_CHECKPOINT_CHANGED');
  await writeFile(f.checkpoint, record);

  drift = true;
  const conflict = await applyRemaining(remaining);
  assert.equal(conflict.status, 400);
  assert.deepEqual((await conflict.json()).writtenFiles, []);
  assert.equal(await readFile(pendingFile, 'utf8'), '{}');
  assert.equal((await resumed.state()).batchCheckpointStatus, 'catalogs-changed');
  await writeFile(firstFile, saved);
  drift = false;
  const applied = await applyRemaining(await f.preview(resumed, true));
  assert.equal(applied.status, 200);
  assert.deepEqual((await applied.json()).writtenFiles, ['ko/help.json']);
  assert.deepEqual(targets, [pendingFile, pendingFile]);
  assert.equal(await readFile(firstFile, 'utf8'), saved);
  assert.equal(await readFile(f.checkpoint, 'utf8'), record);
  await assert.rejects(readFile(f.ledger), { code: 'ENOENT' });
  await resumed.server.close();
  const completed = await f.open();
  assert.equal((await completed.state()).batchApprovalCount, 2);
  assert.deepEqual((await (await f.approve(completed)).json()).changes.map(({ id }) => id), ['title', 'label']);
});

test('a competing checkpointed batch leaves the active root-locked checkpoint in place', async t => {
  const f = await batchCheckpointFixture(t);
  await f.server.close();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const active = await f.open({ async replaceBatchImport(...args) {
    entered.resolve();
    await release.promise;
    return replaceGenerated(...args);
  } });
  const competingSelection = path.join(f.root, 'competing-selection.json');
  await writeFile(competingSelection, (await readFile(path.join(f.root, 'selection.json'), 'utf8')) + '\n');
  const competing = await f.open({ batchSelectionFile: competingSelection });
  const applying = f.apply(active);
  try {
    await Promise.race([entered.promise, applying.then(response => assert.fail(`Active batch ended early with ${response.status}`))]);
    const record = await readFile(f.checkpoint, 'utf8');
    const rejected = await f.apply(competing);
    assert.equal(rejected.status, 400);
    const failure = await rejected.json();
    assert.match(failure.error, /Cannot acquire import lock/);
    assert.deepEqual(failure.writtenFiles, []);
    assert.equal(await readFile(f.checkpoint, 'utf8'), record);
  } finally { release.resolve(); }
  assert.equal((await applying).status, 200);
  assert.equal((await active.state()).batchApprovalCount, 2);
});

test('a checkpoint made before the first write can resume and recreate an exactly planned missing file', async t => {
  const f = await batchCheckpointFixture(t);
  const missing = path.join(f.localesDir, 'ko/help.json');
  await rm(missing);
  await f.server.close();
  const interrupted = await f.open({ replaceBatchImport() { throw new Error('Interrupted before first replacement'); } });
  const failure = await f.apply(interrupted);
  assert.equal(failure.status, 400);
  assert.deepEqual((await failure.json()).writtenFiles, []);
  const record = await readFile(f.checkpoint, 'utf8');
  await interrupted.server.close();
  const resumed = await f.open();
  assert.equal((await resumed.state()).batchCheckpointStatus, 'not-applied');
  await writeFile(missing, '{ invalid json');
  assert.equal((await resumed.state()).batchCheckpointStatus, 'catalogs-changed');
  await rm(missing);
  const { revision, planId } = await f.preview(resumed, true);
  const result = await resumed.post('batch-apply', { revision, planId, resume: true });
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).writtenFiles, ['ko/common.json', 'ko/help.json']);
  assert.deepEqual(JSON.parse(await readFile(missing, 'utf8')), { label: '도움말' });
  assert.equal(await readFile(f.checkpoint, 'utf8'), record);
  assert.equal((await resumed.state()).batchApprovalCount, 2);
});

test('resuming preserves the original key order when a later workfile supplies an edited duplicate', async t => {
  const f = await batchCheckpointFixture(t);
  await f.server.close();
  await writeFile(path.join(f.localesDir, 'en/help.json'), '{"label":"Help","hint":"Hint"}');
  const baseline = createReviewBaseline(await inspectCatalogs(f.localesDir), 'en');
  const workFile = path.join(f.root, 'work.json');
  const work = JSON.parse(await readFile(workFile, 'utf8'));
  const label = work.entries[1];
  const hint = { ...label, id: 'hint', source: 'Hint', sourceHash: baseline.messages['help:hint'], translation: '힌트' };
  await writeFile(workFile, JSON.stringify({ ...work, entries: [work.entries[0], { ...label, translation: null }, hint] }));
  await writeFile(path.join(f.root, 'later.json'), JSON.stringify({ ...work, entries: [label] }));
  await writeFile(path.join(f.root, 'batch.json'), JSON.stringify({ format: 'saylo-translation-batch/v1',
    files: [{ file: 'work.json' }, { file: 'later.json' }] }));

  let writes = 0;
  const options = { batchSelectionFile: undefined };
  const interrupted = await f.open({ ...options, replaceBatchImport(...args) {
    if (++writes === 2) throw new Error('Interrupted before the help catalog');
    return replaceGenerated(...args);
  } });
  const failure = await f.apply(interrupted);
  assert.equal(failure.status, 400);
  assert.deepEqual((await failure.json()).writtenFiles, ['ko/common.json']);
  await interrupted.server.close();
  const resumed = await f.open(options);
  const remaining = await f.preview(resumed, true);
  assert.equal(remaining.blocked, false);
  const applied = await resumed.post('batch-apply', { revision: remaining.revision, planId: remaining.planId, resume: true });
  assert.equal(applied.status, 200);
  assert.equal(await readFile(path.join(f.localesDir, 'ko/help.json'), 'utf8'), '{"label":"도움말","hint":"힌트"}');
  assert.equal((await resumed.state()).batchApprovalCount, 3);
});

test('review preserves authorization, route, body and stale revision error precedence', async t => {
  let reads = 0;
  const f = await fixture(t, { readCatalog(file) { reads++; return readFile(file, 'utf8'); } });
  const { Origin: _origin, ...withoutOrigin } = f.headers;
  const { Authorization: _authorization, ...withoutAuthorization } = f.headers;
  async function rejectRequest(endpoint, headers, status, error, body = '{') {
    const response = await fetch(f.server.url + '/api/' + endpoint, { method: 'POST', headers, body });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  }
  await rejectRequest('unknown', { ...withoutAuthorization, Origin: 'https://elsewhere.test' }, 403, 'Review authorization required.');
  await rejectRequest('unknown', { ...f.headers, Origin: 'https://elsewhere.test' }, 403, 'Invalid review origin.');
  await rejectRequest('unknown', withoutOrigin, 404, 'Unknown review endpoint.');
  await rejectRequest('save', withoutOrigin, 403, 'Review writes require the same origin.');
  await rejectRequest('save', { ...f.headers, 'Content-Type': 'text/plain' }, 415, 'Use application/json.');
  await rejectRequest('save', f.headers, 400, 'Invalid draft request.', '[]');
  assert.equal(reads, 0);
  const current = await f.state();
  await rejectRequest('save', f.headers, 409, 'Catalogs, metadata or approvals changed. Refresh before saving.', '{}');
  await rejectRequest('save', f.headers, 400, 'Invalid translation draft.', JSON.stringify({ revision: current.revision }));
});

test('review counts all search matches and returns the first 200 in catalog order', async t => {
  const f = await fixture(t);
  const ids = Array.from({ length: 201 }, (_, i) => 'key' + String(i).padStart(3, '0'));
  const messages = Object.fromEntries(ids.map(id => [id, 'Common text']));
  await writeFile(path.join(f.localesDir, 'en/common.json'), JSON.stringify(messages));
  const search = async q => (await fetch(f.server.url + '/api/state?' + new URLSearchParams({ q }), { headers: f.headers })).json();
  const first = await search('COMMON TEXT');
  assert.equal(first.total, 201);
  assert.deepEqual(first.rows.map(row => row.id), ids.slice(0, 200));
  assert.ok(first.rows.every(row => row.status === 'untranslated'));
  assert.equal(first.diagnostics.length, 200);
  const last = await search('KEY200');
  assert.equal(last.total, 1);
  assert.deepEqual(last.rows.map(row => row.id), [ids.at(-1)]);
  assert.equal(first.page, 1);
  assert.equal(first.pages, 2);
  const second = await f.state({ q: 'COMMON TEXT', page: '2' });
  assert.equal(second.revision, first.revision);
  assert.equal(second.page, 2);
  assert.deepEqual(second.rows.map(row => row.id), [ids.at(-1)]);
  assert.equal((await f.state({ page: '900' })).page, 2);
});

test('snapshot search uses no catalog reads and fresh writes reject revisions older than disk', async t => {
  let reads = 0;
  const f = await fixture(t, { readCatalog(file) { reads++; return readFile(file, 'utf8'); } });
  const lookup = parameters => fetch(f.server.url + '/api/state?' + new URLSearchParams(parameters), { headers: f.headers });
  assert.equal((await lookup({ snapshot: 'unknown' })).status, 409);
  assert.equal(reads, 0);
  const target = path.join(f.localesDir, 'ko/common.json');
  await writeFile(target, '{"title":"Original {name}"}');
  const old = await f.state();
  const initialReads = reads;
  assert.ok(initialReads > 0);
  const legacyShape = await f.state({ snapshot: old.revision, q: 'ORIGINAL', page: '2' });
  assert.equal(legacyShape.rows[0].originalTranslation, 'Original {name}');
  assert.deepEqual(Object.keys(legacyShape.rows[0]), Object.keys(old.rows[0]));
  assert.equal((await f.state({ snapshot: old.revision, filter: 'conflict' })).total, 0);
  assert.equal(reads, initialReads);

  await writeFile(target, '{"title":"External {name}"}');
  assert.equal((await f.state({ snapshot: old.revision, q: 'EXTERNAL' })).total, 0);
  assert.equal(reads, initialReads);
  assert.equal((await f.post('save', draft(old, 'Overwrite {name}'))).status, 409);
  assert.ok(reads > initialReads);
  assert.equal(JSON.parse(await readFile(target, 'utf8')).title, 'External {name}');

  // Calls without a snapshot still read disk, even when they supply a search filter.
  const fresh = await f.state({ q: 'EXTERNAL' });
  assert.notEqual(fresh.revision, old.revision);
  assert.equal(fresh.rows[0].originalTranslation, 'External {name}');
  const refreshedReads = reads;
  assert.equal((await lookup({ snapshot: old.revision })).status, 409);
  assert.equal(reads, refreshedReads);

  assert.equal((await f.post('preview', draft(fresh, 'Saved {name}'))).status, 200);
  assert.equal((await lookup({ snapshot: fresh.revision })).status, 200);
  assert.equal((await f.post('save', draft(fresh, 'Saved {name}'))).status, 200);
  const writeReads = reads;
  assert.equal((await lookup({ snapshot: fresh.revision })).status, 409);
  assert.equal(reads, writeReads);
  assert.equal((await f.state()).rows[0].originalTranslation, 'Saved {name}');
});

test('review indexes combine language, namespace, queue and substring without changing page order', async t => {
  let reads = 0;
  const f = await fixture(t, async (root, config) => {
    config.checkLocales = ['fr', 'ko'];
    await mkdir(path.join(config.localesDir, 'fr'));
    const many = Object.fromEntries(Array.from({ length: 206 }, (_, index) =>
      [`msg${String(index).padStart(3, '0')}`, `Common text ${index}`]));
    for (const locale of ['en', 'fr', 'ko'])
      await writeFile(path.join(config.localesDir, locale, 'cart.json'), JSON.stringify(many));
    return { readCatalog(file) { reads++; return readFile(file, 'utf8'); } };
  });
  const initial = await f.state();
  assert.equal(Object.hasOwn(initial, 'facets'), false);
  const before = reads;
  const selected = { snapshot: initial.revision, locale: 'ko', namespace: 'cart', filter: 'approval', q: 'COMMON' };
  const first = await f.state({ ...selected, facets: '1' });
  assert.deepEqual(first.facets, { locales: ['fr', 'ko'], namespaces: ['cart', 'common'] });
  assert.equal(first.total, 206);
  assert.equal(first.pages, 2);
  assert.equal(first.rows.length, 200);
  assert.ok(first.rows.every(row => row.locale === 'ko' && row.namespace === 'cart'));
  const last = await f.state({ ...selected, page: '900' });
  assert.equal(last.page, 2);
  assert.deepEqual(last.rows.map(row => row.id), ['msg200', 'msg201', 'msg202', 'msg203', 'msg204', 'msg205']);
  const empty = await f.state({ ...selected, locale: 'ja' });
  assert.equal(empty.total, 0);
  assert.equal(empty.page, 1);
  assert.deepEqual(empty.rows, []);
  assert.equal(reads, before);
});

test('review preparation reuses unchanged pairs and matches complete work and approval calculations', async t => {
  const { localesDir } = await fixture(t);
  const config = { localesDir, baseLocale: 'en', checkLocales: ['ko', 'fr'] };
  const file = (locale, namespace) => path.join(localesDir, locale, namespace + '.json');
  await writeFile(file('en', 'z'), JSON.stringify({ 'z"': 'Plain', 'z\\': 'Escaped', title: 'Other' }));
  await writeFile(file('ko', 'z'), JSON.stringify({ 'z"': '', title: '다른' }));
  await writeFile(file('ko', 'common'), JSON.stringify({ title: '안녕 {name}' }));
  const initial = await inspectCatalogs(localesDir);
  const baseline = createReviewBaseline(initial, config.baseLocale);
  const preparation = createReviewCatalogPreparation();
  const metadata = { format: 'saylo-translation-metadata/v1', messages: { 'common:title': { description: 'old note' } } };
  const ledger = { source: null, approvals: { format: 'saylo-review-approvals/v1', baseLocale: 'en', entries: [] } };
  function derive(input, notes = metadata, checkpoint = baseline) {
    const analyzed = analyzeCatalogs(config, input);
    const index = preparation.index(input, config.baseLocale);
    const report = preparation.report(input, analyzed, ledger, index, checkpoint);
    const expected = applyReviewApprovals(input, compareReviewBaseline(input, analyzed, checkpoint), ledger.approvals);
    assert.deepEqual(report, expected);
    const work = preparation.work(analyzed, index, notes, true);
    const all = applyReviewApprovals(input, analyzed, ledger.approvals);
    if (work) assert.deepEqual(work, createTranslationWorkfile(input, all, { withContext: true, metadata: notes }));
    return { work, report };
  }
  const old = derive(initial);
  const reuse = previous => ({ previousCatalogs: new Map(previous.files.map(file => [file.file, file.catalog])) });
  await writeFile(file('ko', 'common'), JSON.stringify({ title: '새 문구 {name}' }));
  const input = await inspectCatalogs(localesDir, undefined, reuse(initial));
  const changed = derive(input);
  const select = (work, locale, namespace) => work.entries.find(entry => entry.locale === locale && entry.namespace === namespace);
  assert.equal(select(changed.work, 'ko', 'z'), select(old.work, 'ko', 'z'));
  assert.notEqual(select(changed.work, 'ko', 'common'), select(old.work, 'ko', 'common'));
  const issue = report => report.diagnostics.find(issue => issue.namespace === 'z' && issue.code === 'REVIEW_REQUIRED');
  assert.equal(issue(changed.report), issue(old.report));

  const updated = derive(input, { ...metadata, messages: { 'common:title': { description: 'new note' } } });
  assert.equal(select(updated.work, 'ko', 'common').context.metadata.description, 'new note');
  const untracked = derive(input, metadata, { ...baseline, messages: {} });
  assert.equal(untracked.report.diagnostics.find(issue => issue.locale === 'ko' && issue.namespace === 'common').code, 'SOURCE_ADDED');
  await writeFile(file('ko', 'z'), '{"title":');
  assert.equal(derive(await inspectCatalogs(localesDir, undefined, reuse(input))).work, undefined);
});

test('review queues use baseline, approval, work-file and source usage evidence without rewriting the inputs', async t => {
  let checkpoint, keyUsage, work;
  const f = await fixture(t, async (root, config) => {
    checkpoint = config.baseline = path.join(root, 'baseline.json');
    work = path.join(root, 'work.json');
    keyUsage = path.join(root, 'usage.json');
    const bases = { title: 'Old {name}', keep: 'Keep', retired: 'Older' };
    const saved = { title: '이전 {name}', keep: '기록', retired: '이전' };
    await writeFile(path.join(config.localesDir, 'en/common.json'), JSON.stringify(bases));
    await writeFile(path.join(config.localesDir, 'ko/common.json'), JSON.stringify(saved));
    const baseline = createReviewBaseline(await inspectCatalogs(config.localesDir), 'en');
    await writeFile(checkpoint, JSON.stringify(baseline));
    await writeFile(work, JSON.stringify({ format: 'saylo-translation-work/v1', baseLocale: 'en',
      entries: Object.keys(bases).map(id => ({ locale: 'ko', namespace: 'common', id, reason: 'review',
        source: bases[id], sourceHash: baseline.messages['common:' + id], originalTranslation: saved[id],
        translation: id === 'title' ? '새 번역 {name}' : '초안' })) }));
    await writeFile(keyUsage, JSON.stringify({ format: 'saylo-key-usage/v1', baseLocale: 'en', blocked: false,
      usages: [{ key: 'common:title', kind: 'call', file: 'src/main.ts', line: 3, column: 7 }], diagnostics: [] }));
    return { workFile: work, keyUsageFile: keyUsage };
  });
  const originals = await Promise.all([checkpoint, work, keyUsage].map(file => readFile(file, 'utf8')));
  const base = path.join(f.localesDir, 'en/common.json'), target = path.join(f.localesDir, 'ko/common.json');
  await writeFile(base, JSON.stringify({ title: 'New {name}', keep: 'Keep', addition: 'New key' }));
  await writeFile(target, JSON.stringify({ title: '이전 {name}', keep: '현재 번역' }));
  const changed = await f.state({ filter: 'changed' });
  assert.deepEqual(changed.rows.map(row => [row.id, row.sourceChange]), [['addition', 'added'], ['title', 'changed'], ['retired', 'removed']]);
  assert.deepEqual((await f.state({ filter: 'approval' })).rows.map(row => row.id), ['keep', 'title']);
  const conflicts = await f.state({ filter: 'conflict' });
  assert.deepEqual(conflicts.rows.map(row => [row.id, row.conflict.code]),
    [['keep', 'TRANSLATION_CONFLICT'], ['title', 'SOURCE_CONFLICT'], ['retired', 'SOURCE_REMOVED']]);
  const byId = (id, state = conflicts) => state.rows.find(row => row.id === id);
  const title = byId('title'), kept = byId('keep'), retired = byId('retired');
  assert.equal(title.conflict.previous.source, 'Old {name}');
  assert.equal(title.source, 'New {name}');
  assert.equal(title.originalTranslation, '이전 {name}');
  assert.equal(title.workDraft, '새 번역 {name}');
  assert.equal(title.usages[0].location.file, 'src/main.ts');
  assert.equal(retired.editable, false);
  const resolve = (state, row, choice, translation) => f.post('resolve', { revision: state.revision,
    choice, entry: { locale: row.locale, namespace: row.namespace, id: row.id, translation } });
  const invalid = await (await resolve(conflicts, title, 'save', '{name, number}')).json();
  assert.equal(invalid.blocked, true);
  assert.equal((await f.state({ filter: 'conflict' })).total, 3);
  assert.equal((await resolve(conflicts, retired, 'save', 'Retired')).status, 409);
  assert.deepEqual((await f.state({ q: '초안' })).rows.map(row => row.id), ['keep']);
  assert.equal((await resolve(conflicts, kept, 'keep', '')).status, 200);
  const resolved = await f.state({ q: '초안' });
  assert.equal(resolved.total, 0);
  assert.deepEqual((await f.state({ snapshot: resolved.revision, q: '현재 번역' })).rows.map(row => row.id), ['keep']);
  assert.equal((await resolve(conflicts, kept, 'keep', '')).status, 409);
  assert.equal((await resolve(conflicts, retired, 'keep', '')).status, 200);
  const result = await (await resolve(conflicts, title, 'save', title.workDraft)).json();
  assert.equal(result.blocked, false);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { title: '새 번역 {name}', keep: '현재 번역' });
  assert.equal((await f.state({ filter: 'conflict' })).total, 0);
  assert.equal((await resolve(conflicts, title, 'save', title.workDraft)).status, 409);
  await assert.rejects(readFile(path.join(f.root, '.saylo-reviews.json')), { code: 'ENOENT' });
  assert.deepEqual(await Promise.all([checkpoint, work, keyUsage].map(file => readFile(file, 'utf8'))), originals);

  await writeFile(base, JSON.stringify({ title: 'Another change {name}', keep: 'Keep', addition: 'New key' }));
  const reopened = await f.state({ filter: 'conflict' });
  assert.deepEqual(reopened.rows.map(row => row.id), ['title']);
  assert.notEqual(reopened.revision, conflicts.revision);
  await writeFile(work, JSON.stringify({ ...JSON.parse(originals[1]), entries: [] }));
  assert.equal((await f.state({ filter: 'conflict' })).total, 0, 'External work-file replacement invalidates the cached queue');
});

test('review preview never writes, saving validates ICU and approvals remain explicit with audit context', async t => {
  const f = await fixture(t); let state = await f.state();
  assert.equal(state.rows[0].status, 'untranslated');
  assert.equal((await (await f.post('preview', draft(state, '안녕 {name}'))).json()).blocked, false);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.localesDir, 'ko/common.json'), 'utf8')), {});
  assert.equal((await (await f.post('preview', draft(state, '{name, number}'))).json()).blocked, true);
  assert.equal((await (await f.post('approve', draft(state, '안녕 {name}'))).json()).blocked, true);
  const saved = await (await f.post('save', draft(state, '안녕 {name}'))).json();
  assert.equal(saved.blocked, false);
  assert.equal(JSON.parse(await readFile(path.join(f.localesDir, 'ko/common.json'), 'utf8')).title, '안녕 {name}');
  await assert.rejects(readFile(path.join(f.root, '.saylo-reviews.json')), { code: 'ENOENT' });
  state = await f.state();
  const approved = await (await f.post('approve', draft(state, '안녕 {name}'))).json();
  assert.equal(approved.blocked, false);
  const ledger = JSON.parse(await readFile(path.join(f.root, '.saylo-reviews.json'), 'utf8'));
  assert.equal(ledger.entries[0].reviewer, 'Reviewer');
  assert.equal((await f.state()).rows[0].status, 'approved');
});

test('review resumes decisions after restart and reopens conflicts after draft, source or translation changes', async t => {
  const f = await resolutionFixture(t);
  const file = path.join(f.root, 'resolutions.json'), work = path.join(f.root, 'work.json');
  const originalWork = await readFile(work, 'utf8');
  const target = path.join(f.localesDir, 'ko/common.json');
  assert.equal((await f.state({ filter: 'conflict' })).total, 2);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const keep = await resolveConflict(f, await f.state({ filter: 'conflict' }), 'keep', 'keep', '');
  assert.equal(keep.status, 200);
  const saved = await resolveConflict(f, await f.state({ filter: 'conflict' }), 'registered', 'save', '새 초안 {name}');
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).blocked, false);
  const raw = await readFile(file, 'utf8');
  const journal = JSON.parse(raw);
  assert.equal(journal.format, 'saylo-review-resolutions/v1');
  assert.deepEqual(journal.entries.map(entry => [entry.choice, entry.state]), [['keep', 'resolved'], ['save', 'resolved']]);
  assert.ok(journal.entries.every(entry => /^[a-f0-9]{64}$/.test(entry.version)));
  assert.doesNotMatch(raw, /새 초안|유지 초안|Changed after registration/);
  assert.equal(await readFile(work, 'utf8'), originalWork);
  await assert.rejects(readFile(path.join(f.root, '.saylo-reviews.json')), { code: 'ENOENT' });

  await f.server.close();
  const resumed = await f.open();
  const unresolved = () => resumed.state({ filter: 'conflict' });
  assert.equal((await unresolved()).total, 0);
  const messages = JSON.parse(await readFile(target, 'utf8'));
  assert.equal(messages.registered, '새 초안 {name}');
  await writeFile(target, JSON.stringify({ ...messages, keep: '외부 편집' }));
  assert.deepEqual((await unresolved()).rows.map(row => row.id), ['keep']);
  await writeFile(target, JSON.stringify(messages));
  const tweaked = JSON.parse(originalWork);
  tweaked.entries[1].translation = '새로 작성한 초안';
  await writeFile(work, JSON.stringify(tweaked));
  const base = path.join(f.localesDir, 'en/common.json');
  await writeFile(base, JSON.stringify({ title: 'Hello {name}', registered: 'Changed again {name}', keep: 'Keep' }));
  assert.deepEqual((await unresolved()).rows.map(row => row.id), ['keep', 'registered']);
  await assert.rejects(f.open({ resolutionsFile: work }), /separate file/);
  const another = path.join(f.root, 'other-work.json');
  await writeFile(another, originalWork);
  await assert.rejects(f.open({ workFile: another }), /wrong work file/);
});

test('review recovers a pending save from the live catalog when the final record write fails', async t => {
  let writes = 0;
  const f = await resolutionFixture(t, { replaceResolution: async (...args) => {
    if (++writes === 2) throw new Error('Injected final resolution write failure');
    return replaceGenerated(...args);
  } });
  const target = path.join(f.localesDir, 'ko/common.json'), file = path.join(f.root, 'resolutions.json');
  const before = await readFile(target, 'utf8');
  const response = await resolveConflict(f, await f.state({ filter: 'conflict' }), 'registered', 'save', '새 초안 {name}');
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.resolution, 'saved-record-pending');
  assert.deepEqual(result.writtenFiles, ['ko/common.json']);
  const after = await readFile(target, 'utf8');
  assert.equal(JSON.parse(after).registered, '새 초안 {name}');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).entries[0].state, 'pending');
  await f.server.close();
  const resumed = await f.open({ replaceResolution: replaceGenerated });
  const unresolved = () => resumed.state({ filter: 'conflict' });
  assert.deepEqual((await unresolved()).rows.map(row => row.id), ['keep']);
  assert.equal((await resolveConflict(resumed, await unresolved(), 'registered', 'save', '새 초안 {name}')).status, 409);
  assert.equal(await readFile(target, 'utf8'), after);
  await writeFile(target, before);
  assert.deepEqual((await unresolved()).rows.map(row => row.id), ['keep', 'registered'], 'Pending record alone cannot hide an uncommitted translation');
});

test('same-revision competing edits serialize and reject the stale request; shutdown is idempotent', async t => {
  const f = await fixture(t); const state = await f.state();
  const results = await Promise.all(['First {name}', 'Second {name}'].map(text => f.post('save', draft(state, text))));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  await writeFile(path.join(f.localesDir, 'en/common.json'), JSON.stringify({ title: 'Changed {name}' }));
  assert.equal((await f.post('save', draft(state, 'Stale {name}'))).status, 409);
  await f.server.close(); await f.server.close();
  await assert.rejects(fetch(f.server.url));
});

test('disconnecting an active review cancels its scan and lets the next request proceed', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), released = Promise.withResolvers();
  const reads = [];
  t.after(() => released.resolve());
  const f = await fixture(t, {
    async readCatalog(file, signal) {
      reads.push(path.basename(path.dirname(file)));
      if (reads.length === 1) {
        started.resolve(signal);
        const aborted = Promise.withResolvers();
        const abort = () => aborted.resolve();
        signal.addEventListener('abort', abort, { once: true });
        try {
          if (!signal.aborted) await Promise.race([aborted.promise, released.promise]);
          signal.throwIfAborted();
        } finally { signal.removeEventListener('abort', abort); }
      }
      return readFile(file, 'utf8');
    },
  });
  const controller = new AbortController();
  const disconnected = assert.rejects(fetch(f.server.url + '/api/state', { headers: f.headers, signal: controller.signal }),
    { name: 'AbortError' });
  const scanSignal = await started.promise;
  controller.abort();
  await disconnected;
  const state = await f.state();
  assert.equal(scanSignal.aborted, true);
  assert.deepEqual(reads, ['en', 'en', 'ko']);
  assert.equal(state.total, 1);
});

test('incomplete bodies cannot exceed the admitted request budget and disconnects release slots', async t => {
  const f = await fixture(t);
  const held = [];
  t.after(() => { for (const request of held) request.destroy(); });
  await Promise.all(Array.from({ length: 32 }, () => new Promise((resolve, reject) => {
    const request = httpRequest(f.server.url + '/api/preview', {
      method: 'POST', headers: { ...f.headers, 'Content-Length': '100', Expect: '100-continue' },
    });
    held.push(request);
    request.on('error', () => {});
    request.once('error', reject);
    // A completed client write only confirms local buffering. The server's
    // continue response is received after its synchronous admission checks.
    request.once('continue', () => { request.write('{'); resolve(); });
    request.flushHeaders();
  })));
  assert.equal((await fetch(f.server.url + '/api/state', { headers: f.headers })).status, 503);
  const closed = held.map(request => new Promise(resolve => request.once('close', resolve)));
  for (const request of held) request.destroy();
  await Promise.all(closed);
  // Client close can precede the server's abort cleanup on a different OS.
  const signal = AbortSignal.timeout(2000);
  let status;
  do { status = (await fetch(f.server.url + '/api/state', { headers: f.headers, signal })).status; }
  while (status === 503);
  assert.equal(status, 200);
});
