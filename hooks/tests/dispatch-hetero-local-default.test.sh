#!/usr/bin/env bash
unset AUTOPILOT_TOKEN_SEAT
# Implementer dispatch defaults to the local qwen seat.
# Red on a dispatch-hetero.sh that still sends an omitted --runner to grok.
# Stub claude / stub grok only. No live CLI and no HTTP endpoint.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
export AUTOPILOT_GROK_PROBE=off  # no live grok probe (a paid PONG call) from an unpinned pace selection

TEST_NAME="dispatch-hetero-local-default"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json"
export AUTOPILOT_PACE_FILE="$TEST_TMP/missing-pace.json"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export AUTOPILOT_LOCAL_SLOT_RR_FILE="$TEST_TMP/local-slot-rr.json"
export AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token
export AUTOPILOT_LOCAL_SLOTS_CMD='printf %s '"'"'{"free":1,"draining":false}'"'"''
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
LEASE_STATUS_FILE="$TEST_TMP/lease-status"
LEASE_LOG="$TEST_TMP/lease-requests.jsonl"
GATE_LOG="$TEST_TMP/cn-gate-requests.jsonl"
printf '201\n' > "$LEASE_STATUS_FILE"
LEASE_BUSY_FILE="$TEST_TMP/lease-endpoint-busy"
LEASE_PORT_FILE="$TEST_TMP/lease.port"
node - "$LEASE_STATUS_FILE" "$LEASE_LOG" "$LEASE_PORT_FILE" "$LEASE_BUSY_FILE" <<'NODE' >/dev/null 2>&1 &
const http = require('http'), fs = require('fs');
const [statusFile, logFile, portFile, busyFile] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  const chunks=[]; req.on('data', c=>chunks.push(c)); req.on('end', ()=>{
    let bodyModel = null; try { bodyModel = JSON.parse(Buffer.concat(chunks).toString('utf8')).model || null; } catch (_) {}
    fs.appendFileSync(logFile, JSON.stringify({method:req.method,url:req.url,auth:req.headers.authorization||null,model:bodyModel})+'\n');
    if (req.method === 'GET' && req.url === '/v1/models' && fs.readFileSync(busyFile,'utf8').trim() === 'busy') { res.writeHead(503); res.end(); return; }
    if (req.method === 'GET' && req.url === '/v1/models') { let ids = ['GLM-5.3-Flash-NVFP4']; try { ids = fs.readFileSync(busyFile + '.models','utf8').split(/\s+/).filter(Boolean); } catch (_) {} res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({data:ids.map(id=>({id}))})); return; }
    if (req.method === 'POST' && req.url === '/v1/local/lease') {
      const status = Number(fs.readFileSync(statusFile,'utf8').trim());
      if (status !== 201) { res.writeHead(status); res.end('{}'); return; }
      res.writeHead(201, {'content-type':'application/json'}); res.end(JSON.stringify({lease_id:'test-lease-id',ttl_s:180})); return;
    }
    if (req.method === 'POST' && req.url.endsWith('/heartbeat')) { res.writeHead(200); res.end('{}'); return; }
    if (req.method === 'POST' && req.url === '/v1/messages/count_tokens') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({input_tokens:1})); return; }
    if (req.method === 'POST' && req.url === '/v1/messages') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({id:'stub-message',type:'message',role:'assistant',content:[{type:'text',text:'ok'}],model:'qwen',stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:1}})); return; }
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    res.writeHead(404); res.end();
  });
});
server.listen(0,'127.0.0.1',()=>fs.writeFileSync(portFile,String(server.address().port)));
NODE
LEASE_SERVER_PID=$!
XDG_RUNTIME_DIR=""   # set in case (c) below; removed on EXIT by cleanup_lease_server
# This trap registration replaced lib.sh's `trap cleanup_test_tmp EXIT`, so the
# TEST_TMP cleanup is chained back in at the end — otherwise the whole sandbox
# (and the case-(c) XDG scratch inside it) leaked into the temp root on exit.
cleanup_lease_server() {
  kill "$LEASE_SERVER_PID" 2>/dev/null || true
  wait "$LEASE_SERVER_PID" 2>/dev/null || true
  if [ -n "${F1B_STANDIN_PID:-}" ]; then
    kill "$F1B_STANDIN_PID" 2>/dev/null || true
    wait "$F1B_STANDIN_PID" 2>/dev/null || true
  fi
  # Top-level process only: a forked subshell's inherited EXIT trap must not
  # delete the XDG scratch while the suite is still running (see lib.sh).
  if [ "$BASHPID" = "${__LD_TOP_BASHPID:-}" ] && [ -n "${XDG_RUNTIME_DIR:-}" ]; then
    chmod -R u+w "$XDG_RUNTIME_DIR" 2>/dev/null || true
    rm -rf "$XDG_RUNTIME_DIR"
  fi
  cleanup_test_tmp
}
__LD_TOP_BASHPID="$BASHPID"
trap cleanup_lease_server EXIT
for _i in 1 2 3 4 5 6 7 8 9 10; do [ -s "$LEASE_PORT_FILE" ] && break; sleep 0.1; done
LEASE_PORT="$(cat "$LEASE_PORT_FILE")"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:${LEASE_PORT}"
export AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:${LEASE_PORT}"
export AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN=fake-test-token
# The routing table's implementer endpoint resolves through the same lease server: a run that
# defaults to the table seat must find its URL here, not in the operator's endpoints.env.
TABLE_IMPL_ROW_EARLY="$(node "$REPO_ROOT/scripts/lib/routing-table.js" role implementer)"
TABLE_IMPL_ENDPOINT_EARLY="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).endpoint||""))' "$TABLE_IMPL_ROW_EARLY")"
if [ -n "$TABLE_IMPL_ENDPOINT_EARLY" ]; then
  export "AUTOPILOT_ENDPOINT_${TABLE_IMPL_ENDPOINT_EARLY^^}_URL=http://127.0.0.1:${LEASE_PORT}"
fi
# This host blocks user namespaces (NoNewPrivs), so real bwrap cannot start and every local case
# would die in sandbox_preflight. A pass-through shim (runner-smoke pattern) stands in: it consumes
# the mount args, honours --chdir and exports the --setenv pairs, then execs the worker argv. The
# rail's own sandbox checks (preflight probe, deny probe, argv shape) still run; only the kernel
# namespace is substituted.
mkdir -p "$TEST_TMP/bin"
cat > "$TEST_TMP/bin/bwrap" <<'BWRAP_SHIM'
#!/usr/bin/env bash
# Consume every option, then exec the worker argv. Each arm below shifts exactly the arity
# bwrap itself gives that flag; a wrong count desynchronises the loop and the shim ends up
# exec'ing a mount PATH (e.g. `--dev /dev --proc /proc true` -> `exec /proc true`, exit 126),
# which sandbox_preflight reads as "bwrap cannot start here" and fails the case closed.
#   2 tokens: --ro-bind|--bind|--dev-bind|--rbind SRC DEST, --chdir DIR, --setenv K V, --unsetenv K, --perms MODE
#   1 token:  --dev DIR, --proc DIR, --tmpfs DIR, --die-with-parent, --new-session
workdir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ro-bind|--bind|--dev-bind|--rbind|--setenv)
      case "$1" in
        --setenv) export "$2=$3" ;;
      esac
      shift 3 ;;
    --dev|--proc|--tmpfs) shift 2 ;;
    --chdir) workdir="$2"; shift 2 ;;
    --unsetenv) unset "$2"; shift 2 ;;
    --perms) shift 2 ;;
    --die-with-parent|--new-session) shift 1 ;;
    --) shift 1; break ;;
    -*) shift 1 ;;
    *) break ;;
  esac
done
if [ -n "$workdir" ]; then cd "$workdir" || exit 9; fi
exec "$@"
BWRAP_SHIM
chmod +x "$TEST_TMP/bin/bwrap"
# The mount-isolation probe (worker-containment.sh) unshares a private mount namespace per worker;
# this host's user namespaces are blocked, so the probe would fail closed. Force the no_root mode
# the sibling dispatch suites use: the bwrap shim above is still the worker container.
export WORKER_MOUNT_FORCE_MODE=no_root
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
unset AUTOPILOT_QUALIFICATION_OVERRIDE AUTOPILOT_DISPATCH_ROLE AUTOPILOT_TASK_CLASS 2>/dev/null || true

# The qualified implementer seat the rail defaults to. Read from the table (the same source the
# script reads) so a rename re-points the suite instead of silently failing it. (The URL for the
# table endpoint is already exported above, next to the other endpoint URLs.)
TABLE_IMPL_ROW="$(node "$REPO_ROOT/scripts/lib/routing-table.js" role implementer)"
TABLE_IMPL_MODEL="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).model||""))' "$TABLE_IMPL_ROW")"
TABLE_IMPL_ENDPOINT="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).endpoint||""))' "$TABLE_IMPL_ROW")"
if [ -z "$TABLE_IMPL_MODEL" ] || [ -z "$TABLE_IMPL_ENDPOINT" ]; then
  echo "FAIL [$TEST_NAME] fixture: routing-table roles.implementer names no model/endpoint" >&2
  exit 1
fi

GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
$GIT -C "$SBX" init -q
$GIT -C "$SBX" commit -q --allow-empty -m base

LEASE_SLEEP_FILE="$TEST_TMP/lease-worker-sleep"
: > "$LEASE_SLEEP_FILE"
STUB_CLAUDE="$TEST_TMP/bin/claude"
write_stub_claude() {
  # run_worker() launches children under `env -i` (worker env allowlist), so sleep
  # duration travels via a baked file path rather than an ambient env var.
  cat > "$STUB_CLAUDE" <<EOF
#!/usr/bin/env bash
printf 'called\n' >> "$TEST_TMP/claude-calls"
cat > got-prompt.txt
pwd > worktree-pwd.txt
printf '%s\n' "\$@" > local-argv.txt
printf 'base=%s\ntoken=%s\n' "\${ANTHROPIC_BASE_URL:-}" "\${ANTHROPIC_AUTH_TOKEN:-}" >> local-argv.txt
_sleep_s="\$(cat "$LEASE_SLEEP_FILE" 2>/dev/null || true)"
[ -z "\$_sleep_s" ] || sleep "\$_sleep_s"
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
  chmod +x "$STUB_CLAUDE"
}
write_stub_claude

REAL_NODE="$(command -v node)"
cat > "$TEST_TMP/local-model-names-fixture.js" <<'NODE'
const names = require(process.argv[2]);
const doc = names.load();
doc.endpoints.qwen_local.aliases.push('qwen');
const result = names.check(doc, process.argv[4], process.argv[5]);
for (const line of result.lines) process.stderr.write(line + '\n');
if (result.hint) process.stderr.write(result.hint + '\n');
process.exit(result.ok ? 0 : 2);
NODE
cat > "$TEST_TMP/bin/node" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == */local-model-names.js && "\${2:-}" == check ]]; then
  exec "$REAL_NODE" "$TEST_TMP/local-model-names-fixture.js" "\$@"
fi
if [[ " \$* " == *"cn-model-dispatch-gate.js check"* ]]; then
  printf '%s\n' "\$*" >> "$GATE_LOG"
  if { [[ " \$* " == *"--runner cc-shim"*"--model qwen"*"prompt-l2.txt"* ]] \
       || [[ " \$* " == *"--runner local"*"--model qwen"*"prompt-l2.txt"* ]]; } \
     || [[ " \$* " == *"--runner cc-shim"*"--model qwen"*"prompt-l3.txt"* ]]; then
    echo 'cn_model_dispatch_barred alibaba local_name_external_host (01M7E2A1, d-1dfcf757)' >&2
    exit 3
  fi
fi
exec "$REAL_NODE" "\$@"
EOF
chmod +x "$TEST_TMP/bin/node"

export GROK_ARGV="$TEST_TMP/grok.argv"
export GROK_WT_PWD="$TEST_TMP/grok-wt-pwd"
STUB_GROK="$TEST_TMP/grok"
cat > "$STUB_GROK" <<EOF
#!/usr/bin/env bash
case " \$* " in
  *" __autopilot_probe__ "*)
    echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: xhigh, high, medium, low" >&2
    exit 2 ;;
esac
if [ "\${1:-}" = "--version" ]; then echo "grok-cli 0.2.111 (test stub)"; exit 0; fi
printf '%s\n' "\$@" > "$GROK_ARGV"
pwd > "$GROK_WT_PWD"
printf 'grok fixture\n' >> impl-defaults-fixture.txt
EOF
chmod +x "$STUB_GROK"

json_get() {
  node -e '
    const lines = String(process.argv[1] || "").split(/\r?\n/).reverse();
    const raw = lines.find((l) => l.trim().startsWith("{"));
    if (!raw) { process.stdout.write("<no-json>"); process.exit(0); }
    const o = JSON.parse(raw); const k = process.argv[2];
    if (!(k in o)) process.stdout.write("<absent>");
    else process.stdout.write(o[k] === null ? "<null>" : String(o[k]));
  ' "$1" "$2"
}

manifest_in() {
  node -e '
    const fs = require("fs"), path = require("path");
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(file) : (entry.name.endsWith(".manifest.json") ? [file] : []);
    });
    process.stdout.write(walk(process.argv[1])[0] || "");
  ' "$1"
}

run_local() {
  local tag="$1"; shift
  local runs="$TEST_TMP/runs-$tag"
  mkdir -p "$runs"
  OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="$AUTOPILOT_ENDPOINT_GLM_LOCAL_URL" AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="$AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN" \
    "$SCRIPT" --no-verify-tip --context-window off \
    --branch "feat/local-$tag" --prompt-file "$PROMPT" "$@" </dev/null 2>"$TEST_TMP/$tag.err")"
  EXIT=$?
  ERR="$(cat "$TEST_TMP/$tag.err" 2>/dev/null || true)"
  MF="$(manifest_in "$runs")"
}

