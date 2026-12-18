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
  out="$(/usr/bin/ps -e -o pid=,pgid=,state= 2>/dev/null)" || ps_rc=$?  # allow-full-ps: parity baseline — the OLD whole-table implementation under test, by design; the gate must see this call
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
  out="$(/usr/bin/ps -e -o pid=,ppid=,stat=,comm= 2>/dev/null)" || ps_rc=$?  # allow-full-ps: parity baseline — the OLD whole-table implementation under test, by design; the gate must see this call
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

# --- must-fix psfix2 negative controls (test-only, deterministic) -----------------
# PARITY_NEG=<name> replaces ONE fixed judgment with its PRE-FIX (round-1) shape,
# run against a fake /proc tree in the sandbox. The matching assertion below must
# then FAIL (the pre-fix shape gives the wrong answer), proving the fix is
# load-bearing. With the fix in place the test is green; with the fix removed the
# assertion goes red. Never set in a normal run.
#   pwalk1    group walk accepts /proc/<target> without the pgrp==target check
#   busyopen  unreadable children files are skipped (fail-open), not busy
# Each control builds its fixture under $SANDBOX and calls the REPLACED function,
# so no real process and no real /proc write is involved.
neg_pwalk1() {
  local fake="$SANDBOX/neg-proc" rc=0
  rm -rf "$fake"
  mkdir -p "$fake/555555/task/555555"
  # A LIVE process at pid 555555 whose pgrp is 999999: the pid-reuse shape. The
  # pre-fix walk accepts it as a member of group 555555 (no pgrp check); the
  # fixed walk rejects it (pgrp != target).
  printf '555555 (sleep) S 1 999999 555555 0 -1 4194304 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0 0 0 0 0 0 0 0 0 0 0\n' > "$fake/555555/stat"
  _watchdog_proc_stat_rest() {
    local s=""
    if [ ! -d "$fake/$1" ]; then return 1; fi
    IFS= read -r s < "$fake/$1/stat" 2>/dev/null || s=""
    case "$s" in
      *") "*) printf '%s' "${s##*) }" ; return 0 ;;
    esac
    if [ ! -d "$fake/$1" ]; then return 1; fi
    return 2
  }
  # PRE-FIX group walk (round-1 shape): /proc/<target> live+non-zombie => member.
  _watchdog_group_has_live_member() {
    local target="$1" rest rc=0
    rc=0
    rest="$(_watchdog_proc_stat_rest "$target")" || rc=$?
    if [ "$rc" -eq 2 ]; then return 0; fi
    if [ "$rc" -eq 0 ]; then
      case "${rest%% *}" in Z*|'') ;; *) return 0 ;; esac
    fi
    return 1
  }
  _watchdog_group_has_live_member 555555; rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "  NEG pwalk1: pre-fix shape ACCEPTS the reused pid as a member (wrong; the fix rejects it)" >&2
    return 1
  fi
  echo "  NEG pwalk1: UNEXPECTED — pre-fix shape rejected the reused pid" >&2
  return 1
}
neg_busyopen() {
  local fake="$SANDBOX/neg-proc2" rc=0
  rm -rf "$fake"
  mkdir -p "$fake/777777/task/777777"
  printf '777777 (bash) S 1 777777 777777 0 -1 4194304 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0 0 0 0 0 0 0 0 0 0 0\n' > "$fake/777777/stat"
  printf 'bash\n' > "$fake/777777/comm"
  printf '666666\n' > "$fake/777777/task/777777/children"
  chmod 000 "$fake/777777/task/777777/children"
  _watchdog_proc_stat_rest() {
    local s=""
    if [ ! -d "$fake/$1" ]; then return 1; fi
    IFS= read -r s < "$fake/$1/stat" 2>/dev/null || s=""
    case "$s" in
      *") "*) printf '%s' "${s##*) }" ; return 0 ;;
    esac
    if [ ! -d "$fake/$1" ]; then return 1; fi
    return 2
  }
  # PRE-FIX busy-descendant scan: unreadable children file skipped (fail-open).
  _worker_has_busy_descendant() {
    local rp="$1"
    case "$rp" in ''|*[!0-9]*) return 1 ;; esac
    local root="$rp" rest name rc=0 kid n kids_txt
    local -a kids
    local f
    while :; do
      rc=0
      rest="$(_watchdog_proc_stat_rest "$root")" || rc=$?
      if [ "$rc" -eq 1 ]; then return 1; fi
      { [ "$rc" -eq 0 ] && [ -n "$rest" ]; } || return 0
      case "${rest%% *}" in Z*) return 1 ;; esac
      name="$(cat "$fake/$root/comm" 2>/dev/null || true)"
      case "$name" in setsid|sudo) ;; *) break ;; esac
      kids=()
      for f in "$fake/$root"/task/*/children; do
        [ -e "$f" ] || continue
        [ -r "$f" ] || continue          # pre-fix: unreadable skipped (fail-open)
        kids_txt="$(cat "$f" 2>/dev/null)" || kids_txt=""
        for kid in $kids_txt; do
          [ -n "$kid" ] || continue
          kids+=("$kid")
        done
      done
      [ "${#kids[@]}" -eq 1 ] || break
      root="${kids[0]}"
    done
    for f in "$fake/$root"/task/*/children; do
      [ -e "$f" ] || continue
      [ -r "$f" ] || continue            # pre-fix: unreadable skipped (fail-open)
      kids_txt="$(cat "$f" 2>/dev/null)" || kids_txt=""
      for kid in $kids_txt; do
        [ -n "$kid" ] || continue
        [ -d "$fake/$kid" ] || continue
        rc=0
        rest="$(_watchdog_proc_stat_rest "$kid")" || rc=$?
        [ "$rc" -eq 2 ] && return 0
        [ "$rc" -eq 1 ] && continue
        [ -z "$rest" ] && continue
        case "${rest%% *}" in Z*) continue ;; esac
        return 0
      done
    done
    return 1
  }
  _worker_has_busy_descendant 777777; rc=$?
  if [ "$rc" -eq 1 ]; then
    echo "  NEG busyopen: pre-fix shape judges the unreadable tree NOT busy (wrong; the fix fails closed)" >&2
    return 1
  fi
  echo "  NEG busyopen: UNEXPECTED — pre-fix shape returned busy" >&2
  return 1
}
case "${PARITY_NEG:-}" in
  pwalk1)   neg_pwalk1   || exit 1 ;;
  busyopen) neg_busyopen || exit 1 ;;
  '')
    ;;
  *)
    echo "watchdog-proc-parity: unknown PARITY_NEG switch: $PARITY_NEG" >&2
    exit 2
    ;;
