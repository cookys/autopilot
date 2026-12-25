#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# dispatch-hetero-sandbox-hide.test.sh — bwrap sandbox hides three extra credential
# path classes (endpoint credentials dir, user ~/.ssh, lane token dir) and endpoint
# unavailability fails closed by default unless --allow-cloud-fallback or
# AUTOPILOT_ALLOW_CLOUD_FALLBACK=1 is explicitly supplied.
# Uses only temporary HOME and fake directories; never reads real ~/.claude, ~/.ssh,
# ~/.autopilot, or endpoints.env.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"

# Extract current_runner_name + sandbox_setup (same contract as dispatch-hetero-cursor-sandbox-bind.test.sh)
FNS="$TEST_TMP/sandbox-fns.sh"
: > "$FNS"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$FNS"
done
grep -q '^sandbox_setup() {' "$FNS" || fail "could not extract sandbox_setup"

# Fake HOME and fake credential trees (no real secrets or host paths)
FAKE_HOME="$TEST_TMP/fake-home"
CUSTOM_EP_DIR="$TEST_TMP/custom-ep-dir"
CUSTOM_LANE_DIR="$TEST_TMP/custom-lane-tokens"
WT_DIR="$TEST_TMP/wt-sandbox"
mkdir -p \
  "$FAKE_HOME/.claude" \
  "$FAKE_HOME/.autopilot" \
  "$FAKE_HOME/.ssh" \
  "$FAKE_HOME/.config/local-llm-gateway/tokens" \
  "$CUSTOM_EP_DIR" \
  "$CUSTOM_LANE_DIR" \
  "$WT_DIR"

EP_DEFAULT_FILE="$FAKE_HOME/.autopilot/endpoints.env"
EP_CUSTOM_FILE="$CUSTOM_EP_DIR/endpoints.env"
SSH_KEY_FILE="$FAKE_HOME/.ssh/id_fake_sentinel"
LANE_DEFAULT_FILE="$FAKE_HOME/.config/local-llm-gateway/tokens/autopilot"
LANE_CUSTOM_FILE="$CUSTOM_LANE_DIR/autopilot"

printf 'FAKE_EP_DEFAULT_SENTINEL\n' > "$EP_DEFAULT_FILE"; chmod 600 "$EP_DEFAULT_FILE"
printf 'FAKE_EP_CUSTOM_SENTINEL\n' > "$EP_CUSTOM_FILE"; chmod 600 "$EP_CUSTOM_FILE"
printf 'FAKE_SSH_SENTINEL\n' > "$SSH_KEY_FILE"; chmod 600 "$SSH_KEY_FILE"
printf 'FAKE_LANE_DEFAULT_SENTINEL\n' > "$LANE_DEFAULT_FILE"; chmod 600 "$LANE_DEFAULT_FILE"
printf 'FAKE_LANE_CUSTOM_SENTINEL\n' > "$LANE_CUSTOM_FILE"; chmod 600 "$LANE_CUSTOM_FILE"

# Simulate bwrap mount overlays on SANDBOX_ARGV and report whether target file is READABLE or BLOCKED.
CHECK_MASK_JS="$TEST_TMP/check-mask.js"
cat > "$CHECK_MASK_JS" <<'NODE'
const fs = require('fs');
const path = require('path');
const [argvFile, sandboxTmp, targetPath] = process.argv.slice(2);
const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter((x, i, a) => !(i === a.length - 1 && x === ''));
const emptyDir = path.resolve(sandboxTmp, 'empty');
const target = path.resolve(targetPath);

function covers(mountDest, p) {
  const d = path.resolve(mountDest);
  return p === d || p.startsWith(d === '/' ? '/' : d + '/');
}

