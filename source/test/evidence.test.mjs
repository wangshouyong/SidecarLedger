import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectObserved} from '../core/architecture-index.mjs';

const check=(source,before='',peers={},config={})=>inspectObserved({file:'src/views/Page.ts',source,before,files:new Map(Object.entries(peers)),...config});
const by=(r,kind)=>r.findings.filter(x=>x.kind===kind);
const old=`export function unitLabel(code?:string, units?: Array<{unitCode:string;unitName:string}>, empty='—') {
  const raw=String(code||'').trim(); if(!raw)return empty;
  const hit=units?.find(u=>u.unitCode===raw || u.unitName===raw);
  return hit?.unitName || raw;
}`;
const fresh=`export function displayUnitName(code?: string, units?: Array<{unitCode:string;unitName:string}>, empty='—') {
  const raw=String(code||'').trim(); if(!raw)return empty;
  const hit=units?.find(u=>u.unitCode===raw || u.unitName===raw);
  const name=hit?.unitName?.trim(); if(name)return name;
  if(isTechnicalIdentifier(raw))return empty; return raw;
}`;
const peers={'src/utils/labels.ts':old};
const call=(name,spec)=>`import { ${name} } from '${spec}'\nfunction displayUnit(code,units,empty){return ${name}(code,units.value,empty)}`;
const prev=call('unitLabel','../utils/labels');
const next=call('displayUnitName','../analysis/labels');

