#!/usr/bin/env bash
set -eu
P=$(cd "$(dirname "$0")/.." && pwd)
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
bash "$P/pipe4.sh" test "$wt" T
grep -Fx 'test hp DONE qc rc=0 hotpath-ab: no worse' "$STATE/pipe.result"
