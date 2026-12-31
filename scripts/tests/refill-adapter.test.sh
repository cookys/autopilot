#!/usr/bin/env bash
# refill-adapter.test.sh — the courier-lease refill transfer layer (the foreground design).
#
# The transfer layer runs the whole leased ticket in the FOREGROUND; the caller (the seat) nohups
# it. This suite points its fleet binary and dispatch script at stubs that RECORD what they were
# called with, so the suite verifies the strict parse, the exit vocabulary, the lock/dedup, the
# child-start -> dispatch -> child-end order, and the (lease, task) pairing — not just the exit
# code. Every case is its own negative control: removing the parser, the lock, the dedup, the
# expiry recheck, the start/end reporting or the rc pass-through reds the matching assertion.
. "$(dirname "$0")/../../hooks/tests/lib.sh"
SCRIPT="$REPO_ROOT/scripts/refill-adapter.sh"
assert_file_exists "$SCRIPT" 'refill-adapter.sh ships'

export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/state" TMPDIR="$TEST_TMP/tmp"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR" "$TEST_TMP/tmp"
export FAKE_DIR="$TEST_TMP/fleet" FAKE_CALLS="$TEST_TMP/calls" DISPATCH_CALLS="$TEST_TMP/dispatch-calls"
mkdir -p "$FAKE_DIR"

# Fake fleet: record every call; `child start` exits $FAKE_START_RC (default 0) so a start failure
# can be injected. Placed in front of PATH AND pointed at through the documented seam, so a stray
# bare `fleet` cannot reach the real courier. `task show` answers with a revision (step 4 of the
# adapter refuses the lease with exit 4 when the show row is FAILED or MALFORMED JSON): every case
# below is a NORMAL lease, so the row carries one; the digest-key fallback (a well-formed show
# carrying no revision proceeds on the ticket digest version) and the malformed-show refusal are
# pinned in refill-claim-mustfix.test.sh (its fleet-norev / fleet-badjson stubs).
cat > "$FAKE_DIR/fleet" <<FLEET
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "\$FAKE_CALLS"
case "\$1 \$2" in
  'child start') exit "\${FAKE_START_RC:-0}" ;;
  'whoami --json') printf '%s\n' "\${FAKE_WHOAMI:-}" ;;
  'task show')   printf '%s\n' '{"state":"open","revision":"rev-adapter1"}' ;;
esac
exit 0
FLEET
chmod +x "$FAKE_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"
export PATH="$FAKE_DIR:$PATH"

# Fake engine resolver: a fixed implementer route the relay maps to a legal --engine value.
cat > "$TEST_TMP/resolve" <<'RESOLVE'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"agy","model":"agy-1"}'
RESOLVE
chmod +x "$TEST_TMP/resolve"
export REFILL_ADAPTER_RESOLVE_DISPATCH="$TEST_TMP/resolve"

# Fake dispatch-refill: record its argv (the relay must hand it --task <same> --foreground) and
# exit $FAKE_DISPATCH_RC (default 0). It runs in the FOREGROUND, so it must finish before the relay
# sends child end — keep it fast (the start-before-end order is guaranteed by the sequential,
# single-process flow, not by a sleep).
cat > "$TEST_TMP/dispatch" <<DISPATCH
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$DISPATCH_CALLS"
exit "\${FAKE_DISPATCH_RC:-0}"
DISPATCH
chmod +x "$TEST_TMP/dispatch"
export REFILL_ADAPTER_DISPATCH_REFILL="$TEST_TMP/dispatch"

count_calls() { # <file> <fixed-string> -> count (0 if the file is absent)
  local c
  c="$(grep -Fc -- "$2" "$1" 2>/dev/null)" || c=0
  printf '%s' "${c:-0}"
}

TASK="01M9SXAA8GA8QRQPYJ9DKDN1CF"
LEASE="lease-abc123"
FUTURE=$(( $(date +%s%3N) + 3600000 ))
CHAT_OK="補單:${TASK} child_id 使用 ${LEASE} 到期時間 ${FUTURE} ms"

# ---- parse: the strict whole-segment regex; any missing/malformed field is exit 2, no fleet ------
rm -f "$FAKE_CALLS"
out="$(bash "$SCRIPT" --from-chat "補單:${TASK} 到期時間 ${FUTURE} ms" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '2' 'parse: a chat missing the 使用 <lease> field exits 2'
assert_file_absent "$FAKE_CALLS" 'parse: a missing-lease chat calls no fleet'

