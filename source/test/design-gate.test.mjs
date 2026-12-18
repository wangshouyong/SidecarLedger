import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { apply } from '../development.js';
import { entry, agreement, discipline } from '../gate-prompts.js';

const todo='todo_write';
const target='[GATE] 完成项目调研，进入方案设计';
const item=(status,content=target)=>({content,status});
const pending=item('pending'), progress=item('in_progress'), done=item('completed');
const other=item('pending','private work item');
const both=agreement+'\n'+discipline;
const signal=()=>new AbortController().signal;
const hash=s=>createHash('sha256').update(s).digest('hex');
const call=(name=todo,id=randomUUID(),args={})=>({type:'tool-call',name,id,arguments:JSON.stringify(args)});
function snapshot(todos){
  const count=status=>todos.filter(row=>row.status===status).length;
  return {todos,counts:{pending:count('pending'),inProgress:count('in_progress'),completed:count('completed')}};
}

// Exercise the public plugin, not the gate state machine. The host assembles before pre-step,
// commits the assistant batch before dispatch and reports final values independently of arguments.
function host(t,options={}){
  const root=mkdtempSync(join(tmpdir(),'sidecar-gate-'));
  const listeners={}, unexpected=[], registered=[];
  let dispose,section;
  const ctx={on:(name,fn)=>listeners[name]=fn,logger:()=>({warn:m=>unexpected.push(m)}),effect:f=>dispose=f(),
    systemPrompt:{section:s=>section=s},get:k=>unexpected.push(k),
    tools:{get:name=>({name}),register:def=>registered.push(def.name),execute:()=>unexpected.push('nested call'),
      executable:(name,scope,set)=>set?.view(scope).get(name)}};
  t.after(()=>{dispose?.();rmSync(root,{recursive:true,force:true});assert.deepEqual(unexpected,[]);});
  apply(ctx,{stateDir:join(root,'state'),architectureMode:'assist',...options});
  assert.ok(!registered.includes(todo));
  function window(origin='main',resume=false){
    const session={header:{cwd:root,origin},get log(){throw new Error('historical snapshots must not be consulted');},append:()=>unexpected.push('write session')};
    const agent={id:randomUUID(),session};
    let turn=1,step=0,message;
    function input(claimOnly=false){
      message={source:{kind:'user'},id:randomUUID(),content:[{type:'text',text:`private user ${target}`}]};
      if(!claimOnly)listeners['agent/inbox/inserted']({agent,message});
      listeners['agent/inbox/claimed']({agent,message,turn});
      return message;
    }
    function event(type,data){listeners['session/event'](session,{type,data});}
    function preview({available=true,abort=signal()}={}){
      const toolSet={view:scope=>new Map(available && scope===agent?[[todo,{name:todo}]]:[]),dispose(){}};
      const text=section.text({scope:agent,toolSet,signal:abort});
      assert.doesNotMatch(text,/private user|private work item/);
      return text;
    }
    async function request(opts={}){
      const abort=opts.abort??signal(),text=preview({...opts,abort});
      const result={kind:opts.reject?'reject':'enter',messages:[],startsRequestSeries:true};
      const payload={agent,turn,step:++step,signal:abort,messages:[],modelSelection:{provider:'local',model:'test'}};
      assert.equal(await listeners['agent/pre-step'](payload,async()=>result),result);
      return text;
    }
    function reply(calls=[],extra={}){
      const content=[{type:'text',text:target},...calls];
      event('assistant/message',{turn,step,message:{role:'assistant',content},...extra});
    }
    async function dispatch(block,value,opts={}){
      const exec=Object.freeze({agent,callId:block.id,rootCallId:block.id,token:Symbol(),name:block.name,signal:opts.toolSignal??signal(),
        arguments:JSON.parse(block.arguments),parent:opts.parent});
      const result=Object.freeze(opts.fail?{isError:true,error:{message:'declined'},content:[]}:{isError:false,value,content:[{type:'text',text:'Updated todo list: 0 pending, 0 in progress, 1 completed.'}]});
      assert.equal(await listeners['tools/execute'](exec,async()=>result),result);
      return ()=>listeners['tools/result'](exec,result);
    }
    async function plan(rows,opts={}){
      const text=await request(opts);
      const block=call(todo,opts.id,{todos:opts.args??rows});
      reply([...(opts.before??[]),block,...(opts.after??[])],opts.response);
      const finish=await dispatch(block,opts.value??snapshot(rows),opts);
      if(opts.delay)return finish;
      finish();return text;
    }
    async function source(name,file,text,delay=false){
      const path=join(root,file),block=call(name,undefined,{file_path:path,content:text});
      const lines=text.split('\n').map((text,i)=>({text,number:i+1}));
      const prompt=await request();reply([block]);
      const finish=await dispatch(block,name==='read'?{path,lines,totalLines:lines.length}:{path,after:text,before:null});
      if(delay)return finish;
      finish();return prompt;
    }
    input(resume);
    return {agent,input,preview,request,reply,event,dispatch,plan,source,
      discard:()=>listeners['agent/inbox/discarded']({agent,message}),
      close:()=>listeners['agent/disposed']({agent}),
      end:()=>{event('turn/end',{turn});turn++;step=0;},
      move:()=>{session.header.cwd=join(root,randomUUID());}};
  }
  return window;
}

