#!/usr/bin/env bash
# refill-sweep live count: a ticket counts as in flight ONLY while one of three signals says so
# (the 在跑 count): a live child (the existing live_child source), the queue row's
# last_progress_at inside REFILL_SWEEP_LIVE_MINUTES (default 30 minutes), or its digest lock
# taken inside that window (a dispatch that just started has no progress yet and must not be
# missed). A digest lock that ages out no longer holds the seat: the sweep releases it through
# the existing lock release when THIS courier holds it (one stderr line naming the ticket id)
# and only logs it when it cannot (not_holder — no retry, no impersonation of another
# identity); a dry run releases nothing, and a lock whose age cannot be read is counted, never
# disposed (an unreadable age must never free a held slot).
# Case (a) is red on the pre-fix program: it counted every running-state ticket and every
# ACTIVE digest lock, so the stale lock sat at per_seat_cap and nothing was dispatched.
. "$(dirname "$0")/../../hooks/tests/lib.sh"

SCRIPT="${REFILL_SWEEP_TEST_SCRIPT:-$REPO_ROOT/scripts/refill-sweep.sh}"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
export AUTOPILOT_REFILL_MACHINE_CAP=92
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-empty"
mkdir -p "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS" "$HOME" "$AUTOPILOT_STATE_DIR"
export FAKE_DIR="$TEST_TMP/fleet" FAKE_CALLS="$TEST_TMP/calls"
mkdir -p "$FAKE_DIR"

cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
export REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js"
printf '%s\n' '{"gateway":{"ok":true},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}' > "$FAKE_DIR/board"

cat > "$FAKE_DIR/fleet" <<FLEET
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FAKE_DIR/fleet-calls"
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list')
    if [ -n "\${LOCKLIST_FAIL:-}" ]; then echo 'fleet: lock broker unreachable' >&2; exit 1; fi
    cat "$FAKE_DIR/locks" 2>/dev/null || printf '\n' ;;
  'lock release')
    printf 'release %s\n' "\$3" >> "$FAKE_DIR/release-calls"
    if [ -f "$FAKE_DIR/release-fail" ]; then echo 'fleet: lock not held by caller' >&2; exit 1; fi
    if [ -f "$FAKE_DIR/locks" ]; then
      grep -v "\"\$3\"" "$FAKE_DIR/locks" > "$FAKE_DIR/locks.new" 2>/dev/null || true
      if [ -s "$FAKE_DIR/locks.new" ]; then mv "$FAKE_DIR/locks.new" "$FAKE_DIR/locks"; else rm -f "$FAKE_DIR/locks.new" "$FAKE_DIR/locks"; printf '\n' > "$FAKE_DIR/locks"; fi
    fi
    printf 'released: %s\n' "\$3" ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf 'warning before json\n{"assignee":{"member":"alpha"}}\n' ;;
  'task list') cat "$FAKE_DIR/queue" ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"

cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
# The two call shapes the sweep makes: one pinned-admission --target round per candidate whose
# admitted verdict authorizes the detached --foreground start. The round is not counted as a
# dispatch call; the foreground start is.
is_round=0
for a in "$@"; do [ "$a" = --target ] && is_round=1; done
if [ "$is_round" -eq 1 ]; then
  echo 'TARGET_ADMITTED=1'
  echo 'TARGET_RESERVE_TOKEN=faketoken'
  exit 0
fi
touch "$FAKE_DIR/refill-called"
printf '%s\n' "$*" >> "$FAKE_CALLS"
echo 'refill: none'
REFILL
chmod +x "$FAKE_DIR/refill"
export REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill"
cat > "$FAKE_DIR/check.js" <<'CHECK'
process.exit(0);
CHECK
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js"

