#!/usr/bin/env bash
# dispatch-hetero-signal-window.test.sh — reverse test (red -> green) for the
# signal-window residue self-cleanup in dispatch-hetero.sh
# (Fleet-Task 01MAEJYZDRT45WT106MRXJZZ9K).
#
# Bug: a signal (INT/TERM/HUP) landing AFTER `git worktree add` but BEFORE
# DISPATCH_CLOSEOUT_ARMED=1 and the `trap 'abort_dispatch ...'` lines left the fresh
# worktree behind — cleanup()'s dispatch_residue_closeout bailed on `armed != 1`.
# Fix under test:
#   (1) an early-signal stopgap trap installed right after the first _wt_allocate (so the
#       signal exits through the EXIT cleanup), overridden later by the abort_dispatch traps;
#   (2) a not-armed fallback in dispatch_residue_closeout that reaps the tree ONLY when this
#       process created+attested it (WT is a dir + WT_PENDING_RECORD non-empty +
#       _wt_finish_minimal_reap defined), fail-open, never changing the dispatch exit code.
#
# A real dispatch-hetero run needs an engine + lane harness (the armed path is covered by
# the full-only dispatch-hetero-lane.test.js), so per the task's fallback clause this
# exercises the seam at function level WITHOUT adding any production function just to be
# testable: it sources the real scripts/lib/worktree-reap.sh and extracts the not-armed
# closeout branch BYTE-EXACT from dispatch-hetero.sh at test time, then drives it against
# real fresh-base worktrees:
#   (a) a clean fresh-base worktree at the base is REMOVED and the branch returns 0
#       (fail-open: the signal's exit code is preserved);
#   (b) a dirty fresh-base worktree is KEPT and announced on stderr (留著：) + orphan log;
#   (c) a tree this process did NOT attest (WT_PENDING_RECORD empty) is NEVER touched.
# It also asserts statically that the stopgap trap sits AFTER the first _wt_allocate and
# BEFORE `git worktree add`.
#
# Run: bash scripts/dispatch-hetero-signal-window.test.sh

set -u
cd "$(dirname "$0")/.." || exit 1
SRC="scripts/dispatch-hetero.sh"
LIB="scripts/lib/worktree-reap.sh"
[ -f "$SRC" ] || { echo "FAIL: $SRC missing"; exit 1; }
[ -f "$LIB" ] || { echo "FAIL: $LIB missing"; exit 1; }

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
# Only the TMPDIR FALLBACK below benefits: /dev/shm stays the preferred base.
[ -r scripts/lib/fast-tmp.sh ] && . scripts/lib/fast-tmp.sh && autopilot_fast_tmp_default || true

# Writable scratch OUTSIDE the repo (never commit temp); host /tmp can be read-only.
# Prefer /dev/shm: a per-namespace PRIVATE tmpfs. When the host's /proc is visible
# (root daemons, sibling sandboxes), a fixture on the shared host fs is kept by
# safe-delete's namespace/mount conservatism: another namespace that mounts the same
# device with a filesystem root at or above the target (e.g. an exam sandbox binding
# the host home at /sandbox/home) cannot be ruled out as using the directory, and no
# root-query config can clear that keep. On the private tmpfs the target's device
# occurs in no other namespace's mountinfo, so the judgment can prove "unused".
# (Fleet-Task 01MA7A9WVFYTBD6ZWYFHF02945: (a)/(d) red on host-visible /proc hosts.)
# Fall back to TMPDIR (then /tmp) when /dev/shm is unusable.
TMP="$(mktemp -d /dev/shm/hetro-signal-window-XXXXXX 2>/dev/null)" \
  || TMP="$(mktemp -d "${TMPDIR:-/tmp}/hetro-signal-window-XXXXXX" 2>/dev/null)" \
  || { echo "FAIL: no writable scratch dir"; exit 1; }
trap 'rm -rf "$TMP"' EXIT

fail=0
ok()   { printf '  ok   %s\n' "$1"; }
bad()  { printf '  FAIL %s\n' "$1"; fail=1; }
check_eq() { # desc expected actual
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 — expected [$2], got [$3]"; fi
}

# --- fixture root query ---------------------------------------------------------
# safe-delete fails closed (needs_root_query) when a root / other-uid process
# has an unreadable mountinfo and no safe_delete.root_query_command is
# configured — on a host with root daemons (systemd, ...) that keeps EVERY
# fresh-base worktree, including this fixture's. The terra/bwrap run passed
# only because its /proc hid root processes. Stand in for the operator's
# root query with a fixture-scoped one: answer "clear" ONLY for paths under
# this test's own TMP (root daemons do not use a mktemp fixture), "unknown"
# for anything else. Point AUTOPILOT_CONFIG_FILE at it so the judgment uses
# the same configured-query path production uses; assertions are unchanged.
cat > "$TMP/root-query.js" <<'EOF'
// Fixture root query: clear only inside FIXTURE_ROOT, unknown elsewhere.
const root = process.env.FIXTURE_ROOT || '';
let s = '';
process.stdin.on('data', (d) => { s += d; }).on('end', () => {
  for (const p of s.split('\0').filter(Boolean)) {
    const state = root && p.startsWith(root + '/') ? 'clear' : 'unknown';
    process.stdout.write(JSON.stringify({ v: 1, path: p, state, users: [], reason: '' }) + '\n');
  }
});
EOF
printf '{\n  "safe_delete": {\n    "root_query_command": "FIXTURE_ROOT=%s node %s/root-query.js"\n  }\n}\n' \
  "$TMP" "$TMP" > "$TMP/autopilot-config.json"
