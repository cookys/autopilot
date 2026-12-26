#!/usr/bin/env bash
# P1: per-run residue, closeout(), outcome table, post-merge.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
. "$HERE/lib.sh"

node --test "$ROOT/scripts/lib/dispatch-residue.test.js"
assert_eq "$?" 0 "dispatch-residue unit cases"

# Hook wiring: a recorded committed run, then the real post-merge hook on a fast-forward.
land="$TEST_TMP/land"
mkdir -p "$land"
git -C "$land" init -q -b develop
git -C "$land" config user.email t@t
git -C "$land" config user.name t
git -C "$land" commit -q --allow-empty -m base
wt="$TEST_TMP/land-wt"
git -C "$land" worktree add -q -b fix/land "$wt"
echo ok > "$wt/ok.txt"
git -C "$wt" add ok.txt
git -C "$wt" commit -q -m ok
tip="$(git -C "$wt" rev-parse HEAD)"
node "$ROOT/scripts/lib/dispatch-residue.js" closeout --repo "$land" --run land-1 \
  --branch fix/land --tip "$tip" --worktree "$wt" --outcome committed --integration-ref develop \
  >"$TEST_TMP/land-closeout.json"
python3 - "$TEST_TMP/land-closeout.json" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
assert doc["worktree"]["kept"] is True   # committed tip kept until merge
assert doc["branch"]["state"] == "kept"
assert doc["zero_residue"] is False
PY
assert_eq "$?" 0 "dispatch closeout JSON worktree.kept and branch.state"
common="$(git -C "$land" rev-parse --git-common-dir)"
case "$common" in /*) ;; *) common="$land/$common" ;; esac
record="$common/autopilot/residue/land-1.json"
assert_file_exists "$record" "per-run residue record"
before="$(git -C "$land" rev-parse HEAD)"
git -C "$land" merge --ff-only fix/land
git -C "$land" update-ref ORIG_HEAD "$before"
( cd "$land" && sh "$ROOT/.githooks/post-merge" )
assert_eq "$?" 0 "post-merge hook exits 0"
python3 - "$record" <<'PY'
import json, sys
row = json.load(open(sys.argv[1]))
assert row["zero_residue"] is False, row
assert row["branch_state"] == "kept", row
assert row["reapable_after_merge"] is True, row
assert row["worktree_kept"] is True, row
assert "reapable_after_merge" in row["reasons"], row
assert row["integration_ref"] == "develop"
PY
assert_eq "$?" 0 "post-merge keeps worktree and branch (record-only)"
if [ ! -d "$wt" ] || [ ! -f "$wt/ok.txt" ]; then
  fail "post-merge removed the kept worktree"
fi
if ! git -C "$land" rev-parse --verify refs/heads/fix/land >/dev/null 2>&1; then
  fail "post-merge removed the kept landed branch"
fi

# hooks/git/post-merge bridges to .githooks/post-merge.
assert_contains "$(cat "$ROOT/hooks/git/post-merge")" '.githooks/post-merge' "git hook bridge"

# Parent skip is in the owner function. Success no longer force-removes inside classify.
assert_contains "$(sed -n '/^dispatch_residue_closeout/,/^}/p' "$ROOT/scripts/dispatch-hetero.sh")" \
  '_CONT_WO_PARENT_TRANSFERRED' "parent transfer skips closeout"
assert_contains "$(grep -n 'dispatch_residue_closeout' "$ROOT/scripts/dispatch-hetero.sh")" \
  'dispatch_residue_closeout' "dispatch calls closeout"

# Closeout follows the continuation finalizer, and cleanup is armed at worktree attach.
python3 - "$ROOT/scripts/dispatch-hetero.sh" <<'PY'
import sys
text = open(sys.argv[1]).read()

def between(src, start, end):
    i = src.find(start)
    assert i != -1, start
    j = src.find(end, i + len(start))
    assert j != -1, end
    return src[i:j]

detached = between(text, "detached_main() {", "\n# dispatch_detached_run")
inline = between(text, "# ---- inline path", "\nexit \"$OUTCOME_EXIT\"")
for label, body in (("detached", detached), ("inline", inline)):
    fin = body.find("_cont_finalize_or_die")
    close = body.find("dispatch_residue_closeout")
    emit = body.find('emit "$OUTCOME_STATUS"')
    assert fin != -1 and close != -1 and emit != -1, label
    assert fin < close < emit, (label, fin, close, emit)
    assert "DISPATCH_CLOSEOUT_ARMED=1" not in body, label

# Primary (non-reuse) attach now goes through sparse_worktree_git with "$WT"
# before -b; the arm still follows every attach path and precedes run_agent.
add = text.find('sparse_worktree_git "$SPARSE_EXCLUDED_JSON" worktree add --quiet "${SPARSE_ADD_ARGS[@]}" "$WT" -b "$BRANCH" "$BASE_SHA"')
arm = text.find("DISPATCH_CLOSEOUT_ARMED=1", add)
run = text.find("\nrun_agent\n", arm)
assert add != -1 and add < arm < run, (add, arm, run)

dump = text.find("declare -p DISPATCH_CLOSEOUT_DONE DISPATCH_CLOSEOUT_ARMED")
xfer = text.find("_CONT_WO_PARENT_TRANSFERRED=1", dump)
disarm = text.find("DISPATCH_CLOSEOUT_ARMED=0", xfer)
setsid = text.find("setsid bash", disarm)
assert dump != -1 and dump < xfer < disarm < setsid, (dump, xfer, disarm, setsid)
PY
assert_eq "$?" 0 "closeout order and cleanup arming"

finalize_test
