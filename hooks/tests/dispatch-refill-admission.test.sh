# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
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
      printf '{"task_id":"%s","state":"open","waiting_on":null,"priority":"P2","created_at":"2026-12-12T%02d:00:00Z","title":"stub %d","refill_ok":true}' "$(stub_id "$i")" "$i" "$i"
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
printf '{"title":"concurrent ticket","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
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
printf '{"title":"concurrent ticket","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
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
printf '{"title":"concurrent ticket","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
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
printf '{"title":"concurrent ticket","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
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
printf '{"title":"ninth ticket","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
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

# ---- case D: the detached renewal passes LEASE_TTL_SECS and refreshes the record's pid ----------------------
# The detached wrapper's renewal node call once passed dir, ticket and the LITERAL "running"
# while LEASE_TTL_SECS rode along as a dropped printf argument: ttl became Number("running")
# = NaN, so the first renewal wrote lease_until null — an expired record. The record's pid was
# the parent shell, which had already exited on the detached path, so the next admission saw an
# expired lease AND a dead pid and started a SECOND ticket-run while the first wrapper was still
# in flight. The fix: LEASE_TTL_SECS is the node ttl argument, and the live wrapper pid is
# stored and refreshed on every renewal.
# Proven WITHOUT waiting 2000s: the wrapper file is captured from $TMPDIR (the fixture pins it)
# by a real detached dispatch, its renewal cadence is scaled to 1s by sed on the captured copy,
# and the captured wrapper is RE-RUN against a prepared record — the whole wrapper, its own
# renewal loop included — and the record is asserted while the slow stub still runs.
setup_fleet
write_stub_queue
printf '{"title":"detached renewal ticket","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
clear_lease_store; : > "$STUB_CALLS_FILE"
rm -f "$TMPDIR"/dispatch-refill-wrap-*.sh
DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/stub-slow.sh" run_refill --task "$ID_B" > "$TEST_TMP/caseD-dispatch.out" 2>&1
rc_d=$?
assert_eq "$rc_d" "0" "caseD: the detached admission exits 0"
wrap_d="$(ls -t "$TMPDIR"/dispatch-refill-wrap-*.sh 2>/dev/null | head -n 1)"
if [ -z "$wrap_d" ]; then
  fail "caseD: no wrapper file captured in $TMPDIR"
else
  # Scale the renewal cadence 2000s -> 1s on the captured copy: the first renewal lands inside
  # the slow stub's 3s sleep window. Everything else (ttl argument, pid refresh, traps) is the
  # real generated wrapper. The re-run's record starts at stage=running with a FUTURE
  # lease_until: exactly the post-admission shape whose first renewal exposed the bug.
  sed 's/sleep 2000/sleep 1/' "$wrap_d" > "$TEST_TMP/caseD-wrap.sh"
  chmod +x "$TEST_TMP/caseD-wrap.sh"
  printf '{"task_id":"%s","attempt_id":"attemptd1234567890","stage":"running","lease_until":%d,"pid":%d}\n' \
    "$ID_B" "$(( $(date +%s) + 6000 ))" "$$" > "$LEASE_DIR/$ID_B.json"
  : > "$STUB_CALLS_FILE"
  bash "$TEST_TMP/caseD-wrap.sh" > "$TEST_TMP/caseD-wrap.log" 2>&1 &
  wrap_pid=$!
  # The stub sleeps 3s: the renewal must have fired (cadence 1s). The prepared record already
  # satisfies "numeric future lease_until with a live pid", so polling on that alone passes
  # BEFORE any renewal ran. The pid CHANGE is the renewal's signature: the loop refreshes
  # rec.pid to the LIVE wrapper pid every tick (the prepared pid is the test shell's $$).
  settle '[ "$(node -e "try{process.stdout.write(String(JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")).pid))}catch{}" "$LEASE_DIR/$ID_B.json" 2>/dev/null)" != "'"$$"'" ]' \
    || fail "caseD: the renewal never refreshed the record's pid to the live wrapper (pid refresh broken, or the stub ended too fast)"
  rec_d="$(cat "$LEASE_DIR/$ID_B.json" 2>/dev/null)"
  if node -e 'const r=JSON.parse(process.argv[1]); const ok=Number.isFinite(r.lease_until)&&r.lease_until>Date.now()/1000&&Number.isFinite(r.pid)&&r.pid>0; process.exit(ok?0:1)' "$rec_d" 2>/dev/null; then
    :
  else
    fail "caseD: ttl became NaN (lease_until not a future number) or the pid is not live: $rec_d"
  fi
  # The record's pid is the LIVE wrapper (the re-run shell), not the already-exited parent: a
  # dead pid on the record is what let the next admission take over and double-dispatch.
  if kill -0 "$wrap_pid" 2>/dev/null; then
    rec_pid="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).pid))' "$rec_d" 2>/dev/null)"
    assert_eq "$rec_pid" "$wrap_pid" "caseD: the record names the live wrapper pid"
  else
    fail "caseD: the re-run wrapper exited before the pid assertion (stub too fast?)"
  fi
  kill "$wrap_pid" 2>/dev/null || true
  wait "$wrap_pid" 2>/dev/null || true
