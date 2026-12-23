#!/usr/bin/env bash
# suite-timeout-secs: 120
# cc-shim named endpoint no-redirect relay.
# Cases run in parallel (at most 6 at a time), each with its own fake gateway,
# fake repo and temp dir. Relay-only behavior (redirect refusal, streaming,
# key non-persistence, parent death) is tested directly against the relay
# program; only the behaviors that must go through the dispatcher run
# dispatch-hetero.sh (307, 302, second-request redirect, normal, start failure,
# timeout, interrupt, reverse control, ignored stop signal).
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
RELAY_JS="$REPO_ROOT/scripts/lib/no-redirect-relay.js"
REAL_NODE_BIN="$(command -v node)"
FAKE_KEY="$(timeout 10 node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))')"

export AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1 DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_EMPTY_GRACE_MS=0 AUTOPILOT_STABLE_POLLS=1
export AUTOPILOT_FAST_ROOT=off AUTOPILOT_NONCLAUDE_HOME_DENY=0

now_us() {
  local t="${EPOCHREALTIME/./}"
  printf '%s' "$t"
}

write_fleet_stub() {
  cat > "$1" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "whoami" ]; then
  echo '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
echo '{"status":"open"}'
EOF
  chmod +x "$1"
}

write_gateway_js() {
  cat > "$1" <<'NODE'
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
}

write_claude_bin() { # <dest> <real-node>
  local dest="$1" real_node="$2"
  printf '#!%s\n' "$real_node" > "$dest"
  cat >> "$dest" <<'NODE'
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
  chmod +x "$dest"
}

write_direct_client() {
  cat > "$1" <<'NODE'
'use strict';
const fs = require('fs');
const http = require('http');
const https = require('https');
const target = process.argv[2];
const timingFile = process.argv[3] || '';
const body = JSON.stringify({ model: 'mini', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });
const token = String(process.env.DIRECT_KEY || '');
const headers = {
  'content-type': 'application/json',
  'content-length': String(Buffer.byteLength(body)),
  authorization: `Bearer ${token}`,
  'x-api-key': token,
  'x-relay-probe': 'yes',
};
let timings = [];
function sendOnce(url, method, reqHeaders, reqBody) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => { timings.push({ t: Date.now(), len: c.length }); chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(reqBody);
  });
}
async function following(url, method, reqHeaders, reqBody) {
  let cur = url;
  for (let i = 0; i < 5; i++) {
    const r = await sendOnce(cur, method, reqHeaders, reqBody);
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
      cur = new URL(r.headers.location, cur).toString();
      continue;
    }
    return r;
  }
  throw new Error('redirect loop');
}
(async () => {
  let result;
  try {
    result = await following(target, 'POST', headers, body);
  } catch (e) {
    result = { status: 0, headers: {}, body: Buffer.from(String(e)) };
  }
  if (timingFile) fs.writeFileSync(timingFile, timings.map((x) => `${x.t} ${x.len}`).join('\n') + '\n');
  process.stdout.write(JSON.stringify({
    status: result.status,
    location: result.headers.location || null,
    body: result.body.toString('utf8'),
  }) + '\n');
})();
NODE
}

json_field() { # <json> <field>
  timeout 10 node -e 'const o=JSON.parse(process.argv[1]);const v=o[process.argv[2]];process.stdout.write(v==null?"":typeof v==="object"?JSON.stringify(v):String(v))' "$1" "$2" 2>/dev/null || true
}

safe_id_of() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '-'; }

