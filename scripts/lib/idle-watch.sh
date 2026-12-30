#!/usr/bin/env bash
# idle-watch.sh — run a command and kill it (whole process group) when its OUTPUT stops growing.
#
#   idle-watch.sh <idle_seconds> <marker_file> -- <cmd> [args...]
#
# BL-0293. dispatch-review.sh puts this between `timeout "$TIMEOUT"` and the runner command, so
# the wall-clock cap still applies on top. Progress is the combined size of this process's own
# stdout and stderr targets (/dev/fd/1, /dev/fd/2: the capture files the caller redirected the
# seat into). Any change of that size resets the idle clock. When the size has not changed for
# <idle_seconds> the seat is judged idle: the marker file gets a one-line reason (that is how
# dispatch-review.sh tells an idle kill from an ordinary failure), the group is killed with
# SIGKILL, and the exit code is 125.
#
# Fail-open: when neither stdout nor stderr is a regular file (a pipe or a tty has no size to
# watch) or <idle_seconds> is not a positive integer, the command is exec'd unwatched.
#
# Kill scope: the command runs as the leader of its own process group (`set -m`), and only that
# group is killed. The watcher and the `timeout` above it are outside it, so a wall-clock TERM
# (timeout -> watcher trap -> seat group killed) still ends as timeout's own exit 124.
#
# Exit: the command's own code; 125 idle kill; 143 on TERM/INT (command killed first).

