# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Yield to fleet lock strix-bench-window before dispatch or the suite runner.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

unset CLAUDE_CODE_SESSION_ID AUTOPILOT_SESSION_ID CLAUDE_PID TMUX_PANE
unset AUTOPILOT_TEST_SNAPSHOT_ROOT

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
RUNNER="$REPO_ROOT/hooks/tests/run.sh"
LOG="$TEST_TMP/fleet-argv.log"
STATE="$TEST_TMP/lock-state.json"
MODE="$TEST_TMP/fleet-mode"
: >"$LOG"
printf '%s\n' 'ok' >"$MODE"

STUB="$TEST_TMP/fleet-stub"
cat >"$STUB" <<'EOF'
#!/usr/bin/env bash
log="${BENCH_STUB_LOG:?}"
mode="${BENCH_STUB_MODE:?}"
state="${BENCH_STUB_STATE:?}"
printf '%s\n' "$*" >>"$log"
if [ "$*" = "lock list --json" ]; then
  if [ "$(cat "$mode")" = "fail" ]; then
    echo "stub query failed" >&2
    exit 3
  fi
  cat "$state"
  exit 0
fi
exit 0
EOF
chmod +x "$STUB"
export BENCH_STUB_LOG="$LOG" BENCH_STUB_MODE="$MODE" BENCH_STUB_STATE="$STATE"
export FLEET_BIN="$STUB" AUTOPILOT_FLEET_BIN="$STUB"
export AUTOPILOT_BENCH_WINDOW_POLL_S=1

held_json() {
  printf '%s\n' '{"name":"strix-bench-window","holder":"x","member":null,"expires_at":"2026-12-04T20:33:39.081Z","state":"ACTIVE","mine":false}'
}
expired_json() {
  printf '%s\n' '{"name":"strix-bench-window","holder":"x","member":null,"expires_at":"2026-12-04T20:33:39.081Z","state":"EXPIRED","mine":false}'
}

# --- claim held, then released: --wait-bench-window ---
held_json >"$STATE"
out="$TEST_TMP/wait.out"
err="$TEST_TMP/wait.err"
export AUTOPILOT_BENCH_WINDOW_MAX_S=20
bash "$SCRIPT" --wait-bench-window >"$out" 2>"$err" &
pid=$!
seen=0
for _ in 1 2 3 4 5 6 7 8; do
  if grep -q 'waiting on strix-bench-window' "$err" 2>/dev/null; then seen=1; break; fi
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep 1
done
assert_eq "$seen" 1 "wait-bench-window stays waiting while the claim is ACTIVE"
assert_eq "$(wc -c <"$out" | tr -d ' ')" 0 "wait-bench-window writes nothing to stdout while held"
expired_json >"$STATE"
wait "$pid"
rc=$?
assert_eq "$rc" 0 "wait-bench-window exits 0 after release"
assert_contains "$(cat "$err")" "released; continuing" "resume line after release"
assert_eq "$(wc -c <"$out" | tr -d ' ')" 0 "wait-bench-window never writes stdout"

# --- 01M9BB6PEJ: the window is decided after the endpoint resolves; a run that fails its own
# preconditions first never queries the lock ---
held_json >"$STATE"
: >"$LOG"
timeout 30 bash "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --verify-cmd true >"$TEST_TMP/disp.out" 2>"$TEST_TMP/disp.err"
assert_eq "$?" 2 "a bare dispatch reaches its precondition at once while the claim is ACTIVE"
assert_not_contains "$(cat "$TEST_TMP/disp.err")" "strix-bench-window" "a bare dispatch prints no bench-window line"

# --- fleet 01M9BB6PEJ: a cloud runner never queries the lock and never waits ---
held_json >"$STATE"
export AUTOPILOT_BENCH_WINDOW_MAX_S=20
: >"$LOG"
cout="$TEST_TMP/cloud.out"; cerr="$TEST_TMP/cloud.err"
timeout 30 bash "$SCRIPT" --runner codex --model gpt-6.3-astra --no-verify-tip --no-verify-reason test-stub-scores-own-output --verify-cmd true >"$cout" 2>"$cerr"
assert_eq "$?" 2 "codex dispatch reaches the precondition at once while the claim is ACTIVE"
assert_not_contains "$(cat "$cerr")" "strix-bench-window" "codex dispatch prints no bench-window line"
assert_not_contains "$(cat "$LOG")" "lock list" "codex dispatch never queries the lock"

