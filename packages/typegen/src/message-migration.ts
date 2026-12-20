import { createRequire } from 'node:module';
import {messageFacts} from './message-facts.js';
import {node,visit} from './auto-key-ast.js';
import {sourceTrees} from './auto-key-sources.js';
import path from 'node:path';

export function checkTemplate(file:string,source:string) {
  const diagnostics:string[]=[];
  function collect(items:readonly {message:string}[]){
    for(const item of items)diagnostics.push(item.message);
  }
  const absolute=path.resolve(file);
  const load=createRequire(absolute);
  if(file.endsWith('.vue')){
    const compiler=load('@vue/compiler-sfc');
    const {descriptor,errors}=compiler.parse(source,{filename:absolute});
    if(errors.length)throw errors[0];
    if(descriptor.scriptSetup)compiler.compileScript(descriptor,{id:'saylo',inlineTemplate:true});
    if(descriptor.template){
      const result=compiler.compileTemplate({id:'saylo',source:descriptor.template.content,filename:absolute});
      if(result.errors.length)throw result.errors[0];
      collect(result.tips??[]);
    }
  }else if(file.endsWith('.svelte')){
    collect(load('svelte/compiler').compile(source,{filename:absolute,generate:false}).warnings);
  }
  return {...messageFacts(sourceTrees(source,absolute)),diagnostics};
}

export interface Diagnostic {file:string;line:number;column:number;code:string;expression:string;candidate?:string}
export function convert(file: string, source: string, refs: ReadonlySet<string>, binding: string, modulePath:string,templates=false):{text:string;manual:string[];diagnostics?:Diagnostic[]} {
  const framework=/\.(svelte|vue|astro)$/.test(file);
  if (!templates && /\.(svelte|vue|astro)$/.test(file)) {
    const block = file.endsWith('.astro') ? /^(---\r?\n)([\s\S]*?)(\r?\n---)/ : /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/;
    const match = block.exec(source);
    if (!match) return {text:source,manual:source.includes(binding) ? [file+': template'] : []};
    const prefix=source.slice(0,match.index+match[1]!.length);
    const result = convertBody(file,match[2]!,refs,binding,modulePath,false,prefix);
    const outside = source.slice(0,match.index)+source.slice(match.index+match[0].length);
    if (outside.includes(binding)) result.manual.push(file+': template');
    return {...result,text:source.replace(block,()=>match[1]+'\n'+result.text+match[3])};
  }
  return convertBody(file,source,refs,binding,modulePath,framework,'');
}

