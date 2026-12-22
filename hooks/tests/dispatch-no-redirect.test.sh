#!/usr/bin/env bash
# suite-timeout-secs: 120
# cc-shim named endpoint no-redirect relay.
# A fake gateway and a fake claude CLI that really sends HTTP requests and follows
# redirects (like the real CLI). Covers 307/302 refusal, a 307 only on the second
# request, normal streaming, relay-start failure, relay teardown on normal/timeout/
# interrupt, key/address non-leakage, and a direct-connection mutation control.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

export AUTOPILOT_TEST_CN_GATE_OFF=1
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_TOKEN_SEAT \
  AUTOPILOT_QUALIFICATION_OVERRIDE AUTOPILOT_DISPATCH_ROLE AUTOPILOT_TASK_CLASS 2>/dev/null || true
for _v in $(compgen -e | grep -E '^AUTOPILOT_ENDPOINT_' || true); do unset "$_v"; done
unset _v

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
REAL_NODE_BIN="$(command -v node)"
FAKE_KEY="$(node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))')"

export HOME="$TEST_TMP/home" TMPDIR="$TEST_TMP/tmp"
mkdir -p "$HOME" "$TMPDIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
export AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1 DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_EMPTY_GRACE_MS=0 AUTOPILOT_STABLE_POLLS=1
export AUTOPILOT_FAST_ROOT=off AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json"
export AUTOPILOT_PACE_FILE="$TEST_TMP/missing-pace.json"

FLEET_STUB="$TEST_TMP/fleet"
cat > "$FLEET_STUB" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "whoami" ]; then
  echo '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
echo '{"status":"open"}'
EOF
chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t
git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'edit the relay test file\n' > "$PROMPT"
WTS="$TEST_TMP/wts"
mkdir -p "$WTS"

GW_DIR="$TEST_TMP/gw"
mkdir -p "$GW_DIR"
FIRST_PORT_FILE="$GW_DIR/first.port"
SECOND_PORT_FILE="$GW_DIR/second.port"
GW_MODE_FILE="$GW_DIR/mode"
GW_HITS="$GW_DIR/hits.log"
: > "$GW_HITS"
cat > "$TEST_TMP/gateway.js" <<'NODE'
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const dir = process.argv[2];
const firstPortFile = path.join(dir, 'first.port');
const secondPortFile = path.join(dir, 'second.port');
const modeFile = path.join(dir, 'mode');
const hitsFile = path.join(dir, 'hits.log');
let firstCount = 0;
let lastMode = '';
function append(obj) { fs.appendFileSync(hitsFile, JSON.stringify(obj) + '\n'); }
function readMode() { try { return fs.readFileSync(modeFile, 'utf8').trim(); } catch { return ''; } }
const second = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    append({ server: 'second', method: req.method, url: req.url, bytes: Buffer.concat(chunks).length });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
second.listen(0, '127.0.0.1', () => fs.writeFileSync(secondPortFile, String(second.address().port)));
const first = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const mode = readMode();
    if (mode !== lastMode) { firstCount = 0; lastMode = mode; }
    firstCount++;
    const kind = mode.split('#')[0];
    append({
      server: 'first', method: req.method, url: req.url, kind, n: firstCount,
      probe: req.headers['x-relay-probe'] || null,
      has_auth: Boolean(req.headers.authorization),
      bytes: Buffer.concat(chunks).length,
    });
    if (kind === '307' || kind === '302') {
      res.writeHead(Number(kind), { Location: `http://127.0.0.1:${second.address().port}${req.url}` });
      res.end();
      return;
    }
    if (kind === 'second307' && firstCount >= 2) {
      res.writeHead(307, { Location: `http://127.0.0.1:${second.address().port}${req.url}` });
      res.end();
      return;
    }
    if (kind === 'normal') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      setTimeout(() => res.write('data: two\n\n'), 350);
      setTimeout(() => { res.write('data: three\n\n'); res.end(); }, 700);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
