#!/usr/bin/env bash
# dispatch-hetero-worktree-wait.test.sh — static guard for the worktree occupancy
# wait (Fleet-Task 01MB2027D4XTGG62VAS8WZ1RAM): when `git worktree add -b` fails
# because another worktree checks the branch out, dispatch-hetero must wait a
# bounded time (AUTOPILOT_WORKTREE_WAIT) re-probing `git worktree list` instead
# of dying on the first failure. The failure branch is the 30 lines after the
# `-b` add; both tokens must appear there.
set -u
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PROD="$REPO_ROOT/scripts/dispatch-hetero.sh"
[ -f "$PROD" ] || { echo 'FAIL production script missing' >&2; exit 1; }
ADD_LINE="$(grep -n 'worktree add --quiet "${SPARSE_ADD_ARGS\[@\]}" "$WT" -b "$BRANCH"' "$PROD" | head -1 | cut -d: -f1)"
[ -n "$ADD_LINE" ] || { echo 'FAIL -b worktree add not found' >&2; exit 1; }
WINDOW="$(sed -n "$((ADD_LINE + 1)),$((ADD_LINE + 30))p" "$PROD")"
printf '%s\n' "$WINDOW" | grep -q 'AUTOPILOT_WORKTREE_WAIT' \
  || { echo 'FAIL AUTOPILOT_WORKTREE_WAIT missing within 30 lines after -b worktree add' >&2; exit 1; }
printf '%s\n' "$WINDOW" | grep -q 'worktree list' \
  || { echo 'FAIL worktree list probe missing within 30 lines after -b worktree add' >&2; exit 1; }
printf '%s\n' "$WINDOW" | grep -q 'SECONDS.*_wt_deadline\|_wt_deadline.*SECONDS' \
  || { echo 'FAIL bounded deadline loop missing within 30 lines after -b worktree add' >&2; exit 1; }
echo "OK worktree occupancy wait present (add at line $ADD_LINE)"
