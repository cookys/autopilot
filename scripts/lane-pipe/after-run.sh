#!/usr/bin/env bash
set -eu
source "$(dirname "$0")/common.sh"
task=$1 short=$2 log=$3 brief=${4:-} runner=${5:-} base=${7:-$BASE}
field() { node "$BIN/runs.js" field "$log" "$1"; }
status=$(field status)
runner=${runner:-$(field runner)}
if [[ $runner == codex || $log == *.q4l.log ]]; then
  runner=codex engine=codex prefix=q4l
else
  runner=local engine=$LOCAL_FAMILY prefix=q
fi
lease=error
if [[ $status == committed ]]; then lease=ok; fi
fleet child end --seat "${SEAT##*/}" --session "$SESSION" --child "${6:-$prefix-$short-p$PPID}" \
  --source external --engine "$engine" --task "$task" --status "$lease" --result "${status:-none}" >/dev/null ||
  echo "child end failed for $task" >&2
event=external
if [[ ${OWNER_MODE:-0} == 1 ]]; then event=end; fi
echo "$(date -u +%FT%TZ) $event $task $short ${status:-none}" >> "$STATE/runs/lane.log"
case "$status" in
  no_op)
    key=$task.$short
    "$BIN/rb-terra.sh" "$task" "$key" "$runner"
    verdict=$STATE/runs/rbt/$key.verdict
    if grep -Eq '\| *NOT-MET( |$)' "$verdict"; then
      # One escalation per lineage. Repeated no-op remains unresolved.
      if [[ ${LANE_READBACK_RETRY:-0} == 1 ]]; then echo "unresolved $task $verdict" >&2; exit 1; fi
      retry=$STATE/briefs/$key.retry.md
      {
        if [[ -n $brief ]]; then cat "$brief"; else fleet task show "$task" --json; fi
        printf '\nFleet-Task: %s\nImplement the missing criteria and verify each change.\n' "$task"
        grep -E '\| *NOT-MET( |$)' "$verdict"
      } > "$retry"
      export LANE_READBACK_RETRY=1
      exec "$BIN/launch-terra.sh" "$task" "rb-$short" "$retry" "$base"
    fi
    ;;
  committed|verify_failed|verify_timeout|boundary_rejected)
    [[ $event == external ]] || exit 0
    branch=$(field branch)
    branch=${branch:-impl/$prefix-$short}
    wt=$(field worktree)
    if [[ ! -d $wt ]]; then
      result=$("$BIN/rewt.sh" "$short" "$branch")
      wt=${result##*|}
    fi
    FLEET_GATE_BUDGET_S=0 "$BIN/pipe4.sh" "${branch#impl/}" "$wt" "$task"
    ;;
esac
