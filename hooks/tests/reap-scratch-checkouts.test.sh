# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Fixture coverage for scripts/reap-scratch-checkouts.js and scripts/scratch-closeout.sh.
. "$(dirname "$0")/lib.sh"
unset GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0
export GIT_CONFIG_GLOBAL="$TEST_TMP/gitconfig"
git config --global protocol.file.allow always
git config --global user.name "Test User"
git config --global user.email t@t

REAPER="$REPO_ROOT/scripts/reap-scratch-checkouts.js"
CLOSEOUT="$REPO_ROOT/scripts/scratch-closeout.sh"
BENIGN="$TEST_TMP/proc-benign"
mkdir -p "$BENIGN/1"
printf 'node\0benign\0' > "$BENIGN/1/cmdline"
ln -s / "$BENIGN/1/cwd"

new_fixture() { # <dir>: main repo with worktrees in <dir>/scratch
  local d="$1" orphan
  mkdir -p "$d/scratch"
  git init -q --bare "$d/origin.git"
  git -C "$d/origin.git" symbolic-ref HEAD refs/heads/develop
  git init -q -b develop "$d/main"
  git -C "$d/main" config user.email t@t
  git -C "$d/main" config user.name "Test User"
  printf '__pycache__/\n' > "$d/main/.gitignore"
  printf 'a\n' > "$d/main/f.txt"
  git -C "$d/main" add -A
  git -C "$d/main" commit -q -m base
  git -C "$d/main" remote add origin "$d/origin.git"
  git -C "$d/main" push -q -u origin develop
  git -C "$d/main" worktree add -q -b lane/merged "$d/scratch/merged" develop
  git -C "$d/main" worktree add -q --detach "$d/scratch/dirty" develop
  printf 'changed\n' >> "$d/scratch/dirty/f.txt"
  git -C "$d/main" worktree add -q --detach "$d/scratch/untracked" develop
  printf 'x\n' > "$d/scratch/untracked/new.txt"
  orphan=$(printf 'orphan\n' | git -C "$d/main" commit-tree 'develop^{tree}' -p develop)
  git -C "$d/main" worktree add -q --detach "$d/scratch/unreach" "$orphan"
  git -C "$d/main" worktree add -q --detach "$d/scratch/kept" develop
  git -C "$d/main" worktree add -q --detach "$d/scratch/ignored" develop
  mkdir -p "$d/scratch/ignored/__pycache__"; printf 'x\n' > "$d/scratch/ignored/__pycache__/m.pyc"
  git clone -q "$d/main" "$d/scratch/aclone"
  mkdir -p "$d/scratch/plain"; printf 'x\n' > "$d/scratch/plain/f"
}
class_of() { printf '%s\n' "$1" | awk -F'\t' -v n="$2" '$4==n {print $1}'; }

T="$TEST_TMP/fx1"; new_fixture "$T"
OUT=$(node "$REAPER" --root "$T/scratch" --repo "$T/main" --keep kept --test-proc-root "$BENIGN" < /dev/null)
assert_eq "$(class_of "$OUT" merged)" REAP "clean merged worktree is REAP"
assert_eq "$(class_of "$OUT" ignored)" KEEP "ignored-only data dir is dirty_ignored and kept"
assert_eq "$(class_of "$OUT" dirty)" KEEP "dirty tracked file is kept"
assert_eq "$(class_of "$OUT" untracked)" KEEP "untracked file is kept"
assert_eq "$(class_of "$OUT" unreach)" KEEP "unreachable detached HEAD is not_merged and kept"
assert_eq "$(class_of "$OUT" kept)" KEEP "--keep entry is kept"
assert_eq "$(class_of "$OUT" aclone)" SKIP "clone is reported only"
assert_eq "$(class_of "$OUT" plain)" SKIP "plain dir is reported only"
assert_contains "$OUT" "not_merged" "reason names not_merged for the unreachable commit"
assert_file_exists "$T/scratch/merged/f.txt" "dry-run removes nothing"

node "$REAPER" --root "$T/scratch" --repo "$T/main" --keep kept --apply --test-proc-root "$BENIGN" < /dev/null > /dev/null
assert_file_absent "$T/scratch/merged" "--apply removed the REAP worktree"
assert_file_exists "$T/scratch/ignored" "--apply kept the ignored-only data dir"
for n in dirty untracked unreach kept aclone plain; do assert_file_exists "$T/scratch/$n" "--apply left $n"; done
git -C "$T/main" rev-parse -q --verify refs/heads/lane/merged > /dev/null
assert_eq "$?" 0 "branch ref remains after the worktree is removed"

