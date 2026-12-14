#!/usr/bin/env bash
# Negative control: 把在跑數改回 0（不數鎖），第一案要紅。流水線執行負對照。
. "$(dirname "$0")/../../hooks/tests/lib.sh"
SCRIPT="${REFILL_SWEEP_TEST_SCRIPT:-$REPO_ROOT/scripts/refill-sweep.sh}"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
assert_eq "${AUTOPILOT_STATE_DIR:-$AUTOPILOT_HOME/state}" "$TEST_TMP/home/state" 'state directory is isolated from the caller'
# Isolation: the sweep must never read the host's real dispatch manifests or fast-disk runs dir.
export AUTOPILOT_REFILL_PER_SEAT=8 AUTOPILOT_REFILL_MACHINE_CAP=92
export FAKE_DIR="$TEST_TMP/fleet" FAKE_CALLS="$TEST_TMP/calls"
# The documented override name; also honored through the legacy REFILL_DISPATCH_RUN_DIRS.
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-empty"
mkdir -p "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS"
mkdir -p "$FAKE_DIR" "$HOME"
cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
export REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js"
printf '%s\n' '{"gateway":{"ok":true},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0},{"seat":"ns/box/beta","gw_in_flight":0}]}' > "$FAKE_DIR/board"
board_live() { printf '{"gateway":{"ok":true},"seats":[{"seat":"ns/box/alpha","gw_in_flight":%s},{"seat":"ns/box/beta","gw_in_flight":0}]}\n' "$1" > "$FAKE_DIR/board"; }
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
echo 'refill: none'
REFILL
export REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill"
cat > "$FAKE_DIR/check.js" <<'CHECK'
process.exit(0);
CHECK
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js"
cat > "$FAKE_DIR/queue" <<'QUEUE'
[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1","title":"first"},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P2","title":"second"},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","priority":"P3","title":"third"},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"open","waiting_on":"dependency","title":"blocked"}]
QUEUE
make_locks() {
  node -e 'for(let i=0;i<Number(process.argv[1]);i++) console.log(JSON.stringify({name:"digest:"+String(i).padStart(26,"0"),state:"ACTIVE",holder:"other-courier"}));' "$1" > "$FAKE_DIR/locks"
  : > "$FAKE_CALLS"
}
mkdir -p "$AUTOPILOT_STATE_DIR"
printf "alpha\t%s\nbeta\t%s\n" "$REPO_ROOT" "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
board_live 8
make_locks 8
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json)"
assert_contains "$out" '"running":8' 'case1: eight digest locks counted'
assert_contains "$out" '"started":0' 'case1: full seat starts nothing'
assert_contains "$out" '"reason":"per_seat_cap"' 'case1: cap reason'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'case1: no dispatch'
board_live 0
make_locks 8
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json)"
assert_contains "$out" '"reason":"per_seat_cap"' 'live case: eight digest locks block with zero gateway'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'live case: eight digest locks never dispatch'
board_live 0
make_locks 92
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json)"
assert_contains "$out" '"reason":"machine_cap"' 'case2: machine cap reason'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'case2: no dispatch'
make_locks 0
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run)"
assert_contains "$out" '"seat":"ns/box/alpha"' 'case3: selected seat'
assert_not_contains "$out" 'beta' 'case3: other seat omitted'
assert_contains "$out" '"running":0' 'case3: actual running'
assert_contains "$out" '"title":"first"' 'case3: first candidate'
assert_contains "$out" '"title":"second"' 'case3: second candidate'
assert_contains "$out" '"title":"third"' 'case3: third candidate'
assert_contains "$out" '"reason":"waiting_on"' 'case3: rejected ticket reason'
assert_contains "$out" '"digest_locks":0' 'case3: running source detail (digest locks)'
assert_contains "$out" '"manifest":0' 'case3: running source detail (manifest)'
assert_contains "$out" '"worktree":0' 'case3: running source detail (worktree)'
assert_contains "$out" '"progress":0' 'case3: running source detail (progress)'
assert_contains "$out" '"live_child":0' 'case3: running source detail (live child)'
assert_contains "$out" '"auto_branch_unmerged":0' 'case3: running source detail (auto branch)'
assert_contains "$out" '"skipped_running":[]' 'case3: nothing skipped as running'
# Negative control: clamp --slots to remaining headroom; the free higher slot disappears.
make_locks 2
AUTOPILOT_REFILL_MACHINE_CAP=3 AUTOPILOT_REFILL_SLOTS=3 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json >/dev/null
assert_contains "$(cat "$FAKE_CALLS")" '--slots 3' 'case4: slot pool retains higher free slots near machine cap'
# Negative control: remove OnActiveSec or restore OnUnitActiveSec; the timer assertions fail.
timer="$(cat "$REPO_ROOT/scripts/systemd/autopilot-refill-sweep.timer")"
assert_contains "$timer" 'OnActiveSec=1min' 'case5: timer arms on activation'
assert_contains "$timer" 'OnUnitInactiveSec=3min' 'case5: timer retries after service deactivation'
assert_not_contains "$timer" 'OnUnitActiveSec=3min' 'case5: timer does not depend on successful activation'
# Negative control: remove KillMode=process from either unit; the corresponding assertion fails.
for unit in "$REPO_ROOT/scripts/systemd/autopilot-refill-sweep.service" "$REPO_ROOT/platforms/codex/plugin/scripts/systemd/autopilot-refill-sweep.service"; do
  assert_eq "$(grep -xc 'KillMode=process' "$unit" || true)" '1' "case5: $unit preserves dispatched children"