test('release preserves Q text byte-for-byte and enables its boolean switch',t=>{
  assert.equal(entry,target);
  assert.equal(hash(agreement),'2b0a0014c20ae84c79b192c5768c85e52ccd25d849bcedc204e29101831c7f1c');
  assert.equal(hash(discipline),'fcf790c18603e5c357a6ae90316ce67bb1f9d866708a1d318f0630af6cb21537');
  const patch=readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8');
  assert.match(patch,/^ +designGate: true\s*$/m);assert.doesNotMatch(patch,/gateStudy|todoStudy/);
  for(const x of ['false',0,null])assert.throws(()=>host(t,{designGate:x}),/designGate/);
});

test('ordinary plans, direct transition, delayed insertion and completed snapshots never repeat a delivery',async t=>{
  const w=host(t)();
  assert.equal(w.preview().split('\n').at(-1),agreement);
  await w.plan([other]);assert.equal(w.preview(),agreement);
  await w.plan([other,pending],{after:[call('read')]});
  await w.plan([pending,other]);await w.plan([progress]);
  assert.equal(await w.plan([item('in_progress','private work item'),done]),agreement);
  assert.equal(w.preview(),both);assert.equal(await w.request(),both);w.reply();
  assert.equal(w.preview(),agreement);
  for(const rows of [[done],[],[pending],[done]])assert.equal(await w.plan(rows),agreement);
  assert.equal(w.preview(),agreement);
});

for(const [reason,plans] of Object.entries({
  direct:[[done]],unarmed:[[progress],[done]],deleted:[[pending],[],[done]],renamed:[[pending],[other],[done]],
  duplicate:[[pending],[done,done],[done]],merged:[[item('pending',target+' 并实施')],[done]],
  whitespace:[[pending],[item('completed',target.replace(' ','  '))],[done]],
  lookalike:[[item('pending',target.replace('，',','))],[done]],split:[[item('pending','[GATE]'),item('pending',target.slice(7))],[done]],
}))test(`exact unique snapshot rejects ${reason}`,async t=>{
  const w=host(t)();for(const rows of plans)await w.plan(rows);assert.equal(w.preview(),agreement);
});

for(const [before,after] of [[['read'],[]],[[],['edit']],[['bash'],['write']],[[],[todo]],[[],['subagent']]]){
  test(`undeployed siblings still invalidate completion: ${[...before,todo,...after].join(',')}`,async t=>{
    const w=host(t)();await w.plan([pending]);await w.plan([done],{before:before.map(x=>call(x)),after:after.map(x=>call(x))});
    assert.equal(w.preview(),agreement);await w.plan([done]);assert.equal(w.preview(),agreement);
    await w.plan([pending]);await w.plan([done]);assert.equal(w.preview(),both);
  });
}