// Start from --ro-bind / / => readable unless overlaid with empty dir or /dev/null
let state = 'READABLE';
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--') break;
  if ((a === '--ro-bind' || a === '--bind') && i + 2 < argv.length) {
    const src = path.resolve(argv[i + 1]);
    const dst = path.resolve(argv[i + 2]);
    if (covers(dst, target)) {
      if (src === emptyDir || src === '/dev/null') {
        state = 'BLOCKED';
      } else if (dst !== '/') {
        state = 'READABLE';
      }
    }
    i += 2;
  } else if (a === '--tmpfs' && i + 1 < argv.length) {
    const dst = path.resolve(argv[i + 1]);
    if (covers(dst, target)) state = 'BLOCKED';
    i += 1;
  }
}
process.stdout.write(state);
NODE

run_sandbox_setup() {
  local out_argv="$1" out_tmp="$2" ep_env="${3:-}" gw_dir="${4:-}"
  (
    export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
    if [ -n "$ep_env" ]; then
      export AUTOPILOT_ENDPOINTS_ENV="$ep_env"
    else
      unset AUTOPILOT_ENDPOINTS_ENV
    fi
    if [ -n "$gw_dir" ]; then
      export AUTOPILOT_GATEWAY_TOKEN_DIR="$gw_dir"
    else
      unset AUTOPILOT_GATEWAY_TOKEN_DIR
    fi
    . "$FNS"
    sandbox_setup || exit 9
    printf '%s\0' "${SANDBOX_ARGV[@]}" > "$out_argv"
    printf '%s' "$SANDBOX_TMP" > "$out_tmp"
    rm -rf "$SANDBOX_TMP"
  )
}

# --- Part 1: Three negative controls via sandbox_setup SANDBOX_ARGV ---
ARGV_DEF="$TEST_TMP/argv-default.bin"
TMP_DEF="$TEST_TMP/tmp-default.txt"
run_sandbox_setup "$ARGV_DEF" "$TMP_DEF" "" "" || fail "sandbox_setup (default paths) failed"
SBX_TMP_DEF="$(cat "$TMP_DEF")"

assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_DEF" "$SBX_TMP_DEF" "$EP_DEFAULT_FILE")" "BLOCKED" \
  "NC1 (default): endpoint credentials dir ($FAKE_HOME/.autopilot/endpoints.env) is blocked in sandbox"
assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_DEF" "$SBX_TMP_DEF" "$SSH_KEY_FILE")" "BLOCKED" \
  "NC2: user ssh dir ($FAKE_HOME/.ssh/id_fake_sentinel) is blocked in sandbox"
assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_DEF" "$SBX_TMP_DEF" "$LANE_DEFAULT_FILE")" "BLOCKED" \
  "NC3 (default): lane token dir ($FAKE_HOME/.config/local-llm-gateway/tokens/autopilot) is blocked in sandbox"
assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_DEF" "$SBX_TMP_DEF" "$WT_DIR/some-file.txt")" "READABLE" \
  "positive control: worktree remains accessible inside sandbox"

# Custom env overrides (AUTOPILOT_ENDPOINTS_ENV + AUTOPILOT_GATEWAY_TOKEN_DIR)
ARGV_CUST="$TEST_TMP/argv-custom.bin"
TMP_CUST="$TEST_TMP/tmp-custom.txt"
run_sandbox_setup "$ARGV_CUST" "$TMP_CUST" "$EP_CUSTOM_FILE" "$CUSTOM_LANE_DIR" || fail "sandbox_setup (custom paths) failed"
SBX_TMP_CUST="$(cat "$TMP_CUST")"

assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_CUST" "$SBX_TMP_CUST" "$EP_CUSTOM_FILE")" "BLOCKED" \
  "NC1 (custom AUTOPILOT_ENDPOINTS_ENV): custom endpoint dir is blocked in sandbox"
assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_CUST" "$SBX_TMP_CUST" "$EP_DEFAULT_FILE")" "BLOCKED" \
  "NC1 (custom override): default $FAKE_HOME/.autopilot still blocked in sandbox"
assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_CUST" "$SBX_TMP_CUST" "$LANE_CUSTOM_FILE")" "BLOCKED" \
  "NC3 (custom AUTOPILOT_GATEWAY_TOKEN_DIR): custom lane token dir is blocked in sandbox"
assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_CUST" "$SBX_TMP_CUST" "$LANE_DEFAULT_FILE")" "BLOCKED" \
  "NC3 (custom override): default lane token dir still blocked in sandbox"

# Protected-ancestor safety: AUTOPILOT_ENDPOINTS_ENV sitting directly in $TEST_TMP (ancestor of $WT_DIR)
EP_IN_TESTTMP="$TEST_TMP/no-endpoints.env"
printf 'FAKE_PROTECTED_PARENT_EP\n' > "$EP_IN_TESTTMP"; chmod 600 "$EP_IN_TESTTMP"
ARGV_PROT="$TEST_TMP/argv-prot.bin"
TMP_PROT="$TEST_TMP/tmp-prot.txt"
run_sandbox_setup "$ARGV_PROT" "$TMP_PROT" "$EP_IN_TESTTMP" "" || fail "sandbox_setup (protected ancestor) failed"
SBX_TMP_PROT="$(cat "$TMP_PROT")"
assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_PROT" "$SBX_TMP_PROT" "$EP_IN_TESTTMP")" "BLOCKED" \
  "protected ancestor: endpoints file itself is still masked via /dev/null"
assert_eq "$(node "$CHECK_MASK_JS" "$ARGV_PROT" "$SBX_TMP_PROT" "$WT_DIR/some-file.txt")" "READABLE" \
  "protected ancestor: worktree under $TEST_TMP is NOT masked"

# --- Part 2: Endpoint unavailable default fail-closed vs explicit opt-in ---
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH REVIEW_LOOP_CONFIG_OVERRIDE \
  AUTOPILOT_QUALIFICATION_OVERRIDE AUTOPILOT_HETERO_FELL_BACK AUTOPILOT_HETERO_FELL_BACK_JSON \
  AUTOPILOT_ALLOW_CLOUD_FALLBACK AUTOPILOT_PACE_FILE ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN \
  ANTHROPIC_API_KEY 2>/dev/null || true

export AUTOPILOT_PACE_FILE=/nonexistent/autopilot-test-no-pace.json
export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_PREPROBE=on
export AUTOPILOT_ENDPOINT_GPU1_TOKEN="fake-token-not-real"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

SRV_JS="$TEST_TMP/busy-srv.js"
cat > "$SRV_JS" <<'NODE'
const http = require('http');
const fs = require('fs');
const [portFile] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
  res.end('{"error":"busy"}');
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
NODE
PORT_FILE="$TEST_TMP/busy.port"
node "$SRV_JS" "$PORT_FILE" &
SRV_PID=$!
trap 'kill "$SRV_PID" 2>/dev/null; cleanup_test_tmp' EXIT
for _ in $(seq 1 50); do [ -s "$PORT_FILE" ] && break; sleep 0.1; done
BUSY_PORT="$(cat "$PORT_FILE")"
[ -n "$BUSY_PORT" ] || fail "busy server did not start"
DEAD_PORT="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nupdate repo file\n' > "$PROMPT"
WTS="$TEST_TMP/wts"; mkdir -p "$WTS"
BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
AGY_MARKER="$TEST_TMP/agy.called"
CLAUDE_MARKER="$TEST_TMP/claude.called"