# (a2) A free GLM slot wins before a fixture that otherwise selects codex; the slot flow's CN gate
# call carries GLM, and the run itself carries the routing table's qualified implementer seat.
export AUTOPILOT_LOCAL_SLOTS_CMD='printf %s '\''{"endpoints":[{"id":"qwen-a","state":"up","free":0},{"id":"glm-a","models":["GLM-4"],"state":"up","free":1}]}'\'''
PROMPT="$TEST_TMP/prompt-a2.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
run_local a2
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (a2): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "a2: GLM fallback exits 0"
assert_eq "$TABLE_IMPL_MODEL" "$(json_get "$OUT" model)" "a2: result model is the routing table's implementer model"
assert_file_exists "$MF" "a2: GLM manifest written"
assert_eq "$TABLE_IMPL_ENDPOINT" "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).endpoint||"")' "$MF")" "a2: manifest endpoint is the routing table's implementer endpoint"
assert_eq "$TABLE_IMPL_MODEL" "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).model||"")' "$MF")" "a2: manifest model is the routing table's implementer model"
assert_contains "$(cat "$LEASE_LOG")" '"url":"/v1/local/lease"' "a2: GLM slot goes through lease"
# The slot flow's own gate call still carries the slot-selected family; the final gate carries the
# qualified seat the run actually sends (both land in GATE_LOG).
assert_contains "$(cat "$GATE_LOG")" '--model glm --endpoint glm_local' "a2: CN gate receives selected GLM model and endpoint"
assert_contains "$(cat "$GATE_LOG")" "--model $TABLE_IMPL_MODEL --endpoint $TABLE_IMPL_ENDPOINT" "a2: CN gate receives the qualified model and its endpoint"

# (a2rr) Equal local capacity rotates away from the previously selected Qwen backend.
export AUTOPILOT_LOCAL_SLOTS_CMD='printf %s '\''{"endpoints":[{"id":"qwen-a","state":"up","free":2},{"id":"glm-a","models":["GLM-4"],"state":"up","free":2}]}'\'''
printf '{"family":"qwen"}\n' > "$AUTOPILOT_LOCAL_SLOT_RR_FILE"
PROMPT="$TEST_TMP/prompt-a2rr.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$GATE_LOG"
run_local a2rr
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (a2rr): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "a2rr: tied local slots dispatch successfully"
assert_eq "$TABLE_IMPL_MODEL" "$(json_get "$OUT" model)" "a2rr: prior Qwen choice rotates unpinned run to GLM; the run carries the routing table's qualified implementer model"
assert_contains "$(cat "$GATE_LOG")" '--model glm --endpoint glm_local' "a2rr: CN gate receives tie-selected GLM"
assert_contains "$(cat "$GATE_LOG")" "--model $TABLE_IMPL_MODEL --endpoint $TABLE_IMPL_ENDPOINT" "a2rr: CN gate receives the qualified model and its endpoint"
TIE_CHECK_RR="$TEST_TMP/tie-check-rr.json"
printf '{"family":"qwen"}\n' > "$TIE_CHECK_RR"
TIE_DECISION="$(node - "$TIE_CHECK_RR" <<'NODE'
const slots = require('./scripts/lib/local-impl-slot');
const env = { ...process.env,
  AUTOPILOT_LOCAL_SLOT_RR_FILE: process.argv[2],
  AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s' '${JSON.stringify({ endpoints: [
    { id: 'qwen-a', state: 'up', free: 2 },
    { id: 'glm-a', models: ['GLM-4'], state: 'up', free: 2 },
  ] })}'`,
};
slots.acquireLocalSlot({ env, cfg: {} }).then((decision) => console.log(JSON.stringify(decision)));
NODE
)"
assert_contains "$TIE_DECISION" '"family":"glm"' "a2rr: tie selector chooses GLM after Qwen"
assert_contains "$TIE_DECISION" '"pick_reason":"tie_round_robin"' "a2rr: tie selector reports tie_round_robin"

export AUTOPILOT_LOCAL_SLOTS_CMD='printf %s '\''{"free":1,"draining":false}'\'''

# (a) implementer, no --runner -> manifest runner local, the routing table's qualified model.
PROMPT="$TEST_TMP/prompt-a.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nScope: ok.txt\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
run_local a
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (a): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "a: implementer with no --runner exits 0"
assert_eq "2" "$(git -C "$SBX" rev-list --parents -n1 feat/local-a | wc -w | tr -d ' ')" "a: non-scratch commit retains its base parent"
assert_not_contains "$(cat "$TEST_TMP/a.err")" 'engine-preflight:' "a: a free local slot bypasses cloud preflight"
assert_eq "local" "$(json_get "$OUT" runner)" "a: result runner is local"
# The id the gateway serves, read from the table (never hardcoded here): a bare family name is
# not a model it lists. RED before the fix: MODEL stayed the family name "qwen".
assert_eq "$TABLE_IMPL_MODEL" "$(json_get "$OUT" model)" "a: result model is the routing table's implementer model"
assert_file_exists "$MF" "a: manifest written"
assert_eq "local" "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).runner)' "$MF")" "a: manifest runner is local"
assert_eq "$TABLE_IMPL_MODEL" "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).model)' "$MF")" "a: manifest model is the routing table's implementer model"
assert_eq "$TABLE_IMPL_ENDPOINT" "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).endpoint||"")' "$MF")" "a: manifest endpoint is the routing table's implementer endpoint"
assert_eq "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).effort||"")' "$MF")" "medium" "a: implicit local manifest sends medium effort"
LOCAL_ARGV_A="$(git -C "$SBX" show "feat/local-a:local-argv.txt")"
assert_contains "$LOCAL_ARGV_A" "--effort" "a: local stub receives an explicit effort argument"
assert_contains "$LOCAL_ARGV_A" "medium" "a: local stub receives medium effort"
assert_contains "$LOCAL_ARGV_A" "$(printf -- '--model\n%s' "$TABLE_IMPL_MODEL")" "a: the local worker is launched with the qualified model"
assert_eq "<null>" "$(json_get "$OUT" local_fallback)" "a: local choice records local_fallback null"
assert_eq "null" "$(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).local_fallback; process.stdout.write(v===null?"null":JSON.stringify(v))' "$MF")" "a: manifest local_fallback is null"
assert_contains "$(cat "$GATE_LOG")" "--model $TABLE_IMPL_MODEL --endpoint $TABLE_IMPL_ENDPOINT" "a: CN gate receives the qualified model and its endpoint"

# (a6) --runner local with no --model: the same qualified seat, and an explicit --model still wins.
RUNS="$TEST_TMP/runs-a6"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" \
  --branch feat/local-a6 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/a6.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (a6): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/a6.err")" >&2
assert_eq "0" "$EXIT" "a6: --runner local with no --model exits 0"
assert_eq "$TABLE_IMPL_MODEL" "$(json_get "$OUT" model)" "a6: result model is the routing table's implementer model"
assert_eq "$TABLE_IMPL_ENDPOINT" "$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\r?\n/).reverse().find(l=>l.trim().startsWith("{")));process.stdout.write(String(o.endpoint||""))' "$OUT")" "a6: result endpoint is the routing table's implementer endpoint"
assert_contains "$(git -C "$SBX" show "feat/local-a6:local-argv.txt" 2>/dev/null)" "$(printf -- '--model\n%s' "$TABLE_IMPL_MODEL")" "a6: the worker is launched with the qualified model"
# An explicit --model is a pin: the default never overwrites it, and the endpoint follows that model.
: > "$TEST_TMP/claude-calls"
run_local unknown-model --runner local --pin-reason "test fixture" --model glm
assert_eq "2" "$EXIT" "unknown model: rejected before launch"
assert_eq "precondition_failed" "$(json_get "$OUT" status)" "unknown model: precondition failure"
assert_contains "$OUT $ERR" "model 'glm' is not a name of local endpoint" "unknown model: explains rejection"
assert_contains "$OUT $ERR" "${TABLE_IMPL_ENDPOINT} accepts:" "unknown model: lists implementer endpoint"
assert_contains "$OUT $ERR" "$TABLE_IMPL_MODEL" "unknown model: lists implementer model"
if [ -s "$TEST_TMP/claude-calls" ]; then
  fail "unknown model: worker must not be called"
fi
RUNS="$TEST_TMP/runs-a6b"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:${LEASE_PORT}" \
  "$SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model qwen-local \
  --branch feat/local-a6b --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/a6b.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (a6b): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/a6b.err")" >&2
assert_eq "0" "$EXIT" "a6b: explicit --model exits 0"
assert_eq "qwen-local" "$(json_get "$OUT" model)" "a6b: explicit --model is never rewritten by the default"
assert_contains "$(cat "$TEST_TMP/claude-calls")" "called" "a6b: worker was called"
assert_contains "$(git -C "$SBX" show feat/local-a6b:local-argv.txt 2>/dev/null)" "$(printf -- '--model\n%s' qwen-local)" "a6b: worker receives the accepted model"

# (a7) Negative control: the routing-table default taken back out turns (a6) red.
MUT_LOCAL_DEFAULT="$TEST_TMP/dispatch-hetero.familydefault.sh"
node -e '
const fs = require("fs");
const src = fs.readFileSync(process.argv[1], "utf8");
const needle = "    MODEL=\"$_local_default_model\"\n    unset _local_default_model\n";
if (!src.includes(needle)) process.exit(3);
fs.writeFileSync(process.argv[2], src.replace(needle, "    MODEL=\"${_slot_family:-qwen}\"\n    unset _local_default_model\n"));
' "$SCRIPT" "$MUT_LOCAL_DEFAULT" || fail "negative control: runner-local default anchor not found"
chmod +x "$MUT_LOCAL_DEFAULT"
# Run the mutant from inside scripts/: the dispatcher hard-sources $SELF_DIR/lib/* relative to
# its own location, so a copy in $TEST_TMP dies precondition_failed before any model default applies.
MUT_LOCAL_DEFAULT_RUN="$REPO_ROOT/scripts/dispatch-hetero.familydefault-a7.sh"
cp "$MUT_LOCAL_DEFAULT" "$MUT_LOCAL_DEFAULT_RUN"
RUNS="$TEST_TMP/runs-a7"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$MUT_LOCAL_DEFAULT_RUN" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" \
  --branch feat/local-a7 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/a7.err")"; EXIT=$?
rm -f "$MUT_LOCAL_DEFAULT_RUN"
assert_neq "$TABLE_IMPL_MODEL" "$(json_get "$OUT" model)" "negative control: the family-name default is not the served model"
assert_contains "$(json_get "$OUT" model)" "qwen" "negative control: the reverted default is the bare family name"

# (a3) Local runner explicitly rejects effort values unsupported by the gateway.
RUNS="$TEST_TMP/runs-a3"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model qwen --effort high \
  --branch feat/local-a3 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/a3.err")"
EXIT=$?
assert_neq "0" "$EXIT" "a3: explicit local high effort fails precondition"
assert_contains "$OUT" "low|medium|xhigh" "a3: error names supported local effort set"
assert_contains "$OUT" '"status": "precondition_failed"' "a3: high effort fails before runner dispatch"
# (a3b) An unpinned high-effort request releases its acquired lease before refusal.
printf '201\n' > "$LEASE_STATUS_FILE"; : > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-a3b"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --effort high \
  --branch feat/local-a3b --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/a3b.err")"
EXIT=$?
assert_eq "2" "$EXIT" "a3b: unpinned explicit high effort exits precondition"
assert_contains "$OUT" "low|medium|xhigh" "a3b: error names supported local effort set"
assert_contains "$(cat "$LEASE_LOG")" '"method":"DELETE","url":"/v1/local/lease/test-lease-id"' "a3b: acquired lease is released"
RUNS="$TEST_TMP/runs-a3max"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model qwen --effort max \
  --branch feat/local-a3max --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/a3max.err")"
EXIT=$?
assert_eq "2" "$EXIT" "a3: explicit local max effort exits precondition"
assert_contains "$OUT" '"status": "precondition_failed"' "a3: max effort fails before runner dispatch"

# (a4) An invalid Fleet-Task skips lease POST, records its reason and falls back to pace-select.
PROMPT="$TEST_TMP/prompt-a4.txt"; printf 'Fleet-Task: 12345678\nedit impl-defaults-fixture.txt\n' > "$PROMPT"
: > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-a4"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --grok-bin "$STUB_GROK" \
  --branch feat/local-a4 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/a4.err")"
EXIT=$?
assert_eq "0" "$EXIT" "a4: invalid Fleet-Task falls back successfully"
FB_A4="$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\r?\n/).reverse().find(l=>l.trim().startsWith("{")));process.stdout.write(JSON.stringify(o.local_fallback))' "$OUT")"
assert_contains "$FB_A4" '"reason":"fleet_task_invalid"' "a4: invalid task fallback reason"
assert_contains "$FB_A4" '"detail":"fleet_task=12345678"' "a4: invalid task fallback detail"
assert_not_contains "$(cat "$LEASE_LOG")" '"method":"POST","url":"/v1/local/lease"' "a4: invalid task skips lease request"
assert_contains "$(cat "$TEST_TMP/a4.err")" "Fleet-Task '12345678'" "a4: invalid task diagnostic names the raw value"
assert_contains "$(cat "$TEST_TMP/a4.err")" "write the full task id in the brief" "a4: invalid task diagnostic"

# (a5) No Fleet-Task line is treated as missing and skips the lease POST.
PROMPT="$TEST_TMP/prompt-a5.txt"; printf 'edit impl-defaults-fixture.txt\n' > "$PROMPT"
: > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-a5"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --grok-bin "$STUB_GROK" \
  --branch feat/local-a5 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/a5.err")"