# --- cc-shim / codex with an endpoint that is not a listed local one: no lock query, no wait ---
for args in "--runner cc-shim --endpoint some_cloud_gw" "--runner codex --model gpt-6.3-astra --endpoint qwen_local"; do
  : >"$LOG"
  # shellcheck disable=SC2086
  timeout 30 bash "$SCRIPT" $args --no-verify-tip --no-verify-reason test-stub-scores-own-output --verify-cmd true >/dev/null 2>"$TEST_TMP/ep.err"
  assert_not_contains "$(cat "$LOG")" "lock list" "$args never queries the lock"
  assert_not_contains "$(cat "$TEST_TMP/ep.err")" "waiting on strix-bench-window" "$args does not wait"
done

# --- auto with an explicit cloud model does not query the lock ---
: >"$LOG"
timeout 30 bash "$SCRIPT" --runner auto --model gpt-6.3-astra --no-verify-tip --no-verify-reason test-stub-scores-own-output --verify-cmd true >/dev/null 2>"$TEST_TMP/auto.err"
assert_not_contains "$(cat "$LOG")" "lock list" "auto + cloud model never queries the lock"

# --- acceptance: a full codex dispatch runs while the lock is ACTIVE; its fleet events still go out ---
# Two environment pins, both host-dependent since the test was written:
# 1. AUTOPILOT_NONCLAUDE_HOME_DENY=0 — the Claude-home deny sandbox (489214c616, probe added by
#    3aad898199) fails closed before any worktree when bwrap cannot start (unprivileged user
#    namespaces blocked). This suite asserts the bench window, not the deny sandbox; same
#    override other dispatch suites use.
# 2. A PATH stub for codex — the worker env allowlist (2ae7b161ff) spawns every runner under
#    `env -i`, so a caller-exported --codex-bin path variable never reaches the stub. The stub
#    records its own argv instead. The record path is baked into the stub (unquoted heredoc):
#    CODEX_ARGV_FILE is NOT allowlisted, so env -i strips it and the worker cannot see an
#    exported evidence path.
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
mkdir -p "$TEST_TMP/codex-home"
# The dispatch pre-start login-copy gate (scripts/lib/login-copy.js) reads the expiry from the
# access_token JWT `exp` claim (Unix seconds) and refuses to start the engine when it cannot be
# read, so the fake must carry one. Built at runtime — three segments, the middle the base64url-
# encoded exp a few days out, header/signature obviously fake; never a hardcoded token string.
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$TEST_TMP/codex-home/auth.json"
STUB_CODEX="$TEST_TMP/codex"; CODEX_ARGV="$TEST_TMP/codex.argv"; : >"$CODEX_ARGV"
cat >"$STUB_CODEX" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
printf '%s\\n' "\$@" >>"$CODEX_ARGV"
echo edited > bench-edit.txt
EOF
chmod +x "$STUB_CODEX"
mkdir -p "$TEST_TMP/bin"
ln -s "$STUB_CODEX" "$TEST_TMP/bin/codex"
echo "say ok" >"$TEST_TMP/prompt.txt"
held_json >"$STATE"
: >"$LOG"
frc=0
(cd "$SBX" && timeout 120 env -u REPO_ROOT -u CONSUMING_REPO_ROOT CODEX_HOME="$TEST_TMP/codex-home" \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_FLEET_TASK=01M9BB6PEJXW8TJTXASDCM3YF6 \
  PATH="$TEST_TMP/bin:$PATH" \
  bash "$SCRIPT" --no-campaign --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner codex --model gpt-6.3-astra --pin-reason "bench-window test" \
  --codex-bin "$STUB_CODEX" --timeout 30s --prompt-file "$TEST_TMP/prompt.txt" --branch "feat/bench-$RANDOM" \
  >"$TEST_TMP/full.out" 2>"$TEST_TMP/full.err") || frc=$?
