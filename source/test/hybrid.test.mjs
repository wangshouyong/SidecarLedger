// The original hybrid-only assertions are archived with 0.22.0. H36–H43 use the
// corresponding baseline scenarios to enforce the current public contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { host, api, ui, service, panel, fixed, legacy } from './offline-host.mjs';
import { agreement } from '../gate-prompts.js';
import * as architecture from '../architecture.js';
import * as index from '../core/architecture-index.mjs';
import { createDiscovery } from '../native-discovery.js';
import { inject } from '../development.js';

const passive={...legacy,designGate:false};
async function bypass(t,options=passive){
  const w=host(t,options).open();
  await w.source('read',service,api);
  await w.source('write',panel,ui);
  return w;
}

test('H36 read, no-op, unrelated change, secret and removed import stay local',async t=>{
  const w=host(t,passive).open();
  await w.source('read',service,api);
  await w.source('read',panel,ui);
  await w.source('edit',panel,ui,ui);
  const long=ui+'\n'.repeat(10)+'const a=1';
  await w.source('read','ui/Other.tsx',long);
  await w.source('edit','ui/Other.tsx',long.replace('a=1','a=2'),long);
  await w.source('write','ui/Secret.tsx',ui+`\nconst apiKey='should stay private'`);
  assert.doesNotMatch(w.preview(),/Secret\.tsx|should stay private|apiKey/);
  await w.source('read','src/use.ts',`import {run} from './run.ts'; run()`);
  await w.source('edit','src/run.ts','export const next=2','export const run=1');
  assert.match(w.preview(),/移除后仍有引用.*run\.ts:1.*use\.ts:1/);
});

test('H37 real AST bypass is incremental, one shot, and never calls a second model',async t=>{
  const w=await bypass(t);
  const hint=w.preview();assert.match(hint,/Panel\.tsx:1.*Tasks\.ts:1/);
  assert.equal(w.preview(),hint);
  assert.equal((await w.source('read','src/Other.ts','export const other=1')).prompt,hint);
  assert.equal(w.preview(),'');
  let prior=ui;
  for(const n of [2,3]){
    const after=ui.replace('Panel','Panel'+n);
    await w.source('edit',panel,after,prior);prior=after;
    assert.equal(w.preview(),'');
  }
});

test('H38 no reasoning negotiation, model service, fenced model response or review API',async t=>{
  assert.ok(!inject.some(name=>/model|llm/i.test(name)));
  assert.equal(existsSync(new URL('../hybrid-review.js',import.meta.url)),false);
  const observer=architecture.createObserver(process.cwd());t.after(()=>observer.close());
  for(const name of ['reviewEvidence','onReview','mergeCandidates','awaitVerification'])assert.ok(!(name in observer));
  const w=await bypass(t);
  w.reply([{type:'text',text:'```json\n{"angle":"boundary","exception":"contract","lines":[1,1]}\n```'}]);
  assert.doesNotMatch(w.preview(),/boundary|contract|独立旁路/);
});

test('H39 a repair retracts previously previewed evidence',async t=>{
  const w=await bypass(t);
  assert.match(w.preview(),/Panel\.tsx:1.*Tasks\.ts:1/);
  await w.dispatch('edit',{file_path:panel},{path:join(process.cwd(),panel),before:ui,after:fixed});
  assert.equal(w.preview(),'');
});

test('H40 stale and cancelled receipts cannot recreate a repaired hint',async t=>{
  const w=await bypass(t), ctl=new AbortController();
  const late=await w.source('read',panel,ui,undefined,{delay:true});
  const cancelled=await w.source('read',panel,ui,undefined,{delay:true,signal:ctl.signal});
  await w.source('edit',panel,fixed,ui);
  ctl.abort();cancelled.finish();late.finish();assert.equal(w.preview(),'');
});

test('stale before image or late successful write after cancellation discloses lost coverage exactly once',async t=>{
  for(const kind of ['stale-before','late-write']){
    const w=await bypass(t), ctl=new AbortController();
    if(kind==='stale-before'){
      for(const n of [2,3])await w.source('edit',panel,ui.replace('Panel','Panel'+n),ui);
    }else{
      const late=await w.source('read',panel,ui,undefined,{delay:true});
      const cancelled=await w.source('write',panel,ui,undefined,{delay:true,signal:ctl.signal});
      await w.source('edit',panel,fixed,ui);
      ctl.abort();cancelled.finish();late.finish();
    }
    const gap='Sidecar 检查范围。部分源码未完成检查，当前未命中不能视作已排除风险。';
    assert.equal(w.preview(),gap);
    assert.equal((await w.source('read','src/Other.ts','export const other=1')).prompt,gap);
    assert.equal(w.preview(),'');
  }
});

