import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { apply } from '../development.js';
import { createObserver } from '../architecture.js';

const signal = new AbortController().signal;
const api = `export function load(){return fetch('/tasks')}`;
const view = `export function Panel(){return fetch('/tasks')}`;
const fixed = `export function Panel(){return load()}`;
const entry = 'ui/Panel.tsx';
const service = 'services/Tasks.ts';
function receipt(name, file, text, before) {
  const path = resolve(file);
  const lines = text?.split('\n').map((text,i)=>({text,number:i+1}));
  const value = name==='read' ? {path,lines,totalLines:lines.length} : {path,after:text,before};
  return [{name,signal,arguments:{file_path:path,content:text,command:text},token:Symbol(),callId:crypto.randomUUID()}, {value,isError:false}];
}
function loop(t, options={}) {
  const stateDir = mkdtempSync(resolve(tmpdir(),'loop-test-'));
  const events={}, registered=new Set(), unexpected=[];
  const agent={id:'a',session:{header:{cwd:process.cwd()}}};
  let section,dispose;
  const ctx={on:(name,f)=>events[name]=f,logger:()=>({warn:m=>unexpected.push(m)}),effect:f=>dispose=f(),
    systemPrompt:{section:s=>section=s},tools:{register:tool=>registered.add(tool.name),get:()=>true,executable:()=>true,execute:()=>unexpected.push('nested tool')},
    get:key=>unexpected.push(key)};
  apply(ctx,{stateDir,architectureMode:'assist',nativeDiscovery:'guided',routePolicy:'cost',focusedReview:true,deliveryReview:true,continuity:true,preflightCards:true,proactiveCards:true,...options});
  t.after(()=>{dispose();rmSync(stateDir,{recursive:true,force:true});assert.deepEqual(unexpected,[]);});
  const preview=(extra={})=>section.text({scope:agent,...extra});
  const prompt=(extra={})=>{
    const text=preview(extra);
    events['agent/pre-step']({agent,turn:1,...extra},()=>true);
    return text;
  };
  function steer(id){
    const message={source:{kind:'user'},id,content:[{type:'text',text:'private question'}]};
    events['agent/inbox/inserted']({agent,message});events['agent/inbox/claimed']({agent,message,turn:1});
  }
  steer('m1');
  async function start(...args){
    const [exec,result]=receipt(...args);exec.agent=agent;
    assert.equal(await events['tools/execute'](exec,async()=>result),result);
    return ()=>events['tools/result'](exec,result);
  }
  function otherWrite(file){
    const [exec,result]=receipt('write',file,'export function replacement(){}');
    exec.agent={id:'other',session:{header:{cwd:process.cwd()}}};events['tools/result'](exec,result);
  }
  return {registered,steer,prompt,preview,start,agent,otherWrite,send:async(...args)=>(await start(...args))(),
    end:()=>events['session/event'](agent.session,{type:'turn/end',data:{turn:1}})};
}

test('bundle defaults enable independent guides and evidence without model calls',()=>{
  const patch=readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8');
  for(const line of ['ruleEvidence: true','thinkingRules: true']) assert.ok(patch.includes(line));
  // 0.23 removes the optional model and every active-action default from the patch.
  assert.doesNotMatch(patch,/hybridReview/);
  const keys=[...patch.matchAll(/^ +config: *\r?\n((?: {8}[^\n]+\n?)+)/gm)];
  assert.equal(keys.length,1);
  assert.deepEqual(keys[0][1].trim().split(/\r?\n/).map(line=>line.trim()).sort(),
    ['architectureMode: assist','designGate: true','nativeDiscovery: guided','ruleEvidence: true','thinkingRules: true']);
});
for(const thinkingRules of [false,true])for(const ruleEvidence of [false,true]){
  test(`guide=${thinkingRules} evidence=${ruleEvidence} supports preview, retry, no acceptance tool or follow-up`,async t=>{
    const l=loop(t,{thinkingRules,ruleEvidence});
    assert.equal(l.registered.has('sidecar_acceptance'),false);
    assert.equal(l.prompt({signal:AbortSignal.abort()}),'');
    const first=l.prompt();assert.equal(first.includes('开发意图'),thinkingRules);
    assert.equal(l.prompt(),first);assert.doesNotMatch(first,/private question/);
    await l.send('read',service,api);assert.equal(l.prompt(),'');
    await l.send('write',entry,view);
    const hint=l.prompt();assert.equal(hint.includes('Sidecar 增量证据'),ruleEvidence);
    if(ruleEvidence)assert.match(hint,/Panel\.tsx:1.*Tasks\.ts:1/);
    assert.equal(l.prompt(),hint);
    await l.send('read','other.ts','const x = 1');assert.equal(l.prompt(),'');
    await l.send('edit',entry,'\n'+view,view);assert.equal(l.prompt(),'');
    l.steer('m2');assert.equal(l.prompt(),first);l.end();assert.equal(l.prompt(),'');
  });
}
test('batch repair, concurrent stale reads and late previous-input receipts do not reintroduce evidence',async t=>{
  const l=loop(t);l.prompt();await l.send('read',service,api);
  await l.send('write',entry,view);
  const stale=await l.start('read',entry,view);
  await l.send('edit',entry,fixed,view);stale();assert.equal(l.prompt(),'');
  const late=await l.start('edit',entry,view,fixed);l.steer('m2');late();assert.doesNotMatch(l.prompt(),/Panel\.tsx/);
});
test('replacement evidence has both targets, survives a preview and retracts on reversal',async t=>{
  const l=loop(t);l.prompt();
  const before=`import { unitLabel } from './shared';\nexport function caption(code,units){return unitLabel(code, units)}`;
  const after=before.replaceAll('unitLabel','displayUnitName').replace('./shared','./new');
  await l.send('edit',entry,after,before);
  const hint=l.prompt();assert.match(hint,/调用或导入替换.*unitLabel → displayUnitName/);assert.equal(l.prompt(),hint);
  await l.send('edit',entry,before,after);assert.doesNotMatch(l.prompt(),/调用或导入替换/);
});

