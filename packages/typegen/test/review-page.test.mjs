import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { reviewPage } from '../dist/review-page.js';
import { startReviewServer } from '../dist/review-server.js';
import { scheduler } from '../../../scripts/test/helpers/scheduler.mjs';

const row = (id = 'title') => ({ locale: 'ko', namespace: 'demo', id, source: id,
  originalTranslation: 'Saved ' + id, context: {}, status: 'review' });
const state = (revision = 'original', rows = [row(), row('other')]) => ({ revision, rows, total: rows.length, diagnostics: [] });
const response = value => ({ ok: true, json: async () => value });
const settle = () => new Promise(resolve => setImmediate(resolve));
async function wait(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Review page did not settle');
}
const fixtureLaunchUrl = 'http://localhost/#' + 'a'.repeat(64);
function mount(t, html, fetch, clock, url = fixtureLaunchUrl) {
  const dom = new JSDOM(html, { url, runScripts: 'dangerously', beforeParse(window) {
    window.fetch = fetch;
    // The HTTP bridge uses Node fetch, which requires a Node AbortSignal.
    window.AbortController = AbortController;
    window.confirm = () => false;
    // Trigger the real search debounce deterministically without wall-clock sleeps.
    window.setTimeout = (callback, delay) => clock ? clock.schedule(delay, callback)
      : delay === 200 ? (queueMicrotask(callback), 0) : setTimeout(callback, delay);
    if (clock) window.clearTimeout = cancel => cancel?.();
  } });
  t.after(() => dom.window.close());
  const { window } = dom;
  const element = id => window.document.getElementById(id);
  const input = (id, value) => { element(id).value = value; element(id).dispatchEvent(new window.Event('input', { bubbles: true })); };
  const protectedDraft = () => {
    const event = new window.Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { window, element, input, protectedDraft };
}

test('review opens the first message, groups notices and keeps translation constraints visible as text',async t=>{
  const entry={...row(),status:'REVIEW_REQUIRED',context:{arguments:{name:['string']},richTextTags:['strong'],
    metadata:{description:'<img src=x> Title',maxLength:80,glossary:{home:'Home screen'}}}};
  const issue={code:'REVIEW_REQUIRED',message:'Approval required'};
  const f=mount(t,reviewPage('fixture-nonce'),async()=>response({...state('initial',[entry,row('other')]),
    baseLocale:'en',diagnostics:[issue,issue,{code:'WARNING',message:'Check placeholders'}]}));
  await wait(()=>f.element('list').children.length===2);
  assert.equal(f.element('notices').textContent,'WARNING — Check placeholders\n2 saved translations need approval.');
  assert.equal(f.element('source').lang,'en');
  assert.equal(f.element('draft').lang,'ko');
  assert.equal(f.element('list').firstChild.getAttribute('aria-current'),'true');
  assert.equal(f.element('base-language').textContent,'English');
  assert.equal(f.element('language').textContent,'Korean');
  assert.equal(f.element('context').childElementCount,0);
  for(const detail of ['<img src=x> Title','80','{name}','<strong>','home — Home screen'])
    assert.ok(f.element('context').textContent.includes(detail));
  assert.equal(f.element('original').textContent,'Saved title');
  f.input('draft','New');
  assert.equal(f.element('length').textContent,'3 characters');
  assert.equal(f.element('approve').disabled,true);
  assert.match(f.element('condition').textContent,/Save this draft/);
});

test('typing in a full review page leaves queue selection attributes untouched',async t=>{
  const rows=Array.from({length:200},(_,i)=>row('title'+i));
  const f=mount(t,reviewPage('fixture-nonce'),async()=>response(state('initial',rows)));
  const list=f.element('list');
  await wait(()=>list.children.length===rows.length);
  list.lastChild.click();
  const observer=new f.window.MutationObserver(()=>{});
  observer.observe(list,{attributes:true,subtree:true,attributeFilter:['aria-current']});
  for(const text of ['N','Ne','New'])f.input('draft',text);
  assert.equal(observer.takeRecords().length,0);
  observer.disconnect();
  assert.deepEqual([...list.querySelectorAll('[aria-current=true]')],[list.lastChild]);
  assert.equal(f.element('length').textContent,'3 characters');
  assert.equal(f.protectedDraft(),true);
});

test('editing invalidates the validation report and the bound page preview',async t=>{
  const f=mount(t,reviewPage('fixture-nonce',new URL('http://localhost:5173/')),
    async (_,options)=>response(options.method==='GET'?state():{blocked:false}));
  await wait(()=>f.element('list').children.length===2);
  const messages=[];
  f.element('preview-page').contentWindow.postMessage=message=>messages.push(message.type);
  f.element('validate').click();
  await wait(()=>f.element('feedback').textContent.includes('Draft validated'));
  assert.deepEqual(messages,['saylo:preview']);
  f.input('draft','Changed {');
  assert.equal(f.element('feedback').textContent,'');
  assert.equal(f.element('result').textContent,'');
  assert.deepEqual(messages,['saylo:preview','saylo:reset']);
  assert.equal(f.protectedDraft(),true);
});

test('the review shell opened without a launch fragment does not request catalogs', async t => {
  const f = mount(t, reviewPage('fixture-nonce'), () => assert.fail('Unexpected review request'), undefined, 'http://localhost/');
  await settle();
  assert.match(f.element('status').textContent, /Open the full review link/);
  assert.equal(f.element('reload').disabled, true);
  assert.equal(f.element('list').children.length, 0);
});

test('the batch panel previews and confirms a checkpoint resume explicitly', async t => {
  const calls = [];
  let completed = false;
  const f = mount(t, reviewPage('fixture-nonce'), async (url, options) => {
    if (options.method === 'GET') return response({ ...state(completed ? 'after' : 'interrupted'), batchAvailable: true,
      batchCheckpointStatus: completed ? 'ready' : 'partially-applied', ...(completed ? { batchApprovalCount: 2 } : {}) });
    calls.push([url, JSON.parse(options.body)]);
    if (url === '/api/batch-preview') return response({ revision: 'interrupted', planId: 'remaining', changes: [{}], diff: '+Ready' });
    completed = true;
    return response({ changes: [{}], writtenFiles: ['ko/help.json'] });
  });
  await wait(() => f.element('batch-preview').textContent === 'Preview remaining changes');
  f.element('batch-preview').click();
  await wait(() => !f.element('batch-apply').disabled);
  assert.equal(f.element('batch-apply').textContent, 'Apply remaining changes');
  f.element('batch-apply').click();
  await wait(() => !f.element('batch-approve').disabled);
  assert.deepEqual(calls, [
    ['/api/batch-preview', { revision: 'interrupted', resume: true }],
    ['/api/batch-apply', { revision: 'interrupted', planId: 'remaining', resume: true }],
  ]);
});

test('the batch panel renders a text diff and applies only that preview without discarding a draft', async t => {
  const calls = [];
  let revision = 'before', blocked = true;
  const diff = '+++ b/ko/demo.json\n+<em>Sample text</em>';
  const f = mount(t, reviewPage('fixture-nonce'), async (url, options) => {
    if (options.method === 'GET') return response({ ...state(revision), batchAvailable: true });
    calls.push({ url, body: JSON.parse(options.body) });
    if (url === '/api/batch-preview') return response(blocked
      ? { revision, blocked: true, diagnostics: [{ code: 'BATCH_TRANSLATION_CONFLICT', message: 'first.json and second.po' }] }
      : { revision, blocked: false, planId: 'preview-hash', diff, changes: [{}] });
    revision = 'after';
    return response({ writtenFiles: ['ko/demo.json'], changes: [{}] });
  });
  await wait(() => !f.element('batch-preview').disabled);
  assert.equal(f.element('batch').hidden, false);
  assert.equal(f.element('batch-apply').disabled, true);
  f.element('batch-preview').click();
  await wait(() => f.element('batch-status').textContent.includes('first.json and second.po'));
  assert.equal(f.element('batch-apply').disabled, true);
  assert.equal(f.element('batch-diff').hidden, true);
  blocked = false;
  f.element('batch-preview').click();
  await wait(() => !f.element('batch-apply').disabled);
  assert.equal(f.element('batch-diff').textContent, diff);
  assert.equal(f.element('batch-diff').querySelector('em'), null);
  f.element('list').firstChild.click();
  f.input('draft', 'Local edit');
  assert.equal(f.element('batch-apply').disabled, true);
  assert.equal(f.protectedDraft(), true);
  f.element('batch-apply').click();
  assert.equal(calls.length, 2);

  f.window.confirm = () => true;
  f.element('reload').click();
  await wait(() => !f.element('batch-apply').disabled);
  f.element('batch-apply').click();
  await wait(() => f.element('batch-status').textContent === 'Applied 1 translation(s) to 1 file(s).');
  assert.deepEqual(calls[2], { url: '/api/batch-apply', body: { revision: 'before', planId: 'preview-hash' } });
  assert.equal(f.element('batch-apply').disabled, true);
  assert.equal(f.element('batch-diff').hidden, true);
});

test('the manifest panel shows applied changes and requires an explicit attributed approval', async t => {
  const calls = [];
  const relocations = [{ locale: 'ko', from: 'common:previous', to: 'demo:title' }];
  let revision = 'before';
  const f = mount(t, reviewPage('fixture-nonce'), async (url, options) => {
    if (options.method === 'GET') return response({ ...state(revision, [{ ...row(), movedFrom: relocations[0].from }]), batchAvailable: true,
      ...(revision === 'applied' ? { batchApprovalCount: 1 } : {}) });
    calls.push({ url, body: JSON.parse(options.body) });
    if (url === '/api/batch-preview') return response({ revision, planId: 'hash', diff: '+translation', changes: [row()], relocations });
    if (url === '/api/batch-apply') {
      revision = 'applied';
      return response({ changes: [row()], writtenFiles: ['ko/demo.json'], relocations });
    }
    assert.equal(url, '/api/batch-approve');
    revision = 'approved';
    return response({ changes: [row()] });
  });
  await wait(() => !f.element('batch-preview').disabled);
  assert.equal(f.element('batch-approval').hidden, true);
  f.element('batch-preview').click();
  await wait(() => !f.element('batch-apply').disabled);
  assert.match(f.element('batch-status').textContent, /ko common:previous → demo:title/);
  f.element('batch-apply').click();
  await wait(() => !f.element('batch-approve').disabled);
  assert.equal(f.element('batch-approval').hidden, false);
  assert.equal(f.element('batch-applied').textContent, 'ko demo:title\nko common:previous → demo:title\nko/demo.json');
  assert.equal(calls.length, 2);
  f.element('list').firstChild.click();
  assert.match(f.element('identity').textContent, /moved from common:previous/);
  f.input('draft', 'Unsaved');
  assert.equal(f.element('batch-approve').disabled, true);
  f.element('batch-approve').click();
  assert.equal(calls.length, 2);
  f.window.confirm = () => true;
  f.element('reload').click();
  await wait(() => !f.element('batch-approve').disabled);
  f.input('batch-reviewer', 'Translator');
  f.element('batch-approve').click();
  await wait(() => f.element('batch-approval').hidden);
  assert.equal(f.element('batch-status').textContent, 'Approved 1 translation(s).');
  assert.deepEqual(calls[2], { url: '/api/batch-approve', body: { revision: 'applied', reviewer: 'Translator' } });
});

test('review page pages the queue, displays checkpoints, and submits an explicit resolution', async t => {
  const requests = [], mutations = [];
  const imported = { ...row(), workDraft: 'Work-file draft', source: 'Current source', originalTranslation: 'Current translation',
    conflict: { code: 'SOURCE_CONFLICT', previous: { source: 'Previous source', originalTranslation: 'Previous translation' } } };
  const f = mount(t, reviewPage('fixture-nonce'), async (url, options) => {
    if (options.method === 'POST') { mutations.push({ url, body: JSON.parse(options.body) }); return response({ blocked: false }); }
    const params = new URL(url, 'http://localhost').searchParams;
    requests.push(params);
    const page = Number(params.get('page') ?? 1);
    return response({ ...state('checkpoint', [page === 2 ? imported : row('first')]), page, pages: 2, total: 201 });
  });
  await wait(() => !f.element('next').disabled);
  assert.equal(requests[0].has('snapshot'), false);
  f.element('filter').value = 'conflict';
  f.element('filter').dispatchEvent(new f.window.Event('change'));
  await wait(() => requests.at(-1).get('filter') === 'conflict');
  f.element('next').click();
  await wait(() => f.element('page').textContent === 'Page 2 of 2');
  assert.equal(requests.at(-1).get('page'), '2');
  assert.equal(requests.at(-1).get('snapshot'), 'checkpoint');
  f.element('list').firstChild.click();
  assert.equal(f.element('source').textContent, 'Current source');
  assert.equal(f.element('original').textContent, 'Current translation');
  assert.equal(f.element('previous-source').textContent, 'Previous source');
  assert.equal(f.element('previous-translation').textContent, 'Previous translation');
  assert.equal(f.element('work-draft').textContent, 'Work-file draft');
  assert.equal(f.element('approve').disabled, true);
  f.element('use-draft').click();
  assert.equal(f.element('draft').value, 'Work-file draft');
  assert.equal(mutations.length, 0);
  f.element('save').click();
  await wait(() => mutations.length === 1);
  assert.equal(mutations[0].url, '/api/resolve');
  assert.equal(mutations[0].body.choice, 'save');
  assert.equal(mutations[0].body.revision, 'checkpoint');
  assert.equal(mutations[0].body.entry.translation, 'Work-file draft');
  await wait(() => requests.length === 4);
  assert.equal(requests.at(-1).has('snapshot'), false);
});

for (const mode of ['refresh', 'search']) test(`${mode} responses preserve edits, selection and the original save revision`, async t => {
  const reads = [], writes = [];
  let initial = true;
  const f = mount(t, reviewPage('fixture-nonce'), (url, options) => {
    if (options.method === 'POST') { writes.push(JSON.parse(options.body)); return Promise.resolve(response({ blocked: false })); }
    if (initial) { initial = false; return Promise.resolve(response(state())); }
    return new Promise(resolve => reads.push({ url, resolve: value => resolve(response(value)) }));
  });
  await wait(() => f.element('list').children.length === 2);
  f.element('list').firstChild.click();
  const identity = f.element('identity').textContent, editor = f.element('draft');
  if (mode === 'refresh') f.element('reload').click();
  else f.input('search', 'other');
  await wait(() => reads.length === 1);
  const query = new URL(reads[0].url, 'http://localhost').searchParams;
  assert.equal(query.get('snapshot'), mode === 'search' ? 'original' : null);
  if (mode === 'search') assert.equal(query.get('q'), 'other');
  f.input('draft', 'Draft written during ' + mode);
  editor.focus(); editor.setSelectionRange(2, 7);
  // The search result need not contain the selected row; its editor must survive.
  reads[0].resolve(mode === 'search' ? state('original', [row('other')]) : state('newer', [row(), row('other')]));
  await settle();
  assert.equal(f.element('draft'), editor);
  assert.equal(editor.value, 'Draft written during ' + mode);
  assert.equal(editor.disabled, false);
  assert.equal(f.element('identity').textContent, identity);
  assert.equal(f.window.document.activeElement, editor);
  assert.equal(editor.selectionStart, 2); assert.equal(editor.selectionEnd, 7);
  assert.equal(f.element('draft-status').textContent, 'Unsaved draft');
  assert.equal(f.protectedDraft(), true);
  assert.equal(f.element('approve').disabled, true);
  if (mode === 'refresh') assert.equal(f.element('list').firstChild.getAttribute('aria-current'), 'true');
  let confirmations = 0;
  f.window.confirm = () => { confirmations++; return false; };
  f.element('list').lastChild.click();
  assert.equal(confirmations, 1);
  assert.equal(editor.value, 'Draft written during ' + mode);
  assert.equal(f.element('identity').textContent, identity);
  f.element('validate').click();
  await settle();
  assert.equal(writes[0].revision, 'original');
  assert.equal(writes[0].entry.id, 'title');
  assert.equal(writes[0].entry.translation, 'Draft written during ' + mode);
  assert.equal(f.protectedDraft(), true);
});

test('a filter replacing the post-save read cannot leave the old revision available for approval',async t=>{
  const writes=[];
  let reads=0;
  const f=mount(t,reviewPage('fixture-nonce'),async (url,options)=>{
    if(options.method==='POST'){
      writes.push([url,JSON.parse(options.body).revision]);
      return response({blocked:false});
    }
    if(++reads===1)return response(state('before'));
    if(reads===2)return new Promise((_,reject)=>{
      options.signal.addEventListener('abort',()=>reject(options.signal.reason));
    });
    return response(state('after',[{...row(),originalTranslation:'Updated'}]));
  });
  await wait(()=>f.element('list').children.length===2);
  f.input('draft','Updated');
  f.element('save').click();
  await wait(()=>reads===2);
  f.element('filter').value='approval';
  f.element('filter').dispatchEvent(new f.window.Event('change'));
  await wait(()=>f.element('list').children.length===1);
  assert.equal(f.element('original').textContent,'');
  assert.equal(f.element('approve').disabled,true);
  f.element('list').firstChild.click();
  assert.equal(f.element('draft').value,'Updated');
  f.element('approve').click();
  await wait(()=>writes.length===2);
  assert.deepEqual(writes,[['/api/save','before'],['/api/approve','after']]);
});

test('cached filters cannot dismiss a failed impact refresh warning',async t=>{
  const reads=[];
  const f=mount(t,reviewPage('fixture-nonce'),async url=>{
    reads.push(String(url));
    if(reads.length===2)return {ok:false,json:async()=>({error:'Cannot read registry'})};
    return response({...state(),snapshot:'cached',impactStatus:'matched',total:reads.length===3?1:2});
  });
  const impact=f.element('impact-status');
  await wait(()=>impact.textContent.includes('Impact matches'));
  f.element('reload').click();
  await wait(()=>impact.textContent.includes('refresh failed'));
  f.element('filter').dispatchEvent(new f.window.Event('change'));
  await wait(()=>f.element('status').textContent==='1 message');
  assert.match(reads[2],/snapshot=cached/);
  assert.match(impact.textContent,/refresh failed/);
  assert.ok(impact.hasAttribute('data-warning'));
  f.element('reload').click();
  await wait(()=>impact.textContent.includes('Impact matches'));
  assert.doesNotMatch(reads[3],/snapshot=/);
  assert.equal(impact.hasAttribute('data-warning'),false);
});

test('late impact responses cannot replace newer facets, warnings or search snapshots',async t=>{
  const reads=[];
  const f=mount(t,reviewPage('fixture-nonce'),url=>new Promise(resolve=>{
    reads.push({url:String(url),send:value=>resolve(response(value))});
  }));
  const view=(route,impactStatus)=>({...state(),impactStatus,snapshot:route,
    facets:{routes:[route],reasons:['translation'],locales:['ko'],namespaces:['common']}});
  await wait(()=>reads.length===1);
  reads[0].send(view('initial','matched'));
  await wait(()=>f.element('impact-status').textContent.includes('unverified'));
  f.element('reload').click();
  f.element('reload').click();
  reads[2].send(view('latest','stale'));
  await settle();
  reads[1].send(view('older','matched'));
  await settle();
  assert.match(f.element('impact-status').textContent,/Stale impact/);
  assert.equal(f.element('route-filter').options[1].value,'latest');
  f.input('search','title');
  await wait(()=>reads.length===4);
  assert.match(reads[3].url,/snapshot=latest/);
  reads[3].send(view('latest','stale'));
});

test('selection changes during a read survive its response and older errors cannot replace newer results', async t => {
  let initial = true;
  const reads = [];
  const f = mount(t, reviewPage('fixture-nonce'), () => {
    if (initial) { initial = false; return Promise.resolve(response(state())); }
    return new Promise((resolve, reject) => reads.push({ resolve: value => resolve(response(value)), reject }));
  });
  await wait(() => f.element('list').children.length === 2);
  f.element('list').firstChild.click();
  f.element('reload').click();
  f.element('list').lastChild.click();
  const identity = f.element('identity').textContent;
  reads[0].resolve(state('newer'));
  await settle();
  assert.equal(f.element('identity').textContent, identity);
  assert.equal(f.element('draft').value, 'Saved other');
  assert.equal(f.element('draft').disabled, false);
  f.input('draft', 'Latest draft');
  f.window.confirm = () => true;
  f.element('reload').click(); f.element('reload').click();
  f.input('draft', 'Still editing');
  reads[2].resolve(state('latest', [row('other')]));
  await settle();
  const status = f.element('status').textContent;
  reads[1].reject(new Error('obsolete read failed'));
  await settle();
  assert.equal(f.element('status').textContent, status);
  assert.equal(f.element('draft').value, 'Still editing');
  assert.equal(f.protectedDraft(), true);
});

test('a selection made during the search debounce survives the filtered response', async t => {
  const clock = scheduler();
  const f = mount(t, reviewPage('fixture-nonce'), async url => {
    const q = new URL(url, 'http://localhost').searchParams.get('q');
    return response(q ? state('original', [row('title')]) : state());
  }, clock);
  await settle();
  f.input('search', 'title');
  clock.tick(199);
  f.element('list').lastChild.click();
  assert.equal(f.element('draft').value, 'Saved other');
  clock.tick(1);
  await settle();
  assert.equal(f.element('list').children.length, 1);
  assert.equal(f.element('draft').value, 'Saved other');
  assert.match(f.element('identity').textContent, /ko demo:other /);
});

test('a new search cancels the previous read at the debounce boundary', async t => {
  const clock = scheduler(), reads = [];
  let active = 0, peak = 0;
  const f = mount(t, reviewPage('fixture-nonce'), (url, { signal }) => {
    const pending = Promise.withResolvers();
    peak = Math.max(peak, ++active);
    const abort = () => { active--; pending.reject(signal.reason); };
    signal?.addEventListener('abort', abort, { once: true });
    reads.push({ url, signal, resolve: data => {
      signal?.removeEventListener('abort', abort);
      active--;
      pending.resolve(response(data));
    } });
    return pending.promise;
  }, clock);

  assert.equal(reads.length, 1);
  f.input('search', 'other');
  clock.tick(199);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].signal?.aborted ?? false, false);
  clock.tick(1);
  assert.equal(reads.length, 2);
  assert.match(reads[1].url, /q=other$/);
  assert.equal(peak, 1);
  assert.equal(reads[0].signal.aborted, true);
  reads[1].resolve(state('latest', [row('other')]));
  await settle();
  assert.equal(f.element('status').textContent, '1 message');
  assert.equal(active, 0);
});

