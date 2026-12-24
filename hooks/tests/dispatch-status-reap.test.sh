#!/usr/bin/env bash
# Tests for dispatch-status.js --reap — the manifest reaper (BACKLOG 2026-07-13 (b)):
# scan ${TMPDIR}/autopilot-dispatch-runs manifests, liveness-probe (flock/pid/scope,
# same contract as --run), and reap dead+aged manifests plus their worktrees.
# Worktree removal now goes through scripts/lib/safe-delete.js: merged to remote origin
# develop/main, clean, and unused; kept trees are listed with reasons. Report-only rails
# untouched: a LIVE run is never reaped regardless of age.
. "$(dirname "$0")/lib.sh"
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send dispatch-status.js's reap records into the live runtime log. Point
# it at the test's own temp dir (same pattern as advisory-relay.test.sh).
export XDG_RUNTIME_DIR="$TEST_TMP/xdg-runtime"
mkdir -p "$XDG_RUNTIME_DIR"
unset GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0
export GIT_CONFIG_GLOBAL="$TEST_TMP/gitconfig"
git config --global protocol.file.allow always
git config --global user.name Test
git config --global user.email t@t

STATUS_JS="$REPO_ROOT/scripts/dispatch-status.js"
RUNS="$TEST_TMP/runs"
mkdir -p "$RUNS"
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

NOW=$(date +%s)
OLD=$((NOW - 30 * 86400))

mk_manifest() { # mk_manifest <file> <json>
  printf '%s\n' "$2" > "$RUNS/$1"
}

run_reap() { # run_reap [extra args...] -> __RUN_STDOUT/__RUN_EXIT
  __RUN_STDOUT=$(node "$STATUS_JS" --reap --dir "$RUNS" --days 7 --test-proc-root "$PROC_BENIGN" "$@" 2>"$TEST_TMP/reap.err")
  __RUN_EXIT=$?
  __RUN_STDERR=$(cat "$TEST_TMP/reap.err")
}

# Real linked worktrees with saved history.
REPO="$TEST_TMP/repo"
ORIGIN="$TEST_TMP/origin.git"
git init -q --bare "$ORIGIN"
git -C "$ORIGIN" symbolic-ref HEAD refs/heads/develop
git init -q -b develop "$REPO"
git -C "$REPO" config user.name Test
git -C "$REPO" config user.email t@t
printf 'saved\n' > "$REPO/some-artifact.txt"
git -C "$REPO" add some-artifact.txt
git -C "$REPO" commit -qm base
git -C "$REPO" remote add origin "$ORIGIN"
git -C "$REPO" push -q -u origin develop
make_wt() {
  git -C "$REPO" worktree add -q -b "$1" "$2" HEAD
  printf 'created_at=%s\nschema=1\n' "$OLD" > "$2/.autopilot-worktree"
  : > "$2/.autopilot-worktree.lock"
}
add_wt_manifest() {
  mk_manifest "$1.manifest.json" "{\"schema\":1,\"run_id\":\"$1\",\"worktree\":\"$2\",\"pid\":null,\"started_epoch\":$OLD,\"ended_at\":\"x\",\"ended_epoch\":$OLD}"
}

# --- A: ended + aged manifest → reaped ----------------------------------------
mk_manifest "runA.manifest.json" "{\"schema\":1,\"run_id\":\"runA\",\"role\":\"implementer\",\"runner\":\"codex\",\"model\":\"m\",\"worktree\":null,\"lock_path\":null,\"pid\":null,\"scope_unit\":null,\"started_epoch\":$OLD,\"ended_at\":\"x\",\"ended_epoch\":$OLD,\"final_status\":\"committed\"}"
# --- B: ended + fresh manifest → kept ------------------------------------------
mk_manifest "runB.manifest.json" "{\"schema\":1,\"run_id\":\"runB\",\"role\":\"implementer\",\"runner\":\"codex\",\"model\":\"m\",\"worktree\":null,\"lock_path\":null,\"pid\":null,\"scope_unit\":null,\"started_epoch\":$NOW,\"ended_at\":\"x\",\"ended_epoch\":$NOW,\"final_status\":\"committed\"}"

