import {bindMessage} from './message-context.js';
import {buildRouteAssets,type RouteBuild} from './message-routes.js';
export * from './message-routes.js';
import path from 'node:path';
import { loadProjectConfig } from '@0disoft/saylo-typegen/config';
import type { Plugin } from 'vite';
import type { MessageRegistryV2 } from '@0disoft/saylo-core/v2';
import { messagePatch,messageDelta,type Bundle,digest, messageContract, slotOf } from '@0disoft/saylo-core/v2';
import { buildMessageProject,createMessageBuildSession } from '@0disoft/saylo-typegen/v2';
export * from './message-verification.js';

export function scopedBindings(project:Pick<Awaited<ReturnType<typeof buildMessageProject>>,'refs'|'contract'>,keys:readonly string[]) {
  const {projectId,baseLocale}=project.contract;
  const groups=new Map<string,Array<[string,typeof project.refs[string]]>>();
  const allowed=new Set(project.contract.slots);
  const refs=[...new Set(keys)].map(key=>{
    const ref=project.refs[key];
    if(!ref||!allowed.has(slotOf(ref,projectId)))throw new Error('Unknown message '+key);
    const i=key.indexOf(':'),name=key.slice(0,i),rows=groups.get(name)??[];
    rows.push([key.slice(i+1),ref]);
    groups.set(name,rows);
    return ref;
  });
  const messages=Object.fromEntries([...groups].map(([k,v])=>[k,Object.fromEntries(v)]));
  const contract=messageContract(projectId,baseLocale,refs);
  return {messages,contract,code:'export const messages=JSON.parse('+JSON.stringify(JSON.stringify(messages))+');\nexport const contract='+JSON.stringify(contract)+';'};
}

