#!/usr/bin/env bash
# refill-sweep starts its capped candidates on a non-dry-run round: the fake dispatch-refill
# records every call and the sweep appends one jsonl row per start, so both must show exactly
# the capped starts (2 of the 3 startable) and nothing else. Negative control: restoring the
# retired early-exit (one handoff line, exit 0, no process) or dropping the cap makes the
# starts block red. The --dry-run inventory cases (running, candidates, reasons) are unchanged.
# 流水線執行負對照。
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
printf '%s\n' '{"gateway":{"ok":true,"total_in_use":0},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0},{"seat":"ns/box/beta","gw_in_flight":0}]}' > "$FAKE_DIR/board"
board_live() { printf '{"gateway":{"ok":true,"total_in_use":%s},"seats":[{"seat":"ns/box/alpha","gw_in_flight":%s},{"seat":"ns/box/beta","gw_in_flight":0}]}\n' "$1" "$1" > "$FAKE_DIR/board"; }
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"
cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
# Two call shapes (lane-pipe-cutover u1): every start goes through the shared water-level
# path — the sweep first runs one PINNED-ADMISSION round per candidate (carries --target <N>
# --task <id>) whose verdict on stdout is the authority, and only an admitted round leads to
# the detached start (no --target, --task <id> --foreground). The round answers the admitted
# verdict (TARGET_ADMITTED=1 + TARGET_RESERVE_TOKEN) and is NOT counted as a dispatch call;
# the dispatch-call recording below is for the admitted starts only.
is_round=0
for a in "$@"; do [ "$a" = --target ] && is_round=1; done
if [ "$is_round" -eq 1 ]; then
  echo 'TARGET_ADMITTED=1'
  echo 'TARGET_RESERVE_TOKEN=faketoken'
  exit 0
fi
# Negative control: a call from the sweep is recorded twice (the args file and the marker).
touch "$FAKE_DIR/refill-called"
printf '%s\n' "$*" >> "$FAKE_CALLS"
echo 'refill: none'
REFILL
export REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill"
cat > "$FAKE_DIR/check.js" <<'CHECK'
process.exit(0);
CHECK
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js"
cat > "$FAKE_DIR/queue" <<'QUEUE'
[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1","title":"first","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P2","title":"second","refill_ok":true},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","priority":"P3","title":"third","refill_ok":true},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"open","waiting_on":"dependency","title":"blocked","refill_ok":true}]
QUEUE
make_locks() {
  node -e 'for(let i=0;i<Number(process.argv[1]);i++) console.log(JSON.stringify({name:"digest:"+String(i).padStart(26,"0"),state:"ACTIVE",holder:"other-courier"}));' "$1" > "$FAKE_DIR/locks"
  : > "$FAKE_CALLS"
  : > "$FAKE_DIR/fleet-calls"
  rm -f "$FAKE_DIR/refill-called"
}
mkdir -p "$AUTOPILOT_STATE_DIR"
printf "alpha\t%s\nbeta\t%s\n" "$REPO_ROOT" "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
# ---- the starts: a non-dry-run round starts its capped candidates, once each ---------------------------------------
# Negative control: the fake dispatch-refill records every call ($FAKE_CALLS + the marker file)
# and the sweep appends one jsonl row per start. Restoring the retired early-exit (one handoff
# line, exit 0, no process) or removing the cap makes every assertion in this block red.
board_live 0
make_locks 0
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json 2>"$TEST_TMP/starts-stderr")"
rc=$?
assert_eq "$rc" '0' 'starts: non-dry-run exits 0'
assert_contains "$out" '"started":2' 'starts: the row counts exactly the capped starts'
# The spawns are detached: poll (bounded, ~5 s cap) until the fake dispatch-refill has
# recorded both calls. The row's started counter is synchronous; the fake's append is not.
starts_calls="" i=0
while [ "$i" -lt 100 ]; do
  starts_calls="$(cat "$FAKE_CALLS" 2>/dev/null)"
  [ "$(printf '%s\n' "$starts_calls" | grep -c . || true)" -ge 2 ] && break
  i=$((i + 1)); sleep 0.05
done
assert_eq "$(printf '%s\n' "$starts_calls" | grep -c . || true)" '2' 'starts: exactly two dispatch calls (cap 2 of the 3 startable)'
assert_contains "$starts_calls" '--task 01AAAAAAAAAAAAAAAAAAAAAAAA --foreground' 'starts: first candidate pinned and foreground'
assert_contains "$starts_calls" '--task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground' 'starts: second candidate pinned and foreground'
assert_not_contains "$starts_calls" '01CCCCCCCCCCCCCCCCCCCCCCCC' 'starts: the third startable waits for the next round'
assert_file_exists "$FAKE_DIR/refill-called" 'starts: the fake dispatch-refill ran'
assert_eq "$(grep -c . "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl" 2>/dev/null || true)" '2' 'starts: one jsonl row per start'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl" 2>/dev/null)" '"task":"01AAAAAAAAAAAAAAAAAAAAAAAA"' 'starts: the jsonl row names the task'
assert_contains "$(cat "$TEST_TMP/starts-stderr" 2>/dev/null)" 'started task=01AAAAAAAAAAAAAAAAAAAAAAAA' 'starts: the stderr line names the task'
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-sweep/refill-01AAAAAAAAAAAAAAAAAAAAAAAA.log" 'starts: the per-task log exists'
# case1: the dry-run inventory counts eight digest locks and reports the cap.
board_live 8
make_locks 8
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run)"
assert_contains "$out" '"running":8' 'case1: eight digest locks counted'
assert_contains "$out" '"started":0' 'case1: the inventory starts nothing'
assert_contains "$out" '"reason":"per_seat_cap"' 'case1: full seat reports the cap'
assert_file_absent "$FAKE_DIR/refill-called" 'case1: dry run never dispatches'
board_live 0
make_locks 8
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run)"
assert_contains "$out" '"reason":"per_seat_cap"' 'live case: eight digest locks block with zero gateway'
assert_file_absent "$FAKE_DIR/refill-called" 'live case: eight digest locks never dispatch'
board_live 92
make_locks 92
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run)"
assert_contains "$out" '"running":92' 'case2: ninety-two digest locks counted'
assert_contains "$out" '"reason":"machine_cap"' 'case2: machine cap reason (gateway total_in_use 92)'
assert_not_contains "$out" '"reason":"per_seat_cap"' 'case2: machine cap precedes the per-seat cap'
# case2b. The machine cap is fleet-wide: one digest owned by ANOTHER seat (beta) with a cap of
# one must report machine_cap on an otherwise empty seat (alpha). Negative control: remove the
# machine_cap check from the dry-run path (or count only the seat's own digest locks) and the
# first two assertions go red — without the check the row carries no reason at all.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') case "$3" in 01E1E1E1E1E1E1E1E1E1E1E1E1) printf '{"assignee":{"member":"beta"}}\n' ;; *) printf '{"assignee":{"member":"alpha"}}\n' ;; esac ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
make_locks 0
printf '{"name":"digest:01E1E1E1E1E1E1E1E1E1E1E1E1","state":"ACTIVE","holder":"other-courier"}\n' > "$FAKE_DIR/locks"
board_live 1
out="$(AUTOPILOT_REFILL_MACHINE_CAP=1 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run)"
assert_contains "$out" '"running":0' 'case2b: another seat digest is not this seat running'
assert_contains "$out" '"reason":"machine_cap"' 'case2b: fleet-wide digest count hits the machine cap'
assert_not_contains "$out" '"reason":"per_seat_cap"' 'case2b: the empty seat is blocked by the machine cap, not a seat cap'
# Restore the default stub for the cases below (case8 locks ticket 01EEE…, which this beta stub
# would misassign).
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
make_locks 0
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
# Negative control: report an undecidable merged check as claim_held; this assertion fails.
printf 'process.exit(1);\n' > "$FAKE_DIR/check.js"
make_locks 0
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run)"
assert_contains "$out" '"reason":"undecidable"' 'case6: failed merged check reports undecidable'
assert_not_contains "$out" '"reason":"claim_held"' 'case6: failed merged check is not a held claim'
# Each mapped seat uses its own repository; absent and invalid mappings fail closed.
make_locks 0
printf 'alpha\t%s\n' "$TEST_TMP" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"reason":"repo_not_git"' 'invalid mapped repository is rejected'
assert_file_absent "$FAKE_DIR/refill-called" 'invalid repository never dispatches'
out="$(bash "$SCRIPT" --seat beta --dry-run)"
assert_contains "$out" '"reason":"no_seat_map"' 'unmapped seat is rejected'
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
# Cases 8-10: a ticket counts as running when a live dispatch manifest, a recent Fleet-Task
# worktree commit, or a recent progress comment says so; a dead/ended manifest or a stale signal
# still stays a candidate. Negative control: drop the running-signal block from refill-sweep.sh
# and cases 8-10 go red (the ticket would stay a candidate and never be skipped).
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
  q.push({ task_id: process.argv[2], state: "open", priority: "P1", title: "running-signal ticket", refill_ok: true });
  fs.writeFileSync(process.argv[1], JSON.stringify(q) + "\n");
' "$FAKE_DIR/queue" "$TICKET"
make_locks 0
# The merged check must be the clear stub again: case6 left it failing (undecidable), which would
# empty every candidate list the cases below read.
printf 'process.exit(0);\n' > "$FAKE_DIR/check.js"
# 8. live manifest (this test process's pid is alive): not a candidate, listed as skipped.
printf '{"schema":1,"run_id":"r-live","role":"implementer","fleet_task":"%s","pid":%d,"ended_at":null}\n' "$TICKET" "$$" > "$RUNS/r-live.manifest.json"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"why":"manifest"' 'case8: live manifest ticket skipped as running'
assert_contains "$out" '"manifest":1' 'case8: manifest counted in running_source'
# The skip detail is the proof; the id also appears in the reasons list, so a whole-row
# not-contains would false-positive on that. node exits 0 when the id is ABSENT from candidates.
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'case8: live manifest ticket leaves the candidates'
fi
# A live manifest alone consumes the seat limit: the inventory reports the cap and dispatches nothing.
board_live 1
out="$(AUTOPILOT_REFILL_PER_SEAT=1 bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"reason":"per_seat_cap"' 'case8: manifest consumes seat cap'
assert_file_absent "$FAKE_DIR/refill-called" 'case8: full manifest seat never dispatches'
board_live 0
# A digest lock and manifest for the same ticket are one running task.
printf '{"name":"digest:%s","state":"ACTIVE","holder":"other-courier"}\n' "$TICKET" > "$FAKE_DIR/locks"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"running":1' 'case8: digest lock and manifest count once'
assert_contains "$out" '"manifest":0' 'case8: locked manifest is not counted twice'
make_locks 0
rm -f "$RUNS/r-live.manifest.json"
# 9. same manifest with a dead pid, and with ended_at stamped: stays a candidate.
printf '{"schema":1,"run_id":"r-dead","role":"implementer","fleet_task":"%s","pid":999999999,"ended_at":null}\n' "$TICKET" > "$RUNS/r-dead.manifest.json"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_not_contains "$out" '"manifest":1' 'case9: dead-pid manifest is not running'
assert_contains "$out" "\"id\":\"$TICKET\"" 'case9: dead-pid manifest ticket stays a candidate'
rm -f "$RUNS/r-dead.manifest.json"
printf '{"schema":1,"run_id":"r-ended","role":"implementer","fleet_task":"%s","pid":%d,"ended_at":"2026-12-14T00:00:00Z"}\n' "$TICKET" "$$" > "$RUNS/r-ended.manifest.json"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_not_contains "$out" '"manifest":1' 'case9: ended manifest is not running'
assert_contains "$out" "\"id\":\"$TICKET\"" 'case9: ended manifest ticket stays a candidate'
rm -f "$RUNS/r-ended.manifest.json"
# 10a. worktree: recent Fleet-Task commit ahead of origin/develop -> running; aged out -> candidate.
printf 'alpha\t%s\n' "$WTREPO" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"why":"worktree"' 'case10: recent worktree ticket skipped as running'
assert_contains "$out" '"worktree":1' 'case10: worktree counted in running_source'
GIT_COMMITTER_DATE="$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%SZ)" git -C "$TEST_TMP/wt" -c user.name=t -c user.email=t commit -q --amend --allow-empty -m old -m "Fleet-Task: $TICKET" 2>/dev/null
touch -d '2 hours ago' "$TEST_TMP/wt"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_not_contains "$out" '"worktree":1' 'case10: aged worktree is not running'
assert_contains "$out" "\"id\":\"$TICKET\"" 'case10: aged worktree ticket stays a candidate'
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
# 10b. progress comment: recent -> running; stale -> candidate. The task-show stub reads $FAKE_DIR/show.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') cat "$FAKE_DIR/show" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{"assignee":{"member":"alpha"},"comments":[{"text":"[tag:progress] working","at":"%s"}]}\n' "$NOW_ISO" > "$FAKE_DIR/show"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"why":"progress"' 'case10: recent progress comment skipped as running'
# Every open ticket shares the one stubbed comment, so all four count, not just the new one.
assert_contains "$out" '"progress":4' 'case10: progress counted in running_source'
STALE_ISO="$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%SZ)"
printf '{"assignee":{"member":"alpha"},"comments":[{"text":"[tag:progress] working","at":"%s"}]}\n' "$STALE_ISO" > "$FAKE_DIR/show"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_not_contains "$out" '"progress":4' 'case10: stale progress comment is not running'
assert_contains "$out" "\"id\":\"$TICKET\"" 'case10: stale progress ticket stays a candidate'
rm -f "$FAKE_DIR/show"
# 10c. progress predicate is the documented OR: a structured progress tag whose text omits the
# HIT keywords still counts, and empty tags with keyword text still counts. Negative control:
# restore the pre-fix text-first-then-tag-reject order in RUNNING_PROGRESS_NODE and these fail.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') cat "$FAKE_DIR/show" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{"assignee":{"member":"alpha"},"comments":[{"tags":["progress"],"text":"working","at":"%s"}]}\n' "$NOW_ISO" > "$FAKE_DIR/show"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"why":"progress"' 'case10c: structured progress tag without keyword text counts'
printf '{"assignee":{"member":"alpha"},"comments":[{"tags":[],"text":"the lane finished its pass","at":"%s"}]}\n' "$NOW_ISO" > "$FAKE_DIR/show"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"why":"progress"' 'case10c: empty tags with keyword text counts'
rm -f "$FAKE_DIR/show"
# 11. A manifest-active ticket short-circuits the progress probe. Both seats share the progress
# verdict cache: disabling it doubles the three fleet reads to six.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'read\n' >> "$FAKE_DIR/show-reads"; cat "$FAKE_DIR/show" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{"assignee":{"member":"alpha"},"comments":[{"text":"lane progress update","at":"%s"}]}\n' "$NOW_ISO" > "$FAKE_DIR/show"
# Both seats mapped to this repo, and no --seat: the sweep walks alpha then beta over the same
# stubbed queue, so the second seat's probe loop is served entirely from the first seat's cache.
printf 'alpha\t%s\nbeta\t%s\n' "$REPO_ROOT" "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
printf '{"schema":1,"run_id":"r-mfst","role":"implementer","fleet_task":"%s","pid":%d,"ended_at":null}\n' "$TICKET" "$$" > "$RUNS/r-mfst.manifest.json"
: > "$FAKE_DIR/show-reads"
: > "$FAKE_DIR/fleet-calls"
make_locks 0
out="$(bash "$SCRIPT" --dry-run)"
assert_contains "$out" '"why":"progress"' 'case11: progress ticket skipped as running'
# Count occurrences rather than lines because each seat emits one JSON row.
assert_eq "$(printf '%s\n' "$out" | grep -o '"why":"progress"' | wc -l | tr -d ' ')" '6' 'case11: both seats skip three progress tickets'
assert_eq "$(printf '%s\n' "$out" | grep -o '"progress":3' | wc -l | tr -d ' ')" '2' 'case11: both seats count three in running_source'
assert_eq "$(wc -l < "$FAKE_DIR/show-reads" | tr -d ' ')" '3' 'case11: manifest short-circuit and verdict cache limit fleet reads'
rm -f "$RUNS/r-mfst.manifest.json"
# Restore the single-seat map the cases below (and the lock-contention case) expect.
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
rm -f "$FAKE_DIR/show-reads"
printf '{"assignee":{"member":"alpha"}}\n' > "$FAKE_DIR/show"
# 12. live fleet child: lane.sh registered the lane with `fleet child start --task <id>` from
# another clone, so this repo's manifests and worktrees cannot see it; the child record must keep
# the ticket out of the candidates. Negative control: remove the live_child_hit call from the
# pre-source loop in refill-sweep.sh and case 12 goes red (the ticket stays a candidate).
make_locks 0
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
CHILD_TICKET=01AAAAAA233333333333333333
printf '{"seats":[{"seat":"ns/box/alpha","live":1,"children":[{"child_id":"lane-x","task_id":"%s","engine":"claude","pid":%d,"started_at":1}]}]}\n' "$CHILD_TICKET" "$$" > "$FAKE_DIR/child-live"
node -e '
  const fs = require("fs");
  const q = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  q.push({ task_id: process.argv[2], state: "open", priority: "P1", title: "live-child ticket", refill_ok: true });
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
# resolves to a tag of the same name, so a tag sitting at origin/develop reads as zero commits
# ahead and frees a ticket a live lane is still holding (that is the negative control below).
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
  q.push({ task_id: process.argv[2], state: "open", priority: "P1", title: "auto-branch ticket", refill_ok: true });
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
  q.push({ task_id: process.argv[2], state: "open", priority: "P1", title: "auto-branch tag-shadow ticket", refill_ok: true });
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
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1","title":"first","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P2","title":"second","refill_ok":true},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","priority":"P3","title":"third","refill_ok":true},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"open","waiting_on":"dependency","title":"blocked","refill_ok":true}]' > "$FAKE_DIR/queue"
# 14b. An empty child list is a real read, not an unread one: the one-read-per-sweep contract holds
# even when no seat has a live child. Negative control: revert read_live_children to the
# `[ -z "$live_child_ids" ] || return 0` guard and this goes red (three reads instead of one).
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') printf 'childlive\n' >> "$FAKE_DIR/child-reads"; cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'read\n' >> "$FAKE_DIR/show-reads"; cat "$FAKE_DIR/show" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
rm -f "$FAKE_DIR/child-live"
printf '{"assignee":{"member":"alpha"}}\n' > "$FAKE_DIR/show"
: > "$FAKE_DIR/child-reads"; : > "$FAKE_DIR/show-reads"
make_locks 0
board_live 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_eq "$(wc -l < "$FAKE_DIR/child-reads" | tr -d ' ')" '1' 'case14b: empty child list is read once per sweep'
assert_eq "$(wc -l < "$FAKE_DIR/show-reads" | tr -d ' ')" '3' 'case14b: every eligible ticket still probes progress once'
# Restore the original stubs for the cases below.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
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
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" 'already running' 'lock contention exits as a non-failure skip'
assert_eq "$(ls "$TEST_TMP" | wc -l | tr -d ' ')" "$tmp_before" 'contention exit leaks no temp files'
exec 8>&-
# Queue exclusions are based on the queue rows, including an unfinished child.
make_locks 0
cat > "$FAKE_DIR/queue" <<'QUEUE'
[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","task_class":"subagent","title":"subagent","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","task_class":"chat","title":"chat","refill_ok":true},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","title":"-- bad","refill_ok":true},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"open","title":"Escalation: template","refill_ok":true},{"task_id":"01EEEEEEEEEEEEEEEEEEEEEEEE","state":"queued","title":"wait","wait_opened_at_ms":1,"waiting_on":"task:01AAAAAAAAAAAAAAAAAAAAAAAA","refill_ok":true},{"task_id":"01FFFFFFFFFFFFFFFFFFFFFFFF","state":"open","title":"failed","comments":[{"text":"[fail: engine]"}],"refill_ok":true},{"task_id":"01GGGGGGGGGGGGGGGGGGGGGGGG","state":"open","title":"parent","refill_ok":true},{"task_id":"01HHHHHHHHHHHHHHHHHHHHHHHH","state":"running","parent_task_id":"01GGGGGGGGGGGGGGGGGGGGGGGG","title":"child","refill_ok":true},{"task_id":"01JJJJJJJJJJJJJJJJJJJJJJJJ","state":"open","title":"normal one","refill_ok":true},{"task_id":"01KKKKKKKKKKKKKKKKKKKKKKKK","state":"open","title":"normal two","refill_ok":true},{"task_id":"01NNNNNNNNNNNNNNNNNNNNNNNN","state":"open","title":"umbrella parent","refill_ok":true},{"task_id":"01MMMMMMMMMMMMMMMMMMMMMMMM","state":"done","parent_task_id":"01NNNNNNNNNNNNNNNNNNNNNNNN","title":"umbrella child","refill_ok":true},{"task_id":"01PPPPPPPPPPPPPPPPPPPPPPPP","state":"task_accepted","title":"normal P","refill_ok":true},{"task_id":"01QQQQQQQQQQQQQQQQQQQQQQQQ","state":"accepted","title":"normal Q","refill_ok":true},{"task_id":"01RRRRRRRRRRRRRRRRRRRRRRRR","state":"result_reported","title":"normal R","refill_ok":true}]
QUEUE
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":6' 'parents and normal tickets remain startable'
assert_contains "$out" '"max_start_per_round":2' 'default round cap is two'
for reason in no_title escalation_template wait_expired last_fail; do
  assert_contains "$out" "\"reason\":\"$reason\"" "queue exclusion $reason"
