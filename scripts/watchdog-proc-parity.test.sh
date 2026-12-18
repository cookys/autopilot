#!/usr/bin/env bash
# scripts/watchdog-proc-parity.test.sh — regression parity (Fleet-Task 01MA4B4HHM item 5):
# the NEW per-pid liveness / busy-descendant judgments in scripts/dispatch-hetero.sh must
# agree with the OLD whole-table-ps implementations on REAL processes.
#
# Old implementations are the pre-fix (HEAD) versions verbatim: the old
# _watchdog_worker_alive / _worker_has_busy_descendant read the whole table with
# `ps -e -o pid=,pgid=,state=` / `ps -e -o pid=,ppid=,stat=,comm=`; here they call the
# absolute /usr/bin/ps (same table, no PATH shim). New implementations are extracted from
# the working tree by awk (start-line pattern, brace-column-0 end). Real single sleep
# processes only (one child level, one zombie); every pid is killed at the end.
#
# Usage: timeout 120 bash scripts/watchdog-proc-parity.test.sh
# Exit: 0 = all scenarios agreed; 1 = divergence or setup failure.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DISPATCH="${REPO_ROOT}/scripts/dispatch-hetero.sh"

# --- sandbox scratch (never inside the repo tree) --------------------------------
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/wpp-$$.XXXXXX")"
PIDS=""
cleanup() {
  for p in $PIDS; do /bin/kill -9 "$p" 2>/dev/null; done
  rm -rf "$SANDBOX"
}
trap cleanup EXIT

fail() { echo "watchdog-proc-parity: FAIL: $*" >&2; cleanup; exit 1; }

# --- extract the NEW implementations from the working tree ------------------------
# Function definitions start at column 0; the names carry no regex metacharacters,
# so a plain prefix match is exact (call sites and comments are indented/#-prefixed).
extract_fn() { # $1 = name prefix, $2 = out-file (appended)
  awk -v pat="$1" '
    index($0, pat) == 1 { inf=1 }
    inf { if ($0 == "}") { print; exit }; print }
  ' "$DISPATCH" >> "$2" || return 1
  [ -s "$2" ] || return 1
}
NEW_SRC="$SANDBOX/new-fns.sh"
: > "$NEW_SRC"
extract_fn '_watchdog_proc_stat_rest() {' "$NEW_SRC" || fail "extract _watchdog_proc_stat_rest"
extract_fn '_watchdog_group_has_live_member() {' "$NEW_SRC" || fail "extract _watchdog_group_has_live_member"
extract_fn '_watchdog_worker_alive() {' "$NEW_SRC" || fail "extract _watchdog_worker_alive"
extract_fn '_worker_has_busy_descendant() {' "$NEW_SRC" || fail "extract _worker_has_busy_descendant"
# shellcheck disable=SC1090
. "$NEW_SRC"

# --- OLD implementations: verbatim pre-fix bodies, /usr/bin/ps absolute ------------
old_worker_alive() {
  local pid="" pgid="" st="" out="" ps_rc=0
  local rp="${WORKER_RP:-}"
  local target=""
  local rp_dead=1 group_dead=1
  if [ -n "${SCOPE_UNIT:-}" ]; then
    target="${WORKER_FALLBACK_PGID:-}"
  else
    target="${WORKER_SID:-}"
    [ -n "$target" ] || target="${WORKER_FALLBACK_PGID:-}"
  fi
  # Neither identifier: unknown, hence alive.
  if [ -z "$rp" ] && [ -z "$target" ]; then
    return 0
  fi
  out="$(/usr/bin/ps -e -o pid=,pgid=,state= 2>/dev/null)" || ps_rc=$?
  if [ "$ps_rc" -ne 0 ] || [ -z "$out" ]; then
    return 0
  fi
  while read -r pid pgid st || [ -n "${pid:-}" ]; do
    pid="${pid#"${pid%%[![:space:]]*}"}"
    pid="${pid%"${pid##*[![:space:]]}"}"
    pgid="${pgid#"${pgid%%[![:space:]]*}"}"
    pgid="${pgid%"${pgid##*[![:space:]]}"}"
    st="${st#"${st%%[![:space:]]*}"}"
    st="${st%"${st##*[![:space:]]}"}"
    [ -n "$pid" ] || continue
    case "$st" in
      Z*) continue ;;
    esac
    if [ -n "$rp" ] && [ "$pid" = "$rp" ]; then
      rp_dead=0
    fi
    if [ -n "$target" ] && [ "$pgid" = "$target" ]; then
      group_dead=0
    fi
  done <<EOF
$out
EOF
  if [ "$rp_dead" -eq 1 ] && [ "$group_dead" -eq 1 ]; then
    return 1
  fi
  return 0
}

old_busy_descendant() {
  local rp="$1" out ps_rc=0
  out="$(/usr/bin/ps -e -o pid=,ppid=,stat=,comm= 2>/dev/null)" || ps_rc=$?
  { [ "$ps_rc" -eq 0 ] && [ -n "$out" ]; } || return 0
  printf '%s\n' "$out" | awk -v root="$rp" '
    { pid=$1; ppid=$2; st=$3; comm=$4
      if (st ~ /^Z/) next
      kids[ppid]++; kid[ppid]=pid; name[pid]=comm }
    END {
      r=root
      while ((name[r]=="setsid" || name[r]=="sudo") && kids[r]==1) r=kid[r]
      exit (kids[r]>0 ? 0 : 1)
    }'
}

# --- helpers -----------------------------------------------------------------------
# state of a pid as one token: Z / S / R / GONE / UNKNOWN
pid_state() {
  local s
  if [ ! -d "/proc/$1" ]; then echo GONE; return; fi
  IFS= read -r s < "/proc/$1/stat" 2>/dev/null || s=""
  case "$s" in
    *") "*) printf '%s' "${s##*) }" | cut -d' ' -f1 ;;
    *) echo UNKNOWN ;;
  esac
}

