#!/usr/bin/env bash
# build-artifact-reap: scripts/lib/build-artifacts.js, scripts/reap-build-artifacts.js,
# scripts/lib/disk-guard.js, and the reap-dispatch-worktrees.sh hook.
. "$(dirname "$0")/lib.sh"
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send the reaper's records into the live runtime log. Point it at the
# test's own temp dir (same pattern as advisory-relay.test.sh).
export XDG_RUNTIME_DIR="$TEST_TMP/xdg-runtime"
mkdir -p "$XDG_RUNTIME_DIR"
unset GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0
export GIT_CONFIG_GLOBAL="$TEST_TMP/gitconfig"
git config --global protocol.file.allow always
git config --global user.name bar
git config --global user.email bar@test

REAP="$REPO_ROOT/scripts/reap-build-artifacts.js"
GUARD="$REPO_ROOT/scripts/lib/disk-guard.js"
CONTROLLER="$REPO_ROOT/scripts/reap-dispatch-worktrees.sh"
export XDG_STATE_HOME="$TEST_TMP/state"
AUDIT="$XDG_STATE_HOME/autopilot/build-artifact-reap.jsonl"
PROC_BENIGN="$TEST_TMP/proc-benign"
mkdir -p "$PROC_BENIGN/1"
printf 'node\0benign\0' > "$PROC_BENIGN/1/cmdline"
ln -s / "$PROC_BENIGN/1/cwd"
# A real /proc/<pid>/mountinfo always exists and is world-readable; the
# safe-delete mount checks read <procRoot>/self/mountinfo (this process's
# own mount view) and stay unknown — keep everything — when it is missing.
# The fake proc root therefore carries the same benign one-row root mount
# scripts/lib/safe-delete.test.js uses: mount point `/`, never at or under
# a test target.
write_self_mountinfo() { # <proc-root>
  mkdir -p "$1/self"
  printf '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n' > "$1/self/mountinfo"
}
write_self_mountinfo "$PROC_BENIGN"

GIT=(git -c user.email=bar@test -c user.name=bar)
make_repo() { # dir [exclude-patterns] [declared-build-path]
  mkdir -p "$1/.autopilot"
  git -C "$1" init -q -b develop
  printf '{"paths":["%s"]}\n' "${3:-courier/target}" > "$1/.autopilot/build-artifacts.json"
  "${GIT[@]}" -C "$1" add .autopilot/build-artifacts.json
  "${GIT[@]}" -C "$1" commit -q -m base
  mkdir -p "$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)/info"
  printf '%s\n' ${2:-courier/target/} ".autopilot-worktree" ".autopilot-worktree.lock" \
    >> "$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)/info/exclude"
}
build() { # worktree  (~5 MB of "build output")
  mkdir -p "$1/courier/target/debug"
  head -c 5242880 /dev/zero > "$1/courier/target/debug/artifact.bin"
}
size_of() { du -sb "$@" 2>/dev/null | awk '{n+=$1} END{print n+0}'; }

REPO="$TEST_TMP/repo"
make_repo "$REPO"

# ---- unit: path safety -------------------------------------------------------------------------
git -C "$REPO" worktree add -q -b esc "$TEST_TMP/esc" develop
OUTSIDE="$TEST_TMP/outside"; mkdir -p "$OUTSIDE"; echo keep > "$OUTSIDE/keep.txt"
ln -s "$OUTSIDE" "$TEST_TMP/esc/linkout"
printf '{"paths":["../outside","%s","linkout","courier/../../outside"]}\n' "$OUTSIDE" \
  > "$TEST_TMP/esc/.autopilot/build-artifacts.json"
