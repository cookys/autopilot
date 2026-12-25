#!/usr/bin/env bash
# stop-sh-prefilters.test.sh — the two pure-sh Stop prefilters of 單 01MA6CR59EE13MR5XBR6A7CWF4:
#   hooks/unmerged-ship-advisory.sh  in front of hooks/unmerged-ship-advisory.js
#   hooks/opt-in-multiplexer-stop.sh in front of `hooks/opt-in-multiplexer.js Stop`
# A stub `node` on PATH records its argv into NODE_CALLS and its stdin byte-exact into
# NODE_CALLS.stdin, so "did the filter start node" and "what did node receive" are both
# answered without a real node start. HOME, the live dir and every fixture path live under
# the per-test sandbox; no /home/ paths anywhere. Negative control (evidence-discipline §58):
# a mutant of filter 1 whose 15-minute check is always true must turn the "16 minutes ago"
# case red — no node, where the real filter starts one.
. "$(dirname "$0")/lib.sh"

F1="$REPO_ROOT/hooks/unmerged-ship-advisory.sh"
F2="$REPO_ROOT/hooks/opt-in-multiplexer-stop.sh"
export TMPDIR="$TEST_TMP"
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"

STUBBIN="$TEST_TMP/bin"
mkdir -p "$STUBBIN"
NODE_CALLS="$TEST_TMP/node-calls"
cat >"$STUBBIN/node" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >>"$NODE_CALLS"
cat >"$NODE_CALLS.stdin"
printf stub-out
printf stub-err >&2
exit \${STUB_RC:-0}
EOF
chmod +x "$STUBBIN/node"

LIVE="$TEST_TMP/live"
SID=bench-stop-sh
REPO_CWD="$TEST_TMP/proj"
mkdir -p "$REPO_CWD/.git" "$REPO_CWD/.claude"
printf 'ref: refs/heads/main\n' >"$REPO_CWD/.git/HEAD"

ok() { __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }

# run1/run2 <payload-file> [VAR=value ...] — run the filter with the stub node; rc and the
# recorded argv/stdin land in rc / NODE_CALLS / NODE_CALLS.stdin. The env words go through
# `env`: words resulting from "$@" expansion are not re-read as assignment prefixes.
run1() {
  local p=$1; shift
  : >"$NODE_CALLS"; : >"$NODE_CALLS.stdin"
  env PATH="$STUBBIN:$PATH" HOME="$HOME" TMPDIR="$TEST_TMP" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$LIVE" "$@" \
    sh "$F1" <"$p" >"$TEST_TMP/out1" 2>"$TEST_TMP/err1"
  rc=$?
}
run2() {
  local p=$1; shift
  : >"$NODE_CALLS"; : >"$NODE_CALLS.stdin"
  env PATH="$STUBBIN:$PATH" HOME="$HOME" TMPDIR="$TEST_TMP" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$LIVE" AUTOPILOT_CONFIG_FILE= FLEET_ADDRESS="org/bench-seat--claude" \
    "$@" sh "$F2" <"$p" >"$TEST_TMP/out2" 2>"$TEST_TMP/err2"
  rc=$?
}
run2_env() { # run2 without the seat env: the seat is unknowable. env -u flags must come
  local p=$1; shift # before the assignments, so "$@" (the -u flags) is passed first.
  : >"$NODE_CALLS"; : >"$NODE_CALLS.stdin"
  env "$@" PATH="$STUBBIN:$PATH" HOME="$HOME" TMPDIR="$TEST_TMP" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$LIVE" AUTOPILOT_CONFIG_FILE= \
    sh "$F2" <"$p" >"$TEST_TMP/out2" 2>"$TEST_TMP/err2"
  rc=$?
}

# pay <file> <sid> <cwd> — a Stop payload WITHOUT a trailing newline.
pay() {
  printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop","stop_hook_active":false}' \
    "$2" "$TEST_TMP/t.jsonl" "$3" >"$1"
}
stamp() { # stamp <fresh|stale> <filename...> — a throttle stamp in the live dir
  mkdir -p "$LIVE/unmerged-ship"
  local f
  for f in "$@"; do
    printf '%s\n' '{"last_scan_at":1}' >"$LIVE/unmerged-ship/$f"
    if [ "$1" = stale ]; then touch -d '16 minutes ago' "$LIVE/unmerged-ship/$f"; fi
  done
}
clear_stamps() { rm -rf "$LIVE/unmerged-ship"; }
node_starts() { wc -l <"$NODE_CALLS" | tr -d ' '; }

