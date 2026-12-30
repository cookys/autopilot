#!/usr/bin/env bash
# scripts/mainline-digest.test.sh — temp git repo fixture with origin/develop.
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIGEST="$REPO_ROOT/scripts/mainline-digest.sh"
export TMPDIR="${TMPDIR:-/tmp}"; export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
fail=0
check() { if [[ "$2" == "$3" ]]; then echo "ok - $1"; else echo "FAIL - $1 (want [$3] got [$2])"; fail=1; fi; }
git() { command git -c user.email=t@t -c user.name=t "$@"; }
mkcommit() { printf '%s\n' "$1" > "$2"; git add "$2"; git commit -qm "$1"; }

git init -q -b develop "$TMP/origin.git" --bare
git clone -q "$TMP/origin.git" "$TMP/work" 2>/dev/null
cd "$TMP/work"
mkcommit base base.txt
git push -q origin develop
git checkout -qb feat/x
mkcommit feat feat.txt
out="$("$DIGEST" 2>&1)"; rc=$?
check "exit 0" "$rc" "0"
check "branch" "$(sed -n 's/^branch=//p' <<<"$out")" "feat/x"
check "clean dirty=0" "$(sed -n 's/^dirty=//p' <<<"$out")" "0"
check "HEAD is sha" "$([[ $(sed -n 's/^HEAD=//p' <<<"$out") =~ ^[0-9a-f]{40}$ ]] && echo yes || echo no)" "yes"
check "behind 0 ahead 1" "$(sed -n 's/^behind_origin\/develop=//p' <<<"$out") $(sed -n 's/^ahead_origin\/develop=//p' <<<"$out")" "0 1"
check "is-ancestor no" "$(sed -n 's/^is-ancestor=//p' <<<"$out")" "no"
check "worktrees 1" "$(sed -n 's/^worktrees=//p' <<<"$out")" "1"
check "unmerged_branches 1" "$(sed -n 's/^unmerged_branches=//p' <<<"$out")" "1"
printf dirty > base.txt
DIGEST_OUT="$("$DIGEST")"
check "dirty=1 after edit" "$(sed -n 's/^dirty=//p' <<<"$DIGEST_OUT")" "1"
cd "$TMP"; "$DIGEST" >/dev/null 2>&1; check "non-repo exits 1" "$?" "1"
# --fetch failure must propagate, with no success digest on stdout.
cd "$TMP/work"; git remote set-url origin "$TMP/nonexistent-origin.git"
fetch_out="$("$DIGEST" --fetch 2>"$TMP/fetch.err")"; fetch_rc=$?
check "fetch failure exits non-zero" "$([[ $fetch_rc -ne 0 ]] && echo yes || echo no)" "yes"
check "fetch failure stderr" "$(grep -q 'fetch failed' "$TMP/fetch.err" && echo yes || echo no)" "yes"
check "fetch failure prints no digest" "$([[ -z "$fetch_out" ]] && echo yes || echo no)" "yes"
# Finding 3: git status failure (bare repo) must exit non-zero with no dirty= digest.
git init -q --bare "$TMP/bare.git"
cd "$TMP/bare.git"; bare_out="$("$DIGEST" 2>"$TMP/bare.err")"; bare_rc=$?
check "bare repo exits non-zero" "$([[ $bare_rc -ne 0 ]] && echo yes || echo no)" "yes"
check "bare repo prints no dirty=" "$(grep -q '^dirty=' <<<"$bare_out" && echo no || echo yes)" "yes"
check "bare repo stderr explains" "$([[ -s "$TMP/bare.err" ]] && echo yes || echo no)" "yes"
# Finding 4: --fetch must update refs/remotes/origin/develop from a stale seed.
git init -q -b develop "$TMP/origin2.git" --bare
git clone -q "$TMP/origin2.git" "$TMP/pusher" 2>/dev/null; cd "$TMP/pusher"
mkcommit base base.txt; git push -q origin develop
git clone -q "$TMP/origin2.git" "$TMP/work2" 2>/dev/null; cd "$TMP/work2"
git checkout -qb feat/y; mkcommit feat feat.txt
cd "$TMP/pusher"; mkcommit second second.txt; git push -q origin develop
# Pre-seed work2's tracking ref at the older (base) commit.
cd "$TMP/work2"; git update-ref refs/remotes/origin/develop "$(git rev-parse HEAD~1)"
git config remote.origin.fetch 'refs/heads/main:refs/remotes/origin/main'
out="$("$DIGEST" --fetch 2>&1)"; rc=$?
check "fetch stale-seed exit 0" "$rc" "0"
check "fetch stale-seed behind 1 ahead 1" "$(sed -n 's/^behind_origin\/develop=//p' <<<"$out") $(sed -n 's/^ahead_origin\/develop=//p' <<<"$out")" "1 1"
# Shadow: a LOCAL branch named origin/develop at base must not shadow the
# remote-tracking ref (remote develop is one commit ahead, sibling of HEAD).
git init -q -b develop "$TMP/origin3.git" --bare
git clone -q "$TMP/origin3.git" "$TMP/pusher3" 2>/dev/null; cd "$TMP/pusher3"
mkcommit base base.txt; git push -q origin develop
mkcommit second second.txt; git push -q origin develop
git clone -q "$TMP/origin3.git" "$TMP/work3" 2>/dev/null; cd "$TMP/work3"
git checkout -qb feat/z HEAD~1; mkcommit feat feat.txt
git branch origin/develop HEAD~1
out="$("$DIGEST" 2>&1)"; rc=$?
check "shadow exit 0" "$rc" "0"
check "shadow behind 1 ahead 1 (remote-tracking)" "$(sed -n 's/^behind_origin\/develop=//p' <<<"$out") $(sed -n 's/^ahead_origin\/develop=//p' <<<"$out")" "1 1"
check "shadow is-ancestor no" "$(sed -n 's/^is-ancestor=//p' <<<"$out")" "no"
check "shadow unmerged_branches 1" "$(sed -n 's/^unmerged_branches=//p' <<<"$out")" "1"
exit "$fail"
