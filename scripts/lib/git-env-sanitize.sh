# scripts/lib/git-env-sanitize.sh — clear the git environment variables that change
# which repository git answers for. Shared by the dispatch rails (dispatch-hetero.sh,
# dispatch-review.sh, dispatch-author.sh) and the other dispatch entry points
# (ticket-run.sh, ladder-run.sh, dispatch-foreman.sh, dispatch-ticket.sh,
# dispatch-experience-critic.sh, dispatch-explore.sh, dispatch-readback.sh,
# dispatch-batch.sh, dispatch-refill.sh, lane-launch.sh), which source this file and call
# the function below BEFORE processing any argument and before any git call. The node
# mirror for the node entry points is lib/git-env-sanitize.js (same list, same fallback);
# the extensionless bin/autopilot wrapper calls it there before requiring the main program,
# whose own guarded call never fires under that require.
# Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R.
#
# Why: git lets environment variables override repository discovery. A dispatch
# started from inside a linked worktree by a git hook, a `!` alias or
# `git rebase --exec` inherits GIT_DIR pointing at the LAUNCHING repo; GIT_WORK_TREE
# and friends do the same from any caller. With those set, every
# `git rev-parse --show-toplevel` / `--git-common-dir` in the rail answers the wrong
# repo and `git worktree add` operates on the wrong repo: a dispatch whose cwd is the
# public repo gets allowed for a restricted engine, while the worker worktree is
# created from the PRIVATE repo — private files reach the engine. The rails judge the
# repo from cwd alone, so the caller's repo-selection variables are dropped wholesale.
#
#   git_env_sanitize
#       Unsets every variable in `git rev-parse --local-env-vars` (git's own answer to
#       "which env vars are local to this process"). If that command fails, a hardcoded
#       fallback list is used instead — git's own list omits GIT_NAMESPACE and
#       GIT_CEILING_DIRECTORIES, so the fallback names them explicitly.
#
#       GIT_CONFIG, GIT_CONFIG_PARAMETERS and GIT_CONFIG_COUNT are cleared too. The
#       rails DO hand configuration to git through the environment — the hands-boundary
#       library (lib/main-checkout-boundary.sh) builds its protocol-deny list as
#       GIT_CONFIG_COUNT env config, and fsmonitor, hooksPath and identity go out as
#       scoped `env GIT_CONFIG_COUNT=... GIT_CONFIG_KEY_0=...` calls — but always AFTER
#       this clearing, which runs once at the very top of the rail, before any argument
#       is processed or any git call is made. Clearing here therefore cannot break
#       those calls: everything the rails set themselves is set after this point and
#       survives. What the clearing removes is only the AMBIENT configuration inherited
#       from the caller (the same untrusted input the bundle and readback transport
#       paths scrub). Keeping an ambient GIT_CONFIG_COUNT is worse
#       than useless: a child whose env is partly filtered can end up with the count
#       but not its GIT_CONFIG_KEY_N/GIT_CONFIG_VALUE_N sisters, and every git call in
#       it dies with `missing config key GIT_CONFIG_KEY_0`. The KEY_N/VALUE_N sisters
#       are NOT in `--local-env-vars` and are not cleared here: git ignores them unless
#       GIT_CONFIG_COUNT is > 0, so leftovers are inert.
#
# Background mode and self re-invocation: the function runs once at the top of the
# rail; every child spawned afterwards (background workers, the detached child that
# re-executes the rail) inherits the cleaned environment, and a re-executing child runs
# this again at its own top (the function is idempotent).

git_env_sanitize() {
  local _ges_vars
  _ges_vars="$(git rev-parse --local-env-vars 2>/dev/null)" || _ges_vars=""
  [ -n "$_ges_vars" ] || _ges_vars="GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_NAMESPACE GIT_PREFIX GIT_CEILING_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT"
  # shellcheck disable=SC2086  # word splitting is the point: one variable name per token
  unset $_ges_vars
  return 0
}
