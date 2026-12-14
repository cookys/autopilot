#!/usr/bin/env bash
# install-opencode-version.test.sh — unit test for opencode_semver_ge() in
# scripts/install-opencode.sh (the version-floor gate, Fleet-Task 01M9SDA4ZBP44JXDAYYZY8FG9E).
#
# Extracts the function from the installer (never runs the installer: no npm, no
# install, no network). Floor is the package.json pin with the ^ stripped, same as
# the installer does: "^1.17.15" -> "1.17.15".
#
# Exit 0 = all cases agree with expectations; 1 = at least one mismatch.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
INSTALLER="$REPO_ROOT/scripts/install-opencode.sh"

TMPDIR_TEST="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_TEST"' EXIT

# Extract opencode_semver_ge() from the installer and load it. Source-only: the
# installer's top-level commands (command -v, node -p, npm install) are never run.
awk '/^opencode_semver_ge\(\) \{$/{in_fn=1} in_fn{print} in_fn && /^\}$/{exit}' \
  "$INSTALLER" >"$TMPDIR_TEST/semver.sh"
if [[ ! -s "$TMPDIR_TEST/semver.sh" ]]; then
  echo "FAIL: could not extract opencode_semver_ge() from $INSTALLER" >&2
  exit 1
fi
# shellcheck source=/dev/null
source "$TMPDIR_TEST/semver.sh"

# Negative control (evidence-discipline §58): the same cases under the OLD
# string-equality comparison. "1.17.15" vs floor "^1.17.15" must be red there.
string_eq_ge() { [[ "$1" == "$2" ]]; }

FLOOR_RAW='^1.17.15'
FLOOR="${FLOOR_RAW#^}"

PASS=0
FAIL=0

# assert_ge NAME EXPECTED_PASS ACTUAL
assert_ge() {
  local name="$1" want="$2" actual="$3" rc=0
  opencode_semver_ge "$actual" "$FLOOR" || rc=$?
  if [[ "$want" == pass && $rc -ne 0 ]] || [[ "$want" == fail && $rc -eq 0 ]]; then
    echo "FAIL ($name): opencode_semver_ge '$actual' vs '$FLOOR' expected $want, got rc=$rc" >&2
    FAIL=$((FAIL + 1))
  else
    PASS=$((PASS + 1))
  fi
}

# Negative control on the old logic: with plain string equality the exact-pin case
# never passes, which is the bug this fix removes. If someone reverts the fix, the
# extraction above loses the numeric function and the assert_ge cases go red.
# The old code compared ACTUAL ("1.17.15") against the RAW range string
# ("^1.17.15"), so even the exact pin never matched — that is the bug this fix
# removes. Under the old logic the exact-pin case must be red; if it is green,
# someone reverted the fix back to string equality.
assert_string_eq_control() {
  local name="$1" want="$2" actual="$3" rc=0
  string_eq_ge "$actual" "$FLOOR_RAW" || rc=$?
  if [[ "$want" == fail && $rc -eq 0 ]]; then
    echo "FAIL (negative control): '$name' '$actual' vs '$FLOOR_RAW' is green under the reverted string-equality comparison — fix appears reverted" >&2
    FAIL=$((FAIL + 1))
  else
    echo "NOTE (negative control, old string-equality logic): '$name' '$actual' vs '$FLOOR_RAW' is red as expected under the reverted comparison"
    PASS=$((PASS + 1))
  fi
}

# Floor ^1.17.15: same major at or above the floor passes...
assert_ge "exact pin 1.17.15" pass "1.17.15"
assert_string_eq_control "exact pin 1.17.15 (old logic)" fail "1.17.15"
assert_ge "newer minor 1.19.6" pass "1.19.6"
assert_ge "newer patch 1.17.16" pass "1.17.16"
assert_ge "major-bump floor style 1.99.0" pass "1.99.0"
# ...below the floor, a different major, and garbage are blocked.
assert_ge "older minor 1.16.0" fail "1.16.0"
assert_ge "older patch 1.17.14" fail "1.17.14"
assert_ge "different major 2.0.0" fail "2.0.0"
assert_ge "empty string" fail ""
assert_ge "non-numeric junk" fail "vfoo"
# Partial versions against the 3-part floor count missing components as 0.
assert_ge "partial 1.18 vs floor" pass "1.18"

echo "install-opencode-version: PASS=$PASS FAIL=$FAIL"
[[ $FAIL -eq 0 ]]