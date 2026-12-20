#!/usr/bin/env bash
# dispatch-board-fleet.test.sh — the fleet-facing dispatch board: publish args, --fleet merge, not-configured exit 3.
#
# (a) scripts/dispatch-board-publish.js sends exactly ONE `fleet metrics put seat.local_dispatch` with three
#     integer keys and --window-s 600, carrying ONLY this host's own seat row (the put is signed by the caller's
#     seat, so another seat's row must never go out); with no seat identity, nothing is sent (unknown, not 0).
# (a3) the ledger writer spawns publish in the background after every written row, at most one per seat per 5 s.
# (b) scripts/local-dispatch-board.js --fleet merges the published rows with the local board and prints the last
#     line 本機路數 已用 X / 92, X = sum of every seat's running; the TOTAL row and the JSON total are the MERGED
#     sums (a pre-merge total disagrees with the rows on screen — grok g2 fleet-total-stale); a non-JSON answer
#     degrades to the local board.
# (c) when `fleet metrics fleet` says metrics are not configured, --fleet exits 3 and relays that line verbatim.
# Each case carries a negative control. A fake `fleet` on PATH records every argv; sandbox state dirs only.
. "$(dirname "$0")/lib.sh"

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export DISPATCH_QUIET=1
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_IDENTITY_CACHE=0   # never read or write the real identity cache
# The writer's trigger is OFF for the unit-level cases below; (a3) turns it on and (a) never spawns it.
export AUTOPILOT_DISPATCH_BOARD_PUBLISH=off
# Every fleet-family env var cleared: cases below set exactly what they test. FLEET_BIN is the fleet-task.js
# resolver (lib.sh pins it at a nonexistent path); the publisher and the board resolve through AUTOPILOT_FLEET_BIN.
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT FLEET_BIN AUTOPILOT_FLEET_BIN \
  AUTOPILOT_REQUESTER_MEMBER CLAUDE_CODE_SESSION_ID 2>/dev/null || true

# ---- fake fleet: records every invocation; answers the verbs the two scripts use ----------------------------
FAKE_DIR="$TEST_TMP/fake-bin"; mkdir -p "$FAKE_DIR"
export ARGV_LOG="$TEST_TMP/fleet-argv.log"
export ROWS_JSON="$TEST_TMP/fleet-rows.json"     # what `metrics fleet` prints (default: a valid empty list)
export CURRENT_RC=0
cat > "$FAKE_DIR/fleet" <<'EOS'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$ARGV_LOG"
case "$1 $2" in
  "metrics put") exit 0;;
  "metrics fleet")
    if [ "${CURRENT_RC:-0}" != "0" ]; then
      echo "fleet metrics: metrics not configured: add a [metrics] table (read_url, pinned_fingerprint_sha256) to hub.toml" >&2
      exit 1
    fi
    cat "$ROWS_JSON"
    exit 0;;
  "metrics current")
    echo "404 unknown_query" >&2
    exit 1;;
  "whoami") printf 'namespace: test\nerror: no courier in a test sandbox\n' >&2; exit 1;;
  *) exit 1;;
esac
EOS
chmod +x "$FAKE_DIR/fleet"
export PATH="$FAKE_DIR:$PATH"
export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"
printf '[]\n' > "$ROWS_JSON"

STATE="$TEST_TMP/state"; mkdir -p "$STATE"
export AUTOPILOT_STATE_DIR="$STATE"
PUBLISH="$REPO_ROOT/scripts/dispatch-board-publish.js"
BOARD="$REPO_ROOT/scripts/local-dispatch-board.js"