# --- C: not-ended + lock HELD → skipped_live, never reaped ---------------------
WT_LIVE="$TEST_TMP/wt-live"
mkdir -p "$WT_LIVE"
printf 'created_at=%s\nschema=1\n' "$OLD" > "$WT_LIVE/.autopilot-worktree"
: > "$WT_LIVE/.autopilot-worktree.lock"
mk_manifest "runC.manifest.json" "{\"schema\":1,\"run_id\":\"runC\",\"role\":\"implementer\",\"runner\":\"codex\",\"model\":\"m\",\"worktree\":\"$WT_LIVE\",\"lock_path\":\"$WT_LIVE/.autopilot-worktree.lock\",\"pid\":null,\"scope_unit\":null,\"started_epoch\":$OLD,\"ended_at\":null,\"ended_epoch\":null,\"final_status\":null}"

# --- D: not-ended + dead + aged + marked worktree → both reaped -----------------
WT_DEAD="$TEST_TMP/wt-dead"
make_wt dead "$WT_DEAD"
mk_manifest "runD.manifest.json" "{\"schema\":1,\"run_id\":\"runD\",\"role\":\"implementer\",\"runner\":\"codex\",\"model\":\"m\",\"worktree\":\"$WT_DEAD\",\"lock_path\":\"$WT_DEAD/.autopilot-worktree.lock\",\"pid\":null,\"scope_unit\":null,\"started_epoch\":$OLD,\"ended_at\":null,\"ended_epoch\":null,\"final_status\":null}"

WT_UNMERGED="$TEST_TMP/wt-unmerged"
make_wt unmerged "$WT_UNMERGED"
printf 'local\n' >> "$WT_UNMERGED/some-artifact.txt"
git -C "$WT_UNMERGED" commit -qam local
add_wt_manifest unmerged "$WT_UNMERGED"
WT_DIRTY="$TEST_TMP/wt-dirty"
make_wt dirty "$WT_DIRTY"
printf 'unsaved\n' > "$WT_DIRTY/untracked"
add_wt_manifest dirty "$WT_DIRTY"
BROKEN_REPO="$TEST_TMP/broken-repo"
git init -q "$BROKEN_REPO"
git -C "$BROKEN_REPO" config user.name Test
git -C "$BROKEN_REPO" config user.email t@t
git -C "$BROKEN_REPO" commit -q --allow-empty -m base
WT_UNKNOWN="$TEST_TMP/wt-unknown"
git -C "$BROKEN_REPO" worktree add -q -b broken "$WT_UNKNOWN"
printf 'created_at=%s\nschema=1\n' "$OLD" > "$WT_UNKNOWN/.autopilot-worktree"
: > "$WT_UNKNOWN/.autopilot-worktree.lock"
add_wt_manifest unknown "$WT_UNKNOWN"
rm -rf "$BROKEN_REPO"

# --- F: dead + aged but worktree has NO marker → manifest reaped, wt kept ------
WT_NOMARK="$TEST_TMP/wt-nomark"
mkdir -p "$WT_NOMARK"
: > "$WT_NOMARK/precious.txt"
mk_manifest "runF.manifest.json" "{\"schema\":1,\"run_id\":\"runF\",\"role\":\"implementer\",\"runner\":\"codex\",\"model\":\"m\",\"worktree\":\"$WT_NOMARK\",\"lock_path\":null,\"pid\":null,\"scope_unit\":null,\"started_epoch\":$OLD,\"ended_at\":null,\"ended_epoch\":null,\"final_status\":null}"

