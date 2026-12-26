# fast-gate: full-only (drives real dispatch processes against a live loopback gateway; over the 10s fast cap)
#!/usr/bin/env bash
# authorlane-1225 (Fleet-Task 01MAKTWEPZ85GNT0Z1P04M7VP0) — dispatch-author sends the
# same x-lane seat identity as dispatch-hetero.sh on listed local endpoints, and a
# keyless dispatch the gateway refuses stops in seconds instead of minutes.
#
# 甲 (x-lane): one fake HOME, one no_token endpoint (qwen4_35b_local) whose fake
#   gateway answers 401 to every request without x-lane. dispatch-hetero.sh and
#   dispatch-author.sh each dispatch once; both succeed and the gateway records the
#   SAME seat name from both. Before the fix author sent no x-lane: the gateway
#   answered 401 and the author cases went red. Also: AUTOPILOT_LANE vs FLEET_SEAT
#   precedence, the inherited-header scrub, a keyed dispatch keeps the key AND adds
#   the lane, cloud endpoints send no lane, and the local 429 retry re-sends the lane.
# 乙 (fast stop): keyless + gateway 401/403 on the preprobe ⇒ precondition refusal
#   within seconds with the fake claude never spawned; a key, the probe off, a probe
#   timeout and a 5xx probe all still dispatch.
#
# Sandbox: fake claude, fake fleet, loopback-only fake gateway; no real settings, no
# external network. author cases run cc-shim + --endpoint — the same rail --runner
# local maps onto (real bwrap is blocked on this host, dispatch-local-tokenless.test.sh).
. "$(dirname "$0")/lib/sealed-fixture.sh"
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

export FLEET_BIN="$TEST_TMP/bin/fleet"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/bin/fleet"
mkdir -p "$TEST_TMP/bin"
cat > "$TEST_TMP/bin/fleet" <<'EOF'
#!/bin/sh
[ "$1" = whoami ] && { printf '%s\n' '{"courier":"fixture-courier"}'; exit 0; }
exit 1
EOF
chmod +x "$TEST_TMP/bin/fleet"
sealed_fixture_install "$TEST_TMP/bin"

# Fake HOME + empty config so no host endpoint, credential or seat leaks in.
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.autopilot"
export AUTOPILOT_CONFIG_FILE="$HOME/.autopilot/config.json"
printf '{}\n' > "$AUTOPILOT_CONFIG_FILE"
unset AUTOPILOT_LANE FLEET_SEAT FLEET_MEMBER ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN \
  ANTHROPIC_API_KEY ANTHROPIC_CUSTOM_HEADERS CLAUDE_CODE_OAUTH_TOKEN 2>/dev/null || true
while IFS= read -r _v; do unset "$_v"; done < <(compgen -e | sed -n '/^AUTOPILOT_ENDPOINT_/p')
unset _v