T_RUN="01AA00AA00AA00AA00AA00AA01"    # the running-state ticket
T_OPEN="01BB00BB00BB00BB00BB00BB01"   # the open ticket a free seat must dispatch
T_CHLD="01CC00CC00CC00CC00CC00CC01"   # live-child ticket
T_PRG="01DD00DD00DD00DD00DD00DD01"    # recent-progress ticket
T_LOCK="01EE00EE00EE00EE00EE00EE01"   # fresh-lock ticket
T_FORE="01FF00FF00FF00FF00FF00FF01"   # foreign stale-lock ticket
T_WIND="01GG00GG00GG00GG00GG00GG01"   # window-boundary ticket
T_INDE="01HH00HH00HH00HH00HH00HH01"   # lock without any time fields
T_REL="01JJ00JJ00JJ00JJ00JJ00JJ01"    # release-refused ticket

# One lock row: <ticket> <holder|-> <member|-> <acquired_at epoch|-> <expires_at epoch|->
lock_row() {
  node -e '
    const [t, h, m, a, e] = process.argv.slice(1);
    const row = { name: "digest:" + t, state: "ACTIVE" };
    if (h) row.holder = h;
    if (m) row.member = m;
    if (a) row.acquired_at = Number(a);
    if (e) row.expires_at = Number(e);
    process.stdout.write(JSON.stringify(row) + "\n");
  ' "$@"
}
write_locks() { # every arg is one already-formatted lock row (or the empty string for none)
  : > "$FAKE_DIR/locks"
  local r
  for r in "$@"; do
    [ -n "$r" ] && printf '%s\n' "$r" >> "$FAKE_DIR/locks"
  done
  [ -s "$FAKE_DIR/locks" ] || printf '\n' > "$FAKE_DIR/locks"
}
reset_fixture() { # <queue-json>
  rm -f "$FAKE_DIR/child-live" "$FAKE_DIR/release-fail" "$FAKE_DIR/release-calls"
  : > "$FAKE_CALLS"
  rm -f "$FAKE_DIR/refill-called"
  : > "$FAKE_DIR/fleet-calls"
  # A start in an earlier case leaves a claim (settled once reconciled) that would keep its
  # ticket off the startable list in the next case: each case starts from a clean claim store.
  rm -rf "$AUTOPILOT_STATE_DIR/refill-claims"
  printf '%s\n' "$1" > "$FAKE_DIR/queue"
}
run_sweep() { # extra env lines are passed through; stderr -> $1, stdout -> out, rc -> rc
  local errf="$1"; shift
  # shellcheck disable=SC2086
  out="$(env "$@" bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --json 2>"$errf")"; rc=$?
}
NOW_EPOCH="$(date +%s)"
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"

# ---- (a) stale running ticket + stale self-held lock, no live child: NOT in flight, dispatchable ----
# Old program (red here): the ACTIVE lock counted for the seat and locked the ticket, so with a
# per-seat cap of one the row reported per_seat_cap and no dispatch went out.
reset_fixture "[{\"task_id\":\"$T_RUN\",\"state\":\"running\",\"title\":\"stuck running\",\"refill_ok\":true},{\"task_id\":\"$T_OPEN\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"open one\",\"refill_ok\":true}]"
# Stale by the expires_at-minus-TTL route: expiry in 2 minutes means the lock was taken
# 6000-120 seconds ago — far outside the default 30-minute window.
write_locks "$(lock_row "$T_RUN" ns/box/alpha "" "" "$((NOW_EPOCH + 120))")"
run_sweep "$TEST_TMP/a-stderr" AUTOPILOT_REFILL_PER_SEAT=1
assert_eq "$rc" '0' '(a) sweep exits 0'
assert_contains "$(cat "$TEST_TMP/a-stderr")" "task=$T_RUN" '(a) the stale lock is named on stderr'
assert_contains "$(cat "$TEST_TMP/a-stderr")" 'released' '(a) the self-held stale lock is released'
assert_file_exists "$FAKE_DIR/release-calls" '(a) one lock release call went out'
assert_contains "$(cat "$FAKE_DIR/release-calls")" "digest:$T_RUN" '(a) the release named the ticket'
# The seat has headroom again: the open ticket is dispatched.
i=0; calls=""
while [ "$i" -lt 100 ]; do
  calls="$(cat "$FAKE_CALLS" 2>/dev/null)"
  [ -n "$calls" ] && break
  i=$((i + 1)); sleep 0.05