first.listen(0, '127.0.0.1', () => fs.writeFileSync(firstPortFile, String(first.address().port)));
NODE
node "$TEST_TMP/gateway.js" "$GW_DIR" >/dev/null 2>&1 &
GW_PID=$!
cleanup_gateway() {
  if [ "${BASHPID:-$$}" = "${__TEST_TOP_BASHPID:-}" ]; then
    kill "$GW_PID" 2>/dev/null || true
    wait "$GW_PID" 2>/dev/null || true
  fi
  cleanup_test_tmp
}
__TEST_TOP_BASHPID="$BASHPID"
trap cleanup_gateway EXIT
for _i in $(seq 1 50); do
  [ -s "$FIRST_PORT_FILE" ] && [ -s "$SECOND_PORT_FILE" ] && break
  sleep 0.1
done
[ -s "$FIRST_PORT_FILE" ] && [ -s "$SECOND_PORT_FILE" ] || fail "fixture gateway did not start"
FIRST_PORT="$(cat "$FIRST_PORT_FILE")"
SECOND_PORT="$(cat "$SECOND_PORT_FILE")"
FIRST_URL="http://127.0.0.1:${FIRST_PORT}"
export AUTOPILOT_ENDPOINT_RELAYTEST_URL="$FIRST_URL"
export AUTOPILOT_ENDPOINT_RELAYTEST_TOKEN="$FAKE_KEY"

CLAUDE_BIN_DIR="$TEST_TMP/bin"
mkdir -p "$CLAUDE_BIN_DIR"
CLAUDE_BIN="$CLAUDE_BIN_DIR/claude"
printf '#!%s\n' "$REAL_NODE_BIN" > "$CLAUDE_BIN"
cat >> "$CLAUDE_BIN" <<'NODE'
'use strict';
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const root = path.resolve(__dirname, '..');
const timingFile = path.join(root, 'stream-timing.txt');
const mode = fs.readFileSync(path.join(root, 'claude-mode'), 'utf8').trim();
const base = String(process.env.ANTHROPIC_BASE_URL || '');
const token = String(process.env.ANTHROPIC_AUTH_TOKEN || '');
fs.writeFileSync(path.join(root, 'claude-base.txt'), base);
let timings = [];
function readStdin() {
  return new Promise((resolve) => {
    let b = '';
    process.stdin.on('data', (c) => { b += c; });
    process.stdin.on('end', () => resolve(b));
  });
}
function sendOnce(target, body, headers, method) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(target); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => { timings.push({ t: Date.now(), len: c.length }); chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function following(target, body, headers, method) {
  let url = target;
  for (let i = 0; i < 5; i++) {
    const r = await sendOnce(url, body, headers, method);
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
      url = new URL(r.headers.location, url).toString();
      continue;
    }
    return r;
  }
  throw new Error('redirect loop');
}
(async () => {
  await readStdin();
  if (mode === 'hang') {
    fs.writeFileSync(path.join(root, 'hang-started'), '1');
    setInterval(() => {}, 1000);
    return;
  }
  const body = JSON.stringify({ model: 'mini', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });
  const headers = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
    authorization: `Bearer ${token}`,
    'x-api-key': token,
    'x-relay-probe': 'yes',
  };
  const url = `${base.replace(/\/$/, '')}/v1/messages?relay_probe=1`;
  let ok = false;
  let info = '';
  try {
    if (mode === 'two') {
      const r1 = await following(url, body, headers, 'POST');
      if (r1.status === 200) {
        const r2 = await following(url, body, headers, 'POST');
        ok = r2.status === 200;
        if (!ok) info = `status ${r2.status}`;
      } else {
        info = `status ${r1.status}`;
      }
    } else {
      const r = await following(url, body, headers, 'POST');
      ok = r.status === 200;
      if (!ok) info = `status ${r.status}`;
    }
  } catch (e) {
    info = 'request_error';
  }
  if (mode === 'normal') {
    fs.writeFileSync(timingFile, timings.map((x) => `${x.t} ${x.len}`).join('\n') + '\n');
  }
  if (ok) {
    fs.writeFileSync('relay-edit.txt', 'edited by fake claude\n');
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'ok' }) + '\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: `request failed ${info}` }) + '\n');
  process.exit(1);
})();
NODE
chmod +x "$CLAUDE_BIN"
CLAUDE_MODE_FILE="$TEST_TMP/claude-mode"