assert_eq "$frc" 0 "codex dispatch completes while the claim is ACTIVE ($(tail -c 300 "$TEST_TMP/full.out"))"
[ -s "$CODEX_ARGV" ]; assert_eq "$?" 0 "the codex runner was invoked"
# Negative control on the evidence itself (01M9K9EM79K96S5PTNVZQ6WQER): the record is the stub's
# own argv, one argv word per line. An outer BASH_ENV hook appending a flattened `$*` of the
# dispatch CLI puts the parent-only flags on one line — that must fail here.
assert_not_contains "$(tr '\n' ' ' <"$CODEX_ARGV")" "--codex-bin" "record carries no dispatch-CLI flag (the old flattened hook wrote those)"
assert_not_contains "$(cat "$CODEX_ARGV")" "$SCRIPT" "record carries no outer script path (the old flattened hook wrote those)"
# The codex arm passes exactly these 12 words to the stub: the exec argv after the bash -c
# wrapper (CODEX_RO_SANDBOX_ARG's default is one word, so ${8+"$8"} is that word and ${9+"$9"}
# expands to one empty word, which the word-per-line record keeps as an empty line).
# An exact set pins the record.
assert_eq "$(tr '\n' '|' <"$CODEX_ARGV")" 'exec|--ignore-user-config|--model|gpt-6.3-astra|--dangerously-bypass-approvals-and-sandbox|--dangerously-bypass-hook-trust|-c|model_reasoning_effort="low"|--disable|fast_mode|--disable|ultrafast_mode|' "the record is exactly the stub's 12-word exec argv ($(tr '\n' ' ' <"$CODEX_ARGV"))"
assert_not_contains "$(cat "$TEST_TMP/full.err")" "strix-bench-window" "full codex dispatch prints no bench-window line"
assert_not_contains "$(cat "$LOG")" "lock list" "full codex dispatch never queries the lock"
assert_contains "$(cat "$LOG")" "event emit" "the run emitted its lane event through the working stub"
assert_contains "$(cat "$LOG")" "task update 01M9BB6PEJXW8TJTXASDCM3YF6 [dispatch:implementer" "the run reported its dispatch on the fleet task"

# --- bench_window_endpoints only. The two functions are the decision. A full cc-shim dispatch
# dies at the CN gate before it reaches them, so this drives the functions copied out of
# dispatch-hetero.sh (same text) under a sandbox HOME. Old rules that this must reject:
# any non-loopback listed endpoint waits; an unreadable roster waits; the cap exits 75
# with "still held" and no fallback object. ---
FUNCS="$TEST_TMP/bw-funcs.sh"
awk '
  /^bench_window_wait\(\)/ { p=1 }
  /^bench_window_applies\(\)/ { p=1 }
  p { print }
  p && /^}$/ { p=0 }
' "$SCRIPT" >"$FUNCS"
ROSTER="$TEST_TMP/bench-roster.json"
printf '%s\n' '{"local_sandbox_endpoints":["qwen_local"],"bench_window_endpoints":[]}' >"$ROSTER"
DRIVER="$TEST_TMP/bw-driver.sh"
cat >"$DRIVER" <<EOS
#!/usr/bin/env bash
set -uo pipefail
. "$FUNCS"
export HOME="$HOME" CLAUDE_CONFIG_DIR="$TEST_TMP/claude-cfg"
mkdir -p "\$CLAUDE_CONFIG_DIR"
export AUTOPILOT_RESOLVE_DISPATCH="$REPO_ROOT/scripts/resolve-dispatch.sh"
export AUTOPILOT_LOCAL_FIRST=0 AUTOPILOT_POOL_MECH_ROUTE=0
export ENDPOINT="\${ENDPOINT:-qwen_local}" RUNNER="\${RUNNER:-cc-shim}" MODEL="\${MODEL:-qwen}"
export PACE_ROLE="\${PACE_ROLE:-implementer}"
ORIG_ARGS=(--no-campaign --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --endpoint qwen_local --sandbox bwrap --model qwen --pin-reason "bench-window test")
mode="\${1:-applies}"
if [ "\$mode" = applies ]; then
  bench_window_applies
  exit \$?
fi
if bench_window_applies; then bench_window_wait; exit \$?; fi
echo "bench-window-skipped" >&2
exit 0
EOS
chmod +x "$DRIVER"
# (a) not in the array, lock ACTIVE: applies is false, so the driver never queries the lock.
held_json >"$STATE"; : >"$LOG"
aerr="$TEST_TMP/a.err"
timeout 15 env AUTOPILOT_BENCH_WINDOW_ENDPOINTS_FILE="$ROSTER" AUTOPILOT_BENCH_WINDOW_MAX_S=1 \
  bash "$DRIVER" wait >"$TEST_TMP/a.out" 2>"$aerr"
