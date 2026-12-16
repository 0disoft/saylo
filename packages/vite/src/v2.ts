import path from 'node:path';
import { loadProjectConfig } from '@0disoft/saylo-typegen/config';
import type { Plugin } from 'vite';
import type { MessageRegistryV2 } from '@0disoft/saylo-core/v2';
import { digest, messageContract, slotOf } from '@0disoft/saylo-core/v2';
import { buildMessageProject } from '@0disoft/saylo-typegen/v2';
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

export function sayloMessages(config: string, registry: MessageRegistryV2, scopes:Readonly<Record<string,readonly string[]>>={}): Plugin {
  const name = 'virtual:saylo/messages';
  const event='saylo:messages:'+registry.projectId;
  let serial=0;
  let active: ReturnType<typeof loadProjectConfig> | undefined;
  let identity:string|undefined;
  return {
    name: 'saylo-v2',
    configureServer(server) {
      const project=loadProjectConfig(config);
      for (const file of [path.resolve(config),project.localesDir,project.reviews,project.messageRegistry])
        if (file) server.watcher.add(file);
    },
    resolveId(id) { if (id === name || (id.startsWith(name+'/')&&Object.hasOwn(scopes,id.slice(name.length+1))))return '\0'+id; },
    async hotUpdate({file}) {
      if (!active || this.environment.name!=='client') return;
      const relative=path.relative(active.localesDir,file);
      if (file!==path.resolve(config) && file!==active.reviews && file!==active.messageRegistry &&
        (relative.startsWith('..') || path.isAbsolute(relative) || !file.endsWith('.json'))) return;
      const ticket=++serial;
      try {
        const project=await buildMessageProject(config,registry.projectId,registry);
        if(ticket!==serial) return [];
        if(identity!==digest(project.refs)) throw new Error('Message names or ABI changed. Regenerate bindings before reloading.');
        this.environment.hot.send(event,{bundle:project.bundle});
      } catch(error) {
        if(ticket===serial) this.environment.hot.send(event,{error:String(error)});
      }
      return [];
    },
    async load(id) {
      const scope=id.startsWith('\0'+name+'/')?scopes[id.slice(name.length+2)]:undefined;
      if (id !== '\0' + name && !scope) return;
      const project = await buildMessageProject(config,registry.projectId,registry);
      if(scope)return scopedBindings(project,scope).code;
      if (this.environment.mode === 'build') {
        for (const [hash,data] of Object.entries(project.bundle.segments))
          this.emitFile({ type: 'asset', fileName: 'saylo/' + hash + '.json', source: JSON.stringify(data) });
        this.emitFile({ type: 'asset', fileName: 'saylo/release.json', source: JSON.stringify(project.bundle.release) });
      }
      if (this.environment.mode !== 'build') {
        active=loadProjectConfig(config);
        identity=digest(project.refs);
        return project.bindings.code + '\nexport const developmentBundle = JSON.parse(' +
          JSON.stringify(JSON.stringify(project.bundle)) + ');\n' +
          'export function connectMessages(runtime,onError=console.error){' +
          'const event='+JSON.stringify(event)+';const listener=msg=>msg.error?onError(msg.error):runtime.update(msg.bundle).catch(onError);' +
          'import.meta.hot?.on(event,listener);return ()=>import.meta.hot?.off(event,listener)}';
      }
      return project.bindings.code + '\nexport const developmentBundle = undefined; export function connectMessages(){return ()=>{}}\n';
    },
  };
}

export * from './message-deployment.js';
export * from './message-optimizer.js';
export { createMessageFileStore } from './message-store.js';
export { planMessageRetention, applyMessageRetention, type Protection } from './message-retention.js';
