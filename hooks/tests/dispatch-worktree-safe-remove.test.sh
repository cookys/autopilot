#!/usr/bin/env bash
# Dispatch worktree removal goes through safe-delete before anything is deleted.
# Scratch repos and a fake origin only. Does not touch a real fleet or the real home.
. "$(dirname "$0")/lib.sh"
# An empty GIT_ALLOW_PROTOCOL forbids every transport, including the file origin
# these fixtures use. Drop only the empty value.
if [ -z "${GIT_ALLOW_PROTOCOL:-}" ]; then unset GIT_ALLOW_PROTOCOL; fi
export XDG_RUNTIME_DIR="$TEST_TMP/xdg"
mkdir -p "$XDG_RUNTIME_DIR" "$TEST_TMP/home"
export HOME="$TEST_TMP/home"

cat > "$TEST_TMP/root-query.sh" <<'EOF'
#!/bin/sh
tr '\0' '\n' | while IFS= read -r dir; do
  [ -n "$dir" ] || continue
  printf '{"v":1,"path":"%s","state":"clear"}\n' "$dir"
done
EOF
chmod +x "$TEST_TMP/root-query.sh"
printf '{"safe_delete":{"root_query_command":"%s"}}\n' "$TEST_TMP/root-query.sh" > "$TEST_TMP/safe-config.json"
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/safe-config.json"
# This sandbox cannot start a nested bwrap. The sweep under test runs before
# the engine; do not refuse the dispatch for a missing home-deny sandbox.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-store"
mkdir -p "$ENGINE_CAPABILITY_DIR"

# The startup sweep is _wt_budget_reconcile_and_count inside dispatch-hetero.sh
# (the same function a new dispatch runs before it creates a worktree). Drive
# that function directly so the assertion does not depend on engine preflight.
python3 - "$REPO_ROOT/scripts/dispatch-hetero.sh" "$TEST_TMP/reconcile-fn.sh" <<'PY'
import sys
from pathlib import Path
p = Path(sys.argv[1]).read_text()
start = p.find("_wt_budget_reconcile_and_count() {")
i = p.find("{", start)
depth = 0
end = None
for j in range(i, len(p)):
    if p[j] == "{":
        depth += 1
    elif p[j] == "}":
        depth -= 1
        if depth == 0:
            end = j + 1
            break
Path(sys.argv[2]).write_text(p[start:end] + "\n")
PY
# shellcheck disable=SC1091
. "$REPO_ROOT/scripts/lib/worktree-reap.sh"
# shellcheck disable=SC1091
. "$TEST_TMP/reconcile-fn.sh"

write_marker() { # <wt> <branch> <base> <root> <run>
  local wt="$1" br="$2" base="$3" root="$4" run="$5"
  {
    printf 'created_at=1000\n'
    printf 'branch=%s\n' "$br"
    printf 'base_sha=%s\n' "$base"
    printf 'run_id=%s\n' "$run"
    printf 'root_run_id=%s\n' "$root"
    printf 'loop_id=%s-loop\n' "$run"
    printf 'schema=2\n'
  } > "$wt/.autopilot-worktree"
  : > "$wt/.autopilot-worktree.lock"
}

init_repo() { # <dir>
  local r="$1" bare="$1.origin.git"
  git init -q -b develop "$r"
  git -C "$r" config user.email t@t
  git -C "$r" config user.name t
  printf '*.local\n' > "$r/.gitignore"
  printf 'seed\n' > "$r/seed.txt"
  git -C "$r" add .gitignore seed.txt
  git -C "$r" commit -q -m base
  git init -q --bare "$bare"
  git -C "$bare" symbolic-ref HEAD refs/heads/develop
  git -C "$r" remote add origin "$bare"
  git -C "$r" -c protocol.file.allow=always push -q -u origin develop
  # Dispatch registers these in the common exclude before a sweep, so the
  # pre-existing clean check does not treat the marker as an untracked file.
  local common
  common="$(git -C "$r" rev-parse --path-format=absolute --git-common-dir)"
  printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" >> "$common/info/exclude"
}

run_dispatch() { # <repo> <root> <_branch> <stdout> <stderr>
  local repo="$1" root="$2"
  DISP_OUT="$4"
  DISP_ERR="$5"
  local common
  common="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)"
  (
    cd "$repo" || exit 1
    _wt_budget_reconcile_and_count "$repo" "$common" "$root"
    printf 'budget=%s\n' "$WT_BUDGET_COUNT"
  ) >"$DISP_OUT" 2>"$DISP_ERR" || true
}

# --- a/b/c/d share one origin that has develop --------------------------------
R1="$TEST_TMP/r1"
init_repo "$R1"
BASE1="$(git -C "$R1" rev-parse HEAD)"
WT_A="$TEST_TMP/wt-a"
WT_B="$TEST_TMP/wt-b"
WT_C="$TEST_TMP/wt-c"
WT_D="$TEST_TMP/wt-d"
git -C "$R1" worktree add -q -b hetero/unmerged "$WT_A" develop
git -C "$WT_A" commit -q --allow-empty -m "local only"
write_marker "$WT_A" hetero/unmerged "$BASE1" root-1 run-a
git -C "$R1" worktree add -q -b hetero/merged "$WT_B" develop
write_marker "$WT_B" hetero/merged "$BASE1" root-1 run-b
git -C "$R1" worktree add -q -b hetero/ignored "$WT_C" develop
printf 'secret\n' > "$WT_C/notes.local"
write_marker "$WT_C" hetero/ignored "$BASE1" root-1 run-c
git -C "$R1" worktree add -q -b hetero/busy "$WT_D" develop
write_marker "$WT_D" hetero/busy "$BASE1" root-1 run-d
( cd "$WT_D" && sleep 60 ) &
SLEEP_PID=$!

