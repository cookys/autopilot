#!/usr/bin/env bash
# isolation-fallback.sh — may a test run WITHOUT the process-space isolation?
#
# Answers exactly one question: "are we already inside the engine sandbox, so
# running without the hooks/tests isolation layer is acceptable?" All three
# conditions must hold (return 0); anything else returns 1 with one reason
# line on stderr:
#   1. process 1 is named bwrap (we ARE inside a bubblewrap sandbox);
#   2. no socket under /tmp/tmux-<uid> (a missing directory counts as none);
#   3. /run/user/<uid>/bus does not exist (no host session bus reachable).
#
# Callers (hooks/tests/isolate-entry.sh, hooks/tests/isolate-self.js,
# hooks/tests/run.sh): when scripts/isolated-run.sh reports exit 97 (isolation
# could not start), call this; 0 -> run without isolation exactly as before,
# 1 -> print 隔離起不來,這支測試不在主機上直接跑 and exit 97 — never re-run,
# never SKIP.
#
# Usage (executable or sourced):
#   bash isolation-fallback.sh [comm-file [tmux-dir [bus-path]]]
#   isolation_fallback_ok [comm-file [tmux-dir [bus-path]]]
# The three arguments are a TEST seam (hooks/tests/isolate-self.test.sh feeds
# fake paths); production callers pass none. The defaults never read
# environment variables: the uid comes from `id -u` and the pid-1 comm path is
# fixed, so a host-set variable can never mark a real host as a sandbox.

# isolation_fallback_ok [comm-file] [tmux-dir] [bus-path] -> 0|1
# Prints one reason line to stderr when a condition fails.
isolation_fallback_ok() {
  local __iff_comm="${1:-/proc/1/comm}"
  local __iff_uid __iff_tmux __iff_bus __iff_now __iff_entry
  __iff_uid="$(id -u 2>/dev/null)" || __iff_uid=""
  __iff_tmux="${2:-/tmp/tmux-${__iff_uid}}"
  __iff_bus="${3:-/run/user/${__iff_uid}/bus}"
  __iff_now="$(cat "$__iff_comm" 2>/dev/null || true)"
  if [ "$__iff_now" != "bwrap" ]; then
    printf 'isolation-fallback: pid 1 comm is %s, not bwrap (%s)\n' \
      "${__iff_now:-unknown}" "$__iff_comm" >&2
    return 1
  fi
  if [ -d "$__iff_tmux" ]; then
    for __iff_entry in "$__iff_tmux"/* "$__iff_tmux"/.[!.]*; do
      if [ -S "$__iff_entry" ]; then
        printf 'isolation-fallback: tmux socket present: %s\n' "$__iff_entry" >&2
        return 1
      fi
    done
  fi
  if [ -e "$__iff_bus" ]; then
    printf 'isolation-fallback: session bus present: %s\n' "$__iff_bus" >&2
    return 1
  fi
  return 0
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  isolation_fallback_ok "$@"
  exit $?
fi