done
# Negative control: report an undecidable merged check as claim_held; this assertion fails.
printf 'process.exit(1);\n' > "$FAKE_DIR/check.js"
make_locks 0
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run)"
assert_contains "$out" '"reason":"undecidable"' 'case6: failed merged check reports undecidable'
assert_not_contains "$out" '"reason":"claim_held"' 'case6: failed merged check is not a held claim'
# A detached refill child must not keep the sweep's lock after its parent exits.
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
sleep 60 </dev/null >/dev/null 2>&1 &
printf '%s\n' "$!" >> "$FAKE_DIR/sleepers"
echo 'refill: none'
REFILL
make_locks 0
bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json >/dev/null
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json)"
assert_not_contains "$out" 'already running' 'case7: detached refill child does not retain sweep lock'
while read -r pid; do kill "$pid" 2>/dev/null || true; done < "$FAKE_DIR/sleepers"
# Fleet 01M9K9EM79: a `refill: none reason=X` answer must carry the reason into the report so
# "no local engine" is distinguishable from "no startable ticket". RED before the fix: the
# case collapsed every `refill: none` to the bare notes="none" and the reason was lost.
# Negative control: revert the reason-carry case in refill-sweep.sh (back to notes="none")
# and the first assertion fails (the report reads the bare "none").
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
echo 'refill: none reason=no_local_engine'
REFILL
make_locks 0
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json)"
assert_contains "$out" '"reason":"none:no_local_engine"' 'case7b: refill none reason is carried into the report'
assert_not_contains "$out" '"reason":"none"' 'case7b: bare none is not reported when a reason is present'
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
echo 'refill: none'
REFILL
# Each mapped seat uses its own repository; absent and invalid mappings fail closed.
make_locks 0
printf 'alpha\t%s\n' "$TEST_TMP" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"reason":"repo_not_git"' 'invalid mapped repository is rejected'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'invalid repository never dispatches'
out="$(bash "$SCRIPT" --seat beta --json)"
assert_contains "$out" '"reason":"no_seat_map"' 'unmapped seat is rejected'
make_locks 0
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
bash "$SCRIPT" --seat alpha --json >/dev/null
assert_contains "$(cat "$FAKE_CALLS")" "--repo-root $REPO_ROOT" 'mapped repository is passed to refill'
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
case "$*" in *--exclude*01AAAAAAAAAAAAAAAAAAAAAAAA*) echo 'refill: none';; *) echo 'refill: dispatched task=01AAAAAAAAAAAAAAAAAAAAAAAA';; esac
REFILL
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"started":1' 'same ticket dispatched only once in one sweep'
# Cases 8-10: a ticket counts as running when a live dispatch manifest, a recent Fleet-Task
# worktree commit, or a recent progress comment says so; a dead/ended manifest or a stale signal
# still dispatches. Negative control: drop the running-signal block from refill-sweep.sh and
# cases 8-10 go red (the ticket would stay a candidate and never be skipped).
RUNS="$TEST_TMP/runs-empty"   # same dir AUTOPILOT_REFILL_DISPATCH_RUN_DIRS points at (isolation export above)
mkdir -p "$RUNS" "$TEST_TMP/wt"
TICKET=01EEEEEEEEEEEEEEEEEEEEEEEE
WTREPO="$TEST_TMP/wtrepo"
git init -q "$WTREPO" 2>/dev/null
git -C "$WTREPO" -c user.name=t -c user.email=t commit -q --allow-empty -m base 2>/dev/null
git -C "$WTREPO" update-ref refs/remotes/origin/develop HEAD 2>/dev/null
git -C "$WTREPO" worktree add -q -b feat/running "$TEST_TMP/wt" 2>/dev/null
git -C "$TEST_TMP/wt" -c user.name=t -c user.email=t commit -q --allow-empty -m wip -m "Fleet-Task: $TICKET" 2>/dev/null
node -e '
  const fs = require("fs");
  const q = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  q.push({ task_id: process.argv[2], state: "open", priority: "P1", title: "running-signal ticket" });
  fs.writeFileSync(process.argv[1], JSON.stringify(q) + "\n");