# The lease-shaped token sits in the TASK position: it is not a 26-char id, so the task is unparseable.
rm -f "$FAKE_CALLS"
out="$(bash "$SCRIPT" --from-chat "補單:${LEASE} 使用 ${LEASE} 到期時間 ${FUTURE} ms" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '2' 'parse: a lease in the task position is not a 26-char id (exits 2)'
assert_file_absent "$FAKE_CALLS" 'parse: a lease-in-task-position chat calls no fleet'

# A 27-char task id is refused (the 26-char run is not bounded by a non-alphanumeric).
LONG="${TASK}0"
rm -f "$FAKE_CALLS"
out="$(bash "$SCRIPT" --from-chat "補單:${LONG} 使用 ${LEASE} 到期時間 ${FUTURE} ms" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '2' 'parse: a 27-char task id exits 2'
assert_file_absent "$FAKE_CALLS" 'parse: an over-long task id calls no fleet'
# The explicit form rejects a non-26-char task id the same way.
out="$(bash "$SCRIPT" --task "$LONG" --lease "$LEASE" --expires-at "$FUTURE" 2>&1)"; rc=$?
assert_eq "$rc" '2' 'parse: an explicit non-26-char --task exits 2'

# ---- dry-run: print what would be done; never call fleet, take no lock, write no jsonl ------------
rm -f "$FAKE_CALLS"
out="$(bash "$SCRIPT" --from-chat "$CHAT_OK" --seat alpha --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'dry-run exits 0'
assert_file_absent "$FAKE_CALLS" 'dry-run calls no fleet'
assert_contains "$out" "task=${TASK}" 'dry-run reports the parsed task'
assert_contains "$out" "lease=${LEASE}" 'dry-run reports the lease'
assert_contains "$out" 'seat=alpha' 'dry-run reports the --seat'
# With no --seat and no seat address in the environment, the dry-run prints the <seat> placeholder.
rm -f "$FAKE_CALLS"
out="$(env -u FLEET_ADDRESS -u AUTOPILOT_FLEET_ADDRESS bash "$SCRIPT" --task "$TASK" --lease "$LEASE" --expires-at "$FUTURE" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'dry-run with no seat exits 0'
assert_contains "$out" 'seat=<seat>' 'dry-run prints <seat> when no seat is set'

# ---- an expired lease is reported under the lock, never dispatched, never started ----------------
rm -f "$FAKE_CALLS" "$DISPATCH_CALLS"
PAST=$(( $(date +%s%3N) - 1000 ))
CHAT_PAST="補單:${TASK} child_id 使用 lease-expired9 到期時間 ${PAST} ms"
out="$(bash "$SCRIPT" --from-chat "$CHAT_PAST" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '3' 'an expired lease exits 3'
assert_contains "$out" 'lease_expired' 'an expired lease prints lease_expired'
assert_file_absent "$DISPATCH_CALLS" 'an expired lease dispatches nothing'
assert_eq "$(count_calls "$FAKE_CALLS" 'child start')" '0' 'an expired lease never starts a child'

# ---- a state dir that cannot be written to fails closed (exit 4) before any fleet call ------------
# Put a regular FILE where <state>/refill-adapter must be a directory, so mkdir -p fails.
mkdir -p "$TEST_TMP/badstate"
touch "$TEST_TMP/badstate/refill-adapter"
rm -f "$FAKE_CALLS"
out="$(AUTOPILOT_STATE_DIR="$TEST_TMP/badstate" bash "$SCRIPT" --from-chat "$CHAT_OK" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '4' 'an unwritable state dir fails closed with exit 4'
assert_file_absent "$FAKE_CALLS" 'an unwritable state dir calls no fleet'

# ---- a child-start failure: exit 5, no .started, nothing launched ---------------------------------
rm -f "$FAKE_CALLS" "$DISPATCH_CALLS"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter"
out="$(FAKE_START_RC=9 bash "$SCRIPT" --from-chat "$CHAT_OK" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '5' 'a child-start failure exits 5'
assert_file_absent "$DISPATCH_CALLS" 'a child-start failure launches nothing'
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-adapter/${LEASE}.started" 'a child-start failure writes no .started'
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-adapter/${LEASE}.lock" 'a child-start failure still held the lease lock'

