#!/usr/bin/env bash
# residue-end-sweep-default-off.test.sh — the default-off switch is honored by
# the dispatch-hetero.sh end-sweep: it does not spawn repo-residue-sweep.js when
# residue.auto_reap is not true (empty HOME, no env), and does spawn when
# explicitly opted in.
. "$(dirname "$0")/lib.sh"

DISPATCH="$REPO_ROOT/scripts/dispatch-hetero.sh"

test_end_sweep_default_off() {
  local c="$TEST_TMP/es-default"
  local fake="$c/self" repo="$c/repo" empty="$c/empty-home" log="$c/orphan.log"
  mkdir -p "$fake/lib" "$repo" "$empty"
  # Hermetic seat table: name a fake fleet explicitly instead of relying on the
  # global stub from lib.sh (same shape as repo-residue-auto.test.sh).
  mkdir -p "$c/fake-bin"
  printf '#!/bin/sh\necho '"'"'{"members":[]}'"'"'\n' > "$c/fake-bin/fleet"
  chmod +x "$c/fake-bin/fleet"
  git -C "$repo" init -q -b develop
  git -C "$repo" config user.email t@t
  git -C "$repo" config user.name t
  git -C "$repo" commit -q --allow-empty -m base
  cp "$REPO_ROOT/scripts/lib/residue-config.js" "$fake/lib/residue-config.js"
  cp "$REPO_ROOT/scripts/lib/config-path.js" "$fake/lib/config-path.js"
  cat > "$fake/lib/dispatch-residue.js" <<'JS'
const fs = require('fs');
if (process.env.CLOSEOUT_MARKER) fs.writeFileSync(process.env.CLOSEOUT_MARKER, process.argv.slice(2).join(' ') + '\n');
process.stdout.write('{"schema":1}\n');
JS
  cat > "$fake/repo-residue-sweep.js" <<'JS'
const fs = require('fs');
if (process.env.SWEEP_MARKER) fs.appendFileSync(process.env.SWEEP_MARKER, process.argv.slice(2).join(' ') + '\n');
JS
  sed -n '/^dispatch_residue_closeout() {$/,/^}$/p' "$DISPATCH" > "$c/fn.sh"
  [ -s "$c/fn.sh" ] || fail "could not extract dispatch_residue_closeout"

  run_closeout() { # <marker> <home> [KEY=VALUE...]
    local marker="$1" home="$2"; shift 2
    local fn="${CLOSEOUT_FN:-$c/fn.sh}"
    env -i PATH="$PATH" HOME="$home" SWEEP_MARKER="$marker" AUTOPILOT_FLEET_BIN="$c/fake-bin/fleet" \
      CLOSEOUT_MARKER="$c/closeout-called" "$@" \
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

  local marker_default="$c/sweep-default"
  run_closeout "$marker_default" "$empty"
  assert_exit_code $? 0 "end-sweep default-off: closeout returns 0"
  assert_file_exists "$c/closeout-called" "end-sweep default-off: closeout step reached"
  assert_file_absent "$marker_default" "end-sweep default-off: sweep child not started"

  rm -f "$c/closeout-called"
  local marker_on="$c/sweep-on"
  run_closeout "$marker_on" "$empty" AUTOPILOT_RESIDUE_AUTO_REAP=1
  assert_exit_code $? 0 "end-sweep opt-in: closeout returns 0"
  assert_file_exists "$marker_on" "end-sweep opt-in: sweep child started"
  assert_contains "$(cat "$marker_on" 2>/dev/null)" 'reap --auto --yes' \
    "end-sweep opt-in: sweep child got the canonical reap argv"

  # Negative control: dropping the auto_reap judgment must reliably turn the
  # default-off case red (wait above guarantees the marker has landed before it
  # is inspected). Mutate only the extracted copy; dispatch-hetero.sh is untouched.
  local mutant="$c/fn-no-autoreap.sh"
  node -e 'const fs=require("fs"); const s=fs.readFileSync(process.argv[1],"utf8"); const t=s.replace(/if \[ "\$auto_reap" = "true" \]; then/, "if true; then"); if (s===t) process.exit(1); fs.writeFileSync(process.argv[2], t);' \
    "$c/fn.sh" "$mutant" || fail "negative control: auto_reap-gate mutation did not apply"
  cmp -s "$c/fn.sh" "$mutant" && fail "negative control: mutant matches original"
  local marker_mut="$c/sweep-mut"
  CLOSEOUT_FN="$mutant" run_closeout "$marker_mut" "$empty"
  assert_exit_code $? 0 "negative control: mutant closeout returns 0"
  assert_file_exists "$marker_mut" \
    "negative control: removing auto_reap judgment starts the sweep (default-off case would be red)"
}
test_end_sweep_default_off

finalize_test