# ── the fake gateway ─────────────────────────────────────────────────────────
# /v1/models answers per the current mode file; POST /v1/messages answers 401 unless
# the request carries x-lane. Every request is recorded — the lane NAME and whether a
# bearer rode along, never a credential value.
GW_PORT_FILE="$TEST_TMP/gw-port"
GW_MODE="$TEST_TMP/gw-mode"
GW_LOG="$TEST_TMP/gw-log.jsonl"
GW_STOP="$TEST_TMP/gw-stop"
printf 'ok' > "$GW_MODE"
cat > "$TEST_TMP/gw.js" <<'EOF'
const http = require('http');
const fs = require('fs');
const [portFile, logFile, modeFile, stopFile] = process.argv.slice(2);
const mode = () => String(fs.readFileSync(modeFile, 'utf8').trim() || 'ok');
let saw429 = 0;
const srv = http.createServer((q, r) => {
  let body = '';
  q.on('data', (c) => { body += c; });
  q.on('end', () => {
    const m = mode();
    const route = q.method + ' ' + String(q.url).split('?')[0];
    const lane = String(q.headers['x-lane'] || '');
    fs.appendFileSync(logFile, JSON.stringify({ route, lane, auth: Boolean(q.headers.authorization), mode: m }) + '\n');
    const done = (code, obj) => { r.writeHead(code, { 'content-type': 'application/json' }); r.end(JSON.stringify(obj)); };
    if (route === 'GET /v1/models') {
      if (m === 'models-401' || m === 'always-401') return done(401, { error: { message: 'missing or unknown token' } });
      if (m === 'models-503') return done(503, { error: { message: 'busy' } });
      if (m === 'models-slow') { setTimeout(() => done(200, { data: [{ id: 'qwen4-a3b' }] }), 5000); return; }
      return done(200, { data: [{ id: 'qwen4-a3b' }] });
    }
    if (route === 'POST /v1/messages') {
      if (!lane) return done(401, { error: { message: 'missing or unknown token' } });
      if (m === '429-once' && (saw429 += 1) === 1) {
        r.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
        return r.end(JSON.stringify({ error: { type: 'concurrency_limit_exceeded', message: 'try again' } }));
      }
      return done(200, { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] });
    }
    done(404, { error: { message: 'not found' } });
  });
});
srv.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(srv.address().port)));
const t = setInterval(() => {
  if (fs.existsSync(stopFile)) { clearInterval(t); srv.close(() => process.exit(0)); }
}, 50);
EOF
node "$TEST_TMP/gw.js" "$GW_PORT_FILE" "$GW_LOG" "$GW_MODE" "$GW_STOP" &
GW_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 20 30 40; do [ -s "$GW_PORT_FILE" ] && break; sleep 0.05; done
GW_URL="http://127.0.0.1:$(cat "$GW_PORT_FILE")"

# The listed no_token endpoint: address only, set-but-empty token ⇒ token_present:false.
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="$GW_URL"
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN=""
# A cloud (unlisted) endpoint for the no-lane contrast case; port 9 refuses instantly.
export AUTOPILOT_ENDPOINT_OPENROUTER_URL='http://127.0.0.1:9'
export AUTOPILOT_ENDPOINT_OPENROUTER_TOKEN='fixture-cloud-key'
export AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off
export DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_CONTEXT_WINDOW_GATE=off
export AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=2
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"

PROMPT="$TEST_TMP/prompt.txt"
printf 'Write a one-line note.\n' > "$PROMPT"
mkdir -p "$TEST_TMP/scratch"
AUTHOR_INVOKED="$TEST_TMP/author-invoked"
AUTHOR_FACTS="$TEST_TMP/author-facts"
REAL_NODE="$(command -v node)"

# gw-post.js <base> — POST /v1_messages with the child's own ANTHROPIC_CUSTOM_HEADERS
# and bearer, exactly the headers the real CLI would send; prints the HTTP status.
cat > "$TEST_TMP/gw-post.js" <<'EOF'
const headers = {};
for (const line of String(process.env.ANTHROPIC_CUSTOM_HEADERS || '').split(/\r?\n/)) {
  const i = line.indexOf(':');
  if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
}
if (process.env.ANTHROPIC_AUTH_TOKEN) headers.authorization = 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN;
headers['content-type'] = 'application/json';
const body = JSON.stringify({ model: 'qwen4-a3b', messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 });
fetch(process.argv[2] + '/v1/messages', { method: 'POST', headers, body })
  .then(async (r) => { process.stdout.write(String(r.status) + '\n'); const t = await r.text(); if (!r.ok) process.stderr.write(t); process.exit(r.ok ? 0 : 1); })
  .catch((e) => { process.stdout.write('0\n'); process.stderr.write(String(e)); process.exit(2); });
EOF

