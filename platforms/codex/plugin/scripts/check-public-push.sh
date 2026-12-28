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
# All path-bearing git commands run at the resolved work-tree root, so a call
# from a subdirectory (no --repo) checks the same paths as a call from the top.
#
# Two checks — either failing exits 1, naming the failed check and the offending
# commits / file names on stderr:
#   1. ancestry — `git rev-list --no-merges --full-history <public-ref>..<private-ref>
#      -- <guard globs>` lists the private-only commits that touched a guard file;
#      if ANY of them is an ancestor of <head>, the push would ship that commit
#      object even when the head tree looks clean (a later revert of the file does
#      not un-push the commit). --full-history: default path simplification would
#      omit a side branch that touched and reverted a guard file before its merge.
#      --no-merges skips merge commits, so EVERY merge in the range is scanned
#      separately with its COMBINED diff (`git diff-tree --cc`: the files the
#      resolution changed vs ALL parents, empty when the result matches any
#      parent); a merge whose combined diff touches a guard file joins the
#      forbidden set, because a guard change can live only in the resolution
#      when no side-branch commit's own diff carries it.
#   2. diff — `git diff --name-only <public-ref>...<head> -- <guard globs>`; any
#      guard file changed on the head side since the fork from the public ref ->
#      fail.
#
# Guard files: the GUARD_GLOBS array of git pathspec globs below, appendable with
# repeated `--path <glob>`. Git default pathspec `*` crosses `/`, so the
# platforms/ globs catch the same-named mirrors at any depth. Any `--path` value
# starting with `:` — git pathspec magic in any form (`:(exclude…)`, groups,
# `:!…`, `:^…`, `:(top)`, `:/…`) — is rejected: it could hide a guard file.
#
# Usage:
#   check-public-push.sh --head <commit> [--public-ref origin/develop]
#                        [--private-ref fleet-release] [--repo <path>]
#                        [--path <glob>]...
#
# Exit: 0 = both checks pass. 1 = a check failed (details on stderr). 2 = usage
#       error, or the head/public/private ref does not resolve, or the repo is
#       shallow, or git itself failed — an unresolvable ref or an incomplete
#       history is NEVER treated as pass.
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

usage() { sed -n '2,49p' "$0"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --head)         shift; [ $# -ge 1 ] || die2 "--head needs a value"; HEAD_REF="$1" ;;
    --public-ref)   shift; [ $# -ge 1 ] || die2 "--public-ref needs a value"; PUBLIC_REF="$1" ;;
    --private-ref)  shift; [ $# -ge 1 ] || die2 "--private-ref needs a value"; PRIVATE_REF="$1" ;;
    --repo)         shift; [ $# -ge 1 ] || die2 "--repo needs a value"; REPO="$1" ;;
    --path)
      shift; [ $# -ge 1 ] || die2 "--path needs a value"
      case "$1" in
        ':'*)
          die2 "--path: value '$1' starts with ':' — git pathspec magic (exclusion forms included) is rejected: magic can re-shape the match and hide a required guard file (exit 2, never a pass)" ;;
      esac
      GUARD_GLOBS+=("$1") ;;
    -h|--help)      usage; exit 0 ;;
    *)              die2 "unknown arg: $1" ;;
  esac
  shift
done

[ -n "$HEAD_REF" ] || { usage >&2; die2 "--head is required"; }

# Resolve the repo root first: every git command below carries pathspecs and
# must run at the root, so a call from a subdirectory (no --repo) checks the
# same paths as a call from the top level. A bare repo has no work-tree root;
# its directory is already the root.
if ! REPO_ROOT="$(git -C "$REPO" rev-parse --show-toplevel 2>/dev/null)"; then
  REPO_ROOT="$REPO"
fi

# Resolve a ref-ish to a commit sha; unresolvable -> exit 2 (never a pass).
if ! HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "${HEAD_REF}^{commit}" 2>/dev/null)"; then
  die2 "cannot resolve head ref '$HEAD_REF' in repo '$REPO' (unresolvable is exit 2, never a pass)"
