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

# Negative control (pool union): a multiline POOL_SCRIPTS merge conflict must
# resolve to the complete deduplicated union. Restore the old prefix/keep
# slicing in repairPool and this case goes red (c.sh duplicated, d.sh lost).
pool=$(mktemp -d)
trap 'rm -rf "$tmp" "$pool"' EXIT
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
