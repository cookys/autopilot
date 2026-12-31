'use strict';
require('../../scripts/lib/test-tmp').isolateTmp('rd-');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const script = path.resolve(__dirname, '../../scripts/redo-dispatch.js');
const id = '01M9QYW4XSG9YYVZ8RDM9Q79Y0';
function setup() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'redo-test-'));
  const fleet = path.join(dir, 'fleet'), dispatch = path.join(dir, 'dispatch'), resolve = path.join(dir, 'resolve');
  fs.writeFileSync(fleet, `#!/usr/bin/env node\nconst fs=require('fs'); const a=process.argv.slice(2);\nif(process.env.TEST_DIR) fs.appendFileSync(process.env.TEST_DIR+'/fleet-calls', JSON.stringify(a)+'\\n');\nif(process.env.FLEET_FAIL_ALL){process.exit(1)}\nif(process.env.FLEET_FAIL_FIRST && !a.includes('--offline')){process.exit(1)}\nlet doc={body:'task body',result:'Subject: repo@abcdef1234567890\\nfailed output: test broke',comments:[{tag:'ruling',text:'fix the regression',created_at:'2026-01-01T00:00:00Z'}]};\nif(process.env.HETERO_REPO) doc.body='task body\\n'+JSON.stringify({schema:1,kind:'hetero_dispatch',repo:process.env.HETERO_REPO});\nif(process.env.DESC_REPO) doc.description=JSON.stringify({schema:1,kind:'hetero_dispatch',repo:process.env.DESC_REPO});\nif(process.env.BRANCH_TEXT){doc={comments:[{text:process.env.BRANCH_TEXT}]}}\nif(process.env.TASK_STATE) doc.state=process.env.TASK_STATE;\nif(process.env.TASK_NESTED) doc={task:doc};\nconsole.log('warning'); console.log(JSON.stringify(doc));\n`, {mode:0o755});
  // Fake resolve-dispatch: exit 1 when UNAVAILABLE is set, so redo-dispatch's local-first pre-check fails.
  fs.writeFileSync(resolve, `#!/usr/bin/env node\nprocess.exit(process.env.UNAVAILABLE?1:0);\n`, {mode:0o755});
  fs.writeFileSync(dispatch, `#!/usr/bin/env node\nconst fs=require('fs'); const a=process.argv.slice(2), d=process.env.TEST_DIR; fs.appendFileSync(d+'/calls',JSON.stringify(a)+'\\n'); fs.copyFileSync(a[a.indexOf('--prompt-file')+1],d+'/brief'); const n=fs.readFileSync(d+'/calls','utf8').trim().split('\\n').length; if(n===1&&process.env.CRASH){console.error('dispatch crashed');process.exit(2)} if(n===1&&process.env.FIRST_RAW){console.log(process.env.FIRST_RAW);process.exit(0)} if(n===1&&process.env.UNAVAIL_REASON){console.error('engine unavailable: pre-probe');console.log(JSON.stringify({status:'engine_unavailable',reason:process.env.UNAVAIL_REASON,commit:null}));process.exit(1)} console.log(JSON.stringify({status:n===1&&process.env.VERIFY_COMMIT?'verify_failed':process.env.BOTH_FAIL?'failure':'committed',model:'picked-model',commit:n===1&&process.env.VERIFY_COMMIT?'deadbeef':process.env.BOTH_FAIL?null:'abc123'}));\n`, {mode:0o755});
  return {dir, env:{...process.env, FLEET_BIN:fleet, DISPATCH_HETERO:dispatch, AUTOPILOT_LOCAL_SLOT_BIN:resolve, AUTOPILOT_STATE_DIR:dir, TEST_DIR:dir, AUTOPILOT_CONFIG_FILE:path.join(dir,'no-such-config.json')}};
}
function run(env, extra=[]) { return spawnSync(process.execPath,[script,'--task',id,'--repo-root','/tmp/clone',...extra],{env,encoding:'utf8',timeout:5000}); }
test('brief, base and role-only dispatch', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run(env); assert.equal(r.status,0,r.stderr); const out=JSON.parse(r.stdout);
  assert.equal(out.attempts.length,1); assert.equal(out.attempts[0].status,'committed');
  assert.equal(out.attempts[0].model,'picked-model', 'attempts model comes from the dispatch result');
  const calls=fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length,1);
  assert.equal(calls[0][calls[0].indexOf('--base')+1],'abcdef1234567890');
  for (const flag of ['--runner','--model','--endpoint','--effort']) assert.equal(calls[0].includes(flag), false, `role-only dispatch omits ${flag}`);
  const brief=fs.readFileSync(path.join(dir,'brief'),'utf8'); assert.match(brief,/fix the regression/); assert.match(brief,/failed output: test broke/); assert.match(brief,/task body/);
});
test('only a reopened ticket dispatches with --allow-merged', t => {
  for (const [trigger, want] of [[null, true], ['reopen', true], ['dispatch_failed', false], ['review_fix', false]]) {
    const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const r=run({...env,TASK_STATE:'open'}, trigger ? ['--trigger',trigger] : []); assert.equal(r.status,0,r.stderr);
    const calls=fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(calls[0].includes('--allow-merged'), want, `trigger ${trigger}`);
  }
});
test('dispatch failure is recorded once, with no second engine', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run({...env,BOTH_FAIL:'1'}); assert.equal(r.status,0,r.stderr);
  const attempts=JSON.parse(r.stdout).attempts; assert.equal(attempts.length,1); assert.equal(attempts[0].status,'failure');
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').length,1);
});
test('detach returns pid and log immediately', t => {
  const {dir,env}=setup();
  const r=run(env,['--detach']); assert.equal(r.status,0,r.stderr); const out=JSON.parse(r.stdout); assert.ok(out.pid>0); assert.ok(out.log.startsWith(dir));
  // Wait for the detached child to finish before deleting its isolated fixtures.
  const deadline=Date.now()+4000; while(Date.now()<deadline) { if(fs.existsSync(out.log) && fs.readFileSync(out.log,'utf8').includes('ended_at_ms')) break; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20); }
  assert.match(fs.readFileSync(out.log,'utf8'),/ended_at_ms/); fs.rmSync(dir,{recursive:true,force:true});
});

test('verification failure with a commit is recorded once (role-only: no second engine)', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run({...env,VERIFY_COMMIT:'1'}); assert.equal(r.status,0,r.stderr);
  const attempts=JSON.parse(r.stdout).attempts; assert.equal(attempts.length,1); assert.equal(attempts[0].commit,'deadbeef'); assert.equal(attempts[0].status,'verify_failed');
});