state_file_of_run() {
  local run_id="$1" safe expected
  [ -n "$run_id" ] || return 1
  safe="$(safe_id_of "$run_id")"
  expected="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-hetero-relay-state-${safe}"
  if [ -f "$expected" ]; then printf '%s' "$expected"; return 0; fi
  timeout 10 find "$AUTOPILOT_DISPATCH_RUNS_DIR" -maxdepth 1 -type f -name "dispatch-hetero-relay-state-*${safe}*" -print -quit 2>/dev/null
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

# ---- per-case fixture helpers ----

setup_dispatch_case() { # <dir> <claude-mode> <gw-mode>
  local dir="$1" claude_mode="$2" gw_mode="$3"
  mkdir -p "$dir/home" "$dir/tmp" "$dir/runs" "$dir/session-mode" "$dir/cap" \
    "$dir/wts" "$dir/gw" "$dir/claude-bin"
  export HOME="$dir/home" TMPDIR="$dir/tmp"
  export AUTOPILOT_DISPATCH_RUNS_DIR="$dir/runs"
  export AUTOPILOT_SESSION_MODE_DIR="$dir/session-mode"
  export ENGINE_CAPABILITY_DIR="$dir/cap"
  export AUTOPILOT_ENDPOINTS_ENV="$dir/no-endpoints.env"
  export AUTOPILOT_QUALIFIED_FILE="$dir/missing-qualified.json"
  export AUTOPILOT_PACE_FILE="$dir/missing-pace.json"
  export AUTOPILOT_TICKET_LOCK_DIR="$dir/ticket-locks"
  mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
  chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
  export FLEET_BIN="$dir/fleet" AUTOPILOT_FLEET_BIN="$dir/fleet" AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59
  write_fleet_stub "$dir/fleet"

  SBX="$dir/repo"
  mkdir -p "$SBX"
  timeout 10 git -C "$SBX" init -q -b develop
  timeout 10 git -C "$SBX" config user.email t@t
  timeout 10 git -C "$SBX" config user.name t
  timeout 10 git -C "$SBX" commit -q --allow-empty -m base
  PROMPT="$dir/prompt.txt"
  printf 'edit the relay test file\n' > "$PROMPT"
  WTS="$dir/wts"

  GW_DIR="$dir/gw"
  FIRST_PORT_FILE="$GW_DIR/first.port"
  SECOND_PORT_FILE="$GW_DIR/second.port"
  GW_MODE_FILE="$GW_DIR/mode"
  GW_HITS="$GW_DIR/hits.log"
  printf '%s\n' "$gw_mode" > "$GW_MODE_FILE"
  : > "$GW_HITS"
  write_gateway_js "$dir/gateway.js"
  timeout 110 node "$dir/gateway.js" "$GW_DIR" >/dev/null 2>&1 &
  GW_PID=$!
  for _i in $(seq 1 100); do
    [ -s "$FIRST_PORT_FILE" ] && [ -s "$SECOND_PORT_FILE" ] && break
    sleep 0.05
  done
  [ -s "$FIRST_PORT_FILE" ] && [ -s "$SECOND_PORT_FILE" ] || fail "fixture gateway did not start"
  FIRST_PORT="$(cat "$FIRST_PORT_FILE")"
  SECOND_PORT="$(cat "$SECOND_PORT_FILE")"
  FIRST_URL="http://127.0.0.1:${FIRST_PORT}"
  export AUTOPILOT_ENDPOINT_RELAYTEST_URL="$FIRST_URL"
  export AUTOPILOT_ENDPOINT_RELAYTEST_TOKEN="$FAKE_KEY"

  CLAUDE_BIN_DIR="$dir/claude-bin"
  CLAUDE_BIN="$CLAUDE_BIN_DIR/claude"
  write_claude_bin "$CLAUDE_BIN" "$REAL_NODE_BIN"
  CLAUDE_MODE_FILE="$dir/claude-mode"
  printf '%s\n' "$claude_mode" > "$CLAUDE_MODE_FILE"
}

reset_case() { # <claude-mode> <gw-mode>
  printf '%s\n' "$1" > "$CLAUDE_MODE_FILE"
  printf '%s\n' "$2" > "$GW_MODE_FILE"
  : > "$GW_HITS"
}

hits_for() { # <server>
  grep -c "\"server\":\"$1\"" "$GW_HITS" 2>/dev/null || true
}

RUN_N=0
run_dispatch() { # <script> <branch> [extra flags...]
  local script="$1" branch="$2"; shift 2
  RUN_N=$((RUN_N + 1))
  LAST_OUT_FILE="$CASE_DIR/out-$RUN_N.txt"
  LAST_ERR_FILE="$CASE_DIR/err-$RUN_N.txt"
  LAST_RC=0
  ( cd "$SBX" && timeout "${DISPATCH_TIMEOUT_SECS:-30}" env PATH="$CLAUDE_BIN_DIR:$PATH" "$script" \
      --no-verify-tip --context-window off --runner cc-shim --pin-reason "test fixture" \
      --endpoint relaytest --model mini --branch "$branch" --prompt-file "$PROMPT" \
      "$@" ) </dev/null >"$LAST_OUT_FILE" 2>"$LAST_ERR_FILE" || LAST_RC=$?
  LAST_OUT="$(cat "$LAST_OUT_FILE")"
  LAST_ERR="$(cat "$LAST_ERR_FILE")"
  LAST_JSON="$(printf '%s\n' "$LAST_OUT" | grep '^{' | tail -n 1 || true)"
}

run_id_of() { json_field "$1" run_id; }

assert_no_key_leak() { # <json> <label>
  local json="$1" label="$2" run_id log manifest state f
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

# ---- direct relay fixture helpers ----

setup_direct_case() { # <dir> <gw-mode>
  local dir="$1" gw_mode="$2"
  mkdir -p "$dir/tmp" "$dir/gw" "$dir/repo"
  timeout 10 git -C "$dir/repo" init -q -b develop
  export TMPDIR="$dir/tmp"
  GW_DIR="$dir/gw"
  FIRST_PORT_FILE="$GW_DIR/first.port"
  SECOND_PORT_FILE="$GW_DIR/second.port"
  GW_MODE_FILE="$GW_DIR/mode"
  GW_HITS="$GW_DIR/hits.log"
  printf '%s\n' "$gw_mode" > "$GW_MODE_FILE"
  : > "$GW_HITS"
  write_gateway_js "$dir/gateway.js"
  write_direct_client "$dir/direct-client.js"
  timeout 110 node "$dir/gateway.js" "$GW_DIR" >/dev/null 2>&1 &
  GW_PID=$!
  for _i in $(seq 1 100); do
    [ -s "$FIRST_PORT_FILE" ] && [ -s "$SECOND_PORT_FILE" ] && break
    sleep 0.05
  done
  [ -s "$FIRST_PORT_FILE" ] && [ -s "$SECOND_PORT_FILE" ] || fail "direct fixture gateway did not start"
  FIRST_PORT="$(cat "$FIRST_PORT_FILE")"
  SECOND_PORT="$(cat "$SECOND_PORT_FILE")"
  FIRST_URL="http://127.0.0.1:${FIRST_PORT}"
  STATE_FILE="$dir/relay-state"
  READY_FILE="$dir/relay-ready"
  RELAY_PID=""
}

start_direct_relay() {
  : > "$STATE_FILE"
  : > "$READY_FILE"
  timeout 110 env AUTOPILOT_NO_REDIRECT_UPSTREAM_URL="$FIRST_URL" node "$RELAY_JS" --state "$STATE_FILE" > "$READY_FILE" 2>"$CASE_DIR/relay-err.log" &
  RELAY_PID=$!
  local i url=""
  for i in $(seq 1 100); do
    if [ -s "$READY_FILE" ]; then
      IFS= read -r url < "$READY_FILE" || url=""
      break
    fi
    sleep 0.05
  done
  [[ "$url" =~ ^http://127\.0\.0\.1:[0-9]+$ ]] || fail "direct relay failed to start"
  RELAY_URL="$url"
}

stop_direct_relay() {
  [ -n "${RELAY_PID:-}" ] || return 0
  kill "$RELAY_PID" 2>/dev/null || true
  wait "$RELAY_PID" 2>/dev/null || true
  RELAY_PID=""
}

run_direct_client() { # <dir> <out-file> [timing-file]
  local dir="$1" out="$2" timing="${3:-}" rc=0
  timeout 15 env DIRECT_KEY="$FAKE_KEY" node "$dir/direct-client.js" "${RELAY_URL}/v1/messages?relay_probe=1" "$timing" >"$out" 2>"$dir/client-err.txt" || rc=$?
  CLIENT_RC=$rc
  CLIENT_OUT="$(cat "$out")"
}

# ---- relay-direct cases ----

case_relay_redirect_307() {
  local dir="$1"
  setup_direct_case "$dir" '307#1'
  start_direct_relay
  run_direct_client "$dir" "$dir/client-out.json"
  assert_eq "0" "$CLIENT_RC" "direct 307 client exits 0"
  assert_eq "502" "$(json_field "$CLIENT_OUT" status)" "direct 307 relay returns 502"
  assert_contains "$CLIENT_OUT" 'gateway_redirect_refused' "direct 307 error names gateway_redirect_refused"
  assert_contains "$CLIENT_OUT" '307' "direct 307 error names the status code"
  assert_not_contains "$CLIENT_OUT" '"location":"http' "direct 307 relay forwards no Location header"
  assert_eq "1" "$(hits_for first)" "direct 307 first address got the request"
  assert_eq "0" "$(hits_for second)" "direct 307 second address got no request"
  assert_file_exists "$STATE_FILE" "direct 307 state file exists"
  assert_contains "$(cat "$STATE_FILE")" 'redirect_refused 307' "direct 307 state file records redirect_refused 307"
  run_direct_client "$dir" "$dir/client-out-2.json"
  assert_eq "502" "$(json_field "$CLIENT_OUT" status)" "direct 307 later request also returns 502"
  assert_eq "1" "$(hits_for first)" "direct 307 later request does not reach upstream again"
  if timeout 10 grep -rqF -- "$FAKE_KEY" "$dir" 2>/dev/null; then
    fail "direct 307: fake key leaked into case files"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  stop_direct_relay
  assert_relay_gone_for_state "$STATE_FILE" "direct 307 end"
}

case_relay_redirect_302() {
  local dir="$1"
  setup_direct_case "$dir" '302#1'
  start_direct_relay
  run_direct_client "$dir" "$dir/client-out.json"
  assert_eq "0" "$CLIENT_RC" "direct 302 client exits 0"
  assert_eq "502" "$(json_field "$CLIENT_OUT" status)" "direct 302 relay returns 502"
  assert_contains "$CLIENT_OUT" 'gateway_redirect_refused' "direct 302 error names gateway_redirect_refused"
  assert_contains "$CLIENT_OUT" '302' "direct 302 error names the status code"
  assert_eq "1" "$(hits_for first)" "direct 302 first address got the request"
  assert_eq "0" "$(hits_for second)" "direct 302 second address got no request"
  assert_contains "$(cat "$STATE_FILE" 2>/dev/null)" 'redirect_refused 302' "direct 302 state file records redirect_refused 302"
  if timeout 10 grep -rqF -- "$FAKE_KEY" "$dir" 2>/dev/null; then
    fail "direct 302: fake key leaked into case files"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  stop_direct_relay
  assert_relay_gone_for_state "$STATE_FILE" "direct 302 end"
}

case_relay_stream() {
  local dir="$1"
  setup_direct_case "$dir" 'normal#1'
  start_direct_relay
  run_direct_client "$dir" "$dir/client-out.json" "$dir/stream-timing.txt"
  assert_eq "0" "$CLIENT_RC" "direct stream client exits 0"
  assert_eq "200" "$(json_field "$CLIENT_OUT" status)" "direct stream relay returns 200"
  assert_contains "$CLIENT_OUT" 'data: one' "direct stream response contains first chunk"
  assert_eq "1" "$(hits_for first)" "direct stream first address got one request"
  assert_eq "0" "$(hits_for second)" "direct stream second address got no request"
  timeout 10 node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n+/).filter(Boolean).map((l)=>Number(l.split(" ")[0]));if(rows.length<2)process.exit(1);if(rows[rows.length-1]-rows[0]<250)process.exit(2);' "$dir/stream-timing.txt" \
    || fail "direct stream response was not streamed in separate segments"
  timeout 10 node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n+/).filter(Boolean).map((l)=>JSON.parse(l));const first=rows.find((r)=>r.server==="first");if(!first)process.exit(1);if(first.method!=="POST")process.exit(2);if(first.url!=="/v1/messages?relay_probe=1")process.exit(3);if(first.probe!=="yes")process.exit(4);if(!first.has_auth)process.exit(5);if(!(first.bytes>0))process.exit(6);' "$GW_HITS" \
    || fail "direct stream did not forward method/path/query/headers/body as-is"
  stop_direct_relay
  assert_relay_gone_for_state "$STATE_FILE" "direct stream end"
}

case_relay_key_not_persisted() {
  local dir="$1"
  setup_direct_case "$dir" 'normal#1'
  start_direct_relay
  run_direct_client "$dir" "$dir/client-out.json"
  assert_eq "200" "$(json_field "$CLIENT_OUT" status)" "direct key client got 200"
  assert_eq "1" "$(hits_for first)" "direct key first address got the request"
  timeout 10 node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n+/).filter(Boolean).map((l)=>JSON.parse(l));const first=rows.find((r)=>r.server==="first");if(!first||!first.has_auth)process.exit(1);' "$GW_HITS" \
    || fail "direct key was not forwarded to the upstream"
  if timeout 10 grep -rqF -- "$FAKE_KEY" "$dir" 2>/dev/null; then
    fail "direct key: fake key landed on disk under $dir"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  stop_direct_relay
  assert_relay_gone_for_state "$STATE_FILE" "direct key end"
}

case_relay_parent_zombie() {
  local dir="$1"
  setup_direct_case "$dir" 'normal#1'
  local driver="$dir/parent-death-driver.py"
  cat > "$driver" <<'PY'
import json
import os
import signal
import subprocess
import sys
import time

case_dir, relay_js, upstream = sys.argv[1:4]

def pid_alive(pid):
    return os.path.exists(f"/proc/{pid}/stat")

def proc_state(pid):
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8") as fh:
            return fh.read().rsplit(")", 1)[1].split()[0]
    except Exception:
        return ""

def relay_running(pid):
    st = proc_state(pid)
    return st not in ("", "Z", "X", "x")

def run_scenario(label, sig):
    state = os.path.join(case_dir, f"state-{label}")
    ready = os.path.join(case_dir, f"ready-{label}")
    pidfile = os.path.join(case_dir, f"relay-{label}.pid")
    parent_code = (
        'node "$1" --state "$2" > "$3" 2>/dev/null & '
        'echo $! > "$4"; wait'
    )
    env = os.environ.copy()
    env["AUTOPILOT_NO_REDIRECT_UPSTREAM_URL"] = upstream
    p = subprocess.Popen(
        ["bash", "-c", parent_code, "_", relay_js, state, ready, pidfile],
        env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    relay_pid = None
    deadline = time.time() + 5.0
    while time.time() < deadline:
        try:
            if os.path.exists(ready) and os.path.getsize(ready) > 0:
                txt = open(pidfile, "r", encoding="utf-8").read().strip()
                if txt.isdigit():
                    relay_pid = int(txt)
                    break
        except Exception:
            pass
        if not pid_alive(p.pid):
            break
        time.sleep(0.05)
    result = {
        "label": label, "parent_pid": p.pid, "relay_pid": relay_pid,
        "started": relay_pid is not None, "zombie_seen": False, "gone": False,
    }
    if relay_pid is not None:
        p.send_signal(sig)
        if label == "zombie":
            deadline = time.time() + 5.0
            while time.time() < deadline and pid_alive(p.pid):
                if proc_state(p.pid) == "Z":
                    result["zombie_seen"] = True
                    break
                time.sleep(0.02)
        deadline = time.time() + 5.0
        while time.time() < deadline:
            if not relay_running(relay_pid):
                result["gone"] = True
                break
            time.sleep(0.05)
        result["relay_alive_after_5s"] = relay_running(relay_pid)
        if result["relay_alive_after_5s"]:
            try:
                os.kill(relay_pid, signal.SIGKILL)
            except Exception:
                pass
    if pid_alive(p.pid):
        try:
            os.kill(p.pid, signal.SIGKILL)
        except Exception:
            pass
    try:
        p.wait(timeout=5)
    except Exception:
        pass
    return result

out = {}
out["term"] = run_scenario("term", signal.SIGTERM)
out["zombie"] = run_scenario("zombie", signal.SIGKILL)
with open(os.path.join(case_dir, "parent-death.json"), "w", encoding="utf-8") as fh:
    json.dump(out, fh)
PY
  local drv_rc=0
  timeout 25 python3 "$driver" "$dir" "$RELAY_JS" "$FIRST_URL" || drv_rc=$?
  assert_eq "0" "$drv_rc" "parent-death driver exits 0"
  local json=""
  [ -f "$dir/parent-death.json" ] && json="$(cat "$dir/parent-death.json")"
  assert_contains "$json" '"label": "term"' "parent-death term scenario ran"
  local term_started term_gone zombie_started zombie_gone zombie_seen
  term_started="$(json_field "$(timeout 10 node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).term))' "$json" 2>/dev/null || echo '{}')" started)"
  term_gone="$(json_field "$(timeout 10 node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).term))' "$json" 2>/dev/null || echo '{}')" gone)"
  zombie_started="$(json_field "$(timeout 10 node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).zombie))' "$json" 2>/dev/null || echo '{}')" started)"
  zombie_seen="$(json_field "$(timeout 10 node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).zombie))' "$json" 2>/dev/null || echo '{}')" zombie_seen)"
  zombie_gone="$(json_field "$(timeout 10 node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).zombie))' "$json" 2>/dev/null || echo '{}')" gone)"
  assert_eq "true" "$term_started" "parent-death relay started under temp parent"
  assert_eq "true" "$term_gone" "parent-death relay ended within 5s after parent TERM"
  assert_eq "true" "$zombie_started" "parent-death relay started under zombie-candidate parent"
  assert_eq "true" "$zombie_seen" "parent-death parent was an unreaped zombie"
  assert_eq "true" "$zombie_gone" "parent-death relay ended within 5s with unreaped zombie parent"
}