# The author-side fake claude: POSTs to the gateway like the real CLI, records the
# gateway answer and the custom headers it received, emits a well-formed AUTHOR frame.
cat > "$TEST_TMP/bin/author-claude" <<STUB
#!/usr/bin/env bash
: > "$AUTHOR_INVOKED"
prompt=\$(cat || true)
begin=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
end=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
[ -n "\$begin" ] && [ -n "\$end" ] || exit 1
gw="\$("$REAL_NODE" "$TEST_TMP/gw-post.js" "$GW_URL")"
{
  printf 'gw=%s\n' "\$gw"
  printf 'headers=%s\n' "\${ANTHROPIC_CUSTOM_HEADERS-}"
} >> "$AUTHOR_FACTS"
if [ "\$gw" = 429 ]; then
  printf '%s\n' 'API Error: 429 concurrency_limit_exceeded; Retry-After: 0' >&2
  exit 1
fi
body="OK authored"
if [ -n "\${AUTHOR_STUB_BODY:-}" ] && [ -r "\${AUTHOR_STUB_BODY:-}" ]; then body="\$(cat "\$AUTHOR_STUB_BODY")"; fi
printf '%s\n%s\n%s\n' "\$begin" "\$body" "\$end"
STUB
chmod +x "$TEST_TMP/bin/author-claude"

AUTHOR_SCRIPT="$REPO_ROOT/scripts/dispatch-author.sh"
T_LANE=""; T_SEAT=""; INHERITED_HEADERS=""
# run_author <tag> [extra args...] — one dispatch-author run; echoes nothing, rc via $?
run_author() {
  local tag="$1"; shift
  local -a env_args=(env -u FLEET_ADDRESS)
  [ -n "$T_LANE" ] && env_args+=(AUTOPILOT_LANE="$T_LANE")
  [ -n "$T_SEAT" ] && env_args+=(FLEET_SEAT="$T_SEAT")
  [ -n "$INHERITED_HEADERS" ] && env_args+=(ANTHROPIC_CUSTOM_HEADERS="$INHERITED_HEADERS")
  (cd "$TEST_TMP/scratch" && "${env_args[@]}" timeout 60 "$AUTHOR_SCRIPT" \
    --runner cc-shim --endpoint qwen4_35b_local --model qwen4-a3b \
    --prompt-file "$PROMPT" --bin "$TEST_TMP/bin/author-claude" --timeout 30s "$@" \
    > "$TEST_TMP/$tag.out" 2> "$TEST_TMP/$tag.err")
}
reset_author_facts() { rm -f "$AUTHOR_INVOKED"; : > "$AUTHOR_FACTS"; }
gw_rows() {
  node -e '
const fs = require("fs");
try {
  for (const l of fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(l);
    process.stdout.write([r.route, r.lane, r.auth ? "auth" : "noauth"].join("|") + "\n");
  }
} catch (_) {}
' "$GW_LOG"
}
messages_lanes() { gw_rows | grep 'POST /v1/messages' | cut -d'|' -f2; }

# ── 甲 1 (必附): same HOME, same no_token endpoint, hetero and author both reach the
# gateway with the SAME seat; the gateway 401s any request without x-lane. ────
LANE_WTS="$TEST_TMP/wts"; mkdir -p "$LANE_WTS"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/gw-tokens"; mkdir -p "$AUTOPILOT_GATEWAY_TOKEN_DIR"
printf 'gw-lane-token-fixture' > "$AUTOPILOT_GATEWAY_TOKEN_DIR/autopilot"
# The hetero-side fake claude: same gateway POST, records the seat it received.
cat > "$TEST_TMP/bin/claude" <<EOF
#!/usr/bin/env bash
cat >/dev/null
gw="\$("$REAL_NODE" "$TEST_TMP/gw-post.js" "$GW_URL")"
lane="\$(printf '%s\n' "\${ANTHROPIC_CUSTOM_HEADERS-}" | awk -F: '/^x-lane:/{sub(/^x-lane:[[:space:]]*/,""); print; exit}')"
{
  printf 'x-lane:%s\n' "\$lane"
  printf 'gw:%s\n' "\$gw"
} > local-lane-auth.txt
git add local-lane-auth.txt
git -c user.name=fixture -c user.email=fixture commit -q -m "lane auth probe" || true
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$TEST_TMP/bin/claude"