EXIT=$?
assert_eq "0" "$EXIT" "a5: missing Fleet-Task falls back successfully"
FB_A5="$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\r?\n/).reverse().find(l=>l.trim().startsWith("{")));process.stdout.write(JSON.stringify(o.local_fallback))' "$OUT")"
assert_contains "$FB_A5" '"reason":"fleet_task_missing"' "a5: missing task fallback reason"
assert_contains "$FB_A5" '"detail":"fleet_task_missing"' "a5: missing task fallback detail"
assert_not_contains "$(cat "$LEASE_LOG")" '"method":"POST","url":"/v1/local/lease"' "a5: missing task skips lease request"

# (b) local, no Task-Class line -> dispatched prompt stays unchanged; caller file unchanged.
PROMPT="$TEST_TMP/prompt-b.txt"
printf 'edit only this line\n' > "$PROMPT"
BEFORE="$(sha256sum "$PROMPT" | awk '{print $1}')"
run_local b --runner local --pin-reason "test fixture" --model qwen
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (b): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "b: local with no Task-Class exits 0"
AFTER="$(sha256sum "$PROMPT" | awk '{print $1}')"
assert_eq "$BEFORE" "$AFTER" "b: caller prompt file is unchanged"
SHA_B="$(git -C "$SBX" rev-parse "feat/local-b")"
DISPATCHED="$(git -C "$SBX" show "${SHA_B}:got-prompt.txt")"
assert_contains "$DISPATCHED" "edit only this line" "b: dispatched prompt contains caller text"
assert_not_contains "$DISPATCHED" "Task-Class: simple-script" "b: gate adds no Task-Class metadata"

# (b2) body prose naming Task-Class passes through unchanged. Caller file stays unchanged.
PROMPT="$TEST_TMP/prompt-b2.txt"
{
  printf 'edit only this line\n'
  i=2
  while [ "$i" -le 19 ]; do
    printf 'filler %s\n' "$i"
    i=$((i + 1))
  done
  printf 'please add a Task-Class: header\n'
} > "$PROMPT"
BEFORE="$(sha256sum "$PROMPT" | awk '{print $1}')"
run_local b2 --runner local --pin-reason "test fixture" --model qwen
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (b2): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "b2: body mention of Task-Class exits 0"
AFTER="$(sha256sum "$PROMPT" | awk '{print $1}')"
assert_eq "$BEFORE" "$AFTER" "b2: caller prompt file is unchanged"
SHA_B2="$(git -C "$SBX" rev-parse "feat/local-b2")"
DISPATCHED="$(git -C "$SBX" show "${SHA_B2}:got-prompt.txt")"
assert_contains "$DISPATCHED" "please add a Task-Class: header" "b2: dispatched prompt preserves body prose"
assert_not_contains "$DISPATCHED" "Task-Class: simple-script" "b2: gate adds no Task-Class metadata"

# (c) local, no --worktree-parent -> worktree is outside the repo root.
# Under $TEST_TMP (lib.sh re-exports TMPDIR=$TEST_TMP/tmp): the 0700 parent lands
# inside the trap-cleaned sandbox instead of leaking in the /tmp root. No unix
# socket is bound under it in this suite (the stub endpoints listen on TCP
# loopback), so the longer path is safe.
XDG_RUNTIME_DIR="$(mktemp -d "$TEST_TMP/local-default-xdg.XXXXXX")"
chmod 700 "$XDG_RUNTIME_DIR"
PROMPT="$TEST_TMP/prompt-c.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
run_local c --runner local --pin-reason "test fixture" --model qwen
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (c): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "c: local with no --worktree-parent exits 0"
SHA_C="$(git -C "$SBX" rev-parse "feat/local-c")"
WT_C="$(git -C "$SBX" show "${SHA_C}:worktree-pwd.txt" | tr -d '\n')"
REPO_TOP="$(git -C "$SBX" rev-parse --show-toplevel)"
case "$WT_C" in
  "$REPO_TOP"|"$REPO_TOP"/*) fail "c: worktree $WT_C is inside the repo $REPO_TOP" ;;
esac
case "$WT_C" in
  "$XDG_RUNTIME_DIR"/*) ;;
  *) fail "c: worktree $WT_C is not under XDG_RUNTIME_DIR $XDG_RUNTIME_DIR" ;;
esac
PARENT_C="$(dirname "$WT_C")"
assert_eq "$(stat -c '%a' "$PARENT_C")" "700" "c: worktree parent is mode 0700"

# (d) explicit --runner grok still goes to grok.
PROMPT="$TEST_TMP/prompt-d.txt"
printf 'edit impl-defaults-fixture.txt\n' > "$PROMPT"
: > "$GROK_ARGV"
RUNS="$TEST_TMP/runs-d"
mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --runner grok --pin-reason "test fixture" --grok-bin "$STUB_GROK" \
  --branch feat/local-d --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/d.err")"
EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (d): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/d.err")" >&2
assert_eq "0" "$EXIT" "d: explicit --runner grok exits 0"
assert_eq "grok" "$(json_get "$OUT" runner)" "d: result runner is grok"
assert_contains "$(cat "$GROK_ARGV")" "grok-4.7" "d: grok stub received the grok default model"

# (e) no local endpoint configured -> previous unpinned default (grok-4.7), exit 0.
PROMPT="$TEST_TMP/prompt-e.txt"
printf 'edit impl-defaults-fixture.txt\n' > "$PROMPT"
: > "$GROK_ARGV"
RUNS="$TEST_TMP/runs-e"
mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env -u AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL -u AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN \
  -u AUTOPILOT_ENDPOINT_GLM_LOCAL_URL -u AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN \
  -u "AUTOPILOT_ENDPOINT_${TABLE_IMPL_ENDPOINT_EARLY^^}_URL" \
  AUTOPILOT_ENDPOINTS_ENV=/nonexistent AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --grok-bin "$STUB_GROK" \
  --branch feat/local-e --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/e.err")"
EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (e): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/e.err")" >&2
assert_eq "0" "$EXIT" "e: no local endpoint configured exits 0"
assert_eq "grok" "$(json_get "$OUT" runner)" "e: no local endpoint uses the grok default"
assert_eq "grok-4.7" "$(json_get "$OUT" model)" "e: no local endpoint model is grok-4.7"
assert_contains "$(cat "$GROK_ARGV")" "grok-4.7" "e: grok stub received grok-4.7"
FB_E="$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\n/).reverse().find(l=>l.trim().startsWith("{"))); process.stdout.write(JSON.stringify(o.local_fallback))' "$OUT")"
assert_eq '{"reason":"no_free_slot","detail":"endpoint_not_ready"}' "$FB_E" "e: missing endpoint records endpoint_not_ready"

# (f) successful implicit local run holds a lease and releases it after the worker.
PROMPT="$TEST_TMP/prompt-f.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
RUNS="$TEST_TMP/runs-f"; mkdir -p "$RUNS"; : > "$LEASE_LOG"
printf '7\n' > "$LEASE_SLEEP_FILE"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" AUTOPILOT_LOCAL_LEASE_TTL_S=3 \
  "$SCRIPT" --no-verify-tip --context-window off --branch feat/local-f --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/f.err")"
EXIT=$?
: > "$LEASE_SLEEP_FILE"
[ "$EXIT" -eq 0 ] || printf "lease-f diagnostic: %s\n%s\n" "$OUT" "$(cat "$TEST_TMP/f.err")" >&2
assert_eq "$EXIT" "0" "f: lease-backed implicit local run exits 0"
MF="$(manifest_in "$RUNS")"
assert_eq "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1])).local_lease.id||"")' "$MF")" "test-lease-id" "f: manifest records lease id"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1])).local_lease.released))' "$MF")" "true" "f: manifest records release"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1])).local_lease.heartbeats>=2))' "$MF")" "true" "f: heartbeat renews during worker run"
assert_contains "$(cat "$LEASE_LOG")" '"method":"DELETE"' "f: gateway received DELETE"

# (f1) command substitution returns promptly after the worker, without waiting for heartbeat sleep.
PROMPT="$TEST_TMP/prompt-f1.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
RUNS="$TEST_TMP/runs-f1"; mkdir -p "$RUNS"; : > "$LEASE_LOG"
export TMPDIR="$TEST_TMP"
SLEEP_PID_CAPTURE="$TEST_TMP/f1-heartbeat-sleep-pid"
(
  # Up to 10 s (200 x 0.05 s): on a busy host the heartbeat may write its sleep file later than 1 s in. Exits on first capture.
  for _i in $(seq 1 200); do
    for _lease_sleep_file in "$TMPDIR"/autopilot-local-lease-heartbeat-sleep-*; do
      [ -f "$_lease_sleep_file" ] || continue
      [ -s "$_lease_sleep_file" ] && { cat "$_lease_sleep_file" > "$SLEEP_PID_CAPTURE"; exit 0; }
    done
    sleep 0.05
  done
) &
SLEEP_PID_WATCHER=$!
printf '1\n' > "$LEASE_SLEEP_FILE"
START_NS="$(date +%s%N)"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  AUTOPILOT_LOCAL_LEASE_TTL_S=90 \
  "$SCRIPT" --no-verify-tip --context-window off --branch feat/local-f1 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/f1.err")"
EXIT=$?
: > "$LEASE_SLEEP_FILE"
ELAPSED_MS=$((($(date +%s%N) - START_NS) / 1000000))
assert_eq "0" "$EXIT" "f1: granted lease command substitution succeeds"
# The point is returning well before the heartbeat sleep (TTL 90 s -> 30 s interval). A dispatch round takes ~4 s idle and
# ~8 s at host load 54 (c28 post-merge: 8020/8040 ms, red on base too); 20 s leaves room for load, while a real
# regression (waiting out the 30 s heartbeat sleep) still fails.
[ "$ELAPSED_MS" -lt 20000 ] && _f1_fast=true || _f1_fast=false
assert_eq "true" "$_f1_fast" "f1: command substitution returns promptly after worker (${ELAPSED_MS}ms)"
wait "$SLEEP_PID_WATCHER" 2>/dev/null || true
F1_SLEEP_PID="$(cat "$SLEEP_PID_CAPTURE" 2>/dev/null || true)"
[ -n "$F1_SLEEP_PID" ] && _f1_sleep_captured=true || _f1_sleep_captured=false
assert_eq "true" "$_f1_sleep_captured" "f1: captured heartbeat sleep pid before release"
if [ -n "$F1_SLEEP_PID" ] && kill -0 "$F1_SLEEP_PID" 2>/dev/null; then _f1_sleep_alive=true; else _f1_sleep_alive=false; fi
assert_eq "false" "$_f1_sleep_alive" "f1: heartbeat sleep pid is no longer alive after dispatch"

# (f1b) a stale sleep-file pid with a non-sleep comm is left alone by release.
PROMPT="$TEST_TMP/prompt-f1b.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
RUNS="$TEST_TMP/runs-f1b"; mkdir -p "$RUNS"; : > "$LEASE_LOG"
timeout 120 tail -f /dev/null >/dev/null 2>&1 &  # bounded: a killed test run must not leave an orphan tail
F1B_STANDIN_PID=$!
F1B_SLEEP_PID_CAPTURE="$TEST_TMP/f1b-heartbeat-sleep-pid"
(
  # Up to 10 s (200 x 0.05 s), as in f1: on a busy host the heartbeat may write its sleep file later than 1 s in.
  for _i in $(seq 1 200); do
    for _lease_sleep_file in "$TMPDIR"/autopilot-local-lease-heartbeat-sleep-*; do
      [ -f "$_lease_sleep_file" ] || continue
      if [ -s "$_lease_sleep_file" ]; then
        cat "$_lease_sleep_file" > "$F1B_SLEEP_PID_CAPTURE"
        printf '%s\n' "$F1B_STANDIN_PID" > "$_lease_sleep_file"
        exit 0
      fi
    done
    sleep 0.05
  done
) &
F1B_SLEEP_PID_WATCHER=$!
printf '1\n' > "$LEASE_SLEEP_FILE"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  AUTOPILOT_LOCAL_LEASE_TTL_S=18 \
  "$SCRIPT" --no-verify-tip --context-window off --branch feat/local-f1b --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/f1b.err")"
EXIT=$?
: > "$LEASE_SLEEP_FILE"
wait "$F1B_SLEEP_PID_WATCHER" 2>/dev/null || true
assert_eq "0" "$EXIT" "f1b: non-sleep pid lease dispatch succeeds"
F1B_ORIGINAL_SLEEP_PID="$(cat "$F1B_SLEEP_PID_CAPTURE" 2>/dev/null || true)"
[ -n "$F1B_ORIGINAL_SLEEP_PID" ] && _f1b_sleep_captured=true || _f1b_sleep_captured=false
assert_eq "true" "$_f1b_sleep_captured" "f1b: captured the active sleep pid before replacing file"
if kill -0 "$F1B_STANDIN_PID" 2>/dev/null; then _f1b_standin_alive=true; else _f1b_standin_alive=false; fi
assert_eq "true" "$_f1b_standin_alive" "f1b: release leaves a non-sleep pid alive"
[ -z "$F1B_ORIGINAL_SLEEP_PID" ] || kill "$F1B_ORIGINAL_SLEEP_PID" 2>/dev/null || true
kill "$F1B_STANDIN_PID" 2>/dev/null || true
wait "$F1B_STANDIN_PID" 2>/dev/null || true

# (f2) a hard-timeout worker is killed, but its granted lease is still released once.
PROMPT="$TEST_TMP/prompt-f2.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
RUNS="$TEST_TMP/runs-f2"; mkdir -p "$RUNS"; : > "$LEASE_LOG"
printf '15\n' > "$LEASE_SLEEP_FILE"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  AUTOPILOT_LOCAL_LEASE_TTL_S=3 AUTOPILOT_HETERO_HARD_TIMEOUT=3 AUTOPILOT_HETERO_SAMPLE_S=1 \
  "$SCRIPT" --no-verify-tip --context-window off \
  --branch feat/local-f2 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/f2.err")"
EXIT=$?
: > "$LEASE_SLEEP_FILE"
MF="$(manifest_in "$RUNS")"
assert_file_exists "$MF" "f2: timeout writes a manifest"
assert_eq "true" "$(json_get "$OUT" timed_out)" "f2: hard timeout kills the sleeping worker"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1])).local_lease.released))' "$MF")" "true" "f2: manifest records release after timeout"
DELETE_COUNT="$(node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n/).filter(Boolean).map(JSON.parse);process.stdout.write(String(rows.filter(r=>r.method==="DELETE"&&r.url==="/v1/local/lease/test-lease-id").length))' "$LEASE_LOG")"
assert_eq "1" "$DELETE_COUNT" "f2: timeout sends exactly one DELETE for the granted lease"

# (g) oversized local context falls back before requesting a lease.
PROMPT="$TEST_TMP/prompt-g.txt"
printf 'Scope: big.bin\nedit\n' > "$PROMPT"
dd if=/dev/zero of="$SBX/big.bin" bs=1000 count=500 status=none
CFG="$TEST_TMP/ctx-config.json"
printf '%s\n' '{"local_context_bytes":100}' > "$CFG"
: > "$GROK_ARGV"; : > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-g"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_CONFIG_FILE="$CFG" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --grok-bin "$STUB_GROK" \
  --branch feat/local-g --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/g.err")"
EXIT=$?
assert_eq "0" "$EXIT" "g: oversized context exits 0"
assert_eq "grok" "$(json_get "$OUT" runner)" "g: oversized context uses cloud"
FB_G="$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\n/).reverse().find(l=>l.trim().startsWith("{")));process.stdout.write(o.local_fallback.reason)' "$OUT")"
assert_eq "context_too_large" "$FB_G" "g: context_too_large fallback"
assert_not_contains "$(cat "$LEASE_LOG")" '"method":"POST","url":"/v1/local/lease"' "g: oversized context does not grant a lease"
assert_not_contains "$(cat "$LEASE_LOG")" '"method":"DELETE"' "g: oversized context has no lease to release"

# (g-deny) pace_cloud_fallback without the flag exits non-zero; first line is engine_unavailable.
RUNS="$TEST_TMP/runs-g-deny"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env -u AUTOPILOT_ALLOW_CLOUD_FALLBACK PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_CONFIG_FILE="$CFG" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --grok-bin "$STUB_GROK" \
  --branch feat/local-g-deny --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/g-deny.err")"
EXIT=$?
[ "$EXIT" -ne 0 ] || fail "g-deny: pace fallback without flag must exit non-zero"
case "$OUT" in engine_unavailable:*) ;; *) fail "g-deny: first line is engine_unavailable: $(printf '%s' "$OUT" | head -n 1)" ;; esac

# (h) a pre-probe 503 triggers the cloud retry and releases the lease before re-exec.
PROMPT="$TEST_TMP/prompt-h.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
printf 'busy\n' > "$LEASE_BUSY_FILE"; : > "$GROK_ARGV"; : > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-h"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env AUTOPILOT_ENDPOINT_PREPROBE=on AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --grok-bin "$STUB_GROK" \
  --branch feat/local-h --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/h.err")"
EXIT=$?
: > "$LEASE_BUSY_FILE"
assert_eq "$EXIT" "0" "h: pre-probe busy cloud retry exits 0"
case "$OUT" in actual_engine:*) ;; *) fail "h: opt-in redispatch first line is actual_engine: $(printf '%s' "$OUT" | head -n 1)" ;; esac
assert_eq "grok" "$(json_get "$OUT" runner)" "h: pre-probe busy retry uses grok"
assert_not_contains "$(cat "$TEST_TMP/h.err")" 'engine-preflight:' "h: busy-at-run re-dispatch is explicitly pinned and skips preflight"
FB_H="$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\n/).reverse().find(l=>l.trim().startsWith("{")));process.stdout.write(JSON.stringify(o.local_fallback))' "$OUT")"
assert_eq '{"reason":"no_free_slot","detail":"busy_at_run"}' "$FB_H" "h: pre-probe busy fallback detail"
DELETE_COUNT="$(node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n/).filter(Boolean).map(JSON.parse);process.stdout.write(String(rows.filter(r=>r.method==="DELETE"&&r.url==="/v1/local/lease/test-lease-id").length))' "$LEASE_LOG")"
assert_eq "1" "$DELETE_COUNT" "h: pre-probe retry releases its granted lease exactly once"

# (h-deny) redispatch_cloud_default_busy without the flag exits non-zero and does not keep dispatching.
printf 'busy\n' > "$LEASE_BUSY_FILE"; : > "$GROK_ARGV"; RUNS="$TEST_TMP/runs-h-deny"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env -u AUTOPILOT_ALLOW_CLOUD_FALLBACK AUTOPILOT_ENDPOINT_PREPROBE=on AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --grok-bin "$STUB_GROK" \
  --branch feat/local-h-deny --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/h-deny.err")"
EXIT=$?
: > "$LEASE_BUSY_FILE"
[ "$EXIT" -ne 0 ] || fail "h-deny: busy redispatch without flag must exit non-zero"
case "$OUT" in engine_unavailable:*) ;; *) fail "h-deny: first line is engine_unavailable: $(printf '%s' "$OUT" | head -n 1)" ;; esac
assert_eq "" "$(cat "$GROK_ARGV")" "h-deny: cloud runner is not started"

# (h2) a lease denial is no_free_slot and keeps the selection unpinned for pace preflight.
PROMPT="$TEST_TMP/prompt-h2.txt"
printf 'Task-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
printf '201\n' > "$LEASE_STATUS_FILE"; : > "$GROK_ARGV"; : > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-h2"; mkdir -p "$RUNS"
H2_PACE="$TEST_TMP/h2-pace.json"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({schema:"capacity.pace/1",generated_at:new Date().toISOString(),rows:[{pool:"grok-cli",class:"other",stale:false,used_pct:30,expected_pct:40,hours_to_reset:24}]}))' "$H2_PACE"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_PACE_FILE="$H2_PACE" AUTOPILOT_LOCAL_SLOTS_CMD="printf %s '{\"free\":0,\"draining\":false}'" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --grok-bin "$STUB_GROK" \
  --branch feat/local-h2 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/h2.err")"
EXIT=$?
printf '201\n' > "$LEASE_STATUS_FILE"
assert_eq "0" "$EXIT" "h2: no-free-slot cloud fallback exits 0"
assert_eq "grok" "$(json_get "$OUT" runner)" "h2: no-free-slot pace selection uses grok"
FB_H2="$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\n/).reverse().find(l=>l.trim().startsWith("{")));process.stdout.write(JSON.stringify(o.local_fallback))' "$OUT")"
assert_contains "$FB_H2" '"reason":"no_free_slot"' "h2: lease denial reports no_free_slot"
assert_contains "$(cat "$TEST_TMP/h2.err")" 'engine-preflight:' "h2: unpinned no-free-slot fallback runs engine preflight"

# (j) local worker reports endpoint busy; dispatch retries on cloud and releases its grant.
cat > "$STUB_CLAUDE" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"type":"result","is_error":true,"terminal_reason":"api_error","result":"API Error: 503 Service Unavailable"}'
exit 1
EOF
chmod +x "$STUB_CLAUDE"
PROMPT="$TEST_TMP/prompt-h.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$GROK_ARGV"; : > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-j"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --grok-bin "$STUB_GROK" \
  --branch feat/local-j --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/j.err")"
EXIT=$?
assert_eq "0" "$EXIT" "j: busy-at-run cloud retry exits 0"
# The busy-at-run death happens AFTER emit (maybe_redispatch_cloud_busy runs post-emit by design,
# so identity restoration and the result row finish first): stdout carries the engine_unavailable
# row first, then the actual_engine line, then the cloud result. Only the pre-probe path (h)
# retreats before any emit and leads with actual_engine.
case "$OUT" in *'"status": "engine_unavailable"'*) ;; *) fail "j: run-time busy death keeps its engine_unavailable row: $(printf '%s' "$OUT" | head -n 1)" ;; esac
case "$OUT" in *'actual_engine: grok/grok-4.7'*) ;; *) fail "j: opt-in redispatch prints the actual_engine line" ;; esac
assert_eq "grok" "$(json_get "$OUT" runner)" "j: busy-at-run retry uses grok"
FB_J="$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\n/).reverse().find(l=>l.trim().startsWith("{")));process.stdout.write(JSON.stringify(o.local_fallback))' "$OUT")"
assert_eq '{"reason":"no_free_slot","detail":"busy_at_run"}' "$FB_J" "j: busy-at-run fallback detail"
DELETE_COUNT="$(node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n/).filter(Boolean).map(JSON.parse);process.stdout.write(String(rows.filter(r=>r.method==="DELETE"&&r.url==="/v1/local/lease/test-lease-id").length))' "$LEASE_LOG")"
assert_eq "1" "$DELETE_COUNT" "j: busy-at-run releases its granted lease exactly once"
WT_SAME="$(node -e '
const lines=String(process.argv[1]).split(/\n/).map(l=>l.trim()).filter(l=>l.startsWith("{")).map(JSON.parse);
const local=lines.find(o=>o.status==="engine_unavailable"), cloud=lines[lines.length-1];
process.stdout.write(local&&local.worktree&&cloud&&cloud.worktree_reused===true?"yes":"no");
' "$OUT")"
assert_eq "yes" "$WT_SAME" "j: cloud retry reuses the prepared worktree"
write_stub_claude

# (i) capacity denial falls back to cloud with the lease status detail.
PROMPT="$TEST_TMP/prompt-i.txt"; printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nedit impl-defaults-fixture.txt\n' > "$PROMPT"
printf '429\n' > "$LEASE_STATUS_FILE"; : > "$GROK_ARGV"; : > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-i"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --grok-bin "$STUB_GROK" --branch feat/local-i --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/i.err")"; EXIT=$?
assert_eq "$EXIT" "0" "i: lease 429 cloud fallback exits 0"
assert_eq "$(json_get "$OUT" runner)" "grok" "i: lease 429 selects grok"
assert_contains "$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\n/).reverse().find(l=>l.trim().startsWith("{")));process.stdout.write(JSON.stringify(o.local_fallback))' "$OUT")" 'lease_429' "i: fallback detail is lease_429"
assert_not_contains "$(cat "$LEASE_LOG")" '"method":"DELETE"' "i: denied lease is not released"

# (i2) conflict denial has the documented fallback detail.
printf '409\n' > "$LEASE_STATUS_FILE"; RUNS="$TEST_TMP/runs-i2"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --grok-bin "$STUB_GROK" --branch feat/local-i2 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/i2.err")"; EXIT=$?
assert_eq "$EXIT" "0" "i2: lease 409 cloud fallback exits 0"
assert_contains "$(node -e 'const o=JSON.parse(String(process.argv[1]).split(/\n/).reverse().find(l=>l.trim().startsWith("{")));process.stdout.write(JSON.stringify(o.local_fallback))' "$OUT")" 'lease_409' "i2: fallback detail is lease_409"

# (j) explicit runner never asks the lease service.
cat > "$STUB_CLAUDE" <<'EOF'
#!/usr/bin/env bash
cat > got-prompt.txt
pwd > worktree-pwd.txt
printf '%s\n' "$@" > local-argv.txt
printf 'base=%s\ntoken=%s\n' "${ANTHROPIC_BASE_URL:-}" "${ANTHROPIC_AUTH_TOKEN:-}" >> local-argv.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$STUB_CLAUDE"
PROMPT="$TEST_TMP/prompt-j.txt"; printf 'edit impl-defaults-fixture.txt\n' > "$PROMPT"
printf '201\n' > "$LEASE_STATUS_FILE"; : > "$LEASE_LOG"
cat > "$TEST_TMP/bin/codex" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$TEST_TMP/bin/codex"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-k" "$SCRIPT" --no-verify-tip --context-window off --runner codex --pin-reason "test fixture" --codex-bin "$TEST_TMP/bin/codex" --branch feat/local-k --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/k.err")"; EXIT=$?
assert_neq "$EXIT" "97" "k: explicit codex path is stubbed"
assert_not_contains "$(cat "$LEASE_LOG")" '"method":"POST","url":"/v1/local/lease"' "k: explicit runner sends no grant"

# (l) an implicit prompt naming an oversized repository file skips the local lease.
mkdir -p "$SBX/big"
dd if=/dev/zero of="$SBX/big/generated.ts" bs=1000 count=900 status=none
PROMPT="$TEST_TMP/prompt-l.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nReview `big/generated.ts` and update the implementation.\n' > "$PROMPT"
cat > "$TEST_TMP/bin/codex" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = exec ] && [ "${2:-}" = --help ]; then echo '--dangerously-bypass-hook-trust'; exit 0; fi
if [ "${1:-}" = --version ]; then echo 'codex-cli 0.146.0 (test stub)'; exit 0; fi
printf 'codex fixture\n' >> impl-defaults-fixture.txt
git add impl-defaults-fixture.txt
git -c user.email=t@t -c user.name=t commit -m 'test: context fallback codex stub' >/dev/null
printf '%s\n' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$TEST_TMP/bin/codex"
: > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-l"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --branch feat/local-l --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/l.err")"; EXIT=$?
assert_eq "$EXIT" "0" "l: oversized referenced file dispatch exits 0"
assert_eq "codex" "$(json_get "$OUT" runner)" "l: oversized referenced file uses codex"
assert_contains "$(cat "$TEST_TMP/l.err")" 'local-slot: local_ctx_over est_tokens=' "l: context fallback is reported"
assert_not_contains "$(cat "$LEASE_LOG")" '"method":"POST","url":"/v1/local/lease"' "l: context fallback never requests a lease"

# (l2) An implicit local slot refused by the CN gate releases its lease and falls back to codex.
PROMPT="$TEST_TMP/prompt-l2.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nedit impl-defaults-fixture.txt\n' > "$PROMPT"
: > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-l2"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --branch feat/local-l2 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/l2.err")"; EXIT=$?
MF="$(manifest_in "$RUNS")"
assert_eq "$EXIT" "0" "l2: CN-gate refusal falls back successfully"
assert_eq "$(json_get "$OUT" runner)" "codex" "l2: CN-gate refusal uses codex"
assert_eq "$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.local_fallback.reason||"")' "$MF")" "cn_gate_barred" "l2: manifest records cn_gate_barred"
assert_eq "$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.local_fallback.detail||"")' "$MF")" "cn_model_dispatch_barred" "l2: manifest records the gate detail token"
assert_eq "$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.local_fallback.family||"")' "$MF")" "qwen" "l2: manifest records the local family"
assert_eq "$(node -e 'const lines=String(process.argv[1]).split(/\r?\n/).reverse(),line=lines.find(x=>x.trim().startsWith("{"));process.stdout.write(JSON.parse(line).local_fallback.reason||"")' "$OUT")" "cn_gate_barred" "l2: result records cn_gate_barred"
assert_not_contains "$(cat "$LEASE_LOG")" '"url":"/v1/local/lease/test-lease-id/heartbeat"' "l2: refused gate starts no heartbeat"
assert_contains "$(cat "$LEASE_LOG")" '"method":"DELETE","url":"/v1/local/lease/test-lease-id"' "l2: acquired lease is released"
assert_contains "$(cat "$TEST_TMP/l2.err")" 'local-slot: cn_gate_barred family=qwen -> codex' "l2: fallback is reported"

# (l3) Explicitly pinned local runs remain blocked by the same CN gate refusal.
RUNS="$TEST_TMP/runs-l3"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model qwen --endpoint qwen_local \
  --branch feat/local-l3 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/l3.err")"; EXIT=$?
assert_eq "$EXIT" "2" "l3: pinned local CN-gate refusal remains a precondition error"
assert_contains "$OUT" '"status": "precondition_failed"' "l3: pinned refusal reports precondition_failed"
assert_contains "$OUT" 'cn_model_dispatch_barred' "l3: pinned refusal preserves gate error"

# (m) a shed local target and local_ctx_over coexist without duplicating the fallback.
PROMPT="$TEST_TMP/prompt-m.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nWork-Class: simple-script\nTask-Shape: from-scratch\nedit impl-defaults-fixture.txt\n' > "$PROMPT"
CFG="$TEST_TMP/ctx-config-m.json"
printf '%s\n' '{"local_context_tokens":1,"local_output_reserve_tokens":0}' > "$CFG"
BURN_MORE="$TEST_TMP/burn-more-m.json"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({schema:"capacity.burn_more/1",run_id:"test-m",generated_at:new Date().toISOString(),shed:{pools:[{pool:"test-pool",seats:["test-lane--claude"]}],rules:{mechanical_classes:["simple-script"],targets_in_order:["local-27b"]}}}))' "$BURN_MORE"
: > "$LEASE_LOG"; RUNS="$TEST_TMP/runs-m"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_CONFIG_FILE="$CFG" \
  AUTOPILOT_BURN_MORE="$BURN_MORE" AUTOPILOT_LANE=test-lane AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --branch feat/local-m --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/m.err")"; EXIT=$?
assert_eq "0" "$EXIT" "m: shed local with oversized context exits 0"
assert_eq "codex" "$(json_get "$OUT" runner)" "m: shed local with local_ctx_over uses codex"
FALLBACK_LINES="$(awk '/^local-slot: local_ctx_over / { count++ } END { print count+0 }' "$TEST_TMP/m.err")"
assert_eq "1" "$FALLBACK_LINES" "m: exactly one local context fallback line"
assert_not_contains "$(cat "$LEASE_LOG")" '"method":"POST","url":"/v1/local/lease"' "m: shed/local context fallback never requests a lease"

# (n) the three local fallback reasons route through pace-select (fleet task 01M806DD):
# with a present pace file the cloud fallback picks the pace seat (grok) and records
# pace_choice in the manifest; with the pace file missing it falls back to codex
# (cases l, l2, m above). Explicit --runner cases (j, k) are unchanged.
PACE_N="$TEST_TMP/pace-n.json"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({schema:"capacity.pace/1",generated_at:new Date().toISOString(),rows:[{pool:"grok-cli",class:"other",stale:false,used_pct:30,expected_pct:40,hours_to_reset:24}]}))' "$PACE_N"

# (n1) local_ctx_over with a live pace file: the fallback seat is the pace pick.
PROMPT="$TEST_TMP/prompt-n1.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nReview `big/generated.ts` and update the implementation.\n' > "$PROMPT"
RUNS="$TEST_TMP/runs-n1"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_PACE_FILE="$PACE_N" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --grok-bin "$STUB_GROK" --branch feat/local-n1 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/n1.err")"; EXIT=$?
MF="$(find "$RUNS" -name "*.manifest.json" | head -1)"
assert_eq "$EXIT" "0" "n1: local_ctx_over pace fallback exits 0"
assert_eq "grok" "$(json_get "$OUT" runner)" "n1: local_ctx_over fallback uses the pace seat (grok)"
case "$OUT" in actual_engine:*) ;; *) fail "n1: opt-in fallback result starts with actual_engine" ;; esac
assert_eq "$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.local_fallback.reason||"")' "$MF")" "local_ctx_over" "n1: manifest keeps the local_ctx_over reason"
assert_contains "$(cat "$TEST_TMP/n1.err")" 'local-slot: local_ctx_over est_tokens=' "n1: context fallback is reported"
assert_contains "$(cat "$TEST_TMP/n1.err")" '-> grok' "n1: fallback line names the pace seat"

# (n2) shed-local with a live pace file: the shed fallback also routes through pace.
PROMPT="$TEST_TMP/prompt-n2.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nWork-Class: simple-script\nTask-Shape: from-scratch\nedit impl-defaults-fixture.txt\n' > "$PROMPT"
CFG="$TEST_TMP/ctx-config-n2.json"
printf '%s\n' '{"local_context_tokens":1,"local_output_reserve_tokens":0}' > "$CFG"
BURN_MORE="$TEST_TMP/burn-more-n2.json"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({schema:"capacity.burn_more/1",run_id:"test-n2",generated_at:new Date().toISOString(),shed:{pools:[{pool:"test-pool",seats:["test-lane--claude"]}],rules:{mechanical_classes:["simple-script"],targets_in_order:["local-27b"]}}}))' "$BURN_MORE"
RUNS="$TEST_TMP/runs-n2"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_PACE_FILE="$PACE_N" AUTOPILOT_CONFIG_FILE="$CFG" \
  AUTOPILOT_BURN_MORE="$BURN_MORE" AUTOPILOT_LANE=test-lane AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --grok-bin "$STUB_GROK" --branch feat/local-n2 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/n2.err")"; EXIT=$?
MF="$(find "$RUNS" -name "*.manifest.json" | head -1)"
assert_eq "$EXIT" "0" "n2: shed-local pace fallback exits 0"
case "$OUT" in actual_engine:*) ;; *) fail "n2: opt-in first line is actual_engine: $(printf '%s' "$OUT" | head -n 1)" ;; esac
assert_eq "grok" "$(json_get "$OUT" runner)" "n2: shed-local fallback uses the pace seat (grok)"

# (n4) an expensive pace pick (model carries an opus/fable/... token) falls back to codex
# and clears BOTH pace_choice and engine_choice in the manifest.
ROLES_N4="$TEST_TMP/pace-roles-n4.json"
PACE_N4="$TEST_TMP/pace-n4.json"
node -e '
const fs = require("fs");
const roles = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).pace;
roles.pools["test-expensive"] = { key: "test-key", runner: "codex", model: "opus-expensive-test", effort: "low" };
roles.priority.implementer = ["test-expensive"];
fs.writeFileSync(process.argv[2], JSON.stringify(roles));
' "$REPO_ROOT/scripts/lib/routing-table.json" "$ROLES_N4"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({schema:"capacity.pace/1",generated_at:new Date().toISOString(),rows:[{pool:"test-expensive",class:"other",stale:false,used_pct:30,expected_pct:40,hours_to_reset:24}]}))' "$PACE_N4"
PROMPT="$TEST_TMP/prompt-n4.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nReview `big/generated.ts` and update the implementation.\n' > "$PROMPT"
RUNS="$TEST_TMP/runs-n4"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_PACE_FILE="$PACE_N4" AUTOPILOT_PACE_ROLES="$ROLES_N4" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --allow-cloud-fallback --no-verify-tip --context-window off --branch feat/local-n4 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/n4.err")"; EXIT=$?
MF="$(find "$RUNS" -name "*.manifest.json" | head -1)"
assert_eq "$EXIT" "0" "n4: expensive pace pick falls back to codex and exits 0"
case "$OUT" in actual_engine:*) ;; *) fail "n4: opt-in first line is actual_engine: $(printf '%s' "$OUT" | head -n 1)" ;; esac
assert_eq "codex" "$(json_get "$OUT" runner)" "n4: expensive pick dispatches codex"
assert_eq "$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.pace_choice===null||o.pace_choice===undefined?"null":"present")' "$MF")" "null" "n4: pace_choice cleared on the expensive fallback"
assert_not_contains "$(node -e 'process.stdout.write(require("fs").readFileSync(process.argv[1],"utf8"))' "$MF")" '"engine_choice"' "n4: engine_choice cleared on the expensive fallback"

# negative control: a copy with the pace fallback hardcoded back to codex turns n1 red.
# (sm) Health mode, tokenless loopback GLM whose _MODEL is the served id (not the family name):
# the implicit local run carries the served id to the pre-probe, the worker and the manifest.
# RED before fix/local-served-model: MODEL stayed "glm", the pre-probe read "model glm is not in
# the /models list" and the run retreated to a cloud seat (01M99NQP8Z, run hetero-1796764148).
PROMPT="$TEST_TMP/prompt-sm.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: XS\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
RUNS="$TEST_TMP/runs-sm"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env -u AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN -u AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN -u AUTOPILOT_LOCAL_SLOTS_CMD \
  PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" \
  AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/absent-endpoints.env" AUTOPILOT_ENDPOINT_PREPROBE=on \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL= \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:${LEASE_PORT}" AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL=GLM-5.3-Flash-NVFP4 \
  "$SCRIPT" --no-verify-tip --context-window off --branch feat/local-sm --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/sm.err")"; EXIT=$?
ERR="$(cat "$TEST_TMP/sm.err" 2>/dev/null || true)"
MF="$(manifest_in "$RUNS")"
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (sm): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "GLM-5.3-Flash-NVFP4" "$(json_get "$OUT" model)" "sm: result model is the served id"
assert_not_contains "$ERR" "is not in the /models list" "sm: pre-probe finds the served id"
assert_not_contains "$ERR" "retreating once to cloud rung" "sm: no cloud retreat"
assert_eq "glm_local" "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).endpoint||"")' "$MF")" "sm: manifest endpoint is glm_local"
assert_eq "0" "$EXIT" "sm: tokenless loopback local run exits 0 (no bearer needed on 127.0.0.1)"
SM_CALL="$(git -C "$SBX" show "feat/local-sm:local-argv.txt" 2>/dev/null)"
assert_contains "$SM_CALL" "$(printf -- '--model\nGLM-5.3-Flash-NVFP4')" "sm: the local worker is launched with the served id"
assert_contains "$SM_CALL" "base=http://127.0.0.1:${LEASE_PORT}" "sm: the worker points at the loopback endpoint"
assert_contains "$SM_CALL" "token=local-no-auth" "sm: tokenless placeholder, never a real bearer"
# (sm-other) The configured id is absent from /models but the endpoint lists another model: reachable
# (PM 01M9BRXSMN 3), and the unpinned run carries the served id to the worker.
printf 'some-other-model\n' > "$LEASE_BUSY_FILE.models"
SM_BEFORE="$(grep -c '"url":"/v1/messages"' "$LEASE_LOG" || true)"
RUNS="$TEST_TMP/runs-smneg"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env -u AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN -u AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN -u AUTOPILOT_LOCAL_SLOTS_CMD \
  PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" \
  AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/absent-endpoints.env" AUTOPILOT_ENDPOINT_PREPROBE=on \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL= \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:${LEASE_PORT}" AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL=GLM-5.3-Flash-NVFP4 \
  "$SCRIPT" --no-verify-tip --context-window off --branch feat/local-smneg --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/smneg.err")"; EXIT=$?
rm -f "$LEASE_BUSY_FILE.models"
assert_eq "some-other-model" "$(json_get "$OUT" model)" "sm-other: run takes the served id"
assert_contains "$(git -C "$SBX" show "feat/local-smneg:local-argv.txt" 2>/dev/null)" "$(printf -- '--model\nsome-other-model')" "sm-other: worker is launched with the served id"
# (sm-neg) /models lists no model at all: the pre-probe is unreachable (no local inference follows).
printf '\n' > "$LEASE_BUSY_FILE.models"
SMNEG="$(env -u AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/absent-endpoints.env" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:${LEASE_PORT}" AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
  timeout 10 node "$(dirname "$SCRIPT")/lib/endpoint-probe.js" --endpoint glm_local --model GLM-5.3-Flash-NVFP4)"
rm -f "$LEASE_BUSY_FILE.models"
assert_contains "$SMNEG" '"decision":"unreachable"' "sm-neg: empty /models is unreachable"
assert_contains "$SMNEG" "lists no model" "sm-neg: the reason names the empty list"

MUT_DH="$TEST_TMP/dispatch-hetero.nopace.sh"
node -e '
const fs = require("fs");
const src = fs.readFileSync(process.argv[1], "utf8");
const needle = "pace_cloud_fallback || true";
if (!src.includes(needle)) process.exit(3);
fs.writeFileSync(process.argv[2], src.split(needle).join("RUNNER=\"codex\"; MODEL=\"\"; ENDPOINT=\"\"; LOCAL_CTX_CODEX_FALLBACK=1;"));
' "$SCRIPT" "$MUT_DH" || fail "negative control: pace_cloud_fallback anchor not found"
chmod +x "$MUT_DH"
RUNS="$TEST_TMP/runs-n-mut"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_PACE_FILE="$PACE_N" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$MUT_DH" --no-verify-tip --context-window off --branch feat/local-n-mut --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/nmut.err")"; EXIT=$?
assert_neq "grok" "$(json_get "$OUT" runner)" "negative control: hardcoding codex turns the n1 case red (pace seat gone)"

# (sbxtmp) The worker's temp story on the NON-bwrap cc-shim leg (explicit --runner cc-shim with an
# unlisted endpoint): TMPDIR value, a mktemp inside it, a git init inside it, and whether the dir
# sits outside this worktree. The stub writes markers to a baked absolute path (env -i keeps no
# TEST_TMP); the case reads them back after the run. The recorded TMPDIR is $SBX-relative ("" when
# the worker's TMPDIR sits under the checkout, "$SBX" itself when it IS the checkout) so the
# containment cases (a)/(b) can assert on it even when the dispatch runs from a linked worktree.
STUB_CALL_OUT="$TEST_TMP/sbxtmp-worker-out.txt"
write_stub_claude_sbxtmp() {
  cat > "$STUB_CLAUDE" <<EOF
#!/usr/bin/env bash
printf 'called\n' >> "$TEST_TMP/claude-calls"
cat > got-prompt.txt
pwd > worktree-pwd.txt
printf '%s\n' "\$@" > local-argv.txt
printf 'base=%s\ntoken=%s\n' "\${ANTHROPIC_BASE_URL:-}" "\${ANTHROPIC_AUTH_TOKEN:-}" >> local-argv.txt
_mtd="\${TMPDIR-}"
{
  _mrel=""
  case "\$_mtd" in
    "$SBX"/*) _mrel="\${_mtd#"$SBX"/}" ;;
    "$SBX") _mrel="." ;;
  esac
  printf 'tmpdir=%s\n' "\$_mtd"
  printf 'tmpdir-rel-to-sbx=%s\n' "\$_mrel"
  if [ -n "\$_mtd" ] && mkdir -p -- "\$_mtd/sbxtmp-probe" 2>/dev/null; then
    printf 'mkdir-ok=1\n'
    _mkt="\$(mktemp -d -- "\$_mtd/sbxtmp-probe/XXXXXX" 2>/dev/null)" && printf 'mktemp-inside=1\n'
    git -C "\${_mkt:-/nonexistent}" init -q . >/dev/null 2>&1 && printf 'git-init-ok=1\n'
  fi
  case "\$_mtd" in "$SBX"/*|"$SBX") ;; *) printf 'tmpdir-outside-worktree=1\n' ;; esac
} >> "$STUB_CALL_OUT" 2>/dev/null
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
  chmod +x "$STUB_CLAUDE"
}
write_stub_claude_sbxtmp

# The non-bwrap cc-shim leg needs a resolvable endpoint; minimax is the suite's cloud fallback
# fixture (same env the scratch suite exports). The CN gate and the data-class lane check both
# refuse a fixture-only endpoint, so this leg turns both off for its three cases.
export AUTOPILOT_ENDPOINT_MINIMAX_URL=https://api.minimax.example
export AUTOPILOT_ENDPOINT_MINIMAX_TOKEN=fixture-token
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_DATA_CLASS_LANE_MODE=off
# Host pins (same pattern as dispatch-hetero-ticket-lock.test.sh): the ticket-lock default and the
# orphan-state default both live under /tmp, and this host's /tmp is read-only — every unpinned
# dispatch dies "cannot open ticket lock metadata" / "unsafe orphan state directory" before the
# worker starts. sbxtmp-b empties TMPDIR, which drags the rail's own ${TMPDIR:-/tmp} orphans path
# onto read-only /tmp too, so the orphan pin is scoped with it and restored afterwards.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.t/locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# m/n1/n2/n4 dispatch from the suite root, whose cwd is this worktree; GIT_CEILING_DIRECTORIES
# keeps git from discovering a real repo above it. A read-only /tmp host must still pin the
# orphan dir or the rail's ${TMPDIR:-/tmp} orphan default dies "unsafe orphan state directory".
_ORPHAN_ROOT_PREV="${AUTOPILOT_ORPHAN_STATE_DIR-}"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
# sbxtmp-b's empty-TMPDIR fallback resolves through AUTOPILOT_FAST_ROOT first (same pin pattern as
# dispatch-hetero-agent-commit-secret.test.sh): on a host whose real fast root is read-only the
# fallback would degrade and the scratch dir would land in the cwd — inside the worktree. Pin it
# at a writable fixture dir so the case is hermetic on any host.
_FAST_ROOT_PREV="${AUTOPILOT_FAST_ROOT-}"
export AUTOPILOT_FAST_ROOT="$TEST_TMP/.t/fast-root"
mkdir -p "$AUTOPILOT_FAST_ROOT"
chmod 700 "$AUTOPILOT_FAST_ROOT"

# (sbxtmp-b) The same leg with the parent's TMPDIR exported empty: the incident shape (child env
# carried an empty TMPDIR, mktemp fell back to read-only /tmp). The allowlist drops an empty
# parent TMPDIR, so the worker must still see a usable dir — the rail's own setup supplies it.
export TMPDIR=""
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-emptytmp"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
PROMPT="$TEST_TMP/prompt-sbxtmp-b.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
run_local sbxtmp-b --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture"
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (sbxtmp-b): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "sbxtmp-b: non-bwrap cc-shim seat exits 0 with an empty parent TMPDIR"
assert_eq "cc-shim" "$(json_get "$OUT" runner)" "sbxtmp-b: the leg is the explicit cc-shim seat"
assert_file_exists "$STUB_CALL_OUT" "sbxtmp-b: the stub ran"
SBXTMP_B_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
case "$SBXTMP_B_TMPDIR" in
  ''|"$SBX"/*) fail "sbxtmp-b: worker TMPDIR missing or inside the worktree: '$SBXTMP_B_TMPDIR'" ;;
  */dispatch-hetero-sandbox-*/tmp) : ;;
  *) fail "sbxtmp-b: worker TMPDIR is not the per-dispatch scratch dir tmp/: '$SBXTMP_B_TMPDIR'" ;;
