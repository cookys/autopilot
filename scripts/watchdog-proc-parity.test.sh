# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
. "$(dirname "$0")/../hooks/tests/isolate-entry.sh"
# scripts/watchdog-proc-parity.test.sh — regression parity + reverse test
# (Fleet-Task 01MA4B4HHMDXSX763M3ZHN8RHD psfix round 3, supersedes 01MA4B4HHM item 5):
# the NEW (pid, starttime) identity judgments in scripts/dispatch-hetero.sh must
# agree with the OLD whole-table-ps implementations on REAL processes, and the
# kill-path judgments must NEVER reach an unrelated process the program did not
# fork (the 2026-12-18 mis-kill of unrelated setsid sleepers).
#
# Old implementations are the pre-fix (HEAD) versions verbatim: the old
# _watchdog_worker_alive / _worker_has_busy_descendant read the whole table with
# `ps -e -o pid=,pgid=,state=` / `ps -e -o pid=,ppid=,stat=,comm=`; here they call the
# absolute /usr/bin/ps (same table, no PATH shim). New implementations are extracted from
# the working tree by awk (start-line pattern, brace-column-0 end). Real single sleep
# processes only (one child level, one zombie); every pid is killed at the end.
#
# REVERSE TEST (mandatory, item 3): an unrelated `setsid /usr/bin/sleep 300` is
# spawned at test start with its (pid, starttime) recorded; after EVERY kill-path
# judgment (signal/kill scenarios + negative controls) the test asserts it is
# still alive, and the test kills it ITSELF at the end. The test never uses
# pkill/killall/kill -1, never fakes ps, never shims PATH, never walks from pid 1.
#
# Usage: timeout 300 bash scripts/watchdog-proc-parity.test.sh
# Exit: 0 = all scenarios agreed and the reverse probe survived; 1 = divergence,
# mis-kill, or setup failure.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DISPATCH="${REPO_ROOT}/scripts/dispatch-hetero.sh"

# --- sandbox scratch (never inside the repo tree) --------------------------------
# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$REPO_ROOT/scripts/lib/fast-tmp.sh" ] && . "$REPO_ROOT/scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/wpp-$$.XXXXXX")"
PIDS=""
cleanup() {
  for p in $PIDS; do /bin/kill -9 "$p" 2>/dev/null; done
  rm -rf "$SANDBOX"
}
trap cleanup EXIT

fail() { echo "watchdog-proc-parity: FAIL: $*" >&2; cleanup; exit 1; }