test('any non-committed or non-string status is recorded once', t => {
  for (const raw of ['{"status":"precondition_failed","commit":null}', '{"status":7,"commit":null}', '{"commit":null}']) {
    const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const r=run({...env,FIRST_RAW:raw}); assert.equal(r.status,0,r.stderr);
    const attempts=JSON.parse(r.stdout).attempts; assert.equal(attempts.length,1,raw); assert.notEqual(attempts[0].status,'committed',raw);
  }
});
// Negative control: fleet_task_preflight's refusal JSON ({status:"refused",
// reason:"already_merged", hint, merged_commit}) must surface already_merged, not the
// generic status, and full_reason must carry the hint instead of exit-time stderr noise.
test('already_merged refusal records already_merged and the hint, not refused/stderr noise', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'dispatch'), `#!/usr/bin/env node\nconst fs=require('fs'); const d=process.env.TEST_DIR; fs.appendFileSync(d+'/calls','x\\n'); console.error('digest-lock: could not verify holder of digest:${id}; leaving lock untouched'); console.log(JSON.stringify({status:'refused',reason:'already_merged',fleet_task:'${id}',hint:'已合併／已上線，請讀回；同單後續修正請加 --allow-merged',merged_commit:'26662842bdf'})); process.exit(3);\n`, {mode:0o755});
  const r=run(env); assert.equal(r.status,0,r.stderr);
  const attempts=JSON.parse(r.stdout).attempts;
  assert.equal(attempts.length,1);
  assert.equal(attempts[0].status,'refused');
  assert.equal(attempts[0].reason,'already_merged');
  assert.match(attempts[0].full_reason,/^already_merged — 已合併/);
  assert.ok(!attempts[0].full_reason.includes('digest-lock'), `full_reason must not fall back to stderr noise: ${attempts[0].full_reason}`);
});

test('non-JSON subprocess failure is recorded once', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run({...env,CRASH:'1'}); assert.equal(r.status,0,r.stderr);
  const attempts=JSON.parse(r.stdout).attempts;
  assert.equal(attempts.length,1);
  assert.equal(attempts[0].status,'failure'); assert.equal(attempts[0].commit,null);
  assert.equal(attempts[0].exit_code,2); assert.equal(attempts[0].reason,'dispatch'); assert.match(attempts[0].stderr,/dispatch crashed/);
});

// Negative control: a failure with no reason recorded is caught by this test (red before green).
test('failed attempt records exit code, stderr head and parsed reason', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run({...env,UNAVAIL_REASON:'engine_unavailable'}); assert.equal(r.status,0,r.stderr);
  const attempts=JSON.parse(r.stdout).attempts;
  assert.equal(attempts[0].status,'engine_unavailable'); assert.equal(attempts[0].exit_code,1);
  assert.equal(attempts[0].reason,'engine_unavailable');
  assert.ok(attempts[0].stderr.length<=300); assert.match(attempts[0].stderr,/engine unavailable: pre-probe/);
  assert.equal(attempts.length,1, 'role-only: a failure is not retried on a second engine');
});

test('stderr is truncated to 300 characters', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'dispatch'), `#!/usr/bin/env node\nconst fs=require('fs'); const d=process.env.TEST_DIR; fs.appendFileSync(d+'/calls','x\\n'); const n=fs.readFileSync(d+'/calls','utf8').trim().split('\\n').length; if(n===1){console.error('E'.repeat(500));process.exit(3)} console.log(JSON.stringify({status:'committed',commit:'abc123'}));\n`, {mode:0o755});
  const r=run(env); assert.equal(r.status,0,r.stderr);
  const attempts=JSON.parse(r.stdout).attempts;
  assert.equal(attempts[0].exit_code,3); assert.equal(attempts[0].reason,'dispatch_failed');
  assert.equal(attempts[0].stderr.length,300); assert.ok(attempts[0].stderr.startsWith('E'));
});

// Negative control: no double-run when the local engine is unavailable (red before green: the
// old script ignored AUTOPILOT_LOCAL_SLOT_BIN and dispatched twice).
test('unavailable local engine records no_local_engine once and never dispatches', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run({...env,UNAVAILABLE:'1'}); assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout); assert.equal(out.attempts.length,1);
  assert.equal(out.attempts[0].status,'no_local_engine'); assert.equal(out.attempts[0].model,null); assert.equal(out.attempts[0].exit_code,1);
  assert.ok(!fs.existsSync(path.join(dir,'calls')),'dispatch must not run when the engine is unavailable');
});

test('unsafe branch references cannot override the default or become options', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for (const value of ['-', '-x', '--flag', '..', '../evil']) {
    const r=run({...env,BRANCH_TEXT:'branch: '+value}); assert.equal(r.status,0,r.stderr);
    const calls=fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').map(JSON.parse); const call=calls.at(-1); assert.equal(call[call.indexOf('--base')+1],'origin/develop'); fs.rmSync(path.join(dir,'calls'));
    // Foreground runs now leave completion records (01MAPPK3 item 4): clear them between
    // iterations so this branch-safety test is not cut short by the 3-attempt cap.
    fs.rmSync(path.join(dir,'state','redo-dispatch'),{recursive:true,force:true});
    const cli=run(env,['--base',value]); assert.notEqual(cli.status,0);
  }
  const r=run({...env,BRANCH_TEXT:'branch: feature/topic.'}); assert.equal(r.status,0,r.stderr);
  const call=fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').map(JSON.parse)[0]; assert.equal(call[call.indexOf('--base')+1],'feature/topic');
});

test('both entry points are directly executable', () => {
  for (const entry of [script, path.resolve(__dirname, '../../platforms/codex/plugin/scripts/redo-dispatch.js')]) {
    const r=spawnSync(entry, [], {encoding:'utf8',timeout:5000});
    assert.equal(r.error,undefined); assert.equal(r.status,1); assert.match(r.stderr,/usage:/);
  }
});

// Role-only: a nonzero exit never counts as committed, and there is no second attempt.
test('nonzero exit with committed JSON is recorded as failure, once', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'dispatch'), `#!/usr/bin/env node\nconst fs=require('fs'); const d=process.env.TEST_DIR; fs.appendFileSync(d+'/calls','x\\n'); console.log(JSON.stringify({status:'committed',commit:'abc123'})); process.exit(1);\n`, {mode:0o755});
  const r=run(env); assert.equal(r.status,0,r.stderr);
  const attempts=JSON.parse(r.stdout).attempts;
  assert.equal(attempts.length,1); assert.equal(attempts[0].status,'failure'); assert.equal(attempts[0].exit_code,1); assert.notEqual(attempts[0].reason,'committed');
});

// Review g1: a key/value reason in stderr yields its value, not the key (red before the fix: 'reason').
test('reason=X in stderr records X', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'dispatch'), `#!/usr/bin/env node\nconst fs=require('fs'); const d=process.env.TEST_DIR; fs.appendFileSync(d+'/calls','x\\n'); const n=fs.readFileSync(d+'/calls','utf8').trim().split('\\n').length; if(n===1){console.error('reason=engine_unavailable detail=pre-probe');process.exit(2)} console.log(JSON.stringify({status:'committed',commit:'abc123'}));\n`, {mode:0o755});
  const r=run(env); assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).attempts[0].reason,'engine_unavailable');
});

// Review g2: a failed probe records its own diagnostics (red before the fix: null/empty/null).
test('failed probe records its reason', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'resolve'), `#!/usr/bin/env node\nconsole.log(JSON.stringify({choose:false,reason:'no_free_slot',detail:'endpoint_not_ready'}));process.exit(3);\n`, {mode:0o755});
  const r=run(env); assert.equal(r.status,0,r.stderr);
  const a=JSON.parse(r.stdout).attempts[0]; assert.equal(a.exit_code,3); assert.equal(a.reason,'endpoint_not_ready');
});

