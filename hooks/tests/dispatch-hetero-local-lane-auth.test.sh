# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Lane-gateway dispatches send the placeholder token `lane` plus x-lane.
# A direct engine keeps the endpoint token. A 429 body splits reason.
# suite-timeout-secs: 180
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

# The host's real fleet answers whoami on this seat, and the dispatch would
# resolve the seat lane from it instead of the fixture stubs. Point both bin
# vars at the suite's own stubs (written below) before any dispatch runs.
export FLEET_BIN="$TEST_TMP/bin/fleet"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/bin/fleet"
unset AUTOPILOT_LANE AUTOPILOT_LOCAL_GATEWAY_HOSTS AUTOPILOT_CONFIG 2>/dev/null || true
# The caller's own session headers (a harness seat can carry x-lane in
# ANTHROPIC_CUSTOM_HEADERS) stay in front of the appended lane line, and the
# claude stub below extracts the first x-lane line. Drop them so the stub sees
# only the lane the dispatch itself resolved.
unset ANTHROPIC_CUSTOM_HEADERS 2>/dev/null || true
mkdir -p "$TEST_TMP/no-gw-tokens" "$TEST_TMP/local-wts" "$TEST_TMP/local-runs" "$TEST_TMP/bin"
# Same pin pattern as dispatch-hetero-ticket-lock.test.sh: this suite's inherited
# TMPDIR chain (/fast/...) has uid-65534 ancestors runtime-paths.js refuses, and
# the shipped ticket-lock default /tmp/autopilot-ticket-locks-<uid> lives on a
# read-only /tmp on this host. Pin both inside the suite sandbox. The suite runs
# several dispatches of the SAME fixture ticket sequentially; the per-ticket
# lock (01M9SQR2HAGJFW0P9C8JKV761D) would lane_busy every case after the first,
# so this suite opts out with --allow-parallel (the lock has its own suite).
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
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

# The suite's --model mini is not in the tracked endpoint roster; since
# 01M9R4ZATFV7TSNG0RNXT5TX0E the roster check refuses it. Stub the roster with
# the fixture pattern from dispatch-hetero-local-default.test.sh so the lane
# cases keep running the real dispatch path (the refusal itself has its own
# coverage there).
REAL_NODE="$(command -v node)"
cat > "$TEST_TMP/local-model-names-fixture.js" <<'NODE'
const names = require(process.argv[2]);
const doc = names.load();
// This suite's fixture model "mini" is not a roster name; accept it for any
// roster endpoint so the lane cases exercise the real dispatch path.
const endpoint = process.argv[4];
const model = process.argv[5];
if (names.isRosterEndpoint(doc, endpoint) && String(model).toLowerCase() === 'mini') {
  process.exit(0);
}
const result = names.check(doc, endpoint, model);
for (const line of result.lines) process.stderr.write(line + '\n');
if (result.hint) process.stderr.write(result.hint + '\n');
process.exit(result.ok ? 0 : 2);
NODE
cat > "$TEST_TMP/bin/node" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == */local-model-names.js && "\${2:-}" == check ]]; then
  exec "$REAL_NODE" "$TEST_TMP/local-model-names-fixture.js" "\$@"
fi
exec "$REAL_NODE" "\$@"
EOF
chmod +x "$TEST_TMP/bin/node"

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
    "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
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
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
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
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-clean --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-clean.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'clean diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-clean.err")" >&2
assert_eq "$EXIT" "0" "sanitized whoami lane dispatch exits 0"
CLEAN_SHA="$(git -C "$SBX" rev-parse feat/lane-clean)"
assert_contains "$(git -C "$SBX" show "${CLEAN_SHA}:local-lane-auth.txt")" "x-lane:autopilot--claude" "whoami member keeps only lane charset"

# --- brief header Lane: line (01M9THDVPV) ------------------------------------
# No seat fleet here (bin/fleet exits 1), so the brief block is the only source.
printf '%s\n' 'Lane: gpu-lead' 'create ok.txt' > "$TEST_TMP/prompt-lane.txt"
# Body first, blank line, then a Lane line: the header block (before the first
# blank line) holds no Lane line, so the fallback must stay.
printf '%s\n' 'create ok.txt' '' 'Lane: gpu-lead' > "$TEST_TMP/prompt-no-header-lane.txt"
# Blank first line: the header block is empty, so a Lane line below it does not count.
printf '%s\n' '' 'Lane: gpu-lead' > "$TEST_TMP/prompt-blank-then-lane.txt"

# 1. Brief header Lane line becomes x-lane. (Negative control: reverting the
# apply_runner_local brief read makes this case red — x-lane falls back to autopilot.)
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-brief --prompt-file "$TEST_TMP/prompt-lane.txt" 2>"$TEST_TMP/lane-brief.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'brief-lane diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-brief.err")" >&2
assert_eq "$EXIT" "0" "brief Lane line dispatch exits 0"
BRIEF_SHA="$(git -C "$SBX" rev-parse feat/lane-brief)"
BRIEF_PROBE="$(git -C "$SBX" show "${BRIEF_SHA}:local-lane-auth.txt")"
assert_contains "$BRIEF_PROBE" "x-lane:gpu-lead" "brief header Lane line sets x-lane"

# 2. AUTOPILOT_LANE wins over the brief block.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_LANE=env-lane \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-env-wins --prompt-file "$TEST_TMP/prompt-lane.txt" 2>"$TEST_TMP/lane-env-wins.err")"; EXIT=$?
assert_eq "$EXIT" "0" "env lane over brief dispatch exits 0"
ENVWIN_SHA="$(git -C "$SBX" rev-parse feat/lane-env-wins)"
assert_contains "$(git -C "$SBX" show "${ENVWIN_SHA}:local-lane-auth.txt")" "x-lane:env-lane" "AUTOPILOT_LANE still wins over the brief block"