FAIL_NODE_BIN="$TEST_TMP/fail-node-bin"
mkdir -p "$FAIL_NODE_BIN"
cat > "$FAIL_NODE_BIN/node" <<EOF
#!/usr/bin/env bash
for a in "\$@"; do
  case "\$a" in
    */no-redirect-relay.js) exit 1 ;;
  esac
done
exec "$REAL_NODE_BIN" "\$@"
EOF
chmod +x "$FAIL_NODE_BIN/node"

RUN_N=0
run_dispatch() { # <script> <branch> [extra flags...]
  local script="$1" branch="$2"; shift 2
  RUN_N=$((RUN_N + 1))
  LAST_OUT_FILE="$TEST_TMP/out-$RUN_N.txt"
  LAST_ERR_FILE="$TEST_TMP/err-$RUN_N.txt"
  LAST_RC=0
  ( cd "$SBX" && env PATH="$CLAUDE_BIN_DIR:$PATH" timeout 30 "$script" \
      --no-verify-tip --context-window off --runner cc-shim --pin-reason "test fixture" \
      --endpoint relaytest --model mini --branch "$branch" --prompt-file "$PROMPT" \
      "$@" ) </dev/null >"$LAST_OUT_FILE" 2>"$LAST_ERR_FILE" || LAST_RC=$?
  LAST_OUT="$(cat "$LAST_OUT_FILE")"
  LAST_ERR="$(cat "$LAST_ERR_FILE")"
  LAST_JSON="$(printf '%s\n' "$LAST_OUT" | grep '^{' | tail -n 1 || true)"
}
json_field() { # <json> <field>
  node -e 'const o=JSON.parse(process.argv[1]);const v=o[process.argv[2]];process.stdout.write(v==null?"":typeof v==="object"?JSON.stringify(v):String(v))' "$1" "$2" 2>/dev/null || true
}
reset_case() { # <claude-mode> <gw-mode>
  printf '%s\n' "$1" > "$CLAUDE_MODE_FILE"
  printf '%s\n' "$2" > "$GW_MODE_FILE"
  : > "$GW_HITS"
}
hits_for() { # <server>
  grep -c "\"server\":\"$1\"" "$GW_HITS" 2>/dev/null || true
}
run_id_of() { json_field "$1" run_id; }
safe_id_of() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '-'; }
state_file_of_run() {
  local run_id safe expected
  run_id="$1"
  [ -n "$run_id" ] || return 1
  safe="$(safe_id_of "$run_id")"
  expected="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-hetero-relay-state-${safe}"
  if [ -f "$expected" ]; then printf '%s' "$expected"; return 0; fi
  find "$AUTOPILOT_DISPATCH_RUNS_DIR" -maxdepth 1 -type f -name "dispatch-hetero-relay-state-*${safe}*" -print -quit 2>/dev/null
}
state_has_pid() {
  local state="$1" p cmd
  [ -n "$state" ] || return 1
  for p in /proc/[0-9]*; do
    [ -r "$p/cmdline" ] || continue
    cmd="$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null || true)"
    case "$cmd" in
      *no-redirect-relay.js*"--state $state"*|*no-redirect-relay.js*"--state $state "*) printf '%s' "${p##*/}"; return 0 ;;
    esac
  done
  return 1
}
assert_relay_gone_for_state() { # <state-file> <label>
  local state="$1" label="$2" pid
  pid="$(state_has_pid "$state" || true)"
  [ -z "$pid" ] || fail "$label: relay process $pid is still alive for $state"
}
assert_no_key_leak() { # <json> <label>
  local json="$1" label="$2" run_id log manifest state
  run_id="$(run_id_of "$json")"
  log="$(json_field "$json" agent_log)"
  manifest="$AUTOPILOT_DISPATCH_RUNS_DIR/${run_id}.manifest.json"
  state="$(state_file_of_run "$run_id" || true)"
  for f in "$LAST_OUT_FILE" "$LAST_ERR_FILE" "$log" "$manifest" "$state"; do
    [ -n "$f" ] && [ -f "$f" ] || continue
    if grep -qF -- "$FAKE_KEY" "$f" 2>/dev/null; then
      fail "$label: fake key leaked into $f"
    fi
  done
}

