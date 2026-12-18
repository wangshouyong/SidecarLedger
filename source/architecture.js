import { relative, sep, isAbsolute, resolve } from 'node:path';
import { inspectObserved, observedPath } from './core/architecture-index.mjs';
import { performance } from 'node:perf_hooks';
import { lstatSync } from 'node:fs';
import { canonicalPath, hash, workspaceRelative } from './workspace.js';
import { createPatchLayers } from './patch-review.js';

// Only check metadata for permitted paths explicitly reported by native tools.
export function receiptStamp(dir,file){
  if(!observedPath(file) || /^[\\/]{2}/.test(dir))return;
  try{
    const info=lstatSync(resolve(dir,file),{bigint:true,throwIfNoEntry:false});
    if(info?.isFile())return [info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join('/');
  }catch{}
}

const labels = { replacement:'调用或导入替换', coordination:'状态转写候选。比较统一状态来源与继续同步，核对独立生命周期和操作边界', redundancy:'重复实现候选。核对输入、失败语义和隔离要求，比较复用已有入口与独立维护', aliasCandidate:'旧导出可能仍被引用，请核对别名映射', duplicate:'职责重叠候选', retirement:'新旧入口并存', bypass:'直连与封装匹配', dangling:'移除后仍有引用' };
const shell = new Set(['pwsh','bash','shell']);
const testCommand = /^(?:node\s+--test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|check|typecheck)|(?:npx\s+)?(?:vitest|jest|tsc|vue-tsc|pytest)|cargo\s+test|go\s+test|mvn\s+test)(?:\s|$|:)/i;
export function foregroundCheck(exec){
  const a=exec.arguments;
  return shell.has(exec.name) && typeof a?.command==='string' && testCommand.test(a.command.trim()) &&
    !/[;&|`\r\n]/.test(a.command) && !a.run_in_background && !a.runInBackground;
}
const safePath = file => file.replace(/[^\p{L}\p{N}._/\-]/gu,'_').slice(-110);
const bounded = (map,key,value,max=24) => {
  map.delete(key); map.set(key,value);
  if(map.size>max) map.delete(map.keys().next().value);
};
const normalize = text => text.replace(/\r\n/g,'\n');

// Derived only from the current input's successful tool receipts. Never reopen a file
// behind the executor, promote workspace text to instructions, or veto an edit.
export function createObserver(dir,cache=new Map(),{idleRetry=false}={}) {
  const docs=new Map(), baseline=new Map(), pending=new Map(), modified=new Set();
  const failures=new Map(), seen=new Map(), patches=createPatchLayers();
  const dependencies=new WeakMap(), versions=new Map();
  let closed=false, edits=0, checks=0, incomplete=false;
  const stamp=file=>receiptStamp(dir,file);
  function changedPaths(){
    const paths=new Set(modified);
    for(const risk of report().warnings)for(const file of dependencies.get(risk))paths.add(file);
    return [...paths].filter(file=>versions.has(file) && versions.get(file)!==stamp(file));
  }
  const priority=['dangling','replacement','duplicate','bypass','retirement','coordination','redundancy','aliasCandidate'];
  const rank=w=>priority.indexOf(w.kind)<0?priority.length:priority.indexOf(w.kind);
  // One abort listener per signal, even when a batch times out on many files.
  // Keep the association after an idle retry: a later cancellation still owns
  // that snapshot until another complete receipt supersedes it.
  const cancellations=new Map();
  function release(file){
    for(const [signal,group] of cancellations){
      if(!group.files.delete(file))continue;
      if(!group.files.size){
        signal.removeEventListener('abort',group.cancel);
        cancellations.delete(signal);
      }
      break;
    }
  }
  function watch(file,signal){
    let group=cancellations.get(signal);
    if(!group){
      const files=new Set();
      const cancel=()=>{
        cancellations.delete(signal);
        for(const key of files)uncertain(key);
      };
      group={files,cancel};
      cancellations.set(signal,group);
      signal.addEventListener('abort',cancel,{once:true});
    }
    group.files.add(file);
    if(signal.aborted)group.cancel();
  }
  function hasPath(file){
    const key=canonicalPath(file);
    return docs.has(file) || [...docs.keys()].some(path=>canonicalPath(path)===key);
  }
  function affectsChecks(file){
    const key=canonicalPath(file);
    if([...modified].some(path=>canonicalPath(path)===key))return true;
    for(const [owner,risks] of pending)for(const risk of risks){
      const paths=[owner,...dependencies.get(risk)];
      if(paths.some(path=>modified.has(path)) && paths.some(path=>canonicalPath(path)===key))return true;
    }
    return false;
  }
  // A receipt may invalidate both its own diagnostics and those of consumers.
  function forget(file){
    release(file);
    for(const [owner,risks] of pending){
      const keep=risks.filter(r=>owner!==file && !dependencies.get(r).includes(file));
      if(keep.length)pending.set(owner,keep);else pending.delete(owner);
    }
    deferred.delete(file);
    jobs.delete(file);
    versions.delete(file);
  }
  function discard(file){
    forget(file);docs.delete(file);baseline.delete(file);patches.reset(file);
    if(modified.delete(file))failures.clear();
  }
  function uncertain(file){
    const related=affectsChecks(file);
    const key=canonicalPath(file);
    const affected=related || !hasPath(file) || [...pending].some(([owner,rows])=>
      canonicalPath(owner)===key || rows.some(r=>dependencies.get(r).some(path=>canonicalPath(path)===key)));
    if(related)failures.clear();
    discard(file);
    if(process.platform==='win32')for(const path of docs.keys()){
      if(canonicalPath(path)===key)discard(path);
    }
    if(affected)cut('snapshot-unavailable');
  }
  const reasons=new Map();
  let inspections=0, receipts=0, limited=0, excluded=0, reused=0, expressionReuses=0;
  // At most two deferred checks for one timed-out mutation. Use the original
  // receipts only, one per event loop turn. Never wake the agent or read disk.
  const deferred=new Set(), jobs=new Map();
  let retryTimer;
  function scheduleRetry(file,signal){
    if(!idleRetry || !deferred.has(file) || !modified.has(file))return;
    jobs.set(file,{signal,left:2});
    if(!retryTimer)retryTimer=setImmediate(retryNext).unref();
  }
  function retryNext(){
    retryTimer=undefined;
    for(const [file,job] of jobs){
      jobs.delete(file);
      if(job.signal.aborted){deferred.delete(file);continue;}
      if(!deferred.has(file) || !docs.has(file))continue;
      try {
        const scan=collect(file,docs.get(file),job.signal,50,true);
        if(scan.timeout && --job.left>0){deferred.add(file);jobs.set(file,job);}
      }catch { uncertain(file);cut('analysis-error'); }
      break;
    }
    if(jobs.size)retryTimer=setImmediate(retryNext).unref();
  }
  let retries=0, recovered=0;
  const metrics=()=>({excluded,reused,expressionReuses,retries,recovered,pending:deferred.size});
  let cuts=0;
  function cut(reason){
    incomplete=true;cuts++;
    reasons.set(reason,(reasons.get(reason)??0)+1);
  }
  function retain(map,key,value){
    if(map.size>=24 && !map.has(key)){
      if(map===docs)discard(map.keys().next().value);
      cut('window');
    }
    bounded(map,key,value);
  }
  function collect(file,source,signal,maxMs=50,spare=false) {
    const retry=deferred.delete(file);
    if(!spare)retain(docs,file,source);
    inspections++;
    // Large Vue pages have their own projection on change. A full parse of
    // one such peer can consume the budget before smaller owners are checked.
    let files=docs;
    if(idleRetry){
      files=new Map([...docs].reverse().filter(([name,body])=>name===file || !/\.vue$/i.test(name) || body.length<=48000));
      if(files.size<docs.size)cut('large-vue-peer');
    }
    const {findings,stats}=inspectObserved({file,source,before:baseline.get(file),files,signal,maxMs,cache,
      onConditions:(now,initial)=>patches.parsed(file,now,initial)});
    reused+=stats.reused;
    expressionReuses+=stats.expressionReuses??0;
    if(retry){retries++;if(!stats.truncated || findings.length)recovered++;}
    const timeout=stats.reasons.includes('timeout') && !signal.aborted;
    if(!retry && timeout && deferred.size<24)deferred.add(file);
    if(stats.reasons.includes('excluded'))excluded++;
    if(stats.truncated) for(const reason of stats.reasons.length?stats.reasons:['unknown'])cut(reason);
    const primary=new Map(),rest=[];
    for(const f of findings)if(f.confidence!=='low'){
      if(primary.has(f.kind))rest.push(f);else primary.set(f.kind,f);
    }
    const prioritized=[...primary.values()].sort((a,b)=>rank(a)-rank(b));
    const risks=[...prioritized,...rest].slice(0,5).map(f=>{
      const risk={kind:f.kind,confidence:f.confidence,locations:f.evidence.map(e=>`${safePath(e.file)}:${e.line}`)};
      dependencies.set(risk,f.evidence.map(e=>e.file));
      if(f.detail)risk.detail=f.detail.replace(/[\p{C}\p{Zl}\p{Zp}]/gu,' ').slice(0,180);
      return risk;
    });
    if(!stats.truncated || risks.length) pending.delete(file);
    if(risks.length) retain(pending,file,risks);
    if(findings.filter(f=>f.confidence!=='low').length>risks.length)cut('risk-limit');
    return {risks,scanned:stats.scanned,timeout};
  }
  function inspectFile(file,source,signal) {
    const related=[];
    for (const [other,rows] of pending) {
      if (other!==file && docs.has(other) && rows.some(row=>dependencies.get(row).includes(file))) related.push(other);
    }
    const start=performance.now();
    const changed=docs.get(file)!==source;
    if(changed)forget(file);
    else {release(file);jobs.delete(file);}
    if(idleRetry)versions.set(file,stamp(file));
    const result=collect(file,source,signal);
    if(result.timeout && changed)watch(file,signal);
    scheduleRetry(file,signal);
    for(const key of deferred)if(!docs.has(key))deferred.delete(key);
    // Re-check prior dependants on repair. An API wrapper or a caller can be
    // read after the original file. Bound each refresh to a small active set.
    for (const [other,body] of docs) {
      if (other===file || related.includes(other) || jobs.has(other) || idleRetry && /\.vue$/i.test(other) && body.length>48000) continue;
      if ((baseline.has(other) && /\bimport\b/.test(source)) ||
          (/(?:api|service|client|http)/i.test(file) && /\b(?:fetch|axios)\b/.test(body))) related.push(other);
    }
    if (related.length>2) cut('refresh-limit');
    for (const key of related.slice(0,2)) if (docs.has(key)) {
      const available=50-(performance.now()-start);
      if(available<5||signal.aborted){cut('refresh-budget');deferred.add(key);continue;}
      collect(key,docs.get(key),signal,available);
    }
    const remaining=50-(performance.now()-start);
    if(remaining>=15 && related.length<2 && !signal.aborted && observedPath(file)){
      for(const key of deferred){
        if(key===file || jobs.has(key) || related.includes(key) || !docs.has(key))continue;
        const retry=collect(key,docs.get(key),signal,remaining,true);
        result.recheck={file:safePath(key),scanned:retry.scanned,risks:retry.risks.length};
        break;
      }
    }
    return result;
  }
  function validation(exec,value,id,interrupted=false){
    if((!interrupted && !id) || !modified.size || exec.parent || !foregroundCheck(exec))return;
    const args=exec.arguments,code=value?.exitCode??value?.exit_code??value?.code;
    if(!Number.isSafeInteger(code) || value.timedOut || value.timed_out || value.aborted || value.stopped ||
       value.signal || value.sandbox?.denied || value.job_id!=null || value.jobId!=null)return;
    const cwd=value.cwd??args.workdir??'.';
    if(typeof cwd!=='string' || cwd.includes('\0') || args.command.length>131072)return;
    const local=workspaceRelative(dir,resolve(dir,cwd),true);
    if(local===undefined)return;
    const command=args.command.trim();
    const key=hash(JSON.stringify([canonicalPath(local),command]));
    // A valid but stale result cannot prove success or failure on the new
    // snapshot. It still breaks the sequence for this exact command.
    if(interrupted){failures.delete(key);return;}
    checks++;
    if(code===0){failures.delete(key);return;}
    const prev=failures.get(key);
    const prefix=testCommand.exec(command)[0];
    const kind=/build/i.test(prefix)?'构建':/tsc|typecheck/i.test(prefix)?'类型检查':/check/i.test(prefix)?'检查':'测试';
    bounded(failures,key,{kind,code,count:(prev?.count??0)+1,first:prev?.first??id,last:checks});
  }
  function observe(exec,result){
    if(closed || exec.signal.aborted || result.isError!==false)return;
    const value=result.value, args=exec.arguments;
    const id=typeof exec.callId==='string' && exec.callId.trim() && exec.callId.length<=1024 ? hash(exec.callId):undefined;
    if(id){
      if(seen.has(id))return;
      bounded(seen,id,true,2048);
    }
    if(shell.has(exec.name))return validation(exec,value,id);
    if(!['read','write','edit'].includes(exec.name) || typeof value?.path!=='string' || !isAbsolute(value.path))return;
    const file=relative(dir,value.path).split(sep).join('/');
    if(!file || file.startsWith('../') || isAbsolute(file) || !/\.(?:vue|[cm]?[jt]sx?)$/i.test(file))return;
    receipts++;
    if(!observedPath(file)){excluded++;limited++;cut('excluded');return {incomplete:true};}
    const beforeLimit=cuts;
    if(process.platform==='win32' && !docs.has(file) && [...docs.keys()].some(path=>canonicalPath(path)===canonicalPath(file)))uncertain(file);
    let resultInfo;
    try{resultInfo=inspectReceipt(exec,value,file,args,id);}
    catch{uncertain(file);cut('analysis-error');}
    if(cuts!==beforeLimit)limited++;
    return resultInfo??{incomplete:true};
  }
  function inspectReceipt(exec,value,file,args,id){
    let source;
    if(exec.name==='read') {
      const lines=value.lines;
      if(docs.has(file) && Array.isArray(lines)){
        const cached=docs.get(file).replace(/\n$/,'').split('\n');
        if(lines.length>5000 || lines.some(l=>cached[l?.number-1]!==l?.text) ||
           (Number.isInteger(value.totalLines) && Math.abs(cached.length-value.totalLines)>1))uncertain(file);
      }
      if(Array.isArray(lines)&&lines.length>5000){cut('line-limit');return;}
      if(!Array.isArray(lines)||!lines.length||value.totalLines!==lines.length||!lines.every((l,i)=>l?.number===i+1&&typeof l.text==='string')) {cut('partial-read');return;}
      source=lines.map(l=>l.text).join('\n');
      if(docs.has(file) && docs.get(file).replace(/\n$/,'')!==source.replace(/\n$/,''))uncertain(file);
      if(source.length>192*1024 || Buffer.byteLength(source)>192*1024 || source.includes('\0')) {cut('file-size');return;}
      return inspectFile(file,source,exec.signal);
    }
    edits++;
    const cached=docs.get(file);
    const old=typeof value.before==='string' ? normalize(value.before) : cached;
    if(cached!==undefined && cached.replace(/\n$/,'')!==old.replace(/\n$/,''))uncertain(file);
    if(typeof value.after==='string')source=normalize(value.after);
    else if(exec.name==='write' && typeof args?.content==='string')source=normalize(args.content);
    if(source===undefined || source.length>192*1024 || Buffer.byteLength(source)>192*1024 || source.includes('\0')){
      uncertain(file);cut(source===undefined?'missing-after':'file-size');return;
    }
    if(old!==undefined && !baseline.has(file)){
      if(old.length>192*1024 || Buffer.byteLength(old)>192*1024 || old.includes('\0'))cut('before-size');
      else retain(baseline,file,old);
    }
    if(source!==old){
      modified.add(file);
      if(id && old!==undefined)patches.begin(file,baseline.get(file)===old,id);
      else patches.reset(file);
    }
    return inspectFile(file,source,exec.signal);
  }
  function report() {
    const warnings=[...pending.values()].flat().sort((a,b)=>Number(b.kind==='dangling')-Number(a.kind==='dangling'));
    return {edits,incomplete,failures:failures.size,warnings,coverage:{receipts,inspections,limited,...metrics(),reasons:Object.fromEntries(reasons)}};
  }
  // Keep locations fresh on line shifts without presenting an unchanged pair
  // as a new issue. Source bodies never enter this projection.
  function evidence(){
    const rows=[];
    for(const risk of report().warnings.sort((a,b)=>rank(a)-rank(b))){
      const files=dependencies.get(risk);
      if(!Object.hasOwn(labels,risk.kind)||!files?.length||files.some(file=>!docs.has(file)||!observedPath(file)))continue;
      const detail=risk.detail?`。${risk.detail}`:'';
      rows.push({key:JSON.stringify([risk.kind,detail,[...files].sort()]),
        text:`${labels[risk.kind]} ${risk.locations.slice(0,3).join(' ↔ ')}${detail}`});
    }
    for(const {file,scope,count,lines} of patches.evidence()){
      if(!docs.has(file) || !observedPath(file))continue;
      rows.push({key:JSON.stringify(['patch-layers',file,scope]),
        text:`补丁叠加候选 ${lines.map(line=>`${safePath(file)}:${line}`).join(' ↔ ')}。同一作用域仍保留本轮 ${count} 次修改新增的条件，核对是否需要分别处理。`});
    }
    for(const [key,{kind,first,count,code,last}] of failures){
      if(count<2)continue;
      rows.push({key:`failure:${key}:${first}`,text:`本轮同目录同一验证命令连续失败 ${count} 次（${kind}，最近为第 ${last} 条有效验证回执，退出码 ${code}），核对根因和已尝试的修复。`});
    }
    return rows;
  }
  return {dir,observe,report,evidence,
    snapshots(){return [...docs].filter(([file])=>observedPath(file)).reverse();},
    uncertain,changedPaths,hasPath,affectsChecks,
    interruptValidation(exec,result){
      if(!closed && !exec.signal.aborted && result.isError===false)validation(exec,result.value,undefined,true);
    },
    noteDiscoveryLimit(){cut('discovery-budget');},
    close(){
      closed=true;clearImmediate(retryTimer);patches.clear();
      for(const [signal,group] of cancellations)signal.removeEventListener('abort',group.cancel);
      cancellations.clear();
      for(const entries of [docs,baseline,pending,deferred,modified,cache,jobs,versions,failures,seen])entries.clear();
    }};
}
