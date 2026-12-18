import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
const limit = { ms: 1500, entries: 5000, files: 400, depth: 10, file: 192 * 1024,
  bytes: 6 * 1024 * 1024, facts: 512, results: 40 };
const extension = /\.(?:[cm]?[jt]sx?|vue)$/i;
const ignored = /^(?:\.|node_modules$|vendor$|dist$|build$|out$|target$|coverage$|generated$|__snapshots__$|appdata$|windows$|program files|system volume information$)/i;
const sensitive = /(?:secret|credential|password|passwd|private[-_.]?key|api[-_.]?key|access[-_.]?token|auth[-_.]?token|keystore|vault|(?:^|[._-])(?:env|keys?|tokens?|certs?|config|pem)(?:[._-]|$))/i;
const allowed = name => !ignored.test(name) && !sensitive.test(name) && !/[\\/:\x00-\x1f]|[. ]$/.test(name);
const supported = name => extension.test(name) && !/\.(?:min|bundle|generated|d|test|spec)\.[^.]+$/i.test(name);
const unsafePath = s => typeof s !== 'string' || !s || s.includes('\0') || /^[\\/]{2}/.test(s);

// Token offsets are in the original document, including SFC tags. Only structural
// facts and bounded evidence survive parsing. No resolver or project code runs.
import { facts } from './source-facts.mjs';
const role = /(?:manager|service|controller|provider|store|registry|coordinator|client|gateway|repository|handler|adapter|facade|api)(?:v?\d+)?$/i;
const wrapper = /(?:^|[/._-])(?:api|services?|clients?|http|requests?|network|gateways?|repositories)(?:$|[/._-])|(?:Api|Service|Client|Gateway|Repository)\./i;
const subject = name => name.replace(/^(?:create|make|use|get)(?=[A-Z])/, '').replace(role, '')
  .replace(/^(?:[Oo]ld|[Ll]egacy|[Nn]ew|[Nn]ext|[Mm]odern)(?=[A-Z])/, '').replace(/(?:Old|Legacy|New|Next|V\d+)$/, '');
const stem = name => subject(name).toLowerCase();
const templateUse = (doc,name) => doc.templates.get(name) ?? doc.components.get(name);
const legacy = name => /^(?:[Oo]ld|[Ll]egacy|[Dd]eprecated)[A-Z_-]|(?:Old|Legacy|V1)(?:$|[A-Z])/.test(name);

