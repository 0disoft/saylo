import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCatalog, createTranslator } from '@0disoft/saylo-core';
import { compileMessages, bundleSource, createMessageRuntime, digest } from '@0disoft/saylo-core/v2';
import * as api from '@0disoft/saylo-vite/v2';

const projectId = 'a'.repeat(64);
const registry = { format:'saylo-message-registry/v2', projectId,
  entries: ['hello','pay'].map(key => ({ key:'shop:'+key, messageId:digest(key) })) };
function fixture(title = 'Hello {name}', reviewed = new Set()) {
  const catalogs = ['en','fr'].map(locale => parseCatalog(JSON.stringify({
    hello: locale === 'en' ? title : 'Bonjour {name}', pay: '{amount, number}' }), {locale,namespace:'shop'}));
  const app = compileMessages(registry,'en',catalogs,reviewed);
  return { ...app, catalogs, hello:app.refs['shop:hello'], pay:app.refs['shop:pay'] };
}
const runtime = (app, options={}) => createMessageRuntime({source:bundleSource(app.bundle),contract:app.contract,locale:'fr',...options});
function binding(app,id='shop') {
  const client = api.routeEvidence(app.contract, { '/':[app.hello], '/pay':[app.pay] });
  return {id,contract:app.contract,client,server:client};
}
test('v2 parity, exact coverage, hydration and promotion',async () => {
  const f = fixture(), instance = runtime(f);
  const legacy = createTranslator({baseCatalogs:[f.catalogs[0]],translations:[f.catalogs[1]],locale:'fr'});
  const state = await instance.prepare([f.hello]);
  const args = { name:'Paris' };
  assert.equal(state.t(f.hello,args),legacy.t('shop:hello',args));
  assert.throws(()=>state.t('shop:hello',args));
  assert.throws(()=>state.t(f.pay,{amount:2}));
  const boot = JSON.parse(JSON.stringify(state.boot()));
  assert.equal(runtime(f,{boot}).getSnapshot().t(f.hello,args),'Bonjour Paris');
  assert.throws(()=>runtime(f,{boot:{...boot,coverage:[]}}));
  const app = binding(f);
  const plan = api.deploymentPlan(f.bundle,[app],null);
  await assert.rejects(api.promote({compareAndSwap:async()=>false},f.bundle,[app],plan),/Stale/);
  assert.throws(()=>api.deploymentPlan(f.bundle,[{...app,server:{...app.server,routes:{}}}],null));
  const damaged = structuredClone(f.bundle);
  Object.values(damaged.segments)[0].records = {};
  assert.throws(()=>api.verifyBundle(damaged));
  instance.dispose();
});

test('migration guards writes, preserves inputs and rolls back only unchanged outputs',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'saylo-migrate-v2-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const write=(file,body)=>writeFile(path.join(cwd,file),body);
  await mkdir(path.join(cwd,'locales/en'),{recursive:true});
  await write('saylo.config.json',JSON.stringify({baseLocale:'en',localesDir:'locales'}));
  await write('locales/en/shop.json','{"hello":"Hello {name}"}');
  const cli=fileURLToPath(new URL('../../typegen/dist/catalog-cli.js',import.meta.url));
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,'migrate','v2','--project-id',projectId,'--source','app.ts',...args],
    {cwd,encoding:'utf8',stdio:'pipe'}));
  await write('app.ts','i18n.t(key)');
  assert.throws(()=>run('--check'));
  const original = "// \uFFFD\ni18n.t('shop:hello',{name:'N'})";
  await write('app.ts',original);
  const {planId}=run('--preview');
  const malformed=Buffer.concat([Buffer.from('// '),Buffer.from([0xff]),Buffer.from(original.slice(4))]);
  assert.equal(malformed.toString('utf8'),original);
  await write('app.ts',malformed);
  assert.throws(()=>run('--apply','--expect-plan',planId),error=>error.status===2 && /utf-8/i.test(error.stderr));
  assert.deepEqual(await readFile(path.join(cwd,'app.ts')),malformed);
  await assert.rejects(readFile(path.join(cwd,'saylo-v2','migration.json')),{code:'ENOENT'});
  await write('app.ts',original);
  assert.throws(()=>run('--apply','--expect-plan','bad'));
  const partialWrite=`
    import fs from 'node:fs/promises';
    import {syncBuiltinESMExports} from 'node:module';
    const write=fs.writeFile;
    fs.writeFile=async (file,body,options)=>{
      if(typeof body==='string' && body.includes('saylo-migration/v2')){
        await write(file,body.slice(0,10),options);
        throw new Error('ENOSPC writing migration manifest');
      }
      return write(file,body,options);
    };
    syncBuiltinESMExports();`;
  assert.throws(()=>execFileSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(partialWrite),
    cli,'migrate','v2','--project-id',projectId,'--source','app.ts','--apply','--expect-plan',planId],
    {cwd,encoding:'utf8',stdio:'pipe'}),error=>error.status===2 && error.stderr.includes('ENOSPC writing migration manifest'));
  await assert.rejects(readFile(path.join(cwd,'saylo-v2','migration.json')),{code:'ENOENT'});
  run('--apply','--expect-plan',planId);
  assert.equal(run('--verify').planId,planId);
  assert.match(await readFile(path.join(cwd,'saylo-v2/app.ts'),'utf8'),/messages\["shop"\]/);
  assert.equal(await readFile(path.join(cwd,'app.ts'),'utf8'),original);
  const output=path.join(cwd,'saylo-v2/app.ts');
  const valid=await readFile(output);
  const offset=valid.indexOf('\uFFFD');
  assert.ok(offset>=0);
  const edited=Buffer.concat([valid.subarray(0,offset),Buffer.from([0xff]),valid.subarray(offset+3)]);
  await writeFile(output,edited);
  for(const args of [['--verify'],['--rollback','--expect-plan',planId]]){
    assert.throws(()=>run(...args),error=>error.status===2 && /utf-8/i.test(error.stderr));
    assert.deepEqual(await readFile(output),edited);
  }
  await writeFile(output,valid);
  assert.equal(run('--verify').planId,planId);
  assert.equal(run('--rollback','--expect-plan',planId).rolledBack,true);
});

import { moveMessages } from '@0disoft/saylo-typegen/v2';
test('an old app follows a cross-namespace move without changing its contract',async()=>{
  const f=fixture();
  const next=moveMessages(registry,new Map([['shop:hello','banner:title']]));
  const catalogs=f.catalogs.flatMap(c=>[{...c,messages:{pay:c.messages.pay}},
    {...c,namespace:'banner',messages:{title:c.messages.hello}}]);
  const moved=compileMessages(next,'en',catalogs);
  assert.deepEqual(moved.contract,f.contract);
  const state=await runtime(f,{source:bundleSource(moved.bundle)}).prepare([f.hello]);
  assert.equal(state.t(f.hello,{name:'Ada'}),'Bonjour Ada');
  assert.throws(()=>moveMessages(registry,new Map([['shop:hello','shop:pay']])));
});

import { replaceGeneration } from '@0disoft/saylo-typegen/v2';
test('reusing a retired name does not redirect a pinned app',async()=>{
  const f=fixture(), changed=replaceGeneration(registry,'shop:hello');
  const next=compileMessages(changed,'en',fixture('New {name}').catalogs);
  const both=api.retainGenerations(next.bundle,f.bundle,[f.contract]);
  assert.notEqual(next.refs['shop:hello'].messageId,f.hello.messageId);
  assert.equal(changed.entries.find(e=>e.messageId===f.hello.messageId).key,null);
  for(const [app,text] of [[f,'Hello A'],[next,'New A']]){
    const ref=app.refs['shop:hello'];
    const state=await runtime(app,{source:bundleSource(both)}).prepare([ref],'en');
    assert.equal(state.t(ref,{name:'A'}),text);
  }
});

test('two ABIs for one ID render independently until consumers drain',async()=>{
  const old=fixture(), next=fixture('Welcome {name} {currency}');
  const apps=[binding(old,'old'),binding(next,'new')];
  assert.equal(next.hello.messageId,old.hello.messageId);
  assert.notEqual(next.hello.abi,old.hello.abi);
  assert.throws(()=>api.serveContracts(next.bundle,[],apps));
  const {bundle}=api.serveContracts(next.bundle,[old.bundle],apps);
  const load=app=>runtime(app,{source:bundleSource(bundle)}).prepare([app.hello],'en');
  assert.equal((await load(old)).t(old.hello,{name:'N'}),'Hello N');
  const state=await load(next);
  assert.throws(()=>state.t(next.hello,{name:'N'}));
  assert.equal(state.t(next.hello,{name:'N',currency:'USD'}),'Welcome N USD');
  assert.deepEqual(api.serveContracts(next.bundle,[old.bundle],[apps[1]]).retirement,[old.hello.messageId+'.'+old.hello.abi]);
});

import { renderMessageRequest } from '@0disoft/saylo-core/v2';
test('SSR sends consumed and eager slots only and extends without losing the hydrated message',async()=>{
  const f=fixture(), opts={source:bundleSource(f.bundle),contract:f.contract,locale:'fr'};
  const page=await renderMessageRequest(opts,[f.pay,f.hello],s=>s.t(f.hello,{name:'A'}));
  assert.equal(page.boot.coverage.length,1);
  assert.equal(Object.keys(page.boot.records).length,2);
  const browser=runtime(f,{boot:page.boot});
  assert.equal(browser.getSnapshot().t(f.hello,{name:'A'}),page.value);
  assert.equal(browser.getSnapshot().has(f.pay),false);
  assert.equal((await browser.extend([f.pay])).coverage.length,2);
  assert.throws(()=>runtime(f,{boot:{...page.boot,root:'invalid'}}));
});

import { slotOf } from '@0disoft/saylo-core/v2';
test('caught out-of-scope reads do not expand SSR coverage during hydration',async t=>{
  const f=fixture(), opts={source:bundleSource(f.bundle),contract:f.contract,locale:'fr'};
  for(const method of ['t','tParts']){
    const render=s=>{
      const greeting=s.t(f.hello,{name:'Ada'});
      try { return [greeting,s[method](f.pay,{amount:2})]; }
      catch(error){
        assert.match(error.message,/unprepared message/);
        return [greeting,'missing'];
      }
    };
    const page=await renderMessageRequest(opts,[f.hello],render);
    assert.deepEqual(page.value,['Bonjour Ada','missing']);
    assert.deepEqual(page.boot.coverage,[slotOf(f.hello,projectId)]);
    const browser=runtime(f,{boot:JSON.parse(JSON.stringify(page.boot))});
    t.after(()=>browser.dispose());
    assert.deepEqual(render(browser.getSnapshot()),page.value);
  }
});

test('SSR hydrates rich-only and out-of-scope eager messages but omits unused scope entries',async t=>{
  const catalogs=['en','fr'].map(locale=>parseCatalog(JSON.stringify({
    hello:locale==='fr'?'<strong>Bonjour {name}</strong>':'<strong>Hello {name}</strong>',
    pay:locale==='fr'?'Payer':'Pay',unused:'Unused'
  }),{locale,namespace:'shop',richText:{hello:['strong']}}));
  const app=compileMessages({...registry,entries:[...registry.entries,
    {key:'shop:unused',messageId:digest('unused')}]},'en',catalogs);
  const { 'shop:hello':hello,'shop:pay':pay,'shop:unused':unused }=app.refs;
  const opts={source:bundleSource(app.bundle),contract:app.contract,locale:'fr'};
  const page=await renderMessageRequest(opts,[hello,unused],s=>s.tParts(hello,{name:'Ada'}),[pay]);
  assert.deepEqual(page.value,[{type:'tag',name:'strong',children:[{type:'text',value:'Bonjour Ada'}]}]);
  const boot=JSON.parse(JSON.stringify(page.boot));
  const slots=[hello,pay].map(ref=>slotOf(ref,projectId)).sort();
  assert.deepEqual(boot.coverage,slots);
  assert.deepEqual(Object.keys(boot.records).sort(),slots.flatMap(slot=>[slot+'/en',slot+'/fr']));
  const browser=runtime(app,{boot});
  t.after(()=>browser.dispose());
  const snapshot=browser.getSnapshot();
  assert.deepEqual(snapshot.tParts(hello,{name:'Ada'}),page.value);
  assert.equal(snapshot.t(pay),'Payer');
  assert.equal(snapshot.has(unused),false);
});
test('strict locale fallback is review-bound, per slot, and pinned on hydration',async()=>{
  const f=fixture('Hello {name}',new Set([JSON.stringify(['fr','shop','hello'])]));
  const slot=slotOf(f.hello,projectId);
  const policies={ [slot]:{'fr-CA':{locales:['fr-CA','fr'],approvedOnly:true}} };
  const opts={locale:'fr-CA',policies};
  const state=await runtime(f,opts).prepare([f.hello,f.pay]);
  assert.deepEqual(state.resolution(f.hello),{locale:'fr',approved:true,reason:'policy'});
  assert.equal(state.resolution(f.pay).locale,'en');
  assert.throws(()=>runtime(f,{locale:'fr-CA',boot:state.boot()}));
  assert.equal(runtime(f,{...opts,boot:state.boot()}).getSnapshot().resolution(f.hello).locale,'fr');
  await assert.rejects(runtime(fixture(),opts).prepare([f.hello]),/No eligible/);
});

test('route usage partitions independent pages deterministically and reduces bytes',async()=>{
  const f=fixture(), app=binding(f);
  const result=api.optimizeSegments(f.bundle,[app]);
  assert.equal(result.selected,true);
  assert.ok(result.after.bytes<result.before.bytes);
  assert.equal(result.after.requests,result.before.requests);
  assert.deepEqual(api.optimizeSegments(f.bundle,[app]).bundle,result.bundle);
  const state=await runtime(f,{source:bundleSource(result.bundle)}).prepare([f.hello]);
  assert.equal(state.t(f.hello,{name:'A'}),'Bonjour A');
});

