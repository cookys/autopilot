#!/usr/bin/env bash
# scripts/check-fleet-task-merged.js: whether a fleet task id already has a commit merged into the target branch.
# A commit counts only when its full message carries a line that is exactly `Fleet-Task: <id>`; an id mentioned
# mid-sentence is not a hit. Pre-dispatch merged-index query.
# Temp repos under TEST_TMP only; HOME and the git identity point at the sandbox, every target ref is a scratch
# branch — the real repo and the real fleet are never touched.
. "$(dirname "$0")/lib.sh"

CHECK="$REPO_ROOT/scripts/check-fleet-task-merged.js"

REPO="$TEST_TMP/repo"; mkdir -p "$REPO"
git -C "$REPO" init -q
git -C "$REPO" config user.email t@t
git -C "$REPO" config user.name t
TASK="01JABCDEFGHJKMNPQRSTVWXYZ0"       # has a real trailer commit below
TASK_MID="01ZZZZZZZZZZZZZZZZZZZZZZZZ"   # mentioned mid-sentence only, never as a trailer line
TASK_GONE="01ARZ3NDEKTSV4RRFFQ69G5FAV"  # appears nowhere in the history

run_check() { node "$CHECK" "$@" 2>"$TEST_TMP/check.err"; }

printf 'base\n' > "$REPO/a.txt"; git -C "$REPO" add -A
git -C "$REPO" commit -qm base

# 1. the hit: a commit whose message carries the trailer line -> merged, exit 3, short sha listed
printf 'guard\n' > "$REPO/guard.txt"; git -C "$REPO" add -A
git -C "$REPO" commit -qm "add lane guard" -m "Fleet-Task: $TASK"
TRAILER_SHA="$(git -C "$REPO" log -1 --format=%h)"
OUT="$(run_check "$TASK" --repo "$REPO" --target HEAD)"; RC=$?
assert_eq "3" "$RC" "trailer commit in target exits 3"
assert_eq "merged $TASK $TRAILER_SHA" "$OUT" "stdout: merged <task> <short sha>"
OUT="$(run_check "$TASK" --repo "$REPO" --target HEAD --json)"; RC=$?
assert_eq "3" "$RC" "--json merged exits 3 too"
assert_eq "{\"merged\":true,\"task\":\"$TASK\",\"commits\":[\"$TRAILER_SHA\"]}" "$OUT" "--json shape when merged"

# 2. negative control: the id only appears mid-sentence, never as a standalone trailer line -> not a hit, exit 0
printf 'note\n' > "$REPO/note.txt"; git -C "$REPO" add -A
git -C "$REPO" commit -qm "note follow-up" -m "see Fleet-Task: $TASK_MID mid-sentence, not as a trailer line"
OUT="$(run_check "$TASK_MID" --repo "$REPO" --target HEAD)"; RC=$?
assert_eq "0" "$RC" "negative control: mid-sentence mention is not a hit, exit 0"
assert_eq "not-merged $TASK_MID" "$OUT" "stdout: not-merged <task>"
OUT="$(run_check "$TASK_MID" --repo "$REPO" --target HEAD --json)"; RC=$?
assert_eq "{\"merged\":false,\"task\":\"$TASK_MID\",\"commits\":[]}" "$OUT" "--json shape when not merged"
# the same id mentioned mid-sentence next to a real trailer commit stays out of the hit list
printf 'xref\n' > "$REPO/xref.txt"; git -C "$REPO" add -A
git -C "$REPO" commit -qm "xref prose" -m "xref Fleet-Task: $TASK mentioned mid-sentence, not a trailer"
OUT="$(run_check "$TASK" --repo "$REPO" --target HEAD)"; RC=$?
assert_eq "3" "$RC" "with an extra mid-sentence commit: still merged"
assert_eq "merged $TASK $TRAILER_SHA" "$OUT" "hit list carries only the trailer commit's sha"

# 3. another task id that appears nowhere -> exit 0, not-merged
OUT="$(run_check "$TASK_GONE" --repo "$REPO" --target HEAD)"; RC=$?
assert_eq "0" "$RC" "unknown task id exits 0"
assert_eq "not-merged $TASK_GONE" "$OUT" "stdout: not-merged <task>"

# 4. malformed id -> one stderr line, exit 2 (git never runs: no --repo given, defaults are never touched)
OUT="$(run_check "01jabcdefghjkmnpqrstvwxyz0")"; RC=$?
assert_eq "2" "$RC" "lowercase id exits 2"
assert_eq "1" "$(wc -l < "$TEST_TMP/check.err")" "bad id: exactly one stderr line"
OUT="$(run_check)"; RC=$?
assert_eq "2" "$RC" "missing id exits 2"

# 5. git failure -> one stderr line, exit 1, never reported as "not merged"
OUT="$(run_check "$TASK" --repo "$REPO" --target no-such-ref)"; RC=$?
assert_eq "1" "$RC" "missing target ref exits 1"
assert_eq "1" "$(wc -l < "$TEST_TMP/check.err")" "missing ref: exactly one stderr line"
assert_eq "" "$OUT" "git failure prints nothing on stdout"
mkdir -p "$TEST_TMP/not-a-repo"
OUT="$(run_check "$TASK" --repo "$TEST_TMP/not-a-repo" --target HEAD)"; RC=$?
assert_eq "1" "$RC" "a directory that is not a git repo exits 1"

finalize_test