node "$REAP" reap --worktree "$TEST_TMP/esc" --json > "$TEST_TMP/esc.json"
assert_file_exists "$OUTSIDE/keep.txt" "escaping paths never delete outside the worktree"
assert_eq "$(jq -r '.removed | length' < "$TEST_TMP/esc.json")" "0" "nothing removed for escaping paths"
assert_contains "$(jq -r '[.skipped[].reason] | join(",")' < "$TEST_TMP/esc.json")" "parent_segment" "dotdot refused"
assert_contains "$(jq -r '[.skipped[].reason] | join(",")' < "$TEST_TMP/esc.json")" "absolute_path" "absolute refused"
assert_contains "$(jq -r '[.skipped[].reason] | join(",")' < "$TEST_TMP/esc.json")" "symlink_refused" "symlink out refused"
assert_eq "$(readlink "$TEST_TMP/esc/linkout")" "$OUTSIDE" "symlink itself left in place"

# ---- unit: main checkout refusal ---------------------------------------------------------------
build "$REPO"
node "$REAP" reap --worktree "$REPO" --json > "$TEST_TMP/main.json"
assert_file_exists "$REPO/courier/target/debug/artifact.bin" "main checkout artifacts untouched"
assert_eq "$(jq -r '.skipped[0].reason' < "$TEST_TMP/main.json")" "main_checkout_refused" "main checkout refused with reason"

# ---- unit: main-check bypasses --------------------------------------------------------------------
# (a) main checkout made with --separate-git-dir: its git dir is not named .git
SEP="$TEST_TMP/sepmain"; mkdir -p "$SEP"
git init -q -b develop --separate-git-dir "$TEST_TMP/sep.gitdir" "$SEP"
mkdir -p "$SEP/.autopilot"; printf '{"paths":["courier/target"]}\n' > "$SEP/.autopilot/build-artifacts.json"
"${GIT[@]}" -C "$SEP" add .autopilot/build-artifacts.json; "${GIT[@]}" -C "$SEP" commit -q -m base
git -C "$SEP" worktree add -q -b seplinked "$TEST_TMP/sep-linked" develop
build "$SEP"; build "$TEST_TMP/sep-linked"
node "$REAP" reap --worktree "$SEP" --json > "$TEST_TMP/sep.json"
assert_file_exists "$SEP/courier/target/debug/artifact.bin" "separate-git-dir main: artifacts untouched"
# git lists a separate-git-dir repo's main entry as the git dir, so main is refused as not-a-linked-root
assert_contains "main_checkout_refused not_linked_worktree_root" "$(jq -r '.skipped[0].reason' < "$TEST_TMP/sep.json")" "separate-git-dir main refused"
node "$REAP" sweep --repo "$SEP" --idle-min 0 > /dev/null
assert_file_exists "$SEP/courier/target/debug/artifact.bin" "separate-git-dir main untouched by sweep"
assert_file_absent "$TEST_TMP/sep-linked/courier/target" "its linked worktree is still reaped by sweep"
# (b) a subdirectory of main carrying its own declaration
mkdir -p "$REPO/sub/.autopilot" "$REPO/sub/out"
printf '{"paths":["out"]}\n' > "$REPO/sub/.autopilot/build-artifacts.json"; echo x > "$REPO/sub/out/x"
node "$REAP" reap --worktree "$REPO/sub" --json > "$TEST_TMP/sub.json"
assert_file_exists "$REPO/sub/out/x" "subdirectory of main: artifacts untouched"
assert_eq "$(jq -r '.skipped[0].reason' < "$TEST_TMP/sub.json")" "not_linked_worktree_root" "subdirectory of main refused"
# and a subdirectory of a linked worktree
mkdir -p "$TEST_TMP/sep-linked/sub/.autopilot" "$TEST_TMP/sep-linked/sub/out"
printf '{"paths":["out"]}\n' > "$TEST_TMP/sep-linked/sub/.autopilot/build-artifacts.json"; echo x > "$TEST_TMP/sep-linked/sub/out/x"
node "$REAP" reap --worktree "$TEST_TMP/sep-linked/sub" > /dev/null
assert_file_exists "$TEST_TMP/sep-linked/sub/out/x" "subdirectory of a linked worktree: artifacts untouched"
rm -rf "$REPO/sub" "$SEP/courier/target"

