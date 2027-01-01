#!/usr/bin/env bash
# _dispatch_archive_remove must filter the archive commit with the same rules
# as the wrapper commit (compute_scratch_skips / _wt_git junk excludes),
# computed against a throwaway read-tree-HEAD index: cache/build/junk
# untracked paths are skipped (tree still removed, paths reported), an
# untracked file over 20 MiB keeps the tree, and ordinary dirty work archives
# as before. Red on the old code: `git add -A` archived everything.
. "$(dirname "$0")/lib.sh"
SRC="$REPO_ROOT/scripts/dispatch-hetero.sh"
FNS="$TEST_TMP/fns.sh"
: > "$FNS"
for fn in _wt_safe_run _wt_junk_excludes_file _wt_git compute_scratch_skips preserve_committed_in_main_repo _repo_root_common_git_dir _dispatch_archive_remove; do
  awk -v name="$fn" '$0 ~ "^" name "\\(\\) \\{" { inblk=1 } inblk { print } inblk && /^\}/ { exit }' "$SRC" >> "$FNS"
  grep -q "^${fn}()" "$FNS" || fail "extraction: $fn not found in $SRC"
done
. "$FNS"

export HOME="$TEST_TMP/home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$TEST_TMP/gitconfig"
mkdir -p "$HOME"
printf '[user]\n\tname = archive-skip test\n\temail = a@t\n[protocol "file"]\n\tallow = always\n' > "$GIT_CONFIG_GLOBAL"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES WRITE_SCOPE_PATHS WRITE_SCOPE_ARG PROMPT_FILE HETERO_ORIG_STDERR 2>/dev/null || true
SCRATCH_SKIP_ARGS=(); SCRATCH_SKIP_FIELDS=""; SCRATCH_SKIP_ROWS=""; SCRATCH_SKIPS_COMPUTED=0

make_wt() { # <name> → sets MAIN and WT_OUT (called directly, not in $(...))
  MAIN="$TEST_TMP/$1/main"
  git init -q -b develop "$MAIN"
  printf 'base\n' > "$MAIN/base.txt"
  git -C "$MAIN" add base.txt; git -C "$MAIN" commit -q -m base
  WT_OUT="$TEST_TMP/$1/wt"
  git -C "$MAIN" worktree add -q -b "feat/$1" "$WT_OUT"
  REPO_ROOT="$MAIN" MAIN_CHECKOUT="$MAIN" IDENTITY_REPO_ROOT="" CONSUMING_REPO_ROOT=""
}
tree_names() { git -C "$MAIN" ls-tree -r --name-only "$1"; }
show_at() { git -C "$MAIN" show "$1:$2"; }
has_path() { tree_names "$1" | grep -qx "$2"; }

# --- (a) CACHEDIR.TAG dir + build dir: skipped, tree removed, paths reported
make_wt case-a; wt_a="$WT_OUT"
mkdir -p "$wt_a/cache" "$wt_a/dist"
printf 'Signature: 8a477f5978ee40c0730dbd84b48f717d\n' > "$wt_a/cache/CACHEDIR.TAG"
printf 'blob\n' > "$wt_a/cache/blob.bin"; printf 'js\n' > "$wt_a/dist/app.js"
printf 'changed\n' > "$wt_a/base.txt"; printf 'keep\n' > "$wt_a/keep.txt"
_dispatch_archive_remove "$wt_a" case-a 2> "$TEST_TMP/a.err"; rc_a=$?
assert_eq "$rc_a" "0" "(a) archive rc"
assert_eq "$([ -d "$wt_a" ] && echo 1 || echo 0)" "0" "(a) tree removed"
commit_a="$(git -C "$MAIN" rev-parse --verify refs/archive/dispatch/case-a 2>/dev/null || true)"
[ -n "$commit_a" ] || fail "(a) archive ref missing"
assert_eq "$(tree_names "$commit_a" | grep -c '^cache/' || true)" "0" "(a) CACHEDIR.TAG dir not archived"
assert_eq "$(tree_names "$commit_a" | grep -c '^dist/' || true)" "0" "(a) build dir not archived"
assert_eq "$(has_path "$commit_a" keep.txt && echo 1 || echo 0)" "1" "(a) ordinary new file archived"
assert_eq "$(show_at "$commit_a" base.txt)" "changed" "(a) tracked modification archived"
assert_contains "$(cat "$TEST_TMP/a.err")" "archive skipped" "(a) stderr reports skips"
assert_contains "$(cat "$TEST_TMP/a.err")" "cache" "(a) stderr names cache dir"
assert_contains "$(cat "$TEST_TMP/a.err")" "dist" "(a) stderr names build dir"
assert_contains "$(git -C "$MAIN" log -1 --format=%B "$commit_a")" "archive skipped" "(a) commit message lists skips"