cat > "$BINDIR/bwrap" <<'EOS'
#!/usr/bin/env bash
sep=0
for ((i=1; i<=$#; i++)); do [ "${!i}" = "--" ] && sep=$i; done
[ "$sep" -eq 0 ] && exit 0
shift "$sep"
exec "$@"
EOS
cat > "$BINDIR/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
echo 1 >> "$CLAUDE_MARKER"
echo edited >> sandbox-edit.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
cat > "$BINDIR/agy" <<EOS
#!/usr/bin/env bash
case "\${*}" in *--input-format*) cat >/dev/null ;; esac
echo 1 >> "$AGY_MARKER"
echo edited >> sandbox-edit.txt
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
EOS
chmod +x "$BINDIR/bwrap" "$BINDIR/claude" "$BINDIR/agy"
make_agy_stub_versioned "$BINDIR/agy"

CFG_FB="$TEST_TMP/cfg-fb.md"
printf -- '- on_engine_unavailable: cloud-fallback\n- cloud_fallback_rung: gemini-4-carbon-high/high@agy\n' > "$CFG_FB"

jget() {
  node -e 'let v=JSON.parse(process.argv[1]); for (const k of process.argv[2].split(".")) v = v == null ? v : v[k]; console.log(v === null || v === undefined ? "null" : String(v));' "$1" "$2"
}
result_line() {
  node -e '
const s = require("fs").readFileSync(process.argv[1], "utf8");
let best = "";
for (const line of s.split("\n")) {
  const t = line.trim();
  if (!t.startsWith("{")) continue;
  try { const o = JSON.parse(t); if (o && typeof o === "object" && !Array.isArray(o) && "status" in o) best = t; } catch {}
}
process.stdout.write(best);
' "$1"
}

run_ep_case() {
  local tag="$1" port="$2" env_allow="$3"
  shift 3
  local cap="$TEST_TMP/cap-$tag" runs="$TEST_TMP/runs-$tag" out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag"
  mkdir -p "$cap" "$runs"
  seed_dogfood_implementer_pin "$cap" >/dev/null
  rm -f "$AGY_MARKER" "$CLAUDE_MARKER"
  CASE_RC=0
  (cd "$SBX" && timeout 90 env PATH="$BINDIR:$PATH" HOME="$FAKE_HOME" \
      AUTOPILOT_ENDPOINTS_ENV="$EP_IN_TESTTMP" \
      AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:${port}" \
      AUTOPILOT_ALLOW_CLOUD_FALLBACK="$env_allow" \
      ENGINE_CAPABILITY_DIR="$cap" \
      REVIEW_LOOP_CONFIG_OVERRIDE="$CFG_FB" \
      AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign \
      --runner cc-shim --model mini --effort high \
      --branch "feat/ep-$tag" --prompt-file "$PROMPT" --context-window off \
      --endpoint gpu1 --sandbox bwrap --worktree-parent "$WTS" \
      "$@" >"$out" 2>"$err" < /dev/null) || CASE_RC=$?
  CASE_ERR="$(cat "$err" 2>/dev/null || true)"
  CASE_JSON="$(result_line "$out")"
}

# 2a: Default (no flag, no env) + busy endpoint -> exit 1, engine_unavailable, no cloud fallback
run_ep_case default_busy "$BUSY_PORT" ""
assert_eq "$CASE_RC" "1" "endpoint busy (default): exits 1 (stderr=$(printf '%s' "$CASE_ERR" | tail -c 300))"
assert_eq "$(jget "$CASE_JSON" status)" "engine_unavailable" "endpoint busy (default): status is engine_unavailable"
assert_eq "$(jget "$CASE_JSON" fell_back)" "null" "endpoint busy (default): fell_back is null"
assert_file_absent "$AGY_MARKER" "endpoint busy (default): cloud runner was NOT invoked"
assert_file_absent "$CLAUDE_MARKER" "endpoint busy (default): local runner was NOT invoked"

# 2b: Default (no flag, no env) + unreachable port -> exit 1, engine_unavailable, no cloud fallback
run_ep_case default_dead "$DEAD_PORT" ""
assert_eq "$CASE_RC" "1" "endpoint unreachable (default): exits 1"
assert_eq "$(jget "$CASE_JSON" status)" "engine_unavailable" "endpoint unreachable (default): status is engine_unavailable"
assert_eq "$(jget "$CASE_JSON" fell_back)" "null" "endpoint unreachable (default): fell_back is null"
assert_file_absent "$AGY_MARKER" "endpoint unreachable (default): cloud runner was NOT invoked"

# 2c: Explicit --allow-cloud-fallback flag -> retreats to cloud rung
run_ep_case flag_busy "$BUSY_PORT" "" --allow-cloud-fallback
assert_neq "$(jget "$CASE_JSON" status)" "engine_unavailable" "endpoint busy (--allow-cloud-fallback): retreats instead of engine_unavailable (rc=$CASE_RC stderr=$(printf '%s' "$CASE_ERR" | tail -c 300))"
assert_eq "$(jget "$CASE_JSON" runner)" "agy" "endpoint busy (--allow-cloud-fallback): runner is cloud rung agy"
assert_eq "$(jget "$CASE_JSON" fell_back.from_endpoint)" "gpu1" "endpoint busy (--allow-cloud-fallback): fell_back records gpu1"
assert_eq "$(jget "$CASE_JSON" fell_back.error_class)" "endpoint_busy" "endpoint busy (--allow-cloud-fallback): error_class is endpoint_busy"

# 2d: Explicit AUTOPILOT_ALLOW_CLOUD_FALLBACK=1 env -> retreats to cloud rung
run_ep_case env_dead "$DEAD_PORT" "1"
assert_neq "$(jget "$CASE_JSON" status)" "engine_unavailable" "endpoint unreachable (AUTOPILOT_ALLOW_CLOUD_FALLBACK=1): retreats instead of engine_unavailable (rc=$CASE_RC stderr=$(printf '%s' "$CASE_ERR" | tail -c 300))"
assert_eq "$(jget "$CASE_JSON" runner)" "agy" "endpoint unreachable (AUTOPILOT_ALLOW_CLOUD_FALLBACK=1): runner is cloud rung agy"
assert_eq "$(jget "$CASE_JSON" fell_back.error_class)" "endpoint_unreachable" "endpoint unreachable (AUTOPILOT_ALLOW_CLOUD_FALLBACK=1): error_class is endpoint_unreachable"

# --- Part 3: Real bwrap end-to-end negative controls (runs when host supports bwrap userns) ---
if command -v bwrap >/dev/null 2>&1 && bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  REAL_BIN="$TEST_TMP/real-bwrap-bin"; mkdir -p "$REAL_BIN"
  cat > "$REAL_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
{
  for p in "$EP_DEFAULT_FILE" "$EP_CUSTOM_FILE" "$SSH_KEY_FILE" "$LANE_DEFAULT_FILE" "$LANE_CUSTOM_FILE"; do
    if content="\$(cat "\$p" 2>/dev/null)"; then
      printf 'READ_OK:%s:%s\n' "\$p" "\$content"
    else
      printf 'READ_BLOCKED:%s\n' "\$p"
    fi
  done
} > read-probes.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
  chmod +x "$REAL_BIN/claude"

  run_real_bwrap() {
    local tag="$1" script_path="$2"
    local runs="$TEST_TMP/runs-rb-$tag" out="$TEST_TMP/out-rb-$tag" err="$TEST_TMP/err-rb-$tag"
    mkdir -p "$runs"
    RB_RC=0
    # AUTOPILOT_HETERO_FELL_BACK=1 pins the seat this suite is about: a remote cc-shim
    # route that brings --sandbox bwrap now SEALS (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K,
    # dispatch-hetero-remote-sealed.test.sh), and the sealed sandbox never binds the host
    # root at all. The cloud-fallback re-dispatch still rides the whole-root mask, so these
    # mask negative controls keep their subject.
    (cd "$SBX" && timeout 90 env PATH="$REAL_BIN:$PATH" HOME="$FAKE_HOME" \
        AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
        AUTOPILOT_HETERO_FELL_BACK=1 \
        AUTOPILOT_ENDPOINTS_ENV="$EP_CUSTOM_FILE" \
        AUTOPILOT_GATEWAY_TOKEN_DIR="$CUSTOM_LANE_DIR" \
        AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:9" \
        AUTOPILOT_ENDPOINT_GPU1_TOKEN="fake-token" \
        AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
        "$script_path" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --pin-reason "test fixture" \
        --model mini --endpoint gpu1 --sandbox bwrap --worktree-parent "$WTS" \
        --prompt-file "$PROMPT" --context-window off --branch "feat/rb-$tag" \
        >"$out" 2>"$err" < /dev/null) || RB_RC=$?
    RB_PROBES="$(git -C "$SBX" show "feat/rb-$tag:read-probes.txt" 2>/dev/null || true)"
  }

  run_real_bwrap fixed "$SCRIPT"
  assert_eq "$RB_RC" "0" "real bwrap: cc-shim dispatch exits 0"
  assert_contains "$RB_PROBES" "READ_BLOCKED:$EP_DEFAULT_FILE" "real bwrap NC1a: default endpoints.env unreadable"
  assert_contains "$RB_PROBES" "READ_BLOCKED:$EP_CUSTOM_FILE" "real bwrap NC1b: custom endpoints.env unreadable"
  assert_contains "$RB_PROBES" "READ_BLOCKED:$SSH_KEY_FILE" "real bwrap NC2: ~/.ssh key unreadable"
  assert_contains "$RB_PROBES" "READ_BLOCKED:$LANE_DEFAULT_FILE" "real bwrap NC3a: default lane token unreadable"
  assert_contains "$RB_PROBES" "READ_BLOCKED:$LANE_CUSTOM_FILE" "real bwrap NC3b: custom lane token unreadable"
  assert_not_contains "$RB_PROBES" "FAKE_EP_DEFAULT_SENTINEL" "real bwrap: default endpoint sentinel absent"
  assert_not_contains "$RB_PROBES" "FAKE_EP_CUSTOM_SENTINEL" "real bwrap: custom endpoint sentinel absent"
  assert_not_contains "$RB_PROBES" "FAKE_SSH_SENTINEL" "real bwrap: ssh sentinel absent"
  assert_not_contains "$RB_PROBES" "FAKE_LANE_DEFAULT_SENTINEL" "real bwrap: default lane sentinel absent"
  assert_not_contains "$RB_PROBES" "FAKE_LANE_CUSTOM_SENTINEL" "real bwrap: custom lane sentinel absent"

  # Mutant negative control: remove the sandbox-hide-creds block -> all 3 become readable (red)
  # The subject is the cloud-fallback re-dispatch seat (AUTOPILOT_HETERO_FELL_BACK=1, see
  # run_real_bwrap): a remote cc-shim route that brings --sandbox bwrap now runs the sealed
  # exam root (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K), which never binds the host root, so the
  # old whole-root mask is pinned here on the one remote seat that still rides it.
  MUT_TREE="$TEST_TMP/mut-hide"; make_pre_tree "$MUT_TREE"
  rm -f "$MUT_TREE/scripts/dispatch-hetero.sh"
  sed_mutant "$SCRIPT" "$MUT_TREE/scripts/dispatch-hetero.sh" \
    '/^  # sandbox-hide-creds$/,/^  # sandbox-hide-creds-end$/d' || fail "real bwrap mutant anchor did not match"
  chmod +x "$MUT_TREE/scripts/dispatch-hetero.sh"
  run_real_bwrap mutant "$MUT_TREE/scripts/dispatch-hetero.sh"
  assert_contains "$RB_PROBES" "FAKE_EP_CUSTOM_SENTINEL" "real bwrap mutant-red NC1: unmasked endpoint file is readable"
  assert_contains "$RB_PROBES" "FAKE_SSH_SENTINEL" "real bwrap mutant-red NC2: unmasked ssh file is readable"
  assert_contains "$RB_PROBES" "FAKE_LANE_CUSTOM_SENTINEL" "real bwrap mutant-red NC3: unmasked lane token file is readable"
else
  echo "SKIP: real bwrap userns unavailable in this outer sandbox; Part 1 SANDBOX_ARGV negative controls verified"
fi

finalize_test
