import {node,visit,type SourceNode,type SourceTree} from './auto-key-ast.js';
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

export function messageFacts(trees:readonly SourceTree[]) {
  const declarations:{id:string;parts:string[];external:boolean}[]=[];
  const calls:{offset:number;parts:string[]}[]=[];
  const imports:{spec:string;original:string;id:string;importing:boolean}[]=[];
  const shadows=new Set<string>();
  const accesses:{callee:string;key?:string;start:number;end:number;offset:number}[]=[];
      const exportedDeclarations=new Set<SourceNode>();
      function declare(pattern:unknown,parts:string[],external=false) {
        const n=node(pattern);
        if (n?.type==='Identifier') {
          declarations.push({id:name(n),parts,external});
        } else if (n?.type==='ObjectPattern') for(const prop of nodes(n.properties))
          declare(prop.value,[...parts,name(prop.key)],external);
      }
      const expression=(v:unknown)=>{
        const [head,...tail]=chain(v);
        return head ? [head,...tail] : [];
      };
      for(const tree of trees) {
        const links:SourceNode[]=[];
        visit(tree.root,(n,parent)=>{
          if(n.type==='ExportNamedDeclaration'){
            const declaration=node(n.declaration);
            if(declaration)exportedDeclarations.add(declaration);
          }
          if (n.type==='VariableDeclarator') declare(n.id,expression(n.init),!!parent && exportedDeclarations.has(parent));
          if (n.type==='ImportDeclaration'||n.type==='ExportNamedDeclaration') links.push(n);
          if (n.type==='CallExpression'||n.type==='OptionalCallExpression') {
            const arg=nodes(n.arguments)[0];
            accesses.push({callee:chain(n.callee).join('.'),offset:tree.offsetAt(Number(n.start)),
              ...(arg?.type==='StringLiteral'?{key:name(arg)}:{}),
              start:tree.offsetAt(Number(arg?.start??n.start)),end:tree.offsetAt(Number(arg?.end??n.end))});
            if (['t','tParts'].includes(chain(n.callee).at(-1) ?? ''))
              calls.push({offset:tree.offsetAt(Number(n.start)),parts:expression(nodes(n.arguments)[0])});
          }
          if(Array.isArray(n.params))for(const p of nodes(n.params)){
            visit(p,child=>{if(child.type==='Identifier')shadows.add(name(child));});
            declare(p,[]);
          }
        });
        for(const link of links)for(const item of nodes(link.specifiers)){
          const importing=link.type==='ImportDeclaration';
          imports.push({spec:name(link.source),importing,original:name(importing?item.imported:item.local),
            id:name(importing?item.local:item.exported)});
        }
      }
  return {declarations,calls,imports,accesses,shadows};
}