fi

# RED (negative control): a mutant whose renewal DROPS the LEASE_TTL_SECS argument — the pre-fix
# printf shape, the literal "running" landing in the ttl slot — writes lease_until =
# Math.floor(now) + Number("running") = NaN, which JSON.stringify writes as null: an EXPIRED
# record after ONE renewal while the run is still in flight. The mutant is the generated loop's
# own printf line, sed-replaced (one fewer %q, so the TTL literal falls off the argument list);
# its captured wrapper is re-run the same way. sed_mutant refuses a miss.
MUT_D_DIR="$TEST_TMP/mutant-d"; mkdir -p "$MUT_D_DIR"
sed_mutant "$SCRIPT" "$MUT_D_DIR/dispatch-refill.sh" \
  's|node -e %q %q %q %q running|node -e %q %q %q running|' \
  || fail "caseD-red: could not build the ttl-dropping mutant"
ln -sf "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUT_D_DIR/check-fleet-task-merged.js"
ln -sf "$REPO_ROOT/scripts/lib" "$MUT_D_DIR/lib"
clear_lease_store
rm -f "$TMPDIR"/dispatch-refill-wrap-*.sh
DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/stub-slow.sh" bash "$MUT_D_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_B" >/dev/null 2>&1 || true
wrap_dm="$(ls -t "$TMPDIR"/dispatch-refill-wrap-*.sh 2>/dev/null | head -n 1)"
if [ -z "$wrap_dm" ]; then
  fail "caseD-red: the mutant run captured no wrapper file"
else
  sed 's/sleep 2000/sleep 1/' "$wrap_dm" > "$TEST_TMP/caseD-mut-wrap.sh"
  chmod +x "$TEST_TMP/caseD-mut-wrap.sh"
  printf '{"task_id":"%s","attempt_id":"attemptdm12345678","stage":"running","lease_until":%d,"pid":%d}\n' \
    "$ID_B" "$(( $(date +%s) + 6000 ))" "$$" > "$LEASE_DIR/$ID_B.json"
  bash "$TEST_TMP/caseD-mut-wrap.sh" > "$TEST_TMP/caseD-mut-wrap.log" 2>&1 &
  wrapd_pid=$!
  # Wait past the scaled cadence so at least one mutant renewal has fired, then the record's
  # lease_until must be null (NaN -> null): the mutant expired a live run's admission.
  settle 'node -e "const r=JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\"));process.exit(r.lease_until===null?0:1)" "$LEASE_DIR/$ID_B.json"' \
    || fail "caseD-red: the mutant renewal kept a numeric lease_until (mutant broken, control inconclusive)"
  kill "$wrapd_pid" 2>/dev/null || true
  wait "$wrapd_pid" 2>/dev/null || true
fi

# GREEN again: the real wrapper (same capture, same scaled cadence) keeps lease_until a future
# number after the same number of renewals — the ttl argument is load-bearing.
setup_fleet
write_stub_queue
printf '{"title":"detached renewal ticket","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
clear_lease_store
rm -f "$TMPDIR"/dispatch-refill-wrap-*.sh
DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/stub-slow.sh" run_refill --task "$ID_B" >/dev/null 2>&1 || true
wrap_dg="$(ls -t "$TMPDIR"/dispatch-refill-wrap-*.sh 2>/dev/null | head -n 1)"
if [ -z "$wrap_dg" ]; then
  fail "caseD-green: the real run captured no wrapper file"
else
  sed 's/sleep 2000/sleep 1/' "$wrap_dg" > "$TEST_TMP/caseD-g-wrap.sh"
  chmod +x "$TEST_TMP/caseD-g-wrap.sh"
  printf '{"task_id":"%s","attempt_id":"attemptdg12345678","stage":"running","lease_until":%d,"pid":%d}\n' \
    "$ID_B" "$(( $(date +%s) + 6000 ))" "$$" > "$LEASE_DIR/$ID_B.json"
  bash "$TEST_TMP/caseD-g-wrap.sh" > "$TEST_TMP/caseD-g-wrap.log" 2>&1 &
  wrapg_pid=$!
  settle 'node -e "const r=JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\"));process.exit(Number.isFinite(r.lease_until)&&r.lease_until>Date.now()/1000?0:1)" "$LEASE_DIR/$ID_B.json"' \
    || fail "caseD-green: the real wrapper lost its lease_until after a renewal"
  kill "$wrapg_pid" 2>/dev/null || true
  wait "$wrapg_pid" 2>/dev/null || true