test('layout promotion pins old roots and refuses content edits and stale writers',async()=>{
  const f=fixture(), apps=[binding(f)], next=api.optimizeSegments(f.bundle,apps).bundle;
  let root=f.bundle.release.root;
  const pinned=new Set(), files=new Map();
  const store={async retain(id){pinned.add(id)},async putImmutable(path,body){files.set(path,body)},
    async compareAndSwap(expected,target){if(expected!==root)return false;root=target;return true}};
  const until=Date.now()+60000;
  const plan=api.planRepartition(f.bundle,next,apps,until);
  assert.throws(()=>api.planRepartition(f.bundle,fixture('Edited {name}').bundle,apps,until),/changed message/);
  await api.publishLayout(store,f.bundle,next,apps,plan);
  assert.equal(root,next.release.root);
  assert.ok(files.has(root+'.json'));
  assert.equal(pinned.size,2);
  await assert.rejects(api.publishLayout(store,f.bundle,next,apps,plan),/Stale/);
  await api.publishLayout(store,next,f.bundle,apps,api.planRepartition(next,f.bundle,apps,until));
  assert.equal(root,f.bundle.release.root);
});

test('changed base invalidates dependent translations only, layout changes are transparent',async()=>{
  const f=fixture(), changed=fixture('Updated {name}');
  async function pages(app){
    const bindingInfo=binding(app);
    return Promise.all([app.hello,app.pay].map(async(ref,i)=>({app:bindingInfo,route:i?'/pay':'/',url:'https://test/'+i,
      html:'same',boot:(await runtime(app).prepare([ref])).boot()})));
  }
  let live=0;
  const checks={live:async()=>++live>0,page:async()=>true};
  const first=await api.verifyPages(f.bundle,await pages(f),undefined,checks);
  const second=await api.verifyPages(changed.bundle,await pages(changed),first,checks);
  assert.equal(second.checked.length,1);
  assert.equal(second.inherited.length,1);
  const packed={...changed,bundle:api.optimizeSegments(changed.bundle,[binding(changed)]).bundle};
  const next=await api.verifyPages(packed.bundle,await pages(packed),second,checks);
  assert.equal(next.inherited.length,2);
  const unclear=await pages(packed);
  unclear[1].unresolved=true;
  assert.equal((await api.verifyPages(packed.bundle,unclear,next,checks)).checked.length,2);
  assert.equal(live,4);
});

test('approved recovery changes one app and locale and leaves the other app pinned',async()=>{
  const reviewed=new Set([JSON.stringify(['fr','shop','hello'])]);
  const old=fixture('Hello {name}',reviewed), app=binding(old);
  const now=compileMessages(registry,'en',[old.catalogs[0],parseCatalog(JSON.stringify({
    hello:'Salut {name}',pay:'{amount, number}'}),{locale:'fr',namespace:'shop'})],reviewed);
  const plan=api.deploymentPlan(old.bundle,[app],null);
  const receipt=await api.promote({compareAndSwap:async()=>true},old.bundle,[app],plan);
  const input={app,current:now.bundle,previous:old.bundle,receipt,selection:[{ref:old.hello,locale:'fr'}],retainUntil:Date.now()+60000};
  const candidate=api.planRecovery(input);
  const pointers=new Map([['shop',now.bundle.release.root],['other',now.bundle.release.root]]);
  const storeFor=id=>({async putImmutable(){},async retain(){},async compareAndSwap(expected,target){
    if(pointers.get(id)!==expected)return false;
    pointers.set(id,target);return true;
  }});
  await assert.rejects(api.applyRecovery(storeFor,input,'bad'),/changed/);
  assert.throws(()=>api.planRecovery({...input,selection:[{ref:old.pay,locale:'fr'}]}),/Unapproved/);
  await api.applyRecovery(storeFor,input,candidate.approval);
  assert.equal(pointers.get('other'),now.bundle.release.root);
  assert.equal(pointers.get('shop'),candidate.bundle.release.root);
  const state=await runtime(old,{source:bundleSource(candidate.bundle)}).prepare([old.hello]);
  assert.equal(state.t(old.hello,{name:'A'}),'Bonjour A');
  await assert.rejects(api.applyRecovery(storeFor,input,candidate.approval),/Stale/);
});

import { build } from 'vite';
import { buildMessageProject } from '@0disoft/saylo-typegen/v2';
test('approval cache isolates locale and namespace and stays equivalent to cold builds',async t=>{
  const {createMessageBuildSession}=await import('@0disoft/saylo-typegen/v2');
  const root=await mkdtemp(path.join(tmpdir(),'saylo-approval-cache-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const config=path.join(root,'saylo.config.json'),ledger=path.join(root,'reviews.json');
  const write=(file,value)=>writeFile(file,JSON.stringify(value));
  const catalog=(locale,ns)=>path.join(root,'locales',locale,ns+'.json');
  await write(config,{baseLocale:'en',localesDir:'locales',reviews:'reviews.json',messageRegistry:'registry.json'});
  await write(path.join(root,'registry.json'),{...registry,entries:['shop:x','shop:y','blog:x'].map(key=>({key,messageId:digest(key)}))});
  for(const locale of ['en','fr','de']){
    await mkdir(path.dirname(catalog(locale,'shop')),{recursive:true});
    await write(catalog(locale,'shop'),{x:locale,y:locale});
    await write(catalog(locale,'blog'),{x:locale});
  }
  const hash=text=>digest([text,null]);
  const approval=(locale,key)=>({locale,messageId:digest(key),sourceHash:hash('en'),translationHash:hash(locale)});
  const a=approval('fr','shop:x'),b=approval('fr','shop:y'),c=approval('de','shop:x'),d=approval('fr','blog:x');
  const session=createMessageBuildSession(config);
  async function verify(file,groups,checks,count){
    const next=await session.enqueue(file);
    assert.deepEqual(session.approvalStats(),{groups,checks});
    assert.equal(next.reviewed,count);
    const full=await buildMessageProject(config);
    assert.deepEqual(next.managed,full.managed);
    assert.deepEqual(next.bundle,full.bundle);
    assert.deepEqual(next.bindings,full.bindings);
    return next;
  }
  async function update(entries,groups,checks,count=entries.length){
    await write(ledger,{format:'saylo-review-approvals/v2',projectId,baseLocale:'en',entries});
    return verify(ledger,groups,checks,count);
  }
  await update([a,c,d],3,3);
  await update([a,b,c,d],1,2);
  const attributed={...a,reviewer:'Reviewer',reviewedAt:'2026-01-01T00:00:00.000Z'};
  const reordered=await update([b,attributed,c,d],0,0);
  assert.ok(reordered.managed.entries.some(e=>e.reviewer==='Reviewer'));
  await update([{...a,translationHash:hash('old')},c,d],1,1,2);
  await update([a,c,d],1,1);
  await write(catalog('fr','shop'),{x:'new',y:'fr'});
  await verify(catalog('fr','shop'),1,1,2);
  await write(catalog('en','shop'),{x:'changed',y:'en'});
  await verify(catalog('en','shop'),2,2,1);
  await update([c,d],0,0,1);
  await update([],0,0);
  await update([d],1,1);
});

test('real Vite bundle emits v4 segments and preserves v2 registry and approved IDs',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-v2-build-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const write=(name,body)=>writeFile(path.join(root,name),JSON.stringify(body));
  const config=path.join(root,'saylo.config.json');
  await write('saylo.config.json',{baseLocale:'en',localesDir:'locales',messageRegistry:'registry.json',reviews:'reviews.json'});
  await write('registry.json',registry);
  const hash=text=>digest([text,null]);
  await write('reviews.json',{format:'saylo-review-approvals/v2',projectId,baseLocale:'en',entries:[{
    locale:'fr',messageId:registry.entries[0].messageId,sourceHash:hash('Hello'),translationHash:hash('Bonjour') }]});
  for(const locale of ['en','fr']){
    await mkdir(path.join(root,'locales',locale),{recursive:true});
    await write('locales/'+locale+'/shop.json',{hello:locale==='en'?'Hello':'Bonjour',pay:'{amount, number}'});
  }
  const project=await buildMessageProject(config);
  assert.equal(project.reviewed,1);
  assert.equal(project.managed.entries[0].messageId,registry.entries[0].messageId);
  const entry=path.join(root,'entry.js');
  await writeFile(entry,"import {messages,connectMessages,developmentBundle} from 'virtual:saylo/messages'; console.log(messages.shop.pay,connectMessages(),developmentBundle)");
  await build({root,configFile:false,logLevel:'silent',plugins:[api.sayloMessages(config,registry)],
    build:{rollupOptions:{input:entry}}});
  const release=JSON.parse(await readFile(path.join(root,'dist/saylo/release.json'),'utf8'));
  assert.equal(release.root,project.bundle.release.root);
  const loaded=await runtime(project,{source:{release,async load(id){
    return JSON.parse(await readFile(path.join(root,'dist/saylo',id+'.json'),'utf8'));
  }}}).prepare([project.refs['shop:hello']]);
  assert.equal(loaded.t(project.refs['shop:hello']),'Bonjour');
});

test('projection removes unrelated directory rows, contract slots and segment payloads',async()=>{
  const f=fixture(), app=binding(f);
  const projected=api.projectRoute(f.bundle,app,'/','fr');
  assert.equal(projected.contract.slots.length,1);
  assert.equal(projected.bundle.release.assets.length,2);
  assert.equal(JSON.stringify(projected).includes(f.pay.messageId),false);
  const state=await runtime(projected).prepare(projected.refs);
  assert.equal(state.t(f.hello,{name:'A'}),'Bonjour A');
  assert.throws(()=>api.projectRoute(f.bundle,app,'/missing','fr'));
  await assert.rejects(runtime(projected).prepare([f.pay]));
});

async function withStoreWriteFailure(t,inject,run){
  const {default:fs}=await import('node:fs/promises');
  const {syncBuiltinESMExports}=await import('node:module');
  const write=fs.writeFile;
  const mock=t.mock.method(fs,'writeFile',(...args)=>inject(write,...args));
  syncBuiltinESMExports();
  try { await run(); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
}

test('failed owner creation releases the storage lock and preserves the write error',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-owner-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const f=fixture(), apps=[binding(f)], store=await api.createMessageFileStore(root);
  const plan=api.deploymentPlan(f.bundle,apps,null);
  const publish=()=>api.publishMessages(store,f.bundle,apps,plan);
  const failure=Object.assign(new Error('owner disk full'),{code:'ENOSPC'});
  await withStoreWriteFailure(t,async(write,file,...args)=>{
    if(typeof file==='string' && path.basename(file)==='owner')throw failure;
    return write(file,...args);
  },()=>assert.rejects(publish(),error=>error===failure));
  assert.equal(await store.current(),undefined);
  await publish();
  assert.equal((await store.current()).release.root,f.bundle.release.root);
});

test('partial staging writes leave no debris blocking retention after retry',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-stage-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const f=fixture(), apps=[binding(f)], store=await api.createMessageFileStore(root);
  const plan=api.deploymentPlan(f.bundle,apps,null);
  const publish=()=>api.publishMessages(store,f.bundle,apps,plan);
  const failure=Object.assign(new Error('segment disk full'),{code:'ENOSPC'});
  await withStoreWriteFailure(t,async(write,file,body,options)=>{
    if(typeof body==='string' && body.includes('saylo-message-segment/v1')){
      await write(file,body.slice(0,5),options);
      throw failure;
    }
    return write(file,body,options);
  },()=>assert.rejects(publish(),error=>error===failure));
  assert.equal(await store.current(),undefined);
  await publish();
  assert.deepEqual(await store.current(),JSON.parse(JSON.stringify(f.bundle)));
  const retention=await api.planMessageRetention(root,{complete:true,roots:[],asOf:Date.now(),graceMs:60000});
  assert.deepEqual(retention.candidates,[]);
});

test('local store publishes, reopens and rolls back on disk with the existing CAS protocol',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-v2-store-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const f=fixture(), apps=[binding(f)], store=await api.createMessageFileStore(root);
  assert.equal(await store.current(),undefined);
  const plan=api.deploymentPlan(f.bundle,apps,null);
  await api.publishMessages(store,f.bundle,apps,plan);
  const reopened=await api.createMessageFileStore(root);
  const persisted = await reopened.current();
  api.verifyBundle(persisted);
  assert.deepEqual(persisted,JSON.parse(JSON.stringify(f.bundle)));
  const state=await runtime(f,{source:bundleSource(persisted)}).prepare([f.hello]);
  assert.equal(state.t(f.hello,{name:'A'}),'Bonjour A');
  await assert.rejects(api.publishMessages(store,f.bundle,apps,plan),/Stale/);
  const next=api.optimizeSegments(f.bundle,apps).bundle;
  const until=Date.now()+60000;
  await api.publishLayout(store,f.bundle,next,apps,api.planRepartition(f.bundle,next,apps,until));
  assert.equal((await reopened.current()).release.root,next.release.root);
  await api.publishLayout(reopened,next,f.bundle,apps,api.planRepartition(next,f.bundle,apps,until));
  assert.equal((await store.current()).release.root,f.bundle.release.root);
});

test('ICU plural, rich tags and legacy formatting agree after a wire roundtrip',async()=>{
  const f=fixture();
  const catalogs=['en','fr'].map(locale=>parseCatalog(JSON.stringify({
    hello:'<strong>{name}</strong>',pay:'{n, plural, one {# book} other {# books}}'
  }),{locale,namespace:'shop',richText:{hello:['strong']}}));
  const compiled=compileMessages(registry,'en',catalogs);
  const app=runtime(compiled);
  const state=await app.prepare(Object.values(compiled.refs));
  const hydrated=runtime(compiled,{boot:JSON.parse(JSON.stringify(state.boot()))}).getSnapshot();
  const legacy=createTranslator({baseCatalogs:[catalogs[0]],translations:[catalogs[1]],locale:'fr'});
  assert.deepEqual(hydrated.tParts(compiled.refs['shop:hello'],{name:'Ada'}),legacy.tParts('shop:hello',{name:'Ada'}));
  for (const n of [0,1,3]) assert.equal(hydrated.t(compiled.refs['shop:pay'],{n}),legacy.t('shop:pay',{n}));
  assert.equal(hydrated.has(f.hello),false);
});

