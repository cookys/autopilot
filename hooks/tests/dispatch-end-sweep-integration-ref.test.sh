#!/usr/bin/env bash
# dispatch-end-sweep-integration-ref.test.sh — the end-of-run residue sweep must measure integration
# against origin/<integ>, not the clone's possibly-stale local <integ>.
#
# A hetero clone's local develop sits behind origin/develop whenever a branch was merged from
# another host and pushed there only. Measured against the stale local tip, an already-merged
# worktree looks unintegrated, and the 24 h recent-activity guard then keeps it (fleet's clone
# accumulated 128). _end_sweep_integration_ref picks the fetched remote-tracking tip when one
# exists; the negative control below proves the bare local name is what keeps the worktree.
. "$(dirname "$0")/lib.sh"

# This fixture pushes, clones and fetches over the file transport. The host exports an empty
# GIT_ALLOW_PROTOCOL (and a GIT_CONFIG_KEY_n family forcing protocol.*.allow=never); both would make
# every transport below fail with "transport 'file' not allowed". Same unset as
# dispatch-hetero-own-branch-fingerprint.test.sh.
unset GIT_ALLOW_PROTOCOL
unset GIT_CONFIG_COUNT 2>/dev/null || true
for __es_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${__es_i}" "GIT_CONFIG_VALUE_${__es_i}" 2>/dev/null || true
done
unset GIT_CONFIG_PARAMETERS __es_i 2>/dev/null || true

export HOME="$TEST_TMP/home"; mkdir -p "$HOME/.autopilot"
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send the end-sweep's records into the live runtime log. Clear it so the
# documented $HOME/.autopilot fallback applies (same pattern as repo-residue-auto.test.sh).
export XDG_RUNTIME_DIR=""
unset AUTOPILOT_RESIDUE_AUTO_REAP AUTOPILOT_RESIDUE_LEASE_HOURS AUTOPILOT_RESIDUE_DELETE_BRANCHES
export AUTOPILOT_RESIDUE_AUTO_REAP=1 # explicit opt-in: auto reap is off by default
# Hermetic seat table: --auto reap fails closed (seat_table_unavailable) when `fleet peers --json`
# cannot be read, so the fixture must not depend on the host fleet daemon (lib.sh pins FLEET_BIN
# to a nonexistent path). An empty member table is the shape of a host with no seats: no fixture
# is a seat cwd, so the seat leg passes and the integration-ref leg under test decides. Same
# pattern as repo-residue-auto.test.sh.
FAKE_BIN="$TEST_TMP/bin"; mkdir -p "$FAKE_BIN"
printf '#!/bin/sh\necho '\''{"members":[]}'\''\n' > "$FAKE_BIN/fleet"
chmod +x "$FAKE_BIN/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_BIN/fleet"

SWEEP="$REPO_ROOT/scripts/repo-residue-sweep.js"
DISPATCH="$REPO_ROOT/scripts/dispatch-hetero.sh"

# ------------------------------------------------------------------ the ref picker, in isolation.
# Sourcing dispatch-hetero.sh would run its whole main body and exit, so the one function under
# test is lifted out by its own definition block and eval'd. Nothing else from the script is loaded.
_ref_fn() { # <script-path> → path of a file holding just _end_sweep_integration_ref
  local src="$1" dst="$2"
  sed -n '/^_end_sweep_integration_ref() {$/,/^}$/p' "$src" > "$dst"
  [ -s "$dst" ] || { echo "FAIL: could not extract _end_sweep_integration_ref from $src" >&2; return 1; }
}
pick() { # <repo> <integ> → the ref the picker chose
  local fn="$1" repo="$2" integ="$3"
  bash -c '. "$1"; _end_sweep_integration_ref "$2" "$3"' _ "$fn" "$repo" "$integ"
}

# ------------------------------------------------------------------ fixture: origin + two clones.
# clone-a is the hetero clone that dispatches. clone-b is "the other host": it merges feat/x and
# pushes, so origin/develop advances while clone-a's local develop never moves.
ORIGIN="$TEST_TMP/origin.git"
git init -q --bare -b develop "$ORIGIN"

A="$TEST_TMP/clone-a"; mkdir -p "$A"
git -C "$A" init -q -b develop
git -C "$A" remote add origin "$ORIGIN"
git -C "$A" config user.email t@t; git -C "$A" config user.name t
git -C "$A" commit -q --allow-empty -m base
git -C "$A" push -q origin develop
BASE_A="$(git -C "$A" rev-parse HEAD)"

B="$TEST_TMP/clone-b"; mkdir -p "$B"
git clone -q --branch develop "$ORIGIN" "$B"
git -C "$B" config user.email t@t; git -C "$B" config user.name t

# feat/x: one commit ahead of the base, checked out in a worktree in clone-a, pushed so the other
# clone can merge it.
WT="$TEST_TMP/wt-feat-x"
git -C "$A" worktree add -q "$WT" -b feat/x
git -C "$WT" commit -q --allow-empty -m "feat x"
TIP_X="$(git -C "$WT" rev-parse HEAD)"
git -C "$A" push -q origin feat/x
# A schema-2 marker, so the reaper treats the worktree as ours to consider.
NOW="$(date +%s)"
{ printf 'created_at=%s\nbranch=feat/x\nbase_sha=%s\nrun_id=r-e2e\nroot_run_id=r-e2e\nloop_id=r-e2e\n' \
    "$NOW" "$BASE_A"
  printf 'schema=2\n'; } > "$WT/.autopilot-worktree"
