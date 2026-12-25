#!/usr/bin/env bash
# stop-aggregator-prefilter.test.sh — the sh member router in front of hooks/stop-aggregator.js
# (單 01M9V94HT5PSXH5PH9X1P428SF).
#
# The filter may exit 0 (start no node) ONLY when every member's own code proves it would do
# nothing on this Stop; any doubt keeps the member (fleet-hook-run.sh S5a precedent). Each
# mechanism case below therefore has two halves:
#   - with a stub `node` on PATH that records its argv: WHICH members survive the filter;
#   - the negative control with the real node: a "something to do" input still reaches the
#     original logic and the block lands on stdout, exit 0 — nothing that would block or prompt
#     may be filtered away.
# AUTOPILOT_STOP_PREFILTER=0 (the rollback switch) must call node with the full original argv.
. "$(dirname "$0")/lib.sh"

FILTER="$REPO_ROOT/hooks/stop-aggregator-prefilter.sh"
NEEDLES="$REPO_ROOT/hooks/stop-aggregator-needles.txt"
RULES="$REPO_ROOT/hooks/lib/owner-question-rules.js"
export TMPDIR="$TEST_TMP"
export HOME="$TEST_TMP/home"
# The real-node cases inherit this process's env into the members: without a pinned state dir,
# native-msg-record's outbox falls back to the inherited XDG_STATE_HOME (a host-wide writable
# dir in exam sandboxes), where the first run's `id:m1` row dedupes the would-block message away
# on every later run. Pin it like stop-aggregator.test.js does (envFor -> SB/xdg).
export AUTOPILOT_STATE_DIR="$TEST_TMP/state"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR"

# A stub node that records its argv and exits with the aggregator's all-pass shape (0, no output):
# every "did the filter start node / with which members" question is answered by the stub, so the
# member-selection logic is tested without paying a real node startup per case.
STUBBIN="$TEST_TMP/bin"
mkdir -p "$STUBBIN"
NODE_CALLS="$TEST_TMP/node-calls"
cat >"$STUBBIN/node" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >>"$NODE_CALLS"
EOF
chmod +x "$STUBBIN/node"

STEMS=(native-msg-record redo-on-reject owner-question-guard askpm-remind context-land-gate per-turn-gate pm-p0-stop-gate pm-backlog-stop-gate)
FULL_ARGS="native-msg-record redo-on-reject owner-question-guard askpm-remind context-land-gate per-turn-gate pm-p0-stop-gate pm-backlog-stop-gate"

SID=bench-stop-agg
XDG="$TEST_TMP/xdg"

ok() { __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }

# run_stub <transcript-file> [cwd] — filter with the stub node; stdout/exit of the stub run land
# in out/exit, the recorded node argv lines in NODE_CALLS (one line per node start).
run_stub() {
  local tp=$1 cwd=${2:-$REPO_ROOT}
  : >"$NODE_CALLS"
  printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop","stop_hook_active":false}\n' \
    "$SID" "$tp" "$cwd" >"$TEST_TMP/stdin.json"
  PATH="$STUBBIN:$PATH" HOME="$HOME" TMPDIR="$TEST_TMP" XDG_RUNTIME_DIR="$XDG" \
    CLAUDE_PLUGIN_ROOT="$REPO_ROOT" FLEET_ADDRESS="org/bench-seat--claude" \
    sh "$FILTER" "${STEMS[@]}" <"$TEST_TMP/stdin.json" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
  exit_code=$?
}

# run_stub_noseat <transcript-file> — run_stub with no seat env at all: the seat is
# unknowable, so the seat-dropped members must stay (node starts).
run_stub_noseat() {
  local tp=$1
  : >"$NODE_CALLS"
  printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop","stop_hook_active":false}\n' \
    "$SID" "$tp" "$REPO_ROOT" >"$TEST_TMP/stdin.json"
  PATH="$STUBBIN:$PATH" HOME="$HOME" TMPDIR="$TEST_TMP" XDG_RUNTIME_DIR="$XDG" \
    CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    sh "$FILTER" "${STEMS[@]}" <"$TEST_TMP/stdin.json" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
  exit_code=$?
}