test('a write cancels an obsolete list read and reports a genuine current read error', async t => {
  const reads = [], writes = [];
  const f = mount(t, reviewPage('fixture-nonce'), (url, options) => {
    if (options.method === 'POST') {
      writes.push(options);
      return Promise.resolve(response({ blocked: false }));
    }
    const pending = Promise.withResolvers();
    reads.push({ ...pending, signal: options.signal });
    return pending.promise;
  });
  reads[0].resolve(response(state()));
  await settle();
  f.element('list').firstChild.click();
  f.element('reload').click();
  f.input('draft', 'Editable draft');
  f.element('validate').click();
  assert.equal(reads[1].signal?.aborted, true);
  assert.equal(writes[0].signal, undefined);
  reads[1].reject(new Error('obsolete refresh failed'));
  await settle();
  assert.equal(f.element('draft').value, 'Editable draft');
  f.window.confirm = () => true;
  f.element('reload').click();
  reads[2].reject(new Error('current refresh failed'));
  await settle();
  assert.match(f.element('status').textContent, /current refresh failed/);
});

test('a pending Alt-click cannot overwrite a newer manual selection',async t=>{
  const origin='http://127.0.0.1:5173';
  const pending=Promise.withResolvers();
  const f=mount(t,reviewPage('fixture-nonce',new URL(origin)),async url=>{
    if(new URL(url,'http://localhost').searchParams.get('q')==='title')return pending.promise;
    return response({...state(),facets:{locales:['ko'],namespaces:['demo']}});
  });
  await settle();
  f.window.dispatchEvent(new f.window.MessageEvent('message',{origin,source:f.element('preview-page').contentWindow,
    data:{type:'saylo:context',key:'demo:title',locale:'ko',resolved:'ko'}}));
  assert.equal(f.element('search').value,'title');
  f.element('list').lastChild.click();
  assert.equal(f.element('draft').value,'Saved other');
  pending.resolve(response(state('original',[row('title')])));
  await settle();
  assert.equal(f.element('list').children.length,1);
  assert.equal(f.element('draft').value,'Saved other');
  assert.match(f.element('identity').textContent,/ko demo:other /);
});

