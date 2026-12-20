import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { readFile, mkdir, open, writeFile, unlink, rmdir, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { readMigrationSource } from './migration-source.js';
import {messageFacts} from './message-facts.js';
import {sourceTrees} from './auto-key-sources.js';
import {node,visit} from './auto-key-ast.js';
import { digest } from '@0disoft/saylo-core/v2';
import { buildMessageProject } from './v2.js';
import { checkTemplate, convert, type Diagnostic } from './message-migration.js';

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

function compareReferences(file:string,before:string,after:string,binding:string){
  const accepts=(callee:string)=>[binding,binding+'.t',binding+'.tParts'].includes(callee);
  const source=messageFacts(sourceTrees(before,file)).accesses.filter(a=>accepts(a.callee));
  const trees=sourceTrees(after,file);
  const result=messageFacts(trees);
  const roots=new Set(result.imports.filter(i=>i.importing&&i.original==='messages'&&i.spec.endsWith('messages.mjs')).map(i=>i.id));
  const converted=new Map<number,string>();
  for(const tree of trees)visit(tree.root,n=>{
    if(!['CallExpression','OptionalCallExpression'].includes(n.type)||!Array.isArray(n.arguments))return;
    const arg=node(n.arguments[0]),group=node(arg?.object),root=node(group?.object);
    const ns=node(group?.property),id=node(arg?.property);
    if(root?.type==='Identifier'&&roots.has(String(root.name))&&ns?.type==='StringLiteral'&&id?.type==='StringLiteral')
      converted.set(tree.offsetAt(Number(n.start)),String(ns.value)+':'+String(id.value));
  });
  const prior=source.map(a=>a.key??null);
  const next=result.accesses.filter(a=>accepts(a.callee)).map(a=>converted.get(a.offset)??null);
  return {before:prior,after:next,matched:!prior.includes(null)&&digest(prior)===digest(next)};
}

export async function runMigrationV2(args: string[]) {
  const { values: v } = parseArgs({ args, options: {
    'compare-routes':{type:'string'},templates:{type:'boolean'},project: { type:'boolean' }, 'verify-consumer': { type:'boolean' },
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
    const manifest = JSON.parse(await readMigrationSource(path.join(dir,'migration.json')));
    const dirs:string[]=[];
    const files=await collect(dir,'',dirs);
    if (manifest.format !== 'saylo-migration/v2' || digest(manifest.hashes) !== manifest.planId ||
      (v.rollback && v['expect-plan'] !== manifest.planId) || files.length !== Object.keys(manifest.hashes).length + 1)
      throw new Error('Migration plan mismatch.');
    for (const name of files) if (name !== 'migration.json') {
      const file = path.join(dir,name);
      if (!(await lstat(file)).isFile() || digest(await readMigrationSource(file)) !== manifest.hashes[name])
        throw new Error('Modified migration output: ' + name);
    }
    if (v['verify-consumer']) {
      if(v.templates)for(const name of files.filter(n=>/\.(vue|svelte|astro)$/.test(n)))
        checkTemplate(path.join(dir,name),await readMigrationSource(path.join(dir,name)));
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
  const comparisons=new Map<string,ReturnType<typeof compareReferences>>();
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
    try{
      const text=await readMigrationSource(input);
      output=convert(input,text,new Set(Object.keys(app.refs)),v.binding ?? 'i18n',rel,v.templates);
      if(v['compare-routes']){
        const comparison=compareReferences(input,text,output.text,v.binding??'i18n');
        comparisons.set(path.resolve(input),comparison);
        if(!comparison.matched)manual.push(input+': reference comparison failed');
      }
    }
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
  const routes:Record<string,{before:string[];after:string[];matched:boolean}>=Object.create(null);
  if(v['compare-routes']){
    const routeFiles=JSON.parse(await readFile(v['compare-routes'],'utf8'));
    if(!routeFiles||typeof routeFiles!=='object'||Array.isArray(routeFiles)||!Object.keys(routeFiles).length)
      throw new Error('Expected route to source file lists.');
    for(const [route,list] of Object.entries(routeFiles)){
      if(!Array.isArray(list)||!list.length)throw new Error('Expected route source files.');
      const entries=list.map(file=>{
        const pair=typeof file==='string'?comparisons.get(path.resolve(file)):undefined;
        if(!pair)throw new Error('Missing migration input for '+route);
        return pair;
      });
      const keys=(side:'before'|'after')=>[...new Set(entries.flatMap(item=>item[side].filter((k):k is string=>k!==null)))].sort();
      routes[route]={before:keys('before'),after:keys('after'),matched:entries.every(item=>item.matched)};
    }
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
  console.log(JSON.stringify({ planId, manual, diagnostics,...(v['compare-routes']?{routes,typesDigest:digest(app.bindings.types),contract:digest(app.contract)}:{}), reviewed: app.reviewed, files: [...files.keys()] }));
  if (manual.length) process.exitCode = 1;
}