async function projectedPage(f,app=binding(f)) {
  const view=api.projectRoute(f.bundle,app,'/','fr');
  const boot=(await runtime(view).prepare(view.refs)).boot();
  return {app,boot,route:'/',html:'page',url:'https://test/',projection:view.evidence};
}
test('verify projected SSR under the original app and reject substituted evidence',async()=>{
  const f=fixture(),page=await projectedPage(f);
  assert.equal(api.capturePage(f.bundle,page).complete,true);
  assert.equal((await api.verifyPages(f.bundle,[page],undefined,{live:async()=>true,page:async()=>true})).passed,true);
  for(const field of Object.keys(page.projection))
    assert.throws(()=>api.capturePage(f.bundle,{...page,projection:{...page.projection,[field]:'bad'}}));
  assert.throws(()=>api.capturePage(f.bundle,{...page,app:binding(f,'other')}));
});

test('verification session bounds concurrency and reuses projected proofs',async()=>{
  const f=fixture(), page=await projectedPage(f);
  const session=api.createVerificationSession(f.bundle,[page.app]);
  const pages=Array.from({length:20},(_,i)=>({...page,url:page.url+i}));
  let active=0,peak=0;
  const checks={concurrency:3,live:async()=>true,page:async()=>{
    peak=Math.max(peak,++active);await new Promise(r=>setImmediate(r));active--;return true;
  }};
  const report=await session.verifyPages(pages,undefined,checks);
  assert.equal(peak,3);
  assert.equal((await session.verifyPages(pages,report,checks)).metrics.inherited,20);
  await assert.rejects(session.verifyPages(pages,undefined,{...checks,signal:AbortSignal.abort()}),/abort/i);
});

test('stable records isolate source positions without losing the position map',()=>{
  const build=title=>compileMessages(registry,'en',fixture(title).catalogs,new Set(),{stablePositions:true});
  const a=build('Hello {name}'),b=build('Longer greeting {name}');
  const pay=slotOf(a.refs['shop:pay'],projectId);
  const row=app=>app.bundle.release.assets.find(r=>r.slot===pay&&r.locale==='en');
  assert.equal(row(a).digest,row(b).digest);
  assert.notEqual(a.debugPositions[pay+'/en'].hash,b.debugPositions[pay+'/en'].hash);
  assert.notEqual(a.bundle.release.root,b.bundle.release.root);
  api.verifyBundle(b.bundle);
});

test('generated reference aliases, destructuring and unresolved calls produce guarded evidence',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'refs-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'locales/en'),{recursive:true});
  await mkdir(path.join(root,'src'));
  await writeFile(path.join(root,'locales/en/shop.json'),'{"hello":"Hello {name}","pay":"{amount,number}"}');
  await writeFile(path.join(root,'src/m.ts'),"import {messages as m} from 'virtual:saylo/messages'; export const {hello:h}=m.shop;");
  const file=path.join(root,'src/view.ts');
  await writeFile(file,"import {h} from './m'; view.t(h,{name:'T'});");
  const analyze=api.createMessageAnalysisSession();
  const input={root,baseLocale:'en',localesDir:'locales',includeKeys:{from:['src']},routeEntries:{format:'saylo-route-catalog-entries/v1',routes:{'/':['src/view.ts']}}};
  const f=fixture();
  const result=await analyze(input,f);
  assert.deepEqual(result.issues,[]);
  assert.deepEqual(result.evidence,api.routeEvidence(f.contract,{'/':[f.hello]}));
  const auto=await api.buildRouteAssets(f,{id:'shop',client:input,server:input,locales:['en']});
  assert.deepEqual(auto.index.routes[0].bindings,['shop:hello']);
  const prefix="import {messages} from 'virtual:saylo/messages'; const hello='pay'; ";
  const mutable=prefix+"let ref=messages.shop.hello; ";
  for(const method of [
    "const menu={[view.t(ref,{name:'T'})](){var ref=messages.shop.pay;}};",
    "class Menu {[view.t(ref,{name:'T'})](){var ref=messages.shop.pay;}}",
    "class Menu {static [view.t(ref,{name:'T'})](ref){return ref;}}"
  ]){
    await writeFile(file,mutable+method);
    const result=await api.buildRouteAssets(f,{id:'shop',client:input,server:input,locales:['en']});
    assert.deepEqual(result.index.routes[0].bindings,['shop:hello'],method);
  }
  await writeFile(file,mutable+"const menu={open(){var ref=messages.shop.pay; view.t(ref,{amount:2});}}; menu.open();");
  assert.deepEqual((await analyze(input,f)).evidence,api.routeEvidence(f.contract,{'/':[f.pay]}));
  await writeFile(file,mutable+"function title(x=view.t(ref,{name:'T'})){var ref=messages.shop.pay;} title();");
  assert.deepEqual((await analyze(input,f)).evidence,api.routeEvidence(f.contract,{'/':[f.hello]}));
  await writeFile(file,mutable+"function title(x=1){var ref=messages.shop.pay; view.t(ref,{amount:2});} title();");
  assert.deepEqual((await analyze(input,f)).evidence,api.routeEvidence(f.contract,{'/':[f.pay]}));
  await writeFile(file,mutable+"switch(view.t(ref,{name:'T'})){case 'T': const ref=messages.shop.pay; break;}");
  assert.deepEqual((await analyze(input,f)).evidence,api.routeEvidence(f.contract,{'/':[f.hello]}));
  await writeFile(file,mutable+"switch('T'){case 'T': const ref=messages.shop.pay; view.t(ref,{amount:2});}");
  assert.deepEqual((await analyze(input,f)).evidence,api.routeEvidence(f.contract,{'/':[f.pay]}));
  for(const write of [
    'ref=messages.shop.pay;', '({pay:ref}=messages.shop);', 'for(ref of [messages.shop.pay]){}',
    'ref! = messages.shop.pay;', '(ref as unknown) = messages.shop.pay;'
  ]){
    await writeFile(file,mutable+write+" const alias=ref; view.t(alias,{amount:2});");
    const scan=await analyze(input,f);
    assert.equal(scan.blocked,true,write);
    assert.ok(scan.issues.some(issue=>issue.code==='REASSIGNED_REFERENCE'),write);
    assert.equal((await api.buildRouteAssets(f,{id:'shop',client:input,server:input,locales:['en'],unresolved:'full'})).fallback,true);
  }
  await writeFile(file,mutable+"{let ref; ref=messages.shop.pay;} view.t(ref,{name:'T'});");
  assert.deepEqual((await analyze(input,f)).evidence,api.routeEvidence(f.contract,{'/':[f.hello]}));
  await writeFile(file,prefix+"const {[hello]:h}=messages.shop; view.t(h,{amount:2});");
  assert.equal((await analyze(input,f)).blocked,true);
  assert.equal((await api.buildRouteAssets(f,{id:'shop',client:input,server:input,locales:['en'],unresolved:'full'})).fallback,true);
  await writeFile(file,prefix+"const {['pay']:h}=messages.shop; view.t(h,{amount:2});");
  assert.deepEqual((await analyze(input,f)).evidence,api.routeEvidence(f.contract,{'/':[f.pay]}));
  await writeFile(file,"view.t(keys[i]);");
  assert.ok((await analyze(input,f)).issues.some(issue=>issue.code==="DYNAMIC_ACCESS"));
  assert.equal((await analyze(input,f)).blocked,true);
  assert.equal((await api.buildRouteAssets(f,{id:'shop',client:input,server:input,locales:['en'],unresolved:'full'})).fallback,true);
});

test('project migration keeps duplicate basenames and nested imports',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'project-migration-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  for(const dir of ['src/a','src/b','locales/en'])await mkdir(path.join(cwd,dir),{recursive:true});
  const write=(name,body)=>writeFile(path.join(cwd,name),body);
  await write('saylo.config.json','{"localesDir":"locales","baseLocale":"en"}');
  await write('locales/en/shop.json','{"pay":"Pay"}');
  for(const sub of ['a','b'])await write('src/'+sub+'/page.ts',"const messages=0; i18n.t('shop:pay')");
  const cli=fileURLToPath(new URL('../../typegen/dist/catalog-cli.js',import.meta.url));
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,'migrate','v2','--project','--project-id',projectId,...args],{cwd,encoding:'utf8'}));
  await write('src/typed.ts',"i18n.t!('shop:pay'); (i18n as typeof i18n).tParts('shop:pay');");
  await write('routes.json',JSON.stringify({'/':['src/a/page.ts','src/b/page.ts'],'/typed':['src/typed.ts']}));
  const {planId,routes}=run('--preview','--compare-routes','routes.json');
  assert.deepEqual(routes['/'],{before:['shop:pay'],after:['shop:pay'],matched:true});
  assert.deepEqual(routes['/typed'],{before:['shop:pay'],after:['shop:pay'],matched:true});
  run('--apply','--expect-plan',planId);
  const typed=await readFile(path.join(cwd,'saylo-v2/src/typed.ts'),'utf8');
  assert.ok(typed.includes('i18n.t!(messages["shop"]["pay"]); (i18n as typeof i18n).tParts(messages["shop"]["pay"]);'));
  for(const sub of ['a','b'])assert.match(await readFile(path.join(cwd,'saylo-v2/src/'+sub+'/page.ts'),'utf8'),/messages as _messages .*\.\.\/\.\.\/messages.mjs/);
  assert.equal(run('--rollback','--expect-plan',planId).rolledBack,true);
});

import { createLiveMessages } from '@0disoft/saylo-core/v2';
test('live runtime commits edits once and preserves the previous snapshot after invalid updates',async()=>{
  const f=fixture(),live=createLiveMessages({source:bundleSource(f.bundle),contract:f.contract,locale:'en'});
  const old=await live.prepare([f.hello]);
  let calls=0;live.subscribe(()=>calls++);
  await live.update(fixture('Updated {name}').bundle);
  assert.equal(live.getSnapshot().t(f.hello,{name:'A'}),'Updated A');
  const committed=live.getSnapshot();
  await assert.rejects(live.update(fixture('Updated {name} {newArg}').bundle));
  assert.strictEqual(live.getSnapshot(),committed);
  assert.equal(live.getSnapshot().t(f.hello,{name:'A'}),'Updated A');
  assert.equal(calls,1);
  assert.equal(old.t(f.hello,{name:'A'}),'Hello A');
  live.dispose();
});

test('only the newest live update publishes and disposal invalidates pending edits',async t=>{
  const f=fixture(),live=createLiveMessages({source:bundleSource(f.bundle),contract:f.contract,locale:'en'});
  t.after(()=>live.dispose());
  await live.prepare([f.hello]);
  const seen=[];
  const title=()=>live.getSnapshot().t(f.hello,{name:'Ada'});
  live.subscribe(()=>seen.push(title()));
  const stale=live.update(fixture('Stale {name}').bundle);
  const latest=live.update(fixture('Latest {name}').bundle);
  await Promise.all([assert.rejects(stale,/Superseded live update/),latest]);
  assert.deepEqual(seen,['Latest Ada']);
  assert.equal(title(),'Latest Ada');
  const committed=live.getSnapshot();
  const pending=live.update(fixture('Late {name}').bundle);
  live.dispose();
  await assert.rejects(pending,/Superseded live update/);
  assert.strictEqual(live.getSnapshot(),committed);
  assert.deepEqual(seen,['Latest Ada']);
});

test('verify-consumer invokes installed TypeScript against the generated declarations',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'consumer-check-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const {symlink,unlink}=await import('node:fs/promises');
  const modules=path.join(cwd,'node_modules');
  await symlink(fileURLToPath(new URL('../../../node_modules',import.meta.url)),modules,process.platform==='win32'?'junction':'dir');
  try {
    await mkdir(path.join(cwd,'locales/en'),{recursive:true});
    await writeFile(path.join(cwd,'saylo.config.json'),'{"baseLocale":"en","localesDir":"locales"}');
    await writeFile(path.join(cwd,'locales/en/shop.json'),'{"hello":"Hello {name}"}');
    await writeFile(path.join(cwd,'app.mts'),"declare const i18n:import('@0disoft/saylo-core/v2').MessageSnapshot; i18n.t('shop:hello',{name:'Ada'})");
    const cli=fileURLToPath(new URL('../../typegen/dist/catalog-cli.js',import.meta.url));
    const run=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,'migrate','v2','--project-id',projectId,'--source','app.mts',...args],{cwd,encoding:'utf8'}));
    const {planId}=run('--preview');
    run('--apply','--expect-plan',planId);
    assert.equal(run('--verify-consumer').planId,planId);
  } finally { await unlink(modules); }
});

import {createMessageSession} from '@0disoft/saylo-core/v2';
test('navigation rejects a corrupt segment without committing or caching it and retries the same route',async t=>{
  const f=fixture(), physical=bundleSource(f.bundle);
  const french=f.bundle.release.assets.find(row=>row.locale==='fr' && row.slot===slotOf(f.pay,projectId)).segment;
  let reads=0;
  const source={...physical,async load(id,signal){
    const segment=await physical.load(id,signal);
    if(id===french && ++reads===1)return {...segment,records:{}};
    return segment;
  }};
  const session=await createMessageSession({route:'/',locale:'en',resolve:async route=>({
    source,contract:f.contract,refs:[route==='/'?f.hello:f.pay]
  })});
  t.after(()=>session.dispose());
  const initial=session.getSnapshot(), before=session.stats(), seen=[];
  session.subscribe(()=>seen.push(session.getSnapshot()));
  await assert.rejects(session.navigate('/pay','fr'),/Invalid cached segment/);
  assert.strictEqual(session.getSnapshot(),initial);
  assert.equal(initial.t(f.hello,{name:'Ada'}),'Hello Ada');
  const failed=session.stats();
  assert.equal(failed.route,'/');
  assert.equal(failed.locale,'en');
  assert.equal(failed.entries,before.entries);
  assert.equal(failed.bytes,before.bytes);
  assert.deepEqual(seen,[]);
  const next=await session.navigate('/pay','fr');
  assert.equal(reads,2);
  assert.equal(seen.length,1);
  assert.strictEqual(seen[0],next);
  assert.equal(session.stats().route,'/pay');
  assert.equal(next.resolution(f.pay).locale,'fr');
  assert.equal(next.has(f.hello),false);
});

