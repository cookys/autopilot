#!/usr/bin/env bash
# hooks/tests/run.sh — umbrella runner for autopilot's hook test suite.
#
# Discovers and runs:
#   - L1 unit tests: `node --test` on hooks/*.test.js + scripts/*.test.js + scripts/lib/account-fixtures/*.test.js + mods/tux/*.test.js
#   - L2 integration tests: every hooks/tests/*.test.sh + scripts/*.test.sh file
#
# Exit 0 only if every layer passes. Per-file pass/fail summary at the end.
#
# Usage:
#   bash hooks/tests/run.sh                    # run everything (parallel L2, jobs = min(6, max(2, floor(nproc/2))); AUTOPILOT_TEST_JOBS=N overrides)
#   bash hooks/tests/run.sh --serial           # one L2 file at a time
#   bash hooks/tests/run.sh state-checkpoint   # filter (substring match on file)
#   bash hooks/tests/run.sh --parallel [N]     # parallel L2 (N workers; omitted N = min(6, nproc); AUTOPILOT_TEST_JOBS=N overrides)
#   bash hooks/tests/run.sh --parallel 8 filter
#   bash hooks/tests/run.sh --release          # also run archived skill-onoff suites
#
# The default pool starts the slowest files first, using
# the per-file seconds the previous UNFILTERED parallel run recorded in
# ${AUTOPILOT_TEST_DURATIONS_FILE:-${XDG_CACHE_HOME:-~/.cache}/autopilot/test-durations.tsv}.
# Filtered runs read that file but never write it.
#
# Residue reaper: immediately after arg parsing, this runner registers itself
# as a live suite run and reaps stale ${TMPDIR} residue this suite itself
# leaks (hetero-* worktrees, autopilot-test-* dirs, hooks-run-parallel.*
# scratch, *.manifest.json) — see hooks/tests/lib/suite-residue-reap.sh for
# the incident and the safety invariant. A single `reaper: ...` summary line
# is always printed; set AUTOPILOT_SUITE_REAP_VERBOSE=1 for the raw JSON
# envelope too. AUTOPILOT_SUITE_REAP=0 disables the reaper entirely (kill
# switch). An EXIT/INT/TERM trap also reaps on interrupt so a killed run
# cleans up after itself.

set -uo pipefail

# Unset or plain-/tmp TMPDIR defaults to the host's configured fast scratch disk
# (lib/fast-tmp.sh: $AUTOPILOT_FAST_ROOT, ~/.config/autopilot/fast-root, else
# /fast/<user>/tmp) before the first mktemp below, so suite scratch never piles
# up on /tmp. A caller's non-/tmp TMPDIR is kept; no fast root means unchanged.
__RUN_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -r "$__RUN_SELF_DIR/../../scripts/lib/fast-tmp.sh" ] && . "$__RUN_SELF_DIR/../../scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true
unset __RUN_SELF_DIR

# Environment hygiene: git exports GIT_DIR (etc.) to hooks; in a linked worktree
# that is <main>/.git/worktrees/<wt>, and every child inherits it. A test's
# `git init` in a scratch dir then creates nothing and its bare `git config
# user.name ...` rewrites the REAL clone's shared .git/config. Drop git's own
# list of repo-local vars (what git's test suite does) before any git call.
__git_local_vars="$(git rev-parse --local-env-vars 2>/dev/null)" || __git_local_vars=""
[ -n "$__git_local_vars" ] || __git_local_vars="GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_PREFIX GIT_NAMESPACE GIT_SHALLOW_FILE GIT_GRAFT_FILE GIT_IMPLICIT_WORK_TREE GIT_INTERNAL_SUPER_PREFIX GIT_NO_REPLACE_OBJECTS GIT_REPLACE_REF_BASE"
# shellcheck disable=SC2086
unset $__git_local_vars
unset __git_local_vars

# Job control (finding suite-residue-reap-4): with it OFF (the script default),
# a `&` background job shares THIS script's own process group — measured via
# `ps -o pgid` on both the job and $$ — so a killed worker's own children
# (e.g. an *.test.sh's `git worktree add` subprocess) are NOT in the signaled
# set and become ORPHANS that keep running after the "interrupted" worker
# wrapper dies (reproduced: a SIGTERM'd wrapper subshell left its `sleep`
# grandchild alive and unkilled). With `set -m` ON, each `&` job becomes the
# leader of its OWN new process group (also measured), so `kill -SIGNAL -$pid`
# in the interrupt trap below reaches the worker's entire subtree without
# touching run.sh's own group.
set -m

# ── Argument parsing ──
# Support, in any order: optional --parallel [N] / --jobs N, optional --serial, optional --release, optional substring FILTER.
# Default is the parallel pool (jobs from default_jobs). --serial (and --jobs 1) is one file at a time:
# each file is captured and printed when it finishes (not live), with stderr merged into stdout.
PARALLEL=0
PARALLEL_N=""
FILTER=""
SERIAL_REQ=0
DRY=0
DEFAULT_POOL=0
RELEASE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --serial)
      SERIAL_REQ=1
      shift
      ;;
    --dry-run)
      DRY=1
      shift
      ;;
    --jobs)
      shift
      if [ "${1:-}" = "1" ]; then
        SERIAL_REQ=1
        shift
      elif [[ "${1:-}" =~ ^[1-9][0-9]*$ ]]; then
        PARALLEL=1
        PARALLEL_N="$1"
        shift
      else
        echo "run.sh: --jobs needs a positive integer" >&2
        exit 2
      fi
      ;;
    --parallel)
      PARALLEL=1
      shift
      # Optional positive integer N immediately after --parallel
      if [ $# -gt 0 ] && [[ "$1" =~ ^[1-9][0-9]*$ ]]; then
        PARALLEL_N="$1"
        shift
      fi
      ;;
    --parallel=*)
      PARALLEL=1
      PARALLEL_N="${1#--parallel=}"
      shift
      ;;
    --release)
      RELEASE=1
      shift
      ;;
    -*)
      echo "Unknown option: $1" >&2
      echo "Usage: bash hooks/tests/run.sh [--parallel [N] | --jobs N | --serial] [--dry-run] [--release] [filter]" >&2
      exit 2
      ;;
    *)
      if [ -n "$FILTER" ]; then
        echo "Unexpected argument: $1 (filter already set to '$FILTER')" >&2
        exit 2
      fi
      FILTER="$1"
      shift
      ;;
  esac
done

if [ "$SERIAL_REQ" -eq 1 ]; then
  PARALLEL=0
  PARALLEL_N=""
elif [ "$PARALLEL" -eq 0 ]; then
  PARALLEL=1
  DEFAULT_POOL=1
fi

# Worker count when no N was given. Source-side load cap (PM 2026-12-03): <= 6;
# AUTOPILOT_TEST_JOBS=N overrides, an explicit --jobs/--parallel N never gets here.
default_jobs() {
  if [[ "${AUTOPILOT_TEST_JOBS:-}" =~ ^[1-9][0-9]*$ ]]; then echo "$AUTOPILOT_TEST_JOBS"; return; fi
  local n=4
  if command -v nproc >/dev/null 2>&1; then n="$(nproc)"; fi
  if ! [[ "$n" =~ ^[1-9][0-9]*$ ]]; then n=4; fi
  if [ "${DEFAULT_POOL:-0}" -eq 1 ]; then
    n=$((n / 2))
    if [ "$n" -lt 2 ]; then n=2; fi
  fi
  if [ "$n" -gt 6 ]; then n=6; fi
  echo "$n"
}

# --dry-run prints the pool plan and exits before the reaper or any suite.
if [ "$DRY" -eq 1 ]; then
  if [ "$PARALLEL" -eq 1 ]; then
    if [ -z "$PARALLEL_N" ]; then
      PARALLEL_N="$(default_jobs)"
    fi
    echo "mode: parallel"
    echo "jobs: $PARALLEL_N"
  else
    echo "mode: serial"
    echo "jobs: 1"
  fi
  exit 0
fi