# ---- dispatcher cases ----

case_dispatch_307() {
  local dir="$1"
  setup_dispatch_case "$dir" follow '307#1'
  run_dispatch "$SCRIPT" feat/relay-307
  assert_neq "0" "$LAST_RC" "307 dispatch fails"
  local json="$LAST_JSON"
  assert_contains "$json" '"status": "failure"' "307 result status is failure"
  assert_not_contains "$json" '"status": "committed"' "307 never reports committed"
  assert_contains "$json" 'gateway_redirect_refused' "307 error names gateway_redirect_refused"
  assert_contains "$json" '307' "307 error names the status code"
  assert_eq "1" "$(hits_for first)" "307 first address got the request"
  assert_eq "0" "$(hits_for second)" "307 second address got no request"
  local run_id state manifest relay_base
  run_id="$(run_id_of "$json")"
  state="$(state_file_of_run "$run_id")"
  [ -n "$state" ] && [ -f "$state" ] || fail "307 relay state file missing"
  assert_contains "$(cat "$state" 2>/dev/null)" 'redirect_refused 307' "307 state file records redirect_refused 307"
  assert_relay_gone_for_state "$state" "307 normal end"
  assert_no_key_leak "$json" "307"
  manifest="$AUTOPILOT_DISPATCH_RUNS_DIR/${run_id}.manifest.json"
  if [ -f "$manifest" ]; then
    assert_eq "relaytest" "$(timeout 10 node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).endpoint||""))' "$manifest")" "307 manifest keeps endpoint name"
  fi
  relay_base="$(cat "$CASE_DIR/claude-base.txt")"
  assert_neq "$FIRST_URL" "$relay_base" "307 worker got the relay address, not the upstream address"
  assert_contains "$relay_base" 'http://127.0.0.1:' "307 relay address is loopback"
  assert_not_contains "$LAST_OUT" "$relay_base" "relay address absent from result"
  if [ -f "$manifest" ]; then assert_not_contains "$(cat "$manifest")" "$relay_base" "relay address absent from manifest"; fi
}