done
assert_contains "$calls" "--task $T_OPEN --foreground" '(a) the open ticket is dispatched'
assert_contains "$out" '"started":1' '(a) the row counts the start'
assert_contains "$out" '"running":0' '(a) nothing counts as in flight'
assert_contains "$out" '"state_running":0' '(a) the stuck running label is not counted'
assert_contains "$out" '"digest_locks":0' '(a) the stale lock is not counted'
assert_not_contains "$out" '"reason":"per_seat_cap"' '(a) no cap reason with the lock gone'
assert_not_contains "$out" '"reason":"locked"' '(a) the ticket is no longer locked out'
assert_not_contains "$(cat "$FAKE_DIR/locks")" "digest:$T_RUN" '(a) the released lock is gone from the store'

# ---- (e) the same fixture in a dry run: the lock is left held, nothing released ---------------------
reset_fixture "[{\"task_id\":\"$T_RUN\",\"state\":\"running\",\"title\":\"stuck running\",\"refill_ok\":true},{\"task_id\":\"$T_OPEN\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"open one\",\"refill_ok\":true}]"
write_locks "$(lock_row "$T_RUN" ns/box/alpha "" "" "$((NOW_EPOCH + 120))")"
out="$(AUTOPILOT_REFILL_PER_SEAT=1 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run --json 2>"$TEST_TMP/e-stderr")"; rc=$?
assert_eq "$rc" '0' '(e) dry run exits 0'
assert_file_absent "$FAKE_DIR/release-calls" '(e) a dry run makes no lock release call'
assert_contains "$(cat "$FAKE_DIR/locks")" "digest:$T_RUN" '(e) the dry run left the lock held'
assert_not_contains "$(cat "$FAKE_DIR/fleet-calls")" 'lock release' '(e) no release in the fleet call log either'
assert_contains "$out" '"running":0' '(e) the stale lock still does not count in a dry run'
assert_not_contains "$out" '"reason":"per_seat_cap"' '(e) the dry run sees the freed seat'
assert_contains "$out" '"started":0' '(e) the dry run starts nothing'

# ---- (b) a live child keeps the ticket counted --------------------------------------------------------
reset_fixture "[{\"task_id\":\"$T_CHLD\",\"state\":\"running\",\"title\":\"lane child\",\"refill_ok\":true}]"
write_locks
printf '{"seats":[{"seat":"ns/box/alpha","children":[{"child_id":"lane-x","task_id":"%s","engine":"claude"}]}]}\n' "$T_CHLD" > "$FAKE_DIR/child-live"
run_sweep "$TEST_TMP/b-stderr" AUTOPILOT_REFILL_PER_SEAT=1
assert_eq "$rc" '0' '(b) sweep exits 0'
assert_contains "$out" '"running":1' '(b) the live-child ticket counts as in flight'
assert_contains "$out" '"state_running":1' '(b) counted through the running row'
assert_contains "$out" '"started":0' '(b) the running ticket itself is not re-dispatched'
rm -f "$FAKE_DIR/child-live"

# ---- (c) progress inside the window keeps the ticket counted -----------------------------------------
reset_fixture "[{\"task_id\":\"$T_PRG\",\"state\":\"running\",\"title\":\"progress row\",\"refill_ok\":true}]"
write_locks
node -e '
  const fs = require("fs");
  const q = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  for (const r of q) if (r.task_id === process.argv[2]) r.last_progress_at = process.argv[3];
  fs.writeFileSync(process.argv[1], JSON.stringify(q));