# ---- normal: child start precedes child end; dispatch gets --task <same> --foreground; end ok -----
rm -f "$FAKE_CALLS" "$DISPATCH_CALLS" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter"
out="$(bash "$SCRIPT" --from-chat "$CHAT_OK" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '0' 'a valid lease dispatches and exits 0'
assert_file_exists "$DISPATCH_CALLS" 'the leased ticket is dispatched'
assert_contains "$(cat "$DISPATCH_CALLS")" "--task ${TASK}" 'dispatch-refill receives --task <same>'
assert_contains "$(cat "$DISPATCH_CALLS")" '--foreground' 'dispatch-refill receives --foreground'
assert_not_contains "$(cat "$DISPATCH_CALLS")" '--manual' 'the adapter never passes --manual: an automatic handoff stays opt-in-gated (01MAF6JC0RNHA6TMDY6MF16KK9)'
start_ln="$(grep -nF 'child start' "$FAKE_CALLS" | head -n 1 | cut -d: -f1)"
end_ln="$(grep -nF 'child end' "$FAKE_CALLS" | head -n 1 | cut -d: -f1)"
[ -n "$start_ln" ] && [ -n "$end_ln" ] && [ "$start_ln" -lt "$end_ln" ] \
  || fail "normal: child start (line $start_ln) must precede child end (line $end_ln)"
assert_contains "$(grep -F 'child start' "$FAKE_CALLS" | head -n 1)" "--child ${LEASE}" 'child start carries the lease as child'
assert_contains "$(grep -F 'child start' "$FAKE_CALLS" | head -n 1)" "--task ${TASK}" 'child start carries the task'
assert_contains "$(grep -F 'child start' "$FAKE_CALLS" | head -n 1)" '--engine agy' 'child start carries the resolved engine'
assert_contains "$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)" '--status ok' 'a clean dispatch reports status ok'
assert_contains "$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)" "--child ${LEASE}" 'child end carries the lease'
assert_contains "$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)" "--task ${TASK}" 'child end carries the task'
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-adapter/${LEASE}.started" 'a clean dispatch writes .started'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" 2>/dev/null)" '"step":"start"' 'normal: a start row is in the jsonl'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" 2>/dev/null)" '"step":"end"' 'normal: an end row is in the jsonl'

# ---- a re-sent lease for one already started: already_started, dispatched exactly once -----------
# Runs immediately after the normal case (same lease lease-abc123) whose .started this relies on;
# the non-zero-dispatch case below wipes the state dir, so it must come after this one.
rm -f "$FAKE_CALLS"
n_disp_before="$(wc -l < "$DISPATCH_CALLS" | tr -d ' ')"
out="$(bash "$SCRIPT" --from-chat "$CHAT_OK" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '0' 'a re-sent lease exits 0'
assert_contains "$out" 'already_started' 'a re-sent lease prints already_started'
assert_eq "$(count_calls "$FAKE_CALLS" 'child start')" '0' 'a re-sent lease sends no child start'
assert_eq "$(count_calls "$FAKE_CALLS" 'child end')" '0' 'a re-sent lease sends no child end'
[ "$(wc -l < "$DISPATCH_CALLS" | tr -d ' ')" = "$n_disp_before" ] || fail 'a re-sent lease must not re-dispatch'

# ---- a non-zero dispatch: the relay reports error and exits with dispatch's own rc -----------------
rm -f "$FAKE_CALLS" "$DISPATCH_CALLS"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter"
out="$(FAKE_DISPATCH_RC=7 bash "$SCRIPT" --from-chat "補單:${TASK} child_id 使用 lease-fail7 到期時間 ${FUTURE} ms" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '7' 'the relay exits with the dispatch rc (7)'
assert_contains "$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)" '--status error' 'a non-zero dispatch reports status error (the fleet enum is ok|error|killed|timeout)'