case_dispatch_302() {
  local dir="$1"
  setup_dispatch_case "$dir" follow '302#1'
  run_dispatch "$SCRIPT" feat/relay-302
  assert_neq "0" "$LAST_RC" "302 dispatch fails"
  local json="$LAST_JSON"
  assert_contains "$json" '"status": "failure"' "302 result status is failure"
  assert_contains "$json" 'gateway_redirect_refused' "302 error names gateway_redirect_refused"
  assert_contains "$json" '302' "302 error names the status code"
  assert_eq "0" "$(hits_for second)" "302 second address got no request"
  local run_id state
  run_id="$(run_id_of "$json")"
  state="$(state_file_of_run "$run_id")"
  assert_contains "$(cat "$state" 2>/dev/null)" 'redirect_refused 302' "302 state file records redirect_refused 302"
  assert_relay_gone_for_state "$state" "302 normal end"
  assert_no_key_leak "$json" "302"
}

case_dispatch_second307() {
  local dir="$1"
  setup_dispatch_case "$dir" two 'second307#1'
  run_dispatch "$SCRIPT" feat/relay-second307
  assert_neq "0" "$LAST_RC" "second307 dispatch fails"
  local json="$LAST_JSON"
  assert_contains "$json" '"status": "failure"' "second307 result status is failure"
  assert_contains "$json" 'gateway_redirect_refused' "second307 error names gateway_redirect_refused"
  assert_contains "$json" '307' "second307 error names the status code"
  assert_eq "2" "$(hits_for first)" "second307 first address got both requests"
  assert_eq "0" "$(hits_for second)" "second307 second address got no request"
  local run_id state
  run_id="$(run_id_of "$json")"
  state="$(state_file_of_run "$run_id")"
  assert_contains "$(cat "$state" 2>/dev/null)" 'redirect_refused 307' "second307 state file records redirect_refused 307"
  assert_relay_gone_for_state "$state" "second307 normal end"
  assert_no_key_leak "$json" "second307"
}