# --- (b) 21 MiB untracked file: not archived, tree kept, large_untracked_kept
make_wt case-b; wt_b="$WT_OUT"
truncate -s 21M "$wt_b/big.bin"
printf 'changed\n' > "$wt_b/base.txt"
_dispatch_archive_remove "$wt_b" case-b 2> "$TEST_TMP/b.err"; rc_b=$?
assert_neq "0" "$rc_b" "(b) archive rc nonzero"
assert_eq "${_DISPATCH_REMOVE_REASON:-}" "large_untracked_kept" "(b) reason"
assert_eq "$([ -d "$wt_b" ] && echo 1 || echo 0)" "1" "(b) tree kept"
assert_file_exists "$wt_b/big.bin" "(b) large file still present"
commit_b="$(git -C "$MAIN" rev-parse --verify refs/archive/dispatch/case-b 2>/dev/null || true)"
[ -n "$commit_b" ] || fail "(b) archive ref missing (other changes must still archive)"
assert_eq "$(tree_names "$commit_b" | grep -c '^big\.bin$' || true)" "0" "(b) large file not archived"
assert_eq "$(show_at "$commit_b" base.txt)" "changed" "(b) other changes archived"
assert_contains "$(cat "$TEST_TMP/b.err")" "big.bin" "(b) stderr names large file"
assert_contains "$(cat "$TEST_TMP/b.err")" "22020096" "(b) stderr prints size"

# --- (c) ordinary dirty work: archived, tree removed
make_wt case-c; wt_c="$WT_OUT"
printf 'changed\n' > "$wt_c/base.txt"; printf 'new\n' > "$wt_c/new.txt"
_dispatch_archive_remove "$wt_c" case-c 2> "$TEST_TMP/c.err"; rc_c=$?
assert_eq "$rc_c" "0" "(c) archive rc"
assert_eq "$([ -d "$wt_c" ] && echo 1 || echo 0)" "0" "(c) tree removed"
commit_c="$(git -C "$MAIN" rev-parse --verify refs/archive/dispatch/case-c 2>/dev/null || true)"
[ -n "$commit_c" ] || fail "(c) archive ref missing"
assert_eq "$(has_path "$commit_c" new.txt && echo 1 || echo 0)" "1" "(c) new file archived"
assert_eq "$(show_at "$commit_c" base.txt)" "changed" "(c) modification archived"
assert_eq "$(grep 'archive skipped' "$TEST_TMP/c.err" || true)" "" "(c) no skips reported"

# Tracked edits and deletions under a cache marker must survive the archive.
make_wt case-tracked; wt_tracked="$WT_OUT"
mkdir -p "$wt_tracked/cache"
printf 'old\n' > "$wt_tracked/cache/config"
printf 'delete\n' > "$wt_tracked/cache/deleted"
git -C "$wt_tracked" add cache
git -C "$wt_tracked" commit -q -m 'tracked cache files'
printf 'updated\n' > "$wt_tracked/cache/config"
rm "$wt_tracked/cache/deleted"
printf 'Signature: 8a477f5978ee40c0730dbd84b48f717d\n' > "$wt_tracked/cache/CACHEDIR.TAG"
_dispatch_archive_remove "$wt_tracked" case-tracked 2> "$TEST_TMP/tracked.err"; rc_tracked=$?
assert_eq "$rc_tracked" "0" "tracked cache archive rc"
commit_tracked="$(git -C "$MAIN" rev-parse refs/archive/dispatch/case-tracked)"
assert_eq "$(show_at "$commit_tracked" cache/config)" "updated" "tracked cache edit archived"
assert_eq "$(has_path "$commit_tracked" cache/deleted && echo 1 || echo 0)" "0" "tracked cache deletion archived"

# A large junk tree must be reported once, without exhausting argv.
make_wt case-junk; wt_junk="$WT_OUT"
mkdir -p "$wt_junk/pkg/.target-local/nested/node_modules"
for ((i=0; i<2000; i++)); do
  printf x > "$wt_junk/pkg/.target-local/nested/node_modules/file_${i}_abcdefghijklmnopqrstuvwxyz_abcdefghijklmnopqrstuvwxyz.bin"