assert_eq "$?" 0 "(a) unlisted endpoint does not wait"
assert_contains "$(cat "$aerr")" "bench-window-skipped" "(a) driver skipped the wait"
assert_not_contains "$(cat "$aerr")" "bench-window:" "(a) log has no bench-window line"
assert_not_contains "$(cat "$LOG")" "lock list" "(a) unlisted endpoint never queries the lock (old rule would)"
# (b) in the array, lock ACTIVE, including a loopback URL: wait. Old loopback rule would not.
printf '%s\n' '{"bench_window_endpoints":["qwen_local"]}' >"$ROSTER"
held_json >"$STATE"; : >"$LOG"
berr="$TEST_TMP/b.err"
export AUTOPILOT_BENCH_WINDOW_MAX_S=8 AUTOPILOT_BENCH_WINDOW_POLL_S=1
timeout 15 env AUTOPILOT_BENCH_WINDOW_ENDPOINTS_FILE="$ROSTER" BENCH_EP_URL="http://127.0.0.1:9" \
  bash "$DRIVER" wait >"$TEST_TMP/b.out" 2>"$berr" &
bpid=$!
bseen=0
for _ in 1 2 3 4 5 6 7 8; do
  if grep -q 'waiting on strix-bench-window' "$berr" 2>/dev/null; then bseen=1; break; fi
  if ! kill -0 "$bpid" 2>/dev/null; then break; fi
  sleep 1
done
assert_eq "$bseen" 1 "(b) listed endpoint waits while ACTIVE ($(tail -c 200 "$berr"))"
assert_contains "$(cat "$LOG")" "lock list" "(b) listed endpoint queries the lock"
assert_contains "$(cat "$berr")" "holder=x member=? until=2026-12-04T20:33:39.081Z" "(b) wait line names holder and expiry"
kill "$bpid" 2>/dev/null || true
wait "$bpid" 2>/dev/null || true
# (d) roster missing: do not wait, do not query. Old rule waited when the list could not be read.
held_json >"$STATE"; : >"$LOG"
derr="$TEST_TMP/d.err"
timeout 15 env AUTOPILOT_BENCH_WINDOW_ENDPOINTS_FILE="$TEST_TMP/no-such-roster.json" AUTOPILOT_BENCH_WINDOW_MAX_S=1 \
  bash "$DRIVER" wait >"$TEST_TMP/d.out" 2>"$derr"
assert_eq "$?" 0 "(d) unreadable roster does not wait"
assert_contains "$(cat "$derr")" "bench-window-skipped" "(d) driver skipped the wait"
assert_not_contains "$(cat "$derr")" "bench-window:" "(d) unreadable roster prints no bench-window line"
assert_not_contains "$(cat "$LOG")" "lock list" "(d) unreadable roster never queries the lock"
# (c) listed, still held at the cap (0s): the real re-exec's result JSON carries fallback,
# and the next engine is started with the original --prompt-file and --branch.
# Reverse of fallback-reexec-incomplete: delete ORIG_ARGS=("$@") (top of dispatch-hetero.sh
# and the copy just before the parse loop) and the runner argv loses --prompt-file/--branch.
# Reverse of fallback-json-unrecorded: drop the AUTOPILOT_HETERO_FELL_BACK_JSON export in
# bench_window_wait and the result line has no .fallback object.
# The next seat comes from resolve-dispatch.sh, whose implementer default moved off grok
# (7557a3dbe9): pin it with a one-row routing-table fixture so the assertion stays on the
# bench-window behaviour, not on the host routing table.
printf '%s\n' '{"bench_window_endpoints":["TESTEP"]}' >"$ROSTER"
C_TABLE="$TEST_TMP/c-routing-table.json"
printf '%s\n' '{"lanes":{},"roles":{"implementer":{"model":"grok-4.7","mode":"default","agent":"","runner":"grok","effort":"low"}}}' >"$C_TABLE"
held_json >"$STATE"; : >"$LOG"
C_PROMPT="$TEST_TMP/c-prompt.txt"
C_BRANCH="feat/bench-fb-$RANDOM"
C_ARGV="$TEST_TMP/c-reexec.argv"
C_ENV="$TEST_TMP/c-bash-env.sh"
printf '%s\n' "Fleet-Task: 01M9BB6PEJXW8TJTXASDCM3YF6" "say ok" >"$C_PROMPT"
# exec "$0" replaces the process, so the re-exec argv is recorded from BASH_ENV
# (sourced by the next bash before the script body). The grok stub records its own argv.
cat >"$C_ENV" <<EOF
if [ "\${AUTOPILOT_BENCH_WINDOW_FELL_BACK:-}" = 1 ]; then
  printf '%s\\n' "\$*" >>"$C_ARGV"