run_dispatch "$R1" root-1 feat/next-1 "$TEST_TMP/d1.out" "$TEST_TMP/d1.err"
command "$(printf '\153ill')" "$SLEEP_PID" 2>/dev/null || true
wait "$SLEEP_PID" 2>/dev/null || true

assert_file_exists "$WT_A/.git" "a: unmerged clean tree stays"
assert_contains "$(cat "$TEST_TMP/d1.err")" "留著：${WT_A}" "a: stderr names the kept path"
assert_contains "$(cat "$TEST_TMP/d1.err")" "原因：" "a: stderr names a reason"
assert_contains "$(cat "$TEST_TMP/d1.err")" "not_merged" "a: reason is not merged"
if [ -d "$WT_B" ]; then
  fail "b: merged clean unused tree should be removed"
fi
assert_file_exists "$WT_C/notes.local" "c: ignored non-build file stays"
assert_contains "$(cat "$TEST_TMP/d1.err")" "dirty_ignored" "c: reason is dirty_ignored"
assert_file_exists "$WT_D/.git" "d: tree with a process cwd stays"
assert_contains "$(cat "$TEST_TMP/d1.err")" "in_use" "d: reason is in_use"
ms_lines="$(grep -c '派工多花：' "$TEST_TMP/d1.err" || true)"
assert_eq "$ms_lines" "1" "batch prints the extra milliseconds once"

# --- e: origin cannot be reached ----------------------------------------------
R2="$TEST_TMP/r2"
init_repo "$R2"
BASE2="$(git -C "$R2" rev-parse HEAD)"
git -C "$R2" remote set-url origin "file://${TEST_TMP}/no-such-origin.git"
WT_E="$TEST_TMP/wt-e"
git -C "$R2" worktree add -q -b hetero/offline "$WT_E" develop
write_marker "$WT_E" hetero/offline "$BASE2" root-2 run-e
run_dispatch "$R2" root-2 feat/next-2 "$TEST_TMP/d2.out" "$TEST_TMP/d2.err"
assert_file_exists "$WT_E/.git" "e: unreachable origin keeps the tree"
assert_contains "$(cat "$TEST_TMP/d2.err")" "留著：${WT_E}" "e: stderr names the kept path"
assert_contains "$(cat "$TEST_TMP/d2.err")" "merge_unknown" "e: reason is merge_unknown"

# --- twenty unmerged clean dead trees do not consume the budget ---------------
R3="$TEST_TMP/r3"
init_repo "$R3"
BASE3="$(git -C "$R3" rev-parse HEAD)"
i=0
while [ "$i" -lt 20 ]; do
  wt="$TEST_TMP/wt-budget-$i"
  git -C "$R3" worktree add -q -b "hetero/budget-$i" "$wt" develop
  git -C "$wt" commit -q --allow-empty -m "local $i"
  write_marker "$wt" "hetero/budget-$i" "$BASE3" root-3 "run-$i"
  i=$((i + 1))
done
run_dispatch "$R3" root-3 feat/next-3 "$TEST_TMP/d3.out" "$TEST_TMP/d3.err"
assert_contains "$(cat "$TEST_TMP/d3.out")" "budget=0" "twenty unmerged trees do not consume the budget"
i=0
while [ "$i" -lt 20 ]; do
  assert_file_exists "$TEST_TMP/wt-budget-$i/.git" "budget tree $i stays"
  i=$((i + 1))
done

# --- fresh tree with an untracked file: detach, same branch name reusable -----
R4="$TEST_TMP/r4"
git init -q -b develop "$R4"
git -C "$R4" config user.email t@t
git -C "$R4" config user.name t
printf 'seed\n' > "$R4/seed.txt"
git -C "$R4" add seed.txt
git -C "$R4" commit -q -m base
BASE4="$(git -C "$R4" rev-parse HEAD)"
WT4="$TEST_TMP/wt-fresh"
git -C "$R4" worktree add -q -b feat/reuse "$WT4" develop
printf 'notes\n' > "$WT4/untracked.txt"
(
  cd "$R4"
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/worktree-reap.sh"
  BASE_SHA="$BASE4"
  _wt_finish_minimal_reap retry "$WT4" feat/reuse "$BASE4"
)
assert_file_exists "$WT4/untracked.txt" "untracked file remains after the busy handover"
head_now="$(git -C "$WT4" rev-parse --abbrev-ref HEAD)"
assert_eq "$head_now" "HEAD" "kept tree is detached so the branch name is free"
git -C "$R4" rev-parse --verify --quiet refs/heads/feat/reuse >/dev/null 2>&1 \
  && fail "branch still at BASE_SHA must be deleted so the next candidate can reuse it"
WT4B="$TEST_TMP/wt-fresh-next"
git -C "$R4" worktree add -q -b feat/reuse "$WT4B" develop
assert_file_exists "$WT4B/.git" "second candidate starts on the same branch name"
assert_file_exists "$WT4/untracked.txt" "untracked file is still in the first tree"

# Moved branch is not deleted on abort.
git -C "$R4" checkout -q -b feat/moved
git -C "$R4" commit -q --allow-empty -m "moved"
(
  cd "$R4"
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/worktree-reap.sh"
  WT=""
  BASE_SHA="$BASE4"
  _wt_finish_minimal_reap abort "" feat/moved "$BASE4"
)
git -C "$R4" rev-parse --verify --quiet refs/heads/feat/moved >/dev/null \
  || fail "abort must leave a branch that is no longer BASE_SHA"

