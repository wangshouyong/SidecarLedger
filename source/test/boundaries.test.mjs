import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { host, panel, service, fixed, api, ui } from './offline-host.mjs';
import { createObserver } from '../architecture.js';

const root=resolve('virtual-workspace');
const tick=()=>new Promise(done=>setImmediate(done));
const bypass=/Panel\.tsx:1.*Tasks\.ts:1/;
const candidate=/候选位置 .*services\/Tasks\.ts:4/;
const repeated=/连续失败/;
const secondFailure=/连续失败 2 次/;
const sibling='src/sibling.ts', note='docs/notes.md', target='src/changed.ts';
const windows=(t,guided=false)=>{
  const {open}=host(t,{thinkingRules:false,nativeDiscovery:guided?'guided':'off'},root);
  return [open(),open()];
};
const hit=(path,lineNumber=4)=>({path:resolve(root,path),lineNumber,line:"fetch('/tasks') // private source"});
const grep=(w,matches,delay=false)=>w.send('grep',{pattern:'/tasks'},{matches},{delay});
const mutate=(w,path)=>w.source('write',path,'export const updated=2');

function deferred(t,retainOther=false){
  const o=createObserver(root,new Map(),{idleRetry:true});t.after(()=>o.close());
  const file=(name,path,text,signal=new AbortController().signal)=>{
    const value={path:resolve(root,path),...(name==='read'?{totalLines:1,lines:[{number:1,text}]}:{after:text})};
    o.observe({name,signal,callId:randomUUID(),arguments:{file_path:value.path}},{isError:false,value});
  };
  const read=(path,text)=>file('read',path,text);
  read(service,api);
  if(retainOther)file('write','ui/Other.tsx',ui.replace('Panel','Other'));
  const ctl=new AbortController();let elapsed=0;
  const clock=t.mock.method(performance,'now',()=>elapsed+=100);
  try{file('write',panel,ui,ctl.signal);}finally{clock.mock.restore();}
  assert.equal(o.report().coverage.pending,1,'fixture must hit the check budget');
  const status=()=>({pending:o.report().coverage.pending,retained:o.snapshots().some(([key])=>key===panel),
    evidence:o.evidence().some(row=>bypass.test(row.text))});
  return {o,read,status,ctl};
}
for(const stage of ['before idle','after idle']){
  test(`cancelled check ${stage} cannot return via unrelated reads or dependency refresh`,async t=>{
    const {ctl,read,status}=deferred(t);ctl.abort();
    if(stage==='after idle'){await tick();await tick();}
    const cleared={pending:0,retained:false,evidence:false};
    const atCancel=status();read(sibling,'export const unrelated=1');const unrelated=status();
    await tick();await tick();read(service,api);
    assert.deepEqual({atCancel,unrelated,dependency:status()},{atCancel:cleared,unrelated:cleared,dependency:cleared});
    read(panel,ui);assert.deepEqual(status(),{pending:0,retained:true,evidence:true});
  });
}

test('cancelling a pending check preserves independent evidence and a subsequent fresh edit',async t=>{
  const {o,ctl,read}=deferred(t,true);
  const prior=o.evidence();assert.equal(prior.length,1);assert.match(prior[0].text,/Other\.tsx:1.*Tasks\.ts:1/);
  ctl.abort();await tick();await tick();read(sibling,'export const unrelated=1');
  assert.deepEqual(o.evidence(),prior);
  read(panel,fixed);assert.deepEqual(o.evidence(),prior);
  o.observe({name:'edit',arguments:{},callId:randomUUID(),signal:new AbortController().signal},
    {isError:false,value:{path:resolve(root,panel),before:fixed,after:ui}});
  assert.ok(o.evidence().some(row=>bypass.test(row.text)));
  assert.ok(o.evidence().some(row=>row.key===prior[0].key));
});

test('aborting a superseded deferred receipt cannot erase its newer same-file snapshot',async t=>{
  const {o,read,ctl}=deferred(t);read(panel,fixed);ctl.abort();await tick();await tick();
  assert.equal(o.report().coverage.pending,0);assert.equal(new Map(o.snapshots()).get(panel),fixed);
  assert.deepEqual(o.evidence(),[]);
});