done
printf 'keep\n' > "$wt_junk/pkg/keep.txt"
_dispatch_archive_remove "$wt_junk" case-junk 2> "$TEST_TMP/junk.err"; rc_junk=$?
assert_eq "$rc_junk" "0" "large junk tree archive rc"
assert_eq "$([ -d "$wt_junk" ] && echo 1 || echo 0)" "0" "large junk tree removed"
commit_junk="$(git -C "$MAIN" rev-parse --verify refs/archive/dispatch/case-junk 2>/dev/null || true)"
if [ -n "$commit_junk" ]; then
  assert_eq "$(has_path "$commit_junk" pkg/keep.txt && echo 1 || echo 0)" "1" "ordinary sibling archived"
  assert_eq "$(tree_names "$commit_junk" | grep -c '^pkg/.target-local/' || true)" "0" "junk absent from archive"
  assert_contains "$(git -C "$MAIN" log -1 --format=%B "$commit_junk")" 'archive skipped (junk): pkg/.target-local' "junk directory reported"
fi
assert_eq "$(grep -c 'archive skipped (junk):' "$TEST_TMP/junk.err" || true)" "1" "junk collapsed to one report"

# Individual junk files can still make a commit message larger than MAX_ARG_STRLEN.
make_wt case-long-message; wt_long="$WT_OUT"
for ((i=0; i<1800; i++)); do
  printf x > "$wt_long/file_${i}_abcdefghijklmnopqrstuvwxyz_abcdefghijklmnopqrstuvwxyz_abcdefghijklmnopqrstuvwxyz.pyc"
done
_dispatch_archive_remove "$wt_long" case-long-message 2> "$TEST_TMP/long.err"; rc_long=$?
assert_eq "$rc_long" "0" "long skip message archive rc"
commit_long="$(git -C "$MAIN" rev-parse --verify refs/archive/dispatch/case-long-message 2>/dev/null || true)"
if [ -n "$commit_long" ]; then
  message_bytes="$(git -C "$MAIN" log -1 --format=%B "$commit_long" | wc -c)"
  [ "$message_bytes" -gt 131072 ] || fail "long skip message must exceed MAX_ARG_STRLEN"
fi
assert_eq "$([ -d "$wt_long" ] && echo 1 || echo 0)" "0" "long message tree removed"

# Runtime state is junk too: removed with the tree, but listed.
make_wt case-state; wt_state="$WT_OUT"
mkdir -p "$wt_state/.local/state"; printf x > "$wt_state/.local/state/run.log"; printf 'new\n' > "$wt_state/new.txt"
_dispatch_archive_remove "$wt_state" case-state 2> "$TEST_TMP/state.err"; rc_state=$?
assert_eq "$rc_state" "0" "runtime state archive rc"
assert_contains "$(cat "$TEST_TMP/state.err")" "archive skipped (junk): .local" "runtime state listed"

# A failing archive write keeps the tree and says why.
make_wt case-fail; wt_fail="$WT_OUT"
printf 'new\n' > "$wt_fail/new.txt"
git -C "$MAIN" update-ref refs/archive/dispatch/case-fail/blocker HEAD
_dispatch_archive_remove "$wt_fail" case-fail 2> "$TEST_TMP/fail.err"; rc_fail=$?
assert_neq "0" "$rc_fail" "failed archive rc nonzero"
assert_eq "${_DISPATCH_REMOVE_REASON:-}" "archive_failed" "failed archive reason"
assert_file_exists "$wt_fail/new.txt" "failed archive keeps the tree"

# The current run's SCOPE never lifts the archive filter.
make_wt case-scope; wt_scope="$WT_OUT"
truncate -s 21M "$wt_scope/big.bin"
WRITE_SCOPE_ARG="big.bin" _dispatch_archive_remove "$wt_scope" case-scope 2> "$TEST_TMP/scope.err"; rc_scope=$?
assert_neq "0" "$rc_scope" "scoped large file: rc nonzero"
assert_file_exists "$wt_scope/big.bin" "scoped large file: tree kept"

# A newline in a large file's name must not lose the keep decision.
make_wt case-nl; wt_nl="$WT_OUT"
truncate -s 21M "$wt_nl/"$'\n'"big.bin"
_dispatch_archive_remove "$wt_nl" case-nl 2> "$TEST_TMP/nl.err"; rc_nl=$?
assert_neq "0" "$rc_nl" "newline large file: rc nonzero"
assert_eq "${_DISPATCH_REMOVE_REASON:-}" "large_untracked_kept" "newline large file: reason"
assert_file_exists "$wt_nl/"$'\n'"big.bin" "newline large file: tree kept"

finalize_test
