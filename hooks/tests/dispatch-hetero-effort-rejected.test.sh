# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# dispatch-hetero-effort-rejected (Fleet-Task 01M9ZW6PNV19TX9EN455EVNZ7D).
# qwen_local's 27b gateway serves effort low|medium|xhigh only; `high` comes back as HTTP 500
# "Unexpected reasoning effort high. Supported: xhigh, medium, low". Three cases:
#   1. a 5xx whose body names the rejected effort classifies as effort_rejected — not
#      endpoint_unreachable — and the manifest error field carries the verbatim gateway line
#      (truncated to 300 chars) instead of the generic outcome text.
#   2. endpoint-probe.js reads the token from the resolver's token_file when the named env var
#      yields nothing (fake file in a temp dir, content fake-value), and never prints it.
#   3. cc-shim on qwen_local sends medium by default and preserves an explicit low effort.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
export AUTOPILOT_TEST_CN_GATE_OFF=1
# Case-1 hygiene: same sandbox as cloud-fallback.test.sh — stub fleet (never the real one), no
# real endpoints file, pre-probe off so the worker runs against a dead endpoint URL.
CF_FLEET="$TEST_TMP/fleet-open"
cat > "$CF_FLEET" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "whoami" ]; then
  echo '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
echo '{"status":"open"}'
EOF
chmod +x "$CF_FLEET"
export FLEET_BIN="$CF_FLEET" AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
export AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_GPU1_TOKEN="FAKE-token-not-real"
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'update repo file\n' > "$PROMPT"

last_json() {
  printf '%s\n' "$1" | grep '^{' | tail -n 1
}

manifest_for_json() {
  local run_id manifest i
  run_id="$(node -e 'const o = JSON.parse(process.argv[1]); process.stdout.write(typeof o.run_id === "string" ? o.run_id : "")' "$1")"
  [ -n "$run_id" ] || return 1
  manifest="$AUTOPILOT_DISPATCH_RUNS_DIR/$run_id.manifest.json"
  for ((i = 0; i < 50; i++)); do
    [ -f "$manifest" ] && { printf '%s\n' "$manifest"; return 0; }
    sleep 0.1
  done
  [ -f "$manifest" ] && printf '%s\n' "$manifest"
}

# --- case 1: 5xx naming the effort is effort_rejected; the verbatim line rides error ----------
STUB="$TEST_TMP/claude-effort-rejected"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
node -e 'process.stdout.write(JSON.stringify({type:"result",is_error:true,api_error_status:503,terminal_reason:"api_error",result:"API Error: 503 Unexpected reasoning effort high. Supported: xhigh, medium, low"})+"\n")'
exit 1
EOF
chmod +x "$STUB"
BINDIR="$TEST_TMP/bin-effort"
mkdir -p "$BINDIR"
ln -sfn "$STUB" "$BINDIR/claude"
OUT="$(cd "$SBX" && env PATH="$BINDIR:$PATH" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="FAKE-token-not-real" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini \
    --branch feat/effort-rejected --prompt-file "$PROMPT" --context-window off \
    --endpoint gpu1 2>&1 < /dev/null)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "case 1: dispatch emitted no JSON line"
node -e '
  const o = JSON.parse(process.argv[1]);
  if (o.error_category !== "effort_rejected") {
    console.error("error_category", JSON.stringify(o.error_category));
    process.exit(1);
  }
  const err = o.error || "";
  if (!err.includes("Unexpected reasoning effort high")) {
    console.error("error lacks the verbatim gateway line:", JSON.stringify(err));
    process.exit(1);
  }
  if (err.length > 300) { console.error("error longer than 300 chars:", err.length); process.exit(1); }
  if (err.includes("agent produced no commit")) {
    console.error("error kept the generic outcome text instead of the gateway line");
    process.exit(1);
  }
' "$JSON" || fail "case 1: 5xx + 'Unexpected reasoning effort high' is effort_rejected with the verbatim line in error"
MF="$(manifest_for_json "$JSON")"
[ -n "$MF" ] && [ -f "$MF" ] || fail "case 1: manifest missing"
node -e '
  const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (!String(o.error || "").includes("API Error: 503 Unexpected reasoning effort high. Supported: xhigh, medium, low")) process.exit(1);
' "$MF" || fail "case 1: manifest error must contain the gateway message"