test('navigation started by an abort listener supersedes the request that triggered it',async t=>{
  const f=fixture(), gate=Promise.withResolvers();
  let latest;
  const session=await createMessageSession({route:'/',locale:'fr',async resolve(route,locale,signal){
    if(route==='/first')signal.addEventListener('abort',()=>{
      latest=session.navigate('/latest','en');
    },{once:true});
    if(route==='/second')await gate.promise;
    return {contract:f.contract,source:bundleSource(f.bundle),refs:[f.hello]};
  }});
  t.after(()=>session.dispose());
  const published=[];
  session.subscribe(()=>published.push(session.stats().route));
  const first=assert.rejects(session.navigate('/first'),{name:'AbortError'});
  const second=assert.rejects(session.navigate('/second'),{name:'AbortError'});
  await latest;
  gate.resolve();
  await Promise.all([first,second]);
  assert.deepEqual(published,['/latest']);
  assert.equal(session.stats().route,'/latest');
  assert.equal(session.getSnapshot().locale,'en');
});

test('navigation reuses prefetched segments, aborts superseded work and retains the last good page',async()=>{
  const f=fixture(), gate=Promise.withResolvers();
  const session=await createMessageSession({route:'/',locale:'fr',maxEntries:4,async resolve(route,locale){
    if(route==='bad') throw Error('offline');
    if(route==='slow')await gate.promise;
    const view=api.projectRoute(f.bundle,binding(f),route==='slow'?'/':route,locale);
    return {...view,source:bundleSource(view.bundle)};
  }});
  await session.prefetch('/pay');
  const stale=assert.rejects(session.navigate('slow'),/abort/i);
  await session.navigate('/pay');
  gate.resolve();await stale;
  assert.equal(session.stats().hits,2);
  await assert.rejects(session.navigate('bad'));
  assert.ok(session.getSnapshot().has(f.pay));
  await session.setLocale('en');
  assert.equal(session.getSnapshot().locale,'en');
  session.dispose();assert.equal(session.stats().bytes,0);
});

test('weighted compressed budgets preserve warm caches and flag unsatisfiable limits',()=>{
  const f=fixture(),apps=[binding(f)];
  for(const compression of ['brotli','gzip','raw']){
    const budget={compression,locales:{fr:1},routes:{'/':3},changeCost:100000};
    const result=api.optimizeDelivery(f.bundle,apps,budget,f.bundle);
    assert.equal(result.before.warmBytes,0);
    assert.equal(result.before.requests,8);
    assert.equal(result.selected,false);
    assert.equal(api.optimizeDelivery(f.bundle,apps,{...budget,maxRequests:1}).passed,false);
  }
});

test('v2 deployment CLI validates the plan before publishing a receipt',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'messages-cli-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const f=fixture();
  await writeFile(path.join(cwd,'bundle.json'),JSON.stringify(f.bundle));
  await writeFile(path.join(cwd,'apps.json'),JSON.stringify([binding(f)]));
  await mkdir(path.join(cwd,'store'));
  const cli=fileURLToPath(new URL('../dist/catalog-promotion-cli.js',import.meta.url));
  const run=(cmd,...args)=>JSON.parse(execFileSync(process.execPath,[cli,'v2',cmd,'--store','store','--apps','apps.json','--bundle','bundle.json',...args],{cwd,encoding:'utf8',stdio:'pipe'}));
  const plan=run('plan');
  assert.throws(()=>run('publish','--expect-plan','0'.repeat(64)));
  const receipt=run('publish','--expect-plan',plan.planId);
  const next=fixture('Next {name}');
  await writeFile(path.join(cwd,'next.json'),JSON.stringify(next.bundle));
  const journal=(cmd,...args)=>JSON.parse(execFileSync(process.execPath,[cli,'v2',cmd,'--store','store','--apps','apps.json','--bundle','next.json',...args],{cwd,encoding:'utf8',stdio:'pipe'}));
  assert.equal(receipt.after,f.bundle.release.root);
  assert.equal(run('verify').passed,true);
  const id=journal('plan').planId;
  assert.equal(journal('deploy','--expect-plan',id).job.phase,'verified');
  assert.equal(journal('resume','--expect-plan',id).job.phase,'verified');
  assert.equal(journal('status','--job',id).installed,true);
  assert.equal(journal('rollback-plan','--job',id).plan.root,f.bundle.release.root);
});

test('retention protects shared segments, pinned and active roots and rechecks inventory before deletion',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'retention-v2-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const store=await api.createMessageFileStore(cwd);
  const first=fixture(),next=fixture('Changed {name}');
  const apps=[binding(first)];
  await api.publishMessages(store,first.bundle,apps,api.deploymentPlan(first.bundle,apps,null));
  await api.publishMessages(store,next.bundle,apps,api.deploymentPlan(next.bundle,apps,first.bundle.release.root));
  const policy={complete:true,roots:[],asOf:Date.now(),graceMs:0};
  await assert.rejects(api.planMessageRetention(cwd,{...policy,complete:false}));
  assert.equal((await api.planMessageRetention(cwd,{...policy,roots:[first.bundle.release.root]})).candidates.length,0);
  const plan=await api.planMessageRetention(cwd,policy);
  assert.ok(plan.reclaimableBytes>0);
  await store.retain(next.bundle.release.root,Date.now()+60000);
  await assert.rejects(api.applyMessageRetention(cwd,policy,plan.planId),/changed/);
  const accepted=await api.planMessageRetention(cwd,policy);
  const applied=await api.applyMessageRetention(cwd,policy,accepted.planId);
  assert.equal(applied.removed,accepted.candidates.length);
  assert.equal((await store.current()).release.root,next.bundle.release.root);
  assert.equal((await api.planMessageRetention(cwd,policy)).candidates.length,0);
});

test('Vite dev server transforms the live module and sends validated updates',async t=>{
  const {createServer}=await import('vite');
  const root=await mkdtemp(path.join(tmpdir(),'message-hmr-'));
  const config=path.join(root,'saylo.config.json'),file=path.join(root,'locales/en/shop.json');
  await mkdir(path.dirname(file),{recursive:true});
  await writeFile(config,JSON.stringify({baseLocale:'en',localesDir:'locales'}));
  const save=hello=>writeFile(file,JSON.stringify({hello,pay:'{amount, number}'}));
  await save('Before');
  const server=await createServer({root,configFile:false,plugins:[api.sayloMessages(config,registry)],
    server:{middlewareMode:true,hmr:{port:0},ws:false},optimizeDeps:{noDiscovery:true},logLevel:'silent'});
  t.after(async()=>{await server.close();await rm(root,{recursive:true,force:true});});
  const mod=await server.transformRequest('virtual:saylo/messages');
  assert.match(mod.code,/developmentBundle/);
  assert.match(mod.code,/connectMessages/);
  const delivered=Promise.withResolvers();
  const event='saylo:messages:'+registry.projectId;
  const client=server.environments.client;
  const send=client.hot.send.bind(client.hot);
  t.mock.method(client.hot,'send',(...args)=>{
    if(args[0]===event)delivered.resolve(args[1]);
    else if(args[0]?.event===event)delivered.resolve(args[0].data);
    return send(...args);
  });
  await save('After');
  server.watcher.emit('change',file);
  const timeout=setTimeout(()=>delivered.reject(Error('No HMR notification')),8000);
  t.after(()=>clearTimeout(timeout));
  const update=await delivered.promise;
  assert.ok(update.bundle,update.error);
  api.verifyBundle(update.bundle);
});

test('delivery includes actual policy fallback and rejects unavailable approvals',()=>{
  const f=fixture(),app=binding(f),slot=app.client.routes['/'][0];
  const budget={locales:{'fr-CA':1},policies:{[slot]:{'fr-CA':{locales:['fr']}}}};
  const result=api.optimizeDelivery(f.bundle,[app],budget);
  assert.equal(result.before.peakRequests,2);
  assert.equal(result.policyDigest,digest(budget.policies));
  assert.equal(result.before.breakdown.find(r=>r.route==='/').fallbacks,1);
  budget.policies[slot]['fr-CA'].approvedOnly=true;
  assert.throws(()=>api.optimizeDelivery(f.bundle,[app],budget),/eligible/);
});

test('a foreground navigation keeps a shared load alive after prefetch cancellation',async()=>{
  const {createMessageSession}=await import('@0disoft/saylo-core/v2');
  const f=fixture(), physical=bundleSource(f.bundle), gate=Promise.withResolvers();
  let requests=0;
  const source={...physical,async load(id,signal){
    requests++;
    if(requests>1)await gate.promise;
    signal.throwIfAborted();
    return physical.load(id,signal);
  }};
  const session=await createMessageSession({route:'/',locale:'en',resolve:async()=>({contract:f.contract,refs:[f.hello],source})});
  const controller=new AbortController();
  const background=session.prefetch('/','fr',controller.signal);
  const next=session.navigate('/','fr');
  await new Promise(resolve=>setImmediate(resolve));
  controller.abort();
  await assert.rejects(background,{name:'AbortError'});
  gate.resolve();
  assert.equal((await next).t(f.hello,{name:'A'}),'Bonjour A');
  assert.equal(requests,2);
  session.dispose();
});

test('only the last cancelled consumer aborts a shared segment and late data stays out of cache',async t=>{
  const f=fixture(), physical=bundleSource(f.bundle);
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const french=f.bundle.release.assets.find(row=>row.locale==='fr' && row.slot===slotOf(f.hello,projectId)).segment;
  let reads=0;
  const source={...physical,async load(id,signal){
    if(id===french && ++reads===1){
      started.resolve(signal);
      await release.promise;
    }
    return physical.load(id,signal);
  }};
  const session=await createMessageSession({route:'/',locale:'en',
    resolve:async()=>({contract:f.contract,refs:[f.hello],source})});
  t.after(()=>{release.resolve();session.dispose();});
  const initial=session.getSnapshot(), before=session.stats();
  const background=new AbortController(), foreground=new AbortController();
  const prefetch=session.prefetch('/','fr',background.signal);
  const navigation=session.navigate('/','fr',foreground.signal);
  const signal=await started.promise;
  foreground.abort();
  await assert.rejects(navigation,{name:'AbortError'});
  assert.equal(signal.aborted,false);
  assert.equal(reads,1);
  background.abort();
  await assert.rejects(prefetch,{name:'AbortError'});
  assert.equal(signal.aborted,true);
  release.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.strictEqual(session.getSnapshot(),initial);
  assert.equal(session.stats().entries,before.entries);
  assert.equal(session.stats().bytes,before.bytes);
  const next=await session.navigate('/','fr');
  assert.equal(next.t(f.hello,{name:'Ada'}),'Bonjour Ada');
  assert.equal(reads,2);
});

test('bounded batch projections isolate cached results and scoped modules omit unrelated keys',async()=>{
  const f=fixture(),app=binding(f),p=api.createRouteProjector(f.bundle,app,1);
  const [view]=p.batch([{route:'/',locale:'fr'}]);
  assert.throws(()=>{view.refs.length=0;},TypeError);
  assert.deepEqual(p.project('/','fr'),api.projectRoute(f.bundle,app,'/','fr'));
  p.project('/pay','en');
  assert.equal(p.size(),1);
  const scoped=api.scopedBindings(f,['shop:hello']);
  const module=await import('data:text/javascript,'+encodeURIComponent(scoped.code));
  assert.deepEqual(module.messages.shop,{hello:f.hello});
  assert.deepEqual(module.contract.slots,app.client.routes['/']);
  assert.throws(()=>api.scopedBindings(f,['shop:bad']));
});

test('shared source facts retain optional access locations and destructured shadowing',async()=>{
  const {messageFacts,sourceTrees}=await import('@0disoft/saylo-typegen/v2');
  const source="const run=({i18n})=>i18n?.t('shop:pay')";
  const facts=messageFacts(sourceTrees(source,'a.ts'));
  assert.ok(facts.shadows.has('i18n'));
  assert.equal(facts.accesses[0].callee,'i18n.t');
  assert.equal(source.slice(facts.accesses[0].start,facts.accesses[0].end),"'shop:pay'");
});

test('script-only migration reports call diagnostics at original component positions',async()=>{
  const {migrateMessageSource}=await import('@0disoft/saylo-typegen/v2');
  for(const [file,prefix,end,line,column] of [
    ['a.vue','<template/>\n<script setup>','</script>',2,15],
    ['a.svelte','<script>\r\n  ','</script>',2,3],
    ['a.astro','---\n','\n---\n<p/>',2,1]
  ]){
    const result=migrateMessageSource(file,prefix+'i18n.t(key)'+end,new Set(),'i18n','./messages.mjs');
    assert.deepEqual(result.diagnostics,[{file,line,column,code:'DYNAMIC_MESSAGE_KEY',expression:'i18n.t(key'}]);
    assert.deepEqual(result.manual,[file+':'+prefix.length+' DYNAMIC_MESSAGE_KEY']);
  }
});