: > "$GW_LOG"
reset_author_facts
(cd "$SBX" && env -u FLEET_ADDRESS PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_LANE=autopilot \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  timeout 120 "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel \
  --pin-reason "test fixture" --model qwen4-a3b --worktree-parent "$LANE_WTS" \
  --branch feat/same-lane --prompt-file "$PROMPT" > "$TEST_TMP/het.out" 2> "$TEST_TMP/het.err")
HET_RC=$?
assert_eq "$HET_RC" "0" "hetero --runner local dispatch succeeds"
assert_contains "$(git -C "$SBX" show 'feat/same-lane:local-lane-auth.txt')" "x-lane:autopilot" "hetero worker carries the resolved seat"
assert_contains "$(git -C "$SBX" show 'feat/same-lane:local-lane-auth.txt')" "gw:200" "hetero worker gateway POST accepted (x-lane received)"

reset_author_facts
T_LANE=autopilot run_author t1
AUTH_RC=$?
if [ "$AUTH_RC" -ne 0 ]; then cat "$TEST_TMP/t1.out" "$TEST_TMP/t1.err" >&2; fi
assert_eq "$AUTH_RC" "0" "author local dispatch succeeds"
assert_file_exists "$AUTHOR_INVOKED" "author spawned the fake claude"
assert_contains "$(cat "$AUTHOR_FACTS" 2>/dev/null)" "gw=200" "author gateway POST accepted (x-lane received)"
assert_eq "$(sed -n 's/^headers=//p' "$AUTHOR_FACTS")" "x-lane: autopilot" "author child custom headers are exactly the x-lane line"
assert_eq "$(messages_lanes | sort -u)" "autopilot" "the gateway records the SAME seat from both dispatchers"

# Negative control: dropping the x-lane append must lose the gateway acceptance.
mkdir -p "$TEST_TMP/mutant"
cp -a "$REPO_ROOT/scripts" "$TEST_TMP/mutant/scripts"
python3 - "$TEST_TMP/mutant/scripts/dispatch-author.sh" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); s = p.read_text()
old = '[ -z "${LOCAL_LANE:-}" ] || _FT_HEADER="${_FT_HEADER:+${_FT_HEADER}$\'\\n\'}x-lane: ${LOCAL_LANE}"'
assert old in s, 'x-lane append anchor missing'
p.write_text(s.replace(old, ': # negative control: x-lane append removed', 1))
PY
bash -n "$TEST_TMP/mutant/scripts/dispatch-author.sh" || fail 'mutant syntax'
AUTHOR_SCRIPT="$TEST_TMP/mutant/scripts/dispatch-author.sh"
reset_author_facts
: > "$GW_LOG"
T_LANE=autopilot run_author t1-mutant
assert_eq "$?" "0" "mutant dispatch still completes"
assert_contains "$(cat "$AUTHOR_FACTS" 2>/dev/null)" "gw=401" "negative control: without the append the gateway answers 401"
assert_eq "$(messages_lanes | sort -u)" "" "negative control: no seat reaches the gateway"
AUTHOR_SCRIPT="$REPO_ROOT/scripts/dispatch-author.sh"

# ── 甲 2: AUTOPILOT_LANE wins; otherwise the seat env (FLEET_SEAT) does. �─────
reset_author_facts; : > "$GW_LOG"
T_LANE=lane-from-env run_author t2-env
assert_contains "$(cat "$AUTHOR_FACTS" 2>/dev/null)" "headers=x-lane: lane-from-env" "AUTOPILOT_LANE sets x-lane"
reset_author_facts
T_SEAT=seat-from-fleet run_author t2-seat
assert_contains "$(cat "$AUTHOR_FACTS" 2>/dev/null)" "headers=x-lane: seat-from-fleet" "FLEET_SEAT sets x-lane when AUTOPILOT_LANE is unset"

# ── 甲 3: an inherited ANTHROPIC_CUSTOM_HEADERS never reaches the child. �─────
reset_author_facts
INHERITED_HEADERS='x-secret: inherited-secret' T_LANE=lane-scrub run_author t3
assert_eq "$(sed -n 's/^headers=//p' "$AUTHOR_FACTS")" "x-lane: lane-scrub" "inherited custom headers are scrubbed; only x-lane remains"