test('changed defaults and fallback policies share domain lookup evidence',()=>{
  const [r]=by(check(fresh,'',peers),'duplicate');
  assert.match(r.detail,/displayUnitName.*unitLabel.*unitCode.*unitName/);
  assert.deepEqual(r.evidence.map(e=>[e.file,e.line]),[['src/views/Page.ts',1],['src/utils/labels.ts',1]]);
  assert.equal(by(check(fresh,fresh,peers),'duplicate').length,0);
  const loop=`export function lookup(id,rows,fallback){for(const x of rows)if(x.unitCode===id)return x.unitName;return fallback}`;
  assert.equal(by(check(loop,'',peers),'duplicate').length,1);
});
test('name, parameter defaults, terminal branches and a bound consumer are explicitly distinguished',()=>{
  const strings=src=>src.replace("empty='—') {","empty='—'):string {");
  const snapshot={'src/utils/labels.ts':strings(old),'src/pages/View.ts':prev};
  const [f]=by(check(strings(fresh),'',snapshot),'duplicate');
  assert.match(f.detail,/同词unit.*均3参.*第3参有默认值.*声明返回string.*unitCode、unitName.*静态分支.*参数3.*回退变量/);
  assert.equal(f.evidence[2].file,'src/pages/View.ts');assert.equal(f.evidence[2].line,2);
  assert.doesNotMatch(f.detail,/实测|等价|必须合并/);
  assert.equal(by(check(strings(fresh).replace('):string {','):number {'),'',snapshot),'duplicate').length,0);
  assert.match(by(check(next,prev),'replacement')[0].detail,/原第2行/);
});
test('domain and first input mismatches, isolated tenants, secrets and common fields are withheld',()=>{
  for(const source of [fresh.replaceAll('unitCode','taxCode'),fresh.replace('code?: string','code?: string[]'),fresh.replace('displayUnitName','getSecretValue')])
    assert.equal(by(check(source,'',peers),'duplicate').length,0);
  assert.equal(by(check(fresh,'',peers,{file:'tenants/foo/view.ts'}),'duplicate').length,0);
  const generic=x=>x.replaceAll('unitCode','id').replaceAll('unitName','name');
  assert.equal(by(check(generic(fresh),'',{'src/utils.ts':generic(old)}),'duplicate').length,0);
});
test('new import delegating aggregation does not duplicate the existing pivot or combine',()=>{
  const pivot=`export function pivotRows(rows,keys){const seen=new Set();const out=[];for(const row of rows){if(!seen.has(row.name)){seen.add(row.name);out.push(row)}}return out}`;
  const combine=`function combine(kind,acc,value){if(kind==='none')return null;const n=Number(value);if(!Number.isFinite(n))return acc;return acc+n}`;
  const now=`import {combine} from './breakdown';\n${pivot}\nexport function pivotColumnTotals(rows,key){let acc=null;for(const row of rows)acc=combine('sum',acc,row[key]);return acc}`;
  assert.deepEqual(check(now,pivot,{'src/views/breakdown.ts':combine}).findings,[]);
});
test('realistic unit helper call and alias import changes cite only current sites',()=>{
  const r=by(check(next,prev),'replacement');assert.equal(r.length,1);
  assert.match(r[0].detail,/unitLabel → displayUnitName.*模块来源/);
  assert.deepEqual(r[0].evidence.map(x=>x.line),[2,1]);
  assert.equal(by(check(next,next),'replacement').length,0);
  const swap=prev.replace('../utils/labels','../local/labels');
  assert.equal(by(check(swap,prev),'replacement').length,1);
  assert.equal(by(check(`import {b as render} from './new'`,`import {a as render} from './old'`),'replacement').length,1);
});
test('same binding rename, type imports, shadowing, changed inputs, reordered calls and ambiguous pairs stay quiet',()=>{
  const alias=prev.replace('{ unitLabel }','{ unitLabel as local }').replace('return unitLabel','return local');
  const reorder=`import {a,b} from './old';function show(x){a(x);b(x)}`;
  for(const [a,b] of [[alias,prev],[prev.replace('import','import type'),next.replace('import','import type')],[next.replace('code,units,empty','displayUnitName,units,empty'),prev],[next.replace('units.value','units.raw'),prev],[reorder,reorder.replace('a(x);b(x)','b(x);a(x)')],[reorder,reorder.replace(/\ba\b/g,'c').replace(/\bb\b/g,'d')]])
    assert.deepEqual(by(check(a,b),'replacement'),[]);
});
test('UI switches from a service to lower storage and another importer still uses the old export',()=>{
  const before=call('save','../services/profile'),after=call('write','../db/users');
  const peers={'src/services/profile.ts':'export function save(x){return x}', 'src/feature.ts':`import {save} from './services/profile'`};
  const r=check(after,before,peers);assert.equal(by(r,'bypass').length,1);
  assert.deepEqual(by(r,'retirement')[0].evidence.map(e=>e.file),['src/views/Page.ts','src/services/profile.ts','src/feature.ts']);
  delete peers['src/feature.ts'];assert.equal(by(check(after,before,peers),'retirement').length,0);
  assert.equal(by(check(after,before,{}, {file:'src/lib/utils.ts'}),'bypass').length,0);
});
test('typed event offsets tracked only for active transfers',()=>{
  const body=`function sync(e:Event){pos.value=(e.currentTarget as HTMLElement).scrollLeft}`;
  assert.equal(by(check(body),'coordination').length,1);
  assert.equal(by(check(body,body),'coordination').length,0);
  assert.equal(by(check(body.replace('scrollLeft','id')),'coordination').length,0);
});
test('bounded SFC projection never becomes a complete cache entry, and cancellation wins',()=>{
  const cache=new Map(),file='web/src/pages/Panel.vue';
  const wrap=body=>`<script setup lang="ts">${body}</script><template><p>${'x'.repeat(50000)}</p></template>`;
  const a=wrap(prev),b=wrap(next);
  const r=check(b,a,{}, {file,cache,maxMs:100});
  assert.equal(by(r,'replacement').length,1);assert.ok(r.stats.reasons.includes('script-projection'));
  assert.equal(check(b,a,{}, {file,cache,maxMs:1500}).stats.truncated,false);
  assert.equal(by(check(a,a,{}, {file,cache,maxMs:100}),'replacement').length,0);
  const aborted=check(b,a,{}, {file,cache,maxMs:100,signal:AbortSignal.abort()});
  assert.equal(aborted.stats.cancelled,true);assert.deepEqual(aborted.findings,[]);
});