# ---- unit: missing declaration = no-op; dry-run deletes nothing --------------------------------
git -C "$REPO" worktree add -q -b nodecl "$TEST_TMP/nodecl" develop
rm -f "$TEST_TMP/nodecl/.autopilot/build-artifacts.json"
build "$TEST_TMP/nodecl"
node "$REAP" reap --worktree "$TEST_TMP/nodecl" --json > "$TEST_TMP/nodecl.json"
assert_file_exists "$TEST_TMP/nodecl/courier/target/debug/artifact.bin" "no declaration, nothing deleted"
assert_eq "$(jq -c '[.removed,.skipped]' < "$TEST_TMP/nodecl.json")" "[[],[]]" "no declaration is a quiet no-op"

git -C "$REPO" worktree add -q -b dry "$TEST_TMP/dry" develop
build "$TEST_TMP/dry"
node "$REAP" reap --worktree "$TEST_TMP/dry" --dry-run --json > "$TEST_TMP/dry.json"
assert_file_exists "$TEST_TMP/dry/courier/target/debug/artifact.bin" "dry-run deletes nothing"
assert_eq "$(jq -r '.removed[0].bytes' < "$TEST_TMP/dry.json")" "5242880" "dry-run reports bytes"
node "$REAP" reap --worktree "$TEST_TMP/dry" --json > /dev/null
assert_file_absent "$TEST_TMP/dry/courier/target" "real reap removes the declared dir"
assert_eq "$(tail -1 "$AUDIT" | jq -r '.cmd')" "reap" "audit line appended"
assert_eq "$(tail -1 "$AUDIT" | jq -r '.bytes')" "5242880" "audit line carries bytes"

# sweep skips a recently modified dir, then reaps it at idle-min 0
build "$TEST_TMP/dry"
node "$REAP" sweep --repo "$REPO" --json > "$TEST_TMP/sw.json"
assert_file_exists "$TEST_TMP/dry/courier/target/debug/artifact.bin" "sweep keeps recently modified artifacts"
assert_contains "$(jq -r '[.skipped[].reason] | join(",")' < "$TEST_TMP/sw.json")" "recently_modified" "recent reported"
assert_file_exists "$REPO/courier/target/debug/artifact.bin" "sweep never touches the main checkout"
# open file keeps it even at idle-min 0
exec {held}< "$TEST_TMP/dry/courier/target/debug/artifact.bin"
( exec sleep 30 ) < "$TEST_TMP/dry/courier/target/debug/artifact.bin" & HOLDER=$!
node "$REAP" sweep --repo "$REPO" --idle-min 0 --json > "$TEST_TMP/sw0.json"
if [ "$(uname)" = "Linux" ]; then
  assert_file_exists "$TEST_TMP/dry/courier/target/debug/artifact.bin" "open file by another process keeps artifacts"
  assert_contains "$(jq -r '[.skipped[].reason] | join(",")' < "$TEST_TMP/sw0.json")" "open_file" "open_file reported"
fi
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; exec {held}<&-
node "$REAP" sweep --repo "$REPO" --idle-min 0 --json > /dev/null
assert_file_absent "$TEST_TMP/dry/courier/target" "idle-min 0 sweep reaps once nothing holds it"
assert_file_exists "$REPO/courier/target/debug/artifact.bin" "main checkout still untouched"
rm -rf "$REPO/courier/target"