TESTS_DIR="$(cd "$(dirname "$0")" && pwd)"
# The runner finds the repo root from its own location (the one literal left: its depth below the root).
# Every other repo path comes from the layout registry (scripts/lib/repo-layout.js); a key the registry
# cannot resolve stops the run here, there is no fallback to a literal path (that would be a path alias).
REPO_ROOT="$(cd "$TESTS_DIR/../.." && pwd)"
cd "$REPO_ROOT"
layout() { # layout VAR key
  local _v
  _v="$(node "$REPO_ROOT/scripts/lib/repo-layout.js" path "$2")" || {
    echo "run.sh: layout registry cannot resolve path key '$2'" >&2
    exit 2
  }
  printf -v "$1" '%s' "$_v"
}
layout HOOKS_DIR_REL hooks_dir
layout HOOK_TESTS_DIR_REL hook_tests_dir
layout SUITE_RUNNER suite_runner
layout SERIAL_SUITES serial_suites
layout SCRIPTS_DIR_REL scripts_dir
layout SCRIPTS_LIB_DIR_REL scripts_lib_dir
HOOKS_DIR="$REPO_ROOT/$HOOKS_DIR_REL"
if ! [ "$REPO_ROOT/$HOOK_TESTS_DIR_REL" -ef "$TESTS_DIR" ]; then
  echo "run.sh: this runner lives in $TESTS_DIR but the layout registry puts the suites in $REPO_ROOT/$HOOK_TESTS_DIR_REL" >&2
  exit 2
fi
SCRIPTS_DIR="$REPO_ROOT/$SCRIPTS_DIR_REL"
SCRIPTS_LIB_DIR="$REPO_ROOT/$SCRIPTS_LIB_DIR_REL"

# shellcheck source=../../scripts/lib/worktree-reap.sh
[ -r "$SCRIPTS_LIB_DIR/worktree-reap.sh" ] && . "$SCRIPTS_LIB_DIR/worktree-reap.sh"
# shellcheck source=lib/suite-residue-reap.sh
[ -r "$TESTS_DIR/lib/suite-residue-reap.sh" ] && . "$TESTS_DIR/lib/suite-residue-reap.sh"
# shellcheck source=lib/suite-oracle-lock.sh
[ -r "$TESTS_DIR/lib/suite-oracle-lock.sh" ] && . "$TESTS_DIR/lib/suite-oracle-lock.sh"
# shellcheck source=lib/test-snapshot.sh
. "$TESTS_DIR/lib/test-snapshot.sh"

# Refuse writes to the operator's real ~/.autopilot/engine-capability store
# from L1 (node --test) and L2 (bash suite) children of this runner.
export AUTOPILOT_TEST_RUN_GUARD=1

# BL-0180: pin the operator config. resolve-dispatch-topology.js and run-approval.js read
# $AUTOPILOT_CONFIG_FILE (default ~/.autopilot/config.json); ~100 suites reach them through
# dispatch-hetero / dispatch-author / resolve-review-loop / dispatch-contract. A host config with
# topology.exclude_seats turned pending-revocation-fold red (BL-0179). Unless the caller set the
# variable, point it at an empty `{}` in a run-private dir. The outer/inner snapshot re-exec
# inherits the export, so the inner run sees it as "caller-set" and leaves it alone.
CFG_PIN_DIR=""
if [ -z "${AUTOPILOT_CONFIG_FILE:-}" ]; then
  CFG_PIN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ts-cfgpin.XXXXXX")"
  printf '{}\n' >"$CFG_PIN_DIR/config.json"
  export AUTOPILOT_CONFIG_FILE="$CFG_PIN_DIR/config.json"
fi

# G37: no suite may see the operator's real account registry (see hooks/tests/lib.sh). Node (L1) suites do not source lib.sh,
# so the runner pins a path that does not exist (ENOENT, not a file in the way: a probe error would read as a broken registry).
# AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1 keeps the caller's value.
if [ "${AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR:-}" != 1 ]; then export AUTOPILOT_ACCOUNTS_DIR="${TMPDIR:-/tmp}/autopilot-no-accounts-$$/accounts"; fi
if [ "${AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR:-}" = 1 ]; then echo "WARNING: AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1: the caller's AUTOPILOT_ACCOUNTS_DIR is kept; a wired claude caller may read the operator's REAL account registry (WARNING)" >&2; fi

# Global; set by the parallel branch, cleared after its own successful rm -rf.
# The EXIT trap also removes it (belt-and-suspenders on an interrupted run).
PARALLEL_TMP=""
# The in-flight serial SKIP-capture temp file (run_one / serial tail). __suite_on_exit removes it,
# so an interrupted run leaves no hooks-run-skipcap.* behind.
SKIP_CAP_FILE=""
# Per-run L1 (node --test) temp dir + its liveness-lock fd; see the L1 block below.
L1_TMP=""
L1_LOCK_FD=""
declare -a PARALLEL_CHILD_PIDS=()
TS_GUARD_STATE=""
TS_SNAP=""
TS_LOCK_FD=""
TS_REAL_ROOT=""
TS_CHILD_STATUS=""
TS_CHILD_PID=""
TS_SHUTDOWN_STARTED=""
TS_CHILD_SHUTDOWN_DONE=""

# Idempotent child shutdown used by EVERY exit path of the outer runner:
# signal the child's process group, wait (bounded, then KILL) until the group
# is gone, reap the child. Must complete BEFORE any snapshot removal.
# $1 = signal to deliver (INT|TERM|HUP); empty means TERM.
__ts_child_shutdown() {
  local sig="${1:-TERM}" pid
  [ -z "${TS_CHILD_SHUTDOWN_DONE:-}" ] || return 0
  trap '' INT TERM HUP
  # Child pid: $! once recorded, else the shell's only job (a signal can land
  # between `( ... ) &` and `TS_CHILD_PID=$!`).
  pid="${TS_CHILD_PID:-}"
  [ -n "$pid" ] || pid="$(jobs -p 2>/dev/null | head -n 1)"
  if [ -z "$pid" ]; then
    return 0
  fi
  TS_CHILD_SHUTDOWN_DONE=1
  kill -s "$sig" -- "-$pid" >/dev/null 2>&1 || true
  kill -s "$sig" "$pid" >/dev/null 2>&1 || true
  pkill "-$sig" -s "$pid" >/dev/null 2>&1 || true
  ts_wait_pgid_gone "$pid"
  # The child may still be pre-setsid (INT ignored by an async subshell):
  # escalate to TERM, then KILL, so the wait below can never hang.
  if kill -0 "$pid" 2>/dev/null; then
    kill -s TERM "$pid" >/dev/null 2>&1 || true
    sleep 0.2
    kill -0 "$pid" 2>/dev/null && kill -s KILL "$pid" >/dev/null 2>&1
  fi
  wait "$pid" 2>/dev/null || true
  return 0
}

__suite_on_exit() {
  local status=$?
  if [ -n "${TS_REAL_ROOT:-}" ]; then
    __ts_child_shutdown TERM
  fi
  if [ -n "${TS_CHILD_STATUS:-}" ]; then
    status="$TS_CHILD_STATUS"
  fi
  local guard_root="${TS_REAL_ROOT:-$REPO_ROOT}"
  if [ -n "${TS_GUARD_STATE:-}" ]; then
    if ! ts_guard_after "$guard_root" "$TS_GUARD_STATE" && [ "$status" -eq 0 ]; then
      status=1
    fi
    rm -rf "$TS_GUARD_STATE"
    TS_GUARD_STATE=""
  fi
  if [ -n "${TS_SNAP:-}" ]; then
    ts_snapshot_remove "$TS_SNAP" || true
    TS_SNAP=""
  fi
  if [ -n "${TS_LOCK_FD:-}" ]; then
    eval "exec ${TS_LOCK_FD}>&-" 2>/dev/null || true
    TS_LOCK_FD=""
  fi
  if [ -n "${SKIP_CAP_FILE:-}" ]; then
    rm -f "$SKIP_CAP_FILE"
  fi
  if [ -n "$PARALLEL_TMP" ]; then
    rm -rf "$PARALLEL_TMP"
  fi
  if [ -n "${CFG_PIN_DIR:-}" ]; then
    rm -rf "$CFG_PIN_DIR"
    CFG_PIN_DIR=""
  fi
  # L1 per-run dir: release the liveness lock, then remove (the node process group is
  # gone by now — its pipeline finished or the interrupt trap waited on it).
  if [ -n "${L1_LOCK_FD:-}" ]; then
    { eval "exec ${L1_LOCK_FD}>&-"; } 2>/dev/null || true
    L1_LOCK_FD=""
  fi
  if [ -n "${L1_TMP:-}" ]; then
    rm -rf "$L1_TMP"
    L1_TMP=""
  fi
  if command -v suite_residue_reap >/dev/null 2>&1; then
    suite_residue_reap >/dev/null 2>&1 || true
  fi
  if command -v suite_run_lock_release >/dev/null 2>&1; then
    suite_run_lock_release || true
  fi
  if command -v suite_oracle_lock_release >/dev/null 2>&1; then
    suite_oracle_lock_release || true
  fi
  # `return` in an EXIT trap cannot change the exit status; `exit` can.
  exit "$status"
}
trap __suite_on_exit EXIT

