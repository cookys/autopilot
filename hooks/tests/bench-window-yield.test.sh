#!/usr/bin/env bash
# Yield to fleet lock strix-bench-window before dispatch or the suite runner.
. "$(dirname "$0")/lib.sh"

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
timeout 30 bash "$SCRIPT" --no-verify-tip --verify-cmd true >"$TEST_TMP/disp.out" 2>"$TEST_TMP/disp.err"
assert_eq "$?" 2 "a bare dispatch reaches its precondition at once while the claim is ACTIVE"
assert_not_contains "$(cat "$TEST_TMP/disp.err")" "strix-bench-window" "a bare dispatch prints no bench-window line"

# --- fleet 01M9BB6PEJ: a cloud runner never queries the lock and never waits ---
held_json >"$STATE"
export AUTOPILOT_BENCH_WINDOW_MAX_S=20
: >"$LOG"
cout="$TEST_TMP/cloud.out"; cerr="$TEST_TMP/cloud.err"
timeout 30 bash "$SCRIPT" --runner codex --model gpt-6.2-astra --no-verify-tip --verify-cmd true >"$cout" 2>"$cerr"
assert_eq "$?" 2 "codex dispatch reaches the precondition at once while the claim is ACTIVE"
assert_not_contains "$(cat "$cerr")" "strix-bench-window" "codex dispatch prints no bench-window line"
assert_not_contains "$(cat "$LOG")" "lock list" "codex dispatch never queries the lock"

# --- cc-shim / codex with an endpoint that is not a listed local one: no lock query, no wait ---
for args in "--runner cc-shim --endpoint some_cloud_gw" "--runner codex --model gpt-6.2-astra --endpoint qwen_local"; do
  : >"$LOG"
  # shellcheck disable=SC2086
  timeout 30 bash "$SCRIPT" $args --no-verify-tip --verify-cmd true >/dev/null 2>"$TEST_TMP/ep.err"
  assert_not_contains "$(cat "$LOG")" "lock list" "$args never queries the lock"
  assert_not_contains "$(cat "$TEST_TMP/ep.err")" "waiting on strix-bench-window" "$args does not wait"
done

# --- auto with an explicit cloud model does not query the lock ---
: >"$LOG"
timeout 30 bash "$SCRIPT" --runner auto --model gpt-6.2-astra --no-verify-tip --verify-cmd true >/dev/null 2>"$TEST_TMP/auto.err"
assert_not_contains "$(cat "$LOG")" "lock list" "auto + cloud model never queries the lock"

# --- acceptance: a full codex dispatch runs while the lock is ACTIVE; its fleet events still go out ---
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
mkdir -p "$TEST_TMP/codex-home"; echo '{}' >"$TEST_TMP/codex-home/auth.json"
STUB_CODEX="$TEST_TMP/codex"; CODEX_ARGV="$TEST_TMP/codex.argv"; : >"$CODEX_ARGV"
cat >"$STUB_CODEX" <<'EOS'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
printf '%s\n' "$@" >"${BENCH_CODEX_ARGV:?}"
echo edited > bench-edit.txt
EOS
chmod +x "$STUB_CODEX"
echo "say ok" >"$TEST_TMP/prompt.txt"
held_json >"$STATE"
: >"$LOG"
frc=0
(cd "$SBX" && timeout 120 env -u REPO_ROOT -u CONSUMING_REPO_ROOT CODEX_HOME="$TEST_TMP/codex-home" BENCH_CODEX_ARGV="$CODEX_ARGV" \
  DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_FLEET_TASK=01M9BB6PEJXW8TJTXASDCM3YF6 \
  bash "$SCRIPT" --no-campaign --no-verify-tip --runner codex --model gpt-6.2-astra --pin-reason "bench-window test" \
  --codex-bin "$STUB_CODEX" --timeout 30s --prompt-file "$TEST_TMP/prompt.txt" --branch "feat/bench-$RANDOM" \
  >"$TEST_TMP/full.out" 2>"$TEST_TMP/full.err") || frc=$?