test('Alt-click selects the page containing the exact key among substring matches',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'saylo-context-'));
  let server;
  t.after(async()=>{await server?.close();await rm(root,{recursive:true,force:true});});
  const localesDir=path.join(root,'locales');
  const entries=Array.from({length:200},(_,i)=>['a'+i,'Pay later']);
  entries.push(['pay','Pay']);
  for(const locale of ['en','ko']){
    await mkdir(path.join(localesDir,locale),{recursive:true});
    await writeFile(path.join(localesDir,locale,'demo.json'),JSON.stringify(Object.fromEntries(entries)));
  }
  const origin='http://127.0.0.1:5173';
  server=await startReviewServer({localesDir,baseLocale:'en',checkLocales:['ko']},{page:origin+'/'});
  const html=await (await fetch(server.url)).text();
  const f=mount(t,html,(url,options)=>fetch(new URL(url,server.url),{
    ...options,headers:{...options.headers,Origin:server.url}
  }),undefined,server.launchUrl);
  await wait(()=>f.element('list').children.length===200);
  const frame=f.element('preview-page');
  f.window.dispatchEvent(new f.window.MessageEvent('message',{origin,source:frame.contentWindow,
    data:{type:'saylo:context',key:'demo:pay',locale:'ko',resolved:'ko'}}));
  await wait(()=>f.element('identity').textContent.includes('ko demo:pay '));
  assert.equal(f.element('page').textContent,'Page 2 of 2');
  assert.equal(f.element('list').firstChild.getAttribute('aria-current'),'true');
  f.element('previous').click();
  await wait(()=>f.element('page').textContent==='Page 1 of 2');
  assert.equal(f.element('list').children.length,200);
});