test('dispatch.redo_models is passed to probe and dispatch as AUTOPILOT_LOCAL_MODEL_ALLOW', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cfg=path.join(dir,'config.json');
  fs.writeFileSync(cfg, JSON.stringify({dispatch:{redo_models:['qwen4-a3b','glimmer-1.5']}}));
  fs.writeFileSync(path.join(dir,'resolve'), `#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.TEST_DIR+'/probe-env', String(process.env.AUTOPILOT_LOCAL_MODEL_ALLOW||'')+'\\n'); process.exit(0);\n`, {mode:0o755});
  fs.writeFileSync(path.join(dir,'dispatch'), `#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.TEST_DIR+'/dispatch-env', String(process.env.AUTOPILOT_LOCAL_MODEL_ALLOW||'')+'\\n'); console.log(JSON.stringify({status:'committed',model:'qwen4-a3b',commit:'abc123'}));\n`, {mode:0o755});
  const r=run({...env, AUTOPILOT_CONFIG_FILE:cfg}); assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).attempts[0].model,'qwen4-a3b');
  assert.equal(fs.readFileSync(path.join(dir,'probe-env'),'utf8').trim(),'qwen4-a3b,glimmer-1.5');
  assert.equal(fs.readFileSync(path.join(dir,'dispatch-env'),'utf8').trim(),'qwen4-a3b,glimmer-1.5');
});

test('closed task states never probe or dispatch', () => {
  for (const state of ['done', 'cancelled', 'failed']) {
    const {dir,env}=setup();
    fs.writeFileSync(path.join(dir,'resolve'), `#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.TEST_DIR+'/probe-calls','probe\\n'); process.exit(0);\n`, {mode:0o755});
    const r=run({...env,TASK_STATE:state}); assert.equal(r.status,0,r.stderr);
    const out=JSON.parse(r.stdout);
    assert.equal(out.task_state,state);
    assert.equal(out.attempts.length,1);
    assert.deepEqual({status:out.attempts[0].status,reason:out.attempts[0].reason},{status:'task_closed',reason:'單已結束，不重做'});
    assert.ok(!fs.existsSync(path.join(dir,'calls')),'dispatch must not run for a closed task');
    assert.ok(!fs.existsSync(path.join(dir,'probe-calls')),'probe must not run for a closed task');
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('closed state nested under task also stops dispatch', () => {
  const {dir,env}=setup();
  const r=run({...env,TASK_STATE:'done',TASK_NESTED:'1'}); assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(out.task_state,'done'); assert.equal(out.attempts[0].status,'task_closed');
  assert.ok(!fs.existsSync(path.join(dir,'calls')));
  fs.rmSync(dir,{recursive:true,force:true});
});

test('open task still dispatches', () => {
  const {dir,env}=setup();
  const r=run({...env,TASK_STATE:'open'}); assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).attempts[0].status,'committed');
  assert.ok(fs.existsSync(path.join(dir,'calls')));
  fs.rmSync(dir,{recursive:true,force:true});
});

test('missing or unknown state dispatches with a warning', () => {
  for (const extra of [{}, {TASK_STATE:'brand_new_state'}]) {
    const {dir,env}=setup();
    const r=run({...env,...extra}); assert.equal(r.status,0,r.stderr);
    assert.match(r.stderr,/state/i);
    assert.equal(JSON.parse(r.stdout).attempts[0].status,'committed');
    assert.ok(fs.existsSync(path.join(dir,'calls')));
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('first fleet read fails, --offline read succeeds and dispatches with a warning', () => {
  const {dir,env}=setup();
  // REDO_TASK_COMMENT=0 keeps this fallback test about the two task-show attempts only; the
  // auto-dispatch comment is covered by its own test below.
  const r=run({...env,FLEET_FAIL_FIRST:'1',TASK_STATE:'open',REDO_TASK_COMMENT:'0'}); assert.equal(r.status,0,r.stderr);
  assert.match(r.stderr,/offline/i);
  assert.equal(JSON.parse(r.stdout).attempts[0].status,'committed');
  const fleetCalls=fs.readFileSync(path.join(dir,'fleet-calls'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(fleetCalls.length,2); assert.ok(fleetCalls[1].includes('--offline'));
  fs.rmSync(dir,{recursive:true,force:true});
});

test('both fleet reads fail keeps the error, saying the task body is unreadable', () => {
  const {dir,env}=setup();
  const r=run({...env,FLEET_FAIL_ALL:'1'}); assert.notEqual(r.status,0);
  assert.match(r.stderr,/讀不到單的內文/);
  assert.ok(!fs.existsSync(path.join(dir,'calls')),'no dispatch when the task body cannot be read');
  fs.rmSync(dir,{recursive:true,force:true});
});

test('bad or empty dispatch.redo_models stops before any dispatch', t => {
  for (const cfgDoc of [{dispatch:{redo_models:[]}}, {dispatch:{redo_models:'qwen4-a3b'}}, {dispatch:{redo_models:[123]}}, {dispatch:{redo_models:['bad name']}}]) {
    const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const cfg=path.join(dir,'config.json'); fs.writeFileSync(cfg, JSON.stringify(cfgDoc));
    const r=run({...env, AUTOPILOT_CONFIG_FILE:cfg});
    assert.notEqual(r.status,0, JSON.stringify(cfgDoc));
    assert.match(r.stderr, /redo_models/);
    assert.ok(!fs.existsSync(path.join(dir,'calls')),'no dispatch on bad allowlist');
  }
});

// --- 01MAPPK3: --trigger validation, the 3-attempt cap, and the auto-dispatch task comment ---

test('trigger validation: invalid values rejected, the three valid values accepted', t => {
  for (const bad of ['bogus', 'REOPEN', 'dispatch-failed', 'review-fix']) {
    const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const r=run(env,['--trigger',bad]);
    assert.notEqual(r.status,0,`trigger ${JSON.stringify(bad)} was accepted`);
    assert.match(r.stderr,/trigger/);
    assert.ok(!fs.existsSync(path.join(dir,'calls')),`no dispatch for trigger ${JSON.stringify(bad)}`);
  }
  for (const good of ['reopen', 'dispatch_failed', 'review_fix']) {
    const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const r=run({...env,TASK_STATE:'open'},['--trigger',good]);
    assert.equal(r.status,0,r.stderr);
    assert.ok(fs.existsSync(path.join(dir,'calls')),`valid trigger ${good} did not dispatch`);
  }
});

test('three completed redo logs reach the cap and never dispatch', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const redoDir=path.join(dir,'state','redo-dispatch');
  fs.mkdirSync(redoDir,{recursive:true});
  for (let i=0;i<3;i++) fs.writeFileSync(path.join(redoDir,`${id}-${1700000000000+i}.log`), JSON.stringify({task:id,started_at_ms:1700000000000+i,ended_at_ms:1700000001000+i}));
  const r=run({...env,TASK_STATE:'open'}); assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(out.attempts.length,1);
  assert.equal(out.attempts[0].status,'cap_exceeded');
  assert.equal(out.attempts[0].reason,'redo cap 3 reached');
  assert.equal(out.attempts[0].model,null);
  assert.equal(out.attempts[0].commit,null);
  assert.equal(out.attempts[0].exit_code,null);
  assert.ok(out.ended_at_ms,'ended_at_ms is written at the cap');
  assert.equal(out.trigger,'reopen','the result carries the trigger');
  assert.ok(!fs.existsSync(path.join(dir,'calls')),'dispatch-hetero must not run at the cap');
});

test('auto-dispatch leaves one task comment with trigger, branch, base, model, status and commit', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run(env); assert.equal(r.status,0,r.stderr);
  const fleetCalls=fs.readFileSync(path.join(dir,'fleet-calls'),'utf8').trim().split('\n').map(JSON.parse);
  const comment=fleetCalls.find(c=>c[0]==='task'&&c[1]==='comment');
  assert.ok(comment,'a task comment was recorded');
  assert.equal(comment[2],id);
  const text=comment[3];
  assert.match(text,/^\[自動派改\]/);
  assert.match(text,/trigger=reopen\b/);
  assert.match(text,/branch=redo\/01m9qyw4xs-/);
  assert.match(text,/base=abcdef1234567890\b/);
  assert.match(text,/model=picked-model\b/);
  assert.match(text,/status=committed\b/);
  assert.match(text,/commit=abc123\b/);
});

test('REDO_TASK_COMMENT=0 skips the task comment without changing the result', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=run({...env,REDO_TASK_COMMENT:'0'}); assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(out.attempts[0].status,'committed');
  const fleetCalls=fs.existsSync(path.join(dir,'fleet-calls'))?fs.readFileSync(path.join(dir,'fleet-calls'),'utf8').trim().split('\n').map(JSON.parse):[];
  assert.equal(fleetCalls.find(c=>c[0]==='task'&&c[1]==='comment'),undefined,'a comment was made despite REDO_TASK_COMMENT=0');
});

// --- 01MAPPK3 review fixes (fix-then-ship round) ---

// Item 1: the trigger text arrives as --context-file, lands in the brief's 觸發內容 section,
// and the run removes the file when it ends. Red before the fix: the flag was not accepted.
test('--context-file content reaches the brief and the file is removed after the run', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const ctx=path.join(dir,'ctx.txt');
  fs.writeFileSync(ctx,'verify_failed: tests failed on fix/xyz',{mode:0o600});
  const r=run({...env,TASK_STATE:'open'},['--trigger','dispatch_failed','--context-file',ctx]);
  assert.equal(r.status,0,r.stderr);
  const brief=fs.readFileSync(path.join(dir,'brief'),'utf8');
  assert.match(brief,/觸發內容：/);
  assert.ok(brief.includes('verify_failed: tests failed on fix/xyz'),'the context text is missing from the brief');
  assert.equal(fs.existsSync(ctx),false,'the context file survived the run');
});

test('PM 01MB204Z item 3: dispatch_failed context with an env-reject token is refused, test verify_failed passes', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  // 參數化全部七個 ENV_REJECT_REASONS token（審查 FIX-THEN-SHIP）。
  for (const token of ['target_precommit_failed','boundary_rejected','precondition_failed','verify_env_error','verify_inconclusive','verify_timeout','engine_unavailable']) {
    const ctx=path.join(dir,`ctx-${token}.txt`);
    fs.writeFileSync(ctx,`{"status":"verify_failed","output":"${token}"}`,{mode:0o600});
    const r=run({...env,TASK_STATE:'open'},['--trigger','dispatch_failed','--context-file',ctx]);
    assert.notEqual(r.status,0,`env-reject context ${token} dispatched`);
    assert.match(r.stderr,/環境退件/);
    assert.equal(fs.existsSync(path.join(dir,'calls')),false,`env-reject context ${token} burned a dispatch`);
    assert.equal(fs.existsSync(ctx),false,'refused run left the context file behind');
  }
  // JSON escape 寫法的環境 token 解碼後仍拒（審查 FIX-THEN-SHIP）。
  const ectx=path.join(dir,'ctx-escaped.txt');
  fs.writeFileSync(ectx,'target\\u005fprecommit\\u005ffailed',{mode:0o600});
  const er=run({...env,TASK_STATE:'open'},['--trigger','dispatch_failed','--context-file',ectx]);
  assert.notEqual(er.status,0,'JSON-escaped env token dispatched');
  assert.equal(fs.existsSync(path.join(dir,'calls')),false);
  const ctx=path.join(dir,'ctx-test.txt');
  fs.writeFileSync(ctx,'verify_failed: tests failed on fix/xyz',{mode:0o600});
  const r=run({...env,TASK_STATE:'open'},['--trigger','dispatch_failed','--context-file',ctx]);
  assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n')[0]).length>0,true);
});

test('reopen never gains a context section, and the file is still removed', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const ctx=path.join(dir,'ctx.txt');
  fs.writeFileSync(ctx,'should not appear',{mode:0o600});
  const r=run({...env,TASK_STATE:'open'},['--context-file',ctx]);
  assert.equal(r.status,0,r.stderr);
  const brief=fs.readFileSync(path.join(dir,'brief'),'utf8');
  assert.ok(!brief.includes('觸發內容'),'the reopen brief gained a context section');
  assert.ok(!brief.includes('should not appear'),'the reopen brief leaked context text');
  assert.equal(fs.existsSync(ctx),false,'the context file survived the reopen run');
});