fi

# ---- case E: the renewal loop dies with the worker (SIGTERM to the dispatch during the run) -------------------
# The renewal loops were killed only AFTER ticket-run returned: a SIGTERM to D during the run
# left that loop alive, and its renewal kept lease_until in the future with no worker behind it
# — every later admission of the ticket stayed blocked. The fix kills the renewal PROCESS GROUP
# (and the worker) from the EXIT trap on both paths, and the loop exits itself when its parent
# wrapper is gone. Proven on the DETACHED path (the wrapper file's own traps do the killing):
# a detached dispatch runs a slow stub, the wrapper gets SIGTERM mid-run, and afterwards the
# stub (the worker) AND the renewal loop must both be gone.
# Earlier detached wrappers may still clean up their records; isolate this case's store.
STATE="$TEST_TMP/caseE-state"
LEASE_DIR="$STATE/refill-leases"
export AUTOPILOT_STATE_DIR="$STATE"
setup_fleet
write_stub_queue
printf '{"title":"term ticket","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
clear_lease_store; : > "$STUB_CALLS_FILE"
# The stub records its own pid and sleeps long past any test patience: the wrapper's EXIT trap
# must take it (the worker) down with the loop.
cat > "$TEST_TMP/stub-term.sh" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$STUB_CALLS_FILE"
printf '%s\n' "\$\$" > "$TEST_TMP/caseE-stub.pid"
sleep 30
exit 0
EOF
chmod +x "$TEST_TMP/stub-term.sh"
rm -f "$TMPDIR"/dispatch-refill-wrap-*.sh
DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/stub-term.sh" run_refill --task "$ID_B" > "$TEST_TMP/caseE-run.out" 2>&1
rc_e=$?
assert_eq "$rc_e" "0" "caseE: the detached admission exits 0"
settle '[ -s "$TEST_TMP/caseE-stub.pid" ]' || fail "caseE: the detached run never started its stub"
stub_e="$(cat "$TEST_TMP/caseE-stub.pid" 2>/dev/null)"
wrap_e="$(ls -t "$TMPDIR"/dispatch-refill-wrap-*.sh 2>/dev/null | head -n 1)"
if [ -z "$wrap_e" ]; then
  fail "caseE: no wrapper file captured in $TMPDIR"
else
  # SIGTERM to the WRAPPER PROCESS (the detached dispatch itself, not the test's run_refill
  # shell and NOT the wrapper FILE path — killing a path is a no-op). The wrapper's pid is the
  # bash process whose cmdline names the captured wrapper file; the stub is already in flight.
  wrap_e_pid="$(pgrep -f "$wrap_e" 2>/dev/null | head -n 1)"
  if [ -z "$wrap_e_pid" ]; then
    fail "caseE: no wrapper PROCESS running the captured wrapper file"
  else
    kill -TERM "$wrap_e_pid" 2>/dev/null || true
    # The wrapper's trap fired: the stub (the worker) is gone.
    settle '! kill -0 "$stub_e" 2>/dev/null' || fail "caseE: the SIGTERM left the ticket-run worker alive"
    # And no renewal loop survived: the loop's `sleep <cadence>` child is gone too (the group
    # kill takes the loop AND its sleeping child with it). The pattern carries a trailing
    # character class so `pgrep -f` never matches its own command line.
    settle '! pgrep -f "sleep 200[0]" >/dev/null 2>&1' || fail "caseE: the SIGTERM left a renewal loop alive"
    # The lease record ended with the run (rc defaulted to failure -> recovery, EXPIRED): the
    # next admission can take it over instead of staying blocked forever. Settle on the CONTENT,
    # not the file's existence: the record already exists from admission (stage=claimed), so an
    # existence check passes instantly while cleanup has not yet rewritten it.
    settle 'node -e "const r=JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\"));process.exit(r.stage===\"recovery\"&&r.lease_until===0?0:1)" "$LEASE_DIR/$ID_B.json"' \
      || fail "caseE: the killed run left the lease record holding (stage/lease_until not recovery/expired)"
  fi
fi

# RED (negative control): a mutant whose wrapper cleanup does NOT kill the renewal loop at all
# (the pre-fix shape: the loop was killed only after ticket-run returned — on the signal path it
# never ran) leaves the loop AND its sleeping child alive past the SIGTERM to the wrapper. Same
# detached shape, same TERM; the mutant's renewal loop's `sleep 2000` must still exist a moment
# after the TERM — the cleanup's kill is what removes it. The mutant deletes the cleanup's
# loop-kill printf line (addressed by its unique `${lease_renew_pid:-}` guard); sed_mutant
# refuses a miss, so an anchor drift fails the suite instead of passing silently.
MUT_E_DIR="$TEST_TMP/mutant-e"; mkdir -p "$MUT_E_DIR"
sed_mutant "$SCRIPT" "$MUT_E_DIR/dispatch-refill.sh" \
  '/lease_renew_pid:-.*kill --/d' \
  || fail "caseE-red: could not build the no-loop-kill mutant"