case_dispatch_normal() {
  local dir="$1"
  setup_dispatch_case "$dir" normal 'normal#1'
  run_dispatch "$SCRIPT" feat/relay-normal
  assert_eq "0" "$LAST_RC" "normal dispatch exits 0"
  local json="$LAST_JSON"
  assert_contains "$json" '"status": "committed"' "normal dispatch commits"
  assert_eq "1" "$(hits_for first)" "normal first address got one request"
  assert_eq "0" "$(hits_for second)" "normal second address got no request"
  timeout 10 node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n+/).filter(Boolean).map((l)=>Number(l.split(" ")[0]));if(rows.length<2)process.exit(1);if(rows[rows.length-1]-rows[0]<250)process.exit(2);' "$CASE_DIR/stream-timing.txt" \
    || fail "normal response was not streamed in separate segments"
  timeout 10 node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n+/).filter(Boolean).map((l)=>JSON.parse(l));const first=rows.find((r)=>r.server==="first");if(!first)process.exit(1);if(first.method!=="POST")process.exit(2);if(first.url!=="/v1/messages?relay_probe=1")process.exit(3);if(first.probe!=="yes")process.exit(4);if(!first.has_auth)process.exit(5);if(!(first.bytes>0))process.exit(6);' "$GW_HITS" \
    || fail "relay did not forward method/path/query/headers/body as-is"
  local run_id state manifest relay_base
  run_id="$(run_id_of "$json")"
  state="$(state_file_of_run "$run_id")"
  assert_relay_gone_for_state "$state" "normal end"
  assert_no_key_leak "$json" "normal"
  manifest="$AUTOPILOT_DISPATCH_RUNS_DIR/${run_id}.manifest.json"
  if [ -f "$manifest" ]; then
    assert_eq "relaytest" "$(timeout 10 node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).endpoint||""))' "$manifest")" "normal manifest keeps endpoint name"
  fi
  relay_base="$(cat "$CASE_DIR/claude-base.txt")"
  assert_neq "$FIRST_URL" "$relay_base" "normal worker got the relay address"
  assert_not_contains "$LAST_OUT" "$relay_base" "normal relay address absent from result"
  if [ -f "$manifest" ]; then assert_not_contains "$(cat "$manifest")" "$relay_base" "normal relay address absent from manifest"; fi
}

case_dispatch_failstart() {
  local dir="$1"
  setup_dispatch_case "$dir" follow '307#failstart'
  local fail_node_bin="$dir/fail-node-bin"
  mkdir -p "$fail_node_bin"
  cat > "$fail_node_bin/node" <<EOF
#!/usr/bin/env bash
for a in "\$@"; do
  case "\$a" in
    */no-redirect-relay.js) exit 1 ;;
  esac
done
exec "$REAL_NODE_BIN" "\$@"
EOF
  chmod +x "$fail_node_bin/node"
  PATH="$fail_node_bin:$PATH" run_dispatch "$SCRIPT" feat/relay-failstart
  assert_eq "2" "$LAST_RC" "relay start failure exits 2"
  assert_contains "$LAST_JSON" '"status": "precondition_failed"' "relay start failure is precondition_failed"
  assert_contains "$LAST_JSON" 'no-redirect relay failed to start' "relay start failure names the relay"
  assert_eq "0" "$(hits_for first)" "relay start failure sent no request to first address"
  assert_eq "0" "$(hits_for second)" "relay start failure sent no request to second address"
}

case_dispatch_timeout() {
  local dir="$1"
  setup_dispatch_case "$dir" hang 'normal#timeout'
  rm -f "$CASE_DIR/hang-started"
  run_dispatch "$SCRIPT" feat/relay-timeout --timeout 2s
  assert_neq "0" "$LAST_RC" "timeout dispatch fails"
  local json="$LAST_JSON"
  assert_not_contains "$json" '"status": "committed"' "timeout never reports committed"
  local run_id state
  run_id="$(run_id_of "$json")"
  state="$(state_file_of_run "$run_id")"
  assert_relay_gone_for_state "$state" "timeout end"
}

