import {node,visit,type SourceNode,type SourceTree} from './auto-key-ast.js';
const nodes = (v:unknown) => Array.isArray(v) ? v.flatMap(x=>node(x) ?? []) : [];
const name = (v:unknown) => String(node(v)?.name ?? node(v)?.value ?? '');

export function analyzeBindings(trees:readonly SourceTree[]){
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
  function parameters(n:SourceNode){
    return nodes(n.params).map(p=>p.type==='TSParameterProperty'?node(p.parameter)??p:p);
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
    if(parent?.computed && parent.key===n && (parent.type==='ObjectMethod'||parent.type==='ClassMethod'))
      s=s.parent??global;
    if(n.type==='ImportDeclaration')for(const item of nodes(n.specifiers))bind(item.local,s);
    if(n.type==='FunctionDeclaration'||n.type==='ClassDeclaration')bind(n.id,s);
    const fn=Array.isArray(n.params);
    // Body var declarations are not visible while parameter initializers run.
    const separateVars=n.type==='BlockStatement' && parent?.body===n &&
      parameters(parent).some(p=>p.type==='AssignmentPattern'||p.type==='ObjectPattern'||p.type==='ArrayPattern');
    const staticBlock=n.type==='StaticBlock';
    if(fn||staticBlock||['BlockStatement','CatchClause','ForStatement','ForInStatement','ForOfStatement','SwitchStatement','ClassExpression'].includes(n.type))s={parent:s,names:new Map(),fn:fn||staticBlock||separateVars};
    scopes.set(n,s);
    if(n.type==='FunctionExpression'||n.type==='ClassExpression')bind(n.id,s);
    if(fn)for(const p of parameters(n))bind(p,s);
    if(n.type==='CatchClause')bind(n.param,s);
    if(n.type==='VariableDeclarator'){
      while(parent?.kind==='var'&&!s.fn&&s.parent)s=s.parent;
      bind(n.id,s);
      if(s===global && node(n.id)?.type==='Identifier' && node(n.init)?.type==='ObjectExpression')
        localObjects.add(name(n.id));
    }
  });
  const reassigned=new Set<string>();
  for(const tree of trees)visit(tree.root,n=>{
    if(n.type==='AssignmentExpression'||n.type==='ForOfStatement'||n.type==='ForInStatement')
      identifiers(n.left,id=>reassigned.add(resolve(id,name(id))));
  });
  return {resolve,localObjects,reassigned,isGlobal:(n:SourceNode)=>scopes.get(n)===global,globalNames:global.names};
}