# Pinned clock: 2026-12-12T03:00:00Z (today = 2026-12-12 UTC), exported as LOCAL_BOARD_NOW so the board (which
# has no --now) and the publisher (--now) count the same instant. Ledger rows: this seat has 1 running local run,
# 2 committed today — done-1 is the day's first local run (never a refill), done-2 starts exactly 60 s before
# done-1's end, inside the 180 s window, so it is one refill; the live run started 180 s after done-2's end
# (outside the window, so it adds no second refill). The other seat has 3 running, 0 committed.
NOW="$(node -e 'process.stdout.write(String(Date.UTC(2026,11,12,3,0,0)/1000))')"
export LOCAL_BOARD_NOW="$NOW"
ledger() {
  local seat="$1" running="$2" done_n="$3" prefix="$4"
  local i
  # Live rows: i=1 starts 180 s before now (inside the 30-min stale window), each later one 60 s later.
  for i in $(seq 1 "$running"); do
    printf '{"schema":"dispatch_usage/1","run_id":"%s-live-%s","seat":"%s","host":"h","requester":{"member":null},"role":"implementer","runner":"cc-shim","model":"qwen-local","status":"running","started_at":%s,"ended_at":null}\n' \
      "$prefix" "$i" "$seat" "$((NOW - 180 + (i - 1) * 60))"
  done
  local end start
  # Committed rows: done-i ENDS at NOW-600-(i-1)*120, starts 120 s before — done-1 02:48→02:50, done-2 02:46→02:48,
  # a 0-second end->start gap (inside the window). Nothing else sits between done-2 and the live run.
  for i in $(seq 1 "$done_n"); do
    end=$((NOW - 600 - (i - 1) * 120)); start=$((end - 120))
    printf '{"schema":"dispatch_usage/1","run_id":"%s-done-%s","seat":"%s","host":"h","requester":{"member":null},"role":"implementer","runner":"cc-shim","model":"qwen-local","status":"committed","started_at":%s,"ended_at":%s}\n' \
      "$prefix" "$i" "$seat" "$start" "$end"
  done
}

eq() { assert_eq "$2" "$1" "$3"; }

# ---- (a) publish: one put, own seat's numbers only, numeric args only -----------------------------------------
: > "$ARGV_LOG"
{
  ledger "ns/cour/me" 1 2 me
  ledger "ns/cour/other" 3 0 other
} > "$STATE/dispatch-usage-202612.jsonl"
FLEET_ADDRESS="ns/cour/me" node "$PUBLISH" --state-dir "$STATE" --now "$NOW" > "$TEST_TMP/pub.out" 2>"$TEST_TMP/pub.err"
eq "0" "$?" "(a) publish exits 0"
eq "1" "$(grep -c '^metrics put ' "$ARGV_LOG" || true)" "(a) exactly one metrics put"
PUT_LINE="$(grep '^metrics put ' "$ARGV_LOG" | head -1)"
eq "metrics put seat.local_dispatch running=1 done_today=2 refills_today=1 --window-s 600" "$PUT_LINE" \
  "(a) the put carries only this host's own seat row, three integer keys, window 600"
# Negative control: a second seat's row must NOT appear anywhere in the argv log.
eq "0" "$(grep -c 'ns/cour/other' "$ARGV_LOG" || true)" "(a) negative: the other seat's row never left this host"
eq "0" "$(grep -Ec 'run_id|seat=|qwen|cc-shim' "$ARGV_LOG" || true)" "(a) negative: no row body, seat name or runner in the argv"
# stdout is the one JSON line with the own row.
eq '{"seat":"ns/cour/me","running":1,"done_today":2,"refills_today":1,"sent":true}' "$(cat "$TEST_TMP/pub.out")" \
  "(a) stdout: the own row, sent"
