import {messageConnector} from './message-hmr.js';
import {bindMessage} from './message-context.js';
import {scopedBindings,buildRouteAssets,type RouteBuild} from './message-routes.js';
export * from './message-routes.js';
import path from 'node:path';
import { loadProjectConfig } from '@0disoft/saylo-typegen/config';
import type { Plugin } from 'vite';
import type { MessageRegistryV2 } from '@0disoft/saylo-core/v2';
import { messagePatch,messageDelta,type Bundle,digest } from '@0disoft/saylo-core/v2';
import { buildMessageProject,createMessageBuildSession } from '@0disoft/saylo-typegen/v2';
export * from './message-verification.js';


export interface MessagePluginOptions {
  config:string;
  registry:MessageRegistryV2;
  scopes?:Readonly<Record<string,readonly string[]>>;
  development?:{updates?:boolean|'patch';indexed?:boolean};
  routes?:RouteBuild;
}
type RoutePlanOptions = Omit<MessagePluginOptions,'routes'> & {
  routes(project:Pick<Awaited<ReturnType<typeof buildMessageProject>>,'contract'|'refs'>):RouteBuild;
};
export function sayloMessages(options:MessagePluginOptions|RoutePlanOptions):Plugin;
export function sayloMessages(config:string,registry:MessageRegistryV2,scopes?:MessagePluginOptions['scopes'],incremental?:boolean|'patch',routes?:RouteBuild):Plugin;
export function sayloMessages(input:string|MessagePluginOptions|RoutePlanOptions,prior?:MessageRegistryV2,groups:MessagePluginOptions['scopes']={},mode:boolean|'patch'=false,delivery?:RouteBuild):Plugin {
  if(typeof input==='string'&&!prior)throw new TypeError('Missing message registry');
  const {config,registry,scopes={},development,routes}=typeof input==='string'?
    {config:input,registry:prior!,scopes:groups,development:{updates:mode},routes:delivery}:input;
  const incremental=development?.updates??false;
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
        const project=session&&development?.indexed?await session.enqueue(file):await build(file);
        if(ticket!==serial) return [];
        if(identity!==digest(project.refs)) throw new Error('Message names or ABI changed. Update the registry if needed and regenerate bindings before reloading. For Vite starters run saylo bindings --v2 --write.');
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
        const plan=typeof routes==='function'?routes({contract:project.contract,refs:project.refs}):routes;
        const output=plan?await buildRouteAssets(project,plan):undefined;
        const bundle=output?.bundle??project.bundle;
        if(output&&!output.fallback){
          if(output.report)this.emitFile({type:'asset',fileName:'saylo/delivery-report.json',source:JSON.stringify(output.report)});
          for(const [fileName,source] of output.files)
            if(!Object.hasOwn(bundle.segments,fileName.slice(0,-5)))this.emitFile({type:'asset',fileName:'saylo/'+fileName,source});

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
          'export const connectMessages=('+messageConnector.toString()+')(import.meta.hot,'+
          JSON.stringify(event)+',developmentBundle,'+(incremental?'applyMessageDelta,applyMessagePatch':'undefined,undefined')+');';
      }
      if(scope)return scopedBindings(project,scope).code;
      return project.bindings.code + '\nexport const developmentBundle = undefined; export function connectMessages(){return ()=>{}}\n';
    },
  };
}

export * from './message-deployment.js';
export {optimizeSegments,optimizeDelivery,type DeliveryBudget} from './message-optimizer.js';
export { createMessageFileStore } from './message-store.js';
export { recoverMessageRetention,unlockMessageStore,planMessageRetention, applyMessageRetention, type Protection } from './message-retention.js';
export * from './message-live.js';
export {deploymentReport,diagnoseDeployment,cancelDeployment,newExecutionId,deploymentStatus,deploymentRollback,runDeployment} from './message-jobs.js';