# ================= dry-run first: nothing may be deleted =======================
(
  exec 9>"$WT_LIVE/.autopilot-worktree.lock"
  flock -n 9 || exit 97
  run_reap --dry-run
  assert_exit_code "$__RUN_EXIT" 0 "dry-run exit 0"
  assert_contains "$__RUN_STDOUT" '"dry_run": true' "dry-run flagged in JSON"
  assert_file_exists "$RUNS/runA.manifest.json" "dry-run keeps manifest A"
  assert_file_exists "$WT_DEAD/some-artifact.txt" "dry-run keeps dead worktree"

  DRY_RESULT="$__RUN_STDOUT"
  # ================= real reap ==================================================
  run_reap
  assert_exit_code "$__RUN_EXIT" 0 "reap exit 0"
  WT_UNMERGED="$WT_UNMERGED" WT_DIRTY="$WT_DIRTY" WT_UNKNOWN="$WT_UNKNOWN" DRY_RESULT="$DRY_RESULT" REAL_RESULT="$__RUN_STDOUT" node -e '
    const a = JSON.parse(process.env.DRY_RESULT), b = JSON.parse(process.env.REAL_RESULT);
    for (const k of ["reaped_worktrees", "kept_worktrees"]) {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) process.exit(1);
    }
    for (const [p, why] of [[process.env.WT_UNMERGED,"not_merged"], [process.env.WT_DIRTY,"dirty"], [process.env.WT_UNKNOWN,"parent_repo_missing"]]) {
      if (!b.kept_worktrees.some(x => x.path === p && Array.isArray(x.reasons) && x.reasons.includes(why))) process.exit(1);
    }
  '
  assert_exit_code "$?" 0 "dry-run matches real results and reports reasons"
  assert_file_exists "$RUNS/unmerged.manifest.json" "unmerged manifest kept"
  assert_file_exists "$RUNS/dirty.manifest.json" "dirty manifest kept"
  assert_file_exists "$RUNS/unknown.manifest.json" "unknown manifest kept"
  assert_file_exists "$WT_UNMERGED/some-artifact.txt" "unmerged worktree kept"
  assert_file_exists "$WT_DIRTY/untracked" "dirty worktree kept"
  assert_file_exists "$WT_UNKNOWN/.autopilot-worktree" "unknown worktree kept"


  assert_file_absent "$RUNS/runA.manifest.json" "A: ended+aged manifest reaped"
  assert_file_exists "$RUNS/runB.manifest.json" "B: ended+fresh manifest kept"
  assert_contains "$__RUN_STDOUT" '"skipped_fresh"' "skipped_fresh reported"

  assert_file_exists "$RUNS/runC.manifest.json" "C: live run manifest kept"
  assert_file_exists "$WT_LIVE/.autopilot-worktree" "C: live worktree kept"
  assert_contains "$__RUN_STDOUT" '"skipped_live"' "skipped_live reported"

  assert_file_absent "$RUNS/runD.manifest.json" "D: dead+aged manifest reaped"
  assert_file_absent "$WT_DEAD" "D: dead marked worktree removed"

  assert_file_absent "$RUNS/runF.manifest.json" "F: dead+aged manifest reaped (no marker)"
  assert_file_exists "$WT_NOMARK/precious.txt" "F: unmarked worktree NEVER removed"

  # counters/lists in JSON
  assert_contains "$__RUN_STDOUT" '"reaped_manifests"' "reaped_manifests key"
  assert_contains "$__RUN_STDOUT" '"reaped_worktrees"' "reaped_worktrees key"

  # write per-subshell results out for finalize (subshell loses counters)
  echo "$__TEST_PASS_COUNT" > "$TEST_TMP/subshell-pass"
  printf '%s\n' "${__TEST_FAIL_MSGS[@]:-}" > "$TEST_TMP/subshell-fail"
)
rc=$?
if [ "$rc" -eq 97 ]; then
  fail "could not hold flock for live-run simulation"
else
  # merge subshell assertion bookkeeping back into this shell
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + $(cat "$TEST_TMP/subshell-pass" 2>/dev/null || echo 0)))
  while IFS= read -r line; do
    [ -n "$line" ] && __TEST_FAIL_MSGS+=("$line")
  done < "$TEST_TMP/subshell-fail"
fi

# --- G: marker present but lock file MISSING → probeLock 'n/a' is an unknown, ---
# never a deletion authorization (gpt-5.5 R1 Major): manifest reaped, wt kept.
WT_NOLOCK="$TEST_TMP/wt-nolock"
mkdir -p "$WT_NOLOCK"
printf 'created_at=%s\nschema=1\n' "$OLD" > "$WT_NOLOCK/.autopilot-worktree"
: > "$WT_NOLOCK/artifact.txt"
bash -c ':' & DEAD_PID=$!
wait "$DEAD_PID" 2>/dev/null
mk_manifest "runG.manifest.json" "{\"schema\":1,\"run_id\":\"runG\",\"role\":\"implementer\",\"runner\":\"codex\",\"model\":\"m\",\"worktree\":\"$WT_NOLOCK\",\"lock_path\":null,\"pid\":$DEAD_PID,\"scope_unit\":null,\"started_epoch\":$OLD,\"ended_at\":null,\"ended_epoch\":null,\"final_status\":null}"
run_reap
assert_exit_code "$__RUN_EXIT" 0 "G: reap exit 0"
assert_file_absent "$RUNS/runG.manifest.json" "G: dead+aged manifest reaped"
assert_file_exists "$WT_NOLOCK/artifact.txt" "G: lock-missing (n/a) worktree NEVER removed"