# ---- (a1) fleet binary resolution: reader and publisher share one order -----------------------------------------
# AUTOPILOT_FLEET_BIN first, then FLEET_BIN, then `fleet` on PATH. (a1a): with ONLY FLEET_BIN set, the put must
# land in THAT binary's argv log, not in `fleet`'s — before the fix the publisher resolved AUTOPILOT_FLEET_BIN||fleet
# only, so a FLEET_BIN host published to the wrong binary while readFleet read the FLEET_BIN one. (a1b): AUTOPILOT_
# FLEET_BIN wins over FLEET_BIN on the publisher side too (its old default ignored FLEET_BIN entirely).
FLEET_ONLY_DIR="$TEST_TMP/fake-bin-only"; mkdir -p "$FLEET_ONLY_DIR"
export FLEET_ONLY_LOG="$TEST_TMP/fleet-only-argv.log"
export AUTOPILOT_BIN_LOG="$TEST_TMP/fleet-autopin-argv.log"
sed "s|\$ARGV_LOG|\$FLEET_ONLY_LOG|" "$FAKE_DIR/fleet" > "$FLEET_ONLY_DIR/fleet"
sed "s|\$ARGV_LOG|\$AUTOPILOT_BIN_LOG|" "$FAKE_DIR/fleet" > "$FAKE_DIR/fleet-autopin"
chmod +x "$FLEET_ONLY_DIR/fleet" "$FAKE_DIR/fleet-autopin"
: > "$ARGV_LOG"; : > "$FLEET_ONLY_LOG"; : > "$AUTOPILOT_BIN_LOG"
FLEET_ADDRESS="ns/cour/me" FLEET_BIN="$FLEET_ONLY_DIR/fleet" AUTOPILOT_FLEET_BIN= node "$PUBLISH" --state-dir "$STATE" --now "$NOW" \
  > "$TEST_TMP/pub1a.out" 2>/dev/null
eq '{"seat":"ns/cour/me","running":1,"done_today":2,"refills_today":1,"sent":true}' "$(cat "$TEST_TMP/pub1a.out")" \
  "(a1a) FLEET_BIN-only env: the put reports sent"
eq "1" "$(grep -c '^metrics put ' "$FLEET_ONLY_LOG" || true)" "(a1a) the put went to the FLEET_BIN binary"
eq "0" "$(grep -c '^metrics put ' "$ARGV_LOG" || true)" "(a1a) negative: the PATH fleet binary received no put (reader and publisher cannot split)"
# (a1b): AUTOPILOT_FLEET_BIN is set to a third binary while FLEET_BIN points at another: the put must go to the
# AUTOPILOT_FLEET_BIN one, and to nothing else. Fresh logs: (a1a)'s put sits in FLEET_ONLY_LOG.
: > "$ARGV_LOG"; : > "$FLEET_ONLY_LOG"; : > "$AUTOPILOT_BIN_LOG"
FLEET_ADDRESS="ns/cour/me" AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet-autopin" FLEET_BIN="$FLEET_ONLY_DIR/fleet" \
  node "$PUBLISH" --state-dir "$STATE" --now "$NOW" > "$TEST_TMP/pub1b.out" 2>/dev/null
eq '{"seat":"ns/cour/me","running":1,"done_today":2,"refills_today":1,"sent":true}' "$(cat "$TEST_TMP/pub1b.out")" \
  "(a1b) AUTOPILOT_FLEET_BIN env: the put reports sent"
eq "1" "$(grep -c '^metrics put ' "$AUTOPILOT_BIN_LOG" || true)" "(a1b) the put went to the AUTOPILOT_FLEET_BIN binary"
eq "0" "$(grep -c '^metrics put ' "$FLEET_ONLY_LOG" || true)" "(a1b) negative: FLEET_BIN did not receive the put (AUTOPILOT_FLEET_BIN wins)"
eq "0" "$(grep -c '^metrics put ' "$ARGV_LOG" || true)" "(a1b) negative: the PATH fleet binary received no put"

# ---- (a2) negative control: no seat identity -> nothing is sent, exit 0 ----------------------------------------
# The sandbox HOME has no identity cache and FLEET_BIN resolves nowhere, so the session lookup answers unknown.
: > "$ARGV_LOG"
node "$PUBLISH" --state-dir "$STATE" --now "$NOW" > "$TEST_TMP/pub2.out" 2>"$TEST_TMP/pub2.err"
eq "0" "$?" "(a2) publish exits 0 with no seat identity"
eq "0" "$(grep -c '^metrics put ' "$ARGV_LOG" || true)" "(a2) negative: no put without a seat identity (unknown is not 0)"
eq '{"seat":null,"running":null,"done_today":null,"refills_today":null,"sent":false}' "$(cat "$TEST_TMP/pub2.out")" \
  "(a2) stdout: nothing sent"