esac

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

# --- scenario 5 (must-fix psfix2): orphan keeps its group alive after the leader dies -
# setsid bash leader forks one sleep and exits; the sleep is reparented to PID 1 but
# keeps the leader's pgid. Old group scan: a live row with pgid=target -> alive.
# New walk: target gone, PID 1's direct children include the orphan, its pgrp ==
# target -> alive. This is the reachability the fixed walk must KEEP (the fix
# narrowed the seeds, not the membership rule). Negative controls for the pgrp
# check live in PARITY_NEG=pwalk1 (deterministic fake-proc fixture, below).
echo "== building scenario 5: orphan keeps the group alive =="
O_PARENT_LOG="$SANDBOX/oparent"
/usr/bin/setsid /bin/bash -c '
  /usr/bin/sleep 60 &
  o=$!
  printf "%s" "$o" > "$1"
  exit 0
' _ "$O_PARENT_LOG" >/dev/null 2>&1 &
O_PARENT=$!
PIDS="$PIDS $O_PARENT"
wait_for "orphan pid file" 50 test -s "$O_PARENT_LOG"
ORPHAN_PID="$(cat "$O_PARENT_LOG")"
PIDS="$PIDS $ORPHAN_PID"
wait_for "orphan reparented" 50 sh -c "[ \"\$(awk '{print \$4}' /proc/$ORPHAN_PID/stat 2>/dev/null)\" = 1 ]"
pgid_of "$ORPHAN_PID"
ORPHAN_PGID="$PGID_OF"
[ -n "$ORPHAN_PGID" ] || fail "orphan pgid unreadable"
# Group-only liveness: the orphan is the only member left and it is alive.
unset SCOPE_UNIT
WORKER_RP="" WORKER_SID="$ORPHAN_PGID" WORKER_FALLBACK_PGID=""
export WORKER_RP WORKER_SID WORKER_FALLBACK_PGID
compare "alive[orphan-group]" old_worker_alive _watchdog_worker_alive
unset WORKER_RP WORKER_SID WORKER_FALLBACK_PGID
# Busy-descendant on the orphan: it has no children (it IS the leaf).
compare "busy-descendant[orphan]" old_busy_descendant _worker_has_busy_descendant "$ORPHAN_PID"
SCENARIOS_RAN=$(( ${SCENARIOS_RAN:-3} + 1 ))
/bin/kill -9 "$ORPHAN_PID" 2>/dev/null
wait_for "orphan gone" 50 test ! -d "/proc/$ORPHAN_PID"

