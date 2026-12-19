#!/usr/bin/env bash
# Offline owner replay. No scheduler, repository or Fleet access is needed.
set -euo pipefail
bin=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -f "$bin/.queue-owner-mutant.$$.sh"; rm -rf "$tmp" 2>/dev/null || true' EXIT
# The owner runs from a scratch cwd that is NOT its state directory. The
# queue lock must stay inside STATE: a cwd-relative write would drop it here.
cwd=$tmp/cwd
mkdir -p "$cwd"
cd "$cwd"
export LANE_PIPE_CONFIG=$tmp/config
mkdir -p "$tmp/state/runs"
cat > "$LANE_PIPE_CONFIG" <<ENV
STATE=$tmp/state
REPO=$tmp/repo
HETERO_CLONE=$tmp/clone
WORKTREE_ROOT=$tmp/trees
LANE_TARGET=2
BASE=origin/main
SEAT=fixture
SESSION=fixture
ENDPOINT=fixture
MODEL=fixture
ENV
fleet_bin=$tmp/bin
mkdir -p "$fleet_bin"
cat > "$fleet_bin/fleet" <<'FLEET'
#!/usr/bin/env bash
if [ "$1" = task ] && [ "$2" = show ]; then
  case "$3" in
    01TTTTTTTTTTTTTTTTTTTTTTTT) printf '%s' '{"task_id":"01TTTTTTTTTTTTTTTTTTTTTTTT","title":"長期用量收件 不可派","body":"collect usage","state":"open"}' ;;
    01SSSSSSSSSSSSSSSSSSSSSSSS) printf '%s' '{"task_id":"01SSSSSSSSSSSSSSSSSSSSSSSS","title":"parked ticket","body":"do the work","state":"waiting"}' ;;
    01WWWWWWWWWWWWWWWWWWWWWWWW) printf '%s' '{"task_id":"01WWWWWWWWWWWWWWWWWWWWWWWW","title":"blocked ticket","body":"do the work","state":"open","waiting_on":{"kind":"task","target":"01MA2Y7MEE"}}' ;;
    01VVVVVVVVVVVVVVVVVVVVVVVV) printf '%s' '{"task_id":"01VVVVVVVVVVVVVVVVVVVVVVVV","title":"plain implementable ticket","body":"do the work","state":"open"}' ;;
    01BBBBBBBBBBBBBBBBBBBBBBBB) printf '%s' 'not json' ;;
    01CCCCCCCCCCCCCCCCCCCCCCCC) printf '%s' 'null' ;;
    01AAAAAAAAAAAAAAAAAAAAAAAA) exit 1 ;;
    *) printf '{"task_id":"%s","title":"fixture ticket","body":"do the work","state":"open"}' "$3" ;;
  esac
  exit 0
fi
exit 1
FLEET
chmod +x "$fleet_bin/fleet"
export PATH="$fleet_bin:$PATH"
stamp=$(date -u +%FT%TZ)
cat > "$tmp/state/runs/lane.log" <<LOG
$stamp external skip one committed
$stamp end verify two no_op
$stamp end rerun three timeout
$stamp end ship four committed
LOG
echo '{"status":"committed","branch":"impl/q-four"}' > "$tmp/state/runs/ship.four.qwen4.log"
out=$("$bin/queue-owner-sup.sh" --dry-run)
grep -q '^rerun three 0 retry ' <<<"$out"
grep -q '^ship four 0 pipe ' <<<"$out"
if grep -Eq '^(skip|verify) ' <<<"$out"; then exit 1; fi
[[ ! -f $tmp/state/queue.jsonl ]]
: > "$tmp/state/runs/lane.log"
"$bin/queue-owner.sh" --once
[[ -s $tmp/state/queue.jsonl ]]
# Negative control (lock placement): the owner lock must land in STATE, never
# in the cwd the owner was invoked from. Revert the lock to the cwd-relative
# `exec 9>queue.lock` and this case goes red (the lock appears in $cwd).
if [[ -e $cwd/queue.lock ]]; then
  echo "FAIL owner lock leaked into the invocation cwd: $cwd/queue.lock"
  exit 1
