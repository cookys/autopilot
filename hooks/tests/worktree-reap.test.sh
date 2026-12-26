#!/usr/bin/env bash
# worktree-reap.sh lib unit tests — reap_worktree / reap_worktree_minimal /
# _wt_validate_path contracts (plan §2b/2e/2f). Authored by glm-4.7 (2 rounds),
# structurally repaired at depth-0 (recorded deviation): subshell-captured
# globals, out-of-repo hook placement, regex-vs-substring asserts, git spy.
. "$(dirname "$0")/lib.sh"
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send the reaper's records into the live runtime log. Point it at the
# test's own temp dir so every rail spawned below (worktree-reap.sh, reap-dispatch-worktrees.sh)
# records into the sandbox (same pattern as advisory-relay.test.sh).
export XDG_RUNTIME_DIR="$TEST_TMP/xdg-runtime"
mkdir -p "$XDG_RUNTIME_DIR"
# reap_worktree_minimal now asks safe-delete before remove. Unreadable root
# processes would keep every tree; this fixture answers clear for each directory.
cat > "$TEST_TMP/root-query.sh" <<'EOF'
#!/bin/sh
tr '\0' '\n' | while IFS= read -r dir; do
  [ -n "$dir" ] || continue
  printf '{"v":1,"path":"%s","state":"clear"}\n' "$dir"
done
EOF
chmod +x "$TEST_TMP/root-query.sh"
printf '{"safe_delete":{"root_query_command":"%s"}}\n' "$TEST_TMP/root-query.sh" > "$TEST_TMP/safe-delete-config.json"
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/safe-delete-config.json"

. "$REPO_ROOT/scripts/lib/worktree-reap.sh"

# All cases bypass the resolver and drive the lib via its config globals.
TEARDOWN_CONFIG_LOADED=1
TEARDOWN_HOOK=""
STALE_REAPER_AGE_DAYS=0
REAPER_SCOPE="marker-only"

setup_repo() { # <repo> — init a scratch repo with one commit
  git init -q "$1"
  git -C "$1" config user.email placeholder-id
  git -C "$1" config user.name t
  git -C "$1" commit -q --allow-empty -m init
}

REAP_ERR=""
run_reap() { # <repo-cwd> <fn> <args…> — run in repo cwd, SAME shell (globals survive), stderr → REAP_ERR
  local repo="$1" fn="$2"; shift 2
  local errf="$TEST_TMP/.reap-err"
  pushd "$repo" >/dev/null || fail "pushd $repo"
  "$fn" "$@" 2>"$errf"
  local rc=$?
  popd >/dev/null || true
  REAP_ERR="$(cat "$errf" 2>/dev/null)"
  return $rc
}

# --- 1. hook runs (artifact file), worktree removed, orphan empty, WT cleared ---
R1="$TEST_TMP/r1"; setup_repo "$R1"
git -C "$R1" worktree add -q "$TEST_TMP/r1-wt" -b b1
printf '#!/bin/sh\ntouch "%s/hook-ran"\necho "HOOK_RAN: $1" >&2\n' "$TEST_TMP" > "$R1/hook.sh"
chmod +x "$R1/hook.sh"
TEARDOWN_HOOK="$R1/hook.sh"
OUTCOME_ORPHAN="preset"; WT="$TEST_TMP/r1-wt"
run_reap "$R1" reap_worktree "$TEST_TMP/r1-wt"
assert_eq "0" "$?" "reap_worktree returns 0"
[ -f "$TEST_TMP/hook-ran" ] || fail "teardown hook did not run (artifact missing)"
assert_contains "$REAP_ERR" "HOOK_RAN: $TEST_TMP/r1-wt" "hook received worktree path as \$1"
assert_eq "" "$OUTCOME_ORPHAN" "no orphan on success"
assert_eq "" "$WT" "WT global cleared when it equals the reaped path"
[ ! -d "$TEST_TMP/r1-wt" ] || fail "worktree dir should be removed"
TEARDOWN_HOOK=""

# --- 2. failing hook is fail-open: WARN + removal still proceeds ---
R2="$TEST_TMP/r2"; setup_repo "$R2"
git -C "$R2" worktree add -q "$TEST_TMP/r2-wt" -b b2
printf '#!/bin/sh\nexit 42\n' > "$R2/hook.sh"; chmod +x "$R2/hook.sh"
TEARDOWN_HOOK="$R2/hook.sh"
run_reap "$R2" reap_worktree "$TEST_TMP/r2-wt"
assert_contains "$REAP_ERR" "teardown hook failed (exit 42)" "hook failure warned"
[ ! -d "$TEST_TMP/r2-wt" ] || fail "worktree removed despite failing hook (fail-open)"
TEARDOWN_HOOK=""

