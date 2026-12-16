import { planMessageRetention, applyMessageRetention } from './message-retention.js';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { buildMessageProject } from '@0disoft/saylo-typegen/v2';
import { digest, type Bundle } from '@0disoft/saylo-core/v2';
import { deploymentPlan, type App } from './message-verification.js';
import { createMessageFileStore } from './message-store.js';
import { optimizeDelivery } from './message-optimizer.js';
import { applyRecovery, planRecovery, planRepartition, publishLayout, publishMessages } from './message-deployment.js';

async function json(file:string|undefined,label:string) {
  if (!file) throw new Error('Supply --'+label);
  return JSON.parse(await readFile(file,'utf8'));
}

export async function runMessageCli(args:readonly string[]){
  const {values:v,positionals}=parseArgs({args:[...args],allowPositionals:true,options:{
    pid:{type:'string'},job:{type:'string'},live:{type:'string'},policies:{type:'string'},protect:{type:'string'}, config:{type:'string'},registry:{type:'string'},bundle:{type:'string'},apps:{type:'string'},
    store:{type:'string'},budget:{type:'string'},compare:{type:'string'},receipt:{type:'string'},
    selection:{type:'string'},'retain-until':{type:'string'},'expect-plan':{type:'string'},
    'out-file':{type:'string'},help:{type:'boolean'},
  }});
  const command=positionals[0];
  if(v.help || !command){
    console.log('saylo-catalog-release v2 build|optimize|plan|publish|verify|repartition|recover\n'+
      'doctor --store dir [--protect roots.json]\n'+
      'execution-id | cancel --store dir --job id --expect-plan PLAN\n'+
      'deploy|resume [--job id] --store dir --bundle file --apps file --expect-plan id [--live checks.json]\n'+
      'report --store dir --job id --apps file [--protect roots.json]\n'+
      'status|rollback-plan --store dir --job id (rollback-plan requires --apps)\n'+
      'retention-recover --store dir --expect-plan id | unlock --store dir --pid deadOwner\n'+
      'storage-report|retention-plan|retention-apply --store dir --protect roots.json [--expect-plan id]\n'+
      'build --config file [--registry file] [--out-file new.json]\n'+
      'optimize --apps file --bundle file --budget file [--compare previous.json] [--policies rules.json]\n'+
      'plan|publish|verify --apps file --store dir --bundle file [--live checks.json] (publish requires --expect-plan id)\n'+
      'repartition --apps file --store dir --bundle file --retain-until UTC [--expect-plan id]\n'+
      'recover --apps file --store dir --compare prior.json --receipt file --selection file --retain-until UTC [--expect-plan id]');
    return;
  }
  if(positionals.length!==1)throw new Error('Choose one command.');
  const expected=v['expect-plan'];
  if(expected!==undefined && !/^[0-9a-f]{64}$/.test(expected))throw new Error('Invalid approval digest.');
  const emit=async(data:unknown)=>{
    const output=JSON.stringify(data);
    if(v['out-file'])await writeFile(v['out-file'],output,{flag:'wx'});
    else console.log(output);
  };
  if(command==='build'){
    const project=await buildMessageProject(v.config??'saylo.config.json',undefined,v.registry?await json(v.registry,'registry'):undefined);
    return emit(project.bundle);
  }
  if(command==='retention-recover'||command==='unlock'){
    if(!v.store||v['out-file'])throw new Error('Supply --store and capture stdout.');
    const {recoverMessageRetention,unlockMessageStore}=await import('./message-retention.js');
    if(command==='unlock')return emit(await unlockMessageStore(v.store,Number(v.pid)));
    if(!expected)throw new Error('Supply --expect-plan.');
    return emit(await recoverMessageRetention(v.store,expected));
  }
  if(['storage-report','retention-plan','retention-apply'].includes(command)){
    if(!v.store)throw new Error('Supply --store.');
    const policy=await json(v.protect,'protect');
    if(command==='retention-apply'){
      if(!expected||v['out-file'])throw new Error('Supply --expect-plan and capture stdout.');
      return emit(await applyMessageRetention(v.store,policy,expected));
    }
    return emit(await planMessageRetention(v.store,policy));
  }
  if(command==='doctor'){
    if(!v.store)throw new Error('Supply --store.');
    return emit(await (await import('./message-jobs.js')).diagnoseDeployment(v.store,v.protect?await json(v.protect,'protect'):undefined));
  }
  if(command==='execution-id')return emit({executionId:(await import('./message-jobs.js')).newExecutionId()});
  if(command==='cancel'){
    if(!v.store||!expected||!v.job||v['out-file'])throw new Error('Supply --store, --job and --expect-plan.');
    return emit(await (await import('./message-jobs.js')).cancelDeployment(v.store,v.job,expected));
  }
  if(command==='report'){
    if(!v.store||!v.job)throw new Error('Supply --store and --job.');
    const {deploymentReport}=await import('./message-jobs.js');
    return emit(await deploymentReport(v.store,v.job,await json(v.apps,'apps'),v.protect?await json(v.protect,'protect'):undefined));
  }
  if(command==='status'||command==='rollback-plan'){
    if(!v.store||!v.job)throw new Error('Supply --store and --job.');
    const {deploymentStatus,deploymentRollback}=await import('./message-jobs.js');
    return emit(command==='status'?await deploymentStatus(v.store,v.job):await deploymentRollback(v.store,v.job,await json(v.apps,'apps')));
  }
  const apps:App[]=await json(v.apps,'apps');
  const previous:Bundle|undefined=v.compare?await json(v.compare,'compare'):undefined;
  if(command==='optimize'){
    const budget=await json(v.budget,'budget');
    if(v.policies)budget.policies=await json(v.policies,'policies');
    const report=optimizeDelivery(await json(v.bundle,'bundle'),apps,budget,previous);
    if(!report.passed)process.exitCode=1;
    return emit(report);
  }
  if(command==='deploy'||command==='resume'){
    if(!v.store||!expected||v['out-file'])throw new Error('Supply --store and --expect-plan and capture stdout.');
    const {runDeployment,deploymentStatus}=await import('./message-jobs.js');
    if(command==='resume')await deploymentStatus(v.store,v.job??expected);
    return emit(await runDeployment(v.store,await json(v.bundle,'bundle'),apps,expected,{...(v.job?{executionId:v.job}:{}),...(v.live?{live:await json(v.live,'live')}:{})}));
  }
  if(v.live){
    if(command!=='verify')throw new Error('--live requires verify.');
    const {verifyLiveMessages}=await import('./message-live.js');
    const report=await verifyLiveMessages(await json(v.bundle,'bundle'),apps,await json(v.live,'live'));
    if(!report.passed)process.exitCode=1;
    return emit(report);
  }
  if(!v.store)throw new Error('Supply --store.');
  const store=await createMessageFileStore(v.store);
  const current=await store.current();
  const until=Date.parse(v['retain-until']??'');
  if(v['out-file'] && (command==='publish'||expected))throw new Error('Capture mutation receipts on stdout.');
  const record=(receipt:Awaited<ReturnType<typeof publishMessages>>)=>{
    const event={command,projectId:current?.release.projectId??bundle.release.projectId,approval:expected,
      before:current?.release.root??null,after:receipt.plan.root,bindings:receipt.plan.bindings,receipt};
    return emit({...event,eventId:digest(event)});
  };
  if(command==='recover'&&!previous)throw new Error('Supply --compare.');
  const bundle:Bundle=command==='recover'?previous!:await json(v.bundle,'bundle');
  if(command==='recover'){
    if(!current || !previous || apps.length!==1)throw new Error('Recovery requires one app and both roots.');
    const prior=await json(v.receipt,'receipt');
    const input={app:apps[0]!,current,previous,receipt:prior.receipt??prior,selection:await json(v.selection,'selection'),retainUntil:until};
    const plan=planRecovery(input);
    return expected?record(await applyRecovery(()=>store,input,expected)):emit(plan);
  }
  if(command==='repartition'){
    if(!current)throw new Error('Missing active root.');
    const plan=planRepartition(current,bundle,apps,until);
    if(!expected)return emit(plan);
    if(expected!==plan.approval)throw new Error('Layout approval changed.');
    return record(await publishLayout(store,current,bundle,apps,plan));
  }
  const plan=deploymentPlan(bundle,apps,current?.release.root??null);
  if(command==='plan')return emit(plan);
  if(command==='verify'){
    const passed=plan.root===current?.release.root;
    if(!passed)process.exitCode=1;
    return emit({passed,plan});
  }
  if(command!=='publish'||expected!==plan.planId)throw new Error('Expected publish --expect-plan matching planId.');
  return record(await publishMessages(store,bundle,apps,plan));
}
