import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { host, service, api, panel, ui, fixed } from './offline-host.mjs';
import { agreement, discipline, entry } from '../gate-prompts.js';
import { createIntentGuide } from '../intent.js';

const silent={thinkingRules:false};
const sha=s=>createHash('sha256').update(s).digest('hex');
const before=`export function choose(x){return x}`;
const first=`export function choose(x){if(x.a)return x.b;return x}`;
const second=`export function choose(x){if(x.a)return x.b;if(x.c)return x.d;return x}`;
const file='src/choice.ts';
const stack=/补丁叠加/;
const failed=/连续失败/;
function todo(w,status){
  const todos=[{content:entry,status}];
  return w.send('todo_write',{todos},{todos,counts:{pending:+(status==='pending'),inProgress:0,completed:+(status==='completed')}});
}

test('intent, GATE protocol and controller retain their exact release bytes',()=>{
  assert.equal(sha(createIntentGuide().prompt()),'e455bfc6fb4a23d58dee6f730691b7c8703a1fdc7fb3e6f927d232ea18ac7dbc');
  for(const [name,digest] of Object.entries({
    'intent.js':'16a946ffc4b2b1d89960a2c0ecd253bcfbe585cb6068c998f3754beef73ccd2b',
    'gate.js':'8bcc08ac30c7849292bc03372e5d5233c7d4236fbf9d41bc6ba06e50b6e2baef',
    'gate-prompts.js':'e01b12975fd0281b0afd2113be3c7cb16d22603af719fd576b1f258620e3fd24'
  }))assert.equal(sha(readFileSync(new URL('../'+name,import.meta.url))),digest,name);
});

test('a global Todo cannot arm an unbound step, a real step tool set still enables the agreement',async t=>{
  const {open}=host(t), w=open({id:'same',claimOnly:true});
  const executable=w.tools.executable;
  w.tools.executable=(name,scope,set)=>set?executable(name,scope,set):{name};
  assert.equal(w.unbound(),createIntentGuide().prompt());
  assert.equal(w.preview(undefined,{view:()=>new Map()}),createIntentGuide().prompt());
  assert.equal(w.preview(),createIntentGuide().prompt()+'\n'+agreement);
  delete w.tools.executable;
  assert.equal(w.preview(),createIntentGuide().prompt());
  w.tools.executable=executable;
  await todo(w,'pending');await todo(w,'completed');assert.equal(w.preview(),agreement+'\n'+discipline);
  assert.equal(w.unbound(),discipline);
  w.close();w.inbox('claimed',w.first);assert.equal(w.preview(),'');
  assert.equal(open({id:'same'}).preview(),createIntentGuide().prompt()+'\n'+agreement);
});

test('a late write cannot undo another window’s repair of the same file, a fresh receipt still counts',async t=>{
  const {open}=host(t,silent),a=open({claimOnly:true}),b=open({claimOnly:true});
  await a.source('read',service,api);
  const old=await a.source('edit',panel,ui,fixed,{delay:true});
  await b.source('edit',panel,fixed,ui);
  old.finish();old.finish();
  assert.doesNotMatch(a.preview(),/Panel\.tsx|直连与封装匹配/);
  assert.doesNotMatch(b.preview(),/Panel\.tsx|直连与封装匹配/);
  await a.source('edit',panel,ui,fixed);
  assert.match(a.preview(),/Panel\.tsx:1.*Tasks\.ts:1/);
  assert.doesNotMatch(b.preview(),/Panel\.tsx|直连与封装匹配/);
});

test('seen insertions, claims, discards and old turn ends never replace the current input',async t=>{
  const w=host(t).open();
  const intro=w.preview();assert.match(intro,/开发意图/);
  await todo(w,'pending');
  for(const action of ['inserted','claimed'])w.inbox(action,w.first);
  assert.equal(w.preview(),agreement);
  await todo(w,'completed');assert.equal(w.preview(),agreement+'\n'+discipline);
  const second=w.input(w.message(),2);assert.equal(w.preview(),intro);
  await todo(w,'pending');
  for(const action of ['inserted','claimed','discarded'])w.inbox(action,w.first,1);
  w.inbox('claimed',w.message(),1);w.end(1);
  assert.equal(w.preview(),agreement);
  await todo(w,'completed');assert.equal(w.preview(),agreement+'\n'+discipline);
  w.end(2);w.inbox('claimed',second,2);w.inbox('inserted',second);w.inbox('claimed',w.message(),1);
  assert.equal(w.preview(),'');
});