test('review preserves saved line endings when saving and approving an untouched textarea',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'saylo-review-lines-'));
  let server;
  t.after(async()=>{await server?.close();await rm(root,{recursive:true,force:true});});
  const localesDir=path.join(root,'locales');
  const saved='First\r\nSecond\rThird';
  for(const locale of ['en','ko']){
    await mkdir(path.join(localesDir,locale),{recursive:true});
    await writeFile(path.join(localesDir,locale,'demo.json'),JSON.stringify({title:locale==='ko'?saved:'Source'}));
  }
  server=await startReviewServer({localesDir,baseLocale:'en',checkLocales:['ko']});
  const html=await (await fetch(server.url)).text();
  const f=mount(t,html,(url,options)=>fetch(new URL(url,server.url),{
    ...options,headers:{...options.headers,Origin:server.url}
  }),undefined,server.launchUrl);
  await wait(()=>f.element('list').children.length===1);
  f.element('list').firstChild.click();
  assert.equal(f.element('draft').value,'First\nSecond\nThird');
  f.element('save').click();
  await wait(()=>f.element('list').firstChild?.getAttribute('aria-current')==='false');
  assert.deepEqual(JSON.parse(f.element('result').textContent).changes,[]);
  assert.equal(JSON.parse(await readFile(path.join(localesDir,'ko/demo.json'),'utf8')).title,saved);
  f.element('list').firstChild.click();
  f.element('approve').click();
  await wait(()=>f.element('result').textContent!=='');
  assert.equal(JSON.parse(f.element('result').textContent).blocked,false);
  await wait(()=>f.element('list').firstChild?.textContent.includes('approved'));
});

