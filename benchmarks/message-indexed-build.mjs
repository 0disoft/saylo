// Run after building the workspaces. Use Node with --max-old-space-size=4096.
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createMessageBuildSession} from '@0disoft/saylo-typegen/v2';
import {digest} from '@0disoft/saylo-core/v2';
const root=await mkdtemp(path.join(tmpdir(),'saylo-248-bench-'));
try{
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
}finally{await rm(root,{recursive:true,force:true})}