test('migration preview reports ambiguous literals and dynamic keys once in either order',async t=>{
  const {spawnSync}=await import('node:child_process');
  const cwd=await mkdtemp(path.join(tmpdir(),'saylo-mixed-diagnostics-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  await mkdir(path.join(cwd,'locales/en'),{recursive:true});
  await writeFile(path.join(cwd,'saylo.config.json'),'{"localesDir":"locales","baseLocale":"en"}');
  await writeFile(path.join(cwd,'locales/en/shop.json'),'{"pay":"Pay"}');
  const cli=fileURLToPath(new URL('../../typegen/dist/catalog-cli.js',import.meta.url));
  const env={...process.env,NODE_PATH:fileURLToPath(new URL('../../../node_modules',import.meta.url))};
  const literal="{{ i18n.t('shop:\\u0070ay') }}",dynamic='{{ i18n.t(key) }}';
  for(const calls of [[literal,dynamic],[dynamic,literal]]){
    const source='<template>'+calls.join('\n')+'</template>';
    await writeFile(path.join(cwd,'a.vue'),source);
    const result=spawnSync(process.execPath,[cli,'migrate','v2','--project-id',projectId,
      '--templates','--source','a.vue','--preview'],{cwd,encoding:'utf8',env});
    assert.equal(result.status,1,result.stderr);
    const {manual,diagnostics}=JSON.parse(result.stdout);
    assert.equal(manual.length,2);
    assert.deepEqual(diagnostics.map(d=>d.code),calls.map(c=>c===literal?'AMBIGUOUS_TEMPLATE_SCOPE':'DYNAMIC_MESSAGE_KEY'));
    assert.equal(diagnostics[calls.indexOf(literal)].expression,'a.vue: ambiguous literal at '+source.indexOf("i18n.t('"));
    assert.equal(diagnostics[calls.indexOf(dynamic)].line,calls.indexOf(dynamic)+1);
  }
});

test('template migration validates Vue and Svelte and refuses ambiguous scopes',async()=>{
  const {migrateMessageSource}=await import('@0disoft/saylo-typegen/v2');
  const convert=(file,source)=>migrateMessageSource(path.resolve(file),source,new Set(['shop:pay']),'i18n','./messages.mjs',true);
  for(const [file,source] of [['a.vue',"<template>{{ i18n.t('shop:pay') }}</template>"],['a.svelte',"<p>{i18n.t('shop:pay')}</p>"]]){
    const result=convert(file,source);
    assert.deepEqual(result.manual,[]);
    assert.match(result.text,/import \{ messages \}/);
    assert.ok(result.text.includes('messages["shop"]["pay"]'));
  }
  assert.ok(convert('a.vue',`<template><p v-for="i18n in list">{{i18n.t('shop:pay')}}</p></template>`).manual.length);
});

test('Vue migration preserves translation calls inside dynamic directive arguments',async()=>{
  const {migrateMessageSource,checkTemplate}=await import('@0disoft/saylo-typegen/v2');
  for(const directive of [':[prop]','v-bind:[prop]','@[event]','v-on:[event]']){
    const source='<template><button '+directive+'="i18n.t(\'shop:pay\')">OK</button></template>';
    const result=migrateMessageSource('a.vue',source,new Set(['shop:pay']),'i18n','./messages.mjs',true);
    assert.deepEqual(result.manual,[]);
    assert.ok(result.text.includes(directive+'="i18n.t(messages[&quot;shop&quot;][&quot;pay&quot;])"'));
    assert.deepEqual(checkTemplate('a.vue',result.text).calls.map(call=>call.parts),[['messages','shop','pay']]);
  }
});

test('template migration keeps imports inside a trailing script after earlier replacements',async()=>{
  const {migrateMessageSource,checkTemplate}=await import('@0disoft/saylo-typegen/v2');
  for(const [file,markup,opening] of [
    ['a.vue',"<template><p>{{i18n.t('shop:pay')}}</p></template>",'<script setup>'],
    ['a.svelte',"<p>{i18n.t('shop:pay')}</p>",'<script>']
  ]){
    const script="const label = i18n.t('shop:pay');";
    const source=markup+'\n'+opening+script+'</script>';
    const result=migrateMessageSource(file,source,new Set(['shop:pay']),'i18n','./messages.mjs',true);
    assert.deepEqual(result.manual,[]);
    const converted=text=>text.replace("'shop:pay'",'messages["shop"]["pay"]');
    assert.ok(result.text.startsWith(converted(markup)+'\n'+opening));
    assert.ok(result.text.endsWith(converted(script)+'</script>'));
    assert.ok(checkTemplate(file,result.text).imports.some(row=>row.importing && row.id==='messages' && row.spec==='./messages.mjs'));
  }
});

test('template imports are live even when a comment contains a script example',async()=>{
  const {migrateMessageSource,checkTemplate}=await import('@0disoft/saylo-typegen/v2');
  const comment='<!-- <script setup>example</script> -->';
  for(const [file,markup] of [['a.vue',"<template>{{i18n.t('shop:pay')}}</template>"],['a.svelte',"<p>{i18n.t('shop:pay')}</p>"]]){
    const result=migrateMessageSource(file,comment+'\n'+markup,new Set(['shop:pay']),'i18n','./messages.mjs',true);
    assert.deepEqual(result.manual,[]);
    assert.ok(result.text.includes(comment));
    assert.ok(result.text.includes('messages["shop"]["pay"]'));
    assert.ok(checkTemplate(file,result.text).imports.some(row=>row.importing && row.id==='messages' && row.spec==='./messages.mjs'));
  }
});

test('incremental compiler reuses unaffected namespaces and deltas reject stale clients',async()=>{
  const {createIncrementalCompiler,messageDelta,applyMessageDelta}=await import('@0disoft/saylo-core/v2');
  const other=parseCatalog('{"a":"B"}',{locale:'en',namespace:'other'});
  const doc={...registry,entries:[...registry.entries,{key:'other:a',messageId:digest('a')}]};
  const cache=createIncrementalCompiler();
  const first=cache.compile(doc,'en',[...fixture().catalogs,other]);
  const files=[...fixture('Hey {name}').catalogs,other];
  const after=cache.compile(doc,'en',files);
  assert.equal(cache.reused(),1);
  assert.deepEqual(after.bundle,compileMessages(doc,'en',files).bundle);
  const delta=messageDelta(first.bundle,after.bundle);
  assert.equal(Object.keys(delta.segments).length,1);
  assert.deepEqual(applyMessageDelta(first.bundle,delta),after.bundle);
  assert.throws(()=>applyMessageDelta(after.bundle,delta),/parent/);
});

test('v2 review selects changed route slots and refuses stale ABI or contract evidence',async()=>{
  const {routeReviewChanges,routeReviewKeys}=await import('@0disoft/saylo-typegen/v2');
  const a=fixture(),b=fixture('Hallo {name}');
  const diff=routeReviewChanges(b,binding(b).client,a,binding(a).client);
  assert.deepEqual([...routeReviewKeys(b,diff,['/'])],['shop:hello']);
  assert.deepEqual([...routeReviewKeys(a,routeReviewChanges(a,binding(a).client,a,binding(a).client),['/'])],[]);
  assert.throws(()=>routeReviewKeys(b,{...diff,contract:'x'},['/']),/stale/);
  assert.throws(()=>routeReviewKeys(b,{...diff,routes:{'/':['x']}},['/']),/stale/);
});

test('live verification checks actual manifest, segment and SSR boot responses',async t=>{
  const {createServer}=await import('node:http');
  const f=fixture(),app=binding(f),state=await runtime(f).prepare([f.hello]);
  let htmlReads=0;
  const page=()=>'<script type="application/json" id="saylo-boot">'+JSON.stringify(state.boot())+'</script>';
  const manifest='releases/'+f.bundle.release.root+'/manifest.json';
  const server=createServer((req,res)=>{
    const file=req.url.slice(1);
    const origin='http://127.0.0.1:'+server.address().port+'/';
    if(file==='sitemap.xml'){
      res.setHeader('Content-Type','application/xml');
      return res.end('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml"><url><loc>'+origin+'</loc><xhtml:link rel="alternate" hreflang="fr" href="'+origin+'"/></url></urlset>');
    }
    if(file==='bare'){
      htmlReads++;
      res.setHeader('Content-Type','text/html');
      return res.end(page());
    }
    if(!file){
      htmlReads++;
      res.setHeader('Content-Type','text/html');
      return res.end('<html lang="fr"><head><link rel="canonical" href="'+origin+'"><link rel="alternate" hreflang="fr" href="'+origin+'"></head><script type="application/json" id="saylo-boot">'+JSON.stringify(state.boot())+'</script>');
    }
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(file==='current.json'?{manifest}:file===manifest?f.bundle.release:f.bundle.segments[file.slice(0,-5)]));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  const options={seo:true,directory:'http://127.0.0.1:'+server.address().port+'/',pages:[{app:'shop',route:'/',url:'/',locale:'fr'}]};
  const report=await api.verifyLiveMessages(f.bundle,[app],options);
  assert.equal(report.seo.auditedPages,1);
  assert.deepEqual(report.seo.issues,[]);
  assert.ok(report.passed && report.pages[0].complete);
  assert.equal(htmlReads,1);
  const {createHash}=await import('node:crypto');
  const check={...options,seo:false,pages:[{...options.pages[0],url:'/bare',htmlSha256:createHash('sha256').update(page()).digest('hex')}]};
  const previous=await api.verifyLiveMessages(f.bundle,[app],check);
  const cached=await api.verifyLiveMessages(f.bundle,[app],{...check,reuse:{maxAgeMs:60000,previous}});
  assert.equal(cached.inherited.length,1);
  assert.equal(htmlReads,2);
  await api.verifyLiveMessages(f.bundle,[app],{...check,reuse:{maxAgeMs:0,previous}});
  assert.equal(htmlReads,3);
  await assert.rejects(api.verifyLiveMessages(f.bundle,[app],check,AbortSignal.abort()),{name:'AbortError'});
  const store=await mkdtemp(path.join(tmpdir(),'saylo-proof-'));
  t.after(()=>rm(store,{recursive:true,force:true}));
  const id=api.deploymentPlan(f.bundle,[app],null).planId;
  await api.runDeployment(store,f.bundle,[app],id,{live:options});
  const proof=await api.deploymentReport(store,id,[app]);
  assert.equal(proof.verification,'live');
  assert.equal(proof.summary.checked,1);
  assert.equal(proof.summary.seo,'passed');
  assert.equal(proof.summary.auditedPages,1);
  options.pages[0].locale='en';
  await assert.rejects(api.verifyLiveMessages(f.bundle,[app],options),/locale/);
});

test('journal resumes after staging and pointer commit, refuses stale replay and prepares rollback',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-job-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const a=fixture(),b=fixture('Updated {name}'),apps=[binding(a)];
  const first=api.deploymentPlan(a.bundle,apps,null);
  const stop=phase=>({progress:p=>{if(p===phase)throw Error('interrupted')}});
  await assert.rejects(api.runDeployment(root,a.bundle,apps,first.planId,stop('staged')),/interrupted/);
  assert.equal((await api.deploymentStatus(root,first.planId)).job.phase,'staged');
  await api.runDeployment(root,a.bundle,apps,first.planId);
  const next=api.deploymentPlan(b.bundle,apps,first.root);
  await assert.rejects(api.runDeployment(root,b.bundle,apps,next.planId,stop('committed')),/interrupted/);
  const resumed=await api.runDeployment(root,b.bundle,apps,next.planId);
  assert.equal(resumed.job.phase,'verified');
  const report=await api.deploymentReport(root,next.planId,apps);
  assert.equal(report.verification,'contract-only');
  assert.equal(report.rollback.available,true);
  assert.deepEqual(report.routes,[{app:'shop',route:'/'}]);
  assert.equal(report.changes.length,1);
  await assert.rejects(api.deploymentReport(root,next.planId,[]),/mismatch/);
  assert.equal((await api.deploymentRollback(root,next.planId,apps)).plan.root,first.root);
  await assert.rejects(api.runDeployment(root,a.bundle,apps,first.planId),/Stale/);
});

test('retention protects journaled rollbacks and recovers both sides of the delete boundary',async t=>{
  const {rename,realpath}=await import('node:fs/promises');
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'job-retention-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const a=fixture(),b=fixture('Next {name}'),apps=[binding(a)];
  await api.runDeployment(root,a.bundle,apps,api.deploymentPlan(a.bundle,apps,null).planId);
  await api.runDeployment(root,b.bundle,apps,api.deploymentPlan(b.bundle,apps,a.bundle.release.root).planId);
  const policy={complete:true,roots:[],asOf:Date.now(),graceMs:0,rollbackMs:60000};
  assert.equal((await api.planMessageRetention(root,policy)).candidates.length,0);
  for(const committed of [false,true]){
    const {planId,...body}=await api.planMessageRetention(root,{...policy,asOf:Date.now(),rollbackMs:0});
    assert.ok(body.candidates.length);
    const dir=path.join(root,'.retention-'+planId);
    await mkdir(dir);
    await writeFile(path.join(dir,committed?'committed.json':'moving.json'),JSON.stringify(body));
    for(const [i,file] of body.candidates.entries())await rename(path.join(root,file),path.join(dir,String(i)));
    const result=await api.recoverMessageRetention(root,planId);
    assert.equal(result.action,committed?'deleted':'restored');
    assert.equal(result.count,body.candidates.length);
  }
  assert.equal((await api.createMessageFileStore(root).then(s=>s.current())).release.root,b.bundle.release.root);
});

test('a resumed publication cannot silently drop required live verification',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'live-journal-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const a=fixture(),apps=[binding(a)],id=api.deploymentPlan(a.bundle,apps,null).planId;
  await assert.rejects(api.runDeployment(root,a.bundle,apps,id,{
    live:{directory:'https://example.invalid/'},progress:p=>{if(p==='committed')throw Error('pause');}
  }),/pause/);
  await assert.rejects(api.runDeployment(root,a.bundle,apps,id),/Live checks changed/);
  assert.equal((await api.deploymentStatus(root,id)).job.phase,'committed');
});

test('multiple production scopes emit a single directory and separate bindings',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-scopes-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const config=path.join(root,'saylo.config.json');
  await mkdir(path.join(root,'locales/en'),{recursive:true});
  await writeFile(config,JSON.stringify({baseLocale:'en',localesDir:'locales'}));
  await writeFile(path.join(root,'locales/en/shop.json'),'{"hello":"Hi","pay":"Pay"}');
  const entry=path.join(root,'index.js');
  await writeFile(entry,"export const a=()=>import('virtual:saylo/messages/home'); export const b=()=>import('virtual:saylo/messages/pay');");
  const result=await build({root,configFile:false,logLevel:'silent',plugins:[api.sayloMessages(config,registry,{home:['shop:hello'],pay:['shop:pay']})],
    build:{write:false,rollupOptions:{input:entry,preserveEntrySignatures:'strict'}}});
  assert.equal(result.output.filter(x=>x.fileName==='saylo/release.json').length,1);
  const chunks=result.output.filter(x=>x.type==='chunk'&&x.isDynamicEntry);
  assert.equal(chunks.length,2);
  for(const chunk of chunks)assert.equal(registry.entries.filter(e=>chunk.code.includes(e.messageId)).length,1);
});

test('migration isolates lexical and var declarations in class static blocks',async()=>{
  const {migrateMessageSource}=await import('@0disoft/saylo-typegen/v2');
  for(const kind of ['const','var']){
    const block=`static { ${kind} i18n=other; i18n.t('shop:pay'); }`;
    const source=`class C { ${block} static { i18n.t('shop:pay'); } }\ni18n.t('shop:pay');`;
    const result=migrateMessageSource('app.ts',source,new Set(['shop:pay']),'i18n','./messages.mjs');
    assert.ok(result.text.includes(block));
    assert.equal(result.text.split('i18n.t(messages["shop"]["pay"])').length-1,2);
    assert.deepEqual(result.diagnostics.map(d=>d.code),['SHADOWED_BINDING']);
  }
});

