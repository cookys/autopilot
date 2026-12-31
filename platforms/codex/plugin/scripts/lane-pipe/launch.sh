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
# starttime <pid> — field 22 of /proc/<pid>/stat, the process start identity.
# Empty when the proc entry is gone or unreadable.
starttime() {
  local stat rest
  stat=$(</proc/"$1"/stat) 2>/dev/null || return 0
  rest=${stat##*) }
  # shellcheck disable=SC2086 # the remaining stat fields are space-separated numbers
  set -- $rest
  printf '%s\n' "${20:-}"
}
# live <pid> <recorded-start|''> — is this pid still OUR dispatcher?
#
# A recorded start that is present and readable is authoritative: the pid is
# live only when it still answers kill -0 AND its current start identity
# matches. A recycled pid wearing a dead dispatcher's number has a different
# start time: not our dispatcher, never lane_busy.
#
# With no recorded start — an unfinished dispatcher published by an older
# version, or a start identity we could not read at publish time — start
# identity is simply unknown, and unknown never clears the guard: a live pid
# stays busy. Only a VERIFIED mismatch frees the ticket, so deploying this
# check over a running old-format dispatcher cannot admit a second launch.
live() {
  local want=$1 expect=$2 stat rest
  kill -0 "$want" 2>/dev/null || return 1
  [[ $expect =~ ^[0-9]+$ ]] || return 0
  stat=$(</proc/"$want"/stat) || return 1
  rest=${stat##*) }
  # shellcheck disable=SC2086 # the remaining stat fields are space-separated numbers
  set -- $rest
  [[ ${20:-} == "$expect" ]]
}
for log in "$STATE/runs/$task".*.{qwen4,q4l}.log; do
  [[ -e $log ]] || continue
  # A dispatcher publishes dispatch_pid and dispatch_start before it execs; a
  # finished run ends with an rc= line and the pid may already be recycled.
  # Only a log without a closing rc= line can still be live. A dispatcher that
  # died before appending rc= leaves the pid free for reuse, so the recorded
  # start time is verified alongside the pid — but only when it is readable.
  # An old-format record (no dispatch_start key) or one published as null
  # carries no start identity, so the pid alone decides and a live pid stays
  # busy.
  grep -q '^rc=' "$log" && continue
  read -r pid start < <(node -e 'const fs=require("fs");let p="",s="";for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){try{const r=JSON.parse(l);if(Number.isSafeInteger(r.dispatch_pid)&&r.dispatch_pid>0){p=String(r.dispatch_pid);s=String(r.dispatch_start??"")}}catch{}}console.log(p,s)' "$log") || true
  [[ $pid =~ ^[0-9]+$ ]] || continue
  if live "$pid" "$start"; then busy=yes; break; fi
done
[[ $busy == no ]] || { echo "lane_busy $task"; exit 75; }
brief=$(realpath -e "$brief")
if [[ $runner == local ]]; then
  lane_pipe_default_model
  # A readable model table with no local seat leaves MODEL empty (common.sh); never dispatch
  # a local run with an empty model — fail loudly instead.
  [[ -n $MODEL ]] || { echo "launch.sh: MODEL is empty (model table lists no local seat); set MODEL in $LANE_PIPE_CONFIG" >&2; exit 2; }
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
childfile=$STATE/runs/$task.$short.child.json
# A rerun with a lease record already on disk keeps that lease: no new child id, file not truncated.
if [[ -s $childfile ]]; then
  # cid must be assigned on BOTH branches: launch.sh runs under set -u and "$cid"
  # is forwarded to after-run.sh below, so an unset cid on the reuse path would
  # abort the rerun (unbound variable) before the lease is ever closed.
  # Parse failure or missing child -> empty, the same fallback after-run.sh
  # applies ("" -> $prefix-$short-p$PPID).
  cid=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.child||""))}catch{}' "$childfile" 2>/dev/null || true)
  echo "child_lease_reused $task $short" >&2
else
  cid=$prefix-$short-p$$
  fleet child start --seat "${SEAT##*/}" --session "${SESSION:?missing session}" --child "$cid" \
    --source external --engine "$engine" --model "$selected_model" --task "$task" --pid $$ 9>&- >/dev/null
  # Persist the opened lease (child id + engine) so after-run.sh closes THIS lease, whatever the
  # runner/log naming says at the end (a crash or rerun used to close a kimi gk-* lease as a qwen id).
  printf '{"child":"%s","engine":"%s","task":"%s"}\n' "$cid" "$engine" "$task" > "$childfile" || true
fi
export AUTOPILOT_FLEET_TASK=$task FLEET_GATE_BUDGET_S=900
# The subshell becomes the dispatcher. Publish its actual PID and start
# identity before releasing admission; the admission check verifies both, so
# a recycled pid can never masquerade as a live dispatcher.
#
# Capture the dispatcher's own pid and start identity into plain scalars
# FIRST, before any command substitution. A $BASHPID expanded inside a
# command substitution names that substitution's child, not the dispatcher, so
# a pid and a start time taken from two such expansions would describe two
# different processes and the published identity would match nothing. Both
# scalars are read from the same $BASHPID and reused for the record and the
# admission check.
(
  dispatch_pid=$BASHPID
  dispatch_start=$(starttime "$dispatch_pid") || dispatch_start=""
  dispatch_epoch=$(date +%s)
  printf '{"task":"%s","dispatch_pid":%s,"dispatch_start":%s,"started_epoch":%s}\n' \
    "$task" "$dispatch_pid" "${dispatch_start:-null}" "$dispatch_epoch" > "$log"
  exec 9>&-
  # --no-campaign: the lane only runs hub ordinary tickets, so the dispatch
  # must never demand a sealed campaign projection — on a Mission enforce
  # host the flagless call dies precondition_failed (rc=2).
  exec "$AP/scripts/dispatch-hetero.sh" --no-campaign --fleet-task "$task" --runner "$runner" --model "$selected_model" "${opts[@]}" \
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