esac
assert_eq "1" "$(grep -c '^mkdir-ok=1$' "$STUB_CALL_OUT")" "sbxtmp-b: the worker TMPDIR is writable (mkdir)"
assert_eq "1" "$(grep -c '^mktemp-inside=1$' "$STUB_CALL_OUT")" "sbxtmp-b: mktemp -d succeeds inside the worker TMPDIR"
assert_eq "1" "$(grep -c '^git-init-ok=1$' "$STUB_CALL_OUT")" "sbxtmp-b: git init succeeds inside the worker TMPDIR"
SBXTMP_B_ROOT="${SBXTMP_B_TMPDIR%/tmp}"
assert_file_absent "$SBXTMP_B_ROOT" "sbxtmp-b: the per-dispatch scratch dir is removed after the run"

# (sbxtmp) Same leg with the inherited suite TMPDIR restored: the worker still lands on the
# per-dispatch scratch dir, not the inherited one, and the dir is reaped afterwards.
export TMPDIR="$HOOK_TMPDIR"
if [ -n "$_ORPHAN_ROOT_PREV" ]; then export AUTOPILOT_ORPHAN_STATE_DIR="$_ORPHAN_ROOT_PREV"
else unset AUTOPILOT_ORPHAN_STATE_DIR; fi
if [ -n "$_FAST_ROOT_PREV" ]; then export AUTOPILOT_FAST_ROOT="$_FAST_ROOT_PREV"
else unset AUTOPILOT_FAST_ROOT; fi
PROMPT="$TEST_TMP/prompt-sbxtmp.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$STUB_CALL_OUT"
run_local sbxtmp --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture"
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (sbxtmp): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "sbxtmp: non-bwrap cc-shim seat exits 0"
assert_file_exists "$STUB_CALL_OUT" "sbxtmp: the stub ran"
SBXTMP_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
case "$SBXTMP_TMPDIR" in
  ''|"$SBX"/*) fail "sbxtmp: worker TMPDIR missing or inside the worktree: '$SBXTMP_TMPDIR'" ;;
  */dispatch-hetero-sandbox-*/tmp) : ;;
  *) fail "sbxtmp: worker TMPDIR is not the per-dispatch scratch dir tmp/: '$SBXTMP_TMPDIR'" ;;
