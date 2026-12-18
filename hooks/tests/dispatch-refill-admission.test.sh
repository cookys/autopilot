#!/usr/bin/env bash
# dispatch-refill-admission.test.sh — the renewable per-ticket admission lease (refill-unification
# step 2, centralize admission) in scripts/dispatch-refill.sh.
#   A. the same ticket admitted twice concurrently: the second is refused — ONE ticket-run call
#      (the counting stub records every call), one blocked row, exit 0, nothing started.
#      A mutant with the admission gate removed double-dispatches: RED before GREEN.
#   B. lease expired + holder pid gone: the next admission TAKES IT OVER, REUSING the original
#      attempt_id. A mutant that mints a fresh attempt_id on takeover is RED before GREEN.
#   C. the 9th admission is refused: the total cap is 8 (the digest-slot census counts the
#      external workers' holds); with all 8 slots held the 9th admission starts nothing, and with
#      the slots free the same 9th ticket is admitted under its own lease (the refusal was the
#      cap, not the store).
# Sandbox HOME, fake fleet, fake ticket-run counting stub. No real fleet, no real engine.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/dispatch-refill-fixture.sh"

# ---- the counting stub ------------------------------------------------------------------------------------
# The stub IS the dispatch-hetero/ticket-run stand-in (the rail a refill dispatch rides): it
# records ONE line per call into $STUB_CALLS_FILE and nothing else. Any call recorded here
# started a real run — a refusal that started nothing records nothing.
STUB_CALLS_FILE="$TEST_TMP/stub-calls.txt"
: > "$STUB_CALLS_FILE"
cat > "$FAKE_TICKET_RUN" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$STUB_CALLS_FILE"
out=""; prev=""
for a in "\$@"; do
  [ "\$prev" = "--out" ] && out="\$a"
  prev="\$a"
done
[ -n "\$out" ] && printf '{"terminal":"merged"}\n' > "\$out"
exit 0
EOF
chmod +x "$FAKE_TICKET_RUN"

STATE="$TEST_TMP/home/.autopilot/state"
LEASE_DIR="$STATE/refill-leases"
ADMISSION="$STATE/refill-admission.jsonl"
mkdir -p "$STATE"
export AUTOPILOT_STATE_DIR="$STATE"

# The stub queue: 12 valid, startable, never-merged ids, all `open`, no waiting_on, all P2 (the
# row order decides the pick). ID_A is NOT here — the fixture repo carries ID_A's merge commit.
# 26 chars exactly, Crockford base32 (no I, L, O, U): '01MVTA' + 2 digits + 18 A's.
stub_id() { printf '01MVTA%02dAAAAAAAAAAAAAAAAAA' "$1"; }
write_stub_queue() {
  local i first=1
  {
    printf '[\n'
    for i in $(seq 1 12); do
      if [ "$first" = 1 ]; then first=0; else printf ',\n'; fi
      printf '{"task_id":"%s","state":"open","waiting_on":null,"priority":"P2","created_at":"2026-12-12T%02d:00:00Z","title":"stub %d"}' "$(stub_id "$i")" "$i" "$i"
    done
    printf '\n]\n'
  } > "$FLEET_MODE_DIR/queue"
}

