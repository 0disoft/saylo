import {analyzeBindings} from './message-bindings.js';
import {node,visit,type SourceNode,type SourceTree} from './auto-key-ast.js';
const nodes = (v:unknown) => Array.isArray(v) ? v.flatMap(x=>node(x) ?? []) : [];
const name = (v:unknown) => String(node(v)?.name ?? node(v)?.value ?? '');
function runtimeCallee(v:unknown) {
  let n=node(v);
  while(n && ['TSNonNullExpression','TSAsExpression','TSTypeAssertion','TSSatisfiesExpression','TSInstantiationExpression'].includes(n.type))
    n=node(n.expression);
  return n;
}
function propertyName(key:unknown,computed:unknown):string|undefined {
  if(!computed)return name(key);
  const literal=runtimeCallee(key);
  if(literal?.type==='StringLiteral'||literal?.type==='Literal')return name(literal);
  if(literal?.type==='TemplateLiteral'&&Array.isArray(literal.expressions)&&!literal.expressions.length){
    const value=nodes(literal.quasis)[0]?.value;
    if(value&&typeof value==='object'&&'cooked' in value&&typeof value.cooked==='string')return value.cooked;
  }
  return undefined;
}
function chain(v:unknown,callee=false):string[] {
  const n=callee?runtimeCallee(v):node(v);
  if (!n) return [];
  if (n.type==='Identifier') return [name(n)];
  if (n.type==='MemberExpression'||n.type==='OptionalMemberExpression') {
    const key=propertyName(n.property,n.computed);
    if(key===undefined)return [];
    const receiver=chain(n.object,callee);
    return receiver.length?[...receiver,key]:[];
  }
  return [];
}

export function messageFacts(trees:readonly SourceTree[]) {
  const declarations:{id:string;parts:string[];external:boolean}[]=[];
  const calls:{offset:number;parts:string[]}[]=[];
  const selections:{callIndex?:number;offset:number;callee:string[];parts:string[]}[]=[];
  const imports:{spec:string;original:string;id:string;importing:boolean}[]=[];
  const shadows=new Set<string>();
  const {resolve,localObjects,reassigned,isGlobal,globalNames}=analyzeBindings(trees);
  const accesses:{shadowed:boolean;callee:string;key?:string;start:number;end:number;offset:number}[]=[];
  const exportedDeclarations=new Set<SourceNode>();
  function declare(pattern:unknown,parts:string[],external=false) {
    const n=node(pattern);
    if (n?.type==='Identifier') {
      declarations.push({id:resolve(n,name(n)),parts,external});
    } else if (n?.type==='ObjectPattern') for(const prop of nodes(n.properties)) {
      const key=propertyName(prop.key,prop.computed);
      declare(prop.value,parts.length && key!==undefined ? [...parts,key] : [],external);
    }
  }
  const expression=(v:unknown,callee=false)=>{
    const [head,...tail]=chain(v,callee);
    return head && node(v) ? [resolve(node(v)!,head),...tail] : [];
  };
  for(const tree of trees) {
    const links:SourceNode[]=[];
    visit(tree.root,(n,parent)=>{
      if(n.type==='ExportNamedDeclaration'){
        const declaration=node(n.declaration);
        if(declaration)exportedDeclarations.add(declaration);
      }
      if (n.type==='VariableDeclarator') {
        const init=node(n.init),call=node(init?.object),loader=node(call?.callee);
        const args=nodes(call?.arguments);
        // The CommonJS migrator emits a top-level const alias for require(...).messages.
        if(parent?.kind==='const' && isGlobal(n) && node(n.id)?.type==='Identifier' &&
          init?.type==='MemberExpression' && !init.computed && name(init.property)==='messages' &&
          call?.type==='CallExpression' && loader?.type==='Identifier' && name(loader)==='require' &&
          !globalNames.has('require') && args.length===1 && args[0]?.type==='StringLiteral' &&
          /(^|\/)messages\.mjs$/.test(name(args[0]))){
          imports.push({spec:name(args[0]),original:'messages',id:name(n.id),importing:true});
        }else declare(n.id,expression(n.init,true),!!parent && exportedDeclarations.has(parent));
      }
      if (n.type==='ImportDeclaration'||n.type==='ExportNamedDeclaration') links.push(n);
      if (n.type==='CallExpression'||n.type==='OptionalCallExpression') {
        const arg=nodes(n.arguments)[0];
        const path=chain(n.callee,true);
        const head=path[0]??'';
        const callee=runtimeCallee(n.callee);
        const target=expression(callee,true);
        // A method can still consume a message ref even when its receiver is not a named binding.
        const method=callee && (callee.type==='MemberExpression'||callee.type==='OptionalMemberExpression')
          ?propertyName(callee.property,callee.computed):chain(callee).at(-1);
        accesses.push({shadowed:resolve(n,head)!==head||localObjects.has(head),callee:path.join('.'),offset:tree.offsetAt(Number(n.start)),
          ...(arg?.type==='StringLiteral'?{key:name(arg)}:{}),
          start:tree.offsetAt(Number(arg?.start??n.start)),end:tree.offsetAt(Number(arg?.end??n.end))});
        const offset=tree.offsetAt(Number(n.start));
        const direct=['t','tParts'].includes(method ?? '');
        // An imported selector may itself be named t or tParts. Keep both argument
        // positions until route analysis resolves the callee's binding.
        if(target.length)selections.push({offset,callee:target,parts:expression(nodes(n.arguments)[1]),
          ...(direct?{callIndex:calls.length}:{})});
        if(direct){
          const parts=expression(arg);
          calls.push({offset,parts,...(parts.length?{}:{code:arg?.computed?'DYNAMIC_ACCESS':'UNSUPPORTED_EXPRESSION'})});
        }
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
  return {declarations,calls,selections,imports,accesses,shadows,reassigned};
}