# live process cwd
T2="$TEST_TMP/fx2"; new_fixture "$T2"
mkdir -p "$T2/proc/1" "$T2/proc/4242"
printf 'node\0benign\0' > "$T2/proc/1/cmdline"; ln -s / "$T2/proc/1/cwd"
ln -s "$T2/scratch/merged" "$T2/proc/4242/cwd"; printf 'node\0live\0' > "$T2/proc/4242/cmdline"
OUT=$(node "$REAPER" --root "$T2/scratch" --repo "$T2/main" --test-proc-root "$T2/proc" < /dev/null)
assert_eq "$(class_of "$OUT" merged)" KEEP "worktree with a live process cwd is not reaped"
assert_contains "$OUT" "in_use" "reason names the live process use"

# --warn-gb
T3="$TEST_TMP/fx3"; new_fixture "$T3"
OUT=$(node "$REAPER" --root "$T3/scratch" --repo "$T3/main" --warn-gb 0 --test-proc-root "$BENIGN" < /dev/null)
assert_contains "$OUT" "WARNING" "warning above the cap"
OUT=$(node "$REAPER" --root "$T3/scratch" --repo "$T3/main" --warn-gb 1000 --test-proc-root "$BENIGN" < /dev/null)
assert_not_contains "$OUT" "WARNING" "no warning below the cap"

# closeout helper: calls the reaper with --apply; a dirty worktree survives
T4="$TEST_TMP/fx4"; new_fixture "$T4"
OUT=$(bash "$CLOSEOUT" --root "$T4/scratch" --repo "$T4/main" --keep kept --test-proc-root "$BENIGN" < /dev/null)
assert_file_absent "$T4/scratch/merged" "closeout helper applied the reap"
assert_file_exists "$T4/scratch/dirty" "dirty worktree survives the closeout helper"
assert_file_exists "$T4/scratch/kept" "--keep lane survives the closeout helper"
assert_contains "$(cat "$T4/scratch/dirty/f.txt")" changed "dirty tree content intact"
assert_contains "$OUT" "REMOVED" "closeout output shows the removal"
assert_contains "$(cat "$CLOSEOUT")" "--apply" "closeout helper source passes --apply"
assert_contains "$(cat "$REPO_ROOT/.githooks/post-merge")" "reap-scratch-checkouts.js" "post-merge advisory names the reaper"
assert_not_contains "$(cat "$REPO_ROOT/.githooks/post-merge")" "--apply" "post-merge hook never applies"
assert_contains "$(cat "$REPO_ROOT/skills/finish-flow/SKILL.md")" "scratch-closeout.sh" "finish-flow row calls the closeout helper"

# negative control: bypass the safe-delete judgement -> unreachable worktree is force-removed -> assertion goes red
MUT="$TEST_TMP/mutant.js"
sed_mutant "$REAPER" "$MUT" 's#.*const judgment = safeDelete.judgeWorktree({ path: dir, repo: main, ctx });.*#          const judgment = { deletable: true, reasons: [], branch: branch, unmerged: { total: 0, commits: [] } };#'
sed_mutate "$MUT" 's#.*const result = safeDelete.deleteWorktree({ path: target, repo: main, ctx: applyCtx });.*#      const result = { deletable: true, removed: (require("child_process").spawnSync("git", ["-C", main, "worktree", "remove", "--force", target]).status === 0), branch: branch, reasons: [] };#'
T5="$TEST_TMP/fx5"; new_fixture "$T5"
node "$MUT" --root "$T5/scratch" --repo "$T5/main" --apply < /dev/null > /dev/null
if [ -d "$T5/scratch/unreach" ]; then fail "negative control: mutant did not reap the unreachable worktree (test cannot detect the break)"
else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); fi
T6="$TEST_TMP/fx6"; new_fixture "$T6"
node "$REAPER" --root "$T6/scratch" --repo "$T6/main" --apply --test-proc-root "$BENIGN" < /dev/null > /dev/null
assert_file_exists "$T6/scratch/unreach" "real script keeps the unreachable worktree (green side of the control)"