wait_for() { # $1 = condition description, $2 = max 0.1s ticks, rest = command
  local desc="$1" ticks="$2"; shift 2
  local i=0
  while ! "$@" 2>/dev/null && [ "$i" -lt "$ticks" ]; do /bin/sleep 0.1; i=$((i + 1)); done
  "$@" 2>/dev/null || { fail "timed out waiting for: $desc"; }
}

PGID_OF=""
pgid_of() { PGID_OF="$(/usr/bin/ps -o pgid= -p "$1" 2>/dev/null | tr -d ' ')"; }

# compare ONE judgment: $1 label, $2 old fn, $3 new fn, $4.. args
COMPARE_RC=0
compare() {
  local label="$1" oldfn="$2" newfn="$3"; shift 3
  local oldrc=7 newrc=7
  "$oldfn" "$@"; oldrc=$?
  "$newfn" "$@"; newrc=$?
  if [ "$oldrc" -ne "$newrc" ]; then
    echo "  MISMATCH $label: old rc=$oldrc new rc=$newrc" >&2
    COMPARE_RC=1
  else
    echo "  ok: $label (rc=$oldrc)"
  fi
}

# run all judgments for the current ROOT_PID/ROOT_PGID; $1 = scenario label
SCEN_RC=0
run_scenario() {
  local label="$1" mode
  echo "scenario: $label (root=$ROOT_PID pgid=$ROOT_PGID)"
  # busy-descendant parity
  compare "busy-descendant" old_busy_descendant _worker_has_busy_descendant "$ROOT_PID"
  # liveness parity: pid-only, group-only, pid+group (SCOPE_UNIT unset = SID path)
  for mode in rp group both; do
    unset SCOPE_UNIT
    case "$mode" in
      rp)    WORKER_RP="$ROOT_PID"; WORKER_SID=""; WORKER_FALLBACK_PGID="" ;;
      group) WORKER_RP=""; WORKER_SID="$ROOT_PGID"; WORKER_FALLBACK_PGID="" ;;
      both)  WORKER_RP="$ROOT_PID"; WORKER_SID="$ROOT_PGID"; WORKER_FALLBACK_PGID="" ;;
    esac
    export WORKER_RP WORKER_SID WORKER_FALLBACK_PGID
    compare "alive[$mode]" old_worker_alive _watchdog_worker_alive
  done
  unset WORKER_RP WORKER_SID WORKER_FALLBACK_PGID
}

# --- scenario 1: live root (own group) with ONE live sleep child -------------------
# setsid makes bash the group leader; its single sleep child keeps the pgid.
echo "== building scenario 1: live root + one child =="
CHILD_FILE="$SANDBOX/child1"
/usr/bin/setsid /bin/bash -c '/usr/bin/sleep 60 & printf "%s" "$!" > "$1"; wait' _ "$CHILD_FILE" &
ROOT_PID=$!
PIDS="$PIDS $ROOT_PID"
wait_for "child pid file" 50 test -s "$CHILD_FILE"
CHILD_PID="$(cat "$CHILD_FILE")"
PIDS="$PIDS $CHILD_PID"
pgid_of "$ROOT_PID"
[ -n "$PGID_OF" ] || fail "pgid of live root unreadable"
ROOT_PGID="$PGID_OF"
run_scenario "live-root+child"   # expect: busy=0, alive=0 in all modes

