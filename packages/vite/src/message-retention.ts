import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { digest, verifyRelease, type Release } from '@0disoft/saylo-core/v2';
import { createFileCatalogPromotionStore } from './catalog-promotion-file.js';
import { releaseManifestDigest } from './catalog-release-layout.js';

export interface Protection {
  readonly complete:true;
  readonly roots:readonly string[];
  readonly asOf:number;
  readonly graceMs:number;
}
export async function lockedStore<T>(root:string,work:()=>Promise<T>) {
  const lock=path.join(root,'.saylo-storage.lock');
  await mkdir(lock);
  try{return await work();} finally{await rmdir(lock);}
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
  for(const name of (await readdir(root)).sort()){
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
  const data={format:'saylo-message-retention/v1',root,pointer,policy,inventory:digest([...files]),active,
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
    const staged:{file:string;temp:string}[]=[];
    const tempDir=path.join(root,'.retention-'+expected);
    await mkdir(tempDir);
    try {
      for(const name of plan.candidates){
        const file=path.join(root,name),temp=path.join(tempDir,String(staged.length));
        await rename(file,temp);
        staged.push({file,temp});
      }
    } catch(error) {
      for(const pair of staged.reverse())await rename(pair.temp,pair.file);
      await rmdir(tempDir);
      throw error;
    }
    for(const pair of staged)await unlink(pair.temp);
    await rmdir(tempDir);
    return {...plan,removed:staged.length};
  });
}