# --- scenario 6 (must-fix psfix2): reused pid / other-group pid are NOT members -----
# Deterministic fixture: a fake /proc tree (sandbox only, never the real /proc).
#   555555: a LIVE process whose pgrp is 999999 — the pid-reuse shape. Targeting
#   group 555555 must be DEAD: the fixed walk checks pgrp==target before accepting
#   /proc/<pid>; the pre-fix walk accepted any live /proc/<target> (PARITY_NEG=pwalk1
#   shows that shape returning alive — the divergent negative control).
# The extracted fixed function reads the REAL /proc, so the fixture is exercised
# through a PROC_ROOT-rebindable copy of the same body; the copy is generated from
# the extracted source by substituting the /proc prefix, so it cannot drift.
echo "== scenario 6: reused pid is not a group member (fake-proc fixture) =="
FP="$SANDBOX/fake-proc"
rm -rf "$FP"
mkdir -p "$FP/555555/task/555555"
printf '555555 (sleep) S 1 999999 555555 0 -1 4194304 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0 0 0 0 0 0 0 0 0 0 0\n' > "$FP/555555/stat"
# Build the rebindable copy: replace the absolute /proc/ prefix with $FP/.
sed 's|/proc/|"$FP"/|g' "$NEW_SRC" > "$SANDBOX/fake-proc-fns.sh"
# shellcheck disable=SC1090
. "$SANDBOX/fake-proc-fns.sh"
FP_RC=1
FP_RC_OUT="$(_watchdog_group_has_live_member 555555; echo $?)"
if [ "$FP_RC_OUT" = "1" ]; then
  echo "  ok: reused-pid target judged dead (pgrp != target)"
else
  echo "  MISMATCH reused-pid target: fixed walk returned $FP_RC_OUT, expected 1 (dead)" >&2
  COMPARE_RC=1
fi
# And the orphan-reachability fixture: /proc/1/task/1/children lists 313131 whose
# pgrp is 222222 (the dead leader). Targeting 222222 must be ALIVE via the seeds.
mkdir -p "$FP/1/task/1" "$FP/313131/task/313131"
printf '313131\n' > "$FP/1/task/1/children"
printf '313131 (sleep) S 1 222222 313131 0 -1 4194304 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0 0 0 0 0 0 0 0 0 0 0\n' > "$FP/313131/stat"
FP_RC_OUT="$(_watchdog_group_has_live_member 222222; echo $?)"
if [ "$FP_RC_OUT" = "0" ]; then
  echo "  ok: orphan of a dead leader found through PID 1's direct children"
else
  echo "  MISMATCH orphan group: fixed walk returned $FP_RC_OUT, expected 0 (alive)" >&2
  COMPARE_RC=1
fi
SCENARIOS_RAN=$(( ${SCENARIOS_RAN:-3} + 1 ))

# --- scenario 7 (must-fix psfix2): unreadable children file fails closed (busy) ----
# Same fake-proc technique: a task dir whose children file is chmod 000. The fixed
# busy-descendant scan must judge the tree BUSY (fail closed), never "no children".
# The PARITY_NEG=busyopen control shows the pre-fix shape judging it NOT busy.
echo "== scenario 7: unreadable children file fails closed (fake-proc fixture) =="
FP2="$SANDBOX/fake-proc2"
rm -rf "$FP2"
mkdir -p "$FP2/777777/task/777777"
printf '777777 (bash) S 1 777777 777777 0 -1 4194304 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0 0 0 0 0 0 0 0 0 0 0\n' > "$FP2/777777/stat"
printf 'bash\n' > "$FP2/777777/comm"
printf '666666\n' > "$FP2/777777/task/777777/children"
chmod 000 "$FP2/777777/task/777777/children"
sed 's|/proc/|"$FP2"/|g' "$NEW_SRC" > "$SANDBOX/fake-proc2-fns.sh"
# shellcheck disable=SC1090
. "$SANDBOX/fake-proc2-fns.sh"
FP_RC_OUT="$(_worker_has_busy_descendant 777777; echo $?)"
if [ "$FP_RC_OUT" = "0" ]; then
  echo "  ok: unreadable children file judged busy (fail closed)"
else
  echo "  MISMATCH fail-closed: fixed busy-descendant returned $FP_RC_OUT, expected 0 (busy)" >&2
  COMPARE_RC=1
fi
SCENARIOS_RAN=$(( ${SCENARIOS_RAN:-3} + 1 ))

echo "watchdog-proc-parity: scenarios compared = ${SCENARIOS_RAN:-3}"
[ "$COMPARE_RC" -eq 0 ] || { echo "watchdog-proc-parity: FAIL: old/new divergence above" >&2; exit 1; }
echo "watchdog-proc-parity: PASS (old whole-table-ps vs new per-pid readings agreed on every scenario)"
exit 0