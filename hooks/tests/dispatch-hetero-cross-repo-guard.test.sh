#!/usr/bin/env bash
# suite-timeout-secs: 120
# Cross-repo guard regression (2026-12-10 incident, Fleet-Task 01MAA093VP9XHC2XBBXMGEQRS0):
# two autopilot dispatch commits landed in ANOTHER repo's (fleet's) origin because neither
# sync_branch_to_repo_root nor publish_candidate_branch checked that the candidate commit
# shares a common ancestor with the target mainline before touching refs or pushing.
#
# This suite drives the SHIPPED code (the functions are extracted from
# scripts/dispatch-hetero.sh, never a copy) against two unrelated sandbox repos:
#   A = candidate source (develop + feat/x),  B = unrelated target (develop only).
#   1. sync  A's feat/x into B                  -> refused (cross_repo_no_common_ancestor,
#                                                  both repo paths + the sha named),
#                                                  B's refs AND object store unchanged;
#   2. publish A's feat/x to B (A's `origin`)   -> refused (rc 1 = refused receipt),
#                                                  B's refs AND object store unchanged;
#   3. negative control (same repo family): A -> a clone of A shares history, so the
#      sync and the publish still succeed exactly as before the guard.
#   4. allow (missing object): A -> a single-branch clone of A's develop, whose object
#      store does NOT yet contain the candidate (the real fetch-back shape). The shared
#      history must be decided from the source against the target mainline, so this sync
#      succeeds even though the candidate pre-exists nowhere in the target.
. "$(dirname "$0")/lib.sh"

# An inherited GIT_CONFIG_COUNT protocol.*=never would fail the file transports below for
# the wrong reason; the rail permits file transport for exactly these moves.
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL

REAL_SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"

# --- extract the code under test from the REAL script ------------------------------
# Function bodies are indented and end at a column-0 `}` (this file's convention).
# `bash -n` + `declare -F` + the behaviour assertions below make a drifted anchor fail
# loudly instead of silently testing a truncated copy.
FNS="sync_branch_to_repo_root publish_candidate_branch _candidate_mainline_ref _candidate_ancestry_ok _flat_json_escape _repo_root_common_git_dir"
EXTRACT="$TEST_TMP/extracted-fns.sh"
: > "$EXTRACT"
for fn in $FNS; do
  awk -v fn="$fn" '
    index($0, fn "() {") == 1 { in_fn=1; print; if ($0 ~ /\}$/) exit; next }
    in_fn && /^\}$/ { print; in_fn=0; exit }
    in_fn { print }
  ' "$REAL_SCRIPT" >> "$EXTRACT"
done
bash -n "$EXTRACT" || fail "extracted function block does not parse (extraction anchor drifted)"
# shellcheck disable=SC1090
. "$REPO_ROOT/scripts/lib/json-emit.sh"   # json_escape: dependency of _flat_json_escape
# shellcheck disable=SC1090
. "$EXTRACT"
for fn in $FNS; do
  declare -F "$fn" >/dev/null || fail "function $fn not found in $REAL_SCRIPT"
done

# --- sandbox repos (never touch the real repo) -------------------------------------
SB="$TEST_TMP/repos"
mkdir -p "$SB/a" "$SB/b"
git -C "$SB/a" init -q -b develop
git -C "$SB/a" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "A base"
git -C "$SB/a" checkout -q -b feat/x
git -C "$SB/a" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "A candidate"
A_CAND="$(git -C "$SB/a" rev-parse refs/heads/feat/x)"
git -C "$SB/a" checkout -q develop
git -C "$SB/b" init -q -b develop
git -C "$SB/b" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "B base"
B_DEV="$(git -C "$SB/b" rev-parse refs/heads/develop)"

# Precondition: the histories are TRULY unrelated (otherwise the suite would be green
# for the wrong reason).
git -C "$SB/b" cat-file -e "$A_CAND" 2>/dev/null && fail "precondition: A's candidate is already known to B"
git -C "$SB/a" cat-file -e "$B_DEV" 2>/dev/null && fail "precondition: B's commit is already known to A"

# The rail's own fetch permits file transport from canonical local paths; mirror that.
git -C "$SB/a" config protocol.file.allow always

