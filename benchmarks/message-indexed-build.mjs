// Run after building the workspaces. Use Node with --max-old-space-size=4096.
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {buildMessageProject,createMessageBuildSession} from '@0disoft/saylo-typegen/v2';
import {digest} from '@0disoft/saylo-core/v2';
import assert from 'node:assert/strict';

// --approvals runs the approval workload separately from the 100k-key edit benchmark.
async function approvalsBenchmark(root){
  const config=path.join(root,'saylo.config.json'),ledger=path.join(root,'reviews.json');
  const source=path.join(root,'locales/en/ns0.json');
  const project='a'.repeat(64);
  const write=(file,value)=>writeFile(file,JSON.stringify(value));
  await write(config,{baseLocale:'en',localesDir:'locales',reviews:'reviews.json'});
  const data=Object.fromEntries(Array.from({length:20},(_,i)=>['k'+i,'text '+i]));
  const entries=[];
  for(const locale of ['en','fr','de']){
    const dir=path.join(root,'locales',locale);
    await mkdir(dir,{recursive:true});
    for(let i=0;i<8;i++){
      const namespace='ns'+i;
      await write(path.join(dir,namespace+'.json'),data);
      if(locale!=='en')for(const [id,text] of Object.entries(data)){
        const hash=digest([text,null]);
        entries.push({locale,namespace,id,sourceHash:hash,translationHash:hash});
      }
    }
  }
  const approve=all=>write(ledger,{format:'saylo-review-approvals/v1',baseLocale:'en',entries:all?entries:entries.slice(1)});
  await approve(false);
  const session=createMessageBuildSession(config,project);
  await session.build();
  const samples={add:[],revoke:[],source:[]};
  const counts={};
  async function measure(kind,file,expected){
    const start=performance.now();
    const next=await session.enqueue(file);
    const ms=performance.now()-start;
    counts[kind]=session.approvalStats();
    assert.deepEqual(counts[kind],expected);
    samples[kind].push(ms);
    // A full build once per distinct state, outside the timed interval.
    if(samples[kind].length<=2){
      const full=await buildMessageProject(config,project);
      assert.deepEqual(next.managed,full.managed);
      assert.equal(next.bundle.release.root,full.bundle.release.root);
      assert.deepEqual(next.bindings,full.bindings);
    }
  }
  for(let i=0;i<32;i++){
    await approve(true);
    await measure('add',ledger,{groups:1,checks:20});
    await approve(false);
    await measure('revoke',ledger,{groups:1,checks:19});
    await write(source,i%2?data:{...data,k1:'changed'});
    await measure('source',source,{groups:2,checks:39});
  }
  for(const [kind,values] of Object.entries(samples)){
    const sorted=values.slice(2).sort((a,b)=>a-b);
    const percentile=p=>Number(sorted[Math.ceil(sorted.length*p)-1].toFixed(2));
    console.log(JSON.stringify({kind,n:sorted.length,...counts[kind],p50ms:percentile(.5),p95ms:percentile(.95)}));
  }
}
const root=await mkdtemp(path.join(tmpdir(),'saylo-248-bench-'));
try{
if(process.argv.includes('--approvals'))await approvalsBenchmark(root);
else {
const dir=path.join(root,'locales/en'),config=path.join(root,'saylo.config.json');
await mkdir(dir,{recursive:true});
await writeFile(config,JSON.stringify({localesDir:'locales',baseLocale:'en'}));
const entries=[],data=Object.fromEntries(Array.from({length:100},(_,i)=>['key'+i,'text '+i]));
for(let i=0;i<1000;i++){
  for(const k in data){const key='ns'+i+':'+k;entries.push({key,messageId:digest(key)})}
  await writeFile(path.join(dir,'ns'+i+'.json'),JSON.stringify(data));
}
const projectId='a'.repeat(64),session=createMessageBuildSession(config,projectId,{format:'saylo-message-registry/v2',projectId,entries});
await session.build();
const file=path.join(dir,'ns1.json'),ms={build:[],enqueue:[]};
for(let i=0;i<4;i++)for(const method of i%2?['enqueue','build']:['build','enqueue']){
 data.key1=String(i)+method;
 await writeFile(file,JSON.stringify(data));
 const start=performance.now();
 await session[method](file);
 ms[method].push(Math.round(performance.now()-start));
}
console.log(JSON.stringify({ms,stats:session.stats()}));
}
}finally{await rm(root,{recursive:true,force:true})}