test('claim-only resume rejects a completed turn and non-user input without consulting history',async t=>{
  const w=host(t).open({claimOnly:true});
  assert.match(w.preview(),/开发意图/);await todo(w,'completed');assert.equal(w.preview(),agreement);
  w.end();w.inbox('claimed',w.message(),1);assert.equal(w.preview(),'');
  w.inbox('claimed',{...w.message(),source:{kind:'tool'}},2);assert.equal(w.preview(),'');
  w.inbox('claimed',w.message(),2);assert.match(w.preview(),/开发意图/);
});

test('surface replacement disarms GATE, late source results and in-memory input replay',async t=>{
  const w=host(t).open();
  await w.source('read',service,api);const late=await w.source('write',panel,ui,undefined,{delay:true});
  await todo(w,'pending');await todo(w,'completed');assert.ok(w.preview().endsWith(discipline));
  w.replace();late.finish();assert.equal(w.preview(),'');
  w.inbox('claimed',w.first);w.inbox('inserted',w.first);assert.equal(w.preview(),'');
  w.input();await todo(w,'completed');assert.equal(w.preview(),agreement);
});

test('an unclaimed input cannot consume the old turn, collect failures or accept delayed results before claim',async t=>{
  const w=host(t).open();await todo(w,'pending');
  await w.source('edit',file,first,before);await w.verify();
  const stale=await w.verify(1,{delay:true});
  const pending=w.message();w.inbox('inserted',pending,2);
  assert.equal(w.preview(),'');
  await w.source('read',service,api);await w.source('edit',file,second,first);await w.verify();
  await todo(w,'completed');assert.equal(w.preview(),'');
  const unclaimed=await w.source('read',service,api,undefined,{delay:true});
  w.end(1);assert.equal(w.preview(),'');w.input(pending,2);
  assert.match(w.preview(),/^开发意图/);assert.ok(w.preview().endsWith(agreement));
  stale.finish();unclaimed.finish();await w.source('write',panel,ui);
  await w.verify();assert.equal(w.preview(),agreement);
  await todo(w,'completed');assert.equal(w.preview(),agreement);
  await w.verify();assert.match(w.preview(),failed);
});

test('ordinary system prompt replacement preserves ongoing GATE and evidence',async t=>{
  const w=host(t).open();await todo(w,'pending');w.replace('system/message');
  await w.source('read',service,api);await w.source('write',panel,ui);
  const hint=w.preview();assert.match(hint,/Panel\.tsx/);w.replace('system/message');assert.equal(w.preview(),hint);
  await todo(w,'completed');assert.equal(w.preview(),agreement+'\n'+discipline);
});

test('directory A to B to A invalidates state even with no assembly between the changes',async t=>{
  const w=host(t).open();await todo(w,'pending');
  await w.source('edit',file,first,before);await w.verify();
  const late=await w.source('read',service,api,undefined,{delay:true});
  w.change(resolve('another'));w.change(process.cwd());late.finish();
  await w.source('write',panel,ui);await w.source('edit',file,second,first);await w.verify();
  assert.equal(w.preview(),agreement);await todo(w,'completed');assert.equal(w.preview(),agreement);
});

test('the fourth distinct row waits for a later step, previews, rejection and cancellation spend none',async t=>{
  const w=host(t,silent).open();
  await w.source('read',service,api);
  for(let n=1;n<=4;n++){
    const path=resolve(`ui/Panel${n}.tsx`);
    await w.dispatch('write',{file_path:path,content:ui},{path,after:ui,before:null});
  }
  const text=w.preview();assert.match(text,/Sidecar 增量证据.*不授权删除/);
  assert.equal(text.split('\n').length,4);
  assert.equal(await w.request({reject:true}),text);
  await w.dispatch('read',{},{},{parent:Symbol()});assert.equal(w.preview(),text);
  const controller=new AbortController();assert.equal(await w.request({signal:controller.signal}),text);
  controller.abort();await w.dispatch('read',{},{},{isError:true});assert.equal(w.preview(),text);
  assert.equal((await w.source('read','src/placeholder.ts','export const value=1')).prompt,text);
  const next=w.preview();assert.match(next,/Sidecar 增量证据/);assert.equal(next.split('\n').length,2);
  assert.deepEqual((text+'\n'+next).match(/Panel\d\.tsx:1/g).sort(),[1,2,3,4].map(n=>`Panel${n}.tsx:1`));
  await w.source('read','src/other.ts','export const other=2');assert.equal(w.preview(),'');
});

