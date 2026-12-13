'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const script = path.resolve(__dirname, '../../scripts/redo-dispatch.js');
const id = '01M9QYW4XSG9YYVZ8RDM9Q79Y0';
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-test-'));
  const fleet = path.join(dir, 'fleet'), dispatch = path.join(dir, 'dispatch');
  fs.writeFileSync(fleet, `#!/usr/bin/env node\nconsole.log('warning'); console.log(JSON.stringify({body:'task body',result:'Subject: repo@abcdef1234567890\\nfailed output: test broke',comments:[{tag:'ruling',text:'fix the regression',created_at:'2026-01-01T00:00:00Z'}]}));\n`, {mode:0o755});
  fs.writeFileSync(dispatch, `#!/usr/bin/env node\nconst fs=require('fs'); const a=process.argv.slice(2), d=process.env.TEST_DIR; fs.appendFileSync(d+'/calls',JSON.stringify(a)+'\\n'); fs.copyFileSync(a[a.indexOf('--prompt-file')+1],d+'/brief'); const n=fs.readFileSync(d+'/calls','utf8').trim().split('\\n').length; console.log(JSON.stringify({status:n===1||process.env.BOTH_FAIL?'failure':'committed',commit:n===1||process.env.BOTH_FAIL?null:'abc123'}));\n`, {mode:0o755});
  return {dir, env:{...process.env, FLEET_BIN:fleet, DISPATCH_HETERO:dispatch, AUTOPILOT_STATE_DIR:dir, TEST_DIR:dir}};
}
function run(env, extra=[]) { return spawnSync(process.execPath,[script,'--task',id,'--repo-root','/tmp/clone',...extra],{env,encoding:'utf8',timeout:5000}); }
test('brief, base and fallback model', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run(env); assert.equal(r.status,0,r.stderr); const out=JSON.parse(r.stdout);
  assert.deepEqual(out.attempts.map(a=>a.model),['qwen4-a3b','qwen-local']); assert.equal(out.attempts[1].status,'committed');
  const calls=fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls[0][calls[0].indexOf('--base')+1],'abcdef1234567890');
  assert.equal(calls[1][calls[1].indexOf('--effort')+1],'medium');
  const brief=fs.readFileSync(path.join(dir,'brief'),'utf8'); assert.match(brief,/fix the regression/); assert.match(brief,/failed output: test broke/); assert.match(brief,/task body/);
});
test('fallback is attempted even when both attempts fail', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run({...env,BOTH_FAIL:'1'}); assert.equal(r.status,0,r.stderr); assert.equal(JSON.parse(r.stdout).attempts.length,2);
});
test('detach returns pid and log immediately', t => {
  const {dir,env}=setup();
  const r=run(env,['--detach']); assert.equal(r.status,0,r.stderr); const out=JSON.parse(r.stdout); assert.ok(out.pid>0); assert.ok(out.log.startsWith(dir));
  // Wait for the detached child to finish before deleting its isolated fixtures.
  const deadline=Date.now()+4000; while(Date.now()<deadline) { if(fs.existsSync(out.log) && fs.readFileSync(out.log,'utf8').includes('ended_at_ms')) break; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20); }
  assert.match(fs.readFileSync(out.log,'utf8'),/ended_at_ms/); fs.rmSync(dir,{recursive:true,force:true});
});
