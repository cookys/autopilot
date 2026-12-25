#!/usr/bin/env bash
# reenabled-blockers.test.sh — positive block/allow behavior for the hooks
# re-enabled (opt-in) by the /dev/stdin → fd-0 read fix: the two PreToolUse
# blockers + session-summary (Stop).
#
# These hooks were parked by the v2.7.4 disable batch because opening the
# '/dev/stdin' PATH throws ENXIO in the Bun-spawned hook environment (#6305).
# The fix reads fd 0 directly. run_hook feeds stdin via a here-string (fd 0),
# so this exercises the fd-0 read path AND the block/allow logic.
#
# NOTE: a here-string makes fd 0 a real readable file, so this cannot reproduce
# the production ENXIO; it guards the read pattern + decision logic. The ENXIO
# delivery itself is verified e2e against live Claude Code (see CHANGELOG).
#
# Assertions run in the main shell (no subshells — those can't update the
# lib.sh bookkeeping arrays). cwd is saved/restored around git-repo hooks.

. "$(dirname "$0")/lib.sh"

# These three hooks are opt-in (default-off, gated by _shared/opt-in.js since v2.26.2).
# This test verifies their block/allow BEHAVIOR, so enable them via the documented
# ~/.autopilot/config.json switch (HOME is HOOK_HOME inside run_hook).
mkdir -p "$HOOK_HOME/.autopilot"
cat > "$HOOK_HOME/.autopilot/config.json" <<'JSON'
{"hooks":{"branch-protection":true,"commit-secret-scan":true,"session-summary":true}}
JSON

START_PWD="$PWD"
mkgit() { mkdir -p "$1"; cd "$1"; git init -q -b "$2"; git config user.email t@t; git config user.name t; }

# ---- branch-protection: PreToolUse/Bash (runs git in cwd) ----
mkgit "$TEST_TMP/repo-main" main
echo a > f; git add f; git commit -qm init

run_hook "branch-protection.js" '{"tool_input":{"command":"git commit -m x"}}'
assert_exit_code "$__RUN_EXIT" "2" "branch-protection blocks commit on main"
assert_contains "$__RUN_STDERR" "protected branch" "branch-protection names the protected branch"

git checkout -q -b feature/x
run_hook "branch-protection.js" '{"tool_input":{"command":"git commit -m x"}}'
assert_exit_code "$__RUN_EXIT" "0" "branch-protection allows commit on a feature branch"

run_hook "branch-protection.js" '{"tool_input":{"command":"ls -la"}}'
assert_exit_code "$__RUN_EXIT" "0" "branch-protection ignores non-git commands"

# ---- commit-secret-scan: PreToolUse/Bash (scans staged diff) ----
AWS_TEST_KEY='AKIA''IOSFODNN7EXAMPLE'
mkgit "$TEST_TMP/repo-secret" feature
printf 'key = "%s"\n' "$AWS_TEST_KEY" > creds.txt; git add creds.txt
run_hook "commit-secret-scan.js" '{"tool_input":{"command":"git commit -m x"}}'
assert_exit_code "$__RUN_EXIT" "2" "commit-secret-scan blocks commit with a staged AWS key"
assert_contains "$__RUN_STDERR" "secrets" "commit-secret-scan reports the secret"
assert_not_contains "$__RUN_STDERR" "$AWS_TEST_KEY" "commit-secret-scan redacts the full added secret"

mkgit "$TEST_TMP/repo-secret-removal" feature
printf 'key = "%s"\n' "$AWS_TEST_KEY" > creds.txt
git add creds.txt
git commit -qm initial
printf 'key removed\n' > creds.txt
git add creds.txt
run_hook "commit-secret-scan.js" '{"tool_input":{"command":"git commit -m remove-secret"}}'
assert_exit_code "$__RUN_EXIT" "0" "commit-secret-scan allows deletion-only removal of a secret"

mkgit "$TEST_TMP/repo-clean" feature
echo "clean code" > app.js; git add app.js
run_hook "commit-secret-scan.js" '{"tool_input":{"command":"git commit -m x"}}'
assert_exit_code "$__RUN_EXIT" "0" "commit-secret-scan allows a clean commit"

cd "$START_PWD"

# ---- session-summary: Stop (fd-0 read; content discarded, writes from git+env) ----
# run_hook sandboxes HOME to $HOOK_HOME, so the summary lands under the sandbox.
run_hook "session-summary.js" '{"session_id":"sstest","hook_event_name":"Stop"}'
assert_exit_code "$__RUN_EXIT" "0" "session-summary exits 0"
SESS_DIR="$HOOK_HOME/.claude/sessions"
if compgen -G "$SESS_DIR/*.md" >/dev/null; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  assert_contains "$(cat "$SESS_DIR"/*.md)" "Git Status" "session-summary writes a session md with git status"
else
  fail "session-summary did not write a session md under $SESS_DIR"
fi

finalize_test