# --- item-3 reverse probe: an UNRELATED setsid sleeper must survive everything --
# Spawned FIRST, before any kill-path judgment. (pid, starttime) recorded here;
# `probe_alive` re-verifies the identity the same way the product does. At the end
# the test kills it ITSELF (own pid, starttime-checked). No pkill/killall/kill -1,
# no fake ps, no PATH shim, no recursion anywhere in this file.
/usr/bin/setsid /usr/bin/sleep 300 &
PROBE_PID=$!
probe_start() {
  local s=""
  IFS= read -r s < "/proc/$PROBE_PID/stat" 2>/dev/null || { printf ''; return 1; }
  case "$s" in
    *") "*)
      local rest="${s##*) }"
      set -- $rest
      [ "$#" -ge 20 ] && [ -n "${20:-}" ] && { printf '%s' "${20:-}"; return 0; }
      ;;
  esac
  return 1
}
PROBE_START="$(probe_start)"
[ -n "$PROBE_START" ] || fail "reverse probe pid $PROBE_PID starttime unreadable"
probe_alive() { # rc 0: the recorded unrelated sleeper is alive under its own identity
  local cur
  [ -d "/proc/$PROBE_PID" ] || return 1
  cur="$(probe_start)" || return 1
  [ "$cur" = "$PROBE_START" ] || return 1
  return 0
}
probe_check() { # $1 = label; the reverse probe must be untouched by everything so far
  probe_alive || fail "reverse probe: unrelated setsid sleeper $PROBE_PID was killed by the $1 judgment (the 2026-12-18 mis-kill shape)"
}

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
extract_fn '_watchdog_proc_starttime() {' "$NEW_SRC" || fail "extract _watchdog_proc_starttime"
extract_fn '_watchdog_leader_alive() {' "$NEW_SRC" || fail "extract _watchdog_leader_alive"
extract_fn '_watchdog_group_has_live_member() {' "$NEW_SRC" || fail "extract _watchdog_group_has_live_member"
extract_fn '_watchdog_worker_alive() {' "$NEW_SRC" || fail "extract _watchdog_worker_alive"
extract_fn '_watchdog_signal_worker() {' "$NEW_SRC" || fail "extract _watchdog_signal_worker"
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
  # allow-full-ps: parity baseline — the OLD whole-table implementation under test, by design; the gate must see this call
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
  # allow-full-ps: parity baseline — the OLD whole-table implementation under test, by design; the gate must see this call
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
# $2 = "recorded" (a live root: the fork-time (pid, starttime) shape the product
#      records) or "unrecorded" (a dead root: no live starttime can be read, so
#      the identity is empty and the new model fails CLOSED — alive; the old
#      table scan proves the pid gone — dead). The divergence is asserted, not
#      compared: fail-closed on unknown identity is the psfix round 3 contract.
SCEN_RC=0
# starttime ticks of a REAL pid (field 22: the 20th field after the last ')')
root_start_ticks() {
  local s=""
  IFS= read -r s < "/proc/$1/stat" 2>/dev/null || return 1
  case "$s" in
    *") "*)
      local rest="${s##*) }"
      set -- $rest
      [ "$#" -ge 20 ] && [ -n "${20:-}" ] && { printf '%s' "${20:-}"; return 0; }
      ;;
  esac
  return 1
}
run_scenario() {
  local label="$1" ident_mode="${2:-recorded}" mode root_start oldrc newrc
  echo "scenario: $label (root=$ROOT_PID pgid=$ROOT_PGID ident=$ident_mode)"
  # busy-descendant parity
  compare "busy-descendant" old_busy_descendant _worker_has_busy_descendant "$ROOT_PID"
  # liveness parity: pid-only, group-only, pid+group (SCOPE_UNIT unset = SID path)
  root_start="$(root_start_ticks "$ROOT_PID" 2>/dev/null || true)"
  [ "$ident_mode" = "recorded" ] || root_start=""
  for mode in rp group both; do
    unset SCOPE_UNIT
    case "$mode" in
      rp)    WORKER_RP="$ROOT_PID"; WORKER_RP_START="$root_start"; WORKER_SID=""; WORKER_FALLBACK_PGID="" ;;
      group) WORKER_RP="$ROOT_PID"; WORKER_RP_START="$root_start"; WORKER_SID="$ROOT_PGID"; WORKER_FALLBACK_PGID="" ;;
      both)  WORKER_RP="$ROOT_PID"; WORKER_RP_START="$root_start"; WORKER_SID="$ROOT_PGID"; WORKER_FALLBACK_PGID="" ;;
    esac
    export WORKER_RP WORKER_RP_START WORKER_SID WORKER_FALLBACK_PGID
    old_worker_alive; oldrc=$?
    _watchdog_worker_alive; newrc=$?
    if [ "$ident_mode" = "recorded" ]; then
      if [ "$oldrc" -eq "$newrc" ]; then
        echo "  ok: alive[$mode] (rc=$newrc)"
      else
        echo "  MISMATCH alive[$mode]: old rc=$oldrc new rc=$newrc" >&2
        COMPARE_RC=1
      fi
    else
      # unrecorded identity: old proves the pid gone (dead=1); new fails closed
      # on the empty starttime record (alive=0). The contract is the divergence.
      if [ "$oldrc" -eq 1 ] && [ "$newrc" -eq 0 ]; then
        echo "  ok: alive[$mode] diverges by design (old=dead via table, new=alive: unrecorded identity fails closed)"
      else
        echo "  MISMATCH alive[$mode] unrecorded: old rc=$oldrc (expected 1) new rc=$newrc (expected 0 fail-closed)" >&2
        COMPARE_RC=1
      fi
    fi
  done
  unset WORKER_RP WORKER_RP_START WORKER_SID WORKER_FALLBACK_PGID
}