# ---- two concurrent calls for the same lease dispatch exactly once (the lock serializes them) ----
rm -f "$FAKE_CALLS" "$DISPATCH_CALLS"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter"
CHAT_PAR="補單:${TASK} child_id 使用 lease-par1 到期時間 ${FUTURE} ms"
bash "$SCRIPT" --from-chat "$CHAT_PAR" --seat alpha >/dev/null 2>&1 &
p1=$!
bash "$SCRIPT" --from-chat "$CHAT_PAR" --seat alpha >/dev/null 2>&1 &
p2=$!
wait "$p1"; wait "$p2"
assert_eq "$(wc -l < "$DISPATCH_CALLS" 2>/dev/null | tr -d ' ')" '1' 'two parallel same-lease calls dispatch exactly once'
assert_eq "$(count_calls "$FAKE_CALLS" 'child start')" '1' 'two parallel same-lease calls send one child start'

# ---- a task id carrying a newline + more text is refused (whole-variable, not line-oriented) --------
# A line-oriented grep reads only the first 26 chars and lets the rest through; the whole value must
# be exactly the id.
rm -f "$FAKE_CALLS"
out="$(bash "$SCRIPT" --task "$TASK
junk" --lease lease-nl --expires-at "$FUTURE" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '2' 'a --task with a trailing newline+text exits 2'
assert_file_absent "$FAKE_CALLS" 'a multiline --task calls no fleet'

# ---- a lease that is not a single safe filename is refused before ANY lease state is opened ---------
# A / or a .. segment would place the lock and .started marker outside <state>/refill-adapter.
rm -f "$FAKE_CALLS"
out="$(bash "$SCRIPT" --task "$TASK" --lease ../evil --expires-at "$FUTURE" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '2' 'a lease containing a / exits 2'
assert_file_absent "$FAKE_CALLS" 'a lease-path escape calls no fleet'
out="$(bash "$SCRIPT" --task "$TASK" --lease .. --expires-at "$FUTURE" 2>&1)"; rc=$?
assert_eq "$rc" '2' 'a lease of .. exits 2'
assert_file_absent "$AUTOPILOT_STATE_DIR/.lock" 'a lease-path escape writes no lock outside the lease dir'
out="$(bash "$SCRIPT" --from-chat "補單:${TASK} child_id 使用 ../evil 到期時間 ${FUTURE} ms" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '2' 'a chat lease containing a / exits 2'
assert_file_absent "$AUTOPILOT_STATE_DIR/evil.lock" 'a chat lease-path escape writes no lock outside the lease dir'

# ---- a chat whose only token after 使用 is the expiry label (overlapping lease/expiry segments) ------
# There is no lease value: the 使用 anchor must not swallow the 到期時間 words of the expiry field.
rm -f "$FAKE_CALLS"
out="$(bash "$SCRIPT" --from-chat "補單:${TASK} child_id 使用 到期時間 ${FUTURE} ms" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '2' 'a chat where 使用 swallows the 到期時間 label exits 2'
assert_contains "$out" 'no lease after 使用' 'the overlapping-field refusal is the parse (no-lease) reason'
assert_file_absent "$FAKE_CALLS" 'an overlapping-fields chat calls no fleet'

# ---- REFILL_ADAPTER_TIMEOUT that normalizes to zero would disable the dispatch timeout --------------
out="$(REFILL_ADAPTER_TIMEOUT=00 bash "$SCRIPT" --task "$TASK" --lease lease-t0 --expires-at "$FUTURE" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '2' 'REFILL_ADAPTER_TIMEOUT=00 exits 2 (normalized zero disables the timeout)'
out="$(REFILL_ADAPTER_TIMEOUT=000 bash "$SCRIPT" --task "$TASK" --lease lease-t0 --expires-at "$FUTURE" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '2' 'REFILL_ADAPTER_TIMEOUT=000 exits 2'

# ---- a telemetry failure AFTER child start must END the child and clear the .started marker ---------
# The jsonl path is a DIRECTORY, so the start row cannot be written. The child was already registered,
# so it must be ended (error); the marker must be removed or a re-send would report already_started
# for a lease that never dispatched.
rm -f "$FAKE_CALLS" "$DISPATCH_CALLS"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
mkdir -p "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
out="$(bash "$SCRIPT" --task "$TASK" --lease lease-tele1 --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
[ "$rc" -ne 0 ] || fail 'a telemetry failure after child start must exit non-zero'
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-adapter/lease-tele1.started" 'a telemetry failure leaves no .started marker'
assert_eq "$(count_calls "$FAKE_CALLS" 'child end')" '1' 'a post-registration failure sends a child end'
assert_contains "$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)" '--status error' 'a post-registration failure sends child end error'
# The re-send must NOT say already_started: it retries (and fails closed on the same telemetry error).
out="$(bash "$SCRIPT" --task "$TASK" --lease lease-tele1 --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
[ "$rc" -ne 0 ] || fail 'a re-send after a telemetry failure must not exit 0'
assert_not_contains "$out" 'already_started' 'a re-send after a telemetry failure does not report already_started'
assert_eq "$(count_calls "$FAKE_CALLS" 'child start')" '2' 'the re-send re-attempts the dispatch (one child start each)'
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"

