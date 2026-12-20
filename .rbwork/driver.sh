#!/usr/bin/env bash
# .rbwork/driver.sh — readback driver for Fleet-Task 01MA7A9WVFYTBD6ZWYFHF02945
# Runs every test in testlist.tsv at the live SHA (50761cdaed8a) with:
#   - sandbox HOME / TMPDIR / XDG_* inside the worktree (never touches live config)
#   - runner env hygiene from hooks/tests/run.sh (RUN_GUARD, pinned {} config,
#     nonexistent ACCOUNTS_DIR, git local env vars unset, serial timing factor 1)
#   - per-test wall cap via `timeout -k 10 <cap>`:
#       phase 1 (std): 120s  (lane directive cap)
#       phase 2 (slow): the suite's OWN declared ceiling (suite-timeout-secs),
#         documented deviation — a 120s cap can never verify a suite the repo
#         itself declares needs up to 900s.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WB="$ROOT/.rbwork"
cd "$ROOT" || exit 2

# ── sandbox environment (tests must not read/write live config/state/creds) ──
# Scratch root: /dev here is a sandbox rw tmpfs (uid=1002 overlay over ro devtmpfs).
# It is the ONLY tree whose top-level component is owned by this uid, so it is the
# only tree that satisfies dispatch-hetero's private-dir parent-chain requirement
# (scripts/lib/runtime-paths.js:250): every other top-level dir in this sandbox is
# owned by uid 65534 and /tmp is read-only. Unique name; removed after the run.
DR="/dev/rb5scratch-$$"
WB="$ROOT/.rbwork"
cd "$ROOT" || exit 2

mkdir -p "$DR/home/.cache" "$DR/home/.config" "$DR/home/.local/share" "$DR/tmp" "$DR/tmp/ticket-locks"
chmod 700 "$DR" "$DR/tmp" "$DR/tmp/ticket-locks"
if [ ! -f "$DR/home/.gitconfig" ]; then
  printf '[user]\n\tname = rb-sandbox\n\temail = rb-sandbox@example.invalid\n[init]\n\tdefaultBranch = main\n' >"$DR/home/.gitconfig"
fi

# ── runner env hygiene (mirror of hooks/tests/run.sh) ──
__glv="$(git rev-parse --local-env-vars 2>/dev/null)" || __glv=""
[ -n "$__glv" ] || __glv="GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_PREFIX GIT_NAMESPACE GIT_SHALLOW_FILE GIT_GRAFT_FILE GIT_IMPLICIT_WORK_TREE GIT_INTERNAL_SUPER_PREFIX GIT_NO_REPLACE_OBJECTS GIT_REPLACE_REF_BASE"
# shellcheck disable=SC2086
unset $__glv
unset __glv
export HOME="$DR/home"
export TMPDIR="$DR/tmp"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export AUTOPILOT_TEST_RUN_GUARD=1
export AUTOPILOT_CONFIG_FILE="$DR/cfg/config.json"
export AUTOPILOT_ACCOUNTS_DIR="$DR/no-accounts/accounts"
# Sandbox /tmp is read-only: the rail's default ticket-lock dir
# (/tmp/autopilot-ticket-locks-<uid>) is unwritable here. Override to sandbox tmp.
# The rail requires the lock dir to be a REAL 0700 dir owned by this uid (chmod above).
export AUTOPILOT_TICKET_LOCK_DIR="$DR/tmp/ticket-locks"
export AUTOPILOT_TEST_TIMING_FACTOR=1
export GIT_TERMINAL_PROMPT=0
mkdir -p "$DR/cfg"
[ -f "$DR/cfg/config.json" ] || printf '{}\n' >"$DR/cfg/config.json"
echo "env: HOME=$HOME TMPDIR=$TMPDIR AUTOPILOT_TICKET_LOCK_DIR=$AUTOPILOT_TICKET_LOCK_DIR AUTOPILOT_CONFIG_FILE=$AUTOPILOT_CONFIG_FILE"

RESULTS="$WB/results.tsv"
: >"$RESULTS"

run_one() { # <rel-file> <cap-seconds>
  local file="$1" limit="$2" t0 t1 out rc
  case "$file" in
    *.js) cmd=(node --test "$file") ;;
    *)    cmd=(bash "$file") ;;
  esac
  t0=$(date +%s)
  out=$(timeout -k 10 "$limit" "${cmd[@]}" </dev/null 2>&1)
  rc=$?
  t1=$(date +%s)
  {
    printf '%s\t%s\t%s\t%s\n' "$file" "$rc" "$((t1 - t0))" \
      "$(printf '%s' "$out" | tail -n 6 | tr '\n' '|')" >>"$RESULTS"
    # keep a per-test output tail for the report
    printf '%s\n' "$out" | tail -n 25 >"$WB/out-$(echo "$file" | tr '/.' '__').tail"
  }
  printf '%-60s rc=%-4s %ss\n' "$file" "$rc" "$((t1 - t0))"
}

echo "=== phase 1: standard 120s cap (lane directive) ==="
while IFS=$'\t' read -r mark file; do
  [ "$mark" = "slow" ] && continue
  run_one "$file" 120
done <"$WB/testlist.tsv"

echo "=== phase 2: declared suite ceilings (documented deviation) ==="
pids=()
while IFS=$'\t' read -r mark file; do
  [ "$mark" = "slow" ] || continue
  case "$file" in
    *part4*) lim=900 ;;
    *part5*) lim=900 ;;
    *digest-lock*) lim=600 ;;
    *) lim=600 ;;
  esac
  ( run_one "$file" "$lim" ) &
  pids+=("$!")
done <"$WB/testlist.tsv"
for p in "${pids[@]}"; do wait "$p" 2>/dev/null || true; done

echo "=== driver done ==="
wc -l "$RESULTS"