# run_real <transcript-file> — the real node, real members: the negative-control half.
run_real() {
  local tp=$1
  printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop","stop_hook_active":false}\n' \
    "$SID" "$tp" "$REPO_ROOT" >"$TEST_TMP/stdin.json"
  HOME="$HOME" TMPDIR="$TEST_TMP" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" FLEET_ADDRESS="org/bench-seat--claude" \
    sh "$FILTER" "${STEMS[@]}" <"$TEST_TMP/stdin.json" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
  exit_code=$?
}

# --- 1. the common path: nothing to do, no node at all --------------------------
clean_tp="$TEST_TMP/clean.jsonl"
printf '%s\n' '{"type":"user","message":{"role":"user","content":"bench"},"sessionId":"bench-stop-agg"}' >"$clean_tp"
run_stub "$clean_tp"
assert_eq 0 "$exit_code" "all-idle: exit 0"
assert_eq "" "$(cat "$NODE_CALLS")" "all-idle: no node started"
assert_eq "" "$(cat "$TEST_TMP/out")" "all-idle: no stdout, like an all-pass run"

# An unset plugin root resolves from the script; a missing helper keeps every member.
: >"$NODE_CALLS"
env -u CLAUDE_PLUGIN_ROOT PATH="$STUBBIN:$PATH" FLEET_ADDRESS="org/bench-seat--claude" \
  sh "$FILTER" "${STEMS[@]}" <"$TEST_TMP/stdin.json" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
assert_eq 0 "$?" "unset root: exit matches normal all-idle run"
assert_eq "" "$(cat "$NODE_CALLS")" "unset root: same all-idle routing"
mkdir -p "$TEST_TMP/missing-plugin/hooks"
cp "$FILTER" "$TEST_TMP/missing-plugin/hooks/"
: >"$NODE_CALLS"
PATH="$STUBBIN:$PATH" CLAUDE_PLUGIN_ROOT="$TEST_TMP/missing-plugin" FLEET_ADDRESS="org/bench-seat--claude" \
  sh "$TEST_TMP/missing-plugin/hooks/stop-aggregator-prefilter.sh" "${STEMS[@]}" <"$TEST_TMP/stdin.json" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
assert_eq 0 "$?" "missing helper: node exits successfully"
assert_contains "$(cat "$NODE_CALLS")" "$FULL_ARGS" "missing helper: all members reach node"

# --- 2. negative control (real node): the would-block input still blocks --------
queued_tp="$TEST_TMP/queued.jsonl"
printf '%s\n' '{"type":"attachment","attachment":{"type":"queued_command","origin":{"kind":"peer","from":"peer-x--claude/s-1","msg_id":"m1"},"prompt":"please approve my request for credentials"}}' >"$queued_tp"
run_real "$queued_tp"
assert_eq 0 "$exit_code" "would-block: exit 0 (Stop blocks via stdout)"
assert_contains "$(cat "$TEST_TMP/out")" '"decision":"block"' "would-block: the block lands"

# --- 3. rollback switch: full argv reaches node ---------------------------------
run_stub "$clean_tp"
assert_eq "" "$(cat "$NODE_CALLS")" "pre-rollback sanity: switch unset means the filter decided"
PATH="$STUBBIN:$PATH" HOME="$HOME" TMPDIR="$TEST_TMP" XDG_RUNTIME_DIR="$XDG" \
  CLAUDE_PLUGIN_ROOT="$REPO_ROOT" FLEET_ADDRESS="org/bench-seat--claude" AUTOPILOT_STOP_PREFILTER=0 \
  sh "$FILTER" "${STEMS[@]}" <"$TEST_TMP/stdin.json" >/dev/null 2>&1
assert_eq 1 "$(wc -l <"$NODE_CALLS")" "rollback: exactly one node start"
assert_contains "$(cat "$NODE_CALLS")" "$FULL_ARGS" "rollback: the full original argv"

