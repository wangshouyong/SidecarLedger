// Offline simulation only, outside the original 60. The old real-host script
// and its original assertions are preserved in the 0.22.0 study archive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { host, service, panel, api, ui, fixed } from './offline-host.mjs';

test('offline smoke uses the packaged defaults, observes the delegated edit and delivers its bypass once',async t=>{
  const patch=readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8');
  const options=Object.fromEntries([...patch.matchAll(/^ {8}(\w+): (\w+)\s*$/gm)].map(([,k,v])=>[k,v==='true'?true:v==='false'?false:v]));
  assert.deepEqual(options,{architectureMode:'assist',thinkingRules:true,designGate:true,ruleEvidence:true,nativeDiscovery:'guided'});
  const {open,clean}=host(t,options),w=open();
  const files=new Map([[resolve(service),api],[resolve(panel),fixed]]);
  const read=file=>w.source('read',file,files.get(resolve(file)));
  assert.match((await read(service)).prompt,/^开发意图/);
  assert.doesNotMatch((await read(panel)).prompt,/开发意图|Sidecar 增量证据/);
  const path=resolve(panel), old_string='load()', new_string="fetch('/tasks')";
  const edit=await w.send('edit',{file_path:path,old_string,new_string},{path,before:fixed,after:ui},{
    onExecute({arguments:args}){
      assert.equal(files.get(args.file_path),fixed);
      files.set(args.file_path,files.get(args.file_path).replace(args.old_string,args.new_string));
    }
  });
  assert.doesNotMatch(edit.prompt,/Sidecar 增量证据/);
  assert.equal(files.get(path),ui);
  const result=await read(panel);
  assert.match(result.prompt,/Sidecar 增量证据/);assert.match(result.prompt,/Panel\.tsx:1.*Tasks\.ts:1/);
  assert.doesNotMatch(result.prompt,/开发意图|独立旁路/);
  assert.doesNotMatch(w.preview(),/Sidecar 增量证据/);
  w.end();assert.equal(w.preview(),'');clean();
});