test('migration resolves TypeScript parameter properties and their defaults in constructor scope',async()=>{
  const {migrateMessageSource}=await import('@0disoft/saylo-typegen/v2');
  const migrate=source=>migrateMessageSource('app.ts',source,new Set(['shop:pay']),'i18n','./messages.mjs');
  for(const param of ['private i18n: Other','public readonly i18n: Other = other']){
    const inner="class C { constructor("+param+") { i18n.t('shop:pay'); } }";
    const result=migrate(inner+"\ni18n.t('shop:pay');");
    assert.ok(result.text.includes(inner));
    assert.ok(result.text.endsWith('i18n.t(messages["shop"]["pay"]);'));
    assert.deepEqual(result.diagnostics.map(d=>d.code),['SHADOWED_BINDING']);
  }
  const body="var i18n = other; i18n.t('shop:pay');";
  const result=migrate("class C { constructor(private label = i18n.t('shop:pay')) { "+body+" } }");
  assert.ok(result.text.includes('private label = i18n.t(messages["shop"]["pay"])'));
  assert.ok(result.text.includes(body));
  assert.deepEqual(result.diagnostics.map(d=>d.code),['SHADOWED_BINDING']);
});

test('migration avoids decoded identifier collisions at module and nested call sites',async()=>{
  const {migrateMessageSource}=await import('@0disoft/saylo-typegen/v2');
  const source="const mess\\u0061ges = {}; function pay(_mess\\u{61}ges){ return i18n.t('shop:pay'); }";
  const result=migrateMessageSource('app.mjs',source,new Set(['shop:pay']),'i18n','./messages.mjs');
  assert.deepEqual(result.manual,[]);
  assert.ok(result.text.includes('import { messages as __messages }'));
  assert.ok(result.text.includes('return i18n.t(__messages["shop"]["pay"])'));
  execFileSync(process.execPath,['--input-type=module','--check'],{input:result.text});
});

test('migration keeps nested bindings separate from global translation calls',async()=>{
  const {migrateMessageSource}=await import('@0disoft/saylo-typegen/v2');
  const inner="function show(){ const i18n={t:k=>k}; return i18n.t('shop:pay') }";
  const result=migrateMessageSource('app.ts',inner+"\ni18n.t('shop:pay')",new Set(['shop:pay']),'i18n','./messages.mjs');
  assert.ok(result.text.includes(inner));
  assert.ok(result.text.includes('i18n.t(messages["shop"]["pay"])'));
  assert.equal(result.diagnostics[0].code,'SHADOWED_BINDING');
  assert.equal(result.diagnostics[0].line,1);
  const own="const i18n={t:k=>k}; i18n.t('shop:pay')";
  assert.equal(migrateMessageSource('app.ts',own,new Set(['shop:pay']),'i18n','./messages.mjs').text,own);
});

test('fresh execution after rollback preserves history and cancelled staging releases retention',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'job-replay-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const a=fixture(),b=fixture('Next {name}'),apps=[binding(a)];
  const run=(f,from,options)=>api.runDeployment(root,f.bundle,apps,api.deploymentPlan(f.bundle,apps,from?.bundle.release.root??null).planId,options);
  await run(a);
  const first=await run(b,a);
  await run(a,b);
  await assert.rejects(run(b,a),/Stale/);
  const executionId=api.newExecutionId();
  await assert.rejects(run(b,a,{executionId,progress:p=>{if(p==='staging')throw Error('pause')}}),/pause/);
  const result=await api.cancelDeployment(root,executionId,first.job.plan.planId);
  assert.equal(result.phase,'cancelled');
  await assert.rejects(run(b,a,{executionId}),/Closed/);
  await api.planMessageRetention(root,{complete:true,roots:[],asOf:Date.now(),graceMs:60000});
  const again=await run(b,a,{executionId:api.newExecutionId()});
  assert.notEqual(first.job.executionId,again.job.executionId);
  assert.equal(again.job.plan.planId,first.job.plan.planId);
});

test('review distinguishes text changes, dependent translations and source offsets',async()=>{
  const {routeReviewImpact}=await import('@0disoft/saylo-typegen/v2');
  const a=fixture(),b=fixture('A longer greeting {name}');
  const {changes,evidence}=routeReviewImpact(b,binding(b).client,a,binding(a).client,['ko']);
  assert.deepEqual(evidence.routes['/pay'],[]);
  assert.deepEqual(changes.filter(c=>c.route==='/').map(c=>c.reason).sort(),['missing','review','source']);
  const same=routeReviewImpact(a,binding(a).client,a,binding(a).client);
  assert.deepEqual(same.changes,[]);
});

test('incremental inspection reparses only one of 100 files and invalidates base changes',async t=>{
  const {createMessageBuildSession,buildMessageProject}=await import('@0disoft/saylo-typegen/v2');
  const root=await mkdtemp(path.join(tmpdir(),'saylo-incremental-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=path.join(root,'saylo.config.json');
  await writeFile(file,JSON.stringify({baseLocale:'en',localesDir:'locales'}));
  const entries=[];
  for(const locale of ['en','fr']){
    await mkdir(path.join(root,'locales',locale),{recursive:true});
    for(let i=0;i<50;i++){
      const key='n'+i+':x';
      if(locale==='en')entries.push({key,messageId:digest(key)});
      await writeFile(path.join(root,'locales',locale,'n'+i+'.json'),'{"x":"old"}');
    }
  }
  const reg={...registry,entries},session=createMessageBuildSession(file,projectId,reg);
  const a=await session.build();
  const changed=path.join(root,'locales/fr/n4.json');
  await writeFile(changed,'{"x":"new"}');
  const b=await session.build(changed);
  assert.deepEqual(session.stats(),{files:100,parsed:1,reusedNamespaces:49});
  assert.equal(a.bindings,b.bindings);
  assert.deepEqual(b.bundle,(await buildMessageProject(file,projectId,reg)).bundle);
  const base=path.join(root,'locales/en/n4.json');
  await writeFile(base,'{"x":"{name}"}');
  await writeFile(changed,'{"x":"Salut {name}"}');
  const batch=session.enqueue(base);
  assert.equal(batch,session.enqueue(changed));
  const indexed=await batch;
  assert.equal(session.stats().parsed,2);
  assert.deepEqual(indexed.bundle,(await buildMessageProject(file,projectId,reg)).bundle);
  const updated=await session.build();
  assert.notEqual(updated.bindings,b.bindings);
  await writeFile(base,'{"x":"No parameters"}');
  await assert.rejects(buildMessageProject(file,projectId,reg));
  await assert.rejects(session.build());
});

test('sparse metadata patches round-trip removals, reject stale parents and corrupt roots',async()=>{
  const {messagePatch,applyMessagePatch}=await import('@0disoft/saylo-core/v2');
  const a=fixture(),b=compileMessages(registry,'en',a.catalogs.slice(0,1));
  const p=messagePatch(a.bundle,b.bundle);
  assert.equal(p.removedAddresses.length,2);
  assert.deepEqual(applyMessagePatch(a.bundle,p),b.bundle);
  assert.throws(()=>applyMessagePatch(b.bundle,p),/parent/);
  assert.throws(()=>applyMessagePatch(a.bundle,{...p,nextRoot:'bad'}),/root/);
  assert.deepEqual(applyMessagePatch(b.bundle,messagePatch(b.bundle,a.bundle)),a.bundle);
});

test('message subscribers ignore unrelated locales and react to changes and disposal',async()=>{
  const {messageSelection,createLiveMessages}=await import('@0disoft/saylo-core/v2');
  const a=fixture(),b=fixture('Hey {name}');
  const live=createLiveMessages({source:bundleSource(a.bundle),contract:a.contract,locale:'en'});
  await live.prepare([a.hello,a.pay]);
  const selection=messageSelection(live,a.hello,{name:'A'});
  let changes=0;
  const stop=selection.subscribe(()=>changes++);
  const fr=parseCatalog('{"hello":"Salut {name}","pay":"{amount, number}"}',{locale:'fr',namespace:'shop'});
  await live.update(compileMessages(registry,'en',[a.catalogs[0],fr]).bundle);
  assert.equal(changes,0);
  await live.update(b.bundle);
  assert.equal(changes,1);
  assert.equal(selection.getSnapshot(),'Hey A');
  stop();
  await live.update(a.bundle);
  assert.equal(changes,1);
  live.dispose();
});

test('automatic route delivery emits verified projections and deduplicated segment files',async()=>{
  const f=fixture(),app=binding(f);
  const options={...app,locales:['fr','en']};
  const output=await api.buildRouteAssets(f,options);
  assert.equal(output.index.routes.length,2);
  for(const row of output.index.routes){
    const module=await import('data:text/javascript,'+encodeURIComponent(output.files.get(row.module)));
    assert.deepEqual(module.contract.slots,app.client.routes[row.route]);
  }
  for(const page of output.index.routes)for(const {file} of page.variants){
    const record=JSON.parse(output.files.get(file));
    assert.equal(record.contract.slots.length,1);
    const segments=Object.fromEntries(record.release.assets.map(a=>[a.segment,JSON.parse(output.files.get(a.segment+'.json'))]));
    api.verifyBundle({release:record.release,segments});
    assert.equal(record.evidence.parentRoot,output.bundle.release.root);
  }
  await assert.rejects(api.buildRouteAssets(f,{...options,server:{...app.server,routes:{}}}),/Incompatible/);
});

test('doctor reports failed phases and records recovery without logging exception content',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-doctor-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const f=fixture(),apps=[binding(f)],id=api.deploymentPlan(f.bundle,apps,null).planId;
  await assert.rejects(api.runDeployment(root,f.bundle,apps,id,{progress(p){if(p==='staged')throw Error('private-value')}}));
  const pending=await api.diagnoseDeployment(root);
  assert.equal(pending.pending[0].action,'resume');
  assert.equal(pending.pending[0].lastEvent.code,'PROMOTION_FAILED');
  const {job}=await api.runDeployment(root,f.bundle,apps,id);
  assert.ok(!JSON.stringify(job).includes('private-value'));
  const ok=await api.diagnoseDeployment(root,{complete:true,roots:[],asOf:Date.now(),graceMs:0});
  assert.equal(ok.latestVerified.phase,'verified');
  assert.equal(ok.pending.length,0);
  assert.ok(ok.totalBytes>0);
});

test('review DOM adapter is dev-only and validates parent and origin',async()=>{
  const {JSDOM}=await import('jsdom');
  const plugin=api.sayloMessages('unused',registry);
  const id=plugin.resolveId('virtual:saylo/review');
  const load=mode=>plugin.load.call({environment:{mode}},id);
  assert.doesNotMatch(await load('build'),/postMessage|saylo:context/);
  const dom=new JSDOM('<iframe></iframe>',{runScripts:'outside-only'});
  const frame=dom.window.document.querySelector('iframe').contentWindow;
  const bind=frame.eval((await load('dev')).replace('export const bindMessage=','window.bind='));
  const f=fixture(),r=runtime(f);await r.prepare([f.hello]);
  const el=frame.document.createElement('p');el.textContent='bonjour';
  const origin='http://127.0.0.1:3310';
  const stop=bind(el,r,f.hello,{key:'shop:hello',reviewOrigin:origin});
  const send=(type,from=origin)=>frame.dispatchEvent(new frame.MessageEvent('message',{source:dom.window,origin:from,data:{type,key:'shop:hello',locale:'fr',draft:'salut'}}));
  send('saylo:preview','http://localhost:4444');
  assert.equal(el.textContent,'bonjour');
  send('saylo:preview');
  assert.equal(el.textContent,'salut');
  stop();assert.equal(el.textContent,'bonjour');
  r.dispose();
  const unbound=frame.document.createElement('p');
  unbound.textContent='original';
  assert.throws(()=>bind(unbound,r,f.hello,{key:'shop:hello',reviewOrigin:origin}),{name:'AbortError'});
  const click=new frame.MouseEvent('click',{altKey:true,cancelable:true});
  unbound.dispatchEvent(click);
  assert.equal(click.defaultPrevented,false);
  send('saylo:preview');
  assert.equal(unbound.textContent,'original');
  dom.window.close();
});

test('route projections include adapter selector refs and respect import identity',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'selector-scope-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'locales/en'),{recursive:true});
  await mkdir(path.join(root,'src'));
  await writeFile(path.join(root,'locales/en/shop.json'),'{"hello":"Hello {name}","pay":"{amount,number}"}');
  const file=path.join(root,'src/view.ts');
  const input={root,baseLocale:'en',localesDir:'locales',includeKeys:{from:['src']},routeEntries:{format:'saylo-route-catalog-entries/v1',routes:{'/':['src/view.ts']}}};
  const f=fixture();
  const prefix="import {messages} from 'virtual:saylo/messages'; ";
  for(const init of ['useMessage!', 'useMessage as typeof useMessage', 'useMessage satisfies typeof useMessage']){
    await writeFile(file,prefix+"import {useMessage} from '@0disoft/saylo-react'; const useLabel="+init+"; "+
      "view.t(messages.shop.hello,{name:'A'}); useLabel(runtime,messages.shop.pay,{amount:2});");
    const result=await api.buildRouteAssets(f,{id:'app',locales:['en'],client:input,server:input});
    assert.deepEqual(result.index.routes[0].bindings.sort(),['shop:hello','shop:pay'],init);
  }
  for(const call of ['view.t!(', '(view.t as typeof view.t)(', 'view.tParts!(', 'ui!.useMessage!(runtime,',
    'view[`t`](', "view['t' as const](", 'getSnapshot()[`tParts`](', 'ui[`useMessage`](runtime,',
    'const {[`useMessage`]:useLabel}=ui; useLabel(runtime,']){
    await writeFile(file,prefix+"import * as ui from '@0disoft/saylo-react'; "+
      "view.t(messages.shop.hello,{name:'A'}); "+call+"messages.shop.pay,{amount:2});");
    const output=await api.buildRouteAssets(f,{id:'app',locales:['en'],client:input,server:input});
    assert.deepEqual(output.index.routes[0].bindings.sort(),['shop:hello','shop:pay'],call);
  }
  for(const [pkg,imports,fn] of [['react','{useMessage}','useMessage'],['vue','{useMessage as label}','label'],['svelte','* as ui','ui.selectMessage']]){
    await writeFile(file,prefix+"import "+imports+" from '@0disoft/saylo-"+pkg+"'; "+
      "export function title(r){return "+fn+"(r,messages.shop.hello,{name:'A'})} "+
      "function local("+fn.split('.')[0]+"){return "+fn+"(r,messages.shop.pay)}");
    const output=await api.buildRouteAssets(f,{id:'app',locales:['en'],client:input,server:input});
    assert.deepEqual(output.index.routes[0].bindings,['shop:hello'],pkg);
  }
  await writeFile(file,prefix+"import {useMessage} from '@0disoft/saylo-react'; useMessage(r,messages.shop[key])");
  assert.equal((await api.inspectMessageRoutes(input,f)).blocked,true);
});