fi
EOF
STUB_GROK_C="$TEST_TMP/grok-fb"
cat >"$STUB_GROK_C" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$@" >>"$C_ARGV"
case " \$* " in
  *" __autopilot_probe__ "*) echo "Error: unknown effort __autopilot_probe__; use one of: high, medium, low" >&2; exit 1 ;;
esac
echo edited > bench-edit.txt
git add bench-edit.txt && git commit -q -m "stub edit" || true
exit 0
EOF
chmod +x "$STUB_GROK_C"
: >"$C_ARGV"
cerr="$TEST_TMP/c.err"; cout="$TEST_TMP/c.out"
c_rc=0
(cd "$SBX" && timeout 150 env \
  TMPDIR="${TMPDIR:-/tmp}" \
  BASH_ENV="$C_ENV" \
  AUTOPILOT_ROUTING_TABLE_PATH="$C_TABLE" \
  AUTOPILOT_BENCH_WINDOW_ENDPOINTS_FILE="$ROSTER" \
  AUTOPILOT_BENCH_WINDOW_MAX_S=0 AUTOPILOT_BENCH_WINDOW_POLL_S=1 \
  AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_ENDPOINT_TESTEP_URL="http://127.0.0.1:9" \
  AUTOPILOT_ENDPOINT_TESTEP_TOKEN=t \
  AUTOPILOT_DATA_CLASS_LANE_MODE=off \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_FLEET_TASK=01M9BB6PEJXW8TJTXASDCM3YF6 \
  DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  PATH="$TEST_TMP:$PATH" \
  bash "$SCRIPT" --no-campaign --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off \
  --runner cc-shim --model qwen --endpoint TESTEP --pin-reason "bench-window test" \
  --grok-bin "$STUB_GROK_C" --timeout 60s --prompt-file "$C_PROMPT" --branch "$C_BRANCH" \
  >"$cout" 2>"$cerr") || c_rc=$?
unset BASH_ENV
assert_contains "$(cat "$cerr")" "bench-window: fallback after 0s cc-shim/qwen -> grok/grok-4.7" "(c) fallback line ($(tail -c 400 "$cerr"))"
assert_not_contains "$(cat "$cerr")" "still held" "(c) the cap is not the old hard failure"
fb_fields="$(node -e '
const fs=require("fs");
const lines=fs.readFileSync(process.argv[1],"utf8").split(/\n/).map(s=>s.trim()).filter(Boolean);
let j=null;
for (let i=lines.length-1;i>=0;i--) {
  if (!lines[i].startsWith("{")) continue;
  try { j=JSON.parse(lines[i]); break; } catch (e) {}
}
if (!j) process.exit(3);
const f=j.fallback;
if (!f || typeof f!=="object") process.exit(4);
process.stdout.write([f.from,f.to,String(f.waited_s),j.branch||""].join("\n"));
' "$cout")"
assert_eq "$?" 0 "(c) result JSON records fallback ($(tail -c 400 "$cout") rc=$c_rc)"
assert_eq "$(printf '%s\n' "$fb_fields" | sed -n '1p')" "cc-shim/qwen" "(c) fallback.from"
assert_eq "$(printf '%s\n' "$fb_fields" | sed -n '2p')" "grok/grok-4.7" "(c) fallback.to"
assert_eq "$(printf '%s\n' "$fb_fields" | sed -n '3p')" "0" "(c) fallback.waited_s"
assert_eq "$(printf '%s\n' "$fb_fields" | sed -n '4p')" "$C_BRANCH" "(c) re-exec kept --branch"
reexec_argv="$(tr '\n' ' ' <"$C_ARGV")"
assert_contains "$reexec_argv" "--prompt-file" "(c) re-exec argv kept --prompt-file ($reexec_argv)"
assert_contains "$reexec_argv" "--branch" "(c) re-exec argv kept --branch ($reexec_argv)"
assert_contains "$reexec_argv" "$C_PROMPT" "(c) re-exec argv kept the prompt file ($reexec_argv)"
assert_contains "$reexec_argv" "$C_BRANCH" "(c) re-exec argv kept the branch name ($reexec_argv)"
export AUTOPILOT_BENCH_WINDOW_MAX_S=20

