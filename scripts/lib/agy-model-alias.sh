#!/usr/bin/env bash
# agy model-alias resolution — the single owner for `gemini-flash[-tier]` -> live model id.
#
# WHY A SHARED LIB: three rails (dispatch-hetero.sh, dispatch-review.sh, dispatch-author.sh) each
# carried their own copy of this resolver, and all three carried the same defect — see below. That
# is the drift the runner->binary map was consolidated to stop in v2.34.44; one owner, one fix.
#
# THE DEFECT THIS FIXES (found 2026-09-02 by running the real CLI, not by reading the code):
# `agy models` emits TWO tab-separated columns — the id and its display name:
#
#     gemini-3.7-flash-high<TAB>Gemini 3.7 Flash (High)
#
# The old resolvers matched `^gemini-…-flash-<tier>$` against the WHOLE LINE, so the `$` anchor
# never matched anything real and every alias resolution failed closed with "no current canonical
# model". It looked healthy because the test stubs emitted id-only lines — a fixture that did not
# match reality, so a green suite proved nothing about the live path. Match the FIRST FIELD.
#
# CONTRACT: prints the resolved id on stdout and returns 0; on failure prints a one-line reason on
# stdout and returns non-zero. It never calls die_precondition itself: these run inside `$( )`, and
# a die there prints its JSON into the caller's variable instead of exiting the script.
#
#   MODEL="$(agy_resolve_model_alias "$MODEL" "$AGY_BIN" "$EFFORT")" \
#     || die_precondition "$MODEL"
#
# AGY 1.2.3 CONFLICT RULE (probed 2026-09-16 on this host): a resolved id that ENCODES the
# tier (`gemini-3.8-flash-medium`) succeeds with no `--effort` (agy takes the tier from the
# id) but `--model gemini-3.8-flash-medium --effort high` is
# `ERROR: --model gemini-3.8-flash-medium conflicts with --effort=high` (exit non-zero, no
# turn). A bare `gemini-3.8-flash` with no `--effort` is still
# `ERROR: requires --effort (available: low, medium, high)`. The alias suffix already wins
# over `--effort` in agy_resolve_model_alias; `agy_effort_for_model` makes the `--effort`
# flag agree with that resolved id so the pair cannot conflict.

# agy_is_model_alias <model> — true for the alias vocabulary, so callers do not restate the list.
agy_is_model_alias() {
  case "$1" in
    gemini-flash|gemini-flash-low|gemini-flash-medium|gemini-flash-high) return 0 ;;
    *) return 1 ;;
  esac
}

# agy_resolve_model_alias <model> <agy-bin> [effort]
# A non-alias model is echoed back unchanged — callers can pipe every model through this.
agy_resolve_model_alias() {
  local requested="$1" agy_bin="$2" effort="${3:-}" tier=high models resolved
  agy_is_model_alias "$requested" || { printf '%s' "$requested"; return 0; }

  # The alias suffix wins over --effort; a bare `gemini-flash` takes its tier from effort.
  case "$effort" in low) tier=low ;; medium) tier=medium ;; esac
  case "$requested" in *-low) tier=low ;; *-medium) tier=medium ;; *-high) tier=high ;; esac

  models="$(timeout 20 "$agy_bin" models 2>/dev/null)" || {
    printf 'agy model inventory unavailable; alias resolution fails closed'
    return 1
  }
  # awk takes field 1 so the display-name column cannot defeat the anchor; `sort -Vr` is version
  # order, not lexicographic — 3.10 must outrank 3.7.
  resolved="$(printf '%s\n' "$models" \
    | awk '{print $1}' \
    | grep -E "^gemini-[0-9]+([.][0-9]+)*-flash-${tier}$" \
    | sort -Vr | head -n 1)"
  if [ -z "$resolved" ]; then
    printf "agy alias '%s' has no current canonical model in the live inventory" "$requested"
    return 1
  fi
  printf '%s' "$resolved"
}

# agy_effort_clamp <effort> — agy 1.1.26 REQUIRES `--effort` for gemini-3.8-flash ("--model
# gemini-3.8-flash requires --effort (available: low, medium, high)", found 2026-09-05 by the
# provider-readiness live probe on a bridge repo). The rail vocabulary is low|medium|high|xhigh|max;
# agy's is low|medium|high, so xhigh/max fold to high. Always prints a valid value.
agy_effort_clamp() {
  case "${1:-}" in
    low|medium|high) printf '%s' "$1" ;;
    *) printf 'high' ;;
  esac
}

# agy_effort_for_model <resolved-model> <effort>
# If the resolved id ends in -low|-medium|-high|-xhigh, that suffix is the effort agy
# will accept (agy ≥ 1.2.3 refuses a conflicting --effort). Otherwise clamp.
# *-xhigh must come before *-high: xhigh ends in "high", so the shorter pattern
# would otherwise swallow it and fold gemini-4-neon-xhigh to --effort=high.
agy_effort_for_model() {
  case "${1:-}" in
    *-low) printf 'low' ;;
    *-medium) printf 'medium' ;;
    *-xhigh) printf 'xhigh' ;;
    *-high) printf 'high' ;;
    *) agy_effort_clamp "${2:-}" ;;
  esac
}

