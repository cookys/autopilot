# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# suite-timeout-secs: 240
# Hermetic broker transport + dispatch commit + observed-quota integration.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
unset AUTOPILOT_KIMI_LOCAL_ALLOW
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH
export HOME="$TEST_TMP/home" AUTOPILOT_LIVE_DIR="$TEST_TMP/live"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
export AUTOPILOT_PACE_FILE="$TEST_TMP/pace.json" AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json"
export AUTOPILOT_KIMI_BROKER_WORK_ROOT="$TEST_TMP/shared" AUTOPILOT_KIMI_BROKER_SOCK="$TEST_SHORT_TMP/broker.sock" AUTOPILOT_KIMI_BROKER_AUDIT="$TEST_TMP/missing-audit.tsv"
export AUTOPILOT_KIMI_GROUP_WRAPPER="$TEST_TMP/group-wrapper" DISPATCH_DETACH=0
export AUTOPILOT_TMP_LOG_RETENTION_DAYS=0
# Read-only /tmp hosts: pin the ticket lock to the per-test sandbox like the other dispatch suites.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.t/locks"
# Pin the broker group via the env seam so the group-wrapper fixtures below are hermetic on any
# host (the wrapper expects exactly this group as its first argument). Case (k) unsets it.
export AUTOPILOT_KIMI_BROKER_GROUP=lanegit
mkdir -p "$HOME" "$AUTOPILOT_KIMI_BROKER_WORK_ROOT" "$AUTOPILOT_SESSION_MODE_DIR" "$TEST_TMP/bin" "$TEST_TMP/repo/.claude" "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
printf '#!/usr/bin/env bash\n[ "$1" = lanegit ] && [ "$2" = -c ] || exit 99\nprintf "group\\n" >> "$AUTOPILOT_KIMI_BROKER_WORK_ROOT/../group-calls"\nexec bash -c "$3"\n' > "$AUTOPILOT_KIMI_GROUP_WRAPPER"
# A reverted local rail cannot touch a real CLI or login.
printf '#!/usr/bin/env bash\necho invoked >> "$AUTOPILOT_KIMI_BROKER_WORK_ROOT/../local-kimi-invocations"\nexit 99\n' > "$TEST_TMP/bin/kimi"
chmod +x "$AUTOPILOT_KIMI_GROUP_WRAPPER" "$TEST_TMP/bin/kimi"
export PATH="$TEST_TMP/bin:$PATH"
SBX="$TEST_TMP/repo"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.name=test -c user.email=t@t commit -q --allow-empty -m base
printf 'scaffold_tiers: off\n' > "$SBX/.claude/dispatch-config.md"
printf 'Create broker-created.txt.\n' > "$TEST_TMP/prompt"
printf 'done' > "$TEST_TMP/verdict"
: > "$TEST_TMP/connections"
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_ENDPOINT_KIMI_URL=https://api.moonshot.cn/v1 AUTOPILOT_ENDPOINT_KIMI_TOKEN=fixture-token
cat > "$TEST_TMP/server.js" <<'NODE'
const fs = require('fs'), net = require('net'), path = require('path'), cp = require('child_process');
const root = process.argv[2];
const diff = 'diff --git a/broker-created.txt b/broker-created.txt\nnew file mode 100644\nindex 0000000..ce01362\n--- /dev/null\n+++ b/broker-created.txt\n@@ -0,0 +1 @@\n+hello\n';
fs.writeFileSync(path.join(root, 'diff'), diff);
const server = net.createServer(socket => {
  fs.appendFileSync(path.join(root, 'connections'), 'connected\n');
  let text = '';
  socket.on('data', chunk => {
    text += chunk;
    if (!text.includes('\n')) return;
    const req = JSON.parse(text.slice(0, text.indexOf('\n')));
    const keys = Object.keys(req).sort().join(',');
    if (keys !== 'model,prompt,timeout_s,worktree') throw Error('unexpected request keys: ' + keys);
    fs.appendFileSync(path.join(root, 'requests'), JSON.stringify(req) + '\n');
    const stat = fs.statSync(req.worktree);
    const meta = { standalone: fs.statSync(path.join(req.worktree, '.git')).isDirectory(), mode: stat.mode & 0o777,
      shared: cp.execFileSync('git', ['-C', req.worktree, 'config', 'core.sharedRepository'], {encoding:'utf8'}).trim(),
      index_mode: fs.statSync(path.join(req.worktree, '.git/index')).mode & 0o777 };
    fs.writeFileSync(path.join(root, 'clone-meta'), JSON.stringify(meta));
    const verdict = fs.readFileSync(path.join(root, 'verdict'), 'utf8');
    let response;
    if (verdict === 'missing') {
      response = {ok: true, verdict: null, reason: '', rc: 0, diff, log:'fixture broker log\n', redactions: 1, run_id: 'broker-fixture-missing'};
    } else if (verdict === 'failed') {
      response = {ok: true, verdict: 'failed', reason: '', rc: 0, diff, log:'fixture broker log\n', redactions: 1, run_id: 'broker-fixture-failed'};
    } else {
      response = {ok: verdict === 'done', verdict, reason: 'fixture ' + verdict, rc: verdict === 'done' ? 0 : 9,
        diff, log:'fixture broker log\n', redactions: 71234, run_id: 'broker-fixture-' + verdict};
      if (verdict === 'stopped_billing') { response.billing_confirmed = true; response.billing_line = 'masked-fixture'; }
    }
    const respond = () => {
    socket.end(JSON.stringify(response) + '\n');
    };
    // Optional delay file (seconds): hold the reply past --idle-timeout to prove
    // broker runs are not idle-killed; a huge value models a broker that never replies.
    const delayFile = path.join(root, 'delay');
    if (fs.existsSync(delayFile)) {
      setTimeout(respond, Math.max(0, parseFloat(fs.readFileSync(delayFile, 'utf8')) * 1000) || 0);
    } else {
      respond();
    }
  });
});
server.listen(process.env.AUTOPILOT_KIMI_BROKER_SOCK, () => fs.writeFileSync(path.join(root, 'ready'), 'ready'));
NODE
node "$TEST_TMP/server.js" "$TEST_TMP" > "$TEST_TMP/server.log" 2>&1 &
BROKER_PID=$!
trap 'kill "$BROKER_PID" 2>/dev/null || true; wait "$BROKER_PID" 2>/dev/null || true; cleanup_test_tmp' EXIT
for ((i=0;i<100;i++)); do [ ! -f "$TEST_TMP/ready" ] || break; sleep 0.02; done
assert_file_exists "$TEST_TMP/ready" 'stub broker listening'
SCRIPT="${KIMI_BROKER_DISPATCH_SCRIPT:-$REPO_ROOT/scripts/dispatch-hetero.sh}"
run_dispatch() {
  local label="$1"; shift
  (cd "$SBX" && bash "$SCRIPT" --no-campaign --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off \
    --branch "broker-$label" --base develop --timeout 60s --prompt-file "$TEST_TMP/prompt" "$@") \
    > "$TEST_TMP/$label.json" 2> "$TEST_TMP/$label.stderr"
  DISPATCH_RC=$?
}
case_enabled() { [ "${KIMI_BROKER_TEST_CASE:-all}" = all ] || [ "$KIMI_BROKER_TEST_CASE" = "$1" ]; }
if case_enabled a; then
  run_dispatch a --runner kimi --model kimi-code/kimi-for-coding
  assert_eq "$DISPATCH_RC" 0 '(a) kimi broker dispatch exits 0'
  if [ "$DISPATCH_RC" -ne 0 ]; then cat "$TEST_TMP/a.stderr" "$TEST_TMP/a.json"; fi
  node - "$TEST_TMP" <<'NODE'