# ---- (a2b) FLEET_SEAT only: a real seat's hook env carries just this variable ---------------------------------
# The ledger may hold the seat bare (autopilot--claude) or as an address whose LAST segment is the slug
# (the writer resolves its seat from the FLEET_ADDRESS family, else FLEET_SEAT, else the session identity).
# A dedicated state dir keeps the (b) merged sums untouched. (a2) above is the negative half: with no identity
# at all, nothing is sent — unknown is not 0.
S5="$TEST_TMP/state-seatenv"; mkdir -p "$S5"
{
  ledger "autopilot--claude" 2 1 s5
  ledger "ns/other/autopilot--claude" 3 0 s5ns
} > "$S5/dispatch-usage-202612.jsonl"
: > "$ARGV_LOG"
FLEET_SEAT="autopilot--claude" node "$PUBLISH" --state-dir "$S5" --now "$NOW" > "$TEST_TMP/pub2b.out" 2>"$TEST_TMP/pub2b.err"
eq "0" "$?" "(a2b) publish exits 0 with FLEET_SEAT as the only seat identity"
eq "1" "$(grep -c '^metrics put ' "$ARGV_LOG" || true)" "(a2b) the put went out (FLEET_SEAT names the own seat)"
eq "metrics put seat.local_dispatch running=5 done_today=1 refills_today=0 --window-s 600" \
  "$(grep '^metrics put ' "$ARGV_LOG" | head -1)" \
  "(a2b) the put sums the bare-slug seat and the address whose last segment is the slug"
eq '{"seat":"autopilot--claude","running":5,"done_today":1,"refills_today":0,"sent":true}' "$(cat "$TEST_TMP/pub2b.out")" \
  "(a2b) stdout: the own row under the FLEET_SEAT name, sent"
# (a2c) detection order: an address identity outranks FLEET_SEAT — only the FLEET_ADDRESS seat's row goes out.
: > "$ARGV_LOG"
FLEET_ADDRESS="ns/cour/me" FLEET_SEAT="autopilot--claude" node "$PUBLISH" --state-dir "$STATE" --now "$NOW" \
  > "$TEST_TMP/pub2c.out" 2>/dev/null
eq "1" "$(grep -c '^metrics put ' "$ARGV_LOG" || true)" "(a2c) exactly one put"
eq '{"seat":"ns/cour/me","running":1,"done_today":2,"refills_today":1,"sent":true}' "$(cat "$TEST_TMP/pub2c.out")" \
  "(a2c) FLEET_ADDRESS outranks FLEET_SEAT: only the address seat's row is sent"

# ---- (a3) the writer trigger: a ledger row spawns publish in the background, throttled to one per 5 s ----------
# The trigger follows EVERY written row (the writer stamps + spawns inside appendRow), so the trigger case reads
# its own throwaway state dir: the big fixture above would let the spawned publisher send a second put mid-case.
TSTATE="$TEST_TMP/state-trig"; mkdir -p "$TSTATE"
printf '{"runner":"cc-shim","model":"qwen-local","status":"committed","run_id":"trig-1"}\n' > "$TEST_TMP/trig.json"
# The writer's courier probe (`fleet whoami`) also lands in ARGV_LOG, so the wait matches PUT lines only.
wait_for_put() {   # bounded wait for one `metrics put` line: no sleep loop beyond this
  local _
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    grep -q '^metrics put ' "$ARGV_LOG" 2>/dev/null && return 0
    sleep 0.2
  done
  return 1
}
# (a3) first write: the detached publisher publishes whatever state dir the env points at — here the throwaway,
# so exactly one put goes out. (Throttle stamp lives in the same dir.)
rm -f "$TSTATE"/dispatch-board-publish-*.ts
: > "$ARGV_LOG"
AUTOPILOT_DISPATCH_BOARD_PUBLISH=on AUTOPILOT_STATE_DIR="$TSTATE" FLEET_ADDRESS="ns/cour/me" \
  node "$REPO_ROOT/scripts/lib/dispatch-usage.js" append \
  --from-result "$TEST_TMP/trig.json" --role implementer --run-id trig-1 --ended-at "$NOW" >/dev/null 2>&1