# --- 4. partial routing: channel keeps redo-on-reject, drops the idle others ----
channel_tp="$TEST_TMP/channel.jsonl"
printf '%s\n' '{"type":"user","message":{"role":"user","content":"<channel source=\"fleet\">請處理 01M9V94HT5PSXH5PH9X1P428SF</channel>"},"sessionId":"bench-stop-agg"}' >"$channel_tp"
run_stub "$channel_tp"
assert_eq 1 "$(wc -l <"$NODE_CALLS")" "channel: one node start"
assert_contains "$(cat "$NODE_CALLS")" "redo-on-reject" "channel: redo-on-reject kept"
assert_not_contains "$(cat "$NODE_CALLS")" "native-msg-record" "channel: idle native-msg-record dropped"

# --- 5. owner-question-guard needles --------------------------------------------
question_tp="$TEST_TMP/question.jsonl"
printf '%s\n' '{"type":"user","message":{"role":"user","content":"要你批准的事還在等。"},"sessionId":"bench-stop-agg"}' >"$question_tp"
run_stub "$question_tp"
assert_contains "$(cat "$NODE_CALLS")" "owner-question-guard" "question text: owner-question-guard kept"

# reply_language configured keeps the member even on a needle-free transcript
printf '%s\n' '{"reply_language":"zh-Hant"}' >"$HOME/.autopilot/config.json"
run_stub "$clean_tp"
assert_contains "$(cat "$NODE_CALLS")" "owner-question-guard" "reply_language config: owner-question-guard kept"
rm -f "$HOME/.autopilot/config.json"

# --- 6. PM seat: env-defined non-pm seat drops the PM members -------------------
run_stub "$clean_tp"
assert_not_contains "$(cat "$NODE_CALLS")" "pm-p0-stop-gate" "non-PM seat: pm-p0-stop-gate dropped"
assert_not_contains "$(cat "$NODE_CALLS")" "pm-backlog-stop-gate" "non-PM seat: pm-backlog-stop-gate dropped"
# negative control: the program console.json flips the isPmConsole members back on
pm_cwd="$TEST_TMP/pm-console-fixture"
mkdir -p "$pm_cwd/.claude" "$pm_cwd/.git"
printf '%s\n' '{"schema":"autopilot.console/1","mode":"program"}' >"$pm_cwd/.claude/console.json"
printf 'ref: refs/heads/main\n' >"$pm_cwd/.git/HEAD"
run_stub "$clean_tp" "$pm_cwd"
assert_contains "$(cat "$NODE_CALLS")" "askpm-remind" "program console.json: askpm-remind kept"

# no seat env at all: the seat is unknowable, so the PM-seat members stay (node starts).
# Negative control: the ${seataddr+x} version treated the cleared seataddr as defined and
# dropped them, starting no node — this assert turns red there.
run_stub_noseat "$clean_tp"
assert_contains "$(cat "$NODE_CALLS")" "pm-p0-stop-gate" "no seat env: pm-p0-stop-gate kept (node starts)"
assert_contains "$(cat "$NODE_CALLS")" "redo-on-reject" "no seat env: redo-on-reject kept"

# --- 7. context-land-gate / per-turn-gate state ---------------------------------
run_stub "$clean_tp"
assert_not_contains "$(cat "$NODE_CALLS")" "context-land-gate" "no state file: context-land-gate dropped"
assert_not_contains "$(cat "$NODE_CALLS")" "per-turn-gate" "not armed: per-turn-gate dropped"
# The state lives in the live dir the filter consults (lib.sh points AUTOPILOT_LIVE_DIR at a
# per-test dir; fall back to the XDG candidate when it is not set).
live_root=${AUTOPILOT_LIVE_DIR:-$XDG/autopilot}
mkdir -p "$live_root/context-budget" "$live_root/per-turn-gate"
printf '%s\n' '{"landFire":{}}' >"$live_root/context-budget/$SID.json"
printf '%s\n' '{}' >"$live_root/per-turn-gate/$SID.gate.json"
run_stub "$clean_tp"
assert_contains "$(cat "$NODE_CALLS")" "context-land-gate" "state file present: context-land-gate kept"
assert_contains "$(cat "$NODE_CALLS")" "per-turn-gate" "gate file present: per-turn-gate kept"