const fs=require('fs'),path=require('path'),assert=require('assert/strict'),crypto=require('crypto'),cp=require('child_process');
const root=process.argv[2], result=JSON.parse(fs.readFileSync(path.join(root,'a.json'),'utf8'));
assert.equal(result.status,'committed'); assert.equal(result.model,'kimi-code/kimi-for-coding');
assert.equal(result.error, null);
assert.equal(result.broker_verdict_unknown, undefined);
const req=JSON.parse(fs.readFileSync(path.join(root,'requests'),'utf8').trim().split('\n')[0]);
assert.deepEqual(Object.keys(req).sort(),['model','prompt','timeout_s','worktree']);
assert.equal(req.model,'kimi-code/kimi-for-coding'); assert.equal(req.timeout_s,60);
assert.equal(req.worktree,path.join(root,'shared',result.run_id));
assert.match(req.prompt,/^=== HARNESS DIRECTIVE/); assert.match(req.prompt,/Do NOT\ngit commit/);
assert.equal(result.broker_run_id,'broker-fixture-done');
assert.equal(result.broker_diff_sha16,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'diff'))).digest('hex').slice(0,16));
assert.equal(fs.existsSync(req.worktree),false);
const meta=JSON.parse(fs.readFileSync(path.join(root,'clone-meta')));
assert.equal(meta.standalone,true); assert.equal(meta.shared,'group'); assert.equal(meta.mode & 0o020,0o020); assert.equal(meta.index_mode & 0o020,0o020);
const git=(...args)=>cp.execFileSync('git',['-C',path.join(root,'repo'),...args],{encoding:'utf8'}).trim();
assert.equal(git('show','broker-a:broker-created.txt'),'hello');
assert.match(git('log','-1','--format=%s','broker-a'),/dispatch-hetero\(kimi\)/);
const response=JSON.parse(fs.readFileSync(result.agent_log+'.kimi-broker.json'));
assert.deepEqual(Object.keys(response).sort(),['billing_confirmed','billing_line','diff','log','reason','run_id','verdict']);
assert.equal('usage' in response, false); // broker response without usage stays usage-free
assert.match(fs.readFileSync(path.join(root,'group-calls'),'utf8'),/group/);
console.log('PASS (a) request, shared standalone clone, patch commit, broker metadata, cleanup');
NODE
  assert_eq "$?" 0 '(a) broker artifacts verified'