# --- 3. WT_RM seam forces removal failure: loud WARN + OUTCOME_ORPHAN + dir kept ---
R3="$TEST_TMP/r3"; setup_repo "$R3"
git -C "$R3" worktree add -q "$TEST_TMP/r3-wt" -b b3
printf '#!/bin/sh\necho "FAKE REMOVE: $*" >&2\nexit 1\n' > "$TEST_TMP/wtrm-fail.sh"
chmod +x "$TEST_TMP/wtrm-fail.sh"
export WT_RM="$TEST_TMP/wtrm-fail.sh"
OUTCOME_ORPHAN=""
run_reap "$R3" reap_worktree "$TEST_TMP/r3-wt"
assert_eq "0" "$?" "reap_worktree still returns 0 on removal failure (D4: exit unchanged)"
assert_contains "$REAP_ERR" "WARN: worktree remove failed; orphan kept at $TEST_TMP/r3-wt" "loud orphan WARN"
assert_eq "$TEST_TMP/r3-wt" "$OUTCOME_ORPHAN" "OUTCOME_ORPHAN set to kept path"
[ -d "$TEST_TMP/r3-wt" ] || fail "worktree dir kept on removal failure"
unset WT_RM

# --- 4. control-char path refused before any removal attempt ---
BAD="$TEST_TMP/bad"$'\n'"name"
OUTCOME_ORPHAN=""
run_reap "$TEST_TMP" reap_worktree "$BAD"
assert_contains "$REAP_ERR" "control character" "control-char path refused with WARN"
assert_eq "$BAD" "$OUTCOME_ORPHAN" "orphan set on refusal"

# --- 5. reap_worktree_minimal: removal failure appends to ORPHAN_LOG ---
# Expectation change: minimal reap now removes only when HEAD equals BASE_SHA
# (and the shared clean/unused checks pass). The failure seam still has to be
# reached, so BASE_SHA is the worktree HEAD. Without that, the tree is kept
# before WT_RM runs and this assertion would not be about a failed remove.
R5="$TEST_TMP/r5"; setup_repo "$R5"
git -C "$R5" worktree add -q "$TEST_TMP/r5-wt" -b b5
export WT_RM="$TEST_TMP/wtrm-fail.sh"
export BASE_SHA="$(git -C "$TEST_TMP/r5-wt" rev-parse HEAD)"
ORPHAN_LOG="$TEST_TMP/orphans.log"
run_reap "$R5" reap_worktree_minimal "$TEST_TMP/r5-wt"
unset BASE_SHA
assert_contains "$(cat "$ORPHAN_LOG" 2>/dev/null)" "$TEST_TMP/r5-wt" "minimal reap logs orphan path"
unset WT_RM

# --- 6-8. _wt_validate_path: outside-repo / non-executable rejected; valid accepted ---
V="$TEST_TMP/vrepo"; setup_repo "$V"
printf '#!/bin/sh\n' > "$TEST_TMP/outside.sh"; chmod +x "$TEST_TMP/outside.sh"
if _wt_validate_path "$TEST_TMP/outside.sh" "$V" >/dev/null 2>&1; then
  fail "outside-repo hook must be rejected"
fi
printf 'x\n' > "$V/nonexec.sh"
if _wt_validate_path "$V/nonexec.sh" "$V" >/dev/null 2>&1; then
  fail "non-executable hook must be rejected"
fi
printf '#!/bin/sh\n' > "$V/ok.sh"; chmod +x "$V/ok.sh"
GOT="$(_wt_validate_path "$V/ok.sh" "$V" 2>/dev/null)"
assert_eq "0" "$?" "valid in-repo executable hook accepted"
assert_contains "$GOT" "/ok.sh" "validate echoes absolute hook path"

# --- 9. WT untouched when it names a DIFFERENT path ---
R9="$TEST_TMP/r9"; setup_repo "$R9"
git -C "$R9" worktree add -q "$TEST_TMP/r9-wt" -b b9
WT="$TEST_TMP/some-other-path"
run_reap "$R9" reap_worktree "$TEST_TMP/r9-wt"
assert_eq "$TEST_TMP/some-other-path" "$WT" "WT untouched when different from reaped path"