# --- 307: second address gets 0 requests; explicit failure with gateway_redirect_refused.
reset_case follow '307#1'
run_dispatch "$SCRIPT" feat/relay-307
assert_neq "0" "$LAST_RC" "307 dispatch fails"
JSON_307="$LAST_JSON"
assert_contains "$JSON_307" '"status": "failure"' "307 result status is failure"
assert_not_contains "$JSON_307" '"status": "committed"' "307 never reports committed"
assert_contains "$JSON_307" 'gateway_redirect_refused' "307 error names gateway_redirect_refused"
assert_contains "$JSON_307" '307' "307 error names the status code"
assert_eq "1" "$(hits_for first)" "307 first address got the request"
assert_eq "0" "$(hits_for second)" "307 second address got no request"
RUN307="$(run_id_of "$JSON_307")"
STATE307="$(state_file_of_run "$RUN307")"
[ -n "$STATE307" ] && [ -f "$STATE307" ] || fail "307 relay state file missing"
assert_contains "$(cat "$STATE307")" 'redirect_refused 307' "307 state file records redirect_refused 307"
assert_relay_gone_for_state "$STATE307" "307 normal end"
assert_no_key_leak "$JSON_307" "307"
MANIFEST307="$AUTOPILOT_DISPATCH_RUNS_DIR/${RUN307}.manifest.json"
if [ -f "$MANIFEST307" ]; then
  assert_eq "relaytest" "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).endpoint||""))' "$MANIFEST307")" "307 manifest keeps endpoint name"
fi
RELAY_BASE_307="$(cat "$TEST_TMP/claude-base.txt")"
assert_neq "$FIRST_URL" "$RELAY_BASE_307" "307 worker got the relay address, not the upstream address"
assert_contains "$RELAY_BASE_307" 'http://127.0.0.1:' "307 relay address is loopback"
assert_not_contains "$(cat "$LAST_OUT_FILE")" "$RELAY_BASE_307" "relay address absent from result"
if [ -f "$MANIFEST307" ]; then assert_not_contains "$(cat "$MANIFEST307")" "$RELAY_BASE_307" "relay address absent from manifest"; fi

# --- 302: same refusal.
reset_case follow '302#1'
run_dispatch "$SCRIPT" feat/relay-302
assert_neq "0" "$LAST_RC" "302 dispatch fails"
JSON_302="$LAST_JSON"
assert_contains "$JSON_302" '"status": "failure"' "302 result status is failure"
assert_contains "$JSON_302" 'gateway_redirect_refused' "302 error names gateway_redirect_refused"
assert_contains "$JSON_302" '302' "302 error names the status code"
assert_eq "0" "$(hits_for second)" "302 second address got no request"
RUN302="$(run_id_of "$JSON_302")"
STATE302="$(state_file_of_run "$RUN302")"
assert_contains "$(cat "$STATE302" 2>/dev/null)" 'redirect_refused 302' "302 state file records redirect_refused 302"
assert_relay_gone_for_state "$STATE302" "302 normal end"
assert_no_key_leak "$JSON_302" "302"

