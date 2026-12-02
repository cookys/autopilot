#!/usr/bin/env bash
# The writer must accept a new row against THIS repo's real backlog (a layout move once left stale
# pointers there and every write was refused). Runs on a throwaway clone with a sandbox HOME.
set -u
. "$(dirname "$0")/lib.sh"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
git clone -q "$REPO" "$T/repo" || exit 1
# test the working tree's modified tracked files, not only HEAD
git -C "$REPO" diff --name-only --diff-filter=AM HEAD | while IFS= read -r f; do cp -p "$REPO/$f" "$T/repo/$f"; done
mkdir -p "$T/home"
add() {
  rc=0
  out="$(cd "$T/repo" && env -u FLEET_TASK_ID -u AUTOPILOT_FLEET_TASK -u CLAUDE_CODE_SESSION_ID HOME="$T/home" \
    timeout 120 node scripts/project-record.js backlog new --title "$1" --trigger "never" --trigger-type event \
    --effort XS --origin owner --source "test" --problem "Probe row written by the test." --impact "none" 2>&1)" || rc=$?
}
add "writer probe row"
assert_eq "0" "$rc" "writer accepts a new row on the real backlog"
assert_contains "$(cat "$T/repo/project/backlog/BACKLOG.md")" "writer probe row" "row appears in the view"
assert_eq "0" "$(git -C "$T/repo" diff HEAD -- project/backlog/BACKLOG.md | grep -c '^+.*docs/plans/evidence')" "writer did not restore stale pointers"
# negative control: one stale pointer makes the writer refuse
sed -i '0,/^- \*\*Pointer\*\*: evidence\//s##- **Pointer**: docs/plans/evidence/#' "$T/repo/project/backlog/BACKLOG.md"
add "writer probe row two"
assert_neq "0" "$rc" "writer refuses while a pointer is stale"
finalize_test