test('migration never matches a translator by a truncated receiver suffix',async()=>{
  const {migrateMessageSource,messageFacts,sourceTrees}=await import('@0disoft/saylo-typegen/v2');
  const migrate=source=>migrateMessageSource('a.ts',source,new Set(['shop:hello']),'i18n','./messages.mjs');
  const foreign=["this.i18n.t('shop:hello')","factory().i18n?.tParts('shop:hello')","state[lang].i18n.t('shop:hello')"].join(';');
  assert.equal(migrate(foreign).text,foreign);
  const mixed=migrate(foreign+";i18n?.t('shop:hello')");
  assert.ok(mixed.text.includes(foreign+';i18n?.t(messages["shop"]["hello"])'));
  const facts=messageFacts(sourceTrees('getSnapshot().t(messages.shop.hello)','a.ts'));
  assert.deepEqual(facts.calls[0].parts,['messages','shop','hello']);
});

test('route builds resolve migrated CommonJS aliases without accepting a shadowed require',async t=>{
  const {migrateMessageSource}=await import('@0disoft/saylo-typegen/v2');
  const root=await mkdtemp(path.join(tmpdir(),'saylo-commonjs-routes-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'locales/en'),{recursive:true});
  await mkdir(path.join(root,'src'));
  await writeFile(path.join(root,'locales/en/shop.json'),'{"hello":"Hello {name}","pay":"{amount,number}"}');
  const f=fixture();
  for(const file of ['src/view.cjs','src/view.cts']){
    const input={root,baseLocale:'en',localesDir:'locales',includeKeys:{from:['src']},
      routeEntries:{format:'saylo-route-catalog-entries/v1',routes:{'/':[file]}}};
    const {text}=migrateMessageSource(file,"const messages=0; view.t('shop:pay',{amount:2});",
      new Set(['shop:pay']),'view','../messages.mjs');
    await writeFile(path.join(root,file),text);
    const output=await api.buildRouteAssets(f,{id:'app',locales:['en'],client:input,server:input});
    assert.deepEqual(output.index.routes[0].bindings,['shop:pay']);
    await writeFile(path.join(root,file),'function render(require){'+text+'}');
    assert.equal((await api.inspectMessageRoutes(input,f)).blocked,true);
  }
});

test('explicit CommonJS migrations execute with the generated ESM bindings',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'saylo-commonjs-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  await mkdir(path.join(cwd,'locales/en'),{recursive:true});
  await writeFile(path.join(cwd,'saylo.config.json'),'{"localesDir":"locales","baseLocale":"en"}');
  await writeFile(path.join(cwd,'locales/en/shop.json'),'{"pay":"Pay"}');
  const cli=fileURLToPath(new URL('../../typegen/dist/catalog-cli.js',import.meta.url));
  const files=['app.cjs','app.cts'];
  for(const file of files)await writeFile(path.join(cwd,file),
    '"use strict"; const messages=0; const i18n=require("./i18n.cjs"); console.log(i18n.t("shop:pay"));');
  await writeFile(path.join(cwd,'i18n.cjs'),'exports.t=ref=>ref.messageId;');
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,'migrate','v2','--project-id',projectId,
    ...[...files,'i18n.cjs'].flatMap(file=>['--source',file]),...args],{cwd,encoding:'utf8'}));
  const {planId}=run('--preview');
  run('--apply','--expect-plan',planId);
  const out=path.join(cwd,'saylo-v2');
  const {entries}=JSON.parse(await readFile(path.join(out,'registry.json'),'utf8'));
  const expected=entries.find(entry=>entry.key==='shop:pay').messageId;
  for(const file of files)assert.equal(execFileSync(process.execPath,[file],{cwd:out,encoding:'utf8'}).trim(),expected);
});

test('migration preserves the module specifier across JS and TS parsing',async()=>{
  const {migrateMessageSource,sourceTrees}=await import('@0disoft/saylo-typegen/v2');
  for(const file of ['app.js','app.ts'])for(const spec of ["./team's/messages.mjs","./a\\test/messages.mjs"]){
    const {text}=migrateMessageSource(file,"i18n.t('shop:pay')",new Set(['shop:pay']),'i18n',spec);
    const statement=sourceTrees(text,file)[0].root.program.body[0];
    assert.equal(statement.type,'ImportDeclaration');
    assert.equal(statement.source.value,spec);
  }
});

test('migration keeps the hashbang and directive prologue before the generated import',async()=>{
  const {migrateMessageSource,sourceTrees}=await import('@0disoft/saylo-typegen/v2');
  for(const prefix of ["#!/usr/bin/env node\n","'use client'; ","#!/usr/bin/env node\r\n'use strict'\r\n'use server';\r\n"]){
    const source=prefix+"i18n.t('shop:pay')";
    const {text}=migrateMessageSource('app.js',source,new Set(['shop:pay']),'i18n','./messages.mjs');
    const before=sourceTrees(source,'app.js')[0].root.program;
    const after=sourceTrees(text,'app.js')[0].root.program;
    assert.equal(after.interpreter?.value,before.interpreter?.value);
    assert.deepEqual(after.directives.map(d=>d.value.value),before.directives.map(d=>d.value.value));
    assert.equal(after.body[0].type,'ImportDeclaration');
    assert.ok(text.includes('i18n.t(messages["shop"]["pay"])'));
  }
});

test('closed executions cannot supply a rollback when a later job installs the same target',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-closed-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const a=fixture(),b=fixture('B {name}'),c=fixture('C {name}'),apps=[binding(a)];
  const run=(from,to,options)=>api.runDeployment(root,to.bundle,apps,
    api.deploymentPlan(to.bundle,apps,from?.bundle.release.root??null).planId,options);
  await run(null,a);
  const cancelled=api.newExecutionId(),superseded=api.newExecutionId();
  const approval=api.deploymentPlan(b.bundle,apps,a.bundle.release.root).planId;
  for(const executionId of [cancelled,superseded]){
    await assert.rejects(run(a,b,{executionId,progress(phase){
      if(phase==='staging')throw Error('pause');
    }}),/pause/);
  }
  assert.equal((await api.cancelDeployment(root,cancelled,approval)).phase,'cancelled');
  await run(a,c);
  assert.equal((await api.cancelDeployment(root,superseded,approval)).phase,'superseded');
  const current=await run(c,b);
  for(const id of [cancelled,superseded]){
    const status=await api.deploymentStatus(root,id);
    assert.equal(status.active,b.bundle.release.root);
    assert.equal(status.installed,false);
    assert.equal(status.resumable,false);
    await assert.rejects(api.deploymentRollback(root,id,apps),/No available rollback/);
  }
  assert.equal((await api.deploymentRollback(root,current.job.executionId,apps)).plan.root,c.bundle.release.root);
});

test('resetting a review preview preserves an identical newly rendered live translation',async t=>{
  const {JSDOM}=await import('jsdom');
  const {createLiveMessages}=await import('@0disoft/saylo-core/v2');
  const plugin=api.sayloMessages('unused',registry);
  const code=await plugin.load.call({environment:{mode:'dev'}},plugin.resolveId('virtual:saylo/review'));
  const dom=new JSDOM('<iframe></iframe>',{runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const frame=dom.window.document.querySelector('iframe').contentWindow;
  const bind=frame.eval(code.replace('export const bindMessage=','window.bind='));
  const a=fixture(),b=fixture('Welcome {name}');
  const live=createLiveMessages({source:bundleSource(a.bundle),contract:a.contract,locale:'en'});
  const el=frame.document.createElement('p'),origin='http://127.0.0.1:3310';
  live.subscribe(()=>{el.textContent=live.getSnapshot().t(a.hello,{name:'Ada'});});
  await live.prepare([a.hello]);
  const stop=bind(el,live,a.hello,{key:'shop:hello',reviewOrigin:origin});
  t.after(()=>{stop();live.dispose();});
  const send=(type,draft)=>frame.dispatchEvent(new frame.MessageEvent('message',{source:dom.window,origin,
    data:{type,key:'shop:hello',locale:'en',draft}}));
  const original=el.firstChild;
  send('saylo:preview','');
  assert.equal(el.textContent,'');
  send('saylo:reset');
  assert.equal(el.firstChild,original);
  send('saylo:preview','Welcome Ada');
  assert.equal(el.textContent,'Welcome Ada');
  await live.update(b.bundle);
  assert.equal(el.textContent,'Welcome Ada');
  send('saylo:reset');
  assert.equal(el.textContent,'Welcome Ada');
});

test('page verification rejects invalid hydration locales and time zones before certifying SSR',async()=>{
  const f=fixture(),app=binding(f),instance=runtime(f,{timeZone:'Asia/Seoul'});
  const checks={live:async()=>true,page:async()=>true};
  try{
    const boot=(await instance.prepare([f.hello])).boot();
    const page={app,boot,route:'/',url:'https://test/',html:'demo'};
    assert.equal(api.capturePage(f.bundle,page).timeZone,'Asia/Seoul');
    for(const timeZone of [undefined,'Moon/Ocean']){
      const invalid=JSON.parse(JSON.stringify({...boot,timeZone}));
      assert.throws(()=>runtime(f,{boot:invalid,timeZone}));
      await assert.rejects(api.verifyPages(f.bundle,[{...page,boot:invalid}],undefined,checks),/time zone/i);
    }
    const empty=(await instance.prepare([])).boot();
    assert.equal(api.capturePage(f.bundle,{...page,boot:empty}).complete,true);
    const missing=JSON.parse(JSON.stringify({...empty,locale:undefined}));
    assert.throws(()=>api.capturePage(f.bundle,{...page,boot:missing}),/locale/);
    const projected=await projectedPage(f);
    assert.throws(()=>api.capturePage(f.bundle,{...projected,boot:{...projected.boot,timeZone:null}}),/time zone/i);
  }finally{instance.dispose();}
});

test('route weights use only explicit entries even for Object prototype names',()=>{
  const f=fixture();
  function measure(route,routes){
    const client=api.routeEvidence(f.contract,{[route]:[f.hello]});
    return api.optimizeDelivery(f.bundle,[{...binding(f),client,server:client}],{routes,locales:{fr:1}},f.bundle);
  }
  const reference=measure('/home',{other:2});
  assert.ok(reference.before.cost>0);
  for(const route of ['constructor','toString','__proto__']){
    const report=measure(route,{other:2});
    assert.deepEqual(report.before,reference.before);
    assert.deepEqual(report.after,reference.after);
    assert.equal(report.selected,reference.selected);
    assert.equal(measure(route,{[route]:0}).before.requests,0);
    assert.equal(measure(route,{[route]:2}).before.bytes,2*reference.before.bytes);
  }
});

test('selector imports aliased to t or tParts use the ref argument alongside ordinary calls',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-selector-alias-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'locales/en'),{recursive:true});
  await mkdir(path.join(root,'src'));
  await writeFile(path.join(root,'locales/en/shop.json'),'{"hello":"Hello {name}","pay":"{amount,number}"}');
  const input={root,baseLocale:'en',localesDir:'locales',includeKeys:{from:['src']},routeEntries:{format:'saylo-route-catalog-entries/v1',routes:{'/':['src/view.ts']}}};
  const f=fixture();
  for(const [pkg,fn,alias] of [['react','useMessage','t'],['vue','useMessage','tParts'],['svelte','selectMessage','t']]){
    await writeFile(path.join(root,'src/view.ts'),`
      import {messages} from 'virtual:saylo/messages';
      import {${fn} as ${alias}} from '@0disoft/saylo-${pkg}';
      export function useTitle(runtime){
        const price=runtime.getSnapshot().t(messages.shop.pay,{amount:2});
        return [price,${alias}(runtime,messages.shop.hello,{name:'Ada'})];
      }`);
    const output=await api.buildRouteAssets(f,{id:'app',locales:['en'],client:input,server:input});
    assert.deepEqual(output.index.routes[0].bindings.sort(),['shop:hello','shop:pay'],pkg);
  }
});

test('full compiler fallback reports zero reused namespaces without discarding the incremental cache',async()=>{
  const {createIncrementalCompiler}=await import('@0disoft/saylo-core/v2');
  const compiler=createIncrementalCompiler(),{catalogs}=fixture();
  compiler.compile(registry,'en',catalogs);
  compiler.compile(registry,'en',catalogs);
  assert.equal(compiler.reused(),1);
  const full=compiler.compile(registry,'en',catalogs,new Set(),{stablePositions:true});
  assert.ok(full.debugPositions);
  assert.equal(compiler.reused(),0);
  compiler.compile(registry,'en',catalogs);
  assert.equal(compiler.reused(),1);
  const extra=parseCatalog('{}',{locale:'en',namespace:'empty'});
  compiler.compile(registry,'en',[...catalogs,extra]);
  assert.equal(compiler.reused(),0);
});

test('message options and positional plugin generate identical development modules',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'saylo-options-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const config=path.join(root,'saylo.config.json');
  await mkdir(path.join(root,'locales/en'),{recursive:true});
  await writeFile(config,JSON.stringify({baseLocale:'en',localesDir:'locales'}));
  await writeFile(path.join(root,'locales/en/shop.json'),'{"hello":"Hi","pay":"Pay"}');
  const load=p=>p.load.call({environment:{mode:'dev'}},'\0virtual:saylo/messages');
  for(const updates of [false,true,'patch']){
    const code=await load(api.sayloMessages({config,registry,development:{updates}}));
    assert.equal(code,await load(api.sayloMessages(config,registry,{},updates)));
  }
});