# ---- disk-guard (statfs injected) --------------------------------------------------------------
git -C "$REPO" worktree add -q -b dgw "$TEST_TMP/dgw" develop
fake() { printf '{"free_pct":%s}\n' "$1" > "$TEST_TMP/statfs.json"; }
guard() { AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/statfs.json" node "$GUARD" check --path "$TEST_TMP/dgw/new" --repo "$REPO" "$@"; }

fake 50; guard 2>/dev/null; assert_exit_code "$?" "0" "enough free space passes"
fake 5; build "$TEST_TMP/dgw"
guard 2> "$TEST_TMP/dg.err"; assert_exit_code "$?" "3" "low free space refuses with exit 3"
assert_contains "$(cat "$TEST_TMP/dg.err")" "free 5.0% < min 20%" "reason names free % and threshold"
assert_contains "$(cat "$TEST_TMP/dg.err")" "courier/target" "reason names the reclaimable artifact dir"
assert_file_exists "$TEST_TMP/dgw/courier/target/debug/artifact.bin" "recent artifact is not swept (nothing deleted on refusal)"
AUTOPILOT_DISK_GUARD_MIN_FREE_PCT=3 guard 2>/dev/null; assert_exit_code "$?" "0" "env threshold lowers the bar"
guard --min-free-pct 3 2>/dev/null; assert_exit_code "$?" "0" "flag threshold lowers the bar"
# sweep-then-recheck: idle artifacts are reaped and the second statfs reads healthy
printf '{"free_pct":[5,60]}\n' > "$TEST_TMP/statfs.json"
touch -d '2 hours ago' "$TEST_TMP/dgw/courier/target/debug/artifact.bin" "$TEST_TMP/dgw/courier/target/debug" "$TEST_TMP/dgw/courier/target"
guard 2>/dev/null; assert_exit_code "$?" "0" "guard sweeps idle artifacts then re-checks"
assert_file_absent "$TEST_TMP/dgw/courier/target" "guard's sweep reclaimed the idle artifact dir"

# ---- RED test: 3 parallel worktrees build, each finishes by reap / by sweep ---------------------
for mode in reap sweep; do
  P="$TEST_TMP/par-$mode"; make_repo "$P"
  for i in 1 2 3; do git -C "$P" worktree add -q -b "p$i" "$TEST_TMP/par-$mode-wt$i" develop; done
  START="$(size_of "$TEST_TMP"/par-$mode-wt*/courier/target)"
  for i in 1 2 3; do ( build "$TEST_TMP/par-$mode-wt$i" ) & done; wait
  BUILT="$(size_of "$TEST_TMP"/par-$mode-wt*/courier/target)"
  [ "$BUILT" -ge 15728640 ] || fail "$mode: build fixture too small ($BUILT)"
  if [ "$mode" = reap ]; then
    for i in 1 2 3; do ( node "$REAP" reap --worktree "$TEST_TMP/par-reap-wt$i" > /dev/null ) & done; wait
  else
    node "$REAP" sweep --repo "$P" --idle-min 0 > /dev/null
  fi
  END="$(size_of "$TEST_TMP"/par-$mode-wt*/courier/target)"
  assert_eq "$END" "0" "$mode: total courier/target size back to starting size (was $START)"
done

# ---- reap-dispatch-worktrees.sh keeps a tree whose build output the carried file declares ----------
# courier/target is git-ignored AND declared by the worktree's own .autopilot/build-artifacts.json; a
# self-declared dir is dirty_ignored under the tightened rule, not disposable, so the shell keeps it.
DR="$TEST_TMP/dispatch-repo"; make_repo "$DR"
DR_ORIGIN="$TEST_TMP/dispatch-origin.git"
git init -q --bare "$DR_ORIGIN"
git -C "$DR_ORIGIN" symbolic-ref HEAD refs/heads/develop
git -C "$DR" remote add origin "$DR_ORIGIN"
git -C "$DR" -c protocol.file.allow=always push -q -u origin develop
BASE="$(git -C "$DR" rev-parse HEAD)"
git -C "$DR" worktree add -q -b wlb/bar-clean "$TEST_TMP/dr-clean" develop
{
  printf 'created_at=%s\n' "$(date +%s)"; printf 'branch=%s\n' "wlb/bar-clean"
  printf 'base_sha=%s\n' "$BASE"; printf 'run_id=%s\n' "bar-clean"
  printf 'root_run_id=%s\n' "bar-root"; printf 'loop_id=%s\n' "bar-loop"; printf 'schema=%s\n' 2
} > "$TEST_TMP/dr-clean/.autopilot-worktree"
: > "$TEST_TMP/dr-clean/.autopilot-worktree.lock"
build "$TEST_TMP/dr-clean"
AUDIT_BEFORE="$(wc -l < "$AUDIT" 2>/dev/null || echo 0)"
"$CONTROLLER" reap --repo "$DR" --root-run-id "bar-root" --test-proc-root "$PROC_BENIGN" --yes > "$TEST_TMP/dr.json" 2>&1
assert_file_exists "$TEST_TMP/dr-clean" "dispatch reap kept the worktree whose build output the carried file declares"
assert_file_exists "$TEST_TMP/dr-clean/courier/target" "self-declared build output dir is kept, not reaped"
assert_eq "$(wc -l < "$AUDIT" 2>/dev/null || echo 0)" "$AUDIT_BEFORE" "dispatch reap did not pre-clean artifacts with its own audit line"

# ---- contrast: an entirely ignored TOP-LEVEL target/ is disposable, so this tree IS reaped --------
# Same repo shape as dr-clean, but the build output lands in a top-level `target/` git ignores entirely.
# An entire ignored top-level build dir is exempt from the dirty judgment (safe-delete's
# AUTO_CLEAN_IGNORED_DIRS leg), so unlike dr-clean's worktree-declared courier/target this tree is reaped.
DRC="$TEST_TMP/dispatch-target-clean"
make_repo "$DRC" "target/" "target"
DRC_ORIGIN="$TEST_TMP/dispatch-target-clean-origin.git"
git init -q --bare "$DRC_ORIGIN"
git -C "$DRC_ORIGIN" symbolic-ref HEAD refs/heads/develop
git -C "$DRC" remote add origin "$DRC_ORIGIN"
git -C "$DRC" -c protocol.file.allow=always push -q -u origin develop
DRC_BASE="$(git -C "$DRC" rev-parse HEAD)"
DRC_WT="$TEST_TMP/dr-target-clean"
git -C "$DRC" worktree add -q -b wlb/bar-target-clean "$DRC_WT" develop
{
  printf 'created_at=%s\n' "$(date +%s)"; printf 'branch=%s\n' "wlb/bar-target-clean"
  printf 'base_sha=%s\n' "$DRC_BASE"; printf 'run_id=%s\n' "bar-target-clean"
  printf 'root_run_id=%s\n' "bar-target-root"; printf 'loop_id=%s\n' "bar-target-loop"; printf 'schema=%s\n' 2
} > "$DRC_WT/.autopilot-worktree"
: > "$DRC_WT/.autopilot-worktree.lock"
build "$DRC_WT"
mv "$DRC_WT/courier/target" "$DRC_WT/target"
rm -rf "$DRC_WT/courier"
"$CONTROLLER" reap --repo "$DRC" --root-run-id "bar-target-root" --test-proc-root "$PROC_BENIGN" --yes > "$TEST_TMP/dr-target.json" 2>&1
assert_exit_code "$?" "0" "target-clean dispatch reap exits 0"
assert_file_absent "$DRC_WT" "dispatch reap removed the worktree whose build output is an ignored top-level dir"
assert_file_absent "$DRC_WT/target" "the ignored top-level target went with the worktree"


# ---- dispatch reap must not pre-clean artifacts when another blocker keeps the tree --------
DR2="$TEST_TMP/dispatch-dirty"
make_repo "$DR2" "courier/target/ data/"
DR2_ORIGIN="$TEST_TMP/dispatch-dirty-origin.git"
git init -q --bare "$DR2_ORIGIN"
git -C "$DR2_ORIGIN" symbolic-ref HEAD refs/heads/develop
git -C "$DR2" remote add origin "$DR2_ORIGIN"
git -C "$DR2" -c protocol.file.allow=always push -q -u origin develop
DR2_BASE="$(git -C "$DR2" rev-parse HEAD)"
git -C "$DR2" worktree add -q -b wlb/bar-dirty "$TEST_TMP/dr-dirty" develop
{
  printf 'created_at=%s\n' "$(date +%s)"; printf 'branch=%s\n' "wlb/bar-dirty"
  printf 'base_sha=%s\n' "$DR2_BASE"; printf 'run_id=%s\n' "bar-dirty"
  printf 'root_run_id=%s\n' "bar-dirty-root"; printf 'loop_id=%s\n' "bar-dirty-loop"; printf 'schema=%s\n' 2
} > "$TEST_TMP/dr-dirty/.autopilot-worktree"
: > "$TEST_TMP/dr-dirty/.autopilot-worktree.lock"
build "$TEST_TMP/dr-dirty"
mkdir -p "$TEST_TMP/dr-dirty/data"
printf 'user data\n' > "$TEST_TMP/dr-dirty/data/payload.bin"
AUDIT_BEFORE="$(wc -l < "$AUDIT" 2>/dev/null || echo 0)"
"$CONTROLLER" reap --repo "$DR2" --root-run-id "bar-dirty-root" --test-proc-root "$PROC_BENIGN" --yes > "$TEST_TMP/dr-dirty.json" 2>&1
assert_exit_code "$?" "0" "dirty dispatch reap exits 0"
assert_file_exists "$TEST_TMP/dr-dirty" "dirty worktree kept"
assert_file_exists "$TEST_TMP/dr-dirty/courier/target/debug/artifact.bin" "artifact not pre-cleaned for blocked tree"
assert_file_exists "$TEST_TMP/dr-dirty/data/payload.bin" "undeclared ignored data kept"
assert_eq "$(wc -l < "$AUDIT" 2>/dev/null || echo 0)" "$AUDIT_BEFORE" "no build-artifact audit line for blocked tree"
DR2_WT="$TEST_TMP/dr-dirty" node - "$TEST_TMP/dr-dirty.json" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.reaped.length !== 0) process.exit(1);
if (!value.safe_delete_kept.some(x => x.path === process.env.DR2_WT
    && Array.isArray(x.reasons) && x.reasons.includes("dirty_ignored"))) process.exit(2);