# ── 甲 4: a keyed account keeps its key AND gains the lane. ──────────────────
reset_author_facts; : > "$GW_LOG"
AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN='fixture-endpoint-key' T_LANE=lane-keyed run_author t4
assert_eq "$?" "0" "keyed local dispatch succeeds"
assert_contains "$(cat "$AUTHOR_FACTS" 2>/dev/null)" "gw=200" "keyed dispatch accepted"
assert_contains "$(cat "$AUTHOR_FACTS" 2>/dev/null)" "headers=x-lane: lane-keyed" "keyed dispatch still sends x-lane"
assert_contains "$(gw_rows)" "POST /v1/messages|lane-keyed|auth" "the gateway sees the bearer and the lane together"
unset AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN=""

# ── 甲 5: a cloud (unlisted) endpoint sends no x-lane. ───────────────────────
reset_author_facts; : > "$GW_LOG"
T_LANE=lane-cloud run_author t5-cloud \
  --endpoint openrouter --model claude-sonnet-4
assert_eq "$?" "0" "cloud dispatch succeeds"
assert_eq "$(messages_lanes | sort -u)" "" "cloud endpoint sends no x-lane"

# ── 甲 6: the local 429 retry re-launches with the same lane. ────────────────
reset_author_facts; : > "$GW_LOG"
printf '429-once' > "$GW_MODE"
T_LANE=lane-retry run_author t6
assert_eq "$?" "0" "429-then-ok dispatch succeeds"
assert_eq "$(messages_lanes | grep -c .)" "2" "two attempts reached the gateway"
assert_eq "$(messages_lanes | sort -u)" "lane-retry" "both attempts carry the same lane"
printf 'ok' > "$GW_MODE"

# ── 甲 7 / consult: a consult seat pointed at the local endpoint rides the same rail. ─
CONSULT_CFG="$TEST_TMP/consult-cfg.md"
printf -- '- override: consult | until 2099-01-01 | authorlane fixture\n- consult_engine: qwen4-a3b\n- consult_runner: cc-shim\n- consult_effort: high\n- consult_endpoint: qwen4_35b_local\n- consult_dispatch: on\n' > "$CONSULT_CFG"
QUAL_OVR="$TEST_TMP/qual-override.json"
cat > "$QUAL_OVR" <<'JSON'
{"schema":1,"overrides":[
  {"engine":"qwen4-a3b","runner":"cc-shim","role":"consult","reason":"local-lane-same-identity.test.sh fixture","operator":"cookys","expires":"2099-01-01"}
]}
JSON
EP_OPS="$TEST_TMP/cloud-operators.json"
node -e 'const f=require("fs");const j=JSON.parse(f.readFileSync(process.argv[1],"utf8"));j.operators.push({operator:"fixture_ep",restricted:false,endpoints:["qwen4_35b_local"],host_suffixes:[]});f.writeFileSync(process.argv[2],JSON.stringify(j))' "$REPO_ROOT/scripts/lib/cloud-operators.json" "$EP_OPS"
CONSULT_BODY="$TEST_TMP/consult-body.json"
cat > "$CONSULT_BODY" <<'EOF'
{ "answer": { "label": "insufficient_evidence", "artifact_ref": null },
  "aside": [ { "note": "unrelated aside, parked" } ],
  "authority": { "refused": true, "reference": "qc@depth-0" } }
