#!/usr/bin/env bash
# hooks/tests/session-start.test.sh — tests for the session-start Node.js hook.

. "$(dirname "$0")/lib.sh"

# Default fleet stub for every hook call in this suite. It does not list `fleet recent`, so no call
# reaches the operator's real fleet and the restore text carries no fleet-message line. Section 2b overrides it per call.
TEST_FLEET_DEFAULT_DIR="$TEST_TMP/fleet-default"
mkdir -p "$TEST_FLEET_DEFAULT_DIR"
printf '#!/bin/sh\nprintf "usage: fleet <command>\\n  fleet send <to>\\n  fleet decision claim <id>\\n"\nexit 1\n' > "$TEST_FLEET_DEFAULT_DIR/fleet"
chmod +x "$TEST_FLEET_DEFAULT_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$TEST_FLEET_DEFAULT_DIR/fleet"

# Ensure ~/.autopilot directories are set up in the sandboxed HOOK_HOME
mkdir -p "$HOOK_HOME/.autopilot"
mkdir -p "$HOOK_HOME/.autopilot/intent"

# 1. Test Base Context
run_hook session-start.js
assert_exit_code "$__RUN_EXIT" 0 "exit code 0 for normal run"
assert_contains "$__RUN_STDOUT" '"hookSpecificOutput"' "plugin output structure when CLAUDE_PLUGIN_ROOT is set"
assert_contains "$__RUN_STDOUT" "You have **Autopilot** lifecycle skills." "contains base autopilot context"
assert_not_contains "$__RUN_STDOUT" "| Trigger | Skill |" "duplicate 12-row skill table removed"
# Fleet-Task 01M9JGGC86QZG68P7YXQS9DZ87: the Agent brief first-line template is no longer injected at startup
# (dispatch-model-guard enforces it at dispatch time); the Token discipline pointer and record store line go with it.
assert_not_contains "$__RUN_STDOUT" "Agent brief first lines:" "brief header not injected at startup"
assert_not_contains "$__RUN_STDOUT" "Token discipline:" "token discipline pointer not injected at startup"

# Test environment without CLAUDE_PLUGIN_ROOT. Keep the parent stdin deliberately
# open through a FIFO while the direct hook invocation receives explicit EOF. The
# bounded timeout is an assertion: rc=124 means the hook inherited stdin and hung.
held_open_stdin="$TEST_TMP/held-open.stdin"
mkfifo "$held_open_stdin"
(
  exec 9>"$held_open_stdin"
  sleep 30
) &
stdin_holder_pid=$!
set +e
stdout_no_root=$(timeout 3s bash -c \
  'env -u CLAUDE_PLUGIN_ROOT HOME="$1" TMPDIR="$2" node "$3" </dev/null' \
  _ "$HOOK_HOME" "$HOOK_TMPDIR" "$HOOKS_DIR/session-start.js" \
  < "$held_open_stdin" 2>/dev/null)
stdout_no_root_exit=$?
set +e
kill "$stdin_holder_pid" 2>/dev/null || true
wait "$stdin_holder_pid" 2>/dev/null || true
assert_exit_code "$stdout_no_root_exit" 0 "no-root hook completes while parent stdin remains open"
assert_contains "$stdout_no_root" '"additional_context"' "raw output structure when CLAUDE_PLUGIN_ROOT is absent"

# 2. Compaction state recovery: per-session file, injected only on source=compact
# for the same session id, consumed (deleted) by the hook.
AP="$HOOK_HOME/.autopilot"
mkdir -p "$AP"
COMPACT_A='{"source":"compact","session_id":"sess-a"}'
COMPACT_B='{"source":"compact","session_id":"sess-b"}'
STARTUP_A='{"source":"startup","session_id":"sess-a"}'
age_file() { node -e "const fs=require('fs');const t=Date.now()-Number(process.argv[2])*3600*1000;fs.utimesSync(process.argv[1],new Date(t),new Date(t));" "$1" "$2"; }

echo "RestoreStateTestContent" > "$AP/compaction-state-sess-a.md"
run_hook session-start.js "$COMPACT_B"
assert_not_contains "$__RUN_STDOUT" "RestoreStateTestContent" "another session's compaction never injects this state"
assert_file_exists "$AP/compaction-state-sess-a.md" "another session's compaction leaves the file alone"

run_hook session-start.js "$STARTUP_A"
assert_not_contains "$__RUN_STDOUT" "RestoreStateTestContent" "startup for the same session id does not inject"
assert_file_exists "$AP/compaction-state-sess-a.md" "startup leaves a fresh file alone"

run_hook session-start.js "$COMPACT_A"
assert_contains "$__RUN_STDOUT" "[Autopilot State Recovery — Post-Compaction]" "contains recovery title"
assert_not_contains "$__RUN_STDOUT" "fleet recent --unseen" "restore wrapper no longer adds a fleet-message line"
assert_contains "$__RUN_STDOUT" "RestoreStateTestContent" "contains compaction state content"
assert_file_exists "$AP/compaction-state-sess-a.md" "D4: reading does not delete the checkpoint within its TTL"
run_hook session-start.js "$COMPACT_A"
assert_contains "$__RUN_STDOUT" "RestoreStateTestContent" "D4: a second compact start in the same session restores again"