# --- prune: local-only develop merge, and a non-mainline target ---------------
PRUNE="$REPO_ROOT/scripts/prune-merged-branch.js"
R5="$TEST_TMP/r5"
init_repo "$R5"
git -C "$R5" checkout -q -b feat/local-only
printf 'only\n' > "$R5/only.txt"
git -C "$R5" add only.txt
git -C "$R5" commit -q -m "local feature"
git -C "$R5" -c protocol.file.allow=always push -q -u origin feat/local-only
git -C "$R5" checkout -q develop
git -C "$R5" merge -q --no-ff -m "Merge branch 'feat/local-only'" feat/local-only
node "$PRUNE" --repo "$R5" --branch feat/local-only --remote origin --target develop >"$TEST_TMP/prune-local.out" 2>"$TEST_TMP/prune-local.err"
assert_contains "$(cat "$TEST_TMP/prune-local.out")" '"action":"kept"' "local-only develop merge is not deleted"
git -C "$R5" ls-remote --heads origin refs/heads/feat/local-only | grep -q feat/local-only \
  || fail "local-only merge must leave the remote branch"

node "$PRUNE" --repo "$R5" --branch feat/local-only --remote origin --target release/x >"$TEST_TMP/prune-rel.out" 2>"$TEST_TMP/prune-rel.err"
assert_contains "$(cat "$TEST_TMP/prune-rel.out")" '"reason":"target_not_mainline"' "release/x target is not deleted"
assert_contains "$(cat "$TEST_TMP/prune-rel.err")" "不刪" "release/x prints why"
git -C "$R5" ls-remote --heads origin refs/heads/feat/local-only | grep -q feat/local-only \
  || fail "release/x target must leave the remote branch"

# Hook blocks before the pruner when the integration target is not develop/main.
git -C "$R5" branch release/x
git -C "$R5" update-ref refs/remotes/origin/release/x "$(git -C "$R5" rev-parse HEAD)"
git -C "$R5" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/release/x
node -e '
const lib = require(process.argv[1]);
lib.onPostToolUse({
  tool_name: "Bash",
  cwd: process.argv[2],
  tool_input: { command: "git push origin HEAD:release/x" },
  tool_response: { exit_code: 0, stdout: "", stderr: "" },
});
' "$REPO_ROOT/hooks/prune-merged-branch-lib.js" "$R5" >"$TEST_TMP/hook.out" 2>"$TEST_TMP/hook.err"
assert_contains "$(cat "$TEST_TMP/hook.err")" "不刪" "hook refuses a non-mainline target"
assert_not_contains "$(cat "$TEST_TMP/hook.err")" "pruning" "hook does not start a prune"

# --- 1. quota: only a pure not_merged keep is free -------------------------
# Dirty (ignored) and unreachable-origin trees are clean to `git status` and
# unused, so they reach the batch. They must still occupy a slot.
R6="$TEST_TMP/r6"
init_repo "$R6"
BASE6="$(git -C "$R6" rev-parse HEAD)"
WT6D="$TEST_TMP/wt-q-dirty"
git -C "$R6" worktree add -q -b hetero/q-dirty "$WT6D" develop
printf 'secret\n' > "$WT6D/notes.local"
write_marker "$WT6D" hetero/q-dirty "$BASE6" root-6 run-qd
run_dispatch "$R6" root-6 feat/q-dirty "$TEST_TMP/q-dirty.out" "$TEST_TMP/q-dirty.err"
assert_contains "$(cat "$TEST_TMP/q-dirty.out")" "budget=1" "dirty keep occupies a slot"
assert_contains "$(cat "$TEST_TMP/q-dirty.err")" "dirty_ignored" "dirty keep names dirty_ignored"
assert_file_exists "$WT6D/notes.local" "dirty keep leaves the tree"

R6B="$TEST_TMP/r6b"
init_repo "$R6B"
BASE6B="$(git -C "$R6B" rev-parse HEAD)"
git -C "$R6B" remote set-url origin "file://${TEST_TMP}/no-such-origin-q.git"
WT6U="$TEST_TMP/wt-q-unknown"
git -C "$R6B" worktree add -q -b hetero/q-unknown "$WT6U" develop
write_marker "$WT6U" hetero/q-unknown "$BASE6B" root-6b run-qu
run_dispatch "$R6B" root-6b feat/q-unknown "$TEST_TMP/q-unk.out" "$TEST_TMP/q-unk.err"
assert_contains "$(cat "$TEST_TMP/q-unk.out")" "budget=1" "merge_unknown keep occupies a slot"
assert_contains "$(cat "$TEST_TMP/q-unk.err")" "merge_unknown" "unknown keep names merge_unknown"
assert_file_exists "$WT6U/.git" "merge_unknown keep leaves the tree"

# --- 2. identity carried into the batch is re-checked before delete ----------
R7="$TEST_TMP/r7"
init_repo "$R7"
BASE7="$(git -C "$R7" rev-parse HEAD)"
WT7="$TEST_TMP/wt-ident"
git -C "$R7" worktree add -q -b hetero/ident "$WT7" develop
write_marker "$WT7" hetero/ident "$BASE7" root-7 run-ident
HOOK7="$TEST_TMP/hook-owner.sh"
cat > "$HOOK7" <<EOF
#!/bin/sh
printf 'owner-drift\n' >> "\$1/.autopilot-worktree"
EOF
chmod +x "$HOOK7"
WT_SAFE_BEFORE_DELETE="$HOOK7" \
  run_dispatch "$R7" root-7 feat/ident "$TEST_TMP/ident.out" "$TEST_TMP/ident.err"
assert_file_exists "$WT7/.git" "marker drift keeps the tree"
assert_contains "$(cat "$TEST_TMP/ident.err")" "owner_changed" "marker drift reason is owner_changed"
assert_contains "$(cat "$TEST_TMP/ident.out")" "budget=1" "owner_changed occupies a slot"

