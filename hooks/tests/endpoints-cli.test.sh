#!/usr/bin/env bash
# Tests for `autopilot endpoints` (src/endpoints/cli.js via bin/autopilot.js): list / which /
# set / doctor over base + opt-in per-repo overlay. Focus: NO token ever leaks to stdout/argv,
# mode-600 writes, overlay layering, doctor exit codes.
. "$(dirname "$0")/lib.sh"

CLI="$REPO_ROOT/bin/autopilot.js"
SH="$REPO_ROOT/scripts/load-endpoints-env.sh"
WORK="$(mktemp -d)"
# Chain lib.sh's cleanup: a bare trap here REPLACES the EXIT trap lib.sh set,
# which silently leaked one TEST_TMP dir per run into the host tmp namespace.
trap 'rm -rf "$WORK"; cleanup_test_tmp' EXIT
BASE="$WORK/endpoints.env"

FAKE_FLEET="$WORK/fake-fleet"
FAKE_FLEET_LOG="$WORK/fake-fleet.calls"
FAKE_FLEET_STDIN="$WORK/fake-fleet.stdin"
cat > "$FAKE_FLEET" <<'SH'
#!/usr/bin/env bash
log="${FAKE_FLEET_LOG:?}"
n=0
[ -f "$log" ] && n="$(cat "$log")"
printf '%s\n' "$((n + 1))" > "$log"
cat > "${FAKE_FLEET_STDIN:?}"
if [ -n "${FAKE_FLEET_SLEEP:-}" ]; then exec sleep "$FAKE_FLEET_SLEEP"; fi
if [ -n "${FAKE_FLEET_RAW:-}" ]; then printf '%s' "$FAKE_FLEET_RAW"
elif [ -n "${FAKE_FLEET_JSON:-}" ]; then printf '%s' "$FAKE_FLEET_JSON"
else printf '%s' '{"owner":"none"}'; fi
exit "${FAKE_FLEET_EXIT:-0}"
SH
chmod +x "$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
export FAKE_FLEET_LOG FAKE_FLEET_STDIN
REAL_FLEET_LOG="$WORK/real-fleet.calls"
mkdir -p "$WORK/fleet-guard"
cat > "$WORK/fleet-guard/fleet" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${REAL_FLEET_LOG:?}"
exit 99
SH
chmod +x "$WORK/fleet-guard/fleet"
export REAL_FLEET_LOG
export PATH="$WORK/fleet-guard:$PATH"

