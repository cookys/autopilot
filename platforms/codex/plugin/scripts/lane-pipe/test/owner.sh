#!/usr/bin/env bash
# Offline owner replay. No scheduler, repository or Fleet access is needed.
set -euo pipefail
bin=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp" 2>/dev/null || true' EXIT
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
echo 'PASS owner'