# --- 10. reap_worktree never deletes the branch ---
git -C "$R9" rev-parse -q --verify b9 >/dev/null || fail "precondition: branch b9 exists"
[ ! -d "$TEST_TMP/r9-wt" ] || fail "r9 worktree removed"
git -C "$R9" rev-parse -q --verify b9 >/dev/null || fail "branch b9 must SURVIVE reap_worktree (sole branch-delete site is the abort trap)"

# (Known gap: the 120s hook-timeout branch is untestable without a timeout seam.)

# --- 11. predictable lock symlinks fail closed without touching victim bytes ---
LOCK_VICTIM="$TEST_TMP/lock-victim"; LOCK_BYTES='0123456789abcdef'
printf '%s' "$LOCK_BYTES" > "$LOCK_VICTIM"
ORPHAN_LOG="$TEST_TMP/symlink-orphans.log"
ln -s "$LOCK_VICTIM" "${ORPHAN_LOG}.lock"
_wt_append_orphan_path "$TEST_TMP/should-not-append" >/dev/null 2>&1
assert_neq "$?" 0 "orphan append rejects symlink lock"
assert_eq "$(cat "$LOCK_VICTIM")" "$LOCK_BYTES" "orphan append never truncates symlink victim"

mkdir "$TEST_TMP/symlink-lock-wt"
ln -s "$LOCK_VICTIM" "$TEST_TMP/symlink-lock-wt/.autopilot-worktree.lock"
_wt_is_live "$TEST_TMP/symlink-lock-wt"
assert_eq "$?" 2 "worktree liveness probe rejects symlink lock and preserves worktree"
assert_eq "$(cat "$LOCK_VICTIM")" "$LOCK_BYTES" "worktree lock probe never truncates symlink victim"

# --- 12. cleanliness distinguishes dirty state from status execution failure ---
( git() { return 2; }; _wt_is_clean "$TEST_TMP/status-failure" )
assert_eq "$?" 2 "worktree cleanliness reports status command failure distinctly"

# --- 13. managed teardown hook cannot remove a leaf before exact journaling ---
R13="$TEST_TMP/r13"; setup_repo "$R13"
R13_COMMON="$(git -C "$R13" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$R13_COMMON/info"
printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" \
  >> "$R13_COMMON/info/exclude"
R13_WT="$TEST_TMP/r13-wt"
R13_ROOT="managed-hook-root"
R13_BASE="$(git -C "$R13" rev-parse HEAD)"
git -C "$R13" worktree add -q "$R13_WT" -b hetero/managed-hook
{
  printf 'created_at=1\n'
  printf 'branch=hetero/managed-hook\n'
  printf 'base_sha=%s\n' "$R13_BASE"
  printf 'run_id=managed-hook\n'
  printf 'root_run_id=%s\n' "$R13_ROOT"
  printf 'loop_id=managed-hook-loop\n'
  printf 'schema=2\n'
} > "$R13_WT/.autopilot-worktree"
: > "$R13_WT/.autopilot-worktree.lock"
printf '#!/bin/sh\ngit -C "%s" worktree remove --force "$1"\n' "$R13" \
  > "$R13/remove-hook.sh"
chmod +x "$R13/remove-hook.sh"
TEARDOWN_HOOK="$R13/remove-hook.sh"
SELF_DIR="$REPO_ROOT/scripts"
AUTOPILOT_WORKTREE_ROOT_RUN_ID="$R13_ROOT"
export AUTOPILOT_WORKTREE_ROOT_RUN_ID
run_reap "$R13" reap_worktree "$R13_WT"
assert_eq "0" "$?" "managed destructive teardown hook completes"
assert_file_absent "$R13_WT/.git" "destructive hook removes the managed worktree"
R13_SCAN="$(
  "$REPO_ROOT/scripts/reap-dispatch-worktrees.sh" scan \
    --repo "$R13" --root-run-id "$R13_ROOT"
)"
assert_contains "$R13_SCAN" '"branch":"hetero/managed-hook"' \
  "managed branch is journaled before the destructive hook runs"
TEARDOWN_HOOK=""
AUTOPILOT_WORKTREE_ROOT_RUN_ID=""
export AUTOPILOT_WORKTREE_ROOT_RUN_ID

# --- 14. managed hook tip drift is preserved, never double-journaled ---
R14="$TEST_TMP/r14"; setup_repo "$R14"
R14_COMMON="$(git -C "$R14" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$R14_COMMON/info"
printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" \
  >> "$R14_COMMON/info/exclude"
