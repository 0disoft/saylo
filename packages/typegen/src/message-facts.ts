import {node,visit,type SourceNode,type SourceTree} from './auto-key-ast.js';
const nodes = (v:unknown) => Array.isArray(v) ? v.flatMap(x=>node(x) ?? []) : [];
const name = (v:unknown) => String(node(v)?.name ?? node(v)?.value ?? '');
function runtimeCallee(v:unknown) {
  let n=node(v);
  while(n && ['TSNonNullExpression','TSAsExpression','TSTypeAssertion','TSSatisfiesExpression','TSInstantiationExpression'].includes(n.type))
    n=node(n.expression);
  return n;
}
function chain(v:unknown,callee=false):string[] {
  const n=callee?runtimeCallee(v):node(v);
  if (!n) return [];
  if (n.type==='Identifier') return [name(n)];
  if (n.type==='MemberExpression'||n.type==='OptionalMemberExpression') {
    if (n.computed && !['StringLiteral','Literal'].includes(node(n.property)?.type ?? '')) return [];
    const receiver=chain(n.object,callee);
    return receiver.length?[...receiver,name(n.property)]:[];
  }
  return [];
}

export function messageFacts(trees:readonly SourceTree[]) {
  const declarations:{id:string;parts:string[];external:boolean}[]=[];
  const calls:{offset:number;parts:string[]}[]=[];
  const selections:{callIndex?:number;offset:number;callee:string[];parts:string[]}[]=[];
  const imports:{spec:string;original:string;id:string;importing:boolean}[]=[];
  const shadows=new Set<string>();
  type Scope={parent?:Scope;names:Map<string,string>;fn:boolean};
  const localObjects=new Set<string>();
  const global:Scope={names:new Map(),fn:true};
  const scopes=new WeakMap<SourceNode,Scope>();
  let serial=0;
  function resolve(n:SourceNode,id:string){
    for(let s=scopes.get(n);s;s=s.parent)if(s.names.has(id))return s.names.get(id)!;
    return id;
  }
  function identifiers(pattern:unknown,accept:(id:SourceNode)=>void){
    const p=node(pattern);
    if(!p)return;
    if(p.type==='Identifier')accept(p);
    else if(['TSNonNullExpression','TSAsExpression','TSTypeAssertion','TSSatisfiesExpression'].includes(p.type))
      identifiers(p.expression,accept);
    else if(p.type==='ObjectPattern')for(const item of nodes(p.properties))identifiers(item.value??item.argument,accept);
    else if(p.type==='ArrayPattern')for(const item of nodes(p.elements))identifiers(item,accept);
    else if(p.type==='AssignmentPattern'||p.type==='RestElement')identifiers(p.left??p.argument,accept);
  }
  function bind(pattern:unknown,s:Scope){
    identifiers(pattern,p=>{
      const id=name(p);
      if(!s.names.has(id))s.names.set(id,s===global?id:'#'+(++serial)+':'+id);
      scopes.set(p,s);
    });
  }
  for(const tree of trees)visit(tree.root,(n,parent)=>{
    let s=parent?scopes.get(parent)??global:global;
    if(parent?.type==='SwitchStatement' && parent.discriminant===n)s=s.parent??global;
    if(n.type==='ImportDeclaration')for(const item of nodes(n.specifiers))bind(item.local,s);
    if(n.type==='FunctionDeclaration'||n.type==='ClassDeclaration')bind(n.id,s);
    const fn=Array.isArray(n.params);
    // Body var declarations are not visible while parameter initializers run.
    const separateVars=n.type==='BlockStatement' && parent?.body===n &&
      nodes(parent.params).some(p=>p.type==='AssignmentPattern'||p.type==='ObjectPattern'||p.type==='ArrayPattern');
    if(fn||['BlockStatement','CatchClause','ForStatement','ForInStatement','ForOfStatement','SwitchStatement','ClassExpression'].includes(n.type))s={parent:s,names:new Map(),fn:fn||separateVars};
    scopes.set(n,s);
    if(n.type==='FunctionExpression'||n.type==='ClassExpression')bind(n.id,s);
    if(fn)for(const p of nodes(n.params))bind(p,s);
    if(n.type==='CatchClause')bind(n.param,s);
    if(n.type==='VariableDeclarator'){
      while(parent?.kind==='var'&&!s.fn&&s.parent)s=s.parent;
      bind(n.id,s);
      if(s===global && node(n.id)?.type==='Identifier' && node(n.init)?.type==='ObjectExpression')
        localObjects.add(name(n.id));
    }
  });
  const accesses:{shadowed:boolean;callee:string;key?:string;start:number;end:number;offset:number}[]=[];
  const exportedDeclarations=new Set<SourceNode>();
  const reassigned=new Set<string>();
  function declare(pattern:unknown,parts:string[],external=false) {
    const n=node(pattern);
    if (n?.type==='Identifier') {
      declarations.push({id:resolve(n,name(n)),parts,external});
    } else if (n?.type==='ObjectPattern') for(const prop of nodes(n.properties)) {
      const dynamic=prop.computed && !['StringLiteral','Literal'].includes(node(prop.key)?.type ?? '');
      declare(prop.value,parts.length && !dynamic ? [...parts,name(prop.key)] : [],external);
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
        if(parent?.kind==='const' && scopes.get(n)===global && node(n.id)?.type==='Identifier' &&
          init?.type==='MemberExpression' && !init.computed && name(init.property)==='messages' &&
          call?.type==='CallExpression' && loader?.type==='Identifier' && name(loader)==='require' &&
          !global.names.has('require') && args.length===1 && args[0]?.type==='StringLiteral' &&
          /(^|\/)messages\.mjs$/.test(name(args[0]))){
          imports.push({spec:name(args[0]),original:'messages',id:name(n.id),importing:true});
        }else declare(n.id,expression(n.init),!!parent && exportedDeclarations.has(parent));
      }
      if(n.type==='AssignmentExpression'||n.type==='ForOfStatement'||n.type==='ForInStatement')
        identifiers(n.left,id=>reassigned.add(resolve(id,name(id))));
      if (n.type==='ImportDeclaration'||n.type==='ExportNamedDeclaration') links.push(n);
      if (n.type==='CallExpression'||n.type==='OptionalCallExpression') {
        const arg=nodes(n.arguments)[0];
        const path=chain(n.callee);
        const head=path[0]??'';
        const callee=runtimeCallee(n.callee);
        const target=expression(callee,true);
        // A method can still consume a message ref even when its receiver is not a named binding.
        const method=callee && (callee.type==='MemberExpression'||callee.type==='OptionalMemberExpression') &&
          (!callee.computed||node(callee.property)?.type==='StringLiteral')?name(callee.property):chain(callee).at(-1);
        accesses.push({shadowed:resolve(n,head)!==head||localObjects.has(head),callee:path.join('.'),offset:tree.offsetAt(Number(n.start)),
          ...(arg?.type==='StringLiteral'?{key:name(arg)}:{}),
          start:tree.offsetAt(Number(arg?.start??n.start)),end:tree.offsetAt(Number(arg?.end??n.end))});
        const offset=tree.offsetAt(Number(n.start));
        const direct=['t','tParts'].includes(method ?? '');
        // An imported selector may itself be named t or tParts. Keep both argument
        // positions until route analysis resolves the callee's binding.
        if(target.length)selections.push({offset,callee:target,parts:expression(nodes(n.arguments)[1]),
          ...(direct?{callIndex:calls.length}:{})});
        if(direct)calls.push({offset,parts:expression(arg)});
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