# 3. No Lane line in the header block: seat/autopilot fallback stays.
# bin/fleet exits 1 here, so the fallback is autopilot. The fixture has a
# blank line after the body, so the Lane line below it is outside the header
# block and does not count.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-no-header-lane --prompt-file "$TEST_TMP/prompt-no-header-lane.txt" 2>"$TEST_TMP/lane-no-header-lane.err")"; EXIT=$?
assert_eq "$EXIT" "0" "no header Lane line dispatch exits 0"
NOHL_SHA="$(git -C "$SBX" rev-parse feat/lane-no-header-lane)"
NOHL_PROBE="$(git -C "$SBX" show "${NOHL_SHA}:local-lane-auth.txt")"
assert_contains "$NOHL_PROBE" "x-lane:autopilot" "Lane line outside the header block falls back to autopilot"

OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-blank-first --prompt-file "$TEST_TMP/prompt-blank-then-lane.txt" 2>"$TEST_TMP/lane-blank-first.err")"; EXIT=$?
assert_eq "$EXIT" "0" "blank-first-line brief dispatch exits 0"
BLANK_SHA="$(git -C "$SBX" rev-parse feat/lane-blank-first)"
assert_contains "$(git -C "$SBX" show "${BLANK_SHA}:local-lane-auth.txt")" "x-lane:autopilot" "Lane line after a leading blank line is outside the header block"

# 4. A set-but-empty `Lane:` header is refused (exit 2), not silently replaced
# by seat/autopilot. Negative control: reverting the presence-vs-value split
# makes this red — the empty value reads as "no header" and the dispatch exits 0.
printf 'Lane:\n' > "$TEST_TMP/prompt-empty-lane.txt"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-empty-brief --prompt-file "$TEST_TMP/prompt-empty-lane.txt" 2>"$TEST_TMP/lane-empty-brief.err")"; EXIT=$?
[ "$EXIT" -eq 2 ] || printf 'empty-brief diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-empty-brief.err")" >&2
assert_eq "$EXIT" "2" "set-but-empty brief Lane header is refused with exit 2"
assert_contains "$OUT" "precondition_failed" "empty brief Lane refusal is precondition_failed"

# 5. A CR next to the slug survives space/tab-only trimming and the documented
# CR rule refuses it (exit 2). Negative control: reverting to the old
# [[:space:]] trim makes this red — the CR is stripped and the lane accepted.
printf 'Lane:\rgpu-lead\r\n' > "$TEST_TMP/prompt-cr-lane.txt"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-cr-brief --prompt-file "$TEST_TMP/prompt-cr-lane.txt" 2>"$TEST_TMP/lane-cr-brief.err")"; EXIT=$?
[ "$EXIT" -eq 2 ] || printf 'cr-brief diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-cr-brief.err")" >&2
assert_eq "$EXIT" "2" "CR next to the brief Lane slug is refused with exit 2"
assert_contains "$OUT" "precondition_failed" "CR-adjacent Lane refusal is precondition_failed"

# 6. A CRLF blank line ends the header block: the Lane line after it is a BODY
# line and must NOT override the header's Lane. Negative control: reverting the
# LF-consumed-CR normalization makes this red — the lone CR on the blank line
# reads as a non-blank line, the header block never ends, and the body
# Lane line wins (x-lane:body-lane instead of x-lane:gpu-lead).
printf 'Lane: gpu-lead\r\n\r\nLane: body-lane\r\n' > "$TEST_TMP/prompt-crlf-blank-lane.txt"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-crlf-blank --prompt-file "$TEST_TMP/prompt-crlf-blank-lane.txt" 2>"$TEST_TMP/lane-crlf-blank.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'crlf-blank diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-crlf-blank.err")" >&2
assert_eq "$EXIT" "0" "CRLF blank line brief dispatch exits 0"
CRLFB_SHA="$(git -C "$SBX" rev-parse feat/lane-crlf-blank)"
assert_contains "$(git -C "$SBX" show "${CRLFB_SHA}:local-lane-auth.txt")" "x-lane:gpu-lead" "CRLF blank line ends the header block (body Lane does not override)"

# 7. An unterminated final Lane line keeps its trailing CR (read never consumed
# LF), so the documented CR rule refuses it (exit 2). Negative control:
# stripping the trailing CR unconditionally makes this red — the lane is
# accepted instead of refused.
printf 'x\r\nLane: gpu-lead\r' > "$TEST_TMP/prompt-unterminated-cr-lane.txt"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-unterminated-cr --prompt-file "$TEST_TMP/prompt-unterminated-cr-lane.txt" 2>"$TEST_TMP/lane-unterminated-cr.err")"; EXIT=$?
[ "$EXIT" -eq 2 ] || printf 'unterminated-cr diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-unterminated-cr.err")" >&2
assert_eq "$EXIT" "2" "unterminated final Lane line with trailing CR is refused with exit 2"
assert_contains "$OUT" "precondition_failed" "unterminated-CR Lane refusal is precondition_failed"

set_mode quota
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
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
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-down --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-down.err")"; EXIT=$?
assert_eq "$EXIT" "1" "other 429 keeps exit 1"
assert_contains "$OUT" '"status": "engine_unavailable"' "other 429 status stays engine_unavailable"
assert_contains "$OUT" '"reason": "engine_down"' "other 429 is engine_down"
assert_not_contains "$OUT" "quota_exhausted" "other 429 is not quota_exhausted"

finalize_test