# --- 1. sync of A's commit into unrelated B: refused, B untouched -------------------
REPO_ROOT="$SB/b"; BRANCH="feat/x"; MAIN_CHECKOUT="$SB/a"
sync_branch_to_repo_root; SYNC_RC=$?
assert_eq "0" "$SYNC_RC" "cross-repo sync refusal is warn-shaped (rail contract: never a failed run)"
assert_contains "$REPO_ROOT_BRANCH_ERROR" "cross_repo_no_common_ancestor" "sync refusal names the error class"
assert_contains "$REPO_ROOT_BRANCH_ERROR" "$A_CAND" "sync refusal names the candidate sha"
assert_contains "$REPO_ROOT_BRANCH_ERROR" "$SB/a" "sync refusal names the source repo path"
assert_contains "$REPO_ROOT_BRANCH_ERROR" "$SB/b" "sync refusal names the target repo path"
assert_eq "null" "$REPO_ROOT_BRANCH_JSON" "refused sync publishes no branch"
assert_eq "$B_DEV" "$(git -C "$SB/b" rev-parse refs/heads/develop)" "target mainline untouched"
git -C "$SB/b" show-ref --verify -q refs/heads/feat/x && fail "target gained refs/heads/feat/x it must not have"
git -C "$SB/b" cat-file -e "$A_CAND" 2>/dev/null && fail "candidate object leaked into the target repo"

# --- 2. publish of A's commit to B (as A's `origin`): refused, B untouched ---------
git -C "$SB/a" remote add origin "$SB/b"
git -C "$SB/a" fetch -q origin   # local view of B's mainline: refs/remotes/origin/develop
(
  cd "$SB/a" || exit 1
  BRANCH="feat/x"
  WATCHDOG_SOFT_S=30
  PUB_OUT="$(publish_candidate_branch origin "$A_CAND" 2>&1)"; PUB_RC=$?
  printf '%s\n' "$PUB_RC" > "$SB/pub_cross_rc"
  printf '%s\n' "$PUB_OUT" > "$SB/pub_cross_out"
)
assert_eq "1" "$(cat "$SB/pub_cross_rc")" "cross-repo publish refuses (rc 1 = refused receipt)"
PUB_OUT="$(cat "$SB/pub_cross_out")"
assert_contains "$PUB_OUT" "cross_repo_no_common_ancestor" "publish refusal names the error class"
assert_contains "$PUB_OUT" "$A_CAND" "publish refusal names the candidate sha"
assert_contains "$PUB_OUT" "$SB/a" "publish refusal names the source repo path"
assert_contains "$PUB_OUT" "origin" "publish refusal names the remote"
git -C "$SB/b" show-ref --verify -q refs/heads/feat/x && fail "cross-repo publish pushed into B"
git -C "$SB/b" cat-file -e "$A_CAND" 2>/dev/null && fail "candidate object pushed into B"

# --- 2b. MUST-FIX publish-mainline-fail-open: configured remote, NO tracking refs ---
# `orphan` points at the UNRELATED repo B but was NEVER fetched: no refs/remotes/orphan/*
# exists. Pre-fix, _candidate_mainline_ref fell back to this checkout's HEAD; the candidate
# (made HERE) trivially shares the local ancestry, the merge-base against local HEAD passed,
# and the push landed in the unrelated B. A named remote's mainline is that remote's fetched
# tracking refs (develop/main/default branch) and NOTHING else — none present => refusal.
git -C "$SB/a" remote add orphan "$SB/b"
[ -z "$(git -C "$SB/a" for-each-ref --format='%(refname)' 'refs/remotes/orphan/')" ] || fail "precondition: orphan remote unexpectedly has tracking refs"
(
  cd "$SB/a" || exit 1
  BRANCH="feat/x"
  WATCHDOG_SOFT_S=30
  PUB_OUT="$(publish_candidate_branch orphan "$A_CAND" 2>&1)"; PUB_RC=$?
  printf '%s\n' "$PUB_RC" > "$SB/pub_unfetched_rc"
  printf '%s\n' "$PUB_OUT" > "$SB/pub_unfetched_out"
)
assert_eq "1" "$(cat "$SB/pub_unfetched_rc")" "publish to a remote with no fetched tracking refs refuses (fail-open closed)"
PUB_OUT="$(cat "$SB/pub_unfetched_out")"
assert_contains "$PUB_OUT" "cross_repo_no_common_ancestor" "unfetched-remote refusal names the error class"
assert_contains "$PUB_OUT" "$A_CAND" "unfetched-remote refusal names the candidate sha"
assert_contains "$PUB_OUT" "orphan" "unfetched-remote refusal names the remote"
assert_contains "$PUB_OUT" "cannot resolve a mainline" "unfetched-remote refusal names the missing mainline"
git -C "$SB/b" show-ref --verify -q refs/heads/feat/x && fail "unfetched-remote publish pushed into B"
git -C "$SB/b" cat-file -e "$A_CAND" 2>/dev/null && fail "candidate object pushed to the unfetched remote"

