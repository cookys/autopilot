# live-dir-candidates.sh — pure-sh twin of liveDirCandidates() in
# scripts/lib/live-state-dir.js, shared by the sh hook prefilters
# (hooks/stop-aggregator-prefilter.sh, hooks/per-turn-gate-subagent.sh).
# ONE copy on purpose: the candidate list must not drift between prefilters.
#
# live_dir_cands [status-file] sets:
#   live_cands     newline-separated live-state base candidates: the override alone
#                  when AUTOPILOT_LIVE_DIR is set, else xdg / xdg-inferred / shm /
#                  tmp, then ~/.autopilot (same order as the Node twin).
#   live_cands_ok  1 when every candidate is named without a space and the uid is
#                  known (the list is provably complete); 0 when a member cannot be
#                  named (uid unknown) or word splitting is unsafe (a space) — a
#                  caller may only trust a lookup that found what it wanted, never
#                  one that found nothing (fail open to the guarded hook).
# Builtins only, except `id` when the status file yields no Uid line. <status-file>
# is the test seam: hooks/stop-aggregator-prefilter.sh passes
# ${AUTOPILOT_STOP_PREFILTER_PROC_STATUS:-/proc/self/status}.
live_dir_cands() {
  live_cands=
  live_cands_ok=1
  # Field splitting is REQUIRED here: `IFS=` would put the whole "Uid:	1000	…" line into $k and
  # leave $v1 empty, so no uid-based candidate would ever be built (review live-uid-lookup).
  u=
  status_file=${1:-/proc/self/status}
  if [ -r "$status_file" ]; then
    # Builtins-only uid: the "Uid:" line's second field is the real uid.
    while read -r k v1 _; do
      if [ "$k" = Uid: ]; then u=$v1; break; fi
    done <"$status_file"
  fi
  # Extraction failed (no /proc, no Uid line, empty field): fall back to `id -u`.
  if [ -z "$u" ] && command -v id >/dev/null 2>&1; then
    u=$(id -u 2>/dev/null) || u=
  fi
  # The uid may still be unknown (both lookups failed). The explicit override branch below needs no
  # uid and stays complete; in the DEFAULT branch the uid-derived candidates cannot be named, so the
  # list is incomplete — fail closed there (review live-uid-lookup): the state lookups keep their
  # members instead of dropping them on an absence that was never actually checked.
  if [ -n "${AUTOPILOT_LIVE_DIR:-}" ]; then
    live_cands=$AUTOPILOT_LIVE_DIR
  else
    if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
      live_cands=$XDG_RUNTIME_DIR/autopilot
    elif [ -n "$u" ] && [ -d "/run/user/$u" ]; then
      live_cands=/run/user/$u/autopilot
    fi
    if [ -n "$u" ]; then
      live_cands="$live_cands
/dev/shm/autopilot-$u
/tmp/autopilot-$u"
    else
      live_cands_ok=0
    fi
    live_cands="$live_cands
${HOME:-}/.autopilot"
  fi
  case $live_cands in
    *' '*) live_cands_ok=0 ;;
  esac
}
