#!/usr/bin/env bash
# Offline owner replay. No scheduler, repository or Fleet access is needed.
set -euo pipefail
bin=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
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
# Start the owner in daemon mode, wait for inotifywait, then check its fds.
echo '{}' > "$tmp/state/pipe.result"
"$bin/queue-owner.sh" >/dev/null 2>&1 &
owner_pid=$!
# The owner execs node, so owner_pid becomes the node pid. Find the inotifywait
# watcher among its children (workers may also be present; pick inotifywait).
watcher_pid=""
for _ in $(seq 1 50); do
  for c in $(pgrep -P "$owner_pid" 2>/dev/null); do
    if grep -qa inotifywait /proc/"$c"/cmdline 2>/dev/null; then
      watcher_pid=$c
      break
    fi
  done
  [[ -n "$watcher_pid" ]] && break
  sleep 0.1
done
if [[ -z "$watcher_pid" ]]; then
  echo "FAIL: watcher process never started"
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

echo 'PASS owner'