test('preserved drafts still conflict with external catalog changes instead of overwriting them', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-review-page-'));
  let server;
  t.after(async () => {
    await server?.close();
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith('saylo-review-page-'));
    await rm(root, { recursive: true, force: true });
  });
  const localesDir = path.join(root, 'locales');
  for (const locale of ['en', 'ko']) await mkdir(path.join(localesDir, locale), { recursive: true });
  const target = path.join(localesDir, 'ko/demo.json');
  await writeFile(path.join(localesDir, 'en/demo.json'), '{"title":"Hello"}');
  await writeFile(target, '{"title":"Original"}');
  server = await startReviewServer({ localesDir, baseLocale: 'en', checkLocales: ['ko'] });
  const html = await (await fetch(server.url)).text();
  let reads = 0, release;
  const f = mount(t, html, async (url, options) => {
    const result = await fetch(new URL(url, server.url), { ...options, headers: { ...options.headers, Origin: server.url } });
    if (options.method === 'GET' && ++reads === 2) await new Promise(resolve => { release = resolve; });
    return result;
  }, undefined, server.launchUrl);
  await wait(() => f.element('list').children.length === 1);
  f.element('list').firstChild.click();
  await writeFile(target, '{"title":"External edit"}');
  f.element('reload').click();
  await wait(() => release);
  f.input('draft', 'New local draft');
  release();
  await wait(() => f.element('list').firstChild?.getAttribute('aria-current') === 'true');
  f.element('save').click();
  await wait(() => f.element('result').textContent.includes('changed. Refresh before saving.'));
  assert.equal(JSON.parse(await readFile(target, 'utf8')).title, 'External edit');
  assert.equal(f.element('draft').value, 'New local draft');
  assert.equal(f.element('draft').disabled, false);
  assert.equal(f.element('draft-status').textContent, 'Unsaved draft');
  assert.equal(f.protectedDraft(), true);
});
