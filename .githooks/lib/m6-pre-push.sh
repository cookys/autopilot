#!/usr/bin/env bash
# m6-pre-push.sh <remote>  (pre-push ref lines on stdin). Exit 1 blocks the push.
set -uo pipefail
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
__PUSH_STDIN="$(cat || true)"
__PUSH_REMOTE="${1-}"

# --- M6 new-mechanism gate (fail-closed on push for a registered repo) ---
# A fast-forward merge never runs pre-merge-commit, so the gate has to run here.
# This section is before the qc-gate: qc-gate `mode: off` exits 0 and must not skip M6.
# Each pushed ref whose remote ref is refs/heads/develop or refs/heads/main (deletions and
# other branches are skipped) is walked with `git rev-list --reverse --first-parent`.
# Range is remote_sha..local_sha. An all-zero remote sha uses `--not --remotes=<remote>`.
# A remote sha missing from this clone blocks, with a git fetch hint. Absent
# scripts/lib/new-mechanism-gate.js skips the section. Missing node, a timeout, or a
# checker crash blocks the push.
__M6_LIB="$REPO_ROOT/scripts/lib/new-mechanism-gate.js"
__M6_CHECK="$REPO_ROOT/scripts/check-phase-review-receipt.js"
if [ -e "$__M6_LIB" ]; then
  if ! command -v node >/dev/null 2>&1; then
    printf 'm6-merge-gate: node is missing - push blocked\n' >&2
    exit 1
  fi
  __m6_trunk_branch=""
  __m6_cfg_trunk="$(git -C "$REPO_ROOT" config --get autopilot.trunk 2>/dev/null || true)"
  if [ -n "$__m6_cfg_trunk" ]; then
    __m6_trunk_branch="${__m6_cfg_trunk#refs/remotes/${__PUSH_REMOTE}/}"
    __m6_trunk_branch="${__m6_trunk_branch#refs/remotes/origin/}"
    __m6_trunk_branch="${__m6_trunk_branch#refs/heads/}"
    __m6_trunk_branch="${__m6_trunk_branch#${__PUSH_REMOTE}/}"
    __m6_trunk_branch="${__m6_trunk_branch#origin/}"
  else
    __m6_sym="$(git -C "$REPO_ROOT" symbolic-ref --quiet "refs/remotes/${__PUSH_REMOTE}/HEAD" 2>/dev/null || git -C "$REPO_ROOT" symbolic-ref --quiet "refs/remotes/origin/HEAD" 2>/dev/null || true)"
    if [ -n "$__m6_sym" ]; then
      __m6_trunk_branch="${__m6_sym#refs/remotes/${__PUSH_REMOTE}/}"
      __m6_trunk_branch="${__m6_trunk_branch#refs/remotes/origin/}"
    fi
  fi
  __m6_fail=0
  while read -r __m6_lref __m6_lsha __m6_rref __m6_rsha; do
    [ -z "${__m6_lsha:-}" ] && continue
    echo "$__m6_lsha" | grep -qE '^0+$' && continue
    case "${__m6_rref:-}" in
      refs/heads/develop|refs/heads/main) ;;
      *) [ -n "$__m6_trunk_branch" ] && [ "${__m6_rref:-}" = "refs/heads/${__m6_trunk_branch}" ] || continue ;;
    esac
    if echo "${__m6_rsha:-}" | grep -qE '^0+$'; then
      # New protected ref: only what develop/main/trunk already hold is old; other remote branches are not gated.
      __m6_not=()
      for __m6_p in develop main ${__m6_trunk_branch:+"$__m6_trunk_branch"}; do
        git -C "$REPO_ROOT" rev-parse --verify --quiet "refs/remotes/${__PUSH_REMOTE}/${__m6_p}" >/dev/null \
          && __m6_not+=("^refs/remotes/${__PUSH_REMOTE}/${__m6_p}")
      done
      if ! __m6_list="$(git -C "$REPO_ROOT" rev-list --reverse --first-parent "$__m6_lsha" ${__m6_not[@]+"${__m6_not[@]}"} 2>/dev/null)"; then
        printf 'm6-merge-gate: %s: could not list commits - push blocked\n' "${__m6_lref:-HEAD}" >&2
        __m6_fail=1
        continue
      fi
    else
      if ! git -C "$REPO_ROOT" cat-file -e "${__m6_rsha}^{commit}" 2>/dev/null; then
        printf 'm6-merge-gate: %s: remote commit %s is not in this clone (git fetch, then push again)\n' "${__m6_lref:-HEAD}" "$__m6_rsha" >&2
        __m6_fail=1
        continue
      fi
      if ! __m6_list="$(git -C "$REPO_ROOT" rev-list --reverse --first-parent "${__m6_rsha}..${__m6_lsha}" 2>/dev/null)"; then
        printf 'm6-merge-gate: %s: could not list commits - push blocked\n' "${__m6_lref:-HEAD}" >&2
        __m6_fail=1
        continue
      fi
    fi
    while read -r __m6_c; do
      [ -n "$__m6_c" ] || continue
      __m6_base="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "${__m6_c}^1" 2>/dev/null || true)"
      # A root commit is compared against the empty tree.
      [ -n "$__m6_base" ] || __m6_base="$(git -C "$REPO_ROOT" hash-object -t tree /dev/null)"
      # A sync merge (second parent already on the pushed branch): judge only what differs from git's
      # own merge of the two parents, so remote work is not re-judged and merge-time edits still are.
      if ! echo "$__m6_rsha" | grep -qE '^0+$' && git -C "$REPO_ROOT" rev-parse --verify --quiet "${__m6_c}^2" >/dev/null \
         && git -C "$REPO_ROOT" merge-base --is-ancestor "${__m6_c}^2" "$__m6_rsha"; then
        __m6_auto="$(git -C "$REPO_ROOT" merge-tree --write-tree "${__m6_c}^1" "${__m6_c}^2" 2>/dev/null | head -n1)"
        [ -n "$__m6_auto" ] && __m6_base="$__m6_auto"
      fi
      __m6_out="$(cd "$REPO_ROOT" && timeout 120 node "$__M6_CHECK" --mech-gate --push --base "$__m6_base" --tip "$__m6_c" 2>&1)"
      __m6_rc=$?
      if [ "$__m6_rc" -ne 0 ]; then
        printf 'm6-merge-gate: %s blocked (exit %s)\n%s\n' "$__m6_c" "$__m6_rc" "$__m6_out" >&2
        __m6_fail=1
      fi
    done <<< "$__m6_list"
  done <<< "$__PUSH_STDIN"
  if [ "$__m6_fail" -ne 0 ]; then
    exit 1
  fi
fi