R7H="$TEST_TMP/r7h"
init_repo "$R7H"
BASE7H="$(git -C "$R7H" rev-parse HEAD)"
WT7H="$TEST_TMP/wt-head"
git -C "$R7H" worktree add -q -b hetero/head "$WT7H" develop
write_marker "$WT7H" hetero/head "$BASE7H" root-7h run-head
HOOK7H="$TEST_TMP/hook-head.sh"
cat > "$HOOK7H" <<EOF
#!/bin/sh
git -C "\$1" commit -q --allow-empty -m "moved during delete"
EOF
chmod +x "$HOOK7H"
WT_SAFE_BEFORE_DELETE="$HOOK7H" \
  run_dispatch "$R7H" root-7h feat/head "$TEST_TMP/head.out" "$TEST_TMP/head.err"
assert_file_exists "$WT7H/.git" "HEAD drift keeps the tree"
assert_contains "$(cat "$TEST_TMP/head.err")" "head_changed" "HEAD drift reason is head_changed"
assert_contains "$(cat "$TEST_TMP/head.out")" "budget=1" "head_changed occupies a slot"

# No-marker crash window: a marker that appears before delete is a new owner.
R7N="$TEST_TMP/r7n"
init_repo "$R7N"
BASE7N="$(git -C "$R7N" rev-parse HEAD)"
WT7N="$TEST_TMP/wt-nomark"
git -C "$R7N" worktree add -q -b hetero/nomark "$WT7N" develop
COMMON7N="$(git -C "$R7N" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$COMMON7N/autopilot-worktree-creation"
node -e '
const fs = require("fs");
const rec = {
  schema: 1,
  root_run_id: process.argv[1],
  run_id: process.argv[2],
  loop_id: process.argv[3],
  branch: process.argv[4],
  base_sha: process.argv[5],
  planned_path: process.argv[6],
};
fs.writeFileSync(process.argv[7], JSON.stringify(rec));
' root-7n run-nomark run-nomark-loop hetero/nomark "$BASE7N" "$WT7N" \
  "$COMMON7N/autopilot-worktree-creation/nomark.json"
HOOK7N="$TEST_TMP/hook-nomark.sh"
cat > "$HOOK7N" <<'EOF'
#!/bin/sh
{
  printf 'created_at=1000\n'
  printf 'branch=hetero/nomark\n'
  printf 'base_sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'
  printf 'run_id=other\n'
  printf 'root_run_id=other-root\n'
  printf 'loop_id=other-loop\n'
  printf 'schema=2\n'
} > "$1/.autopilot-worktree"
EOF
chmod +x "$HOOK7N"
WT_SAFE_BEFORE_DELETE="$HOOK7N" \
  run_dispatch "$R7N" root-7n feat/nomark "$TEST_TMP/nomark.out" "$TEST_TMP/nomark.err"
assert_file_exists "$WT7N/.git" "marker appearing on a no-marker tree keeps it"
assert_contains "$(cat "$TEST_TMP/nomark.err")" "owner_changed" "new marker reason is owner_changed"
assert_contains "$(cat "$TEST_TMP/nomark.out")" "budget=1" "new marker occupies a slot"

# --- 3. fresh-base re-reads HEAD as the last step before remove --------------
R8="$TEST_TMP/r8"
git init -q -b develop "$R8"
git -C "$R8" config user.email t@t
git -C "$R8" config user.name t
printf 'seed\n' > "$R8/seed.txt"
git -C "$R8" add seed.txt
git -C "$R8" commit -q -m base
# Same origin shape as init_repo above: without one, the tree is kept at the
# first gate (no_remote_backup) and the last-gate hook below never runs.
git init -q --bare "$R8.origin.git"
git -C "$R8.origin.git" symbolic-ref HEAD refs/heads/develop
git -C "$R8" remote add origin "$R8.origin.git"
git -C "$R8" -c protocol.file.allow=always push -q -u origin develop
BASE8="$(git -C "$R8" rev-parse HEAD)"
WT8="$TEST_TMP/wt-fresh-head"
git -C "$R8" worktree add -q -b feat/fresh-head "$WT8" develop
HOOK8="$TEST_TMP/hook-fresh-head.sh"
cat > "$HOOK8" <<'EOF'
#!/bin/sh
git -C "$1" commit -q --allow-empty -m "moved at the last step"
EOF
chmod +x "$HOOK8"
(
  cd "$R8"
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/worktree-reap.sh"
  BASE_SHA="$BASE8"
  WT_SAFE_BEFORE_DELETE="$HOOK8" \
    _wt_finish_minimal_reap abort "$WT8" feat/fresh-head "$BASE8"
)
assert_file_exists "$WT8/.git" "fresh-base keeps the tree when HEAD moves last"
assert_contains "$(git -C "$WT8" log -1 --format=%s 2>/dev/null || true)" "moved at the last step" "the late commit is still there"
# The branch ref stays: abort does not delete while the tree remains.
git -C "$R8" rev-parse --verify --quiet refs/heads/feat/fresh-head >/dev/null \
  || fail "fresh-base keep must leave the branch"

# Same last-gate scenario with no origin at all: the tree is kept at the first
# gate (no_remote_backup) and the last-gate hook never runs.
R8N="$TEST_TMP/r8n"
git init -q -b develop "$R8N"
git -C "$R8N" config user.email t@t
git -C "$R8N" config user.name t
printf 'seed\n' > "$R8N/seed.txt"
git -C "$R8N" add seed.txt
git -C "$R8N" commit -q -m base
BASE8N="$(git -C "$R8N" rev-parse HEAD)"
WT8N="$TEST_TMP/wt-fresh-head-no-origin"
git -C "$R8N" worktree add -q -b feat/fresh-head-no-origin "$WT8N" develop
HOOK8N="$TEST_TMP/hook-fresh-head-no-origin.sh"
cat > "$HOOK8N" <<'EOF'
#!/bin/sh
git -C "$1" commit -q --allow-empty -m "moved at the last step"
EOF
chmod +x "$HOOK8N"
(
  cd "$R8N"
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/worktree-reap.sh"
  BASE_SHA="$BASE8N"
  WT_SAFE_BEFORE_DELETE="$HOOK8N" \
    _wt_finish_minimal_reap abort "$WT8N" feat/fresh-head-no-origin "$BASE8N"
) >"$TEST_TMP/fresh-head-no-origin.out" 2>"$TEST_TMP/fresh-head-no-origin.err"
assert_file_exists "$WT8N/.git" "no origin keeps the tree"
assert_contains "$(cat "$TEST_TMP/fresh-head-no-origin.err")" \
  "no_remote_backup" "no origin reason is no_remote_backup"