case_dispatch_interrupt() {
  local dir="$1"
  setup_dispatch_case "$dir" hang 'normal#interrupt'
  rm -f "$CASE_DIR/hang-started"
  local driver="$dir/interrupt-driver.py"
  cat > "$driver" <<'PY'
import json
import os
import signal
import subprocess
import sys
import time

script, sbx, claude_bin, prompt, case_dir = sys.argv[1:6]
hang = os.path.join(case_dir, "hang-started")
try:
    os.unlink(hang)
except FileNotFoundError:
    pass
env = os.environ.copy()
env["PATH"] = claude_bin + os.pathsep + env.get("PATH", "")
cmd = [
    script, "--no-verify-tip", "--context-window", "off", "--runner", "cc-shim",
    "--pin-reason", "test fixture", "--endpoint", "relaytest", "--model", "mini",
    "--branch", "feat/relay-interrupt", "--prompt-file", prompt,
]
info = {"relay_pid": None, "rc": None, "gone": False, "started": False}
with open(os.path.join(case_dir, "int-out.txt"), "wb") as out, \
     open(os.path.join(case_dir, "int-err.txt"), "wb") as err:
    p = subprocess.Popen(cmd, cwd=sbx, stdin=subprocess.DEVNULL, stdout=out, stderr=err, env=env)
    relay_pid = None
    deadline = time.time() + 20.0
    while time.time() < deadline:
        if os.path.exists(hang) and relay_pid is None:
            for pid in os.listdir("/proc"):
                if not pid.isdigit():
                    continue
                try:
                    stat = open(f"/proc/{pid}/stat", "r", encoding="utf-8").read()
                    ppid = int(stat.rsplit(")", 1)[1].split()[1])
                    if ppid != p.pid:
                        continue
                    cmdline = open(f"/proc/{pid}/cmdline", "rb").read().decode("utf-8", "replace")
                    if "no-redirect-relay.js" in cmdline:
                        relay_pid = int(pid)
                        break
                except Exception:
                    continue
        if relay_pid is not None:
            break
        if p.poll() is not None:
            break
        time.sleep(0.1)
    if relay_pid is not None:
        info["started"] = True
        info["relay_pid"] = relay_pid
        p.send_signal(signal.SIGTERM)
        try:
            info["rc"] = p.wait(timeout=20)
        except subprocess.TimeoutExpired:
            p.kill()
            info["rc"] = p.wait(timeout=5)
        def relay_running(pid):
            try:
                with open(f"/proc/{pid}/stat", "r", encoding="utf-8") as fh:
                    st = fh.read().rsplit(")", 1)[1].split()[0]
                return st not in ("Z", "X", "x")
            except Exception:
                return False
        deadline = time.time() + 5.0
        while time.time() < deadline:
            if not relay_running(relay_pid):
                info["gone"] = True
                break
            time.sleep(0.1)
        if not info["gone"]:
            try:
                os.kill(relay_pid, signal.SIGKILL)
            except Exception:
                pass
    else:
        if p.poll() is None:
            p.kill()
        info["rc"] = p.wait(timeout=5)
with open(os.path.join(case_dir, "interrupt-info.json"), "w", encoding="utf-8") as fh:
    json.dump(info, fh)
PY
  local drv_rc=0
  timeout 45 python3 "$driver" "$SCRIPT" "$SBX" "$CLAUDE_BIN_DIR" "$PROMPT" "$CASE_DIR" || drv_rc=$?
  assert_eq "0" "$drv_rc" "interrupt driver exits 0"
  local info=""
  [ -f "$CASE_DIR/interrupt-info.json" ] && info="$(cat "$CASE_DIR/interrupt-info.json")"
  if [ "$(json_field "$info" started)" = "true" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "interrupt case: relay child never appeared"
  fi
  local relay_pid RELAY_CHILD
  relay_pid="$(json_field "$info" relay_pid)"
  RELAY_CHILD="$relay_pid"
  if [ "$(json_field "$info" gone)" = "true" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "interrupt end: relay process $RELAY_CHILD is still alive"
  fi
  assert_neq "null" "$(json_field "$info" rc)" "interrupt end: dispatch reported an exit status"
  if [ -n "$relay_pid" ] && [ -e "/proc/$relay_pid/stat" ]; then
    local rstate
    rstate="$(awk '{ s=$0; sub(/^.*\) /,"",s); print $1 }' "/proc/$relay_pid/stat" 2>/dev/null || true)"
    case "$rstate" in
      Z|X|x|"") ;; # zombie/gone is ended
      *) fail "interrupt end: relay process $RELAY_CHILD is still alive" ;;
    esac
  fi
}

case_dispatch_reverse_mutant() {
  local dir="$1"
  setup_dispatch_case "$dir" follow '307#mutant'
  local mut_tree="$dir/mut-tree"
  make_pre_tree "$mut_tree"
  rm -f "$mut_tree/scripts/dispatch-hetero.sh"
  sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$mut_tree/scripts/dispatch-hetero.sh" \
    's/^        _ccshim_worker_base_url="\$_NO_REDIRECT_RELAY_URL"$/        _ccshim_worker_base_url="$ANTHROPIC_BASE_URL"/'
  grep -q '_ccshim_worker_base_url="\$ANTHROPIC_BASE_URL"' "$mut_tree/scripts/dispatch-hetero.sh" \
    || fail "reverse control: direct-connection mutation was not applied"
  reset_case follow '307#mutant'
  run_dispatch "$mut_tree/scripts/dispatch-hetero.sh" feat/relay-mutant
  local json="$LAST_JSON"
  assert_eq "1" "$(hits_for second)" "reverse control: direct mutant reaches the second address"
  assert_contains "$json" '"status": "committed"' "reverse control: direct mutant commits (main 307 case would go red)"
  assert_not_contains "$json" 'gateway_redirect_refused' "reverse control: direct mutant has no refusal"
}

