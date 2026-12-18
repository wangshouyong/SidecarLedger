import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createObserver, foregroundCheck } from '../architecture.js';
import { inspectObserved } from '../core/architecture-index.mjs';

const path='src/fees.ts';
const cwd=process.cwd();
const signal=new AbortController().signal;
const calc=`export function sumInvoices(rows){let result=0;for(const row of rows){if(row.valid)result+=row.value*row.units}return result}`;
const wrapper=`export function choose(x){\n  return x\n}`;
const one=wrapper.replace('  return','  if(x.retail)return x.fee\n  return');
const two=one.replace('  return','  if(x.other)return x.balance\n  return');
const failure=/连续失败/;
const stack=/补丁叠加/;

function observer(t,options={}){
  const o=createObserver(cwd,new Map(),options);t.after(()=>o.close());
  function receive(name,args,value,{id=randomUUID(),isError=false,abort=signal}={}){
    const exec={name,callId:id,token:Symbol(),signal:abort,arguments:args};
    o.observe(exec,{isError,value});
  }
  function source(before,after,{file=path,name='edit',...opts}={}){
    const absolute=resolve(file);
    if(name==='read'){
      const lines=after.split('\n').map((text,i)=>({text,number:i+1}));
      receive(name,{file_path:absolute},{path:absolute,lines,totalLines:lines.length},opts);
    }else receive(name,{file_path:absolute,content:after},{path:absolute,before,after},opts);
  }
  function verify(value={exitCode:1},{name='pwsh',command='node --test',args={},...opts}={}){
    receive(name,{command,...args},value,opts);
  }
  function rows(match){return o.evidence().filter(row=>match.test(row.text));}
  return {o,source,verify,rows};
}

test('relative removed export has a dangling consumer, nested aliases stay provisional and isolated',()=>{
  const file='web/src/actions.ts',before='export const compute=12',source='export const fresh=13';
  function removed(spec,peer='web/src/UI.ts',after=source){
    const body=`import { compute } from '${spec}';\ncompute()`;
    return inspectObserved({file,before,source:after,files:new Map([[peer,body]])}).findings;
  }
  for(const [spec,kind] of [['./actions','dangling'],['@/actions','aliasCandidate'],['~/actions','aliasCandidate']]){
    const findings=removed(spec);assert.deepEqual(findings.map(x=>x.kind),[kind]);
    assert.deepEqual(findings[0].evidence.slice(0,2).map(x=>[x.file,x.line]),[[file,1],['web/src/UI.ts',1]]);
    assert.deepEqual(removed(spec,'web/src/UI.ts',before),[]);
  }
  assert.deepEqual(removed('@/actions','another/src/UI.ts'),[]);
  assert.deepEqual(removed('./other'),[]);
});

test('new duplicated implementation cites both files and excludes unchanged or isolated peers',()=>{
  const source=calc, peer=calc.replace('sumInvoices','sumFees');
  const check=(before='',other='src/invoices.ts')=>inspectObserved({file:path,before,source,files:new Map([[other,peer]])}).findings;
  const [finding]=check();assert.equal(finding.kind,'redundancy');
  assert.deepEqual(finding.evidence.map(x=>[x.file,x.line]),[[path,1],['src/invoices.ts',1]]);
  assert.deepEqual(check(calc),[]);assert.deepEqual(check('','tenants/foo/src/invoices.ts'),[]);
});

test('patch layers require two separate retained additions to one lexical owner and retract on undo',t=>{
  const {source,rows}=observer(t);
  source(wrapper,one);assert.deepEqual(rows(stack),[]);
  source(one,two,{name:'write'});
  const result=rows(stack);assert.equal(result.length,1);
  assert.match(result[0].text,/src\/fees\.ts:\d+/);assert.doesNotMatch(result[0].text,/retail|balance|x\.other/);
  source(undefined,two,{name:'read'});assert.deepEqual(rows(stack),result);
  source(two,one);assert.deepEqual(rows(stack),[]);
  source(one,wrapper);assert.deepEqual(rows(stack),[]);
});

test('single edits, replacements, guards, callbacks, unrelated owners and rejected edits add no patch layer',t=>{
  const guard=one.replace('x.fee','null'),guards=two.replace('x.fee','null').replace('x.balance','false');
  const callback=s=>`const output=rows.map(${s.replace('export function choose','function')})`;
  const other=s=>s.replace('choose','chooseB');
  for(const [before,first,last,opts] of [
    [wrapper,two,two], [wrapper,one,one.replace('retail','other')], [wrapper,guard,guards],
    [callback(wrapper),callback(one),callback(two)],
    [wrapper+other(wrapper),one+other(wrapper),one+other(one)],
    [wrapper,one,two,{file:'another.ts'}], [wrapper,one,two,{isError:true}],
    [wrapper,one,two,{abort:AbortSignal.abort()}], [wrapper,one,two,{file:'../outside.ts'}]
  ]){
    const {source,rows}=observer(t);source(before,first);source(first,last,opts);assert.deepEqual(rows(stack),[],last);
  }
});

