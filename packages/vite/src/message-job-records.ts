import path from 'node:path';
import {lstat,mkdir,readFile,readdir,rename,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {digest} from '@0disoft/saylo-core/v2';
import type {deploymentPlan} from './message-verification.js';

export const phases=['planned','staging','staged','committed','verified','cancelled','superseded'] as const;
export type Phase=typeof phases[number];
export const closed=(phase:Phase)=>phase==='cancelled'||phase==='superseded';
export const beforeCommit=(phase:Phase)=>phases.indexOf(phase)<phases.indexOf('committed');
export type Plan=ReturnType<typeof deploymentPlan>;
export interface JobEvent {
  attempt?:string;
  phase:Phase;
  at:number;
  elapsedMs:number;
  code?:string;
  routes?:{route:string;locale:string}[];
  summary?:{requests:number;pages:number;inherited:number;checked?:number;
    seo?:'passed'|'not-run';auditedPages?:number;segments?:number};
}
export interface Job {history?:JobEvent[];executionId?:string;plan:Plan;phase:Phase;updated:number;liveDigest:string|null;proof?:string}
export const jobFolder='.saylo-jobs';
const valid=(id:string)=>/^[a-f0-9]{64}$/.test(id);
export async function jobDirectory(root:string){
  const dir=path.join(root,jobFolder);
  await mkdir(dir,{recursive:true});
  if(!(await lstat(dir)).isDirectory())throw new Error('Invalid job directory.');
  return dir;
}
export async function readJob(root:string,id:string):Promise<Job|undefined>{
  if(!valid(id))throw new Error('Invalid job ID.');
  const file=path.join(await jobDirectory(root),id+'.json');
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
  const dir=await jobDirectory(root);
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
export async function writeJob(dir:string,id:string,job:Job){
  const temp=path.join(dir,'pending-'+randomUUID());
  await writeFile(temp,JSON.stringify({job,hash:digest(job)}),{flag:'wx',flush:true});
  await rename(temp,path.join(dir,id+'.json'));
}