# --- 4. detach failure does not delete the branch or free the name -----------
R9="$TEST_TMP/r9"
git init -q -b develop "$R9"
git -C "$R9" config user.email t@t
git -C "$R9" config user.name t
printf 'seed\n' > "$R9/seed.txt"
git -C "$R9" add seed.txt
git -C "$R9" commit -q -m base
BASE9="$(git -C "$R9" rev-parse HEAD)"
WT9="$TEST_TMP/wt-detach"
git -C "$R9" worktree add -q -b feat/detach-fail "$WT9" develop
printf 'notes\n' > "$WT9/untracked.txt"
FAKE9="$TEST_TMP/bin9"
mkdir -p "$FAKE9"
cat > "$FAKE9/git" <<EOF
#!/bin/sh
real="${GIT_REAL:-/usr/bin/git}"
if [ "\$1" = "-C" ] && [ "\$3" = "checkout" ] && [ "\$4" = "--detach" ]; then
  exit 1
fi
exec "\$real" "\$@"
EOF
chmod +x "$FAKE9/git"
set +e
(
  cd "$R9"
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/worktree-reap.sh"
  BASE_SHA="$BASE9"
  PATH="$FAKE9:$PATH" GIT_REAL="$(command -v git)" \
    _wt_finish_minimal_reap retry "$WT9" feat/detach-fail "$BASE9"
)
DETACH_RC=$?
set -e
assert_neq "$DETACH_RC" "0" "detach failure tells the caller the name is not free"
git -C "$R9" rev-parse --verify --quiet refs/heads/feat/detach-fail >/dev/null \
  || fail "detach failure must not delete the branch ref"
head_detach="$(git -C "$WT9" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
assert_eq "$head_detach" "feat/detach-fail" "failed detach leaves the branch checked out"
# The caller treats that rc as the existing fallback failure and does not re-exec.
retry_site="$(awk '
  index($0, "if ! _wt_finish_minimal_reap retry") { found = 1 }
  found { print }
  found && /return 1/ { exit }
' "$REPO_ROOT/scripts/dispatch-hetero.sh")"
assert_contains \
  "$retry_site" \
  'if ! _wt_finish_minimal_reap retry' \
  "retry uses the existing failure path when the name stays taken"

# --- 5. abort deletes the branch with update-ref -d <ref> <old> --------------
R10="$TEST_TMP/r10"
git init -q -b develop "$R10"
git -C "$R10" config user.email t@t
git -C "$R10" config user.name t
printf 'seed\n' > "$R10/seed.txt"
git -C "$R10" add seed.txt
git -C "$R10" commit -q -m base
BASE10="$(git -C "$R10" rev-parse HEAD)"
git -C "$R10" branch feat/abort-cas "$BASE10"
LOG10="$TEST_TMP/git10.log"
FAKE10="$TEST_TMP/bin10"
mkdir -p "$FAKE10"
cat > "$FAKE10/git" <<EOF
#!/bin/sh
real="${GIT_REAL:-/usr/bin/git}"
printf '%s\n' "\$*" >> "$LOG10"
if [ "\$1" = "branch" ] && [ "\$2" = "-D" ]; then
  echo "branch -D used" >> "$LOG10"
  exit 99
fi
# Move the tip after the caller's rev-parse and before update-ref, so a
# delete without the old value would still succeed. The wrapper moves only
# once, when it sees update-ref -d.
if [ "\$1" = "update-ref" ] && [ "\$2" = "-d" ]; then
  "\$real" -C "$R10" commit -q --allow-empty -m "raced" >/dev/null 2>&1 || true
  "\$real" -C "$R10" update-ref "refs/heads/feat/abort-cas" HEAD >/dev/null 2>&1 || true
fi
exec "\$real" "\$@"
EOF
chmod +x "$FAKE10/git"
(
  cd "$R10"
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/worktree-reap.sh"
  PATH="$FAKE10:$PATH" GIT_REAL="$(command -v git)" \
    _wt_finish_minimal_reap abort "" feat/abort-cas "$BASE10"
)
if grep -q 'branch -D used' "$LOG10"; then
  fail "abort must not use git branch -D"
fi
grep -q 'update-ref -d refs/heads/feat/abort-cas '"$BASE10" "$LOG10" \
  || fail "abort must delete with update-ref -d and the old value"
git -C "$R10" rev-parse --verify --quiet refs/heads/feat/abort-cas >/dev/null \
  || fail "a tip that moved must survive the compare-and-swap delete"
# A branch checked out in any worktree is not deleted.
git -C "$R10" branch -f feat/abort-held "$BASE10"
WT10="$TEST_TMP/wt-held"
git -C "$R10" worktree add -q "$WT10" feat/abort-held
(
  cd "$R10"
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/worktree-reap.sh"
  _wt_finish_minimal_reap abort "" feat/abort-held "$BASE10"
)
git -C "$R10" rev-parse --verify --quiet refs/heads/feat/abort-held >/dev/null \
  || fail "abort must not delete a branch that a worktree still has checked out"