' "$FAKE_DIR/queue" "$TICKET"
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
echo 'refill: none'
REFILL
make_locks 0
# The merged check must be the clear stub again: case6 left it failing (undecidable), which would
# empty every candidate list the cases below read.
printf 'process.exit(0);\n' > "$FAKE_DIR/check.js"
# 8. live manifest (this test process's pid is alive): not a candidate, listed as skipped.
printf '{"schema":1,"run_id":"r-live","role":"implementer","fleet_task":"%s","pid":%d,"ended_at":null}\n' "$TICKET" "$$" > "$RUNS/r-live.manifest.json"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"why":"manifest"' 'case8: live manifest ticket skipped as running'
assert_contains "$out" '"manifest":1' 'case8: manifest counted in running_source'
# The skip detail is the proof; the id also appears in the reasons list, so a whole-row
# not-contains would false-positive on that. node exits 0 when the id is ABSENT from candidates.
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'case8: live manifest ticket leaves the candidates'
fi
# A live manifest alone consumes the seat limit before refill is called.
board_live 1
: > "$FAKE_CALLS"
out="$(AUTOPILOT_REFILL_PER_SEAT=1 bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"reason":"per_seat_cap"' 'case8: manifest consumes seat cap before refill'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'case8: full manifest seat never dispatches'
board_live 0
# A digest lock and manifest for the same ticket are one running task.
printf '{"name":"digest:%s","state":"ACTIVE","holder":"other-courier"}\n' "$TICKET" > "$FAKE_DIR/locks"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"running":1' 'case8: digest lock and manifest count once'
assert_contains "$out" '"manifest":0' 'case8: locked manifest is not counted twice'
make_locks 0
rm -f "$RUNS/r-live.manifest.json"
# 9. same manifest with a dead pid, and with ended_at stamped: stays a candidate.
printf '{"schema":1,"run_id":"r-dead","role":"implementer","fleet_task":"%s","pid":999999999,"ended_at":null}\n' "$TICKET" > "$RUNS/r-dead.manifest.json"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_not_contains "$out" '"manifest":1' 'case9: dead-pid manifest is not running'
assert_contains "$out" "\"id\":\"$TICKET\"" 'case9: dead-pid manifest ticket stays a candidate'
rm -f "$RUNS/r-dead.manifest.json"
printf '{"schema":1,"run_id":"r-ended","role":"implementer","fleet_task":"%s","pid":%d,"ended_at":"2026-12-14T00:00:00Z"}\n' "$TICKET" "$$" > "$RUNS/r-ended.manifest.json"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_not_contains "$out" '"manifest":1' 'case9: ended manifest is not running'
assert_contains "$out" "\"id\":\"$TICKET\"" 'case9: ended manifest ticket stays a candidate'
rm -f "$RUNS/r-ended.manifest.json"
# 10a. worktree: recent Fleet-Task commit ahead of origin/develop -> running; aged out -> candidate.
printf 'alpha\t%s\n' "$WTREPO" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"why":"worktree"' 'case10: recent worktree ticket skipped as running'
assert_contains "$out" '"worktree":1' 'case10: worktree counted in running_source'
GIT_COMMITTER_DATE="$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%SZ)" git -C "$TEST_TMP/wt" -c user.name=t -c user.email=t commit -q --amend --allow-empty -m old -m "Fleet-Task: $TICKET" 2>/dev/null
touch -d '2 hours ago' "$TEST_TMP/wt"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_not_contains "$out" '"worktree":1' 'case10: aged worktree is not running'
assert_contains "$out" "\"id\":\"$TICKET\"" 'case10: aged worktree ticket stays a candidate'
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
# 10b. progress comment: recent -> running; stale -> candidate. The task-show stub reads $FAKE_DIR/show.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') cat "$FAKE_DIR/show" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{"assignee":{"member":"alpha"},"comments":[{"text":"[tag:progress] working","at":"%s"}]}\n' "$NOW_ISO" > "$FAKE_DIR/show"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"why":"progress"' 'case10: recent progress comment skipped as running'
# Every open ticket shares the one stubbed comment, so all four count, not just the new one.
assert_contains "$out" '"progress":4' 'case10: progress counted in running_source'
STALE_ISO="$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%SZ)"
printf '{"assignee":{"member":"alpha"},"comments":[{"text":"[tag:progress] working","at":"%s"}]}\n' "$STALE_ISO" > "$FAKE_DIR/show"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_not_contains "$out" '"progress":4' 'case10: stale progress comment is not running'
assert_contains "$out" "\"id\":\"$TICKET\"" 'case10: stale progress ticket stays a candidate'
rm -f "$FAKE_DIR/show"
# 10c. progress predicate is the documented OR: a structured progress tag whose text omits the
# HIT keywords still counts, and empty tags with keyword text still counts. Negative control:
# restore the pre-fix text-first-then-tag-reject order in RUNNING_PROGRESS_NODE and these fail.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') cat "$FAKE_DIR/show" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{"assignee":{"member":"alpha"},"comments":[{"tags":["progress"],"text":"working","at":"%s"}]}\n' "$NOW_ISO" > "$FAKE_DIR/show"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"why":"progress"' 'case10c: structured progress tag without keyword text counts'
printf '{"assignee":{"member":"alpha"},"comments":[{"tags":[],"text":"the lane finished its pass","at":"%s"}]}\n' "$NOW_ISO" > "$FAKE_DIR/show"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"why":"progress"' 'case10c: empty tags with keyword text counts'
rm -f "$FAKE_DIR/show"
# 11. A manifest-active ticket short-circuits the progress probe and joins --exclude alongside
# three progress-only tickets. Both seats share the progress verdict cache: disabling it doubles
# the three fleet reads to six, while removing the manifest short-circuit increases them to four.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'read\n' >> "$FAKE_DIR/show-reads"; cat "$FAKE_DIR/show" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
echo 'refill: none'
REFILL
NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{"assignee":{"member":"alpha"},"comments":[{"text":"lane progress update","at":"%s"}]}\n' "$NOW_ISO" > "$FAKE_DIR/show"
# Both seats mapped to this repo, and no --seat: the sweep walks alpha then beta over the same
# stubbed queue, so the second seat's probe loop is served entirely from the first seat's cache.
printf 'alpha\t%s\nbeta\t%s\n' "$REPO_ROOT" "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
printf '{"schema":1,"run_id":"r-mfst","role":"implementer","fleet_task":"%s","pid":%d,"ended_at":null}\n' "$TICKET" "$$" > "$RUNS/r-mfst.manifest.json"
: > "$FAKE_DIR/show-reads"
: > "$FAKE_CALLS"
make_locks 0
out="$(bash "$SCRIPT" --json)"
assert_contains "$out" '"why":"progress"' 'case11: progress ticket skipped as running'
# Count occurrences rather than lines because each seat emits one JSON row.
assert_eq "$(printf '%s\n' "$out" | grep -o '"why":"progress"' | wc -l | tr -d ' ')" '6' 'case11: both seats skip three progress tickets'
assert_eq "$(printf '%s\n' "$out" | grep -o '"progress":3' | wc -l | tr -d ' ')" '2' 'case11: both seats count three in running_source'
# Each seat must exclude the manifest ticket and all three progress tickets.
exclude_lines="$(grep -o -- '--exclude [^ ]*' "$FAKE_CALLS")"
assert_eq "$(printf '%s\n' "$exclude_lines" | grep -c '^--exclude ')" '2' 'case11: both seats pass --exclude'
for seat in 1 2; do
  exclude_line="$(printf '%s\n' "$exclude_lines" | sed -n "${seat}p")"
  for id in 01AAAAAAAAAAAAAAAAAAAAAAAA 01BBBBBBBBBBBBBBBBBBBBBBBB 01CCCCCCCCCCCCCCCCCCCCCCCC "$TICKET"; do
    assert_contains "$exclude_line" "$id" "case11: seat $seat --exclude carries ticket id $id"
  done
