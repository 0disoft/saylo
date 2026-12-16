import {digest,compileMessages} from '@0disoft/saylo-core/v2';
import type {ParsedCatalog} from '@0disoft/saylo-core';
import {parseMessageRegistry,planMessageRegistry} from './message-registry.js';
import {generateBindings} from './v2.js';

export function v2Starter(root:string,catalog:ParsedCatalog,previous:string|null,
  add:(file:string,text:string)=>void,adapter?:string){
  const base=catalog.locale;
  const projectId=previous?parseMessageRegistry(previous).projectId:digest(['saylo-init',root]);
  const registry={...planMessageRegistry(projectId,['saylo:greeting']),format:'saylo-message-registry/v2' as const};
  const compiled=compileMessages(registry,base,[catalog]);
  const types=generateBindings(compiled,[catalog]).types;
  add('saylo.registry.json',JSON.stringify(registry,null,2)+'\n');
  add('saylo.config.json',JSON.stringify({format:'saylo-project/v1',localesDir:'locales',baseLocale:base,
    messageRegistry:'saylo.registry.json',timeZone:'UTC'},null,2)+'\n');
  add('saylo.vite.mjs',`import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import {sayloMessages} from '@0disoft/saylo-vite/v2';
const config=fileURLToPath(new URL('./saylo.config.json',import.meta.url));
const registry=JSON.parse(readFileSync(new URL('./saylo.registry.json',import.meta.url),'utf8'));
export default sayloMessages({config,registry,development:{updates:'patch'}});
`);
  add('src/saylo/generated.d.ts',`/// <reference types="vite/client" />
declare module 'virtual:saylo/messages' {
${types.replaceAll('export declare','export')}
  import type {Bundle,createLiveMessages} from '@0disoft/saylo-core/v2';
  export const developmentBundle:Bundle|undefined;
  export function connectMessages(runtime:ReturnType<typeof createLiveMessages>):()=>void;
}
`);
  add('src/saylo/i18n.ts',`import {bundleSource,createLiveMessages,httpMessageSource} from '@0disoft/saylo-core/v2';
import {contract,messages,developmentBundle,connectMessages} from 'virtual:saylo/messages';
export {messages};
export async function createAppI18n(locale=contract.baseLocale){
  async function production(){
    const dir=new URL(import.meta.env.BASE_URL+'saylo/',document.baseURI);
    const response=await fetch(new URL('release.json',dir));
    if(!response.ok)throw new Error('Saylo release HTTP '+response.status);
    return httpMessageSource(await response.json(),dir);
  }
  const source=developmentBundle?bundleSource(developmentBundle):await production();
  const runtime=createLiveMessages({source,contract,locale});
  try{
    await runtime.prepare([messages.saylo.greeting]);
    const disconnect=connectMessages(runtime);
    const dispose=()=>{disconnect();runtime.dispose();};
    import.meta.hot?.dispose(dispose);
    return {runtime,dispose};
  }catch(error){runtime.dispose();throw error;}
}
`);
  const selector=adapter==='svelte'?'selectMessage':'useMessage';
  if(adapter)add('src/saylo/adapter.ts',`import {${selector}} from '@0disoft/saylo-${adapter}';
import type {MessageReader} from '@0disoft/saylo-core/v2';
import {messages} from './i18n';
export function ${adapter==='svelte'?'selectGreeting':'useGreeting'}(runtime:MessageReader,name:string){
  return ${selector}(runtime,messages.saylo.greeting,{name});
}
`);
  add('saylo.html','<!doctype html><meta charset="utf-8"><title>Saylo</title><p id="greeting"></p><script type="module" src="./src/saylo/demo.ts"></script>\n');
  add('src/saylo/demo.ts',`import {createAppI18n,messages} from './i18n';
async function start(){
  const {runtime,dispose}=await createAppI18n();
  const target=document.getElementById('greeting')!;
  const render=()=>{target.textContent=runtime.getSnapshot().t(messages.saylo.greeting,{name:'Saylo'});};
  render();
  runtime.subscribe(render);
  window.addEventListener('pagehide',event=>{if(!event.persisted)dispose();});
}
void start();
`);
}