test('H41 retired model outcomes and old overrides cannot inject advice or trigger active actions',async t=>{
  for(const hybridReview of [true,false]){
    const w=await bypass(t,{...passive,hybridReview});
    const expected=w.preview();
    if(hybridReview)assert.equal(expected,'');else assert.match(expected,/Panel\.tsx/);
    for(const text of ['null','{"lines":[99,1]}','{"angle":','不可用','超时']){
      w.reply([{type:'text',text}]);assert.equal(w.preview(),expected);
    }
    await wait(410);assert.equal(w.preview(),expected);
  }
});

test('H42 failure signal starts on the second distinct failure and clears on success',async t=>{
  const w=host(t,passive).open();
  await w.source('edit',panel,'export const value=2','export const value=1');
  const first=await w.verify();assert.equal(w.preview(),'');
  first.finish();assert.equal(w.preview(),'');
  await w.verify();assert.match(w.preview(),/连续失败/);
  await w.dispatch('pwsh',{command:'node --test'},{exitCode:0});
  assert.equal(w.preview(),'');
  await w.verify();assert.equal(w.preview(),'');
  await w.verify();assert.match(w.preview(),/连续失败/);
});

test('H43 legacy settings never open a ledger or register cards, isolate sessions and clear on end',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ledger-test-'));
  t.after(()=>{assert.ok(root.startsWith(join(tmpdir(),'ledger-test-')));rmSync(root,{recursive:true,force:true});});
  // This sentinel is ordinary text created by the test. Never point to a real profile.
  const marker=join(root,'legacy.sqlite');writeFileSync(marker,'private history');
  for(const hybridReview of [true,false]){
    const {open,clean}=host(t,{...legacy,hybridReview,stateDir:root},root);
    const w=open(), child=open({origin:'subagent'});
    assert.equal(child.preview(),'');
    await w.source('read',service,api);await w.source('read',panel,'export function Panel(){}');
    await w.source('write',panel,ui);clean();
    await wait(410);clean();assert.equal(child.preview(),'');
    if(hybridReview)assert.equal(w.preview(),'');else assert.match(w.preview(),/Panel\.tsx:1.*Tasks\.ts:1/);
    await w.source('write',panel,ui.replace('Panel','Panel2'));w.end();
    await wait(400);clean();assert.equal(w.preview(),'');
    assert.deepEqual(readdirSync(root),['legacy.sqlite']);assert.equal(readFileSync(marker,'utf8'),'private history');
  }
});

test('the plugin ships no decision, acceptance, ledger, scanning or active-action paths',()=>{
  const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
  const manifest=JSON.parse(read('package.json'));
  for(const path of ['hybrid-review.js','HYBRID.md','global-choice.js','route-review.js','project-notes.js',
    'retirement.js','suggestions.js','acceptance.js','delivery.js','scan.mjs','core/route-policy.mjs',
    'core/ledger-store.mjs','core/ledger-policy.mjs','core/sidecar-ledger.mjs']){
    assert.ok(!manifest.files.includes(path),path);
    assert.equal(existsSync(new URL('../'+path,import.meta.url)),false,path);
  }
  for(const path of manifest.files.filter(name=>/\.(m?js|cjs)$/.test(name)&&name!=='core/syntax.bundle.cjs')){
    const code=read(path);
    assert.doesNotMatch(code,/\b(?:project_decisions|sidecar_route_choice|sidecar_acceptance|sidecar_retirement|ask_user_question|DatabaseSync|sqlite3?|stateDir|recordAttempt|createHybrid|inspectArchitecture)\b/i,path);
    assert.doesNotMatch(code,/\btools\s*\.\s*(?:execute|register)\s*\(|\b(?:stream|resolveModelInfo|writeFileSync|mkdirSync|appendFileSync|readdirSync|readFileSync|createWriteStream)\s*\(|node:(?:child_process|net|https?|fs\/promises)/,path);
  }
  for(const key of ['inspectArchitecture','readDocument','entryBindings','previewRisk'])assert.ok(!(key in index));
  assert.ok(!('recordAttempt' in architecture));
  const native=createDiscovery(process.cwd(),new Map());assert.ok(!('prepare' in native));native.close?.();
});

test('compatible switches keep retired settings inert and preserve the guide-only branch',async t=>{
  for(const key of ['thinkingRules','designGate','ruleEvidence','hybridReview']){
    for(const value of ['false',0,null])assert.throws(()=>host(t,{[key]:value}),new RegExp(key));
  }
  for(const key of ['architectureMode','nativeDiscovery'])assert.throws(()=>host(t,{[key]:'invalid'}),new RegExp(key));
  for(const architectureMode of [undefined,'observe','off']){
    const w=await bypass(t,{...legacy,architectureMode});assert.equal(w.preview(),'');
  }
  const w=host(t,{...legacy,hybridReview:true,ruleEvidence:false}).open();
  assert.match(w.preview(),/^开发意图/);assert.ok(w.preview().endsWith(agreement));
  await w.source('read',service,api);await w.source('write',panel,ui);assert.equal(w.preview(),agreement);
});