NODE
assert_exit_code "$?" "0" "blocked tree lists dirty_ignored reasons"

# ---- dispatch reap keeps a tree when the injected process table has an unreadable pid ----
DR3="$TEST_TMP/dispatch-unreadable"; make_repo "$DR3"
DR3_ORIGIN="$TEST_TMP/dispatch-unreadable-origin.git"
git init -q --bare "$DR3_ORIGIN"
git -C "$DR3_ORIGIN" symbolic-ref HEAD refs/heads/develop
git -C "$DR3" remote add origin "$DR3_ORIGIN"
git -C "$DR3" -c protocol.file.allow=always push -q -u origin develop
DR3_BASE="$(git -C "$DR3" rev-parse HEAD)"
git -C "$DR3" worktree add -q -b wlb/bar-unreadable "$TEST_TMP/dr-unreadable" develop
{
  printf 'created_at=%s\n' "$(date +%s)"; printf 'branch=%s\n' "wlb/bar-unreadable"
  printf 'base_sha=%s\n' "$DR3_BASE"; printf 'run_id=%s\n' "bar-unreadable"
  printf 'root_run_id=%s\n' "bar-unreadable-root"; printf 'loop_id=%s\n' "bar-unreadable-loop"; printf 'schema=%s\n' 2
} > "$TEST_TMP/dr-unreadable/.autopilot-worktree"
: > "$TEST_TMP/dr-unreadable/.autopilot-worktree.lock"
PROC_UNREADABLE="$TEST_TMP/proc-unreadable"
mkdir -p "$PROC_UNREADABLE/77"
printf 'EACCES\n' > "$PROC_UNREADABLE/77/cwd.err"
printf 'node\0test\0' > "$PROC_UNREADABLE/77/cmdline"
"$CONTROLLER" reap --repo "$DR3" --root-run-id "bar-unreadable-root" --test-proc-root "$PROC_UNREADABLE" --yes > "$TEST_TMP/dr-unreadable.json" 2>&1
assert_exit_code "$?" "0" "unreadable process reap exits 0"
assert_file_exists "$TEST_TMP/dr-unreadable" "unreadable process keeps worktree"
node - "$TEST_TMP/dr-unreadable.json" "$TEST_TMP/dr-unreadable" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.reaped.length !== 0) process.exit(1);
if (!value.safe_delete_kept.some(x => x.path === process.argv[3]
    && Array.isArray(x.reasons) && x.reasons.includes("use_unknown"))) process.exit(2);
