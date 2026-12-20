#!/usr/bin/env bash
# die_precondition appends one refusals row carrying fleet_task. A committed
# manifest gets the same field from dispatch_attr_fields (the writer passes the
# commit sha only when final_status is set). Sandbox HOME and XDG_RUNTIME_DIR.
. "$(dirname "$0")/lib.sh"

export HOME="$TEST_TMP/home"
export XDG_RUNTIME_DIR="$TEST_TMP/xdg"
mkdir -p "$HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$HOME" "$XDG_RUNTIME_DIR"
REFUSALS="$XDG_RUNTIME_DIR/autopilot/dispatch-refusals.jsonl"
TASK=01HZZZZZZZZZZZZZZZZZZZZZZZ

scrub_session_env
unset AUTOPILOT_FLEET_TASK AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_LANE AUTOPILOT_LEVEL \
  AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH \
  AUTOPILOT_NONCLAUDE_HOME_DENY 2>/dev/null || true
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json"
export AUTOPILOT_PACE_FILE="$TEST_TMP/missing-pace.json"
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh"
REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
$GIT -C "$SBX" init -q
$GIT -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: %s\n\ncreate ok.txt\n' "$TASK" > "$PROMPT"
# Review hits die_precondition on a missing diff, before any runner.
SPEC="$TEST_TMP/spec.txt"
printf 'Fleet-Task: %s\n\nreview\n' "$TASK" > "$SPEC"
ROUT="$(cd "$SBX" && "$REVIEW" --runner codex --model gpt-test --spec-file "$SPEC" </dev/null 2>/dev/null)"
REXIT=$?
assert_eq "$REXIT" "2" "review die_precondition exits 2"
assert_contains "$ROUT" "\"fleet_task\": \"$TASK\"" "review precondition JSON carries fleet_task"
RROW="$(tail -n 1 "$REFUSALS")"
assert_contains "$RROW" '"script":"dispatch-review"' "review refusal row names dispatch-review"
assert_contains "$RROW" "\"fleet_task\":\"$TASK\"" "review refusal row carries fleet_task"

# Author hits die_precondition when --model is omitted (cursor has no roster default).
AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh"
ABEFORE="$(wc -l < "$REFUSALS")"
AOUT="$(cd "$SBX" && "$AUTHOR" --runner cursor --prompt-file "$SPEC" </dev/null 2>"$TEST_TMP/author.err")"
AEXIT=$?
assert_eq "$AEXIT" "2" "author die_precondition exits 2"
AAFTER="$(wc -l < "$REFUSALS")"
assert_eq "$AAFTER" "$((ABEFORE + 1))" "author die_precondition appends one refusals row"
AROW="$(tail -n 1 "$REFUSALS")"
assert_contains "$AROW" '"script":"dispatch-author"' "author refusal row names dispatch-author"
assert_contains "$AROW" "\"fleet_task\":\"$TASK\"" "author refusal row carries fleet_task"

# The committed manifest writer appends dispatch_attr_fields, and that helper
# emits fleet_task. A commit sha is passed only once final_status is known.
LIB="$REPO_ROOT/scripts/lib/dispatch-lane.sh"
ATTR="$(. "$LIB"; DISPATCH_POOL_JSON_CACHE=null; dispatch_attr_fields "$PROMPT" grok "" abcdef1)"
assert_contains "$ATTR" "\"fleet_task\": \"$TASK\"" "committed manifest fields include fleet_task"
assert_contains "$(cat "$HETERO")" 'MANIFEST_FINAL_STATUS:+${OUTCOME_COMMIT:-}' "committed manifest passes the commit into dispatch_attr_fields"

finalize_test
