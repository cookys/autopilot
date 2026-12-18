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
  local c f kids_txt unreadable=0
  for f in /proc/"$1"/task/*/children; do
    [ -e "$f" ] || continue            # gone: the thread exited, proven
    if [ ! -r "$f" ]; then unreadable=1; continue; fi
    if ! kids_txt="$(cat "$f" 2>/dev/null)"; then unreadable=1; continue; fi
    for c in $kids_txt; do
      [ -n "$c" ] || continue
      descendants "$c"; printf '%s\n' "$c"
    done
  done
  [ "$unreadable" -eq 0 ] || return 1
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

# rc 0 when $CHILD (the identity-verified seat leader) is its own process
# group leader, so `kill -$CHILD` cannot reach a stranger group. The proof is
# the RECORDED pgid captured at fork (CHILD_PGID): a pgid is never reassigned
# while it has live members, so pgid == $CHILD means the seat leads its own
# group and the group kill is safe. rc 1 when it is not a group leader (job
# control did not isolate: bare-pid kill only); rc 2 when the pgid was never
# recorded (unreadable at fork): fail closed.
seat_is_group_leader() {
  case "${CHILD_PGID:-}" in
    ''|*[!0-9]*) return 2 ;;
  esac
  [ "$CHILD_PGID" = "$CHILD" ] && return 0
  return 1
}

# Descendants of the identity-verified leader, fail-closed: an unreadable
# children listing marks "busy/unknown" (never "empty") — the walk stops there
# and the caller does not treat the missing pids as proof of anything.
kill_seat_descendants() { # <pid>: kill each descendant found; unreadable listing = stop
  local c f kids_txt unreadable=0
  for f in /proc/"$1"/task/*/children; do
    [ -e "$f" ] || continue            # gone: the thread exited, proven
    if [ ! -r "$f" ]; then unreadable=1; continue; fi
    if ! kids_txt="$(cat "$f" 2>/dev/null)"; then
      # A cat failure here is a TOCTOU race with the thread exiting (the glob
      # saw it, the read did not) — the pid is GONE, proven, not unknown.
      # Only an unreadable listing of a LIVE thread is the fail-closed case.
      [ -e "$f" ] || continue
      unreadable=1
      continue
    fi
    for c in $kids_txt; do
      [ -n "$c" ] || continue
      kill_seat_descendants "$c"
      kill -KILL "$c" 2>/dev/null
    done
  done
  [ "$unreadable" -eq 0 ] || return 1  # fail-closed marker; caller just stops
  return 0
}

# Kill the recorded seat (pid, starttime) and, while its identity holds, the
# group/leader/descendants the launch topology actually created.
#   rc 0: the recorded seat is dead (gone / zombie / pid reused): signal NOTHING.
#   rc 1: leader identity proven alive: group kill only when the leader is its
#         own group leader (pid == pgid); descendants reaped separately.
#   rc 2: unknown: fail closed — the group and leader kills are still attempted
#         (an unreadable stat is not proof of reuse).
# psfix round 3 (01MA4B4HHMDXSX763M3ZHN8RHD): signal ONLY the recorded seat
# leader's own group, and only while its (pid, starttime) identity holds. A
# reused pid or a gone leader means the group kill would target a stranger
# pgid — never signalled. The group kill is verified against pgid == pid of
# the live identity (job control can fail to isolate); descendants of the
# verified leader are killed separately, fail-closed.
kill_seat() {
  local leader_state grp_state
  seat_leader_alive; leader_state=$?
  case "$leader_state" in
    0)
      seat_is_group_leader; grp_state=$?
      if [ "$grp_state" -eq 0 ]; then
        kill -KILL -- "-$CHILD" 2>/dev/null   # identity-verified: this group is the seat's
      fi
      kill -KILL "$CHILD" 2>/dev/null
      kill_seat_descendants "$CHILD" || true  # unreadable: busy/unknown, nothing more to do
      ;;
    2)
      # Unknown: fail closed — attempt the group and leader kills anyway
      # (an unreadable stat is not proof of reuse).
      kill -KILL -- "-$CHILD" 2>/dev/null
      kill -KILL "$CHILD" 2>/dev/null
      ;;
    *)
      # Gone / zombie / reused pid: the recorded seat is dead. Signal NOTHING
      # (pid-reuse guard: the current holder of $CHILD is not our seat) —
      # EXCEPT the group when the recorded pgid proves it is still the seat's:
      # pgid == $CHILD means job control isolated the leader into its own
      # group, and a pgid is never reassigned while live members remain — so a
      # stalled grandchild left by the exited leader is still in our group and
      # must be reaped. pgid != $CHILD: the group is the watcher's own, and
      # `kill -- -$CHILD` would target the leader pid as a pgid that may now
      # belong to a stranger: never signalled.
      [ "${CHILD_PGID:-}" = "$CHILD" ] && kill -KILL -- "-$CHILD" 2>/dev/null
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
CHILD_PGID="$(proc_pgid "$CHILD" 2>/dev/null || true)"
set +m
exec 5>&-
trap 'kill_seat; wait "$CHILD" 2>/dev/null; exit 143' TERM INT

last="$(watch_size)"; now_us; since=$NOW
while kill -0 "$CHILD" 2>/dev/null; do
  sleep 0.25
  cur="$(watch_size)"
  if [ "$cur" != "$last" ]; then last="$cur"; now_us; since=$NOW; continue; fi
  now_us
  if idle_exceeded $((NOW - since)) "$idle" "$WHOLE" && kill -0 "$CHILD" 2>/dev/null; then
    [ -n "$marker" ] && printf 'no output growth for %ss\n' "$idle" > "$marker"
    kill_seat
    wait "$CHILD" 2>/dev/null
    exit 125
  fi
done
wait "$CHILD"
rc=$?
# The seat's own process has exited; whatever it left in its group (a stalled
# grandchild) goes too — but ONLY while the recorded identity proves the group
# is still the seat's (psfix round 3: a pid reused after the seat exited must
# never be group-killed).
# A leader that already exited leaves its pgid valid as long as the seat left
# members behind: a pgid is never reassigned while it has live members, so
# `kill -- -$CHILD` reaches only the seat's own group when the recorded pgid
# equals $CHILD (job control gave the leader its own group). When job control
# did not isolate the leader, its pgid is the watcher's own — the descendant
# walk (identity-verified) is the only safe reap, and the watcher must never
# group-kill its own group.
seat_leader_alive
case $? in
  0)
    [ "${CHILD_PGID:-}" = "$CHILD" ] && kill -KILL -- "-$CHILD" 2>/dev/null
    kill -KILL "$CHILD" 2>/dev/null
    kill_seat_descendants "$CHILD" || true
    ;;
  2)
    # Unknown: fail closed — attempt the group and leader kills anyway
    # (an unreadable stat is not proof of reuse).
    kill -KILL -- "-$CHILD" 2>/dev/null
    kill -KILL "$CHILD" 2>/dev/null
    ;;
  1)
    # Gone / zombie / reused pid: never signal the pid itself. The group kill
    # is allowed only while the recorded pgid proves the group is still the
    # seat's: pgid == $CHILD means job control isolated the leader, and a pgid
    # is never reassigned while live members remain — so a stalled grandchild
    # left behind by the exited leader is still in our group and must be
    # reaped. When pgid != $CHILD the group is the watcher's own: signal
    # nothing here (the leader's death already ended its own descendants).
    [ "${CHILD_PGID:-}" = "$CHILD" ] && kill -KILL -- "-$CHILD" 2>/dev/null
    ;;
esac
exit "$rc"