if (value.blocked_only_by_unreadable !== 1) process.exit(3);
NODE
assert_exit_code "$?" "0" "unreadable process reported use_unknown and counted"


# ---- dispatch reap keeps build artifacts when the lifetime lock is held at delete time ----------
DR4="$TEST_TMP/dispatch-lock-held"; make_repo "$DR4"
DR4_ORIGIN="$TEST_TMP/dispatch-lock-held-origin.git"
git init -q --bare "$DR4_ORIGIN"
git -C "$DR4_ORIGIN" symbolic-ref HEAD refs/heads/develop
git -C "$DR4" remote add origin "$DR4_ORIGIN"
git -C "$DR4" -c protocol.file.allow=always push -q -u origin develop
DR4_BASE="$(git -C "$DR4" rev-parse HEAD)"
DR4_WT="$TEST_TMP/dr-lock"
git -C "$DR4" worktree add -q -b wlb/bar-lock "$DR4_WT" develop
{
  printf 'created_at=%s\n' "$(date +%s)"; printf 'branch=%s\n' "wlb/bar-lock"
  printf 'base_sha=%s\n' "$DR4_BASE"; printf 'run_id=%s\n' "bar-lock"
  printf 'root_run_id=%s\n' "bar-lock-root"; printf 'loop_id=%s\n' "bar-lock-loop"; printf 'schema=%s\n' 2
} > "$DR4_WT/.autopilot-worktree"
: > "$DR4_WT/.autopilot-worktree.lock"
build "$DR4_WT"

