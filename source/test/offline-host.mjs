// Event fixture only. No host process, tool implementation, model, or service is loaded.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { apply } from '../development.js';

export const api = `export function load(){return fetch('/tasks')}`;
export const ui = `export function Panel(){return fetch('/tasks')}`;
export const service = 'services/Tasks.ts', panel = 'ui/Panel.tsx';
export const fixed = `export function Panel(){return load()}`;
export const legacy = {refactorPreference:'exploratory',routePolicy:'cost',focusedReview:true,
  deliveryReview:true,continuity:true,preflightCards:true,proactiveCards:true,nativeDiscovery:'auto'};
const freshSignal=()=>new AbortController().signal;
const denyText=/独立旁路|兼容状态机|已读文件有历史未决|sidecar_(?:route_choice|retirement|acceptance)|project_decisions|private (?:goal|source|command)/;

export function host(t, options={}, cwd=process.cwd()) {
  const events=new Map(), sections=[], calls=[], disposers=[];
  const denied=name=>(...args)=>{calls.push([name,args[0]?.name??args[0]]);};
  const ctx={
    on(name,fn){assert.ok(!events.has(name),name);events.set(name,fn);},
    systemPrompt:{section:s=>sections.push(s)},effect:f=>disposers.push(f()),
    tools:{register:denied('register'),execute:denied('execute'),get:denied('get'),
      executable(name,scope,set){if(name!=='todo_write')calls.push(['executable',name]);return set?.view(scope).get(name);}},
    get:denied('service'),logger:()=>({warn:denied('warn'),error:denied('error')})
  };
  const clean=()=>assert.deepEqual(calls,[],'no model/service lookup, active tools, session mutation, history access or errors');
  t.after(()=>{for(const dispose of disposers.splice(0))dispose?.();clean();});
  apply(ctx,{architectureMode:'assist',...options});
  assert.equal(sections.length,1);
  assert.equal(sections[0].name,'sidecar-ledger:evidence');
  assert.equal(sections[0].interpolate,false);
  assert.deepEqual([...events.keys()].sort(),['agent/disposed','agent/inbox/claimed','agent/inbox/discarded',
    'agent/inbox/inserted','agent/pre-step','session/event','tools/execute','tools/result']);
  clean();
  function open({id=randomUUID(),origin='main',text='private goal',claimOnly=false}={}){
    const session={header:{cwd,origin},append:denied('append'),get log(){calls.push(['log']);return [];}};
    const agent={id,session};
    let turn=1, step=0;
    const message=(id=randomUUID())=>({id,source:{kind:'user'},content:[{type:'text',text}]});
    const inbox=(what,message,n=turn)=>events.get(`agent/inbox/${what}`)({agent,message,turn:n});
    function input(m=message(),n=turn){turn=n;inbox('inserted',m);inbox('claimed',m);return m;}
    const first=message();
    if(claimOnly)inbox('claimed',first);else input(first);
    const toolSet={view:scope=>new Map(scope===agent?[['todo_write',{name:'todo_write'}]]:[])};
    function preview(signal=freshSignal(),currentSet=toolSet){
      const value=sections[0].text({scope:agent,toolSet:currentSet,signal});
      assert.doesNotMatch(value,denyText);clean();return value;
    }
    const event=(type,data)=>events.get('session/event')(session,{type,data});
    async function request({signal=freshSignal(),reject=false}={}){
      const prompt=preview(signal),result={kind:reject?'reject':'enter',messages:[],startsRequestSeries:true};
      const payload={agent,turn,step:++step,signal,messages:[],modelSelection:{provider:'offline',model:'test'}};
      let count=0;
      assert.equal(await events.get('agent/pre-step')(payload,async()=>{count++;return result;}),result);
      assert.equal(count,1);return prompt;
    }
    function reply(blocks=[],extra={}){event('assistant/message',{turn,step,message:{role:'assistant',content:blocks},...extra});}
    async function dispatch(name,args,value,{id=randomUUID(),signal=freshSignal(),isError=false,parent,delay=false,onExecute}={}){
      const exec=Object.freeze({name,toolSet,agent,callId:id,rootCallId:id,token:Symbol(),arguments:Object.freeze(args),signal,parent});
      const result=Object.freeze({isError,value,content:[]});
      let count=0;
      assert.equal(await events.get('tools/execute')(exec,async()=>{count++;onExecute?.(exec);return result;}),result);
      assert.equal(count,1,'the original tool must execute once, even on a failing receipt');
      const finish=()=>events.get('tools/result')(exec,result);
      if(!delay)finish();clean();return finish;
    }
    async function send(name,args,value,opts={}){
      const id=opts.id??randomUUID(), prompt=await request();
      reply([{type:'tool-call',id,name,arguments:JSON.stringify(args)}]);
      const finish=await dispatch(name,args,value,{...opts,id});
      return {prompt,finish};
    }
    function source(name,file,body,before,opts={}){
      const path=resolve(agent.session.header.cwd,file);
      if(name==='read'){
        const lines=body.split('\n').map((text,i)=>({number:i+1,text}));
        return send(name,{file_path:path},{path,lines,totalLines:lines.length},opts);
      }
      const args=name==='edit'?{file_path:path,old_string:before,new_string:body}:{file_path:path,content:body};
      return send(name,args,{path,before,after:body},opts);
    }
    function verify(code=1,opts={}){return send('pwsh',{command:'node --test'},{exitCode:code},opts);}
    const unbound=()=>sections[0].text({scope:agent,signal:freshSignal()});
    return {agent,message,first,inbox,input,preview,unbound,tools:ctx.tools,request,reply,dispatch,send,source,verify,
      replace:(type='user/message')=>events.get('session/event')(session,{type,
        data:type==='user/message'?first:{turn,step,message:{role:'system',content:[]}},surfaceOp:{op:'replace',startSeq:1,endSeq:2}}),
      change:dir=>{session.header.cwd=dir;event('working-directory/change',{cwd:dir});},
      end:(n=turn)=>event('turn/end',{turn:n}),close:()=>events.get('agent/disposed')({agent})};
  }
  return {open,clean};
}
