import path from 'node:path';
import {lstat,mkdir,readFile,readdir,rename,writeFile,realpath} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {digest,type Bundle} from '@0disoft/saylo-core/v2';
import {lockedStore} from './message-retention.js';
import {createMessageFileStore} from './message-store.js';
import {deploymentPlan,type App} from './message-verification.js';
import {stageBundle,promote} from './message-deployment.js';
import {verifyLiveMessages,type LiveCheck} from './message-live.js';

const phases=['planned','staging','staged','committed','verified','cancelled','superseded'] as const;
type Phase=typeof phases[number];
type Plan=ReturnType<typeof deploymentPlan>;
const closed=(phase:Phase)=>phase==='cancelled'||phase==='superseded';
export const newExecutionId=()=>digest(randomUUID());
interface Job {executionId?:string;plan:Plan;phase:Phase;updated:number;liveDigest:string|null;proof?:string}
const valid=(id:string)=>/^[a-f0-9]{64}$/.test(id);
async function directory(root:string){
  const dir=path.join(root,'.saylo-jobs');
  await mkdir(dir,{recursive:true});
  if(!(await lstat(dir)).isDirectory())throw new Error('Invalid job directory.');
  return dir;
}
export async function readJob(root:string,id:string):Promise<Job|undefined>{
  if(!valid(id))throw new Error('Invalid job ID.');
  const file=path.join(await directory(root),id+'.json');
  let info;
  try{info=await lstat(file);}catch(error){
    if(error instanceof Error && 'code' in error && error.code==='ENOENT')return;
    throw error;
  }
  if(!info.isFile())throw new Error('Invalid job record.');
  const {job,hash}:{job:Job;hash:string}=JSON.parse(await readFile(file,'utf8'));
  const {planId,...body}=job.plan;
  if(digest(job)!==hash||!Number.isSafeInteger(job.updated)||!phases.includes(job.phase)||(job.executionId??planId)!==id||
    digest(body)!==planId||!valid(body.root)||(body.expected!==null&&!valid(body.expected)))throw new Error('Damaged deployment job.');
  return job;
}
export async function listJobs(root:string){
  const dir=await directory(root);
  const jobs:Job[]=[];
  for(const name of (await readdir(dir)).sort()){
    if(/^pending-[a-f0-9-]{36}$/.test(name))continue;
    if(!/^[a-f0-9]{64}\.json$/.test(name))throw new Error('Unknown job record.');
    const job=await readJob(root,name.slice(0,-5));
    if(!job)throw new Error('Missing job record.');
    jobs.push(job);
  }
  return jobs;
}
async function advance(root:string,id:string,plan:Plan,phase:Phase,liveDigest:string|null,proof?:string){
  return lockedStore(root,async()=>{
    const dir=await directory(root),previous=await readJob(root,id);
    if(previous && (closed(previous.phase)||previous.plan.planId!==plan.planId))throw new Error('Closed or conflicting deployment.');
    if(closed(phase)){
      if(!previous||phases.indexOf(previous.phase)>=3)throw new Error('Cannot cancel installed deployment.');
      const active=(await (await createMessageFileStore(root)).current())?.release.root??null;
      if(active===plan.root)throw new Error('Cannot cancel installed deployment.');
      phase=active===plan.expected?'cancelled':'superseded';
    }
    if(previous && previous.liveDigest!==liveDigest)throw new Error('Live checks changed.');
    if(previous && phases.indexOf(previous.phase)>=phases.indexOf(phase))return previous;
    const job:Job={executionId:id,plan,phase,liveDigest,updated:Date.now(),...(proof?{proof}:{})};
    const temp=path.join(dir,'pending-'+randomUUID());
    await writeFile(temp,JSON.stringify({job,hash:digest(job)}),{flag:'wx',flush:true});
    await rename(temp,path.join(dir,id+'.json'));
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
  return {job,active,installed:active===job.plan.root,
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
  const mark=async(phase:Phase,proof?:string)=>{
    const job=await advance(root,id,plan,phase,liveDigest,proof);
    options.progress?.(job.phase);
    return job;
  };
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
  job=await mark('verified',digest(report??plan));
  return {job,receipt:{format:'saylo-catalog-transition/v2' as const,plan},report};
}