run() { env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$BASE" node "$CLI" endpoints "$@"; }

# Hermetic: the loader's precedence is process-env > overlay > base, so endpoint credentials or
# a lane inherited from the surrounding (operator) environment would shadow $BASE and send the
# probe to a REAL endpoint. Scrub the ambient names so only what this file wrote resolves.
# (Names only — values are never inspected, printed, or touched.)
for _scrub_v in $(env | grep -o '^AUTOPILOT_ENDPOINT_[A-Z0-9_]*=' | cut -d= -f1); do unset "$_scrub_v"; done
unset AUTOPILOT_LANE ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_CUSTOM_HEADERS

# ── 1. set writes mode-600, token via stdin, NEVER echoes the token ──
setout="$(printf 'sekret-TOK-123' | run set glm --url https://api.z.ai/api/anthropic --token-stdin 2>&1)"; ec=$?
assert_exit_code "$ec" 0 "set exits 0"
assert_not_contains "$setout" 'sekret-TOK-123' "set never echoes the token value"
assert_contains "$setout" 'mode 600' "set reports mode 600"
mode="$(stat -c '%a' "$BASE" 2>/dev/null || stat -f '%Lp' "$BASE" 2>/dev/null)"
assert_eq "600" "$mode" "base file is mode 600"

# ── 2. list --json: correct presence, NO token leak ──
lj="$(run list --json 2>&1)"
node -e 'JSON.parse(require("fs").readFileSync(0))' <<<"$lj" >/dev/null 2>&1 && assert_eq ok ok "list --json is valid JSON" || fail "list --json invalid: $lj"
assert_not_contains "$lj" 'sekret-TOK-123' "list --json does not leak the token"
assert_contains "$lj" '"name":"glm"' "list shows glm"
assert_contains "$lj" '"ready":true' "glm is ready (url+token)"

# ── 3. token is NEVER accepted on argv (only --token-stdin exists) ──
argvout="$(run set glm --url https://x --token sekret 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "an argv --token flag is rejected (no argv token path)"
assert_contains "$argvout" 'unknown endpoints set option: --token' "rejects --token on argv"

# ── 4. doctor: healthy → exit 0; a url-only endpoint → exit 1 + flags missing token ──
run doctor >/dev/null 2>&1; assert_exit_code "$?" 0 "doctor healthy exits 0"
run set brokep --url https://only >/dev/null 2>&1
docout="$(run doctor 2>&1)"; ec=$?
assert_exit_code "$ec" 1 "doctor with an unresolved endpoint exits 1"
assert_contains "$docout" 'brokep: token missing' "doctor flags the missing token"

# ── 5. per-repo overlay: set --repo writes the keyed overlay; which shows base vs overlay ──
REPO="$WORK/repo"; mkdir -p "$REPO/.claude"
git -C "$REPO" init -q >/dev/null 2>&1
git -C "$REPO" remote add origin https://example.com/myproj.git
printf -- '- override: reviewer | until 2099-01-01 | test fixture seat\n- reviewer_engine: GLM-5.3\n- reviewer_runner: cc-shim\n- reviewer_effort: high\n- reviewer_endpoint: glm\n- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_engine: gpt-6.1-sol\n- implementer_runner: codex\n- implementer_effort: high\n- implementer_endpoint: mm\n' > "$REPO/.claude/review-loop-config.md"
# glm already in base; put mm in the per-repo overlay
( cd "$REPO" && printf 'repo-TOK' | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$BASE" node "$CLI" endpoints set mm --url https://m --token-stdin --repo ) >/dev/null 2>&1
assert_file_exists "$WORK/endpoints.d/example_com_myproj.env" "set --repo wrote the keyed overlay file"
ovmode="$(stat -c '%a' "$WORK/endpoints.d/example_com_myproj.env" 2>/dev/null || stat -f '%Lp' "$WORK/endpoints.d/example_com_myproj.env" 2>/dev/null)"
assert_eq "600" "$ovmode" "overlay file is mode 600"

wj="$(cd "$REPO" && env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$BASE" node "$CLI" endpoints which --json 2>&1)"
node -e 'JSON.parse(require("fs").readFileSync(0))' <<<"$wj" >/dev/null 2>&1 && assert_eq ok ok "which --json valid" || fail "which --json invalid: $wj"
assert_not_contains "$wj" 'repo-TOK' "which --json does not leak the overlay token"
assert_not_contains "$wj" 'sekret-TOK-123' "which --json does not leak the base token"
assert_contains "$wj" '"role":"reviewer_endpoint","name":"glm"' "reviewer selects glm"
assert_contains "$wj" '"layer":"base"' "glm resolves from base"
assert_contains "$wj" '"layer":"overlay"' "mm resolves from the per-repo overlay"

# ── 6. set refuses to write through a symlink target ──
ln -s /etc/passwd "$WORK/symbase.env"
symout="$(printf t | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$WORK/symbase.env" node "$CLI" endpoints set x --url https://x --token-stdin 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "set refuses a symlink target"
assert_contains "$symout" 'symlink' "set explains the symlink refusal"

# ── 6b. newline-injection: a value with an embedded newline is refused, file NOT corrupted ──
INJBASE="$WORK/inj.env"
injurl="$(printf 'https://x\nAUTOPILOT_ENDPOINT_EVIL_TOKEN=pwned')"
injout="$(env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$INJBASE" node "$CLI" endpoints set glm --url "$injurl" 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "--url with an embedded newline is rejected"
assert_contains "$injout" 'https://' "explains the url-grammar refusal"
assert_file_absent "$INJBASE" "rejected injection wrote nothing (no EVIL line)"

# ── 6c. --url grammar (mirrors resolve-endpoint is_url_safe): non-https + whitespace rejected ──
env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$INJBASE" node "$CLI" endpoints set glm --url 'ftp://x' >/dev/null 2>&1; assert_exit_code "$?" 2 "non-https url rejected"
env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$INJBASE" node "$CLI" endpoints set glm --url 'https://a b' >/dev/null 2>&1; assert_exit_code "$?" 2 "url with whitespace rejected"
env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$INJBASE" node "$CLI" endpoints set glm --url 'http://localhost:8080/x' >/dev/null 2>&1; assert_exit_code "$?" 0 "http loopback url accepted"

# ── 6d. a token WITH shell metachars is accepted + round-trips LITERALLY (never executed) ──
# The file is a line-parser target, never sourced — so $()/;/backticks are safe to store.
META="$WORK/meta.env"
metatok='tok$(touch '"$WORK"'/CLIPWNED);`id`;a#b'
printf '%s' "$metatok" | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$META" node "$CLI" endpoints set glm --url https://x --token-stdin >/dev/null 2>&1
assert_exit_code "$?" 0 "token with shell metachars is accepted (file is never sourced)"
assert_file_absent "$WORK/CLIPWNED" "metachar token did NOT execute on write"
# and the loader reads it back literally, still no execution, glm resolves
metaload="$(env -i HOME="$WORK/home" PATH="$PATH" AUTOPILOT_ENDPOINTS_ENV="$META" bash -c '. "'"$SH"'" && autopilot_load_endpoints_env; echo "T=[${AUTOPILOT_ENDPOINT_GLM_TOKEN:-}]"' 2>&1)"
assert_file_absent "$WORK/CLIPWNED" "metachar token did NOT execute on read-back either"
assert_contains "$metaload" 'T=[tok$(touch' "loader reads the metachar token back literally"
# token via stdin with an embedded newline is likewise refused
tokinj="$(printf 'abc\nAUTOPILOT_ENDPOINT_EVIL_TOKEN=pwned' | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$INJBASE" node "$CLI" endpoints set glm --url https://x --token-stdin 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "--token-stdin with an embedded newline is rejected"
assert_contains "$tokinj" 'control character' "explains the token newline-injection refusal"

# ── 6e. set into a directory target → clean status 2, NOT an uncaught crash (panel) ──
mkdir -p "$WORK/dirtarget"
dtout="$(printf t | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$WORK/dirtarget" node "$CLI" endpoints set glm --url https://x --token-stdin 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "set into a directory target exits 2 (clean)"
assert_not_contains "$dtout" 'at Object.' "no uncaught stack trace on a bad target"
assert_not_contains "$dtout" 'at cmdSet' "no uncaught stack trace frame"

# ── 6f. set hardens a pre-existing 0755 credential dir to 700 (MiniMax panel) ──
D755="$WORK/d755"; mkdir -p "$D755"; chmod 0755 "$D755"
printf t | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$D755/endpoints.env" node "$CLI" endpoints set glm --url https://x --token-stdin >/dev/null 2>&1
d7mode="$(stat -c '%a' "$D755" 2>/dev/null || stat -f '%Lp' "$D755" 2>/dev/null)"
assert_eq "700" "$d7mode" "set chmods a pre-existing credential dir to 700"

# ── 6g. atomic write leaves no .tmp turd + content round-trips ──
if ls "$D755"/*.tmp-* >/dev/null 2>&1; then fail "leftover .tmp file after set (non-atomic)"; else assert_eq ok ok "no leftover .tmp after set"; fi
grep -q 'glm' < <(env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$D755/endpoints.env" node "$CLI" endpoints list 2>/dev/null) && assert_eq ok ok "set content round-trips (list sees glm)" || fail "set content not readable"

# ── 6h. list surfaces a perms-rejection warning (non-json) instead of a silent empty list (panel) ──
RJ="$WORK/rej.env"; printf 'AUTOPILOT_ENDPOINT_GLM_TOKEN=x\n' > "$RJ"; chmod 0666 "$RJ"
rjout="$(env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$RJ" node "$CLI" endpoints list 2>&1)"
assert_contains "$rjout" 'group/other-writable' "list surfaces the perms-rejection warning (not silent empty)"

# ── 7. unknown subcommand → exit 2 ──
run bogus >/dev/null 2>&1; assert_exit_code "$?" 2 "unknown subcommand exits 2"

# ── 8. test command assertions ──

# Test unconfigured name
unconf_out="$(run test non_existent 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "test on unconfigured endpoint exits 2"
assert_contains "$unconf_out" "not_configured" "unconfigured test prints not_configured"

unconf_json="$(run test non_existent --json 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "test on unconfigured endpoint with json exits 2"
assert_contains "$unconf_json" '"outcome":"not_configured"' "unconfigured json contains outcome"

# Start stub local HTTP server
STUB_JS="$WORK/stub_server.js"
PORT_FILE="$WORK/port.txt"
cat > "$STUB_JS" <<'EOF'
const http = require('http');
const fs = require('fs');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const auth = req.headers.authorization || '';
  
  if (url.pathname === '/v1/messages' && req.method === 'POST') {
    if (auth.includes('delay-token')) {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'Delayed' }] }));
      }, 2000);
      return;
    }
    
    if (auth === 'Bearer valid-token') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'OK' }] }));
      return;
    }
    
    if (auth === 'Bearer invalid-token') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'Invalid token' } }));
      return;
    }
  }
  res.writeHead(404);
  res.end();
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  fs.writeFileSync(process.argv[2], String(port));
});
EOF

node "$STUB_JS" "$PORT_FILE" &
STUB_PID=$!
# Wait for port file
for i in {1..30}; do
  if [ -f "$PORT_FILE" ]; then break; fi
  sleep 0.1
done
PORT=$(cat "$PORT_FILE")

# Update trap to cleanup the background stub server (keep chaining cleanup_test_tmp)
trap 'kill $STUB_PID 2>/dev/null; rm -rf "$WORK"; cleanup_test_tmp' EXIT

# Configure fake endpoints pointing to stub
printf 'valid-token' | run set stubok --url "http://127.0.0.1:$PORT" --token-stdin >/dev/null
printf 'invalid-token' | run set stuberr --url "http://127.0.0.1:$PORT" --token-stdin >/dev/null
printf 'delay-token' | run set stubdelay --url "http://127.0.0.1:$PORT" --token-stdin >/dev/null

# Test ok path
ok_out="$(run test stubok 2>&1)"; ec=$?
assert_exit_code "$ec" 0 "test ok exits 0"
assert_contains "$ok_out" "ok" "test ok prints ok"
assert_not_contains "$ok_out" "valid-token" "test ok does not leak token"

ok_json="$(run test stubok --json 2>&1)"; ec=$?
assert_exit_code "$ec" 0 "test ok --json exits 0"
assert_contains "$ok_json" '"outcome":"ok"' "test ok --json contains outcome:ok"
assert_not_contains "$ok_json" "valid-token" "test ok --json does not leak token"

# Test auth_failed path
err_out="$(run test stuberr 2>&1)"; ec=$?
assert_exit_code "$ec" 1 "test auth_failed exits 1"
assert_contains "$err_out" "auth_failed" "test auth_failed prints auth_failed"
assert_not_contains "$err_out" "invalid-token" "test auth_failed does not leak token"

err_json="$(run test stuberr --json 2>&1)"; ec=$?
assert_exit_code "$ec" 1 "test auth_failed --json exits 1"
assert_contains "$err_json" '"outcome":"auth_failed"' "test auth_failed --json contains outcome:auth_failed"
assert_not_contains "$err_json" "invalid-token" "test auth_failed --json does not leak token"

# Test timeout path
timeout_out="$(AUTOPILOT_TEST_TIMEOUT_MS=100 run test stubdelay 2>&1)"; ec=$?
assert_exit_code "$ec" 1 "test timeout exits 1"
assert_contains "$timeout_out" "network_failed" "test timeout prints network_failed"
assert_not_contains "$timeout_out" "delay-token" "test timeout does not leak token"

timeout_json="$(AUTOPILOT_TEST_TIMEOUT_MS=100 run test stubdelay --json 2>&1)"; ec=$?
assert_exit_code "$ec" 1 "test timeout --json exits 1"
assert_contains "$timeout_json" '"outcome":"network_failed"' "test timeout --json contains outcome:network_failed"
assert_not_contains "$timeout_json" "delay-token" "test timeout --json does not leak token"

# ── 8b. x-lane header for local (http://) endpoints ──
# The local fleet gateway authenticates by the x-lane header + source IP, NOT the bearer token,
# so the probe must carry x-lane for local endpoints (lane = AUTOPILOT_LANE, else "autopilot").
# A second fake, shaped like that gateway: 401 unless x-lane is the lane it expects.
LANE_JS="$WORK/lane_server.js"
LANE_PORT_FILE="$WORK/lane-port.txt"
LANE_SEEN="$WORK/lane-seen.txt"
: > "$LANE_SEEN"
cat > "$LANE_JS" <<'EOF'
const http = require('http');
const fs = require('fs');
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const lane = req.headers['x-lane'];
  fs.appendFileSync(process.argv[3], `x-lane=${lane === undefined ? '<absent>' : lane}\n`);
  let want = 'autopilot';
  if (url.pathname === '/laney/v1/messages') want = 'my_lane_42';
  if (url.pathname === '/always401/v1/messages') want = null; // always refused, header or not
  if (want !== null && lane === want) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'OK' }] }));
  } else {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'x-lane refused' } }));
  }
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[2], String(server.address().port)));
EOF

node "$LANE_JS" "$LANE_PORT_FILE" "$LANE_SEEN" &
LANE_PID=$!
for i in {1..30}; do
  if [ -f "$LANE_PORT_FILE" ]; then break; fi
  sleep 0.1
done
LANE_PORT="$(cat "$LANE_PORT_FILE")"
# Extend the EXIT trap to reap the second server (keep chaining cleanup_test_tmp)
trap 'kill $STUB_PID $LANE_PID 2>/dev/null; rm -rf "$WORK"; cleanup_test_tmp' EXIT

printf 'lane-token' | run set lanedef --url "http://127.0.0.1:$LANE_PORT" --token-stdin >/dev/null
printf 'lane-token' | run set laneovr --url "http://127.0.0.1:$LANE_PORT/laney" --token-stdin >/dev/null
printf 'lane-token' | run set lane401 --url "http://127.0.0.1:$LANE_PORT/always401" --token-stdin >/dev/null

# (a) gateway 401s unless x-lane is present: with AUTOPILOT_LANE unset the probe carries the
# default lane "autopilot" and passes — this case is RED if the x-lane line is removed.
: > "$LANE_SEEN"
lanedef_out="$(run test lanedef 2>&1)"; ec=$?
assert_exit_code "$ec" 0 "x-lane: local endpoint with the default lane exits 0 (probe carried x-lane)"
assert_contains "$lanedef_out" "ok" "x-lane: default-lane probe replies ok"
assert_contains "$(cat "$LANE_SEEN")" 'x-lane=autopilot' "x-lane: default lane value observed on the wire"

# AUTOPILOT_LANE override: the header carries exactly the configured lane, and the value never
# appears in the command output. (export: run() execs `env … node`, which only sees exported vars.)
: > "$LANE_SEEN"
laneovr_out="$( ( export AUTOPILOT_LANE=my_lane_42; run test laneovr ) 2>&1 )"; ec=$?
assert_exit_code "$ec" 0 "x-lane: AUTOPILOT_LANE override exits 0"
assert_contains "$(cat "$LANE_SEEN")" 'x-lane=my_lane_42' "x-lane: override lane value observed on the wire"
assert_not_contains "$laneovr_out" 'my_lane_42' "x-lane: lane value is never printed in the output"

# (b) gateway that ALWAYS 401s (valid header or not) -> auth_failed, rc 1; --json keeps its shape.
lane401_out="$(run test lane401 2>&1)"; ec=$?
assert_exit_code "$ec" 1 "x-lane: always-401 gateway exits 1"
assert_contains "$lane401_out" "auth_failed" "x-lane: always-401 prints auth_failed"
lane401_json="$(run test lane401 --json 2>&1)"; ec=$?
assert_exit_code "$ec" 1 "x-lane: always-401 --json exits 1"
assert_contains "$lane401_json" '"outcome":"auth_failed"' "x-lane: always-401 --json keeps its shape"

# (c) unreachable port -> network_failed, rc 1. Free port: bind, record, close, then probe it.
DEAD_PORT="$(node -e 'const s=require("net").createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port); s.close();});')"
printf 'lane-token' | run set lanedead --url "http://127.0.0.1:$DEAD_PORT" --token-stdin >/dev/null
lanedead_out="$(run test lanedead 2>&1)"; ec=$?
assert_exit_code "$ec" 1 "x-lane: unreachable port exits 1"
assert_contains "$lanedead_out" "network_failed" "x-lane: unreachable prints network_failed"

# a set-but-invalid AUTOPILOT_LANE is refused (rc 2) WITHOUT echoing the value — the same
# refuse-don't-fall-back rule as dispatch-hetero's lane check (an https endpoint never needs
# the lane, so the refusal only applies where the header would actually be sent).
badlane_out="$( ( export AUTOPILOT_LANE='bad lane value'; run test lanedef ) 2>&1 )"; ec=$?
assert_exit_code "$ec" 2 "x-lane: invalid AUTOPILOT_LANE is refused (exit 2)"
assert_contains "$badlane_out" 'AUTOPILOT_LANE' "x-lane: refusal names the variable"
assert_not_contains "$badlane_out" 'bad lane value' "x-lane: refusal does not echo the invalid value"

# ── 9. repo-keying UX notes assertions ──

# Test `which` shows repo_key_source in both modes:
# Mode A: with remote (already set origin url in REPO above)
wj_remote_json="$(cd "$REPO" && env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$BASE" node "$CLI" endpoints which --json 2>&1)"
assert_contains "$wj_remote_json" '"repo_key_source":"remote"' "which --json remote mode contains repo_key_source:remote"

# Mode B: without remote (create a new repo under $WORK/noremote, no origin)
NOREMOTE="$WORK/noremote"; mkdir -p "$NOREMOTE/.claude"
git -C "$NOREMOTE" init -q >/dev/null 2>&1
wj_noremote="$(cd "$NOREMOTE" && env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$BASE" node "$CLI" endpoints which 2>&1)"
assert_contains "$wj_noremote" "Warning: repo-key is path-fallback" "which non-json fallback mode prints path-fallback warning"
wj_noremote_json="$(cd "$NOREMOTE" && env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$BASE" node "$CLI" endpoints which --json 2>&1)"
assert_contains "$wj_noremote_json" '"repo_key_source":"path-fallback"' "which --json fallback mode contains repo_key_source:path-fallback"

# Test `set --repo` warning when no remote
set_warn_out="$(cd "$NOREMOTE" && printf 'noremote-token' | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$BASE" node "$CLI" endpoints set mm --url https://m --token-stdin --repo 2>&1)"
assert_contains "$set_warn_out" "Warning: repo has no git remote. Overlay is keyed to the checkout PATH" "set --repo prints warning when no remote"

# ── 10. --transport plaintext-private (v2.35.11) ──
# private http WITHOUT the flag is refused at write time, with a pointer to the flag
pt_refused="$(run set lan --url http://192.168.1.7:8001 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "set private http without --transport exits 2"
assert_contains "$pt_refused" 'plaintext-private' "refusal names the opt-in flag"
# WITH the flag: written, warned, disclosed in list/which/doctor
pt_out="$(printf 'placeholder' | run set lan --url http://192.168.1.7:8001 --token-stdin --transport plaintext-private 2>&1)"; ec=$?
assert_exit_code "$ec" 0 "set --transport plaintext-private exits 0"
assert_contains "$pt_out" 'Warning: plaintext-private' "set warns about plaintext"
assert_contains "$pt_out" 'LAN_TRANSPORT' "set reports the _TRANSPORT key"
grep -q '^AUTOPILOT_ENDPOINT_LAN_TRANSPORT=plaintext-private$' "$BASE" && assert_eq ok ok "_TRANSPORT line written" || fail "_TRANSPORT line missing in $BASE"
pt_list="$(run list --json 2>&1)"
assert_contains "$pt_list" '"name":"lan"' "list shows lan"
assert_contains "$pt_list" '"transport":"plaintext-private"' "list --json discloses transport"
pt_list_txt="$(run list 2>&1)"
assert_contains "$pt_list_txt" 'transport=PLAINTEXT-PRIVATE' "list text discloses transport loudly"
pt_doc="$(run doctor 2>&1)"
assert_contains "$pt_doc" 'lan: transport=plaintext-private' "doctor surfaces the plaintext endpoint"
# the flag does NOT open hostnames or public addresses at write time either
for u in http://cuda.local:8001 http://8.8.8.8:1 http://172.32.0.1 http://172.016.0.1 http://010.0.0.1 'http://[fc00:]' 'http://[fd12:::1]' 'http://[fd12::1%25eth0]'; do
  bad="$(run set lan2 --url "$u" --transport plaintext-private 2>&1)"; ec=$?
  assert_exit_code "$ec" 2 "set --transport plaintext-private refuses $u"
  assert_contains "$bad" 'PRIVATE-RANGE IP LITERAL' "refusal of $u explains the literal rule"
done
bad="$(run set lan3 --url https://x.example --transport yolo 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "set rejects an unknown --transport value"
# --transport may precede --url (validation runs after the whole argv is read)
pt_order="$(run set lan4 --transport plaintext-private --url http://10.0.0.9 2>&1)"; ec=$?
assert_exit_code "$ec" 0 "set accepts --transport before --url"

# ── 11. doctor: a tokenless plaintext-private local endpoint is healthy; a URL without TOKEN otherwise is half-set ──
# RED before fix/endpoints-model-key: doctor exited 1 with "glm_local: token missing" for the tokenless local service.
B11="$WORK/doc11.env"
printf 'AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://127.0.0.1:8010/v1\nAUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private\nAUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL=GLM-5.3-Flash-NVFP4\n' > "$B11"; chmod 600 "$B11"
d11="$(env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$B11" node "$CLI" endpoints doctor 2>&1)"; ec=$?
assert_exit_code "$ec" 0 "doctor: tokenless plaintext-private local endpoint is healthy"
assert_contains "$d11" 'glm_local: no token — tokenless local endpoint' "doctor names the tokenless local endpoint"
printf 'AUTOPILOT_ENDPOINT_HALF_URL=https://half.example\n' >> "$B11"
d11b="$(env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$B11" node "$CLI" endpoints doctor 2>&1)"; ec=$?
assert_exit_code "$ec" 1 "doctor: a TLS URL without TOKEN still fails"
assert_contains "$d11b" 'half: token missing (half-set: URL without TOKEN)' "doctor calls a URL without TOKEN half-set"

# ── 12. write-owner check before set touches the base endpoints file ──
file_hash() { cksum "$1" | awk '{print $1 ":" $2}'; }
file_mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null; }
file_mtime() { stat -c '%y' "$1" 2>/dev/null || stat -f '%Sm' "$1" 2>/dev/null; }

refuse_one() {
  local label="$1" owner="$2" b="$WORK/refuse-$1.env" want="$3"
  printf 'AUTOPILOT_ENDPOINT_KEEP_URL=https://keep.example\n' > "$b"
  chmod 640 "$b"
  touch -t 200101010000 "$b"
  local before_hash before_mode before_mtime ec
  before_hash="$(file_hash "$b")"; before_mode="$(file_mode "$b")"; before_mtime="$(file_mtime "$b")"
  printf 'sekret-refuse-TOKEN' | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$b" FAKE_FLEET_JSON="{\"owner\":\"$owner\"}" node "$CLI" endpoints set newep --url https://new.example --token-stdin >"$WORK/refuse.out" 2>"$WORK/refuse.err"; ec=$?
  assert_exit_code "$ec" 9 "$label: refused owner exits 9"
  assert_eq 'ERROR: endpoints set refused: this file is written by '"$want" "$(cat "$WORK/refuse.err")" "$label: exact refusal line"
  assert_eq '' "$(cat "$WORK/refuse.out")" "$label: stdout empty on refusal"
  assert_eq "$before_hash" "$(file_hash "$b")" "$label: file bytes unchanged"
  assert_eq "$before_mode" "$(file_mode "$b")" "$label: file mode unchanged"
  assert_eq "$before_mtime" "$(file_mtime "$b")" "$label: file mtime unchanged"
  if ls "$b".tmp-* >/dev/null 2>&1; then fail "$label: refusal left a temp file"; else assert_eq ok ok "$label: no temp file"; fi
  assert_not_contains "$(cat "$WORK/refuse.out")$(cat "$WORK/refuse.err")" 'sekret-refuse-TOKEN' "$label: token not printed"
}

refuse_one hangar hangar/endpoint-transition hangar/endpoint-transition
refuse_one courier courier/config-apply courier/config-apply

# unknown owner is refused; control/unsafe characters never reach stderr
ref_b="$WORK/refuse-unknown.env"
printf 'AUTOPILOT_ENDPOINT_KEEP_URL=https://keep.example\n' > "$ref_b"
printf 'sekret-refuse-TOKEN' | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$ref_b" FAKE_FLEET_JSON='{"owner":"weird/writer\u0007\u001b[31mX"}' node "$CLI" endpoints set newep --url https://new.example --token-stdin >"$WORK/refuse.out" 2>"$WORK/refuse.err"; ec=$?
assert_exit_code "$ec" 9 "unknown owner exits 9"
assert_eq 'ERROR: endpoints set refused: this file is written by weird/writer31mX' "$(cat "$WORK/refuse.err")" "unknown owner sanitized and named"
if LC_ALL=C grep -q '[[:cntrl:]]' "$WORK/refuse.err"; then fail "refusal line contains a control character"; else assert_eq ok ok "refusal line has no control characters"; fi
# over-long owner is capped at 80 characters
long_owner="$(printf 'a%.0s' $(seq 1 100))"
printf 't' | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$WORK/refuse-long.env" FAKE_FLEET_JSON="{\"owner\":\"$long_owner\"}" node "$CLI" endpoints set newep --url https://new.example --token-stdin >/dev/null 2>"$WORK/refuse-long.err"; ec=$?
assert_exit_code "$ec" 9 "long unknown owner exits 9"
assert_eq "ERROR: endpoints set refused: this file is written by $(printf 'a%.0s' $(seq 1 80))" "$(cat "$WORK/refuse-long.err")" "owner name truncated to 80 chars"

# owner none / autopilot / autopilot/* writes exactly as before
allow_one() {
  local label="$1" owner="$2" b="$WORK/allow-$1.env" ec
  rm -f "$b"
  printf 'fake-allow-TOKEN' | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$b" FAKE_FLEET_JSON="{\"owner\":\"$owner\"}" node "$CLI" endpoints set testep --url https://allow.example --token-stdin >"$WORK/allow.out" 2>"$WORK/allow.err"; ec=$?
  assert_exit_code "$ec" 0 "$label: allowed owner exits 0"
  assert_eq "endpoints: set TESTEP_URL, TESTEP_TOKEN in $b (mode 600)" "$(cat "$WORK/allow.out")" "$label: output unchanged"
  assert_eq '' "$(cat "$WORK/allow.err")" "$label: stderr empty"
  grep -q '^AUTOPILOT_ENDPOINT_TESTEP_URL=https://allow.example$' "$b" && assert_eq ok ok "$label: url written" || fail "$label: url missing"
  grep -q '^AUTOPILOT_ENDPOINT_TESTEP_TOKEN=fake-allow-TOKEN$' "$b" && assert_eq ok ok "$label: token written" || fail "$label: token missing"
}
allow_one none none
allow_one autopilot-prefix autopilot/endpoints
allow_one autopilot-exact autopilot

# unreadable owner query: write anyway, exit 0, one fixed warning line
warn_one() {
  local label="$1" reason="$2"; shift 2
  local b="$WORK/warn-$label.env" ec
  rm -f "$b"
  printf 'fake-warn-TOKEN' | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$b" "$@" node "$CLI" endpoints set testep --url https://warn.example --token-stdin >"$WORK/warn.out" 2>"$WORK/warn.err"; ec=$?
  assert_exit_code "$ec" 0 "$label: still writes (exit 0)"
  assert_eq "Warning: endpoints set: could not read who writes this file ($reason); writing anyway" "$(cat "$WORK/warn.err")" "$label: exact warning line"
  assert_eq "endpoints: set TESTEP_URL, TESTEP_TOKEN in $b (mode 600)" "$(cat "$WORK/warn.out")" "$label: stdout unchanged"
  grep -q '^AUTOPILOT_ENDPOINT_TESTEP_URL=https://warn.example$' "$b" && assert_eq ok ok "$label: url written" || fail "$label: url missing"
  assert_not_contains "$(cat "$WORK/warn.out")$(cat "$WORK/warn.err")" 'fake-warn-TOKEN' "$label: token not printed"
}
warn_one missing fleet_missing AUTOPILOT_FLEET_BIN="$WORK/no-such-fleet"
warn_one timeout timeout FAKE_FLEET_SLEEP=6
warn_one nonzero exit_nonzero FAKE_FLEET_EXIT=3
warn_one badjson bad_json FAKE_FLEET_RAW='not-json{'
warn_one noowner no_owner_field FAKE_FLEET_JSON='{}'
warn_one unreadable unreadable FAKE_FLEET_JSON='{"owner":"unreadable"}'

# --repo overlay has no owner registry: query must not run
printf '0\n' > "$FAKE_FLEET_LOG"
( cd "$REPO" && printf 'repo-token' | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$BASE" node "$CLI" endpoints set mm2 --url https://m2 --token-stdin --repo ) >/dev/null 2>&1
assert_exit_code "$?" 0 "set --repo still succeeds"
assert_eq "0" "$(cat "$FAKE_FLEET_LOG")" "set --repo does not call owner query"

# token from stdin is never available to the query command and never printed
KEY='FAKE-KEY-STDIN-8d21'
rm -f "$FAKE_FLEET_STDIN"
printf '%s' "$KEY" | env HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$WORK/stdin-key.env" FAKE_FLEET_JSON='{"owner":"hangar/endpoint-transition"}' node "$CLI" endpoints set keyep --url https://key.example --token-stdin >"$WORK/key.out" 2>"$WORK/key.err"; ec=$?
assert_exit_code "$ec" 9 "stdin token with refused owner exits 9"
assert_eq '' "$(cat "$FAKE_FLEET_STDIN" 2>/dev/null)" "owner query stdin is empty"
assert_not_contains "$(cat "$WORK/key.out")$(cat "$WORK/key.err")" "$KEY" "stdin token never appears in output"
assert_file_absent "$WORK/stdin-key.env" "refusal did not create the file"

# every existing endpoint test above ran against the fake fleet, never the real one
assert_file_exists "$FAKE_FLEET_LOG" "fake fleet was used by the suite"
n_calls="$(cat "$FAKE_FLEET_LOG")"
[ "${n_calls:-0}" -gt 0 ] && assert_eq ok ok "fake fleet invocation count is $n_calls" || fail "fake fleet was never called"
assert_file_absent "$REAL_FLEET_LOG" "no fleet command reached PATH during the suite"

finalize_test
