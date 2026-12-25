#!/usr/bin/env bash
# Fleet-Task 01MAEC9WN3ZTB4RSVJZH0F7F47: an implementer dispatch with no --runner, --model or
# --endpoint takes the first published local engine (llmgw / glimmer-1.5) through the WHOLE of
# dispatch-hetero.sh. When every local candidate is full it switches to the published
# role_pools.implementer.cloud list (here the fake feed's first row is grok).
# Fake fleet, fake loopback gateway, stub claude / grok. No live service.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
TEST_NAME="dispatch-hetero-local-pool-engine"
SCRIPT="${DISPATCH_HETERO_SCRIPT:-$REPO_ROOT/scripts/dispatch-hetero.sh}"
# Nothing from the host's endpoints, seat, lane or home may reach the dispatch.
for __v in $(compgen -e | grep -E '^(AUTOPILOT_ENDPOINT_|AUTOPILOT_LOCAL_|AUTOPILOT_LANE$|FLEET_ADDRESS$|AUTOPILOT_FLEET_ADDRESS$|FLEET_MEMBER$|FLEET_SEAT$)' || true); do unset "$__v"; done; unset __v
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home/.autopilot"
mkdir -p "$AUTOPILOT_HOME" "$TEST_TMP/bin" "$TEST_TMP/session-mode" "$TEST_TMP/capabilities"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env" AUTOPILOT_FAST_ROOT=off
export AUTOPILOT_LOCAL_SLOT_RR_FILE="$TEST_TMP/rr.json"
export AUTOPILOT_GROK_PROBE=off AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$TEST_TMP/capabilities"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json" AUTOPILOT_PACE_FILE="$TEST_TMP/missing-pace.json"

PORT_FILE="$TEST_TMP/gw.port"
MODE_FILE="$TEST_TMP/gw.mode"
printf 'ok\n' > "$MODE_FILE"
# The real gateway: 401 without x-lane, 503 when full.
node - "$PORT_FILE" "$MODE_FILE" <<'EOF_GW' >/dev/null 2>&1 &
const http = require('http'), fs = require('fs');
const [portFile, modeFile] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  req.resume();
  const code = fs.readFileSync(modeFile, 'utf8').trim() === 'full' ? 503 : (req.headers['x-lane'] ? 200 : 401);
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(code === 200 ? { data: [{ id: 'glimmer-1.5' }], input_tokens: 1 } : { error: 'no' }));
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
EOF_GW
GW_PID=$!
cleanup_pool_engine() {
  if [ "$BASHPID" = "$__TEST_TOP_BASHPID" ]; then kill "$GW_PID" 2>/dev/null || true; wait "$GW_PID" 2>/dev/null || true; fi
  cleanup_test_tmp
}
trap cleanup_pool_engine EXIT
for _i in $(seq 1 50); do [ -s "$PORT_FILE" ] && break; sleep 0.1; done

FLEET="$TEST_TMP/bin/fleet"
node - "$TEST_TMP/feed.json" "$(cat "$PORT_FILE")" <<'EOF_FEED'
const [out, port] = process.argv.slice(2);
const doc = { schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z',
  roles: { implementer: { cloud: [], local: ['glimmer-1.5'] } }, engine_rules: [],
  local_engines: [{ id: 'glimmer-1.5', model: 'glimmer-1.5', state: 'ok', max_concurrency: 39, free: 12,
    dispatch: { endpoint: 'llmgw', base_url: `http://127.0.0.1:${port}`, rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } }],
  role_pools: { implementer: { cloud: [{ runner: 'grok', model: 'grok-4.7', hint: 'published cloud implementer' }], local: [{ runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' }] } } };
require('fs').writeFileSync(out, JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload: JSON.stringify(doc) }] }));
EOF_FEED
cat > "$FLEET" <<EOF_FLEET
#!/bin/sh
case "\$1 \$2" in
  "feed show") cat "$TEST_TMP/feed.json" ;;
  "whoami "*) echo '{"address":"testns/build/lane--claude","courier":"build"}' ;;
  *) echo '{"status":"open"}' ;;
esac
EOF_FLEET
chmod +x "$FLEET"
export AUTOPILOT_FLEET_BIN="$FLEET" FLEET_BIN="$FLEET"
export AUTOPILOT_FLEET_TASK=01M99NQP8Z2JJ1959P3G58A98J

cat > "$TEST_TMP/bin/claude" <<'EOF_CLAUDE'
#!/usr/bin/bash
cat >/dev/null
printf 'local fixture\n' > local-result.txt
git add local-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub local change'
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF_CLAUDE
cat > "$TEST_TMP/bin/grok" <<'EOF_GROK'
#!/usr/bin/bash
printf 'grok fixture\n' > grok-result.txt
git add grok-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub grok change'
EOF_GROK
cat > "$TEST_TMP/bin/codex" <<'EOF_CODEX'
#!/usr/bin/bash
case "$*" in *"--version"*) echo 'codex-cli 9.9.9 (test stub)' ;; esac
exit 0
EOF_CODEX
chmod +x "$TEST_TMP/bin/claude" "$TEST_TMP/bin/grok" "$TEST_TMP/bin/codex"

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t
git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: %s\nWork-Class: 文件\nTask-Shape: from-scratch\nPlease make a tiny change.\n' "$AUTOPILOT_FLEET_TASK" > "$PROMPT"

