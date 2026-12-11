#!/usr/bin/env bash
# Lane-gateway dispatches send the placeholder token `lane` plus x-lane.
# A direct engine keeps the endpoint token. A 429 body splits reason.
# suite-timeout-secs: 180
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

unset AUTOPILOT_LANE AUTOPILOT_LOCAL_GATEWAY_HOSTS AUTOPILOT_CONFIG FLEET_BIN AUTOPILOT_FLEET_BIN 2>/dev/null || true
mkdir -p "$TEST_TMP/no-gw-tokens" "$TEST_TMP/local-wts" "$TEST_TMP/local-runs" "$TEST_TMP/bin"
# User namespaces are blocked here. This bwrap drops bind flags and runs the command.
LANE_RUNS="$TEST_TMP/local-runs"
LANE_WTS="$TEST_TMP/local-wts"
cat > "$TEST_TMP/bin/bwrap" <<'EOF'
#!/usr/bin/bash
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  case "${args[$i]}" in
    bash|true) exec "${args[@]:$i}" ;;
  esac
  i=$((i + 1))
done
printf '%s\n' "bwrap stub found no command" >&2
exit 2
EOF
chmod +x "$TEST_TMP/bin/bwrap"
# Host fleet must not supply the lane. fleet-cli / exit 1 both fall back to autopilot.
cat > "$TEST_TMP/bin/fleet" <<'EOF'
#!/bin/sh
exit 1
EOF
chmod +x "$TEST_TMP/bin/fleet"
export AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability-lane"
mkdir -p "$ENGINE_CAPABILITY_DIR"

FIXTURE_TOKEN='fixture-token'
FIXTURE_HASH="$(printf '%s' "$FIXTURE_TOKEN" | sha256sum | awk '{print $1}')"
set_mode() {
  printf '%s\n' "$1" > "$SBX/stub-mode.txt"
  git -C "$SBX" add stub-mode.txt
  git -C "$SBX" -c user.name=fixture -c user.email=fixture commit -q -m "stub mode $1" || true
}
set_mode ok

cat > "$TEST_TMP/bin/claude" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
mode="$(cat stub-mode.txt 2>/dev/null || echo ok)"
{
  printf 'x-lane:%s\n' "$(printf '%s\n' "${ANTHROPIC_CUSTOM_HEADERS-}" | awk -F: '/^x-lane:/{sub(/^x-lane:[[:space:]]*/,""); print; exit}')"
  if [ "${ANTHROPIC_AUTH_TOKEN-}" = "lane" ]; then
    printf 'auth:lane\n'
  else
    printf 'auth:%s\n' "$(printf '%s' "${ANTHROPIC_AUTH_TOKEN-}" | sha256sum | awk '{print $1}')"
  fi
} > local-lane-auth.txt
if [ "$mode" = "quota" ]; then
  printf '%s' '{"type":"result","is_error":true,"result":"Request rejected (429): 身分 seat-dev 每日額度已滿（上限 2000000 tokens，額度 2026-12-12 00:00 重置）"}'
  exit 1
fi
if [ "$mode" = "down" ]; then
  printf '%s' '{"type":"result","is_error":true,"result":"Request rejected (429): upstream closed"}'
  exit 1
fi
git add local-lane-auth.txt
git -c user.name=fixture -c user.email=fixture commit -q -m "lane auth probe"
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$TEST_TMP/bin/claude"

# Classifier contract, before any dispatch. These stay red until the 429 line is scoped.
REASON_JS="$REPO_ROOT/scripts/lib/local-unavailable-reason.js"
: > "$TEST_TMP/empty-env.txt"
printf '%s\n' 'note: context limit is configured' > "$TEST_TMP/limit-log.txt"
printf '%s\n' 'connect ECONNREFUSED 127.0.0.1' > "$TEST_TMP/down-env.txt"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/limit-log.txt" --envelope "$TEST_TMP/down-env.txt" --status 502)"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "engine_down" "5xx envelope wins over a log line that says limit"
printf '%s\n' 'earlier 額度 mention in the agent log' > "$TEST_TMP/quota-word-log.txt"
printf '%s\n' 'Request rejected (429): upstream closed' > "$TEST_TMP/closed-env.txt"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/quota-word-log.txt" --envelope "$TEST_TMP/closed-env.txt" --status "")"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "engine_down" "non-quota 429 envelope is engine_down"
assert_not_contains "$OUT" "quota_exhausted" "agent-log quota words do not override the envelope"
printf '%s\n' 'HTTP 500 upstream' 'hint: raise the limit' > "$TEST_TMP/five.txt"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/five.txt" --envelope "$TEST_TMP/empty-env.txt" --status 500)"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "engine_down" "5xx whose log says limit is engine_down"
printf '%s\n' '2020-01-01 00:00 worker noted a token limit' 'Request rejected (429): 身分 seat-dev 每日額度已滿（上限 2000000 tokens，額度 2026-12-12 00:00 重置）' > "$TEST_TMP/quota-log.txt"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/quota-log.txt" --envelope "$TEST_TMP/empty-env.txt" --status "")"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "quota_exhausted" "429 quota line is quota_exhausted"
DETAIL="$(printf '%s\n' "$OUT" | sed -n '2p')"
assert_contains "$DETAIL" "seat-dev" "detail identity comes from the quota line"
assert_contains "$DETAIL" "2026-12-12 00:00" "detail reset time comes from the quota line"
assert_not_contains "$DETAIL" "2020-01-01" "detail ignores an earlier timestamp"
assert_eq "$(printf '%s\n' "$OUT" | grep -c .)" "2" "quota detail stays on one line"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/quota-log.txt" --envelope "$TEST_TMP/empty-env.txt" --status 503)"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "engine_down" "explicit 5xx status wins over an earlier 429 quota line in the log"