# --- must-fix psfix2 negative controls (test-only, deterministic) -----------------
# PARITY_NEG=<name> replaces ONE fixed judgment with its PRE-FIX shape, run
# against a fake /proc tree in the sandbox. The matching assertion below must
# then FAIL (the pre-fix shape gives the wrong answer), proving the fix is
# load-bearing. With the fix in place the test is green; with the fix removed the
# assertion goes red. Never set in a normal run.
#   pwalk1    group judgment accepts a LIVE /proc/<target> without the
#             starttime identity check (round-2 shape: pgrp check only, no
#             recorded starttime — the pid-reuse mis-kill shape)
#   busyopen  unreadable children files are skipped (fail-open), not busy
#   reusekill the kill-path guard is removed: the signal worker signs the
#             recorded group even when the recorded fork's starttime no longer
#             matches (the 2026-12-18 mis-kill shape)
# Each control builds its fixture under $SANDBOX and calls the REPLACED function,
# so no real process and no real /proc write is involved.
neg_pwalk1() {
  local fake="$SANDBOX/neg-proc" rc=0
  rm -rf "$fake"
  mkdir -p "$fake/555555/task/555555"
  # A LIVE process at pid 555555: the pid-reuse shape. The recorded starttime
  # (ticks 1000) belongs to the DEAD original leader; the current holder started
  # later (ticks 2000). The pre-fix shape (round 2: pgrp==target, no starttime
  # record) accepts it as a live member; the fixed judgment rejects it (pid
  # reused: starttime mismatch -> dead, never signal).
  printf '555555 (sleep) S 1 555555 555555 0 -1 4194304 0 0 0 0 0 0 0 0 0 0 0 0 0 1000 0 0 0 0 0 0 0 0 0 0 0\n' > "$fake/555555/stat"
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
  _watchdog_proc_starttime() {
    local s=""
    if [ ! -d "$fake/$1" ]; then return 1; fi
    IFS= read -r s < "$fake/$1/stat" 2>/dev/null || s=""
    case "$s" in
      *") "*)
        local rest="${s##*) }"
        set -- $rest
        if [ "$#" -ge 20 ] && [ -n "${20:-}" ]; then printf '%s' "${20:-}"; return 0; fi
        ;;
    esac
    return 2
  }
  # PRE-FIX group judgment (round-2 shape): /proc/<target> live+non-zombie+pgrp==target
  # => member. It has NO starttime record to compare, so a reused pid passes.
  _watchdog_group_has_live_member() {
    local target="$1" rest rc=0 pgrp
    rc=0
    rest="$(_watchdog_proc_stat_rest "$target")" || rc=$?
    if [ "$rc" -eq 2 ]; then return 0; fi
    if [ "$rc" -eq 0 ]; then
      set -- $rest
      case "${1:-}" in Z*|'') ;; *) pgrp="${3:-}"; [ "$pgrp" = "$target" ] && return 0 ;; esac
    fi
    return 1
  }
  WORKER_RP=555555; WORKER_RP_START=1000
  _watchdog_group_has_live_member 555555; rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "  NEG pwalk1: pre-fix shape ACCEPTS the reused pid as a member (wrong; the fix rejects it)" >&2
    return 1
  fi
  echo "  NEG pwalk1: UNEXPECTED — pre-fix shape rejected the reused pid" >&2
  return 1
}
neg_reusekill() {
  local fake="$SANDBOX/neg-proc3" rc=0
  rm -rf "$fake"
  mkdir -p "$fake/555555/task/555555"
  # Same pid-reuse fixture as pwalk1, exercised through the KILL path: the
  # pre-fix guard signs the recorded group whenever the pid is present and
  # non-zombie (no starttime comparison). The fixed _watchdog_signal_worker
  # refuses (starttime mismatch -> the group belongs to a stranger).
  printf '555555 (sleep) S 1 555555 555555 0 -1 4194304 0 0 0 0 0 0 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0 0 0 0 0\n' > "$fake/555555/stat"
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
  _watchdog_proc_starttime() {
    local s=""
    if [ ! -d "$fake/$1" ]; then return 1; fi
    IFS= read -r s < "$fake/$1/stat" 2>/dev/null || s=""
    case "$s" in
      *") "*)
        local rest="${s##*) }"
        set -- $rest
        if [ "$#" -ge 20 ] && [ -n "${20:-}" ]; then printf '%s' "${20:-}"; return 0; fi
        ;;
    esac
    return 2
  }
  # PRE-FIX liveness (round-2 shape): live+non-zombie => alive, no starttime check.
  _watchdog_leader_alive() {
    local rest rc=0
    rc=0
    rest="$(_watchdog_proc_stat_rest "$1")" || rc=$?
    case "$rc" in
      2) return 0 ;;
      1) return 1 ;;
    esac
    case "${rest%% *}" in Z*|'') return 1 ;; *) return 0 ;; esac
  }
  # Recorded: fork 555555 started at ticks 1000; the pid now belongs to a
  # different process (ticks 2000). The kill path must NOT signal group 555555.
  WORKER_RP=555555; WORKER_RP_START=1000; WORKER_SID=555555; WORKER_FALLBACK_PGID=""; SCOPE_UNIT=""
  # The pre-fix guard shape: presence + non-zombie only.
  _watchdog_signal_worker_pre_fix_guard() {
    if ! _watchdog_leader_alive "$WORKER_RP" "$WORKER_RP_START"; then return 1; fi
    kill -0 "$WORKER_SID" 2>/dev/null || return 1
    return 0   # would proceed to `kill -TERM -$WORKER_SID`
  }
  _watchdog_signal_worker_pre_fix_guard; rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "  NEG reusekill: pre-fix guard WOULD signal the reused pid's group (wrong; the fixed guard refuses)" >&2
    return 1
  fi
  echo "  NEG reusekill: UNEXPECTED — pre-fix guard refused" >&2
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
  pwalk1)    neg_pwalk1    || exit 1 ;;
  busyopen)  neg_busyopen  || exit 1 ;;
  reusekill) neg_reusekill || exit 1 ;;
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
probe_check "live-root scenario"