# --- filter 1: the 15-minute throttle --------------------------------------------
P1="$TEST_TMP/p1.json"
pay "$P1" "$SID" "$REPO_CWD"

stamp fresh "scan-0123456789abcdef-$SID.json"
run1 "$P1"
assert_eq "$rc" 0 "f1 fresh stamp: exit 0"
assert_eq "$(node_starts)" 0 "f1 fresh stamp: no node"

stamp stale "scan-0123456789abcdef-$SID.json"
run1 "$P1"
assert_eq "$(node_starts)" 1 "f1 stamp 16 minutes old: node starts"
assert_contains "$(cat "$NODE_CALLS")" "unmerged-ship-advisory.js" "f1: node gets the advisory"
assert_contains "$(cat "$NODE_CALLS")" "proc-preload.js" "f1: node loads the preload"
cmp -s "$P1" "$NODE_CALLS.stdin"
assert_eq "$?" 0 "f1: stdin byte-exact (no trailing newline)"

stamp fresh "scan-fedcba9876543210-other-session.json"
run1 "$P1"
assert_eq "$(node_starts)" 1 "f1 another session scanned: node starts"

printf '{"cwd":"%s","hook_event_name":"Stop"}' "$REPO_CWD" >"$TEST_TMP/nosid.json"
run1 "$TEST_TMP/nosid.json"
assert_eq "$(node_starts)" 1 "f1 no session_id: node starts"

run1 "$P1" AUTOPILOT_LIVE_DIR="$TEST_TMP/live dir"
assert_eq "$(node_starts)" 1 "f1 live dir path with a space: node starts"

clear_stamps
run1 "$P1" AUTOPILOT_UNMERGED_SHIP=Off
assert_eq "$rc" 0 "f1 opt-out env (any case): exit 0"
assert_eq "$(node_starts)" 0 "f1 opt-out env: no node"

# Chinese payload, no trailing newline: node receives the bytes unchanged.
printf '{"session_id":"%s","cwd":"%s","hook_event_name":"Stop","last_assistant_message":"中文回覆，含全形標點。"}' \
  "$SID" "$REPO_CWD" >"$TEST_TMP/p2.json"
run1 "$TEST_TMP/p2.json"
assert_eq "$(node_starts)" 1 "f1 chinese payload: node starts"
cmp -s "$TEST_TMP/p2.json" "$NODE_CALLS.stdin"
assert_eq "$?" 0 "f1 chinese payload: stdin byte-exact"

# Negative control (§58): with the 15-minute judgment broken to always hold, the
# "16 minutes ago" case must turn red — the mutant starts no node where the real
# filter starts one, so the case above discriminates.
stamp stale "scan-0123456789abcdef-$SID.json"
MUTANT="$TEST_TMP/mutant.sh"
sed 's/recent=\$(find.*/recent=always/' "$F1" >"$MUTANT"
: >"$NODE_CALLS"; : >"$NODE_CALLS.stdin"
env PATH="$STUBBIN:$PATH" HOME="$HOME" TMPDIR="$TEST_TMP" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
  AUTOPILOT_LIVE_DIR="$LIVE" sh "$MUTANT" <"$P1" >"$TEST_TMP/outm" 2>"$TEST_TMP/errm"
mrc=$?
assert_eq "$mrc" 0 "negative control: mutant exits 0"
assert_eq "$(node_starts)" 0 "negative control: broken -mmin check turns the 16-min case red (no node)"

# --- filter 2: the multiplexer gate ------------------------------------------------
# Plain seat: five switches unset, no config, non-PM seat, no program console above cwd.
P2="$TEST_TMP/p2-stop.json"
pay "$P2" "$SID" "$REPO_CWD"
run2 "$P2"
assert_eq "$rc" 0 "f2 plain seat: exit 0"
assert_eq "$(node_starts)" 0 "f2 plain seat: no node"

# PM seat: the askpm-log Stop half may run.
run2 "$P2" FLEET_ADDRESS="org/pm--claude" STUB_RC=3
assert_eq "$rc" 3 "f2 PM seat: node's exit code passes through"
assert_contains "$(cat "$NODE_CALLS")" "opt-in-multiplexer.js" "f2: node gets the multiplexer"
assert_contains "$(cat "$NODE_CALLS")" "Stop" "f2: node gets the Stop event"
cmp -s "$P2" "$NODE_CALLS.stdin"
assert_eq "$?" 0 "f2 PM seat: stdin byte-exact"
assert_contains "$(cat "$TEST_TMP/out2")" "stub-out" "f2: node stdout passes through"
assert_contains "$(cat "$TEST_TMP/err2")" "stub-err" "f2: node stderr passes through"

