import syntax from './syntax.bundle.cjs';
import {conditionVisitor} from '../patch-review.js';
import {createHash} from 'node:crypto';

// Each input owns the lifetime of its expression plans. Keys contain no source
// text. Plans contain only positions relative to an expression and symbol names.
const plansByCache=new WeakMap();
function expressionPlans(cache){
  if(!cache)return new Map();
  let plans=plansByCache.get(cache);
  if(!plans)plansByCache.set(cache,plans=new Map());
  return plans;
}
// Only AST forms without inner bindings. Call sites are inspected as data,
// never executed. The full scope visitor handles all unrecognised syntax.
function simplePlan(ast,event){
  const statement=ast.program.body[0];
  if(ast.program.body.length!==1 || statement?.type!=='ExpressionStatement')return;
  let root=statement.expression, count=2; // Program + ExpressionStatement
  if(event){
    const block=root.body;
    if(root.type!=='ArrowFunctionExpression'||block?.body?.length!==1||block.directives?.length||block.body[0].type!=='ExpressionStatement')return;
    root=block.body[0].expression;count+=4;
  }
  const ops=[];
  function walk(n){
    if(!n || ++count>96)return false;
    switch(n.type){
      case 'Identifier':
        if(!event||n.name!=='$event')ops.push(['ref',n.name,n.start]);return true;
      case 'StringLiteral': case 'BooleanLiteral': case 'NumericLiteral': case 'NullLiteral': case 'ThisExpression':return true;
      case 'UnaryExpression':return walk(n.argument);
      case 'LogicalExpression':case 'BinaryExpression':return walk(n.left)&&walk(n.right);
      case 'ConditionalExpression':return walk(n.test)&&walk(n.consequent)&&walk(n.alternate);
      case 'CallExpression':case 'OptionalCallExpression':{
        if(n.typeParameters||n.typeArguments||n.callee.type==='Import')return false;
        const call=endpoint({node:n,scope:{getBinding:()=>undefined}});
        // Keep transport metadata and its privacy rules in the full visitor.
        if(call)return false;
        const target=parts(n.callee);
        if(target && target.length<=2 && (!event||target[0]!=='$event'))ops.push(['invoke',target[0],n.start,target[1]]);
        return walk(n.callee)&&n.arguments.every(walk);
      }
      case 'MemberExpression':case 'OptionalMemberExpression':{
        if(n.computed||n.property.type!=='Identifier')return false;
        const key=n.property.name;
        if(n.object.type==='ThisExpression')ops.push(['this',key,n.property.start]);
        if(n.object.type==='Identifier'&&(!event||n.object.name!=='$event'))ops.push(['member',n.object.name,n.property.start,key]);
        count++;return walk(n.object);
      }
      default:return false;
    }
  }
  if(walk(root))return {count,ops};
}
const {parse,traverse,template}=syntax;
// Only Vue component tags support spelling variants. Expressions are JavaScript.
function componentNames(tag) {
  const camel=tag.replace(/-(\w)/g,(_,letter)=>letter.toUpperCase());
  return new Set([tag,camel,camel.charAt(0).toUpperCase()+camel.slice(1)]);
}
const property = node => node?.computed ? node.property?.value : node?.property?.name;
const nameOf = node => node?.name ?? node?.value;
const valid = name => typeof name==='string' && name.length>0 && name.length<=128;
const member = node => node?.type==='MemberExpression'||node?.type==='OptionalMemberExpression';
const methodNames = new Set(['get','post','put','delete','patch','head','options','request']);
const transports = new Set(['fetch','$fetch','axios','http','request','client','api','ky']);
function target(n) {
  if (n?.type==='StringLiteral') return n.value;
  if (n?.type==='TemplateLiteral') return n.quasis.map(x=>x.value.raw).join(':id');
}
function endpoint(path) {
  const {callee,args}= {callee:path.node.callee,args:path.node.arguments};
  let owner = member(callee)?callee.object?.name:callee.name;
  const binding = owner && path.scope.getBinding(owner);
  if (binding?.path.isImportDefaultSpecifier() && binding.path.parent.source.value==='axios') owner='axios';
  if (!transports.has(owner)) return;
  let verb = member(callee)?property(callee):'request';
  if(!methodNames.has(verb)) return;
  if((owner==='fetch'||owner==='$fetch') && binding && !binding.path.isImportSpecifier() && !binding.path.isImportDefaultSpecifier()) return;
  let url=target(args[0]);
  if(verb==='request') {
    const obj=args[0]?.type==='ObjectExpression'?args[0]:args[1];
    verb='get';
    for(const prop of obj?.properties??[]) {
      if(prop.type==='SpreadElement'||prop.computed) return;
      if(nameOf(prop.key)==='url') url=target(prop.value);
      if(nameOf(prop.key)==='method') verb=target(prop.value);
    }
  }
  if(!url || url.length>512 || !verb || !/^[a-z]+$/i.test(verb)) return;
  const route=url.split(/[?#]/)[0].replace(/\/(?:\d+|:[\w]+)(?=\/|$)/g,'/:id').replace(/\/$/,'');
  if (/^(?:https?:\/\/|\/)[^/]/.test(route)) return {route,method:verb.toUpperCase(),direct:!['api','client'].includes(owner)};
}
// A renamed state field is still used by the same operations. Only compare
// explicit collections owned by the class and accessed by several methods.
function stateSurface(node){
  if(node.type!=='ClassDeclaration'||node.end-node.start>8192)return;
  const fields=new Map();
  for(const part of node.body.body){
    if(part.static||part.computed||part.type!=='ClassProperty'||part.key.type!=='Identifier')continue;
    const value=part.value;
    const type=value?.type==='ArrayExpression'?'array':value?.type==='NewExpression'&&['Map','Set'].includes(value.callee.name)?value.callee.name:null;
    if(type)fields.set(part.key.name,{type,ops:new Set()});
  }
  if(!fields.size)return;
  let steps=0;
  function walk(n,method){
    if(!n?.type||++steps>600||['ClassExpression','ClassDeclaration','FunctionDeclaration','FunctionExpression'].includes(n.type))return;
    if(member(n)&&n.object.type==='ThisExpression')fields.get(property(n))?.ops.add(method);
    for(const [k,v] of Object.entries(n))if(!metadata.has(k)){
      if(Array.isArray(v)){for(const child of v)walk(child,method);}
      else if(v?.type)walk(v,method);
    }
  }
  for(const m of node.body.body)if(m.type==='ClassMethod'&&!m.computed&&!m.static&&m.kind==='method')walk(m.body,m.key.name);
  if(steps>600)return;
  const surfaces=[...fields.values()].filter(row=>row.ops.size>=3).map(row=>JSON.stringify([row.type,[...row.ops].sort()]));
  if(surfaces.length)return surfaces.sort().join('|');
}
function capability(node) {
  const body=node?.type==='ClassDeclaration'||node?.type==='ClassExpression'?node.body.body:node?.properties;
  return new Set((body??[]).filter(p=>!p.computed && p.kind!=='constructor' &&
    (p.type.endsWith('Method') || ['FunctionExpression','ArrowFunctionExpression'].includes(p.value?.type))).map(p=>nameOf(p.key)).filter(valid));
}
// A binding can be referenced or exported without owning an implementation.
// A factory invocation alone is not ownership. Look for an inline API returned
// by its setup callback, excluding ordinary option bags and forwarded instances.
function returnedMethods(callback) {
  if(!['FunctionExpression','ArrowFunctionExpression','FunctionDeclaration'].includes(callback?.type))return new Set();
  const statements=callback.body?.type==='BlockStatement'?callback.body.body:[];
  const value=statements.length?statements.at(-1):callback.body;
  const result=value?.type==='ReturnStatement'?value.argument:value;
  if(result?.type!=='ObjectExpression')return new Set();
  const methods=capability(result),local=new Set();
  for(const s of statements){
    if(s.type==='FunctionDeclaration' && s.id)local.add(s.id.name);
    if(s.type==='VariableDeclaration')for(const v of s.declarations)
      if(v.id.type==='Identifier' && ['FunctionExpression','ArrowFunctionExpression'].includes(v.init?.type))local.add(v.id.name);
  }
  for(const p of result.properties)if(!p.computed && p.value?.type==='Identifier' && local.has(p.value.name) && valid(nameOf(p.key)))methods.add(nameOf(p.key));
  return methods;
}
function implementation(node) {
  if(node.declare) return;
  if(node.type==='VariableDeclarator') {
    if(node.id.type!=='Identifier') return;
    node=node.init;
  }
  while(['TSAsExpression','TSSatisfiesExpression','TSTypeAssertion','TSNonNullExpression','ParenthesizedExpression'].includes(node?.type)) node=node.expression;
  switch(node?.type) {
    case 'ClassDeclaration': case 'ClassExpression': return capability(node);
    case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': return returnedMethods(node);
    case 'CallExpression': {
      for(const arg of node.arguments){
        const methods=returnedMethods(arg);
        if(methods.size)return methods;
      }
      return;
    }
    case 'ObjectExpression': {
      const methods=capability(node);
      if(methods.size) return methods;
    }
  }
}
function identifiers(pattern,out=[]) {
  if (!pattern) return out;
  if(pattern.type==='Identifier') out.push(pattern);
  else if(pattern.type==='ObjectPattern') for(const p of pattern.properties) identifiers(p.value??p.argument,out);
  else if(pattern.type==='ArrayPattern') for(const el of pattern.elements) identifiers(el,out);
  else if(pattern.type==='RestElement'||pattern.type==='AssignmentPattern') identifiers(pattern.argument??pattern.left,out);
  return out;
}

// Compare ordinary named functions without carrying their source into the index.
// Only lexical declarations and their own references may be alpha-renamed.
// Property keys, free identifiers, operators, literals and call targets matter.
const metadata=new Set(['start','end','loc','extra','leadingComments','innerComments','trailingComments','comments','tokens']);
// Describe syntax, never claim that a fallback branch actually executed.
function lookupShape(fn,fields,firstInput){
  const params=fn.params.map(p=>(p.left??p).name);
  const defaults=fn.params.flatMap((p,i)=>p.type==='AssignmentPattern'?[i+1]:[]);
  const body=fn.body.type==='BlockStatement'?fn.body.body:[];
  const last=body.at(-1),tail=last?.type==='ReturnStatement'?last.argument:body.length?null:fn.body;
  const role=n=>{
    if(n?.type==='StringLiteral')return '字符串';
    if(n?.type==='Identifier')return params.includes(n.name)?`参数${params.indexOf(n.name)+1}`:'变量';
    if(n?.type==='NullLiteral')return 'null';
  };
  const guards=body.flatMap(s=>{
    if(s.type!=='IfStatement')return [];
    const r=s.consequent.type==='BlockStatement'?s.consequent.body[0]:s.consequent;
    return r?.type==='ReturnStatement'&&role(r.argument)?[role(r.argument)]:[];
  });
  const fallback=tail?.type==='LogicalExpression'&&['||','??'].includes(tail.operator)&&role(tail.right);
  const branch=fallback?`${tail.operator}回退${fallback}`:guards.length&&role(tail)?`${guards.length}处条件返回${[...new Set(guards)].join('/')}，末尾返回${role(tail)}`:undefined;
  const type=fn.returnType?.typeAnnotation?.type;
  return {fields,firstInput,arity:params.length,defaults:defaults.join(','),branch,declared:type==='TSStringKeyword'?'string':type==='TSNumberKeyword'?'number':type==='TSBooleanKeyword'?'boolean':undefined};
}
function functionShape(path,stopped){
  const fn=path.node;
  if(fn.end-fn.start>2048 || !fn.params.every(p=>p.type==='Identifier'||p.type==='AssignmentPattern'&&p.left.type==='Identifier') || fn.generator || stopped())return;
  // Preserve domain fields. Alpha-renaming alone misses lookup helpers whose
  // fallback policies have diverged. Do not infer equivalence from a signature.
  const fields=new Set();
  const first=fn.params[0]?.typeAnnotation?.typeAnnotation;
  const firstInput=first?.type==='TSArrayType'?'array':first?.type==='TSStringKeyword'||first?.types?.some(t=>t.type==='TSStringKeyword')?'text':undefined;
  let lookup=false,compares=false,returns=false;
  const names=new WeakMap();
  let ordinal=0;
  for(const b of Object.values(path.scope.bindings)){
    if(!b.constant || !['param','const','let','var'].includes(b.kind))continue;
    const id=ordinal++;
    names.set(b.identifier,id);
    for(const ref of b.referencePaths)names.set(ref.node,id);
  }
  let work=0,count=0,receiverBound=false,chain=false;
  const shape=JSON.stringify([fn.async,fn.params,fn.body],(key,n)=>{
    if(metadata.has(key))return;
    if(n?.type){
      if(++count%128===0 && stopped())throw new RangeError('syntax-budget');
      if(['BinaryExpression','LogicalExpression','ConditionalExpression','IfStatement','CallExpression','OptionalCallExpression','SwitchStatement','ForStatement','ForOfStatement','WhileStatement','AssignmentExpression','UnaryExpression'].includes(n.type))work++;
      if(n.type==='ThisExpression' || n.type==='Super' || (n.type==='Identifier' && n.name==='arguments'))receiverBound=true;
      if(n.type==='CallExpression' && n.callee?.object?.type==='CallExpression')chain=true;
      if(member(n)&&!n.computed&&fields.size<16 && /^[A-Za-z_$][\w$]{2,39}$/.test(n.property.name) && !/^(?:length|value|data|name|label|key|type|status|code|find|filter|trim|map|includes|toLowerCase|toUpperCase|toString|reduce|some|every|push|get|set)$/.test(n.property.name))fields.add(n.property.name);
      if(n.type==='ForOfStatement'||(['CallExpression','OptionalCallExpression'].includes(n.type)&&['find','findIndex','filter'].includes(property(n.callee))))lookup=true;
      if(n.type==='BinaryExpression'&&['==','==='].includes(n.operator))compares=true;
      if(n.type==='ReturnStatement'||fn.type==='ArrowFunctionExpression'&&fn.body.type!=='BlockStatement')returns=true;
      if(names.has(n))return {type:'Local',slot:names.get(n),annotation:n.typeAnnotation};
    }
    return n;
  });
  if(!receiverBound && work>=2 && (count>=10 || chain))return {
    key:createHash('sha256').update(shape).digest('hex'),
    lookup:lookup&&compares&&returns&&fields.size>=2&&fields.size<=8 ? lookupShape(fn,fields,firstInput):undefined
  };
}
function parts(n){
  const keys=[];
  while(member(n)){
    const key=property(n);
    if(!valid(key)||keys.length>=12)return;
    keys.unshift(key);n=n.object;
    while(['TSAsExpression','TSNonNullExpression','TSTypeAssertion'].includes(n?.type))n=n.expression;
  }
  if(n?.type==='ThisExpression')return ['this',...keys];
  if(n?.type==='Identifier')return [n.name,...keys];
}
// Follow a value through expressions and immutable local aliases, never through
// arbitrary calls into another module or the body of a deferred callback.
function transfer(path,templateEvent,visit){
  const node=path.node,call=node.type!=='AssignmentExpression';
  if(call && (!member(node.callee)||!['setProperty','setAttribute','set'].includes(property(node.callee)) || node.arguments.length<2 || node.arguments[0].type!=='StringLiteral'))return;
  const left=call?node.callee:node.left,right=call?node.arguments[1]:node.right;
  if((!call && node.operator!=='=') || !member(left))return;
  const dest=parts(left);
  if(call && dest)dest.push(createHash('sha256').update(node.arguments[0].value).digest('hex'));
  if(!dest)return;
  const fn=path.getFunctionParent(),host=fn?.parent;
  const event=templateEvent || (host?.type==='CallExpression' && /^(addEventListener|on|once|subscribe|watch|observe)$/u.test(property(host.callee)??host.callee.name)) ||
    (host?.type==='AssignmentExpression' && /^on/i.test(property(host.left)??''));
  // A one-time DTO copy, formatting expression or initial form fill is not evidence of a live mirror.
  const style=dest.includes('style');
  const cell=!call && dest.length===2 && dest[1]==='value' && member(right);
  if(!event && !style && !cell)return;
  // Being in an event callback is insufficient. Connect the read to the emitter,
  // its callback argument or the watched binding, not unrelated bookkeeping.
  const emitter=event&&host?.type==='CallExpression'?parts(host.callee.object)?.[0]:undefined;
  const watched=event&&host?.type==='CallExpression'&&(property(host.callee)??host.callee.name)==='watch'?parts(host.arguments[0]):undefined;
  function connected(src){
    if(!event)return false;
    if((templateEvent&&src[0]==='$event') || emitter===src[0])return true;
    if(watched && watched.every((part,i)=>src[i]===part))return true;
    const param=fn?.node.params[0];
    return param?.type==='Identifier'&&param.name===src[0]&&path.scope.getBinding(param.name)?.identifier===param &&
      (src[1]==='target'||src[1]==='currentTarget'||src[1]==='detail'||src.at(-1)===dest.at(-1));
  }
  const aliases=new Set();
  function find(n){
    if(!n)return;
    visit();
    if(member(n)){
      const src=parts(n);
      if(!src || src.slice(0,-1).join('.')===dest.slice(0,-1).join('.'))return;
      const param=fn?.node.params[0];
      const offsetMirror=cell && src.length===3 && ['target','currentTarget'].includes(src[1]) &&
        ['scrollLeft','scrollTop'].includes(src[2]) && param?.type==='Identifier' && param.name===src[0] &&
        path.scope.getBinding(src[0])?.identifier===param;
      if(offsetMirror || connected(src) || style || (cell && src.length===2 && src[1]==='value'))return {src,n};
      return;
    }
    if(n.type==='Identifier'){
      const b=path.scope.getBinding(n.name);
      if(b?.constant && b.path.isVariableDeclarator() && b.path.node.id.type==='Identifier' && b.path.scope===path.scope && !aliases.has(b)){
        aliases.add(b);return find(b.path.node.init);
      }
      return;
    }
    if(['BinaryExpression','LogicalExpression'].includes(n.type))return find(n.left)??find(n.right);
    if(n.type==='ConditionalExpression')return find(n.consequent)??find(n.alternate);
    if(n.type==='UnaryExpression')return find(n.argument);
    if(['TSAsExpression','TSNonNullExpression','TSTypeAssertion'].includes(n.type))return find(n.expression);
    const call=n.type==='CallExpression'||n.type==='OptionalCallExpression';
    const values=n.type==='TemplateLiteral'?n.expressions:call?n.arguments:[];
    for(const value of values){const match=find(value);if(match)return match;}
    if(call && member(n.callee))return find(n.callee.object);
  }
  const match=find(right);
  if(!match)return;
  let owner=fn;
  while(owner?.getFunctionParent())owner=owner.getFunctionParent();
  const id=owner?.isFunctionDeclaration()?owner.node.id:owner?.parent.type==='VariableDeclarator'?owner.parent.id:null;
  const name=id?.type==='Identifier'?id.name:undefined;
  return {from:match.n,to:left,key:JSON.stringify([name,match.src,dest])};
}

// Files are parsed as data only. Never resolve user modules, compile templates to
// executable code, or use an identifier spelling to decide lexical ownership.
export function facts({file,source,evidence,permit,stopped,cut,role,stem,cache,stats,priorOnly=false,localModule,edgeOnly=false}) {
  const plans=/\.vue$/i.test(file)&&!priorOnly?expressionPlans(cache):null;
  const defs=new Map(),exports=new Map(),refs=new Map(),templates=new Map(),members=new Map();
  const imports=[],calls=[],managers=[],owners=[],components=new Map();
  const transfers=[],functions=[];
  const localCalls=[],setupImports=new Map();
  const invocations=[];
  const result={file,defs,exports,refs,templates,components,members,imports,calls,managers,owners,transfers,functions,localCalls,invocations,conditions:new Map(),edgesComplete:false};
  function invoke(binding,field,offset,exposed=false){
    if(!binding)return;
    const {module,name}=binding;
    if(name==='*' && !field)return;
    const symbol=name==='*'?[field]:field?[name,field]:[name];
    if(symbol.every(valid) && permit())localCalls.push({key:JSON.stringify([module,...symbol]),exposed,evidence:evidence(Math.max(0,offset))});
  }
  const options={sourceType:'unambiguous',allowAwaitOutsideFunction:true,allowReturnOutsideFunction:true,
    plugins:['typescript','decorators-legacy','importAttributes',...(/\.[cm]?ts$/i.test(file)?[]:['jsx'])]};
  let nodes=0;
  const visit=()=>{if(++nodes>24000 || (nodes%128===0&&stopped())) {cut('syntax-budget');throw new RangeError('syntax-budget');}};
  const plain={...options,plugins:options.plugins.filter(x=>x!=='jsx')};
  function inspect(body,base,scope,jsx=true,parsed,templateEvent=false,setup=false) {
    const ast=parsed??parse(body,jsx?options:plain);
    const at=n=>evidence(Math.max(0,base+n.start));
    const add=(map,key,n)=>{if(valid(key)&&!map.has(key)&&permit()) map.set(key,at(n));};
    const isTemplate=!!scope;
    const importedBindings=new Map(),publicBindings=new Set();
    // Recognize the loader at the declaration's lexical scope, not at a
    // potentially shadowed use site. An unawaited import is a Promise.
    function loaded(node,lexical){
      const awaited=node?.type==='AwaitExpression';
      const call=awaited?node.argument:node;
      if(call?.type!=='CallExpression' || call.arguments.length!==1)return;
      const callee=call.callee;
      if(callee.type==='Import'){
        if(!awaited)return;
      }else if(callee.type!=='Identifier' || callee.name!=='require' || lexical.getBinding('require'))return;
      const arg=call.arguments[0];
      const spec=arg.type==='StringLiteral'?arg.value:arg.type==='TemplateLiteral' && !arg.expressions.length?arg.quasis[0].value.cooked:null;
      return typeof spec==='string' && localModule(spec);
    }
    const checked=new WeakSet();
    function bindLoad(p){
      if(checked.has(p.node) || p.parent.kind!=='const')return;
      checked.add(p.node);
      const {id,init}=p.node;
      const module=loaded(member(init)?init.object:init,p.scope);
      if(!module)return;
      function bind(local,name){
        if(local?.type!=='Identifier' || !valid(name))return;
        const b=p.scope.getBinding(local.name);
        if(!b?.constant || b.identifier!==local)return;
        const info={module,name};
        importedBindings.set(b,info);
        if(setup && b.scope.path.isProgram())setupImports.set(local.name,info);
      }
      if(id.type==='Identifier')bind(id,member(init)?property(init):'*');
      else if(id.type==='ObjectPattern' && !member(init))for(const item of id.properties){
        if(item.type==='ObjectProperty' && !item.computed)bind(item.value,nameOf(item.key));
      }
    }
    function commonExport(node,lexical){
      if(node?.type!=='AssignmentExpression' || node.operator!=='=')return false;
      const path=parts(node.left);
      if(!path || lexical.getBinding(path[0]))return false;
      return (path[0]==='exports' && path.length===2) ||
        (path[0]==='module' && path[1]==='exports' && path.length<=3);
    }
    function localInvocation(p){
      const callee=p.node.callee,target=parts(callee);
      let origin,field;
      if(target){
        if(target.length>2 || scope?.has(target[0]))return;
        const binding=p.scope.getBinding(target[0]);
        if(isTemplate){
          if(!binding)invoke(setupImports.get(target[0]),target[1],base+p.node.start);
          return;
        }
        if(binding?.path.isVariableDeclarator())bindLoad(binding.path);
        origin=importedBindings.get(binding);field=target[1];
      }else if(!isTemplate && member(callee)){
        const module=loaded(callee.object,p.scope);
        if(module)origin={module,name:'*'};
        field=property(callee);
      }
      if(!origin)return;
      const fn=p.getFunctionParent();
      // A private helper nested in an export is not itself an exported wrapper.
      const parent=fn?.parentPath;
      const id=fn?.isFunctionDeclaration()?fn.node.id:parent?.isVariableDeclarator()?parent.node.id:null;
      const declaration=parent?.isVariableDeclarator()?parent.parentPath:fn;
      const exposed=!!fn && !fn.getFunctionParent() && (declaration.parentPath.isExportDeclaration() ||
        (parent.node.right===fn.node && commonExport(parent.node,parent.scope)) ||
        (id?.type==='Identifier' && publicBindings.has(parent.scope.getBinding(id.name))));
      invoke(origin,field,base+p.node.start,exposed);
    }
    // Anchor only simple, statically bound calls to a named enclosing function
    // or assigned binding. Reordered calls are cancelled before comparing edges.
    function invocation(p,fromImport=false){
      const n=p.node,callee=n.callee;
      if(isTemplate || !n.arguments.length || n.arguments.length>8 || n.end-n.start>360 || callee.type!=='Identifier')return;
      const b=p.scope.getBinding(callee.name);
      if(!b?.constant || !b.scope.path.isProgram() || b.path.node.importKind==='type'||b.path.parent?.importKind==='type')return;
      const imported=b.kind==='module';
      if(imported!==fromImport)return;
      if(!imported && !b.path.isFunctionDeclaration() && !(b.path.isVariableDeclarator() && ['ArrowFunctionExpression','FunctionExpression'].includes(b.path.node.init?.type)))return;
      const fn=p.getFunctionParent();
      const owner=fn?.node.id??(fn?.parent.type==='VariableDeclarator'?fn.parent.id:p.parent.type==='VariableDeclarator'?p.parent.id:null);
      if(!owner || owner.type!=='Identifier' || fn?.getFunctionParent())return;
      const args=n.arguments.map(a=>body.slice(a.start,a.end));
      const key=createHash('sha256').update(JSON.stringify([owner.name,p.parent.type,args])).digest('hex');
      if(invocations.length>=256){result.edgesComplete=false;cut('call-limit');return;}
      invocations.push({key,local:callee.name,imported,evidence:at(callee)});
    }
    function remember(path) {
      const n=path.node;
      if(!n.name || scope?.has(n.name)) return;
      const b=path.scope.getBinding(n.name);
      if(b) return;
      add(isTemplate?templates:refs,n.name,n);
    }
    function recordMember(path) {
      const n=path.node,receiver=n.object?.name,key=property(n);
      if(!valid(key)) return;
      if(n.object?.type==='ThisExpression' && /\.vue$/i.test(file)) add(isTemplate?templates:refs,key,n.property);
      if(!receiver||scope?.has(receiver)) return;
      const b=path.scope.getBinding(receiver);
      if(!b||b.path.isImportNamespaceSpecifier()) add(members,`${receiver}.${key}`,n.property);
    }
    const condition=isTemplate?undefined:conditionVisitor(result.conditions,setup?'setup':'script',at);
    traverse(ast,{
      enter(p){visit();condition?.(p);},
      Program(p){
        if(isTemplate)return;
        result.edgesComplete=true;
        for(const [name,b] of Object.entries(p.scope.bindings)) {
          const n=b.path.node;
          if(n.importKind==='type'||b.path.parent?.importKind==='type') continue;
          add(defs,name,b.identifier);
          const surface=stateSurface(n);
          if(surface&&permit())owners.push({name,surface,evidence:at(b.identifier)});
          if(n.type.startsWith('Import')) {
            const imported=n.type==='ImportNamespaceSpecifier'?'*':n.type==='ImportDefaultSpecifier'?'default':nameOf(n.imported);
            if(permit()) imports.push({name:imported,local:name,spec:b.path.parent.source.value,evidence:at(n)});
            else result.edgesComplete=false;
            for(const ref of b.referencePaths)if(ref.parent.callee===ref.node && ['CallExpression','OptionalCallExpression'].includes(ref.parent.type))invocation(ref.parentPath,true);
            const module=b.constant && localModule?.(b.path.parent.source.value);
            if(module){
              const info={module,name:imported};
              importedBindings.set(b,info);
              if(setup)setupImports.set(name,info);
            }
          } else if(role.test(name)&&stem(name)) {
            const methods=implementation(n);
            if(methods && permit()) managers.push({name,evidence:at(b.identifier),methods});
          }
        }
        if(localModule)for(const stmt of p.node.body){
          if(stmt.type==='ExpressionStatement' && commonExport(stmt.expression,p.scope) && stmt.expression.right.type==='Identifier')publicBindings.add(p.scope.getBinding(stmt.expression.right.name));
          if(stmt.type==='ExportDefaultDeclaration' && stmt.declaration.type==='Identifier')publicBindings.add(p.scope.getBinding(stmt.declaration.name));
          if(stmt.type==='ExportNamedDeclaration' && !stmt.source && stmt.exportKind!=='type')for(const item of stmt.specifiers){
            if(item.exportKind!=='type' && item.local)publicBindings.add(p.scope.getBinding(item.local.name));
          }
        }
        publicBindings.delete(undefined);
      },
      VariableDeclarator(p){if(localModule && setup && p.scope.path.isProgram())bindLoad(p);},
      ExportDefaultDeclaration(p){ add(exports,'default',p.node); },
      ExportNamedDeclaration(p){
        const n=p.node,d=n.declaration;
        if(n.exportKind==='type') return;
        if(d?.id)add(exports,d.id.name,d.id);
        for(const decl of d?.declarations??[]) for(const ident of identifiers(decl.id))add(exports,ident.name,ident);
        for(const s of n.specifiers) {
          if(s.exportKind==='type')continue;
          add(exports,nameOf(s.exported),s);
          if(n.source&&s.local&&permit())imports.push({name:nameOf(s.local),local:nameOf(s.exported),spec:n.source.value,evidence:at(s)});
        }
      },
      'AssignmentExpression|CallExpression|OptionalCallExpression'(p){
        if(p.node.type!=='AssignmentExpression'){
          invocation(p);
          const call=endpoint(p);if(call && permit())calls.push({...call,evidence:at(p.node)});
          if(!call && localModule)localInvocation(p);
        }
        const move=transfer(p,templateEvent,visit);
        if(move && permit())transfers.push({...move,template:isTemplate,from:at(move.from),to:at(move.to)});
      },
      'ClassMethod|ObjectMethod':{exit(p){
        if(isTemplate || p.node.kind!=='method'||p.node.computed||p.node.key.type!=='Identifier'||p.getFunctionParent())return;
        const parent=p.parentPath.parentPath;
        const owner=parent.isClassDeclaration() ? parent.node.id : parent.isVariableDeclarator()?parent.node.id:null;
        if(owner?.type!=='Identifier')return;
        const key=functionShape(p,stopped),name=p.node.key.name;
        if(key && permit())functions.push({...key,name,identity:`${owner.name}.${name}`,evidence:at(p.node.key)});
      }},
      'FunctionDeclaration|FunctionExpression|ArrowFunctionExpression':{exit(p){
        if(isTemplate || p.getFunctionParent())return;
        const id=p.isFunctionDeclaration()?p.node.id:p.parent.type==='VariableDeclarator'?p.parent.id:null;
        if(id?.type!=='Identifier')return;
        const key=functionShape(p,stopped);
        if(key && permit())functions.push({...key,name:id.name,evidence:at(id)});
      }},
      ReferencedIdentifier:remember,
      'MemberExpression|OptionalMemberExpression':recordMember,
    });
    return ast;
  }
  function expression(node,scope,event=false) {
    if(!node?.content || node.isStatic) return;
    const prefix=event?'($event)=>{':'(';
    const body=prefix+node.content+(event?'}':')'),base=node.loc.start.offset-prefix.length;
    try {
      const key=body.length<=512?createHash('sha256').update(body,'utf16le').digest('base64'):undefined;
      let plan=plans.get(key);
      if(!plan){
        const ast=parse(body,plain);
        plan=simplePlan(ast,event);
        if(!plan){inspect(body,base,scope,false,ast,event);return;}
        if(key){plans.set(key,plan);if(plans.size>256)plans.delete(plans.keys().next().value);}
      }else if(stats)stats.expressionReuses=(stats.expressionReuses??0)+1;
      // Charge the full logical node count on a cache hit too. Resolve aliases,
      // scope and masked evidence against this occurrence, never the old one.
      for(let i=0;i<plan.count;i++)visit();
      for(const [kind,name,start,field] of plan.ops){
        if(kind!=='this'&&scope.has(name))continue;
        if(kind==='invoke'){invoke(setupImports.get(name),field,base+start);continue;}
        const map=kind==='member'?members:templates;
        const symbol=field?`${name}.${field}`:name;
        if(valid(symbol)&&!map.has(symbol)&&permit())map.set(symbol,evidence(Math.max(0,base+start)));
      }
    }catch(error){if(error.message==='syntax-budget')throw error;cut('template-expression');}
  }
  function aliases(node,scope){
    if (!node?.content) return;
    try {
      // Defaults and computed keys may read outer bindings in a destructuring pattern.
      const ast=inspect(`(${node.content})=>0`,node.loc.start.offset-1,scope,false);
      for(const p of ast.program.body[0].expression.params)for(const i of identifiers(p))scope.add(i.name);
    } catch(error) {if(error.message==='syntax-budget')throw error;cut('template-scope');}
  }
  function walk(n,outer) {
    visit();
    if (n.type===5) { expression(n.content,outer);return; }
    if(n.type!==1)return;
    const scope=new Set(outer);
    for(const prop of n.props) {
      if(prop.type!==7 || prop.name!=='for') continue;
      const split=prop.forParseResult;
      if(!split){cut('template-scope');continue;}
      expression(split.source,outer);
      for(const arg of [split.value,split.key,split.index]) aliases(arg,scope);
    }
    if(n.tagType===1 && valid(n.tag)) {
      const names=[...componentNames(n.tag)];
      const bound=names.find(name=>defs.has(name));
      if(!names.some(name=>scope.has(name)) && permit()) {
        const at=evidence(n.loc.start.offset+1);
        for(const name of bound?[bound]:names) if(!components.has(name)) components.set(name,at);
      }
    }
    // v-if precedes v-for. Slot parameters bind only inside the slot body.
    let children=scope;
    for(const prop of n.props) {
      if(prop.type!==7)continue;
      expression(prop.arg,scope);
      if(prop.name==='slot') {
        children=new Set(scope);
        aliases(prop.exp,children);
      } else if(prop.name!=='for') expression(prop.exp,['if','else-if'].includes(prop.name)?outer:scope,prop.name==='on');
    }
    for(const child of n.children)walk(child,children);
  }
  try {
    if(edgeOnly){
      // In large SFCs a full scope crawl can exhaust a tool receipt before it
      // reaches the first edit. Restrict this projection to leading script setup
      // imports and simple return wrappers. Never use this partial tree for
      // removal or reuse claims.
      const open=/^\s*<script\s+(?=[^>]*\bsetup\b)(?:setup|lang=["'](?:ts|js)["']|\s)+>/i.exec(source);
      if(!open)return result;
      const base=open[0].length,end=source.indexOf('</script>',base);
      if(end<base || end-base>96*1024)return result;
      const body=source.slice(base,end),tree=parse(body,plain);
      // Only the top-level declarations are needed. Avoid a second scope crawl
      // on large pages. Functions with local statements or complex bindings do
      // not qualify for this fast path. Cite current locations without snippets.
      const at=n=>({file,line:n.loc.start.line+open[0].split(/\r\n?|\n/).length-1,text:''});
      const declared=new Set();
      for(const n of tree.program.body){
        if(n.type!=='ImportDeclaration'||n.importKind==='type')continue;
        for(const s of n.specifiers){
          if(s.importKind==='type')continue;
          if(imports.length>=256){cut('call-limit');return result;}
          const name=s.type==='ImportDefaultSpecifier'?'default':s.type==='ImportNamespaceSpecifier'?'*':nameOf(s.imported);
          declared.add(s.local.name);
          imports.push({name,local:s.local.name,spec:n.source.value,evidence:at(s)});
        }
      }
      for(const fn of tree.program.body){
        if(fn.type!=='FunctionDeclaration'||fn.body.body.length!==1||fn.end-fn.start>512)continue;
        const ret=fn.body.body[0],call=ret.argument;
        if(ret.type!=='ReturnStatement'||call?.type!=='CallExpression'||call.callee.type!=='Identifier'||!call.arguments.length)continue;
        const local=call.callee.name;
        if(!declared.has(local)||fn.params.some(p=>!['Identifier','AssignmentPattern'].includes(p.type)||(p.left??p).type!=='Identifier'||(p.left??p).name===local))continue;
        if(invocations.length>=128){cut('call-limit');return result;}
        const args=call.arguments.map(a=>body.slice(a.start,a.end));
        const key=createHash('sha256').update(JSON.stringify([fn.id.name,ret.type,args])).digest('hex');
        invocations.push({key,local,imported:true,evidence:at(call.callee)});
      }
      result.edgesComplete=true;
    }else if(!/\.vue$/i.test(file)) inspect(source,0);
    else {
      const tree=template(source,{parseMode:'sfc',onError(){cut('sfc-syntax');}});
      for(const block of tree.children) {
        if(block.tag==='script') {
          if(block.props.some(p=>p.name==='src'))cut('external-script');
          for(const part of block.children)if(part.type===2) inspect(part.loc.source,part.loc.start.offset,null,block.props.some(p=>p.name==='lang'&&/x$/.test(p.value?.content)),undefined,false,block.props.some(p=>p.name==='setup'));
        }
      }
      // A removal comparison reads only the old script declarations and exports.
      // All actual references come from the new version, never the old template.
      if(!priorOnly)for(const block of tree.children) if(block.tag==='template') walk(block,new Set());
    }
  } catch(error) {cut(error.message==='syntax-budget'?'syntax-budget':'syntax');}
  return result;
}
