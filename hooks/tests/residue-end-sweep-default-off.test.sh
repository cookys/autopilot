#!/usr/bin/env bash
# residue-end-sweep-default-off.test.sh — sweeplist1: automatic time-points list
# only. The dispatch end-sweep no longer gates on residue.auto_reap and never
# deletes: it runs the shared residue-list-only.js helper, which does
# `repo-residue-sweep.js reap --auto --dry-run --json` and appends one line to
# <state>/residue-would-remove.jsonl. AUTOPILOT_DISPATCH_END_SWEEP=0 still
# disables the whole segment.
. "$(dirname "$0")/lib.sh"

DISPATCH="$REPO_ROOT/scripts/dispatch-hetero.sh"

test_end_sweep_list_only() {
  local c="$TEST_TMP/es-listonly"
  local fake="$c/self" repo="$c/repo" empty="$c/empty-home" log="$c/orphan.log"
  local state="$c/state" wt="$c/wt-to-remove"
  mkdir -p "$fake/lib" "$repo" "$empty" "$wt"
  mkdir -p "$c/fake-bin"
  printf '#!/bin/sh\necho '"'"'{"members":[]}'"'"'\n' > "$c/fake-bin/fleet"
  chmod +x "$c/fake-bin/fleet"
  git -C "$repo" init -q -b develop
  git -C "$repo" config user.email t@t
  git -C "$repo" config user.name t
  git -C "$repo" commit -q --allow-empty -m base
  cp "$REPO_ROOT/scripts/residue-list-only.js" "$fake/residue-list-only.js"
  cp "$REPO_ROOT/scripts/lib/state-dir.js" "$fake/lib/state-dir.js"
  cat > "$fake/lib/dispatch-residue.js" <<'JS'
const fs = require('fs');
if (process.env.CLOSEOUT_MARKER) fs.writeFileSync(process.env.CLOSEOUT_MARKER, process.argv.slice(2).join(' ') + '\n');
process.stdout.write('{"schema":1}\n');
JS
  cat > "$fake/repo-residue-sweep.js" <<JS
const fs = require('fs');
if (process.env.SWEEP_MARKER) fs.appendFileSync(process.env.SWEEP_MARKER, process.argv.slice(2).join(' ') + '\\n');
process.stdout.write(JSON.stringify({ ran_at: '2026-12-26T00:00:00.000Z', removed: [{ kind: 'worktree', path: '$wt' }], kept: [{ kind: 'worktree', path: '/keep' }] }) + '\\n');
JS
  sed -n '/^dispatch_residue_closeout() {$/,/^}$/p' "$DISPATCH" > "$c/fn.sh"
  [ -s "$c/fn.sh" ] || fail "could not extract dispatch_residue_closeout"

  run_closeout() { # <marker> [KEY=VALUE...]
    local marker="$1"; shift
    local fn="${CLOSEOUT_FN:-$c/fn.sh}"
    env -i PATH="$PATH" HOME="$empty" SWEEP_MARKER="$marker" AUTOPILOT_STATE_DIR="$state" \
      AUTOPILOT_FLEET_BIN="$c/fake-bin/fleet" CLOSEOUT_MARKER="$c/closeout-called" "$@" \
      bash -c '
        . "$1"
        SELF_DIR="$2"
        IDENTITY_REPO_ROOT="$3"
        ORPHAN_LOG="$4"
        DISPATCH_CLOSEOUT_DONE=0
        DISPATCH_CLOSEOUT_ARMED=1
        DISPATCH_RUN_ID=run-1
        OUTCOME_STATUS=committed
        WT=""
        BRANCH=hands/test
        BASE=develop
        WT_RUN_ID=""
        _CONT_WO_PARENT_TRANSFERRED=0
        _end_sweep_integration_ref() { printf develop; }
        _wt_reg_closeout() { :; }
        dispatch_residue_closeout
        wait
      ' _ "$fn" "$fake" "$repo" "$log"
  }
  local jsonl="$state/residue-would-remove.jsonl"

  # Disabled: no sweep child, no log line.
  run_closeout "$c/sweep-off" AUTOPILOT_DISPATCH_END_SWEEP=0
  assert_exit_code $? 0 "list-only disabled: closeout returns 0"
  assert_file_absent "$c/sweep-off" "list-only disabled: sweep child not started"
  assert_file_absent "$jsonl" "list-only disabled: no would-remove line"

  # No auto_reap opt-in (empty HOME, no env): still lists only, tree stays.
  rm -f "$c/closeout-called"
  run_closeout "$c/sweep-list" AUTOPILOT_RESIDUE_AUTO_REAP=0
  assert_exit_code $? 0 "list-only: closeout returns 0"
  assert_file_exists "$c/closeout-called" "list-only: closeout step reached"
  assert_file_exists "$jsonl" "list-only: would-remove line written"
  assert_file_exists "$wt" "list-only: candidate worktree still exists"
  assert_contains "$(cat "$jsonl")" "$wt" "list-only: line lists the candidate path"
  assert_contains "$(cat "$jsonl")" '"would_remove":1' "list-only: line counts one would-remove"
  assert_contains "$(cat "$c/sweep-list" 2>/dev/null)" '--dry-run' "list-only: sweep child is a dry run"
  if grep -q -- '--yes' "$c/sweep-list" 2>/dev/null; then fail "list-only: sweep child must not pass --yes"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); fi

  # Second run within 10 minutes: throttle, no second line.
  local before; before="$(wc -l < "$jsonl")"
  run_closeout "$c/sweep-again"
  assert_exit_code $? 0 "list-only throttle: closeout returns 0"
  assert_eq "$(wc -l < "$jsonl")" "$before" "list-only throttle: second run within 10 min adds no line"

  # Reverse check: no deleting automatic call remains in the rail or hooks/.
  if grep -nE 'reap --auto --yes' "$DISPATCH" >/dev/null; then
    fail "reverse: dispatch-hetero.sh still mentions reap --auto --yes"
  else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); fi
  if grep -rnE 'reap --auto --yes' "$REPO_ROOT/hooks" --include='*.js' --include='*.sh' --exclude-dir=tests >/dev/null 2>&1; then
    fail "reverse: hooks/ still invokes reap --auto --yes"
  else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); fi

  # Negative control: dropping the AUTOPILOT_DISPATCH_END_SWEEP gate must make
  # the disabled case run (mutant only; dispatch-hetero.sh is untouched).
  local mutant="$c/fn-no-gate.sh"
  node -e 'const fs=require("fs"); const s=fs.readFileSync(process.argv[1],"utf8"); const t=s.replace(/\[ "\$\{AUTOPILOT_DISPATCH_END_SWEEP:-1\}" != "0" \]/, "[ true ]"); if (s===t) process.exit(1); fs.writeFileSync(process.argv[2], t);' \
    "$c/fn.sh" "$mutant" || fail "negative control: dispatch-end gate mutation did not apply"
  cmp -s "$c/fn.sh" "$mutant" && fail "negative control: mutant matches original"
  rm -rf "$state"
  CLOSEOUT_FN="$mutant" run_closeout "$c/sweep-mut" AUTOPILOT_DISPATCH_END_SWEEP=0
  assert_exit_code $? 0 "negative control: mutant closeout returns 0"
  assert_file_exists "$c/sweep-mut" "negative control: removing the gate starts the sweep (disabled case would be red)"
}
test_end_sweep_list_only

finalize_test