# test-only entry point: the module's run(argv, inj) takes the proc reader and the between-classify-and-apply callback
INJ="$TEST_TMP/inject.js"
cat > "$INJ" <<'JS'
const { run } = require(process.env.INJ_MOD);
const inj = {};
if (process.env.INJ_PROC) inj.procDir = process.env.INJ_PROC;
if (process.env.INJ_HOOK) inj.afterClassify = () => require('child_process').execFileSync('sh', [process.env.INJ_HOOK], { stdio: 'ignore' });
if (process.env.INJ_NOPRIV) inj.assumeNoPrivateAncestor = true;
process.exitCode = run(process.argv.slice(2), inj);
JS
export INJ_MOD="$REAPER"

# g2: live cwds are re-read before each removal (a process that enters a candidate after classification keeps it)
T7="$TEST_TMP/fx7"; new_fixture "$T7"; mkdir -p "$T7/proc/4000"; ln -s / "$T7/proc/4000/cwd"
cat > "$T7/hook.sh" <<HOOK
mkdir -p "$T7/proc/4242"
ln -s "$T7/scratch/merged" "$T7/proc/4242/cwd"
HOOK
INJ_PROC="$T7/proc" INJ_HOOK="$T7/hook.sh" node "$INJ" --root "$T7/scratch" --repo "$T7/main" --apply < /dev/null > /dev/null
assert_file_exists "$T7/scratch/merged" "worktree entered after classification survives --apply"
assert_file_exists "$T7/scratch/ignored" "ignored-only data dir remains kept"

# g2: unreadable cwd is an inspection failure, not "no process"
T8="$TEST_TMP/fx8"; new_fixture "$T8"; mkdir -p "$T8/proc/77" "$T8/proc/78"
printf 'EACCES\n' > "$T8/proc/77/cwd.err"
printf 'ENOENT\n' > "$T8/proc/78/cwd.err"
OUT=$(INJ_NOPRIV=1 INJ_PROC="$T8/proc" node "$INJ" --root "$T8/scratch" --repo "$T8/main" --apply --json 2>&1 < /dev/null)
assert_exit_code "$?" 0 "unreadable cwd keeps everything and exits 0"
assert_file_exists "$T8/scratch/merged" "unreadable cwd removed nothing"
assert_contains "$OUT" "use_unknown" "unreadable cwd reports use_unknown"
OUT="$OUT" node -e '
  const value = JSON.parse(process.env.OUT);
  if (!(value.summary.blocked_only_by_unreadable >= 1)) process.exit(1);
'
assert_exit_code "$?" 0 "unreadable cwd counted in blocked_only_by_unreadable"
T9="$TEST_TMP/fx9"; new_fixture "$T9"; mkdir -p "$T9/proc/77"; printf 'EPERM\n' > "$T9/proc/77/cwd.err"
chmod 700 "$T9"
OUT=$(INJ_PROC="$T9/proc" node "$INJ" --root "$T9/scratch" --repo "$T9/main" --apply < /dev/null)
assert_file_exists "$T9/scratch/merged" "unreadable process keeps worktree even behind a 0700 ancestor"
assert_contains "$OUT" "use_unknown" "unreadable process reports use_unknown"

T9B="$TEST_TMP/fx9b"; new_fixture "$T9B"; mkdir -p "$T9B/proc/55"
printf 'EACCES\n' > "$T9B/proc/55/cwd.err"
chmod 700 "$T9B"
INJ_PROC="$T9B/proc" node "$INJ" --root "$T9B/scratch" --repo "$T9B/main" --apply > /dev/null 2>&1 < /dev/null
assert_file_exists "$T9B/scratch/merged" "another unreadable process is also kept"

# negative control: re-read removed -> the late-entering process no longer protects the worktree
MUT2="$TEST_TMP/mutant2.js"
sed_mutant "$REAPER" "$MUT2" 's#.*const result = safeDelete.deleteWorktree({ path: target, repo: main, ctx: applyCtx });.*#      const result = (() => { const j = safeDelete.judgeWorktree({ path: target, repo: main, ctx }); const r = require("child_process").spawnSync("git", ["-C", main, "worktree", "remove", "--force", target]); return { ...j, deletable: r.status === 0, reasons: [], removed: r.status === 0 }; })();#'
T10="$TEST_TMP/fx10"; new_fixture "$T10"; mkdir -p "$T10/proc/4000"; ln -s / "$T10/proc/4000/cwd"
printf 'mkdir -p "%s/proc/4242"\nln -s "%s/scratch/merged" "%s/proc/4242/cwd"\n' "$T10" "$T10" "$T10" > "$T10/hook.sh"
INJ_MOD="$MUT2" INJ_PROC="$T10/proc" INJ_HOOK="$T10/hook.sh" node "$INJ" --root "$T10/scratch" --repo "$T10/main" --apply < /dev/null > /dev/null
if [ -d "$T10/scratch/merged" ]; then fail "negative control: stale-snapshot mutant kept the worktree (test cannot detect the break)"
else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); fi

