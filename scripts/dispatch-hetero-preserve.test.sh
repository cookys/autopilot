#!/usr/bin/env bash
# Test preserve_committed_in_main_repo (Fleet-Task 01MAW5KDN37R35MB6QM8S6RJ79)
# in dispatch-hetero.sh: before _dispatch_archive_remove removes a worktree, the
# archived commit must be provably readable in the MAIN repo — verified in place
# when the main repo shares the tree's common dir, otherwise fetched (file
# transport only, no remote is ever pushed) into a local
# refs/autopilot-preserved/<sha> of the main repo and verified there. Any failure
# keeps the tree and sets _DISPATCH_REMOVE_REASON=commit_unreadable_in_main_repo.
#
# Red on the old code: preserve_committed_in_main_repo does not exist, so the
# extraction below fails. All repos are mktemp -d sandboxes under TMPDIR; live
# config and credentials are never read (isolated HOME + GIT_CONFIG_GLOBAL).
set -u
cd "$(dirname "$0")/.." || exit 1
SRC="scripts/dispatch-hetero.sh"
TEST_ROOT="$(mktemp -d)" || exit 1
trap 'rm -rf "$TEST_ROOT"' EXIT

fail=0
check() { # description expected actual
  if [ "$2" != "$3" ]; then echo "FAIL: $1 — expected [$2], got [$3]"; fail=1; fi
}

# --- extraction (red on the old code: the function is absent) -----------------
awk '/^preserve_committed_in_main_repo\(\) \{/,/^\}/' "$SRC" > "$TEST_ROOT/preserve.sh"
grep -q '^preserve_committed_in_main_repo' "$TEST_ROOT/preserve.sh" || { echo "FAIL: preserve_committed_in_main_repo not found in $SRC"; exit 1; }
awk '/^_repo_root_common_git_dir\(\) \{/,/^\}/' "$SRC" >> "$TEST_ROOT/preserve.sh"
grep -q '^_repo_root_common_git_dir' "$TEST_ROOT/preserve.sh" || { echo "FAIL: _repo_root_common_git_dir not found in $SRC"; exit 1; }

# The wiring: _dispatch_archive_remove calls the preserve step between writing
# the archive ref and `worktree remove --force`, and the function crosses into
# the detached closeout child through the declare -f list.
body="$(awk '/^_dispatch_archive_remove\(\) \{/,/^\}/' "$SRC")"
grep -q 'preserve_committed_in_main_repo "$wt" "$commit" "$ref" "$common" || return 1' <<<"$body" \
  || { echo "FAIL: _dispatch_archive_remove does not call preserve_committed_in_main_repo"; fail=1; }
grep -q 'worktree remove --force' <<<"$body" || { echo "FAIL: _dispatch_archive_remove lost its worktree remove"; fail=1; }
preserve_at="$(grep -n 'preserve_committed_in_main_repo "$wt"' <<<"$body" | head -1 | cut -d: -f1)"
remove_at="$(grep -n 'worktree remove --force' <<<"$body" | head -1 | cut -d: -f1)"
[ -n "$preserve_at" ] && [ -n "$remove_at" ] && [ "$preserve_at" -lt "$remove_at" ] \
  || { echo "FAIL: preserve step must run BEFORE worktree remove --force"; fail=1; }
grep -q '_dispatch_archive_remove preserve_committed_in_main_repo _dispatch_drop_inflight' "$SRC" \
  || { echo "FAIL: preserve_committed_in_main_repo missing from the declare -f carry list"; fail=1; }
# shellcheck source=/dev/null
. "$TEST_ROOT/preserve.sh"

# --- sandbox ------------------------------------------------------------------
export HOME="$TEST_ROOT/home"
mkdir -p "$HOME"
GIT_CONFIG_GLOBAL="$TEST_ROOT/gitconfig"
GIT_CONFIG_NOSYSTEM=1
printf '[user]\n\tname = preserve test\n\temail = p@t\n[protocol "file"]\n\tallow = always\n' > "$GIT_CONFIG_GLOBAL"
export GIT_CONFIG_GLOBAL GIT_CONFIG_NOSYSTEM
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY 2>/dev/null || true

REASON=commit_unreadable_in_main_repo
DISPATCH_RUN_ID="testrun01"
base="$TEST_ROOT/base"
main="$base/main"
clone="$base/wt-clone"
wt="$base/wt"
mkdir -p "$main" "$clone"
git init -q "$main"
git -C "$main" commit -q --allow-empty -m base
git clone -q "$main" "$clone" 2>/dev/null
git -C "$clone" worktree add -q -b feat/wtwork "$wt"
fs=$wt/preserved.txt
printf 'preserved\n' > "$fs"
git -C "$wt" add preserved.txt
git -C "$wt" commit -q -m "commit that must survive the tree removal"
sha="$(git -C "$wt" rev-parse HEAD)"
wt_common="$(git -C "$wt" rev-parse --path-format=absolute --git-common-dir)"
ref="refs/archive/dispatch/$DISPATCH_RUN_ID"
git -C "$wt" update-ref "$ref" "$sha"
# the archive ref must NOT exist in the main repo before the preserve step
check "main has no archive ref yet" "" "$(git -C "$main" rev-parse --verify "$ref" 2>/dev/null || true)"
check "main has no preserved ref yet" "" "$(git -C "$main" rev-parse --verify "refs/autopilot-preserved/${sha}^{commit}" 2>/dev/null || true)"