test('search locations stay provisional until a matching source receipt, with no implicit search',async t=>{
  for(const nativeDiscovery of [undefined,'off','guided','auto']){
    const w=host(t,{...silent,nativeDiscovery}).open();
    const hit={path:resolve(service),lineNumber:12,line:"fetch('/tasks') // private source"};
    await w.send('grep',{pattern:'/tasks'},{matches:[hit,hit,{...hit,path:resolve('../outside.ts')},{...hit,path:resolve('src/secret.ts')}]});
    assert.equal(w.preview(),'');await w.source('write',panel,ui);
    const candidate=w.preview();
    if(nativeDiscovery==='auto'||nativeDiscovery==='guided'){
      assert.match(candidate,/候选位置 .*Tasks\.ts:12/);assert.equal(candidate.match(/Tasks\.ts/g).length,1);
      assert.doesNotMatch(candidate,/直连与封装匹配|outside|secret|private source|fetch/);
    }else assert.equal(candidate,'');
    await w.source('read',service,api);
    assert.match(w.preview(),/Panel\.tsx:1.*Tasks\.ts:1/);
    assert.doesNotMatch(w.preview(),/候选位置|Tasks\.ts:12/);
  }
});

test('glob candidates require a matching change and disappear on restore or evidence shutdown',async t=>{
  for(const ruleEvidence of [true,false]){
    const w=host(t,{...silent,nativeDiscovery:'guided',ruleEvidence}).open();
    await w.send('glob',{pattern:'*.ts'},{paths:[resolve('src/CartManager.ts'),resolve('src/Other.ts')]});
    assert.equal(w.preview(),'');
    await w.source('write','src/Dashboard.ts','export class CartStore { add(){} }');
    if(ruleEvidence)assert.match(w.preview(),/候选位置 src\/CartManager\.ts/);else assert.equal(w.preview(),'');
    await w.dispatch('pwsh',{command:'git restore src/Dashboard.ts'},{exitCode:0});assert.equal(w.preview(),'');
  }
});

test('only static new and old consumers drive retirement, which retracts on migration',async t=>{
  const w=host(t,silent).open();
  const old=`import {save} from '../services/profile';\nfunction show(x){return save(x)}`;
  const next=`import {write} from '../db/users';\nfunction show(x){return write(x)}`;
  const consumer=`import {save} from './services/profile'`;
  await w.source('read','src/services/profile.ts','export function save(x){return x}');
  await w.source('read','src/feature.ts',consumer);
  await w.source('edit','src/views/Page.ts',next,old);
  const hint=w.preview();assert.match(hint,/新旧入口并存.*Page\.ts:2.*profile\.ts:1.*feature\.ts:1/);
  assert.match(hint,/调用或导入替换/);assert.match(hint,/直连与封装匹配/);
  await w.dispatch('edit',{file_path:resolve('src/feature.ts')},{path:resolve('src/feature.ts'),before:consumer,after:`import {write} from './db/users'`});
  assert.doesNotMatch(w.preview(),/新旧入口并存/);
});

test('different inputs, directories, agent disposal and restore cannot inherit patch or failure counters',async t=>{
  for(const change of ['input','directory','close','end','discard','restore','replace']){
    const {open}=host(t,silent);let w=open();
    await w.source('edit',file,first,before);await w.verify();
    if(change==='directory')w.agent.session.header.cwd=resolve('other');
    else if(change==='close'){w.close();w=open({id:w.agent.id});}
    else if(change==='restore')await w.send('pwsh',{command:'git restore src/choice.ts'},{exitCode:0});
    else{
      if(change==='end')w.end();if(change==='discard')w.inbox('discarded',w.first);if(change==='replace')w.replace();
      w.input(w.message(),2);
    }
    await w.source('edit',file,second,first);await w.verify();
    assert.doesNotMatch(w.preview(),/补丁叠加|连续失败/,change);
    await w.verify();assert.match(w.preview(),failed,change);
  }
});

test('a single input emits patch and failure evidence once and ruleEvidence controls both',async t=>{
  for(const ruleEvidence of [true,false]){
    const w=host(t,{...silent,ruleEvidence}).open();
    await w.source('edit',file,first,before);await w.source('edit',file,second,first);
    assert.equal(stack.test(w.preview()),ruleEvidence);
    await w.verify();assert.doesNotMatch(w.preview(),/补丁叠加|连续失败/);
    await w.verify();assert.equal(failed.test(w.preview()),ruleEvidence);
    await w.verify();assert.doesNotMatch(w.preview(),/补丁叠加|连续失败/);
    w.end();assert.equal(w.preview(),'');
  }
});

test('a concurrent write in another window invalidates patch and failure evidence without importing source',async t=>{
  const {open}=host(t,silent), a=open(), b=open();
  await a.source('edit',file,first,before);await a.source('edit',file,second,first);
  assert.match(a.preview(),stack);
  await a.verify();await a.verify();assert.match(a.preview(),failed);
  await b.source('write',file,fixed);assert.doesNotMatch(a.preview(),/补丁叠加|连续失败/);
  assert.doesNotMatch(b.preview(),/补丁叠加|连续失败/);
});