case_dispatch_ignore_stop() {
  local dir="$1"
  setup_dispatch_case "$dir" follow '307#1'
  local ignore_bin="$dir/ignore-node-bin"
  local preload="$dir/ignore-stop.cjs"
  mkdir -p "$ignore_bin"
  cat > "$preload" <<'NODE'
'use strict';
if (process.argv.some((a) => String(a).endsWith('/no-redirect-relay.js'))) {
  const fs = require('fs');
  const marker = process.env.IGNORE_STOP_MARKER || '';
  const origOn = process.on.bind(process);
  process.on = function (ev, fn) {
    if (ev === 'SIGTERM' || ev === 'SIGINT') return process;
    return origOn(ev, fn);
  };
  const note = (sig) => { try { if (marker) fs.writeFileSync(marker, sig + '\n'); } catch {} };
  origOn('SIGTERM', () => note('SIGTERM'));
  origOn('SIGINT', () => note('SIGINT'));
  if (process.env.IGNORE_STOP_HOLD_PARENT_WATCH === '1') {
    const origSetInterval = global.setInterval;
    global.setInterval = function (fn, ms, ...args) {
      return origSetInterval(fn, Math.max(Number(ms) || 0, 600000), ...args);
    };
  }
}
NODE
  cat > "$ignore_bin/node" <<EOF
#!/usr/bin/env bash
for a in "\$@"; do
  case "\$a" in
    */no-redirect-relay.js) exec "$REAL_NODE_BIN" --require "$preload" "\$@" ;;
  esac
done
exec "$REAL_NODE_BIN" "\$@"
EOF
  chmod +x "$ignore_bin/node"
  export IGNORE_STOP_MARKER="$CASE_DIR/ignore-stop-marker"
  timeout 10 rm -f "$IGNORE_STOP_MARKER"

  local base_start_us base_end_us base_us base_rc base_json
  base_start_us="$(now_us)"
  DISPATCH_TIMEOUT_SECS=60 run_dispatch "$SCRIPT" feat/relay-ignore-stop
  base_end_us="$(now_us)"
  base_us=$((base_end_us - base_start_us))
  base_rc="$LAST_RC"
  base_json="$LAST_JSON"
  assert_neq "0" "$base_rc" "ignore-stop baseline dispatch ends on the failure path"
  assert_contains "$base_json" '"status": "failure"' "ignore-stop baseline dispatch reports failure"

  reset_case follow '307#1'
  timeout 10 rm -f "$IGNORE_STOP_MARKER"
  local start_us end_us elapsed_us delta_us delta_sign delta_abs
  start_us="$(now_us)"
  PATH="$ignore_bin:$PATH" IGNORE_STOP_HOLD_PARENT_WATCH=1 DISPATCH_TIMEOUT_SECS=60 run_dispatch "$SCRIPT" feat/relay-ignore-stop
  end_us="$(now_us)"
  elapsed_us=$((end_us - start_us))
  delta_us=$((elapsed_us - base_us))
  delta_sign=""
  delta_abs=$delta_us
  if [ "$delta_us" -lt 0 ]; then delta_sign="-"; delta_abs=$((-delta_us)); fi
  printf 'ignore-stop timing: baseline=%d.%03ds ignore=%d.%03ds delta=%s%d.%03ds\n' \
    "$((base_us / 1000000))" "$(((base_us / 1000) % 1000))" \
    "$((elapsed_us / 1000000))" "$(((elapsed_us / 1000) % 1000))" \
    "$delta_sign" "$((delta_abs / 1000000))" "$(((delta_abs / 1000) % 1000))"

  assert_neq "0" "$LAST_RC" "ignore-stop dispatch ends on the failure path"
  assert_contains "$LAST_JSON" '"status": "failure"' "ignore-stop dispatch reports failure"
  if [ "$elapsed_us" -lt 60000000 ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "ignore-stop dispatch exceeded the 60s anti-hang cap (${elapsed_us}us)"
  fi
  if [ "$delta_us" -le 5000000 ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "ignore-stop added over 5s (baseline=${base_us}us ignore=${elapsed_us}us delta=${delta_us}us)"
  fi
  if [ -s "$IGNORE_STOP_MARKER" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "ignore-stop relay never received a stop signal"
  fi
  local run_id state pos_pid pos_cmd _w _st
  run_id="$(run_id_of "$LAST_JSON")"
  state="$(state_file_of_run "$run_id")"
  pos_pid="$(state_has_pid "$state" || true)"
  assert_relay_gone_for_state "$state" "ignore-stop end"
  if [ -n "$pos_pid" ]; then
    pos_cmd=""
    if [ -r "/proc/$pos_pid/cmdline" ]; then
      pos_cmd="$(timeout 10 tr '\0' ' ' < "/proc/$pos_pid/cmdline" 2>/dev/null || true)"
    fi
    case "$pos_cmd" in
      *no-redirect-relay.js*"--state $state"*|*no-redirect-relay.js*"--state $state "*)
        timeout 10 kill -KILL "$pos_pid" 2>/dev/null || true
        for _w in $(seq 1 50); do
          _st="$(timeout 10 awk '{ sub(/^.*\) /,""); print $1 }' "/proc/$pos_pid/stat" 2>/dev/null || true)"
          case "$_st" in ""|Z|X|x) break ;; esac
          sleep 0.1
        done
        ;;
      *)
        fail "ignore-stop end: pid $pos_pid cmdline did not match relay ($pos_cmd)"
        ;;
    esac
  fi

  local mut_tree="$dir/mut-tree" mut_sed_rc=0
  make_pre_tree "$mut_tree"
  timeout 10 rm -f "$mut_tree/scripts/dispatch-hetero.sh"
  sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$mut_tree/scripts/dispatch-hetero.sh" \
    's/^          kill -KILL "\$pid" 2>\/dev\/null || true$/          :/' || mut_sed_rc=$?
  if [ "$mut_sed_rc" != "0" ] \
    || timeout 10 grep -qF 'kill -KILL "$pid"' "$mut_tree/scripts/dispatch-hetero.sh"; then
    fail "ignore-stop reverse control: KILL-removal mutation was not applied"
    return 0
  fi
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

  reset_case follow '307#1'
  timeout 10 rm -f "$IGNORE_STOP_MARKER"
  local mut_rc mut_json mut_run_id mut_state mut_pid mut_cmd _w _st
  PATH="$ignore_bin:$PATH" IGNORE_STOP_HOLD_PARENT_WATCH=1 DISPATCH_TIMEOUT_SECS=60 \
    run_dispatch "$mut_tree/scripts/dispatch-hetero.sh" feat/relay-ignore-stop-killmut
  mut_rc="$LAST_RC"
  mut_json="$LAST_JSON"
  assert_neq "0" "$mut_rc" "ignore-stop reverse control: mutant dispatch ends on the failure path"
  mut_run_id="$(run_id_of "$mut_json")"
  mut_state="$(state_file_of_run "$mut_run_id" || true)"
  mut_pid="$(state_has_pid "$mut_state" || true)"
  if [ -n "$mut_pid" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "ignore-stop reverse control: mutant relay is gone; the gone assertion would not go red"
  fi
  if [ -n "$mut_pid" ]; then
    mut_cmd=""
    if [ -r "/proc/$mut_pid/cmdline" ]; then
      mut_cmd="$(timeout 10 tr '\0' ' ' < "/proc/$mut_pid/cmdline" 2>/dev/null || true)"
    fi
    case "$mut_cmd" in
      *no-redirect-relay.js*"--state $mut_state"*|*no-redirect-relay.js*"--state $mut_state "*)
        timeout 10 kill -KILL "$mut_pid" 2>/dev/null || true
        for _w in $(seq 1 50); do
          _st="$(timeout 10 awk '{ sub(/^.*\) /,""); print $1 }' "/proc/$mut_pid/stat" 2>/dev/null || true)"
          case "$_st" in ""|Z|X|x) break ;; esac
          sleep 0.1
        done
        ;;
      *)
        fail "ignore-stop reverse control: pid $mut_pid cmdline did not match relay ($mut_cmd)"
        ;;
    esac
  fi
}