' "$FAKE_DIR/queue" "$T_PRG" "$(date -u -d '2 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
run_sweep "$TEST_TMP/c-stderr" AUTOPILOT_REFILL_PER_SEAT=1
assert_eq "$rc" '0' '(c) sweep exits 0'
assert_contains "$out" '"running":1' '(c) recent progress keeps the ticket counted'
assert_contains "$out" '"state_running":1' '(c) counted through the running row'
# Stale progress (2 hours ago, outside the window) frees the ticket: with the open ticket in the
# queue the seat dispatches it.
reset_fixture "[{\"task_id\":\"$T_PRG\",\"state\":\"running\",\"title\":\"progress row\",\"refill_ok\":true},{\"task_id\":\"$T_OPEN\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"open one\",\"refill_ok\":true}]"
write_locks
node -e '
  const fs = require("fs");
  const q = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  for (const r of q) if (r.task_id === process.argv[2]) r.last_progress_at = process.argv[3];
  fs.writeFileSync(process.argv[1], JSON.stringify(q));
' "$FAKE_DIR/queue" "$T_PRG" "$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%SZ)"
run_sweep "$TEST_TMP/c2-stderr" AUTOPILOT_REFILL_PER_SEAT=1
assert_contains "$out" '"running":0' '(c) stale progress is not counted'
i=0; calls=""
while [ "$i" -lt 100 ]; do
  calls="$(cat "$FAKE_CALLS" 2>/dev/null)"
  [ -n "$calls" ] && break
  i=$((i + 1)); sleep 0.05
done
assert_contains "$calls" "--task $T_OPEN --foreground" '(c) the freed seat dispatches the open ticket'

# ---- (d) a just-taken lock (no progress yet) is counted, not missed -----------------------------------
reset_fixture "[{\"task_id\":\"$T_LOCK\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"just started\",\"refill_ok\":true}]"
write_locks "$(lock_row "$T_LOCK" ns/box/alpha "" "$((NOW_EPOCH - 60))" "$((NOW_EPOCH + 5940))")"
run_sweep "$TEST_TMP/d-stderr" AUTOPILOT_REFILL_PER_SEAT=1
assert_eq "$rc" '0' '(d) sweep exits 0'
assert_contains "$out" '"running":1' '(d) the fresh lock counts as in flight'
assert_contains "$out" '"digest_locks":1' '(d) counted through the digest lock'
assert_contains "$out" '"reason":"locked"' '(d) the ticket stays off the startable list'
assert_contains "$out" '"started":0' '(d) a just-started dispatch is not re-dispatched'
assert_file_absent "$FAKE_DIR/release-calls" '(d) a fresh lock is never released'

# ---- (f) a stale lock held by ANOTHER courier: logged, not released, seat freed -----------------------
reset_fixture "[{\"task_id\":\"$T_FORE\",\"state\":\"running\",\"title\":\"foreign stale\",\"refill_ok\":true},{\"task_id\":\"$T_OPEN\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"open one\",\"refill_ok\":true}]"
write_locks "$(lock_row "$T_FORE" other-courier other-seat "" "$((NOW_EPOCH + 120))")"
run_sweep "$TEST_TMP/f-stderr" AUTOPILOT_REFILL_PER_SEAT=1
assert_eq "$rc" '0' '(f) sweep exits 0'
assert_contains "$(cat "$TEST_TMP/f-stderr")" "task=$T_FORE" '(f) the foreign stale lock is named on stderr'
assert_contains "$(cat "$TEST_TMP/f-stderr")" 'not_holder' '(f) the line says not_holder'
assert_file_absent "$FAKE_DIR/release-calls" '(f) a not_holder lock is never released'
assert_contains "$(cat "$FAKE_DIR/locks")" "digest:$T_FORE" '(f) the foreign lock is left in place'
assert_contains "$out" '"running":0' '(f) the foreign stale lock is not counted'
i=0; calls=""
while [ "$i" -lt 100 ]; do
  calls="$(cat "$FAKE_CALLS" 2>/dev/null)"
  [ -n "$calls" ] && break
  i=$((i + 1)); sleep 0.05
done
assert_contains "$calls" "--task $T_OPEN --foreground" '(f) the freed seat dispatches the open ticket'

