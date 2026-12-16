import { lockedStore } from './message-retention.js';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { digest, verifyRelease, type Bundle, type Release, type Segment } from '@0disoft/saylo-core/v2';
import { createFileCatalogPromotionStore } from './catalog-promotion-file.js';
import { releaseManifestDigest, releaseManifestPath } from './catalog-release-layout.js';
import type { SegmentStore } from './v2.js';

/** Use a dedicated v2 directory per independent application pointer.
 * Automatic cleanup is disabled. Use a reviewed retention plan. */
export async function createMessageFileStore(directory: string, beforeWrite?:()=>Promise<void>) {
  const root = await realpath(directory);
  const pointer = await createFileCatalogPromotionStore(root);
  const resolve = (name: string) => {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error('Invalid segment filename.');
    return path.join(root,name);
  };
  async function writeImmutable(file: string, data: string) {
    const temp = path.join(root,'.stage-' + randomUUID());
    const handle=await open(temp,'wx');
    try {
      try { await writeFile(handle,data); }
      finally { await handle.close(); }
      try { await link(temp,file); }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
        if (!(await lstat(file)).isFile() || await readFile(file,'utf8') !== data)
          throw new Error('Immutable artifact collision.');
      }
    } finally { await unlink(temp); }
  }
  async function readRelease(id: string): Promise<Release> {
    const data = JSON.parse(await readFile(resolve(id + '.json'),'utf8'));
    const { release } = verifyRelease(data);
    if (release.root !== id) throw new Error('Mismatched root.');
    return release;
  }
  const store: SegmentStore = {
    async putImmutable(name, data) {
      const value = JSON.parse(data);
      const hash = value?.format === 'saylo-catalog-release-v4' ? verifyRelease(value).release.root : digest(value);
      if (name !== hash + '.json') throw new Error('Mismatched artifact name.');
      await writeImmutable(resolve(name),data);
    },
    async retain(id,until) {
      await readRelease(id);
      if (!Number.isSafeInteger(until) || until <= Date.now()) throw new Error('Invalid retention.');
      await writeImmutable(path.join(root,'retain-' + id + '-' + until + '.json'),JSON.stringify({id,until}));
    },
    async compareAndSwap(expected,id) {
      const current = await pointer.readPointer();
      if (current.manifest !== (expected === null ? null : releaseManifestPath(expected))) return false;
      const release = await readRelease(id);
      for (const key of new Set(release.assets.map(row => row.segment))) {
        const data = JSON.parse(await readFile(resolve(key + '.json'),'utf8'));
        if (digest(data) !== key) throw new Error('Mismatched stored segment.');
      }
      const manifest = releaseManifestPath(id);
      for (const folder of ['releases','releases/' + id]) {
        const location = path.join(root,folder);
        await mkdir(location,{recursive:true});
        if (!(await lstat(location)).isDirectory()) throw new Error('Invalid manifest directory.');
      }
      await writeImmutable(path.join(root,manifest),JSON.stringify(release));
      await pointer.compareAndSwap(current,manifest);
      return true;
    },
  };
  async function readBundle(id:string):Promise<Bundle>{
    const release=await readRelease(id);
    const segments:Record<string,Segment>={};
    for(const hash of new Set(release.assets.map(row=>row.segment))){
      const data=JSON.parse(await readFile(resolve(hash+'.json'),'utf8'));
      if(digest(data)!==hash)throw new Error('Mismatched stored segment.');
      segments[hash]=data;
    }
    return {release,segments};
  }
  const guarded=<T>(work:()=>Promise<T>)=>lockedStore(root,async()=>{await beforeWrite?.();return work();});
  return {
    readBundle,
    putImmutable:(name:string,data:string)=>guarded(()=>store.putImmutable(name,data)),
    retain:(id:string,until:number)=>guarded(()=>store.retain(id,until)),
    compareAndSwap:(expected:string|null,id:string)=>guarded(()=>store.compareAndSwap(expected,id)),
    async current(): Promise<Bundle | undefined> {
    const { manifest } = await pointer.readPointer();
    if (!manifest) return;
    return readBundle(releaseManifestDigest(manifest)!);
  } };
}