R14_WT="$TEST_TMP/r14-wt"
R14_ROOT="managed-hook-tip-root"
R14_BASE="$(git -C "$R14" rev-parse HEAD)"
git -C "$R14" worktree add -q "$R14_WT" -b hetero/managed-hook-tip
{
  printf 'created_at=1\n'
  printf 'branch=hetero/managed-hook-tip\n'
  printf 'base_sha=%s\n' "$R14_BASE"
  printf 'run_id=managed-hook-tip\n'
  printf 'root_run_id=%s\n' "$R14_ROOT"
  printf 'loop_id=managed-hook-tip-loop\n'
  printf 'schema=2\n'
} > "$R14_WT/.autopilot-worktree"
: > "$R14_WT/.autopilot-worktree.lock"
printf '#!/bin/sh\ngit -C "$1" commit -q --allow-empty -m hook-tip\n' \
  > "$R14/advance-hook.sh"
chmod +x "$R14/advance-hook.sh"
TEARDOWN_HOOK="$R14/advance-hook.sh"
AUTOPILOT_WORKTREE_ROOT_RUN_ID="$R14_ROOT"
export AUTOPILOT_WORKTREE_ROOT_RUN_ID
OUTCOME_ORPHAN=""
run_reap "$R14" reap_worktree "$R14_WT"
assert_file_exists "$R14_WT/.git" \
  "managed hook tip drift preserves the worktree"
assert_eq "$R14_WT" "$OUTCOME_ORPHAN" \
  "managed hook tip drift is reported as retained"
R14_SCAN="$(
  "$REPO_ROOT/scripts/reap-dispatch-worktrees.sh" scan \
    --repo "$R14" --root-run-id "$R14_ROOT"
)"
node - "$R14_SCAN" "$R14_BASE" <<'NODE'
const value = JSON.parse(process.argv[2]);
if (value.journal_branch_inventory.length !== 1
    || value.journal_branch_inventory[0].tip !== process.argv[3]) process.exit(1);
NODE
assert_exit_code "$?" "0" \
  "managed hook tip drift keeps only the pre-hook journal membership"
"$REPO_ROOT/scripts/reap-dispatch-worktrees.sh" reap \
  --repo "$R14" --root-run-id "$R14_ROOT" --yes >/dev/null
assert_exit_code "$?" "0" \
  "generic retry reports preserve-first after a journaled tip conflict"
assert_file_exists "$R14_WT/.git" \
  "generic retry cannot remove a conflicting later branch tip"
R14_RETRY_SCAN="$(
  "$REPO_ROOT/scripts/reap-dispatch-worktrees.sh" scan \
    --repo "$R14" --root-run-id "$R14_ROOT"
)"
assert_contains "$R14_RETRY_SCAN" '"branch":"hetero/managed-hook-tip"' \
  "generic retry leaves the original exact journal readable"
TEARDOWN_HOOK=""
AUTOPILOT_WORKTREE_ROOT_RUN_ID=""
export AUTOPILOT_WORKTREE_ROOT_RUN_ID

# BL-0036: a symlinked TMPDIR must not hide a registered worktree from _wt_is_registered_path.
SYM_BASE="$TEST_TMP/symtmp"; mkdir -p "$SYM_BASE/real" 
ln -s "$SYM_BASE/real" "$SYM_BASE/link"
SYM_REPO="$SYM_BASE/real/repo"; mkdir -p "$SYM_REPO"; setup_repo "$SYM_REPO"
git -C "$SYM_REPO" worktree add -q -b symwt "$SYM_BASE/real/wt" >/dev/null 2>&1
_wt_is_registered_path "$SYM_REPO" "$SYM_BASE/real/wt"; assert_eq "$?" 0 "real path is registered"
_wt_is_registered_path "$SYM_REPO" "$SYM_BASE/link/wt"; assert_eq "$?" 0 "symlinked-parent path is registered"
_wt_is_registered_path "$SYM_REPO" "$SYM_BASE/link/other"; assert_eq "$?" 1 "unregistered sibling under symlink is not registered"
# negative control: an entry that is itself a symlink to a registered worktree is not resolved through
ln -s "$SYM_BASE/real/wt" "$SYM_BASE/real/wt-alias"
_wt_is_registered_path "$SYM_REPO" "$SYM_BASE/real/wt-alias"; assert_eq "$?" 1 "final-component symlink is not treated as registered"

