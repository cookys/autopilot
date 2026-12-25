# live-dir-candidates.sh — pure-sh twin of liveDirCandidates() in
# scripts/lib/live-state-dir.js, shared by the sh hook prefilters
# (hooks/stop-aggregator-prefilter.sh, hooks/per-turn-gate-subagent.sh).
# ONE copy on purpose: the candidate list must not drift between prefilters.
#
# live_dir_cands [status-file] sets:
#   live_cands     newline-separated live-state base candidates: the override alone
#                  when AUTOPILOT_LIVE_DIR is set, else xdg / xdg-inferred / shm /
#                  tmp, then ~/.autopilot (same order as the Node twin).
#   live_cands_ok  1 when the list is provably complete AND faithfully iterable: the uid
#                  is known, and no member carries a character that would break the
#                  callers' `for c in $live_cands` iteration — space, tab, glob
#                  metachars (* ? [) anywhere in the list, or a newline in any
#                  contributing input (a newline inside a candidate is
#                  indistinguishable from the list's own separator). 0 otherwise: a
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
  # Undecidable-list check (review candidate-splitting). Callers iterate as
  # `for c in $live_cands` — default-IFS word splitting (space, tab, newline) then
  # pathname expansion (* ? [). Space, tab and the glob metacharacters appear
  # VERBATIM in the assembled list whatever their source, so the cases below over
  # the whole list catch them. A newline CANNOT be checked there — it IS the list
  # separator — so the inputs that could contribute one are tested directly (a uid
  # field cannot carry one: `read` splits records on newlines; the fixed fragments
  # are newline-free). Any unsafe member: the list is not faithfully iterable ->
  # ok=0, the caller fails open to the guarded hook (same direction as an unknown
  # uid). The literal tab and newline below stay in-source because the lib is
  # builtins-only (no command substitution to manufacture them).
  _lvc_nl='
'
  _lvc_tab='	'
  case ${AUTOPILOT_LIVE_DIR:-}${XDG_RUNTIME_DIR:-}${HOME:-}${u:-} in
    *"$_lvc_nl"*) live_cands_ok=0 ;;
  esac
  case $live_cands in
    *' '*) live_cands_ok=0 ;;
  esac
  # Single line on purpose: the negative control in per-turn-gate-subagent.test.sh removes this
  # check (and its literal above) with one sed and the rest of the lib stays valid.
  case $live_cands in *"$_lvc_tab"*|*[?*[]*) live_cands_ok=0 ;; esac
}
