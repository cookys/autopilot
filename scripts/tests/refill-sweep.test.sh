#!/usr/bin/env bash
# Negative control: 把在跑數改回 0（不數鎖），第一案要紅。流水線執行負對照。
. "$(dirname "$0")/../../hooks/tests/lib.sh"
SCRIPT="$REPO_ROOT/scripts/refill-sweep.sh"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
assert_eq "${AUTOPILOT_STATE_DIR:-$AUTOPILOT_HOME/state}" "$TEST_TMP/home/state" 'state directory is isolated from the caller'
export AUTOPILOT_REFILL_PER_SEAT=8 AUTOPILOT_REFILL_MACHINE_CAP=92
export FAKE_DIR="$TEST_TMP/fleet" FAKE_CALLS="$TEST_TMP/calls"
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
assert_contains "$out" '"running_source":"digest_locks"' 'case3: source'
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