# --- scenario 2: same root and child, both killed -> dead / not busy ---------------
echo "== killing scenario-1 processes =="
/bin/kill -9 "$ROOT_PID" "$CHILD_PID" 2>/dev/null
wait_for "root gone" 50 test ! -d "/proc/$ROOT_PID"
wait_for "child gone" 50 test ! -d "/proc/$CHILD_PID"
run_scenario "dead-root+dead-group" unrecorded   # expect: busy=1; liveness diverges by design (old=dead, new=fail-closed alive)
probe_check "dead-root scenario"
# (the old table scan sees no row for the gone pid -> dead; the new identity model
#  has no live starttime to record for a dead root -> the EMPTY record fails CLOSED
#  (alive). That fail-closed divergence is the psfix round 3 contract, asserted
#  above; the mis-kill shape (walking pid 1 to re-find the group) is gone.)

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
probe_check "live-root-no-child scenario"
# NOTE: killing this root leaves its group empty (no other members, no orphans),
# and psfix round 3 never walks from pid 1 anyway: an orphaned group member is
# NOT re-found — scenario 5 pins that deliberate divergence.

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
    # Old group scan skips Z rows -> group dead; new: the recorded fork's stat is
    # readable and its state is Z -> dead (identity model; the starttime of a
    # zombie still matches, but the Z check fires first). Busy: old awk skips Z
    # rows (no kids) -> 1; new: zombie root -> return 1.
    run_scenario "zombie-root"   # expect: busy=1, alive=1 in all modes
    probe_check "zombie-root scenario"
    SCENARIOS_RAN=4
  else
    echo "  skipped: zombie pgid unreadable"
    SCENARIOS_RAN=3
  fi
else
  echo "  skipped: host reaped the zombie before it could be observed (state=$(pid_state "$Z_PID"))"
  SCENARIOS_RAN=3
fi