NODE_WRAP_DIR="$TEST_TMP/node-wrap-lock"
mkdir -p "$NODE_WRAP_DIR"
REAL_NODE_BIN="$(command -v node)"
cat > "$NODE_WRAP_DIR/node" <<'WRAP'
#!/usr/bin/env bash
case " $* " in
  *"safe-delete.js delete "*)
    rm -f "$WRAP_READY"
    sh -c 'exec 9>>"$WRAP_LOCK"; flock -x 9; touch "$WRAP_READY"; exec sleep 20' &
    echo $! > "$WRAP_PID"
    while [ ! -e "$WRAP_READY" ]; do sleep 0.05; done
    ;;
esac
exec "$REAL_NODE_BIN" "$@"
WRAP
chmod +x "$NODE_WRAP_DIR/node"
WRAP_LOCK="$DR4_WT/.autopilot-worktree.lock"
WRAP_READY="$TEST_TMP/dr-lock-holder-ready"
WRAP_PID="$TEST_TMP/dr-lock-holder-pid"
WRAP_LOCK="$WRAP_LOCK" WRAP_READY="$WRAP_READY" WRAP_PID="$WRAP_PID" \
REAL_NODE_BIN="$REAL_NODE_BIN" PATH="$NODE_WRAP_DIR:$PATH" \
  "$CONTROLLER" reap --repo "$DR4" --root-run-id "bar-lock-root" \
    --test-proc-root "$PROC_BENIGN" --yes > "$TEST_TMP/dr-lock.json" 2>&1
assert_exit_code "$?" 0 "lock-held dispatch reap exits 0"
HOLDER_PID="$(cat "$WRAP_PID" 2>/dev/null || true)"
assert_file_exists "$DR4_WT/courier/target/debug/artifact.bin" \
  "dispatch reap leaves build artifacts untouched when the lifetime lock is held"
assert_file_exists "$DR4_WT/.autopilot-worktree" "lock-held worktree is kept"
[ -n "$HOLDER_PID" ] && kill "$HOLDER_PID" 2>/dev/null || true
poll_until 5 flock -n "$DR4_WT/.autopilot-worktree.lock" true \
  || fail "dr-lock holder did not release the lifetime lock"