// Only explicit relative module identities. Do not resolve aliases, guess index
// files or equate two different extensions without a project resolver.
const segments=name=>name.replace(/([a-z0-9])([A-Z])/g,'$1 $2').toLowerCase().split(/[.\s/_-]+/);
const uiFile=file=>/\.(vue|[jt]sx)$/i.test(file) || segments(file).some(t=>/^(ui|views?|components?|screens?|pages?|widgets?|panels?)$/.test(t));
const boundaryFile=file=>segments(file).some(t=>/^(services?|facades?|gateways?|repositories|repository|adapters?|usecases?|actions?|wrappers?|controllers?|api)$/.test(t));
// Isolation is a reason to withhold a consolidation suggestion. Actual imports
// still matter when a declaration disappears, even across a test boundary.
function responsibility(file){
  const parts=file.split('/');
  if(parts.some(s=>/^(?:__)?(?:tests?|specs?|fixtures?|mocks?|stubs?|testdata|test-doubles)(?:__)?(?:\.|$)/i.test(s)))return null;
  const i=parts.findIndex(s=>/^(?:tenants?|workspaces?|sandboxes)$/i.test(s));
  return i<0?'':parts.slice(0,i+2).join('/');
}
export function comparable(from,to){
  const owner=responsibility(from);
  return owner!==null && owner===responsibility(to);
}
function lowerModule(file,spec){
  if(!/^\.\.?\//.test(spec) || spec.length>512 || /[\\?#\0]/.test(spec))return;
  const id=path.posix.join(path.posix.dirname(file),spec);
  if(id.startsWith('../') || !id.split('/').every(allowed))return;
  const tokens=segments(id);
  if(tokens.some(t=>/^(helpers?|utils?|formatters?|tests?|mocks?)$/.test(t)))return;
  if(tokens.some(t=>/^(db|database|sql|storage|dao|dal|persistence|repositories|repository|repo|drivers?|infra|infrastructure|filesystem|disk|ipc|transport|lowlevel)$/.test(t)) || /(?:^|\/)low[-_.]?level[./_-]/i.test(id))return id;
}

function parse(file, source, cut, stopped, cache, stats, priorOnly=false,edgeOnly=false) {
  const lines = source.split(/\r\n?|\n/);
  const starts = [0];
  for (const m of source.matchAll(/\r\n?|\n/g)) starts.push(m.index + m[0].length);
  const hidden = new Map();
  function evidence(offset) {
    let lo = 0, hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid;
    }
    const line = lines[lo];
    const start = Math.max(0, offset - starts[lo] - 35);
    if (!hidden.has(lo)) hidden.set(lo, /password|secret|token["']?\s*[:=]|authorization|api[_-]?key|bearer\s|private key|:\/\/[^/\s]+@/i.test(line));
    const text = hidden.get(lo) ? '[敏感行已隐藏]' : line.slice(start, start + 144).trim().replace(/\?[^'"`\s]*/g, '?…');
    return { file, line: lo + 1, text };
  }
  let count=0, complete=true;
  function problem(reason) {complete=false;cut(reason);}
  function permit() {
    if(++count<=limit.facts)return true;
    problem('facts');return false;
  }
  const localModule=uiFile(file)||boundaryFile(file)?spec=>lowerModule(file,spec):undefined;
  const doc=facts({file,source,evidence,permit,stopped,cut:problem,role,stem,cache,stats,priorOnly,localModule,edgeOnly});
  return {...doc,complete:complete&&!edgeOnly};
}

// Initialize Babel's lazy TS traversal and the SFC parser once per module.
// Check binding and template semantics before accepting any workspace evidence.
function verifySyntaxProvider() {
  const doc=parse('syntax.vue',`<script setup lang="ts">
    import {format as local} from './module';
    const title: string = ['a'].map(item => local(item)).join('');
  </script><template><span v-if="title" :title="title.trim()">{{ title }}</span></template>`,
    reason=>{throw new Error(`Syntax provider initialization failed: ${reason}`);},()=>false);
  if(!doc.complete || doc.imports[0]?.local!=='local' || !doc.defs.has('title') || doc.refs.has('item') || !doc.templates.has('title'))
    throw new Error('Syntax provider failed binding and template validation');
}
verifySyntaxProvider();

function resolves(from, spec, target, candidates=false) {
  if (!/^(?:\.\.?\/|[@~]\/)/.test(spec)) return false;
  const alias=/^[~@]/.test(spec);
  const root=name=>name.slice(0,name.lastIndexOf('/src/')+1);
  const nested=alias && root(from);
  if(nested && (!candidates || root(target)!==nested || spec.split('/').some(part=>part==='..'||part==='.')))return false;
  const dest = alias ? `${nested || ''}src/${spec.slice(2)}` : path.posix.join(path.posix.dirname(from), spec);
  const bare = target.replace(extension, '');
  return dest === target || dest === bare || dest + '/index' === bare || /\.[cm]?js$/.test(dest) && dest.replace(extension, '') === bare;
}

// Compare semantic name segments, regardless of which modifiers a project uses.
const words = name => name.replace(/([a-z0-9])([A-Z])/g,'$1 $2')
  .replace(/([A-Z]+)([A-Z][a-z])/g,'$1 $2').split(/[\s_$-]+/).filter(Boolean);
function sharesSubject(left,right) {
  const tokens = name => words(name.replace(role,'')).map(word => word.toLowerCase());
  const a=tokens(left),b=tokens(right);
  return a.length>0 && b.length>0 && a.at(-1)===b.at(-1) &&
    a.filter(x=>b.includes(x)).length>=Math.min(a.length,b.length)/2;
}

// Consume one prior occurrence at a time. A newly repeated edge still matters.
function newTransfers(current,previous){
  const old=new Map();
  for(const move of previous?.transfers??[])old.set(move.key,(old.get(move.key)??0)+1);
  return current.transfers.filter(move=>{
    const count=old.get(move.key)??0;
    if(count)old.set(move.key,count-1);
    return !count;
  });
}
function changedFunctions(current,previous){
  const prior=new Set(previous?.functions.map(fn=>`${fn.identity??fn.name}:${fn.key}`));
  const changed=new Map();
  for(const fn of current.functions)if(!prior.has(`${fn.identity??fn.name}:${fn.key}`))changed.set(fn.key,fn);
  return changed;
}
// Never interpolate module paths, raw literals or unrestricted source into a hint.
const visibleName=s=>typeof s==='string' && /^[A-Za-z_$][\w$]{0,35}$/.test(s) && !privateTerm(s);
const localSpec=s=>typeof s==='string' && /^(?:\.\.?|@|~)\/[\w./-]{1,240}$/.test(s) && !privateTerm(s);
function replacementEdges(doc,prior,emit){
  if(!prior?.edgesComplete || !doc.edgesComplete || !comparable(doc.file,doc.file))return;
  const bindings=d=>new Map(d.imports.map(i=>[i.local,i]));
  const before=bindings(prior),after=bindings(doc);
  const edges=(d,table)=>{
    const map=new Map();
    for(const call of d.invocations){
      const imp=call.imported?table.get(call.local):null;
      if(call.imported && (!localSpec(imp?.spec)||!visibleName(imp.name)))continue;
      const id=imp?JSON.stringify([imp.spec,imp.name]):call.local;
      if(!map.has(call.key))map.set(call.key,new Map());
      map.get(call.key).set(id,{call,imp});
    }
    return map;
  };
  const old=edges(prior,before),next=edges(doc,after),reported=new Set();
  for(const [key,group] of next){
    const priorGroup=old.get(key);
    if(!priorGroup)continue;
    const removed=[...priorGroup].filter(([id])=>!group.has(id));
    const added=[...group].filter(([id])=>!priorGroup.has(id));
    if(removed.length!==1 || added.length!==1)continue;
    const a=removed[0][1],b=added[0][1];
    if(!a.imp && !b.imp)continue;
    if(a.call.local===b.call.local && a.imp && b.imp)reported.add(b.call.local);
    emit(a.imp,b.imp,a.call.local,b.call.local,b.call.evidence,true,a.call.evidence.line);
  }
  for(const [name,imp] of after){
    const prev=before.get(name);
    if(!prev || reported.has(name) || !localSpec(prev.spec)||!localSpec(imp.spec))continue;
    if(prev.name===imp.name && prev.spec===imp.spec)continue;
    if(![prev.name,imp.name].every(x=>x==='*'||visibleName(x)))continue;
    emit(prev,imp,name,name,imp.evidence,false);
  }
}
function compare(current, previous, files, cut, stopped) {
  const findings = [], seen = new Set();
  function add(kind, confidence, summary, ...locations) {
    const evidence = locations.filter(Boolean);
    const key = JSON.stringify([kind, summary, evidence.map(e => [e.file, e.line])]);
    if (seen.has(key)) return;
    if (findings.length >= limit.results) { cut('results'); return; }
    seen.add(key);
    findings.push({ kind, confidence, summary, evidence: evidence.map(e => ({ ...e })) });
  }
  const changed=changedFunctions(current,previous);
  const removed = new Map();
  if (current.complete && previous) {
    for (const [name, where] of previous.defs) {
      if (current.defs.has(name)) continue;
      const template = templateUse(current,name);
      const ref = current.refs.get(name);
      if (template || ref) add('dangling', template ? 'high' : 'medium', `已删除的 ${name} 仍被${template ? '模板' : '脚本'}引用`, where, template ?? ref);
    }
    for (const [name, where] of previous.exports) if (!current.exports.has(name)) removed.set(name, where);
  }
  const routes = new Map();
  if (!wrapper.test(current.file)) for (const call of current.calls) if (call.direct) routes.set(`${call.method} ${call.route}`, call);
  const priorRoles = new Set(previous?.managers.map(item=>item.name));
  const candidates = [...current.managers];
  for (const [name, evidence] of current.exports) {
    if (name !== 'default' && !role.test(name)) candidates.push({ name, evidence, methods: new Set() });
  }
  const peers=[current,...files];
  const isUI=uiFile(current.file);
  function hint(kind,detail,...locations){
    const start=findings.length;
    add(kind,'medium',detail,...locations);
    if(findings.length>start)findings[start].detail=detail.slice(0,180);
  }
  if(!stopped())replacementEdges(current,previous,(a,b,left,right,where,sameArgs,oldLine)=>{
    if(stopped())return;
    if(!visibleName(left)||!visibleName(right))return;
    const oldName=a?.name && a.name!=='default'&&a.name!=='*'?a.name:left;
    const newName=b?.name && b.name!=='default'&&b.name!=='*'?b.name:right;
    const changedImport=a&&b&&a.spec!==b.spec;
    const names=oldName===newName?oldName:`${oldName} → ${newName}`;
    const reason=sameArgs?'同一作用域实参文本不变，调用目标变化':'相同本地绑定的导入目标变化';
    const sites=b && where!==b.evidence?[where,b.evidence]:[where];
    hint('replacement',`${reason} ${names}${changedImport?'，模块来源已变':''}。本文件原第${oldLine??a.evidence.line}行，核对复用入口和回退差异`,...sites);
    if(!a || !localSpec(a.spec))return;
    if(isUI && b && boundaryFile(a.spec) && lowerModule(current.file,b.spec))
      hint('bypass',`界面从封装路径 ${oldName} 切到下层路径 ${newName}，核查原校验与错误处理`,...sites);
    // A still-imported symbol is evidence of migration work, not permission to delete.
    if(a.name==='*'||!/^\.\.?\//.test(a.spec))return;
    const candidates=peers.filter(p=>p!==current && p.complete && comparable(current.file,p.file) && resolves(current.file,a.spec,p.file)&&p.exports.has(a.name));
    if(candidates.length!==1)return;
    const owner=candidates[0];
    for(const p of peers){
      if(stopped())return;
      if(p===owner||!p.complete||!comparable(current.file,p.file))continue;
      const use=p.imports.find(i=>i.name===a.name && /^\.\.?\//.test(i.spec) && resolves(p.file,i.spec,owner.file));
      if(use){hint('retirement',`替换后原导出 ${oldName} 仍有导入，核对迁移边界或保留理由`,where,owner.exports.get(a.name),use.evidence);break;}
    }
  });
  const local=new Map();
  if(current.complete)for(const call of current.localCalls){
    if((isUI || call.exposed) && !local.has(call.key))local.set(call.key,call.evidence);
  }
  for (const other of peers) {
    if (stopped()) break;
    if (other !== current && removed.size) for (const imp of other.imports) {
      if (!resolves(other.file, imp.spec, current.file, true)) continue;
      const provisional=/^[@~]\//.test(imp.spec) && other.file.includes('/src/');
      const names = imp.name === '*' ? [...removed.keys()].filter(n => other.members.has(`${imp.local}.${n}`)) : [imp.name];
      for (const name of names) {
        if (!removed.has(name)) continue;
        const use = imp.name === '*' ? other.members.get(`${imp.local}.${name}`) : templateUse(other,imp.local) ?? other.refs.get(imp.local);
        if(provisional) add('aliasCandidate','medium',`请核对别名映射及已移除的导出 ${name}`,removed.get(name),imp.evidence,use);
        else add('dangling', imp.name === '*' ? 'medium' : 'high', `已移除的导出 ${name} 仍被导入`, removed.get(name), imp.evidence, use);
      }
    }
    if(!comparable(current.file,other.file))continue;
    if (other !== current && routes.size && wrapper.test(other.file)) for (const api of other.calls) {
      const direct = routes.get(`${api.method} ${api.route}`);
      if (direct) add('bypass', 'high', `直接请求与已有 ${api.method} 接口封装匹配，请核对是否绕过封装`, direct.evidence, api.evidence);
    }
    if(local.size && other.complete && other.localCalls.length && uiFile(other.file)!==isUI){
      for(const call of other.localCalls){
        if(isUI && !call.exposed)continue;
        const at=local.get(call.key);
        if(at)add('bypass','medium','界面和导出封装调用同一本地底层入口，请核对层级边界和隔离要求',isUI?at:call.evidence,isUI?call.evidence:at);
      }
    }
    for(const [i,a] of current.owners.entries())for(const [j,b] of other.owners.entries()){
      if((current===other&&i>=j)||a.surface!==b.surface||(role.test(a.name)&&role.test(b.name)))continue;
      add('duplicate','medium','多个操作分别维护同形集合，核对是否为同一状态及是否须隔离',a.evidence,b.evidence);
    }
    for (const a of candidates) {
      if (stopped()) break;
      for (const b of other.managers) {
        if (a === b || !role.test(a.name) || other === current && a.evidence.line > b.evidence.line) continue;
        const same = stem(a.name) === stem(b.name);
        const overlap = [...a.methods].filter(n => b.methods.has(n));
        const related = overlap.length && sharesSubject(a.name,b.name);
        if (!same && !related && (overlap.length < 3 || overlap.length * 4 < Math.max(a.methods.size, b.methods.size) * 3)) continue;
        if (legacy(a.name) !== legacy(b.name)) {
          add('retirement', 'medium', `${a.name} 与 ${b.name} 新旧管理入口并存`, a.evidence, b.evidence);
        } else {
          const prefix = previous && !priorRoles.has(a.name) ? '新增的' : '';
          add('duplicate', a.name === b.name || same && overlap.length >= 2 ? 'high' : 'medium',
            `${prefix}${a.name} 与 ${b.name} 可能承担相同职责${overlap.length ? `，共有方法 ${overlap.slice(0, 3).join('、')}` : ''}`, a.evidence, b.evidence);
        }
      }
      if (role.test(a.name) || !stem(a.name)) continue;
      for (const [name, where] of other.exports) {
        if (other === current && !legacy(a.name)) continue;
        if (name !== a.name && legacy(name) !== legacy(a.name) && stem(name) === stem(a.name)) {
          add('retirement', 'medium', `${a.name} 与 ${name} 新旧导出入口并存`, a.evidence, where);
        }
      }
    }
  }
  for(const move of newTransfers(current,previous)){
    if(stopped())break;
    add('coordination','medium','跨对象状态转写，核对独立生命周期与共享状态的可行性',move.from,move.to);
  }
  const lookups=[...changed.values()].filter(f=>f.lookup && visibleName(f.name) && [...f.lookup.fields].every(visibleName));
  if(changed.size)for(const peer of peers){
    if(stopped())break;
    if(!comparable(current.file,peer.file))continue;
    for(const fn of peer.functions){
      const copy=changed.get(fn.key);
      if(copy && copy!==fn)add('redundancy','medium','函数实现相似，核对业务边界与复用条件',copy.evidence,fn.evidence);
      if(!fn.lookup || !lookups.length || !visibleName(fn.name) || !current.complete || !peer.complete)continue;
      for(const fresh of lookups){
        if(stopped())return findings;
        if(fresh.key===fn.key || fresh.lookup.arity!==fn.lookup.arity ||
          (peer===current && changed.has(fn.key) && fresh.evidence.line>fn.evidence.line))continue;
        if(fresh.lookup.firstInput && fn.lookup.firstInput && fresh.lookup.firstInput!==fn.lookup.firstInput)continue;
        const fields=fresh.lookup.fields,other=fn.lookup.fields;
        const shared=[...fields].filter(x=>other.has(x));
        if(shared.length<2 || shared.length*3 < (fields.size+other.size-shared.length)*2)continue;
        const a=fresh.lookup,b=fn.lookup;
        if(a.declared && b.declared && a.declared!==b.declared)continue;
        const tokens=new Set(words(fresh.name).map(w=>w.toLowerCase()));
        const common=words(fn.name).find(w=>w.length>=3 && tokens.has(w.toLowerCase()));
        const signature=[common?`同词${common}`:'',`均${a.arity}参`,a.defaults&&a.defaults===b.defaults?`第${a.defaults}参有默认值`:'',a.declared&&a.declared===b.declared?`均声明返回${a.declared}`:''].filter(Boolean).join('，');
        const diff=a.branch&&b.branch&&a.branch!==b.branch?`。静态分支依次为${a.branch}、${b.branch}`:'';
        let consumer;
        if(peer.exports.has(fn.name))for(const p of peers){
          if(stopped())break;
          if(!p.complete || !comparable(current.file,p.file))continue;
          const imp=p.imports.find(i=>i.name===fn.name && /^\.\.?\//.test(i.spec) && resolves(p.file,i.spec,peer.file));
          if(imp)consumer=p.invocations.find(c=>c.imported&&c.local===imp.local)?.evidence;
          if(consumer)break;
        }
        const scope=consumer?'，末项为后者调用点':'';
        hint('duplicate',`${fresh.name} 与 ${fn.name} ${signature}，均含查找或遍历及相等比较，共用字段 ${shared.slice(0,2).join('、')}${scope}${diff}。核对复用解析与未命中策略`,fresh.evidence,fn.evidence,consumer);
      }
    }
  }
  return findings;
}

function budget(signal, maxMs) {
  const duration = Number.isFinite(maxMs) ? Math.min(limit.ms, Math.max(0, maxMs)) : limit.ms;
  const start = performance.now();
  const stats = { scanned: 0, changed: 0, reused: 0, truncated: false, entries: 0, bytes: 0, reasons: [] };
  const cut = reason => {
    stats.truncated = true;
    if (!stats.reasons.includes(reason)) stats.reasons.push(reason);
    stats.reason = stats.reasons[0];
  };
  const stopped = (reserve = 0) => {
    if (signal?.aborted) { cut('cancelled'); stats.cancelled = true; stats.reason = 'cancelled'; return true; }
    if (performance.now() - start >= duration * (1 - reserve)) { cut('timeout'); return true; }
    return false;
  };
  const finish = (reason, findings = []) => {
    if (reason) cut(reason);
    stats.elapsedMs = Math.ceil(performance.now() - start);
    return { findings, stats };
  };
  return { stats, cut, stopped, finish };
}

/** Normalize a permitted relative source path without consulting the filesystem. */
export function observedPath(name) {
  if (unsafePath(name) || name.length > 4096) return;
  const key = name.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = key.split('/');
  if (parts.length <= limit.depth + 1 && parts.every(p => p && allowed(p)) && supported(key)) return key;
}
const validSource = value => typeof value === 'string' && value.length <= limit.file &&
  Buffer.byteLength(value) <= limit.file && !value.includes('\0');

// Apply source exclusions to individual route segments and identifier words as well.
const privateTerm = value => sensitive.test(value) || sensitive.test(words(value.replaceAll('/', '.')).join('.')) ||
  /authorization|bearer/i.test(value);

/** Private names and source text never leave the cache for passive matching. */
export function existingSymbols(file,body,signal,cache){
  if(!observedPath(file)||!validSource(body)||!comparable(file,file))return [];
  const {cut,stopped}=budget(signal,50);
  const doc=indexed(file,body,cut,stopped,cache);
  if(!doc.complete||stopped())return [];
  return doc.functions.filter(f=>!f.identity&&f.name.length>=6&&!privateTerm(f.name)&&doc.exports.has(f.name))
    .slice(0,3).map(f=>({kind:'usage',key:f.name}));
}

/** At most three literal search terms from a complete, bounded pair of snapshots. */
export function discoveryKeys(file, before, after, signal, cache, onLimit) {
  const name = observedPath(file);
  before ??= '';
  if (!name || before === after) return [];
  if (!validSource(before) || !validSource(after)) {onLimit?.(['file-size']);return [];}
  const { cut, stopped, stats } = budget(signal, 50);
  const limited=()=>{onLimit?.([...stats.reasons]);return [];};
  if (stopped()) return limited();
  const prior = indexed(name, before, cut, stopped, cache);
  if (!prior.complete || stopped()) return limited();
  const next = indexed(name, after, cut, stopped, cache);
  if (!next.complete || stopped()) return limited();

  const keys = [];
  function add(kind, key) {
    if (keys.length === 3 || !key || key.length > 128 || privateTerm(key)) return;
    if (!keys.some(item => item.kind === kind && item.key === key)) keys.push({ kind, key });
  }
  for (const key of prior.exports.keys()) {
    if (key !== 'default' && !next.exports.has(key) && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(key)) add('removed', key);
  }
  for (const item of next.managers) {
    if (!prior.managers.some(old => old.name === item.name) && !privateTerm(item.name)) {
      add('role', words(subject(item.name)).at(-1));
    }
  }
  if (!wrapper.test(name)) for (const call of next.calls) {
    if (!call.direct || prior.calls.some(old => old.direct && old.method === call.method && old.route === call.route)) continue;
    // Normalized placeholders (:id) are not literal paths to search for.
    const route = call.route.replace(/^https?:\/\/[\w.-]+(?::\d+)?\//, '/');
    if (/^\/[\p{L}\p{N}_-][\p{L}\p{N}_./-]*$/u.test(route) && !route.includes('..')) add('route', route);
  }
  return stopped() ? limited() : keys;
}

function indexed(path,text,cut,stopped,cache,stats,priorOnly=false) {
  const token=cache && `${path}:${createHash('sha256').update(text,'utf16le').digest('hex')}`;
  const slot=priorOnly && /\.vue$/i.test(path)?`\0prior:${token}`:token;
  const saved=cache?.get(token)??cache?.get(slot);
  if(saved){if(stats&&!priorOnly)stats.reused++;return saved;}
  const doc=parse(path,text,cut,stopped,cache,stats,priorOnly);
  if(stats&&!priorOnly)stats.changed++;
  if(cache && doc.complete && !stopped()){
    cache.set(slot,doc);
    if(cache.size>48)cache.delete(cache.keys().next().value);
  }
  return doc;
}

/** Synchronous, memory-only check of an explicitly supplied set of relative paths. */
export function inspectObserved({ file, source, before, files = new Map(), signal, maxMs, cache, onConditions }) {
  const { stats, cut, stopped, finish } = budget(signal, maxMs);
  if (stopped()) return finish();
  const key = observedPath(file);
  if (!key || !(files instanceof Map)) return finish('excluded');
  if (!validSource(source)) return finish('file-size');
  // Keep bounded script projections in separate cache slots. A truncated view
  // is never a valid substitute for the full source in any other operation.
  if(maxMs<=100 && /\.vue$/i.test(key) && source.length>48000 && validSource(before) && before!==source){
    const projection=text=>{
      const token=cache && `\0edges:${key}:${createHash('sha256').update(text,'utf16le').digest('hex')}`;
      const hit=cache?.get(token);
      if(hit){stats.reused++;return hit;}
      const doc=parse(key,text,cut,stopped,cache,stats,true,true);
      if(cache && doc.edgesComplete && !signal?.aborted){
        cache.set(token,doc);
        if(cache.size>48)cache.delete(cache.keys().next().value);
      }
      return doc;
    };
    const old=projection(before);
    if(stopped())return finish();
    if(old.edgesComplete){
      const now=projection(source);
      if(stopped())return finish();
      if(now.edgesComplete){
        stats.scanned=1;stats.changed=1;stats.bytes=Buffer.byteLength(source);
        const hits=compare(now,old,[],cut,stopped).filter(f=>f.kind==='replacement'||f.kind==='bypass'&&f.detail);
        if(hits.length || stopped(0.5))return finish('script-projection',hits);
      }
    }
  }
  const index=(path,text,prior=false)=>indexed(path,text,cut,stopped,cache,stats,prior);
  const current = index(key,source);
  let previous=before===source?current:undefined;
  if (before !== undefined && before !== source) {
    // Only inline transfers need the old template in addition to its declarations.
    if (validSource(before)) previous = index(key,before,!current.transfers.some(move=>move.template));
    else cut('before-size');
  }
  if(onConditions && current.complete && (!previous || previous.complete) && !stopped()){
    onConditions(current.conditions,previous?.conditions);
  }
  const others = new Map();
  stats.scanned = 1;
  stats.bytes = Buffer.byteLength(source);
  // Reserve the end of the budget for comparing the files already parsed.
  for (const [name, value] of files) {
    if (stopped(0.15)) break;
    if (stats.entries >= limit.entries) { cut('entries'); break; }
    stats.entries++;
    const rel = observedPath(name);
    if (!rel || rel === key || others.has(rel)) continue;
    if (!validSource(value)) { cut('file-size'); continue; }
    if (stats.scanned >= limit.files) { cut('files'); break; }
    if (stats.bytes + Buffer.byteLength(value) > limit.bytes) { cut('bytes'); break; }
    others.set(rel,index(rel,value));
    stats.bytes += Buffer.byteLength(value);
    stats.scanned++;
  }
  return finish(null, compare(current, previous, others.values(), cut, stopped));
}