fi
[[ -e $tmp/state/queue.lock ]]
echo "$stamp end verify two no_op" >> "$tmp/state/runs/lane.log"
"$bin/queue-owner.sh" --once
grep -q '"stage":"readback"' "$tmp/state/queue.jsonl"
echo "$stamp end verify rb-two committed" >> "$tmp/state/runs/lane.log"
echo '{"status":"committed","branch":"impl/q4l-rb-two"}' > "$tmp/state/runs/verify.rb-two.q4l.log"
out=$("$bin/queue-owner.sh" --dry-run)
grep -q '^verify rb-two 0 pipe ' <<<"$out"
# External launcher end rows (lane-local.sh / lane-run.sh): column 5 is the
# engine, the status lives in impl=/terminal=. Revert the ingest parse and the
# first two assertions go red. xtl-three: lane-run records terminal=merged for a
# delivered run; it must pipe (as committed), not retry. (engine read as status).
echo "$stamp end xtl-one xlocal qwen impl=timeout terminal=none" >> "$tmp/state/runs/lane.log"
echo "$stamp end xtl-two xcommit qwen impl=committed terminal=none" >> "$tmp/state/runs/lane.log"
echo "$stamp end xtl-three xrun grok rc=0 terminal=merged" >> "$tmp/state/runs/lane.log"
out=$("$bin/queue-owner.sh" --dry-run)
grep -q '^xtl-one xlocal 0 retry timeout' <<<"$out" || { echo "FAIL launcher impl=timeout not read as status: $out"; exit 1; }
grep -q '^xtl-two xcommit 0 pipe ' <<<"$out" || { echo "FAIL launcher impl=committed not read as status: $out"; exit 1; }
grep -q '^xtl-three xrun 0 pipe ' <<<"$out" || { echo "FAIL launcher terminal= fallback not read: $out"; exit 1; }
# Old format unchanged (covered above by `ship four` / `rerun three`).
# Negative control: a start row with no end row is never judged finished or retried.
echo "$stamp start xtl-four xstart qwen" >> "$tmp/state/runs/lane.log"
out=$("$bin/queue-owner.sh" --dry-run)
if grep -Eq '^xtl-four xstart 0 (retry|pipe) ' <<<"$out"; then echo "FAIL start-only row judged finished: $out"; exit 1; fi
exec 8>"$tmp/state/queue.lock"
flock 8
rc=0
"$bin/queue-owner.sh" --once || rc=$?
[[ $rc == 75 ]]
exec 8>&-

