import {parseCatalog, type ParsedCatalog} from '@0disoft/saylo-core';
import {clientDemoFiles} from './init-demo.js';

export function routeStarter(base:string, viteFile:string, add:(file:string,text:string)=>void) {
  const locales=[base,base.split('-')[0]==='ko'?'en':'ko'];
  const catalogs:ParsedCatalog[]=[];
  for(const locale of locales){
    const ko=locale.split('-')[0]==='ko';
    const data={
      detail:{title:ko?'상세 페이지':'Detail page'},
      home:{title:ko?'홈 페이지':'Home page'},
      saylo:{greeting:ko?'안녕하세요 {name}':'Hello {name}'},
    };
    for(const [namespace,messages] of Object.entries(data)){
      const text=JSON.stringify(messages,null,2)+'\n';
      add('locales/'+locale+'/'+namespace+'.json',text);
      catalogs.push(parseCatalog(text,{namespace,locale}));
    }
  }
  for(const [file,text] of Object.entries(clientDemoFiles(viteFile,'Routes','demo.ts')))add(file,text);
  add('src/saylo/routes.ts',`export const locales=${JSON.stringify(locales)};
export const pages={'/':'home','/detail':'detail'} as const;
export type Page=keyof typeof pages;
`);
  add('src/saylo/i18n.ts',runtime);
  add('src/saylo/demo.ts',demo);
  return {catalogs,plugin:`import {pages,locales} from './src/saylo/routes.ts';
export default sayloMessages({config,registry,development:{updates:'patch'},
  routes({contract,refs}){
    const scope=routeEvidence(contract,Object.fromEntries(Object.entries(pages).map(([route,name])=>
      [route,[refs['saylo:greeting'],refs[name+':title']]])));
    return {id:'saylo-demo',locales,client:scope,server:scope,delivery:{scope:'resolver'}};
  }
});`};
}

export const starterFetch=`const fetchCatalog:typeof fetch=(input,init)=>{
  const deadline=AbortSignal.timeout(5000);
  const signal=init?.signal?AbortSignal.any([init.signal,deadline]):deadline;
  return fetch(input,{...init,signal});
};`;

const runtime=`import {bundleSource,createLiveMessages,createMessageSession,createRouteAssetResolver} from '@0disoft/saylo-core/v2';
import {contract,messages,developmentBundle,connectMessages} from 'virtual:saylo/messages';
import {pages,type Page} from './routes';
export {messages};
${starterFetch}

export async function createAppI18n(locale=contract.baseLocale){
  if(developmentBundle){
    const runtime=createLiveMessages({source:bundleSource(developmentBundle),contract,locale});
    const refs=(page:Page)=>[messages.saylo.greeting,messages[pages[page]].title];
    try{
      await runtime.prepare(refs('/'),locale);
      const disconnect=connectMessages(runtime);
      const dispose=()=>{disconnect();runtime.dispose();};
      import.meta.hot?.dispose(dispose);
      return {runtime,dispose,prefetch:async (page:Page)=>{await runtime.extend(refs(page));},
        navigate:async (page:Page,next:string)=>{await runtime.prepare(refs(page),next);}};
    }catch(error){runtime.dispose();throw error;}
  }
  const index=new URL(import.meta.env.BASE_URL+'saylo/routes.json',document.baseURI);
  const {resolve}=createRouteAssetResolver({index,fetch:fetchCatalog,app:'saylo-demo',projectId:contract.projectId,maxDescriptors:4});
  const runtime=await createMessageSession({route:'/',locale,resolve});
  return {runtime,dispose:runtime.dispose,prefetch:(page:Page)=>runtime.prefetch(page),
    navigate:async (page:Page,next:string)=>{await runtime.navigate(page,next);}};
}
`;

const demo=`import {createAppI18n,messages} from './i18n';
import {locales,pages,type Page} from './routes';
const root=document.getElementById('saylo-demo')!;
async function start(){
  const app=await createAppI18n();
  let page:Page='/',busy=false;
  root.innerHTML='<p></p><h1></h1><button id="home">Home</button> <button id="prefetch">Prefetch detail</button> <button id="detail">Detail</button> <select aria-label="Language"></select> <output></output>';
  const language=root.querySelector('select')!;
  const status=root.querySelector('output')!;
  for(const locale of locales)language.add(new Option(locale,locale));
  function render(){
    if(busy)return;
    const state=app.runtime.getSnapshot();
    language.value=document.documentElement.lang=state.locale;
    root.querySelector('p')!.textContent=state.t(messages.saylo.greeting,{name:'Saylo'});
    root.querySelector('h1')!.textContent=state.t(messages[pages[page]].title);
  }
  async function go(next:Page,preload=false){
    if(busy)return;
    busy=true;
    const controls=root.querySelectorAll('button,select');
    controls.forEach(control=>control.setAttribute('disabled',''));
    status.textContent='Loading…';
    try{
      if(preload)await app.prefetch(next);
      else {await app.navigate(next,language.value);page=next;}
      status.textContent=preload?'Prefetched':next;
    }catch(error){status.textContent=String(error);}
    finally{busy=false;controls.forEach(control=>control.removeAttribute('disabled'));render();}
  }
  root.querySelector<HTMLButtonElement>('#home')!.onclick=()=>go('/');
  root.querySelector<HTMLButtonElement>('#prefetch')!.onclick=()=>go('/detail',true);
  root.querySelector<HTMLButtonElement>('#detail')!.onclick=()=>go('/detail');
  language.onchange=()=>go(page);
  render();
  app.runtime.subscribe(render);
  window.addEventListener('pagehide',event=>{if(!event.persisted)app.dispose();});
}
void start().catch(error=>{root.textContent=String(error);});
`;
