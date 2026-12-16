import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { parse } from '@babel/parser';
import { parseArgs } from 'node:util';
import { readFile, mkdir, writeFile, unlink, rmdir, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { digest } from '@0disoft/saylo-core/v2';
import { buildMessageProject } from './v2.js';

function convert(file: string, source: string, refs: ReadonlySet<string>, binding: string, modulePath:string):{text:string;manual:string[]} {
  if (/\.(svelte|vue|astro)$/.test(file)) {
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

  const tree = parse(source, { sourceType: 'module', plugins: ['typescript', ...(file.endsWith('.ts') ? [] : ['jsx' as const])] });
  const changes: { start: number; end: number; text: string }[] = [];
  const manual: string[] = [];
  function walk(node: unknown) {
    if (!node || typeof node !== 'object') return;
    if ('type' in node && (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') && 'callee' in node && 'arguments' in node) {
      const callee = node.callee;
      if (callee && typeof callee === 'object' && 'start' in callee && 'end' in callee && Array.isArray(node.arguments)) {
        const name = source.slice(Number(callee.start), Number(callee.end));
        if (name === binding || name.replaceAll('?.','.') === binding + '.t' || name.replaceAll('?.','.') === binding + '.tParts') {
          const arg = node.arguments[0];
          if (arg?.type !== 'StringLiteral' || !refs.has(arg.value)) manual.push(file + ':' + callee.start);
          else changes.push({ start: arg.start, end: arg.end,
            text: local + arg.value.split(':').map((v: string) => '[' + JSON.stringify(v) + ']').join('') });
        }
      }
    }
    for (const child of Object.values(node)) walk(child);
  }
  function checkBindings(value:unknown) {
    if (!value || typeof value !== 'object') return;
    if ('params' in value && Array.isArray(value.params) && value.params.some(p=>p.name===binding))
      manual.push(file+': shadowed '+binding);
    for(const child of Object.values(value)) checkBindings(child);
  }
  checkBindings(tree.program);
  walk(tree.program);
  for (const change of changes.reverse()) source = source.slice(0,change.start) + change.text + source.slice(change.end);
  return { text: (changes.length ? "import { messages"+(local==='messages'?'':' as '+local)+" } from '"+modulePath+"';\n" : '') + source, manual };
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
    project: { type:'boolean' }, 'verify-consumer': { type:'boolean' },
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
    const output = convert(input,await readFile(input,'utf8'),new Set(Object.keys(app.refs)),v.binding ?? 'i18n',rel);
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
        await writeFile(path.join(dir,name),body,{ flag: 'wx' });
        written.push(name);
      }
    } catch (error) {
      for (const name of written) await unlink(path.join(dir,name));
      const dirs:string[]=[];
      await collect(dir,'',dirs);
      for (const sub of dirs.reverse()) await rmdir(path.join(dir,sub));
      await rmdir(dir);
      throw error;
    }
  }
  console.log(JSON.stringify({ planId, manual, reviewed: app.reviewed, files: [...files.keys()] }));
  if (manual.length) process.exitCode = 1;
}
