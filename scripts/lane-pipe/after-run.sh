#!/usr/bin/env bash
set -eu
source "$(dirname "$0")/common.sh"
# field <log> <key> — last JSON field value in a dispatch log.
field() { node -e 'const fs=require("fs");const[k]=process.argv.slice(2);let v;for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){try{const r=JSON.parse(l);if(typeof r.status==="string"&&k in r)v=r[k]}catch{}}console.log(v??"")' "$1" "$2"; }
task=$1 short=$2 log=$3 brief=${4:-} runner=${5:-} cid=${6:-} base=${7:-$BASE}
status=$(field "$log" status) || status=""
runner=${runner:-$(field "$log" runner)}
if [[ $runner == codex || $log == *.q4l.log ]]; then
  runner=codex engine=codex prefix=q4l
else
  runner=local engine=$LOCAL_FAMILY prefix=q
fi
# The Fleet child record is optional: the lane must close even without a fleet CLI.
if command -v fleet >/dev/null 2>&1; then
  [[ $status == committed ]] && lease=ok || lease=error
  fleet child end --seat "${SEAT##*/}" --session "$SESSION" --child "${cid:-$prefix-$short-p$PPID}" \
    --source external --engine "$engine" --task "$task" --status "$lease" --result "${status:-none}" >/dev/null ||
    echo "child end failed for $task" >&2
fi
event=external
if [[ ${OWNER_MODE:-0} == 1 ]]; then event=end; fi
echo "$(date -u +%FT%TZ) $event $task $short ${status:-none}" >> "$STATE/runs/lane.log"
# Only a committed implementation reaches the pipe. A boundary_rejected
# receipt never enters the pipe whether or not it carried a commit: it rides
# the retry chain (re-dispatch) until a fresh receipt clears the rejection.
# An uncommitted rejection is nothing to clear; it rides the normal retry
# handling too. One escalation per lineage: under LANE_READBACK_RETRY=1 the
# rejection is unresolved — stop here with a loud failure instead of
# re-dispatching again.
if [[ $status == boundary_rejected ]]; then
  if [[ ${LANE_READBACK_RETRY:-0} == 1 ]]; then
    echo "boundary_rejected unresolved for $task $log" >&2
    exit 1
  fi
  retry=$STATE/briefs/$task.$short.boundary-retry.md
  {
    echo "Fleet-Task: $task"
    echo "The previous attempt on $short ended boundary_rejected (boundary check failed)"
    echo "Re-implement so the boundary check passes, then verify."
    echo "Do not force, rewrite history, or touch the main checkout. Dispatcher commits."
    if [[ -n $brief ]]; then cat "$brief"; else fleet task show "$task" --json; fi
  } > "$retry"
  export LANE_READBACK_RETRY=1
  exec "$BIN/launch-terra.sh" "$task" "$short-br$PPID" "$retry" "$base"
fi
case "$status" in
  committed) ;;
  *) exit 0 ;;
esac
# A committed run whose worktree is gone is recreated from the branch.
branch=$(field "$log" branch)
branch=${branch:-impl/$prefix-$short}
wt=$(field "$log" worktree)
if [[ ! -d $wt ]]; then
  result=$("$BIN/rewt.sh" "$short" "$branch")
  wt=${result##*|}
fi
FLEET_GATE_BUDGET_S=0 "$BIN/pipe4.sh" "${branch#impl/}" "$wt" "$task"