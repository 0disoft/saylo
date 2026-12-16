import path from 'node:path';
import { readFile } from 'node:fs/promises';
import {messageFacts,sourceTrees} from '@0disoft/saylo-typegen/v2';
import {KeySourceCache} from './auto-key-cache.js';
import { moduleId, findRelativeModule } from './auto-key-modules.js';
import { createRouteAnalysisSession, type RouteCatalogAnalysisOptions } from './route-catalog-analysis.js';
import type { MessageRef, MessageContract } from '@0disoft/saylo-core/v2';
import { routeEvidence } from './message-verification.js';

export function createMessageAnalysisSession() {
  const cache=new KeySourceCache();
  const session=createRouteAnalysisSession(cache);
  return async (options:RouteCatalogAnalysisOptions, project:{contract:MessageContract;refs:Readonly<Record<string,MessageRef>>})=>{
    const {report}=await session.inspect(options);
    const files=new Map(report.routes.flatMap(r=>r.files.map(file=>[moduleId(path.resolve(options.root ?? '.',file)),file] as const)));
    const names=new Map<string,string[]>();
    const unresolvedImports=new Set<string>();
    const reassigned=new Set<string>();
    const calls=new Map<string,{file:string;offset:number;parts:string[];code?:string}[]>();
    const selections:{callIndex?:number;file:string;offset:number;callee:string[];parts:string[]}[]=[];
    const entries=cache.snapshot();
    const bind=(key:string,parts:string[])=>{
      if (names.has(key)) names.set(key,[]);
      else names.set(key,parts);
    };
    const exported=(file:string,id:string)=>JSON.stringify([file,'export',id]);
    const local=(file:string,id:string)=>JSON.stringify([file,id]);
    for (const [absolute,file] of files) {
      const data=entries.get(absolute)?.facts?.messages??messageFacts(sourceTrees(await readFile(absolute,'utf8'),absolute));
      const qualify=([head,...tail]:string[])=>head?[local(file,head),...tail]:[];
      for(const id of data.reassigned)reassigned.add(local(file,id));
      for(const {id,parts,external} of data.declarations){
        bind(local(file,id),qualify(parts));
        if(external)bind(exported(file,id),[local(file,id)]);
      }
      calls.set(file,data.calls.map(call=>({...call,file,parts:qualify(call.parts)})));
      for(const selection of data.selections)
        selections.push({...selection,file,callee:qualify(selection.callee),parts:qualify(selection.parts)});
      for(const {spec,original,id,importing} of data.imports){
        const alias=spec && await options.resolveImport?.(spec,absolute);
        const target=alias ? files.get(moduleId(alias)) : findRelativeModule(absolute,spec,files);
        const key=importing ? local(file,id) : exported(file,id);
        const generated=spec==='virtual:saylo/messages'||spec.startsWith('virtual:saylo/messages/')||/(^|\/)messages\.mjs$/.test(spec);
        const selector=spec==='@0disoft/saylo-svelte'?'selectMessage':
          spec==='@0disoft/saylo-react'||spec==='@0disoft/saylo-vue'?'useMessage':
          spec==='@0disoft/saylo-core/v2'?'messageSelection':undefined;
        if(selector && original===selector)bind(key,['@selector']);
        else if(selector && importing && !original)bind(key,['@adapter',selector]);
        else if(generated && original==='messages')bind(key,['@']);
        else if(!spec)bind(key,[local(file,original)]);
        else if(target)bind(key,[exported(target,original)]);
        else unresolvedImports.add(key);
      }
    }
    function resolve(parts:string[],reference?:{code?:string}){
      const seen=new Set<string>();
      while(parts[0] && names.has(parts[0]) && !seen.has(parts[0])){
        if(reference && reassigned.has(parts[0])){reference.code='REASSIGNED_REFERENCE';return [];}
        seen.add(parts[0]);
        const next=names.get(parts[0])!;
        parts=next.length?[...next,...parts.slice(1)]:[];
      }
      if(reference && parts[0] && unresolvedImports.has(parts[0]))reference.code='UNRESOLVED_IMPORT';
      return parts;
    }
    for(const {file,offset,callee,parts,callIndex} of selections){
      const path=resolve(callee);
      if((path.length===1 && path[0]==='@selector')||
         (path.length===3 && path[0]==='@adapter' && path[1]===path[2])){
        const fileCalls=calls.get(file)!;
        if(callIndex===undefined)fileCalls.push({file,offset,parts});
        else fileCalls[callIndex]!.parts=parts;
      }
    }
    const routes:Record<string,MessageRef[]>=Object.create(null);
    const locations:{route:string;key:string;file:string;offset:number}[]=[];
    const issues:{route:string;file:string;offset:number;reason:string;code?:string}[]=[];
    for (const row of report.routes) {
      const uses:MessageRef[]=[];
      for(const d of row.diagnostics) {
        if (d.code==='UNRESOLVED_IMPORT' && d.specifier && /(^|\/)messages\.mjs$/.test(d.specifier)) continue;
        if (d.code==='DYNAMIC_KEY' && d.message==='The translation key cannot be determined statically.' &&
          calls.get(d.location?.file??'')?.length) continue;
        issues.push({route:row.routeId,file:d.location?.file ?? '',offset:0,reason:d.code});
      }
      for(const call of row.files.flatMap(file=>calls.get(file)??[])) {
        const detail={code:call.code??"UNKNOWN_REFERENCE"};
        const parts=resolve(call.parts,detail);
        const ref=parts.length===3 && parts[0]==='@' ? project.refs[parts[1]+':'+parts[2]] : undefined;
        if(ref){
          uses.push(ref);
          locations.push({route:row.routeId,key:parts[1]+':'+parts[2],file:call.file,offset:call.offset});
        }
        else issues.push({route:row.routeId,file:call.file,offset:call.offset,code:detail.code,reason:'Unresolved message reference'});
      }
      routes[row.routeId]=uses;
    }
    return { locations,blocked:!!issues.length, issues, evidence:issues.length ? null : routeEvidence(project.contract,routes) };
  };
}
export const inspectMessageRoutes=(...args:Parameters<ReturnType<typeof createMessageAnalysisSession>>) =>
  createMessageAnalysisSession()(...args);
