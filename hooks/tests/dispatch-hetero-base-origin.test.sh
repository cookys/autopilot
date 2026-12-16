#!/usr/bin/env bash
# Explicit branch bases prefer the fetched origin tip, with a local fallback.
. "$(dirname "$0")/lib.sh"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
ORIGIN="$TEST_TMP/origin.git"
CLONE="$TEST_TMP/clone"
git init -q --bare "$ORIGIN"
git clone -q "$ORIGIN" "$CLONE" 2>/dev/null
git -C "$CLONE" checkout -q -b develop
git -C "$CLONE" -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m base
git -C "$CLONE" push -q -u origin develop
OLD=$(git -C "$CLONE" rev-parse HEAD)
git -C "$CLONE" -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m tip
TIP=$(git -C "$CLONE" rev-parse HEAD)
git -C "$CLONE" push -q origin develop
git -C "$CLONE" reset -q --hard "$OLD"
# Load the production resolver itself, as other dispatch tests extract helpers.
eval "$(sed -n '/^resolve_explicit_base() {/,/^}/p' "$SCRIPT")"
REPO_ROOT="$CLONE"
base_repo_git() { git -C "$REPO_ROOT" "$@"; }
_flat_json_escape() { printf '%s' "$1"; }
BASE_SUPPLIED=1
BASE=develop
resolve_explicit_base
RC=$?
assert_eq "$RC" 0 "origin branch resolves"
assert_eq "$BASE" origin/develop "branch selects origin"
assert_eq "$(git -C "$CLONE" rev-parse "$BASE")" "$TIP" "base uses origin tip, not stale local branch"
git -C "$CLONE" branch missing "$OLD"
BASE=missing
resolve_explicit_base 2>"$TEST_TMP/fallback.err"
RC=$?
assert_eq "$RC" 0 "local branch resolves when missing on origin"
assert_eq "$BASE" missing "local branch remains selected"
assert_contains "$(cat "$TEST_TMP/fallback.err")" 'dispatch-hetero: base missing not on origin; using local branch' "local fallback warning"
git -C "$CLONE" remote remove origin
BASE=missing
resolve_explicit_base 2>"$TEST_TMP/no-origin.err"
RC=$?
assert_eq "$RC" 0 "local branch resolves without origin"
assert_eq "$BASE" missing "local branch remains selected without origin"
assert_contains "$(cat "$TEST_TMP/no-origin.err")" 'dispatch-hetero: base missing not on origin; using local branch' "no-origin fallback warning"
git -C "$CLONE" remote add origin "$ORIGIN"
BASE=absent
OUT=$(resolve_explicit_base)
RC=$?
assert_eq "$RC" 1 "branch missing on origin and locally refuses"
assert_contains "$OUT" '"status":"refused"' "refusal status"
assert_contains "$OUT" '"reason":"base_branch_not_found"' "refusal reason"
finalize_test