# An empty (unverifiable) process table refuses: use_unknown keeps every candidate.
TEMPTY="$TEST_TMP/fx-empty"; new_fixture "$TEMPTY"; mkdir -p "$TEMPTY/proc"
OUT=$(INJ_PROC="$TEMPTY/proc" node "$INJ" --root "$TEMPTY/scratch" --repo "$TEMPTY/main" --keep kept --apply 2>&1 < /dev/null)
assert_exit_code "$?" 0 "empty process table apply exits 0"
assert_contains "$OUT" "use_unknown" "empty process table reports use_unknown"
for n in merged ignored dirty untracked unreach kept aclone plain; do
  assert_file_exists "$TEMPTY/scratch/$n" "empty process table keeps $n"
done

# A known benign process makes the table verifiable: only the merged clean unused tree is removed.
TPOS="$TEST_TMP/fx-proc-positive"; new_fixture "$TPOS"; mkdir -p "$TPOS/proc/1"
printf 'node\0benign\0' > "$TPOS/proc/1/cmdline"; ln -s / "$TPOS/proc/1/cwd"
INJ_PROC="$TPOS/proc" node "$INJ" --root "$TPOS/scratch" --repo "$TPOS/main" --keep kept --apply > /dev/null 2>&1 < /dev/null
assert_exit_code "$?" 0 "known benign process apply exits 0"
assert_file_absent "$TPOS/scratch/merged" "known benign process removes the merged clean unused tree"
for n in ignored dirty untracked unreach kept aclone plain; do
  assert_file_exists "$TPOS/scratch/$n" "known benign process keeps $n"
done

# g3: the CLI ignores the removed env seams; a real sleep cwd still protects
T11="$TEST_TMP/fx11"; new_fixture "$T11"; mkdir -p "$T11/benign/1"; printf 'exit 0\n' > "$T11/nohook.sh"
printf 'node\0benign\0' > "$T11/benign/1/cmdline"; ln -s / "$T11/benign/1/cwd"
( cd "$T11/scratch/merged" && exec sleep 300 ) </dev/null >/dev/null 2>&1 &
T11_SLEEP=$!
poll_until 5 bash -c '[ "$(realpath "/proc/'"$T11_SLEEP"'/cwd" 2>/dev/null)" = "'"$(realpath "$T11/scratch/merged")"'" ]' \
  || fail "T11: sleep cwd did not resolve inside merged worktree"
T11_OUT="$(AUTOPILOT_SAFE_DELETE_PROC_ROOT="$T11/benign" REAP_SCRATCH_PROC="$T11/benign" REAP_SCRATCH_HOOK_AFTER_CLASSIFY="$T11/nohook.sh" REAP_SCRATCH_ASSUME_NO_PRIVATE_ANCESTOR=1 node "$REAPER" --root "$T11/scratch" --repo "$T11/main" --apply --json < /dev/null)"
T11_RC=$?
kill "$T11_SLEEP" 2>/dev/null || true
wait "$T11_SLEEP" 2>/dev/null || true
assert_exit_code "$T11_RC" 0 "T11 real-process CLI apply exits 0"
assert_file_exists "$T11/scratch/merged/f.txt" "CLI ignores REAP_SCRATCH_PROC and env proc root: live sleep cwd still protects"
assert_contains "$T11_OUT" "in_use" "T11 output reports in_use for the live sleep cwd"
T12="$TEST_TMP/fx12"; new_fixture "$T12"; printf 'touch "%s/hook-ran"\n' "$T12" > "$T12/hook.sh"
REAP_SCRATCH_HOOK_AFTER_CLASSIFY="$T12/hook.sh" node "$REAPER" --root "$T12/scratch" --repo "$T12/main" --apply --test-proc-root "$BENIGN" < /dev/null > /dev/null
assert_file_absent "$T12/hook-ran" "CLI never runs REAP_SCRATCH_HOOK_AFTER_CLASSIFY"

finalize_test