esac
assert_eq "1" "$(grep -c '^mkdir-ok=1$' "$STUB_CALL_OUT")" "sbxtmp: the worker TMPDIR is writable (mkdir)"
assert_eq "1" "$(grep -c '^mktemp-inside=1$' "$STUB_CALL_OUT")" "sbxtmp: mktemp -d succeeds inside the worker TMPDIR"
assert_eq "1" "$(grep -c '^git-init-ok=1$' "$STUB_CALL_OUT")" "sbxtmp: git init succeeds inside the worker TMPDIR"
assert_eq "1" "$(grep -c '^tmpdir-outside-worktree=1$' "$STUB_CALL_OUT")" "sbxtmp: the worker TMPDIR sits outside the worktree"
SBXTMP_ROOT="${SBXTMP_TMPDIR%/tmp}"
assert_file_absent "$SBXTMP_ROOT" "sbxtmp: the per-dispatch scratch dir is removed after the run"

# (sbxtmp-inrepo) A TMPDIR that points INSIDE the checkout: the scratch dir must not be created
# there. The parent exports TMPDIR at a dir under $SBX (this suite's git repo, the cwd at the gate
# call site); the rail canonicalises it, sees it inside the repo, and moves it to an external
# parent (the pinned fast-root fixture) before mktemp. The worker's TMPDIR therefore sits OUTSIDE
# $SBX. Red on revert: without the containment check mktemp -t creates the scratch dir inside
# $SBX and the worker TMPDIR carries the $SBX prefix — the outside-worktree assert below is the
# one that fails (the */dispatch-hetero-sandbox-*/tmp glob also matches an inside-repo path).
SBXTMP_INREPO_DIR="$SBX/sbxtmp-inrepo-tmp"
mkdir -p "$SBXTMP_INREPO_DIR"
export TMPDIR="$SBXTMP_INREPO_DIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-inrepo"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export AUTOPILOT_FAST_ROOT="$TEST_TMP/.t/fast-root"
mkdir -p "$AUTOPILOT_FAST_ROOT"
chmod 700 "$AUTOPILOT_FAST_ROOT"
PROMPT="$TEST_TMP/prompt-sbxtmp-inrepo.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$STUB_CALL_OUT"
run_local sbxtmp-inrepo --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture"
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (sbxtmp-inrepo): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "sbxtmp-inrepo: non-bwrap cc-shim seat exits 0 with an in-repo parent TMPDIR"
assert_file_exists "$STUB_CALL_OUT" "sbxtmp-inrepo: the stub ran"
SBXTMP_INREPO_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
case "$SBXTMP_INREPO_TMPDIR" in
  ''|"$SBX"/*|"$SBX") fail "sbxtmp-inrepo: worker TMPDIR is inside the repo checkout: '$SBXTMP_INREPO_TMPDIR'" ;;
  */dispatch-hetero-sandbox-*/tmp) : ;;
  *) fail "sbxtmp-inrepo: worker TMPDIR is not the per-dispatch scratch dir tmp/: '$SBXTMP_INREPO_TMPDIR'" ;;
