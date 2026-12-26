#!/usr/bin/env bash
# The writer must accept a new row against THIS repo's real backlog (a layout move once left stale
# pointers there and every write was refused). Runs on a throwaway clone with a sandbox HOME.
#
# What this guards is the VIEW and the GATE, both of which are mode-independent. The clone would
# otherwise inherit this repo's committed .hippo store, and store state decides whether either runs:
# with a store, the row lands via the `after` hook, but that hook never fires on a spool or a
# refusal — so on a host with no hippo binary the write is spooled, BACKLOG.md is never touched and
# the gate is never run. The suite then fails "row appears in the view" and "writer refuses while a
# pointer is stale", while the two exit-code assertions pass without having tested anything. Dropping
# the store from the throwaway clone puts the writer in files mode, where the view write and the gate
# both run on every host regardless of whether hippo is installed.
set -u
. "$(dirname "$0")/lib.sh"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
git clone -q "$REPO" "$T/repo" || exit 1
# test the working tree's modified tracked files, not only HEAD
git -C "$REPO" diff --name-only --diff-filter=AM HEAD | while IFS= read -r f; do cp -p "$REPO/$f" "$T/repo/$f"; done
# after the copy above, so a modified .hippo file in the working tree cannot put the store back
rm -rf "$T/repo/.hippo"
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