# --- 7b. uid unknown (both lookups fail): fail closed on the default branch -----
# The real /proc/self/status always yields a uid and this sandbox cannot mask /proc, so the test
# drives the uid-unknown branch through the two documented test seams: AUTOPILOT_STOP_PREFILTER_PROC_STATUS
# (the worker-containment.sh WORKER_MOUNT_PROC_STATUS precedent) points at a status file without a
# Uid line, and a stub `id` that exits 1 defeats the `id -u` fallback. With the uid unknown the
# default candidate branch cannot name the uid-derived dirs, so the list is incomplete and the two
# state-gated members must be KEPT even though the visible candidates hold no state (review
# live-uid-lookup). Negative control: without the fail-closed guard both members drop on the
# incomplete list and no node starts — the asserts below turn red there.
printf 'Name:\tk\nPid:\t1\n' >"$TEST_TMP/status-nouid"
printf '#!/bin/sh\nexit 1\n' >"$STUBBIN/id"
chmod +x "$STUBBIN/id"
# Clear the state files section 7 planted, so the XDG/HOME candidates are a real absence:
rm -f "$XDG/autopilot/context-budget/$SID.json" "$XDG/autopilot/per-turn-gate/$SID.gate.json" \
  "${AUTOPILOT_LIVE_DIR:-/nonexistent}/context-budget/$SID.json" \
  "${AUTOPILOT_LIVE_DIR:-/nonexistent}/per-turn-gate/$SID.gate.json"
: >"$NODE_CALLS"
printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop","stop_hook_active":false}\n' \
  "$SID" "$clean_tp" "$REPO_ROOT" >"$TEST_TMP/stdin.json"
env -u AUTOPILOT_LIVE_DIR \
  PATH="$STUBBIN:$PATH" HOME="$HOME" TMPDIR="$TEST_TMP" XDG_RUNTIME_DIR="$XDG" \
  AUTOPILOT_STOP_PREFILTER_PROC_STATUS="$TEST_TMP/status-nouid" \
  CLAUDE_PLUGIN_ROOT="$REPO_ROOT" FLEET_ADDRESS="org/bench-seat--claude" \
  sh "$FILTER" "${STEMS[@]}" <"$TEST_TMP/stdin.json" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
uid_unknown_rc=$?
assert_eq 0 "$uid_unknown_rc" "uid unknown: exit 0"
assert_contains "$(cat "$NODE_CALLS")" "context-land-gate" "uid unknown: context-land-gate kept (incomplete candidate list)"
assert_contains "$(cat "$NODE_CALLS")" "per-turn-gate" "uid unknown: per-turn-gate kept (incomplete candidate list)"
rm -f "$STUBBIN/id"

# --- 8. every doubt falls through to node with the full argv --------------------
run_stub "$TEST_TMP/missing-transcript.jsonl"
assert_contains "$(cat "$NODE_CALLS")" "$FULL_ARGS" "unreadable transcript: full argv, no drops"

# needle file missing: the owner-question-guard condition is unknowable, so the member is
# kept (node starts). Negative control: the pre-dead-code version dropped it and started no
# node at all, which this assert turns red.
mv "$NEEDLES" "$NEEDLES.absent"
run_stub "$clean_tp"
assert_contains "$(cat "$NODE_CALLS")" "owner-question-guard" "needle file missing: owner-question-guard kept (node starts)"
mv "$NEEDLES.absent" "$NEEDLES"