esac
assert_eq "1" "$(grep -c '^tmpdir-outside-worktree=1$' "$STUB_CALL_OUT")" "sbxtmp-inrepo: the worker TMPDIR sits outside the repo checkout"

# (sbxtmp-fastroot-inrepo) BOTH candidates point INSIDE the checkout: TMPDIR at a .fast dir under
# $SBX and AUTOPILOT_FAST_ROOT at the same .fast dir. Both candidates the pick function tries are
# inside the checkout, so the scratch dir must NOT be created there — the run must not leak a
# scratch dir into $SBX. Red on revert: without the containment checks mktemp -t creates the
# scratch dir inside the .fast dir; the worker TMPDIR then carries the $SBX prefix and the stub's
# tmpdir-rel-to-sbx marker is non-empty.
SBXTMP_FR_DIR="$SBX/.fast"
mkdir -p "$SBXTMP_FR_DIR"
export TMPDIR="$SBXTMP_FR_DIR"
export AUTOPILOT_FAST_ROOT="$SBXTMP_FR_DIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-fastroot-inrepo"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
PROMPT="$TEST_TMP/prompt-sbxtmp-fastroot-inrepo.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$STUB_CALL_OUT"
run_local sbxtmp-fastroot-inrepo --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture"
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (sbxtmp-fastroot-inrepo): %s\n%s\n' "$OUT" "$ERR" >&2
assert_file_exists "$STUB_CALL_OUT" "sbxtmp-fastroot-inrepo: the stub ran"
SBXTMP_FR_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
SBXTMP_FR_REL="$(sed -n 's/^tmpdir-rel-to-sbx=//p' "$STUB_CALL_OUT" | head -1)"
assert_eq "" "$SBXTMP_FR_REL" "sbxtmp-fastroot-inrepo: the worker TMPDIR sits outside the checkout ($SBXTMP_FR_TMPDIR)"