done
assert_eq "$(wc -l < "$FAKE_DIR/show-reads" | tr -d ' ')" '3' 'case11: manifest short-circuit and verdict cache limit fleet reads'
rm -f "$RUNS/r-mfst.manifest.json"
# Restore the single-seat map the cases below (and the lock-contention case) expect.
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
rm -f "$FAKE_DIR/show" "$FAKE_DIR/show-reads"
# 12. live fleet child: lane.sh registered the lane with `fleet child start --task <id>` from
# another clone, so this repo's manifests and worktrees cannot see it; the child record must keep
# the ticket out of the candidates. Negative control: remove the live_child_hit call from the
# pre-source loop in refill-sweep.sh and cases 12 goes red (the ticket stays a candidate).
make_locks 0
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
CHILD_TICKET=01AAAAAA233333333333333333
printf '{"seats":[{"seat":"ns/box/alpha","live":1,"children":[{"child_id":"lane-x","task_id":"%s","engine":"claude","pid":%d,"started_at":1}]}]}\n' "$CHILD_TICKET" "$$" > "$FAKE_DIR/child-live"
node -e '
  const fs = require("fs");
  const q = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  q.push({ task_id: process.argv[2], state: "open", priority: "P1", title: "live-child ticket" });
  fs.writeFileSync(process.argv[1], JSON.stringify(q) + "\n");
' "$FAKE_DIR/queue" "$CHILD_TICKET"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"why":"live_child"' 'case12: live child record skips the ticket as running'
assert_contains "$out" '"live_child":1' 'case12: live child counted in running_source'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$CHILD_TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'case12: live child ticket leaves the candidates'
fi
# A ticket whose child record is finished is not guarded by this signal.
printf '{"seats":[{"seat":"ns/box/alpha","live":1,"children":[{"child_id":"lane-x","task_id":"%s","state":"done","engine":"claude","pid":%d,"started_at":1}]}]}\n' "$CHILD_TICKET" "$$" > "$FAKE_DIR/child-live"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_not_contains "$out" '"why":"live_child"' 'case12: finished child record is not running'
rm -f "$FAKE_DIR/child-live"
node -e '
  const fs = require("fs");
  const q = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).filter(r => r.task_id !== process.argv[2]);
  fs.writeFileSync(process.argv[1], JSON.stringify(q) + "\n");