# ---- case A: the same ticket admitted twice concurrently -------------------------------------------------
# Both admissions pin the SAME ticket (--task), so the lease store is the only thing that can
# stop the second: the first takes the record, the second finds it unexpired and is refused.
# The pinned ticket's OWN show row must say open with no wait (the pinned eligibility reads it,
# not the queue). The first admission is DETACHED and slow (the stub sleeps): D returns while the
# run is still in flight, so the second admission lands CONCURRENTLY against the live lease; the
# record's holder is D itself (dead by then) but an UNEXPIRED lease refuses regardless of pid —
# the renewal cadence, not the pid, is the liveness contract.
setup_fleet
write_stub_queue
printf '{"title":"concurrent ticket","body":"do the thing","state":"open","waiting_on":null}\n' > "$FLEET_MODE_DIR/show_body"
clear_lease_store
sed 's/^exit 0$/sleep 3; exit 0/' "$FAKE_TICKET_RUN" > "$TEST_TMP/stub-slow.sh"
chmod +x "$TEST_TMP/stub-slow.sh"
DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/stub-slow.sh" run_refill --task "$ID_B" > "$TEST_TMP/caseA-first.out" 2>&1
rc_a1=$?
out_a1="$(cat "$TEST_TMP/caseA-first.out")"
assert_eq "$rc_a1" "0" "caseA: first admission exits 0 (detached, the run is in flight)"
assert_contains "$out_a1" "refill: dispatched" "caseA: first admission dispatched"
# The second admission lands while the first run is still in flight (its lease is unexpired).
out_a2="$(run_refill --task "$ID_B" 2>&1)"; rc_a2=$?
assert_eq "$rc_a2" "0" "caseA: second admission exits 0 (a refusal is not an error)"
assert_contains "$out_a2" "refill: blocked" "caseA: second admission is refused with a blocked line"
assert_file_exists "$ADMISSION" "caseA: one blocked row was appended"
assert_contains "$(cat "$ADMISSION")" '"event":"blocked"' "caseA: the blocked row is an admission event"
assert_contains "$(cat "$ADMISSION")" "\"task_id\":\"$ID_B\"" "caseA: the blocked row names the ticket"
n_calls="$(grep -c . "$STUB_CALLS_FILE" 2>/dev/null || true)"
assert_eq "$n_calls" "1" "caseA: the counting stub was called exactly once (the refusal started nothing)"
# The detached wrapper finishes asynchronously: settle for its record end (rc 0 → stage=done
# removes the record — a later admission of the same ticket starts a FRESH attempt).
settle "[ ! -e '$LEASE_DIR/$ID_B.json' ]" || fail "caseA: the successful run never ended its lease record"

# RED (negative control): a mutant WITHOUT the admission gate double-dispatches the same ticket.
# The gate call is neutered by sed (rc forced to 0, no blocked row), so the mutant runs twice and
# BOTH calls land in the stub. A missed anchor fails the suite through sed_mutant itself.
MUT_A_DIR="$TEST_TMP/mutant-a"; mkdir -p "$MUT_A_DIR"
sed_mutant "$SCRIPT" "$MUT_A_DIR/dispatch-refill.sh" \
  's|lease_attempt="\$(lease_try "\$pick_id")"; lease_rc=\$?|lease_attempt="mutant"; lease_rc=0|' \
  || fail "caseA-red: could not build the gateless mutant"
ln -sf "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUT_A_DIR/check-fleet-task-merged.js"
ln -sf "$REPO_ROOT/scripts/lib" "$MUT_A_DIR/lib"
setup_fleet
write_stub_queue
printf '{"title":"concurrent ticket","body":"do the thing","state":"open","waiting_on":null}\n' > "$FLEET_MODE_DIR/show_body"
clear_lease_store; : > "$STUB_CALLS_FILE"
bash "$MUT_A_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_B" --foreground >/dev/null 2>&1 || true
bash "$MUT_A_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_B" --foreground >/dev/null 2>&1 || true
n_mut="$(grep -c . "$STUB_CALLS_FILE" 2>/dev/null || true)"
assert_eq "$n_mut" "2" "caseA-red: the gateless mutant double-dispatched (the lease gate is load-bearing)"
assert_file_absent "$ADMISSION" "caseA-red: the gateless mutant wrote no blocked row"