# (sbxtmp-worktree-main) Dispatch FROM a linked worktree of $SBX with TMPDIR INSIDE the main
# checkout: the containment check must resolve the MAIN checkout (the common .git's parent), not
# just the worktree's own root, and move the scratch dir outside the main checkout. The dispatch
# runs with cwd = the linked worktree (the consumer root the gate records) and --worktree-parent
# inside that worktree so the worker worktree is registered under it. Red on revert: the old check
# compared only the worktree's own root, the in-checkout TMPDIR passed, and the scratch dir landed
# inside $SBX (the stub's tmpdir-rel-to-sbx marker is non-empty). The fixture branch differs from
# the dispatch --branch: the dispatcher refuses a pre-created branch of the same name.
SBXTMP_WT="$TEST_TMP/sbxtmp-worktree-linked"
rm -rf "$SBXTMP_WT"
$GIT -C "$SBX" worktree add -q -b feat/local-sbxtmp-wt-fixture "$SBXTMP_WT" 2>/dev/null \
  || fail "sbxtmp-worktree-main: could not create the linked-worktree fixture"
SBXTMP_WT_INREPO="$SBXTMP_WT/wt-inrepo-tmp"
mkdir -p "$SBXTMP_WT_INREPO"
export TMPDIR="$SBXTMP_INREPO_DIR"
export AUTOPILOT_FAST_ROOT="$TEST_TMP/.t/fast-root"
mkdir -p "$AUTOPILOT_FAST_ROOT"
chmod 700 "$AUTOPILOT_FAST_ROOT"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-worktree-main"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
PROMPT="$TEST_TMP/prompt-sbxtmp-worktree-main.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$STUB_CALL_OUT"
RUNS="$TEST_TMP/runs-sbxtmp-worktree-main"; mkdir -p "$RUNS"
OUT="$(cd "$SBXTMP_WT" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="$AUTOPILOT_ENDPOINT_GLM_LOCAL_URL" AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="$AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN" \
  "$SCRIPT" --no-verify-tip --context-window off --worktree-parent "$SBXTMP_WT" \
  --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture" \
  --branch feat/local-sbxtmp-worktree-main --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/sbxtmp-worktree-main.err")"; EXIT=$?
ERR="$(cat "$TEST_TMP/sbxtmp-worktree-main.err" 2>/dev/null || true)"
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (sbxtmp-worktree-main): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "sbxtmp-worktree-main: dispatch from a linked worktree exits 0 with an in-checkout parent TMPDIR"
assert_file_exists "$STUB_CALL_OUT" "sbxtmp-worktree-main: the stub ran"
SBXTMP_WM_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
SBXTMP_WM_REL="$(sed -n 's/^tmpdir-rel-to-sbx=//p' "$STUB_CALL_OUT" | head -1)"
assert_eq "" "$SBXTMP_WM_REL" "sbxtmp-worktree-main: the worker TMPDIR sits outside the main checkout ($SBXTMP_WM_TMPDIR)"
case "$SBXTMP_WM_TMPDIR" in
  ''|"$SBX"/*|"$SBX") fail "sbxtmp-worktree-main: worker TMPDIR is inside the main checkout: '$SBXTMP_WM_TMPDIR'" ;;
  */dispatch-hetero-sandbox-*/tmp) : ;;
  *) fail "sbxtmp-worktree-main: worker TMPDIR is not the per-dispatch scratch dir tmp/: '$SBXTMP_WM_TMPDIR'" ;;
esac
$GIT -C "$SBX" worktree remove --force "$SBXTMP_WT" 2>/dev/null || true
rm -rf "$SBXTMP_WT"

# (sbxtmp-fr-nonexistent) The fast-root candidate names a dir INSIDE the checkout that does NOT
# exist yet (AUTOPILOT_FAST_ROOT=$SBX/fastroot-missing), with an in-repo parent TMPDIR. The pick
# must check the fast root ITSELF before creating anything under it: containment rejects it (it
# sits inside the main checkout), so neither the root nor its tmp/ child may appear in $SBX. Red
# on revert: the old shape ran `mkdir -p "$alt/tmp"` before any containment check, so
# $SBX/fastroot-missing existed afterwards — the assert_file_absent below is the host-independent
# red signal. The worker-TMPDIR asserts hold on a host with a usable /tmp fallback (the pick
# falls through to it); on a read-only-/tmp host every candidate fails and the run aborts loudly
# before the worker starts (exit 1, stub never ran), so those asserts are gated on the stub.
SBXTMP_FR_MISS_DIR="$SBX/fastroot-missing"
rm -rf "$SBXTMP_FR_MISS_DIR"
export TMPDIR="$SBXTMP_INREPO_DIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-fr-nonexistent"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export AUTOPILOT_FAST_ROOT="$SBXTMP_FR_MISS_DIR"
PROMPT="$TEST_TMP/prompt-sbxtmp-fr-nonexistent.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$STUB_CALL_OUT"
run_local sbxtmp-fr-nonexistent --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture"
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (sbxtmp-fr-nonexistent): %s\n%s\n' "$OUT" "$ERR" >&2
assert_file_absent "$SBXTMP_FR_MISS_DIR" "sbxtmp-fr-nonexistent: the fast root itself was never created inside the checkout"
# The gate tests for actual stub OUTPUT, not file existence: the case truncates $STUB_CALL_OUT to an
# empty existing file above, so `[ -f ]` is true even when the worker never ran. On a read-only-/tmp
# host all three pick candidates fail (in-repo TMPDIR rejected, fast root not created, /tmp unwritable)
# and the run aborts loudly before the worker starts (exit 1, no markers); on a writable-/tmp host the
# /tmp fallback lets the worker run and the stub records its TMPDIR. Only then do the worker asserts apply.
if grep -q '^tmpdir=' "$STUB_CALL_OUT" 2>/dev/null; then
  # A usable /tmp fallback let the run reach the worker: the worker TMPDIR must be outside $SBX.
  assert_eq "0" "$EXIT" "sbxtmp-fr-nonexistent: non-bwrap cc-shim seat exits 0 with a nonexistent in-checkout fast root"
  SBXTMP_FRM_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
  SBXTMP_FRM_REL="$(sed -n 's/^tmpdir-rel-to-sbx=//p' "$STUB_CALL_OUT" | head -1)"
  assert_eq "" "$SBXTMP_FRM_REL" "sbxtmp-fr-nonexistent: the worker TMPDIR sits outside the checkout ($SBXTMP_FRM_TMPDIR)"
  case "$SBXTMP_FRM_TMPDIR" in
    ''|"$SBX"/*|"$SBX") fail "sbxtmp-fr-nonexistent: worker TMPDIR is inside the repo checkout: '$SBXTMP_FRM_TMPDIR'" ;;
    */dispatch-hetero-sandbox-*/tmp) : ;;
    *) fail "sbxtmp-fr-nonexistent: worker TMPDIR is not the per-dispatch scratch dir tmp/: '$SBXTMP_FRM_TMPDIR'" ;;
  esac
fi

# (sbxtmp-sepgd) A repo created with `git init --separate-git-dir` whose git dir sits OUTSIDE the
# repo dir, with the parent TMPDIR inside that repo: the main-checkout containment must resolve
# the checkout from `git worktree list --porcelain` (first `worktree <path>` entry) plus
# --show-toplevel — NOT dirname(--git-common-dir), whose parent is the git dir's unrelated
# parent here. The in-repo TMPDIR is rejected by --show-toplevel (the repo root), so the worker's
# scratch dir lands outside the repo. Red on revert: without the --show-toplevel comparison the
# in-repo TMPDIR passes, mktemp -t creates the scratch dir inside the repo and the worker TMPDIR
# carries the repo prefix (the outside-repo assert below is the one that fails; the
# */dispatch-hetero-sandbox-*/tmp glob also matches an inside-repo path, so it alone would not
# catch the revert).
SBXTMP_SGD_PARENT="$TEST_TMP/sbxtmp-sepgd-parent"
rm -rf "$SBXTMP_SGD_PARENT"
mkdir -p "$SBXTMP_SGD_PARENT"
SBXTMP_SGD_REPO="$SBXTMP_SGD_PARENT/repo"
mkdir -p "$SBXTMP_SGD_REPO"
SBXTMP_SGD_GITDIR="$SBXTMP_SGD_PARENT/sgd.git"
$GIT init -q --separate-git-dir="$SBXTMP_SGD_GITDIR" "$SBXTMP_SGD_REPO" >/dev/null 2>&1 \
  || fail "sbxtmp-sepgd: could not create the --separate-git-dir fixture repo"
# The dispatcher needs a resolvable base commit; an empty commit on the default branch is enough.
$GIT -C "$SBXTMP_SGD_REPO" commit -q --allow-empty -m base >/dev/null 2>&1 \
  || fail "sbxtmp-sepgd: could not create the base commit in the fixture repo"
SBXTMP_SGD_INREPO="$SBXTMP_SGD_REPO/sgd-inrepo-tmp"
mkdir -p "$SBXTMP_SGD_INREPO"
export TMPDIR="$SBXTMP_SGD_INREPO"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-sepgd"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export AUTOPILOT_FAST_ROOT="$TEST_TMP/.t/fast-root"
mkdir -p "$AUTOPILOT_FAST_ROOT"
chmod 700 "$AUTOPILOT_FAST_ROOT"
PROMPT="$TEST_TMP/prompt-sbxtmp-sepgd.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$STUB_CALL_OUT"
RUNS="$TEST_TMP/runs-sbxtmp-sepgd"; mkdir -p "$RUNS"
OUT="$(cd "$SBXTMP_SGD_REPO" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="$AUTOPILOT_ENDPOINT_GLM_LOCAL_URL" AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="$AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN" \
  "$SCRIPT" --no-verify-tip --context-window off --worktree-parent "$SBXTMP_SGD_PARENT" \
  --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture" \
  --branch feat/local-sbxtmp-sepgd --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/sbxtmp-sepgd.err")"; EXIT=$?
ERR="$(cat "$TEST_TMP/sbxtmp-sepgd.err" 2>/dev/null || true)"
[ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (sbxtmp-sepgd): %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "sbxtmp-sepgd: dispatch from a --separate-git-dir repo exits 0 with an in-repo parent TMPDIR"
assert_file_exists "$STUB_CALL_OUT" "sbxtmp-sepgd: the stub ran"
SBXTMP_SGD_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
case "$SBXTMP_SGD_TMPDIR" in
  ''|"$SBXTMP_SGD_REPO"/*|"$SBXTMP_SGD_REPO") fail "sbxtmp-sepgd: worker TMPDIR is inside the --separate-git-dir repo: '$SBXTMP_SGD_TMPDIR'" ;;
  */dispatch-hetero-sandbox-*/tmp) : ;;
  *) fail "sbxtmp-sepgd: worker TMPDIR is not the per-dispatch scratch dir tmp/: '$SBXTMP_SGD_TMPDIR'" ;;
esac
rm -rf "$SBXTMP_SGD_PARENT"

# (sbxtmp-off) AUTOPILOT_FAST_ROOT=off is an explicit operator shutdown: the whole fast-root
# fallback is skipped — the env candidate, the host config file, and the /fast/<user> default all
# stand down. Wiring: env=off plus a WRITABLE fake root through $HOME/.config/autopilot/fast-root;
# the broken TMPDIR is a 0600 own dir (writable but not traversable). The selection function returns
# at the env check before the config file is ever read, so the fake root stays empty, and the
# worker's recorded TMPDIR is compared against the candidate list: with every fast-root channel
# down it can only be the inherited dir or the /tmp fallback. Red on revert: the old block cleared
# "off" and fell through to the /fast/<user> default; on a fleet host where that root is writable
# the scratch dir appears there and the worker-TMPDIR assert below is the one that fails. On a host
# where /fast/<user> is not writable the run aborts before the worker starts and the fake-root
# assert still holds. The exit code is host-dependent (a writable /tmp lets the setup finish there)
# and is deliberately not asserted.
SBXTMP_OFF_FAKE="$TEST_TMP/.t/fast-root-off-fake"
mkdir -p "$SBXTMP_OFF_FAKE"
chmod 700 "$SBXTMP_OFF_FAKE"
mkdir -p "$HOOK_HOME/.config/autopilot"
printf '%s\n' "$SBXTMP_OFF_FAKE" > "$HOOK_HOME/.config/autopilot/fast-root"
SBXTMP_OFF_D0600="$TEST_TMP/.t/sbxtmp-off-d0600"
mkdir -p "$SBXTMP_OFF_D0600"
chmod 600 "$SBXTMP_OFF_D0600"
export TMPDIR="$SBXTMP_OFF_D0600"
export AUTOPILOT_FAST_ROOT=off
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-off"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
PROMPT="$TEST_TMP/prompt-sbxtmp-off.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$STUB_CALL_OUT"
run_local sbxtmp-off --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture"
# The config-file fake root must stay untouched: off disables the whole fallback, config channel
# included. (The reverted block never reads the config when env is set, but the contract is that
# off shuts every channel down; this assert pins it.)
SBXTMP_OFF_USED="$(find "$SBXTMP_OFF_FAKE" -maxdepth 1 \( -name 'dispatch-hetero-sandbox-*' -o -name 'dispatch-hetero-ccshim-*' \) -print -quit 2>/dev/null)"
assert_eq "" "$SBXTMP_OFF_USED" "sbxtmp-off: AUTOPILOT_FAST_ROOT=off skips the whole fallback — the config-file fake root is never used"
# Record the TMPDIR the WORKER actually saw and compare against the candidate list — not the fake
# root's first level, and not a host-path glob. With off, the only fast-root channels are down, so
# the worker's TMPDIR must be exactly the inherited TMPDIR (the pick keeps it: usable, outside the
# checkout) or the final /tmp fallback; anything else means a channel stood back up. Red on revert:
# the old block cleared "off" and fell through to the /fast/<user> default; on a fleet host where
# that root is writable the scratch dir appears there, and this worker-TMPDIR assert is the one
# that fails. On a host where /fast/<user> is not writable the run aborts before the worker starts
# and the fake-root assert above still holds.
SBXTMP_OFF_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
case "$SBXTMP_OFF_TMPDIR" in
  ""|"$SBXTMP_OFF_D0600"/*|/tmp/*|/tmp) : ;; # inherited dir (never chosen here — no -x — but kept out of the red path) or the /tmp fallback
  *) fail "sbxtmp-off: worker TMPDIR is neither the inherited dir nor /tmp — a fast-root channel stood back up despite AUTOPILOT_FAST_ROOT=off: '$SBXTMP_OFF_TMPDIR'" ;;
esac
chmod 600 "$SBXTMP_OFF_D0600" 2>/dev/null || true
rm -f "$HOOK_HOME/.config/autopilot/fast-root"

# (sbxtmp-d0600) A 0600 own dir passes -w but is not traversable: the old check called it fine and
# the child's mktemp failed inside it. The fixed check requires -w AND -x, so the top block moves
# TMPDIR to the pinned fast-root fixture and the scratch dir is created there. The worker's TMPDIR
# matches the scratch pattern. Red on revert: the -w-only check keeps the 0600 dir, mktemp -d -t
# fails, the setup aborts the run before the worker starts, and the stub never runs (the tmpdir
# assert below is the one that fails). Skipped as root: root bypasses the permission bits, so the
# case would not exercise the fix.
if [ "$(id -u)" -ne 0 ]; then
  SBXTMP_D0600_DIR="$TEST_TMP/.t/sbxtmp-d0600"
  mkdir -p "$SBXTMP_D0600_DIR"
  chmod 600 "$SBXTMP_D0600_DIR"
  export TMPDIR="$SBXTMP_D0600_DIR"
  export AUTOPILOT_FAST_ROOT="$TEST_TMP/.t/fast-root"
  mkdir -p "$AUTOPILOT_FAST_ROOT"
  chmod 700 "$AUTOPILOT_FAST_ROOT"
  export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-d0600"
  mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
  chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
  PROMPT="$TEST_TMP/prompt-sbxtmp-d0600.txt"
  printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
  : > "$STUB_CALL_OUT"
  run_local sbxtmp-d0600 --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture"
  [ "$EXIT" -eq 0 ] || printf 'local-default diagnostic (sbxtmp-d0600): %s\n%s\n' "$OUT" "$ERR" >&2
  assert_eq "0" "$EXIT" "sbxtmp-d0600: non-bwrap cc-shim seat exits 0 with a 0600 parent TMPDIR"
  assert_file_exists "$STUB_CALL_OUT" "sbxtmp-d0600: the stub ran"
  SBXTMP_D0600_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
  case "$SBXTMP_D0600_TMPDIR" in
    ''|"$SBXTMP_D0600_DIR"*) fail "sbxtmp-d0600: worker TMPDIR is still the 0600 dir: '$SBXTMP_D0600_TMPDIR'" ;;
    */dispatch-hetero-sandbox-*/tmp) : ;;
    *) fail "sbxtmp-d0600: worker TMPDIR is not the per-dispatch scratch dir tmp/: '$SBXTMP_D0600_TMPDIR'" ;;
  esac
  chmod 600 "$SBXTMP_D0600_DIR" 2>/dev/null || true