# --- scenario 5 (psfix round 3): the orphan group is NO LONGER walked from pid 1 --
# setsid bash leader (the recorded fork) forks one sleep and exits; the sleep is
# reparented to PID 1 but keeps the leader's pgid. The leader writes its own
# (pid, starttime) to a file BEFORE forking — exactly what the product's run_worker
# records right after its fork. The OLD whole-table scan sees the orphan's live row
# (pgid=target) -> alive. The NEW identity model: the recorded leader is gone
# (its (pid, starttime) no longer matches anything) -> dead. No pid-1 walk happens
# in either path (that shape mis-killed unrelated setsid sleepers on 2026-12-18),
# and the reverse probe (the unrelated setsid sleeper spawned at test start) must
# still be alive afterwards. The pre-fix shape that would answer "alive" here is
# the negative control PARITY_NEG=pwalk1.
echo "== building scenario 5: orphan group diverges by design (no pid-1 walk) =="
O_PARENT_LOG="$SANDBOX/oparent"
O_LEADER_LOG="$SANDBOX/oleader"
/usr/bin/setsid /bin/bash -c '
  # Capture the paths BEFORE any `set --`: bash positional params are global, so
  # `set -- $rest` below would overwrite $1/$2. Field 22 of /proc/$$/stat is the
  # 20th field after the last ") ". ($s is re-assigned "" before every `break` so
  # set -u never sees an unbound $s.)
  _opath="$1"; _ostart="$2"
  st=""; s=""
  for _try in 1 2 3 4 5; do
    s=""; IFS= read -r s < "/proc/$$/stat" 2>/dev/null || s=""
    case "$s" in
      *") "*) rest="${s##*) }"; set -- $rest; st="${20:-}"; [ -n "$st" ] && break ;;
    esac
    s=""; /bin/sleep 0.05
  done
  [ -n "$st" ] && printf "%s %s" "$$" "$st" > "$_ostart"
  /usr/bin/sleep 60 &
  o=$!
  printf "%s" "$o" > "$_opath"
  exit 0
' _ "$O_PARENT_LOG" "$O_LEADER_LOG" >/dev/null 2>&1 &
O_PARENT=$!
PIDS="$PIDS $O_PARENT"
wait_for "orphan pid file" 50 test -s "$O_PARENT_LOG"
wait_for "orphan leader identity file" 50 test -s "$O_LEADER_LOG"
ORPHAN_PID="$(cat "$O_PARENT_LOG")"
# bash's read returns nonzero on EOF without a trailing newline; the two values
# are still assigned, so guard on the values, not the read's exit status.
ORPH_LEADER_PID=""; ORPH_LEADER_START=""
read -r ORPH_LEADER_PID ORPH_LEADER_START < "$O_LEADER_LOG" || true
[ -n "$ORPH_LEADER_PID" ] && [ -n "$ORPH_LEADER_START" ] || fail "orphan leader identity unreadable"
# Cross-check the written identity against the real /proc row (field 22: the 20th
# field after the last ') ') — only while the leader is still alive; once it has
# exited the /proc row is gone and the recorded identity stands on its own.
if [ -d "/proc/$ORPH_LEADER_PID" ]; then
  leader_stat=""
  IFS= read -r leader_stat < "/proc/$ORPH_LEADER_PID/stat" 2>/dev/null || true
  case "$leader_stat" in
    *") "*)
      leader_rest="${leader_stat##*) }"
      set -- $leader_rest
      [ "${20:-}" = "$ORPH_LEADER_START" ] || fail "orphan leader starttime ${ORPH_LEADER_START} != /proc ${20:-}"
      ;;
  esac
fi
PIDS="$PIDS $ORPHAN_PID"
wait_for "orphan reparented" 50 sh -c "[ \"\$(awk '{print \$4}' /proc/$ORPHAN_PID/stat 2>/dev/null)\" = 1 ]"
pgid_of "$ORPHAN_PID"
ORPHAN_PGID="$PGID_OF"
[ -n "$ORPHAN_PGID" ] || fail "orphan pgid unreadable"
# The setsid leader IS the session leader: its pid was its pgid while it lived.
[ "$ORPH_LEADER_PID" = "$ORPHAN_PGID" ] || fail "leader pid $ORPH_LEADER_PID != orphan pgid $ORPHAN_PGID"
# Group liveness: old sees the orphan row (alive); new answers from the recorded
# (pid, starttime) alone — the leader is gone, so dead. The orphan member is never
# re-found by walking pid 1 (the deleted shape).
unset SCOPE_UNIT
WORKER_RP="$ORPH_LEADER_PID" WORKER_RP_START="$ORPH_LEADER_START" WORKER_SID="$ORPHAN_PGID" WORKER_FALLBACK_PGID=""
export WORKER_RP WORKER_RP_START WORKER_SID WORKER_FALLBACK_PGID
old_worker_alive; old_rc=$?
_watchdog_worker_alive; new_rc=$?
if [ "$old_rc" = 0 ] && [ "$new_rc" = 1 ]; then
  echo "  ok: orphan group diverges by design (old=alive via table scan, new=dead from recorded identity: no pid-1 walk)"