run_local() {
  local branch="$1"
  shift
  (cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
    AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
    AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
    LOCAL_LANE_EXPECT_FILE="$TEST_TMP/expect-token" \
    "$@" \
    "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" \
    --model mini --worktree-parent "$LANE_WTS" \
    --branch "$branch" --prompt-file "$PROMPT")
}

OUT="$(run_local feat/lane-gw \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  2>"$TEST_TMP/lane-gw.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'lane gateway diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-gw.err")" >&2
assert_eq "$EXIT" "0" "lane gateway dispatch exits 0"
GW_SHA="$(git -C "$SBX" rev-parse feat/lane-gw)"
GW_PROBE="$(git -C "$SBX" show "${GW_SHA}:local-lane-auth.txt")"
assert_contains "$GW_PROBE" "auth:lane" "lane gateway child token is the placeholder"
assert_contains "$GW_PROBE" "x-lane:autopilot" "lane gateway child sends x-lane"
assert_not_contains "$GW_PROBE" "$FIXTURE_TOKEN" "lane gateway probe file has no endpoint token"
assert_not_contains "$OUT" "$FIXTURE_TOKEN" "lane gateway result does not print the endpoint token"

# Unlisted host: the endpoint token is unchanged.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS= \
  LOCAL_LANE_EXPECT_FILE="$TEST_TMP/expect-token" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" \
  --endpoint qwen_local --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-direct --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-direct.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'direct diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-direct.err")" >&2
assert_eq "$EXIT" "0" "direct engine dispatch exits 0"
DIR_SHA="$(git -C "$SBX" rev-parse feat/lane-direct)"
DIR_PROBE="$(git -C "$SBX" show "${DIR_SHA}:local-lane-auth.txt")"
assert_contains "$DIR_PROBE" "auth:$FIXTURE_HASH" "direct engine child keeps the endpoint token"
assert_not_contains "$DIR_PROBE" "auth:lane" "direct engine child does not get the placeholder"

cat > "$TEST_TMP/bin/fleet" <<'EOF'
#!/bin/sh
printf '%s\n' '{"member":"autopilot--cla ude!"}'
EOF
chmod +x "$TEST_TMP/bin/fleet"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  FLEET_BIN="$TEST_TMP/bin/fleet" \
  LOCAL_LANE_EXPECT_FILE="$TEST_TMP/expect-token" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-clean --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-clean.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'clean diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-clean.err")" >&2
assert_eq "$EXIT" "0" "sanitized whoami lane dispatch exits 0"
CLEAN_SHA="$(git -C "$SBX" rev-parse feat/lane-clean)"
assert_contains "$(git -C "$SBX" show "${CLEAN_SHA}:local-lane-auth.txt")" "x-lane:autopilot--claude" "whoami member keeps only lane charset"

set_mode quota
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-quota --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-quota.err")"; EXIT=$?
assert_eq "$EXIT" "1" "quota 429 keeps engine_unavailable exit 1"
assert_contains "$OUT" '"status": "engine_unavailable"' "quota 429 status stays engine_unavailable"
assert_contains "$OUT" '"reason": "quota_exhausted"' "quota wording is quota_exhausted"
assert_contains "$OUT" "seat-dev" "quota detail keeps the identity"
assert_contains "$OUT" "2026-12-12 00:00" "quota detail keeps the reset time"

set_mode down
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-down --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-down.err")"; EXIT=$?
assert_eq "$EXIT" "1" "other 429 keeps exit 1"
assert_contains "$OUT" '"status": "engine_unavailable"' "other 429 status stays engine_unavailable"
assert_contains "$OUT" '"reason": "engine_down"' "other 429 is engine_down"
assert_not_contains "$OUT" "quota_exhausted" "other 429 is not quota_exhausted"

finalize_test