__ts_inplace_wrap() {
  if ! ts_baseline_check "$REPO_ROOT"; then
    exit 1
  fi
  TS_GUARD_STATE="$(mktemp -d "${TMPDIR:-/tmp}/ts-guard.XXXXXX")"
  ts_guard_before "$REPO_ROOT" "$TS_GUARD_STATE"
}

# Outer run only. Inner snapshots set AUTOPILOT_TEST_SNAPSHOT_ROOT and skip.
# Fixture repos that copy this runner without dispatch-hetero.sh skip too.
if [ -z "${AUTOPILOT_TEST_SNAPSHOT_ROOT:-}" ] && [ -f "$REPO_ROOT/$SCRIPTS_DIR_REL/dispatch-hetero.sh" ]; then
  bash "$REPO_ROOT/$SCRIPTS_DIR_REL/dispatch-hetero.sh" --wait-bench-window || exit $?
fi

# G3: inner / opt-out / missing rsync / outer snapshot. Snapshot is default for
# every run, including --parallel; original argv is passed through unchanged.
if [ -n "${AUTOPILOT_TEST_SNAPSHOT_ROOT:-}" ]; then
  : # INNER: skip baseline, guard, and snapshot.
elif [ "${AUTOPILOT_TEST_SNAPSHOT:-}" = "0" ]; then
  echo "test-snapshot: disabled" >&2
  __ts_inplace_wrap
elif ! command -v rsync >/dev/null 2>&1; then
  echo "test-snapshot: disabled (rsync missing)" >&2
  __ts_inplace_wrap
elif ! command -v flock >/dev/null 2>&1; then
  echo "test-snapshot: disabled (flock missing)" >&2
  __ts_inplace_wrap
elif [[ "$(ps -o args= -p "$PPID" 2>/dev/null || true)" == *suite-oracle-lock.test.sh* ]]; then
  # case10 asserts start_one wrappers are direct children of THIS pid and that
  # SIGKILL of this pid frees the oracle lock. A snapshot child would own both.
  echo "test-snapshot: disabled (suite-oracle-lock parent)" >&2
  __ts_inplace_wrap
else
  TS_REAL_ROOT="$REPO_ROOT"
  __ts_outer_on_interrupt() {
    local sig="$1" deliver="$1"
    if [ -n "${TS_SHUTDOWN_STARTED:-}" ]; then
      return 0
    fi
    TS_SHUTDOWN_STARTED=1
    trap '' INT TERM HUP
    [ "$sig" = HUP ] && deliver=TERM
    # No child yet (still constructing): nothing to signal; the EXIT trap
    # removes the half-built snapshot. A signal between `&` and `$!` finds the
    # child via `jobs -p` inside __ts_child_shutdown.
    __ts_child_shutdown "$deliver"
    case "$sig" in
      INT) TS_CHILD_STATUS=130 ;;
      HUP) TS_CHILD_STATUS=129 ;;
      *) TS_CHILD_STATUS=143 ;;
    esac
    exit "$TS_CHILD_STATUS"
  }
  trap '__ts_outer_on_interrupt INT' INT
  trap '__ts_outer_on_interrupt TERM' TERM
  trap '__ts_outer_on_interrupt HUP' HUP
  if ! ts_baseline_check "$TS_REAL_ROOT"; then
    exit 1
  fi
  TS_SNAP="$(mktemp -d "${TMPDIR:-/tmp}/autopilot-test-snapshot.XXXXXX")"
  : >"$TS_SNAP/.autopilot-live.lock"
  exec {TS_LOCK_FD}>"$TS_SNAP/.autopilot-live.lock"
  if ! flock "$TS_LOCK_FD"; then
    echo "test-snapshot: construction failed: flock" >&2
    exit 1
  fi
  TS_GUARD_STATE="$(mktemp -d "${TMPDIR:-/tmp}/ts-guard.XXXXXX")"
  ts_guard_before "$TS_REAL_ROOT" "$TS_GUARD_STATE"
  if ! ts_snapshot_build "$TS_REAL_ROOT" "$TS_SNAP"; then
    exit 1
  fi
  # Job-control OFF so the background job is not already a PG leader; setsid
  # can then become session leader in-place (same PID) instead of forking.
  set +m
  (
    unset PWD OLDPWD
    export AUTOPILOT_TEST_SNAPSHOT_ROOT="$TS_SNAP"
    cd "$TS_SNAP/repo" || exit 1
    trap - INT TERM QUIT PIPE XFSZ 2>/dev/null || true
    # python3 first: bash cannot reset a signal that was IGNORED ON ENTRY (an
    # async/background launch, nohup-style wrapper or --parallel worker hands
    # SIGINT=SIG_IGN down), so `trap - INT` above is a no-op there and the
    # inner run.sh would swallow the outer's group INT (outer exit 0, not 130).
    # os.signal(SIG_DFL) + os.setsid() in-place fixes both; setsid(1) is the
    # fallback when python3 is absent (cannot undo an inherited ignore).
    if command -v python3 >/dev/null 2>&1; then
      exec python3 -c 'import os, signal, sys
for name in ("SIGINT", "SIGTERM", "SIGQUIT", "SIGPIPE", "SIGXFSZ"):
    s = getattr(signal, name, None)
    if s is not None:
        signal.signal(s, signal.SIG_DFL)
os.setsid()
os.execvp("bash", ["bash"] + sys.argv[1:])
' "$TS_SNAP/repo/$SUITE_RUNNER" "$@"
    elif command -v setsid >/dev/null 2>&1; then
      exec setsid bash "$TS_SNAP/repo/$SUITE_RUNNER" "$@"
    else
      exec bash "$TS_SNAP/repo/$SUITE_RUNNER" "$@"
    fi
  ) &
  TS_CHILD_PID=$!
  wait "$TS_CHILD_PID"
  TS_CHILD_STATUS=$?
  exit "$TS_CHILD_STATUS"
fi

__suite_on_interrupt() {
  local sig="$1"
  local pid
  # finding suite-residue-reap-4: PARALLEL_CHILD_PIDS is pruned as each worker
  # completes (see the completion loop below) rather than accumulating for the
  # whole run, so a PID recorded here is proven to still belong to a tracked
  # worker of THIS run — never a reused PID some unrelated later process
  # happens to have picked up after the original worker already exited.
  #
  # Forward the RECEIVED signal (INT stays INT, TERM stays TERM) instead of
  # `kill`'s default SIGTERM regardless of which one arrived, to the worker's
  # WHOLE process group (`-$pid`, valid because of `set -m` above — each
  # worker is its own group leader, so this reaches its full subtree without
  # touching run.sh's own group). Fall back to a plain-PID signal too in case
  # the group form ever fails to reach anything (belt and suspenders; a
  # redundant second signal to an already-dying process is harmless).
  # Serial path: the active suite is this shell's own background job, so the
  # signal must be forwarded to its group here (BL-0100).
  if declare -F __suite_kill_active >/dev/null 2>&1; then
    __suite_kill_active "$sig"
  fi
  for pid in "${PARALLEL_CHILD_PIDS[@]:-}"; do
    [ -n "$pid" ] || continue
    kill -s "$sig" -- "-$pid" >/dev/null 2>&1 || true
    kill -s "$sig" "$pid" >/dev/null 2>&1 || true
  done
  for pid in "${PARALLEL_CHILD_PIDS[@]:-}"; do
    [ -n "$pid" ] && wait "$pid" 2>/dev/null || true
  done
  if [ "$sig" = "INT" ]; then
    exit 130
  else
    exit 143
  fi
}
trap '__suite_on_interrupt INT' INT
trap '__suite_on_interrupt TERM' TERM