export FIXTURE_ROOT="$TMP"
export AUTOPILOT_CONFIG_FILE="$TMP/autopilot-config.json"

# --- (static) the not-armed closeout branch is present and byte-exact -------------------
# awk string-equality (not regex): from the start marker to the closing `fi`, stopping
# (without printing) the armed-path line `DISPATCH_CLOSEOUT_DONE=1` that follows it.
awk '
  inblock && $0 == "  DISPATCH_CLOSEOUT_DONE=1" { exit }
  !inblock && $0 == "  if [ \"${DISPATCH_CLOSEOUT_ARMED:-0}\" != 1 ]; then" { inblock=1 }
  inblock { print }
' "$SRC" > "$TMP/not_armed.sh"
[ -s "$TMP/not_armed.sh" ] || bad "not-armed closeout branch not found in $SRC (armed short-circuit unchanged?)"
grep -qF '_wt_finish_minimal_reap abort "$WT" "$BRANCH" "$BASE_SHA"' "$TMP/not_armed.sh" \
  || bad "not-armed branch missing the _wt_finish_minimal_reap abort call"
grep -qF '[ -d "${WT:-}" ]' "$TMP/not_armed.sh" \
  || bad "not-armed branch missing the WT-is-a-dir guard"
grep -qF '[ -n "${WT_PENDING_RECORD:-}" ]' "$TMP/not_armed.sh" \
  || bad "not-armed branch missing the WT_PENDING_RECORD guard"
tail -1 "$TMP/not_armed.sh" 2>/dev/null | grep -qx '  fi' \
  || bad "not-armed branch extraction does not end at the closing fi"

# (static) the stopgap trap sits after the first _wt_allocate and before `git worktree add`.
alloc_ln="$(grep -nF '  _wt_allocate || die_precondition "cannot allocate worktree path"' "$SRC" | head -1 | cut -d: -f1)"
add_ln="$(grep -nF 'git worktree add --quiet --orphan -b "$BRANCH" "$WT"' "$SRC" | head -1 | cut -d: -f1)"
trap_ln=""
for ln in $(grep -nF "trap 'AFTER_RUN_SIGNALLED=1; exit 130' INT" "$SRC" | cut -d: -f1); do
  if [ -n "$alloc_ln" ] && [ -n "$add_ln" ] && [ "$ln" -gt "$alloc_ln" ] && [ "$ln" -lt "$add_ln" ]; then
    trap_ln="$ln"
    break
  fi
done
[ -n "$alloc_ln" ] || bad "could not locate the first _wt_allocate anchor"
[ -n "$add_ln" ] || bad "could not locate the git worktree add anchor"
[ -n "$trap_ln" ] || bad "no AFTER_RUN_SIGNALLED stopgap trap between first _wt_allocate and git worktree add"
[ -n "$trap_ln" ] && ok "stopgap trap at line ${trap_ln} (after allocate ${alloc_ln}, before add ${add_ln})"

if [ "$fail" -ne 0 ]; then
  printf 'RESULT: FAIL (static checks)\n'
  exit 1
fi

# --- (functional) drive the extracted not-armed branch against real worktrees -----------
command -v git >/dev/null 2>&1 || { echo "SKIP: git not available"; exit 0; }
command -v node >/dev/null 2>&1 || { echo "SKIP: node not available"; exit 0; }
# shellcheck source=/dev/null
. "$LIB"
declare -F _wt_finish_minimal_reap >/dev/null 2>&1 \
  || { echo "FAIL: _wt_finish_minimal_reap not defined after sourcing $LIB"; exit 1; }

# Wrap the byte-exact branch in a function: it references only globals (WT /
# WT_PENDING_RECORD / BRANCH / BASE_SHA) and ends with `return 0`, so a plain body works.
# This does NOT extract the production logic into a new production function — the test
# rebuilds the same code from the script at run time, so it reds if the branch is removed.
{
  printf 'closeout_not_armed() {\n'
  cat "$TMP/not_armed.sh"
  printf '}\n'
} > "$TMP/closeout_fn.sh"
# shellcheck source=/dev/null
. "$TMP/closeout_fn.sh"