fi
if case_enabled b; then
  printf stopped_billing > "$TEST_TMP/verdict"
  run_dispatch b --runner kimi
  assert_eq "$DISPATCH_RC" 1 '(b) billing stop exits 1'
  node - "$TEST_TMP/b.json" "$REPO_ROOT" <<'NODE'
const fs=require('fs'),assert=require('assert/strict'),path=require('path');
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
assert.equal(r.status,'failed'); assert.equal(r.reason,'kimi_stopped_billing'); assert.equal(r.error,'kimi_stopped_billing');
assert.equal(r.commit,null);
const q=require(path.join(process.argv[3],'scripts/lib/kimi-quota-observe'));
assert.equal(q.exhaustedKimi(), true);
assert.equal(fs.existsSync(path.join(process.env.AUTOPILOT_KIMI_BROKER_WORK_ROOT,r.run_id)),false);
console.log('PASS (b) billing stop marks Kimi exhausted');
NODE
  assert_eq "$?" 0 '(b) billing quota observation verified'
  printf done > "$TEST_TMP/verdict"
fi
if case_enabled c; then
  BEFORE="$(wc -l < "$TEST_TMP/connections" 2>/dev/null || echo 0)"
  run_dispatch c --runner kimi --model gpt-5.5
  assert_eq "$DISPATCH_RC" 2 '(c) non-composer is precondition failure'
  assert_contains "$(cat "$TEST_TMP/c.json")" precondition_failed '(c) result status'
  assert_contains "$(cat "$TEST_TMP/c.json")" 'requires a matching model' '(c) clear model error'
  AFTER="$(wc -l < "$TEST_TMP/connections" 2>/dev/null || echo 0)"
  assert_eq "$BEFORE" "$AFTER" '(c) no socket connection'
  AUTOPILOT_KIMI_BROKER_MODEL_PATTERN='[' run_dispatch c-invalid --runner kimi
  assert_eq "$DISPATCH_RC" 2 '(c) invalid configured model pattern is a precondition failure'
  assert_eq "$BEFORE" "$(wc -l < "$TEST_TMP/connections")" '(c) invalid pattern makes no connection'
  AUTOPILOT_KIMI_BROKER_MODEL_PATTERN='^deployment-model$' node -e 'require(process.argv[1]).validateModel("deployment-model", "kimi")' "$REPO_ROOT/scripts/lib/cursor-broker-client.js"
  assert_eq "$?" 0 '(c) configured model pattern replaces deployment grammar'
fi
if case_enabled d; then
  BEFORE="$(wc -l < "$TEST_TMP/connections" 2>/dev/null || echo 0)"
  AUTOPILOT_TEST_CN_GATE_OFF=0 run_dispatch d-private --runner kimi
  assert_eq "$DISPATCH_RC" 2 '(d) Kimi cannot receive work from a private git checkout'
  assert_contains "$(cat "$TEST_TMP/d-private.json")" cn_model_dispatch_barred '(d) refusal names the cloud gate'
  AFTER="$(wc -l < "$TEST_TMP/connections" 2>/dev/null || echo 0)"
  assert_eq "$BEFORE" "$AFTER" '(d) private workdir is refused before broker connection'
fi
if case_enabled e; then
  node - "$REPO_ROOT" "$TEST_TMP" <<'AVAIL'