printf '.autopilot-worktree\n.autopilot-worktree.lock\n' >> "$A/.git/info/exclude"
# The wtlife reaper (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ) releases a marker worktree only with
# the full registration shape a finished rail leaves: the lifetime lock FILE (its absence is
# 'lock_missing'), a residue record carrying a DEAD registered run family (no usable
# run_pgid/run_sid keeps 'unregistered_process_group'), and the identity-verified remote pin
# (no autopilot.identityRemote/Url → no develop_sha pin → 'develop_sha_unverifiable'). The ids
# below never appear in /proc, so the process-group leg reads idle — the shape repo-residue-auto
# .test.sh's mk_lock/mk_rec build.
: > "$WT/.autopilot-worktree.lock"
git -C "$A" config autopilot.identityRemote origin
git -C "$A" config autopilot.identityRemoteUrl "$ORIGIN"
mkdir -p "$A/.git/autopilot/residue"
printf '{"run_id":"r-e2e","branch":"feat/x","worktree":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' \
  "$WT" > "$A/.git/autopilot/residue/r-e2e.json"

# The other host merges feat/x and pushes it. clone-a only fetches: its local develop stays behind.
git -C "$B" fetch -q origin
git -C "$B" merge -q --no-ff -m "merge feat/x" origin/feat/x
git -C "$B" push -q origin develop
git -C "$A" fetch -q origin
ORIGIN_DEVELOP="$(git -C "$A" rev-parse refs/remotes/origin/develop)"
LOCAL_DEVELOP="$(git -C "$A" rev-parse refs/heads/develop)"

[ "$ORIGIN_DEVELOP" != "$LOCAL_DEVELOP" ] \
  && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) \
  || fail "fixture is vacuous: local develop is not behind origin/develop ($LOCAL_DEVELOP)"
# The merged commit is reachable from origin/develop and NOT from the stale local develop. That
# asymmetry is the whole bug.
git -C "$A" merge-base --is-ancestor "$TIP_X" "$ORIGIN_DEVELOP" \
  && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) \
  || fail "fixture: feat/x should be integrated into origin/develop"
git -C "$A" merge-base --is-ancestor "$TIP_X" "$LOCAL_DEVELOP" 2>/dev/null \
  && fail "fixture: feat/x must NOT be an ancestor of the stale local develop" \
  || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))

# ------------------------------------------------------------------ (1) the picker picks origin/develop
FN="$TEST_TMP/ref-fn.sh"
_ref_fn "$DISPATCH" "$FN"
assert_eq "$(pick "$FN" "$A" develop)" "origin/develop" \
  "picker prefers the fetched remote-tracking tip when refs/remotes/origin/develop exists"
git -C "$A" update-ref -d refs/remotes/origin/develop >/dev/null 2>&1
assert_eq "$(pick "$FN" "$A" develop)" "develop" \
  "picker falls back to the bare branch name when origin/<integ> is absent"
git -C "$A" update-ref refs/remotes/origin/develop "$ORIGIN_DEVELOP" >/dev/null 2>&1
assert_eq "$(pick "$FN" "$A" main)" "main" \
  "picker falls back for an integration branch this repo has no remote-tracking ref for"

# ------------------------------------------------------------------ (2) reap with the picked ref removes it
REAP_ORIGIN="$(AUTOPILOT_RESIDUE_RECENT_HOURS=24 node "$SWEEP" reap --repo "$A" --auto --yes \
  --integration-ref origin/develop --json 2>&1)"
assert_eq "$?" "0" "reap --integration-ref origin/develop exits 0"
[ -d "$WT" ] && fail "the merged feat/x worktree should be gone when measured against origin/develop" \
  || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_contains "$REAP_ORIGIN" 'feat/x' \
  "the reap result names feat/x (removed against the fetched integration tip)"

# ------------------------------------------------------------------ (3) negative control: local name keeps it
# Same shape, rebuilt: the fix is only worth anything if the stale local ref still reproduces the bug.
# feat/x survived the first reap as a branch (branch deletion is off), so check it out again rather
# than creating it.
git -C "$A" worktree add -q "$WT" feat/x
{ printf 'created_at=%s\nbranch=feat/x\nbase_sha=%s\nrun_id=r-e2e-n\nroot_run_id=r-e2e-n\nloop_id=r-e2e-n\n' \
    "$NOW" "$BASE_A"
  printf 'schema=2\n'; } > "$WT/.autopilot-worktree"
REAP_LOCAL="$(AUTOPILOT_RESIDUE_RECENT_HOURS=24 node "$SWEEP" reap --repo "$A" --auto --yes \
  --integration-ref develop --json 2>&1)"
assert_eq "$?" "0" "reap --integration-ref develop exits 0"
[ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) \
  || fail "neg control: feat/x should SURVIVE when measured against the stale local develop"

finalize_test