test('malformed success invalidates an armed chain and rendered or submitted data alone cannot trigger',async t=>{
  const open=host(t);
  for(const value of [{},{todos:[done]},snapshot([done,item('invalid','bad')]),snapshot([done,item('completed',' ')]),
    {...snapshot([done]),counts:{pending:0,inProgress:0,completed:2}}, {...snapshot([done]),todos:'not a list'}]){
    const w=open();await w.plan([pending]);await w.plan([done],{value});assert.equal(w.preview(),agreement);
    await w.plan([done]);assert.equal(w.preview(),agreement);
  }
  const w=open();await w.plan([pending]);await w.plan([other],{args:[done]});assert.equal(w.preview(),agreement);
});

test('only current top-level successful results with matching IDs count, failed or cancelled calls can retry',async t=>{
  const w=host(t)();await w.plan([pending],{id:'once'});
  for(const opts of [{fail:true},{toolSignal:AbortSignal.abort()},{parent:Symbol()},{response:{interrupted:true}},
    {response:{turn:42}},{response:{step:42}},{id:'once'}]){
    await w.plan([done],opts);assert.equal(w.preview(),agreement);
  }
  await w.request();w.reply([call('read')]);(await w.dispatch(call(),snapshot([done])))();
  assert.equal(w.preview(),agreement);
  const late=await w.plan([done],{delay:true});await w.request();w.reply([]);late();late();
  assert.equal(w.preview(),agreement);await w.plan([done]);assert.equal(w.preview(),both);
});

test('cancelled, rejected and interrupted next steps do not spend discipline, no follow-up tool is necessary',async t=>{
  const w=host(t)();await w.plan([pending]);await w.plan([done]);
  assert.equal(w.preview(),both);assert.equal(w.preview(),both);assert.equal(w.preview({abort:AbortSignal.abort()}),'');
  assert.equal(await w.request({reject:true}),both);
  const ctl=new AbortController();assert.equal(await w.request({abort:ctl.signal}),both);ctl.abort();w.reply();
  assert.equal(await w.request(),both);w.reply([],{interrupted:true});
  assert.equal(await w.request(),both);w.reply();assert.equal(w.preview(),agreement);
});

test('no history reconstruction, no subagents, no cross-window or late cross-generation transfer',async t=>{
  const open=host(t),a=open(),b=open('main',true),child=open('subagent');
  assert.equal(child.preview(),'');a.event('todo/write',snapshot([pending]));await a.plan([done]);assert.equal(a.preview(),agreement);
  await a.plan([pending]);await b.plan([done]);assert.equal(b.preview(),agreement);
  const late=await a.plan([done],{delay:true});a.input();await a.plan([pending]);late();assert.equal(a.preview(),agreement);
  await a.plan([done]);assert.equal(a.preview(),both);assert.equal(b.preview(),agreement);
  a.input();await a.plan([done]);assert.equal(a.preview(),agreement);
  await a.plan([pending]);await a.plan([done]);assert.equal(a.preview(),both);a.end();assert.equal(a.preview(),'');
  a.input();await a.plan([done]);assert.equal(a.preview(),agreement);a.discard();assert.equal(a.preview(),'');
  b.close();assert.equal(b.preview(),'');
});

test('workspace changes revoke pending, in-flight and undelivered states',async t=>{
  const open=host(t);
  for(const phase of ['pending','dispatch','due']){
    const w=open();await w.plan([pending]);
    const late=phase==='dispatch'?await w.plan([done],{delay:true}):null;
    if(phase==='due'){await w.plan([done]);assert.equal(w.preview(),both);}
    w.move();w.preview();late?.();await w.plan([done]);assert.equal(w.preview(),agreement);
  }
});