# --- 3. negative control: shared history still syncs and publishes ------------------
git clone -q "$SB/a" "$SB/a2"
REPO_ROOT="$SB/a2"; BRANCH="feat/x"; MAIN_CHECKOUT="$SB/a"
sync_branch_to_repo_root; SYNC_RC=$?
assert_eq "0" "$SYNC_RC" "same-history sync returns 0"
assert_eq "" "$REPO_ROOT_BRANCH_ERROR" "same-history sync carries no error"
assert_eq "\"feat/x\"" "$REPO_ROOT_BRANCH_JSON" "same-history sync publishes the branch"
assert_eq "$A_CAND" "$(git -C "$SB/a2" rev-parse refs/heads/feat/x)" "candidate branch landed in the same-history target"

git -C "$SB/a" remote add origin2 "$SB/a2"
git -C "$SB/a" fetch -q origin2
(
  cd "$SB/a" || exit 1
  BRANCH="feat/x"
  WATCHDOG_SOFT_S=30
  PUB_OUT="$(publish_candidate_branch origin2 "$A_CAND" 2>&1)"; PUB_RC=$?
  printf '%s\n' "$PUB_RC" > "$SB/pub_ok_rc"
  printf '%s\n' "$PUB_OUT" > "$SB/pub_ok_out"
)
assert_eq "0" "$(cat "$SB/pub_ok_rc")" "same-history publish succeeds"
assert_eq "$A_CAND" "$(git -C "$SB/a2" rev-parse refs/heads/feat/x)" "candidate branch landed on the same-history remote"

# --- 4. allow: shared history, candidate ABSENT from the target until the sync -------
# (allow-control-masks-missing-object) Case 3's clone a2 was made AFTER the candidate
# existed, so the target's object store already held the candidate and a guard that
# requires the sha to pre-exist in the target passes there for the wrong reason.
# $SB/c is a single-branch clone of A's develop: SAME history, but the candidate object
# is NOT in c until the sync imports it — the shape of a real fetch-back target created
# before the worker commit. This path must succeed. --no-local: a plain local-transport
# clone hardlinks the WHOLE object store (the candidate would leak into c and the case
# would be green for the wrong reason); --no-local transfers only the reachable objects
# of the single develop branch.
git -c protocol.file.allow=always clone -q --no-local --single-branch --branch develop "$SB/a" "$SB/c"
git -C "$SB/c" cat-file -e "$A_CAND" 2>/dev/null && fail "precondition: candidate already known to the pre-sync target c"
REPO_ROOT="$SB/c"; BRANCH="feat/x"; MAIN_CHECKOUT="$SB/a"
sync_branch_to_repo_root; SYNC_RC=$?
assert_eq "0" "$SYNC_RC" "shared-history sync with the candidate absent from the target returns 0"
assert_eq "" "$REPO_ROOT_BRANCH_ERROR" "shared-history sync with an absent candidate carries no error"
assert_eq "\"feat/x\"" "$REPO_ROOT_BRANCH_JSON" "shared-history sync with an absent candidate publishes the branch"
assert_eq "$A_CAND" "$(git -C "$SB/c" rev-parse refs/heads/feat/x)" "candidate branch landed in the pre-absent target"

finalize_test