# No seat env at all: the seat is unknowable, node runs.
run2_env "$P2" -u FLEET_ADDRESS -u AUTOPILOT_FLEET_ADDRESS
assert_eq "$(node_starts)" 1 "f2 no seat env: node starts"

# A program-mode console.json above the cwd: the gate keeps node.
printf '%s\n' '{"schema":"autopilot.console/1","mode":"program"}' >"$REPO_CWD/.claude/console.json"
run2 "$P2"
assert_eq "$(node_starts)" 1 "f2 PM console above cwd: node starts"
rm -f "$REPO_CWD/.claude/console.json"

# Each of the five switches set (even to an explicit off) keeps node.
for v in AUTOPILOT_HOOK_SESSION_SUMMARY AUTOPILOT_HOOK_CHECK_CONSOLE AUTOPILOT_HOOK_BATCH_FORMAT \
  AUTOPILOT_HOOK_ASKPM_LOG AUTOPILOT_HOOK_ASKPM_REMIND; do
  run2 "$P2" "$v=1"
  assert_eq "$(node_starts)" 1 "f2 $v set: node starts"
done

# The config file mentioning any of the four stems (or hiding one behind a \u escape) keeps node.
CFG="$TEST_TMP/config.json"
for s in session-summary check-console batch-format askpm; do
  printf '{"hooks":{"%s":true}}' "$s" >"$CFG"
  run2 "$P2" AUTOPILOT_CONFIG_FILE="$CFG"
  assert_eq "$(node_starts)" 1 "f2 config mentions $s: node starts"
done
printf '%s\n' '{"hooks":{"session summary":true}}' >"$CFG"
sed -i 's/session summary/session\\u002dsummary/' "$CFG"
run2 "$P2" AUTOPILOT_CONFIG_FILE="$CFG"
assert_eq "$(node_starts)" 1 "f2 config with a backslash-u escape: node starts"

# Unreadable config: doubt, node starts. (Root reads anything; skip there.)
if [ "$(id -u)" = 0 ]; then
  printf 'SKIP [stop-sh-prefilters] running as root: the unreadable-config case cannot be arranged\n'
  ok
else
  printf '%s\n' '{}' >"$CFG"
  chmod 000 "$CFG"
  run2 "$P2" AUTOPILOT_CONFIG_FILE="$CFG"
  chmod 644 "$CFG"
  assert_eq "$(node_starts)" 1 "f2 unreadable config: node starts"
fi

# --- shared helpers unreadable: doubt, node starts ---------------------------------
# The multiplexer gate's last condition reads two shared files. A copy of the plugin tree
# (hooks/tests/lib/plugin-copy.js, the fresh-host-boot.test.sh practice) loses one file at a
# time; every other "no node" condition holds, and the spec's "any doubt starts node" must
# still hold. The copy with both helpers intact is the control: it is no doubt.
PLG="$TEST_TMP/plugin-copy"
node -e 'require(process.argv[1] + "/hooks/tests/lib/plugin-copy").copyPlugin(process.argv[1], process.argv[2]);' \
  "$REPO_ROOT" "$PLG"
run2 "$P2" CLAUDE_PLUGIN_ROOT="$PLG"
assert_eq "$(node_starts)" 0 "plugin copy with helpers intact: no node (the copy itself is no doubt)"

rm "$PLG/hooks/_shared/pm-seat.sh"
run2 "$P2" CLAUDE_PLUGIN_ROOT="$PLG"
assert_eq "$(node_starts)" 1 "f2 pm-seat.sh missing: node starts"
cp "$REPO_ROOT/hooks/_shared/pm-seat.sh" "$PLG/hooks/_shared/pm-seat.sh"

rm "$PLG/hooks/_shared/pm-console-walk.sh"
run2 "$P2" CLAUDE_PLUGIN_ROOT="$PLG"
assert_eq "$(node_starts)" 1 "f2 pm-console-walk.sh missing: node starts"

# Filter 1 pins the same rule for its shared helper: live-dir-candidates.sh missing is
# doubt even with a fresh stamp (the one case that otherwise exits 0 without node).
stamp fresh "scan-0123456789abcdef-$SID.json"
rm "$PLG/hooks/_shared/live-dir-candidates.sh"
run1 "$P1" CLAUDE_PLUGIN_ROOT="$PLG"
assert_eq "$(node_starts)" 1 "f1 live-dir-candidates.sh missing: node starts"

finalize_test