# --- scenario 2: same root and child, both killed -> dead / not busy ---------------
echo "== killing scenario-1 processes =="
/bin/kill -9 "$ROOT_PID" "$CHILD_PID" 2>/dev/null
wait_for "root gone" 50 test ! -d "/proc/$ROOT_PID"
wait_for "child gone" 50 test ! -d "/proc/$CHILD_PID"
run_scenario "dead-root+dead-group"   # expect: busy=1, alive=1 in all modes
# (the old group scan sees no row with pgid=$ROOT_PGID; the new group check finds no
#  live member under init — both proven-dead.)

# --- scenario 3: live root, NO children -> not busy, alive -------------------------
echo "== building scenario 3: live root, no child =="
/usr/bin/setsid /usr/bin/sleep 60 &
ROOT_PID=$!
PIDS="$PIDS $ROOT_PID"
wait_for "root stat" 50 test -d "/proc/$ROOT_PID"
pgid_of "$ROOT_PID"
ROOT_PGID="$PGID_OF"
[ -n "$ROOT_PGID" ] || fail "pgid of scenario-3 root unreadable"
run_scenario "live-root-no-child"   # expect: busy=1, alive=0 in all modes
# NOTE: killing this root leaves its group empty (no other members, no orphans),
# so no scenario-4-style "orphan keeps the group alive" case is synthesized here:
# a synthetic orphan would require reparenting through init, which the host's init
# may reap at any time and is not a real dispatch topology.

# --- scenario 4 (best effort): unreaped zombie child -> zombie root is dead ---------
# A parent that forks sleep and EXITS without reaping; the sleep stays Z until init
# reaps it. If the host reaps instantly, the scenario is skipped (reported, not failed).
echo "== building scenario 4: zombie root =="
# A bash parent forks sleep and EXITS without reaping; the sleep stays Z until init
# reaps it. If the host reaps instantly, the scenario is skipped (reported, not failed).
# The zombie pid is read from /proc BEFORE the parent exits (race-free).
Z_PARENT_LOG="$SANDBOX/zparent"
/usr/bin/setsid /bin/bash -c '
  /usr/bin/sleep 60 &
  z=$!
  printf "%s" "$z" > "$1"
  exit 0
' _ "$Z_PARENT_LOG" >/dev/null 2>&1 &
Z_PARENT=$!
PIDS="$PIDS $Z_PARENT"
wait_for "zombie pid file" 50 test -s "$Z_PARENT_LOG"
Z_PID="$(cat "$Z_PARENT_LOG")"
wait_for "zombie parent exit" 50 sh -c "! kill -0 $Z_PARENT 2>/dev/null"
wait "$Z_PARENT" 2>/dev/null
# The sleep must now be Z (or already reaped by init -> skip).
if [ "$(pid_state "$Z_PID")" = "Z" ]; then
  PIDS="$PIDS $Z_PID"
  ROOT_PID="$Z_PID"
  pgid_of "$ROOT_PID"
  ROOT_PGID="$PGID_OF"
  if [ -n "$ROOT_PGID" ]; then
    # Old group scan skips Z rows -> group dead; new: zombie target is not a member,
    # and the bounded init walk finds no live member with that pgid -> dead. Busy:
    # old awk skips Z rows (no kids) -> 1; new: zombie root -> return 1.
    run_scenario "zombie-root"   # expect: busy=1, alive=1 in all modes
    SCENARIOS_RAN=4
  else
    echo "  skipped: zombie pgid unreadable"
    SCENARIOS_RAN=3
  fi
else
  echo "  skipped: host reaped the zombie before it could be observed (state=$(pid_state "$Z_PID"))"
  SCENARIOS_RAN=3
fi

echo "watchdog-proc-parity: scenarios compared = ${SCENARIOS_RAN:-3}"
[ "$COMPARE_RC" -eq 0 ] || { echo "watchdog-proc-parity: FAIL: old/new divergence above" >&2; exit 1; }
echo "watchdog-proc-parity: PASS (old whole-table-ps vs new per-pid readings agreed on every scenario)"
exit 0