test('the current tool set controls availability without forfeiting an already earned reminder',async t=>{
  const w=host(t)();assert.doesNotMatch(w.preview({available:false}),/原生计划约定|方案设计纪律/);
  await w.plan([pending],{available:false});await w.plan([done]);assert.equal(w.preview(),agreement);
  await w.plan([pending]);await w.plan([done]);assert.equal(await w.request({available:false}),discipline);
  w.reply();assert.equal(w.preview(),agreement);
});

test('switches independently control the automatic design path',async t=>{
  for(const options of [{designGate:false},{thinkingRules:false},{architectureMode:'off'},{architectureMode:'observe'},{hybridReview:true}]){
    const w=host(t,options)();assert.doesNotMatch(w.preview(),/原生计划约定|方案设计纪律/);
    await w.plan([pending]);await w.plan([done]);assert.doesNotMatch(w.preview(),/原生计划约定|方案设计纪律/);
  }
  const w=host(t,{ruleEvidence:false})();await w.plan([pending]);await w.plan([done]);assert.equal(w.preview(),both);
});

// Compare the entire ordinary evidence section, including source locations and the delivery step.
test('ordinary evidence is delivered on the first eligible request with no Todo, pending, passed, or gate off',async t=>{
  const results=[];
  for(const mode of ['none','pending','passed','disabled']){
    const w=host(t,{designGate:mode!=='disabled'})();
    if(mode==='pending'||mode==='passed')await w.plan([pending]);
    if(mode==='passed'){await w.plan([done]);assert.equal(w.preview(),both);}
    const intro=await w.source('read','services/Tasks.ts',`export function load(){return fetch('/tasks')}`);
    assert.equal(intro.includes(discipline),mode==='passed');
    const before=await w.source('write','ui/Panel.tsx',`export function Panel(){return fetch('/tasks')}`);
    assert.doesNotMatch(before,/Sidecar 增量证据/);
    const after=w.preview();assert.match(after,/Sidecar 增量证据/);assert.match(after,/Panel\.tsx:1.*Tasks\.ts:1/);
    assert.equal(after.includes(agreement),mode!=='disabled');
    results.push(after.split('\n').filter(line=>line!==agreement).join('\n'));
    assert.equal(await w.source('read','another.ts','export const x=1'),after);
    assert.doesNotMatch(w.preview(),/Sidecar 增量证据/);
  }
  assert.equal(new Set(results).size,1);
});

test('late ordinary evidence and the design reminder coexist and have independent consumption',async t=>{
  const w=host(t)();await w.plan([pending]);
  await w.source('read','services/Tasks.ts',`export function load(){return fetch('/tasks')}`);
  const written=await w.source('write','ui/Panel.tsx',`export function Panel(){return fetch('/tasks')}`,true);
  const completed=await w.plan([done],{delay:true});
  assert.equal(w.preview(),agreement);written();
  const evidence=w.preview();assert.match(evidence,/Panel\.tsx:1.*Tasks\.ts:1/);assert.ok(evidence.endsWith(agreement));
  completed();const combined=evidence+'\n'+discipline;
  assert.equal(w.preview(),combined);assert.equal(await w.source('read','another.ts','export const x=1'),combined);
  assert.equal(w.preview(),agreement);
});

test('old assistant events, long tool histories and cancelled dispatch cannot replay another input',async t=>{
  const w=host(t)();const id='replayed';await w.plan([pending],{id});
  for(let i=0;i<150;i++)await w.plan([progress]);
  await w.plan([done],{id});assert.equal(w.preview(),agreement);
  const ctl=new AbortController();const finish=await w.plan([done],{toolSignal:ctl.signal,delay:true});
  ctl.abort();finish();assert.equal(w.preview(),agreement);
  w.input();w.reply([call(todo,'old')]);(await w.dispatch(call(todo,'old'),snapshot([pending])))();
  await w.plan([done]);assert.equal(w.preview(),agreement);
  await w.plan([pending]);await w.plan([done]);assert.equal(w.preview(),both);
});