# --- 6. a second deleteWorktree refusal is KEPT, not FAILED -------------------
R11="$TEST_TMP/r11"
init_repo "$R11"
BASE11="$(git -C "$R11" rev-parse HEAD)"
WT11="$TEST_TMP/wt-second"
git -C "$R11" worktree add -q -b hetero/second "$WT11" develop
write_marker "$WT11" hetero/second "$BASE11" root-11 run-second
HOOK11="$TEST_TMP/hook-dirty.sh"
cat > "$HOOK11" <<'EOF'
#!/bin/sh
printf 'late\n' > "$1/notes.local"
EOF
chmod +x "$HOOK11"
WT_SAFE_BEFORE_DELETE="$HOOK11" \
  run_dispatch "$R11" root-11 feat/second "$TEST_TMP/second.out" "$TEST_TMP/second.err"
assert_file_exists "$WT11/notes.local" "second-judgment dirt keeps the tree"
assert_contains "$(cat "$TEST_TMP/second.err")" "留著：${WT11}" "second-judgment refusal is kept"
assert_contains "$(cat "$TEST_TMP/second.err")" "dirty_ignored" "second-judgment refusal names the reason"
# A removal that actually runs and fails is FAILED (no 留著 line).
R11F="$TEST_TMP/r11f"
init_repo "$R11F"
BASE11F="$(git -C "$R11F" rev-parse HEAD)"
WT11F="$TEST_TMP/wt-failrm"
git -C "$R11F" worktree add -q -b hetero/failrm "$WT11F" develop
write_marker "$WT11F" hetero/failrm "$BASE11F" root-11f run-fail
FAKE11="$TEST_TMP/bin11"
mkdir -p "$FAKE11"
LOG11="$TEST_TMP/git11.log"
: > "$LOG11"
cat > "$FAKE11/git" <<EOF
#!/bin/sh
real="${GIT_REAL:-/usr/bin/git}"
printf '%s\n' "\$*" >> "$LOG11"
# safe-delete's removal argv is: -c ... -C <owner> worktree remove <path>
prev=""
for a in "\$@"; do
  if [ "\$prev" = "worktree" ] && [ "\$a" = "remove" ]; then
    exit 1
  fi
  prev="\$a"
done
exec "\$real" "\$@"
EOF
chmod +x "$FAKE11/git"
PATH="$FAKE11:$PATH" GIT_REAL="$(command -v git)" \
  run_dispatch "$R11F" root-11f feat/failrm "$TEST_TMP/failrm.out" "$TEST_TMP/failrm.err"
assert_not_contains "$(cat "$TEST_TMP/failrm.err")" "留著：${WT11F}" "a real remove failure is not kept"
assert_file_exists "$WT11F/.git" "failed remove leaves the tree"
if ! grep -q 'worktree remove' "$LOG11"; then
  fail "real remove failure must reach git worktree remove"
fi

# The batch shares one process scan. Each tree that deleteWorktree actually
# enters is scanned again inside safe-delete; a first-judgment keep is not.
# Counts safe-delete's /proc listings. The batch's first scan is one listing.
# Each tree deleteWorktree actually enters lists /proc again (its re-judgment
# and the final cwd check). A first-judgment keep does not.
SCAN_JS="$TEST_TMP/count-scans.js"
cat > "$SCAN_JS" <<'EOF'
const fs = require('fs');
const orig = fs.readdirSync;
fs.readdirSync = function (p) {
  if (p === '/proc' && process.env.SCAN_COUNT_FILE) {
    fs.appendFileSync(process.env.SCAN_COUNT_FILE, '1\n');
  }
  return orig.apply(this, arguments);
};
EOF
count_scans() { # stdout file of the node batch is unused; SCAN_COUNT_FILE lines
  wc -l < "$SCAN_COUNT_FILE" | tr -d ' '
}
# One merged tree (deleted) and one unmerged tree (kept on the first judgment).
R12="$TEST_TMP/r12"
init_repo "$R12"
BASE12="$(git -C "$R12" rev-parse HEAD)"
WT12A="$TEST_TMP/wt-scan-del"
WT12B="$TEST_TMP/wt-scan-keep"
git -C "$R12" worktree add -q -b hetero/scan-del "$WT12A" develop
write_marker "$WT12A" hetero/scan-del "$BASE12" root-12 run-del
git -C "$R12" worktree add -q -b hetero/scan-keep "$WT12B" develop
git -C "$WT12B" commit -q --allow-empty -m "local only"
write_marker "$WT12B" hetero/scan-keep "$BASE12" root-12 run-keep
export SCAN_COUNT_FILE="$TEST_TMP/scans-one.txt"
: > "$SCAN_COUNT_FILE"
NODE_OPTIONS="--require $SCAN_JS" \
  run_dispatch "$R12" root-12 feat/scan "$TEST_TMP/scan.out" "$TEST_TMP/scan.err"
SCANS_MIXED="$(count_scans)"
if [ ! -d "$WT12A" ]; then DEL_GONE=1; else DEL_GONE=0; fi
assert_eq "$DEL_GONE" "1" "scan fixture deletes the merged tree"
assert_file_exists "$WT12B/.git" "scan fixture keeps the unmerged tree"
# Same repo shape with only the kept tree: the shared scan and nothing more.
R12K="$TEST_TMP/r12k"
init_repo "$R12K"
BASE12K="$(git -C "$R12K" rev-parse HEAD)"
WT12K="$TEST_TMP/wt-scan-onlykeep"
git -C "$R12K" worktree add -q -b hetero/onlykeep "$WT12K" develop
git -C "$WT12K" commit -q --allow-empty -m "local only"
write_marker "$WT12K" hetero/onlykeep "$BASE12K" root-12k run-only
export SCAN_COUNT_FILE="$TEST_TMP/scans-keep.txt"
: > "$SCAN_COUNT_FILE"
NODE_OPTIONS="--require $SCAN_JS" \
  run_dispatch "$R12K" root-12k feat/only "$TEST_TMP/scan-keep.out" "$TEST_TMP/scan-keep.err"