const fs=require('fs'),path=require('path'),assert=require('assert/strict'),cp=require('child_process'),Module=require('module');
const repo=process.argv[2],root=process.argv[3];
const broker=require(path.join(repo,'scripts/lib/cursor-broker-client'));
const q=require(path.join(repo,'scripts/lib/kimi-quota-observe'));
const pace=require(path.join(repo,'scripts/pace-select'));
const readiness=require(path.join(repo,'src/readiness/probe'));
// Exercise the real private admission functions, preserving their module-relative imports.
function admission(file, names) {
  const filename=path.join(repo,file),mod=new Module(filename,module);mod.filename=filename;mod.paths=Module._nodeModulePaths(path.dirname(filename));
  mod._compile(fs.readFileSync(filename,'utf8').replace(/\nmain\(\);\s*$/, '')+'\nmodule.exports={'+names.join(',')+'};',filename);
  return mod.exports;
}
const topology=admission('scripts/resolve-dispatch-topology.js',['getInstalledRunners']);
const jury=admission('scripts/review-jury.js',['runnerFound']);
const fake=path.join(process.env.HOME,'.kimi-code/bin/kimi');
fs.mkdirSync(path.dirname(fake),{recursive:true});fs.writeFileSync(fake,'#!/bin/sh\necho invoked >> "'+path.join(root,'local-kimi-invocations')+'"\nexit 99\n',{mode:0o755});
const now=new Date(),data={schema:'capacity.pace/1',generated_at:now.toISOString(),rows:[{
 pool:'kimi',class:'other',status:'ok',stale:false,seen_at:now.toISOString(),used_pct:20,expected_pct:40,hours_to_reset:12,reset_at:new Date(+now+43200000).toISOString()
}]};
fs.writeFileSync(process.env.AUTOPILOT_PACE_FILE,JSON.stringify(data));
const select=()=>pace.selectEngine({pace:data,role:'implementer',checkEndpoint:()=>true,env:process.env,
  // Pin every other implementer key out: this assertion isolates broker availability as the
  // kimi gate. Paid subscriptions with no weekly reading (minimax, deepseek-flash, glm-go)
  // now rank ahead of measured readings, and host state (CN game-repo gate, grok probe)
  // can otherwise pick a different engine even when the broker socket is reachable.
  exclude:['agy','glm','codex','grok','minimax','minimax-m4','deepseek-flash','glm-go'],
  // Same pinning as checkEndpoint above: the CN game-repo bar is judged from the
  // host repo's origin (fail-closed when unrecognizable) and is covered by (d)/(e-private).
  cnRepoBarred:false});
