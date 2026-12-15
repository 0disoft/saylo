import { parse } from '@babel/parser';
import { parseArgs } from 'node:util';
import { readFile, mkdir, writeFile, unlink, rmdir, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { digest } from '@0disoft/saylo-core/v2';
import { buildMessageProject } from './v2.js';

function convert(file: string, source: string, refs: ReadonlySet<string>, binding: string) {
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
            text: 'messages' + arg.value.split(':').map((v: string) => '[' + JSON.stringify(v) + ']').join('') });
        }
      }
    }
    for (const child of Object.values(node)) walk(child);
  }
  walk(tree.program);
  if (changes.length && /\bmessages\b/.test(source)) manual.push(file + ': messages identifier collision');
  for (const change of changes.reverse()) source = source.slice(0,change.start) + change.text + source.slice(change.end);
  return { text: (changes.length ? "import { messages } from './messages.mjs';\n" : '') + source, manual };
}

export async function runMigrationV2(args: string[]) {
  const { values: v } = parseArgs({ args, options: {
    config: { type: 'string' }, 'project-id': { type: 'string' }, out: { type: 'string' },
    source: { type: 'string', multiple: true }, binding: { type: 'string' },
    check: { type: 'boolean' }, preview: { type: 'boolean' }, apply: { type: 'boolean' },
    verify: { type: 'boolean' }, rollback: { type: 'boolean' }, 'expect-plan': { type: 'string' },
  } });
  if ([v.check,v.preview,v.apply,v.verify,v.rollback].filter(Boolean).length !== 1)
    throw new Error('Choose --check, --preview, --apply, --verify or --rollback.');
  const dir = path.resolve(v.out ?? 'saylo-v2');
  if (v.rollback || v.verify) {
    if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid migration directory.');
    const manifest = JSON.parse(await readFile(path.join(dir,'migration.json'),'utf8'));
    const files = await readdir(dir);
    if (manifest.format !== 'saylo-migration/v2' || digest(manifest.hashes) !== manifest.planId ||
      (v.rollback && v['expect-plan'] !== manifest.planId) || files.length !== Object.keys(manifest.hashes).length + 1)
      throw new Error('Migration plan mismatch.');
    for (const name of files) if (name !== 'migration.json') {
      const file = path.join(dir,name);
      if (!(await lstat(file)).isFile() || digest(await readFile(file,'utf8')) !== manifest.hashes[name])
        throw new Error('Modified migration output: ' + name);
    }
    if (v.rollback) {
      for (const name of files) await unlink(path.join(dir,name));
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
  for (const input of v.source ?? []) {
    const name = path.basename(input);
    if (name === 'messages.d.mts') throw new Error('Reserved output.');
    if (!/\.[cm]?[jt]sx?$/.test(name) || files.has(name)) throw new Error('Unsupported or duplicate source: ' + input);
    const output = convert(input,await readFile(input,'utf8'),new Set(Object.keys(app.refs)),v.binding ?? 'i18n');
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
        await writeFile(path.join(dir,name),body,{ flag: 'wx' });
        written.push(name);
      }
    } catch (error) {
      for (const name of written) await unlink(path.join(dir,name));
      await rmdir(dir);
      throw error;
    }
  }
  console.log(JSON.stringify({ planId, manual, reviewed: app.reviewed, files: [...files.keys()] }));
  if (manual.length) process.exitCode = 1;
}