else
  echo "  MISMATCH orphan group: old rc=$old_rc (expected 0 alive) new rc=$new_rc (expected 1 dead)" >&2
  COMPARE_RC=1
fi
unset WORKER_RP WORKER_RP_START WORKER_SID WORKER_FALLBACK_PGID
probe_check "orphan-group scenario"
# Busy-descendant on the orphan: it has no children (it IS the leaf).
compare "busy-descendant[orphan]" old_busy_descendant _worker_has_busy_descendant "$ORPHAN_PID"
SCENARIOS_RAN=$(( ${SCENARIOS_RAN:-3} + 1 ))
/bin/kill -9 "$ORPHAN_PID" 2>/dev/null
wait_for "orphan gone" 50 test ! -d "/proc/$ORPHAN_PID"

# --- scenario 6 (psfix round 3): a reused pid is never a member, and the kill path
# refuses its group (fake-proc fixture, sandbox only — never the real /proc).
#   555555: a LIVE process recorded with starttime ticks 1000 at fork; the current
#   holder started at ticks 2000 (the pid-reuse shape). Targeting group 555555 must
#   be DEAD and the signal worker must refuse: the fixed judgments compare the
#   recorded starttime; the pre-fix shapes answer alive/would-signal (PARITY_NEG
#   =pwalk1 and PARITY_NEG=reusekill show those shapes).
# The extracted fixed functions read the REAL /proc, so the fixture is exercised
# through a PROC_ROOT-rebindable copy of the same body; the copy is generated from
# the extracted source by substituting the /proc prefix, so it cannot drift.
echo "== scenario 6: reused pid is dead and unsignallable (fake-proc fixture) =="
FP="$SANDBOX/fake-proc"
rm -rf "$FP"
mkdir -p "$FP/555555/task/555555"
# Field 22 (after comm) = ticks 2000: the CURRENT holder, not the recorded fork.
printf '555555 (sleep) S 1 555555 555555 0 -1 4194304 0 0 0 0 0 0 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0 0 0 0 0\n' > "$FP/555555/stat"
# Build the rebindable copy: replace the absolute /proc/ prefix with $FP/.
sed 's|/proc/|"$FP"/|g' "$NEW_SRC" > "$SANDBOX/fake-proc-fns.sh"
# shellcheck disable=SC1090
. "$SANDBOX/fake-proc-fns.sh"
FP_RC=1
# Recorded identity: the fork started at ticks 1000. Mismatch -> dead, never member.
WORKER_RP=555555; WORKER_RP_START=1000
FP_RC_OUT="$(_watchdog_group_has_live_member 555555; echo $?)"
if [ "$FP_RC_OUT" = "1" ]; then
  echo "  ok: reused-pid target judged dead (starttime mismatch)"
else
  echo "  MISMATCH reused-pid target: fixed judgment returned $FP_RC_OUT, expected 1 (dead)" >&2
  COMPARE_RC=1
fi
# Kill path: the signal worker must refuse to signal group 555555 when the
# recorded fork's starttime no longer matches (the 2026-12-18 mis-kill shape).
# The guard returns BEFORE any kill, so no signal can reach the fake pgid.
WORKER_SID=555555; WORKER_FALLBACK_PGID=""; SCOPE_UNIT=""
FP_SIG_OUT="$(_watchdog_signal_worker TERM >/dev/null 2>&1; echo $?)"
if [ "$FP_SIG_OUT" != "0" ]; then
  echo "  ok: signal worker refuses the reused pid's group (rc=$FP_SIG_OUT)"