# Regression: the owner lock fd (9) must not be inherited by the watcher.
# Start the owner in daemon mode, wait for the watcher to start, then check its
# fds. A watcher fixture (a persistent `sleep`) stands in for inotifywait so
# the inspection does not depend on the host having inotifywait; the real
# exit-127 fallback is exercised separately below.
export LANE_PIPE_WATCH_CMD="$tmp/fake-watcher"
mkdir -p "$tmp/fakebin"
cat >"$tmp/fake-watcher" <<'FAKE'
#!/usr/bin/env bash
# Watcher fixture: hold the process open like `inotifywait -m` so the owner's
# fd masking can be inspected, and report the fds it was started with.
echo "$BASHPID" > "$WATCHER_PID_FILE"
leaked=""
for fd in /proc/"$BASHPID"/fd/*; do
  target=$(readlink "$fd" 2>/dev/null) || continue
  case "$target" in *queue.lock*) leaked="$target" ;; esac
done
if [[ -n $leaked ]]; then
  echo "leaked $leaked" > "$WATCHER_LEAK_FILE"
  exit 3
fi
exec sleep 30
FAKE
chmod +x "$tmp/fake-watcher"
WATCHER_PID_FILE="$tmp/watcher.pid"
WATCHER_LEAK_FILE="$tmp/watcher.leak"
export WATCHER_PID_FILE WATCHER_LEAK_FILE
echo '{}' > "$tmp/state/pipe.result"
"$bin/queue-owner.sh" >/dev/null 2>&1 &
owner_pid=$!
watcher_pid=""
for _ in $(seq 1 50); do
  [[ -s $tmp/watcher.pid ]] && { watcher_pid=$(cat "$tmp/watcher.pid"); break; }
  sleep 0.1
done
if [[ -z "$watcher_pid" ]]; then
  echo "FAIL watcher fixture never started"
  kill "$owner_pid" 2>/dev/null
  wait "$owner_pid" 2>/dev/null
  exit 1
fi
# Check that the watcher does not hold the lock fd.
lock_fd=""
for fd_path in /proc/"$watcher_pid"/fd/*; do
  [[ -e "$fd_path" ]] || continue
  target=$(readlink "$fd_path" 2>/dev/null) || continue
  if [[ "$target" == *queue.lock ]]; then
    lock_fd=$(basename "$fd_path")
    break
  fi
done
kill "$owner_pid" 2>/dev/null
wait "$owner_pid" 2>/dev/null
if [[ -n "$lock_fd" ]]; then
  echo "watcher fd $lock_fd was not masked"
  exit 1
fi
if [[ -s "$tmp/watcher.leak" ]]; then
  echo "watcher inherited the lock fd: $(cat "$tmp/watcher.leak")"
  exit 1
fi
# Negative control (watcher fallback): when the watcher command exits 127
# (inotifywait absent on the host), the owner must fall back to Node fs.watch
# and keep consuming lane events. Liveness alone does not discriminate: the
# owner restarts the watcher on its 1s timer, so removing the exit-127
# fallback leaves the owner alive on that loop. After fallback initialization
# this case appends a distinct lane event and requires its checkpointed
# consumption (a row in queue.jsonl) within a bounded wait.
export LANE_PIPE_WATCH_CMD="$tmp/no-watcher"
cat >"$tmp/no-watcher" <<'FAKE'
#!/usr/bin/env bash
exit 127
FAKE
chmod +x "$tmp/no-watcher"
"$bin/queue-owner.sh" >/dev/null 2>&1 &
owner_pid=$!
sleep 0.3
if ! kill -0 "$owner_pid" 2>/dev/null; then
  echo "FAIL owner died instead of falling back to fs.watch"
  wait "$owner_pid" 2>/dev/null
  exit 1
fi
# The distinct event: a short no existing row carries. fs.watch on the lane
# log must wake the owner and checkpoint the row into queue.jsonl.
printf '%s\n' "$stamp end watch seven committed" >> "$tmp/state/runs/lane.log"
consumed=""
for _ in $(seq 1 100); do
  if grep -Eq '"short":"seven"' "$tmp/state/queue.jsonl" 2>/dev/null; then
    consumed=yes
    break
  fi
  if ! kill -0 "$owner_pid" 2>/dev/null; then
    echo "FAIL owner died after fallback wake"
    wait "$owner_pid" 2>/dev/null
    exit 1
  fi
  sleep 0.1
done
kill "$owner_pid" 2>/dev/null
wait "$owner_pid" 2>/dev/null
if [[ -z "$consumed" ]]; then
  echo "FAIL fallback wake never consumed the lane event (checkpoint missing)"
  exit 1
fi

# Negative control (boundary gate): a boundary_rejected implementation with a
# commit must never be admitted to the pipe (the ready path) without evidence
# the boundary check passed again. Remove the boundary branch in queue-owner
# lane() and this case goes green (the row reaches stage pipe).
: > "$tmp/state/queue.jsonl"
printf '%s\n' "$stamp end bound five boundary_rejected" > "$tmp/state/runs/lane.log"
echo '{"status":"boundary_rejected","commit":"0123456789abcdef0123456789abcdef01234567","branch":"impl/q-five"}' \
  > "$tmp/state/runs/bound.five.qwen4.log"
out=$("$bin/queue-owner.sh" --dry-run)
if grep -Eq '^bound five [0-9]+ pipe ' <<<"$out"; then
  echo "FAIL boundary_rejected reached the pipe without clearance"
  exit 2
fi
if ! grep -Eq '^bound five [0-9]+ retry ' <<<"$out"; then
  echo "FAIL boundary row not held for retry"
  exit 2
fi
# A rejection with no commit rides the retry chain, never the pipe.
printf '%s\n' "$stamp end bound six boundary_rejected" >> "$tmp/state/runs/lane.log"
echo '{"status":"boundary_rejected","commit":null,"branch":"impl/q-six"}' \
  > "$tmp/state/runs/bound.six.qwen4.log"
out=$("$bin/queue-owner.sh" --dry-run)
if grep -Eq '^bound six [0-9]+ pipe ' <<<"$out"; then
  echo "FAIL uncommitted boundary_rejected reached the pipe"
  exit 3
fi

# Negative control (Fleet-Task 01MA3NH4YPFTAHZJJ40EMV91EA — the 不可派 classes): a lane row whose
# ticket is (a) marked 不可派 (an intake/long-running ticket with no implementation content),
# (b) in state=waiting, (c) carrying a typed wait, or (d) UNREADABLE (fleet task show fails: a
# missing/deleted ticket or a transient CLI error) must NEVER reach a lane. The owner reads the
# ticket through `fleet task show` in schedule() before starting the lane; the shared predicate
# (scripts/lib/dispatch-skip.js) refuses the first three there and the guarded read refuses the
# fourth, so each row is reported blocked with its reason instead of starting a dispatch — and
# one unreadable row must never abort schedule() for the rest of the queue. Remove the skip block
# from schedule() and the first three go green (lanes start); remove the guarded read and the
# fourth aborts the whole schedule instead of blocking its row.
# lane.log format: stamp kind task short status — task is column 3, short is column 4.
: > "$tmp/state/queue.jsonl"
printf '%s\n' \
  "$stamp end 01TTTTTTTTTTTTTTTTTTTTTTTT tint timeout" \
  "$stamp end 01SSSSSSSSSSSSSSSSSSSSSSSS swait timeout" \
  "$stamp end 01WWWWWWWWWWWWWWWWWWWWWWWW wown timeout" \
  "$stamp end 01VVVVVVVVVVVVVVVVVVVVVVVV vok timeout" > "$tmp/state/runs/lane.log"
echo '{}' > "$tmp/state/pipe.result"
out=$("$bin/queue-owner.sh" --dry-run)
if grep -Eq '^01TTTTTTTTTTTTTTTTTTTTTTTT tint [0-9]+ (retry|repair|fix) ' <<<"$out"; then
  echo "FAIL 不可派 intake ticket reached a lane"
  exit 7
fi
if ! grep -Eq '^queue-blocked\.txt 01TTTTTTTTTTTTTTTTTTTTTTTT tint blocked not_dispatchable' <<<"$out"; then
  echo "FAIL 不可派 intake ticket not reported blocked/not_dispatchable"
  exit 7
fi
if grep -Eq '^01SSSSSSSSSSSSSSSSSSSSSSSS swait [0-9]+ (retry|repair|fix) ' <<<"$out"; then
  echo "FAIL waiting ticket reached a lane"
  exit 7
fi
if ! grep -Eq '^queue-blocked\.txt 01SSSSSSSSSSSSSSSSSSSSSSSS swait blocked state_waiting' <<<"$out"; then
  echo "FAIL waiting ticket not reported blocked/state_waiting"
  exit 7
fi
if grep -Eq '^01WWWWWWWWWWWWWWWWWWWWWWWW wown [0-9]+ (retry|repair|fix) ' <<<"$out"; then
  echo "FAIL typed-wait ticket reached a lane"
  exit 7
fi
if ! grep -Eq '^queue-blocked\.txt 01WWWWWWWWWWWWWWWWWWWWWWWW wown blocked waiting_on' <<<"$out"; then
  echo "FAIL typed-wait ticket not reported blocked/waiting_on"
  exit 7
fi
# The control: an UNMARKED, un-parked, un-waited ticket on the same queue still reaches its lane,
# so the refusals above are the predicate's, not a general block.
if ! grep -Eq '^01VVVVVVVVVVVVVVVVVVVVVVVV vok [0-9]+ retry ' <<<"$out"; then
  echo "FAIL unmarked ticket did not reach its retry lane (control)"
  exit 7
fi
# Negative control (the skip block itself): disable the `if (skip)` guard and all three rows reach
# their lanes — the assertions above would go red. Shown red before green.
# The mutant fixture must be a FRESH state whose lane.log carries ONLY these four rows, and its
# queue.jsonl must be pre-seeded with a limit that survives the timeout backoff. Two fixture
# traps made swait/wown vanish:
#   (1) The inherited $tmp/state/runs also holds the boundary case's row (bound five). Every
#       timeout row feeds timeoutBackoff() (limit-2, floor 1) during ingest, and the lane gate is
#       total>=min(quota,state.limit): with the boundary row the limit decays 4->2->1 BEFORE the
#       four rows are scheduled, so exactly ONE row is admitted and the other three never reach
#       the scheduling loop at all. Raising LANE_TARGET cannot help: the gate is min(quota,limit).
#   (2) Even with only the four rows, the four timeouts decay the limit 4->2->1->1->1 during
#       ingest, so the gate again admits one row. A pre-seeded checkpoint with limit >= quota + 2*4
#       keeps min(quota,limit) at the quota for the whole run; in dry-run no lane ever starts, so
#       total stays 0 and every row passes the gate.
mut_owner="$bin/.queue-owner-mutant.$$.sh"
sed 's|if (skip) {|if (false) {|' "$bin/queue-owner.sh" > "$mut_owner"
if cmp -s "$bin/queue-owner.sh" "$mut_owner"; then
  echo "FAIL 不可派 mutant identical to the real script (mutation anchor missed)"
  exit 7
fi
chmod +x "$mut_owner"
# The config is sourced after the environment, so override the quota in a
# separate fixture. The pre-seeded checkpoint fixes the limit above the quota so
# the timeout backoff cannot decay min(quota,limit) below the row count.
cp "$LANE_PIPE_CONFIG" "$tmp/mut-config"
mkdir -p "$tmp/mut-state/runs"
# ONLY the four 不可派-class rows: no boundary receipts, no earlier rows.
printf '%s\n' \
  "$stamp end 01TTTTTTTTTTTTTTTTTTTTTTTT tint timeout" \
  "$stamp end 01SSSSSSSSSSSSSSSSSSSSSSSS swait timeout" \
  "$stamp end 01WWWWWWWWWWWWWWWWWWWWWWWW wown timeout" \
  "$stamp end 01VVVVVVVVVVVVVVVVVVVVVVVV vok timeout" > "$tmp/mut-state/runs/lane.log"
echo '{}' > "$tmp/mut-state/pipe.result"
printf '%s\n' '{"rows":[],"offset":{},"limit":64,"alerts":{},"serial":0}' > "$tmp/mut-state/queue.jsonl"
echo "STATE=$tmp/mut-state" >> "$tmp/mut-config"
echo 'LANE_TARGET=4' >> "$tmp/mut-config"
if out_mut=$(LANE_PIPE_CONFIG="$tmp/mut-config" "$mut_owner" --dry-run 2>"$tmp/mut-owner.err"); then :; else
  cat "$tmp/mut-owner.err" >&2
  echo "FAIL mutant owner execution failed" >&2
  exit 7
fi
if [ -z "$out_mut" ]; then
  echo "FAIL mutant owner produced no output" >&2
  cat "$tmp/mut-owner.err" >&2
  exit 7
fi
if ! grep -Eq '^01TTTTTTTTTTTTTTTTTTTTTTTT tint [0-9]+ retry ' <<<"$out_mut"; then
  echo "FAIL 不可派 mutant did NOT put the intake ticket back on a lane (control is not load-bearing)"
  exit 7
fi
if ! grep -Eq '^01SSSSSSSSSSSSSSSSSSSSSSSS swait [0-9]+ retry ' <<<"$out_mut"; then
  echo "FAIL waiting mutant did NOT put the parked ticket back on a lane"
  exit 7
fi
if ! grep -Eq '^01WWWWWWWWWWWWWWWWWWWWWWWW wown [0-9]+ retry ' <<<"$out_mut"; then
  echo "FAIL typed-wait mutant did NOT put the blocked ticket back on a lane"
  exit 7
fi

# Negative control (Fleet-Task 01MA3NH4YPFTAHZJJ40EMV91EA — the unreadable ticket): the lane row
# whose ticket `fleet task show` FAILS (the stub exits 1 for the designated task id: a
# missing/deleted ticket or a transient CLI error) must be reported blocked on its OWN row and
# the schedule() loop must CONTINUE past it — one unreadable row must never abort the queue.
# Remove the guarded read (revert to a bare unguarded JSON.parse) and this row throws inside
# schedule(): the run dies (rc!=0), the blocked line is missing and the plain control row is
# never scheduled — all three assertions below go red. Shown red before green.
: > "$tmp/state/queue.jsonl"
printf '%s\n' \
  "$stamp end 01AAAAAAAAAAAAAAAAAAAAAAAA aerr timeout" \
  "$stamp end 01BBBBBBBBBBBBBBBBBBBBBBBB bbad timeout" \
  "$stamp end 01CCCCCCCCCCCCCCCCCCCCCCCC cnull timeout" \
  "$stamp end 01VVVVVVVVVVVVVVVVVVVVVVVV vok timeout" > "$tmp/state/runs/lane.log"
if out=$("$bin/queue-owner.sh" --dry-run 2>"$tmp/unreadable.err"); then rc=0; else rc=$?; fi
if [ "$rc" -ne 0 ]; then
  echo "FAIL unreadable ticket aborted the owner run (rc=$rc) instead of blocking its row"
  exit 8
fi
if ! grep -Eq '^queue-blocked\.txt 01AAAAAAAAAAAAAAAAAAAAAAAA aerr blocked ticket_unreadable' <<<"$out"; then
  echo "FAIL unreadable ticket not reported blocked/ticket_unreadable"
  exit 8
fi
for id in 01AAAAAAAAAAAAAAAAAAAAAAAA 01BBBBBBBBBBBBBBBBBBBBBBBB 01CCCCCCCCCCCCCCCCCCCCCCCC; do
  if ! grep -Eq "^queue-blocked\\.txt $id .* blocked ticket_unreadable" <<<"$out" ||
     ! grep -Eq "^$id: ticket_unreadable:" "$tmp/unreadable.err"; then
    echo "FAIL unreadable ticket $id missing blocked row or stderr reason"
    exit 8
  fi
done
if ! grep -Eq '^01VVVVVVVVVVVVVVVVVVVVVVVV vok [0-9]+ retry ' <<<"$out"; then
  echo "FAIL schedule() did not continue past the unreadable ticket (control row unscheduled)"
  exit 8
fi

# Negative control (interrupted gate): an interrupted gate (rc=137/143) whose
# output contains an expected negative-control failure line must be classified
# interrupted (regate retry), never as a code repair (fix). The row name must
# carry the qo-p1- prefix: pipe receipts are only consumed for owner-generated
# rows. Restore the old failedTest regex (any FAILED / failing diagnostic line,
# mid-line included) and this case goes green (the row reaches stage fix).
# The fixture carries the finding's exact shape `test example ... FAILED
# (negative control, expected)`: a complete recognized runner record ends at
# FAILED, trailing diagnostics are data, so only the complete record counts.
: > "$tmp/state/queue.jsonl"
printf '%s\n' "$stamp end qo-p1-ign qo-p1-ign committed" > "$tmp/state/runs/lane.log"
echo '{"status":"committed","branch":"impl/q-ign","commit":"0123456789abcdef0123456789abcdef01234567"}' \
  > "$tmp/state/runs/qo-p1-ign.qwen4.log"
echo "qo-p1-ign REGATE-RED rc=137" > "$tmp/state/pipe.result"
printf '%s\n' 'test example expected-failure-case ... FAILED (negative control, expected)' \
  'test another: 3 failing: 2' '0 failing' 'FAILED arbitrary diagnostic line' \
  > "$tmp/state/runs/regate-qo-p1-ign.log"
out=$("$bin/queue-owner.sh" --dry-run)
if grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ fix ' <<<"$out"; then
  echo "FAIL interrupted gate with negative-control failure classified as code repair"
  exit 5
fi
if ! grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ regate ' <<<"$out"; then
  echo "FAIL interrupted gate not classified as regate retry"
  exit 5
fi
# Same interrupted classification for the other trailing-diagnostic shapes:
# the complete unittest record ends at `FAILED (failures=N)`, any trailing
# diagnostics (or an unanchored prefix match) would turn it into a repair.
# Drop the `$` anchor on the unittest matcher and this case goes green (fix).
printf '%s\n' 'FAILED (failures=1) (negative control, expected)' \
  '1 failing (negative control, expected)' '3 failed (negative control, expected)' \
  > "$tmp/state/runs/regate-qo-p1-ign.log"
out=$("$bin/queue-owner.sh" --dry-run)
if grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ fix ' <<<"$out"; then
  echo "FAIL trailing-diagnostic runner summary classified as code repair"
  exit 5
fi
if ! grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ regate ' <<<"$out"; then
  echo "FAIL trailing-diagnostic runner summary not classified as regate retry"
  exit 5
fi
# The same interrupted classification holds when the log carries only the two
# false-positive shapes the old matcher accepted: `0 failing` (zero count) and
# a line-initial FAILED diagnostic. Restore the old /^(FAIL|FAILED)\b/ or
# /^\s*\d+ failing\b/ matcher and one of these goes green (the row reaches fix).
printf '%s\n' '0 failing' > "$tmp/state/runs/regate-qo-p1-ign.log"
out=$("$bin/queue-owner.sh" --dry-run)
if grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ fix ' <<<"$out"; then
  echo "FAIL zero-count failing line classified as code repair"
  exit 5
fi
if ! grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ regate ' <<<"$out"; then
  echo "FAIL zero-count failing line not classified as regate retry"
  exit 5
fi
printf '%s\n' 'FAILED arbitrary diagnostic line' > "$tmp/state/runs/regate-qo-p1-ign.log"
out=$("$bin/queue-owner.sh" --dry-run)
if grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ fix ' <<<"$out"; then
  echo "FAIL arbitrary line-initial FAILED diagnostic classified as code repair"
  exit 5
fi
if ! grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ regate ' <<<"$out"; then
  echo "FAIL arbitrary FAILED diagnostic not classified as regate retry"
  exit 5
fi
# Regression (pytest summary): a genuine pytest summary `1 failed, 2 passed
# in 0.12s` IS a code repair when the gate is interrupted (rc=137) before the
# END marker is recorded. Remove the pytest summary matcher (the anchored
# `failed,...passed` / `passed,...failed` shape with its optional duration
# suffix) from queue-owner and this case goes green (regate interrupted).
# The same pytest summary carrying trailing diagnostics stays data: an
# unanchored variant would turn `... (negative control, expected)` into a
# repair.
printf '%s\n' '1 failed, 2 passed in 0.12s' > "$tmp/state/runs/regate-qo-p1-ign.log"
out=$("$bin/queue-owner.sh" --dry-run)
if ! grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ fix ' <<<"$out"; then
  echo "FAIL pytest summary with duration suffix not classified as code repair"
  exit 5
fi
# pytest appends the elapsed clock time in parentheses once a run lasts at
# least a minute (`... in 61.23s (0:01:01)`). Without the parenthesized-elapsed
# arm in the duration suffix this genuine summary is rejected at rc=137 and
# misclassified as an interrupted gate (regate) instead of a repair (fix).
printf '%s\n' '1 failed, 2 passed in 61.23s (0:01:01)' > "$tmp/state/runs/regate-qo-p1-ign.log"
out=$("$bin/queue-owner.sh" --dry-run)
if ! grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ fix ' <<<"$out"; then
  echo "FAIL pytest summary with parenthesized elapsed time not classified as code repair"
  exit 5
fi
printf '%s\n' '1 failed, 2 passed in 0.12s (negative control, expected)' \
  '2 passed, 1 failed (negative control, expected)' \
  > "$tmp/state/runs/regate-qo-p1-ign.log"
out=$("$bin/queue-owner.sh" --dry-run)
if grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ fix ' <<<"$out"; then
  echo "FAIL pytest summary with trailing diagnostic classified as code repair"
  exit 5
fi
if ! grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ regate ' <<<"$out"; then
  echo "FAIL pytest summary with trailing diagnostic not classified as regate retry"
  exit 5
fi
# A recognized positive-count summary IS a code repair.
printf '%s\n' 'test expected-failure-case ... FAILED' > "$tmp/state/runs/regate-qo-p1-ign.log"
out=$("$bin/queue-owner.sh" --dry-run)
if ! grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ fix ' <<<"$out"; then
  echo "FAIL positive-count cargo summary not classified as code repair"
  exit 5
fi
# An authoritative red gate-select END line IS a code repair.
printf '%s\n' 'gate-select: END suite-a rc=1' > "$tmp/state/runs/regate-qo-p1-ign.log"
out=$("$bin/queue-owner.sh" --dry-run)
if ! grep -Eq '^qo-p1-ign qo-p1-ign [0-9]+ fix ' <<<"$out"; then
  echo "FAIL authoritative red gate END not classified as code repair"
  exit 5
fi

# Negative control (pool union): a multiline POOL_SCRIPTS merge conflict must
# resolve to the complete deduplicated union. Restore the old prefix/keep
# slicing in repairPool and this case goes red (c.sh duplicated, d.sh lost).
pool=$(mktemp -d)
trap 'rm -rf "$tmp" "$pool" 2>/dev/null || true' EXIT
export LANE_PIPE_CONFIG=$pool/config
mkdir -p "$pool/state/runs" "$pool/work" "$pool/bin" "$pool/clone"
cat > "$LANE_PIPE_CONFIG" <<ENV
STATE=$pool/state
REPO=$pool/repo
HETERO_CLONE=$pool/clone
WORKTREE_ROOT=$pool/work
LANE_TARGET=2
BASE=origin/develop
SEAT=fixture
SESSION=fixture
ENDPOINT=fixture
MODEL=fixture
CANDIDATE_SANDBOX=0
ENV
cat > "$pool/bin/fleet" <<'FLEET'
#!/bin/bash
if [ "$1" = task ] && [ "$2" = show ]; then
  printf '%s' '{"task_id":"POOL","title":"pool repair fixture","body":"fix the pool","state":"active"}'
  exit 0
fi
exit 1
FLEET
chmod +x "$pool/bin/fleet"
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=f@example.org GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=f@example.org
git init -q -b develop "$pool/repo"
cd "$pool/repo"
mkdir deploy
echo 'echo deploy-unit-list' > deploy/deploy-unit.sh
echo 'echo test-gate-full-only: 0 failed' > deploy/test-gate-full-only.sh
echo 'exit 0' > deploy/wt-regate.sh
touch deploy/a.sh
git add . && git commit -qm base
git update-ref refs/remotes/origin/develop HEAD
git checkout -qb impl/test
printf 'POOL_SCRIPTS=(\n  a.sh\n  c.sh\n)\n' > deploy/deploy-unit.sh
touch deploy/c.sh
git add . && git commit -qm cand
git checkout -q develop
printf 'POOL_SCRIPTS=(\n  a.sh\n  d.sh\n)\n' > deploy/deploy-unit.sh
touch deploy/d.sh
git add . && git commit -qm base2
git update-ref refs/remotes/origin/develop HEAD
git checkout -q develop
git worktree add -q "$pool/work/rewt-pooltest" impl/test
cd "$pool/state"
printf '{"rows":[{"task":"POOL","short":"pooltest","gen":0,"history":[],"job":null,"name":"qo-p1-POOL","cloud":false,"stage":"regate","poolConflict":true,"wt":"%s","branch":"impl/test","base":"origin/develop","reason":"pool conflict","at":%s}],"offset":{},"limit":2,"alerts":{},"serial":1}' \
  "$pool/work/rewt-pooltest" "$(date +%s)000" > queue.jsonl
: > runs/lane.log
printf 'rc=4\nCODE CONFLICT: deploy/deploy-unit.sh\n' > runs/regate-qo-p1-POOL.log
echo '{}' > pipe.result
PATH="$pool/bin:$PATH" timeout 120 "$bin/queue-owner.sh" --once >/dev/null 2>&1 || true
merged=$(cat "$pool/work/rewt-pooltest/deploy/deploy-unit.sh")
# The union must contain every side entry exactly once; the old prefix/keep
# slicing duplicates c.sh and drops d.sh.
if ! grep -Eq '^POOL_SCRIPTS=\(a\.sh c\.sh d\.sh\)$' <<<"$merged"; then
  echo "FAIL pool union not rendered as the complete deduplicated set: $merged"
  exit 4
fi

# Regression (receipt SHA): a lane commit whose worktree belongs to an external
# repo (common dir is not L/.git) and whose branch exists only there must be
# recovered from the receipt: the commit is fetched into L by SHA (no ref is
# published), the branch is rebuilt at that SHA, mirrored clone-ward so rewt
# can resolve it, and rewt lands HEAD on the receipt commit. Remove the receipt
# recovery branch in queue-owner pipeline() and this case goes red: neither L
# nor the dispatch clone has the ref, rewt resolves the branch name and dies
# with `ambiguous argument 'impl/q-ext'` (the row lands in queue-blocked.txt).
# The EXIT trap is installed BEFORE the $ext allocation below (guarded ${VAR:-}),
# so the gate's guaranteed-cleanup rule sees it even though $ext is unset until
# mktemp returns.
trap 'rm -rf "${tmp:-}" "${pool:-}" "${ext:-}" 2>/dev/null || true' EXIT
ext=$(mktemp -d)
export LANE_PIPE_CONFIG=$ext/config
mkdir -p "$ext/state/runs" "$ext/work" "$ext/clone"
cat > "$LANE_PIPE_CONFIG" <<ENV
STATE=$ext/state
REPO=$ext/repo
HETERO_CLONE=$ext/clone
WORKTREE_ROOT=$ext/work
LANE_TARGET=2
BASE=origin/develop
SEAT=fixture
SESSION=fixture
ENDPOINT=fixture
MODEL=fixture
CANDIDATE_SANDBOX=0
ENV
# The lane repo L: base commit plus the origin/develop marker.
git init -q -b develop "$ext/repo"
git -C "$ext/repo" config user.email f@example.org
git -C "$ext/repo" config user.name Fixture
cd "$ext/repo"
echo base > base.txt
git add . && git commit -qm base
git update-ref refs/remotes/origin/develop HEAD
# The external repo the worker really committed in: a clone of L, so its
# history shares the lane base (rewt.sh diffs BASE...branch in the dispatch
# clone, which is a full clone of L carrying every branch).
GIT_ALLOW_PROTOCOL=file git clone -q "$ext/repo" "$ext/external"
git -C "$ext/external" config user.email f@example.org
git -C "$ext/external" config user.name Fixture
git -C "$ext/external" checkout -q --detach
git -C "$ext/external" checkout -qb impl/q-ext
echo cand > "$ext/external/cand.txt"
git -C "$ext/external" add . && git -C "$ext/external" commit -qm cand
CAND_SHA=$(git -C "$ext/external" rev-parse HEAD)
# Retire the branch from the external main checkout so the worker worktree can
# hold it (a branch is checked out by exactly one worktree per repo).
git -C "$ext/external" checkout -q --detach
# The worker worktree: lives outside L, common dir is the external repo's.
git -C "$ext/external" worktree add -q "$ext/work/hetero-impl-q-ext" impl/q-ext
# The dispatch clone: a full clone of L (as install.sh wires it). It carries no
# ref for impl/q-ext: the branch exists only in the external repo, which is the
# whole point of the case.
GIT_ALLOW_PROTOCOL=file git clone -q "$ext/repo" "$ext/clone"
cd "$ext/state"
printf '%s\n' '{"status":"committed","branch":"impl/q-ext","commit":"'"$CAND_SHA"'","worktree":"'"$ext/work/hetero-impl-q-ext"'"}' \
  > runs/T.ext.qwen4.log
printf '%s\n' "$stamp end T ext committed" > runs/lane.log
echo '{}' > pipe.result
printf '%s\n' '{"rows":[{"task":"T","short":"ext","gen":0,"history":[],"job":null,"name":"qo-p1-T","cloud":false,"stage":"pipe","wt":"'"$ext/work/hetero-impl-q-ext"'","branch":"impl/q-ext","base":"origin/develop","reason":"committed","at":'"$(date +%s)"'000}],"offset":{},"limit":2,"alerts":{},"serial":0}' > queue.jsonl
# The owner spawns a detached pipe worker; give it a bounded moment to run
# before asserting on the rebuilt worktree.
timeout 120 "$bin/queue-owner.sh" --once >/dev/null 2>&1 || true
for _ in $(seq 1 50); do
  [[ -d $ext/work/rewt-qo-p1-T ]] && break
  sleep 0.1
done
# The branch must exist in L at the receipt commit (never a published ref: the
# fetch above is by SHA only). The recovery itself happens synchronously inside
# the owner before it spawns the pipe worker; the worker's own gate is out of
# scope for this case (a real fleet target is not part of the fixture).
if [[ $(git -C "$ext/repo" rev-parse impl/q-ext 2>/dev/null) != "$CAND_SHA" ]]; then
  echo "FAIL lane repo branch impl/q-ext missing or not at the receipt commit"
  exit 6
fi
if [[ ! -d $ext/work/rewt-qo-p1-T ]]; then
  echo "FAIL rewt worktree for the pipe was never created"
  exit 6
fi
rewt_wt=$ext/work/rewt-qo-p1-T
if [[ $(git -C "$rewt_wt" rev-parse HEAD 2>/dev/null) != "$CAND_SHA" ]]; then
  echo "FAIL rewt worktree HEAD is not the receipt commit"
  exit 6
fi
if [[ $(git -C "$rewt_wt" branch --show-current) != impl/q-ext ]]; then
  echo "FAIL rewt worktree is not on impl/q-ext"
  exit 6
fi
# The row must have left the blocked stage: pipeline() recovered the worktree
# and handed it to the pipe worker instead of blocking on the missing ref.
if grep -q '^T ext blocked' "$ext/state/queue-blocked.txt" 2>/dev/null; then
  echo "FAIL external-repo lane row stayed blocked instead of reaching the pipe"
  exit 6
fi
echo 'PASS owner'