# --- case 1: separate clones — fetch + verify into the main repo --------------
REPO_ROOT="$main" MAIN_CHECKOUT="$clone" IDENTITY_REPO_ROOT="" CONSUMING_REPO_ROOT=""
_DISPATCH_REMOVE_REASON=""
preserve_committed_in_main_repo "$wt" "$sha" "$ref" "$wt_common"; rc=$?
check "separate-clones rc" "0" "$rc"
check "main cat-file -t" "commit" "$(git -C "$main" cat-file -t "$sha" 2>/dev/null || echo missing)"
check "main preserved ref resolves to the sha" "$sha" \
  "$(git -C "$main" rev-parse --verify "refs/autopilot-preserved/${sha}^{commit}" 2>/dev/null || true)"
# only the archive ref was pulled in: no heads or remote refs touched in the
# main repo — exactly one heads ref (the original branch) plus the preserved ref
check "main heads untouched" "1" "$(git -C "$main" for-each-ref --format='%(refname)' 'refs/heads/' | wc -l | tr -d ' ')"
check "main only non-heads ref is the preserved one" \
  "" \
  "$(git -C "$main" for-each-ref --format='%(refname)' ':(exclude)refs/heads/' | grep -v "^refs/autopilot-preserved/${sha}$" || true)"

# --- case 2: same common dir — verify in place, no fetch -----------------------
REPO_ROOT="" MAIN_CHECKOUT="$clone" IDENTITY_REPO_ROOT="" CONSUMING_REPO_ROOT=""
preserve_committed_in_main_repo "$wt" "$sha" "$ref" "$wt_common"; rc=$?
check "same-common rc" "0" "$rc"
check "same-common kept the ref" "$sha" "$(git -C "$clone" rev-parse --verify "$ref" 2>/dev/null || true)"
check "same-common created no preserved ref" "" \
  "$(git -C "$clone" rev-parse --verify "refs/autopilot-preserved/${sha}^{commit}" 2>/dev/null || true)"

# --- case 3: negative — the commit is not readable in the main repo ------------
# The archive ref resolves in the tree, but the sha it must carry does not exist
# anywhere in the main repo (the "cleaned before it was stored in main" shape):
# the fetch cannot produce <sha> and the in-main verification must fail closed.
bogus="ffffffffffffffffffffffffffffffffffffffff"
REPO_ROOT="$main" MAIN_CHECKOUT="$clone" IDENTITY_REPO_ROOT="" CONSUMING_REPO_ROOT=""
_DISPATCH_REMOVE_REASON=""
preserve_committed_in_main_repo "$wt" "$bogus" "$ref" "$wt_common"; rc=$?
check "unreadable-sha rc" "1" "$rc"
check "unreadable-sha reason" "$REASON" "${_DISPATCH_REMOVE_REASON:-}"
check "unreadable-sha main cat-file" "" "$(git -C "$main" cat-file -t "$bogus" 2>/dev/null || true)"
# the tree is KEPT: nothing was removed
check "tree still present" "1" "$([ -d "$wt" ] && echo 1 || echo 0)"

# --- case 4: no main repo resolvable at all ------------------------------------
REPO_ROOT="" MAIN_CHECKOUT="" IDENTITY_REPO_ROOT="" CONSUMING_REPO_ROOT=""
_DISPATCH_REMOVE_REASON=""
preserve_committed_in_main_repo "$wt" "$sha" "$ref" "$wt_common"; rc=$?
check "no-main rc" "1" "$rc"
check "no-main reason" "$REASON" "${_DISPATCH_REMOVE_REASON:-}"
check "no-main: tree kept" "1" "$([ -d "$wt" ] && echo 1 || echo 0)"

# --- case 5: inherited object-store env must not fool the verification ---------
# GIT_OBJECT_DIRECTORY / GIT_ALTERNATE_OBJECT_DIRECTORIES pointing at the
# disposable tree's object store would let an unguarded fetch/verify "succeed"
# against objects outside the main repo; the preserve step clears both, so a
# fresh commit must land in the MAIN repo's OWN object store.
printf 'second\n' > "$wt/second.txt"
git -C "$wt" add second.txt
git -C "$wt" commit -q -m "second commit that must survive too"
sha2="$(git -C "$wt" rev-parse HEAD)"
git -C "$wt" update-ref "$ref" "$sha2"
REPO_ROOT="$main" MAIN_CHECKOUT="" IDENTITY_REPO_ROOT="" CONSUMING_REPO_ROOT=""
export GIT_OBJECT_DIRECTORY="$wt_common/objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$wt_common/objects"
_DISPATCH_REMOVE_REASON=""
preserve_committed_in_main_repo "$wt" "$sha2" "$ref" "$wt_common"; rc=$?
unset GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
check "inherited-object-store rc" "0" "$rc"
check "inherited-object-store: main OWN store has the commit" "commit" \
  "$(env -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES git -C "$main" cat-file -t "$sha2" 2>/dev/null || echo missing)"

if [ "$fail" -eq 0 ]; then echo "PASS: dispatch-hetero preserve_committed_in_main_repo"; fi
exit "$fail"