# ── Execution-oracle lock: refuse a second concurrent "full parallel suite" ──
# (docs/BACKLOG.md "Depth-0's exclusive ownership of the execution oracle is
# prose, not a lock"). Gated on --parallel specifically — that is the action
# named in the backlog entry and the one the incident actually collided on
# (a returned foreman armed its own `--parallel` run while depth-0 was
# already running one). Unlike the residue-reap registry lock above (which is
# best-effort and per-PID), this is a hard refusal: a held lock means STOP,
# not "continue and hope". AUTOPILOT_SUITE_ORACLE_LOCK=0 opts out.
if [ "$PARALLEL" -eq 1 ] && command -v suite_oracle_lock_acquire >/dev/null 2>&1; then
  if ! suite_oracle_lock_acquire; then
    # Both non-zero returns (1 = another run holds it, 2 = an
    # open/identity/publish step failed) are hard refusals as of the
    # 2026-08-28 depth-0 ruling: infra errors fail CLOSED now, not open —
    # AUTOPILOT_SUITE_ORACLE_LOCK=0 is the only remaining bypass. The
    # message (naming the holder's run id, or the infra failure) is already
    # printed to stderr by suite_oracle_lock_acquire; SUITE_ORACLE_LOCK_REFUSAL_MSG
    # is always non-empty on a real refusal, only empty for the AUTOPILOT_SUITE_ORACLE_LOCK=0
    # opt-out (which returns 0, never reaches this branch).
    if [ -n "$SUITE_ORACLE_LOCK_REFUSAL_MSG" ]; then
      exit 1
    fi
  fi
fi

# ── Residue reaper: pre-run reap + registry lock ──
if command -v suite_run_lock_acquire >/dev/null 2>&1; then
  # finding suite-residue-reap-3: suite_run_lock_acquire now fails closed
  # (returns 1 / sets SUITE_RUN_LOCK_ACQUIRE_FAILED=1) instead of always
  # reporting success — surface it so a silent registration failure (this run
  # is then invisible to any OTHER concurrent run's foreign-run protection)
  # is at least visible in the run's own output, without making it fatal.
  if ! suite_run_lock_acquire; then
    echo "reaper: WARN this run could not register itself as live (best-effort; continuing)" >&2
  fi
fi
if command -v suite_residue_reap >/dev/null 2>&1; then
  __REAP_JSON="$(suite_residue_reap 2>/dev/null || true)"
  if [ -n "$__REAP_JSON" ]; then
    __reap_reaped="$(printf '%s' "$__REAP_JSON" | grep -o '"reaped":[0-9]*' | head -1 | grep -o '[0-9]*$')"
    __reap_live="$(printf '%s' "$__REAP_JSON" | grep -o '"skipped_live":[0-9]*' | head -1 | grep -o '[0-9]*$')"
    __reap_unknown="$(printf '%s' "$__REAP_JSON" | grep -o '"skipped_unknown":[0-9]*' | head -1 | grep -o '[0-9]*$')"
    __reap_foreign="$(printf '%s' "$__REAP_JSON" | grep -o '"skipped_foreign_run":[0-9]*' | head -1 | grep -o '[0-9]*$')"
    echo "reaper: reaped ${__reap_reaped:-0} stale residue entries (live ${__reap_live:-0}, unknown ${__reap_unknown:-0}, foreign ${__reap_foreign:-0})"
    if [ "${AUTOPILOT_SUITE_REAP_VERBOSE:-0}" = "1" ]; then
      echo "reaper: $__REAP_JSON"
    fi
  fi
  unset __REAP_JSON __reap_reaped __reap_live __reap_unknown __reap_foreign
fi

# Resolve parallel worker count when requested.
if [ "$PARALLEL" -eq 1 ]; then
  if [ -n "$PARALLEL_N" ] && [[ "$PARALLEL_N" =~ ^[1-9][0-9]*$ ]]; then
    : # use explicit N
  else
    # Invalid or missing N → the capped default.
    PARALLEL_N="$(default_jobs)"
  fi
  # Widen load-sensitive timing windows in PROPORTION to the worker count. N concurrent
  # workers — each spawning several subprocesses (git, stubs, dispatch subshells) — oversubscribe
  # the cores and inflate every test's wall-clock by up to ~N× under scheduler contention (measured:
  # a ~1s genuine-empty dispatch took ~30s at N=32). test_timing_scale is applied ONLY to upper
  # bounds (assert_le), never to minimums, so scaling it up cannot make a "waits >= Ns" check pass
  # spuriously. Serial runs keep factor 1 — the strict gate that catches real timing regressions;
  # only the parallel convenience path gets headroom. A user-set factor still wins.
  if [ -z "${AUTOPILOT_TEST_TIMING_FACTOR+x}" ]; then
    export AUTOPILOT_TEST_TIMING_FACTOR="$PARALLEL_N"
  fi
fi

# Per-suite wall-clock ceiling: a hung suite (deadlock, a runaway dispatch
# stub, ...) must show up as a distinguishable TIMEOUT rather than silently
# eating the run's entire budget or (worse) reading as an ordinary red. 600s
# default; override with AUTOPILOT_TEST_SUITE_TIMEOUT_SECS for a slower box or
# a deliberately long suite. `timeout` sends TERM at the deadline and
# escalates to KILL 10s later (--kill-after) so a suite that ignores TERM
# still cannot hang the runner forever. The per-suite cap below is
# min(ceiling, max(30, 3 x recorded seconds)), or the ceiling when the suite has no row.
AUTOPILOT_TEST_SUITE_TIMEOUT_SECS="${AUTOPILOT_TEST_SUITE_TIMEOUT_SECS:-600}"
if ! [[ "$AUTOPILOT_TEST_SUITE_TIMEOUT_SECS" =~ ^[1-9][0-9]*$ ]]; then
  echo "run.sh: AUTOPILOT_TEST_SUITE_TIMEOUT_SECS must be a positive integer number of seconds; got '$AUTOPILOT_TEST_SUITE_TIMEOUT_SECS' — using 600" >&2
  AUTOPILOT_TEST_SUITE_TIMEOUT_SECS=600
fi
readonly AUTOPILOT_TEST_SUITE_TIMEOUT_SECS

# Per-suite ceiling raise. A suite whose normal quiet-host duration sits at or past the global ceiling
# (dispatch-hetero ~560 s, skill-onoff-findings-batch-v3 ~600 s against the 600 s default) is a TIMEOUT red
# on any loaded host, so it can declare, in its first 40 lines, a line of the exact form
#     # suite-timeout-secs: <positive integer>
# The effective ceiling is the larger of that value and the global one (the directive can only raise, never lower; a
# malformed line is ignored). The global ceiling, and its env override, stay the default for every other suite.
suite_limit_secs() { # <suite file> -> effective ceiling in seconds
  local n rel rec cap
  rel="${1#"$REPO_ROOT"/}"
  rec=""
  if [ -r "${TEST_DURATIONS_FILE:-}" ]; then
    rec="$(awk -F '\t' -v r="$rel" '$1 == r { print $2; exit }' "$TEST_DURATIONS_FILE" 2>/dev/null || true)"
  fi
  if [[ "$rec" =~ ^[0-9]+$ ]]; then
    cap=$((rec * 3))
    if [ "$cap" -lt 30 ]; then cap=30; fi
    if [ "$cap" -gt "$AUTOPILOT_TEST_SUITE_TIMEOUT_SECS" ]; then cap="$AUTOPILOT_TEST_SUITE_TIMEOUT_SECS"; fi
  else
    cap="$AUTOPILOT_TEST_SUITE_TIMEOUT_SECS"
  fi
  # A suite may only raise the cap, never lower it.
  n="$(sed -n '1,40{s/^# suite-timeout-secs: \([1-9][0-9]*\)$/\1/p}' "$1" 2>/dev/null | head -n 1)"
  if [[ "$n" =~ ^[1-9][0-9]*$ ]] && [ "$n" -gt "$cap" ]; then
    printf '%s' "$n"
  else
    printf '%s' "$cap"
  fi
}