' "$FAKE_DIR/queue" "$CHILD_TICKET"
# 13. unmerged auto branch: this repo already carries feat/auto-<last 8 lowercased> with commits
# past origin/develop, so a re-dispatch would only collide with the branch precondition. The
# mapped repo is a scratch bare repo (git init --bare), never the real one: the branch ref exists
# and the commit sits only on it, so refs/remotes/origin/develop..refs/heads/feat/auto-<id8> has
# exactly one commit. Both sides are spelled as full refs on purpose — a bare branch name also
# resolves to a tag of the same name, so a tag sitting at origin/develop would read as zero commits
# ahead and free up a ticket a live lane is still holding (that is the negative control below).
# Negative control: remove the auto_branch_running call from the pre-source loop in
# refill-sweep.sh and case 13 goes red; restore the bare ref form and the tag case goes red.
AUTOBRANCH_TICKET=01M9T2T0YMMERNDPJ6QCYDAZPW
ID8_LOWER="$(printf '%s' "$AUTOBRANCH_TICKET" | tr 'A-Z' 'a-z' | tail -c 9)"; ID8_LOWER="${ID8_LOWER: -8}"
BRANCH_REPO="$TEST_TMP/branchrepo.git"
git init -q --bare "$BRANCH_REPO" 2>/dev/null
BRANCH_TREE="$(printf '' | git hash-object -t tree --stdin)"
BRANCH_BASE="$(git -C "$BRANCH_REPO" -c user.name=t -c user.email=t commit-tree -m base "$BRANCH_TREE" 2>/dev/null)"
git -C "$BRANCH_REPO" update-ref refs/heads/master "$BRANCH_BASE" 2>/dev/null
git -C "$BRANCH_REPO" update-ref refs/remotes/origin/develop "$BRANCH_BASE" 2>/dev/null
# The lane commit carries no Fleet-Task trailer: advancing origin/develop to it must activate the
# existing merged-ticket exclusion, and a whole-output id check would pass off the reasons list even
# with the candidate absent. Assert membership in the parsed candidates array instead.
BRANCH_LANE="$(git -C "$BRANCH_REPO" -c user.name=t -c user.email=t commit-tree -m lane "$BRANCH_TREE" 2>/dev/null)"
git -C "$BRANCH_REPO" update-ref "refs/heads/feat/auto-${ID8_LOWER}" "$BRANCH_LANE" 2>/dev/null
printf 'alpha\t%s\n' "$BRANCH_REPO" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
node -e '
  const fs = require("fs");
  const q = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  q.push({ task_id: process.argv[2], state: "open", priority: "P1", title: "auto-branch ticket" });
  fs.writeFileSync(process.argv[1], JSON.stringify(q) + "\n");
' "$FAKE_DIR/queue" "$AUTOBRANCH_TICKET"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"why":"auto_branch_unmerged"' 'case13: unmerged auto branch skips the ticket as running'
assert_contains "$out" '"auto_branch_unmerged":1' 'case13: auto branch counted in running_source'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$AUTOBRANCH_TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'case13: auto-branch ticket leaves the candidates'
fi
# A branch fully merged into origin/develop is not a claim: the ticket stays a candidate.
git -C "$BRANCH_REPO" update-ref refs/remotes/origin/develop "$BRANCH_LANE" 2>/dev/null
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_not_contains "$out" '"why":"auto_branch_unmerged"' 'case13: merged auto branch is not running'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out" "$AUTOBRANCH_TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'case13: merged auto branch ticket is a candidate'
fi
# 13b. A tag named like the auto branch must not shadow the branch: `git rev-list
# origin/develop..feat/auto-<id8>` also resolves the tag, and a tag sitting at origin/develop reads
# as zero commits ahead, freeing a ticket a live lane is still holding. The branch here carries one
# commit past origin/develop while a tag of the same name sits at origin/develop, so the full-ref
# form counts 1 and the bare form counts 0. Negative control: restore the bare ref form in
# auto_branch_running and the first assertion goes red (the ticket becomes a candidate).
git -C "$BRANCH_REPO" -c user.name=t -c user.email=t tag -a "feat/auto-${ID8_LOWER}" "$BRANCH_BASE" -m "tag shadow" 2>/dev/null
git -C "$BRANCH_REPO" update-ref "refs/heads/feat/auto-${ID8_LOWER}" "$BRANCH_LANE" 2>/dev/null
# Case 13 advanced origin/develop to the lane commit; put it back at the base so the branch is one
# commit ahead again and the tag, not the branch, is what the bare form would resolve to.
git -C "$BRANCH_REPO" update-ref refs/remotes/origin/develop "$BRANCH_BASE" 2>/dev/null
printf 'alpha\t%s\n' "$BRANCH_REPO" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
node -e '
  const fs = require("fs");
  const q = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  q.push({ task_id: process.argv[2], state: "open", priority: "P1", title: "auto-branch tag-shadow ticket" });
  fs.writeFileSync(process.argv[1], JSON.stringify(q) + "\n");
' "$FAKE_DIR/queue" "$AUTOBRANCH_TICKET"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"why":"auto_branch_unmerged"' 'case13b: tag shadow does not free the auto-branch ticket'
assert_contains "$out" '"auto_branch_unmerged":1' 'case13b: tag shadow still counts as running'
git -C "$BRANCH_REPO" tag -d "feat/auto-${ID8_LOWER}" 2>/dev/null
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
node -e '
  const fs = require("fs");
  const q = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).filter(r => r.task_id !== process.argv[2]);
  fs.writeFileSync(process.argv[1], JSON.stringify(q) + "\n");