# agy_effort_omit <resolved-model> <effort> — true when NO --effort flag may be sent: the caller said
# `--effort default`, or the model is an argon-series id (gemini-4-argon-*), which encodes its tier in the
# id and rejects --effort outright. Used by dispatch-review only.
agy_effort_omit() {
  [ "${2:-}" = "default" ] && return 0
  case "${1:-}" in
    *argon*) return 0 ;;
  esac
  return 1
}

# ── Fleet model-pool consults (Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ) ─────────────────────────
# The fleet publishes runnerDefaults (per-role default model) and modelRenames (old seat name ->
# live model id) for runner agy; scripts/model-pool.js consults feed -> cache -> builtin and
# degrades per section. The two functions below are the bash side for the dispatch rails:
#   agy_default_model <role>   -> the pool's default model for that role
#   agy_rename_model <model>   -> the model after the pool's rename (one pass, no chaining)
# Both ALWAYS answer (rc 0, non-empty stdout): a dispatch must never fail because the pool is
# unreadable, so a node failure/timeout falls back to the builtin tables mirrored here. A rail
# that must not consult the pool (exam / qualification paths — they may name old models) does
# not call these; the rename callers also gate on AUTOPILOT_AGY_POOL_RENAME=off.

# __agypool_model_pool_js — scripts/model-pool.js next to this lib's scripts/ dir.
__agypool_model_pool_js() {
  printf '%s/model-pool.js\n' "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
}

# __agypool_builtin_default <role> — mirror of BUILTIN_RUNNER_DEFAULTS.agy in lib/model-pool.js
# (keep in lockstep; model-pool.test.js pins the node side).
__agypool_builtin_default() {
  case "${1:-default}" in
    implementer) printf '%s' 'gemini-helium-low' ;;
    reviewer|author|research|plan-review) printf '%s' 'gemini-4-neon-high' ;;
    *) printf '%s' 'gemini-helium-low' ;;  # the runner's `default` row
  esac
}

# __agypool_builtin_rename <model> — mirror of BUILTIN_MODEL_RENAMES.agy: full id or a prefix
# ending in exactly one `*`; first match top-down wins, applied once (no chaining).
__agypool_builtin_rename() {
  case "${1:-}" in
    gemini-4-carbon*) printf '%s' 'gemini-4-neon-high' ;;
    gemini-4-argon*) printf '%s' 'gemini-4-neon-high' ;;
    gemini-4-hydrogen-low) printf '%s' 'gemini-helium-low' ;;
    gemini-4-hydrogen-medium) printf '%s' 'gemini-helium-medium' ;;
    gemini-4-hydrogen-high) printf '%s' 'gemini-helium-high' ;;
    gemini-4-hydrogen-xhigh) printf '%s' 'gemini-helium-xhigh' ;;
    gemini-flash*) printf '%s' 'gemini-4-neon-high' ;;
    *) printf '%s' "${1:-}" ;;
  esac
}

# _agy_rename_apply <model> — the pool rename for a model WITHOUT the announcement line (for
# comparisons that only need the effective id). Same pool/builtin path as agy_rename_model.
_agy_rename_apply() {
  local from="${1:-}" pool_js to
  [ -n "$from" ] || { printf '%s' "$from"; return 0; }
  pool_js="$(__agypool_model_pool_js)"
  to="$(timeout 20 node "$pool_js" rename-model --runner agy --model "$from" 2>/dev/null)" || to=""
  [ -n "$to" ] || to="$(__agypool_builtin_rename "$from")"
  printf '%s' "$to"
}

# agy_default_model <role> — the fleet pool's default model for runner agy (prints the id).
agy_default_model() {
  local pool_js resolved
  pool_js="$(__agypool_model_pool_js)"
  resolved="$(timeout 20 node "$pool_js" default-model --runner agy --role "${1:-default}" 2>/dev/null)" || resolved=""
  if [ -n "$resolved" ]; then
    printf '%s' "$resolved"
  else
    __agypool_builtin_default "${1:-default}"
  fi
}

# agy_rename_model <model> — the fleet pool's rename for this model. Prints the effective model
# id on stdout and returns 0. When a rename applies it also prints exactly one stderr line
# `agy：<原名> 已改用 <新名>` — visible, never blocking, never changing the exit status.
agy_rename_model() {
  local from="${1:-}" to
  to="$(_agy_rename_apply "$from")" || to="$from"
  if [ -n "$from" ] && [ "$to" != "$from" ]; then
    printf 'agy：%s 已改用 %s\n' "$from" "$to" >&2
  fi
  printf '%s' "$to"
}