# ---- every jsonl row is one complete, valid JSON object on its own line ------------------------------
rm -f "$FAKE_CALLS" "$DISPATCH_CALLS"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
out="$(bash "$SCRIPT" --task "$TASK" --lease lease-jsonl --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '0' 'jsonl case: a valid lease dispatches'
node -e 'const fs=require("fs");const ls=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean);
if (ls.length < 2) { console.error("expected at least the start and end rows, got " + ls.length); process.exit(1); }
for (const l of ls) { try { const j=JSON.parse(l); if (typeof j.step !== "string") { console.error("row missing step: " + l); process.exit(1); } } catch { console.error("invalid jsonl line: " + l); process.exit(1); } }' \
  "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" || fail 'jsonl: every row is valid JSON on its own line (no concatenated rows)'

# ---- closing the lock fd must not permanently swallow the adapter's stderr --------------------------
# The dispatch stub prints a refusal diagnostic on stderr and exits 1 (a pinned slots-full refusal). A
# commandless `exec ... 2>/dev/null` when closing the fd would also point the adapter's stderr at
# /dev/null, and this diagnostic (the child's stderr too) would be lost.
cat > "$TEST_TMP/dispatch-stderr" <<'DISPATCH2'
#!/usr/bin/env bash
echo "refill: slots full; cannot dispatch pinned task" >&2
exit 1
DISPATCH2
chmod +x "$TEST_TMP/dispatch-stderr"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
out="$(REFILL_ADAPTER_DISPATCH_REFILL="$TEST_TMP/dispatch-stderr" bash "$SCRIPT" --task "$TASK" --lease lease-stderr1 --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '1' 'the relay exits with the dispatch refusal rc'
assert_contains "$out" 'slots full' 'the dispatch stderr diagnostic survives the lock-fd close'

# ---- the queue read needs the full address: a bare member name is completed, a full one kept ------
WHO='{"namespace":"ns","courier":"host"}'
bash "$SCRIPT" --task "$TASK" --lease lease-full1 --expires-at "$FUTURE" --seat ns/host/alpha >/dev/null 2>&1
assert_contains "$(tail -1 "$DISPATCH_CALLS")" '--seat ns/host/alpha ' 'a full address reaches dispatch-refill unchanged'
FAKE_WHOAMI="$WHO" bash "$SCRIPT" --task "$TASK" --lease lease-full2 --expires-at "$FUTURE" --seat alpha >/dev/null 2>&1
assert_contains "$(tail -1 "$DISPATCH_CALLS")" '--seat ns/host/alpha ' 'a bare member is completed from whoami'
FLEET_ADDRESS=ns/other/alpha bash "$SCRIPT" --task "$TASK" --lease lease-full3 --expires-at "$FUTURE" --seat alpha >/dev/null 2>&1
assert_contains "$(tail -1 "$DISPATCH_CALLS")" '--seat ns/other/alpha ' 'a bare member is completed from FLEET_ADDRESS'
FAKE_WHOAMI="$WHO" FLEET_ADDRESS=alpha bash "$SCRIPT" --task "$TASK" --lease lease-full4 --expires-at "$FUTURE" --seat alpha >/dev/null 2>&1
assert_contains "$(tail -1 "$DISPATCH_CALLS")" '--seat ns/host/alpha ' 'a bare FLEET_ADDRESS still falls back to whoami'
FAKE_WHOAMI="$WHO" FLEET_ADDRESS=other/alpha bash "$SCRIPT" --task "$TASK" --lease lease-full5 --expires-at "$FUTURE" --seat alpha >/dev/null 2>&1
assert_contains "$(tail -1 "$DISPATCH_CALLS")" '--seat ns/host/alpha ' 'a two-part FLEET_ADDRESS still falls back to whoami'

finalize_test