assert_eq "$frc" 0 "codex dispatch completes while the claim is ACTIVE ($(tail -c 300 "$TEST_TMP/full.out"))"
[ -s "$CODEX_ARGV" ]; assert_eq "$?" 0 "the codex runner was invoked"
assert_not_contains "$(cat "$TEST_TMP/full.err")" "strix-bench-window" "full codex dispatch prints no bench-window line"
assert_not_contains "$(cat "$LOG")" "lock list" "full codex dispatch never queries the lock"
assert_contains "$(cat "$LOG")" "event emit" "the run emitted its lane event through the working stub"
assert_contains "$(cat "$LOG")" "task update 01M9BB6PEJXW8TJTXASDCM3YF6 [dispatch:implementer" "the run reported its dispatch on the fleet task"

# --- a listed local endpoint: a remote host is the bench host and waits; loopback is this host's own
# model and waits only where this host is configured as the bench host (01M9BB6PEJ) ---
export AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/absent-endpoints.env"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=[REDACTED] AUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT=plaintext-private
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/absent-config.json"
ep_run() { # url loopback-setting -> runs one dispatch in the background, pid in $lpid
  (cd "$SBX" && exec env AUTOPILOT_FLEET_TASK=01M9BB6PEJXW8TJTXASDCM3YF6 AUTOPILOT_LOCAL_GATEWAY_HOSTS=10.9.9.9,127.gpu.example.org AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="$1" AUTOPILOT_BENCH_WINDOW_LOOPBACK="$2" DISPATCH_DETACH=0 \
    bash "$SCRIPT" --no-campaign --no-verify-tip --runner cc-shim --endpoint qwen_local --sandbox bwrap \
    --model qwen --pin-reason "bench-window test" --prompt-file "$TEST_TMP/prompt.txt" --timeout 30s --branch "feat/bench-ep-$RANDOM" \
    >/dev/null 2>"$lerr") &
  lpid=$!
}
saw_wait() {
  lseen=0
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if grep -q 'waiting on strix-bench-window' "$lerr" 2>/dev/null; then lseen=1; break; fi
    if ! kill -0 "$lpid" 2>/dev/null; then break; fi
    sleep 1
  done
}
for case_ in "http://10.9.9.9:9|0|1|remote listed endpoint" "https://127.gpu.example.org|0|1|a DNS name that starts with 127. (remote)" "http://127.0.0.1:9|1|1|loopback on the configured bench host"; do
  IFS='|' read -r url lb want label <<<"$case_"
  held_json >"$STATE"; : >"$LOG"
  lerr="$TEST_TMP/local.err"; : >"$lerr"
  ep_run "$url" "$lb"; saw_wait
  assert_eq "$lseen" "$want" "$label waits while the claim is ACTIVE ($(tail -c 300 "$lerr"))"
  assert_contains "$(cat "$lerr")" "holder=x member=? until=2026-12-04T20:33:39.081Z" "$label wait line names holder and expiry"
  expired_json >"$STATE"
  wait "$lpid"
done
held_json >"$STATE"; : >"$LOG"
lerr="$TEST_TMP/local.err"; : >"$lerr"
ep_run "http://127.0.0.1:9" ""; saw_wait; wait "$lpid"
assert_eq "$lseen" 0 "loopback listed endpoint on a host that is not the bench host does not wait"
assert_not_contains "$(cat "$LOG")" "lock list" "loopback listed endpoint never queries the lock"
assert_contains "$(cat "$lerr")" "cc-shim" "the loopback run went past the window to its runner"
unset AUTOPILOT_ENDPOINT_PREPROBE AUTOPILOT_ENDPOINTS_ENV AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN AUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT AUTOPILOT_CONFIG_FILE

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
assert_eq "$?" 75 "still held at max exits 75"
assert_contains "$(cat "$terr")" "still held" "max-wait error on stderr"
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