# --- EXPIRED passes immediately and prints nothing ---
expired_json >"$STATE"
eout="$TEST_TMP/exp.out"
eerr="$TEST_TMP/exp.err"
bash "$SCRIPT" --wait-bench-window >"$eout" 2>"$eerr"
assert_eq "$?" 0 "EXPIRED is not held"
assert_eq "$(wc -c <"$eout" | tr -d ' ')" 0 "EXPIRED writes no stdout"
assert_eq "$(wc -c <"$eerr" | tr -d ' ')" 0 "EXPIRED writes no stderr"

# --- missing fleet binary: one hint, continue ---
export AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-fleet" FLEET_BIN="$TEST_TMP/no-such-fleet"
mout="$TEST_TMP/miss.out"
merr="$TEST_TMP/miss.err"
bash "$SCRIPT" --wait-bench-window >"$mout" 2>"$merr"
assert_eq "$?" 0 "missing fleet binary fails open"
assert_eq "$(grep -c . "$merr")" 1 "missing fleet binary prints one hint line"
assert_contains "$(cat "$merr")" "fleet binary unavailable" "missing-binary hint"
assert_eq "$(wc -c <"$mout" | tr -d ' ')" 0 "missing binary writes no stdout"
export FLEET_BIN="$STUB" AUTOPILOT_FLEET_BIN="$STUB"

# --- failing query: one hint, continue ---
printf '%s\n' fail >"$MODE"
fout="$TEST_TMP/fail.out"
ferr="$TEST_TMP/fail.err"
bash "$SCRIPT" --wait-bench-window >"$fout" 2>"$ferr"
assert_eq "$?" 0 "failing lock query fails open"
assert_eq "$(grep -c . "$ferr")" 1 "failing query prints one hint line"
assert_contains "$(cat "$ferr")" "fleet lock query failed" "failing-query hint"
assert_eq "$(wc -c <"$fout" | tr -d ' ')" 0 "failing query writes no stdout"
printf '%s\n' ok >"$MODE"

# --- node helper crashes on a successful query: fail open with one hint ---
held_json >"$STATE"
FAKEBIN="$TEST_TMP/fakenode"; mkdir -p "$FAKEBIN"
printf '#!/bin/sh\nexit 7\n' >"$FAKEBIN/node"; chmod +x "$FAKEBIN/node"
nout="$TEST_TMP/node.out"; nerr="$TEST_TMP/node.err"
PATH="$FAKEBIN:$PATH" bash "$SCRIPT" --wait-bench-window >"$nout" 2>"$nerr"
assert_eq "$?" 0 "node helper failure fails open"
assert_eq "$(grep -c . "$nerr")" 1 "node helper failure prints one hint line"
assert_contains "$(cat "$nerr")" "fleet lock query failed" "node helper failure hint"

# --- still held at max: exit 75 ---
held_json >"$STATE"
export AUTOPILOT_BENCH_WINDOW_MAX_S=0
tout="$TEST_TMP/max.out"
terr="$TEST_TMP/max.err"
bash "$SCRIPT" --wait-bench-window >"$tout" 2>"$terr"
assert_eq "$?" 75 "standalone wait with no next engine exits 75"
assert_contains "$(cat "$terr")" "no next engine" "standalone cap names why it did not fall back"
assert_eq "$(wc -c <"$tout" | tr -d ' ')" 0 "max-wait writes no stdout"
export AUTOPILOT_BENCH_WINDOW_MAX_S=20

# --- stub log never acquire or release ---
assert_not_contains "$(cat "$LOG")" "acquire" "stub log has no acquire"
assert_not_contains "$(cat "$LOG")" "release" "stub log has no release"

# --- suite runner exits 75 before any test when the claim is held ---
held_json >"$STATE"
export AUTOPILOT_BENCH_WINDOW_MAX_S=0
unset AUTOPILOT_TEST_SNAPSHOT_ROOT
sout="$TEST_TMP/suite.out"
serr="$TEST_TMP/suite.err"
bash "$RUNNER" '___bench_window_yield_matches_nothing___' >"$sout" 2>"$serr"
assert_eq "$?" 75 "suite runner exits 75 while the bench window is held"
assert_not_contains "$(cat "$sout")" "L1 unit tests" "suite runner starts no tests while held"
assert_not_contains "$(cat "$LOG")" "acquire" "suite path never acquires the lock"
assert_not_contains "$(cat "$LOG")" "release" "suite path never releases the lock"

finalize_test
