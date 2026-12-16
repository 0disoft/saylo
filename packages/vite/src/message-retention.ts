import {jobFolder,listJobs} from './message-job-records.js';
import { writeFile, lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { digest, verifyRelease, type Release } from '@0disoft/saylo-core/v2';
import { createFileCatalogPromotionStore } from './catalog-promotion-file.js';
import { releaseManifestDigest } from './catalog-release-layout.js';

export interface Protection {
  readonly rollbackMs?:number;
  readonly complete:true;
  readonly roots:readonly string[];
  readonly asOf:number;
  readonly graceMs:number;
}
export async function lockedStore<T>(root:string,work:()=>Promise<T>) {
  const lock=path.join(root,'.saylo-storage.lock');
  await mkdir(lock);
  const owner=path.join(lock,'owner');
  let initialized=false;
  try{
    await writeFile(owner,String(process.pid),{flag:'wx'});
    initialized=true;
    return await work();
  }finally{
    try { await unlink(owner); }
    catch(error){
      if(initialized || !(error instanceof Error && 'code' in error && error.code==='ENOENT'))throw error;
    }
    await rmdir(lock);
  }
}

const hex=/^[a-f0-9]{64}$/;
async function inventory(root:string, policy:Protection) {
  if(policy?.complete!==true || !Array.isArray(policy.roots) || !policy.roots.every(id=>typeof id==='string'&&hex.test(id)) ||
    !Number.isSafeInteger(policy.graceMs)||policy.graceMs<0|| !Number.isSafeInteger(policy.asOf) ||
    policy.asOf<0 || policy.asOf>Date.now()) throw new Error('Incomplete protection inventory.');
  const store=await createFileCatalogPromotionStore(root);
  const pointer=await store.readPointer();
  const active=pointer.manifest && releaseManifestDigest(pointer.manifest);
  if(!active) throw new Error('Missing active root.');
  const keep=new Set([active,...policy.roots]);
  const rollbackMs=policy.rollbackMs??policy.graceMs;
  if(!Number.isSafeInteger(rollbackMs)||rollbackMs<0)throw new Error('Invalid rollback window.');
  const entries=(await readdir(root)).sort();
  const jobs=entries.includes(jobFolder)?await listJobs(root):[];
  for(const {phase,plan,updated} of jobs){
    if(phase==='cancelled'||phase==='superseded')continue;
    if(phase==='staging'||phase==='planned')throw new Error('Incomplete staging inventory. Resume deployment before retention.');
    if(phase!=='verified'||updated>policy.asOf-rollbackMs){
      keep.add(plan.root);
      if(plan.expected)keep.add(plan.expected);
    }
  }
  const releases=new Map<string,Release>(),segments=new Set<string>();
  const mirrors=new Map<string,string>();
  const pins=new Map<string,string>();
  const files=new Map<string,{size:number;mtime:number;hash:string}>();
  async function read(name:string){
    const file=path.join(root,name);
    const info=await lstat(file);
    if(!info.isFile())throw new Error('Invalid inventory file '+name);
    const text=await readFile(file,'utf8');
    files.set(name,{size:info.size,mtime:info.mtimeMs,hash:digest(text)});
    return JSON.parse(text);
  }
  for(const name of entries){
    if(name===jobFolder)continue;
    if(name==='current.json'||name==='.saylo-storage.lock')continue;
    if(name==='releases'){
      const dir=path.join(root,name);
      if(!(await lstat(dir)).isDirectory())throw new Error('Invalid releases directory.');
      for(const id of (await readdir(dir)).sort()){
        if(!hex.test(id)||!(await lstat(path.join(dir,id))).isDirectory()) throw new Error('Unexpected release directory.');
        const contents=await readdir(path.join(dir,id));
        if(!contents.length)continue;
        if(contents.length!==1||contents[0]!=='manifest.json') throw new Error('Incomplete release inventory.');
        const file='releases/'+id+'/manifest.json';
        if(verifyRelease(await read(file)).release.root!==id)throw new Error('Invalid release mirror.');
        mirrors.set(id,file);
      }
    }else if(/^retain-[a-f0-9]{64}-\d+\.json$/.test(name)){
      const {id,until}=await read(name);
      if(!hex.test(id)||!Number.isSafeInteger(until)||name!=='retain-'+id+'-'+until+'.json') throw new Error('Invalid pin.');
      pins.set(name,id);
      if(until>policy.asOf)keep.add(id);
    }else if(/^[a-f0-9]{64}\.json$/.test(name)){
      const id=name.slice(0,-5);
      const data=await read(name);
      if(data.format==='saylo-catalog-release-v4'){
        const {release}=verifyRelease(data);
        if(release.root!==id)throw new Error('Invalid release.');
        releases.set(id,release);
      }else if(data.format==='saylo-message-segment/v1' && digest(data)===id) segments.add(id);
      else throw new Error('Invalid artifact.');
    }else throw new Error('Unexpected storage entry: '+name);
  }
  const recent=(file:string)=>files.get(file)!.mtime>policy.asOf-policy.graceMs;
  for(const [id,file] of mirrors)if(recent(file))keep.add(id);
  for(const [file,id] of pins)if(recent(file))keep.add(id);
  if(!mirrors.has(active))throw new Error('Missing active manifest.');
  for(const id of [...keep,...mirrors.keys(),...pins.values()])
    if(!releases.has(id))throw new Error('Missing protected or referenced root.');
  const usage=new Map<string,number>();
  const protectedSegments=new Set<string>();
  for(const [id,release] of releases){
    if(recent(id+'.json'))keep.add(id);
    for(const hash of new Set(release.assets.map(row=>row.segment))){
      if(!segments.has(hash))throw new Error('Missing segment.');
      usage.set(hash,(usage.get(hash)??0)+1);
      if(keep.has(id))protectedSegments.add(hash);
    }
  }
  const candidates:string[]=[];
  for(const [file,id] of pins)if(!keep.has(id)) candidates.push(file);
  for(const id of releases.keys())if(!keep.has(id)){
    const mirror=mirrors.get(id);
    if(mirror)candidates.push(mirror);
    candidates.push(id+'.json');
  }
  let sharedBytes=0;
  for(const id of segments){
    const name=id+'.json';
    if(!protectedSegments.has(id)&&!recent(name))candidates.push(name);
    sharedBytes+=Math.max(0,(usage.get(id)??0)-1)*files.get(name)!.size;
  }
  const sum=(names:Iterable<string>)=>[...names].reduce((n,file)=>n+files.get(file)!.size,0);
  const data={format:'saylo-message-retention/v1',root,pointer,policy,...(jobs.length?{jobs:digest(jobs)}:{}),inventory:digest([...files]),active,
    protectedRoots:[...keep].sort(),totalBytes:sum(files.keys()),sharedBytes,reclaimableBytes:sum(candidates),candidates};
  return {...data,planId:digest(data)};
}

export async function planMessageRetention(directory:string,policy:Protection){
  const root=await realpath(directory);
  return lockedStore(root,()=>inventory(root,policy));
}

export async function applyMessageRetention(directory:string,policy:Protection,expected:string){
  const root=await realpath(directory);
  return lockedStore(root,async()=>{
    const plan=await inventory(root,policy);
    if(plan.planId!==expected)throw new Error('Retention plan changed.');
    const tempDir=path.join(root,'.retention-'+expected);
    await mkdir(tempDir);
    const {planId,...body}=plan;
    const pending=path.join(tempDir,'pending.json');
    await writeFile(pending,JSON.stringify(body),{flag:'wx',flush:true});
    await rename(pending,path.join(tempDir,'moving.json'));
    try {
      for(const [i,name] of plan.candidates.entries())
        await rename(path.join(root,name),path.join(tempDir,String(i)));
      await rename(path.join(tempDir,'moving.json'),path.join(tempDir,'committed.json'));
    }catch(error){
      await recoverLocked(root,expected);
      throw error;
    }
    await recoverLocked(root,expected);
    return {...plan,removed:plan.candidates.length};
  });
}

async function recoverLocked(root:string,id:string){
  if(!hex.test(id))throw new Error('Invalid retention ID.');
  const dir=path.join(root,'.retention-'+id);
  if(!(await lstat(dir)).isDirectory())throw new Error('Unsafe retention directory.');
  const contents=new Set(await readdir(dir));
  if(!contents.size||contents.size===1&&contents.has('pending.json')){
    if(contents.size)await unlink(path.join(dir,'pending.json'));
    await rmdir(dir);
    return {action:'cleared',count:0};
  }
  const committed=contents.has('committed.json');
  const marker=committed?'committed.json':'moving.json';
  const file=path.join(dir,marker);
  if(!(await lstat(file)).isFile())throw new Error('Missing retention record.');
  const body=JSON.parse(await readFile(file,'utf8'));
  if(digest(body)!==id||body.root!==root||body.format!=='saylo-message-retention/v1'||!Array.isArray(body.candidates))
    throw new Error('Damaged retention record.');
  const names:string[]=body.candidates;
  contents.delete(marker);
  const pending:{source:string;target:string}[]=[];
  for(const [i,name] of names.entries()){
    if(typeof name!=='string'||!(/^(?:[a-f0-9]{64}|retain-[a-f0-9]{64}-\d+)\.json$/.test(name)||
      /^releases\/[a-f0-9]{64}\/manifest\.json$/.test(name)))throw new Error('Invalid retained path.');
    if(!contents.delete(String(i)))continue;
    const source=path.join(dir,String(i)),target=path.join(root,name);
    if(!(await lstat(source)).isFile()||await realpath(path.dirname(target))!==path.dirname(target))
      throw new Error('Unsafe recovery location.');
    if(!committed && (await readdir(path.dirname(target))).includes(path.basename(target)))throw new Error('Restore conflict.');
    pending.push({source,target});
  }
  if(contents.size)throw new Error('Unrecognized retained files.');
  for(const {source,target} of pending.reverse()){
    if(committed)await unlink(source);
    else await rename(source,target);
  }
  await unlink(file);
  await rmdir(dir);
  return {action:committed?'deleted':'restored',count:pending.length};
}

export async function recoverMessageRetention(directory:string,id:string){
  const root=await realpath(directory);
  return lockedStore(root,()=>recoverLocked(root,id));
}

/** Explicit local-only recovery. Never infer owner death from elapsed time. */
export async function unlockMessageStore(directory:string,expectedPid:number){
  const root=await realpath(directory),lock=path.join(root,'.saylo-storage.lock');
  if(!Number.isSafeInteger(expectedPid)||expectedPid<1||!(await lstat(lock)).isDirectory())
    throw new Error('Invalid lock owner.');
  const owner=path.join(lock,'owner');
  async function checkOwner(){
    if(await readFile(owner,'utf8')!==String(expectedPid))throw new Error('Lock owner changed.');
    try{
      process.kill(expectedPid,0);
      throw new Error('Storage owner is still running.');
    }catch(error){
      if(!(error instanceof Error && 'code' in error && error.code==='ESRCH'))throw error;
    }
  }
  await checkOwner();
  const guard=path.join(root,'.saylo-unlock');
  await mkdir(guard);
  try{
    await checkOwner();
    await unlink(owner);
    await rmdir(lock);
  }finally{await rmdir(guard);}
  return {unlocked:expectedPid};
}