test('a relative --context-file is rejected; an unreadable one only warns', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const rel=run(env,['--trigger','dispatch_failed','--context-file','ctx.txt']);
  assert.notEqual(rel.status,0,'a relative --context-file was accepted');
  assert.match(rel.stderr,/absolute/);
  const missing=path.join(dir,'no-such-ctx.txt');
  const r=run({...env,TASK_STATE:'open'},['--trigger','review_fix','--context-file',missing]);
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stderr,/context-file/);
  const brief=fs.readFileSync(path.join(dir,'brief'),'utf8');
  assert.ok(!brief.includes('觸發內容'),'an unreadable context file added a section');
  assert.equal(JSON.parse(r.stdout).attempts[0].status,'committed','the run stopped on an unreadable context file');
});

// Item 2: the continuation base also recognises `branch=<name>` / `分支=<name>` (the
// auto-dispatch task comment writes branch=<name>), still excluding `..` candidates.
// Red before the fix: only `branch:` / `分支：` matched, so the base fell back to origin/develop.
test('branch=<name> and 分支=<name> win the continuation base', t => {
  for (const [text, expected] of [
    ['[自動派改] trigger=dispatch_failed branch=fix/xyz base=origin/develop model=picked-model status=committed commit=abc123','fix/xyz'],
    ['分支＝fix/xyz 續派','fix/xyz'],
    ['branch=fix/xyz..evil','origin/develop'],
    ['branch=fix/xyz..','origin/develop'],
  ]) {
    const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const r=run({...env,BRANCH_TEXT:text,TASK_STATE:'open'},['--trigger','dispatch_failed']);
    assert.equal(r.status,0,r.stderr);
    const calls=fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').map(JSON.parse);
    const base=calls.at(-1)[calls.at(-1).indexOf('--base')+1];
    assert.equal(base,expected,`BRANCH_TEXT ${JSON.stringify(text)} gave base ${base}`);
  }
});

// Item 4: a foreground run leaves a completion record like the detached child's stdout line,
// so the 3-attempt cap counts foreground attempts too. Red before the fix: the state dir
// stayed empty and a fourth foreground run dispatched.
test('foreground runs write completion records and count toward the cap', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const redoDir=path.join(dir,'state','redo-dispatch');
  for (let i=0;i<2;i++) {
    const r=run({...env,TASK_STATE:'open'}); assert.equal(r.status,0,r.stderr);
    assert.equal(JSON.parse(r.stdout).attempts[0].status,'committed');
  }
  const logs=fs.readdirSync(redoDir).filter(f=>f.endsWith('.log'));
  assert.equal(logs.length,2,'foreground runs left no completion records');
  for (const f of logs) assert.match(fs.readFileSync(path.join(redoDir,f),'utf8'),/"ended_at_ms"\s*:/,f);
  const r3=run({...env,TASK_STATE:'open'}); assert.equal(r3.status,0,r3.stderr);
  assert.equal(JSON.parse(r3.stdout).attempts[0].status,'committed');
  const r=run({...env,TASK_STATE:'open'}); assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(out.attempts[0].status,'cap_exceeded','the fourth foreground run dispatched past the cap');
  const calls=fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n');
  assert.equal(calls.length,3,'dispatch-hetero ran past the cap');
  assert.equal(fs.readdirSync(redoDir).filter(f=>f.endsWith('.log')).length,3,'cap_exceeded wrote a record');
});

