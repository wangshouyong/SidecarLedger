import { relative, resolve, sep } from 'node:path';
import { comparable, discoveryKeys, existingSymbols, observedPath } from './core/architecture-index.mjs';
import { receiptStamp } from './architecture.js';
import { canonicalPath, hash } from './workspace.js';

const labels={usage:'同名实现或使用方',role:'已有职责和状态归属',route:'已有请求封装',removed:'旧导出消费方'};
const clean=file=>file.replace(/[^\p{L}\p{N}_./-]/gu,'_').slice(-110);
const normalize=body=>body.replaceAll('\r\n','\n').replace(/\n$/,'');
function put(map,key,value,max=24){
  map.delete(key);map.set(key,value);
  if(map.size>max)map.delete(map.keys().next().value);
}

// Match only existing receipts. A search hit supplies a candidate location,
// never a source snapshot or an instruction. No search terms enter prompts.
export function createDiscovery(dir,cache=new Map()) {
  const hits=new Map(), reads=new Map(), changes=new Map(), entryPoints=new Map();
  let closed=false, prepared;
  const keyFor=path=>{
    if(typeof path!=='string'||!path||path.length>1024||path.includes('\0'))return;
    return observedPath(relative(dir,resolve(dir,path)).split(sep).join('/'));
  };
  const sources=[reads,changes,entryPoints];
  // Search and source receipts have independent lifetimes. Retiring one
  // snapshot must not erase unrelated matches or a later, valid read.
  function dropCancelled(){
    for(const map of sources)for(const [file,row] of map){
      if(row.signal.aborted){map.delete(file);prepared=undefined;}
    }
  }
  function hasPath(file){
    dropCancelled();
    const key=canonicalPath(file);
    return [hits,...sources].some(map=>map.has(file) || [...map.keys()].some(path=>canonicalPath(path)===key));
  }
  function uncertain(file){
    const key=canonicalPath(file);
    for(const map of [hits,...sources])for(const path of map.keys()){
      if(canonicalPath(path)===key){map.delete(path);prepared=undefined;}
    }
  }
  function remember(file,line,text,stamps){
    if(!file)return;
    if(!stamps.has(file))stamps.set(file,receiptStamp(dir,file));
    const stamp=stamps.get(file);
    let hit=hits.get(file);
    if(!hit || hit.stamp!==stamp)hit={stamp,rows:new Map()};
    put(hit.rows,line,text.slice(0,512).toLowerCase(),16);put(hits,file,hit,96);
  }
  function locate(q,target){
    const term=q.key.toLowerCase(),locations=[];
    const usage=q.kind==='usage'?new RegExp(`(?:^|[^\\w$])${term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}(?![\\w$])`,'u'):null;
    for(const [path,{rows}] of hits){
      if(path===target || q.kind!=='removed'&&!comparable(target,path))continue;
      const receipt=reads.get(path);
      if(receipt?.complete)continue;
      for(const [line,text] of rows){
        if(!text.includes(term) || usage&&(!line||!usage.test(text)))continue;
        if(line && line>=receipt?.start && line<=receipt.end)continue;
        locations.push({path,line});break;
      }
      if(locations.length>=3)break;
    }
    return locations;
  }
  function receive(exec,result,{skipParse=false,invalidated}={}){
    if(closed||exec.signal.aborted||result.isError!==false)return;
    dropCancelled();
    prepared=undefined;
    const v=result.value,signal=exec.signal;
    if(exec.name==='glob'||exec.name==='grep'){
      const paths=exec.name==='glob', rows=paths?v?.paths:v?.matches;
      if(!Array.isArray(rows))return;
      const stamps=new Map();
      for(const row of rows.slice(0,paths?100:250)){
        const file=keyFor(paths?row:row?.path);
        if(!file || invalidated?.has(canonicalPath(file)))continue;
        if(paths)remember(file,0,row,stamps);
        else if(typeof row?.line==='string'&&Number.isSafeInteger(row.lineNumber)&&row.lineNumber>0)remember(file,row.lineNumber,row.line,stamps);
      }
      return;
    }
    const file=keyFor(v?.path);if(!file)return;
    if(exec.name==='read'){
      const lines=v.lines;
      if(!Array.isArray(lines)||!lines.length||lines.length>5000||!Number.isSafeInteger(lines[0]?.number)||lines[0].number<1||
         !lines.every((l,i)=>typeof l?.text==='string'&&l.number===lines[0].number+i))return;
      const body=lines.map(l=>l.text).join('\n');if(Buffer.byteLength(body)>192*1024)return;
      const start=lines[0].number,end=lines.at(-1).number;
      const complete=start===1&&end===v.totalLines;
      const change=changes.get(file);
      if(change && (!complete || change.digest!==hash(normalize(body))))changes.delete(file);
      else if(change)change.signal=signal;
      const prior=reads.get(file);
      if(!complete && prior?.complete && prior.body.split('\n').slice(start-1,end).join('\n')===body)return;
      put(reads,file,{body,start,end,complete,signal});
      entryPoints.delete(file);
      if(complete)hits.delete(file);
      else {
        const hit=hits.get(file);
        if(hit)for(const line of hit.rows.keys())if(line>=start && line<=end)hit.rows.delete(line);
      }
      if(skipParse && complete)return {limited:true};
      if(complete && !changes.has(file) && comparable(file,file) && /(?:fetch|axios|request|\bclass\s|Manager|Service|Controller|Store|\bexport\s)/u.test(body)){
        let limited=false;
        const keys=discoveryKeys(file,'',body,exec.signal,cache,()=>{limited=true;}).filter(q=>q.kind==='route'||q.kind==='role'&&q.key.length>=4);
        if(limited)return {limited:true};
        if(!keys.length)keys.push(...existingSymbols(file,body,exec.signal,cache));
        if(keys.length)put(entryPoints,file,{keys,stamp:receiptStamp(dir,file),signal},8);
      }
      return;
    }
    if(!['edit','write'].includes(exec.name))return;
    const prior=reads.get(file),change=changes.get(file);
    reads.delete(file);entryPoints.delete(file);hits.delete(file);changes.delete(file);
    const before=v.before??(prior?.complete?prior.body:undefined);
    const after=v.after??(exec.name==='write'?exec.arguments?.content:undefined);
    if(skipParse || typeof after!=='string' || (before!=null && typeof before!=='string'))return {limited:true};
    const initial=change && (before==null || change.digest===hash(normalize(before)))?change.initial:before??'';
    let limited=false;
    const keys=discoveryKeys(file,initial,after,exec.signal,cache,()=>{limited=true;});
    if(limited)return {limited:true};
    if(keys.length)put(changes,file,{initial,keys,digest:hash(normalize(after)),stamp:receiptStamp(dir,file),signal});
  }
  function candidates(){
    dropCancelled();
    if(prepared)return prepared;
    const rows=new Map();
    for(const source of [changes,entryPoints]){
      for(const [file,{keys,stamp}] of source){
        if(source===entryPoints&&!reads.has(file))continue;
        for(const q of keys){
          const locations=locate(q,file);
          if(!locations.length)continue;
          const paths=locations.map(({path})=>path);
          const key=JSON.stringify(['candidate',q.kind,paths]);
          const text=`${labels[q.kind]}，候选位置 ${locations.map(({path,line})=>clean(path)+(line?`:${line}`:'')).join('、')}（仅搜索命中，待核对）`;
          rows.set(key,{key,text,file,stamp,paths});
        }
      }
    }
    prepared=[...rows.values()];
    return prepared;
  }
  function changedPaths(){
    const versions=new Map();
    for(const {file,stamp,paths} of candidates()){
      versions.set(file,stamp);
      for(const path of paths)versions.set(path,hits.get(path).stamp);
    }
    return [...versions].filter(([file,stamp])=>stamp!==receiptStamp(dir,file)).map(([file])=>file);
  }
  return {dir,receive,changedPaths,hasPath,uncertain,evidence:()=>candidates().map(({key,text})=>({key,text})),
    close(){closed=true;prepared=undefined;for(const map of [hits,reads,changes,entryPoints])map.clear();}};
}
