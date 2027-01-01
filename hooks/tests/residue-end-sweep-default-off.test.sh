#!/usr/bin/env bash
# residue-end-sweep-default-off.test.sh — sweeplist1: automatic time-points list
# only. The dispatch end step runs `residue-scan.js list --root <that dispatch's
# worktree>` into <state>/residue-dispatch-list.tsv and deletes nothing.
# AUTOPILOT_DISPATCH_END_SWEEP=0 disables it.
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
  cp "$REPO_ROOT/scripts/lib/state-dir.js" "$fake/lib/state-dir.js"
  cat > "$fake/lib/dispatch-residue.js" <<'JS'
const fs = require('fs');
if (process.env.CLOSEOUT_MARKER) fs.writeFileSync(process.env.CLOSEOUT_MARKER, process.argv.slice(2).join(' ') + '\n');
process.stdout.write('{"schema":1}\n');
JS
  cat > "$fake/residue-scan.js" <<'JS'
const fs = require('fs');
const argv = process.argv.slice(2);
if (process.env.SWEEP_MARKER) fs.appendFileSync(process.env.SWEEP_MARKER, argv.join(' ') + '\n');
fs.writeFileSync(argv[argv.indexOf('--out') + 1], '#end 0\n');
JS
  mkdir -p "$state"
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
        WT="$5"
        BRANCH=hands/test
        BASE=develop
        WT_RUN_ID=""
        _CONT_WO_PARENT_TRANSFERRED=0
        _wt_reg_closeout() { :; }
        dispatch_residue_closeout
        wait
      ' _ "$fn" "$fake" "$repo" "$log" "$wt"
  }
  local tsv="$state/residue-dispatch-list.tsv"

  run_closeout "$c/sweep-off" AUTOPILOT_DISPATCH_END_SWEEP=0
  assert_exit_code $? 0 "list-only disabled: closeout returns 0"
  assert_file_absent "$c/sweep-off" "list-only disabled: list child not started"
  assert_file_absent "$tsv" "list-only disabled: no list file"

  rm -f "$c/closeout-called"
  run_closeout "$c/sweep-list"
  assert_exit_code $? 0 "list-only: closeout returns 0"
  assert_file_exists "$c/closeout-called" "list-only: closeout step reached"
  assert_file_exists "$tsv" "list-only: list file written"
  assert_file_exists "$wt" "list-only: the dispatch worktree still exists"
  assert_contains "$(cat "$c/sweep-list" 2>/dev/null)" "list --root $wt" "list-only: list is limited to this dispatch's worktree"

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
  rm -f "$tsv"
  CLOSEOUT_FN="$mutant" run_closeout "$c/sweep-mut" AUTOPILOT_DISPATCH_END_SWEEP=0
  assert_exit_code $? 0 "negative control: mutant closeout returns 0"
  assert_file_exists "$c/sweep-mut" "negative control: removing the gate starts the sweep (disabled case would be red)"
}
test_end_sweep_list_only

finalize_test