# --- H: worktree delete ERRORS → manifest KEPT for a later retry (gpt-5.5 R2) --
test_wt_removal_failure_keeps_manifest() {
  local wt_stuck="$TEST_TMP/wt-stuck"
  make_wt stuck "$wt_stuck"
  chmod a-w "$wt_stuck"   # unlink of children now EACCES → rmSync throws
  mk_manifest "runH.manifest.json" "{\"schema\":1,\"run_id\":\"runH\",\"role\":\"implementer\",\"runner\":\"codex\",\"model\":\"m\",\"worktree\":\"$wt_stuck\",\"lock_path\":\"$wt_stuck/.autopilot-worktree.lock\",\"pid\":null,\"scope_unit\":null,\"started_epoch\":$OLD,\"ended_at\":null,\"ended_epoch\":null,\"final_status\":null}"
  run_reap
  chmod u+w "$wt_stuck"   # restore so TEST_TMP EXIT cleanup can remove it
  assert_exit_code "$__RUN_EXIT" 0 "H: reap exit 0"
  assert_file_exists "$RUNS/runH.manifest.json" "H: manifest KEPT when worktree delete errors"
  assert_contains "$__RUN_STDOUT" '"worktree:' "H: worktree error recorded in errors[]"
  rm -f "$RUNS/runH.manifest.json"
}
if [ "$(id -u)" -ne 0 ]; then
  test_wt_removal_failure_keeps_manifest
fi

# A fake process table with an unreadable pid: the safe-delete rule treats it as use_unknown.
WT_PROC="$TEST_TMP/wt-proc"
make_wt proc "$WT_PROC"
add_wt_manifest proc "$WT_PROC"
PROC_DIR="$TEST_TMP/proc-unreadable"
mkdir -p "$PROC_DIR/77"
printf 'EACCES\n' > "$PROC_DIR/77/cwd.err"
printf 'node\0test\0' > "$PROC_DIR/77/cmdline"
PROC_RESULT=$(AUTOPILOT_SAFE_DELETE_PROC_ROOT="$PROC_BENIGN" node "$STATUS_JS" --reap --dir "$RUNS" --days 7 --test-proc-root "$PROC_DIR" 2>"$TEST_TMP/proc-reap.err")
assert_exit_code "$?" 0 "unavailable process table reap exit 0"
WT_PROC="$WT_PROC" PROC_RESULT="$PROC_RESULT" node -e '
  const result = JSON.parse(process.env.PROC_RESULT);
  if (!result.kept_worktrees.some(x => x.path === process.env.WT_PROC && Array.isArray(x.reasons) && x.reasons.includes("use_unknown"))) process.exit(1);
  if (!(result.blocked_only_by_unreadable >= 1)) process.exit(2);
'
assert_exit_code "$?" 0 "unavailable process table reported"
assert_file_exists "$WT_PROC/some-artifact.txt" "unavailable process table keeps worktree"
assert_file_exists "$RUNS/proc.manifest.json" "unavailable process table keeps manifest"
rm -f "$RUNS/proc.manifest.json"

# A marked subdirectory of a clean repository is not itself a worktree.
OUTER="$TEST_TMP/outer"
git init -q "$OUTER"
git -C "$OUTER" config user.name Test
git -C "$OUTER" config user.email t@t
printf 'tmp/\n' > "$OUTER/.gitignore"
git -C "$OUTER" add .gitignore
git -C "$OUTER" commit -qm base
git -C "$OUTER" update-ref refs/remotes/origin/develop HEAD
WT_NESTED="$OUTER/tmp/wt1"
mkdir -p "$WT_NESTED"
printf 'created_at=%s\nschema=1\n' "$OLD" > "$WT_NESTED/.autopilot-worktree"
: > "$WT_NESTED/.autopilot-worktree.lock"
printf 'unsaved\n' > "$WT_NESTED/untracked"
add_wt_manifest nested "$WT_NESTED"
run_reap
assert_exit_code "$__RUN_EXIT" 0 "nested non-worktree reap exit 0"
WT_NESTED="$WT_NESTED" REAP_RESULT="$__RUN_STDOUT" node -e '
  const result = JSON.parse(process.env.REAP_RESULT);
  if (!result.kept_worktrees.some(x => x.path === process.env.WT_NESTED && Array.isArray(x.reasons) && x.reasons.includes("git_metadata_missing"))) process.exit(1);