# --- 9. needle drift tripwire ----------------------------------------------------
# Every pattern line in owner-question-rules.js that the guard can hit must contain at least one
# needle as a literal substring; a new pattern whose text carries none of them turns this red and
# the author adds a needle (hooks/stop-aggregator-needles.txt).
needle_hit() {
  local line=$1 n
  while IFS= read -r n; do
    case $n in ''|\#*) continue ;; esac
    case $line in *"$n"*) return 0 ;; esac
  done <"$NEEDLES"
  return 1
}
awk '/^const HIT_PATTERNS = \{/ {inblk = 1; next} inblk && /^\};/ {inblk = 0} inblk && /\/.*\//' "$RULES" |
while IFS= read -r pattern_line; do
  case $pattern_line in *[[:blank:]]'//'*|'// '*) continue ;; esac
  needle_hit "$pattern_line" || fail "needle drift: no needle covers: $pattern_line"
done
for constant in 'STEP_CUE = ' 'PHYSICAL_VERB = ' 'DUTY = ' 'EN_STEP = ' 'BARE_IMPERATIVE = ' \
  'OPERATOR_ASK = ' 'CONDITION_ON_OWNER = ' 'BARE_PAIBAN = ' 'RULE_OWNERSHIP = ' \
  'RULE_CONSEQUENCE = ' 'BARE_DECIDE_TAIL = '; do
  line=$(grep -F "$constant" "$RULES" | head -1)
  [ -n "$line" ] || { fail "needle drift: $constant not found in owner-question-rules.js"; continue; }
  needle_hit "$line" || fail "needle drift: no needle covers $constant"
done
ok "needle drift tripwire walked the rule constants"

# --- 10. removed names from hooks.json 23ce19828 are kept for node, and a live member still blocks
# pm-intake-b, inbox-drain-gate, pm-own-fault-gate are no longer members, and fleet-stop went away with
# 01MAKR2MQWD241R4T6S3KGD50Q. The filter does not know the member table; it forwards them.
# stop-aggregator then skips only the removed names and still blocks.
OLD_STOP="native-msg-record operator-quote-source-guard redo-on-reject owner-question-guard fleet-stop pm-intake-b askpm-remind context-land-gate inbox-drain-gate per-turn-gate pm-p0-stop-gate pm-own-fault-gate pm-backlog-stop-gate"
old_pm="$TEST_TMP/old-pm"
mkdir -p "$old_pm/.git" "$old_pm/.claude"
printf 'ref: x\n' >"$old_pm/.git/HEAD"
printf '%s\n' '{"schema":"autopilot.console/1","mode":"program"}' >"$old_pm/.claude/console.json"
old_tp="$TEST_TMP/old-stop.jsonl"
printf '%s\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"請你確認是否要合併這個分支。"}]}}' >"$old_tp"
printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop","stop_hook_active":false}\n' \
  "old-stop-skip" "$old_tp" "$old_pm" >"$TEST_TMP/old-stdin.json"
env -u FLEET_ADDRESS -u AUTOPILOT_FLEET_ADDRESS \
  HOME="$HOME" TMPDIR="$TEST_TMP" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
  FLEET_BIN=/bin/false AUTOPILOT_HOOK_LOG=off AUTOPILOT_REPLY_LANGUAGE=off \
  AUTOPILOT_GATE_ASSUME_BLOCK=1 \
  AUTOPILOT_PATROL_ROLLUP_MS=0 \
  sh "$FILTER" $OLD_STOP <"$TEST_TMP/old-stdin.json" >"$TEST_TMP/old-out" 2>"$TEST_TMP/old-err"
exit_code=$?
assert_eq "0" "$exit_code" "old Stop argv through the prefilter exits 0"
grep -q 'owner-question-guard' "$TEST_TMP/old-out" || fail "old Stop argv: remaining guard did not block: $(cat "$TEST_TMP/old-out") $(cat "$TEST_TMP/old-err")"
grep -q '"decision":"block"' "$TEST_TMP/old-out" || fail "old Stop argv: decision was not block"
ok "old Stop registration skips removed names and still blocks"

finalize_test