# ---- parallel runner ----

CASE_NAMES=()
CASE_DIRS=()
CASE_PIDS=()
CASE_FUNCS=()

launch_case() {
  local name="$1" fn="$2" idx dir start_us
  idx=${#CASE_NAMES[@]}
  dir="$TEST_TMP/cases/$idx-$name"
  mkdir -p "$dir"
  CASE_NAMES[$idx]="$name"
  CASE_DIRS[$idx]="$dir"
  CASE_FUNCS[$idx]="$fn"
  (
    CASE_DIR="$dir"
    GW_PID=""
    RELAY_PID=""
    cleanup_case() {
      [ -n "${RELAY_PID:-}" ] && { kill "$RELAY_PID" 2>/dev/null || true; wait "$RELAY_PID" 2>/dev/null || true; }
      [ -n "${GW_PID:-}" ] && { kill "$GW_PID" 2>/dev/null || true; wait "$GW_PID" 2>/dev/null || true; }
    }
    trap cleanup_case EXIT
    __TEST_PASS_COUNT=0
    __TEST_FAIL_MSGS=()
    start_us="$(now_us)"
    "$fn" "$dir"
    local end_us
    end_us="$(now_us)"
    printf '%s\n' "$__TEST_PASS_COUNT" > "$dir/.pass"
    printf '%s\n' "${#__TEST_FAIL_MSGS[@]}" > "$dir/.failcount"
    if [ "${#__TEST_FAIL_MSGS[@]}" -gt 0 ]; then
      printf '%s\n' "${__TEST_FAIL_MSGS[@]}" > "$dir/.fails"
    fi
    printf '%s\n' "$((end_us - start_us))" > "$dir/.us"
    exit 0
  ) >"$dir/.stdout" 2>"$dir/.stderr" &
  CASE_PIDS[$idx]=$!
}

run_all_cases() {
  local run_start_us total_us
  run_start_us="$(now_us)"
  local names=(
    relay-redirect-307 relay-redirect-302 relay-stream relay-key-not-persisted relay-parent-zombie
    dispatch-307 dispatch-302 dispatch-second307 dispatch-normal dispatch-failstart
    dispatch-timeout dispatch-interrupt dispatch-reverse-mutant dispatch-ignore-stop
  )
  local funcs=(
    case_relay_redirect_307 case_relay_redirect_302 case_relay_stream case_relay_key_not_persisted case_relay_parent_zombie
    case_dispatch_307 case_dispatch_302 case_dispatch_second307 case_dispatch_normal case_dispatch_failstart
    case_dispatch_timeout case_dispatch_interrupt case_dispatch_reverse_mutant case_dispatch_ignore_stop
  )
  local total=${#names[@]} next=0 active=0 idx pass failc us dir name
  while [ "$next" -lt "$total" ] || [ "$active" -gt 0 ]; do
    while [ "$active" -lt 6 ] && [ "$next" -lt "$total" ]; do
      launch_case "${names[$next]}" "${funcs[$next]}"
      next=$((next + 1))
      active=$((active + 1))
    done
    if [ "$next" -lt "$total" ]; then
      wait -n 2>/dev/null || true
      active=$((active - 1))
    else
      break
    fi
  done
  for idx in $(seq 0 $((total - 1))); do
    name="${CASE_NAMES[$idx]}"
    dir="${CASE_DIRS[$idx]}"
    wait "${CASE_PIDS[$idx]}" 2>/dev/null || true
    if [ ! -r "$dir/.pass" ]; then
      fail "case $name did not complete"
      printf 'case %-26s %s\n' "$name" "INCOMPLETE"
      sed 's/^/  stderr: /' "$dir/.stderr" 2>/dev/null || true
      continue
    fi
    pass="$(cat "$dir/.pass")"
    failc="$(cat "$dir/.failcount" 2>/dev/null || echo 0)"
    us="$(cat "$dir/.us" 2>/dev/null || echo 0)"
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + pass))
    if [ "$failc" -gt 0 ]; then
      while IFS= read -r msg; do
        [ -n "$msg" ] || continue
        fail "[$name] $msg"
      done < "$dir/.fails"
      if [ -s "$dir/.stderr" ]; then
        sed 's/^/  stderr: /' "$dir/.stderr" || true
      fi
    fi
    printf 'case %-26s %d.%02ds\n' "$name" "$((us / 1000000))" "$(((us / 10000) % 100))"
  done
  total_us=$(( $(now_us) - run_start_us ))
  printf 'total %d.%02ds\n' "$((total_us / 1000000))" "$(((total_us / 10000) % 100))"
}

run_all_cases
finalize_test