' "$FAKE_DIR/queue" "$AUTOBRANCH_TICKET"
# 14. Every running signal that is not already a manifest/worktree lock joins the fill's --exclude:
# a progress-only ticket, a live-child ticket and an unmerged-auto-branch ticket all stay out of the
# pick even when the seat still has capacity. Negative control: drop the fill_exclude append from
# the live_child or auto_branch_unmerged case arm and this assertion goes red.
FLEX_CL=01AAAAAA244444444444444444
FLEX_AB=01M9T2T0YMMERNDPJ6QCYDAZPW
FLEX_ID8="$(printf '%s' "$FLEX_AB" | tr 'A-Z' 'a-z' | tail -c 9)"; FLEX_ID8="${FLEX_ID8: -8}"
FLEX_REPO="$TEST_TMP/flexrepo.git"
git init -q --bare "$FLEX_REPO" 2>/dev/null
FLEX_TREE="$(printf '' | git hash-object -t tree --stdin)"
FLEX_BASE="$(git -C "$FLEX_REPO" -c user.name=t -c user.email=t commit-tree -m base "$FLEX_TREE" 2>/dev/null)"
git -C "$FLEX_REPO" update-ref refs/heads/master "$FLEX_BASE" 2>/dev/null
git -C "$FLEX_REPO" update-ref refs/remotes/origin/develop "$FLEX_BASE" 2>/dev/null
FLEX_LANE="$(git -C "$FLEX_REPO" -c user.name=t -c user.email=t commit-tree -m lane "$FLEX_TREE" 2>/dev/null)"
git -C "$FLEX_REPO" update-ref "refs/heads/feat/auto-${FLEX_ID8}" "$FLEX_LANE" 2>/dev/null
printf 'alpha\t%s\n' "$FLEX_REPO" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
printf '{"assignee":{"member":"alpha"},"comments":[{"text":"[tag:progress] working","at":"%s"}]}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$FAKE_DIR/show"
printf '{"seats":[{"seat":"ns/box/alpha","live":1,"children":[{"child_id":"lane-x","task_id":"%s","engine":"claude","pid":%d,"started_at":1}]}]}\n' "$FLEX_CL" "$$" > "$FAKE_DIR/child-live"
node -e '
  const fs = require("fs");
  const q = [{ task_id: process.argv[3], state: "open", priority: "P1", title: "fill-exclusion progress" },
             { task_id: process.argv[2], state: "open", priority: "P1", title: "fill-exclusion child" },
             { task_id: process.argv[1], state: "open", priority: "P1", title: "fill-exclusion auto branch" }];
  fs.writeFileSync(process.argv[4], JSON.stringify(q) + "\n");
' "$FLEX_AB" "$FLEX_CL" 01AAAAAAAAAAAAAAAAAAAAAAAA "$FAKE_DIR/queue"
make_locks 0
board_live 0
: > "$FAKE_CALLS"
out="$(bash "$SCRIPT" --seat alpha --json)"
exclude_line="$(grep -o -- '--exclude [^ ]*' "$FAKE_CALLS" | head -n 1)"
for id in 01AAAAAAAAAAAAAAAAAAAAAAAA "$FLEX_CL" "$FLEX_AB"; do
  assert_contains "$exclude_line" "$id" "case14: running signal joins --exclude ($id)"