// Item 4 guard: the detached child's stdout already lands in the parent's log, so it must
// not write a second completion record (that would double-count the attempt).
// Completion-record write failure is fail-closed (second review round): the state dir's
// redo-dispatch path is made a file so mkdir/write fails even as root. The dispatch still
// runs once, but the result is record_failed with a non-zero exit, never a success shape.
test('unwritable completion record after dispatch is record_failed with non-zero exit', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'state'),{recursive:true});
  fs.writeFileSync(path.join(dir,'state','redo-dispatch'),'not a directory');
  const r=run({...env,TASK_STATE:'open'});
  assert.notEqual(r.status,0);
  const out=JSON.parse(r.stdout);
  assert.ok(out.ended_at_ms);
  assert.ok(out.attempts.some(a=>a.status==='record_failed' && a.reason==='completion record write failed'), JSON.stringify(out));
  assert.notEqual(out.attempts[0].status,'committed');
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').length,1,'fake dispatch must still run once');
});

test('unwritable completion record on the no_local_engine path is record_failed', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'state'),{recursive:true});
  fs.writeFileSync(path.join(dir,'state','redo-dispatch'),'not a directory');
  const r=run({...env,UNAVAILABLE:'1'});
  assert.notEqual(r.status,0);
  const out=JSON.parse(r.stdout);
  assert.ok(out.ended_at_ms);
  assert.ok(out.attempts.some(a=>a.status==='record_failed' && a.reason==='completion record write failed'), JSON.stringify(out));
  assert.ok(!fs.existsSync(path.join(dir,'calls')),'dispatch must not run when the engine is unavailable');
});

test('the detached child does not write a second completion record', t => {
  const {dir,env}=setup();
  const r=run(env,['--detach']); assert.equal(r.status,0,r.stderr); const out=JSON.parse(r.stdout); assert.ok(out.pid>0);
  const deadline=Date.now()+4000; while(Date.now()<deadline) { if(fs.existsSync(out.log) && fs.readFileSync(out.log,'utf8').includes('ended_at_ms')) break; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20); }
  assert.match(fs.readFileSync(out.log,'utf8'),/ended_at_ms/);
  const logs=fs.readdirSync(path.join(dir,'state','redo-dispatch')).filter(f=>f.endsWith('.log'));
  assert.equal(logs.length,1,'the detached child wrote a record beyond the parent log');
  fs.rmSync(dir,{recursive:true,force:true});
});

// --- 01MB34Q1TBM2AMESSFGDS80A5H: lane_busy queueing, no_op engine switch, full reasons ---

// A call-indexed dispatch stub: `lines` is the JSON spec (one {out,err,code} per call, last
// entry repeats), written to dispatch-spec.json so the generated stub carries no escaping.
// Each call also copies its brief to brief-<n> and records the allow list it saw.
function stubDispatch(dir, lines) {
  fs.writeFileSync(path.join(dir, 'dispatch-spec.json'), JSON.stringify(lines));
  fs.writeFileSync(path.join(dir, 'dispatch'), `#!/usr/bin/env node
const fs=require('fs'); const d=process.env.TEST_DIR; const a=process.argv.slice(2);
fs.appendFileSync(d+'/calls',JSON.stringify(a)+'\\n');
const n=fs.readFileSync(d+'/calls','utf8').trim().split('\\n').length;
fs.copyFileSync(a[a.indexOf('--prompt-file')+1], d+'/brief-'+n);
fs.appendFileSync(d+'/allow', n+'\\t'+String(process.env.AUTOPILOT_LOCAL_MODEL_ALLOW||'')+'\\n');
const spec=JSON.parse(fs.readFileSync(d+'/dispatch-spec.json','utf8'));
const s=spec[n-1]||spec[spec.length-1];
if(s.err) console.error(s.err);
if(s.out) console.log(s.out);
process.exit(s.code||0);
`, {mode:0o755});
}
const LANE_BUSY = {out:'{"status":"lane_busy","reason":"digest_lock_held","digest_holder":"other"}',code:75};
const COMMITTED = {out:'{"status":"committed","model":"picked-model","commit":"abc123"}',code:0};

// Item 1: the digest lock is held, so the redo queues instead of burning one of three attempts.
test('lane_busy queues and re-dispatches until the lane frees up', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  stubDispatch(dir,[LANE_BUSY,LANE_BUSY,COMMITTED]);
  const r=run({...env,REDO_LANE_BUSY_DELAY_MS:'0',TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').length,3,'lane_busy did not retry');
  assert.equal(out.attempts.at(-1).status,'committed');
  assert.ok(out.ended_at_ms,'a run that ended on committed carries ended_at_ms');
  assert.equal(fs.readdirSync(path.join(dir,'state','redo-dispatch')).filter(f=>f.endsWith('.log')).length,1,'the queued run wrote no completion record');
});

test('lane_busy that never clears exits 75 with no ended_at_ms and no completion record', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  stubDispatch(dir,[LANE_BUSY,LANE_BUSY,LANE_BUSY]);
  const r=run({...env,REDO_LANE_BUSY_DELAY_MS:'0',TASK_STATE:'open'});
  assert.equal(r.status,75,r.stderr);
  assert.ok(!/"ended_at_ms"/.test(r.stdout),`a lane_busy run must not carry ended_at_ms: ${r.stdout}`);
  const out=JSON.parse(r.stdout);
  assert.equal(fs.existsSync(path.join(dir,'state','redo-dispatch')),false,'a lane_busy run wrote a completion record');
  assert.match(out.attempts.at(-1).reason,/digest_lock_held/);
  assert.ok(out.attempts.at(-1).stderr.length<=300,'the lane_busy stderr keeps the 300-character cut');
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').length,3);
});

// Item 2: two no_op rounds in a row switch engine by allow list, and the second brief carries
// the first round's full reason. A fixture routing table keeps the allow list deterministic.
function noOpSetup(t) {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const table=path.join(dir,'routing-table.json');
  fs.writeFileSync(table, JSON.stringify({implementer_engines:{'picked-model':{},'other-model':{},'third-model':{}}}));
  stubDispatch(dir,[
    {out:'{"status":"no_op","model":"picked-model","error":"no_op: nothing changed"}',code:0},
    {out:'{"status":"committed","model":"other-model","commit":"abc123"}',code:0},
  ]);
  return {dir,env:{...env,AUTOPILOT_ROUTING_TABLE_PATH:table,REDO_LANE_BUSY_DELAY_MS:'0',TASK_STATE:'open'}};
}

test('no_op dispatches a second time on another engine carrying the first reason', t => {
  const {dir,env}=noOpSetup(t);
  const r=run(env); assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(out.attempts.length,2,`a no_op must retry once: ${r.stdout}`);
  assert.equal(out.attempts[0].status,'no_op'); assert.equal(out.attempts[1].status,'committed');
  const brief2=fs.readFileSync(path.join(dir,'brief-2'),'utf8');
  assert.match(brief2,/## 上次 no_op 原因/);
  assert.ok(brief2.includes('no_op: nothing changed'),'the second brief dropped the first no_op reason');
  const allow=fs.readFileSync(path.join(dir,'allow'),'utf8').trim().split('\n').map(l=>l.split('\t'));
  assert.equal(allow.length,2);
  assert.ok(!allow[1][1].split(',').includes('picked-model'),`the second round kept the engine that answered no_op: ${allow[1][1]}`);
  assert.deepEqual(allow[1][1].split(',').sort(),['other-model','third-model']);
  const calls=fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length,2);
  for (const c of calls) for (const flag of ['--runner','--model','--endpoint','--effort']) assert.equal(c.includes(flag),false,`role-only round gained ${flag}`);
  assert.ok(out.ended_at_ms,'a completed two-round run carries ended_at_ms');
});