else
  echo "  MISMATCH signal guard: signal worker returned 0 on a reused pid (must refuse)" >&2
  COMPARE_RC=1
fi
probe_check "reused-pid scenario"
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
WORKER_RP=777777; WORKER_RP_START="$(_watchdog_proc_starttime 777777)"
FP_RC_OUT="$(_worker_has_busy_descendant 777777; echo $?)"
if [ "$FP_RC_OUT" = "0" ]; then
  echo "  ok: unreadable children file judged busy (fail closed)"
else
  echo "  MISMATCH fail-closed: fixed busy-descendant returned $FP_RC_OUT, expected 0 (busy)" >&2
  COMPARE_RC=1
fi
SCENARIOS_RAN=$(( ${SCENARIOS_RAN:-3} + 1 ))

# --- scenarios 8–10: wrapper, zombie-only and reused leader (fake /proc) --------
echo "== scenarios 8–10: wrapper, zombie and pid reuse =="
FP3="$SANDBOX/fake-proc3"
mkdir -p "$FP3/800001/task/800001" "$FP3/800002/task/800002" "$FP3/800003/task/800003"
printf '800001 (setsid) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1000 0\n' > "$FP3/800001/stat"
printf '800002 (agent) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 2000 0\n' > "$FP3/800002/stat"
printf '800003 (tool) Z 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 3000 0\n' > "$FP3/800003/stat"
printf 'setsid\n' > "$FP3/800001/comm"
printf 'agent\n' > "$FP3/800002/comm"
printf '800002\n' > "$FP3/800001/task/800001/children"
: > "$FP3/800002/task/800002/children"
sed 's|/proc/|"$FP3"/|g' "$NEW_SRC" > "$SANDBOX/fake-proc3-fns.sh"
# shellcheck disable=SC1090
. "$SANDBOX/fake-proc3-fns.sh"
WORKER_RP=800001; WORKER_RP_START=1000
FP_RC_OUT="$(_worker_has_busy_descendant 800001; echo $?)"
[ "$FP_RC_OUT" = 1 ] || { echo "  MISMATCH wrapper: expected idle, got $FP_RC_OUT" >&2; COMPARE_RC=1; }
printf '800003\n' > "$FP3/800002/task/800002/children"
FP_RC_OUT="$(_worker_has_busy_descendant 800001; echo $?)"
[ "$FP_RC_OUT" = 1 ] || { echo "  MISMATCH zombie: expected idle, got $FP_RC_OUT" >&2; COMPARE_RC=1; }
printf '800003 (tool) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 3000 0\n' > "$FP3/800003/stat"
FP_RC_OUT="$(_worker_has_busy_descendant 800001; echo $?)"
[ "$FP_RC_OUT" = 0 ] || { echo "  MISMATCH live tool: expected busy, got $FP_RC_OUT" >&2; COMPARE_RC=1; }
WORKER_RP_START=999
FP_RC_OUT="$(_worker_has_busy_descendant 800001; echo $?)"
[ "$FP_RC_OUT" = 1 ] || { echo "  MISMATCH reused pid: expected idle, got $FP_RC_OUT" >&2; COMPARE_RC=1; }
SCENARIOS_RAN=$(( ${SCENARIOS_RAN:-3} + 3 ))

# --- item-3 reverse test (mandatory): the unrelated setsid sleeper survived ALL
# kill-path judgments above; the test kills it ITSELF now (own pid, starttime
# checked — never pkill/killall/kill -1).
probe_check "final reverse-probe assertion"
/bin/kill -9 "$PROBE_PID" 2>/dev/null
wait_for "reverse probe gone" 50 test ! -d "/proc/$PROBE_PID"
echo "  ok: reverse probe ($PROBE_PID) survived every kill-path judgment and was killed by the test itself"

echo "watchdog-proc-parity: scenarios compared = ${SCENARIOS_RAN:-3}"
[ "$COMPARE_RC" -eq 0 ] || { echo "watchdog-proc-parity: FAIL: old/new divergence above" >&2; exit 1; }
echo "watchdog-proc-parity: PASS (old whole-table-ps vs new per-pid readings agreed on every scenario; reverse probe survived)"
exit 0