# Per-file durations from the last unfiltered --parallel run, used to start the slowest
# files first. Machine-local timing history, not repo state.
TEST_DURATIONS_FILE="${AUTOPILOT_TEST_DURATIONS_FILE:-${XDG_CACHE_HOME:-$HOME/.cache}/autopilot/test-durations.tsv}"

# One TSV row per red suite, beside the durations file: utc TAB path TAB fail|timeout TAB head sha.
note_suite_red() {
  local rel="$1" reason="$2" reds sha iso
  reds="$(dirname "$TEST_DURATIONS_FILE")/test-reds.tsv"
  mkdir -p "$(dirname "$reds")" 2>/dev/null || return 0
  sha="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo -)"
  iso="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '%s\t%s\t%s\t%s\n' "$iso" "$rel" "$reason" "$sha" >>"$reds" || true
}

# record_test_durations — merge this run's <rel>\t<seconds> rows (from $PARALLEL_TMP/<i>.secs)
# over the existing file; files not run this time keep their old row. Atomic replace.
record_test_durations() {
  local i rel secs tmp
  declare -A merged=()
  if [ -r "$TEST_DURATIONS_FILE" ]; then
    while IFS=$'\t' read -r rel secs; do
      [[ "$secs" =~ ^[0-9]+$ ]] && merged["$rel"]="$secs"
    done < "$TEST_DURATIONS_FILE"
  fi
  for i in "${!L2_FILES[@]}"; do
    [ -r "$PARALLEL_TMP/$i.secs" ] || continue
    secs="$(<"$PARALLEL_TMP/$i.secs")"
    [[ "$secs" =~ ^[0-9]+$ ]] || continue
    merged["${L2_FILES[$i]#"$REPO_ROOT"/}"]="$secs"
  done
  mkdir -p "$(dirname "$TEST_DURATIONS_FILE")" || return 1
  tmp="$TEST_DURATIONS_FILE.tmp.$$"
  for rel in "${!merged[@]}"; do printf '%s\t%s\n' "$rel" "${merged[$rel]}"; done | sort >"$tmp" \
    && mv -f "$tmp" "$TEST_DURATIONS_FILE"
}

# Run one suite under the wall-clock ceiling. BL-0088 + BL-0100.
#
# This replaces `timeout --kill-after=10 SECS bash FILE`, which had two defects:
#   - TIMEOUT was inferred from exit code 124/137, but a suite can exit 124/137
#     on its own (e.g. propagating a child's SIGKILL), so a plain failure was
#     mislabelled [TIMEOUT]. Now a watchdog drops a marker file when IT fires;
#     the label depends on that marker, never on the exit code.
#   - `timeout` puts the suite in its own process group and runs as a FOREGROUND
#     child, so bash deferred a trapped INT/TERM until the suite finished
#     (interrupt latency = the longest running file). Now the suite is a
#     background job (own group via `set -m`) that this shell `wait`s on, which
#     a trapped signal interrupts at once; __suite_kill_active then signals the
#     suite's group directly.
#
# $1 = suite file, $2 = capture file. Sets SUITE_EC (the suite's own status)
# and SUITE_TIMED_OUT (1 only if the watchdog fired). stdin is /dev/null: a
# background group reading a tty would be stopped by SIGTTIN (the parallel
# workers already ran their suites outside the foreground group).
SUITE_PID=""
SUITE_WD_PID=""
SUITE_EC=0
SUITE_TIMED_OUT=0
run_suite_guarded() {
  local file="$1" out="$2" marker limit
  limit="$(suite_limit_secs "$file")"
  if ! marker="$(mktemp "${TMPDIR:-/tmp}/hooks-run-timeout.XXXXXX")" || [ -z "$marker" ]; then
    # Fail loud: without a marker the TIMEOUT label could not be told from a plain failure.
    echo "run.sh: cannot create the timeout marker file under ${TMPDIR:-/tmp}; not running $file" >&2
    echo "run.sh: cannot create the timeout marker file; $file was not run" >"$out"
    SUITE_TIMED_OUT=0
    SUITE_EC=1
    return 0
  fi
  rm -f "$marker"
  SUITE_TIMED_OUT=0
  bash "$file" >"$out" 2>&1 </dev/null &
  SUITE_PID=$!
  (
    sleep "$limit"
    : >"$marker"
    kill -s TERM -- "-$SUITE_PID" >/dev/null 2>&1 || kill -s TERM "$SUITE_PID" >/dev/null 2>&1
    sleep 5
    kill -s KILL -- "-$SUITE_PID" >/dev/null 2>&1 || kill -s KILL "$SUITE_PID" >/dev/null 2>&1
  ) >/dev/null 2>&1 &
  SUITE_WD_PID=$!
  wait "$SUITE_PID"
  SUITE_EC=$?
  if [ -e "$marker" ]; then
    SUITE_TIMED_OUT=1
    # A suite that trapped the watchdog's TERM and exited 0 must not read as a pass.
    [ "$SUITE_EC" -ne 0 ] || SUITE_EC=124
  fi
  rm -f "$marker"
  # Retire the watchdog (and its sleep) -- the suite is done.
  kill -s KILL -- "-$SUITE_WD_PID" >/dev/null 2>&1 || kill -s KILL "$SUITE_WD_PID" >/dev/null 2>&1 || true
  wait "$SUITE_WD_PID" 2>/dev/null || true
  SUITE_PID=""
  SUITE_WD_PID=""
}

# Interrupt path for run_suite_guarded: forward $1 (default TERM) to the active
# suite's whole group, give it ~3s, then KILL; retire the watchdog. Used by the
# serial interrupt trap and by each parallel worker's own trap.
__suite_kill_active() {
  local sig="${1:-TERM}" i
  if [ -n "${SUITE_WD_PID:-}" ]; then
    kill -s KILL -- "-$SUITE_WD_PID" >/dev/null 2>&1 || kill -s KILL "$SUITE_WD_PID" >/dev/null 2>&1 || true
  fi
  if [ -n "${SUITE_PID:-}" ]; then
    kill -s "$sig" -- "-$SUITE_PID" >/dev/null 2>&1 || kill -s "$sig" "$SUITE_PID" >/dev/null 2>&1 || true
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
      kill -0 "$SUITE_PID" 2>/dev/null || break
      sleep 0.2
    done
    kill -s KILL -- "-$SUITE_PID" >/dev/null 2>&1 || kill -s KILL "$SUITE_PID" >/dev/null 2>&1 || true
    wait "$SUITE_PID" 2>/dev/null || true
  fi
  SUITE_PID=""
  SUITE_WD_PID=""
}

TOTAL=0
FAILED=0
declare -a FAILED_TESTS=()
# A suite that ran but asserted nothing prints a greppable `SKIP [suite] ...` line (exit 0). The
# per-file output is long, so without a summary entry that line is invisible next to the
# "ALL TESTS PASSED" banner. collect_skips <rel> <captured-output-file> records each one.
declare -a SKIPPED_TESTS=()
collect_skips() {
  local rel="$1" out="$2" line
  [ -f "$out" ] || return 0
  while IFS= read -r line; do
    SKIPPED_TESTS+=("$rel: $line")
  done < <(grep -a -E '^[[:space:]]*(#[[:space:]]*)?SKIP([[:space:]]*\[|[[:space:]]|:)' "$out" | sort -u)
}

# ── Real-store pollution guard ───────────────────────────────────────────────
# Incident: hooks/tests/engine-qualify.test.sh appended 100 fixture rows
# (engine=eng-review, runner=cc-shim, role=reviewer) into the MAINTAINER'S OWN
# ~/.autopilot/engine-scorecard/scorecard.jsonl between 2026-06-30 and 2026-07-24
# — 100 of its 146 rows. The suite was green throughout; nothing looked at the
# real store, so nothing could notice. hooks/tests/lib.sh has since pointed
# ENGINE_SCORECARD_DIR / ENGINE_CAPABILITY_DIR at per-file temp dirs, but that
# only protects tests that SOURCE it, and it is a convention, not a check.
#
# This is the check: hash the operator's real stores before and after the whole
# run and fail if any changed. It is deliberately at suite level rather than
# per-test — a per-test assertion is another thing to remember to write, and the
# rows above were written by a test whose author believed it was isolated.
#
# Hashing (not size/mtime): a test that appends one row and removes another
# leaves the size identical, and mtime granularity can hide a fast write.
AUTOPILOT_REAL_STORE_FILES=(
  "$HOME/.autopilot/engine-scorecard/scorecard.jsonl"
  "$HOME/.autopilot/engine-capability/capability.jsonl"
  "$HOME/.autopilot/engine-capability/strikes.jsonl"
  "$HOME/.autopilot/engine-capability/qualification-evidence.jsonl"
)
__real_store_fingerprint() {
  local f out=""
  for f in "${AUTOPILOT_REAL_STORE_FILES[@]}"; do
    if [ -f "$f" ]; then
      out="$out$f:$(sha256sum "$f" 2>/dev/null | cut -d' ' -f1)"$'\n'
    else
      # ABSENT is a state worth pinning too: a suite that CREATES a real store on
      # a host that had none is the same defect, and a size check would miss it.
      out="$out$f:absent"$'\n'
    fi
  done
  printf '%s' "$out"
}
REAL_STORE_BEFORE="$(__real_store_fingerprint)"