export function sayloMessages(config: string, registry: MessageRegistryV2, scopes:Readonly<Record<string,readonly string[]>>={}, incremental:boolean|'patch'=false,routes?:RouteBuild): Plugin {
  const name = 'virtual:saylo/messages';
  const event='saylo:messages:'+registry.projectId;
  const session=incremental?createMessageBuildSession(config,registry.projectId,registry):undefined;
  const build=(file?:string)=>session?session.build(file):buildMessageProject(config,registry.projectId,registry);
  let built:ReturnType<typeof build>|undefined;
  let emitted=false;
  let latest:Bundle|undefined;
  let serial=0;
  let active: ReturnType<typeof loadProjectConfig> | undefined;
  let identity:string|undefined;
  return {
    name: 'saylo-v2',
    buildStart(){built=undefined;emitted=false;},
    configureServer(server) {
      if(incremental)server.ws.on(event+':sync',(_,client)=>{
        if(latest)client.send(event,{bundle:latest});
      });
      const project=loadProjectConfig(config);
      for (const file of [path.resolve(config),project.localesDir,project.reviews,project.messageRegistry])
        if (file) server.watcher.add(file);
    },
    resolveId(id) { if(id==='virtual:saylo/review')return '\0'+id; if (id === name || (id.startsWith(name+'/')&&Object.hasOwn(scopes,id.slice(name.length+1))))return '\0'+id; },
    async hotUpdate({file}) {
      if (!active || this.environment.name!=='client') return;
      const relative=path.relative(active.localesDir,file);
      if (file!==path.resolve(config) && file!==active.reviews && file!==active.messageRegistry &&
        (relative.startsWith('..') || path.isAbsolute(relative) || !file.endsWith('.json'))) return;
      const ticket=++serial;
      try {
        const project=await build(file);
        if(ticket!==serial) return [];
        if(identity!==digest(project.refs)) throw new Error('Message names or ABI changed. Regenerate bindings before reloading.');
        const previous=latest;
        latest=project.bundle;
        if(incremental==='patch' && previous){
          const patch=messagePatch(previous,latest);
          const ratio=(patch.changedAssets.length+patch.removedAddresses.length)/Math.max(1,latest.release.assets.length);
          const smaller=ratio<0.7 && Buffer.byteLength(JSON.stringify(patch))<Buffer.byteLength(JSON.stringify(latest));
          this.environment.hot.send(event,smaller?{patch}:{bundle:latest});
        }else if(incremental && previous)this.environment.hot.send(event,{delta:messageDelta(previous,latest)});
        else this.environment.hot.send(event,{bundle:latest});
      } catch(error) {
        if(ticket===serial) this.environment.hot.send(event,{error:String(error)});
      }
      return [];
    },
    async load(id) {
      if(id==='\0virtual:saylo/review')return this.environment.mode==='build'?
        'export function bindMessage(){return ()=>{}}':'export const bindMessage='+bindMessage.toString()+';';
      const scope=id.startsWith('\0'+name+'/')?scopes[id.slice(name.length+2)]:undefined;
      if (id !== '\0' + name && !scope) return;
      const project=this.environment.mode==='build'?await (built??=build()):await build();
      if(scope && this.environment.mode!=='build')return scopedBindings(project,scope).code;
      if (this.environment.mode === 'build' && !emitted) {
        emitted=true;
        const output=routes?await buildRouteAssets(project,routes):undefined;
        const bundle=output?.bundle??project.bundle;
        if(output&&!output.fallback){
          for(const [fileName,source] of output.files)
            if(!Object.hasOwn(bundle.segments,fileName.slice(0,-5)))this.emitFile({type:'asset',fileName:'saylo/'+fileName,source});
          for(const row of output.index.routes){
            const source=scopedBindings(project,row.bindings).code;
            this.emitFile({type:'asset',fileName:'saylo/routes/'+digest(row.route)+'.mjs',source});
          }
        }
        for (const [hash,data] of Object.entries(bundle.segments))
          this.emitFile({ type: 'asset', fileName: 'saylo/' + hash + '.json', source: JSON.stringify(data) });
        this.emitFile({ type: 'asset', fileName: 'saylo/release.json', source: JSON.stringify(bundle.release) });
      }
      if (this.environment.mode !== 'build') {
        latest=project.bundle;
        active=loadProjectConfig(config);
        identity=digest(project.refs);
        return project.bindings.code + '\nexport const developmentBundle = JSON.parse(' +
          JSON.stringify(JSON.stringify(project.bundle)) + ');\n' +
          (incremental?"import {applyMessageDelta,applyMessagePatch} from '@0disoft/saylo-core/v2';":"")+
          'export function connectMessages(runtime,onError=console.error){' +
          'const event='+JSON.stringify(event)+';let current=developmentBundle;let work=Promise.resolve();'+
          'const listener=msg=>{work=work.then(async()=>{if(msg.error)return onError(msg.error);'+
          (incremental?'const next=msg.bundle??(msg.patch?applyMessagePatch(current,msg.patch):applyMessageDelta(current,msg.delta));':'const next=msg.bundle;')+
          'await runtime.update(next);current=next;'+
          '}).catch(error=>{if(msg.delta||msg.patch)import.meta.hot?.send(event+":sync",{});onError(error)})};'+
          'import.meta.hot?.on(event,listener);return ()=>import.meta.hot?.off(event,listener)}';
      }
      if(scope)return scopedBindings(project,scope).code;
      return project.bindings.code + '\nexport const developmentBundle = undefined; export function connectMessages(){return ()=>{}}\n';
    },
  };
}

export * from './message-deployment.js';
export * from './message-optimizer.js';
export { createMessageFileStore } from './message-store.js';
export { recoverMessageRetention,unlockMessageStore,planMessageRetention, applyMessageRetention, type Protection } from './message-retention.js';
export * from './message-live.js';
export {diagnoseDeployment,cancelDeployment,newExecutionId,deploymentStatus,deploymentRollback,runDeployment} from './message-jobs.js';
