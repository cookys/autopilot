#!/usr/bin/env bash
# check-public-push.sh — public-push gate: refuse a head whose history or diff
# carries private-only guard files.
#
# A private branch (default: fleet-release) accumulates commits that touch guard
# files — the seat read-guards, the seat-tool allowlist and their same-named
# mirrors under platforms/. Pushing any of those commits to a public repo leaks
# the private layer. This gate derives the forbidden commit set mechanically
# from the private branch (no per-commit list is ever hardcoded) and checks the
# head you are about to push.
#
# Two checks — either failing exits 1, naming the failed check and the offending
# commits / file names on stderr:
#   1. ancestry — `git rev-list --no-merges <public-ref>..<private-ref> -- <guard globs>`
#      lists the private-only commits that touched a guard file; if ANY of them is
#      an ancestor of <head>, the push would ship that commit object even when the
#      head tree looks clean (a later revert of the file does not un-push the
#      commit) -> fail.
#   2. diff — `git diff --name-only <public-ref>...<head> -- <guard globs>`; any
#      guard file changed on the head side since the fork from the public ref ->
#      fail.
#
# Guard files: the GUARD_GLOBS array of git pathspec globs below, appendable with
# repeated `--path <glob>`. Git default pathspec `*` crosses `/`, so the
# platforms/ globs catch the same-named mirrors at any depth.
#
# Usage:
#   check-public-push.sh --head <commit> [--public-ref origin/develop]
#                        [--private-ref fleet-release] [--repo <path>]
#                        [--path <glob>]...
#
# Exit: 0 = both checks pass. 1 = a check failed (details on stderr). 2 = usage
#       error, or the head/public/private ref does not resolve, or git itself
#       failed — an unresolvable ref is NEVER treated as pass.
#
# Test: scripts/check-public-push.test.sh (temp repo, fake refs, fake guard files).

set -uo pipefail

HEAD_REF=""
PUBLIC_REF="origin/develop"
PRIVATE_REF="fleet-release"
REPO="$(pwd)"
GUARD_GLOBS=(
  "hooks/claude-home-read-guard*"
  "hooks/lib/seat-tool-allowlist.json"
  "platforms/*/claude-home-read-guard*"
  "platforms/*/seat-tool-allowlist.json"
)

die2() { echo "check-public-push: $*" >&2; exit 2; }

usage() { sed -n '2,34p' "$0"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --head)         shift; [ $# -ge 1 ] || die2 "--head needs a value"; HEAD_REF="$1" ;;
    --public-ref)   shift; [ $# -ge 1 ] || die2 "--public-ref needs a value"; PUBLIC_REF="$1" ;;
    --private-ref)  shift; [ $# -ge 1 ] || die2 "--private-ref needs a value"; PRIVATE_REF="$1" ;;
    --repo)         shift; [ $# -ge 1 ] || die2 "--repo needs a value"; REPO="$1" ;;
    --path)         shift; [ $# -ge 1 ] || die2 "--path needs a value"; GUARD_GLOBS+=("$1") ;;
    -h|--help)      usage; exit 0 ;;
    *)              die2 "unknown arg: $1" ;;
  esac
  shift
done

[ -n "$HEAD_REF" ] || { usage >&2; die2 "--head is required"; }

# Resolve a ref-ish to a commit sha; unresolvable -> exit 2 (never a pass).
if ! HEAD_SHA="$(git -C "$REPO" rev-parse --verify --quiet "${HEAD_REF}^{commit}" 2>/dev/null)"; then
  die2 "cannot resolve head ref '$HEAD_REF' in repo '$REPO' (unresolvable is exit 2, never a pass)"
fi
if ! PUBLIC_SHA="$(git -C "$REPO" rev-parse --verify --quiet "${PUBLIC_REF}^{commit}" 2>/dev/null)"; then
  die2 "cannot resolve public ref '$PUBLIC_REF' in repo '$REPO' (unresolvable is exit 2, never a pass)"
fi
if ! PRIVATE_SHA="$(git -C "$REPO" rev-parse --verify --quiet "${PRIVATE_REF}^{commit}" 2>/dev/null)"; then
  die2 "cannot resolve private ref '$PRIVATE_REF' in repo '$REPO' (unresolvable is exit 2, never a pass)"
fi

# Check 1: private-only guard commits, any of them an ancestor of head.
if ! GUARD_COMMITS="$(git -C "$REPO" rev-list --no-merges "${PUBLIC_SHA}..${PRIVATE_SHA}" -- "${GUARD_GLOBS[@]}")"; then
  die2 "git rev-list failed for range ${PUBLIC_SHA}..${PRIVATE_SHA}"
fi
BAD_ANCESTORS=()
if [ -n "$GUARD_COMMITS" ]; then
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    rc=0
    git -C "$REPO" merge-base --is-ancestor "$c" "$HEAD_SHA" || rc=$?
    if [ "$rc" -eq 0 ]; then
      BAD_ANCESTORS+=("$c")
    elif [ "$rc" -gt 1 ]; then
      die2 "merge-base --is-ancestor failed (rc=$rc) for commit $c"
    fi
  done <<< "$GUARD_COMMITS"
fi

# Check 2: guard files changed on the head side since the fork from the public ref.
if ! GUARD_DIFF="$(git -C "$REPO" diff --name-only "${PUBLIC_SHA}...${HEAD_SHA}" -- "${GUARD_GLOBS[@]}")"; then
  die2 "git diff failed for range ${PUBLIC_SHA}...${HEAD_SHA}"
fi

rc=0
if [ "${#BAD_ANCESTORS[@]}" -gt 0 ]; then
  rc=1
  echo "check-public-push: FAIL [ancestry] ${#BAD_ANCESTORS[@]} private-only guard commit(s) from ${PUBLIC_SHA}..${PRIVATE_SHA} are ancestors of head $HEAD_SHA (the push would ship them):" >&2
  printf '  %s\n' "${BAD_ANCESTORS[@]}" >&2
fi
if [ -n "$GUARD_DIFF" ]; then
  rc=1
  echo "check-public-push: FAIL [diff] guard file(s) changed relative to public ref $PUBLIC_SHA:" >&2
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    printf '  %s\n' "$f" >&2
  done <<< "$GUARD_DIFF"
fi

if [ "$rc" -eq 0 ]; then
  echo "check-public-push: ok: head $HEAD_SHA clear of guard files (public $PUBLIC_SHA, private $PRIVATE_SHA)"
fi
exit "$rc"