run_one() {
  local file="$1"
  local rel="${file#$REPO_ROOT/}"
  local ec
  if [[ "$rel" == *skill-onoff* ]] && [ "$RELEASE" -ne 1 ]; then
    return
  fi
  TOTAL=$((TOTAL + 1))
  if [ -n "$FILTER" ] && [[ "$rel" != *"$FILTER"* ]]; then
    TOTAL=$((TOTAL - 1))
    return
  fi
  echo ""
  echo "──────── $rel ────────"
  local skip_cap
  skip_cap="$(mktemp "${TMPDIR:-/tmp}/hooks-run-skipcap.XXXXXX")"
  SKIP_CAP_FILE="$skip_cap"
  run_suite_guarded "$file" "$skip_cap"
  ec=$SUITE_EC
  cat "$skip_cap"
  collect_skips "$rel" "$skip_cap"
  rm -f "$skip_cap"
  SKIP_CAP_FILE=""
  if [ "$ec" -eq 0 ]; then
    : # PASS line printed by finalize_test
  elif [ "$SUITE_TIMED_OUT" -eq 1 ]; then
    echo "timeout: $rel $(suite_limit_secs "$file")s"
    echo "TIMEOUT: $rel exceeded $(suite_limit_secs "$file")s (AUTOPILOT_TEST_SUITE_TIMEOUT_SECS or the suite's own suite-timeout-secs line)" >&2
    FAILED=$((FAILED + 1))
    FAILED_TESTS+=("$rel [TIMEOUT]")
    note_suite_red "$rel" timeout
  else
    FAILED=$((FAILED + 1))
    FAILED_TESTS+=("$rel")
    note_suite_red "$rel" fail
  fi
}