# GREEN again: the real script refuses the second admission of the same ticket (the two serial
# foreground runs are the same admission question — a completed run ends its record, but a
# still-running one (detached, unexpired) blocks the next).
setup_fleet
write_stub_queue
printf '{"title":"concurrent ticket","body":"do the thing","state":"open","waiting_on":null}\n' > "$FLEET_MODE_DIR/show_body"
clear_lease_store; : > "$STUB_CALLS_FILE"
DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/stub-slow.sh" run_refill --task "$ID_B" >/dev/null 2>&1 || true
settle "[ -e '$LEASE_DIR/$ID_B.json' ]" || true
out_ag2="$(run_refill --task "$ID_B" 2>&1)"; rc_ag2=$?
assert_eq "$rc_ag2" "0" "caseA-green: second admission exits 0 (blocked)"
assert_contains "$out_ag2" "refill: blocked" "caseA-green: the real script refused the second admission"
settle "[ ! -e '$LEASE_DIR/$ID_B.json' ]" || true
n_ag="$(grep -c . "$STUB_CALLS_FILE" 2>/dev/null || true)"
assert_eq "$n_ag" "1" "caseA-green: the real script called the stub exactly once"

# ---- case B: expired lease + dead holder → takeover reuses the attempt_id -----------------------------------
# The record is the shape an abandoned run leaves: stage=recovery, lease expired, holder gone.
# The proc-root seam (REFILL_CLAIM_PROC_ROOT, same shape as refill-claim.sh) confirms the death.
setup_fleet
write_stub_queue
printf '{"title":"concurrent ticket","body":"do the thing","state":"open","waiting_on":null}\n' > "$FLEET_MODE_DIR/show_body"
clear_lease_store; : > "$STUB_CALLS_FILE"
ATTEMPT_B="attemptb1234567890"
DEAD_PID=999999
PROC_ROOT="$TEST_TMP/proc"; mkdir -p "$PROC_ROOT"
printf 'dead\n' > "$PROC_ROOT/$DEAD_PID"
mkdir -p "$LEASE_DIR"
cat > "$LEASE_DIR/$ID_B.json" <<EOF
{"task_id":"$ID_B","attempt_id":"$ATTEMPT_B","stage":"recovery","lease_until":0,"pid":$DEAD_PID}
EOF
out_b="$(REFILL_CLAIM_PROC_ROOT="$PROC_ROOT" run_refill --task "$ID_B" --dry-run 2>&1)"; rc_b=$?
assert_eq "$rc_b" "0" "caseB: takeover admission exits 0"
assert_contains "$out_b" "attempt=$ATTEMPT_B" "caseB: the takeover REUSED the original attempt_id"
# The dry run ends its own record; the takeover proof is the printed attempt id. A live holder
# whose lease has NOT expired must still be refused (the takeover needs BOTH conditions).
printf 'alive\n' > "$PROC_ROOT/$DEAD_PID"
cat > "$LEASE_DIR/$ID_B.json" <<EOF
{"task_id":"$ID_B","attempt_id":"$ATTEMPT_B","stage":"running","lease_until":$(( $(date +%s) + 6000 )),"pid":$DEAD_PID}
EOF
out_bl="$(REFILL_CLAIM_PROC_ROOT="$PROC_ROOT" run_refill --task "$ID_B" --dry-run 2>&1)"; rc_bl=$?
assert_eq "$rc_bl" "0" "caseB2: a live holder's unexpired lease refuses with exit 0"
assert_contains "$out_bl" "refill: blocked" "caseB2: the live holder blocked the second admission"

# RED (negative control): a mutant that mints a fresh attempt_id on takeover prints a DIFFERENT id.
# The proc root is reset to DEAD first: with the holder alive the fixed script blocks (the correct
# answer) and the mutant would pass for the wrong reason; expired + dead is exactly the takeover
# shape where the reuse decision is made.
printf 'dead\n' > "$PROC_ROOT/$DEAD_PID"
MUT_B_DIR="$TEST_TMP/mutant-b"; mkdir -p "$MUT_B_DIR"
sed_mutant "$SCRIPT" "$MUT_B_DIR/dispatch-refill.sh" \
  's|rec.attempt_id = rec.attempt_id \|\| require("crypto").randomBytes(8).toString("hex");|rec.attempt_id = require("crypto").randomBytes(8).toString("hex");|' \
  || fail "caseB-red: could not build the fresh-attempt mutant"