const original=process.env.AUTOPILOT_KIMI_BROKER_SOCK;
function check(expected) {
 assert.equal(broker.brokerAvailable('kimi'),expected);
 assert.equal(jury.runnerFound({bin:'kimi'}),false, 'jury uses the stopped local CLI');
 assert.equal(Boolean(topology.getInstalledRunners(repo).kimi),expected);
 const cached=require(path.join(repo,'scripts/lib/topology-runners'));
 const ladders=Object.fromEntries(cached.RUNG_LISTS.map(key=>[key,[{runner:'kimi',engine:'kimi-code/k3',effort:'high'}]]));
 const skips=cached.findUnknownRungs(ladders,cached.knownRunnerSet(),{});
 assert.equal(skips.some(s=>s.list==='implementer_ladder'),!expected);
 assert.equal(skips.filter(s=>s.list!=='implementer_ladder').length,cached.RUNG_LISTS.length-1);
 assert.equal(readiness.probeSafeSurface({tuple:{runner:'kimi',endpoint:null}}).reason,'kimi_local_stopped');
 assert.equal(select().engine==='kimi',expected);
 for (const role of ['reviewer','author']) {
  assert.notEqual(pace.selectEngine({pace:data,role,checkEndpoint:()=>true,env:process.env}).engine,'kimi',role+' cannot use the broker');
 }
 const localTopology=admission('scripts/resolve-dispatch-topology.js',['kimiAvailableForRole']);
 for (const role of ['reviewer','author','consult','discuss']) assert.equal(localTopology.kimiAvailableForRole(role),false);
 const probe=cp.spawnSync('bash',[path.join(repo,'scripts/probe-engine-capability.sh'),'quota','--runner','kimi','--model','fixture','--safe','--store',path.join(root,'safe-probe')],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
 assert.equal(probe.status,3);assert.match(probe.stdout,/kimi_local_stopped/);
}
q.observe({verdict:'done'});
process.env.AUTOPILOT_KIMI_BROKER_SOCK=path.join(root,'missing.sock');check(false);
// A normal file at the socket path is unavailable too.
fs.writeFileSync(process.env.AUTOPILOT_KIMI_BROKER_SOCK,'fixture');check(false);
process.env.AUTOPILOT_KIMI_BROKER_SOCK=original;check(true);
process.env.AUTOPILOT_KIMI_BROKER_MODEL_PATTERN='[';check(false);
delete process.env.AUTOPILOT_KIMI_BROKER_MODEL_PATTERN;check(true);
q.observe({verdict:'stopped_billing', billing_confirmed:true});check(false);
q.observe({verdict:'done',text:'old rate limit text'});check(true);
assert.equal(fs.existsSync(path.join(root,'local-kimi-invocations')),false);
console.log('PASS (e) broker pace/topology follow socket/quota; local jury/readiness/capability remain stopped');
AVAIL
  assert_eq "$?" 0 '(e) broker selectors and local probe gates verified'
  BEFORE="$(wc -l < "$TEST_TMP/connections" 2>/dev/null || echo 0)"
  AUTOPILOT_TEST_CN_GATE_OFF=0 run_dispatch e-private --runner kimi
  assert_eq "$DISPATCH_RC" 2 '(e) private repository cannot dispatch to Kimi'
  AFTER="$(wc -l < "$TEST_TMP/connections" 2>/dev/null || echo 0)"
  assert_eq "$BEFORE" "$AFTER" '(e) private repository refusal precedes broker connection'
fi
if case_enabled f; then
  printf 'Create broker-created.txt.\n' > "$TEST_TMP/prompt"
  for verdict in rejected agent_failed timeout; do
    printf '%s' "$verdict" > "$TEST_TMP/verdict"
    run_dispatch "f-$verdict" --runner kimi
    assert_eq "$DISPATCH_RC" 1 "(f) $verdict exits 1"
    node - "$TEST_TMP/f-$verdict.json" "$verdict" <<'NODE'
const fs=require('fs'),assert=require('assert/strict'),path=require('path');
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),v=process.argv[3];
assert.equal(r.status,v==='timeout'?'failure':'failed');
assert.equal(r.reason,'fixture '+v); assert.equal(r.commit,null);
assert.equal(r.timed_out,v==='timeout');
assert.equal(fs.existsSync(path.join(process.env.AUTOPILOT_KIMI_BROKER_WORK_ROOT,r.run_id)),false);
NODE
    assert_eq "$?" 0 "(f) $verdict mapping and cleanup"
  done
fi
if case_enabled g; then
  BEFORE="$(wc -l < "$TEST_TMP/connections")"
  node - "$TEST_TMP/prompt" <<'LARGE'
require('fs').writeFileSync(process.argv[2], 'x'.repeat(65537));
LARGE
  run_dispatch g --runner kimi
  assert_eq "$DISPATCH_RC" 2 '(g) broker prompt over 64 KiB refused locally'
  assert_contains "$(cat "$TEST_TMP/g.json")" '64 KiB' '(g) broker byte ceiling'
  assert_eq "$BEFORE" "$(wc -l < "$TEST_TMP/connections")" '(g) oversized prompt makes no connection'
fi
if case_enabled h; then
  # Socket failure must never fall back to this machine's CLI.
  AUTOPILOT_KIMI_BROKER_SOCK="$TEST_SHORT_TMP/absent.sock" run_dispatch h-absent --runner kimi
  assert_eq "$DISPATCH_RC" 2 '(h) absent broker refuses before dispatch'
  assert_contains "$(cat "$TEST_TMP/h-absent.json")" "kimi broker path missing: $TEST_SHORT_TMP/absent.sock (set AUTOPILOT_KIMI_BROKER_SOCK/AUTOPILOT_KIMI_BROKER_WORK_ROOT, configure " '(h) socket refusal names the missing path and the seams'
  assert_contains "$(cat "$TEST_TMP/h-absent.json")" "broker-paths.json, or use --kimi-bin for the local CLI)" '(h) socket refusal names the paths file and the local CLI seam'
  assert_file_absent "$TEST_TMP/local-kimi-invocations" '(h) absent socket never starts local Kimi'
  run_dispatch h-local --runner kimi --kimi-bin "$TEST_TMP/bin/kimi" --model kimi-code/kimi-for-coding
  assert_eq "$DISPATCH_RC" 2 '(h) explicit local CLI refuses'
  assert_contains "$(cat "$TEST_TMP/h-local.json")" kimi_local_stopped '(h) local CLI keeps stop gate'
  AUTOPILOT_TEST_CN_GATE_OFF=1 bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner kimi \
    --model kimi-code/kimi-for-coding --diff-file "$TEST_TMP/prompt" --context-window off \
    > "$TEST_TMP/h-review.json" 2> "$TEST_TMP/h-review.stderr"
  assert_eq "$?" 2 '(h) local review refuses'
  assert_contains "$(cat "$TEST_TMP/h-review.json")" kimi_local_stopped '(h) review keeps stop gate'
  assert_file_absent "$TEST_TMP/local-kimi-invocations" '(h) stopped local paths never invoke binary'
