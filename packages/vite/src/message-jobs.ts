import {readdir,realpath} from 'node:fs/promises';
import {jobDirectory,jobFolder,listJobs,phases,readJob,writeJob,type Job,type JobEvent,type Phase,type Plan} from './message-job-records.js';
import {randomUUID} from 'node:crypto';
import {digest,type Bundle} from '@0disoft/saylo-core/v2';
import {lockedStore} from './message-retention.js';
import {createMessageFileStore} from './message-store.js';
import {deploymentPlan,type App} from './message-verification.js';
import {stageBundle,promote} from './message-deployment.js';
import {verifyLiveMessages,type LiveCheck} from './message-live.js';

const closed=(phase:Phase)=>phase==='cancelled'||phase==='superseded';
export const newExecutionId=()=>digest(randomUUID());
async function advance(root:string,id:string,plan:Plan,phase:Phase,liveDigest:string|null,proof?:string,event?:JobEvent){
  return lockedStore(root,async()=>{
    const dir=await jobDirectory(root),previous=await readJob(root,id);
    if(previous && (closed(previous.phase)||previous.plan.planId!==plan.planId))throw new Error('Closed or conflicting deployment.');
    if(closed(phase)){
      if(!previous||phases.indexOf(previous.phase)>=3)throw new Error('Cannot cancel installed deployment.');
      const active=(await (await createMessageFileStore(root)).current())?.release.root??null;
      if(active===plan.root)throw new Error('Cannot cancel installed deployment.');
      phase=active===plan.expected?'cancelled':'superseded';
    }
    if(previous && previous.liveDigest!==liveDigest)throw new Error('Live checks changed.');
    if(previous && phases.indexOf(previous.phase)>=phases.indexOf(phase)){
      if(!event?.code && !(phase==='verified'&&event))return previous;
      phase=previous.phase;
    }
    const updated=Date.now();
    const history=[...(previous?.history??[]),event??{phase,at:updated,elapsedMs:0}];
    const job:Job={executionId:id,plan,phase,liveDigest,updated,history,...(proof?{proof}:previous?.proof?{proof:previous.proof}:{})};
    await writeJob(dir,id,job);
    return job;
  });
}
export async function cancelDeployment(directory:string,id:string,expected:string){
  const root=await realpath(directory),job=await readJob(root,id);
  if(!job||job.plan.planId!==expected)throw new Error('Deployment approval mismatch.');
  return advance(root,id,job.plan,'cancelled',job.liveDigest);
}
export async function deploymentStatus(directory:string,id:string){
  const root=await realpath(directory),job=await readJob(root,id);
  if(!job)throw new Error('Unknown deployment job.');
  const active=(await (await createMessageFileStore(root)).current())?.release.root??null;
  return {job,active,installed:!closed(job.phase)&&active===job.plan.root,
    resumable:!closed(job.phase)&&(active===job.plan.root||active===job.plan.expected&&phases.indexOf(job.phase)<3)};
}
export async function deploymentRollback(directory:string,id:string,apps:readonly App[]){
  const {job,installed}=await deploymentStatus(directory,id);
  if(!installed||!job.plan.expected)throw new Error('No available rollback.');
  const bundle=await (await createMessageFileStore(directory)).readBundle(job.plan.expected);
  return {bundle,plan:deploymentPlan(bundle,apps,job.plan.root)};
}
export async function runDeployment(directory:string,bundle:Bundle,apps:readonly App[],approval:string,
  options:{executionId?:string;live?:LiveCheck;progress?:(phase:Phase)=>void}={}){
  const root=await realpath(directory),id=options.executionId??approval;
  const existing=await readJob(root,id);
  if(existing && closed(existing.phase))throw new Error('Closed deployment.');
  const store=await createMessageFileStore(root,async()=>{
    const job=await readJob(root,id);
    if(!job||closed(job.phase)||job.plan.planId!==approval)throw new Error('Closed or conflicting deployment.');
  });
  const active=(await store.current())?.release.root??null;
  const plan=deploymentPlan(bundle,apps,existing?existing.plan.expected:active);
  if(plan.planId!==approval)throw new Error('Deployment approval mismatch.');
  if(existing && active!==plan.root && (active!==plan.expected||phases.indexOf(existing.phase)>=3))
    throw new Error('Stale deployment job.');
  const liveDigest=options.live?digest(options.live):null;
  if(existing && existing.liveDigest!==liveDigest)throw new Error('Live checks changed.');
  let phase:Phase=existing?.phase??'planned';
  const attempt=randomUUID();
  let started=performance.now();
  function event(step:Phase):JobEvent{
    const elapsedMs=Math.round(performance.now()-started);
    started=performance.now();
    return {attempt,phase:step,at:Date.now(),elapsedMs};
  }
  const mark=async(step:Phase,proof?:string,summary?:JobEvent['summary'])=>{
    phase=step;
    const job=await advance(root,id,plan,step,liveDigest,proof,{...event(step),...(summary?{summary}:{})});
    options.progress?.(job.phase);
    return job;
  };
  try{
  if(!existing)await mark('planned');
  if(active!==plan.root){
    await mark('staging');
    await stageBundle(store,bundle);
    await mark('staged');
    await promote(store,bundle,apps,plan);
  }
  let job=await mark('committed');
  const current=await store.current();
  if(!current||deploymentPlan(current,apps,plan.expected).planId!==approval)throw new Error('Deployment superseded.');
  const report=options.live?await verifyLiveMessages(current,apps,options.live):undefined;
  if(report&&!report.passed)throw new Error('Live verification failed.');
  if((await store.current())?.release.root!==plan.root)throw new Error('Deployment superseded.');
  job=await mark('verified',digest(report??plan),report?{requests:report.requests,pages:report.pages.length,inherited:report.inherited.length}:undefined);
  return {job,receipt:{format:'saylo-catalog-transition/v2' as const,plan},report};
  }catch(error){
    const code=error instanceof Error && error.name==='AbortError'?'ABORTED':
      phase==='committed'?'VERIFY_FAILED':phase==='staged'?'PROMOTION_FAILED':'STAGING_FAILED';
    const routes=options.live?.pages?.map(({route,locale})=>({route,locale}));
    try{
      const current=await readJob(root,id);
      if(current&&!closed(current.phase))await advance(root,id,plan,current.phase,liveDigest,undefined,
        {...event(phase),code,...(routes?{routes}:{})});
    }catch(recordError){throw new AggregateError([error,recordError],'Deployment and history write failed.');}
    throw error;
  }
}