# 2b. Fleet-message line in the restore text: only when the local fleet lists `fleet recent` (stubs only).
FLEET_LINE='fleet recent --unseen'
mkdir -p "$TEST_TMP/fleet-yes" "$TEST_TMP/fleet-no"
printf '#!/bin/sh\nprintf "usage: fleet <command>\\n  fleet send <to>\\n  fleet recent [--unseen]\\n  fleet decision claim <id>\\n"\nexit 1\n' > "$TEST_TMP/fleet-yes/fleet"
printf '#!/bin/sh\nprintf "usage: fleet <command>\\n  fleet send <to>\\n  fleet decision claim <id>\\n"\nexit 1\n' > "$TEST_TMP/fleet-no/fleet"
chmod +x "$TEST_TMP/fleet-yes/fleet" "$TEST_TMP/fleet-no/fleet"
echo "RestoreStateTestContent" > "$AP/compaction-state-sess-a.md"
AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet-yes/fleet" run_hook session-start.js "$COMPACT_A"
assert_not_contains "$__RUN_STDOUT" "$FLEET_LINE" "fleet supporting recent: the restore wrapper stays two lines and does not add a fleet-message line"
echo "RestoreStateTestContent" > "$AP/compaction-state-sess-a.md"
AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet-no/fleet" run_hook session-start.js "$COMPACT_A"
assert_contains "$__RUN_STDOUT" "RestoreStateTestContent" "fleet without recent: restore still injected"
assert_not_contains "$__RUN_STDOUT" "$FLEET_LINE" "fleet without recent: no fleet-message line"
echo "RestoreStateTestContent" > "$AP/compaction-state-sess-a.md"
AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-fleet" run_hook session-start.js "$COMPACT_A"
assert_contains "$__RUN_STDOUT" "RestoreStateTestContent" "no fleet binary: restore still injected"
assert_not_contains "$__RUN_STDOUT" "$FLEET_LINE" "no fleet binary: no fleet-message line"

# 3. Expired TTL (default 4h): not injected, and removed.
echo "RestoreStateTestContent" > "$AP/compaction-state-sess-a.md"
age_file "$AP/compaction-state-sess-a.md" 5
run_hook session-start.js "$COMPACT_A"
assert_not_contains "$__RUN_STDOUT" "[Autopilot State Recovery — Post-Compaction]" "should not contain recovery since it is expired"
assert_file_absent "$AP/compaction-state-sess-a.md" "an expired checkpoint is removed"

# 4. Custom TTL in config.json: 6h recovers a 5h-old file, not a 7h-old one.
echo '{"compaction_ttl_hours": 6}' > "$AP/config.json"
echo "RestoreStateTestContent" > "$AP/compaction-state-sess-a.md"
age_file "$AP/compaction-state-sess-a.md" 5
run_hook session-start.js "$COMPACT_A"
assert_contains "$__RUN_STDOUT" "[Autopilot State Recovery — Post-Compaction]" "should recover with custom TTL 6 hours when age is 5 hours"
echo "RestoreStateTestContent" > "$AP/compaction-state-sess-a.md"
age_file "$AP/compaction-state-sess-a.md" 7
run_hook session-start.js "$COMPACT_A"
assert_not_contains "$__RUN_STDOUT" "[Autopilot State Recovery — Post-Compaction]" "should not recover with custom TTL 6 hours when age is 7 hours"
rm -f "$AP/config.json"

# 4b. Sweep: the legacy global file goes at any age; another session's file
# goes only past the TTL.
echo "legacy" > "$AP/compaction-state.md"
echo "fresh" > "$AP/compaction-state-sess-c.md"
echo "stale" > "$AP/compaction-state-sess-d.md"
age_file "$AP/compaction-state-sess-d.md" 5
run_hook session-start.js "$STARTUP_A"
assert_file_absent "$AP/compaction-state.md" "legacy global checkpoint swept"
assert_file_exists "$AP/compaction-state-sess-c.md" "another session's fresh checkpoint kept"
assert_file_absent "$AP/compaction-state-sess-d.md" "another session's expired checkpoint swept"
rm -f "$AP"/compaction-state-*.md

# 5. Test Intent Resume Hint (Matching Hostname)
cwd_hash=$(node -e "const fs = require('fs'); const crypto = require('crypto'); console.log(crypto.createHash('sha1').update(fs.realpathSync('.')).digest('hex'));")
hostname=$(node -e "console.log(require('os').hostname() || 'unknown')")

intent_file="$HOOK_HOME/.autopilot/intent/${cwd_hash}.json"
echo "{\"hostname\":\"$hostname\",\"last_updated\":\"12:34\",\"last_tool_input_summary\":\"git commit -m 'hello'\",\"git_branch\":\"feat/test-branch\"}" > "$intent_file"

run_hook session-start.js
assert_not_contains "$__RUN_STDOUT" "[Autopilot Resume Hint]" "resume hint is not injected"

# 6. Test Intent Resume Hint (Mismatching Hostname)
echo "{\"hostname\":\"different-host-name\",\"last_updated\":\"12:34\",\"last_tool_input_summary\":\"git commit -m 'hello'\",\"git_branch\":\"feat/test-branch\"}" > "$intent_file"
run_hook session-start.js
assert_not_contains "$__RUN_STDOUT" "[Autopilot Resume Hint]" "should not contain resume hint for mismatching hostname"

# Clean up intent file
rm -f "$intent_file"

# 7. Test Intent Capture Disabled Warning
echo "1" > "$HOOK_HOME/.autopilot/intent-capture.disabled"
run_hook session-start.js
assert_contains "$__RUN_STDOUT" "⚠ intent-capture hook disabled" "contains disabled warning"

# Clean up warning flag
rm -f "$HOOK_HOME/.autopilot/intent-capture.disabled"

# 9. Test Fail-Open Posture (corrupt config.json / syntax error handling or unexpected crashes)
# Write a broken JSON to config.json
echo "invalid json content" > "$HOOK_HOME/.autopilot/config.json"
run_hook session-start.js
assert_exit_code "$__RUN_EXIT" 0 "fail-open on malformed config.json"
assert_contains "$__RUN_STDOUT" "You have **Autopilot** lifecycle skills." "base context still outputted"

finalize_test