'
assert_exit_code "$?" 0 "nested non-worktree reported git_metadata_missing"
assert_file_exists "$WT_NESTED" "nested directory kept"
assert_file_exists "$WT_NESTED/untracked" "nested unsaved file kept"
rm -f "$RUNS/nested.manifest.json"

# --- unparseable manifest is skipped with an error entry, not deleted ----------
printf 'not json' > "$RUNS/junk.manifest.json"
touch -d "30 days ago" "$RUNS/junk.manifest.json"
run_reap
assert_exit_code "$__RUN_EXIT" 0 "reap with junk exit 0"
assert_file_exists "$RUNS/junk.manifest.json" "unparseable manifest not deleted"
assert_contains "$__RUN_STDOUT" '"errors"' "errors key present"

# --- absent dir → clean empty result -------------------------------------------
__RUN_STDOUT=$(node "$STATUS_JS" --reap --dir "$TEST_TMP/absent-runs" --days 7 2>&1)
assert_exit_code $? 0 "absent dir exit 0"
assert_contains "$__RUN_STDOUT" '"scanned": 0' "absent dir scanned 0"


# --- manifest retention is independent of the shared deletion judgment -----------
WT_UNMARKED_DIRTY="$TEST_TMP/wt-unmarked-dirty"
git -C "$REPO" worktree add -q -b unmarked-dirty "$WT_UNMARKED_DIRTY" HEAD
printf 'unsaved\n' > "$WT_UNMARKED_DIRTY/untracked"
mk_manifest "unmarkeddirty.manifest.json" "{\"schema\":1,\"run_id\":\"unmarkeddirty\",\"worktree\":\"$WT_UNMARKED_DIRTY\",\"started_epoch\":$OLD,\"ended_at\":\"x\",\"ended_epoch\":$OLD}"
run_reap
assert_exit_code "$__RUN_EXIT" 0 "unmarked dirty checkpoint reap exit 0"
assert_file_absent "$RUNS/unmarkeddirty.manifest.json" "unmarked dirty checkout manifest still retires"
assert_file_exists "$WT_UNMARKED_DIRTY/untracked" "unmarked dirty checkout kept untouched"
rm -f "$RUNS/unmarkeddirty.manifest.json"

WT_NOGIT="$TEST_TMP/wt-nogit-meta"
mkdir -p "$WT_NOGIT"
printf 'created_at=%s\nschema=1\n' "$OLD" > "$WT_NOGIT/.autopilot-worktree"
: > "$WT_NOGIT/.autopilot-worktree.lock"
printf 'keep\n' > "$WT_NOGIT/precious"
mk_manifest "nogitmeta.manifest.json" "{\"schema\":1,\"run_id\":\"nogitmeta\",\"worktree\":\"$WT_NOGIT\",\"started_epoch\":$OLD,\"ended_at\":\"x\",\"ended_epoch\":$OLD}"
run_reap
assert_exit_code "$__RUN_EXIT" 0 "marked free-lock no-git reap exit 0"
assert_file_exists "$RUNS/nogitmeta.manifest.json" "marked free-lock no-git manifest retained for retry"
assert_file_exists "$WT_NOGIT/precious" "marked free-lock no-git dir kept"
WT_NOGIT="$WT_NOGIT" REAP_RESULT="$__RUN_STDOUT" node -e '
  const r = JSON.parse(process.env.REAP_RESULT);
  if (!r.kept_worktrees.some(x => x.path === process.env.WT_NOGIT
      && Array.isArray(x.reasons) && x.reasons.includes("git_metadata_missing"))) process.exit(1);
'
assert_exit_code "$?" 0 "marked free-lock no-git reports git_metadata_missing"
rm -f "$RUNS/nogitmeta.manifest.json"

# --- failed deletion-time recheck is reported as a kept worktree with reasons ------
WT_RECHECK="$TEST_TMP/wt-recheck"
make_wt recheck "$WT_RECHECK"
add_wt_manifest recheck "$WT_RECHECK"
REAL_GIT="$(command -v git)"
WRAPDIR="$TEST_TMP/recheck-bin"
mkdir -p "$WRAPDIR"
cat > "$WRAPDIR/git" <<EOF
#!/bin/sh
"$REAL_GIT" "\$@"
rc=\$?
trigger=0
for a in "\$@"; do
  case "\$a" in *refs/heads/develop*) trigger=1 ;; esac