# --- second request only redirects: first normal, second 307 -> second address still 0.
reset_case two 'second307#1'
run_dispatch "$SCRIPT" feat/relay-second307
assert_neq "0" "$LAST_RC" "second307 dispatch fails"
JSON_S2="$LAST_JSON"
assert_contains "$JSON_S2" '"status": "failure"' "second307 result status is failure"
assert_contains "$JSON_S2" 'gateway_redirect_refused' "second307 error names gateway_redirect_refused"
assert_contains "$JSON_S2" '307' "second307 error names the status code"
assert_eq "2" "$(hits_for first)" "second307 first address got both requests"
assert_eq "0" "$(hits_for second)" "second307 second address got no request"
RUNS2="$(run_id_of "$JSON_S2")"
STATES2="$(state_file_of_run "$RUNS2")"
assert_contains "$(cat "$STATES2" 2>/dev/null)" 'redirect_refused 307' "second307 state file records redirect_refused 307"
assert_relay_gone_for_state "$STATES2" "second307 normal end"
assert_no_key_leak "$JSON_S2" "second307"

# --- normal gateway: dispatch completes; response arrives in segments, not one final chunk.
reset_case normal 'normal#1'
run_dispatch "$SCRIPT" feat/relay-normal
assert_eq "0" "$LAST_RC" "normal dispatch exits 0"
JSON_OK="$LAST_JSON"
assert_contains "$JSON_OK" '"status": "committed"' "normal dispatch commits"
assert_eq "1" "$(hits_for first)" "normal first address got one request"
assert_eq "0" "$(hits_for second)" "normal second address got no request"
node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n+/).filter(Boolean).map((l)=>Number(l.split(" ")[0]));if(rows.length<2)process.exit(1);if(rows[rows.length-1]-rows[0]<250)process.exit(2);' "$TEST_TMP/stream-timing.txt" \
  || fail "normal response was not streamed in separate segments"
node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n+/).filter(Boolean).map((l)=>JSON.parse(l));const first=rows.find((r)=>r.server==="first");if(!first)process.exit(1);if(first.method!=="POST")process.exit(2);if(first.url!=="/v1/messages?relay_probe=1")process.exit(3);if(first.probe!=="yes")process.exit(4);if(!first.has_auth)process.exit(5);if(!(first.bytes>0))process.exit(6);' "$GW_HITS" \
  || fail "relay did not forward method/path/query/headers/body as-is"
RUNOK="$(run_id_of "$JSON_OK")"
STATEOK="$(state_file_of_run "$RUNOK")"
assert_relay_gone_for_state "$STATEOK" "normal end"
assert_no_key_leak "$JSON_OK" "normal"
MANIFESTOK="$AUTOPILOT_DISPATCH_RUNS_DIR/${RUNOK}.manifest.json"
if [ -f "$MANIFESTOK" ]; then
  assert_eq "relaytest" "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).endpoint||""))' "$MANIFESTOK")" "normal manifest keeps endpoint name"
fi
RELAY_OK="$(cat "$TEST_TMP/claude-base.txt")"
assert_neq "$FIRST_URL" "$RELAY_OK" "normal worker got the relay address"
assert_not_contains "$(cat "$LAST_OUT_FILE")" "$RELAY_OK" "normal relay address absent from result"
if [ -f "$MANIFESTOK" ]; then assert_not_contains "$(cat "$MANIFESTOK")" "$RELAY_OK" "normal relay address absent from manifest"; fi

# --- relay cannot start: precondition_failed, gateway receives 0 requests.
reset_case follow '307#failstart'
PATH="$FAIL_NODE_BIN:$PATH" run_dispatch "$SCRIPT" feat/relay-failstart
assert_eq "2" "$LAST_RC" "relay start failure exits 2"
assert_contains "$LAST_JSON" '"status": "precondition_failed"' "relay start failure is precondition_failed"
assert_contains "$LAST_JSON" 'no-redirect relay failed to start' "relay start failure names the relay"
assert_eq "0" "$(hits_for first)" "relay start failure sent no request to first address"
assert_eq "0" "$(hits_for second)" "relay start failure sent no request to second address"