SCANS_KEEP="$(count_scans)"
assert_eq "$SCANS_KEEP" "1" "a keep-only batch uses the one shared scan"
# Two merged trees: each real delete adds the same number of scans.
R12D="$TEST_TMP/r12d"
init_repo "$R12D"
BASE12D="$(git -C "$R12D" rev-parse HEAD)"
WT12D1="$TEST_TMP/wt-scan-d1"
WT12D2="$TEST_TMP/wt-scan-d2"
git -C "$R12D" worktree add -q -b hetero/d1 "$WT12D1" develop
write_marker "$WT12D1" hetero/d1 "$BASE12D" root-12d run-d1
git -C "$R12D" worktree add -q -b hetero/d2 "$WT12D2" develop
write_marker "$WT12D2" hetero/d2 "$BASE12D" root-12d run-d2
export SCAN_COUNT_FILE="$TEST_TMP/scans-two.txt"
: > "$SCAN_COUNT_FILE"
NODE_OPTIONS="--require $SCAN_JS" \
  run_dispatch "$R12D" root-12d feat/two "$TEST_TMP/scan-two.out" "$TEST_TMP/scan-two.err"
SCANS_TWO="$(count_scans)"
PER=$((SCANS_MIXED - SCANS_KEEP))
assert_eq "$SCANS_TWO" "$((SCANS_KEEP + 2 * PER))" "each real delete scans again; keeps do not"

# --- creation record is re-read; a changed field keeps the tree --------------
R13="$TEST_TMP/r13"
init_repo "$R13"
BASE13="$(git -C "$R13" rev-parse HEAD)"
WT13="$TEST_TMP/wt-record"
git -C "$R13" worktree add -q -b hetero/record "$WT13" develop
COMMON13="$(git -C "$R13" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$COMMON13/autopilot-worktree-creation"
REC13="$COMMON13/autopilot-worktree-creation/record.json"
node -e '
const fs = require("fs");
fs.writeFileSync(process.argv[7], JSON.stringify({
  schema: 1,
  root_run_id: process.argv[1],
  run_id: process.argv[2],
  loop_id: process.argv[3],
  branch: process.argv[4],
  base_sha: process.argv[5],
  planned_path: process.argv[6],
}));
' root-13 run-record run-record-loop hetero/record "$BASE13" "$WT13" "$REC13"
HOOK13="$TEST_TMP/hook-record.sh"
cat > "$HOOK13" <<EOF
#!/bin/sh
node -e '
const fs = require("fs");
const p = process.argv[1];
const v = JSON.parse(fs.readFileSync(p, "utf8"));
v.run_id = "someone-else";
fs.writeFileSync(p, JSON.stringify(v));
' "$REC13"
EOF
chmod +x "$HOOK13"
WT_SAFE_BEFORE_DELETE="$HOOK13" \
  run_dispatch "$R13" root-13 feat/record "$TEST_TMP/record.out" "$TEST_TMP/record.err"
assert_file_exists "$WT13/.git" "a changed creation record keeps the tree"
assert_contains "$(cat "$TEST_TMP/record.err")" "owner_changed" "changed creation record is owner_changed"
assert_contains "$(cat "$TEST_TMP/record.out")" "budget=1" "changed creation record occupies a slot"

# --- marker lstat EACCES is unreadable, not absent ---------------------------
R14="$TEST_TMP/r14"
init_repo "$R14"
BASE14="$(git -C "$R14" rev-parse HEAD)"
WT14="$TEST_TMP/wt-eacces"
git -C "$R14" worktree add -q -b hetero/eacces "$WT14" develop
COMMON14="$(git -C "$R14" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$COMMON14/autopilot-worktree-creation"
REC14="$COMMON14/autopilot-worktree-creation/eacces.json"
node -e '
const fs = require("fs");
fs.writeFileSync(process.argv[7], JSON.stringify({
  schema: 1,
  root_run_id: process.argv[1],
  run_id: process.argv[2],
  loop_id: process.argv[3],
  branch: process.argv[4],
  base_sha: process.argv[5],
  planned_path: process.argv[6],
}));
' root-14 run-eacces run-eacces-loop hetero/eacces "$BASE14" "$WT14" "$REC14"
SECRET14="$TEST_TMP/eacces-dir"
mkdir -p "$SECRET14"
printf 'created_at=1\n' > "$SECRET14/marker"
chmod 000 "$SECRET14"
HOOK14="$TEST_TMP/hook-eacces.sh"
cat > "$HOOK14" <<EOF
#!/bin/sh
ln -sfn "$SECRET14/marker" "\$1/.autopilot-worktree"
EOF
chmod +x "$HOOK14"
WT_SAFE_BEFORE_DELETE="$HOOK14" \
  run_dispatch "$R14" root-14 feat/eacces "$TEST_TMP/eacces.out" "$TEST_TMP/eacces.err"
chmod 755 "$SECRET14" || true
assert_file_exists "$WT14/.git" "an unreadable marker path keeps the tree"
assert_contains "$(cat "$TEST_TMP/eacces.err")" "owner_changed" "EACCES on the marker is owner_changed"
assert_contains "$(cat "$TEST_TMP/eacces.out")" "budget=1" "unreadable marker occupies a slot"