test('review_fix context reaches both no_op rounds', t => {
  const {dir,env}=noOpSetup(t);
  const ctx=path.join(dir,'review.txt');
  fs.writeFileSync(ctx,'REVIEW: the scope check must reject the extra manifest line',{mode:0o600});
  const r=run(env,['--trigger','review_fix','--context-file',ctx]); assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).attempts.length,2);
  for (const n of [1,2]) {
    const b=fs.readFileSync(path.join(dir,`brief-${n}`),'utf8');
    assert.ok(b.includes('REVIEW: the scope check must reject the extra manifest line'),`brief ${n} lacks the review text`);
  }
});

// Item 3: a boundary rejection names the offending path in its error text; the record must
// carry the whole sentence and the path, not just a token.
test('boundary rejection records the full reason and the offending path', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const sentence="boundary_rejected: staged path violates scope 'evil/path.txt' (pre-commit manifest gate; commit NOT created; unstage/remove the extra paths and rerun)";
  stubDispatch(dir,[{out:JSON.stringify({status:'boundary_rejected',error:sentence}),code:1}]);
  const r=run({...env,TASK_STATE:'open'}); assert.equal(r.status,0,r.stderr);
  const a=JSON.parse(r.stdout).attempts[0];
  assert.equal(a.offending_path,'evil/path.txt');
  assert.ok(a.full_reason.includes('unstage/remove the extra paths and rerun'),'full_reason kept only a token');
  assert.equal(a.full_reason,sentence);
});

test('a reason with no path-shaped text records no offending_path', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  stubDispatch(dir,[{out:'{"status":"verify_failed","error":"tests failed on fix/xyz"}',code:1}]);
  const r=run({...env,TASK_STATE:'open'}); assert.equal(r.status,0,r.stderr);
  const a=JSON.parse(r.stdout).attempts[0];
  assert.equal('offending_path' in a,false,'offending_path must be absent when nothing matches');
  assert.equal(a.full_reason,'tests failed on fix/xyz');
});

// Item 4: exit 3 without JSON truncates stderr at 300 but keeps the whole message in full_reason.
test('exit 3 without JSON keeps the truncated stderr and a full_reason past 300', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const tail='TAIL_MARKER_9f3a';
  stubDispatch(dir,[{err:'X'.repeat(400)+tail,code:3}]);
  const r=run({...env,TASK_STATE:'open'}); assert.equal(r.status,0,r.stderr);
  const a=JSON.parse(r.stdout).attempts[0];
  assert.ok(a.stderr.length<=300,`stderr grew past the cut: ${a.stderr.length}`);
  assert.ok(a.full_reason.length>300,`full_reason is still cut: ${a.full_reason.length}`);
  assert.ok(a.full_reason.endsWith(tail),`full_reason lost the message tail: ${a.full_reason.slice(-40)}`);
  assert.equal(a.reason,'dispatch_failed');
});

// --- 01MB34Q1TBM2AMESSFGDS80A5H terra review MUST-FIXes (second version @ d8b1258) ---