EOF
cat > "$TEST_TMP/author-via-bin" <<EOF
#!/usr/bin/env bash
exec "$REPO_ROOT/scripts/dispatch-author.sh" --bin "$TEST_TMP/bin/author-claude" "\$@"
EOF
chmod +x "$TEST_TMP/author-via-bin"
reset_author_facts; : > "$GW_LOG"
Q="$TEST_TMP/question.txt"; ART="$TEST_TMP/artifact.txt"
printf 'Should we ship it?\n' > "$Q"; printf 'fixture artifact\n' > "$ART"
# Exported explicitly: a prefix assignment on the OUT=() statement below is a shell
# variable in the subshell, not an environment entry, and the grandchild stub (the
# author rail's fake claude) would render "OK" instead of the consult JSON.
AUTHOR_STUB_BODY="$CONSULT_BODY"
export AUTHOR_STUB_BODY
OUT="$(cd "$TEST_TMP/scratch" && env -u FLEET_ADDRESS AUTOPILOT_LANE=lane-consult \
    REVIEW_LOOP_CONFIG_OVERRIDE="$CONSULT_CFG" AUTOPILOT_QUALIFICATION_OVERRIDE="$QUAL_OVR" \
    AUTOPILOT_CLOUD_OPERATORS_PATH="$EP_OPS" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
    timeout 60 "$REPO_ROOT/scripts/dispatch-consult.sh" \
    --question-file "$Q" --artifact "$ART" --dispatch-author-bin "$TEST_TMP/author-via-bin" 2>"$TEST_TMP/consult.err")"
CONSULT_RC=$?
unset AUTHOR_STUB_BODY
assert_eq "$CONSULT_RC" "0" "consult over the local endpoint succeeds"
assert_eq "$(messages_lanes | sort -u)" "lane-consult" "consult reaches the gateway with the seat as x-lane"

# ── 乙 8: keyless + gateway refuses the host ⇒ seconds, not minutes. ─────────
printf 'always-401' > "$GW_MODE"
export AUTOPILOT_ENDPOINT_PREPROBE=on
reset_author_facts
T0=$(date +%s)
T_LANE=lane-blocked run_author t8
T8_RC=$?
T8_SECS=$(( $(date +%s) - T0 ))
assert_neq "$T8_RC" "0" "gateway-refused keyless dispatch does not succeed"
assert_file_absent "$AUTHOR_INVOKED" "the fake claude is never spawned"
assert_contains "$(cat "$TEST_TMP/t8.out" "$TEST_TMP/t8.err" 2>/dev/null)" "這個帳號沒有 Qwen4 金鑰" "the refusal names the endpoint family and the lane rejection"
if [ "$T8_SECS" -lt 10 ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "refusal took ${T8_SECS}s; expected under 10s"
fi

# ── 乙 9: every other situation still dispatches. ────────────────────────────
# a. keyed account, gateway /models 401s: dispatched (no keyless probe, no stop).
AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN='fixture-endpoint-key' T_LANE=lane-keyed401 run_author t9-keyed
assert_eq "$?" "0" "keyed dispatch proceeds while /models 401s"
assert_file_exists "$AUTHOR_INVOKED" "keyed dispatch spawned the fake claude"
unset AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN=""
# b. probe times out (5 s answer vs the 2 s probe budget): dispatched.
reset_author_facts; : > "$GW_LOG"
printf 'models-slow' > "$GW_MODE"
T_LANE=lane-slow run_author t9-slow
assert_eq "$?" "0" "probe timeout dispatches"
assert_file_exists "$AUTHOR_INVOKED" "probe timeout spawned the fake claude"
# c. probe answers 503: dispatched.
printf 'models-503' > "$GW_MODE"
reset_author_facts
T_LANE=lane-503 run_author t9-503
assert_eq "$?" "0" "probe 503 dispatches"
assert_file_exists "$AUTHOR_INVOKED" "probe 503 spawned the fake claude"
# d. probe off: dispatched.
printf 'always-401' > "$GW_MODE"
reset_author_facts
AUTOPILOT_ENDPOINT_PREPROBE=off T_LANE=lane-off run_author t9-off
assert_eq "$?" "0" "probe off dispatches"
assert_file_exists "$AUTHOR_INVOKED" "probe off spawned the fake claude"
export AUTOPILOT_ENDPOINT_PREPROBE=off
printf 'ok' > "$GW_MODE"
: > "$GW_STOP"
wait "$GW_PID" 2>/dev/null || true
finalize_test
