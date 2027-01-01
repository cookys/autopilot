#!/usr/bin/env bash
# scripts/open-worktree.test.sh — Sandboxed tests for scripts/open-worktree.sh.
set -uo pipefail

BIN="${OPEN_WORKTREE_BIN:-$(cd "$(dirname "$0")" && pwd)/open-worktree.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

export HOME="$TMP/home"
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
export AUTOPILOT_WT_ROOT="$TMP/wt-root"
mkdir -p "$HOME" "$AUTOPILOT_WT_ROOT"

REPO="$TMP/repo"
mkdir -p "$REPO"
git -C "$REPO" init -q
git -C "$REPO" -c user.name=t -c user.email=t@t commit --allow-empty -qm init
START_SHA="$(git -C "$REPO" rev-parse HEAD)"

failures=0
report() { # report <name> <ok 0|1>
  if [ "$2" -eq 0 ]; then echo "ok - $1"; else echo "FAIL - $1"; failures=$((failures + 1)); fi
}

run_bin() { # run_bin args... -> OUT, ERR, RC
  local err_file="$TMP/last-err"
  OUT="$("$BIN" "$@" 2>"$err_file")"
  RC=$?
  ERR="$(cat "$err_file")"
}

# 1. Missing task-id -> exit 2, message mentions 26.
run_bin
if [ "$RC" -eq 2 ] && printf '%s' "$ERR" | grep -q '26 碼'; then report "missing task-id exits 2 mentioning 26 碼" 0; else report "missing task-id exits 2 mentioning 26 碼" 1; fi
run_bin bad badslug "$REPO" HEAD
if [ "$RC" -eq 2 ] && printf '%s' "$ERR" | grep -q '26 碼'; then report "bad task-id message says 26 碼" 0; else report "bad task-id message says 26 碼" 1; fi

# 2. Malformed task-ids -> exit 2, nothing created.
bad_ids=(
  "01MB8ZEW5W0N2PQ6699VC4N3C"   # 25 chars
  "01mb8zew5w0n2pq6699vc4n3ch"   # lowercase
  "01MB8ZEW5W0N2PQ6699VC4N3CI"   # contains I
  "01MB8ZEW5W0N2PQ6699VC4N3CL"   # contains L
)
bad_ok=0
for bad in "${bad_ids[@]}"; do
  run_bin "$bad" badslug "$REPO" HEAD
  [ "$RC" -eq 2 ] || bad_ok=1
  [ ! -e "$AUTOPILOT_WT_ROOT/$bad-badslug" ] || bad_ok=1
  git -C "$REPO" show-ref --verify --quiet "refs/heads/feat/badslug" && bad_ok=1
done
report "malformed task-ids exit 2 and create nothing" "$bad_ok"

# 3. Happy path -> exit 0, stdout is exactly the expected directory.
TASK="01MB8ZEW5W0N2PQ6699VC4N3CH"
EXPECTED="$AUTOPILOT_WT_ROOT/$TASK-alpha"
run_bin "$TASK" alpha "$REPO" HEAD
ok3=0
[ "$RC" -eq 0 ] || ok3=1
[ "$OUT" = "$EXPECTED" ] || ok3=1
[ -d "$EXPECTED" ] || ok3=1
[ "$(git -C "$REPO" rev-parse feat/alpha 2>/dev/null)" = "$START_SHA" ] || ok3=1
report "happy path prints directory and creates feat/<slug> at start" "$ok3"

# 4. Locked with the Fleet-Task reason.
if git -C "$REPO" worktree list --porcelain | grep -q "locked Fleet-Task: $TASK"; then
  report "worktree locked with Fleet-Task reason" 0
else
  report "worktree locked with Fleet-Task reason" 1
fi

# 5. Existing directory -> exit 3, existing content untouched, no branch.
TASK5="01MB8ZEW5W0N2PQ6699VC4N3C4"
DIR5="$AUTOPILOT_WT_ROOT/$TASK5-beta"
mkdir -p "$DIR5"
printf 'sentinel\n' > "$DIR5/keep.txt"
run_bin "$TASK5" beta "$REPO" HEAD
ok5=0
[ "$RC" -eq 3 ] || ok5=1
[ "$(cat "$DIR5/keep.txt" 2>/dev/null)" = "sentinel" ] || ok5=1
git -C "$REPO" show-ref --verify --quiet "refs/heads/feat/beta" && ok5=1
report "existing directory exits 3 and is left untouched" "$ok5"

# 6. Existing branch -> exit 3, no directory, branch unmoved.
TASK6="01MB8ZEW5W0N2PQ6699VC4N3C6"
DIR6="$AUTOPILOT_WT_ROOT/$TASK6-gamma"
git -C "$REPO" -c user.name=t -c user.email=t@t branch feat/gamma "$START_SHA"
run_bin "$TASK6" gamma "$REPO" HEAD
ok6=0
[ "$RC" -eq 3 ] || ok6=1
[ ! -e "$DIR6" ] || ok6=1
[ "$(git -C "$REPO" rev-parse feat/gamma 2>/dev/null)" = "$START_SHA" ] || ok6=1
report "existing branch exits 3 without creating a directory" "$ok6"

# 7. Unknown start-point -> exit 2.
run_bin "01MB8ZEW5W0N2PQ6699VC4N3C7" delta "$REPO" "no-such-ref-xyz"
if [ "$RC" -eq 2 ]; then report "unknown start-point exits 2" 0; else report "unknown start-point exits 2" 1; fi

# 8. Explicit empty branch -> exit 2, nothing created.
run_bin "01MB8ZEW5W0N2PQ6699VC4N3C8" epsilon "$REPO" HEAD ""
ok8=0
[ "$RC" -eq 2 ] || ok8=1
[ ! -e "$AUTOPILOT_WT_ROOT/01MB8ZEW5W0N2PQ6699VC4N3C8-epsilon" ] || ok8=1
git -C "$REPO" show-ref --verify --quiet "refs/heads/feat/epsilon" && ok8=1
report "explicit empty branch exits 2 and creates nothing" "$ok8"

if [ "$failures" -ne 0 ]; then
  echo "$failures test(s) failed" >&2
  exit 1
fi
echo "all tests passed"