# --- case 2: endpoint-probe.js reads the token from the resolver's token_file ------------------
# The probe resolves through <probe-dir>/../resolve-endpoint.sh, so the probe is copied
# byte-for-byte into a temp tree whose resolver is a fake that names a token FILE (the real
# resolver's JSON carries no token_file field; the fallback must work when one does). The env
# var the fake names stays UNSET, so the token can only come from the file.
PROBE_TREE="$TEST_TMP/probe-tree"
mkdir -p "$PROBE_TREE/lib"
cp "$REPO_ROOT/scripts/lib/endpoint-probe.js" "$PROBE_TREE/lib/endpoint-probe.js"
TOKEN_FILE="$TEST_TMP/probe-token"
printf 'fake-value\n' > "$TOKEN_FILE"   # trailing newline: trim() must strip it
HDR_FILE="$TEST_TMP/probe-headers.json"
PORT_FILE="$TEST_TMP/probe-srv.port"
cat > "$TEST_TMP/probe-server.js" <<'NODE'
const http = require('http');
const fs = require('fs');
const [portFile, hdrFile] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  fs.writeFileSync(hdrFile, JSON.stringify({
    auth: req.headers.authorization || '',
    key: req.headers['x-api-key'] || '',
  }));
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ object: 'list', data: [{ id: 'mini' }] }));
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
NODE
node "$TEST_TMP/probe-server.js" "$PORT_FILE" "$HDR_FILE" &
SRV_PID=$!
trap 'kill "$SRV_PID" 2>/dev/null || true; cleanup_test_tmp' EXIT
for _ in $(seq 1 50); do [ -s "$PORT_FILE" ] && break; sleep 0.1; done
SRV_PORT="$(cat "$PORT_FILE" 2>/dev/null)"
[ -n "$SRV_PORT" ] || fail "case 2: fake endpoint server did not start"
cat > "$PROBE_TREE/resolve-endpoint.sh" <<EOF
#!/usr/bin/env bash
printf '{"name":"fake","base_url":"http://127.0.0.1:$SRV_PORT","base_url_source":"env","token_env":"AUTOPILOT_ENDPOINT_FAKE_TOKEN","token_present":true,"token_source":"file","token_file_error":"","token_file":"$TOKEN_FILE","url_safe":true,"transport_security":"loopback","ready":true,"missing":[],"source":"autopilot-namespace"}\n'
EOF
chmod +x "$PROBE_TREE/resolve-endpoint.sh"
unset AUTOPILOT_ENDPOINT_FAKE_TOKEN 2>/dev/null || true
PROBE_OUT="$(env -u AUTOPILOT_ENDPOINT_FAKE_TOKEN \
  node "$PROBE_TREE/lib/endpoint-probe.js" --endpoint fake --model mini 2>"$TEST_TMP/probe-stderr")"
[ -n "$PROBE_OUT" ] || fail "case 2: probe printed no JSON line"
node -e '
  const o = JSON.parse(process.argv[1]);
  if (o.decision !== "ok") { console.error("probe decision", o.decision, JSON.stringify(o.reason)); process.exit(1); }
' "$PROBE_OUT" || fail "case 2: probe did not answer ok against the fake endpoint"
node -e '
  const h = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (h.auth !== "Bearer fake-value") { console.error("authorization", JSON.stringify(h.auth)); process.exit(1); }
  if (h.key !== "fake-value") { console.error("x-api-key", JSON.stringify(h.key)); process.exit(1); }
' "$HDR_FILE" || fail "case 2: the token came from token_file, trimmed, on both auth headers"
assert_not_contains "$PROBE_OUT" "fake-value" "case 2: the probe never prints the token"
assert_not_contains "$(cat "$TEST_TMP/probe-stderr")" "fake-value" "case 2: stderr never prints the token"

# --- case 3: qwen_local default and explicit effort ------------------------------------------
# qwen_local now implies --sandbox bwrap (dispatch-hetero.sh:8536-8538, sealed exam sandbox);
# a host that cannot create a namespace (nested bwrap blocked) makes every case-3 dispatch
# precondition_fail before the worker runs, so the effort assertions cannot be exercised at
# all. Probe the same --unshare-net capability the seal needs and fail case 3 only
# (cases 1-2 above already ran); an unrun case 3 is not a pass, so record it with
# fail() before finalize_test — a bare finalize_test here would exit 0.
if ! command -v bwrap >/dev/null 2>&1 \
   || ! bwrap --die-with-parent --unshare-net --unshare-pid --ro-bind / / --dev /dev --proc /proc -- true >/dev/null 2>&1; then
  fail "case 3: bwrap --unshare-net cannot start on this host (namespace creation blocked); qwen_local effort cases not run — not a pass"
  finalize_test
fi
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
echo ok > effort-result.txt
git add effort-result.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: effort fixture"
printf '{"type":"result","is_error":false,"result":"done"}\n'
EOF
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="FAKE-token-not-real"
for expected in medium low; do
  effort_args=()
  [ "$expected" = medium ] || effort_args=(--effort low)
  OUT="$(cd "$SBX" && env PATH="$BINDIR:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model qwen-local \
    --branch "feat/effort-$expected" --prompt-file "$PROMPT" --context-window off \
    --endpoint qwen_local "${effort_args[@]}" 2>&1 < /dev/null)"
  JSON="$(last_json "$OUT")"
  [ -n "$JSON" ] || fail "case 3: $expected dispatch emitted no JSON line"
  MF="$(manifest_for_json "$JSON")"
  [ -n "$MF" ] && [ -f "$MF" ] || fail "case 3: $expected manifest missing"
  node -e '
    const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (o.effort !== process.argv[2]) { console.error("effort", JSON.stringify(o.effort)); process.exit(1); }
  ' "$MF" "$expected" || fail "case 3: expected effort $expected"
done

finalize_test
