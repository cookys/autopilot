#!/bin/sh
# bench-stop-aggregator.sh — wall-clock median for hooks/stop-aggregator.js (單 01M9V94HT5PSXH5PH9X1P428SF).
# Usage: scripts/bench-stop-aggregator.sh [runs]   (default 20; env RUNS overrides)
# Runs the exact hooks.json argv (all 14 stems) under a throwaway sandbox HOME with a
# representative Stop stdin (session_id, transcript_path -> small sandbox file, cwd -> this
# worktree). The environment is stripped to PATH/HOME/TMPDIR so a local FLEET_*/AUTOPILOT_*
# setting cannot skew the numbers; state the run writes goes under the sandbox HOME only.
# Prints one line: "median <ms> ms over <N> runs (min <a> max <b>)".
set -eu

# A representative non-PM fleet seat: production sessions carry a fleet address, and the PM seat
# (the one seat whose members always have hub state to read) is the minority case. Override with
# BENCH_FLEET_ADDRESS to bench a specific seat shape (e.g. pm--claude for the PM path).
BENCH_FLEET_ADDRESS=${BENCH_FLEET_ADDRESS:-fleet/bench-seat--claude}

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
N=${1:-${RUNS:-20}}
case $N in ''|*[!0-9]*) N=20 ;; esac
[ "$N" -ge 1 ] 2>/dev/null || N=20

tmp=$(mktemp -d "${TMPDIR:-/tmp}/bench-stop-aggregator.XXXXXX") || exit 1
trap 'rm -rf "$tmp"' EXIT

# Sandbox HOME: every state write (stop-aggregator audit, patrol notices, scan offsets)
# lands here, never in the real ~/.local/state or ~/.claude.
mkdir -p "$tmp/home/.claude"
HOME=$tmp/home
export HOME

# Strip the caller's fleet env once, then pin what the run needs: each timed run forks exactly
# what the harness forks in production (sh or node directly), no env -i wrapper per run.
for v in $(set | sed -n 's/^\(FLEET_[A-Za-z0-9_]*\)=.*/\1/p; s/^\(AUTOPILOT_[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
export CLAUDE_PLUGIN_ROOT=$ROOT
export FLEET_ADDRESS=$BENCH_FLEET_ADDRESS

# Small representative transcript: a couple of plain rows; nothing for the members to act on,
# which is exactly the common path this bench tracks.
printf '%s\n' \
  '{"type":"user","message":{"role":"user","content":"bench"},"sessionId":"bench-stop-agg"}' \
  '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"done"}]},"sessionId":"bench-stop-agg"}' \
  > "$tmp/transcript.jsonl"

printf '{"session_id":"bench-stop-agg","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop","stop_hook_active":false}\n' \
  "$tmp/transcript.jsonl" "$ROOT" > "$tmp/stdin.json"

run_once() {
  # The deployed entry: hooks.json runs the sh prefilter in front of the aggregator once it
  # exists; the pre-filter shape (node direct, same argv) is the baseline it must beat.
  # No env -i here: the bench shell was sanitized once up front, so each run forks exactly
  # what the harness forks in production.
  if [ -f "$ROOT/hooks/stop-aggregator-prefilter.sh" ]; then
    sh "$ROOT/hooks/stop-aggregator-prefilter.sh" native-msg-record operator-quote-source-guard redo-on-reject owner-question-guard fleet-stop pm-intake-b askpm-remind context-land-gate inbox-drain-gate per-turn-gate pm-p0-stop-gate pm-own-fault-gate pm-backlog-stop-gate \
      <"$tmp/stdin.json" >/dev/null 2>&1
  else
    node "$ROOT/hooks/stop-aggregator.js" native-msg-record operator-quote-source-guard redo-on-reject owner-question-guard fleet-stop pm-intake-b askpm-remind context-land-gate inbox-drain-gate per-turn-gate pm-p0-stop-gate pm-own-fault-gate pm-backlog-stop-gate \
      <"$tmp/stdin.json" >/dev/null 2>&1
  fi
}

# One warmup so cold page-cache/first-require noise does not dominate run 1.
run_once

i=0
: > "$tmp/times.txt"
while [ "$i" -lt "$N" ]; do
  start=$(date +%s%N)
  run_once
  end=$(date +%s%N)
  echo $(( (end - start) / 1000000 )) >> "$tmp/times.txt"
  i=$((i + 1))
done

sort -n "$tmp/times.txt" | awk -v n="$N" '
  { t[NR] = $1 }
  END {
    med = (n % 2 == 1) ? t[int(n / 2) + 1] : int((t[n / 2] + t[n / 2 + 1]) / 2)
    printf "median %d ms over %d runs (min %d max %d)\n", med, n, t[1], t[n]
  }'