ln -sf "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUT_E_DIR/check-fleet-task-merged.js"
ln -sf "$REPO_ROOT/scripts/lib" "$MUT_E_DIR/lib"
clear_lease_store; : > "$STUB_CALLS_FILE"
rm -f "$TMPDIR"/dispatch-refill-wrap-*.sh "$TEST_TMP/caseE-stub.pid"
DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/stub-term.sh" bash "$MUT_E_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_B" >/dev/null 2>&1 || true
settle '[ -s "$TEST_TMP/caseE-stub.pid" ]' || fail "caseE-red: the mutant detached run never started its stub"
wrap_em="$(ls -t "$TMPDIR"/dispatch-refill-wrap-*.sh 2>/dev/null | head -n 1)"
if [ -z "$wrap_em" ]; then
  fail "caseE-red: the mutant run captured no wrapper file"
else
  # SIGTERM to the mutant's WRAPPER PROCESS (found by its cmdline naming the captured file —
  # killing the file path would be a silent no-op).
  wrap_em_pid="$(pgrep -f "$wrap_em" 2>/dev/null | head -n 1)"
  if [ -z "$wrap_em_pid" ]; then
    fail "caseE-red: no mutant wrapper PROCESS running"
  else
    kill -TERM "$wrap_em_pid" 2>/dev/null || true
    # The mutant leaves the loop alive: its renewal `sleep 2000` must still exist a moment after
    # the TERM. The loop's self-exit-on-parent-gone check is the BACKSTOP and runs only after its
    # sleep ends (the production cadence is 2000s away), so without the cleanup's kill the loop
    # survives the wrapper's death. The pattern carries a trailing character class so `pgrep -f`
    # never matches its own command line (the suite's own argv would otherwise read as a hit).
    alive_after=0
    for _e_try in 1 2 3 4 5 6 7 8 9 10; do
      if pgrep -f "sleep 200[0]" >/dev/null 2>&1; then alive_after=1; break; fi
      sleep 0.2
    done
    if [ "$alive_after" -eq 1 ]; then
      : # RED confirmed: the mutant left a renewal loop alive.
    else
      fail "caseE-red: the no-loop-kill mutant left no renewal loop (mutant broken, control inconclusive)"
    fi
    # Clean up the mutant's leftovers (its wrapper is dead; kill the stub and any loop it left).
    stub_em="$(cat "$TEST_TMP/caseE-stub.pid" 2>/dev/null)"
    [ -n "$stub_em" ] && kill -TERM "$stub_em" 2>/dev/null
    pkill -f "sleep 200[0]" >/dev/null 2>&1 || true
  fi
fi

# (01MATKAC9X5G9PBB9PMWDXQ44C removed the LOCAL start cap and its section 4b gate): live local
# leases on OTHER tickets no longer refuse a new start — the in-flight local count is bounded
# by the local gateway's free slots (the --target round reads them), and the classic
# single-shot path is bounded by the digest-slot walk and the per-ticket admission lease only.
# A fresh ticket is admitted even with four live leases in the store (the negative control:
# on the pre-change base the fifth refused with "local start cap reached").
setup_fleet
write_stub_queue
printf '{"title":"cap ticket","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
clear_lease_store
mkdir -p "$LEASE_DIR"
for i in 1 2 3 4; do
  id="$(stub_id "$i")"
  printf '{"task_id":"%s","stage":"running","pid":%s,"lease_until":9999999999}\n' "$id" "$$" > "$LEASE_DIR/$id.json"
done
cap_out="$(run_refill --task "$(stub_id 9)" --dry-run 2>&1)"; cap_rc=$?
assert_eq "$cap_rc" "0" "no local cap: four live leases exit 0 (no refusal)"
assert_contains "$cap_out" "refill: dry-run" "no local cap: the fresh ticket is admitted, not refused"
assert_not_contains "$cap_out" "local start cap reached" "no local cap: the old refusal message is gone"
rm -f "$LEASE_DIR/$(stub_id 4).json"
cap_out="$(run_refill --task "$(stub_id 9)" --dry-run 2>&1)"; cap_rc=$?
assert_eq "$cap_rc" "0" "no local cap: three live leases exit 0"
assert_contains "$cap_out" "refill: dry-run" "no local cap: the admission still runs end to end"

finalize_test