function convertBody(file:string,source:string,refs:ReadonlySet<string>,binding:string,modulePath:string,
  framework:boolean,prefix:string):ReturnType<typeof convert> {
  const prior=framework?checkTemplate(file,source):undefined;
  const trees=framework?[]:sourceTrees(source,prefix?file+'.ts':file);
  let local='messages';
  const identifiers=new Set<string>();
  if(source.includes('\\u')){
    for(const tree of framework?sourceTrees(source,file):trees)visit(tree.root,n=>{
      if(n.type==='Identifier' && typeof n.name==='string')identifiers.add(n.name);
    });
  }
  while (source.includes(local)||identifiers.has(local)) local='_'+local;
  const {accesses,shadows}=prior??messageFacts(trees);
  const changes:{start:number;end:number;text:string}[]=[];
  const manual:string[]=[];
  const diagnostics:Diagnostic[]=[];
  for(const {callee,key,start,end,offset,shadowed} of accesses){
    if(![binding,binding+'.t',binding+'.tParts'].includes(callee))continue;
    if(shadowed||!key||!refs.has(key)){
      const lines=(prefix+source.slice(0,offset)).split('\n');
      const code=shadowed?'SHADOWED_BINDING':key?'UNKNOWN_MESSAGE_KEY':'DYNAMIC_MESSAGE_KEY';
      diagnostics.push({file,line:lines.length,column:lines.at(-1)!.length+1,code,expression:source.slice(offset,end),
        ...(key?{candidate:key}:{})});
      manual.push(file+':'+(prefix.length+offset)+' '+code);
    }
    else if(framework && !["'"+key+"'",JSON.stringify(key)].includes(source.slice(start,end))){
      const expression=file+': ambiguous literal at '+offset;
      manual.push(expression);
      diagnostics.push({file,code:'AMBIGUOUS_TEMPLATE_SCOPE',line:1,column:1,expression});
    }
    else changes.push({start,end,text:local+key.split(':').map(part=>'['+JSON.stringify(part)+']').join('')});
  }
  if(framework && changes.length){
    const uncertain=/v-for\s*=|v-slot|#await|#each\s|#snippet\s|let:|<script[^>]*\b(?:module|context|src)\b/i;
    if(uncertain.test(source)||shadows.has(binding)||(!file.endsWith('.astro')&&(source.match(/<script\b/gi)?.length??0)>1))
      return {text:source,manual:[file+': ambiguous template scope']};
    const statement='import { messages'+(local==='messages'?'':' as '+local)+' } from '+JSON.stringify(modulePath)+';\n';
    const astro=file.endsWith('.astro'),vue=file.endsWith('.vue');
    const load=createRequire(path.resolve(file));
    let scriptStart:number|undefined;
    if(astro)scriptStart=/^---\r?\n/.exec(source)?.[0].length;
    else if(vue){
      const {descriptor}=load('@vue/compiler-sfc').parse(source,{filename:path.resolve(file),ignoreEmpty:false});
      if(descriptor.script && !descriptor.scriptSetup)return {text:source,manual:[file+': requires script setup']};
      scriptStart=descriptor.scriptSetup?.loc.start.offset;
    }else{
      scriptStart=load('svelte/compiler').parse(source,{modern:true,filename:file}).instance?.content.start;
    }
    let pos=scriptStart??0;
    const insertion=scriptStart!==undefined?'\n'+statement:astro?'---\n'+statement+'---\n':'<script'+(vue?' setup':'')+'>\n'+statement+'</script>\n';
    for(const change of changes.sort((a,b)=>b.start-a.start)){
      const attr=vue && /(?:[:@]|v-)[\w:.[\]-]+\s*=\s*"[^"]*$/.test(source.slice(0,change.start));
      const replacement=attr?change.text.replaceAll('"','&quot;'):change.text;
      if(scriptStart!==undefined && change.end<=scriptStart)pos+=replacement.length-(change.end-change.start);
      source=source.slice(0,change.start)+replacement+source.slice(change.end);
    }
    source=source.slice(0,pos)+insertion+source.slice(pos);
    const after=checkTemplate(file,source);
    const existing=[...prior!.diagnostics];
    for(const warning of after.diagnostics){
      const previous=existing.indexOf(warning);
      if(previous<0)manual.push(file+': new compiler diagnostic: '+warning);
      else existing.splice(previous,1);
    }
    return {text:source,manual,diagnostics};
  }
  for (const change of changes.sort((a,b)=>b.start-a.start)) source = source.slice(0,change.start) + change.text + source.slice(change.end);
  if(changes.length){
    const program=node(trees[0]?.root.program);
    const directives=program?.directives;
    const last=Array.isArray(directives)?node(directives.at(-1)):undefined;
    const end=Number(last?.end??node(program?.interpreter)?.end??0);
    const specifier=/['\\\r\n]/.test(modulePath)?JSON.stringify(modulePath):"'"+modulePath+"'";
    const annotation=file.endsWith('.cts')?': typeof import('+specifier+').messages':'';
    const statement=/\.c[jt]s$/.test(file)
      ? 'const '+local+annotation+' = require('+specifier+').messages;'
      : "import { messages"+(local==='messages'?'':' as '+local)+" } from "+specifier+";";
    const newline=source.includes('\r\n')?'\r\n':'\n';
    const rest=source.slice(end);
    source=source.slice(0,end)+(end?newline:'')+statement+(rest.startsWith(newline)?'':newline)+rest;
  }
  return {text:source,manual,diagnostics};
}
