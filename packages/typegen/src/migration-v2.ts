import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {messageFacts} from './message-facts.js';
import {node} from './auto-key-ast.js';
import {sourceTrees} from './auto-key-sources.js';
import { parseArgs } from 'node:util';
import { readFile, mkdir, open, writeFile, unlink, rmdir, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { digest } from '@0disoft/saylo-core/v2';
import { buildMessageProject } from './v2.js';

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

interface Diagnostic {file:string;line:number;column:number;code:string;expression:string;candidate?:string}
export function convert(file: string, source: string, refs: ReadonlySet<string>, binding: string, modulePath:string,templates=false):{text:string;manual:string[];diagnostics?:Diagnostic[]} {
  const framework=/\.(svelte|vue|astro)$/.test(file);
  if (!templates && /\.(svelte|vue|astro)$/.test(file)) {
    const block = file.endsWith('.astro') ? /^(---\r?\n)([\s\S]*?)(\r?\n---)/ : /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/;
    const match = block.exec(source);
    if (!match) return {text:source,manual:source.includes(binding) ? [file+': template'] : []};
    const result = convert(file+'.ts',match[2]!,refs,binding,modulePath);
    const outside = source.slice(0,match.index)+source.slice(match.index+match[0].length);
    if (outside.includes(binding)) result.manual.push(file+': template');
    return {text:source.replace(block,()=>match[1]+'\n'+result.text+match[3]),manual:result.manual};
  }
  let local='messages';
  while (source.includes(local)) local='_'+local;

  const prior=framework?checkTemplate(file,source):undefined;
  const trees=framework?[]:sourceTrees(source,file);
  const {accesses,shadows}=prior??messageFacts(trees);
  const changes:{start:number;end:number;text:string}[]=[];
  const manual:string[]=[];
  const diagnostics:Diagnostic[]=[];
  for(const {callee,key,start,end,offset,shadowed} of accesses){
    if(![binding,binding+'.t',binding+'.tParts'].includes(callee))continue;
    if(shadowed||!key||!refs.has(key)){
      const lines=source.slice(0,offset).split('\n');
      const code=shadowed?'SHADOWED_BINDING':key?'UNKNOWN_MESSAGE_KEY':'DYNAMIC_MESSAGE_KEY';
      diagnostics.push({file,line:lines.length,column:lines.at(-1)!.length+1,code,expression:source.slice(offset,end),
        ...(key?{candidate:key}:{})});
      manual.push(file+':'+offset+' '+code);
    }
    else if(framework && !["'"+key+"'",JSON.stringify(key)].includes(source.slice(start,end)))manual.push(file+': ambiguous literal at '+offset);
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
    const pos=scriptStart??0;
    const insertion=scriptStart!==undefined?'\n'+statement:astro?'---\n'+statement+'---\n':'<script'+(vue?' setup':'')+'>\n'+statement+'</script>\n';
    for(const change of changes.sort((a,b)=>b.start-a.start)){
      const attr=vue && /(?:[:@][\w.-]+|v-[\w:.-]+)\s*=\s*"[^"]*$/.test(source.slice(0,change.start));
      const replacement=attr?change.text.replaceAll('"','&quot;'):change.text;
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
    const statement="import { messages"+(local==='messages'?'':' as '+local)+" } from "+specifier+";";
    const newline=source.includes('\r\n')?'\r\n':'\n';
    const rest=source.slice(end);
    source=source.slice(0,end)+(end?newline:'')+statement+(rest.startsWith(newline)?'':newline)+rest;
  }
  return {text:source,manual,diagnostics};
}

async function collect(root:string, prefix='', dirs:string[]=[]):Promise<string[]> {
  const files:string[]=[];
  for (const item of await readdir(path.join(root,prefix),{withFileTypes:true})) {
    const name=path.join(prefix,item.name);
    if(item.isDirectory()){
      dirs.push(name);
      files.push(...await collect(root,name,dirs));
    } else if(item.isFile()) files.push(name);
    else throw new Error('Unsupported migration entry: '+name);
  }
  return files.sort();
}

export async function runMigrationV2(args: string[]) {
  const { values: v } = parseArgs({ args, options: {
    templates:{type:'boolean'},project: { type:'boolean' }, 'verify-consumer': { type:'boolean' },
    config: { type: 'string' }, 'project-id': { type: 'string' }, out: { type: 'string' },
    source: { type: 'string', multiple: true }, binding: { type: 'string' },
    check: { type: 'boolean' }, preview: { type: 'boolean' }, apply: { type: 'boolean' },
    verify: { type: 'boolean' }, rollback: { type: 'boolean' }, 'expect-plan': { type: 'string' },
  } });
  if ([v.check,v.preview,v.apply,v.verify,v.rollback,v['verify-consumer']].filter(Boolean).length !== 1)
    throw new Error('Choose --check, --preview, --apply, --verify or --rollback.');
  const dir = path.resolve(v.out ?? 'saylo-v2');
  if (v.rollback || v.verify || v['verify-consumer']) {
    if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid migration directory.');
    const manifest = JSON.parse(await readFile(path.join(dir,'migration.json'),'utf8'));
    const dirs:string[]=[];
    const files=await collect(dir,'',dirs);
    if (manifest.format !== 'saylo-migration/v2' || digest(manifest.hashes) !== manifest.planId ||
      (v.rollback && v['expect-plan'] !== manifest.planId) || files.length !== Object.keys(manifest.hashes).length + 1)
      throw new Error('Migration plan mismatch.');
    for (const name of files) if (name !== 'migration.json') {
      const file = path.join(dir,name);
      if (!(await lstat(file)).isFile() || digest(await readFile(file,'utf8')) !== manifest.hashes[name])
        throw new Error('Modified migration output: ' + name);
    }
    if (v['verify-consumer']) {
      if(v.templates)for(const name of files.filter(n=>/\.(vue|svelte|astro)$/.test(n)))
        checkTemplate(path.join(dir,name),await readFile(path.join(dir,name),'utf8'));
      const require=createRequire(path.join(process.cwd(),'package.json'));
      const manifest=require.resolve('typescript/package.json');
      const ts=JSON.parse(await readFile(manifest,'utf8'));
      if(typeof ts.bin?.tsc!=='string'||typeof ts.version!=='string') throw new Error('Missing TypeScript CLI metadata.');
      const tsc=path.resolve(path.dirname(manifest),ts.bin.tsc);
      const sources=files.filter(n=>/\.[cm]?[jt]sx?$/.test(n) && n!=='messages.mjs');
      execFileSync(process.execPath,[tsc,...(parseInt(ts.version)>=6 ? ['--ignoreConfig'] : []),'--noEmit','--strict','--allowJs','--checkJs','--jsx','preserve',
        '--module','NodeNext','--target','ES2022', ...sources.map(n=>path.join(dir,n))],{windowsHide:true,stdio:['ignore',2,2]});
    }
    if (v.rollback) {
      for (const name of files) await unlink(path.join(dir,name));
      for (const sub of dirs.reverse()) await rmdir(path.join(dir,sub));
      await rmdir(dir);
    }
    console.log(JSON.stringify({ planId: manifest.planId, rolledBack: !!v.rollback }));
    return;
  }
  const app = await buildMessageProject(path.resolve(v.config ?? 'saylo.config.json'), v['project-id']);
  const files = new Map([['messages.mjs',app.bindings.code],['messages.d.mts',app.bindings.types],
    ['registry.json',JSON.stringify(app.registry)],['reviews.json',JSON.stringify(app.managed)],['release.json',JSON.stringify(app.bundle.release)]]);
  for (const [hash,data] of Object.entries(app.bundle.segments)) files.set(hash + '.json',JSON.stringify(data));
  const diagnostics:Diagnostic[]=[];
  const manual: string[] = [];
  const inputs:string[]=[];
  for(const item of v.source ?? (v.project ? ['src'] : [])) {
    const info=await lstat(item);
    if (v.project && info.isDirectory()) {
      for(const f of await collect(item)) if(/\.(?:[cm]?[jt]sx?|astro|svelte|vue)$/.test(f)) inputs.push(path.join(item,f));
    } else if(info.isFile()) inputs.push(item);
    else throw new Error('Expected regular source files.');
  }
  for (const input of inputs) {
    const name = v.project ? path.relative(process.cwd(),path.resolve(input)) : path.basename(input);
    if (!name || name.startsWith('..') || path.isAbsolute(name)) throw new Error('Source outside project.');
    let rel=path.relative(path.dirname(name),'messages.mjs').split(path.sep).join('/');
    if (!rel.startsWith('.')) rel='./'+rel;
    if (name === 'messages.d.mts') throw new Error('Reserved output.');
    if (!/\.(?:[cm]?[jt]sx?|astro|svelte|vue)$/.test(name) || files.has(name)) throw new Error('Unsupported or duplicate source: ' + input);
    let output;
    try{output=convert(input,await readFile(input,'utf8'),new Set(Object.keys(app.refs)),v.binding ?? 'i18n',rel,v.templates);}
    catch(error){
      if(!v.templates)throw error;
      diagnostics.push({file:input,line:1,column:1,expression:String(error),code:'UNSUPPORTED_EXPRESSION'});
      manual.push(input+': '+String(error));
      continue;
    }
    diagnostics.push(...(output.diagnostics??[]));
    diagnostics.push(...output.manual.slice(output.diagnostics?.length??0).map(expression=>({file:input,code:'AMBIGUOUS_TEMPLATE_SCOPE',line:1,column:1,expression})));
    manual.push(...output.manual);
    files.set(name,output.text);
  }
  const hashes = Object.fromEntries([...files].map(([name,body]) => [name,digest(body)]));
  const planId = digest(hashes);
  if (v.apply) {
    if (manual.length || planId !== v['expect-plan']) throw new Error('Review manual sites and match --expect-plan before applying.');
    await mkdir(dir);
    const written: string[] = [];
    files.set('migration.json',JSON.stringify({ format: 'saylo-migration/v2', hashes, planId }));
    try {
      for (const [name,body] of files) {
        await mkdir(path.dirname(path.join(dir,name)),{recursive:true});
        const handle=await open(path.join(dir,name),'wx');
        written.push(name);
        try { await writeFile(handle,body); }
        finally { await handle.close(); }
      }
    } catch (error) {
      const failures:unknown[]=[];
      for (const name of written) {
        try { await unlink(path.join(dir,name)); }
        catch (failure) { failures.push(failure); }
      }
      try {
        const dirs:string[]=[];
        await collect(dir,'',dirs);
        for (const sub of dirs.reverse()) await rmdir(path.join(dir,sub));
        await rmdir(dir);
      } catch (failure) { failures.push(failure); }
      if(failures.length)throw new AggregateError([error,...failures],
        String(error)+'; migration cleanup failed: '+failures.map(String).join('; '));
      throw error;
    }
  }
  console.log(JSON.stringify({ planId, manual, diagnostics, reviewed: app.reviewed, files: [...files.keys()] }));
  if (manual.length) process.exitCode = 1;
}