# Fixture: a bare origin + a working repo with a pushed base, so a clean fresh-base
# worktree at the base has a remote backup (no no_remote_backup) and is removable.
git init -q --bare "$TMP/origin.git"
git init -q "$TMP/repo"
git -C "$TMP/repo" remote add origin "$TMP/origin.git"
git -C "$TMP/repo" config user.email t@example.invalid
git -C "$TMP/repo" config user.name t
git -C "$TMP/repo" checkout -qb main
git -C "$TMP/repo" commit --allow-empty -q -m base
BASE="$(git -C "$TMP/repo" rev-parse HEAD)"
git -C "$TMP/repo" push -q origin main
git -C "$TMP/repo" branch -q develop main
repo="$TMP/repo"; _wt_repo_root="$TMP/repo"
ORPHAN_LOG="$TMP/orphan.jsonl"
: > "$ORPHAN_LOG"

# (a) clean fresh-base worktree at the base -> REMOVED, branch returns 0
git -C "$repo" worktree add -q -b fix/a "$TMP/wt-a" "$BASE"
WT="$TMP/wt-a"; BRANCH=fix/a; BASE_SHA="$BASE"
WT_PENDING_RECORD="$repo/.git/autopilot-wt-intent-a"   # this process "published" the intent record
printf 'intent\n' > "$WT_PENDING_RECORD"
[ -d "$WT" ] || { echo "FAIL: (a) fixture worktree a not created"; exit 1; }
err_a="$TMP/err-a.txt"
closeout_not_armed 2>"$err_a"; rc_a=$?
check_eq "(a) not-armed branch rc (fail-open, dispatch code preserved)" "0" "$rc_a"
check_eq "(a) clean worktree removed" "removed" "$([ -d "$WT" ] && echo kept || echo removed)"

# (b) dirty fresh-base worktree at the base -> KEPT + announced
git -C "$repo" worktree add -q -b fix/b "$TMP/wt-b" "$BASE"
WT="$TMP/wt-b"; BRANCH=fix/b
printf 'x\n' > "$WT/dirty.txt"
[ -d "$WT" ] || { echo "FAIL: (b) fixture worktree b not created"; exit 1; }
err_b="$TMP/err-b.txt"
closeout_not_armed 2>"$err_b"; rc_b=$?
check_eq "(b) not-armed branch rc" "0" "$rc_b"
check_eq "(b) dirty worktree kept" "kept" "$([ -d "$WT" ] && echo kept || echo removed)"
if grep -qF '留著：' "$err_b"; then ok "(b) keep announced on stderr"; else bad "(b) keep not announced on stderr"; fi
if grep -qF "$WT" "$ORPHAN_LOG"; then ok "(b) orphan path recorded in log"; else bad "(b) orphan path not recorded in log"; fi

# (c) unattested tree (WT_PENDING_RECORD empty) -> NEVER touched (never delete by guessing)
git -C "$repo" worktree add -q -b fix/c "$TMP/wt-c" "$BASE"
WT="$TMP/wt-c"; BRANCH=fix/c
WT_PENDING_RECORD=""   # this process did NOT publish an intent record for this tree
[ -d "$WT" ] || { echo "FAIL: (c) fixture worktree c not created"; exit 1; }
err_c="$TMP/err-c.txt"
closeout_not_armed 2>"$err_c"; rc_c=$?
check_eq "(c) not-armed branch rc" "0" "$rc_c"
check_eq "(c) unattested worktree never touched" "kept" "$([ -d "$WT" ] && echo kept || echo removed)"

# (d) EXIT-trap subprocess: fallback runs from an EXIT trap, original status (130) preserved
git -C "$repo" worktree add -q -b fix/d "$TMP/wt-d" "$BASE"
[ -d "$TMP/wt-d" ] || { echo "FAIL: (d) fixture worktree d not created"; exit 1; }
{
  printf '. %s\n' "$LIB"
  printf '. %s\n' "$TMP/closeout_fn.sh"
  printf 'WT=%s\nBRANCH=fix/d\nBASE_SHA=%s\n' "$TMP/wt-d" "$BASE"
  printf 'WT_PENDING_RECORD=%s\n' "$repo/.git/autopilot-wt-intent-d"
  printf 'printf intent > "$WT_PENDING_RECORD"\n'
  printf 'repo=%s\n_wt_repo_root=%s\nORPHAN_LOG=%s\n' "$repo" "$repo" "$TMP/orphan-d.jsonl"
  printf 'trap closeout_not_armed EXIT\n'
  printf 'exit 130\n'
} > "$TMP/subprocess-d.sh"
bash "$TMP/subprocess-d.sh" 2>"$TMP/err-d.txt"; rc_d=$?
check_eq "(d) EXIT-trap subprocess preserves original exit status 130" "130" "$rc_d"
check_eq "(d) clean worktree removed via EXIT trap" "removed" "$([ -d "$TMP/wt-d" ] && echo kept || echo removed)"

printf 'RESULT: %s\n' "$([ "$fail" -eq 0 ] && echo PASS || echo FAIL)"
exit "$fail"