# --- timeout end: relay is stopped.
reset_case hang 'normal#timeout'
rm -f "$TEST_TMP/hang-started"
run_dispatch "$SCRIPT" feat/relay-timeout --timeout 2s
assert_neq "0" "$LAST_RC" "timeout dispatch fails"
JSON_TO="$LAST_JSON"
assert_not_contains "$JSON_TO" '"status": "committed"' "timeout never reports committed"
RUNTO="$(run_id_of "$JSON_TO")"
STATETO="$(state_file_of_run "$RUNTO")"
assert_relay_gone_for_state "$STATETO" "timeout end"

# --- interrupt end: SIGTERM to the dispatcher stops the relay it owns.
reset_case hang 'normal#interrupt'
rm -f "$TEST_TMP/hang-started"
INT_OUT="$TEST_TMP/int-out.txt"
INT_ERR="$TEST_TMP/int-err.txt"
( cd "$SBX" && exec env PATH="$CLAUDE_BIN_DIR:$PATH" "$SCRIPT" \
    --no-verify-tip --context-window off --runner cc-shim --pin-reason "test fixture" \
    --endpoint relaytest --model mini --branch feat/relay-interrupt --prompt-file "$PROMPT" ) \
    </dev/null >"$INT_OUT" 2>"$INT_ERR" &
DISP_PID=$!
RELAY_CHILD=""
for _i in $(seq 1 120); do
  if [ -s "$TEST_TMP/hang-started" ]; then
    for _p in $(ps -o pid= --ppid "$DISP_PID" 2>/dev/null | tr -d ' '); do
      _cmd="$(tr '\0' ' ' < "/proc/$_p/cmdline" 2>/dev/null || true)"
      case "$_cmd" in *no-redirect-relay.js*) RELAY_CHILD="$_p"; break ;; esac
    done
  fi
  [ -n "$RELAY_CHILD" ] && break
  sleep 0.1
done
[ -n "$RELAY_CHILD" ] || { kill -TERM "$DISP_PID" 2>/dev/null || true; wait "$DISP_PID" 2>/dev/null || true; fail "interrupt case: relay child never appeared"; }
kill -TERM "$DISP_PID" 2>/dev/null || true
wait "$DISP_PID" 2>/dev/null || true
for _i in $(seq 1 50); do
  [ ! -e "/proc/$RELAY_CHILD" ] && break
  sleep 0.1
done
[ ! -e "/proc/$RELAY_CHILD" ] || fail "interrupt end: relay process $RELAY_CHILD is still alive"

# --- reverse control: a mutant that lets the worker connect directly makes the
# second address receive the redirected request (so the 0-hit assertions above go red).
MUT_TREE="$TEST_TMP/mut-tree"
make_pre_tree "$MUT_TREE"
rm -f "$MUT_TREE/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_TREE/scripts/dispatch-hetero.sh" \
  's/^        _ccshim_worker_base_url="\$_NO_REDIRECT_RELAY_URL"$/        _ccshim_worker_base_url="$ANTHROPIC_BASE_URL"/'
grep -q '_ccshim_worker_base_url="\$ANTHROPIC_BASE_URL"' "$MUT_TREE/scripts/dispatch-hetero.sh" \
  || fail "reverse control: direct-connection mutation was not applied"
reset_case follow '307#mutant'
run_dispatch "$MUT_TREE/scripts/dispatch-hetero.sh" feat/relay-mutant
JSON_MUT="$LAST_JSON"
assert_eq "1" "$(hits_for second)" "reverse control: direct mutant reaches the second address"
assert_contains "$JSON_MUT" '"status": "committed"' "reverse control: direct mutant commits (main 307 case would go red)"
assert_not_contains "$JSON_MUT" 'gateway_redirect_refused' "reverse control: direct mutant has no refusal"

finalize_test
