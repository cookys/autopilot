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
# ticket-run merge/fetch uses file remotes; the harness pins protocol.*=never.
unset GIT_ALLOW_PROTOCOL
for _i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_i}" "GIT_CONFIG_VALUE_${_i}"
done
unset _i GIT_CONFIG_COUNT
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
# ticket-run --from-branch is pipe4's review/gate/merge authority. The fixture
# stubs the rails ticket-run would otherwise resolve against the live seat.
PIPE_TASK=01M9GB2AN9A20M8P01Z64NRXK9
mkdir -p "$D/scripts"
cat >"$D/scripts/affected-suites-stub.js" <<'SUITES'
process.exit(Number(process.env.GATE_RC || 0) === 0 ? 0 : 1)
SUITES
cat >"$D/scripts/resolve-dispatch-stub.sh" <<'RESOLVE'
#!/usr/bin/env bash
_role=""; _prev=""
for _a in "$@"; do
  [[ $_prev == --role ]] && _role=$_a
  _prev=$_a
done
if [[ $_role == trio ]]; then
  printf '%s\n' 'agy:model available:true' 'codex:gpt-6.3-astra available:true' 'claude-native:claude-fable-5-2 available:true'
  exit 0
fi
printf '%s\n' '{"runner":"grok","model":"grok-4.7"}'
RESOLVE
chmod +x "$D/scripts/resolve-dispatch-stub.sh"
cat >"$D/scripts/hetero-stub.sh" <<'HETERO'
#!/usr/bin/env bash
# Repair dispatch: add a commit on the delivered branch so ticket-run's ladder
# has a new tip to re-review. The fixture repo is $REPO from lane-pipe config.
branch=""
prev=""
for a in "$@"; do
  [[ $prev == --branch ]] && branch=$a
  prev=$a
done
[[ -n $branch ]] || branch=impl/test
git -C "$REPO" checkout -q "$branch"
echo "repair $$" >> "$REPO/feature"
git -C "$REPO" add feature
git -C "$REPO" commit -qm "repair $branch" -m "Fleet-Task: fixture"
sha=$(git -C "$REPO" rev-parse HEAD)
git -C "$REPO" checkout -q develop
printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$sha" "$sha"
HETERO
chmod +x "$D/scripts/hetero-stub.sh"
export TICKET_RUN_SUITES="$D/scripts/affected-suites-stub.js"
export TICKET_RUN_RESOLVE_DISPATCH="$D/scripts/resolve-dispatch-stub.sh"
export TICKET_RUN_HETERO="$D/scripts/hetero-stub.sh"
export LANE_PIPE_NO_PUSH=1
cat >"$D/fleet" <<'FLEET'
#!/bin/bash
if [[ $1 == task && $2 == show ]]; then
  printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-pipe","comments":[]}'
fi
exit 0
FLEET
chmod +x "$D/fleet"
export FLEET_BIN="$D/fleet"
cat >"$D/scripts/dispatch-review.sh" <<'REVIEW'
#!/usr/bin/env bash
head=""
prev=""
for a in "$@"; do
  [[ $prev == --head-sha ]] && head=$a
  prev=$a
done
if [[ -n ${PIN:-} ]]; then head=$PIN; fi
echo "{\"status\":\"reviewed\",\"head_sha\":\"${head}\",\"verdict\":\"SHIP-AS-IS\"}"
REVIEW
chmod +x "$D/scripts/dispatch-review.sh"
export TICKET_RUN_REVIEW="$D/scripts/dispatch-review.sh"
git init -q -b develop "$REPO"
cd "$REPO"
export GIT_AUTHOR_NAME=Smoke GIT_AUTHOR_EMAIL=a@example.org GIT_COMMITTER_NAME=Smoke GIT_COMMITTER_EMAIL=a@example.org
mkdir deploy courier
touch courier/file
# shellcheck disable=SC2016
echo 'exit ${GATE_RC:-0}' > deploy/wt-regate.sh
git add .
git commit -qm base -m "Fleet-Task: fixture"
git init -q --bare "$D/origin.git"
git remote add origin "$D/origin.git"
git push -q origin develop
git update-ref refs/remotes/origin/develop HEAD
# rewt.sh re-sources common.sh, which re-reads the config and resets
# HETERO_CLONE to $D/clone; the clone dir must exist and carry the impl
# branch for the fallback worktree to be recreated from it.
mkdir -p "$D/clone"
git -C "$D/clone" init -q -b develop
git -C "$D/clone" remote add origin "$REPO"
# The sandbox denies file transports via GIT_ALLOW_PROTOCOL and
# GIT_CONFIG_* protocol.allow=never; the fixture fetch needs them unset.
# Fetch into remote-tracking refs only: rewt.sh fetches refs/heads/<branch>
# explicitly, and a checked-out branch refuses a direct fetch.
env -u GIT_ALLOW_PROTOCOL GIT_ALLOW_PROTOCOL=file \
  git -C "$D/clone" fetch -q origin 'refs/heads/*:refs/remotes/origin/*'