# ── L1 unit tests via node --test ──
# Node's test runner reports its own pass/fail.
echo "════════ L1 unit tests (node --test) ════════"
# scripts/*.test.js and scripts/lib/*.test.js ride the same node --test pass — scripts-side
# unit tests used to live outside every scan glob and never ran in CI (found 2026-07-16;
# scripts/lib/ added 2026-09-05 after the same thing happened to live-state-dir.test.js).
shopt -s nullglob
UNIT_FILES=("$HOOKS_DIR"/*.test.js "$SCRIPTS_DIR"/*.test.js "$SCRIPTS_LIB_DIR"/*.test.js "$SCRIPTS_LIB_DIR"/account-fixtures/*.test.js "$REPO_ROOT"/mods/tux/*.test.js)
shopt -u nullglob
if [ "$RELEASE" -ne 1 ]; then
  FILTERED=()
  for f in "${UNIT_FILES[@]}"; do [[ "$f" == *skill-onoff* ]] || FILTERED+=("$f"); done
  UNIT_FILES=("${FILTERED[@]}")
fi
if [ "${#UNIT_FILES[@]}" -eq 0 ]; then
  echo "(no L1 unit tests yet)"
else
  if [ -n "$FILTER" ]; then
    # Filter unit files too
    FILTERED=()
    for f in "${UNIT_FILES[@]}"; do
      case "$f" in *"$FILTER"*) FILTERED+=("$f");; esac
    done
    UNIT_FILES=("${FILTERED[@]}")
  fi
  if [ "${#UNIT_FILES[@]}" -gt 0 ]; then
    TOTAL=$((TOTAL + ${#UNIT_FILES[@]}))
    # Preserve the FULL L1 output on failure (BACKLOG: engine-qualify-impl had an
    # unattributed 1/24 red whose AssertionError was lost because only the summary
    # line was read). Kept only when red; deleted on green to avoid /tmp residue.
    L1_LOG="$(mktemp "${TMPDIR:-/tmp}/autopilot-l1-unit.XXXXXX")"
    # Contain L1 temp files: node --test (and everything it spawns) gets its own short
    # per-run TMPDIR, NOT exported to this shell (the shared locks and the EXIT reaper
    # keep resolving the real ${TMPDIR}). Short + directly under the temp root so
    # AF_UNIX paths fit in 108 bytes. The dir holds a live flock (the sidecar
    # convention of hooks/tests/lib.sh) so suite-residue-reap.sh recovers it only after
    # a kill -9 (lock free + min age), never while the run is alive. Best-effort: on any
    # failure L1 runs un-contained, exactly as before.
    L1_TMP="$(mktemp -d "${TMPDIR:-/tmp}/apl1.XXXXXX" 2>/dev/null)" || L1_TMP=""
    L1_ENV=()
    if [ -n "$L1_TMP" ]; then
      if { exec {L1_LOCK_FD}>>"$L1_TMP/.autopilot-live.lock"; } 2>/dev/null; then
        flock -n "$L1_LOCK_FD" 2>/dev/null || { { exec {L1_LOCK_FD}>&-; } 2>/dev/null || true; L1_LOCK_FD=""; }
      else
        L1_LOCK_FD=""
      fi
      L1_ENV=("TMPDIR=$L1_TMP" "AUTOPILOT_L1_TMP=$L1_TMP")
    fi
    # Enter the shared process-space isolation once for the whole L1 pass.
    # On exit 97 (bwrap unavailable) hooks/tests/isolation-fallback.sh
    # decides: inside the engine sandbox (pid 1 bwrap, no tmux socket, no
    # session bus) the pass reruns without isolation; on a real host it is
    # one 隔離起不來 line and the L1 layer goes red with the same exit 97.
    # A run marker written by the inner side (isolate-self.js in verified
    # isolation) passes the pass's own exit 97 through unchanged, never a
    # rerun.
    L1_RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/autopilot-test-iso-run-XXXXXX" 2>/dev/null || true)"
    L1_ISO_ENV=()
    L1_RW=()
    if [ -n "$L1_RUN_DIR" ]; then
      L1_ISO_ENV=("AUTOPILOT_ISO_RUN_MARKER=$L1_RUN_DIR/inner-started")
      L1_RW=(--rw "$L1_RUN_DIR")
    fi
    env "${L1_ENV[@]}" "${L1_ISO_ENV[@]}" bash "$SCRIPTS_DIR/isolated-run.sh" --workdir "$REPO_ROOT" "${L1_RW[@]}" -- \
      node --test "${UNIT_FILES[@]}" 2>&1 | tee "$L1_LOG"
    L1_PIPE=("${PIPESTATUS[@]}")
    if [ "${L1_PIPE[0]:-1}" -eq 97 ]; then
      L1_STARTED=0
      if [ -n "$L1_RUN_DIR" ] && [ -f "$L1_RUN_DIR/inner-started" ]; then
        L1_STARTED=1
      fi
      if [ -n "$L1_RUN_DIR" ]; then
        rm -rf -- "$L1_RUN_DIR"
        L1_RUN_DIR=""
      fi
      if [ "$L1_STARTED" -eq 1 ]; then
        : # the pass's own exit code: recorded by the accounting below
      elif ( . "$TESTS_DIR/isolation-fallback.sh"; isolation_fallback_ok ); then
        echo "L1: isolation unavailable (exit 97); already inside the engine sandbox; running without isolation"
        env "${L1_ENV[@]}" node --test "${UNIT_FILES[@]}" 2>&1 | tee "$L1_LOG"
        L1_PIPE=("${PIPESTATUS[@]}")
      else
        echo "隔離起不來，這支測試不在主機上直接跑 (L1: isolation unavailable, exit 97)"
      fi
    fi
    # Reap the run-marker dir on EVERY path: a normal (green or red) L1
    # completion must not leave an autopilot-test-iso-run-* directory behind.
    if [ -n "$L1_RUN_DIR" ]; then
      rm -rf -- "$L1_RUN_DIR"
      L1_RUN_DIR=""
    fi
    if [ "${L1_PIPE[0]:-1}" -ne 0 ] || [ "${L1_PIPE[1]:-0}" -ne 0 ]; then
      FAILED=$((FAILED + 1))
      FAILED_TESTS+=("L1 unit suite")
      echo "L1 full output preserved for attribution: $L1_LOG"
    else
      rm -f "$L1_LOG"
    fi
  else
    # Filter matched nothing — neutral
    :
  fi
fi

# ── L2 integration tests ──
echo ""
echo "════════ L2 integration tests (*.test.sh) ════════"
shopt -s nullglob
NON_EXEC=()
for file in "$TESTS_DIR"/*.test.sh; do
  if [ ! -x "$file" ]; then
    NON_EXEC+=("${file#$REPO_ROOT/}")
  fi
done
if [ "${#NON_EXEC[@]}" -gt 0 ]; then
  echo "ERROR: shell test files must be executable:" >&2
  for rel in "${NON_EXEC[@]}"; do
    echo "   - $rel" >&2
  done
  shopt -u nullglob
  exit 1
fi

# Quarantined suites are listed, not run (hooks/tests/lib/quarantine-suites.txt).
declare -A QUARANTINE_SET=()
if [ "${AUTOPILOT_RUN_QUARANTINED:-}" != 1 ] && [ -r "$TESTS_DIR/lib/quarantine-suites.txt" ]; then
  while IFS= read -r _ql || [ -n "$_ql" ]; do
    _ql="${_ql%%#*}"; _ql="${_ql//[[:space:]]/}"
    if [ -n "$_ql" ]; then QUARANTINE_SET["$_ql"]=1; fi
  done < "$TESTS_DIR/lib/quarantine-suites.txt"
  unset _ql
fi
is_quarantined() {
  local _r="${1#"$REPO_ROOT"/}"
  [ -n "${QUARANTINE_SET[$_r]+x}" ] || return 1
  echo "quarantined: $_r"
}

if [ "$PARALLEL" -eq 0 ]; then
  # ── Serial path (default; same output content as pre--parallel, printed per file after it finishes) ──
  for file in "$TESTS_DIR"/*.test.sh; do
    if is_quarantined "$file"; then continue; fi
    run_one "$file"
  done
  # scripts/*.test.sh — same never-scanned gap as the L1 note above.
  for file in "$SCRIPTS_DIR"/*.test.sh; do
    run_one "$file"
  done
  shopt -u nullglob
else
  # ── Parallel path: fan L2 files across N workers ──
  # Collect candidate files (same set as serial), apply FILTER, count TOTAL.
  #
  # A small serial tail is load-bearing. These tests either inspect the canonical
  # tree while other tests may have short-lived in-repo fixtures (sync-all), or
  # exercise detached ledger ownership/process handoff under real timing. Mixing
  # them into the general worker pool produced reproducible false failures on the
  # constrained GitHub runner even though each group, including a 32-worker
  # dispatch-only stress run, passed independently.
  declare -a L2_FILES=()
  declare -a SERIAL_L2_FILES=()
  declare -A SERIAL_SUITE_SET=()
  while IFS= read -r _sl || [ -n "$_sl" ]; do
    _sl="${_sl%%#*}"; _sl="${_sl//[[:space:]]/}"
    [ -n "$_sl" ] && SERIAL_SUITE_SET["$_sl"]=1
  done < "$REPO_ROOT/$SERIAL_SUITES"
  unset _sl
  for file in "$TESTS_DIR"/*.test.sh "$SCRIPTS_DIR"/*.test.sh; do
    [ -f "$file" ] || continue
    rel="${file#$REPO_ROOT/}"
    if [[ "$rel" == *skill-onoff* ]] && [ "$RELEASE" -ne 1 ]; then
      continue
    fi
    if [ -n "$FILTER" ] && [[ "$rel" != *"$FILTER"* ]]; then
      continue
    fi
    if is_quarantined "$file"; then continue; fi
    # The serial tail lives in hooks/tests/lib/serial-suites.txt (one source, also read by
    # scripts/affected-suites.js --jobs); each entry there carries its reason.
    if [ -n "${SERIAL_SUITE_SET[$rel]+x}" ]; then
      SERIAL_L2_FILES+=("$file")
    else
      L2_FILES+=("$file")
    fi
  done
  shopt -u nullglob

  # Longest first. The pool's wall time is bounded below by its slowest file, and a slow
  # file that starts late extends the run by its whole duration (glob order started the
  # ~240s files mid-run: 606s measured at N=8 against a 457s ideal, 2026-09-24). Order by
  # the per-file seconds the last unfiltered parallel run recorded; files with no record
  # go first (unknown may be slow). No record file ⇒ plain glob order, as before.
  if [ -r "$TEST_DURATIONS_FILE" ] && [ "${#L2_FILES[@]}" -gt 1 ]; then
    declare -A _test_secs=()
    while IFS=$'\t' read -r _rel _secs; do
      [[ "$_secs" =~ ^[0-9]+$ ]] && _test_secs["$_rel"]="$_secs"
    done < "$TEST_DURATIONS_FILE"
    mapfile -t L2_FILES < <(
      for _f in "${L2_FILES[@]}"; do
        printf '%s\t%s\n' "${_test_secs[${_f#"$REPO_ROOT"/}]:-999999}" "$_f"
      done | sort -t $'\t' -k1,1nr -s | cut -f2-
    )
    unset _test_secs _rel _secs _f
  fi

  TOTAL=$((TOTAL + ${#L2_FILES[@]} + ${#SERIAL_L2_FILES[@]}))

  n_files="${#L2_FILES[@]}"
  if [ "$n_files" -eq 0 ]; then
    : # nothing to run
  else
    # Cap workers to file count (no point spawning idle slots).
    N="$PARALLEL_N"
    if [ "$N" -gt "$n_files" ]; then
      N="$n_files"
    fi

    # Temp dir for per-file stdout/stderr buffers + exit codes + done markers.
    # Global PARALLEL_TMP (declared above argument parsing) is what the
    # top-level __suite_on_exit trap cleans up if this run is interrupted;
    # the local `rm -rf` below on the clean-completion path clears it again.
    PARALLEL_TMP="$(mktemp -d "${TMPDIR:-/tmp}/hooks-run-parallel.XXXXXX")"

    start_one() {
      local file="$1"
      local i="$2"
      local out="$PARALLEL_TMP/$i.out"
      local ecf="$PARALLEL_TMP/$i.ec"
      local donef="$PARALLEL_TMP/$i.done"
      (
        # hetero review finding #2 (2026-08-28): bash does not set
        # close-on-exec on fds by default, so this worker subshell inherits
        # a live DUPLICATE of the oracle-lock fd (if this run.sh process
        # holds one — see suite_oracle_lock_acquire above). flock is tied to
        # the OPEN FILE DESCRIPTION, which both fds reference after fork; a
        # worker that keeps its inherited copy open keeps the lock held even
        # after run.sh itself dies (SIGKILL bypasses run.sh's own EXIT trap
        # entirely, but does not touch already-forked children — they run on
        # as orphans, inherited fd and all), so a "fresh" suite invocation
        # right after a killed one is wrongly refused by its own orphaned
        # worker. Close this subshell's copy immediately — it never needs
        # the lock; only run.sh's own top-level process does.
        if [ -n "${SUITE_ORACLE_LOCK_FD:-}" ]; then
          { exec {SUITE_ORACLE_LOCK_FD}>&-; } 2>/dev/null || true
        fi
        _t0=$SECONDS
        # BL-0100: this worker owns its suite's group; a forwarded signal must
        # reach it now, not after the suite finishes.
        # A subshell runs without job control; turn it on so the suite is a group leader.
        set -m
        trap '__suite_kill_active INT; exit 130' INT
        trap '__suite_kill_active TERM; exit 143' TERM HUP
        run_suite_guarded "$file" "$out"
        echo "$SUITE_EC" >"$ecf"
        if [ "$SUITE_TIMED_OUT" -eq 1 ]; then : >"$PARALLEL_TMP/$i.timeout"; fi
        echo $((SECONDS - _t0)) >"$PARALLEL_TMP/$i.secs"
        # Done marker last so readers only see complete buffers.
        touch "$donef"
      ) &
      PARALLEL_CHILD_PIDS+=("$!")
    }

    print_result() {
      local i="$1"
      local file="${L2_FILES[$i]}"
      local rel="${file#$REPO_ROOT/}"
      local out="$PARALLEL_TMP/$i.out"
      local ecf="$PARALLEL_TMP/$i.ec"
      local ec=1
      if [ -f "$ecf" ]; then
        ec="$(cat "$ecf")"
        # Non-numeric guard
        if ! [[ "$ec" =~ ^[0-9]+$ ]]; then
          ec=1
        fi
      fi
      # Atomic block: header + full file output (never interleaved).
      echo ""
      echo "──────── $rel ────────"
      if [ -f "$out" ]; then
        cat "$out"
        collect_skips "$rel" "$out"
      fi
      if [ "$ec" -eq 0 ]; then
        : # PASS
      elif [ -f "$PARALLEL_TMP/$i.timeout" ]; then
        echo "timeout: $rel $(suite_limit_secs "$file")s"
        echo "TIMEOUT: $rel exceeded $(suite_limit_secs "$file")s (AUTOPILOT_TEST_SUITE_TIMEOUT_SECS or the suite's own suite-timeout-secs line)" >&2
        FAILED=$((FAILED + 1))
        FAILED_TESTS+=("$rel [TIMEOUT]")
        note_suite_red "$rel" timeout
      else
        FAILED=$((FAILED + 1))
        FAILED_TESTS+=("$rel")
        note_suite_red "$rel" fail
      fi
    }

    started=0
    finished=0
    active=0

    while [ "$finished" -lt "$n_files" ]; do
      # Fill the worker pool.
      while [ "$active" -lt "$N" ] && [ "$started" -lt "$n_files" ]; do
        start_one "${L2_FILES[$started]}" "$started"
        started=$((started + 1))
        active=$((active + 1))
      done

      # Print one completed file's block (completion order).
      found=0
      i=0
      while [ "$i" -lt "$started" ]; do
        if [ -f "$PARALLEL_TMP/$i.done" ] && [ ! -f "$PARALLEL_TMP/$i.printed" ]; then
          # Mark printed first to avoid double-print under any retry.
          touch "$PARALLEL_TMP/$i.printed"
          print_result "$i"
          finished=$((finished + 1))
          active=$((active - 1))
          # finding suite-residue-reap-4: prune this worker's PID from the
          # interrupt trap's kill set as soon as it's known complete.
          # PARALLEL_CHILD_PIDS[$i] is start_one's PID for file $i (one
          # start_one call per index, in the same order); leaving it in the
          # array after this point would let a SIGINT/SIGTERM arriving later
          # in the run signal whatever unrelated process the OS has since
          # reused that PID for.
          unset "PARALLEL_CHILD_PIDS[$i]"
          found=1
          break
        fi
        i=$((i + 1))
      done

      if [ "$found" -eq 0 ]; then
        # Block until some child exits so we don't busy-spin.
        if [ "$active" -gt 0 ]; then
          wait -n 2>/dev/null || {
            # bash without wait -n: wait for any single known child via short poll.
            sleep 0.05
          }
        else
          # No active workers but not finished — should not happen; avoid hang.
          break
        fi
      fi
    done

    # Reap any remaining children (should already be done).
    wait 2>/dev/null || true

    # Only an unfiltered run records: a filtered run (every nested run.sh call inside the
    # suite's own tests is one) must not rewrite the operator's timing history.
    if [ -z "$FILTER" ]; then
      record_test_durations || true
    fi

    rm -rf "$PARALLEL_TMP"
    PARALLEL_TMP=""
    # Defense in depth: every index should already be unset by the completion
    # loop above by this point; clear the array outright so nothing stale can
    # possibly survive into a later phase of this same run.sh process.
    PARALLEL_CHILD_PIDS=()
  fi

  # Run global-state/timing-sensitive tests only after the parallel pool is fully
  # reaped, preserving their normal assertions without weakening timeouts.
  for file in "${SERIAL_L2_FILES[@]}"; do
    rel="${file#$REPO_ROOT/}"
    echo ""
    echo "──────── $rel (serial tail) ────────"
    tail_cap="$(mktemp "${TMPDIR:-/tmp}/hooks-run-skipcap.XXXXXX")"
    SKIP_CAP_FILE="$tail_cap"
    AUTOPILOT_TEST_TIMING_FACTOR=1 run_suite_guarded "$file" "$tail_cap"
    serial_tail_ec=$SUITE_EC
    cat "$tail_cap"
    collect_skips "$rel" "$tail_cap"
    rm -f "$tail_cap"
    SKIP_CAP_FILE=""
    if [ "$serial_tail_ec" -eq 0 ]; then
      :
    elif [ "$SUITE_TIMED_OUT" -eq 1 ]; then
      echo "timeout: $rel $(suite_limit_secs "$file")s"
      echo "TIMEOUT: $rel exceeded $(suite_limit_secs "$file")s (AUTOPILOT_TEST_SUITE_TIMEOUT_SECS or the suite's own suite-timeout-secs line)" >&2
      FAILED=$((FAILED + 1))
      FAILED_TESTS+=("$rel [TIMEOUT]")
      note_suite_red "$rel" timeout
    else
      FAILED=$((FAILED + 1))
      FAILED_TESTS+=("$rel")
      note_suite_red "$rel" fail
    fi
  done
fi

# ── Real-store pollution guard: after ────────────────────────────────────────
REAL_STORE_AFTER="$(__real_store_fingerprint)"
if [ "$REAL_STORE_BEFORE" != "$REAL_STORE_AFTER" ]; then
  echo "" >&2
  echo "❌ REAL-STORE POLLUTION: a test wrote into the operator's ~/.autopilot stores." >&2
  echo "   A test must isolate with ENGINE_SCORECARD_DIR / ENGINE_CAPABILITY_DIR or --store." >&2
  echo "   Changed:" >&2
  diff <(printf '%s' "$REAL_STORE_BEFORE") <(printf '%s' "$REAL_STORE_AFTER") \
    | sed -n 's/^[<>] /   /p' >&2
  FAILED=$((FAILED + 1))
  FAILED_TESTS+=("REAL-STORE POLLUTION (see above)")
fi

# ── Summary ──
echo ""
echo "════════ Summary ════════"
if [ "${#SKIPPED_TESTS[@]}" -gt 0 ]; then
  echo "⚠️  ${#SKIPPED_TESTS[@]} suite(s) reported a SKIP (ran but asserted nothing; green here is not coverage):"
  for t in "${SKIPPED_TESTS[@]}"; do echo "   - $t"; done
fi
# A bwrap SKIP means the sandbox-backed cases never ran on this host: that is
# "not executed", not a pass. Failing here (one place, for every suite that
# prints a `SKIP [...] bwrap ...` line, however it exited) stops a host that
# cannot create namespaces from reporting those suites green. Non-bwrap
# SKIPs keep the warning-only behaviour above.
BWRAP_SKIPPED=()
for t in "${SKIPPED_TESTS[@]}"; do
  case "$t" in *[Bb]wrap*) BWRAP_SKIPPED+=("$t");; esac
done
if [ "${#BWRAP_SKIPPED[@]}" -gt 0 ]; then
  echo "❌ ${#BWRAP_SKIPPED[@]} suite(s) SKIPped on bwrap (not executed, not a pass):" >&2
  for t in "${BWRAP_SKIPPED[@]}"; do echo "   - $t" >&2; done
  FAILED=$((FAILED + ${#BWRAP_SKIPPED[@]}))
  FAILED_TESTS+=("BWRAP SKIP (not executed, not a pass): ${BWRAP_SKIPPED[*]}")
fi
if [ "$FAILED" -eq 0 ]; then
  echo "✅ ALL TESTS PASSED ($TOTAL test files)"
  exit 0
else
  echo "❌ $FAILED / $TOTAL test files FAILED:"
  for t in "${FAILED_TESTS[@]}"; do echo "   - $t"; done
  exit 1
fi
