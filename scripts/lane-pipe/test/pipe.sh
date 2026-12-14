#!/usr/bin/env bash
set -eu
P=$(cd "$(dirname "$0")/.." && pwd)
# HOME is the worktree .t dir; TMPDIR must stay outside the worktree.
: "${TMPDIR:?set TMPDIR outside the worktree}"
export HOME="$PWD/.t"
mkdir -p "$HOME"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
D="$tmp/test space"
mkdir -p "$D"/{scripts,work,state/briefs}
export LANE_PIPE_CONFIG=$D/config
cat >"$LANE_PIPE_CONFIG" <<CONFIG
AP="$D"
REPO="$D/repo"
STATE="$D/state"
WORKTREE_ROOT="$D/work"
HETERO_CLONE="$D/clone"
REVIEWERS=agy:model
SEAT=fixture/test
SESSION=fixture
ENDPOINT=fixture
CONFIG
source "$P/common.sh"
git init -q -b develop "$REPO"
cd "$REPO"
export GIT_AUTHOR_NAME=Smoke GIT_AUTHOR_EMAIL=a@example.org GIT_COMMITTER_NAME=Smoke GIT_COMMITTER_EMAIL=a@example.org
mkdir deploy courier
touch courier/file
# shellcheck disable=SC2016
echo 'exit ${GATE_RC:-0}' > deploy/wt-regate.sh
echo 'exit 0' > deploy/hotpath-qc.sh
echo 'echo "hotpath-ab: no worse"' > deploy/hotpath-ab.sh
cat >deploy/sandbox-cargo.sh <<'CARGO'
mkdir -p "$CARGO_TARGET_DIR/release"
touch "$CARGO_TARGET_DIR/release"/{fleet,fleet-courierd}
chmod +x "$CARGO_TARGET_DIR/release"/{fleet,fleet-courierd}
CARGO
git add .
git commit -qm base -m "Fleet-Task: fixture"
git update-ref refs/remotes/origin/develop HEAD
HETERO_CLONE="$REPO"
cd "$HETERO_CLONE"
git checkout -qb impl/test
echo test > feature
git add feature
git commit -qm feature -m "Fleet-Task: fixture"
git checkout -q develop
git worktree add -q "$WORKTREE_ROOT/rewt-test" impl/test
bash "$P/rewt.sh" test impl/test
wt=$WORKTREE_ROOT/rewt-test
[[ $(git -C "$wt" rev-parse HEAD) == "$(git rev-parse impl/test)" ]]
if W="$D/missing" bash "$P/conflict-fix.sh" test T; then exit 4; fi
export OWNER_MODE=1
if GATE_RC=1 bash "$P/pipe4.sh" test "$wt" T; then exit 2; fi
grep -Fx 'test REGATE-RED rc=1' "$STATE/pipe.result"
cat >"$D/scripts/dispatch-review.sh" <<'REVIEW'
echo "{\"status\":\"reviewed\",\"head_sha\":\"${PIN:-${!#}}\",\"verdict\":\"SHIP-AS-IS\"}"
REVIEW
if PIN=stale bash "$P/pipe4.sh" test "$wt" T; then exit 3; fi
grep -Fx 'test review=null' "$STATE/pipe.result"
# The boundary case needs a fleet CLI (after-run.sh closes the child first).
cat >"$D/fleet" <<'FLEET'
#!/bin/bash
exit 0
FLEET
chmod +x "$D/fleet"
# Negative control (boundary gate): an implementation whose latest receipt is
# boundary_rejected with a commit must never reach the pipe (the ready path).
# Remove the gate in after-run.sh and this case goes green via pipe4.
log=$STATE/runs/B.boundary.log
printf '%s\n' '{"status":"boundary_rejected","commit":"0123456789abcdef0123456789abcdef01234567","branch":"impl/q-b"}' > "$log"
rc=0
PATH="$D:$PATH" bash "$P/after-run.sh" B b "$log" "" local "" "$REPO" || rc=$?
# The gate fires before any pipe step; exit 0 with no receipt means the event
# was logged and the case was swallowed as external-owner. What matters is no
# pipe receipt and no ready output for the rejected implementation.
if grep -Fxq 'q-b REGATE-RED rc=0' "$STATE/pipe.result" 2>/dev/null; then
  echo "FAIL boundary_rejected produced a pipe receipt"
  exit 4
fi
grep -q 'boundary_rejected' "$STATE/runs/lane.log" || { echo "FAIL boundary event not logged"; exit 4; }
if [[ -e $STATE/queue-ready.txt ]] && grep -Fxq 'B b ready' "$STATE/queue-ready.txt"; then
  echo "FAIL boundary_rejected reached ready"
  exit 4
fi
# Negative control (sandbox): the sandbox must refuse candidate code when
# bwrap cannot run and the operator has not opted out (fail closed). Remove
# the refusal in cand-sandbox.sh and this case goes green.
rc=0
CANDIDATE_SANDBOX=1 bash "$P/pipe4.sh" test "$wt" T || rc=$?
if (( rc == 0 )); then
  echo "FAIL sandbox default allowed candidate code without bwrap"
  exit 5
fi
grep -q 'refusing candidate code' "$STATE/hp-test/qc/qc.log" || { echo "FAIL refusal reason missing"; exit 5; }
# The sandbox wrapper is the only path that runs candidate code: an explicit
# operator opt-out on a host without bwrap must be logged, not silent.
CANDIDATE_SANDBOX=0 bash "$P/cand-sandbox.sh" --run-dir "$D/run" -- echo ok > "$D/run.out" 2>&1
grep -Fx ok "$D/run.out"
grep -F 'CANDIDATE_SANDBOX=0' "$D/run/sandbox.log"
# With the documented opt-out the synchronous pipeline completes.
CANDIDATE_SANDBOX=0 bash "$P/pipe4.sh" test "$wt" T
grep -Fx 'test hp DONE qc rc=0 hotpath-ab: no worse' "$STATE/pipe.result"
# Negative control (AB receipt): an A/B run without an affirmative no-worse
# receipt must never produce DONE. Remove the receipt check in hp-run.sh and
# this case goes green (DONE with a bare rc=0 line).
cat >"$REPO/deploy/hotpath-ab.sh" <<'AB'
echo "hotpath-ab: measured"
AB
if CANDIDATE_SANDBOX=0 bash "$P/hp-run.sh" "$wt" "$STATE/hp2" T; then
  echo "FAIL missing AB receipt produced DONE"
  exit 6
fi
grep -Fx 'FAIL ab receipt missing or adverse' "$STATE/hp2/result.txt"
cat >"$REPO/deploy/hotpath-ab.sh" <<'AB'
echo "hotpath-ab: WORSE p99 +12%"
AB
if CANDIDATE_SANDBOX=0 bash "$P/hp-run.sh" "$wt" "$STATE/hp3" T; then
  echo "FAIL WORSE AB receipt produced DONE"
  exit 7
fi
grep -Fx 'FAIL ab receipt missing or adverse' "$STATE/hp3/result.txt"