git -C "$D/clone" update-ref refs/remotes/origin/develop "$(git -C "$REPO" rev-parse develop)"
HETERO_CLONE="$REPO"
cd "$HETERO_CLONE"
git checkout -qb impl/test
echo test > feature
git add feature
git commit -qm feature -m "Fleet-Task: fixture"
git checkout -q develop
git worktree add -q "$WORKTREE_ROOT/rewt-test" impl/test
# rewt.sh sources $AP/scripts/lib/sparse-worktree.sh (self-contained); seed the
# fake $AP with the real lib so the fixture can recreate worktrees.
mkdir -p "$D/scripts/lib"
cp "$P/../lib/sparse-worktree.sh" "$D/scripts/lib/sparse-worktree.sh"
# pipe4.sh (and its $D/mut-* copies) sources ../lib/git-env-sanitize.sh.
mkdir -p "$D/lib"
cp "$P/../lib/git-env-sanitize.sh" "$D/lib/git-env-sanitize.sh"
bash "$P/rewt.sh" test impl/test
wt=$WORKTREE_ROOT/rewt-test
[[ $(git -C "$wt" rev-parse HEAD) == "$(git rev-parse impl/test)" ]]
# Default missing gate preserves the existing receipt.
mv "$REPO/deploy/wt-regate.sh" "$D/default-gate"
if bash "$P/pipe4.sh" missing "$wt" "$PIPE_TASK"; then exit 2; fi
grep -Fx 'missing REGATE-RED rc=127' "$STATE/pipe.result"
mv "$D/default-gate" "$REPO/deploy/wt-regate.sh"
# Explicit commands run in the candidate worktree with its path as argument.
if REGATE_CMD=lane-pipe-nonexistent-command bash "$P/pipe4.sh" badcmd "$wt" "$PIPE_TASK"; then exit 2; fi
grep -Fx 'badcmd REGATE_CMD not found: lane-pipe-nonexistent-command' "$STATE/pipe.result"
cat >"$D/gate-success" <<'GATE'
#!/usr/bin/env bash
[[ $PWD == "$1" ]] && printf '%s\n' "$1" > "$STATE/command-ran"
GATE
chmod +x "$D/gate-success"
printf -v custom_cmd 'bash %q' "$D/gate-success"
REGATE_CMD="$custom_cmd" bash "$P/pipe4.sh" custom "$wt" "$PIPE_TASK" || true
[[ $(cat "$STATE/command-ran") == "$wt" ]]
[[ -f $STATE/runs/custom.log ]]
# Exercise the documented command through pipe4 against conflicting gates.
mkdir -p "$wt/scripts" "$AP/scripts/lane-pipe"
cp "$P/regate-affected.sh" "$P/common.sh" "$AP/scripts/lane-pipe/"
cat >"$AP/scripts/affected-suites.js" <<'GATE'
require('fs').writeFileSync(process.env.STATE + '/gate-args', JSON.stringify({cwd: process.cwd(), args: process.argv.slice(2)}))
process.exit(23)
GATE
echo 'process.exit(0)' > "$wt/scripts/affected-suites.js"
documented_cmd=$(sed -n 's/.*For autopilot: `\(REGATE_CMD=.*\)`\./\1/p' "$P/README.md")
[[ -n $documented_cmd ]]
eval "$documented_cmd"
if REGATE_CMD="$REGATE_CMD" bash "$P/pipe4.sh" trusted "$wt" "$PIPE_TASK"; then exit 2; fi
grep -Fx 'trusted REGATE-RED rc=23' "$STATE/pipe.result"
node - "$STATE/gate-args" "$wt" <<'CHECK'
const {cwd, args} = JSON.parse(require('fs').readFileSync(process.argv[2]))
if (cwd !== process.argv[3] || JSON.stringify(args) !== JSON.stringify(['--base', 'origin/develop', '--fast', '--run'])) process.exit(1)
CHECK
rm -rf "$wt/scripts"
if GATE_RC=1 bash "$P/pipe4.sh" test "$wt" "$PIPE_TASK"; then exit 2; fi
grep -Fx 'test REGATE-RED rc=1' "$STATE/pipe.result"
# Tests red after a passed review: the recorded review is the real verdict, and
# null only when the ticket carries no review step (01MAZZKQ19TJE061YNX5QVBPF2).
if TICKET_RUN_TEST_GATE_CMD=false bash "$P/pipe4.sh" test "$wt" "$PIPE_TASK"; then exit 2; fi
[[ $(tail -1 "$STATE/pipe.result") == 'test review=SHIP-AS-IS' ]] || { echo "FAIL tests-only red did not record the passed review: $(tail -2 "$STATE/pipe.result")"; exit 6; }
cat >"$D/scripts/noreview-ticket-run.sh" <<'NOREVIEW'
while [[ $# -gt 0 ]]; do [[ $1 == --out ]] && echo '{"terminal":"red","steps":[]}' >"$2"; shift; done
exit 1
NOREVIEW
if LANE_TICKET_RUN="$D/scripts/noreview-ticket-run.sh" bash "$P/pipe4.sh" test "$wt" "$PIPE_TASK"; then exit 2; fi
[[ $(tail -1 "$STATE/pipe.result") == 'test review=null' ]] || { echo "FAIL red without a review step did not record null"; exit 6; }
cat >"$D/scripts/dispatch-review.sh" <<'REVIEW'
#!/usr/bin/env bash
head=""
prev=""
for a in "$@"; do
  [[ $prev == --head-sha ]] && head=$a
  prev=$a
done
if [[ -n ${PIN:-} ]]; then head=$PIN; fi
echo "{\"status\":\"reviewed\",\"head_sha\":\"${head}\",\"verdict\":\"SHIP-AS-IS\"}"
REVIEW
chmod +x "$D/scripts/dispatch-review.sh"
if PIN=stale bash "$P/pipe4.sh" test "$wt" "$PIPE_TASK"; then exit 3; fi
grep -Fx 'test review=merge_failed' "$STATE/pipe.result" || grep -Fx 'test review=review_head_moved' "$STATE/pipe.result" || grep -Fx 'test review=null' "$STATE/pipe.result"
# The boundary case needs a fleet CLI (after-run.sh closes the child first).
cat >"$D/fleet" <<'FLEET'
#!/bin/bash
if [[ $1 == task && $2 == show ]]; then
  printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-pipe","comments":[]}'
fi
exit 0
FLEET
chmod +x "$D/fleet"
export FLEET_BIN="$D/fleet"
# Negative control (child lease cleanup): a successful fleet child end removes the persisted
# child.json; a failed end keeps it. Drop the rm in after-run.sh and the first check goes red.
log=$STATE/runs/CJ.cj.log
printf '%s\n' '{"status":"none"}' > "$log"
cj=$STATE/runs/CJ.cj.child.json
echo '{"child":"c1","engine":"codex"}' > "$cj"
PATH="$D:$PATH" bash "$P/after-run.sh" CJ cj "$log" "" local "" "$REPO" >/dev/null 2>&1 || true
[[ ! -e $cj ]] || { echo "FAIL child.json survived a successful child end"; exit 4; }
cat >"$D/fleet.fail" <<'FLEET'
#!/bin/bash
exit 1
FLEET
mkdir -p "$D/failbin"; cp "$D/fleet.fail" "$D/failbin/fleet"; chmod +x "$D/failbin/fleet"
echo '{"child":"c1","engine":"codex"}' > "$cj"
PATH="$D/failbin:$PATH" bash "$P/after-run.sh" CJ cj "$log" "" local "" "$REPO" >/dev/null 2>&1 || true
[[ -e $cj ]] || { echo "FAIL child.json removed after a failed child end"; exit 4; }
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
# Negative control (former OWNER_MODE handoff): OWNER_MODE is gone, so a
# committed record must always take the external path — lane.log records
# `external`, never `end`, and after-run.sh dispatches pipe4 synchronously.
# Restoring the owner-mode exit in after-run.sh makes this case red (no new
# pipe.result line, an `end` event instead of `external`).
mkdir -p "$STATE/runs"
faillog=$STATE/runs/B.owner.log
printf '%s\n' '{"status":"failed","worktree":"'"$wt"'"}' '{"status":"committed","branch":"impl/test"}' > "$faillog"
before=$(wc -l < "$STATE/pipe.result")
export OWNER_MODE=1
PATH="$D:$PATH" bash "$P/after-run.sh" B own "$faillog" "" local "" "$REPO" 2>/dev/null || true
unset OWNER_MODE
grep -q ' external B own committed$' "$STATE/runs/lane.log" || { echo "FAIL external event not published for former-owner case"; exit 5; }
if grep -q ' end B own committed$' "$STATE/runs/lane.log"; then
  echo "FAIL former owner-mode end event still published"
  exit 5
fi
if [[ $(wc -l < "$STATE/pipe.result") == "$before" ]]; then
  echo "FAIL committed record did not enter pipe4 (no new pipe.result line)"
  exit 5
fi
# Negative control (single-record field extraction): fields must come
# exclusively from the LAST status-bearing JSON record. A per-key scan across
# records would carry the failed attempt's worktree into the committed
# receipt. The stale path exists (a directory from an earlier attempt) but is
# not a git worktree: with the per-key parser pipe4 runs on it and dies, no
# review receipt. With the single-record parser the committed record omits
# the worktree, so after-run recreates it from impl/test via rewt.sh and the
# pipe completes (SHIP-AS-IS). pipe4 is keyed by branch (test), so the
# receipt is `test review=...`.
mkdir -p "$WORKTREE_ROOT/rewt-stale"
mixedlog=$STATE/runs/B.mixed.log
printf '%s\n' '{"status":"failed","worktree":"'"$WORKTREE_ROOT/rewt-stale"'"}' '{"status":"committed","branch":"impl/test"}' > "$mixedlog"
before=$(grep -c 'test review=' "$STATE/pipe.result")
rc=0
PATH="$D:$PATH" bash "$P/after-run.sh" "$PIPE_TASK" mix "$mixedlog" "" local "" "$REPO" 2>"$D/mixed.err" || rc=$?
[[ $rc == 0 ]] || { echo "FAIL mixed receipt did not complete the pipe (rc=$rc)"; cat "$D/mixed.err"; exit 6; }
after=$(grep -c 'test review=' "$STATE/pipe.result")
[[ $after == $((before + 1)) ]] || { echo "FAIL mixed receipt did not record a review (before=$before after=$after)"; cat "$D/mixed.err"; exit 6; }
grep -Fx 'test review=SHIP-AS-IS' "$STATE/pipe.result" || { echo "FAIL mixed review was not SHIP-AS-IS"; exit 6; }
# Negative control (per-ticket admission): a second launch for a ticket whose
# dispatcher is still live must be refused with lane_busy, while a finished
# run must not block a fresh launch. Remove the lock/live-PID check in
# launch.sh and the first case goes green (a real dispatch attempt).
# starttime <pid> — mirrors launch.sh: field 22 of /proc/<pid>/stat.
starttime() {
  local stat rest
  stat=$(</proc/"$1"/stat) 2>/dev/null || return 0
  rest=${stat##*) }
  # shellcheck disable=SC2086
  set -- $rest
  printf '%s\n' "${20:-}"
}
admit=$STATE/runs
printf 'brief for TT\n' > "$D/brief.md"
mkdir -p "$D/clone"
# The dispatch stub must exist before the first real (admitted) launch below.
cat > "$D/dispatch-hetero.sh" <<'DISPATCH'
exit 0
DISPATCH
chmod +x "$D/dispatch-hetero.sh"
cat > "$admit/TT.live.qwen4.log" <<EOF
{"task":"TT","dispatch_pid":$$,"dispatch_start":$(starttime $$),"started_epoch":$(date +%s)}
EOF
launch_rc=0
out=$(PATH="$D:$PATH" HETERO_CLONE="$D/clone" bash "$P/launch.sh" local TT second "$D/brief.md" develop 2>&1) || launch_rc=$?
[[ $launch_rc == 75 ]] || { echo "FAIL overlapping launch rc=$launch_rc, want 75 (lane_busy, nothing dispatched): $out"; exit 7; }
[[ $out == *"lane_busy TT"* ]] || { echo "FAIL overlapping launch not refused: $out"; exit 7; }
[[ ! -e "$admit/TT.second.qwen4.log" ]] || { echo "FAIL refused launch still published a dispatcher log"; exit 7; }
# A finished run closes with rc=; its (possibly recycled) pid must not block.
# Use a fresh ticket: the live TT log above is still present and correctly
# blocks, so the finished probe needs its own ticket to be unblocked.
cat > "$admit/TF.finished.qwen4.log" <<EOF
{"task":"TF","dispatch_pid":$$,"dispatch_start":$(starttime $$),"started_epoch":$(date +%s)}
rc=0
EOF
# Negative control (PID reuse): a dispatcher that died before appending rc=
# leaves a log without a closing line; if an unrelated process reuses the pid
# its recorded starttime mismatches, so a fresh launch must NOT return
# lane_busy. Keep the pid-only kill -0 check in launch.sh and this case goes
# red (lane_busy). The pid belongs to a live holder started before the log is
# written; the recorded starttime is bumped so it cannot match.
( sleep 30 ) &
holder_pid=$!
holder_start=$(starttime "$holder_pid")
kill -0 "$holder_pid" || { echo "FAIL pid-reuse holder died before use"; exit 7; }
cat > "$admit/TR.reused.qwen4.log" <<EOF
{"task":"TR","dispatch_pid":$holder_pid,"dispatch_start":$(( holder_start + 1 )),"started_epoch":$(date +%s)}
EOF
launch_rc=0
out=$(PATH="$D:$PATH" HETERO_CLONE="$D/clone" bash "$P/launch.sh" local TR next "$D/brief.md" develop 2>&1) || launch_rc=$?
[[ $launch_rc != 75 ]] || { echo "FAIL recycled pid blocked a fresh launch (rc 75): $out"; exit 7; }
[[ $out != *"lane_busy"* ]] || { echo "FAIL recycled pid blocked a fresh launch: $out"; exit 7; }
kill "$holder_pid" 2>/dev/null || true; wait "$holder_pid" 2>/dev/null || true
[[ -e "$admit/TR.next.qwen4.log" ]] || { echo "FAIL fresh launch never published a dispatcher log"; exit 7; }
out=$(PATH="$D:$PATH" HETERO_CLONE="$D/clone" bash "$P/launch.sh" local TF next "$D/brief.md" develop 2>&1) || true
[[ $out != *"lane_busy"* ]] || { echo "FAIL finished run blocked a fresh launch: $out"; exit 7; }
[[ -e "$admit/TF.next.qwen4.log" ]] || { echo "FAIL fresh launch never published a dispatcher log"; exit 7; }
# Negative control (lease reuse): a rerun for the same ticket/short must keep the existing
# child lease — no second fleet child start, child.json byte-identical — AND must actually
# relaunch: cid is read back from the lease on the reuse path, so the rerun never dies on an
# unbound "$cid" before reaching after-run.sh. Revert the child.json guard in launch.sh and
# the second start is recorded (red); drop the reuse-path cid read and the rerun aborts with
# "cid: unbound variable" before it launches (red).
cat >"$D/fleet" <<'FLEET'
#!/bin/bash
echo "$*" >> "$FLEET_CALLS"
if [[ $1 == task && $2 == show ]]; then
  printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-pipe","comments":[]}'
fi
# child end fails so the lease stays open (a successful end now removes child.json).
[[ $* == *"child end"* ]] && exit 1
exit 0
FLEET
export FLEET_CALLS=$D/fleet.calls
: > "$FLEET_CALLS"
# launch.sh execs "$AP/scripts/dispatch-hetero.sh"; with AP=$D that is $D/scripts/,
# which only exists from the published-identity case further below on. Seed the
# plain stub NOW so the TK launches here exec it instead of dying with 127
# (No such file) — the rerun below must relaunch cleanly, not abort on a
# missing dispatcher.
cat > "$D/scripts/dispatch-hetero.sh" <<'DISPATCH'
exit 0
DISPATCH
chmod +x "$D/scripts/dispatch-hetero.sh"
PATH="$D:$PATH" HETERO_CLONE="$D/clone" bash "$P/launch.sh" local TK again "$D/brief.md" develop >/dev/null 2>&1 || true
before=$(cat "$admit/TK.again.child.json")
sleep 0.5
rrc=0
PATH="$D:$PATH" HETERO_CLONE="$D/clone" bash "$P/launch.sh" local TK again "$D/brief.md" develop >"$D/rerun.out" 2>&1 || rrc=$?
[[ $rrc == 0 ]] || { echo "FAIL lease-reuse rerun aborted (rc=$rrc): $(tail -3 "$D/rerun.out")"; exit 7; }
grep -q 'child_lease_reused' "$D/rerun.out" || { echo "FAIL rerun did not report lease reuse"; exit 7; }
[[ $(grep -c 'child start' "$FLEET_CALLS") == 1 ]] || { echo "FAIL rerun started a second child lease: $(cat "$FLEET_CALLS")"; exit 7; }
[[ $(cat "$admit/TK.again.child.json") == "$before" ]] || { echo "FAIL rerun rewrote child.json"; exit 7; }
cat >"$D/fleet" <<'FLEET'
#!/bin/bash
if [[ $1 == task && $2 == show ]]; then
  printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-pipe","comments":[]}'
fi
exit 0
FLEET
# Negative control (start identity unavailable): the two records below cannot
# prove the pid is anyone's dispatcher — one is an unfinished dispatcher
# published by an older version, which carries no dispatch_start key at all,
# the other is a current one whose starttime could not be read and so published
# null. Neither may clear the guard: an unknown start identity is not a
# mismatch, so a live pid stays busy. Drop the pid-only fallback in launch.sh's
# live check (require a numeric start before trusting the pid) and both go red,
# admitting a second dispatch for a ticket whose first is still running.
cat > "$admit/TO.old.qwen4.log" <<EOF
{"task":"TO","dispatch_pid":$$,"started_epoch":$(date +%s)}
EOF
launch_rc=0
out=$(PATH="$D:$PATH" HETERO_CLONE="$D/clone" bash "$P/launch.sh" local TO next "$D/brief.md" develop 2>&1) || launch_rc=$?
[[ $launch_rc == 75 ]] || { echo "FAIL old-format admission rc=$launch_rc, want 75: $out"; exit 8; }
[[ $out == *"lane_busy TO"* ]] || { echo "FAIL old-format record without dispatch_start did not stay busy: $out"; exit 8; }
[[ ! -e "$admit/TO.next.qwen4.log" ]] || { echo "FAIL old-format admission still published a dispatcher log"; exit 8; }
cat > "$admit/TU.null.qwen4.log" <<EOF
{"task":"TU","dispatch_pid":$$,"dispatch_start":null,"started_epoch":$(date +%s)}
EOF
launch_rc=0
out=$(PATH="$D:$PATH" HETERO_CLONE="$D/clone" bash "$P/launch.sh" local TU next "$D/brief.md" develop 2>&1) || launch_rc=$?
[[ $launch_rc == 75 ]] || { echo "FAIL null-start admission rc=$launch_rc, want 75: $out"; exit 8; }
[[ $out == *"lane_busy TU"* ]] || { echo "FAIL null dispatch_start did not stay busy: $out"; exit 8; }
[[ ! -e "$admit/TU.next.qwen4.log" ]] || { echo "FAIL null-start admission still published a dispatcher log"; exit 8; }
# Negative control (published start identity): the dispatcher must publish its
# OWN pid together with THAT pid's start time. $BASHPID expanded inside a
# command substitution names the substitution child, so a pid and a start time
# taken from two such expansions describe two different processes: the record
# then matches no process, and the pid half of the admission check fails to see
# the dispatcher that is actually running. Run one real launch through a stub
# that reports its own pid, and require the published record to name exactly
# that process, with a start time that process really has. Reverting the
# subshell to read its identity through command substitutions makes the
# published start time belong to a child, and this case goes red.
pub=$STATE/runs/TP.run.qwen4.log
rm -f "$pub"
stubpid=$D/stub.pid
rm -f "$stubpid"
# launch.sh execs "$AP/scripts/dispatch-hetero.sh"; with AP=$D that is
# $D/scripts/, not $D/.
cat > "$D/scripts/dispatch-hetero.sh" <<'DISPATCH'
#!/usr/bin/env bash
# Report the process the dispatcher really execed into, then hold admission.
echo "$BASHPID" > "$STUB_PID_FILE"
sleep 20
DISPATCH
chmod +x "$D/scripts/dispatch-hetero.sh"
STUB_PID_FILE="$stubpid" PATH="$D:$PATH" HETERO_CLONE="$D/clone" \
  bash "$P/launch.sh" local TP run "$D/brief.md" develop >/dev/null 2>&1 &
launch_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do [[ -s $stubpid ]] && break; sleep 0.3; done
real_pid=$(cat "$stubpid" 2>/dev/null || true)
[[ -n $real_pid ]] || { echo "FAIL dispatch stub never reported its pid"; cat "$pub" 2>/dev/null; kill "$launch_pid" 2>/dev/null || true; wait "$launch_pid" 2>/dev/null || true; exit 8; }
pub_pid=$(node -e 'const fs=require("fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(r.dispatch_pid)' "$pub" 2>/dev/null || true)
pub_start=$(node -e 'const fs=require("fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(r.dispatch_start)' "$pub" 2>/dev/null || true)
[[ $pub_pid == "$real_pid" ]] || {
  echo "FAIL published dispatch_pid $pub_pid is not the running dispatcher $real_pid"
  kill "$launch_pid" 2>/dev/null || true; wait "$launch_pid" 2>/dev/null || true; exit 8; }
[[ $pub_start == "$(starttime "$real_pid")" ]] || {
  echo "FAIL published dispatch_start $pub_start is not the dispatcher's own start identity"
  kill "$launch_pid" 2>/dev/null || true; wait "$launch_pid" 2>/dev/null || true; exit 8; }
# The published pair must also admit-check as live: this is what makes the
# record usable, and it is the property a substitution-child identity loses.
kill -0 "$real_pid" 2>/dev/null || {
  echo "FAIL dispatcher pid died before the admission check"; kill "$launch_pid" 2>/dev/null || true; wait "$launch_pid" 2>/dev/null || true; exit 8; }
launch_rc=0
out=$(PATH="$D:$PATH" HETERO_CLONE="$D/clone" bash "$P/launch.sh" local TP again "$D/brief.md" develop 2>&1) || launch_rc=$?
[[ $launch_rc == 75 ]] || {
  echo "FAIL published dispatcher admission rc=$launch_rc, want 75: $out"
  kill "$launch_pid" 2>/dev/null || true; wait "$launch_pid" 2>/dev/null || true; exit 8; }
[[ $out == *"lane_busy TP"* ]] || {
  echo "FAIL a published dispatcher does not hold its own ticket: $out"
  kill "$launch_pid" 2>/dev/null || true; wait "$launch_pid" 2>/dev/null || true; exit 8; }
kill "$launch_pid" 2>/dev/null || true; wait "$launch_pid" 2>/dev/null || true
# Restore the plain stub the later admission cases expect.
cat > "$D/scripts/dispatch-hetero.sh" <<'DISPATCH'
exit 0
DISPATCH
chmod +x "$D/scripts/dispatch-hetero.sh"
# Negative control (--no-campaign): lane-pipe only runs hub ordinary tickets,
# so every dispatch must pass --no-campaign. On a Mission enforce host the
# flagless call dies precondition_failed (rc=2) and no backlog ticket ever
# dispatches. The recording stub dumps argv; drop --no-campaign from the
# launch.sh exec and this case goes red.
argsfile=$D/dispatch.args
cat > "$D/scripts/dispatch-hetero.sh" <<'DISPATCH'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$DISPATCH_ARGS_FILE"
exit 0
DISPATCH
chmod +x "$D/scripts/dispatch-hetero.sh"
out=$(DISPATCH_ARGS_FILE="$argsfile" PATH="$D:$PATH" HETERO_CLONE="$D/clone" bash "$P/launch.sh" local TC camp "$D/brief.md" develop 2>&1) || true
[[ $out != *"lane_busy"* ]] || { echo "FAIL campaign launch refused admission: $out"; exit 8; }
# The dispatcher subshell may still be writing $argsfile when launch.sh
# returns, so the exact-line grep needs a bounded retry (0.1s, max 5s); a
# launch without --no-campaign stays red because the flag never appears.
args_matched=1
for _ in $(seq 1 50); do
  grep -Fxq -- '--no-campaign' "$argsfile" 2>/dev/null && { args_matched=0; break; }
  sleep 0.1
done
(( args_matched == 0 )) || {
  echo "FAIL launch did not pass --no-campaign to dispatch-hetero: $(tr '\n' ' ' < "$argsfile" 2>/dev/null)"
  exit 8
}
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
# Negative control (fix cap): FIX-THEN-SHIP must not exit 0. The repair cap
# lives in ticket-run --from-branch, not in a pipe4 name-pattern counter.
# Restore a local name-pattern cap in pipe4.sh and this case would record a
# second counting receipt instead of ticket-run's escalated terminal.
cat >"$D/scripts/dispatch-review.sh" <<'REVIEW'
#!/usr/bin/env bash
head=""
prev=""
for a in "$@"; do
  [[ $prev == --head-sha ]] && head=$a
  prev=$a
done
echo "{\"status\":\"reviewed\",\"head_sha\":\"${head}\",\"verdict\":\"FIX-THEN-SHIP\",\"findings\":\"repair the candidate\"}"
REVIEW
chmod +x "$D/scripts/dispatch-review.sh"
echo "$wt" > "$STATE/runs/gf-x-fx-x.wt"
rc=0
CANDIDATE_SANDBOX=0 bash "$P/pipe4.sh" gf-x-fx-x "$wt" "$PIPE_TASK" 2>/dev/null || rc=$?
if (( rc == 0 )); then
  echo "FAIL fix-cap FIX-THEN-SHIP exited 0"
  exit 6
fi
# The receipt records the real terminal ticket-run ended in (escalated once the
# repair cap is spent) — never a collapsed repair verdict.
grep -Fx 'gf-x-fx-x review=escalated' "$STATE/pipe.result" || { echo "FAIL cap review receipt missing"; exit 6; }
if grep -E 'fix_round|OWNER_MODE|fix-cap reached' "$P/pipe4.sh"; then
  echo "FAIL pipe4.sh still carries a local repair counter"
  exit 6
fi
# Negative control (brief path is a directory): pipe4 writes the ticket-run
# brief under STATE/briefs. A directory at that path must stop the pipeline
# instead of falling through to a repair dispatch.
briefdir="$STATE/briefs/fx-er.md"
if [[ -e $briefdir ]]; then echo "FAIL fx-er brief path already exists"; exit 6; fi
mkdir -p "$briefdir"
rc=0
env -u GIT_ALLOW_PROTOCOL -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 GIT_ALLOW_PROTOCOL=file CANDIDATE_SANDBOX=0 bash "$P/pipe4.sh" fx-er "$wt" "$PIPE_TASK" 2>/dev/null || rc=$?
rm -rf "$briefdir"
if (( rc == 0 )); then
  echo "FAIL brief-dir: directory at the brief path did not stop the pipeline"
  exit 6
fi
if git -C "$D/clone" show-ref --verify --quiet refs/heads/rs/fx-fx-er 2>/dev/null; then
  echo "FAIL brief-dir: failed brief write still reached a repair fetch"
  exit 6
fi
# Restore the SHIP-AS-IS stub the final case expects.
cat >"$D/scripts/dispatch-review.sh" <<'REVIEW'
#!/usr/bin/env bash
head=""
prev=""
for a in "$@"; do
  [[ $prev == --head-sha ]] && head=$a
  prev=$a
done
echo "{\"status\":\"reviewed\",\"head_sha\":\"${head}\",\"verdict\":\"SHIP-AS-IS\"}"
REVIEW
chmod +x "$D/scripts/dispatch-review.sh"
# With the documented opt-out the synchronous pipeline completes: a SHIP-AS-IS
# review is the whole clearance now (the hotpath QC/AB stage is deferred).
# Require a NEWLY APPENDED review receipt for this invocation: the earlier
# mixed-receipt case (and this name's own earlier runs) already left identical
# `test review=SHIP-AS-IS` lines, so a line-presence grep would pass on stale
# receipts. Drop `record "review=$verdict"` from pipe4.sh and this goes red.
before_reviews=$(grep -c '^test review=' "$STATE/pipe.result" 2>/dev/null || true)
CANDIDATE_SANDBOX=0 bash "$P/pipe4.sh" test "$wt" "$PIPE_TASK"
after_reviews=$(grep -c '^test review=' "$STATE/pipe.result" 2>/dev/null || true)
if (( after_reviews <= before_reviews )); then
  echo "FAIL restored SHIP-AS-IS run appended no new review receipt (before=$before_reviews after=$after_reviews)"
  exit 6
fi
if ! tail -n +$((before_reviews + 1)) "$STATE/pipe.result" | grep -Fxq 'test review=SHIP-AS-IS'; then
  echo "FAIL restored SHIP-AS-IS run did not append a SHIP-AS-IS receipt"
  exit 6
fi
# Negative control (buf install scope): only each install's exit status and
# the ROOT buf executable decide NPM-RED. Four cases, in execution order:
# (1) the scope discriminator: the fake npm provides buf only on the root
# install, so the hub subproject never gets one and the pipeline still
# completes; (2) a successful install with no root buf anywhere is still
# NPM-RED; (3) a successful root install followed by a failing hub install
# propagates the hub's status; (4) a failing install propagates its real exit
# status. Restore the per-subproject `[[ ! -x buf ]]` check in pipe4.sh and
# case (1) goes red — the hub iteration records NPM-RED rc=0 and the pipeline
# never reaches the gate. Each NPM-RED case also asserts the pipeline stopped
# before the gate (no regate log, no review receipt).
bufwt=$WORKTREE_ROOT/rewt-buf
git -C "$wt" branch -q buf-scope-base
git worktree add -q --detach "$bufwt" buf-scope-base
echo '{}' > "$bufwt/package-lock.json"
mkdir -p "$bufwt/hub"
echo '{}' > "$bufwt/hub/package-lock.json"
cat > "$D/fakebin/npm" <<'FAKE'
#!/usr/bin/env bash
prev=""
prefix=""
for a in "$@"; do
  [[ $prev == --prefix ]] && prefix="$a"
  prev="$a"
done
# Case (1), the scope discriminator: only the root install provides buf; hub
# and plugins installs succeed without it. pipe4 passes the prefix as <wt>/.
# for the root subproject, so compare the canonicalized paths.
if [[ $(realpath -m -- "${prefix:-/nonexistent}") == "$BUFTARGET" ]]; then
  mkdir -p "$prefix/node_modules/.bin"
  printf '#!/bin/sh\nexit 0\n' > "$prefix/node_modules/.bin/buf"
  chmod +x "$prefix/node_modules/.bin/buf"
fi
exit 0
FAKE
chmod +x "$D/fakebin/npm"
rc=0
PATH="$D/fakebin:$PATH" CANDIDATE_SANDBOX=0 BUFTARGET="$bufwt" \
  bash "$P/pipe4.sh" buf-scope "$bufwt" "$PIPE_TASK" >"$D/bufscope.out" 2>&1 || rc=$?
if (( rc != 0 )) || ! grep -Fx 'buf-scope review=SHIP-AS-IS' "$STATE/pipe.result"; then
  echo "FAIL buf-scope hub-without-buf pipeline did not complete (rc=$rc)"
  tail -5 "$D/bufscope.out"
  exit 9
fi
# Case (2): a successful install that never provides the root buf must still
# be NPM-RED (rc=0), before any regate: the final root-buf check is the gate.
# Delete the root buf check in pipe4.sh and this case goes green — the
# pipeline reaches the gate and records a buf-scope review receipt. The
# regate log from case (1) is stale state for this name; remove it so the
# gate-arrival check is a clean signal.
git worktree remove --force "$bufwt"
rm -f "$STATE/runs/regate-buf-scope.log"
git worktree add -q --detach "$bufwt" buf-scope-base
echo '{}' > "$bufwt/package-lock.json"
mkdir -p "$bufwt/hub"
echo '{}' > "$bufwt/hub/package-lock.json"
before_reviews=$(grep -c '^buf-scope review=' "$STATE/pipe.result" 2>/dev/null || true)
cat > "$D/fakebin/npm" <<'FAKE'
#!/usr/bin/env bash
# Every install succeeds; no buf is provided anywhere.
exit 0
FAKE
chmod +x "$D/fakebin/npm"
rc=0
PATH="$D/fakebin:$PATH" CANDIDATE_SANDBOX=0 \
  bash "$P/pipe4.sh" buf-scope "$bufwt" "$PIPE_TASK" >"$D/bufscope0.out" 2>&1 || rc=$?
if (( rc == 0 )) || ! grep -Fx 'buf-scope NPM-RED rc=0' "$STATE/pipe.result"; then
  echo "FAIL buf-scope missing-root-buf not NPM-RED (rc=$rc)"
  tail -5 "$D/bufscope0.out"
  exit 9
fi
after_reviews=$(grep -c '^buf-scope review=' "$STATE/pipe.result" 2>/dev/null || true)
if [[ -e "$STATE/runs/regate-buf-scope.log" ]] || (( after_reviews > before_reviews )); then
  echo "FAIL buf-scope missing-root-buf reached the gate"
  exit 9
fi
# Case (3): a successful root install followed by a failing hub install must
# propagate the hub's real exit status (rc=3), again before any regate. The
# root buf present must NOT mask the hub failure.
git worktree remove --force "$bufwt"
rm -f "$STATE/runs/regate-buf-scope.log"
git worktree add -q --detach "$bufwt" buf-scope-base
echo '{}' > "$bufwt/package-lock.json"
mkdir -p "$bufwt/hub"
echo '{}' > "$bufwt/hub/package-lock.json"
before_reviews=$(grep -c '^buf-scope review=' "$STATE/pipe.result" 2>/dev/null || true)
before_lines=$(wc -l < "$STATE/pipe.result")
cat > "$D/fakebin/npm" <<'FAKE'
#!/usr/bin/env bash
prev=""
prefix=""
for a in "$@"; do
  [[ $prev == --prefix ]] && prefix="$a"
  prev="$a"
done
# The root install succeeds and provides buf; the hub install fails.
if [[ $(realpath -m -- "${prefix:-/nonexistent}") == "$BUFTARGET" ]]; then
  mkdir -p "$prefix/node_modules/.bin"
  printf '#!/bin/sh\nexit 0\n' > "$prefix/node_modules/.bin/buf"
  chmod +x "$prefix/node_modules/.bin/buf"
  exit 0
fi
exit 3
FAKE
chmod +x "$D/fakebin/npm"
rc=0
PATH="$D/fakebin:$PATH" CANDIDATE_SANDBOX=0 BUFTARGET="$bufwt" \
  bash "$P/pipe4.sh" buf-scope "$bufwt" "$PIPE_TASK" >"$D/bufscope1.out" 2>&1 || rc=$?
# Require a NEWLY APPENDED `buf-scope NPM-RED rc=3`: case (2) left an identical
# rc=0 receipt, and case (4) leaves an identical rc=3 one, so a line-presence
# grep passes on stale receipts. A dropped root-failure receipt (case 4) would
# leave case (3)'s assertion green here.
after_lines=$(wc -l < "$STATE/pipe.result")
if ! tail -n +$((before_lines + 1)) "$STATE/pipe.result" | grep -Fxq 'buf-scope NPM-RED rc=3'; then
  echo "FAIL buf-scope hub failure receipt was not newly appended (rc=$rc, lines $before_lines->$after_lines)"
  tail -5 "$D/bufscope1.out"
  exit 9
fi
if (( rc == 0 )); then
  echo "FAIL buf-scope hub failure did not exit non-zero (rc=$rc)"
  tail -5 "$D/bufscope1.out"
  exit 9
fi
after_reviews=$(grep -c '^buf-scope review=' "$STATE/pipe.result" 2>/dev/null || true)
if [[ -e "$STATE/runs/regate-buf-scope.log" ]] || (( after_reviews > before_reviews )); then
  echo "FAIL buf-scope hub failure reached the gate"
  exit 9
fi
# Case (4): a failing install must fail with its real exit status, rc=3. A
# fresh worktree: the previous cases left a root buf, and with one present the
# install block never runs.
git worktree remove --force "$bufwt"
git worktree add -q --detach "$bufwt" buf-scope-base
echo '{}' > "$bufwt/package-lock.json"
mkdir -p "$bufwt/hub"
echo '{}' > "$bufwt/hub/package-lock.json"
before_lines=$(wc -l < "$STATE/pipe.result")
cat > "$D/fakebin/npm" <<'FAKE'
#!/usr/bin/env bash
exit 3
FAKE
chmod +x "$D/fakebin/npm"
rc=0
PATH="$D/fakebin:$PATH" CANDIDATE_SANDBOX=0 \
  bash "$P/pipe4.sh" buf-scope "$bufwt" "$PIPE_TASK" >"$D/bufscope2.out" 2>&1 || rc=$?
# Same freshness rule: the case-(3) hub failure left an identical rc=3 line, so
# this must be a NEW append — otherwise dropping the root-failure record in
# pipe4.sh leaves the regression green on the stale receipt. The pipeline must
# also never reach regate or review.
after_lines=$(wc -l < "$STATE/pipe.result")
if ! tail -n +$((before_lines + 1)) "$STATE/pipe.result" | grep -Fxq 'buf-scope NPM-RED rc=3'; then
  echo "FAIL buf-scope install-failure receipt was not newly appended (rc=$rc, lines $before_lines->$after_lines)"
  tail -5 "$D/bufscope2.out"
  exit 9
fi
if (( rc == 0 )) || [[ -e "$STATE/runs/regate-buf-scope.log" ]]; then
  echo "FAIL buf-scope install failure reached the gate (rc=$rc)"
  tail -5 "$D/bufscope2.out"
  exit 9
fi
git worktree remove --force "$bufwt"
# Negative control (unpinned from-branch tip): a detached candidate at commit B
# while refs/heads/impl/<n> already points at commit A must not hand ticket-run
# the stale ref. Pin/refresh the from-branch at the worktree HEAD, or refuse
# when the resolved tip still differs. Drop that pin in pipe4.sh and ticket-run
# reviews A while $STATE/runs/<n>.log still names B.
git -C "$REPO" checkout -q develop
stale_sha=$(git -C "$REPO" rev-parse develop)
pinwt=$WORKTREE_ROOT/rewt-pin
git -C "$REPO" branch -f pin-cand develop
git -C "$REPO" worktree add -q "$pinwt" pin-cand
echo pin-candidate > "$pinwt/pin-feature"
git -C "$pinwt" add pin-feature
git -C "$pinwt" commit -qm "pin candidate" -m "Fleet-Task: fixture"
cand_sha=$(git -C "$pinwt" rev-parse HEAD)
git -C "$pinwt" checkout -q --detach HEAD
git -C "$REPO" branch -f impl/pin-stale "$stale_sha"
[[ $cand_sha != "$stale_sha" ]] || { echo "FAIL pin-stale fixture SHAs collided"; exit 10; }
review_heads=$D/review-heads
: > "$review_heads"
cat >"$D/scripts/dispatch-review.sh" <<'REVIEW'
#!/usr/bin/env bash
head=""
prev=""
for a in "$@"; do
  [[ $prev == --head-sha ]] && head=$a
  prev=$a
done
printf '%s\n' "$head" >> "$REVIEW_HEADS"
echo "{\"status\":\"reviewed\",\"head_sha\":\"${head}\",\"verdict\":\"SHIP-AS-IS\"}"
REVIEW
chmod +x "$D/scripts/dispatch-review.sh"
rc=0
REVIEW_HEADS="$review_heads" CANDIDATE_SANDBOX=0 bash "$P/pipe4.sh" pin-stale "$pinwt" "$PIPE_TASK" >"$D/pin-stale.out" 2>&1 || rc=$?
resolved=$(git -C "$REPO" rev-parse --verify --quiet refs/heads/impl/pin-stale || true)
if grep -Fxq "$stale_sha" "$review_heads"; then
  echo "FAIL pin-stale: ticket-run reviewed the stale same-name branch tip $stale_sha (candidate HEAD $cand_sha, rc=$rc)"
  tail -8 "$D/pin-stale.out"
  exit 10
fi
if (( rc == 0 )); then
  [[ $resolved == "$cand_sha" ]] || {
    echo "FAIL pin-stale: pipeline succeeded but impl/pin-stale is $resolved, not candidate HEAD $cand_sha"
    exit 10
  }
  grep -Fxq "$cand_sha" "$review_heads" || {
    echo "FAIL pin-stale: success path did not review candidate HEAD $cand_sha (heads=$(tr '\n' ' ' < "$review_heads"))"
    exit 10
  }
else
  # Refuse is acceptable when the stale ref cannot be moved onto HEAD.
  [[ $resolved != "$stale_sha" || $rc != 0 ]] || {
    echo "FAIL pin-stale: stale tip survived and the pipeline did not refuse"
    exit 10
  }
fi
# Mutant: restore the unpinned branch pick (use an existing same-name ref as-is).
mutpin=$D/mut-pin
mkdir -p "$mutpin"
cp "$P/common.sh" "$mutpin/common.sh"
python3 - "$P/pipe4.sh" "$mutpin/pipe4.sh" <<'PY'
from pathlib import Path
import sys
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
t = src.read_text()
# Restore the unpinned picker: keep a same-name ref even when it is not HEAD.
old = '''branch=$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
if [[ -z $branch || $branch == HEAD ]]; then
  if git -C "$REPO" rev-parse --verify --quiet "refs/heads/impl/$n" >/dev/null; then
    branch="impl/$n"
  elif git -C "$REPO" rev-parse --verify --quiet "refs/heads/$n" >/dev/null; then
    branch="$n"
  else
    branch="pipe4/$n"
    git -C "$REPO" branch -f "$branch" "$(git -C "$wt" rev-parse HEAD)"
  fi
fi
repo_root="$REPO"
if ! git -C "$repo_root" rev-parse --verify --quiet "$branch" >/dev/null; then
  repo_root=$(git -C "$wt" rev-parse --show-toplevel)
fi
'''
start = t.find('branch=$(git -C "$wt" rev-parse --abbrev-ref HEAD')
end = t.find('brief="$STATE/briefs/$n.md"')
if start == -1 or end == -1 or start >= end:
    raise SystemExit('pin-stale mutant anchor missed')
t = t[:start] + old + t[end:]
dst.write_text(t)
PY
chmod +x "$mutpin/pipe4.sh"
git -C "$REPO" branch -f impl/pin-stale "$stale_sha"
: > "$review_heads"
LANE_TICKET_RUN="$(cd "$P/.." && pwd)/ticket-run.sh" \
  REVIEW_HEADS="$review_heads" CANDIDATE_SANDBOX=0 bash "$mutpin/pipe4.sh" pin-stale "$pinwt" "$PIPE_TASK" >"$D/pin-stale-mut.out" 2>&1 || true
if ! grep -Fxq "$stale_sha" "$review_heads"; then
  echo "FAIL pin-stale NEGATIVE CONTROL: unpinned mutant did not review stale tip $stale_sha (heads=$(tr '\n' ' ' < "$review_heads"))"
  tail -8 "$D/pin-stale-mut.out"
  exit 10
fi
git -C "$REPO" worktree remove --force "$pinwt"
# Negative control (reviewer override): pipe4 must not pass --review-runner or
# --review-model. ticket-run owns the review pool and the same-family skip.
# Restore those two flags in pipe4.sh and this argv check goes red.
cat >"$D/scripts/dispatch-review.sh" <<'REVIEW'
#!/usr/bin/env bash
head=""
prev=""
for a in "$@"; do
  [[ $prev == --head-sha ]] && head=$a
  prev=$a
done
echo "{\"status\":\"reviewed\",\"head_sha\":\"${head}\",\"verdict\":\"SHIP-AS-IS\"}"
REVIEW
chmod +x "$D/scripts/dispatch-review.sh"
revwt=$WORKTREE_ROOT/rewt-rev
git -C "$REPO" checkout -q develop
git -C "$REPO" branch -f rev-cand develop
git -C "$REPO" worktree add -q "$revwt" rev-cand
echo rev-candidate > "$revwt/rev-feature"
git -C "$revwt" add rev-feature
git -C "$revwt" commit -qm "rev candidate" -m "Fleet-Task: fixture"
tr_args=$D/ticket-run.args
: > "$tr_args"
cat >"$D/ticket-run-record.sh" <<RECORD
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$tr_args"
exec bash "$(cd "$P/.." && pwd)/ticket-run.sh" "\$@"
RECORD
chmod +x "$D/ticket-run-record.sh"
rc=0
LANE_TICKET_RUN="$D/ticket-run-record.sh" CANDIDATE_SANDBOX=0 \
  bash "$P/pipe4.sh" rev-seat "$revwt" "$PIPE_TASK" >"$D/rev-seat.out" 2>&1 || rc=$?
if grep -Eq -- '--review-runner|--review-model' "$tr_args"; then
  echo "FAIL rev-seat: pipe4 passed review seat flags: $(tr '\n' ' ' < "$tr_args")"
  tail -8 "$D/rev-seat.out"
  exit 11
fi
grep -Fxq -- '--from-branch' "$tr_args" || {
  echo "FAIL rev-seat: ticket-run was not invoked with --from-branch (rc=$rc args=$(tr '\n' ' ' < "$tr_args"))"
  exit 11
}
# Mutant: put the REVIEWERS[0] override back.
mutrev=$D/mut-rev
mkdir -p "$mutrev"
cp "$P/common.sh" "$mutrev/common.sh"
python3 - "$P/pipe4.sh" "$mutrev/pipe4.sh" <<'PY'
from pathlib import Path
import sys
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
t = src.read_text()
needle = 'bash "$ticket_run" --brief "$brief" --fleet-task "$task" --branch "$branch" \\\n  --from-branch "$branch" --repo-root "$repo_root" --base "$BASE" --out "$out" \\\n  "${nopush[@]}" || rc=$?'
insert = '''review_args=()
if [[ -n ${REVIEWERS:-} ]]; then
  IFS=, read -ra _panel <<< "$REVIEWERS"
  _seat=${_panel[0]}
  review_args=(--review-runner "${_seat%%:*}" --review-model "${_seat#*:}")
fi
bash "$ticket_run" --brief "$brief" --fleet-task "$task" --branch "$branch" \\
  --from-branch "$branch" --repo-root "$repo_root" --base "$BASE" --out "$out" \\
  "${review_args[@]}" "${nopush[@]}" || rc=$?'''
if needle not in t:
    # Live file may still pass review_args; treat that as the unfixed baseline.
    if '--review-runner' in t:
        dst.write_text(t)
        raise SystemExit(0)
    raise SystemExit('rev-seat mutant anchor missed')
dst.write_text(t.replace(needle, insert, 1))
PY
chmod +x "$mutrev/pipe4.sh"
: > "$tr_args"
LANE_TICKET_RUN="$D/ticket-run-record.sh" CANDIDATE_SANDBOX=0 \
  bash "$mutrev/pipe4.sh" rev-seat "$revwt" "$PIPE_TASK" >"$D/rev-seat-mut.out" 2>&1 || true
if ! grep -Eq -- '--review-runner|--review-model' "$tr_args"; then
  echo "FAIL rev-seat NEGATIVE CONTROL: mutant did not pass review flags: $(tr '\n' ' ' < "$tr_args")"
  tail -8 "$D/rev-seat-mut.out"
  exit 11
fi
git -C "$REPO" worktree remove --force "$revwt"
# Negative control (junk_in_diff): a candidate that adds target/ must be
# rejected before review. Restore is the pre-wrapper gate from 829d9141.
# Drop that gate in pipe4.sh and the junk tree proceeds to ticket-run.
junkwt=$WORKTREE_ROOT/rewt-junk
git -C "$REPO" checkout -q develop
git -C "$REPO" branch -f junk-cand develop
git -C "$REPO" worktree add -q "$junkwt" junk-cand
mkdir -p "$junkwt/target"
echo junk > "$junkwt/target/out.bin"
git -C "$junkwt" add target/out.bin
git -C "$junkwt" commit -qm "junk candidate" -m "Fleet-Task: fixture"
before_reviews=$(grep -c '^junk-path review=' "$STATE/pipe.result" 2>/dev/null || true)
rc=0
CANDIDATE_SANDBOX=0 bash "$P/pipe4.sh" junk-path "$junkwt" "$PIPE_TASK" >"$D/junk-path.out" 2>&1 || rc=$?
if (( rc != 15 )) || ! grep -q 'junk-path junk_in_diff' "$STATE/pipe.result"; then
  echo "FAIL junk-path: target/ was not rejected as junk_in_diff (rc=$rc)"
  tail -8 "$D/junk-path.out"
  grep 'junk-path' "$STATE/pipe.result" || true
  exit 12
fi
after_reviews=$(grep -c '^junk-path review=' "$STATE/pipe.result" 2>/dev/null || true)
if (( after_reviews > before_reviews )); then
  echo "FAIL junk-path: junk candidate reached review"
  exit 12
fi
# Mutant: delete the junk gate so the same tree is handed to ticket-run.
mutjunk=$D/mut-junk
mkdir -p "$mutjunk"
cp "$P/common.sh" "$mutjunk/common.sh"
python3 - "$P/pipe4.sh" "$mutjunk/pipe4.sh" <<'PY'
from pathlib import Path
import sys
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
t = src.read_text()
start = t.find('node - "$wt" "$STATE/pipe.result"')
end = t.find("\nSANITY\n")
if start == -1 or end == -1 or start >= end:
    raise SystemExit('junk mutant anchor missed')
# Drop the gate; keep a done-log write so the wrapper can continue.
replacement = (
    'printf \'%s\\n\' "{\\"status\\":\\"done\\",\\"worktree\\":\\"$wt\\",\\"commit\\":\\"$sha\\"}" '
    '> "$STATE/runs/$n.log"\n'
)
t = t[:start] + replacement + t[end + len("\nSANITY\n"):]
if "function junkPaths" in t:
    raise SystemExit('junk mutant still contains junk_in_diff')
dst.write_text(t)
PY
chmod +x "$mutjunk/pipe4.sh"
before_reviews=$(grep -c '^junk-path review=' "$STATE/pipe.result" 2>/dev/null || true)
LANE_TICKET_RUN="$(cd "$P/.." && pwd)/ticket-run.sh" CANDIDATE_SANDBOX=0 \
  bash "$mutjunk/pipe4.sh" junk-path "$junkwt" "$PIPE_TASK" >"$D/junk-path-mut.out" 2>&1 || true
after_reviews=$(grep -c '^junk-path review=' "$STATE/pipe.result" 2>/dev/null || true)
if (( after_reviews <= before_reviews )); then
  echo "FAIL junk-path NEGATIVE CONTROL: mutant did not reach review (gate still present?)"
  tail -8 "$D/junk-path-mut.out"
  exit 12
fi
git -C "$REPO" worktree remove --force "$junkwt"
# Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2 (verdict recording): the recorded review
# is the terminal ticket-run actually ended in — escalated and needs_fix record
# themselves (never a collapsed repair verdict), and any other terminal
# (review_head_moved, ...) records itself too. Stub ticket-run via LANE_TICKET_RUN.
termstub="$D/term-run.sh"
cat > "$termstub" <<'VTERM'
#!/usr/bin/env bash
out=""
prev=""
for a in "$@"; do
  [[ $prev == --out ]] && out=$a
  prev=$a
done
printf '{"terminal":"%s"}' "${TERM_SEAM:-merged}" > "$out"
exit "${TERM_RC:-0}"
VTERM
chmod +x "$termstub"
for spec in 'escalated 3 verd-esc' 'needs_fix 1 verd-nfix' 'review_head_moved 1 verd-rhm'; do
  set -- $spec
  rc=0
  TERM_SEAM="$1" TERM_RC="$2" LANE_TICKET_RUN="$termstub" \
    bash "$P/pipe4.sh" "$3" "$wt" "$PIPE_TASK" >/dev/null 2>&1 || rc=$?
  grep -Fx "$3 review=$1" "$STATE/pipe.result" || {
    echo "FAIL verdict: $3 (terminal $1) did not record review=$1 (rc=$rc)"
    tail -5 "$STATE/pipe.result"
    exit 13
  }
done
if grep -Fq 'review=FIX-THEN-SHIP' "$STATE/pipe.result"; then
  echo "FAIL verdict: a FIX-THEN-SHIP receipt was recorded"
  exit 13
fi
if grep -q 'FIX-THEN-SHIP' "$P/pipe4.sh"; then
  echo "FAIL pipe4.sh still contains FIX-THEN-SHIP"
  exit 13
fi
# Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2 (two-clone review root): with REPO and
# HETERO_CLONE as separate clones the candidate commit does not exist in REPO;
# pipe4 must run ticket-run from the worktree's own toplevel, passing it as
# --repo-root, not from REPO. A distinct clone is the HETERO_CLONE of a second
# lane-pipe config; ticket-run is stubbed via LANE_TICKET_RUN recording PWD and
# --repo-root.
two="$D/clone2"
rm -rf "$two"
env -u GIT_ALLOW_PROTOCOL GIT_ALLOW_PROTOCOL=file git clone -q "$REPO" "$two" 2>/dev/null
git -C "$two" checkout -q -b impl/two develop
echo two-clone-candidate > "$two/two-feature"
git -C "$two" add two-feature
git -C "$two" commit -qm "two clone candidate" -m "Fleet-Task: fixture"
two_wt="$WORKTREE_ROOT/rewt-two"
git -C "$two" checkout -q develop
git -C "$two" worktree add -q "$two_wt" impl/two
cat > "$D/config-two" <<CFG2
AP="$D"
REPO="$D/repo"
STATE="$D/state"
WORKTREE_ROOT="$D/work"
HETERO_CLONE="$two"
REVIEWERS=agy:model
SEAT=fixture/test
SESSION=fixture
ENDPOINT=fixture
CFG2
tr_rec="$D/ticket-run-rec.sh"
tr_rec_out="$D/tr-rec.out"
: > "$tr_rec_out"
cat > "$tr_rec" <<'TRREC'
#!/usr/bin/env bash
{
  printf 'PWD=%s\n' "$PWD"
  prev=""
  for a in "$@"; do
    [[ $prev == --repo-root ]] && printf 'REPO_ROOT=%s\n' "$a"
    prev=$a
  done
} > "${TR_REC_OUT:?}"
exit 0
TRREC
chmod +x "$tr_rec"
rc=0
LANE_PIPE_CONFIG="$D/config-two" LANE_TICKET_RUN="$tr_rec" TR_REC_OUT="$tr_rec_out" \
  bash "$P/pipe4.sh" two-clone "$two_wt" "$PIPE_TASK" >/dev/null 2>&1 || rc=$?
two_top=$(git -C "$two_wt" rev-parse --show-toplevel)
rec_pwd=$(sed -n 's/^PWD=//p' "$tr_rec_out")
rec_root=$(sed -n 's/^REPO_ROOT=//p' "$tr_rec_out")
[[ $two_top != "$REPO" ]] || { echo "FAIL two-clone fixture: worktree toplevel equals REPO"; exit 14; }
[[ $rec_pwd == "$two_top" ]] || { echo "FAIL two-clone: ticket-run PWD $rec_pwd, want worktree toplevel $two_top (rc=$rc)"; exit 14; }
[[ $rec_root == "$two_top" ]] || { echo "FAIL two-clone: --repo-root $rec_root, want worktree toplevel $two_top (rc=$rc)"; exit 14; }
git -C "$two" worktree remove --force "$two_wt"
# Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2 (engine swap on signal death): HOOK-mode
# after-run with a retryable_no_commit closeout swaps the SAME pipeline once to
# codex when the dispatch died on a signal (137 or 128-160) with no committed
# tip. A tried swap, a non-signal rc, a missing rc, or a dead codex engine keep
# the skipped receipt. next_engine lives in common.sh (already sourced above).
[[ $(next_engine local) == codex ]] || { echo "FAIL next_engine: local must map to codex"; exit 15; }
[[ $(next_engine codex) == none ]] || { echo "FAIL next_engine: codex must map to none"; exit 15; }
[[ $(next_engine) == codex ]] || { echo "FAIL next_engine: default (local) must map to codex"; exit 15; }
swap_ar="$D/ar"
mkdir -p "$swap_ar"
cp "$P/after-run.sh" "$swap_ar/after-run.sh"
cp "$P/common.sh" "$swap_ar/common.sh"
swap_calls="$D/launch-calls"
: > "$swap_calls"
cat > "$swap_ar/launch.sh" <<'ARLAUNCH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${LAUNCH_CALLS:?}"
printf 'swap_tried=%s\n' "${LANE_ENGINE_SWAP_TRIED:-unset}" >> "${LAUNCH_CALLS:?}"
exit 0
ARLAUNCH
chmod +x "$swap_ar/launch.sh"
swap_impl="$D/impl-dead.json"
printf '{}\n' > "$swap_impl"
swap_brief="$D/swap-brief.md"
printf 'Fleet-Task: %s\nswap brief\n' "$PIPE_TASK" > "$swap_brief"
swap_base=$(git -C "$REPO" rev-parse develop)
swap_log_before=0
[[ -f $STATE/runs/lane.log ]] && swap_log_before=$(grep -c 'engine-swap' "$STATE/runs/lane.log" || true)
# (1) signal death (137), local branch, swap not tried -> exactly one codex launch.
rc=0
LANE_IMPL_JSON="$swap_impl" LANE_BRANCH=impl/q-smoke LANE_TICKET="$PIPE_TASK" \
LANE_DISPATCH_RC=137 LANE_ATTEMPT_CLASS=retryable_no_commit \
LANE_RECEIPT="$D/swap-receipt.json" LANE_PREPARED_BRIEF="$swap_brief" \
LANE_BASE_SHA="$swap_base" LAUNCH_CALLS="$swap_calls" \
bash "$swap_ar/after-run.sh" >"$D/swap.out" 2>"$D/swap.err" || rc=$?
[[ $rc == 0 ]] || { echo "FAIL engine-swap: swap launch exited $rc: $(cat "$D/swap.err")"; exit 15; }
[[ $(grep -c '^codex ' "$swap_calls") == 1 ]] || { echo "FAIL engine-swap: no codex launch recorded: $(tr '\n' ' ' < "$swap_calls")"; exit 15; }
grep -Fq "codex $PIPE_TASK smoke-swap1 $swap_brief" "$swap_calls" || { echo "FAIL engine-swap: launch args wrong: $(tr '\n' ' ' < "$swap_calls")"; exit 15; }
grep -Fq 'swap_tried=1' "$swap_calls" || { echo "FAIL engine-swap: relaunch not flagged LANE_ENGINE_SWAP_TRIED=1"; exit 15; }
grep -Fq "engine-swap $PIPE_TASK impl/q-smoke local -> codex attempt=1" "$D/swap.err" || { echo "FAIL engine-swap: stderr line missing: $(cat "$D/swap.err")"; exit 15; }
swap_log_after=0
[[ -f $STATE/runs/lane.log ]] && swap_log_after=$(grep -c 'engine-swap' "$STATE/runs/lane.log" || true)
[[ $swap_log_after == $((swap_log_before + 1)) ]] || { echo "FAIL engine-swap: lane.log line not appended"; exit 15; }
if [[ -f $D/swap-receipt.json.adapter.json ]] && grep -Fq '"status":"skipped"' "$D/swap-receipt.json.adapter.json"; then
  echo "FAIL engine-swap: swap path still wrote a skipped receipt: $(cat "$D/swap-receipt.json.adapter.json")"
  exit 15
fi
# (2) swap already tried -> no second launch, skipped receipt.
before_calls=$(wc -l < "$swap_calls")
rc=0
LANE_IMPL_JSON="$swap_impl" LANE_BRANCH=impl/q-smoke LANE_TICKET="$PIPE_TASK" \
LANE_DISPATCH_RC=137 LANE_ATTEMPT_CLASS=retryable_no_commit LANE_ENGINE_SWAP_TRIED=1 \
LANE_RECEIPT="$D/swap-receipt2.json" LANE_PREPARED_BRIEF="$swap_brief" \
LANE_BASE_SHA="$swap_base" LAUNCH_CALLS="$swap_calls" \
bash "$swap_ar/after-run.sh" >/dev/null 2>"$D/swap2.err" || rc=$?
[[ $rc == 0 ]] || { echo "FAIL engine-swap: second closeout (flag set) exited $rc: $(cat "$D/swap2.err")"; exit 15; }
[[ $(wc -l < "$swap_calls") == "$before_calls" ]] || { echo "FAIL engine-swap: tried swap still relaunched"; exit 15; }
grep -Fq '"status":"skipped"' "$D/swap-receipt2.json.adapter.json" || { echo "FAIL engine-swap: tried closeout lost its skipped receipt"; exit 15; }
# (3) non-signal death (rc=1), flag unset -> no launch.
before_calls=$(wc -l < "$swap_calls")
rc=0
LANE_IMPL_JSON="$swap_impl" LANE_BRANCH=impl/q-smoke LANE_TICKET="$PIPE_TASK" \
LANE_DISPATCH_RC=1 LANE_ATTEMPT_CLASS=retryable_no_commit \
LANE_RECEIPT="$D/swap-receipt3.json" LANE_PREPARED_BRIEF="$swap_brief" \
LANE_BASE_SHA="$swap_base" LAUNCH_CALLS="$swap_calls" \
bash "$swap_ar/after-run.sh" >/dev/null 2>"$D/swap3.err" || rc=$?
[[ $rc == 0 ]] || { echo "FAIL engine-swap: non-signal closeout exited $rc"; exit 15; }
[[ $(wc -l < "$swap_calls") == "$before_calls" ]] || { echo "FAIL engine-swap: non-signal death relaunched"; exit 15; }
# (3b) rc=128 is not a signal exit (signals start at 129) -> no launch.
before_calls=$(wc -l < "$swap_calls")
rc=0
LANE_IMPL_JSON="$swap_impl" LANE_BRANCH=impl/q-smoke LANE_TICKET="$PIPE_TASK" \
LANE_DISPATCH_RC=128 LANE_ATTEMPT_CLASS=retryable_no_commit \
LANE_RECEIPT="$D/swap-receipt3b.json" LANE_PREPARED_BRIEF="$swap_brief" \
LANE_BASE_SHA="$swap_base" LAUNCH_CALLS="$swap_calls" \
bash "$swap_ar/after-run.sh" >/dev/null 2>"$D/swap3b.err" || rc=$?
[[ $rc == 0 ]] || { echo "FAIL engine-swap: rc=128 closeout exited $rc"; exit 15; }
[[ $(wc -l < "$swap_calls") == "$before_calls" ]] || { echo "FAIL engine-swap: rc=128 relaunched"; exit 15; }
# (4) dead codex (impl/q4l- branch), signal death -> no successor, no launch.
before_calls=$(wc -l < "$swap_calls")
rc=0
LANE_IMPL_JSON="$swap_impl" LANE_BRANCH=impl/q4l-terra LANE_TICKET="$PIPE_TASK" \
LANE_DISPATCH_RC=137 LANE_ATTEMPT_CLASS=retryable_no_commit \
LANE_RECEIPT="$D/swap-receipt4.json" LANE_PREPARED_BRIEF="$swap_brief" \
LANE_BASE_SHA="$swap_base" LAUNCH_CALLS="$swap_calls" \
bash "$swap_ar/after-run.sh" >/dev/null 2>"$D/swap4.err" || rc=$?
[[ $rc == 0 ]] || { echo "FAIL engine-swap: dead-codex closeout exited $rc"; exit 15; }
[[ $(wc -l < "$swap_calls") == "$before_calls" ]] || { echo "FAIL engine-swap: dead codex relaunched (no successor)"; exit 15; }
# (5) dispatch rc absent, local branch -> no launch (old behavior).
before_calls=$(wc -l < "$swap_calls")
rc=0
LANE_IMPL_JSON="$swap_impl" LANE_BRANCH=impl/q-smoke LANE_TICKET="$PIPE_TASK" \
LANE_ATTEMPT_CLASS=retryable_no_commit \
LANE_RECEIPT="$D/swap-receipt5.json" LANE_PREPARED_BRIEF="$swap_brief" \
LANE_BASE_SHA="$swap_base" LAUNCH_CALLS="$swap_calls" \
bash "$swap_ar/after-run.sh" >/dev/null 2>"$D/swap5.err" || rc=$?
[[ $rc == 0 ]] || { echo "FAIL engine-swap: absent-rc closeout exited $rc"; exit 15; }
[[ $(wc -l < "$swap_calls") == "$before_calls" ]] || { echo "FAIL engine-swap: absent dispatch rc relaunched"; exit 15; }
# Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2 (resume-pipe.sh): a missing or non-git
# worktree refuses without calling pipe4; a valid worktree forwards its args
# unchanged. pipe4 is stubbed next to a copy of resume-pipe.sh.
rp="$D/rp"
mkdir -p "$rp"
cp "$P/resume-pipe.sh" "$rp/resume-pipe.sh"
rp_calls="$D/rp-calls"
: > "$rp_calls"
cat > "$rp/pipe4.sh" <<'RP4'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${RP_CALLS:?}"
exit 0
RP4
chmod +x "$rp/pipe4.sh"
rc=0
bash "$rp/resume-pipe.sh" rnm /no/such/worktree "$PIPE_TASK" >/dev/null 2>"$D/rp1.err" || rc=$?
[[ $rc != 0 ]] || { echo "FAIL resume-pipe: missing worktree did not refuse"; exit 16; }
[[ ! -s $rp_calls ]] || { echo "FAIL resume-pipe: missing worktree still called pipe4"; exit 16; }
notrepo="$D/rp-notrepo"; mkdir -p "$notrepo"
rc=0
bash "$rp/resume-pipe.sh" rnm "$notrepo" "$PIPE_TASK" >/dev/null 2>"$D/rp2.err" || rc=$?
[[ $rc != 0 ]] || { echo "FAIL resume-pipe: non-git dir did not refuse"; exit 16; }
[[ ! -s $rp_calls ]] || { echo "FAIL resume-pipe: non-git dir still called pipe4"; exit 16; }
rp_repo="$D/rp-git"
git init -q "$rp_repo"
( cd "$rp_repo" && echo r > r.txt && git add r.txt && git commit -qm base -m "Fleet-Task: fixture" )
rc=0
RP_CALLS="$rp_calls" bash "$rp/resume-pipe.sh" rnm "$rp_repo" "$PIPE_TASK" >/dev/null 2>"$D/rp3.err" || rc=$?
[[ $rc == 0 ]] || { echo "FAIL resume-pipe: valid worktree exit $rc: $(cat "$D/rp3.err")"; exit 16; }
grep -Fx "rnm $rp_repo $PIPE_TASK" "$rp_calls" || { echo "FAIL resume-pipe: args not forwarded: $(cat "$rp_calls")"; exit 16; }