// Item 1 (allow-list-widening): the second engine may never widen past the caller's existing
// allow list. Red before the fix: engineSwitchEnv handed out every routing-table key, so a
// caller allowing only model-a was dispatched model-b after model-a answered no_op.
test('an existing allow list caps the second engine: the excluded model is never dispatched', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const table=path.join(dir,'routing-table.json');
  fs.writeFileSync(table, JSON.stringify({implementer_engines:{'model-a':{},'model-b':{}}}));
  const cfg=path.join(dir,'config.json');
  fs.writeFileSync(cfg, JSON.stringify({dispatch:{redo_models:['model-a']}}));
  stubDispatch(dir,[
    {out:'{"status":"no_op","model":"model-a","error":"no_op: nothing changed"}',code:0},
    {out:'{"status":"committed","model":"model-b","commit":"abc123"}',code:0},
  ]);
  const r=run({...env,AUTOPILOT_ROUTING_TABLE_PATH:table,AUTOPILOT_CONFIG_FILE:cfg,TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(out.attempts.length,1,`a model the caller excluded was dispatched: ${r.stdout}`);
  assert.equal(out.attempts[0].status,'no_op');
  assert.equal(out.attempts[0].switch_unavailable,true);
  const allow=fs.readFileSync(path.join(dir,'allow'),'utf8');
  assert.ok(!allow.includes('model-b'),`the second round saw model-b: ${allow}`);
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').length,1,'a widened second dispatch ran');
  // The intersection still works in the positive direction: with model-a and model-c allowed,
  // dropping model-a leaves exactly model-c — never model-b.
  const s2=setup(); t.after(()=>fs.rmSync(s2.dir,{recursive:true,force:true}));
  const table2=path.join(s2.dir,'routing-table.json');
  fs.writeFileSync(table2, JSON.stringify({implementer_engines:{'model-a':{},'model-b':{},'model-c':{}}}));
  const cfg2=path.join(s2.dir,'config.json');
  fs.writeFileSync(cfg2, JSON.stringify({dispatch:{redo_models:['model-a','model-c']}}));
  stubDispatch(s2.dir,[
    {out:'{"status":"no_op","model":"model-a","error":"no_op: nothing changed"}',code:0},
    {out:'{"status":"committed","model":"model-c","commit":"abc123"}',code:0},
  ]);
  const r2=run({...s2.env,AUTOPILOT_ROUTING_TABLE_PATH:table2,AUTOPILOT_CONFIG_FILE:cfg2,TASK_STATE:'open'});
  assert.equal(r2.status,0,r2.stderr);
  assert.equal(JSON.parse(r2.stdout).attempts.length,2,'the allowed alternative was not dispatched');
  const allow2=fs.readFileSync(path.join(s2.dir,'allow'),'utf8').trim().split('\n').map(l=>l.split('\t'));
  assert.equal(allow2[1][1],'model-c',`the second round's allow list widened: ${allow2[1][1]}`);
});

// Item 2 (engine-switch-fallback): a no_op result without a model leaves the used engine
// unknown, and an allow list that empties out leaves no alternative — retrying could select
// the same engine, so no second dispatch happens and the attempt records switch_unavailable.
// Red before the fix: the second round re-issued with an unchanged allow list.
test('a no_op without a model records switch_unavailable and never re-dispatches', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const table=path.join(dir,'routing-table.json');
  fs.writeFileSync(table, JSON.stringify({implementer_engines:{'model-a':{},'model-b':{}}}));
  stubDispatch(dir,[
    {out:'{"status":"no_op","error":"no_op: nothing changed"}',code:0},
    {out:'{"status":"committed","model":"model-b","commit":"abc123"}',code:0},
  ]);
  const r=run({...env,AUTOPILOT_ROUTING_TABLE_PATH:table,TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(out.attempts.length,1,`an unknown engine was retried: ${r.stdout}`);
  assert.equal(out.attempts[0].status,'no_op');
  assert.equal(out.attempts[0].switch_unavailable,true);
  assert.ok(out.ended_at_ms,'the switch_unavailable run still carries ended_at_ms');
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').length,1);
});

// Item 3 (reason-secret-exposure): full_reason survives past the 300-character stderr cut into
// the completion record and the next engine's brief, so a credential inside it is masked before
// persistence. Red before the fix: the raw token landed in both.
test('full_reason redacts a Bearer token past the 300-character cut, record and brief included', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const secret='sk-live-9f3a2b1c-secretvalue';
  const table=path.join(dir,'routing-table.json');
  fs.writeFileSync(table, JSON.stringify({implementer_engines:{'model-a':{},'model-b':{}}}));
  stubDispatch(dir,[
    {err:'X'.repeat(350)+` Bearer ${secret}`,out:'{"status":"no_op","model":"model-a"}',code:0},
    {out:'{"status":"committed","model":"model-b","commit":"abc123"}',code:0},
  ]);
  const r=run({...env,AUTOPILOT_ROUTING_TABLE_PATH:table,TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  const a=out.attempts[0];
  assert.ok(a.stderr.length<=300 && !a.stderr.includes(secret),'the raw token leaked into the stderr field');
  assert.ok(a.full_reason.includes('[REDACTED]'),`full_reason kept the token unmasked: ${a.full_reason.slice(-60)}`);
  assert.ok(!a.full_reason.includes(secret),'the raw token is in full_reason');
  const brief2=fs.readFileSync(path.join(dir,'brief-2'),'utf8');
  assert.ok(!brief2.includes(secret),'the raw token reached the second round brief');
  assert.ok(brief2.includes('[REDACTED]'),'the second round brief lost the redaction marker');
  const logDir=path.join(dir,'state','redo-dispatch');
  const logText=fs.readFileSync(path.join(logDir,fs.readdirSync(logDir).find(f=>f.endsWith('.log'))),'utf8');
  assert.ok(!logText.includes(secret),'the raw token is in the persisted completion record');
});

// --- 01MB34Q1 terra second review MUST-FIXes (tip ca418e7) ---

// Item 1 (lane-busy-false-positive): a committed dispatch with exit 0 whose stderr still
// mentions an earlier digest_lock_held diagnostic is a COMPLETED run. Red before the fix:
// isLaneBusy trusted the stderr text, so the completed dispatch was re-issued and the run
// ended at exit 75 with no completion record.
test('committed dispatch with digest_lock_held in stderr dispatches once and completes', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  stubDispatch(dir,[{err:'earlier run: digest_lock_held',out:'{"status":"committed","commit":"abc","model":"m1"}',code:0}]);
  const r=run({...env,REDO_LANE_BUSY_DELAY_MS:'0',TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').length,1,'a committed dispatch was re-issued');
  assert.equal(out.attempts.at(-1).status,'committed');
  assert.ok(out.ended_at_ms,'a completed run carries ended_at_ms');
  const logDir=path.join(dir,'state','redo-dispatch');
  const logText=fs.readFileSync(path.join(logDir,fs.readdirSync(logDir).find(f=>f.endsWith('.log'))),'utf8');
  assert.match(logText,/"ended_at_ms"\s*:/,'the completion record carries ended_at_ms');
});

// Item 2 (quoted-authorization-leak): a no_op error carrying {"Authorization":"Basic ..."}
// persists into full_reason, the completion record and the second engine's brief. Red before
// the fix: the redactor missed the quoted key, so the base64 credential reached all three.
test('quoted Authorization Basic credential is redacted in full_reason and the second brief', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cred='dXNlcjpwYXNz';
  const table=path.join(dir,'routing-table.json');
  fs.writeFileSync(table, JSON.stringify({implementer_engines:{'model-a':{},'model-b':{}}}));
  stubDispatch(dir,[
    {out:JSON.stringify({status:'no_op',model:'model-a',error:`no_op failed: {"Authorization":"Basic ${cred}"}`}),code:0},
    {out:'{"status":"committed","model":"model-b","commit":"abc123"}',code:0},
  ]);
  const r=run({...env,AUTOPILOT_ROUTING_TABLE_PATH:table,REDO_LANE_BUSY_DELAY_MS:'0',TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  const a=out.attempts[0];
  assert.ok(a.full_reason.includes('[REDACTED]'),`full_reason kept the credential unmasked: ${a.full_reason}`);
  assert.ok(!a.full_reason.includes(cred),`the Basic credential is in full_reason: ${a.full_reason}`);
  const brief2=fs.readFileSync(path.join(dir,'brief-2'),'utf8');
  assert.ok(!brief2.includes(cred),'the Basic credential reached the second round brief');
  assert.ok(brief2.includes('[REDACTED]'),'the second round brief lost the redaction marker');
  const logDir=path.join(dir,'state','redo-dispatch');
  const logText=fs.readFileSync(path.join(logDir,fs.readdirSync(logDir).find(f=>f.endsWith('.log'))),'utf8');
  assert.ok(!logText.includes(cred),'the Basic credential is in the persisted completion record');
});

// Third-round quoted-authorization-value: a quoted Authorization with a non-Bearer/Basic
// value must be redacted too, not only scheme-prefixed credentials.
test('quoted Authorization with a plain value is redacted regardless of scheme', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cred='secret-value';
  const table=path.join(dir,'routing-table.json');
  fs.writeFileSync(table, JSON.stringify({implementer_engines:{'model-a':{},'model-b':{}}}));
  stubDispatch(dir,[
    {out:JSON.stringify({status:'no_op',model:'model-a',error:`no_op failed: {"Authorization":"${cred}"}`}),code:0},
    {out:'{"status":"committed","model":"model-b","commit":"abc123"}',code:0},
  ]);
  const r=run({...env,AUTOPILOT_ROUTING_TABLE_PATH:table,REDO_LANE_BUSY_DELAY_MS:'0',TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  const a=out.attempts[0];
  assert.ok(a.full_reason.includes('[REDACTED]'),`full_reason kept the credential unmasked: ${a.full_reason}`);
  assert.ok(!a.full_reason.includes(cred),`the Authorization value is in full_reason: ${a.full_reason}`);
  const brief2=fs.readFileSync(path.join(dir,'brief-2'),'utf8');
  assert.ok(!brief2.includes(cred),'the Authorization value reached the second round brief');
  const logDir=path.join(dir,'state','redo-dispatch');
  const logText=fs.readFileSync(path.join(logDir,fs.readdirSync(logDir).find(f=>f.endsWith('.log'))),'utf8');
  assert.ok(!logText.includes(cred),'the Authorization value is in the persisted completion record');
});

// Fourth-round digest-authorization-leak: a bare Digest header carries several quoted
// parameters; only masking the first token leaks the response credential.
test('bare Digest Authorization header is redacted whole, parameters included', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cred='topsecret-response';
  const table=path.join(dir,'routing-table.json');
  fs.writeFileSync(table, JSON.stringify({implementer_engines:{'model-a':{},'model-b':{}}}));
  stubDispatch(dir,[
    {out:JSON.stringify({status:'no_op',model:'model-a',error:`no_op failed: Authorization: Digest username="alice", response="${cred}"`}),code:0},
    {out:'{"status":"committed","model":"model-b","commit":"abc123"}',code:0},
  ]);
  const r=run({...env,AUTOPILOT_ROUTING_TABLE_PATH:table,REDO_LANE_BUSY_DELAY_MS:'0',TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  const a=out.attempts[0];
  assert.ok(a.full_reason.includes('[REDACTED]'),`full_reason kept the Digest header unmasked: ${a.full_reason}`);
  assert.ok(!a.full_reason.includes(cred),`the Digest response is in full_reason: ${a.full_reason}`);
  const brief2=fs.readFileSync(path.join(dir,'brief-2'),'utf8');
  assert.ok(!brief2.includes(cred),'the Digest response reached the second round brief');
  const logDir=path.join(dir,'state','redo-dispatch');
  const logText=fs.readFileSync(path.join(logDir,fs.readdirSync(logDir).find(f=>f.endsWith('.log'))),'utf8');
  assert.ok(!logText.includes(cred),'the Digest response is in the persisted completion record');
});

// Fifth-round single-quoted-secret: a single-quoted Authorization value must be redacted
// with the same whole-value rule as double-quoted ones.
function runRepo(env, repoRoot, extra=[]) { return spawnSync(process.execPath,[script,'--task',id,'--repo-root',repoRoot,...extra],{env,encoding:'utf8',timeout:5000}); }
let cloneSeq=0;
function makeClone(dir, origin) {
  const clone = path.join(dir, `clone-${++cloneSeq}`);
  fs.mkdirSync(clone, {recursive:true});
  assert.equal(spawnSync('git',['init','-q',clone],{encoding:'utf8'}).status, 0);
  if (origin !== null) assert.equal(spawnSync('git',['-C',clone,'remote','add','origin',origin],{encoding:'utf8'}).status, 0);
  return clone;
}
test('hetero_dispatch for another repo records repo_mismatch and never dispatches', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const clone = makeClone(dir, 'git@github:cookys/autopilot.git');
  const r=runRepo({...env,TASK_STATE:'open',HETERO_REPO:'git@github:cookys/hangar.git'}, clone);
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(out.attempts.length,1);
  assert.equal(out.attempts[0].status,'repo_mismatch');
  assert.equal(out.attempts[0].reason,'repo_mismatch');
  assert.ok(!fs.existsSync(path.join(dir,'calls')),'dispatch must not run for a repo_mismatch');
  const fleetCalls=fs.readFileSync(path.join(dir,'fleet-calls'),'utf8').trim().split('\n').map(JSON.parse);
  const comment=fleetCalls.find(c=>c[0]==='task'&&c[1]==='comment');
  assert.ok(comment,'a task comment was recorded');
  assert.match(comment[3],/offload-intake/);
  assert.match(comment[3],/cookys\/hangar/);
  assert.match(comment[3],/cookys\/autopilot/);
  assert.ok(!comment[3].includes('git@'),'comment must not print a raw URL');
  // Unreadable origin also mismatches.
  const bare = makeClone(dir, null);
  const r2=runRepo({...env,TASK_STATE:'open',HETERO_REPO:'git@github:cookys/hangar.git'}, bare);
  assert.equal(JSON.parse(r2.stdout).attempts[0].reason,'repo_mismatch');
  assert.ok(!fs.existsSync(path.join(dir,'calls')));
});
test('a dispatch line quoted in the description does not block the redo', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const clone = makeClone(dir, 'git@github:cookys/autopilot.git');
  const r=runRepo({...env,TASK_STATE:'open',DESC_REPO:'git@github:cookys/hangar.git'}, clone);
  assert.equal(JSON.parse(r.stdout).attempts[0].status,'committed');
  assert.ok(fs.existsSync(path.join(dir,'calls')),'only the task body names the repo');
});
test('hetero_dispatch same repo over ssh vs https dispatches', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const clone = makeClone(dir, 'git@github:cookys/autopilot.git');
  const r=runRepo({...env,TASK_STATE:'open',HETERO_REPO:'https://user@github/Cookys/Autopilot.git'}, clone);
  assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).attempts[0].status,'committed');
  assert.ok(fs.existsSync(path.join(dir,'calls')),'same repo (ssh vs https) must dispatch');
});
test('an origin with no repository path never shows its host or user', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const clone = makeClone(dir, 'https://someuser@somehost');
  const r=runRepo({...env,TASK_STATE:'open',HETERO_REPO:'git@github:cookys/hangar.git'}, clone);
  assert.equal(JSON.parse(r.stdout).attempts[0].reason,'repo_mismatch');
  const all=r.stdout+r.stderr+fs.readFileSync(path.join(dir,'fleet-calls'),'utf8');
  assert.ok(!/someuser|somehost/.test(all));
});
test('an @ inside the repository path is kept over https and ssh', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const clone = makeClone(dir, 'git@github:cookys/repo@x');
  const r=runRepo({...env,TASK_STATE:'open',HETERO_REPO:'https://user@github/cookys/repo@x'}, clone);
  assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).attempts[0].status,'committed');
});
test('task body without hetero_dispatch JSON dispatches', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const clone = makeClone(dir, 'git@github:cookys/autopilot.git');
  const r=runRepo({...env,TASK_STATE:'open'}, clone);
  assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).attempts[0].status,'committed');
  assert.ok(fs.existsSync(path.join(dir,'calls')));
});
test('single-quoted Authorization value is redacted', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cred='single-secret';
  const table=path.join(dir,'routing-table.json');
  fs.writeFileSync(table, JSON.stringify({implementer_engines:{'model-a':{},'model-b':{}}}));
  stubDispatch(dir,[
    {out:JSON.stringify({status:'no_op',model:'model-a',error:`no_op failed: Authorization: '${cred}'`}),code:0},
    {out:'{"status":"committed","model":"model-b","commit":"abc123"}',code:0},
  ]);
  const r=run({...env,AUTOPILOT_ROUTING_TABLE_PATH:table,REDO_LANE_BUSY_DELAY_MS:'0',TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  const a=out.attempts[0];
  assert.ok(a.full_reason.includes('[REDACTED]'),`full_reason kept the single-quoted value unmasked: ${a.full_reason}`);
  assert.ok(!a.full_reason.includes(cred),`the single-quoted value is in full_reason: ${a.full_reason}`);
  const brief2=fs.readFileSync(path.join(dir,'brief-2'),'utf8');
  assert.ok(!brief2.includes(cred),'the single-quoted value reached the second round brief');
});

// Sixth-round quoted-secret-spaces: a quoted credential value containing whitespace must be
// masked through its closing quote, not only up to the first space.
test('quoted password containing whitespace is redacted whole', t => {
  const {dir,env}=setup(); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const table=path.join(dir,'routing-table.json');
  fs.writeFileSync(table, JSON.stringify({implementer_engines:{'model-a':{},'model-b':{}}}));
  stubDispatch(dir,[
    {out:JSON.stringify({status:'no_op',model:'model-a',error:'no_op failed: password="alpha beta"'}),code:0},
    {out:'{"status":"committed","model":"model-b","commit":"abc123"}',code:0},
  ]);
  const r=run({...env,AUTOPILOT_ROUTING_TABLE_PATH:table,REDO_LANE_BUSY_DELAY_MS:'0',TASK_STATE:'open'});
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  const a=out.attempts[0];
  assert.ok(a.full_reason.includes('[REDACTED]'),`full_reason kept the password unmasked: ${a.full_reason}`);
  assert.ok(!a.full_reason.includes('alpha') && !a.full_reason.includes('beta'),`part of the password is in full_reason: ${a.full_reason}`);
  const brief2=fs.readFileSync(path.join(dir,'brief-2'),'utf8');
  assert.ok(!brief2.includes('beta'),'part of the password reached the second round brief');
});
