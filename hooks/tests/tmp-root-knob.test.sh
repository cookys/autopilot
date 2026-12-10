#!/usr/bin/env bash
# tmp-root-knob.test.sh — AUTOPILOT_TMP_ROOT exports TMPDIR only when it names an existing directory.
# Unset, empty, or not a directory leaves TMPDIR alone. One export in scripts/lib/tmp-root.sh is the behaviour.
. "$(dirname "$0")/lib.sh"

LIB="$REPO_ROOT/scripts/lib/tmp-root.sh"
DISPATCH="$REPO_ROOT/scripts/dispatch-hetero.sh"
assert_file_exists "$LIB" "scripts/lib/tmp-root.sh exists"
assert_file_exists "$DISPATCH" "dispatch-hetero.sh exists"

# The rail sources the helper and calls it once, before any mktemp and before runs_tmpdir_ensure.
call_line="$(grep -n 'apply_tmp_root$' "$DISPATCH" | head -n 1 | cut -d: -f1)"
ensure_line="$(grep -n 'runs_tmpdir_ensure || true' "$DISPATCH" | head -n 1 | cut -d: -f1)"
# First mktemp invocation, not a comment and not the quoted recipe inside die_precondition.
mktemp_line="$(grep -n 'mktemp' "$DISPATCH" | awk -F: '$0 !~ /^[0-9]+:[[:space:]]*#/ && $0 !~ /die_precondition/ { print $1; exit }')"
assert_neq "$call_line" "" "dispatch-hetero.sh calls apply_tmp_root"
assert_eq "$(grep -c '^apply_tmp_root$' "$DISPATCH")" "1" "apply_tmp_root is invoked once"
order_ok=0
[ "$call_line" -lt "$ensure_line" ] && [ "$call_line" -lt "$mktemp_line" ] && order_ok=1
assert_eq "$order_ok" "1" "apply_tmp_root runs before runs_tmpdir_ensure and before any mktemp"

# shellcheck disable=SC1090
. "$LIB"

ROOT="$TEST_TMP/root"
mkdir -p "$ROOT"
printf 'x' > "$TEST_TMP/not-a-dir"
SAVED_TMPDIR="${TMPDIR-}"

export TMPDIR=/keep-unset
unset AUTOPILOT_TMP_ROOT
apply_tmp_root
assert_eq "$TMPDIR" "/keep-unset" "unset AUTOPILOT_TMP_ROOT leaves TMPDIR untouched"

export TMPDIR=/keep-empty AUTOPILOT_TMP_ROOT=
apply_tmp_root
assert_eq "$TMPDIR" "/keep-empty" "empty AUTOPILOT_TMP_ROOT leaves TMPDIR untouched"

export TMPDIR=/keep-missing AUTOPILOT_TMP_ROOT="$TEST_TMP/missing"
apply_tmp_root
assert_eq "$TMPDIR" "/keep-missing" "a path that is not a directory leaves TMPDIR untouched"

export TMPDIR=/keep-file AUTOPILOT_TMP_ROOT="$TEST_TMP/not-a-dir"
apply_tmp_root
assert_eq "$TMPDIR" "/keep-file" "a file path leaves TMPDIR untouched"

export TMPDIR=/keep-old AUTOPILOT_TMP_ROOT="$ROOT"
apply_tmp_root
assert_eq "$TMPDIR" "$ROOT" "an existing directory is exported as TMPDIR"
made="$(mktemp -t tmp-root-knob-XXXXXX)"
case "$made" in
  "$ROOT"/*) assert_eq "landed" "landed" "mktemp -t lands under AUTOPILOT_TMP_ROOT" ;;
  *) fail "mktemp -t did not land under AUTOPILOT_TMP_ROOT: $made" ;;
esac
rm -f "$made"

# Negative control: replace the export with a no-op. Honour must go red.
BROKEN="$TEST_TMP/tmp-root-no-export.sh"
sed 's/export TMPDIR=.*/:/' "$LIB" > "$BROKEN"
# shellcheck disable=SC1090
. "$BROKEN"
export TMPDIR=/keep-broken AUTOPILOT_TMP_ROOT="$ROOT"
apply_tmp_root
assert_neq "$TMPDIR" "$ROOT" "negative control: without the export, TMPDIR is not the knob"
assert_eq "$TMPDIR" "/keep-broken" "negative control: TMPDIR stays at its previous value"

if [ -n "$SAVED_TMPDIR" ]; then export TMPDIR="$SAVED_TMPDIR"; else unset TMPDIR; fi
unset AUTOPILOT_TMP_ROOT

cmp -s "$LIB" "$REPO_ROOT/platforms/codex/plugin/scripts/lib/tmp-root.sh"
assert_eq "$?" "0" "codex mirror of tmp-root.sh is byte-identical"
cmp -s "$DISPATCH" "$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-hetero.sh"
assert_eq "$?" "0" "codex mirror of dispatch-hetero.sh is byte-identical"
cmp -s "$REPO_ROOT/scripts/lib/config-keys.json" "$REPO_ROOT/platforms/codex/plugin/scripts/lib/config-keys.json"
assert_eq "$?" "0" "codex mirror of config-keys.json is byte-identical"

finalize_test
