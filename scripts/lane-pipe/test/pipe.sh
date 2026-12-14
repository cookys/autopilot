#!/usr/bin/env bash
set -eu
P=$(cd "$(dirname "$0")/.." && pwd)
# HOME is the worktree .t dir; scratch stays outside the worktree. TMPDIR
# defaults to /tmp when unset; wherever it lands it must not be inside the
# worktree (a test that wrote scratch into the tree would pollute it).
export TMPDIR=${TMPDIR:-/tmp}
case "$(realpath -m "$TMPDIR")" in
  "$PWD"|"$PWD"/*) echo "FAIL TMPDIR must live outside the worktree: $TMPDIR" >&2; exit 2 ;;
esac
mkdir -p "$TMPDIR" || { echo "FAIL TMPDIR not writable: $TMPDIR" >&2; exit 2; }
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
# boundary_rejected must never reach the pipe, committed or not. With a valid
# worktree and LANE_READBACK_RETRY=1 the external path must stop loud (exit 1,
# unresolved rejection) instead of re-dispatching, and no pipe receipt may
# appear. Remove the boundary branch in after-run.sh and this case goes green
# via pipe4 (REGATE-RED receipt) with exit 1.
log=$STATE/runs/B.boundary.log
before=$(wc -l < "$STATE/pipe.result")
printf '%s\n' '{"status":"boundary_rejected","commit":"0123456789abcdef0123456789abcdef01234567","branch":"impl/test"}' > "$log"
rc=0
PATH="$D:$PATH" LANE_READBACK_RETRY=1 bash "$P/after-run.sh" B b "$log" "" local "" "$REPO" 2>"$D/boundary.err" || rc=$?
if (( rc == 0 )); then
  echo "FAIL boundary_rejected did not stop the external path"
  exit 4
fi
if ! grep -q 'boundary_rejected unresolved' "$D/boundary.err"; then
  echo "FAIL unresolved boundary rejection not reported"
  exit 4
fi
if [[ $(wc -l < "$STATE/pipe.result") != "$before" ]]; then
  echo "FAIL boundary_rejected produced a pipe receipt"
  exit 4
fi
grep -q 'boundary_rejected' "$STATE/runs/lane.log" || { echo "FAIL boundary event not logged"; exit 4; }
# Negative control (sandbox refusal): with bwrap unable to run and no operator
# opt-out, the sandbox must refuse candidate code fail-closed (rc 97). The
# fixture bwrap fails unconditionally, so the case is host-independent; remove
# the refusal in cand-sandbox.sh and it goes green.
fakebin=$D/fakebin
mkdir -p "$fakebin"
cat >"$fakebin/bwrap" <<'FAKE'
#!/bin/bash
echo "fake bwrap: namespace creation not permitted" >&2
exit 1
FAKE
chmod +x "$fakebin/bwrap"
rc=0
PATH="$fakebin:$PATH" CANDIDATE_SANDBOX=1 bash "$P/cand-sandbox.sh" --run-dir "$D/run-refuse" -- echo ok > "$D/run.out" 2>&1 || rc=$?
if (( rc != 97 )); then
  echo "FAIL sandbox did not refuse candidate code (rc=$rc)"
  exit 5
fi
grep -q 'refusing candidate code' "$D/run.out" || { echo "FAIL refusal reason missing"; exit 5; }
# Where the host CAN run the sandbox, successful execution is exercised too
# (the fixture above only proves refusal; this proves the real path works).
if timeout 20 bwrap --ro-bind / / --dev /dev --proc /proc --unshare-pid --die-with-parent -- true >/dev/null 2>&1; then
  CANDIDATE_SANDBOX=1 bash "$P/cand-sandbox.sh" --run-dir "$D/run-ok" -- echo ok > "$D/run.out" 2>&1
  grep -Fx ok "$D/run.out"
fi
# The sandbox wrapper is the only path that runs candidate code: an explicit
# operator opt-out on a host without bwrap must be logged, not silent.
CANDIDATE_SANDBOX=0 bash "$P/cand-sandbox.sh" --run-dir "$D/run" -- echo ok > "$D/run.out" 2>&1
grep -Fx ok "$D/run.out"
grep -F 'CANDIDATE_SANDBOX=0' "$D/run/sandbox.log"
# With the documented opt-out the synchronous pipeline completes: a SHIP-AS-IS
# review is the whole clearance now (the hotpath QC/AB stage is deferred).
CANDIDATE_SANDBOX=0 bash "$P/pipe4.sh" test "$wt" T
grep -Fx 'test review=SHIP-AS-IS' "$STATE/pipe.result"