for(const peer of [note,sibling,'other/Tasks.ts']){
  test(`a peer write to ${peer} preserves the unconsumed search candidate exactly once`,async t=>{
    const [a,b]=windows(t,true);await grep(a,[hit(service)]);await a.source('write',panel,ui);
    const before=a.preview();assert.match(before,candidate);assert.doesNotMatch(before,bypass);
    await mutate(b,peer);assert.equal(a.preview(),before);assert.equal(b.preview(),'');
    assert.equal((await a.verify(0)).prompt,before);assert.equal(a.preview(),'');
  });
}

test('a changed search hit retracts only its location and changing the search source retracts the row',async t=>{
  const [a,b]=windows(t,true);await grep(a,[hit(service),hit('src/Other.ts',9)]);await a.source('write',panel,ui);
  const other=/src\/Other\.ts:9/;
  assert.match(a.preview(),candidate);assert.match(a.preview(),other);
  await mutate(b,service);assert.doesNotMatch(a.preview(),/Tasks\.ts:4/);assert.match(a.preview(),other);
  await b.source('edit',panel,fixed,ui);assert.doesNotMatch(a.preview(),/候选位置|直连与封装匹配/);
});

for(const peer of [service,'src/alias.ts']){
  test(`in-flight first read uses its final receipt path for a peer write to ${peer}`,async t=>{
    const [a,b]=windows(t);await a.source('write',panel,ui);
    const late=await a.dispatch('read',{file_path:resolve(root,'src/alias.ts')},
      {path:resolve(root,service),totalLines:1,lines:[{number:1,text:api}]},{delay:true});
    await mutate(b,peer);late();late();
    if(peer===service){
      assert.doesNotMatch(a.preview(),bypass);
      await a.source('read',service,api);
    }
    assert.match(a.preview(),bypass);
  });
}

test('one in-flight grep filters the overwritten hit without dropping an independent result',async t=>{
  const [a,b]=windows(t,true);await a.source('write',panel,ui);
  const pending=await grep(a,[hit(service),hit('src/Other.ts',9)],true);
  await mutate(b,service);pending.finish();pending.finish();
  const prompt=a.preview();assert.doesNotMatch(prompt,/Tasks\.ts:4/);assert.match(prompt,/候选位置 .*Other\.ts:9/);
  await grep(a,[hit(service)]);assert.match(a.preview(),candidate);
});

for(const peer of [undefined,note,sibling]){
  const where=peer??'no peer write';
  test(`two independent failures still escalate during ${where}`,async t=>{
    const [a,b]=windows(t);await mutate(a,target);await a.verify(1);assert.equal(a.preview(),'');
    const late=await a.verify(1,{delay:true});if(peer)await mutate(b,peer);late.finish();late.finish();
    const prompt=a.preview();assert.match(prompt,secondFailure);assert.equal(a.preview(),prompt);
    await a.verify(1);assert.equal(a.preview(),'');
  });
  test(`an in-flight success breaks the 1,0,1 streak during ${where}`,async t=>{
    const [a,b]=windows(t);await mutate(a,target);await a.verify(1);
    const late=await a.verify(0,{delay:true});if(peer)await mutate(b,peer);late.finish();
    await a.verify(1);assert.equal(a.preview(),'');
    await a.verify(1);assert.match(a.preview(),secondFailure);
  });
}

for(const peer of [panel,service])for(const outcome of [0,1]){
  test(`a peer repair of ${peer} interrupts old failures even if the delayed exit is ${outcome}`,async t=>{
    const [a,b]=windows(t);await a.source('read',service,api);await a.source('edit',panel,ui,fixed);
    assert.match(a.preview(),bypass);await a.verify(1);assert.doesNotMatch(a.preview(),repeated);
    const late=await a.verify(outcome,{delay:true});await mutate(b,peer);late.finish();
    assert.doesNotMatch(a.preview(),/连续失败|直连与封装匹配/);
    await mutate(a,target);await a.verify(1);assert.doesNotMatch(a.preview(),repeated);
    await a.verify(1);assert.match(a.preview(),secondFailure);
  });
}