# run_case <tag> [extra dispatch args...]
run_case() {
  local tag="$1"; shift
  local runs="$TEST_TMP/runs-$tag"; mkdir -p "$runs"
  CASE_EXIT=0
  (cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --codex-bin "$TEST_TMP/bin/codex" \
    --branch "feat/pool-$tag" --prompt-file "$PROMPT" "$@") \
    </dev/null >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err" || CASE_EXIT=$?
  CASE_OUT="$(cat "$TEST_TMP/$tag.out")"
  CASE_ERR="$(cat "$TEST_TMP/$tag.err")"
  CASE_MANIFEST="$(ls "$runs"/*.manifest.json 2>/dev/null | head -n 1)"
  if [ -n "${POOL_DEBUG:-}" ]; then
    echo "=== $tag rc=$CASE_EXIT"; cat "$TEST_TMP/$tag.out"; tail -n 30 "$TEST_TMP/$tag.err"; [ -z "$CASE_MANIFEST" ] || cat "$CASE_MANIFEST"
  fi
}
manifest_get() { node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const v=process.argv[2].split(".").reduce((a,k)=>a==null?a:a[k],o); process.stdout.write(v==null?"":String(v))' "$CASE_MANIFEST" "$1" 2>/dev/null; }

# (1) llmgw answers: the unpinned dispatch records glimmer-1.5 on llmgw.
# Only this case needs the seat address for the ctl-host check and its seat assertions.
FLEET_ADDRESS="testns/build/lane--claude" run_case pool --grok-bin "$TEST_TMP/bin/grok"
assert_eq "$CASE_EXIT" 0 'unpinned dispatch on the published engine exits 0'
assert_eq "$(manifest_get model)" glimmer-1.5 'manifest records the published model'
assert_eq "$(manifest_get endpoint)" llmgw 'manifest records the llmgw endpoint'
assert_not_contains "$CASE_OUT$CASE_ERR" MiniMax 'no MiniMax on the local path'
# The brief has no Lane line, so the seat comes from FLEET_ADDRESS (the full
# ns/courier/member address set above): manifest seat is the member, and the
# gateway saw x-lane=member (without it the 401 rule would have failed the run).
assert_eq "$(manifest_get seat)" lane--claude 'manifest seat derives from FLEET_ADDRESS'
assert_eq "$(manifest_get seat_source)" FLEET_ADDRESS 'manifest seat_source names FLEET_ADDRESS'
assert_eq "$(manifest_get lane)" '' 'manifest lane stays empty without AUTOPILOT_LANE or a brief Lane line'

# (1b) nothing names the seat: seat/seat_source are null, dispatch still completes.
printf 'ok\n' > "$MODE_FILE"
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT
run_case no-seat --grok-bin "$TEST_TMP/bin/grok"
assert_eq "$CASE_EXIT" 0 'no seat source: dispatch still exits 0'
assert_eq "$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(o.seat===null?"<null>":"<set>")' "$CASE_MANIFEST")" '<null>' 'no seat source: manifest seat is null'
assert_eq "$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(o.seat_source===null?"<null>":"<set>")' "$CASE_MANIFEST")" '<null>' 'no seat source: manifest seat_source is null'
assert_eq "$(manifest_get model)" glimmer-1.5 'no seat source: published engine still chosen (x-lane falls back to autopilot)'

# (2) every local candidate full: the published first cloud row (grok), with the reasons printed.
printf 'full\n' > "$MODE_FILE"
run_case full --grok-bin "$TEST_TMP/bin/grok"
assert_eq "$CASE_EXIT" 0 'all local full: the grok seat completes the dispatch'
assert_contains "$CASE_OUT" 'actual_engine: grok/grok-4.7' 'all local full: grok is stated'
assert_contains "$CASE_ERR" 'llmgw=http_503' 'all local full: the llmgw failure is printed'
assert_eq "$(manifest_get model)" grok-4.7 'all local full: manifest records grok'
assert_eq "$(manifest_get fell_back.to_rung)" grok/grok-4.7 'all local full: manifest records the switch'
assert_not_contains "$CASE_OUT$CASE_ERR" MiniMax 'all local full: no MiniMax named when not listed'

# (3) grok unusable too: engine_unavailable, non-zero.
run_case no-grok --grok-bin "$TEST_TMP/no-such-grok"
assert_eq "$CASE_EXIT" 1 'grok unusable: exit 1'
assert_contains "$CASE_OUT" 'engine_unavailable: grok/grok-4.7' 'grok unusable: stated'
assert_contains "$CASE_ERR" 'llmgw=http_503' 'grok unusable: the local reason is still printed'
assert_not_contains "$CASE_OUT$CASE_ERR" MiniMax 'grok unusable: no MiniMax named when not listed'

finalize_test