done
rm -f "$FAKE_DIR/show" "$FAKE_DIR/child-live"
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1","title":"first"},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P2","title":"second"},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","priority":"P3","title":"third"},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"open","waiting_on":"dependency","title":"blocked"}]' > "$FAKE_DIR/queue"
# 14b. An empty child list is a real read, not an unread one: the one-read-per-sweep contract holds
# even when no seat has a live child. Negative control: revert read_live_children to the
# `[ -z "$live_child_ids" ] || return 0` guard and this goes red (three reads instead of one).
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') printf 'childlive\n' >> "$FAKE_DIR/child-reads"; cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'read\n' >> "$FAKE_DIR/show-reads"; cat "$FAKE_DIR/show" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
rm -f "$FAKE_DIR/child-live" "$FAKE_DIR/show"
: > "$FAKE_DIR/child-reads"; : > "$FAKE_DIR/show-reads"
make_locks 0
board_live 0
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_eq "$(wc -l < "$FAKE_DIR/child-reads" | tr -d ' ')" '1' 'case14b: empty child list is read once per sweep'
assert_eq "$(wc -l < "$FAKE_DIR/show-reads" | tr -d ' ')" '3' 'case14b: every eligible ticket still probes progress once'
# Restore the original stubs for the cases below.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
rm -f "$FAKE_DIR/child-reads" "$FAKE_DIR/show-reads"
# Negative control for the temp-file leak: the live and progress-seen files must not exist while a
# sweep exits early on lock contention (the expected non-failure path) — a pre-flock mktemp leaks
# them. Hold the lock here; the sweep must print "already running" and leave no temp file behind.
exec 8>"$AUTOPILOT_STATE_DIR/refill-sweep.lock"
flock -n 8 || { echo 'could not hold the test lock' >&2; exit 1; }
tmp_before="$(ls "$TEST_TMP" | wc -l | tr -d ' ')"
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" 'already running' 'lock contention exits as a non-failure skip'
assert_eq "$(ls "$TEST_TMP" | wc -l | tr -d ' ')" "$tmp_before" 'contention exit leaks no temp files'
exec 8>&-
rm -f "$FAKE_DIR/show" "$FAKE_DIR/show-reads"
# Restore the original stubs for the cases below.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
# Queue exclusions are based on the queue rows, including an unfinished child.
make_locks 0
cat > "$FAKE_DIR/queue" <<'QUEUE'
[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","task_class":"subagent","title":"subagent"},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","task_class":"chat","title":"chat"},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","title":"-- bad"},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"open","title":"Escalation: template"},{"task_id":"01EEEEEEEEEEEEEEEEEEEEEEEE","state":"open","title":"wait","wait_opened_at_ms":1},{"task_id":"01FFFFFFFFFFFFFFFFFFFFFFFF","state":"open","title":"failed","comments":[{"text":"[fail: engine]"}]},{"task_id":"01GGGGGGGGGGGGGGGGGGGGGGGG","state":"open","title":"parent"},{"task_id":"01HHHHHHHHHHHHHHHHHHHHHHHH","state":"running","parent_task_id":"01GGGGGGGGGGGGGGGGGGGGGGGG","title":"child"},{"task_id":"01JJJJJJJJJJJJJJJJJJJJJJJJ","state":"open","title":"normal one"},{"task_id":"01KKKKKKKKKKKKKKKKKKKKKKKK","state":"open","title":"normal two"},{"task_id":"01NNNNNNNNNNNNNNNNNNNNNNNN","state":"open","title":"umbrella parent"},{"task_id":"01MMMMMMMMMMMMMMMMMMMMMMMM","state":"done","parent_task_id":"01NNNNNNNNNNNNNNNNNNNNNNNN","title":"umbrella child"},{"task_id":"01PPPPPPPPPPPPPPPPPPPPPPPP","state":"task_accepted","title":"normal P"},{"task_id":"01QQQQQQQQQQQQQQQQQQQQQQQQ","state":"accepted","title":"normal Q"},{"task_id":"01RRRRRRRRRRRRRRRRRRRRRRRR","state":"result_reported","title":"normal R"}]
QUEUE
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":4' 'chat, subagent and normal tickets remain startable'
assert_contains "$out" '"max_start_per_round":2' 'default round cap is two'
for reason in no_title escalation_template wait_expired last_fail open_child umbrella; do
  assert_contains "$out" "\"reason\":\"$reason\"" "queue exclusion $reason"
done
# The umbrella parent (01NNN…) is named by a child row: dispatch-refill's pick would skip it
# (umbrella tasks never open a branch), so the sweep must report it, not count it startable.
assert_not_contains "$out" '"startable":5' 'the umbrella parent is not counted startable'
# Negative control: with the umbrella reason removed, the umbrella parent counts startable —
# the assertion above would go red. Mutate the script copy and run the same queue through it.
MUT_UMB="$TEST_TMP/refill-sweep-mutant-umb.sh"
sed 's|if (rows.some(child => child && typeof child === "object" && child !== r && String(child.parent_task_id ?? "") === id)) {|if (false) {|' "$SCRIPT" > "$MUT_UMB"
if cmp -s "$SCRIPT" "$MUT_UMB"; then
  fail 'refill-sweep: umbrella mutant identical to the real script (mutation anchor missed)'
else
  chmod +x "$MUT_UMB"
  out_mut="$(REFILL_SWEEP_TEST_SCRIPT="$MUT_UMB" bash "$MUT_UMB" --seat alpha --dry-run)"
  assert_contains "$out_mut" '"startable":5' 'umbrella mutant counts the parent startable (filter is load-bearing)'
  assert_not_contains "$out_mut" '"reason":"umbrella"' 'umbrella mutant reports no umbrella reason'