wait_for_put
eq "1" "$(grep -c '^metrics put ' "$ARGV_LOG" || true)" "(a3) the writer's row spawned exactly one background publish"
# Negative control: a second write for the SAME seat inside the 5 s window stamps no second publish.
: > "$ARGV_LOG"
AUTOPILOT_DISPATCH_BOARD_PUBLISH=on AUTOPILOT_STATE_DIR="$TSTATE" FLEET_ADDRESS="ns/cour/me" \
  node "$REPO_ROOT/scripts/lib/dispatch-usage.js" append \
  --from-result "$TEST_TMP/trig.json" --role implementer --run-id trig-2 --ended-at "$((NOW + 1))" >/dev/null 2>&1
wait_for_put || true
sleep 1   # a late second put (unthrottled) would land here too; the assertion below sees it
eq "0" "$(grep -c '^metrics put ' "$ARGV_LOG" || true)" "(a3) negative: the 5 s throttle held, no second put for the same seat"
# Clean up the detached child's possible late put before switching the trigger off.
sleep 0.5
rm -f "$TSTATE"/dispatch-board-publish-*.ts

# (a4) grok g2 publish-dir-mismatch negative control: the trigger's throttle stamp and the detached child's
# AUTOPILOT_STATE_DIR must be the dir the row was JUST WRITTEN to — the dir the publisher will read — not a
# directory re-derived from the env. The writer's CLI has no --state-dir flag, so the mismatched-dir shape is
# built at the module level: appendRow with an explicit dir the env does not name. The writer copy resolves
# its __dirname-relative requires (./lib/..., ../dispatch-board-publish.js) through a symlink tree back to
# REPO_ROOT (the make_pre_tree pattern); AUTOPILOT_STATE_DIR points at a decoy dir holding a DIFFERENT row
# for the same seat, so a wrong-dir trigger publishes the decoy's numbers instead of the written row's.
#
# Timing: the detached child reads Date.now() ITSELF (no --now), so the fixture rows are stamped from the real
# clock — a row at real-now - 30 s counts as running (the stale window is 30 min; a future start is excluded).
# The writer's CLI has no --started-at, so the fixture rows carry one and the appended row carries the same
# instant (the append helper takes it as an argument). The decoy dir holds TWO countable running rows (the
# fixture row plus the writer's own row from the first append), so a wrong-dir trigger publishes running=2
# while the correct trigger publishes the written dir's running=1. The pinned NOW above stays the
# publisher's --now for the fixture-driven cases (a)/(a3); it is 2026-12-12, one day back.
WSTATE="$TEST_TMP/state-wdir"; mkdir -p "$WSTATE"
DSTATE="$TEST_TMP/state-decoy"; mkdir -p "$DSTATE"
WRUN_NOW="$(date +%s)"
WRUN_START="$((WRUN_NOW - 30))"
WFILE="$WSTATE/dispatch-usage-$(date -u -d "@$WRUN_NOW" +%Y%m).jsonl"
DFILE="$DSTATE/dispatch-usage-$(date -u -d "@$WRUN_NOW" +%Y%m).jsonl"
printf '{"schema":"dispatch_usage/1","run_id":"decoy-1","seat":"ns/cour/me","host":"h","requester":{"member":null},"role":"implementer","runner":"cc-shim","model":"qwen-local","status":"running","started_at":%s,"ended_at":null}\n' "$((WRUN_START - 60))" > "$DFILE"
printf '{"schema":"dispatch_usage/1","run_id":"decoy-2","seat":"ns/cour/me","host":"h","requester":{"member":null},"role":"implementer","runner":"cc-shim","model":"qwen-local","status":"running","started_at":%s,"ended_at":null}\n' "$WRUN_START" >> "$DFILE"
WTREE="$TEST_TMP/wtree"; mkdir -p "$WTREE/scripts"
# scripts/lib is a REAL dir of per-file symlinks, never one symlink to the repo's lib: the mutant below is
# written into it, and a directory symlink would send that write into the repo's scripts/lib/ itself.
mkdir -p "$WTREE/scripts/lib"
for e in "$REPO_ROOT"/scripts/lib/*.js; do ln -s "$e" "$WTREE/scripts/lib/$(basename "$e")"; done
ln -s "$REPO_ROOT/scripts/dispatch-board-publish.js" "$WTREE/scripts/dispatch-board-publish.js"
ln -s "$REPO_ROOT/scripts/local-dispatch-board.js" "$WTREE/scripts/local-dispatch-board.js"
cat > "$TEST_TMP/wdir-append.js" <<'EOS'
const { normalizeRow, appendRow } = require(process.argv[2]);
const startedAt = Number(process.argv[4]);
const seat = process.argv[5];
const dir = process.argv[6];
const row = normalizeRow(JSON.parse(process.argv[3]));
row.started_at = startedAt;
row.seat = seat; // the module-level shape: the CLI fills the seat from env, a direct appendRow caller may not
const r = appendRow(row, { dir, env: process.env });
process.stdout.write(`${r.ok ? 'ok' : 'fail'}\n`);
EOS
# wait_for_stamp <dir> <seat>: bounded wait for this seat's throttle stamp in <dir> (no sleep loop beyond this)
wait_for_stamp() {
  local _ f
  f="$1"/dispatch-board-publish-"${2//\//_}"-*.ts
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    # shellcheck disable=SC2086
    ls $f >/dev/null 2>&1 && return 0
    sleep 0.2
  done
  return 1
}
: > "$ARGV_LOG"; rm -f "$WSTATE"/dispatch-board-publish-*.ts "$DSTATE"/dispatch-board-publish-*.ts
# A row the child would COUNT: the writer CLI has no --started-at, so the fixture row in the written dir
# carries one (the CLI path cannot produce a row at real-now - 30 s; the module-level appendRow can).
printf '{"schema":"dispatch_usage/1","run_id":"wdir-1","seat":"ns/cour/me","host":"h","requester":{"member":null},"role":"implementer","runner":"cc-shim","model":"qwen-local","status":"running","started_at":%s,"ended_at":null}\n' "$WRUN_START" > "$WFILE"
AUTOPILOT_DISPATCH_BOARD_PUBLISH=on AUTOPILOT_STATE_DIR="$DSTATE" FLEET_ADDRESS="ns/cour/me" \
  node "$TEST_TMP/wdir-append.js" "$WTREE/scripts/lib/dispatch-usage.js" \
  '{"runner":"cc-shim","model":"qwen-local","status":"running","run_id":"wdir-1"}' "$WRUN_START" "ns/cour/me" "$WSTATE" >/dev/null 2>&1
eq "ok" "$(node "$TEST_TMP/wdir-append.js" "$WTREE/scripts/lib/dispatch-usage.js" \
  '{"runner":"cc-shim","model":"qwen-local","status":"running","run_id":"wdir-1"}' "$WRUN_START" "ns/cour/me" "$WSTATE" 2>/dev/null)" \
  "(a4) the writer appended the row under the explicit dir"
wait_for_stamp "$WSTATE" "ns/cour/me"
eq "1" "$(ls "$WSTATE"/dispatch-board-publish-*.ts 2>/dev/null | wc -l | tr -d ' ')" \
  "(a4) the throttle stamp landed in the dir the row was just written to"
eq "0" "$(ls "$DSTATE"/dispatch-board-publish-*.ts 2>/dev/null | wc -l | tr -d ' ')" \
  "(a4) negative: the env-derived dir got no stamp (the trigger does not re-derive the dir from env)"
# The detached child must read the just-written dir, not the env's: with the trigger pointing at the env dir,
# the put would carry the decoy's running=2 instead of the written row's running=1 (done_today/refills 0).
wait_for_put
eq "metrics put seat.local_dispatch running=1 done_today=0 refills_today=0 --window-s 600" \
  "$(grep '^metrics put ' "$ARGV_LOG" | head -1)" \
  "(a4) the spawned publisher read the just-written dir, not the env-derived one"
# Negative control (mutant of the fix): the trigger re-derives the dir from the env — the pre-fix behaviour.
# The mutant copy sits beside the real one in the symlinked tree, so its __dirname-relative requires still
# resolve. Its spawn line is sed-reverted; the stamp assertion must go red for THIS mutant (a green suite
# would mean the control proves nothing).
sed_mutant "$REPO_ROOT/scripts/lib/dispatch-usage.js" "$WTREE/scripts/lib/mut-wdir.js" 's/spawnBoardPublish(o.env || process.env, row.seat, path.dirname(file));/spawnBoardPublish(o.env || process.env, row.seat, ledgerDir(o.env || process.env));/'
eq "0" "$?" "(a4) negative control ran: the wrong-dir mutant was built"
: > "$ARGV_LOG"; rm -f "$WSTATE"/dispatch-board-publish-*.ts "$DSTATE"/dispatch-board-publish-*.ts
AUTOPILOT_DISPATCH_BOARD_PUBLISH=on AUTOPILOT_STATE_DIR="$DSTATE" FLEET_ADDRESS="ns/cour/me" \
  node "$TEST_TMP/wdir-append.js" "$WTREE/scripts/lib/mut-wdir.js" \
  '{"runner":"cc-shim","model":"qwen-local","status":"running","run_id":"wdir-1"}' "$WRUN_START" "ns/cour/me" "$WSTATE" >/dev/null 2>&1
wait_for_stamp "$DSTATE" "ns/cour/me"
assert_neq "1" "$(ls "$WSTATE"/dispatch-board-publish-*.ts 2>/dev/null | wc -l | tr -d ' ')" \
  "(a4) negative: the wrong-dir mutant stamped the env-derived dir, leaving the written dir unstamped"
wait_for_put || true
sleep 1   # a late mutant put (unthrottled decoy read) would land here too; the assertion below sees it
assert_contains "$(cat "$ARGV_LOG")" "running=2" \
  "(a4) negative: the wrong-dir mutant's publisher read the decoy ledger (running=2) instead of the written row's (running=1)"
: > "$ARGV_LOG"
# Clean up this seat's possible late put before switching the trigger off (same contract as (a3)).
sleep 0.5
rm -f "$WSTATE"/dispatch-board-publish-*.ts "$DSTATE"/dispatch-board-publish-*.ts

# ---- (b) --fleet merges the published rows with the local board ------------------------------------------------
# Rows shaped like `fleet metrics fleet seat.local_dispatch --json` seat rows: the publisher's own shape plus
# a remote-only seat. Local rows win on a shared seat; the remote seat joins; 已用 = 1 (me) + 3 (other) + 4 (remote).
printf '[{"seat":"ns/cour/me","values":{"running":1,"done_today":2,"refills_today":1}},
       {"seat":"ns/cour/remote","values":{"running":4,"done_today":7,"refills_today":2}}]\n' > "$ROWS_JSON"
OUT="$(node "$BOARD" --state-dir "$STATE" --date 2026-12-12 --fleet 2>"$TEST_TMP/fleet.err")"; RC=$?
eq "0" "$RC" "(b) --fleet exits 0"
LAST_LINE="$(printf '%s\n' "$OUT" | tail -1)"
eq "本機路數 已用 8 / 92" "$LAST_LINE" "(b) last line: 1 + 3 local + 4 remote running, over the 92-lane budget"
assert_contains "$OUT" "ns/cour/remote" "(b) the remote-only seat joined the board"
assert_contains "$OUT" "ns/cour/me" "(b) the local seat kept its row"
assert_contains "$OUT" "running_local" "(b) the per-seat header still prints"
# The TOTAL row and the JSON total are the MERGED sums, not the pre-merge local board (grok g2 fleet-total-stale):
# remote rows join running 8 / done 9 / refills 3, so a total of 4 / 2 / 1 would disagree with the rows on screen.
# The table is fixed-width, so the numbers are read out of the padded row rather than matched as one string.
row_nums() { printf '%s\n' "$1" | grep '^TOTAL' | tr -s ' ' ' ' | sed 's/^TOTAL //; s/ $//'; }
TOTAL_ROW="$(row_nums "$OUT")"
eq "8 9 3" "$TOTAL_ROW" "(b) the TOTAL row sums the merged seats (running / done / refills), not the local board"
OUTJ="$(node "$BOARD" --state-dir "$STATE" --date 2026-12-12 --fleet --json 2>/dev/null)"
TOTAL_J="$(printf '%s\n' "$OUTJ" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write(`${o.total.running_local} ${o.total.handed_in_today} ${o.total.refills_today}`)})')"
eq "8 9 3" "$TOTAL_J" "(b) the JSON total is the merged sum too"
eq "0" "$(grep -c '^metrics current ' "$ARGV_LOG" || true)" "(b) negative: the old metrics current query is not called"
grep -q '^metrics fleet seat.local_dispatch --json$' "$ARGV_LOG"
eq "0" "$?" "(b) --fleet reads seat metrics via metrics fleet"
# Negative controls, mutants of the fix: each swaps one output back to the pre-merge total, which must redden the
# two assertions above — the sums only pass because the merged total is re-computed. The mutant boards need
# scripts/lib/state-dir.js beside them (the board requires ./lib/state-dir) and must still exit 0 with a TOTAL
# row, so each control goes red for the wrong-sum reason, not a crash.
MUT_DIR="$TEST_TMP/mut-total"; mkdir -p "$MUT_DIR/lib"
cp "$REPO_ROOT/scripts/lib/state-dir.js" "$MUT_DIR/lib/state-dir.js"
sed_mutant "$BOARD" "$MUT_DIR/mut-table.js" 's/total: merged ? merged.total : total/total/'
OUTMT="$(node "$MUT_DIR/mut-table.js" --state-dir "$STATE" --date 2026-12-12 --fleet 2>/dev/null)"; RCT=$?
eq "0" "$RCT" "(b) negative control ran: the table mutant board exits 0"
assert_neq "8 9 3" "$(row_nums "$OUTMT")" "(b) negative: the table's pre-merge TOTAL disagrees with the merged rows"
sed_mutant "$BOARD" "$MUT_DIR/mut-json.js" 's/const outTotal = merged ? merged.total : total;/const outTotal = total;/'
OUTMJ="$(node "$MUT_DIR/mut-json.js" --state-dir "$STATE" --date 2026-12-12 --fleet --json 2>/dev/null)"; RCJ=$?
eq "0" "$RCJ" "(b) negative control ran: the JSON mutant board exits 0"
TOTAL_JM="$(printf '%s\n' "$OUTMJ" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write(`${o.total.running_local} ${o.total.handed_in_today} ${o.total.refills_today}`)})')"
assert_neq "8 9 3" "$TOTAL_JM" "(b) negative: the JSON pre-merge total disagrees with the merged rows"
# Negative control: a non-JSON answer degrades to the local board — exit 0, but NO fleet line as if it succeeded.
printf 'not json\n' > "$ROWS_JSON"
OUT2="$(node "$BOARD" --state-dir "$STATE" --date 2026-12-12 --fleet 2>"$TEST_TMP/fleet2.err")"; RC2=$?
eq "0" "$RC2" "(b2) a non-JSON answer degrades to the local board, exit 0"
assert_not_contains "$OUT2" "本機路數" "(b2) negative: no fleet line was printed as if the merge succeeded"
printf '[]\n' > "$ROWS_JSON"

# ---- (c) metrics not configured: exit 3, the CLI's own line relayed verbatim ----------------------------------
export CURRENT_RC=1
OUT3="$(node "$BOARD" --state-dir "$STATE" --date 2026-12-12 --fleet 2>"$TEST_TMP/fleet3.err")"; RC3=$?
eq "3" "$RC3" "(c) exit 3 when metrics are not configured"
eq "" "$OUT3" "(c) nothing printed as if the board were complete"
assert_contains "$(cat "$TEST_TMP/fleet3.err")" "metrics not configured" "(c) the CLI's own line is relayed"
export CURRENT_RC=0

finalize_test