fi

# Restore the suite TMPDIR and the pins the three cases above re-exported.
export TMPDIR="$HOOK_TMPDIR"
if [ -n "$_ORPHAN_ROOT_PREV" ]; then export AUTOPILOT_ORPHAN_STATE_DIR="$_ORPHAN_ROOT_PREV"
else unset AUTOPILOT_ORPHAN_STATE_DIR; fi
if [ -n "$_FAST_ROOT_PREV" ]; then export AUTOPILOT_FAST_ROOT="$_FAST_ROOT_PREV"
else unset AUTOPILOT_FAST_ROOT; fi

# (sbxtmp-a7) Negative control: the scratch setup taken back out turns (sbxtmp) red. The mutant
# turns the run_agent guard's setup into a no-op that still runs the worker (the `|| { echo ... }`
# abort handler is dropped, so a failing setup can never stop the run), and neutralises the
# listed-endpoint gate branch; the worker then inherits the suite TMPDIR and the scratch-dir
# assertion above is the one that fails. (A bare `false || {...}` replacement would abort the run
# before the worker starts — the control must show the assertion going red, not a crash.)
MUT_SBXTMP="$TEST_TMP/dispatch-hetero.sbxtmp.sh"
node -e '
const fs = require("fs");
const src = fs.readFileSync(process.argv[1], "utf8");
const a = "  local_scratch_tmpdir_setup || { echo \"sandbox: could not set up the local scratch dir; worker not started\" > \"$LOG\"; AGENT_EXIT=1; return 0; }";
const b = "    1) local_scratch_tmpdir_setup ;;";
if (!src.includes(a) || !src.includes(b)) process.exit(3);
let out = src.split(a).join("  : # mutant: scratch setup disabled");
out = out.split(b).join("    1) return 0 ;;");
fs.writeFileSync(process.argv[2], out);
' "$SCRIPT" "$MUT_SBXTMP" || fail "negative control: scratch-setup anchor not found"
chmod +x "$MUT_SBXTMP"
# Run the mutant from inside scripts/: the dispatcher hard-sources $SELF_DIR/lib/* relative to
# its own location, so a copy in $TEST_TMP dies precondition_failed before the worker starts.
MUT_SBXTMP_RUN="$REPO_ROOT/scripts/dispatch-hetero.sbxtmp-a7.sh"
cp "$MUT_SBXTMP" "$MUT_SBXTMP_RUN"
: > "$STUB_CALL_OUT"
RUNS="$TEST_TMP/runs-sbxtmp-a7"; mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$MUT_SBXTMP_RUN" --no-verify-tip --context-window off --runner cc-shim --endpoint minimax --model MiniMax-M3 \
  --pin-reason "test fixture" --branch feat/local-sbxtmp-a7 --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/sbxtmp-a7.err")"; EXIT=$?
rm -f "$MUT_SBXTMP_RUN"
assert_eq "0" "$EXIT" "sbxtmp-a7: mutant still exits 0 (the control must show the assertion, not a crash)"
MUT_TMPDIR="$(sed -n 's/^tmpdir=//p' "$STUB_CALL_OUT" | head -1)"
# Equality, not a path pattern: the scratch dir lives UNDER the suite TMPDIR, and a
# `*/dispatch-hetero-sandbox-*/tmp` glob would also match an ancestor segment of that parent dir
# (false red on any host whose sandbox dir happens to be named that). The mutant must see the
# inherited suite TMPDIR byte-for-byte: the scratch redirect is exactly what the fix adds, so
# reverting the fix is what turns the sbxtmp case red.
assert_eq "$HOOK_TMPDIR" "$MUT_TMPDIR" "sbxtmp-a7: mutant worker inherits the suite TMPDIR unchanged — the scratch setup is what redirects it (reverting it turns sbxtmp red)"
assert_eq "1" "$(grep -c '^tmpdir-outside-worktree=1$' "$STUB_CALL_OUT")" "sbxtmp-a7: mutant worker TMPDIR is outside the worktree (the scratch-dir assertion is the one that fails)"

# (sbxtmp-b8) Negative control for the containment checks: with the pick function's containment
# taken back out, cases (sbxtmp-fastroot-inrepo) and (sbxtmp-worktree-main) go RED — the scratch
# dir lands inside the checkout instead of moving outside it. The mutant rewrites
# _dispatch_tmpdir_parent_ok to the pre-fix shape: the four usability checks stay, the worktree
# and main-checkout containment checks are replaced by a `return 0`. The two cases are re-run
# against the mutant with the same fixtures and the same worker-TMPDIR observation; each MUST
# come back red (the scratch dir carries the $SBX prefix, so tmpdir-rel-to-sbx is non-empty) and
# the control records that red as its pass. If the mutant does NOT leak, the case would not catch
# the revert — that is a control failure and fails the suite. Anchors fail loudly through
# sed_mutant/.mutation-miss when they drift.
MUT_SBXTMP_C="$TEST_TMP/dispatch-hetero.sbxtmp-containment.sh"
MUT_SBXTMP_C_RUN="$REPO_ROOT/scripts/dispatch-hetero.sbxtmp-b8.sh"
# One sed command per call (lib.sh contract). The validator only accepts plain `d`/`p`/`s`
# commands, so the containment region is deleted by resolved line number: from the "(3)" comment
# to the main-checkout block's closing `fi` — the comment line resolved by grep, the end as the
# next "(4)" comment line plus the block's fixed 16-line body (a drifted shape fails loudly via
# sed_mutant's identical-result guard and the grep guard below). What is left is the pre-fix
# predicate: existence + -w/-x, no worktree/main-checkout containment.
MUT_C_START="$(grep -n '^  # (3) outside the worker worktree$' "$SCRIPT" | head -1 | cut -d: -f1)"
MUT_C_END="$(grep -n '^  # (4) outside the consumer' "$SCRIPT" | head -1 | cut -d: -f1)"
MUT_C_END=$((MUT_C_END + 20)) # the (4) block body: 21 lines from its comment to its closing `  fi`
[ -n "$MUT_C_START" ] && [ -n "$MUT_C_END" ] \
  || fail "negative control b8: containment-check anchors not found"
sed_mutant "$SCRIPT" "$MUT_SBXTMP_C" "${MUT_C_START},${MUT_C_END}d" \
  || fail "negative control b8: containment region delete failed"
# Guard on the live code only: the pick function's prose comment also contains "outside the
# consumer", so the pattern anchors to the containment statements themselves.
if grep -q '^  # (3) outside the worker worktree$\|^  # (4) outside the consumer' "$MUT_SBXTMP_C"; then
  fail "negative control b8: containment check still present in the mutant"
fi
chmod +x "$MUT_SBXTMP_C"

# --- case (a) re-run against the mutant: must go red (containment gone => scratch dir inside $SBX)
SBXTMP_B8_FR_DIR="$SBX/.fast"
rm -rf "$SBXTMP_B8_FR_DIR"; mkdir -p "$SBXTMP_B8_FR_DIR"
export TMPDIR="$SBXTMP_B8_FR_DIR"
export AUTOPILOT_FAST_ROOT="$SBXTMP_B8_FR_DIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-b8-a"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
PROMPT="$TEST_TMP/prompt-sbxtmp-b8-a.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$STUB_CALL_OUT"
cp "$MUT_SBXTMP_C" "$MUT_SBXTMP_C_RUN"
B8_RUNS_A="$TEST_TMP/runs-sbxtmp-b8-a"; mkdir -p "$B8_RUNS_A"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$B8_RUNS_A" \
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="$AUTOPILOT_ENDPOINT_GLM_LOCAL_URL" AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="$AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN" \
  "$MUT_SBXTMP_C_RUN" --no-verify-tip --context-window off --runner cc-shim --endpoint minimax --model MiniMax-M3 \
  --pin-reason "test fixture" --branch feat/local-sbxtmp-b8-a --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/sbxtmp-b8-a.err")"; EXIT=$?
rm -f "$MUT_SBXTMP_C_RUN"
SBXTMP_B8_A_REL="$(sed -n 's/^tmpdir-rel-to-sbx=//p' "$STUB_CALL_OUT" | head -1)"
if [ -n "$SBXTMP_B8_A_REL" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) # control red as required: the mutant leaks into the checkout
else
  fail "sbxtmp-b8 (control): mutant case (a) did NOT leak the scratch dir into the checkout — the containment case would not catch the revert"
fi

# --- case (b) re-run against the mutant: must go red (linked worktree + in-checkout TMPDIR)
SBXTMP_B8_WT="$TEST_TMP/sbxtmp-b8-worktree-linked"
rm -rf "$SBXTMP_B8_WT"
$GIT -C "$SBX" worktree add -q -b feat/local-sbxtmp-b8-fixture "$SBXTMP_B8_WT" 2>/dev/null \
  || fail "sbxtmp-b8: could not create the linked-worktree fixture"
export TMPDIR="$SBXTMP_INREPO_DIR"
export AUTOPILOT_FAST_ROOT="$TEST_TMP/.t/fast-root"
mkdir -p "$AUTOPILOT_FAST_ROOT"; chmod 700 "$AUTOPILOT_FAST_ROOT"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/.t/orphans-b8-b"
mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
PROMPT="$TEST_TMP/prompt-sbxtmp-b8-b.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"
: > "$STUB_CALL_OUT"
cp "$MUT_SBXTMP_C" "$MUT_SBXTMP_C_RUN"
B8_RUNS_B="$TEST_TMP/runs-sbxtmp-b8-b"; mkdir -p "$B8_RUNS_B"
OUT="$(cd "$SBXTMP_B8_WT" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$B8_RUNS_B" \
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="$AUTOPILOT_ENDPOINT_GLM_LOCAL_URL" AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="$AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN" \
  "$MUT_SBXTMP_C_RUN" --no-verify-tip --context-window off --worktree-parent "$SBXTMP_B8_WT" \
  --runner cc-shim --endpoint minimax --model MiniMax-M3 --pin-reason "test fixture" \
  --branch feat/local-sbxtmp-b8-b --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/sbxtmp-b8-b.err")"; EXIT=$?
rm -f "$MUT_SBXTMP_C_RUN"
SBXTMP_B8_B_REL="$(sed -n 's/^tmpdir-rel-to-sbx=//p' "$STUB_CALL_OUT" | head -1)"
if [ -n "$SBXTMP_B8_B_REL" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) # control red as required: the mutant leaks into the main checkout
else
  fail "sbxtmp-b8 (control): mutant case (b) did NOT leak the scratch dir into the main checkout — the containment case would not catch the revert"
fi
$GIT -C "$SBX" worktree remove --force "$SBXTMP_B8_WT" 2>/dev/null || true
rm -rf "$SBXTMP_B8_WT" "$MUT_SBXTMP_C" "$SBXTMP_B8_FR_DIR"

finalize_test