# negative control: on a tree that is actually reaped (an entirely ignored top-level target/, unlike
# dr-clean's self-declared courier/target), a re-added shell pre-clean still deletes the declared
# artifacts. dr-lock no longer reaches the delete step — it is dirty_ignored at judge — so the mutant is
# pointed at a reapable tree; the lifetime lock is held so the tree is kept and the artifact's absence
# is attributable to the pre-clean, not to worktree removal.
MUT_SCRIPTS="$TEST_TMP/mutant-scripts-reapable"
mkdir -p "$MUT_SCRIPTS"
for entry in "$REPO_ROOT/scripts"/*; do
  base="$(basename "$entry")"
  [ "$base" = "reap-dispatch-worktrees.sh" ] && continue
  ln -s "$entry" "$MUT_SCRIPTS/$base"
done
sed_mutant "$CONTROLLER" "$MUT_SCRIPTS/reap-dispatch-worktrees.sh" \
  's#^    _sd_delete_json=#    node "$(dirname "${BASH_SOURCE[0]}")/reap-build-artifacts.js" reap --worktree "$path" >/dev/null 2>\&1 || true\n    _sd_delete_json=#'
DRM="$TEST_TMP/dispatch-reapable-mut"
make_repo "$DRM" "target/" "target"
DRM_ORIGIN="$TEST_TMP/dispatch-reapable-mut-origin.git"
git init -q --bare "$DRM_ORIGIN"
git -C "$DRM_ORIGIN" symbolic-ref HEAD refs/heads/develop
git -C "$DRM" remote add origin "$DRM_ORIGIN"
git -C "$DRM" -c protocol.file.allow=always push -q -u origin develop
DRM_BASE="$(git -C "$DRM" rev-parse HEAD)"
DRM_WT="$TEST_TMP/dr-reapable-mut"
git -C "$DRM" worktree add -q -b wlb/bar-reapable-mut "$DRM_WT" develop
{
  printf 'created_at=%s\n' "$(date +%s)"; printf 'branch=%s\n' "wlb/bar-reapable-mut"
  printf 'base_sha=%s\n' "$DRM_BASE"; printf 'run_id=%s\n' "bar-reapable-mut"
  printf 'root_run_id=%s\n' "bar-reapable-mut-root"; printf 'loop_id=%s\n' "bar-reapable-mut-loop"; printf 'schema=%s\n' 2
} > "$DRM_WT/.autopilot-worktree"
: > "$DRM_WT/.autopilot-worktree.lock"
build "$DRM_WT"
mv "$DRM_WT/courier/target" "$DRM_WT/target"
rm -rf "$DRM_WT/courier"
WRAP_READY2="$TEST_TMP/dr-reapable-mut-holder-ready"
WRAP_PID2="$TEST_TMP/dr-reapable-mut-holder-pid"
WRAP_LOCK="$DRM_WT/.autopilot-worktree.lock" WRAP_READY="$WRAP_READY2" WRAP_PID="$WRAP_PID2" \
REAL_NODE_BIN="$REAL_NODE_BIN" PATH="$NODE_WRAP_DIR:$PATH" \
  "$MUT_SCRIPTS/reap-dispatch-worktrees.sh" reap --repo "$DRM" --root-run-id "bar-reapable-mut-root" \
    --test-proc-root "$PROC_BENIGN" --yes > "$TEST_TMP/dr-reapable-mut.json" 2>&1
HOLDER_PID2="$(cat "$WRAP_PID2" 2>/dev/null || true)"
if [ ! -e "$DRM_WT/target/debug/artifact.bin" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "negative control: re-added shell pre-clean left artifacts in place (test cannot detect the break)"
fi
[ -n "$HOLDER_PID2" ] && kill "$HOLDER_PID2" 2>/dev/null || true
poll_until 5 flock -n "$DRM_WT/.autopilot-worktree.lock" true || true

finalize_test