# --- 15. record-first: intent row precedes removed, both carry the pre-delete head ---
R15="$TEST_TMP/r15"; setup_repo "$R15"
git -C "$R15" worktree add -q "$TEST_TMP/r15-wt" -b b15
R15_HEAD="$(git -C "$TEST_TMP/r15-wt" rev-parse HEAD)"
run_reap "$R15" reap_worktree "$TEST_TMP/r15-wt"
[ ! -d "$TEST_TMP/r15-wt" ] || fail "15: worktree should be removed"
node - "$XDG_RUNTIME_DIR/autopilot/worktree-removals.jsonl" "$TEST_TMP/r15-wt" "$R15_HEAD" <<'NODE'
const fs = require('fs');
const rows = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  .filter((r) => r.path === process.argv[3]);
if (rows.length < 2 || rows[rows.length - 2].outcome !== 'intent' || rows[rows.length - 1].outcome !== 'removed') process.exit(1);
if (rows[rows.length - 2].head !== process.argv[4] || rows[rows.length - 1].head !== process.argv[4]) process.exit(1);
NODE
assert_eq "$?" "0" "15: intent precedes removed and both carry the 40-hex pre-delete head"

# --- 16. unwritable removal-record dir: tree is kept, not deleted ---
R16="$TEST_TMP/r16"; setup_repo "$R16"
git -C "$R16" worktree add -q "$TEST_TMP/r16-wt" -b b16
BLOCKED_XDG="$TEST_TMP/blocked-xdg"; mkdir -p "$BLOCKED_XDG"
printf 'blocker\n' > "$BLOCKED_XDG/autopilot"
export XDG_RUNTIME_DIR="$BLOCKED_XDG"
OUTCOME_ORPHAN=""
run_reap "$R16" reap_worktree "$TEST_TMP/r16-wt"
assert_eq "$OUTCOME_ORPHAN" "$TEST_TMP/r16-wt" "16: unwritable removal record keeps the tree as orphan"
[ -d "$TEST_TMP/r16-wt" ] || fail "16: worktree must survive when the intent record cannot be written"
export XDG_RUNTIME_DIR="$TEST_TMP/xdg-runtime"


# --- 17. set -e: pre-delete record lands, post-delete record blocked by a live
# lock owner -> reap still runs to completion (exit 0, tree gone) --------------
R17="$TEST_TMP/r17"; setup_repo "$R17"
git -C "$R17" worktree add -q "$TEST_TMP/r17-wt" -b b17
sleep 30 & R17_SLEEP_PID=$!
R17_STAT="$(< /proc/$R17_SLEEP_PID/stat)"
R17_AFTER="${R17_STAT##*) }"
set -- $R17_AFTER
R17_START="${20}"
# The hook runs after the intent row and before the delete: it plants a lock
# owned (by pid+starttime) by the live sleeper, so the post-delete record fails.
printf '#!/bin/sh\nprintf %%s "{\\"pid\\":%s,\\"start\\":\\"%s\\"}\\n" > "%s/autopilot/worktree-removals.jsonl.lock"\n' \
  "$R17_SLEEP_PID" "$R17_START" "$XDG_RUNTIME_DIR" > "$R17/hook.sh"
chmod +x "$R17/hook.sh"
( set -e
  cd "$R17" || exit 1
  TEARDOWN_CONFIG_LOADED=1
  TEARDOWN_HOOK="$R17/hook.sh"
  OUTCOME_ORPHAN="preset"; WT="$TEST_TMP/r17-wt"
  reap_worktree "$TEST_TMP/r17-wt" )
R17_RC=$?
R17_LOCK="$XDG_RUNTIME_DIR/autopilot/worktree-removals.jsonl.lock"
if [ ! -f "$R17_LOCK" ] || ! grep -q "\"pid\":$R17_SLEEP_PID" "$R17_LOCK"; then
  fail "17: the live owner's lock must still be there"
fi
node - "$XDG_RUNTIME_DIR/autopilot/worktree-removals.jsonl" "$TEST_TMP/r17-wt" <<'NODE'
const fs = require('fs');
const rows = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  .filter((r) => r.path === process.argv[3]);
if (rows.some((r) => r.outcome === 'removed')) process.exit(1);
NODE
assert_eq "$?" "0" "17: the blocked post-delete record never landed as removed"
kill "$R17_SLEEP_PID" 2>/dev/null || true
rm -f "$R17_LOCK"
assert_eq "0" "$R17_RC" "17: reap_worktree completes under set -e despite a blocked post-delete record"
[ ! -d "$TEST_TMP/r17-wt" ] || fail "17: worktree should be removed despite the blocked post-delete record"

finalize_test
