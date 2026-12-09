#!/usr/bin/env bash
# agy-directive-mode.test.sh — the agy harness directive has two modes (PM 01M9BER2FK, 2026-12-09).
# Default: the absolute-worktree anchor plus a paragraph that ALLOWS short foreground shell and local
# git (measured 4/4: agy ran a node test and its own commit). Edit-only (--agy-edit-only, or
# AUTOPILOT_AGY_EDIT_ONLY=1): the anchor plus the old no-shell / no-git paragraph.
#   1. agy_edit_only_directive <wt> (default) carries the anchor, the allow paragraph, and NOT the ban.
#   2. agy_edit_only_directive <wt> 1 carries the anchor and the ban, and NOT the allow paragraph.
#   3. the call site passes the mode, the flag sets it, and the env default reads AUTOPILOT_AGY_EDIT_ONLY.
#   4. the codex plugin mirror is byte-equal.
# Negative control: make the function ignore its 2nd argument (always ban) and sections 1 and 3 go red.
. "$(dirname "$0")/lib.sh"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"

FN="$TEST_TMP/fn.sh"
awk '/^agy_edit_only_directive\(\) \{/{on=1} on{print} on&&/^\}/{exit}' "$SCRIPT" > "$FN"
# shellcheck disable=SC1090
. "$FN"

D0="$(agy_edit_only_directive /wt/x)"
assert_contains "$D0" "Your ABSOLUTE working directory is: /wt/x" "default: anchor present"
assert_contains "$D0" "You MAY use the shell in the foreground" "default: shell allowed"
assert_contains "$D0" "cannot reach any git remote" "default: remote git stated as unavailable"
assert_not_contains "$D0" "do NOT use run_command / the shell AT ALL" "default: no shell ban"

D1="$(agy_edit_only_directive /wt/x 1)"
assert_contains "$D1" "Your ABSOLUTE working directory is: /wt/x" "edit-only: anchor present"
assert_contains "$D1" "do NOT use run_command / the shell AT ALL" "edit-only: shell ban present"
assert_not_contains "$D1" "You MAY use the shell" "edit-only: no allow paragraph"

SRC="$(cat "$SCRIPT")"
assert_contains "$SRC" 'agy_edit_only_directive "$WT" "$AGY_EDIT_ONLY_MODE"' "call site passes the mode"
assert_contains "$SRC" '--agy-edit-only) AGY_EDIT_ONLY_MODE=1; shift ;;' "flag sets edit-only mode"
assert_contains "$SRC" 'AGY_EDIT_ONLY_MODE="${AUTOPILOT_AGY_EDIT_ONLY:-0}"' "env default is off"

if cmp -s "$SCRIPT" "$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-hetero.sh"; then m=1; else m=0; fi
assert_eq "1" "$m" "codex mirror byte-equal"

finalize_test
