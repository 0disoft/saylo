import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { node, visit, type SourceNode } from './auto-key-ast.js';
import { sourceTrees } from './auto-key-sources.js';
import { moduleId, findRelativeModule } from './auto-key-modules.js';
import { createRouteAnalysisSession, type RouteCatalogAnalysisOptions } from './route-catalog-analysis.js';
import type { MessageRef, MessageContract } from '@0disoft/saylo-core/v2';
import { routeEvidence } from './message-verification.js';

const nodes = (v:unknown) => Array.isArray(v) ? v.flatMap(x=>node(x) ?? []) : [];
const name = (v:unknown) => String(node(v)?.name ?? node(v)?.value ?? '');
function chain(v:unknown):string[] {
  const n=node(v);
  if (!n) return [];
  if (n.type==='Identifier') return [name(n)];
  if (n.type==='MemberExpression'||n.type==='OptionalMemberExpression') {
    if (n.computed && !['StringLiteral','Literal'].includes(node(n.property)?.type ?? '')) return [];
    return [...chain(n.object),name(n.property)];
  }
  return [];
}
export function createMessageAnalysisSession() {
  const session=createRouteAnalysisSession();
  return async (options:RouteCatalogAnalysisOptions, project:{contract:MessageContract;refs:Readonly<Record<string,MessageRef>>})=>{
    const {report}=await session.inspect(options);
    const files=new Map(report.routes.flatMap(r=>r.files.map(file=>[moduleId(path.resolve(options.root ?? '.',file)),file] as const)));
    const names=new Map<string,string[]>(), calls:{file:string;offset:number;parts:string[]}[]=[];
    const bind=(key:string,parts:string[])=>{
      if (names.has(key)) names.set(key,[]);
      else names.set(key,parts);
    };
    const exported=(file:string,id:string)=>JSON.stringify([file,'export',id]);
    const local=(file:string,id:string)=>JSON.stringify([file,id]);
    for (const [absolute,file] of files) {
      const source=await readFile(absolute,'utf8');
      const exportedDeclarations=new Set<SourceNode>();
      function declare(pattern:unknown,parts:string[],external=false) {
        const n=node(pattern);
        if (n?.type==='Identifier') {
          bind(local(file,name(n)),parts);
          if (external) bind(exported(file,name(n)),[local(file,name(n))]);
        } else if (n?.type==='ObjectPattern') for(const prop of nodes(n.properties))
          declare(prop.value,[...parts,name(prop.key)],external);
      }
      const expression=(v:unknown)=>{
        const [head,...tail]=chain(v);
        return head ? [local(file,head),...tail] : [];
      };
      for(const tree of sourceTrees(source,absolute)) {
        const links:SourceNode[]=[];
        visit(tree.root,(n,parent)=>{
          if(n.type==='ExportNamedDeclaration'){
            const declaration=node(n.declaration);
            if(declaration)exportedDeclarations.add(declaration);
          }
          if (n.type==='VariableDeclarator') declare(n.id,expression(n.init),!!parent && exportedDeclarations.has(parent));
          if (n.type==='ImportDeclaration'||n.type==='ExportNamedDeclaration') links.push(n);
          if (n.type==='CallExpression'||n.type==='OptionalCallExpression') {
            if (['t','tParts'].includes(chain(n.callee).at(-1) ?? ''))
              calls.push({file,offset:tree.offsetAt(Number(n.start)),parts:expression(nodes(n.arguments)[0])});
          }
          if (Array.isArray(n.params)) for(const p of nodes(n.params)) declare(p,[]);
        });
        for(const link of links) {
          const spec=name(link.source);
          const alias=spec && await options.resolveImport?.(spec,absolute);
          const target=alias ? files.get(moduleId(alias)) : findRelativeModule(absolute,spec,files);
          for(const item of nodes(link.specifiers)) {
            const importing=link.type==='ImportDeclaration';
            const original=name(importing ? item.imported : item.local);
            const key=importing ? local(file,name(item.local)) : exported(file,name(item.exported));
            const generated=spec==='virtual:saylo/messages'||/(^|\/)messages\.mjs$/.test(spec);
            if (generated && original==='messages') bind(key,['@']);
            else if (!spec) bind(key,[local(file,original)]);
            else if (target) bind(key,[exported(target,original)]);
          }
        }
      }
    }
    const routes:Record<string,MessageRef[]>=Object.create(null);
    const issues:{route:string;file:string;offset:number;reason:string}[]=[];
    for (const row of report.routes) {
      const uses:MessageRef[]=[];
      for(const d of row.diagnostics) {
        if (d.code==='UNRESOLVED_IMPORT' && d.specifier && /(^|\/)messages\.mjs$/.test(d.specifier)) continue;
        if (d.code==='DYNAMIC_KEY' && d.message==='The translation key cannot be determined statically.' &&
          calls.some(call=>call.file===d.location?.file)) continue;
        issues.push({route:row.routeId,file:d.location?.file ?? '',offset:0,reason:d.code});
      }
      for(const call of calls.filter(c=>row.files.includes(c.file))) {
        let parts=call.parts;
        const seen=new Set<string>();
        while(parts[0] && names.has(parts[0]) && !seen.has(parts[0])) {
          seen.add(parts[0]);
          const next=names.get(parts[0])!;
          parts=next.length ? [...next,...parts.slice(1)] : [];
        }
        const ref=parts.length===3 && parts[0]==='@' ? project.refs[parts[1]+':'+parts[2]] : undefined;
        if(ref) uses.push(ref);
        else issues.push({route:row.routeId,file:call.file,offset:call.offset,reason:'Unresolved message reference'});
      }
      routes[row.routeId]=uses;
    }
    return { blocked:!!issues.length, issues, evidence:issues.length ? null : routeEvidence(project.contract,routes) };
  };
}
export const inspectMessageRoutes=(...args:Parameters<ReturnType<typeof createMessageAnalysisSession>>) =>
  createMessageAnalysisSession()(...args);
