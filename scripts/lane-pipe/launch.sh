#!/usr/bin/env bash
# launch.sh runner task short brief [base]
# Launch one implementation dispatch. Admission is per ticket: a lock plus a
# live-dispatcher check block a second launch until the running dispatcher
# finishes (readout/pool tooling remains deferred; the owner is the normal
# dispatcher, this guard covers overlapping hub launches).
set -eu
source "$(dirname "$0")/common.sh"
runner=$1 task=$2 short=$3 brief=$4 base=${5:-$BASE}
for key in "$task" "$short"; do [[ $key =~ ^[[:alnum:]][[:alnum:]_.-]*$ ]] || exit 2; done
# Per-ticket admission: one live dispatch per ticket. The lock is per task so
# different tickets never serialize; the live-PID check rejects a second
# attempt (any short name) while a dispatcher for this ticket is still running.
exec 9>"$STATE/runs/.admit-$task.lock"
flock 9
busy=no
for log in "$STATE/runs/$task".*.{qwen4,q4l}.log; do
  [[ -e $log ]] || continue
  # A dispatcher publishes dispatch_pid before it execs; a finished run ends
  # with an rc= line and the pid may already be recycled. Only a log without
  # a closing rc= line can still be live.
  grep -q '^rc=' "$log" && continue
  pid=$(node -e 'const fs=require("fs");let p;for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){try{const r=JSON.parse(l);if(Number.isSafeInteger(r.dispatch_pid)&&r.dispatch_pid>0)p=r.dispatch_pid}catch{}}console.log(p??"")' "$log")
  [[ $pid =~ ^[0-9]+$ ]] || continue
  if kill -0 "$pid" 2>/dev/null; then busy=yes; break; fi
done
[[ $busy == no ]] || { echo "lane_busy $task"; exit 0; }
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
  --source external --engine "$engine" --model "$selected_model" --task "$task" --pid $$ 9>&- >/dev/null
export AUTOPILOT_FLEET_TASK=$task FLEET_GATE_BUDGET_S=900
# The subshell becomes the dispatcher. Publish its actual PID before releasing admission.
(
  printf '{"task":"%s","dispatch_pid":%s,"started_epoch":%s}\n' "$task" "$BASHPID" "$(date +%s)" > "$log"
  if [[ ${OWNER_MODE:-0} == 1 ]]; then echo "$(date -u +%FT%TZ) start $task $short" >> "$STATE/runs/lane.log"; fi
  exec 9>&-
  exec "$AP/scripts/dispatch-hetero.sh" --fleet-task "$task" --runner "$runner" --model "$selected_model" "${opts[@]}" \
    --branch "impl/$prefix-$short" --prompt-file "$brief" --base "$base" --worktree-parent "$WORKTREE_ROOT" \
    --timeout 20m --idle-timeout 10m --hard-timeout 3h >> "$log" 2>&1 </dev/null
) &
pid=$!
exec 9>&-
rc=0
wait "$pid" || rc=$?
echo "rc=$rc" >> "$log"
bash "$BIN/after-run.sh" "$task" "$short" "$log" "$brief" "$runner" "$cid" "$base"
exit "$rc"