done
assert_not_contains "$out" '"reason":"umbrella"' 'parent with completed child is eligible'
assert_not_contains "$out" '"reason":"open_child"' 'parent with running child is eligible'
# ---- refused admission: the ticket was not started, so the next round may still start it ----
# 2026-12-31: one refused water-level round recorded the version as failed; every later round then read it as settled.
NS_DIR="$TEST_TMP/not-started"; mkdir -p "$NS_DIR"
NS_TICKET=01NNNNNNNNNNNNNNNNNNNNNNNN
for f in queue locks board; do cp "$FAKE_DIR/$f" "$NS_DIR/$f.keep"; done
cp -r "$AUTOPILOT_STATE_DIR" "$NS_DIR/state"
printf '%s\n' "[{\"task_id\":\"$NS_TICKET\",\"state\":\"queued\",\"size\":\"S\",\"title\":\"refused once\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
make_locks 0; board_live 0
printf '#!/usr/bin/env bash\necho "refill: skip task=x reason=merged_check_unreadable"\necho "TARGET_NOT_STARTED reason=no_eligible"\n' > "$NS_DIR/refuse"; chmod +x "$NS_DIR/refuse"
ns_sweep() { AUTOPILOT_STATE_DIR="$NS_DIR/state" REFILL_SWEEP_REFILL_SH="$1" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json 2>&1; }
out="$(ns_sweep "$NS_DIR/refuse")"
assert_contains "$out" "no start task=$NS_TICKET" 'not-started: the first round is refused'
assert_contains "$out" 'reason=merged_check_unreadable' 'not-started: the refusal names its reason'
out="$(ns_sweep "$FAKE_DIR/refill")"
assert_not_contains "$out" '"reason":"settled"' 'not-started: a refused ticket is not settled'
assert_contains "$out" "started task=$NS_TICKET" 'not-started: the next round starts it'
for f in queue locks board; do cp "$NS_DIR/$f.keep" "$FAKE_DIR/$f"; done
# ---- queued candidacy (PM 01MA0PMT7K point 4): task_requeue returns a ticket to `queued`, and the
# sweep must pick it up alongside `open` in the same P0/P1/oldest order. The assignee read already
# returns every state, so no separate queued-by-state query exists — only the candidate filter and
# the queue_claimed guard change. Negative control: restore `state !== "open"` and the unclaimed
# queued ticket leaves the candidates (case A goes red); remove the queue_claimed guard and the
# claimed ticket enters the candidates (case B goes red).
QUEUED_PICK="01QQQQQQQQQQQQQQQQQQQQQQQQ"     # queued, unclaimed -> a candidate
OPEN_PICK="01PPPPPPPPPPPPPPPPPPPPPPPP"        # open, lower priority, for coexistence
QUEUED_CLAIMED="01RRRRRRRRRRRRRRRRRRRRRRRR"   # queued, queue_claimed -> rejected
printf 'process.exit(0);\n' > "$FAKE_DIR/check.js"
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
rm -f "$FAKE_DIR/child-live" "$FAKE_DIR/show"
rm -f "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS"/*.manifest.json 2>/dev/null
make_locks 0
board_live 0
# A. an unclaimed queued ticket is a candidate, counted startable, ordered by priority before the
#    lower-priority open ticket.
printf '%s\n' "[{\"task_id\":\"$QUEUED_PICK\",\"state\":\"queued\",\"priority\":\"P0\",\"title\":\"queued-pick\",\"refill_ok\":true},{\"task_id\":\"$OPEN_PICK\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"open-pick\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":2' 'caseQ: queued and open are both startable'
assert_contains "$out" '"title":"queued-pick"' 'caseQ: queued ticket appears in candidates'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out" "$QUEUED_PICK"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'caseQ: unclaimed queued ticket is a candidate'
fi
# B. a queued ticket the queue already claimed is out, named by the queue_claimed reason, not a
#    generic skip. The guard is the ONLY thing keeping it out, so this case is the negative control.
printf '%s\n' "[{\"task_id\":\"$QUEUED_CLAIMED\",\"state\":\"queued\",\"queue_claimed\":true,\"priority\":\"P0\",\"title\":\"queued-claimed\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":0' 'caseQ: claimed queued ticket is not startable'
assert_contains "$out" '"reason":"queue_claimed"' 'caseQ: claimed queued ticket reports queue_claimed'
assert_not_contains "$out" '"title":"queued-claimed"' 'caseQ: claimed queued ticket is not a candidate'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$QUEUED_CLAIMED"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'caseQ: claimed queued ticket leaves the candidates'
fi
# caseW. The object shape of waiting_on: fleet stores it as an object, and a requeued ticket
# carries an emptied wait object. The retired String() check read String({}) as "[object Object]"
# and stranded every requeued ticket. Negative control: restore the retired String() check and
# caseW-A goes red (the emptied object is misread as a present wait).
W_WAIT_OBJ="01WWWWWWWWWWWWWWWWWWWWWWWW"   # queued, waiting_on:{} -> a candidate
W_WAIT_REAL="01VVVVVVVVVVVVVVVVVVVVVVVV"  # open, waiting_on:{kind,target} -> rejected
printf '%s\n' "[{\"task_id\":\"$W_WAIT_OBJ\",\"state\":\"queued\",\"waiting_on\":{},\"priority\":\"P0\",\"title\":\"queued-wait-obj\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":1' 'caseW: queued ticket with emptied wait object is startable'
assert_contains "$out" '"title":"queued-wait-obj"' 'caseW: queued ticket appears in candidates'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out" "$W_WAIT_OBJ"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'caseW: queued ticket with emptied wait object is a candidate'
fi
printf '%s\n' "[{\"task_id\":\"$W_WAIT_REAL\",\"state\":\"open\",\"waiting_on\":{\"kind\":\"task\",\"target\":\"$W_WAIT_OBJ\"},\"priority\":\"P0\",\"title\":\"open-wait-real\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":0' 'caseW: open ticket with real wait object is not startable'
assert_contains "$out" '"reason":"waiting_on"' 'caseW: open ticket with real wait object reports waiting_on'
assert_not_contains "$out" '"title":"open-wait-real"' 'caseW: open ticket with real wait object is not a candidate'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$W_WAIT_REAL"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'caseW: open ticket with real wait object leaves the candidates'
fi
# caseX (Fleet-Task 01MA3NH4YPFTAHZJJ40EMV91EA): the 不可派 classes are NAMED skips, never silent
# drops. A ticket in state=waiting and a 不可派 intake ticket (title tag, no implementation
# content) each leave the candidates WITH a reason; a requeued ticket carrying an EMPTIED wait
# object stays a candidate. Negative controls: removing the state check makes the waiting ticket
# fall through unnamed; removing the marker check lets the intake ticket reach the candidates.
X_WAITING="01SSSSSSSSSSSSSSSSSSSSSSSS"        # state=waiting -> state_waiting
X_INTAKE="01TTTTTTTTTTTTTTTTTTTTTTTT"         # open, title carries 不可派 -> not_dispatchable
X_REQUEUED="01YYYYYYYYYYYYYYYYYYYYYYYY"       # open, waiting_on:{} -> a candidate (U is excluded from Crockford base32; Y is valid)
X_QUEUED_MARKED="01ZZZZZZZZZZZZZZZZZZZZZZZZ"  # queued + 不可派 title -> not_dispatchable (requeue clears the wait, not the marker)
printf '%s\n' "[{\"task_id\":\"$X_WAITING\",\"state\":\"waiting\",\"priority\":\"P0\",\"title\":\"parked\",\"refill_ok\":true},{\"task_id\":\"$X_INTAKE\",\"state\":\"open\",\"priority\":\"P0\",\"title\":\"長期用量收件 不可派\",\"refill_ok\":true},{\"task_id\":\"$X_REQUEUED\",\"state\":\"open\",\"waiting_on\":{},\"priority\":\"P1\",\"title\":\"requeued empty wait\",\"refill_ok\":true},{\"task_id\":\"$X_QUEUED_MARKED\",\"state\":\"queued\",\"priority\":\"P0\",\"title\":\"長期用量收件 不可派\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":1' 'caseX: only the requeued ticket stays startable'
assert_contains "$out" '"reason":"state_waiting"' 'caseX: the waiting ticket is NAMED state_waiting'
assert_contains "$out" '"reason":"not_dispatchable"' 'caseX: the 不可派 intake ticket is NAMED not_dispatchable'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$X_WAITING"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'caseX: the waiting ticket leaves the candidates'
fi
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$X_INTAKE"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'caseX: the 不可派 intake ticket leaves the candidates'
fi
# The queued row carrying the marker is refused too: task_requeue clears a WAIT, never the
# 不可派 marker, and a queued row is pickable — so only the marker check keeps it out.
if node -e 'const j=JSON.parse(process.argv[1]); const p=(j.reasons||[]).find(x=>x.id===process.argv[2]); process.exit(p && p.reason==="not_dispatchable" ? 0 : 1)' "$out" "$X_QUEUED_MARKED"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'caseX: a queued ticket marked 不可派 is NAMED not_dispatchable, not re-picked'
fi
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$X_QUEUED_MARKED"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'caseX: a queued ticket marked 不可派 leaves the candidates'
fi
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out" "$X_REQUEUED"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'caseX: an EMPTIED wait is not a wait — the requeued ticket stays a candidate'
fi
# Non-pickable tickets must not pollute the skip reasons, even if marked or waiting.
printf '%s\n' '[{"task_id":"01NNNNNNNNNNNNNNNNNNNNNNNN","state":"accepted","title":"不可派","waiting_on":"dependency","refill_ok":true}]' > "$FAKE_DIR/queue"
out_nonpick="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_not_contains "$out_nonpick" '"reason":"not_dispatchable"' 'caseX: accepted marker has no skip reason'
assert_not_contains "$out_nonpick" '"reason":"waiting_on"' 'caseX: accepted wait has no skip reason'
# Restore the caseX fixture for both mutants.
printf '%s\n' "[{\"task_id\":\"$X_WAITING\",\"state\":\"waiting\",\"priority\":\"P0\",\"title\":\"parked\",\"refill_ok\":true},{\"task_id\":\"$X_INTAKE\",\"state\":\"open\",\"priority\":\"P0\",\"title\":\"長期用量收件 不可派\",\"refill_ok\":true},{\"task_id\":\"$X_REQUEUED\",\"state\":\"open\",\"waiting_on\":{},\"priority\":\"P1\",\"title\":\"requeued empty wait\",\"refill_ok\":true},{\"task_id\":\"$X_QUEUED_MARKED\",\"state\":\"queued\",\"priority\":\"P0\",\"title\":\"長期用量收件 不可派\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
# Negative controls A and B now break the SHARED module (scripts/lib/dispatch-eligibility.js)
# in a scratch copy and point the sweep at it via REFILL_SWEEP_ELIGIBILITY_JS: the sweep's
# own text carries no check anymore, so the mutant must live in the module both entries
# read. Each mutant must still produce nonempty valid JSON.
ELIG_JS="$REPO_ROOT/scripts/lib/dispatch-eligibility.js"
MUT_ELIG="$TEST_TMP/dispatch-eligibility-mutant.js"
trap 'cleanup_test_tmp' EXIT
# A: the state check is the only thing naming the waiting ticket. Remove it and the
# ticket falls through unnamed (its state is not open/queued, so it is still dropped,
# but silently — the reasons list loses state_waiting).
sed_mutant "$ELIG_JS" "$MUT_ELIG" "s|if (state === 'waiting') {|if (false) {|"
if cmp -s "$ELIG_JS" "$MUT_ELIG"; then
  fail 'caseX: state mutant identical to the real module (mutation anchor missed)'
else
  out_mut="$(REFILL_SWEEP_ELIGIBILITY_JS="$MUT_ELIG" bash "$SCRIPT" --seat alpha --dry-run)"
  if [ -n "$out_mut" ] && node -e 'JSON.parse(process.argv[1])' "$out_mut"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail 'caseX mutant A: output must be nonempty valid JSON'
  fi
  assert_not_contains "$out_mut" '"reason":"state_waiting"' 'caseX mutant A: the waiting ticket is no longer named'
  assert_contains "$out_mut" '"startable":1' 'caseX mutant A: startable count unchanged (the ticket is dropped silently)'
fi
# B: the marker check is the only thing keeping the intake tickets out. Remove it and
# both marked tickets reach the candidates (the open one and the queued one).
sed_mutant "$ELIG_JS" "$MUT_ELIG" "s|if (notDispatchable(row)) return { ok: false, reason: 'not_dispatchable' }|if (false) return { ok: false, reason: 'not_dispatchable' }|"
if cmp -s "$ELIG_JS" "$MUT_ELIG"; then
  fail 'caseX: marker mutant identical to the real module (mutation anchor missed)'
else
  out_mut="$(REFILL_SWEEP_ELIGIBILITY_JS="$MUT_ELIG" bash "$SCRIPT" --seat alpha --dry-run)"
  if [ -n "$out_mut" ] && node -e 'JSON.parse(process.argv[1])' "$out_mut"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail 'caseX mutant B: output must be nonempty valid JSON'
  fi
  assert_not_contains "$out_mut" '"reason":"not_dispatchable"' 'caseX mutant B: the intake ticket is no longer named'
  assert_contains "$out_mut" '"startable":3' 'caseX mutant B: both marked tickets reach the candidates (1 -> 3)'
  if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out_mut" "$X_QUEUED_MARKED"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail 'caseX mutant B: queued marked ticket reaches the candidates when marker check is gone'
  fi
  if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out_mut" "$X_INTAKE"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail 'caseX mutant B: the intake ticket reaches the candidates once the marker check is gone'
  fi
fi
rm -f "$MUT_ELIG"
# Restore the default open queue the later gateway cases expect.
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","title":"one","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","title":"two","refill_ok":true},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","title":"three","refill_ok":true}]' > "$FAKE_DIR/queue"
# Gateway capacity is independent of running state. The running rows carry a fresh
# last_progress_at: since the in-flight rework a state label alone is not a live run.
board_live 8
node -e 'const fs=require("fs"); const p=new Date().toISOString(); const rows=[]; for(let i=0;i<8;i++) rows.push({task_id:String(i).padStart(26,"0"),state:"running",waiting_on:"dependency",title:"running",refill_ok:true,last_progress_at:p}); for(let i=8;i<11;i++) rows.push({task_id:String(i).padStart(26,"0"),state:"open",title:"open",refill_ok:true}); fs.writeFileSync(process.argv[1],JSON.stringify(rows));' "$FAKE_DIR/queue"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run --max-per-seat 3)"
assert_contains "$out" '"running":8' 'running state consumes capacity'
assert_contains "$out" '"state_running":8' 'running state source counted'
assert_contains "$out" '"per_seat_cap":8' 'dry run reports seat cap'
assert_contains "$out" '"max_start_per_round":0' 'full seat reports zero round cap'
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"reason":"per_seat_cap"' 'running state blocks the fill'
assert_file_absent "$FAKE_DIR/refill-called" 'full running state seat never dispatches'
# One remaining gateway slot limits this round even with a higher override.
board_live 7
node -e 'const fs=require("fs"); const p=new Date().toISOString(); const rows=[]; for(let i=0;i<7;i++) rows.push({task_id:String(i).padStart(26,"0"),state:"running",title:"running",refill_ok:true,last_progress_at:p}); fs.writeFileSync(process.argv[1],JSON.stringify(rows));' "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run --max-per-seat 3)"
assert_contains "$out" '"max_start_per_round":1' 'round cap follows remaining seat capacity'
board_live 0
# Restore candidates for missing-map coverage.
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","title":"one","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","title":"two","refill_ok":true},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","title":"three","refill_ok":true}]' > "$FAKE_DIR/queue"
# A missing map can be resolved from the peer's repository.
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({members:[{member:"alpha",cwd:process.argv[2]}]}))' "$FAKE_DIR/peers" "$REPO_ROOT"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_not_contains "$out" 'no_seat_map' 'peer repository resolves missing map'
assert_file_absent "$FAKE_DIR/refill-called" 'peer-resolved map never dispatches'
rm -f "$FAKE_DIR/peers"
# A missing seat map must fail closed.
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"reason":"no_seat_map"' 'missing seat map is reported'
assert_contains "$out" '"startable":3' 'missing map still counts candidates'
assert_file_absent "$FAKE_DIR/refill-called" 'missing seat map never dispatches'
# Running labels with recent progress consume live capacity; unreadable board fails open.
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
node -e 'const fs=require("fs"); const p=new Date().toISOString(); const rows=[]; for(let i=0;i<15;i++) rows.push({task_id:String(i).padStart(26,"0"),state:"running",title:"running",refill_ok:true,last_progress_at:p}); rows.push({task_id:"01AAAAAAAAAAAAAAAAAAAAAAAA",state:"open",title:"candidate",refill_ok:true}); fs.writeFileSync(process.argv[1],JSON.stringify(rows));' "$FAKE_DIR/queue"
make_locks 0
board_live 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"running":15' 'live case: recent-progress running labels retained'
assert_contains "$out" '"live_source":"gateway"' 'live case: gateway source'
board_live 8
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"reason":"per_seat_cap"' 'live case: eight live blocks'
assert_file_absent "$FAKE_DIR/refill-called" 'live case: full gateway never dispatches'
printf '%s\n' invalid > "$FAKE_DIR/board"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"live_source":"unreadable"' 'live case: unreadable source'
# Unreadable gateway still respects eight real manifest sources.
cp "$FAKE_DIR/queue" "$FAKE_DIR/queue.saved"
node -e 'const fs=require("fs"), dir=process.argv[1], pid=Number(process.argv[2]), rows=[]; for(let i=0;i<8;i++){const id=String(i).padStart(26,"0"); rows.push({task_id:id,state:"open",title:"active",refill_ok:true}); fs.writeFileSync(`${dir}/live-${i}.manifest.json`,JSON.stringify({fleet_task:id,pid,ended_at:null}));} rows.push({task_id:"01AAAAAAAAAAAAAAAAAAAAAAAA",state:"open",title:"candidate",refill_ok:true}); fs.writeFileSync(process.argv[3],JSON.stringify(rows));' "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS" "$$" "$FAKE_DIR/queue"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"manifest":8' 'live case: eight manifests counted when gateway unreadable'
assert_contains "$out" '"live_source":"unreadable"' 'live case: manifest cap retains unreadable source'
assert_contains "$out" '"reason":"gateway_unreadable"' 'live case: eight manifests block when gateway unreadable (fail-closed, no digest fallback)'
assert_file_absent "$FAKE_DIR/refill-called" 'live case: unreadable gateway with eight manifests never dispatches'
rm -f "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS"/live-*.manifest.json
mv "$FAKE_DIR/queue.saved" "$FAKE_DIR/queue"
board_live 0
# ---- live_error: a crashing live read is surfaced, never swallowed into an empty seat -------------------------------
# The 2026-12-20 ctl incident: a live read aborted with `free(): invalid next size (normal)`
# (rc 134); the row said startable 0 / candidates 0 with no hint of why. After the fix the row
# carries live_error (command + rc + first stderr line), the crashed read's stdout is DISCARDED
# (a failed board read must not supply a misleading live count), and the candidates survive:
# with the board down but the seat queue readable, the task states and the digest-lock census
# still judge eligibility. Negative control: remove the crash-signature check from the board
# read (or the live_error key from the row) and these assertions go red; the healthy control
# below proves the normal row is untouched. The crash targets the board — the command that
# PRODUCES the live count — not the assignee read: crashing the assignee read only proves the
# queue_unreadable branch, which the pre-fix fixture wrongly asserted instead.
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
make_locks 1
# The board — the command that PRODUCES the live count — crashes natively: rc 134 and the
# incident's stderr line. Its stdout stays EMPTY (nothing for a failed read to keep).
cat > "$FAKE_DIR/board.js" <<'BOARD'
process.stderr.write('free(): invalid next size (normal)\n');
process.exit(134);
BOARD
# The seat queue stays readable and eligible: the three open tickets must still become
# candidates once the board is down.
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","title":"one","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","title":"two","refill_ok":true},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","title":"three","refill_ok":true}]' > "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run 2>"$TEST_TMP/live-err-stderr")"
assert_contains "$out" "\"live_error\":\"node $FAKE_DIR/board.js --json rc=134: free(): invalid next size (normal)\"" 'live_error: the crashed board read is named with rc and first stderr line'
assert_contains "$(cat "$TEST_TMP/live-err-stderr" 2>/dev/null)" 'free(): invalid next size (normal)' 'live_error: the crash line also reaches stderr'
assert_contains "$out" '"live_source":"unreadable"' 'live_error: the crashed board read leaves the source unreadable'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.live===0?0:1)' "$out"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'live_error: the crashed board stdout never supplies the live count'
fi
if node -e 'const j=JSON.parse(process.argv[1]); process.exit((j.startable>0 && j.candidates.length>0)?0:1)' "$out"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'live_error: readable task states still produce candidates while the board crashed'
fi
assert_contains "$out" '"digest_locks":1' 'live_error: the digest census still counts while the board read crashed'
assert_file_absent "$FAKE_DIR/refill-called" 'live_error: a dry run never dispatches'
# Restore the default board stub for the cases below.
cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
# Negative control: with the board read healthy again, the row is unchanged — no live_error key.
board_live 0
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_not_contains "$out" 'live_error' 'live_error: a healthy round carries no live_error key'
assert_contains "$out" '"startable":3' 'live_error: the healthy round still counts its candidates'
# ---- live_error round 2: the recorded line IS the crash line, never the file's first line --------------------------------
# Review 01MA8HYZGPG01RVYYJ25502X8A: both zero-exit crash branches detect the matching signature
# but their recorders reread the first stderr line, so a warning preceding an allocator abort hid
# the actual crash in live_error. The fix passes the MATCHED line to the recorder directly. The
# board exits 0 (the wrapped abort's rc is swallowed) with a benign warning first and the abort
# second: live_error must name the abort, and the misleading stdout must never supply the count.
# Negative control: revert the recorder to `head -n 1` of the stderr file and these assertions
# go red — the row would carry the warning line instead.
make_locks 0
cat > "$FAKE_DIR/board.js" <<'BOARD'
process.stdout.write('{"gateway":{"ok":true,"total_in_use":0},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}');
process.stderr.write('warning: skipping corrupted cache entry\n');
process.stderr.write('free(): invalid next size (normal)\n');
process.exit(0);
BOARD
out="$(bash "$SCRIPT" --seat alpha --dry-run 2>"$TEST_TMP/live-err2-stderr")"
assert_contains "$out" "\"live_error\":\"node $FAKE_DIR/board.js --json rc=0: free(): invalid next size (normal)\"" 'live_error2: the crash branch records the MATCHED line, not the first stderr line'
assert_not_contains "$out" 'skipping corrupted cache entry' 'live_error2: the preceding warning never becomes live_error'
assert_eq "$(grep -cF 'free(): invalid next size (normal)' "$TEST_TMP/live-err2-stderr" 2>/dev/null || true)" '1' 'live_error2: the crash line reaches stderr exactly once (no pre-walk replay)'
assert_eq "$(grep -cF "$FAKE_DIR/board.js --json" "$TEST_TMP/live-err2-stderr" 2>/dev/null || true)" '1' 'live_error2: exactly one board diagnostic line on stderr'
assert_contains "$out" '"live_source":"unreadable"' 'live_error2: the zero-exit crash still leaves the source unreadable'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.live===0?0:1)' "$out"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'live_error2: the misleading stdout of a crashed board never supplies the live count'
fi
# The same crash at rc != 0 with a warning first: the rc path records the first line too when no
# crash signature matches, but a MATCHING line wins over an earlier non-matching line.
cat > "$FAKE_DIR/board.js" <<'BOARD'
process.stderr.write('warning: gateway cache warmup skipped\n');
process.stderr.write('free(): invalid next size (normal)\n');
process.exit(134);
BOARD
out="$(bash "$SCRIPT" --seat alpha --dry-run 2>"$TEST_TMP/live-err3-stderr")"
assert_contains "$out" "\"live_error\":\"node $FAKE_DIR/board.js --json rc=134: free(): invalid next size (normal)\"" 'live_error3: the rc!=0 crash also records the MATCHED line over an earlier warning'
# ---- gateway failure: the extracted reason is the recorded line, never "no stderr" ---------------------------------------
# Review 01MA8HYZGPG01RVYYJ25502X8A: the gateway branch passed /dev/null to the recorder, so every
# gateway failure reported rc=0: no stderr and lost its cause. Negative control: pass /dev/null
# again (or drop the reason argument) and these assertions go red.
cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
printf '%s\n' '{"gateway":{"ok":false,"error":"gateway read failed: connection refused"},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0},{"seat":"ns/box/beta","gw_in_flight":0}]}' > "$FAKE_DIR/board"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run 2>"$TEST_TMP/gw-err-stderr")"
assert_contains "$out" '"live_error":"node '"$FAKE_DIR"'/board.js --json gateway rc=0: gateway read failed: connection refused"' 'gateway: the extracted reason is the recorded line'
assert_not_contains "$out" 'no stderr' 'gateway: a gateway failure never reports no stderr'
assert_eq "$(grep -c 'gateway' "$TEST_TMP/gw-err-stderr" 2>/dev/null || true)" '1' 'gateway: exactly one diagnostic line on stderr'
# ---- multiline gateway reason: one failure is ONE stderr line --------------------------------------------------------------
# Review 01MA8HYZGPG01RVYYJ25502X8A (multiline-gateway-error): a gateway error that wraps a
# subprocess failure with its stderr on the next line produced several stderr lines for ONE
# failure, breaking the exactly-once reporting. The extraction now normalizes CR/LF runs to
# spaces before recording. Negative control: drop the .replace(/[\r\n]+/g, " ") from the gateway
# extraction and these assertions go red (the reason splits across 3 stderr lines).
printf '%s\n' '{"gateway":{"ok":false,"error":"subprocess failed: gateway fetch\nstderr: curl: (7) Failed to connect\r\nsecond detail"},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0},{"seat":"ns/box/beta","gw_in_flight":0}]}' > "$FAKE_DIR/board"
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run 2>"$TEST_TMP/gw-ml-stderr")"
assert_contains "$out" '"live_error":"node '"$FAKE_DIR"'/board.js --json gateway rc=0: subprocess failed: gateway fetch stderr: curl: (7) Failed to connect second detail"' 'multiline gateway: the reason is recorded as ONE normalized line'
assert_not_contains "$out" 'connect\r\n' 'multiline gateway: no raw CRLF escape survives in live_error'
assert_eq "$(grep -cE 'gateway fetch|curl|second detail' "$TEST_TMP/gw-ml-stderr" 2>/dev/null || true)" '1' 'multiline gateway: the whole failure is ONE stderr line (old code split it into 3)'
assert_eq "$(grep -c 'gateway' "$TEST_TMP/gw-ml-stderr" 2>/dev/null || true)" '1' 'multiline gateway: exactly one gateway diagnostic on stderr'
# ---- overbroad crash signature: an ordinary warning is NOT a crash ----------------------------------------------------------
# Review 01MA8HYZGPG01RVYYJ25502X8A: the bare `corrupted` alternative classified "skipping
# corrupted cache entry" as a native crash, discarding valid board data. The board now exits 0
# with that warning and a healthy gateway payload: the read must be ACCEPTED (live_source
# gateway, no live_error, candidates intact). Negative control: restore the bare `corrupted`
# alternative and this block goes red — the read would be discarded as a crash.
printf '%s\n' '{"gateway":{"ok":true,"total_in_use":0},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0},{"seat":"ns/box/beta","gw_in_flight":0}]}' > "$FAKE_DIR/board"
cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stderr.write('warning: skipping corrupted cache entry\n');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
make_locks 0
out="$(bash "$SCRIPT" --seat alpha --dry-run 2>"$TEST_TMP/warn-err-stderr")"
assert_not_contains "$out" 'live_error' 'crash-sig: an ordinary cache warning is not a crash — no live_error'
assert_contains "$out" '"live_source":"gateway"' 'crash-sig: the healthy read is accepted despite the warning'
assert_contains "$out" '"startable":3' 'crash-sig: valid candidates survive a successful read with a warning'
assert_eq "$(grep -c 'live_error' "$TEST_TMP/warn-err-stderr" 2>/dev/null || true)" '0' 'crash-sig: the warning produces no live_error stderr line'
# Restore the plain default board stub for the cases below.
cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
# ---- combined error: a seat queue failure APPENDS to the inherited board diagnostic -------------------------------------------------
# Review 01MA8HYZGPG01RVYYJ25502X8A: record_seat_error replaced the inherited board diagnostic,
# so that seat's row lost the shared failure despite the every-row guarantee. Negative control:
# revert to plain assignment and the alpha row below goes red (the shared diagnostic gone).
printf '%s\n' '{"gateway":{"ok":true,"total_in_use":0},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0},{"seat":"ns/box/beta","gw_in_flight":0}]}' > "$FAKE_DIR/board"
cat > "$FAKE_DIR/board.js" <<'BOARD'
process.stderr.write('free(): invalid next size (normal)\n');
process.exit(134);
BOARD
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') [ "$3" = ns/box/alpha ] && { echo 'fleet: broken pipe' >&2; exit 2; } || cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
make_locks 0
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --dry-run 2>"$TEST_TMP/combined-err-stderr")"
alpha_row="$(printf '%s\n' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{for(const l of s.trim().split("\n")){try{const j=JSON.parse(l);if(j.seat==="ns/box/alpha"){console.log(j.live_error||"");}}catch{}}})')"
assert_contains "$alpha_row" 'fleet tasks --assignee ns/box/alpha --json rc=2: fleet: broken pipe' 'combined: the seat row carries its own queue diagnostic'
assert_contains "$alpha_row" 'shared board error: node '"$FAKE_DIR"'/board.js --json rc=134: free(): invalid next size (normal)' 'combined: the seat row KEEPS the inherited shared board diagnostic'
beta_row="$(printf '%s\n' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{for(const l of s.trim().split("\n")){try{const j=JSON.parse(l);if(j.seat==="ns/box/beta"){console.log(j.live_error||"");}}catch{}}})')"
assert_contains "$beta_row" 'node '"$FAKE_DIR"'/board.js --json rc=134: free(): invalid next size (normal)' 'combined: the healthy seat still carries the shared board diagnostic'
assert_not_contains "$beta_row" 'fleet: broken pipe' 'combined: one seat queue failure never leaks into another seat row'
# Review 01MA8HYZGPG01RVYYJ25502X8A (duplicate-board-diagnostic): with the board AND a seat queue
# both failing, record_seat_error printed the COMBINED value to stderr — the shared board
# diagnostic a SECOND time (once when recorded, once inside the seat line), breaking the
# exactly-once contract. stderr carries only the queue diagnostic; the combined value stays in
# the row JSON. Negative control: print $SEAT_LOCAL_ERROR to stderr again and both counts below
# go red (the board diagnostic appears 2x).
assert_eq "$(grep -cF 'free(): invalid next size (normal)' "$TEST_TMP/combined-err-stderr" 2>/dev/null || true)" '1' 'combined: the board diagnostic reaches stderr exactly once (never replayed by the seat line)'
assert_eq "$(grep -cF "$FAKE_DIR/board.js --json rc=134" "$TEST_TMP/combined-err-stderr" 2>/dev/null || true)" '1' 'combined: exactly ONE board diagnostic line on stderr'
assert_eq "$(grep -cF 'fleet: broken pipe' "$TEST_TMP/combined-err-stderr" 2>/dev/null || true)" '1' 'combined: the seat queue diagnostic reaches stderr exactly once'
# Restore the default fleet stub for the cases below.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
# The stuck case below expects the one-candidate queue (ticket A alone), the fixture the block
# above replaced with the three-ticket one: restore it before handing back to the suite.
node -e 'const fs=require("fs"); const rows=[]; for(let i=0;i<15;i++) rows.push({task_id:String(i).padStart(26,"0"),state:"running",title:"running",refill_ok:true}); rows.push({task_id:"01AAAAAAAAAAAAAAAAAAAAAAAA",state:"open",title:"candidate",refill_ok:true}); fs.writeFileSync(process.argv[1],JSON.stringify(rows));' "$FAKE_DIR/queue"
board_live 0
# The refill picker excludes a task after two identical failures; sweep must agree.
printf '%s\n' '{"task":"01AAAAAAAAAAAAAAAAAAAAAAAA","reason":"precondition_failed"}' '{"task":"01AAAAAAAAAAAAAAAAAAAAAAAA","reason":"precondition_failed"}' > "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":0' 'repeated failure is not startable'
assert_contains "$out" '"reason":"stuck_repeat_failure"' 'repeated failure is explained'
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
# ---- pinseat: a ticket named to another seat is not taken by this seat's refill ----------
# Fake fleet returns one queue=true ticket whose to/assignee is fleet-glm--claude while the
# sweep seat is alpha. Negative control on the old picker: the row is startable and a
# non-dry-run starts a refill. After the fix: startable 0, skip reason pinned_to_other_seat,
# refill-called absent. Named-to-this-seat and unnamed rows stay startable.
PIN_OTHER="01P1NTHERSEAT0000000000001"
PIN_SELF="01P1NSE1FSEAT0000000000001"
PIN_NONE="01P1NN0NESEAT0000000000001"
make_locks 0
: > "$FAKE_CALLS"
rm -f "$FAKE_DIR/refill-called"
printf '%s\n' "[{\"task_id\":\"$PIN_OTHER\",\"state\":\"queued\",\"queue\":true,\"to\":\"fleet-glm--claude\",\"assignee\":\"fleet-glm--claude\",\"priority\":\"P0\",\"title\":\"pinned-other\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run 2>"$TEST_TMP/pin-other-stderr")"
assert_contains "$out" '"startable":0' 'pinseat: other-seat queued ticket is not startable'
assert_contains "$out" '"reason":"pinned_to_other_seat"' 'pinseat: skip reason is pinned_to_other_seat'
assert_contains "$(cat "$TEST_TMP/pin-other-stderr" 2>/dev/null)" 'pinned_to_other_seat' 'pinseat: skip line names pinned_to_other_seat'
board_live 0
make_locks 0
: > "$FAKE_CALLS"
rm -f "$FAKE_DIR/refill-called"
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json 2>"$TEST_TMP/pin-other-run-stderr")"
assert_contains "$out" '"started":0' 'pinseat: other-seat ticket starts 0 refill runs'
assert_file_absent "$FAKE_DIR/refill-called" 'pinseat: other-seat ticket does not invoke dispatch-refill'
printf '%s\n' "[{\"task_id\":\"$PIN_SELF\",\"state\":\"queued\",\"queue\":true,\"to\":\"alpha\",\"assignee\":\"alpha\",\"priority\":\"P0\",\"title\":\"pinned-self\",\"refill_ok\":true},{\"task_id\":\"$PIN_NONE\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"unnamed\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
out="$(bash "$SCRIPT" --seat alpha --dry-run)"
assert_contains "$out" '"startable":2' 'pinseat: named-to-this-seat and unnamed tickets stay startable'
assert_contains "$out" '"title":"pinned-self"' 'pinseat: ticket named to this seat is a candidate'
assert_contains "$out" '"title":"unnamed"' 'pinseat: unnamed ticket is a candidate'
assert_not_contains "$out" 'pinned_to_other_seat' 'pinseat: own-seat and unnamed tickets are not skipped as other-seat'
# Restore the plain default board stub (the combined-error case above left it crashing).
cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
# ---- digest census: ONE unreadable ticket is named and skipped, never the sweep ------------------------------
# PM 01MAAARC6R (hangar seat 01MA9YAXT5): the digest census aborted the WHOLE sweep (exit 3, no
# row at all) when one digest lock's `task show` failed. After the fix the unreadable ticket is
# named on stderr, skipped in the per-seat census, and the seat's dispatchable list prints.
# Negative control: restore `exit 3` on the unreadable read and every assertion in this block
# goes red (exit 3, empty stdout, no candidate).
CENSUS_TICKET=01AAAAAAAAAAAAAAAAAAAAAAAA
CENSUS_OK=01ZZZZZZZZZZZZZZZZZZZZZZZZ
make_locks 0
printf '%s\n' "[{\"task_id\":\"$CENSUS_TICKET\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"lock-unreadable\",\"refill_ok\":true},{\"task_id\":\"$CENSUS_OK\",\"state\":\"open\",\"priority\":\"P2\",\"title\":\"fine\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
printf '{"name":"digest:%s","state":"ACTIVE","holder":"other-courier"}\n' "$CENSUS_TICKET" > "$FAKE_DIR/locks"
cat > "$FAKE_DIR/fleet" <<FLEET
#!/usr/bin/env bash
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') cat "\$FAKE_DIR/locks" ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') case "\$3" in
    $CENSUS_TICKET) echo 'fleet: task store timeout' >&2; exit 1 ;;
    *) printf '{"assignee":{"member":"alpha"}}\n' ;;
  esac ;;
  'tasks --assignee') cat "\$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>"$TEST_TMP/census-stderr")"
census_rc=$?
assert_eq "$census_rc" '0' 'census-unreadable: the sweep exits 0 with one unreadable digest ticket'
assert_contains "$(cat "$TEST_TMP/census-stderr" 2>/dev/null)" "task $CENSUS_TICKET unreadable" 'census-unreadable: stderr names the unreadable ticket'
assert_contains "$out" '"seat":"ns/box/alpha"' 'census-unreadable: the seat row still prints'
assert_contains "$out" "\"id\":\"$CENSUS_OK\"" 'census-unreadable: the readable ticket stays a dispatchable candidate'
# The unreadable lock still occupies a machine slot: the census counts it (fail-closed census).
printf '%s\n' "[{\"task_id\":\"$CENSUS_TICKET\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"lock-unreadable\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
board_live 1
out="$(AUTOPILOT_REFILL_MACHINE_CAP=1 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run)"
assert_contains "$out" '"reason":"machine_cap"' 'census-unreadable: machine cap at gateway total_in_use 1'
# Restore the default fleet stub for the cases below.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
# Restore the default open queue the later cases expect.
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","title":"one","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","title":"two","refill_ok":true},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","title":"three","refill_ok":true}]' > "$FAKE_DIR/queue"
# ---- segment (4): a >300KB explicit-out queue exits early with one node child and no scan ----
# Old argv delivery hit E2BIG on a real-sized queue and fell back to the full scan. The
# fake fleet logs every call; the board and git wrappers log any scan. Default-on
# (01MATKAC9X5G9PBB9PMWDXQ44C): unmarked rows are eligible, so the early exit
# fires only when every row is an explicit out (refill_ok:false here):
# no task show, no approvals, no lock/board/git scan. (A missing list no
# longer early-exits: see the prescan-missing-show-only case below.)
LQ_DIR="$TEST_TMP/large-queue"; mkdir -p "$LQ_DIR/gitbin" "$LQ_DIR/refill-ok.tsv"
export AUTOPILOT_REFILL_OK_FILE="$LQ_DIR/refill-ok.tsv"
node -e '
  const fs = require("fs");
  const rows = [];
  const title = "large queue row without any marker field ".repeat(5);
  for (let i = 0; i < 2200; i++) {
    const id = ("01" + String(i).padStart(24, "0")).slice(0, 26);
    rows.push({ task_id: id, state: "open", priority: "P2", title, refill_ok: false, created_at: "2026-12-20T00:00:00Z" });
  }
  fs.writeFileSync(process.argv[1], JSON.stringify(rows));
' "$LQ_DIR/queue"
[ "$(wc -c < "$LQ_DIR/queue")" -gt 307200 ] || fail 'large queue: fixture is over 300KB'
: > "$LQ_DIR/fleet-calls"; rm -f "$LQ_DIR/git-calls" "$LQ_DIR/board-calls"
cat > "$LQ_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$LQ_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'task list') exit 1 ;;
  'tasks --assignee') cat "$LQ_DIR/queue" ;;
  'lock list') echo '[]' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'peers --json') printf '[]\n' ;;
  'task show') printf '{"title":"unexpected show"}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 0 ;;
esac
FLEET
chmod +x "$LQ_DIR/fleet"
cat > "$LQ_DIR/board.js" <<'BOARD'
const fs = require('fs');
fs.appendFileSync(process.env.LQ_DIR + '/board-calls', 'called\n');
process.stdout.write('{"gateway":{"ok":true,"total_in_use":0},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}\n');
BOARD
cat > "$LQ_DIR/gitbin/git" <<GIT
#!/usr/bin/env bash
# git_env_sanitize's own \`rev-parse --local-env-vars\` probe is not a worktree
# scan; keep it out of the log so the early-exit assertions still mean "no scan".
[ "\$# \$1 \$2" = "2 rev-parse --local-env-vars" ] || printf '%s\n' "\$*" >> "$LQ_DIR/git-calls"
exec /usr/bin/git "\$@"
GIT
chmod +x "$LQ_DIR/gitbin/git"
export LQ_DIR
lq_run() { # <script> -> stdout, stderr to $LQ_DIR/stderr
  PATH="$LQ_DIR/gitbin:$PATH" AUTOPILOT_FLEET_BIN="$LQ_DIR/fleet" \
    REFILL_SWEEP_BOARD_JS="$LQ_DIR/board.js" REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js" \
    REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill" \
    bash "$1" --repo-root "$REPO_ROOT" --seat alpha --dry-run --json 2>"$LQ_DIR/stderr"
}
out="$(lq_run "$SCRIPT")"; lq_rc=$?
assert_eq "$lq_rc" '0' 'large queue: exits 0'
assert_contains "$out" '"no_scan":true' 'large queue: early-exit row says no scan'
assert_contains "$out" '"reason":"no_refill_optin"' 'large queue: early-exit reason is no_refill_optin'
assert_contains "$out" '"no_refill_optin_skipped":2200' 'large queue: every explicit-out row is counted'
assert_contains "$(cat "$LQ_DIR/stderr")" '名下 2200 張都標了不要自動開' 'large queue: the idle line says why nothing started'
assert_contains "$(cat "$LQ_DIR/stderr")" 'alpha no opted-in tickets' 'large queue: the idle line names the seat'
assert_eq "$(grep -c 'task show' "$LQ_DIR/fleet-calls" 2>/dev/null || true)" '0' 'large queue: no task show on the early exit'
assert_eq "$(grep -c 'task approvals' "$LQ_DIR/fleet-calls" 2>/dev/null || true)" '0' 'large queue: no approvals on the early exit'
assert_eq "$(grep -c 'lock list' "$LQ_DIR/fleet-calls" 2>/dev/null || true)" '0' 'large queue: no lock census scan'
assert_eq "$(grep -c 'child live' "$LQ_DIR/fleet-calls" 2>/dev/null || true)" '0' 'large queue: no child/progress scan'
assert_file_absent "$LQ_DIR/board-calls" 'large queue: no board scan'
assert_file_absent "$LQ_DIR/git-calls" 'large queue: no worktree/git scan'
if [ -x /usr/bin/time ]; then
  /usr/bin/time -f '%U %S' -o "$LQ_DIR/cpu" bash -c 'PATH="'"$LQ_DIR"'/gitbin:$PATH" AUTOPILOT_FLEET_BIN="'"$LQ_DIR"'/fleet" REFILL_SWEEP_BOARD_JS="'"$LQ_DIR"'/board.js" REFILL_SWEEP_CHECK_MERGED_JS="'"$FAKE_DIR"'/check.js" REFILL_SWEEP_REFILL_SH="'"$FAKE_DIR"'/refill" bash "'"$SCRIPT"'" --repo-root "'"$REPO_ROOT"'" --seat alpha --dry-run --json >/dev/null 2>/dev/null' || true
  lq_cpu="$(awk '{print $1+$2}' "$LQ_DIR/cpu" 2>/dev/null || echo 9)"
  awk -v v="$lq_cpu" 'BEGIN { exit (v < 2.0) ? 0 : 1 }' || fail "large queue: user+sys CPU ${lq_cpu}s is not under 2s"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
# Negative control: neutralize the early exit — the full scan must run (lock/board/git).
LQ_MUT="$LQ_DIR/mutant"; mkdir -p "$LQ_MUT"
cp "$SCRIPT" "$LQ_MUT/refill-sweep.sh"
ln -s "$REPO_ROOT/scripts/lib" "$LQ_MUT/lib"
python3 -c "
s = open('$LQ_MUT/refill-sweep.sh').read()
old = 'if [ \"\$_prescan_rc\" -eq 10 ]; then'
assert old in s
s = s.replace(old, 'if false; then')
open('$LQ_MUT/refill-sweep.sh', 'w').write(s)
"
: > "$LQ_DIR/fleet-calls"; rm -f "$LQ_DIR/git-calls" "$LQ_DIR/board-calls"
mut_lq="$(lq_run "$LQ_MUT/refill-sweep.sh")"
assert_not_contains "$mut_lq" '"no_scan":true' 'large queue NEG: removing the early exit does the full scan'
mut_scan=0
[ -s "$LQ_DIR/board-calls" ] && mut_scan=1
[ -s "$LQ_DIR/git-calls" ] && mut_scan=1
grep -q 'lock list' "$LQ_DIR/fleet-calls" 2>/dev/null && mut_scan=1
assert_eq "$mut_scan" '1' 'large queue NEG: lock/board/git scan runs without the early exit'
# Negative control for the old write: pass the whole queue JSON as an argv argument again.
# The >300KB argv hits E2BIG, the prescan falls back to the full scan, and the early row is gone.
LQ_OLD="$LQ_DIR/old-argv"; mkdir -p "$LQ_OLD"
cp "$SCRIPT" "$LQ_OLD/refill-sweep.sh"
ln -s "$REPO_ROOT/scripts/lib" "$LQ_OLD/lib"
python3 - "$LQ_OLD/refill-sweep.sh" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
old = 'queue_file="$(refill_json_spill seat-prescan "$queue_text")" || return 1'
assert old in s
s = s.replace(old, 'queue_file="$queue_text"')
open(p, 'w').write(s)
PY
: > "$LQ_DIR/fleet-calls"; rm -f "$LQ_DIR/git-calls" "$LQ_DIR/board-calls"
old_lq="$(lq_run "$LQ_OLD/refill-sweep.sh")"
assert_not_contains "$old_lq" '"no_scan":true' 'large queue OLD NEG: argv delivery hits E2BIG and does not exit early'
old_scan=0
[ -s "$LQ_DIR/board-calls" ] && old_scan=1
[ -s "$LQ_DIR/git-calls" ] && old_scan=1
grep -q 'lock list' "$LQ_DIR/fleet-calls" 2>/dev/null && old_scan=1
assert_eq "$old_scan" '1' 'large queue OLD NEG: argv E2BIG falls back to the full scan'
unset AUTOPILOT_REFILL_OK_FILE

# ---- opt-in absent: an unmarked row that says 不要自動開 is not a candidate ----
# Default-on (01MATKAC9X5G9PBB9PMWDXQ44C): a row with no refill_ok field and no
# list entry is eligible UNLESS the ticket itself says not to auto-open. This
# small queue carries one such ticket (deny text in the title): --dry-run must
# keep it out of the candidates and never dispatch it.
# Negative controls mutate copies of the lib (never the originals), like the
# large-queue OLD NEG above: A disables the deny regex; B disables the deny
# gate in eligibility. Each control must put the ticket into the candidates,
# so the positive assertion above would fail.
OPTIN_TICKET=01MAF66Q4AGGJJN8P9SA8T8MFG
OPTIN_DIR="$TEST_TMP/optin-absent"
mkdir -p "$OPTIN_DIR"
rm -f "$OPTIN_DIR/refill-ok.tsv"
make_locks 0
board_live 0
printf '%s\n' "[{\"task_id\":\"$OPTIN_TICKET\",\"state\":\"open\",\"priority\":\"P1\",\"size\":\"S\",\"title\":\"no opt-in field ticket 不要自動開\"}]" > "$FAKE_DIR/queue"
optin_run() { # <script> -> stdout
  AUTOPILOT_REFILL_OK_FILE="$OPTIN_DIR/refill-ok.tsv" \
    REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js" \
    REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js" \
    REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill" \
    bash "$1" --repo-root "$REPO_ROOT" --seat alpha --dry-run --json 2>"$OPTIN_DIR/stderr"
}
optin_copy() { # <dir> — scratch copy of the sweep script + the lib files it reads
  mkdir -p "$1/lib"
  cp "$SCRIPT" "$1/refill-sweep.sh"
  cp "$REPO_ROOT/scripts/lib/dispatch-eligibility.js" "$1/lib/dispatch-eligibility.js"
  cp "$REPO_ROOT/scripts/lib/dispatch-skip.js" "$1/lib/dispatch-skip.js"
  cp "$REPO_ROOT/scripts/lib/refill-pick-skip.js" "$1/lib/refill-pick-skip.js"
  cp "$REPO_ROOT/scripts/lib/refill-optin.js" "$1/lib/refill-optin.js"
  cp "$REPO_ROOT/scripts/lib/refill-defaults.json" "$1/lib/refill-defaults.json"
  cp "$REPO_ROOT/scripts/lib/state-dir.js" "$1/lib/state-dir.js"
  cp "$REPO_ROOT/scripts/lib/dispatch-config.js" "$1/lib/dispatch-config.js"
}
out="$(optin_run "$SCRIPT")"; optin_rc=$?
assert_eq "$optin_rc" '0' 'optin-absent: dry run exits 0'
# An unmarked row is counted as marked by the prescan (default-on), so the
# sweep proceeds to the eligibility check, which refuses it because the
# ticket says 不要自動開 — the seat is no longer early-exited.
assert_not_contains "$out" '"no_scan":true' 'optin-absent: unmarked row proceeds to the eligibility check'
assert_contains "$out" "\"id\":\"$OPTIN_TICKET\",\"reason\":\"no_refill_optin\"" 'optin-absent: unmarked ticket saying 不要自動開 is refused'
assert_contains "$out" "\"detail\":\"auto_open_denied\"" 'optin-absent: the no_refill_optin reason carries the diagnosis'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$OPTIN_TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'optin-absent: a ticket saying 不要自動開 stays out of the candidates'
fi
assert_file_absent "$FAKE_DIR/refill-called" 'optin-absent: the 不要自動開 ticket is never dispatched'
# Control A: the deny regex never matches.
MUT_OPTIN_A="$OPTIN_DIR/mutant-a"
optin_copy "$MUT_OPTIN_A"
python3 - "$MUT_OPTIN_A/lib/refill-optin.js" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
old = "  return AUTO_OPEN_DENY_RE.test(textOf(row) + '\\n' + textOf(shown))"
new = "  return false"
assert old in s
s = s.replace(old, new)
open(p, 'w').write(s)
PY
if cmp -s "$REPO_ROOT/scripts/lib/refill-optin.js" "$MUT_OPTIN_A/lib/refill-optin.js"; then
  fail 'optin-absent mutant A: opt-in copy identical to the real module (mutation anchor missed)'
else
  out_mut_a="$(optin_run "$MUT_OPTIN_A/refill-sweep.sh")"
  assert_contains "$out_mut_a" '"startable":1' 'optin-absent mutant A: deny regex disabled reaches the candidates'
  if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out_mut_a" "$OPTIN_TICKET"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail 'optin-absent mutant A: the 不要自動開 ticket is a candidate when the deny regex is disabled'
  fi
fi
# Control B: the deny gate in eligibility is removed entirely.
MUT_OPTIN_B="$OPTIN_DIR/mutant-b"
optin_copy "$MUT_OPTIN_B"
python3 - "$MUT_OPTIN_B/lib/dispatch-eligibility.js" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
old = "    if (isAutoOpenDenied(row, shown)) {"
new = "    if (false) {"
assert old in s
s = s.replace(old, new)
open(p, 'w').write(s)
PY
if cmp -s "$REPO_ROOT/scripts/lib/dispatch-eligibility.js" "$MUT_OPTIN_B/lib/dispatch-eligibility.js"; then
  fail 'optin-absent mutant B: copy identical to the original (mutation anchor missed)'
else
  out_mut_b="$(optin_run "$MUT_OPTIN_B/refill-sweep.sh")"
  assert_contains "$out_mut_b" '"startable":1' 'optin-absent mutant B: every unmarked row passes without the deny gate'
  if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out_mut_b" "$OPTIN_TICKET"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail 'optin-absent mutant B: the 不要自動開 ticket is a candidate once the deny gate is gone'
  fi
fi
# Restore the default open queue the later cases expect.
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","title":"one","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","title":"two","refill_ok":true},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","title":"three","refill_ok":true}]' > "$FAKE_DIR/queue"


# ---- prescan: an unmarked row whose cmd condition lives only in `task show` is not dropped ----
# The queue row carries no done_when; only the show row does. With a readable
# (existing, well-formed) list the prescan must let the row through to the
# eligibility check, which reads task show. Pre-fix the prescan early-exited
# (no_scan) because the queue row alone had no cmd evidence.
SHOWONLY_TICKET=01MAF66Q4AGGJJN8P9SA8T8MHG
SHOWONLY_DIR="$TEST_TMP/prescan-show-only"; mkdir -p "$SHOWONLY_DIR"
: > "$SHOWONLY_DIR/refill-ok.tsv"
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') cat "$FAKE_DIR/locks" ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task list') cat "$FAKE_DIR/queue" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task show') printf '{"title":"show-only cmd","state":"open","waiting_on":null,"done_when_items":[{"text":"cmd git log -1 =~ feature"}]}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
printf '%s\n' "[{\"task_id\":\"$SHOWONLY_TICKET\",\"state\":\"open\",\"priority\":\"P1\",\"size\":\"S\",\"title\":\"show-only cmd ticket\"}]" > "$FAKE_DIR/queue"
make_locks 0; board_live 0
out="$(AUTOPILOT_REFILL_OK_FILE="$SHOWONLY_DIR/refill-ok.tsv" REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js" REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js" REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run --json 2>"$SHOWONLY_DIR/stderr")"; showonly_rc=$?
assert_eq "$showonly_rc" '0' 'prescan-show-only: dry run exits 0'
assert_not_contains "$out" '"no_scan":true' 'prescan-show-only: readable list lets the unmarked row past the prescan'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out" "$SHOWONLY_TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'prescan-show-only: unmarked ticket with show-only cmd done_when reaches the candidates'
fi
# ---- prescan-missing-show-only: same, but the refill-ok.tsv does not exist ----
# A missing list is treated like a readable one: the unmarked queue row (no
# command of its own) is handed to the eligibility check, whose task show
# carries the cmd condition, so the ticket is a candidate. Pre-fix the
# prescan early-exited on `missing` unless the queue row itself had a cmd.
MISS_TICKET=01MAF66Q4AGGJJN8P9SA8T8MHH
MISS_DIR="$TEST_TMP/prescan-missing-show-only"; mkdir -p "$MISS_DIR"
rm -f "$MISS_DIR/refill-ok.tsv"
printf '%s\n' "[{\"task_id\":\"$MISS_TICKET\",\"state\":\"open\",\"priority\":\"P1\",\"size\":\"S\",\"title\":\"missing-list show-only cmd ticket\"}]" > "$FAKE_DIR/queue"
make_locks 0; board_live 0
out="$(AUTOPILOT_REFILL_OK_FILE="$MISS_DIR/refill-ok.tsv" REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js" REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js" REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run --json 2>"$MISS_DIR/stderr")"; miss_rc=$?
assert_eq "$miss_rc" '0' 'prescan-missing-show-only: dry run exits 0'
assert_not_contains "$out" '"no_scan":true' 'prescan-missing-show-only: missing list lets the unmarked row past the prescan'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out" "$MISS_TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'prescan-missing-show-only: unmarked ticket with show-only cmd done_when is a candidate when the list is missing'
fi
# Restore the default fleet stub for the cases below.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf 'called\n' >> "$FAKE_DIR/fleet-calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'peers --json') cat "${FAKE_DIR}/peers" 2>/dev/null || printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') [ -z "${WARN_LOCK:-}" ] || echo 'broker warning' >&2; cat "$FAKE_DIR/locks" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
# Restore the default open queue the later cases expect.
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","title":"one","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","title":"two","refill_ok":true},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","title":"three","refill_ok":true}]' > "$FAKE_DIR/queue"

# ---- opt-in live_service: a marked row without a body is checked through task show ----------------
# The sweep's seat_queue_rows used to skip task show (fetchBody:false), so a marked queue row whose
# body / done_when live_service keywords were never checked became a candidate. Old code stays red:
# no task show read, no live_service reason, and the ticket is listed as a candidate.
OPTSHOW_DIR="$TEST_TMP/optin-show"; mkdir -p "$OPTSHOW_DIR"
OPTSHOW_TICKET=01MAF6JC0RNHA6TMDY6MF16KKZ
printf '[{"task_id":"%s","state":"open","priority":"P1","title":"body-check","refill_ok":true}]
' "$OPTSHOW_TICKET" > "$OPTSHOW_DIR/queue"
cat > "$OPTSHOW_DIR/fleet" <<FLEET
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$OPTSHOW_DIR/fleet-calls"
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') printf '[]\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"title":"body-check","state":"open","waiting_on":null,"refill_ok":true,"body":"重啟後讀回"}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  'tasks --assignee') cat "$OPTSHOW_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$OPTSHOW_DIR/fleet"
make_locks 0
board_live 0
: > "$OPTSHOW_DIR/fleet-calls"
out="$(AUTOPILOT_REFILL_OK_FILE="$OPTSHOW_DIR/refill-ok.tsv" \
  AUTOPILOT_FLEET_BIN="$OPTSHOW_DIR/fleet" \
  REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js" \
  REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js" \
  REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill" \
  bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run --json 2>"$OPTSHOW_DIR/stderr")"; rc=$?
assert_eq "$rc" '0' 'optin-live-service: dry run exits 0'
assert_contains "$out" "\"id\":\"$OPTSHOW_TICKET\",\"reason\":\"live_service\"" 'optin-live-service: marked body keyword refuses the ticket'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" "$OPTSHOW_TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'optin-live-service: marked live_service ticket stays out of the candidates'
fi
assert_contains "$(cat "$OPTSHOW_DIR/fleet-calls" 2>/dev/null)" 'task show' 'optin-live-service: marked row reads task show for its body'
rm -f "$OPTSHOW_DIR/fleet-calls"

# ---- argv-free opt-in list: sweep queue filter reads the list file in node ------------------------
# A refill-ok.tsv whose JSON form exceeds one argv string (128KB) used to be passed as an argv
# argument to node in seat_queue_rows, failing with E2BIG. The list now reads through
# refill-optin.js inside node, so the listed ticket stays a candidate.
BIGL_DIR="$TEST_TMP/biglist-sweep"; mkdir -p "$BIGL_DIR"
BIGL_TICKET="01Q$(printf 'C%.0s' $(seq 1 22))Z"
{
  printf '%s\tyes\n' "$BIGL_TICKET"
  node -e 'for (let i = 0; i < 6000; i++) process.stdout.write(("01" + String(i).padStart(24, "0")).slice(0, 26) + "\tno\n")'
} > "$BIGL_DIR/refill-ok.tsv"
printf '[{"task_id":"%s","state":"open","priority":"P1","title":"big-list-candidate"}]\n' "$BIGL_TICKET" > "$BIGL_DIR/queue"
cat > "$BIGL_DIR/fleet" <<FLEET
#!/usr/bin/env bash
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') printf '[]\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"task_id":"$BIGL_TICKET","title":"big-list-candidate","state":"open","waiting_on":null,"body":"ok"}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  'tasks --assignee') cat "$BIGL_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$BIGL_DIR/fleet"
make_locks 0
board_live 0
out="$(AUTOPILOT_REFILL_OK_FILE="$BIGL_DIR/refill-ok.tsv" \
  AUTOPILOT_FLEET_BIN="$BIGL_DIR/fleet" \
  REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js" \
  REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js" \
  REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill" \
  bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run --json 2>"$BIGL_DIR/stderr")"; rc=$?
assert_eq "$rc" '0' 'argv-free list sweep: dry run exits 0 with the large list'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out" "$BIGL_TICKET"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'argv-free list sweep: the listed ticket is a candidate when the list is read from file'
fi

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
# ---- lock: children never inherit fd 9; killing the main releases the lock even with a live child -------
# A round whose child is still alive after the main process is killed must leave the lock FREE for
# the next round; negative control: while the main process lives, the next round gets
# "already running". Old code let every child inherit fd 9, so a leftover child held the lock.
LOCK_TEST_DIR="$TEST_TMP/lock-test"
mkdir -p "$LOCK_TEST_DIR"
printf '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","title":"marked","refill_ok":true}]\n' > "$LOCK_TEST_DIR/queue"
LOCK_FLEET="$TEST_TMP/lock-fleet"
cat > "$LOCK_FLEET" <<'FLEET'
#!/usr/bin/env bash
printf '%s\n' "${REFILL_SWEEP_LOCK_CHILD:-unset}" >> "$LOCK_TEST_DIR/child-env"
case "$1 $2" in
  'directory --local')
    if [ ! -f "$LOCK_TEST_DIR/bg-started" ]; then
      : > "$LOCK_TEST_DIR/bg-started"
      sleep 15 </dev/null >/dev/null 2>&1 &
      printf '%s\n' "$!" > "$LOCK_TEST_DIR/bgpid"
    fi
    printf 'alpha state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list')
    if [ ! -f "$LOCK_TEST_DIR/release" ]; then
      while [ ! -f "$LOCK_TEST_DIR/release" ]; do sleep 0.1; done
    fi
    printf '\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  'tasks --assignee') cat "$LOCK_TEST_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$LOCK_FLEET"
export LOCK_TEST_DIR
export AUTOPILOT_FLEET_BIN="$LOCK_FLEET"
bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run >"$TEST_TMP/lock-round1.out" 2>"$TEST_TMP/lock-round1.err" &
lock_main=$!
i=0
while [ "$i" -lt 100 ] && [ ! -s "$LOCK_TEST_DIR/bgpid" ]; do i=$((i + 1)); sleep 0.05; done
[ -s "$LOCK_TEST_DIR/bgpid" ] || fail 'lock: the first round never spawned its background child'
lock_bgpid="$(cat "$LOCK_TEST_DIR/bgpid")"
assert_eq "$(sort -u "$LOCK_TEST_DIR/child-env")" 'unset' 'lock: fleet does not inherit the lock child marker'
# Negative control: the live main process still holds the lock.
out="$(timeout 5 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'lock: a blocked second round exits 0'
assert_contains "$out" 'already running' 'lock: while the main round is alive the next round cannot get the lock'
# Kill ONLY the main process; its background child stays alive and must not hold the lock.
kill -9 "$lock_main" 2>/dev/null || true
wait "$lock_main" 2>/dev/null || true
sleep 0.2
: > "$LOCK_TEST_DIR/release"
sleep 1
kill -0 "$lock_bgpid" 2>/dev/null || fail 'lock: the background child exited before the next round ran'
out="$(timeout 10 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'lock: the next round after the main is killed exits 0'
assert_not_contains "$out" 'already running' 'lock: a killed round releases the lock even with a live child behind it'
assert_contains "$out" '"seat":"ns/box/alpha"' 'lock: the next round acquires the lock and runs'
kill -9 "$lock_bgpid" 2>/dev/null || true
# ---- pending requests: a real round that loses the lock is replayed, not dropped -----------
# A: held lock + real round leaves one request file (deduped by argument list).
# B: held lock + --dry-run writes nothing and creates no pending directory.
# C: a pending file is replayed by the next free-lock real round.
# D: a file added while the holder runs is replayed by that same holder.
# E: a --dry-run round does not consume a pending file.
PENDING_DIR="$AUTOPILOT_STATE_DIR/refill-sweep.pending"
pending_count() { find "$PENDING_DIR" -type f ! -name '.*' 2>/dev/null | wc -l | tr -d ' '; }
pending_only_file() { find "$PENDING_DIR" -type f ! -name '.*' 2>/dev/null | head -1; }
write_pending() { # <name> <arg>...
  local _name="$1"; shift
  mkdir -p "$PENDING_DIR"
  printf '%s\0' "$@" > "$PENDING_DIR/$_name"
}
rm -rf "$PENDING_DIR"
exec 9>"$AUTOPILOT_STATE_DIR/refill-sweep.lock"; flock -n 9
out="$(timeout 10 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pending-A: a real round that loses the lock exits 0'
assert_contains "$out" 'already running' 'pending-A: the contended real round still prints already running'
assert_eq "$(pending_count)" '1' 'pending-A: exactly one request file is left'
printf '%s\0' --repo-root "$REPO_ROOT" --seat alpha > "$TEST_TMP/pending-expected"
if cmp -s "$(pending_only_file)" "$TEST_TMP/pending-expected"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail 'pending-A: the request file holds the NUL-separated original arguments'; fi
out="$(timeout 10 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pending-A: the repeated request exits 0'
assert_eq "$(pending_count)" '1' 'pending-A: the same request twice is still one file'
out="$(timeout 10 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat beta 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pending-A: a different request exits 0'
assert_eq "$(pending_count)" '2' 'pending-A: a different --seat is a second file'
exec 9>&-
# B
rm -rf "$PENDING_DIR"
exec 9>"$AUTOPILOT_STATE_DIR/refill-sweep.lock"; flock -n 9
out="$(timeout 10 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pending-B: a dry-run round that loses the lock exits 0'
assert_contains "$out" 'already running' 'pending-B: the contended dry run prints already running'
assert_file_absent "$PENDING_DIR" 'pending-B: a dry run creates no pending directory'
exec 9>&-
# C: pre-placed request is replayed by a free-lock real round; the stub logs its args.
PEND_C_DIR="$TEST_TMP/pending-c"; mkdir -p "$PEND_C_DIR"
cat > "$PEND_C_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$PEND_C_DIR/calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') printf '[]\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') printf '[]\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$PEND_C_DIR/fleet"
export PEND_C_DIR
board_live 0; make_locks 0
rm -rf "$PENDING_DIR"
PEND_C_HASH="$(printf '%s\0' --repo-root "$REPO_ROOT" --seat beta --dry-run | sha256sum | cut -c1-16)"
write_pending "$PEND_C_HASH" --repo-root "$REPO_ROOT" --seat beta --dry-run
out="$(AUTOPILOT_FLEET_BIN="$PEND_C_DIR/fleet" timeout 30 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha 2>"$PEND_C_DIR/stderr")"; rc=$?
assert_eq "$rc" '0' 'pending-C: the free-lock real round exits 0'
assert_eq "$(pending_count)" '0' 'pending-C: the replayed request file is gone'
assert_contains "$(cat "$PEND_C_DIR/stderr")" "replaying pending request $PEND_C_HASH" 'pending-C: stderr names the replayed request'
assert_contains "$(cat "$PEND_C_DIR/calls" 2>/dev/null)" '--assignee ns/box/beta' 'pending-C: the replayed arguments were really used'
# D: a request added while the holder runs is replayed by that same holder.
PEND_D_DIR="$TEST_TMP/pending-d"; mkdir -p "$PEND_D_DIR"
cat > "$PEND_D_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$PEND_D_DIR/calls"
case "$1 $2" in
  'directory --local') : > "$PEND_D_DIR/started"; printf 'alpha state=live\nbeta state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') while [ ! -f "$PEND_D_DIR/release" ]; do sleep 0.1; done; printf '[]\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') printf '[]\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$PEND_D_DIR/fleet"
export PEND_D_DIR
board_live 0; make_locks 0
rm -rf "$PENDING_DIR"
AUTOPILOT_FLEET_BIN="$PEND_D_DIR/fleet" timeout 60 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha >"$PEND_D_DIR/out" 2>"$PEND_D_DIR/stderr" &
pend_holder=$!
i=0; while [ "$i" -lt 100 ] && [ ! -f "$PEND_D_DIR/started" ]; do i=$((i + 1)); sleep 0.05; done
[ -f "$PEND_D_DIR/started" ] || fail 'pending-D: the holder round never started'
PEND_D_HASH="$(printf '%s\0' --repo-root "$REPO_ROOT" --seat beta --dry-run | sha256sum | cut -c1-16)"
write_pending "$PEND_D_HASH" --repo-root "$REPO_ROOT" --seat beta --dry-run
: > "$PEND_D_DIR/release"
wait "$pend_holder"; rc=$?
assert_eq "$rc" '0' 'pending-D: the holder round exits 0'
assert_eq "$(pending_count)" '0' 'pending-D: the mid-round request was replayed by the same holder'
assert_contains "$(cat "$PEND_D_DIR/stderr")" "replaying pending request $PEND_D_HASH" 'pending-D: stderr names the mid-round replay'
assert_contains "$(cat "$PEND_D_DIR/calls" 2>/dev/null)" '--assignee ns/box/beta' 'pending-D: the mid-round replay used its arguments'
# F: a holder told to stop leaves the request file for the next round.
rm -f "$PEND_D_DIR/started" "$PEND_D_DIR/release" "$PEND_D_DIR/stderr"
rm -rf "$PENDING_DIR"
AUTOPILOT_FLEET_BIN="$PEND_D_DIR/fleet" timeout 60 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha >"$PEND_D_DIR/out" 2>"$PEND_D_DIR/stderr" &
pend_holder=$!
i=0; while [ "$i" -lt 100 ] && [ ! -f "$PEND_D_DIR/started" ]; do i=$((i + 1)); sleep 0.05; done
write_pending 'ffffffffffffffff' --repo-root "$REPO_ROOT" --seat beta --dry-run
kill -TERM "$pend_holder"; : > "$PEND_D_DIR/release"
wait "$pend_holder" || true
assert_file_exists "$PENDING_DIR/ffffffffffffffff" 'pending-F: a stopped holder leaves the request file'
assert_not_contains "$(cat "$PEND_D_DIR/stderr")" 'replaying pending request' 'pending-F: a stopped holder replays nothing'
# G: a holder stopped in the middle of a replay keeps that request; the next round serves it.
PEND_G_DIR="$TEST_TMP/pending-g"; mkdir -p "$PEND_G_DIR"
cat > "$PEND_G_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$PEND_G_DIR/calls"
case "$1 $2" in
  'directory --local') printf 'alpha state=live\nbeta state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') printf '[]\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee')
    if [ "$3" = ns/box/beta ]; then
      : > "$PEND_G_DIR/replaying"
      i=0; while [ "$i" -lt 200 ] && [ ! -f "$PEND_G_DIR/release" ]; do i=$((i + 1)); sleep 0.1; done
    fi
    printf '[]\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$PEND_G_DIR/fleet"
export PEND_G_DIR
rm -rf "$PENDING_DIR"
write_pending 'aaaaaaaaaaaaaaaa' --repo-root "$REPO_ROOT" --seat beta --dry-run
AUTOPILOT_FLEET_BIN="$PEND_G_DIR/fleet" timeout 60 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha >"$PEND_G_DIR/out" 2>"$PEND_G_DIR/stderr" &
pend_holder=$!
i=0; while [ "$i" -lt 400 ] && [ ! -f "$PEND_G_DIR/replaying" ]; do i=$((i + 1)); sleep 0.05; done
assert_file_exists "$PEND_G_DIR/replaying" 'pending-G: the replay started'
kill -TERM "$pend_holder"; wait "$pend_holder" || true
: > "$PEND_G_DIR/release"
assert_file_exists "$PENDING_DIR/aaaaaaaaaaaaaaaa" 'pending-G: a replay cut short by a stop keeps its request'
# Dot names are never requests.
printf '%s\0' --seat beta > "$PENDING_DIR/.run.bbbbbbbbbbbbbbbb"
env BASHOPTS=dotglob AUTOPILOT_FLEET_BIN="$PEND_G_DIR/fleet" timeout 60 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha >"$PEND_G_DIR/out" 2>"$PEND_G_DIR/stderr"
assert_contains "$(cat "$PEND_G_DIR/stderr")" 'replaying pending request aaaaaaaaaaaaaaaa' 'pending-G: the next round serves an interrupted request'
assert_eq "$(find "$PENDING_DIR" -type f -printf '%f\n')" '.run.bbbbbbbbbbbbbbbb' 'pending-G: a served request is gone and a dot file is left alone'
# H: a contended round that cannot save its request says so.
rm -rf "$PENDING_DIR"; : > "$PENDING_DIR"
exec 9>"$AUTOPILOT_STATE_DIR/refill-sweep.lock"; flock -n 9
out="$(timeout 10 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha 2>&1)"; rc=$?
exec 9>&-
assert_eq "$rc" '0' 'pending-H: an unsaved request keeps the contended exit status'
assert_contains "$out" 'already running' 'pending-H: the contended line is unchanged'
assert_contains "$out" 'could not be saved' 'pending-H: the output says the request was not saved'
rm -f "$PENDING_DIR"
# E: a dry-run round does not consume a pending file.
rm -rf "$PENDING_DIR"
write_pending 'eeeeeeeeeeeeeeee' --repo-root "$REPO_ROOT" --seat beta --dry-run
out="$(timeout 10 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>"$TEST_TMP/pending-e-stderr")"; rc=$?
assert_eq "$rc" '0' 'pending-E: the dry-run round exits 0'
assert_file_exists "$PENDING_DIR/eeeeeeeeeeeeeeee" 'pending-E: the dry run leaves the pending file in place'
assert_not_contains "$(cat "$TEST_TMP/pending-e-stderr")" 'replaying pending request' 'pending-E: the dry run replays nothing'
rm -rf "$PENDING_DIR"
# ---- approvals exit 3/5: approvals are informational only --------------------------------------------
# `fleet task approvals` exit 3 is "no matching approvals" and exit 5 a scope
# mismatch — neither gates eligibility any more (01MATKAC9X5G9PBB9PMWDXQ44C):
# both answers keep the marked ticket a candidate, with no approvals_unreadable
# reason anywhere.
for APR_RC in 3 5; do
  APR_DIR="$TEST_TMP/approvals-rc$APR_RC"
  mkdir -p "$APR_DIR"
  printf '[{"task_id":"01G1G1G1G1G1G1G1G1G1G1G1G1","state":"open","title":"marked","priority":"P1","refill_ok":true}]\n' > "$APR_DIR/queue"
  cat > "$APR_DIR/fleet" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') printf '\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'task approvals') printf '{"approvals":[],"matched":false}\n'; exit $APR_RC ;;
  'tasks --assignee') cat "$APR_DIR/queue" ;;
  *) exit 1 ;;
esac
STUB
  chmod +x "$APR_DIR/fleet"
  out="$(AUTOPILOT_FLEET_BIN="$APR_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>"$APR_DIR/stderr")"; rc=$?
  assert_eq "$rc" '0' "approvals-rc$APR_RC: the dry-run sweep exits 0"
  assert_contains "$out" '"title":"marked"' "approvals-rc$APR_RC: the marked ticket stays a candidate regardless of the approvals answer"
  assert_not_contains "$out" 'approvals_unreadable' "approvals-rc$APR_RC: no approvals_unreadable reason remains"
  assert_not_contains "$(cat "$APR_DIR/stderr")" 'approvals_unreadable' "approvals-rc$APR_RC: no approvals_unreadable line on stderr either"
done
# ---- slots-unreadable fallback: PER_SEAT unset + unreadable read opens the seat at its cap ------------
# 01MATKAC9X5G9PBB9PMWDXQ44C + PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF (A): an unreadable
# gateway free count no longer starts nothing for the seat. The seat opens at its cap
# (capacity_live + MAX_PER_SEAT) and the diagnostic is a dedicated row field
# (slots_unreadable_fallback:true) — NEVER a notes/reasons entry, because notes non-empty
# is the start gate: naming the fallback there handed the seat a cap that never starts
# (review 01MATKAC9X5G9PBB9PMWDXQ44C). The gateway lease at dispatch time decides whether
# it is really full. Negative control: putting the diagnostic back into notes turns the
# machine_cap assertion below red (the fallback note suppresses the cap check) and puts
# the reason string back in the row.
FALLBACK_DIR="$TEST_TMP/slots-fallback"
mkdir -p "$FALLBACK_DIR"
printf '[{"task_id":"01H2H2H2H2H2H2H2H2H2H2H2H2","state":"open","title":"fallback ticket","priority":"P1","refill_ok":true}]\n' > "$FALLBACK_DIR/queue"
cat > "$FALLBACK_DIR/fleet" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') cat "$FAKE_DIR/locks" ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FALLBACK_DIR/queue" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$FALLBACK_DIR/fleet"
make_locks 0
board_live 0
out="$(env -u AUTOPILOT_REFILL_PER_SEAT AUTOPILOT_LOCAL_SLOTS_CMD='false' AUTOPILOT_FLEET_BIN="$FALLBACK_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>"$FALLBACK_DIR/stderr")"; rc=$?
assert_eq "$rc" '0' 'slots-fallback: the dry-run sweep exits 0'
assert_contains "$out" '"startable":1' 'slots-fallback: the unreadable read leaves the seat startable (the cap opens, not the note)'
assert_contains "$out" '"slots_unreadable_fallback":true' 'slots-fallback: the diagnostic is a dedicated row field'
assert_not_contains "$out" '"reason":"slots_unreadable_fallback"' 'slots-fallback: the diagnostic never enters the notes/reasons start gate'
assert_contains "$out" '"title":"fallback ticket"' 'slots-fallback: the opted-in ticket stays a candidate'
assert_contains "$out" '"per_seat_cap":2' 'slots-fallback: the seat opens at its cap (capacity 0 + MAX_PER_SEAT 2)'
assert_contains "$(cat "$FALLBACK_DIR/stderr")" 'seat opens at its cap' 'slots-fallback: the forecast gap is named on stderr'
# The machine cap is fleet-wide and independent of the gateway read: with the census at the
# cap, a fallback seat still names machine_cap (the old fallback note suppressed it).
make_locks 1
board_live 1
out="$(env -u AUTOPILOT_REFILL_PER_SEAT AUTOPILOT_REFILL_MACHINE_CAP=1 AUTOPILOT_LOCAL_SLOTS_CMD='false' AUTOPILOT_FLEET_BIN="$FALLBACK_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>/dev/null)"; rc=$?
assert_eq "$rc" '0' 'slots-fallback+machine_cap: the dry-run sweep exits 0'
assert_contains "$out" '"reason":"machine_cap"' 'slots-fallback+machine_cap: the machine cap still names the round on a fallback seat (gateway total_in_use 1)'
assert_contains "$out" '"slots_unreadable_fallback":true' 'slots-fallback+machine_cap: the diagnostic field survives beside the cap reason'
make_locks 0
# ---- child live unreadable: the row reports null, never 0 ---------------------------------------------
# An unreadable `fleet child live` must not print live_child 0 (a 0 would claim "no
# children" on evidence that could not be read): the row carries "live_child":null and
# live_child_unreadable, and the failure is named on stderr.
CHILD_DIR="$TEST_TMP/child-live-fail"
mkdir -p "$CHILD_DIR"
printf '[{"task_id":"01H3H3H3H3H3H3H3H3H3H3H3H3","state":"open","title":"child ticket","priority":"P1","refill_ok":true}]\n' > "$CHILD_DIR/queue"
cat > "$CHILD_DIR/fleet" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') printf '\n' ;;
  'child live') exit 1 ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$CHILD_DIR/queue" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$CHILD_DIR/fleet"
make_locks 0
board_live 0
out="$(AUTOPILOT_FLEET_BIN="$CHILD_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>"$CHILD_DIR/stderr")"; rc=$?
assert_eq "$rc" '0' 'child-live (unreadable): the dry-run sweep exits 0'
assert_contains "$out" '"live_child":null' 'child-live (unreadable): the row reports null'
assert_contains "$out" '"live_child_unreadable":true' 'child-live (unreadable): the flag is set'
assert_not_contains "$out" '"live_child":0' 'child-live (unreadable): an unreadable read is never printed as 0'
assert_contains "$(cat "$CHILD_DIR/stderr")" 'child live unreadable' 'child-live (unreadable): the failure is named on stderr'
# live_source names the BOARD read's source (gateway/unreadable), never the child read's:
# a failed child read with a healthy board still reports live_source gateway — the two
# sources stay separate (review 01MATKAC9X5G9PBB9PMWDXQ44C item 3).
assert_contains "$out" '"live_source":"gateway"' 'child-live (unreadable): live_source still reflects the board read, not the child failure'
# Control: a readable EMPTY child list is a real read — 0, no flag.
CONTROL_DIR="$TEST_TMP/child-live-ok"
mkdir -p "$CONTROL_DIR"
printf '[{"task_id":"01H4H4H4H4H4H4H4H4H4H4H4H4","state":"open","title":"child control","priority":"P1","refill_ok":true}]\n' > "$CONTROL_DIR/queue"
cat > "$CONTROL_DIR/fleet" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') printf '\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$CONTROL_DIR/queue" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$CONTROL_DIR/fleet"
make_locks 0
board_live 0
out="$(AUTOPILOT_FLEET_BIN="$CONTROL_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>"$CONTROL_DIR/stderr")"; rc=$?
assert_eq "$rc" '0' 'child-live (control): the dry-run sweep exits 0'
assert_contains "$out" '"live_child":0' 'child-live (control): a readable empty list is 0'
assert_not_contains "$out" 'live_child_unreadable' 'child-live (control): no unreadable flag on a real read'
# ---- matkac seven: show / opt-in / lock TTL / gateway fail-closed -------------------------------
# One fleet stub whose `task show` answers per ticket id ($3).
MATKAC_DIR="$TEST_TMP/matkac"
mkdir -p "$MATKAC_DIR"
cat > "$MATKAC_DIR/fleet" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') cat "$MATKAC_DIR/locks" 2>/dev/null || printf '\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show')
    case "\$3" in
      01QQQQQQQQQQQQQQQQQQQQQQQQ) exit 1 ;;
      01MATKAC9X5G9PBB9PMWDXQ44D) printf '{"task":{"title":"ok","body":"不要自動開"}}\n' ;;
      01MATKAC9X5G9PBB9PMWDXQ44E) printf '{"task":{"title":"ok","body":"ok","refill_ok":false}}\n' ;;
      01MATKAC9X5G9PBB9PMWDXQ44F) printf '{"assignee":{"member":"alpha"},"task":{"title":"ok","body":"ok","assignee":{"member":"alpha"}}}\n' ;;
      01MATKAC9X5G9PBB9PMWDXQ44G) printf '{"title":"不要自動開","task":{"title":"ok","body":"ok"}}\n' ;;
      *) printf '{"task":{"title":"ok","body":"ok"}}\n' ;;
    esac ;;
  'tasks --assignee') cat "$MATKAC_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$MATKAC_DIR/fleet"
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
board_live 0
: > "$MATKAC_DIR/locks"
# matkac-1: show fails for an unmarked ticket -> show_unreadable, never opened.
printf '%s\n' '[{"task_id":"01QQQQQQQQQQQQQQQQQQQQQQQQ","state":"open","title":"unmarked show-fail","priority":"P1"}]' > "$MATKAC_DIR/queue"
out="$(AUTOPILOT_FLEET_BIN="$MATKAC_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>/dev/null)"
assert_contains "$out" '"reason":"show_unreadable"' 'matkac-1: unmarked ticket with failed show is refused'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" '01QQQQQQQQQQQQQQQQQQQQQQQQ'; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail 'matkac-1: show-failed ticket is not a candidate'; fi
# matkac-2: explicit refill_ok:true but the body says 不要自動開 -> refused.
printf '%s\n' '[{"task_id":"01MATKAC9X5G9PBB9PMWDXQ44D","state":"open","title":"explicit deny","priority":"P1","refill_ok":true}]' > "$MATKAC_DIR/queue"
out="$(AUTOPILOT_FLEET_BIN="$MATKAC_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>/dev/null)"
assert_contains "$out" '"reason":"no_refill_optin"' 'matkac-2: explicit opt-in with 不要自動開 body is refused'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" '01MATKAC9X5G9PBB9PMWDXQ44D'; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail 'matkac-2: denied explicit ticket is not a candidate'; fi
# matkac-3: queue unmarked, but the show row carries refill_ok:false -> refused.
printf '%s\n' '[{"task_id":"01MATKAC9X5G9PBB9PMWDXQ44E","state":"open","title":"content false","priority":"P1"}]' > "$MATKAC_DIR/queue"
out="$(AUTOPILOT_FLEET_BIN="$MATKAC_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>/dev/null)"
assert_contains "$out" '"reason":"no_refill_optin"' 'matkac-3: content-layer refill_ok:false refuses an unmarked ticket'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" '01MATKAC9X5G9PBB9PMWDXQ44E'; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail 'matkac-3: content-false ticket is not a candidate'; fi
# matkac-5: a fresh short-TTL lock (remaining 6001 s, 1 s past the short TTL) must stay live,
# not be dated 22 h old by the long TTL. Control: remaining 6001 with the tolerance is live.
printf '%s\n' '[{"task_id":"01MATKAC9X5G9PBB9PMWDXQ44F","state":"open","title":"fresh lock","priority":"P1","refill_ok":true}]' > "$MATKAC_DIR/queue"
node -e 'const fs=require("fs"); const exp=Math.floor(Date.now()/1000)+6001; fs.writeFileSync(process.argv[1], JSON.stringify({name:"digest:01MATKAC9X5G9PBB9PMWDXQ44F",state:"ACTIVE",holder:"other-courier",expires_at:exp})+"\n");' "$MATKAC_DIR/locks"
out="$(AUTOPILOT_FLEET_BIN="$MATKAC_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>/dev/null)"
assert_contains "$out" '"running":1' 'matkac-5: lock remaining 6001 s (1 s clock skew) stays live, not stale'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" '01MATKAC9X5G9PBB9PMWDXQ44F'; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail 'matkac-5: fresh-lock ticket is not re-dispatched'; fi
: > "$MATKAC_DIR/locks"
# matkac-6/7: gateway ok but no total_in_use -> fail-closed gateway_unreadable (no digest
# fallback); a readable total_in_use at the cap -> machine_cap (success path kept).
printf '%s\n' '{"gateway":{"ok":true},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}' > "$FAKE_DIR/board"
printf '%s\n' '[{"task_id":"01MATKAC9X5G9PBB9PMWDXQ44F","state":"open","title":"gateway unreadable","priority":"P1","refill_ok":true}]' > "$MATKAC_DIR/queue"
out="$(AUTOPILOT_FLEET_BIN="$MATKAC_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>/dev/null)"
assert_contains "$out" '"reason":"gateway_unreadable"' 'matkac-6: missing gateway total stops the round instead of digest fallback'
board_live 92
out="$(AUTOPILOT_FLEET_BIN="$MATKAC_DIR/fleet" AUTOPILOT_REFILL_MACHINE_CAP=92 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>/dev/null)"
assert_contains "$out" '"reason":"machine_cap"' 'matkac-7: readable total_in_use 92 at cap is honoured (success read kept)'
board_live 0
# matkac-8: show carries the deny only in the OUTER title; the nested task is harmless and
# the queue row is opted in. showFor must keep the outer layer or the deny is dropped.
printf '%s\n' '[{"task_id":"01MATKAC9X5G9PBB9PMWDXQ44G","state":"open","title":"outer deny","priority":"P1","refill_ok":true}]' > "$MATKAC_DIR/queue"
out="$(AUTOPILOT_FLEET_BIN="$MATKAC_DIR/fleet" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>/dev/null)"
assert_contains "$out" '"reason":"no_refill_optin"' 'matkac-8: outer-layer 不要自動開 refuses an opted-in ticket'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" '01MATKAC9X5G9PBB9PMWDXQ44G'; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail 'matkac-8: outer-deny ticket is not a candidate'; fi
# ---- hand-in reminder for a merged ticket, and the merge_sha field (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174) -----
# A ticket the merged-check calls merged while its status has NOT ended is work the responsible
# seat still owes, and this sweep used to record one `merged` reason and move on: 2026-12-31, six
# seats swept 33 such tickets and no seat ever heard. The seat walk now leaves one comment on the
# ticket naming the merge commit and the receipt conditions still missing.
#   · the pair (ticket, merge commit) is reminded once EVER — the ledger is the memory.
#   · --dry-run posts NOTHING and writes no ledger row; it only lists who would be reminded.
#   · a merge registered only in merge_sha counts only when the commit is genuinely on
#     origin/develop; ticket prose never counts; a commit that is not there is "not merged" and the original flow continues.
# Negative controls (each one measured red, then green again):
#   · drop the handin_remind call from the merged branch  -> H-2 red (and everything after it)
#   · drop the `return 0` under the dry-run listing        -> H-3 red (the dry run posts for real)
#   · key the ledger on the id instead of (id, commit)     -> H-5 red (a repeat round re-posts)
#   · let merge_sha count when it is off origin/develop -> H-7 red
HANDIN_DIR="$TEST_TMP/handin"
mkdir -p "$HANDIN_DIR/state"
HANDIN_TICKET=01HHHHHHHHHHHHHHHHHHHHHHHH
# The merged-check must be the REAL one here: the merge_sha reading is the thing under test.
HANDIN_CHECK="${HANDIN_CHECK_OVERRIDE:-$REPO_ROOT/scripts/check-fleet-task-merged.js}"
# A bare repo is enough — the check reads objects and refs, never a working tree.
HANDIN_REPO="$TEST_TMP/handin-repo.git"
git init -q --bare "$HANDIN_REPO" 2>/dev/null
HANDIN_TREE="$(printf '' | git hash-object -t tree --stdin)"
handin_commit() { # <message> [parent]
  if [ -n "${1:-}" ] && [ -n "${2:-}" ]; then
    git -C "$HANDIN_REPO" -c user.name=t -c user.email=t commit-tree -m "$1" -p "$2" "$HANDIN_TREE" 2>/dev/null
  else
    git -C "$HANDIN_REPO" -c user.name=t -c user.email=t commit-tree -m "$1" "$HANDIN_TREE" 2>/dev/null
  fi
}
HANDIN_BASE="$(handin_commit base)"
HANDIN_LANE="$(handin_commit "lane" "$HANDIN_BASE")"
HANDIN_MERGE="$(handin_commit "merge lane" "$HANDIN_LANE")"
git -C "$HANDIN_REPO" update-ref refs/remotes/origin/develop "$HANDIN_MERGE" 2>/dev/null
# A commit that is NOT reachable from origin/develop: the counter-example's whole point.
HANDIN_OFF="$(handin_commit "off develop")"
HANDIN_SHORT="${HANDIN_MERGE:0:8}"
HANDIN_OFF_SHORT="${HANDIN_OFF:0:8}"
cat > "$HANDIN_DIR/fleet" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') printf '\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') cat "$HANDIN_DIR/show" ;;
  'tasks --assignee') cat "$HANDIN_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  'task comment') printf '%s\n' "\$3 \$4" >> "$HANDIN_DIR/comments" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$HANDIN_DIR/fleet"
printf '%s\n' '[{"task_id":"'"$HANDIN_TICKET"'","state":"open","priority":"P1","title":"merged, not handed in","refill_ok":true}]' > "$HANDIN_DIR/queue"
: > "$HANDIN_DIR/comments"
handin_show() { # <id> <comment text> [state] [merge_sha] -> the ticket's show json
  printf '%s\n' '{"task":{"id":"'"$1"'","state":"'"${3:-in_progress}"'","title":"merged, not handed in","merge_sha":"'"${4:-}"'","comments":[{"text":"'"$2"'"}]}}' > "$HANDIN_DIR/show"
}
handin_run() { # <extra args...> -> one sweep against the hand-in repo, with its own state dir
  AUTOPILOT_FLEET_BIN="$HANDIN_DIR/fleet" \
  AUTOPILOT_STATE_DIR="$HANDIN_DIR/state" \
  REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js" \
  REFILL_SWEEP_CHECK_MERGED_JS="$HANDIN_CHECK" \
  REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill" \
  bash "$SCRIPT" --repo-root "$HANDIN_REPO" --seat alpha "$@"
}
handin_comments() { grep -c "$HANDIN_TICKET" "$HANDIN_DIR/comments" 2>/dev/null || true; }
printf 'alpha\t%s\n' "$HANDIN_REPO" > "$HANDIN_DIR/state/refill-sweep-seats.tsv"
handin_show "$HANDIN_TICKET" ok in_progress "$HANDIN_SHORT"
# H-1: merge_sha alone (no Fleet-Task trailer anywhere) is enough to judge this ticket merged.
out="$(handin_run --dry-run --json 2>"$HANDIN_DIR/h1.err")"; handin_rc=$?
assert_eq "$handin_rc" '0' 'H-1: dry-run exits 0'
assert_contains "$out" '"reason":"merged"' 'H-1: a registered merge_sha with no trailer reads as merged'
# H-2: the listing names the ticket, the responsible seat and the merge commit.
assert_contains "$(cat "$HANDIN_DIR/h1.err")" "handin reminder listed (dry run, not posted) task=$HANDIN_TICKET" 'H-2: the dry run lists who would be reminded'
assert_contains "$(cat "$HANDIN_DIR/h1.err")" "commits=$HANDIN_SHORT" 'H-2: the listing names the merge commit'
# H-3: a dry run posts NOTHING and writes no ledger row.
assert_eq "$(wc -l < "$HANDIN_DIR/comments" | tr -d ' ')" '0' 'H-3: dry-run posts no comment'
assert_file_absent "$HANDIN_DIR/state/refill-sweep-handint-reminders.tsv" 'H-3: dry-run writes no ledger row'
# H-4: the comment itself names the merge commit, the receipt cells still missing, the seat.
out="$(handin_run --json 2>"$HANDIN_DIR/h4.err")"; handin_rc=$?
assert_eq "$handin_rc" '0' 'H-4: non-dry-run exits 0'
assert_eq "$(handin_comments)" '1' 'H-4: exactly one comment posted for one merge commit'
body="$(cat "$HANDIN_DIR/comments")"
assert_contains "$body" "$HANDIN_SHORT" 'H-4: the comment names the merge commit'
assert_not_contains "$body" '[land] 合併提交登記' 'H-4: a filled merge_sha is not listed as a missing registration'
assert_contains "$body" 'Pinned:' 'H-4: the comment names the missing live pin'
assert_contains "$body" 'Used:' 'H-4: the comment names the missing Used: evidence'
assert_contains "$body" 'ns/box/alpha' 'H-4: the comment names the responsible seat'
# H-5: the SAME (ticket, merge commit) is never reminded twice.
out="$(handin_run --json 2>/dev/null)"
assert_eq "$(handin_comments)" '1' 'H-5: a repeat round with the same merge commit posts nothing new'
# H-6: a NEW merge commit is new work and reminds again.
HANDIN_MERGE2="$(handin_commit "merge second lane" "$HANDIN_LANE")"
git -C "$HANDIN_REPO" update-ref refs/remotes/origin/develop "$HANDIN_MERGE2" 2>/dev/null
HANDIN_SHORT2="${HANDIN_MERGE2:0:8}"
handin_show "$HANDIN_TICKET" ok in_progress "$HANDIN_SHORT2"
out="$(handin_run --json 2>/dev/null)"
assert_eq "$(handin_comments)" '2' 'H-6: a new merge commit reminds again'
assert_eq "$(grep -c "$HANDIN_SHORT2" "$HANDIN_DIR/state/refill-sweep-handint-reminders.tsv" 2>/dev/null || true)" '1' 'H-6: the new pair is recorded in the ledger'
# H-6b: when an old and a new merge commit are both found, only the new one is named.
HANDIN_T1="$(handin_commit "land one

Fleet-Task: $HANDIN_TICKET" "$HANDIN_MERGE2")"
git -C "$HANDIN_REPO" update-ref refs/remotes/origin/develop "$HANDIN_T1" 2>/dev/null
out="$(handin_run --json 2>/dev/null)"
HANDIN_T2="$(handin_commit "land two

Fleet-Task: $HANDIN_TICKET" "$HANDIN_T1")"
git -C "$HANDIN_REPO" update-ref refs/remotes/origin/develop "$HANDIN_T2" 2>/dev/null
: > "$HANDIN_DIR/comments"
out="$(handin_run --json 2>/dev/null)"
assert_contains "$(cat "$HANDIN_DIR/comments")" "${HANDIN_T2:0:7}" 'H-6b: the new merge commit is named'
assert_not_contains "$(cat "$HANDIN_DIR/comments")" "${HANDIN_T1:0:7}" 'H-6b: the commit already reminded is not named again'
# H-6b2: empty Pinned: / Used: placeholders are not evidence.
rm -f "$HANDIN_DIR/state/refill-sweep-handint-reminders.tsv"; : > "$HANDIN_DIR/comments"
handin_show "$HANDIN_TICKET" 'Pinned:\nUsed:'
out="$(handin_run --json 2>/dev/null)"
assert_contains "$(cat "$HANDIN_DIR/comments")" 'Pinned:/Pin: not-needed 上線讀回' 'H-6b2: an empty Pinned: is still missing'
assert_contains "$(cat "$HANDIN_DIR/comments")" 'Used: 使用證據' 'H-6b2: an empty Used: is still missing'
assert_contains "$(cat "$HANDIN_DIR/comments")" '[land] 合併提交登記' 'H-6b2: a trailer-only merge still lists the missing registration'
# H-6b5: the [land] line the merge tools write is the registration; merge_sha stays empty then.
rm -f "$HANDIN_DIR/state/refill-sweep-handint-reminders.tsv"; : > "$HANDIN_DIR/comments"
handin_show "$HANDIN_TICKET" '[land] merge=abc1234def56 target=develop cleanup=ok'
out="$(handin_run --json 2>/dev/null)"
assert_contains "$(cat "$HANDIN_DIR/comments")" 'Pinned:/Pin: not-needed 上線讀回' 'H-6b5: the reminder is still posted for the missing pin'
assert_not_contains "$(cat "$HANDIN_DIR/comments")" '[land] 合併提交登記' 'H-6b5: a [land] line is not listed as a missing registration'
# H-6b3: an earlier reminder that lists the missing pin is not itself pin evidence.
rm -f "$HANDIN_DIR/state/refill-sweep-handint-reminders.tsv"; : > "$HANDIN_DIR/comments"
handin_show "$HANDIN_TICKET" '[refill] 已合併待交件：合併提交 0000000；還缺收件條件：Pinned:/Pin: not-needed 上線讀回。'
out="$(handin_run --json 2>/dev/null)"
assert_contains "$(cat "$HANDIN_DIR/comments")" 'Pinned:/Pin: not-needed 上線讀回' 'H-6b3: the pin is still listed as missing'
# H-6b4: evidence added under a quoted reminder still counts.
rm -f "$HANDIN_DIR/state/refill-sweep-handint-reminders.tsv"; : > "$HANDIN_DIR/comments"
handin_show "$HANDIN_TICKET" '> [refill] 已合併待交件：合併提交 0000000；還缺收件條件：Pinned:/Pin: not-needed 上線讀回。\nPinned: abc1234'
out="$(handin_run --json 2>/dev/null)"
assert_not_contains "$(cat "$HANDIN_DIR/comments")" 'Pinned:/Pin: not-needed 上線讀回' 'H-6b4: evidence below a quoted reminder counts'
# H-6c: the ledger is lost, but the ticket already carries the reminder comment: nothing is posted again.
rm -f "$HANDIN_DIR/state/refill-sweep-handint-reminders.tsv"; : > "$HANDIN_DIR/comments"
handin_show "$HANDIN_TICKET" "[refill] 已合併待交件：合併提交 $HANDIN_T1,$HANDIN_T2；還缺收件條件：無。"
out="$(handin_run --json 2>/dev/null)"
assert_eq "$(handin_comments)" '0' 'H-6c: a reminder already on the ticket is not posted again'
git -C "$HANDIN_REPO" update-ref refs/remotes/origin/develop "$HANDIN_MERGE2" 2>/dev/null
# H-7 (counter-example): merge_sha names a commit that is NOT on origin/develop. That is
# not a merge: no merged reason, no reminder, the ticket keeps the original flow.
: > "$HANDIN_DIR/comments"
handin_show "$HANDIN_TICKET" ok in_progress "$HANDIN_OFF_SHORT"
out="$(handin_run --dry-run --json 2>"$HANDIN_DIR/h7.err")"
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.reasons.some(r=>r.reason==="merged")?1:0)' "$out"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail 'H-7: a commit off origin/develop is not merged'; fi
assert_not_contains "$(cat "$HANDIN_DIR/h7.err")" 'handin reminder' 'H-7: a commit off origin/develop reminds nobody'
assert_eq "$(wc -l < "$HANDIN_DIR/comments" | tr -d ' ')" '0' 'H-7: a commit off origin/develop posts nothing'
# H-8 (counter-example): prose naming a commit that IS on origin/develop is not a merge without merge_sha.
handin_show "$HANDIN_TICKET" "已併 develop：合併提交 $HANDIN_SHORT2"
out="$(handin_run --dry-run --json 2>"$HANDIN_DIR/h8.err")"
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.reasons.some(r=>r.reason==="merged")?1:0)' "$out"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail 'H-8: merge prose alone is not merged'; fi
assert_eq "$(wc -l < "$HANDIN_DIR/comments" | tr -d ' ')" '0' 'H-8: merge prose alone posts nothing'
# H9 — no hyphen on purpose: the hyphenated spelling of this label is a retired
# stage-graph id, and check-stage-vocab.js (run by check-canonical-invariants.sh)
# flags it in every shipped file, test label included. The other hand-in labels
# below do not collide with that pattern.
# H9: a ticket whose status already ended is not owed a hand-in even when it reads as merged.
# Its own id, so the ledger rows H-4 and H-6 wrote cannot mask a broken terminal-state guard.
HANDIN_ENDED=01KKKKKKKKKKKKKKKKKKKKKKKK
printf '%s\n' '[{"task_id":"'"$HANDIN_ENDED"'","state":"open","priority":"P1","title":"ended ticket","refill_ok":true}]' > "$HANDIN_DIR/queue"
: > "$HANDIN_DIR/comments"
handin_show "$HANDIN_ENDED" ok done "$HANDIN_SHORT2"
out="$(handin_run --dry-run --json 2>"$HANDIN_DIR/h9.err")"
assert_contains "$out" '"reason":"merged"' 'H9: an ended ticket still reads as merged (the check is about the commit)'
assert_not_contains "$(cat "$HANDIN_DIR/h9.err")" 'handin reminder' 'H9: an ended ticket is not reminded'
# Control: the SAME ticket with a status that has not ended IS reminded, on the same commit.
handin_show "$HANDIN_ENDED" ok in_progress "$HANDIN_SHORT2"
out="$(handin_run --dry-run --json 2>"$HANDIN_DIR/h10.err")"
assert_contains "$(cat "$HANDIN_DIR/h10.err")" "task=$HANDIN_ENDED" 'H-10: the same ticket with an unended status is listed for a reminder'
finalize_test