async function routeReads(intercept=()=>{}){
  const {createRouteAssetResolver}=await import('@0disoft/saylo-core/v2');
  const f=fixture(),out=await api.buildRouteAssets(f,{...binding(f),locales:['en','fr']});
  const calls=[];
  const resolver=options=>createRouteAssetResolver({...options,index:'https://test/saylo/routes.json',
    fetch:async (url,{signal})=>{
      const file=url.pathname.slice(7);
      const call={file,signal};
      calls.push(call);
      return await intercept(call,out.files)??new Response(out.files.get(file));
    }});
  return {resolver,calls};
}

test('ten concurrent resolutions share one index and descriptor even with retention disabled',async()=>{
  const {resolver,calls}=await routeReads();
  const {resolve}=resolver({maxDescriptors:0});
  const targets=await Promise.all(Array.from({length:10},()=>resolve('/','fr',new AbortController().signal)));
  assert.equal(calls.length,2);
  assert.equal(calls[0].file,'routes.json');
  assert.match(calls[1].file,/^routes\//);
  assert.ok(targets.every(t=>t.source.release.root===targets[0].source.release.root));
  await resolve('/','fr',new AbortController().signal);
  assert.deepEqual(calls.map(c=>c.file),['routes.json',calls[1].file,calls[1].file]);
});

test('prefetch cancellation keeps the descriptor alive for navigation',async()=>{
  const {createMessageSession}=await import('@0disoft/saylo-core/v2');
  const started=Promise.withResolvers(),gate=Promise.withResolvers();
  let block=false;
  const {resolver,calls}=await routeReads(call=>{
    if(block&&call.file.startsWith('routes/')){started.resolve(call);return gate.promise;}
  });
  const session=await createMessageSession({route:'/',locale:'fr',...resolver()});
  block=true;
  const controller=new AbortController();
  const prefetch=session.prefetch('/pay','fr',controller.signal);
  const shared=await started.promise;
  const navigation=session.navigate('/pay');
  controller.abort();
  await assert.rejects(prefetch,{name:'AbortError'});
  assert.equal(shared.signal.aborted,false);
  gate.resolve();
  await navigation;
  assert.equal(session.stats().route,'/pay');
  assert.equal(calls.filter(c=>c.file===shared.file).length,1);
  session.dispose();
});

test('last cancellation detaches the old index or descriptor before a retry',async()=>{
  for(const index of [true,false]){
    const started=Promise.withResolvers(),gate=Promise.withResolvers(),retry=Promise.withResolvers();
    let attempts=0;
    const {resolver}=await routeReads(call=>{
      if((call.file==='routes.json')!==index)return;
      if(++attempts===1){started.resolve(call);return gate.promise;}
      return retry.promise;
    });
    const {resolve}=resolver();
    const a=new AbortController(),b=new AbortController();
    const first=resolve('/','fr',a.signal),second=resolve('/','fr',b.signal);
    const shared=await started.promise;
    a.abort();
    await assert.rejects(first,{name:'AbortError'});
    assert.equal(shared.signal.aborted,false);
    b.abort();
    await assert.rejects(second,{name:'AbortError'});
    assert.equal(shared.signal.aborted,true);
    const pending=resolve('/','fr',new AbortController().signal);
    gate.resolve();
    await new Promise(done=>setImmediate(done));
    const joined=resolve('/','fr',new AbortController().signal);
    retry.resolve();
    await Promise.all([pending,joined]);
    assert.equal(attempts,2);
  }
});

test('invalid index and shared descriptor failures are retriable and never cached',async()=>{
  let indexes=0,descriptors=0;
  const {resolver}=await routeReads(({file},files)=>{
    if(file==='routes.json'){
      if(++indexes===1)return new Response('{}');
      if(indexes===2){
        const malformed=JSON.parse(files.get(file));
        malformed.routes[0].variants=null;
        return Response.json(malformed);
      }
    }else if(++descriptors===1)return new Response(null,{status:503});
    else if(descriptors===2)return new Response('{}');
  });
  const {resolve}=resolver();
  const open=()=>resolve('/','fr',new AbortController().signal);
  await assert.rejects(open(),/route index/);
  await assert.rejects(open(),/route index entry/);
  await Promise.all([assert.rejects(open(),/503/),assert.rejects(open(),/503/)]);
  await assert.rejects(open(),/route identity/);
  await open();
  await open();
  assert.deepEqual([indexes,descriptors],[3,3]);
});

test('descriptor LRU promotes hits and keeps the original index across evictions',async()=>{
  const {resolver,calls}=await routeReads();
  for(const maxDescriptors of [-1,1.5,Infinity,NaN,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>resolver({maxDescriptors}),RangeError);
  const {resolve}=resolver({maxDescriptors:2});
  const open=(path,locale)=>resolve(path,locale,new AbortController().signal);
  await open('/','fr');
  const pay=await open('/pay','fr');
  await open('/','fr');
  await open('/','en');
  await open('/','fr');
  assert.equal(calls.length,4);
  const again=await open('/pay','fr');
  assert.equal(again.source.release.root,pay.source.release.root);
  assert.equal(calls.length,5);
  assert.equal(calls[4].file,calls[2].file);
  assert.equal(calls.filter(c=>c.file==='routes.json').length,1);
});

test('route asset resolver hydrates from emitted files, prefetches and rejects mixed releases',async()=>{
  const {createRouteAssetResolver,createMessageSession,renderMessageRequest}=await import('@0disoft/saylo-core/v2');
  const f=fixture(),out=await api.buildRouteAssets(f,{...binding(f),locales:['en','fr']});
  let loads=0;
  const options={index:'https://test/saylo/routes.json',app:'shop',projectId,fetch:async url=>{
    const file=url.pathname.slice(7);
    if(!file.includes('/')&&file!=='routes.json')loads++;
    return new Response(out.files.get(file));
  }};
  const signal=new AbortController().signal;
  const target=await createRouteAssetResolver(options).resolve('/','fr',signal);
  const page=await renderMessageRequest({...target,locale:'fr'},target.refs,s=>s.t(f.hello,{name:'Ada'}));
  const initial=loads;
  const {resolve}=createRouteAssetResolver({...options,boot:page.boot});
  const session=await createMessageSession({route:'/',locale:'fr',resolve});
  assert.equal(session.getSnapshot().t(f.hello,{name:'Ada'}),page.value);
  assert.equal(loads,initial);
  await session.prefetch('/pay');
  const prefetched=loads;
  await session.navigate('/pay');
  assert.equal(loads,prefetched);
  await session.setLocale('en');
  assert.equal(session.getSnapshot().locale,'en');
  session.dispose();
  await assert.rejects(resolve('/bad','fr',signal),/variant/);
  await assert.rejects(createRouteAssetResolver({...options,parentRoot:'bad'}).resolve('/','fr',signal),/index/);
});

test('emitted delivery budget counts projected files once and compares cache content',async()=>{
  const f=fixture(),options={...binding(f),locales:['fr'],delivery:{scope:'resolver'},budget:{compression:'raw',minSavings:1e8}};
  const out=await api.buildRouteAssets(f,options);
  const bytes=[...out.files].reduce((sum,[file,data])=>sum+(file.endsWith('.json')?Buffer.byteLength(data):0),0);
  assert.equal(out.report.before.uniqueBytes,bytes);
  assert.ok(out.report.before.rows.every(row=>row.requests>=3));
  const again=await api.buildRouteAssets(f,{...options,delivery:{scope:'resolver',previousFiles:out.files}});
  assert.equal(again.report.before.changed,0);
  assert.equal(again.report.before.rows[0].warmBytes,0);
  await assert.rejects(api.buildRouteAssets(f,{...options,budget:{maxRequests:2}}),/exceeds/);
});

test('message index shares subscriptions, deduplicates multiple changed slots and releases the last listener',async()=>{
  const {subscribeMessages}=await import('@0disoft/saylo-core/v2');
  const f=fixture(),r=runtime(f);
  await r.prepare([f.hello,f.pay]);
  let reads=0,count=0,events=0;
  const reader={...r,getSnapshot(){reads++;return r.getSnapshot();},subscribe(fn){
    count++;const stop=r.subscribe(fn);return ()=>{stop();count--;};
  }};
  const stops=Array.from({length:10000},()=>subscribeMessages(reader,[f.pay],()=>events++));
  const stop=subscribeMessages(reader,[f.pay,f.hello],()=>events++);
  assert.equal(count,1);
  reads=0;
  await r.prepare([f.pay]);
  assert.equal(events,1);
  assert.ok(reads<10);
  for(const off of stops)off();
  await r.prepare([f.hello]);
  assert.equal(events,2);
  stop();stop();
  assert.equal(count,0);
  r.dispose();
});

test('impact facets match route and reason on one change and ICU preview restores live nodes',async()=>{
  const {indexReviewRows,listReviewRows}=await import('../../typegen/dist/review-state.js');
  const row={locale:'fr',namespace:'shop',id:'hello',editable:true};
  const view=indexReviewRows(new Map([['k',{row,searchText:''}]]),()=>false,new Map([
    [JSON.stringify(['fr','shop:hello']),[{route:'/a',reason:'review'},{route:'/b',reason:'approval'}]]
  ]));
  const query=reason=>listReviewRows(view,[],new URLSearchParams({route:'/a',reason}),20,200).total;
  assert.equal(query('review'),1);assert.equal(query('approval'),0);
  const {JSDOM}=await import('jsdom');
  const {createMessagePreview}=await import('@0disoft/saylo-core/v2');
  const dom=new JSDOM('<p>old</p>'),el=dom.window.document.querySelector('p');
  const undo=createMessagePreview(el,'en',()=>({n:2}))('{n, plural, one {one} other {# items}}');
  assert.equal(el.textContent,'2 items');undo();assert.equal(el.textContent,'old');
  dom.window.close();
});

test('route asset resolver hydrates policy-bound SSR records only for the matching policy',async()=>{
  const {slotOf,createRouteAssetResolver,createMessageSession,renderMessageRequest}=await import('@0disoft/saylo-core/v2');
  const f=fixture(),slot=slotOf(f.hello,projectId);
  const signal=new AbortController().signal;
  const out=await api.buildRouteAssets(f,{...binding(f),locales:['fr'],policies:{[slot]:{fr:{locales:['en']}}}});
  const options={index:'https://test/saylo/routes.json',fetch:async url=>new Response(out.files.get(url.pathname.slice(7)))};
  const target=await createRouteAssetResolver(options).resolve('/','fr',signal);
  const page=await renderMessageRequest({...target,locale:'fr'},target.refs,s=>s.t(f.hello,{name:'Ada'}));
  assert.equal(page.value,'Hello Ada');
  const requests=[];
  const {resolve}=createRouteAssetResolver({...options,boot:page.boot,fetch:async url=>{
    requests.push(url.pathname);
    return options.fetch(url);
  }});
  const session=await createMessageSession({route:'/',locale:'fr',resolve});
  const descriptor=out.index.routes.find(row=>row.route==='/').variants[0].file;
  assert.deepEqual(requests,['/saylo/routes.json','/saylo/'+descriptor]);
  assert.equal(session.getServerSnapshot().t(f.hello,{name:'Ada'}),page.value);
  session.dispose();
  const mismatch=createRouteAssetResolver({...options,boot:{...page.boot,contract:digest(target.contract)}});
  assert.equal((await mismatch.resolve('/','fr',signal)).boot,undefined);
});

test('disposed runtimes and sessions reject indexed subscriptions even before deferred cleanup',async()=>{
  const {subscribeMessages,createMessageSession}=await import('@0disoft/saylo-core/v2');
  const f=fixture(),options={source:bundleSource(f.bundle),contract:f.contract,locale:'en'};
  const session=await createMessageSession({route:'/',locale:'en',resolve:async()=>({...options,refs:[f.hello]})});
  for(const reader of [runtime(f),createLiveMessages(options),session]){
    const stop=subscribeMessages(reader,[f.hello,f.pay],()=>{});
    const other=subscribeMessages(reader,[f.hello],()=>{});
    const dispose=reader.dispose;
    dispose();
    assert.throws(()=>reader.subscribe(()=>{}),/abort|disposed/i);
    assert.throws(()=>subscribeMessages(reader,[f.hello],()=>{}),/abort|disposed/i);
    stop();other();stop();
    assert.throws(()=>subscribeMessages(reader,[f.pay],()=>{}),/abort|disposed/i);
  }
});

test('disconnect drops queued HMR updates and ignores late errors without affecting active connections',async()=>{
  const {messageConnector}=await import('../dist/message-hmr.js');
  const {applyMessageDelta,applyMessagePatch,messagePatch}=await import('@0disoft/saylo-core/v2');
  const f=fixture(),next=fixture('Updated {name}'),patch=messagePatch(f.bundle,next.bundle);
  const listeners=new Set(),sent=[],errors=[];
  const hot={on:(_,fn)=>listeners.add(fn),off:(_,fn)=>listeners.delete(fn),send:name=>sent.push(name)};
  const connect=messageConnector(hot,'hmr',f.bundle,applyMessageDelta,applyMessagePatch);
  const emit=()=>listeners.forEach(fn=>fn({patch}));
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const live=createLiveMessages({source:bundleSource(f.bundle),locale:'en',contract:f.contract});
  await live.prepare([f.hello]);
  const received=[];
  const stop=connect(live,error=>errors.push(error));
  const keep=connect({async update(bundle){received.push(bundle.release.root);}},error=>errors.push(error));
  emit();
  stop();live.dispose();
  await flush();
  assert.deepEqual(received,[next.bundle.release.root]);
  assert.deepEqual(errors,[]);
  assert.deepEqual(sent,[]);
  keep();
  const pending=Promise.withResolvers(),started=Promise.withResolvers();
  let calls=0;
  const end=connect({update(){calls++;started.resolve();return pending.promise;}},error=>errors.push(error));
  emit();await started.promise;emit();
  end();pending.reject(new Error('disposed'));await flush();
  assert.equal(calls,1);
  assert.equal(listeners.size,0);
  assert.deepEqual(errors,[]);
  assert.deepEqual(sent,[]);
  const failure=new Error('active');
  const cleanup=connect({async update(){throw failure;}},error=>errors.push(error));
  emit();await flush();cleanup();
  assert.deepEqual(errors,[failure]);
  assert.deepEqual(sent,['hmr:sync']);
});