fi
rm -f "$MUT_UMB"
# Gateway capacity is independent of running state.
board_live 8
node -e 'const fs=require("fs"); const rows=[]; for(let i=0;i<8;i++) rows.push({task_id:String(i).padStart(26,"0"),state:"running",waiting_on:"dependency",title:"running"}); for(let i=8;i<11;i++) rows.push({task_id:String(i).padStart(26,"0"),state:"open",title:"open"}); fs.writeFileSync(process.argv[1],JSON.stringify(rows));' "$FAKE_DIR/queue"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run --max-per-seat 3)"
assert_contains "$out" '"running":8' 'running state consumes capacity'
assert_contains "$out" '"state_running":8' 'running state source counted'
assert_contains "$out" '"per_seat_cap":8' 'dry run reports seat cap'
assert_contains "$out" '"max_start_per_round":0' 'full seat reports zero round cap'
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"reason":"per_seat_cap"' 'running state blocks dispatch'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'full running state seat never dispatches'
# One remaining gateway slot limits this round even with a higher override.
board_live 7
node -e 'const fs=require("fs"); const rows=[]; for(let i=0;i<7;i++) rows.push({task_id:String(i).padStart(26,"0"),state:"running",title:"running"}); fs.writeFileSync(process.argv[1],JSON.stringify(rows));' "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run --max-per-seat 3)"
assert_contains "$out" '"max_start_per_round":1' 'round cap follows remaining seat capacity'
board_live 0
# Restore candidates for missing-map coverage.
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","title":"one"},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","title":"two"},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","title":"three"}]' > "$FAKE_DIR/queue"
# A missing map can be resolved from the peer's repository.
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
echo 'refill: dispatched task=01AAAAAAAAAAAAAAAAAAAAAAAA'
REFILL
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({members:[{member:"alpha",cwd:process.argv[2]}]}))' "$FAKE_DIR/peers" "$REPO_ROOT"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_not_contains "$out" 'no_seat_map' 'peer repository resolves missing map'
assert_contains "$(cat "$FAKE_CALLS")" "--repo-root $REPO_ROOT" 'peer repository passed to refill'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '2' 'default round cap starts two candidates'
rm -f "$FAKE_DIR/peers"
# A missing seat map must fail closed before invoking refill.
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"reason":"no_seat_map"' 'missing seat map is reported'
assert_contains "$out" '"startable":3' 'missing map still counts candidates'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'missing seat map never dispatches'
# Stale running labels do not consume live capacity; unreadable board fails open.
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
echo 'refill: dispatched task=01AAAAAAAAAAAAAAAAAAAAAAAA'
REFILL
node -e 'const fs=require("fs"); const rows=[]; for(let i=0;i<15;i++) rows.push({task_id:String(i).padStart(26,"0"),state:"running",title:"running"}); rows.push({task_id:"01AAAAAAAAAAAAAAAAAAAAAAAA",state:"open",title:"candidate"}); fs.writeFileSync(process.argv[1],JSON.stringify(rows));' "$FAKE_DIR/queue"
make_locks 0
board_live 0
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"running":15' 'live case: stale running labels retained'
assert_not_contains "$out" '"started":0' 'live case: zero live starts despite 15 running'
assert_contains "$out" '"live_source":"gateway"' 'live case: gateway source'
board_live 8
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"reason":"per_seat_cap"' 'live case: eight live blocks'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'live case: full gateway never dispatches'
printf '%s\n' invalid > "$FAKE_DIR/board"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"live_source":"unreadable"' 'live case: unreadable source'
assert_not_contains "$out" '"started":0' 'live case: unreadable permits dispatch'
# Unreadable gateway still respects eight real manifest sources.
cp "$FAKE_DIR/queue" "$FAKE_DIR/queue.saved"
node -e 'const fs=require("fs"), dir=process.argv[1], pid=Number(process.argv[2]), rows=[]; for(let i=0;i<8;i++){const id=String(i).padStart(26,"0"); rows.push({task_id:id,state:"open",title:"active"}); fs.writeFileSync(`${dir}/live-${i}.manifest.json`,JSON.stringify({fleet_task:id,pid,ended_at:null}));} rows.push({task_id:"01AAAAAAAAAAAAAAAAAAAAAAAA",state:"open",title:"candidate"}); fs.writeFileSync(process.argv[3],JSON.stringify(rows));' "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS" "$$" "$FAKE_DIR/queue"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"manifest":8' 'live case: eight manifests counted when gateway unreadable'
assert_contains "$out" '"live_source":"unreadable"' 'live case: manifest cap retains unreadable source'
assert_contains "$out" '"reason":"per_seat_cap"' 'live case: eight manifests block when gateway unreadable'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'live case: unreadable gateway with eight manifests never dispatches'
rm -f "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS"/live-*.manifest.json
mv "$FAKE_DIR/queue.saved" "$FAKE_DIR/queue"
board_live 0
# The refill picker excludes a task after two identical failures; sweep must agree.
printf '%s\n' '{"task":"01AAAAAAAAAAAAAAAAAAAAAAAA","reason":"precondition_failed"}' '{"task":"01AAAAAAAAAAAAAAAAAAAAAAAA","reason":"precondition_failed"}' > "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":0' 'repeated failure is not startable'
assert_contains "$out" '"reason":"stuck_repeat_failure"' 'repeated failure is explained'
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
# Fleet discovery must work without a PATH entry, and lock warnings stay on stderr.
mkdir -p "$HOME/.local/bin"
cp "$FAKE_DIR/fleet" "$HOME/.local/bin/fleet"
unset AUTOPILOT_FLEET_BIN FLEET_BIN
export WARN_LOCK=1
mkdir -p "$TEST_TMP/bin"
ln -s "$(command -v node)" "$TEST_TMP/bin/node"
export PATH="$TEST_TMP/bin:/usr/bin:/bin"
make_locks 0
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run)"
assert_contains "$out" '"seat":"ns/box/alpha"' 'home fleet fallback and lock warning'
finalize_test