# ---- (g) the window is REFILL_SWEEP_LIVE_MINUTES (default 30), not a constant -------------------------
reset_fixture "[{\"task_id\":\"$T_WIND\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"window\",\"refill_ok\":true}]"
write_locks "$(lock_row "$T_WIND" ns/box/alpha "" "$((NOW_EPOCH - 600))" "$((NOW_EPOCH + 5400))")"
# 10 minutes old: inside the default 30-minute window.
run_sweep "$TEST_TMP/g1-stderr" AUTOPILOT_REFILL_PER_SEAT=1
assert_contains "$out" '"digest_locks":1' '(g) a 10-minute-old lock is live at the default window'
# Written back: the fixture re-takes the lock for the next round.
write_locks "$(lock_row "$T_WIND" ns/box/alpha "" "$((NOW_EPOCH - 600))" "$((NOW_EPOCH + 5400))")"
run_sweep "$TEST_TMP/g2-stderr" AUTOPILOT_REFILL_PER_SEAT=1 REFILL_SWEEP_LIVE_MINUTES=5
assert_contains "$out" '"digest_locks":0' '(g) the same lock is stale at a 5-minute window'
assert_contains "$(cat "$TEST_TMP/g2-stderr")" "released" '(g) the now-stale self-held lock is released'
out="$(REFILL_SWEEP_LIVE_MINUTES=abc bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '2' '(g) a non-integer window is a usage error'
assert_contains "$out" 'REFILL_SWEEP_LIVE_MINUTES' '(g) the usage error names the variable'

# ---- (h) an unreadable lock list keeps the current failure: exit 3, nothing dispatched -----------------
reset_fixture "[{\"task_id\":\"$T_OPEN\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"open one\",\"refill_ok\":true}]"
write_locks
out="$(LOCKLIST_FAIL=1 bash "$SCRIPT" --repo-root "$REPO_ROOT" --seat alpha --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '3' '(h) an unreadable lock list exits 3 as before'
assert_contains "$out" 'lock list unreadable' '(h) the failure is named'
assert_file_absent "$FAKE_DIR/refill-called" '(h) nothing is dispatched on the unreadable list'

# ---- (i) a lock with no time at all is undecidable: counted, never disposed ----------------------------
reset_fixture "[{\"task_id\":\"$T_INDE\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"no times\",\"refill_ok\":true}]"
write_locks "$(lock_row "$T_INDE" ns/box/alpha)"
run_sweep "$TEST_TMP/i-stderr" AUTOPILOT_REFILL_PER_SEAT=1
assert_contains "$out" '"digest_locks":1' '(i) an age-undecidable lock still counts'
assert_contains "$out" '"running":1' '(i) the ticket stays in flight'
assert_file_absent "$FAKE_DIR/release-calls" '(i) an undecidable lock is never released'

# ---- (j) a refused release: one attempt, one line, the seat is still freed ------------------------------
reset_fixture "[{\"task_id\":\"$T_REL\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"release refused\",\"refill_ok\":true},{\"task_id\":\"$T_OPEN\",\"state\":\"open\",\"priority\":\"P2\",\"title\":\"open one\",\"refill_ok\":true}]"
write_locks "$(lock_row "$T_REL" ns/box/alpha "" "" "$((NOW_EPOCH + 120))")"
: > "$FAKE_DIR/release-fail"
run_sweep "$TEST_TMP/j-stderr" AUTOPILOT_REFILL_PER_SEAT=1
assert_eq "$rc" '0' '(j) a refused release never fails the sweep'
assert_eq "$(grep -c . "$FAKE_DIR/release-calls" 2>/dev/null)" '1' '(j) exactly one release attempt, no retry'
assert_contains "$(cat "$TEST_TMP/j-stderr")" "task=$T_REL" '(j) the refused release is named on stderr'
assert_contains "$(grep -c "task=$T_REL" "$TEST_TMP/j-stderr" 2>/dev/null || true)" '1' '(j) exactly one line names the ticket'
i=0; calls=""
while [ "$i" -lt 100 ]; do
  calls="$(cat "$FAKE_CALLS" 2>/dev/null)"
  [ -n "$calls" ] && break
  i=$((i + 1)); sleep 0.05
done
assert_contains "$calls" "--task $T_OPEN --foreground" '(j) the sweep-side count is freed even when the hub keeps the lock'

finalize_test