ln -sf "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUT_B_DIR/check-fleet-task-merged.js"
ln -sf "$REPO_ROOT/scripts/lib" "$MUT_B_DIR/lib"
cat > "$LEASE_DIR/$ID_B.json" <<EOF
{"task_id":"$ID_B","attempt_id":"$ATTEMPT_B","stage":"recovery","lease_until":0,"pid":$DEAD_PID}
EOF
out_bm="$(REFILL_CLAIM_PROC_ROOT="$PROC_ROOT" bash "$MUT_B_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_B" --dry-run 2>&1)"
case "$out_bm" in
  *"attempt=$ATTEMPT_B"*) fail "caseB-red: the mutant reused the attempt_id (mutant broken, control inconclusive)" ;;
  *"attempt="*) : ;;  # RED confirmed: a fresh id, not the original.
  *) fail "caseB-red: the mutant printed no attempt at all: $out_bm" ;;
esac
# GREEN again: the real script reuses it (same expired + dead shape).
cat > "$LEASE_DIR/$ID_B.json" <<EOF
{"task_id":"$ID_B","attempt_id":"$ATTEMPT_B","stage":"recovery","lease_until":0,"pid":$DEAD_PID}
EOF
out_bg="$(REFILL_CLAIM_PROC_ROOT="$PROC_ROOT" bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_B" --dry-run 2>&1)"
assert_contains "$out_bg" "attempt=$ATTEMPT_B" "caseB-green: the real script reused the original attempt_id"

# ---- case C: the 9th admission is refused ------------------------------------------------------------------------
# The total cap is 8: the digest-slot census (digest-slot:1..8) counts the EXTERNAL workers'
# holds too — the fleet stub refuses all 8 slots (slots_busy names them), so a 9th admission
# starts nothing. In pinned mode the refusal is non-zero by design (D's pinned contract: a leased
# ticket is refused loudly, never silently re-selected). With the slots free the same 9th ticket
# IS admitted: the refusal was the cap, not the store.
setup_fleet
write_stub_queue
printf '{"title":"ninth ticket","body":"do the thing","state":"open","waiting_on":null}\n' > "$FLEET_MODE_DIR/show_body"
clear_lease_store; : > "$STUB_CALLS_FILE"
printf 'digest-slot:1 digest-slot:2 digest-slot:3 digest-slot:4 digest-slot:5 digest-slot:6 digest-slot:7 digest-slot:8\n' > "$FLEET_MODE_DIR/slots_busy"
ID9="$(stub_id 9)"
out_c="$(run_refill --task "$ID9" 2>&1)"; rc_c=$?
assert_neq "$rc_c" "0" "caseC: the 9th pinned admission is refused non-zero (pinned mode's loud refusal)"
assert_contains "$out_c" "slots full" "caseC: the 9th admission found no slot (cap of 8)"
assert_file_absent "$LEASE_DIR/$ID9.json" "caseC: the 9th ticket got no lease record"
n_c="$(grep -c . "$STUB_CALLS_FILE" 2>/dev/null || true)"
assert_eq "$n_c" "0" "caseC: the counting stub was never called"
# With the slots free, the same 9th ticket is admitted under its own fresh lease.
: > "$FLEET_MODE_DIR/slots_busy"
out_c2="$(run_refill --task "$ID9" --dry-run 2>&1)"; rc_c2=$?
assert_eq "$rc_c2" "0" "caseC2: with slots free the 9th admission exits 0"
assert_contains "$out_c2" "task=$ID9" "caseC2: the 9th ticket is the one admitted"
assert_contains "$out_c2" "attempt=" "caseC2: the 9th admission carries a fresh attempt id"

finalize_test