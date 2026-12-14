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
echo 'PASS owner'
