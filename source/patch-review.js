import { hash } from './workspace.js';

const metadata=new Set(['start','end','loc','extra','leadingComments','trailingComments','innerComments','comments','tokens','errors']);
const syntaxOnly=(key,value)=>metadata.has(key)?undefined:value;

// Exclude common fail-fast validation paths without guessing from names.
function guard(n){
  if(!n)return true;
  if(n.type==='BlockStatement')return guard(n.body.at(-1));
  if(['ThrowStatement','BreakStatement','ContinueStatement','EmptyStatement'].includes(n.type))return true;
  if(n.type==='ReturnStatement')return guard(n.argument);
  return ['BooleanLiteral','NullLiteral'].includes(n.type) || n.type==='Identifier' && n.name==='undefined' || n.type==='UnaryExpression' && n.operator==='void';
}
function predicate(n,parent){
  if(n.type==='IfStatement' && !guard(n.consequent))return n.test;
  if(n.type==='ConditionalExpression' && !guard(n.consequent) && !guard(n.alternate))return n.test;
  if(n.type==='SwitchCase' && n.consequent.some(x=>!guard(x)))return n.test;
  if(n.type==='LogicalExpression' && ['??','||'].includes(n.operator) && !guard(n.right) &&
     ['ReturnStatement','AssignmentExpression','VariableDeclarator','LogicalExpression'].includes(parent.type))return n.right;
}
function ownerKey(path,slot){
  const chain=[slot];
  for(let p=path;p && !p.isProgram();p=p.parentPath){
    if(!p.isFunction() && !p.isClass() && !p.isObjectExpression())continue;
    const n=p.node,parent=p.parent;
    const key=n.key??(parent.type==='ObjectProperty'?parent.key:undefined);
    const id=key?.name??key?.value??(parent.type==='VariableDeclarator'?parent.id.name:n.id?.name);
    if(n.computed || parent.computed || id==null || String(id).length>100 || chain.length>16)return;
    chain.push([n.type,n.kind,n.static,id]);
  }
  return hash(JSON.stringify(chain));
}

// Collect in the existing script traversal. Only stable lexical owners and
// bounded predicate fingerprints survive it. No second parse or new timer.
export function conditionVisitor(index,slot,at){
  const owners=new WeakMap();
  const register=p=>{
    const key=ownerKey(p,slot);
    if(!key || index.size>=128)return;
    owners.set(p.node,key);
    // Ambiguous duplicate owners cannot be paired across edits.
    index.set(key,index.has(key)?null:new Map());
  };
  return p=>{
    if(p.node.type==='Program' || p.isFunction())return register(p);
    const expr=predicate(p.node,p.parent);
    if(!expr || expr.end-expr.start>512)return;
    const owner=p.getFunctionParent()??p.scope.getProgramParent().path;
    const key=owners.get(owner.node),conditions=index.get(key);
    if(!conditions)return;
    if(conditions.size>=64){index.set(key,null);return;}
    conditions.set(hash(JSON.stringify(expr,syntaxOnly)),at(p.node).line);
  };
}

// A new edit hides its predecessor until the matching complete parse succeeds.
// Reads and retries can finish that edit, but cannot create another layer.
export function createPatchLayers(){
  const files=new Map();
  function begin(file,initial,receipt){
    const previous=files.get(file);
    files.set(file,{receipt,initial,prior:previous?.current,added:previous?.added});
  }
  function parsed(file,current,baseline){
    const state=files.get(file);
    if(!state || state.current)return;
    const prior=state.prior??(state.initial?baseline:undefined);
    const added=new Map();
    for(const [scope,conditions] of current){
      const before=prior?.get(scope);
      if(!conditions || !before)continue;
      const layers=new Map();
      for(const [id,step] of state.added?.get(scope)??[])if(conditions.has(id))layers.set(id,step);
      // A renamed or replaced predicate alone adds no layer. A full reversal
      // cannot preserve any earlier additions, even across several edits.
      const original=baseline?.get(scope);
      if(conditions.size>before.size)for(const id of conditions.keys()){
        if(!before.has(id) && !original?.has(id))layers.set(id,state.receipt);
      }
      if(layers.size)added.set(scope,layers);
    }
    files.set(file,{current,added});
  }
  function* evidence(){
    for(const [file,{current,added}] of files){
      if(!current)continue;
      for(const [scope,layers] of added){
        const sites=new Map();
        for(const [id,step] of layers)sites.set(step,current.get(scope).get(id));
        if(sites.size>=2)yield {file,scope,count:sites.size,lines:[...new Set(sites.values())].slice(-3)};
      }
    }
  }
  return {begin,parsed,evidence,reset:file=>files.delete(file),clear:()=>files.clear()};
}
