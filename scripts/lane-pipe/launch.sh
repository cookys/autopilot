#!/usr/bin/env bash
# launch.sh runner task short brief [base]
# Launch one implementation dispatch. The local admission lock and the
# busy check were removed with runs.js (readout/pool tooling deferred);
# the queue owner is the only dispatcher in this core.
set -eu
source "$(dirname "$0")/common.sh"
runner=$1 task=$2 short=$3 brief=$4 base=${5:-$BASE}
for key in "$task" "$short"; do [[ $key =~ ^[[:alnum:]][[:alnum:]_.-]*$ ]] || exit 2; done
brief=$(realpath -e "$brief")
if [[ $runner == local ]]; then
  engine=$LOCAL_FAMILY selected_model=$MODEL suffix=qwen4 prefix=q
  opts=(--endpoint "$ENDPOINT" --sandbox bwrap --pin-reason 'configured lane endpoint')
else
  engine=codex selected_model=$TERRA_MODEL suffix=q4l prefix=q4l
  opts=(--effort low)
fi
log=$STATE/runs/$task.$short.$suffix.log
if [[ -e $log ]]; then mv "$log" "$log.$(date +%s%N).txt"; fi
cd "$HETERO_CLONE"
if [[ $base == origin/* ]]; then git fetch -q origin "${base#origin/}"; fi
cid=$prefix-$short-p$$
fleet child start --seat "${SEAT##*/}" --session "${SESSION:?missing session}" --child "$cid" \
  --source external --engine "$engine" --model "$selected_model" --task "$task" --pid $$ >/dev/null
export AUTOPILOT_FLEET_TASK=$task FLEET_GATE_BUDGET_S=900
# The subshell becomes the dispatcher. Publish its actual PID before releasing admission.
(
  printf '{"task":"%s","dispatch_pid":%s,"started_epoch":%s}\n' "$task" "$BASHPID" "$(date +%s)" > "$log"
  if [[ ${OWNER_MODE:-0} == 1 ]]; then echo "$(date -u +%FT%TZ) start $task $short" >> "$STATE/runs/lane.log"; fi
  exec "$AP/scripts/dispatch-hetero.sh" --fleet-task "$task" --runner "$runner" --model "$selected_model" "${opts[@]}" \
    --branch "impl/$prefix-$short" --prompt-file "$brief" --base "$base" --worktree-parent "$WORKTREE_ROOT" \
    --timeout 20m --idle-timeout 10m --hard-timeout 3h >> "$log" 2>&1 </dev/null
) &
pid=$!
rc=0
wait "$pid" || rc=$?
echo "rc=$rc" >> "$log"
bash "$BIN/after-run.sh" "$task" "$short" "$log" "$brief" "$runner" "$cid" "$base"
exit "$rc"