fi
if case_enabled i; then
  # Case (g) leaves a 64 KiB prompt in place. Restore the short fixture before the commit cases.
  printf 'Create broker-created.txt.\n' > "$TEST_TMP/prompt"
  # Commit landed, broker verdict is JSON null. Must stay committed and name the raw verdict.
  printf 'missing' > "$TEST_TMP/verdict"
  run_dispatch i --runner kimi
  assert_eq "$DISPATCH_RC" 0 '(i) missing verdict with a commit exits 0'
  node - "$TEST_TMP/i.json" <<'NODE'
const fs=require('fs'),assert=require('assert/strict');
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
assert.equal(r.status,'committed');
assert.equal(r.files_changed,1);
assert.ok(r.commit);
assert.equal(r.error,null);
assert.equal(r.broker_verdict_unknown,'null');
NODE
  assert_eq "$?" 0 '(i) committed with broker_verdict_unknown'
  printf 'done' > "$TEST_TMP/verdict"
fi
if case_enabled j; then
  # Case (g) leaves a 64 KiB prompt in place. Restore the short fixture before the commit cases.
  printf 'Create broker-created.txt.\n' > "$TEST_TMP/prompt"
  # Commit landed, explicit verdict "failed", empty reason. Error must name the verdict.
  printf 'failed' > "$TEST_TMP/verdict"
  run_dispatch j --runner kimi
  assert_eq "$DISPATCH_RC" 1 '(j) explicit failed verdict exits 1'
  node - "$TEST_TMP/j.json" <<'NODE'
const fs=require('fs'),assert=require('assert/strict');
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
assert.equal(r.status,'failed');
assert.equal(r.files_changed,1);
assert.ok(r.commit);
assert.match(String(r.error), /verdict=failed/);
assert.notEqual(r.error, 'broker failed');
NODE
  assert_eq "$?" 0 '(j) empty reason names verdict=failed'
  printf 'done' > "$TEST_TMP/verdict"
fi
if case_enabled k; then
  # No group configured and the socket group unreadable (000 dir): refuse up front. The message
  # must name the socket path and the AUTOPILOT_KIMI_BROKER_GROUP seam, never a hard-coded group.
  denied="$TEST_TMP/kimi-sock-denied"
  mkdir -p "$denied"
  chmod 000 "$denied"
  sock="$denied/sock"
  # A wrapper that still cannot see the socket, so the probe must not fall through to real sg.
  k_wrapper="$TEST_TMP/k-group-wrapper"
  printf '#!/usr/bin/env bash\nbash -c "$3"\n' > "$k_wrapper"
  chmod +x "$k_wrapper"
  _saved_kimi_group="${AUTOPILOT_KIMI_BROKER_GROUP:-}"
  unset AUTOPILOT_KIMI_BROKER_GROUP
  avail_msg="$(AUTOPILOT_KIMI_BROKER_SOCK="$sock" AUTOPILOT_KIMI_GROUP_WRAPPER="$k_wrapper" node "$REPO_ROOT/scripts/lib/cursor-broker-client.js" available kimi 2>&1)"
  avail_rc=$?
  AUTOPILOT_KIMI_BROKER_SOCK="$sock" run_dispatch k-denied --runner kimi
  if [ -n "$_saved_kimi_group" ]; then export AUTOPILOT_KIMI_BROKER_GROUP="$_saved_kimi_group"; fi
  chmod 755 "$denied" || true
  assert_eq "$avail_rc" 2 '(k) unresolvable group is a hard client error'
  assert_contains "$avail_msg" "kimi broker group unknown (socket: $denied/sock)" '(k) refusal names the socket path'
  assert_contains "$avail_msg" "AUTOPILOT_KIMI_BROKER_GROUP" '(k) refusal names the env seam'
  assert_not_contains "$avail_msg" "lanegit" '(k) refusal carries no hard-coded group'
  assert_eq "$DISPATCH_RC" 2 '(k) dispatch refuses the unresolvable group'
  assert_contains "$(cat "$TEST_TMP/k-denied.json")" "kimi broker group unknown (socket: $denied/sock)" '(k) precondition is the group message'
  assert_not_contains "$(cat "$TEST_TMP/k-denied.json")" "lanegit" '(k) precondition carries no hard-coded group'
  assert_not_contains "$(cat "$TEST_TMP/k-denied.json")" 'quota' '(k) group refusal is not rephrased as quota'