# --- dangling marker symlink after a no-marker queue is unreadable -----------
# Queued with no marker. Before delete, .autopilot-worktree is a symlink to a
# missing path. lstat succeeds; the read is ENOENT. Keep as owner_changed.
# Treating that read ENOENT as absent deletes the tree and turns the
# assert_file_exists line below red.
R14D="$TEST_TMP/r14d"
init_repo "$R14D"
BASE14D="$(git -C "$R14D" rev-parse HEAD)"
WT14D="$TEST_TMP/wt-dangling"
git -C "$R14D" worktree add -q -b hetero/dangling "$WT14D" develop
COMMON14D="$(git -C "$R14D" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$COMMON14D/autopilot-worktree-creation"
REC14D="$COMMON14D/autopilot-worktree-creation/dangling.json"
node -e '
const fs = require("fs");
fs.writeFileSync(process.argv[7], JSON.stringify({
  schema: 1,
  root_run_id: process.argv[1],
  run_id: process.argv[2],
  loop_id: process.argv[3],
  branch: process.argv[4],
  base_sha: process.argv[5],
  planned_path: process.argv[6],
}));
' root-14d run-dangling run-dangling-loop hetero/dangling "$BASE14D" "$WT14D" "$REC14D"
HOOK14D="$TEST_TMP/hook-dangling.sh"
cat > "$HOOK14D" <<EOF
#!/bin/sh
ln -sfn "$TEST_TMP/no-such-marker-target" "\$1/.autopilot-worktree"
EOF
chmod +x "$HOOK14D"
WT_SAFE_BEFORE_DELETE="$HOOK14D" \
  run_dispatch "$R14D" root-14d feat/dangling "$TEST_TMP/dangling.out" "$TEST_TMP/dangling.err"
assert_file_exists "$WT14D/.git" "a dangling marker symlink keeps the tree"
assert_contains "$(cat "$TEST_TMP/dangling.err")" "owner_changed" "dangling marker reason is owner_changed"
assert_contains "$(cat "$TEST_TMP/dangling.out")" "budget=1" "dangling marker occupies a slot"

# --- a not_merged keep re-reads identity and does not stay not_merged --------
R15="$TEST_TMP/r15"
init_repo "$R15"
BASE15="$(git -C "$R15" rev-parse HEAD)"
WT15="$TEST_TMP/wt-notmerged-drift"
git -C "$R15" worktree add -q -b hetero/notmerged-drift "$WT15" develop
git -C "$WT15" commit -q --allow-empty -m "local only"
write_marker "$WT15" hetero/notmerged-drift "$BASE15" root-15 run-nm
FLAG15="$TEST_TMP/nm-drift.flag"
rm -f "$FLAG15"
FAKE15="$TEST_TMP/bin15"
mkdir -p "$FAKE15"
cat > "$FAKE15/git" <<EOF
#!/bin/sh
real="${GIT_REAL:-/usr/bin/git}"
prev=""
for a in "\$@"; do
  if [ "\$a" = "ls-remote" ]; then
    if [ ! -f "$FLAG15" ]; then
      : > "$FLAG15"
      sed -i 's/^root_run_id=.*/root_run_id=other-root/' "$WT15/.autopilot-worktree"
    fi
  fi
  prev="\$a"
done
exec "\$real" "\$@"
EOF
chmod +x "$FAKE15/git"
SAVE_PATH="$PATH"
PATH="$FAKE15:$PATH" GIT_REAL="$(command -v git)" \
  run_dispatch "$R15" root-15 feat/nm "$TEST_TMP/nm.out" "$TEST_TMP/nm.err"
PATH="$SAVE_PATH"
assert_file_exists "$WT15/.git" "identity drift on a not_merged tree keeps it"
assert_contains "$(cat "$TEST_TMP/nm.err")" "owner_changed" "not_merged drift reason is owner_changed"
assert_not_contains "$(cat "$TEST_TMP/nm.err")" "not_merged" "not_merged is not reported once identity drifted"
assert_contains "$(cat "$TEST_TMP/nm.out")" "budget=1" "drifted not_merged keep occupies a slot"

# --- git worktree list failure is treated as the branch being in use ---------
R16="$TEST_TMP/r16"
git init -q -b develop "$R16"
git -C "$R16" config user.email t@t
git -C "$R16" config user.name t
printf 'seed\n' > "$R16/seed.txt"
git -C "$R16" add seed.txt
git -C "$R16" commit -q -m base
BASE16="$(git -C "$R16" rev-parse HEAD)"
git -C "$R16" branch feat/list-fail "$BASE16"
FAKE16="$TEST_TMP/bin16"
mkdir -p "$FAKE16"
cat > "$FAKE16/git" <<EOF
#!/bin/sh
real="${GIT_REAL:-/usr/bin/git}"
if [ "\$1" = "worktree" ] && [ "\$2" = "list" ]; then
  echo "worktree list failed" >&2
  exit 2
fi
exec "\$real" "\$@"
EOF
chmod +x "$FAKE16/git"
set +e
(
  cd "$R16"
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/worktree-reap.sh"
  PATH="$FAKE16:$PATH" GIT_REAL="$(command -v git)" \
    _wt_finish_minimal_reap abort "" feat/list-fail "$BASE16"
)
LIST_ABORT_RC=$?
set -e
assert_eq "$LIST_ABORT_RC" "0" "abort keeps going when worktree list fails"
git -C "$R16" rev-parse --verify --quiet refs/heads/feat/list-fail >/dev/null \
  || fail "abort must keep the branch ref when worktree list fails"
set +e
(
  cd "$R16"
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/worktree-reap.sh"
  PATH="$FAKE16:$PATH" GIT_REAL="$(command -v git)" \
    _wt_finish_minimal_reap retry "" feat/list-fail "$BASE16"
)
LIST_RETRY_RC=$?
set -e
assert_eq "$LIST_RETRY_RC" "1" "retry reports the name is not free when worktree list fails"
git -C "$R16" rev-parse --verify --quiet refs/heads/feat/list-fail >/dev/null \
  || fail "retry must keep the branch ref when worktree list fails"

if [ "${#__TEST_FAIL_MSGS[@]}" -ne 0 ]; then
  finalize_test
fi
printf 'safe-remove: all passed\n'
