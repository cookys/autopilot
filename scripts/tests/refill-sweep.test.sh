#!/usr/bin/env bash
# Negative control: 把在跑數改回 0（不數鎖），第一案要紅。流水線執行負對照。
. "$(dirname "$0")/../../hooks/tests/lib.sh"
SCRIPT="$REPO_ROOT/scripts/refill-sweep.sh"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
assert_eq "${AUTOPILOT_STATE_DIR:-$AUTOPILOT_HOME/state}" "$TEST_TMP/home/state" 'state directory is isolated from the caller'
# Isolation: the sweep must never read the host's real dispatch manifests or fast-disk runs dir.
export AUTOPILOT_REFILL_PER_SEAT=8 AUTOPILOT_REFILL_MACHINE_CAP=92
export FAKE_DIR="$TEST_TMP/fleet" FAKE_CALLS="$TEST_TMP/calls"
# The documented override name; also honored through the legacy REFILL_DISPATCH_RUN_DIRS.
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-empty"
mkdir -p "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS"
mkdir -p "$FAKE_DIR" "$HOME"
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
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
make_locks 8
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json)"
assert_contains "$out" '"running":8' 'case1: eight digest locks counted'
assert_contains "$out" '"started":0' 'case1: full seat starts nothing'
assert_contains "$out" '"reason":"per_seat_cap"' 'case1: cap reason'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'case1: no dispatch'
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
assert_contains "$out" '"reason":"no_repo_mapping"' 'unmapped seat is rejected'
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
: > "$FAKE_CALLS"
out="$(AUTOPILOT_REFILL_PER_SEAT=1 bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"reason":"per_seat_cap"' 'case8: manifest consumes seat cap before refill'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'case8: full manifest seat never dispatches'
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
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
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
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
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
# 11. progress-only tickets join refill's --exclude, and the progress verdict cache is REUSED ACROSS
# SEATS: the seen file is created once per sweep (outside the seat loop) while the probe cost is per
# ticket, so seat alpha's pre-dispatch probe loop caches four verdicts that seat beta's loop then
# reuses. One fleet read per ticket per sweep is the cache's whole job, and BOTH seats must be swept:
# under --seat alpha alone each id is looked up exactly once, the cache never hits, and the read
# count below would stay green with the cache deleted (the old case 11 ran one seat and proved
# nothing). The manifest is deliberately NOT planted here: a manifest hit short-circuits the progress
# probe for that id, and with one manifest ticket in the queue the read count would not move.
# Negative controls: (a) drop the pre-dispatch probe loop and the progress ids leave --exclude;
# (b) make the verdict lookup never hit — `sed 's/if \[ "\$seen_id" = "\$1" \]; then/if false; then/'`
# on the cache guard in scripts/refill-sweep.sh — and the four reads become eight while every verdict
# stays correct, so ONLY the read-count assertion goes red (shown below, then restored).
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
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
: > "$FAKE_DIR/show-reads"
make_locks 0
out="$(bash "$SCRIPT" --json)"
assert_contains "$out" '"why":"progress"' 'case11: progress ticket skipped as running'
# Both seats report every open ticket as progress-running. One row per seat on its own line, so the
# skip reasons are counted by occurrence (grep -c would count the two LINES, not the eight reasons).
assert_eq "$(printf '%s\n' "$out" | grep -o '"why":"progress"' | wc -l | tr -d ' ')" '8' 'case11: both seats skip all four progress tickets'
assert_eq "$(printf '%s\n' "$out" | grep -o '"progress":4' | wc -l | tr -d ' ')" '2' 'case11: both seats count four in running_source'
# --exclude must carry the progress tickets plus the sweep ticket. Per-id membership is asserted
# instead of one exact string: the seat's live-scan also contributes this repo's own worktree ids
# (case 10's fixture worktree carries $TICKET), so the list is not a closed set.
exclude_line="$(grep -o -- '--exclude [^ ]*' "$FAKE_CALLS" | head -n 1)"
for id in 01AAAAAAAAAAAAAAAAAAAAAAAA 01BBBBBBBBBBBBBBBBBBBBBBBB 01CCCCCCCCCCCCCCCCCCCCCCCC "$TICKET"; do
  assert_contains "$exclude_line" "$id" "case11: --exclude carries sweep ticket id $id"
done
# Four reads, not eight: beta reuses the verdicts alpha cached. Without the cache every id is
# probed once per seat, and the count doubles while the verdicts (above) are unchanged.
assert_eq "$(wc -l < "$FAKE_DIR/show-reads" | tr -d ' ')" '4' 'case11: verdict cache keeps one fleet read per ticket per sweep'
# Restore the single-seat map the cases below (and the lock-contention case) expect.
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
rm -f "$FAKE_DIR/show" "$FAKE_DIR/show-reads"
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
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
# A missing seat map must fail closed before invoking refill.
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --json)"
assert_contains "$out" '"reason":"no_seat_map"' 'missing seat map is reported'
assert_eq "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" '0' 'missing seat map never dispatches'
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