fi
if case_enabled l; then
  denied="$TEST_SHORT_TMP/kimi-sock-group"
  mkdir -p "$denied"
  sock="$denied/sock"
  node -e 'const net=require("net"); const s=net.createServer(); s.listen(process.argv[1], () => {});' "$sock" &
  group_sock_pid=$!
  for ((i=0; i<50; i++)); do [ -S "$sock" ] && break; sleep 0.02; done
  assert_file_exists "$sock" '(l) unix socket exists before the dir is closed'
  chmod 000 "$denied"
  l_wrapper="$TEST_TMP/l-group-wrapper"
  cat > "$l_wrapper" <<EOF
#!/usr/bin/env bash
[ "\$1" = lanegit ] && [ "\$2" = -c ] || exit 99
chmod 755 $(printf '%q' "$denied")
bash -c "\$3"
rc=\$?
chmod 000 $(printf '%q' "$denied") || true
exit \$rc
EOF
  chmod +x "$l_wrapper"
  mkdir -p "$TEST_TMP/live-group-empty"
  AUTOPILOT_LIVE_DIR="$TEST_TMP/live-group-empty" AUTOPILOT_KIMI_BROKER_SOCK="$sock" AUTOPILOT_KIMI_GROUP_WRAPPER="$l_wrapper" \
    node "$REPO_ROOT/scripts/lib/cursor-broker-client.js" available kimi >/dev/null
  avail_rc=$?
  chmod 755 "$denied" || true
  kill "$group_sock_pid" 2>/dev/null || true
  wait "$group_sock_pid" 2>/dev/null || true
  assert_eq "$avail_rc" 0 '(l) group wrapper probe reaches a socket the process cannot see'
fi
if case_enabled m; then
  denied="$TEST_TMP/kimi-sock-now"
  mkdir -p "$denied"
  chmod 000 "$denied"
  sock="$denied/sock"
  m_wrapper="$TEST_TMP/m-group-wrapper"
  m_log="$TEST_TMP/m-recorded"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$3" > %q\nexit 0\n' "$m_log" > "$m_wrapper"
  chmod +x "$m_wrapper"
  node - "$REPO_ROOT" "$sock" "$m_wrapper" <<'NODE'
const assert = require('assert/strict');
const broker = require(process.argv[2] + '/scripts/lib/cursor-broker-client');
const env = Object.assign({}, process.env, {
  AUTOPILOT_KIMI_BROKER_SOCK: process.argv[3],
  AUTOPILOT_KIMI_GROUP_WRAPPER: process.argv[4],
});
const now = 1700000000000;
assert.equal(broker.brokerAvailable('kimi', { env, now }), true);
NODE
  node_rc=$?
  chmod 755 "$denied" || true
  assert_eq "$node_rc" 0 '(m) brokerAvailable with now returns through the wrapper'
  assert_contains "$(cat "$m_log")" 'available-direct' '(m) probe uses available-direct'
  assert_contains "$(cat "$m_log")" '1700000000000' '(m) denied probe passes now'
fi
if case_enabled n; then
  # The kimi broker only accepts a worktree under its own work root (it realpath-checks
  # the path before spawning). Broker mode without a caller-pinned --worktree-parent must
  # therefore create the dispatch worktree under the work root, not in the repo's default
  # hetero-wt placement. Negative control: with the default removed, the worktree lands
  # outside the work root and the first node assertion goes red.
  printf 'Create broker-created.txt.\n' > "$TEST_TMP/prompt"
  run_dispatch n --runner kimi
  assert_eq "$DISPATCH_RC" 0 '(n) broker dispatch without --worktree-parent exits 0'
  if [ "$DISPATCH_RC" -ne 0 ]; then cat "$TEST_TMP/n.json" "$TEST_TMP/n.stderr"; fi
  node - "$TEST_TMP/n.json" <<'NODE'