done
if [ "\$trigger" = 1 ] && [ ! -e "$TEST_TMP/recheck-done" ]; then
  : > "$TEST_TMP/recheck-done"
  printf 'late unsaved\n' > "$WT_RECHECK/late.txt"
fi
exit \$rc
EOF
chmod +x "$WRAPDIR/git"
RECHECK_RESULT=$(PATH="$WRAPDIR:$PATH" node "$STATUS_JS" --reap --dir "$RUNS" --days 7 2>"$TEST_TMP/recheck.err")
assert_exit_code "$?" 0 "late dirty recheck reap exit 0"
WT_RECHECK="$WT_RECHECK" RECHECK_RESULT="$RECHECK_RESULT" node -e '
  const r = JSON.parse(process.env.RECHECK_RESULT);
  const kept = r.kept_worktrees.find(x => x.path === process.env.WT_RECHECK);
  if (!kept || !Array.isArray(kept.reasons) || !kept.reasons.includes("dirty")) process.exit(1);
  if (r.errors.some(e => String(e.error || "").includes("worktree:"))) process.exit(2);
'
assert_exit_code "$?" 0 "late dirty recheck lists kept reasons, not remove_failed"
assert_file_exists "$WT_RECHECK/late.txt" "late dirty worktree preserved"
assert_file_exists "$RUNS/recheck.manifest.json" "late dirty manifest retained"
rm -f "$RUNS/recheck.manifest.json"

# --- H: a worktree whose removal fails mid-way is partial_removal: recorded
# as failed with the path and the underlying error, never skipped like an
# untouched refusal. The 555 dir makes git worktree remove fail mid-way. ---
WT_PARTIAL="$TEST_TMP/wt-partial"
make_wt partial "$WT_PARTIAL"
add_wt_manifest partial "$WT_PARTIAL"
chmod 555 "$WT_PARTIAL"
run_reap
assert_exit_code "$__RUN_EXIT" 0 "partial removal reap exit 0"
chmod 755 "$WT_PARTIAL"
assert_file_exists "$WT_PARTIAL" "partial removal keeps the directory"
WT_PARTIAL="$WT_PARTIAL" REAL_RESULT="$__RUN_STDOUT" node -e '
  const r = JSON.parse(process.env.REAL_RESULT);
  const errs = (r.errors || []).filter((e) => String(e.error || "").includes("partial_removal") && String(e.error || "").includes(process.env.WT_PARTIAL));
  if (errs.length !== 1) process.exit(1);
  if ((r.kept_worktrees || []).some((k) => k.path === process.env.WT_PARTIAL)) process.exit(2);
'
assert_exit_code "$?" 0 "partial removal recorded as failed with path and error, not skipped"
rm -f "$RUNS/partial.manifest.json"

# negative control: fold the partial branch away and the record degrades to
# a plain keep-with-reasons skip, so the assertion above goes red. The mutant
# copy must live in scripts/ so the script's relative requires still resolve.
PMUT="$REPO_ROOT/scripts/dispatch-status-partial-mut.test-tmp.js"
sed_mutant "$STATUS_JS" "$PMUT" "s#.*const partial = Array.isArray(deleted.reasons) && deleted.reasons.includes('partial_removal');.*#          const partial = false;#"
WT_PARTIAL_MUT="$TEST_TMP/wt-partial-mut"
make_wt partialmut "$WT_PARTIAL_MUT"
add_wt_manifest partialmut "$WT_PARTIAL_MUT"
chmod 555 "$WT_PARTIAL_MUT"
MUT_RESULT=$(node "$PMUT" --reap --dir "$RUNS" --days 7 --test-proc-root "$PROC_BENIGN" 2>"$TEST_TMP/pmut.err" || printf '{}')
rm -f "$PMUT"
chmod 755 "$WT_PARTIAL_MUT"
WT_PARTIAL_MUT="$WT_PARTIAL_MUT" MUT_RESULT="$MUT_RESULT" node -e '
  const r = JSON.parse(process.env.MUT_RESULT);
  if (!(r.kept_worktrees || []).some((k) => k.path === process.env.WT_PARTIAL_MUT)) process.exit(1);
  if ((r.errors || []).some((e) => String(e.error || "").includes("partial_removal"))) process.exit(2);
'
assert_exit_code "$?" 0 "negative control: partial-fold mutant degrades the record to a skip"
rm -f "$RUNS/partialmut.manifest.json"

finalize_test