test('shell restore invalidates unconsumed evidence without a nested permission-bearing read',async t=>{
  const l=loop(t);l.prompt();await l.send('read',service,api);await l.send('write',entry,view);
  await l.send('bash','.',`git restore ${entry}`);assert.equal(l.prompt(),'');
});
test('preview alone cannot consume hints, and another window cannot reuse them',async t=>{
  const l=loop(t);const intro=l.preview();assert.match(intro,/开发意图/);
  await l.send('read',service,api);assert.equal(l.prompt(),intro);
  await l.send('write',entry,view);const hint=l.preview();assert.match(hint,/Panel\.tsx/);
  assert.equal(l.preview({scope:{...l.agent,id:'other'}}),'');
  await l.send('read','another.ts','export const a=1');assert.equal(l.prompt(),hint);
  l.otherWrite(service);assert.equal(l.prompt(),'Sidecar 检查范围。部分源码未完成检查，当前未命中不能视作已排除风险。');
  await l.send('read','another.ts','export const a=1');assert.equal(l.prompt(),'');
});
test('working directory changes disarm pending evidence and late receipts',async t=>{
  const l=loop(t);l.prompt();await l.send('read',service,api);await l.send('write',entry,view);
  const late=await l.start('read',service,api);
  l.agent.session.header.cwd=resolve('another');assert.equal(l.prompt(),'');
  l.agent.session.header.cwd=process.cwd();assert.equal(l.prompt(),'');late();assert.equal(l.prompt(),'');
});
test('deferred checks recover from a budget cut without another tool, never after close or cancellation',async t=>{
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  for(const state of ['recover','cancel','close','revert']){
    const o=createObserver(process.cwd(),new Map(),{idleRetry:true}), ctl=new AbortController();
    o.observe(...receipt('read',service,api));
    const [e,r]=receipt('write',entry,view);e.signal=ctl.signal;
    let now=0;
    const clock=t.mock.method(performance,'now',()=>now+=100);
    try{o.observe(e,r);}finally{clock.mock.restore();}
    assert.equal(o.report().coverage.pending,1);
    if(state==='close')o.close();
    if(state==='cancel')ctl.abort();
    if(state==='revert')o.observe(...receipt('edit',entry,fixed,view));
    await tick();await tick();
    assert.equal(o.evidence().some(row=>row.text.includes('Panel.tsx')),state==='recover');
    o.close();
  }
});

test('external change or deletion retracts pending evidence, restoring a file requires a fresh receipt',async t=>{
  const dir=mkdtempSync(resolve(tmpdir(),'loop-version-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=resolve(dir,'TaskService.ts'),page=resolve(dir,'Panel.tsx');
  const l=loop(t);l.agent.session.header.cwd=dir;l.prompt();
  writeFileSync(page,view);writeFileSync(file,api);
  await l.send('read',file,api);await l.send('write',page,view);assert.match(l.preview(),/Panel\.tsx/);
  writeFileSync(file,'export function load(){return null}');assert.doesNotMatch(l.preview(),/Panel\.tsx/);
  writeFileSync(file,api);assert.doesNotMatch(l.preview(),/Panel\.tsx/);
  await l.send('read',file,api);await l.send('read',page,view);assert.match(l.preview(),/Panel\.tsx/);
  rmSync(file);assert.doesNotMatch(l.preview(),/Panel\.tsx/);
});

test('a deferred result can reach only a later assembly and cannot reopen an ended turn',async t=>{
  const l=loop(t);l.prompt();await l.send('read',service,api);
  const finish=await l.start('write',entry,view);
  let now=0;const clock=t.mock.method(performance,'now',()=>now+=100);
  try{finish();}finally{clock.mock.restore();}
  const issued=l.prompt();assert.match(issued,/检查范围/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.doesNotMatch(issued,/Panel\.tsx/);assert.match(l.prompt(),/Panel\.tsx/);
  l.end();assert.equal(l.prompt(),'');
});

test('invalidating a dependency drops stale candidates, including missing after images',()=>{
  const o=createObserver(process.cwd());o.observe(...receipt('read',service,api));o.observe(...receipt('write',entry,view));
  assert.ok(o.evidence().length);o.observe(...receipt('edit',service,undefined,api));
  assert.deepEqual(o.evidence(),[]);assert.equal(o.report().incomplete,true);
});