const fs=require('fs'),assert=require('assert/strict'),path=require('path');
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const root=fs.realpathSync(process.env.AUTOPILOT_KIMI_BROKER_WORK_ROOT);
assert.equal(r.status,'committed');
assert.ok(typeof r.worktree==='string' && r.worktree, 'result carries the dispatch worktree path');
assert.ok(r.worktree.startsWith(root+path.sep), 'dispatch worktree sits under the broker work root (got: '+r.worktree+')');
console.log('PASS (n) broker worktree defaults under the broker work root');
NODE
  assert_eq "$?" 0 '(n) worktree under the broker work root by default'
  n_parent="$TEST_TMP/n-parent"
  mkdir -p "$n_parent"
  run_dispatch n-parent --runner kimi --worktree-parent "$n_parent"
  assert_eq "$DISPATCH_RC" 0 '(n) explicit --worktree-parent dispatch exits 0'
  node - "$TEST_TMP/n-parent.json" "$n_parent" <<'NODE'
const fs=require('fs'),assert=require('assert/strict'),path=require('path');
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),parent=fs.realpathSync(process.argv[3]);
assert.equal(r.status,'committed');
assert.ok(r.worktree.startsWith(parent+path.sep), 'explicit --worktree-parent wins over the work root (got: '+r.worktree+')');
console.log('PASS (n) explicit --worktree-parent wins');
NODE
  assert_eq "$?" 0 '(n) explicit --worktree-parent wins'
fi
if case_enabled o; then
  # Broker reply slower than --idle-timeout (8s vs 2s): idle must not kill it.
  # Negative control: removing WATCHDOG_BROKER=1 from the kimi arm kills this at 2s.
  printf 'Create broker-created.txt.\n' > "$TEST_TMP/prompt"
  printf done > "$TEST_TMP/verdict"
  printf '8' > "$TEST_TMP/delay"
  AUTOPILOT_HETERO_SAMPLE_S=1 run_dispatch o --runner kimi --idle-timeout 2s
  rm -f "$TEST_TMP/delay"
  assert_eq "$DISPATCH_RC" 0 '(o) slow broker reply past --idle-timeout exits 0'
  if [ "$DISPATCH_RC" -ne 0 ]; then cat "$TEST_TMP/o.stderr" "$TEST_TMP/o.json"; fi
  node - "$TEST_TMP/o.json" <<'NODE'
const fs=require('fs'),assert=require('assert/strict');
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
assert.equal(r.status,'committed');
assert.equal(r.idle_timeout_seconds,2);
assert.equal(r.idle_timeout_source,'broker_disabled');
assert.equal(r.hard_timeout_seconds,120);
assert.equal(r.hard_timeout_source,'broker');
NODE
  assert_eq "$?" 0 '(o) broker result reports broker_disabled with numeric idle seconds'
  assert_contains "$(cat "$TEST_TMP/o.stderr")" 'idle=2s (broker_disabled)' '(o) watch-limits line reports broker_disabled'
  assert_contains "$(cat "$TEST_TMP/o.stderr")" 'hard=120s (broker)' '(o) watch-limits line reports broker hard cap'
  assert_contains "$(cat "$TEST_TMP/o.stderr")" 'wall=120s' '(o) watch-limits line reports broker wall cap'
  assert_contains "$(cat "$TEST_TMP/o.stderr")" '--idle-timeout 2s does not apply to broker runs' '(o) stderr notes --idle-timeout does not apply'
fi
if case_enabled p; then
  # Broker never replies: a shorter --hard-timeout still ends the run (broker+60
  # would be 120s here, so finishing in <30s proves the hard cap is honoured).
  printf 'Create broker-created.txt.\n' > "$TEST_TMP/prompt"
  printf done > "$TEST_TMP/verdict"
  printf '3600' > "$TEST_TMP/delay"
  _p_start="$(date +%s)"
  AUTOPILOT_HETERO_SAMPLE_S=1 run_dispatch p --runner kimi --idle-timeout 2s --hard-timeout 5s
  _p_elapsed=$(( $(date +%s) - _p_start ))
  rm -f "$TEST_TMP/delay"
  assert_eq "$([ "$_p_elapsed" -lt 30 ] && echo 1 || echo 0)" 1 '(p) silent broker ends via short --hard-timeout (<30s)'
  node - "$TEST_TMP/p.json" <<'NODE'
const fs=require('fs'),assert=require('assert/strict');
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
assert.equal(r.timed_out,true);
assert.equal(r.idle_timeout_source,'broker_disabled');
assert.equal(r.timeout_kind,'hard');
assert.equal(r.hard_timeout_seconds,5);
assert.equal(r.hard_timeout_source,'flag');
assert.match(String(r.error), /hard timeout \(5s\)/);
NODE
  assert_eq "$?" 0 '(p) silent broker result is a hard timeout'
  assert_contains "$(cat "$TEST_TMP/p.stderr")" 'hard=5s (flag)' '(p) watch-limits line reports explicit hard cap'
fi
finalize_test