# idle_exceeded <elapsed_us> <idle_seconds> <whole_seconds_clock 0|1>: exit 0 when the seat is to be killed.
# Precise clock: at or past the window. Whole-second clock: only when the integer elapsed is strictly
# above window + 1s, so a seat is never killed early (an idle seat dies between window and window + 2s).
idle_exceeded() {
  local limit_us
  if [ "$3" = 0 ]; then limit_us=$(( $2 * 1000000 - 1 )); else limit_us=$(( ($2 + 1) * 1000000 )); fi
  [ "$1" -gt "$limit_us" ]
}
# Sourced (the decision table test): define the function and stop.
if [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi

# Native watcher (ap-watch-idle, shipped beside the fleet binary in the fleet release): the
# event-driven twin of the stat/sleep loop below. Only a validated invocation is handed over —
# a positive-integer <idle_seconds> and `--` as the third argument — so any malformed input
# keeps the original bash path below, byte for byte. Lookup order (same shape as
# scripts/dispatch-hetero.sh's _ap_watch_commit_bin): AUTOPILOT_AP_WATCH_IDLE, then
# AUTOPILOT_NATIVE_BIN_DIR/ap-watch-idle, then a copy beside the real `fleet` binary.
# AUTOPILOT_AP_WATCH_FORCE_BASH=1 always keeps the bash loop. Before the handoff, one --help
# probe proves the binary can start on this host: exit 126/127 or its own "not supported on
# this platform" line falls back to the loop (one process start, no waiting).
_ap_idle_watch_lookup() { # print a usable ap-watch-idle path, or return 1
  local cand="" fleet_bin=""
  if [ -n "${AUTOPILOT_AP_WATCH_IDLE:-}" ] && [ -x "${AUTOPILOT_AP_WATCH_IDLE:-}" ]; then
    printf '%s\n' "$AUTOPILOT_AP_WATCH_IDLE"
    return 0
  fi
  if [ -n "${AUTOPILOT_NATIVE_BIN_DIR:-}" ]; then
    cand="${AUTOPILOT_NATIVE_BIN_DIR%/}/ap-watch-idle"
    if [ -x "$cand" ]; then
      printf '%s\n' "$cand"
      return 0
    fi
  fi
  fleet_bin="$(command -v fleet 2>/dev/null || true)"
  if [ -n "$fleet_bin" ]; then
    fleet_bin="$(readlink -f -- "$fleet_bin" 2>/dev/null || true)"
    case "$fleet_bin" in
      /*)
        cand="$(dirname -- "$fleet_bin")/ap-watch-idle"
        if [ -x "$cand" ]; then
          printf '%s\n' "$cand"
          return 0
        fi
        ;;
    esac
  fi
  return 1
}
_ap_idle_watch_handoff() { # "$@" = the FULL argument list; execs the native watcher or returns 1 for the bash loop
  [ "${AUTOPILOT_AP_WATCH_FORCE_BASH:-}" = "1" ] && return 1
  case "${1:-}" in
    ''|0*|*[!0-9]*) return 1 ;;
  esac
  [ "${3:-}" = "--" ] || return 1
  local bin="" probe probe_rc secs="${1:-}" mk="${2:-}"
  bin="$(_ap_idle_watch_lookup)" || return 1
  probe="$("$bin" --help 2>&1)" && probe_rc=0 || probe_rc=$?
  if [ "$probe_rc" -eq 126 ] || [ "$probe_rc" -eq 127 ] || printf '%s' "$probe" | grep -q 'not supported on this platform'; then
    return 1
  fi
  shift 3
  exec "$bin" run --seconds "$secs" --marker "$mk" -- "$@"
}
_ap_idle_watch_handoff "$@"

idle="${1:-}"; marker="${2:-}"
if [ "${3:-}" = "--" ]; then shift 3; else echo "idle-watch: usage: idle-watch.sh <seconds> <marker> -- cmd..." >&2; exit 2; fi

# Command substitution gives the subshell a pipe as fd 1, so the real targets are kept on 3 and 4.
exec 3>&1 4>&2
watch_size() {
  local n total=0 s
  for n in 3 4; do
    [ -f "/dev/fd/$n" ] || continue
    s="$(stat -L -c %s "/dev/fd/$n" 2>/dev/null || stat -L -f %z "/dev/fd/$n" 2>/dev/null)" || s=0
    case "$s" in ''|*[!0-9]*) s=0 ;; esac
    total=$((total + s))
  done
  printf '%s' "$total"
}

case "$idle" in ''|*[!0-9]*|0) exec 3>&- 4>&-; exec "$@" ;; esac
if [ ! -f /dev/fd/3 ] && [ ! -f /dev/fd/4 ]; then exec 3>&- 4>&-; exec "$@"; fi

# Per-pid children walk (01MA4B4HHM): no whole-table `ps -e`; children come from
# /proc/<pid>/task/*/children. Depth-first, same order as the old ps version.
# psfix round 3 (01MA4B4HHMDXSX763M3ZHN8RHD): an UNREADABLE task/children path is
# fail-closed — the caller must judge "busy/unknown", never "empty". A path that
# is GONE (the pid exited between glob and read) is skipped: that is proven, not
# unknown.
descendants() { # <pid>: print every descendant pid, depth first; rc 1 when any children listing was unreadable (fail-closed marker)
  local c f kids_txt unreadable=0 found=0
  for f in /proc/"$1"/task/*/children; do
    [ -e "$f" ] || return 1
    found=1
    if [ ! -r "$f" ]; then unreadable=1; continue; fi
    if ! kids_txt="$(cat "$f" 2>/dev/null)"; then unreadable=1; continue; fi
    for c in $kids_txt; do
      [ -n "$c" ] || continue
      descendants "$c" || unreadable=1; printf '%s\n' "$c"
    done
  done
  [ "$unreadable" -eq 0 ] && [ "$found" -eq 1 ] || return 1
  return 0
}

# starttime ticks of /proc/<pid>/stat (field 22: the 20th field after the last
# ')'). rc 0: printed. rc 1: no /proc entry. rc 2: unreadable/short.
proc_starttime_ticks() {
  local s=""
  if [ ! -d "/proc/$1" ]; then
    return 1
  fi
  IFS= read -r s < "/proc/$1/stat" 2>/dev/null || s=""
  case "$s" in
    *") "*)
      local rest="${s##*) }"
      set -- $rest
      if [ "$#" -ge 20 ] && [ -n "${20:-}" ]; then
        printf '%s' "${20:-}"
        return 0
      fi
      ;;
  esac
  if [ ! -d "/proc/$1" ]; then
    return 1
  fi
  return 2
}

# process group id (stat field 5: the 3rd field after the last ')') of /proc/<pid>/stat.
# rc 0: printed. rc 1: no /proc entry. rc 2: unreadable/short.
proc_pgid() {
  local s=""
  if [ ! -d "/proc/$1" ]; then
    return 1
  fi
  IFS= read -r s < "/proc/$1/stat" 2>/dev/null || s=""
  case "$s" in
    *") "*)
      local rest="${s##*) }"
      set -- $rest
      if [ "$#" -ge 3 ] && [ -n "${3:-}" ]; then
        printf '%s' "${3:-}"
        return 0
      fi
      ;;
  esac
  if [ ! -d "/proc/$1" ]; then
    return 1
  fi
  return 2
}

# rc 0 when the recorded seat leader (CHILD, CHILD_START) is the pid alive now:
# /proc/<pid>/stat exists, starttime matches, state is not Z. rc 1: gone, zombie,
# or starttime mismatch (pid reused — NEVER signal it). rc 2: unknown
# (unreadable): fail closed. No recorded starttime: rc 2 (fail closed).
seat_leader_alive() {
  local line tail state cur rc
  case "${CHILD_START:-}" in ''|*[!0-9]*) return 2 ;; esac
  if [ ! -d "/proc/$CHILD" ]; then
    return 1
  fi
  rc=0
  IFS= read -r line < "/proc/$CHILD/stat" 2>/dev/null || { rc=1; line=""; }
  case "$line" in
    *") "*) tail="${line##*) }" ;;
    *) return 2 ;;
  esac
  [ -n "$tail" ] || return 2
  set -- $tail
  state="${1:-}"
  case "$state" in Z*|'') return 1 ;; esac
  cur="$(proc_starttime_ticks "$CHILD")" || return 2
  [ "$cur" = "$CHILD_START" ] || return 1
  return 0
}

# Kill the recorded seat leader AND its whole process group, but only while the
# group is proven to be the seat's own: CHILD_PGID was recorded at fork, and a
# pgid is never reassigned while live members remain, so CHILD_PGID == CHILD
# (job control isolated the leader into its own group) means `kill -- -$CHILD`
# can only reach seat members — never the watcher, `timeout`, or a stranger.
# Without that proof (job control unavailable, pgid unrecorded) only the
# identity-verified leader pid is signalled. When the leader is already gone
# (rc1) or after `wait` (post-exit), the pgid alone is not enough: a fully
# empty group can be reused, so the kill additionally requires a live group
# member whose starttime is no later than the last moment the leader was
# verified alive (LAST_ALIVE_TICKS) — such a member provably existed in the
# seat's group while the leader lived. Group containment matters under
# bwrap --unshare-pid: the leader is the outer bwrap, whose death alone does
# not reliably tear the namespace down once the rail backgrounds `timeout`;
# the group kill takes the namespace init and its descendants with it.
# rc 0 when a live member of group $CHILD started no later than
# LAST_ALIVE_TICKS (ticks since boot; /proc/stat btime converts wall clock).
group_still_seat() {
  [ "${CHILD_PGID:-}" = "$CHILD" ] && [ -n "${LAST_ALIVE_TICKS:-}" ] || return 1
  local d line rest btime
  btime="$(awk '/^btime /{print $2}' /proc/stat 2>/dev/null)" || return 1
  [ -n "$btime" ] || return 1
  for d in /proc/[0-9]*; do
    [ -r "$d/stat" ] || continue
    IFS= read -r line < "$d/stat" 2>/dev/null || continue
    case "$line" in *") "*) rest="${line##*) }" ;; *) continue ;; esac
    set -- $rest
    # $1 state, $2 ppid, $3 pgrp, $20 starttime (3rd/20th after last ')')
    [ "${3:-}" = "$CHILD" ] && [ -n "${20:-}" ] && [ "$20" -le "$LAST_ALIVE_TICKS" ] && return 0
  done
  return 1
}
kill_seat() {
  local state
  seat_leader_alive; state=$?
  case "$state" in
    0)
      if [ "${CHILD_PGID:-}" = "$CHILD" ]; then
        kill -KILL -- "-$CHILD" 2>/dev/null  # group includes the leader; no second pid signal
      else
        kill -KILL "$CHILD" 2>/dev/null
      fi
      ;;
    2)
      # Identity unreadable: signal NOTHING. An unreadable stat is not proof
      # the pid is still the seat, and killing it could hit a stranger.
      ;;
    *)
      # Gone / zombie / reused pid: the recorded seat is dead. Signal NOTHING
      # except a group still proven to hold a seat member from before the
      # leader's last verified-alive moment.
      group_still_seat && kill -KILL -- "-$CHILD" 2>/dev/null
      ;;
  esac
  return 0
}

# Clock. bash >= 5 has EPOCHREALTIME (microseconds). Older bash only has whole-second SECONDS, whose
# tick can fall anywhere inside a second, so an elapsed value of N may really be anywhere in (N-1, N+1).
# AUTOPILOT_IDLE_WATCH_WHOLE_SECONDS=1 forces that path (test seam).
WHOLE=0
if [ -z "${EPOCHREALTIME:-}" ] || [ "${AUTOPILOT_IDLE_WATCH_WHOLE_SECONDS:-}" = "1" ]; then WHOLE=1; fi
now_us() { # sets NOW; no command substitution, a subshell would not see SECONDS advance
  if [ "$WHOLE" = 0 ]; then NOW="${EPOCHREALTIME//[.,]/}"; else NOW=$((SECONDS * 1000000)); fi
}

# The seat leads a process group of its own (job control), so killing it never reaches this
# watcher or the `timeout` above it: the 125 / 124 exit codes stay intact under GNU and uutils alike.
# Job control makes bash print "Killed" / "Done" lines for the seat on ITS stderr; the watcher's
# own fd 2 therefore goes to /dev/null BEFORE the fork, so those notices never land in the shared
# seat capture. The seat keeps the original stderr (via fd 5, dup'd from the real stderr below).
# The seat's stdout and stderr are untouched.
exec 5>&2
exec 2>/dev/null
set -m
"$@" <&0 2>&5 3>&- 4>&- 5>&- &
CHILD=$!
# psfix round 3: record the forked seat leader's starttime IMMEDIATELY, stored
# with the pid. Liveness and kills verify this identity before signalling.
# The pgid is recorded too: when job control gives the leader its own group,
# pgid == pid, which is the recorded proof that `kill -- -$CHILD` can only
# reach the seat's own group even after the leader exits (pgid reuse safety).
CHILD_START="$(proc_starttime_ticks "$CHILD" 2>/dev/null || true)"
# With job control on, a background job leads its own process group: pgid ==
# pid by construction. Assume that, then refine from /proc while the child
# is still readable; a seat that exits within milliseconds is reaped before
# any read, and the assumption plus group_still_seat's member proof (not the
# pgid alone) still gates the post-exit kill.
CHILD_PGID="$CHILD"
for _pg_i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  _pg="$(proc_pgid "$CHILD" 2>/dev/null || true)"
  [ -n "$_pg" ] && { CHILD_PGID="$_pg"; break; }
  kill -0 "$CHILD" 2>/dev/null || break
  sleep 0.05
done
unset _pg_i _pg
set +m
exec 5>&-
trap 'kill_seat; wait "$CHILD" 2>/dev/null; exit 143' TERM INT

last="$(watch_size)"; now_us; since=$NOW
# Ticks-since-boot of the most recent moment the leader was verified alive
# (kill -0 success), for group_still_seat's reuse proof. btime converts the
# EPOCHREALTIME wall clock; USER_HZ is 100 on Linux.
_BOOT_BTIME="$(awk '/^btime /{print $2}' /proc/stat 2>/dev/null)"
record_alive_ticks() {
  # NOW is an epoch wall clock only in precise mode; the whole-second fallback
  # counts SECONDS since shell start, which cannot be converted to ticks.
  [ "$WHOLE" = "0" ] && [ -n "${_BOOT_BTIME:-}" ] && LAST_ALIVE_TICKS=$(( (NOW / 1000000 - _BOOT_BTIME) * 100 ))
}
record_alive_ticks
while kill -0 "$CHILD" 2>/dev/null; do
  sleep 0.25
  now_us; record_alive_ticks
  cur="$(watch_size)"
  if [ "$cur" != "$last" ]; then last="$cur"; since=$NOW; continue; fi
  if idle_exceeded $((NOW - since)) "$idle" "$WHOLE" && kill -0 "$CHILD" 2>/dev/null; then
    [ -n "$marker" ] && printf 'no output growth for %ss\n' "$idle" > "$marker"
    kill_seat
    wait "$CHILD" 2>/dev/null
    exit 125
  fi
done
wait "$CHILD"
rc=$?
# The seat's own process has exited; whatever it left in its (proven) group — a
# stalled grandchild — goes too, but only while a live member proves the group
# is still the seat's (see group_still_seat); without that proof the group may
# be a reused stranger's and is never group-killed.
group_still_seat && kill -KILL -- "-$CHILD" 2>/dev/null
exit "$rc"