test('uncertain source, malformed replacement and changed baseline revoke patch history',t=>{
  for(const reset of [x=>x.o.uncertain(path),x=>x.source(one,'export function {'),x=>x.source(one,undefined),
    x=>x.source(undefined,wrapper,{name:'read'})]){
    const x=observer(t);x.source(wrapper,one);reset(x);x.source(one,two);assert.deepEqual(x.rows(stack),[]);
  }
  const x=observer(t);x.source(wrapper,one);x.source(one,two);assert.equal(x.rows(stack).length,1);
  x.o.uncertain(path);assert.deepEqual(x.rows(stack),[]);
});

test('validation commands match the foreground allowlist and reject compound, unknown or background commands',()=>{
  for(const command of ['node --test','pnpm run test','npm run build','yarn check','bun typecheck','vitest','npx jest',
    'tsc','vue-tsc','pytest','cargo test','go test ./...','mvn test']){
    for(const name of ['pwsh','bash','shell'])assert.equal(foregroundCheck({name,arguments:{command}}),true,command);
  }
  for(const command of ['echo test','npm install','node --test; echo ok','npm test && exit 1','pytest | tee out',
    'pytest `echo`','pytest\nnode --test','cat source.ts'])assert.equal(foregroundCheck({name:'bash',arguments:{command}}),false,command);
  for(const key of ['runInBackground','run_in_background'])assert.equal(foregroundCheck({name:'pwsh',arguments:{command:'node --test',[key]:true}}),false);
});

test('distinct failures count per command and cwd after a change, do not expose raw commands, and clear per key',t=>{
  const {verify,source,rows}=observer(t);
  verify();verify();assert.deepEqual(rows(failure),[]);
  source(wrapper,one);
  const hidden={command:'node --test "private command"'};
  verify(undefined,{...hidden,id:'once'});verify(undefined,{...hidden,id:'once'});
  verify({exitCode:1,cwd:resolve('subdir')},hidden);verify();assert.deepEqual(rows(failure),[]);
  verify({exit_code:2},hidden);
  const first=rows(failure);assert.equal(first.length,1);assert.doesNotMatch(JSON.stringify(first),/private command/);
  verify({code:0});assert.deepEqual(rows(failure),first);
  verify({exitCode:0},hidden);assert.deepEqual(rows(failure),[]);
  verify({code:1,cwd:resolve('subdir')},hidden);assert.equal(rows(failure).length,1);
  verify({code:0,cwd:resolve('subdir')},hidden);assert.deepEqual(rows(failure),[]);
});

test('failed dispatch, cancellation, malformed, denied, timeout, background or foreign results cannot escalate or clear',t=>{
  const {verify,source,rows}=observer(t);source(wrapper,one);
  const invalid=code=>{
    for(const flag of ['timedOut','timed_out','aborted','stopped','signal','jobId','job_id'])verify({exitCode:code,[flag]:true});
    for(const extra of [{sandbox:{denied:true}},{cwd:resolve('..')}])verify({exitCode:code,...extra});
    for(const opts of [{isError:true},{abort:AbortSignal.abort()},{args:{run_in_background:true}},
      {args:{runInBackground:true}},{args:{workdir:'..'}},{name:'write'},{command:'echo ok'}])verify({exitCode:code},opts);
    for(const value of [{},{exitCode:String(code)},{exitCode:0.5},{exitCode:NaN}])verify(value);
  };
  verify();invalid(1);invalid(1);assert.deepEqual(rows(failure),[]);
  verify();assert.equal(rows(failure).length,1);
  invalid(0);assert.equal(rows(failure).length,1);verify({exitCode:0});assert.deepEqual(rows(failure),[]);
});

test('idle recovery stops after the second retry even under continuous budget cuts',async t=>{
  const {source,o}=observer(t,{idleRetry:true});
  let now=0;const clock=t.mock.method(performance,'now',()=>now+=100);
  try{
    source(wrapper,one);
    assert.equal(o.report().coverage.pending,1);
    for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(o.report().coverage.retries,2);
    assert.equal(o.report().coverage.pending,0);
    assert.equal(o.report().incomplete,true);
  }finally{clock.mock.restore();}
});