export async function diagnoseDeployment(directory:string,protection?:import('./message-retention.js').Protection){
  const root=await realpath(directory);
  const entries=await readdir(root);
  const jobs=entries.includes(jobFolder)?await listJobs(root):[];
  const store=await createMessageFileStore(root);
  const active=(await store.current())?.release.root??null;
  const pending=jobs.filter(j=>!closed(j.phase)&&j.phase!=='verified').map(job=>({
    executionId:job.executionId??job.plan.planId,phase:job.phase,
    attempts:new Set(job.history?.map(e=>e.attempt).filter(Boolean)).size,
    lastEvent:job.history?.at(-1),
    action:job.plan.root===active?'verify':job.plan.expected===active&&job.phase!=='committed'?'resume':'inspect'
  }));
  const previous=new Set(jobs.filter(j=>!closed(j.phase)&&j.plan.root===active).map(j=>j.plan.expected));
  const rollbackRoots=[...previous].filter(id=>id!==null&&id!==active&&entries.includes(id+'.json'));
  const quarantines=entries.filter(name=>name.startsWith('.retention-'));
  const locked=entries.includes('.saylo-storage.lock')||entries.includes('.saylo-promotion.lock');
  const storage=protection&&active&&!locked&&!quarantines.length?
    await (await import('./message-retention.js')).planMessageRetention(root,protection):undefined;
  return {active,locked,quarantines,rollbackRoots,pending,
    latestVerified:jobs.filter(j=>j.phase==='verified'&&j.plan.root===active).sort((a,b)=>b.updated-a.updated)[0]?.history?.slice().reverse().find(e=>e.phase==='verified'&&!e.code),
    ...(storage?{totalBytes:storage.totalBytes,reclaimableBytes:storage.reclaimableBytes,protectedRoots:storage.protectedRoots}:{})};
}
