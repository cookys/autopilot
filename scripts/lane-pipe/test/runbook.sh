#!/usr/bin/env bash
# scripts/lane-pipe/test/runbook.sh — S5 readback predicates (lane-pipe-cutover u4).
# Fixture green must print GO. Negative controls must print NO-GO:
#   overage (active+reserved>target), same ticket+version implement twice,
#   empty sample (<5 terminal tickets), rollback order (private start before shared stop).
# Named case: runbook-rollback-mutual-exclusion.
# Fleet-Task: 01MA5P35TD47ZYS64P6YQDVNYV
set -euo pipefail
cd "$(dirname "$0")/.."
READBACK="$(pwd)/readback.js"
ROOT="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "$ROOT/lane-pipe-runbook.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

TASKS=(
  01AAAAAAAAAAAAAAAAAAAAAAAA
  01BBBBBBBBBBBBBBBBBBBBBBBB
  01CCCCCCCCCCCCCCCCCCCCCCCC
  01DDDDDDDDDDDDDDDDDDDDDDDD
  01EEEEEEEEEEEEEEEEEEEEEEEE
)

write_green() { # <state>
  local state="$1"
  mkdir -p "$state/outs" "$state/runs" "$state/fixcap" "$state/usage" \
    "$state/refill-claims/completion"
  : > "$state/starts.jsonl"
  : > "$state/pipe.result"
  : > "$state/git-task-refs.txt"
  : > "$state/rollback-order.jsonl"
  local i=0
  for task in "${TASKS[@]}"; do
    i=$((i + 1))
    printf '{"at":"2026-12-21T00:0%s:00Z","seat":"host/seat","target":4,"active":1,"reserved":0,"eligible":1,"cap":3,"started":1,"reason":"ok"}\n' "$i" \
      >> "$state/refill-census.jsonl"
    printf '{"at":"2026-12-21T00:0%s:00Z","task":"%s","version":1,"phase":"implement","run_id":"run-%s"}\n' \
      "$i" "$task" "$i" >> "$state/starts.jsonl"
    printf 'implement %s 1 run-%s\n' "$task" "$i" >> "$state/pipe.result"
    printf '%s\n' "$task" >> "$state/git-task-refs.txt"
    mkdir -p "$state/refill-claims/completion/$task"
    printf '{"task":"%s","stage":"merged"}\n' "$task" \
      > "$state/refill-claims/completion/$task/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json"
    printf '{"task":"%s","terminal":"landed","waiting_on":null,"redispatch_after_escalation":0}\n' "$task" \
      > "$state/outs/$task.json"
    printf '{"schema":"dispatch_usage/1","run_id":"run-%s","role":"implementer","runner":"grok","usage":{"input_tokens":100,"output_tokens":50}}\n' "$i" \
      >> "$state/dispatch-usage.jsonl"
    printf '{"v":1,"event":"start","run_id":"run-%s","task":"%s","short":"s%s","engine":"grok","at":"2026-12-21T00:0%s:00Z"}\n' \
      "$i" "$task" "$i" "$i" >> "$state/runs/lane.log"
    printf '{"v":1,"event":"end","run_id":"run-%s","task":"%s","short":"s%s","engine":"grok","at":"2026-12-21T00:1%s:00Z","impl_status":"committed","dispatch_rc":0,"terminal":"committed","closeout_rc":0}\n' \
      "$i" "$task" "$i" "$i" >> "$state/runs/lane.log"
  done
  printf '{"task":"%s","key":"k","rounds":1,"cap":2}\n' "${TASKS[0]}" > "$state/fixcap/${TASKS[0]}.json"
  printf '{"dual_run_process_count":0,"sched_log_delta":0}\n' > "$state/process-audit.json"
  printf '{"injected_crash_count":1,"matched_rows":1,"implement_redispatch":0}\n' > "$state/restart-audit.json"
  printf '{"at":"2026-12-21T01:00:00Z","step":"reconcile","seat":"host/seat"}\n' > "$state/refill-recover-order.jsonl"
  printf '{"at":"2026-12-21T01:00:01Z","step":"archive","seat":"host/seat"}\n' >> "$state/refill-recover-order.jsonl"
  printf '{"needs_human_count":0,"needs_human":[],"merged":5,"auto_closed":5}\n' > "$state/residue.json"
  printf '{"event":"shared_start"}\n{"event":"shared_stop"}\n' > "$state/rollback-order.jsonl"
}

run_readback() { # <state> -> stdout, sets RC
  set +e
  OUT="$(node "$READBACK" --state "$1")"
  RC=$?
  set -e
}

expect_go() {
  local state="$1"
  run_readback "$state"
  if [ "$RC" -ne 0 ] || ! printf '%s\n' "$OUT" | grep -qx 'GO'; then
    echo "FAIL green fixture expected GO rc=$RC"
    printf '%s\n' "$OUT"
    exit 1
  fi
  echo "PASS green GO"
}

expect_nogo() { # <label> <state>
  local label="$1" state="$2"
  run_readback "$state"
  if [ "$RC" -eq 0 ] || ! printf '%s\n' "$OUT" | grep -qx 'NO-GO'; then
    echo "FAIL $label expected NO-GO rc=$RC"
    printf '%s\n' "$OUT"
    exit 1
  fi
  echo "PASS $label NO-GO"
}

GREEN="$WORK/green"
write_green "$GREEN"
expect_go "$GREEN"

# Negative: overage
OVER="$WORK/over"
cp -a "$GREEN" "$OVER"
printf '{"at":"2026-12-21T02:00:00Z","seat":"host/seat","target":4,"active":4,"reserved":1,"eligible":0,"cap":0,"started":0,"reason":"at_target"}\n' \
  >> "$OVER/refill-census.jsonl"
expect_nogo overage "$OVER"
printf '%s\n' "$OUT" | grep -q '^overage fail' || { echo "FAIL overage row not fail"; printf '%s\n' "$OUT"; exit 1; }

# Negative: same ticket same version second implement
REDIS="$WORK/redis"
cp -a "$GREEN" "$REDIS"
printf '{"at":"2026-12-21T03:00:00Z","task":"%s","version":1,"phase":"implement","run_id":"run-dup"}\n' \
  "${TASKS[0]}" >> "$REDIS/starts.jsonl"
expect_nogo redispatch "$REDIS"
printf '%s\n' "$OUT" | grep -q '^redispatch fail' || { echo "FAIL redispatch row not fail"; printf '%s\n' "$OUT"; exit 1; }

# Negative: empty sample
EMPTY="$WORK/empty"
cp -a "$GREEN" "$EMPTY"
rm -f "$EMPTY/outs/${TASKS[4]}.json"
expect_nogo empty-sample "$EMPTY"
printf '%s\n' "$OUT" | grep -q '^sample fail' || { echo "FAIL sample row not fail"; printf '%s\n' "$OUT"; exit 1; }

# Negative: rollback order — shared pipe still up when private starts
# runbook-rollback-mutual-exclusion
ROLL="$WORK/rollback"
cp -a "$GREEN" "$ROLL"
printf '{"event":"shared_start"}\n{"event":"private_start"}\n' > "$ROLL/rollback-order.jsonl"
expect_nogo runbook-rollback-mutual-exclusion "$ROLL"
printf '%s\n' "$OUT" | grep -q '^dual_run fail' || { echo "FAIL dual_run row not fail"; printf '%s\n' "$OUT"; exit 1; }

echo "PASS runbook"