fi
if ! PUBLIC_SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "${PUBLIC_REF}^{commit}" 2>/dev/null)"; then
  die2 "cannot resolve public ref '$PUBLIC_REF' in repo '$REPO' (unresolvable is exit 2, never a pass)"
fi
if ! PRIVATE_SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "${PRIVATE_REF}^{commit}" 2>/dev/null)"; then
  die2 "cannot resolve private ref '$PRIVATE_REF' in repo '$REPO' (unresolvable is exit 2, never a pass)"
fi

# Shallow (or otherwise unverifiable) history: the forbidden commit set would be
# under-counted. Refuse — an incomplete history is exit 2, never a pass.
if ! SHALLOW="$(git -C "$REPO_ROOT" rev-parse --is-shallow-repository 2>/dev/null)"; then
  die2 "cannot determine the shallow state of repo '$REPO' (exit 2, never a pass)"
fi
if [ "$SHALLOW" = "true" ]; then
  die2 "repo '$REPO' is a shallow clone: history is incomplete and the forbidden commit set is unreliable (exit 2, never a pass)"
fi

# Check 1: private-only guard commits, any of them an ancestor of head.
# --full-history: default path simplification would omit a whole side branch
# that touched and reverted a guard file before its merge.
if ! GUARD_COMMITS="$(git -C "$REPO_ROOT" rev-list --no-merges --full-history "${PUBLIC_SHA}..${PRIVATE_SHA}" -- "${GUARD_GLOBS[@]}")"; then
  die2 "git rev-list failed for range ${PUBLIC_SHA}..${PRIVATE_SHA} (ancestry undetermined, exit 2, never a pass)"
fi
# --no-merges above skips merge commits, but a merge can itself introduce a
# guard file: its resolution differs from ALL parents. Each merge in the range
# is scanned with the COMBINED diff (`diff-tree --cc --name-only` names the
# files the resolution changed vs every parent; empty when the result matches
# any parent, e.g. a plain --no-ff merge of doc-only sides). A hit joins the
# forbidden set so the ancestry loop below catches the merge commit object.
# (diff-tree exits 0 whether or not a diff exists; only a real git failure
# reaches die2.)
if ! MERGE_SHAS="$(git -C "$REPO_ROOT" rev-list --merges --full-history "${PUBLIC_SHA}..${PRIVATE_SHA}")"; then
  die2 "git rev-list failed for range ${PUBLIC_SHA}..${PRIVATE_SHA} (ancestry undetermined, exit 2, never a pass)"
fi
while IFS= read -r m; do
  [ -n "$m" ] || continue
  if ! MERGE_GUARD_FILES="$(git -C "$REPO_ROOT" diff-tree --cc --no-commit-id --name-only "$m" -- "${GUARD_GLOBS[@]}")"; then
    die2 "git diff-tree failed for merge $m (ancestry undetermined, exit 2, never a pass)"
  fi
  if [ -n "$MERGE_GUARD_FILES" ]; then
    GUARD_COMMITS+="${GUARD_COMMITS:+$'\n'}$m"
  fi
done <<< "${MERGE_SHAS:-}"
BAD_ANCESTORS=()
if [ -n "$GUARD_COMMITS" ]; then
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    rc=0
    git -C "$REPO_ROOT" merge-base --is-ancestor "$c" "$HEAD_SHA" || rc=$?
    if [ "$rc" -eq 0 ]; then
      BAD_ANCESTORS+=("$c")
    elif [ "$rc" -gt 1 ]; then
      die2 "merge-base --is-ancestor failed (rc=$rc) for commit $c (ancestry undetermined, exit 2, never a pass)"
    fi
  done <<< "$GUARD_COMMITS"
fi

# Check 2: guard files changed on the head side since the fork from the public ref.
if ! GUARD_DIFF="$(git -C "$REPO_ROOT" diff --name-only "${PUBLIC_SHA}...${HEAD_SHA}" -- "${GUARD_GLOBS[@]}")"; then
  die2 "git diff failed for range ${PUBLIC_SHA}...${HEAD_SHA} (undetermined, exit 2, never a pass)"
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
