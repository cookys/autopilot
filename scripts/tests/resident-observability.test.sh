#!/usr/bin/env bash
# Deliverable 4 (resident observability) — the read-only status reading and the batch reading.
# --status prints, per seat, how many tickets are running right now and WHICH original tickets,
# cross-checked between the claim store (refill-claim.sh active/<ticket>/<version>) and actual
# liveness evidence (executor pid alive/dead/unknown, plus a live dispatch manifest). Two seats
# running concurrently must show the right numbers and the right ticket ids.
# Negative controls, each of which must NOT be reported as active and NOT as completed:
#   1. stale lease      — lease_until in the past; the executor is still alive, so the claim is
#                         listed with lease_stale and counted, never silently freed
#   2. lost worker      — the executor pid is confirmed dead: listed as stale, not active
#   3. missing token    — a claim with no executor pid at all: undecidable, never active
#   4. zero closures    — --batch-read with nothing accepted: per_ticket is 不可計算, never 0
# Plus: a non-zero new-ticket count through the ticket-source query FAILS acceptance (exit 1).
# Sandbox HOME, stub fleet, no live courier; nothing here claims, starts, comments or creates.
. "$(dirname "$0")/../../hooks/tests/lib.sh"

SWEEP="$REPO_ROOT/scripts/refill-sweep.sh"
CLAIM="$REPO_ROOT/scripts/refill-claim.sh"

export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR"

# Crockford ULID alphabet only (no I, L, O, U).
T_A1=01WBA1A1000000000000000000
T_A2=01WBA1A2000000000000000000
T_B1=01WBB1B1000000000000000000
T_B2=01WBB1B2000000000000000000
T_NEW=01WBNEWT000000000000000000
V1=rev-d4-1
V2=rev-d4-2

# ---- the stub fleet: the status/batch readings must reach it for nothing but the source query ----
STUB="$TEST_TMP/stub"
mkdir -p "$STUB"
CALLS="$TEST_TMP/fleet-calls"
: > "$CALLS"
# FAKE_TASKS_JSON: the ticket-source query's full answer — one row per ticket the live listing
# can return. The live CLI has no server-side created-since flag; the default query reads the
# rows and filters created_at at or after the window start. `[]` by default = "none new".
# Live listing shape (fleet tasks --help): `tasks --json` drops terminal rows; `tasks --all --json`
# still returns recently finished rows. The stub models that split so a default of `tasks --json`
# cannot see a ticket that closed before --batch-read.
export FAKE_CALLS="$CALLS" FAKE_TASKS_JSON="$TEST_TMP/tasks-json"
printf '[]\n' > "$FAKE_TASKS_JSON"
cat > "$STUB/fleet" <<'FLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
# Only the ticket-source query reaches the fleet for these readings. Any other verb is a
# read the two read-only modes have no business making (no directory walk, no lock census).
emit_tasks() { # $1 = 1 keep terminal rows (--all), 0 drop them (default listing)
  node -e '
    const fs = require("fs");
    const rows = JSON.parse(fs.readFileSync(process.env.FAKE_TASKS_JSON, "utf8"));
    const includeTerminal = process.argv[1] === "1";
    const terminal = new Set(["done", "failed", "cancelled", "canceled", "closed", "merged"]);
    const out = includeTerminal ? rows : rows.filter((r) => {
      const st = r && typeof r === "object" ? String(r.state || r.status || "").toLowerCase() : "";
      return !terminal.has(st);
    });
    process.stdout.write(JSON.stringify(out) + "\n");
  ' "$1"
}
if [ "$1" = tasks ] && [ "$2" = --json ]; then emit_tasks 0; exit 0; fi
if [ "$1" = tasks ] && [ "$2" = --all ] && [ "$3" = --json ]; then emit_tasks 1; exit 0; fi
printf 'stub: --status/--batch-read called a verb it should not: %s\n' "$*" >&2
exit 1
FLEET
chmod +x "$STUB/fleet"
export AUTOPILOT_FLEET_BIN="$STUB/fleet" FLEET_BIN="$STUB/fleet"
# The source query is a shell string run through /bin/sh, so it resolves `fleet` from PATH, not
# from AUTOPILOT_FLEET_BIN. Without the stub dir on PATH the query would reach the REAL fleet and
# the reading would fail on the host instead of on the fixture.
export PATH="$STUB:$PATH"
# The source query the batch reading counts new tickets through: the fleet's task rows, filtered
# at or after the window start by the reading itself (the live CLI has no created-since flag).
export RESIDENT_SOURCE_QUERY='fleet tasks --json'

# ---- liveness fixture root: the seam refill-claim.sh and --status both read -------------------------
PROC_ROOT="$TEST_TMP/proc"
mkdir -p "$PROC_ROOT"
export REFILL_CLAIM_PROC_ROOT="$PROC_ROOT"
set_state() { printf '%s\n' "$2" > "$PROC_ROOT/$1"; }

# ---- claims: acquire through the real claim script so the store shape is the real one --------------
# Every section starts from an EMPTY store: a ticket already held refuses a second acquire (that
# is the claim script's job), so re-using a key across sections without clearing would silently
# leave the previous section's claims in place and the counts would not be this section's.
reset_claims() { rm -rf "$AUTOPILOT_STATE_DIR/refill-claims"; mkdir -p "$AUTOPILOT_STATE_DIR/refill-claims/active"; }
acquire() { # ticket version seat run executor ttl
  bash "$CLAIM" acquire --ticket "$1" --version "$2" --seat "$3" --run "$4" --executor "$5" --ttl "${6:-600}" >/dev/null 2>&1
}
# A claim whose lease has already expired: rewrite lease_until into the past (the claim store's
# own field, the same way an expired lease looks after time passes).
expire_lease() { # ticket version
  node -e '
    const fs = require("fs");
    const p = [process.argv[1], "active", process.argv[2], process.argv[3], "claim.json"].join("/");
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    j.lease_until = Date.now() - 60000;
    fs.writeFileSync(p, JSON.stringify(j) + "\n");
  ' "$AUTOPILOT_STATE_DIR/refill-claims" "$1" "$2"
}
# A claim with no executor at all (the record was written before bind, or bind never ran).
drop_executor() { # ticket version
  node -e '
    const fs = require("fs");
    const p = [process.argv[1], "active", process.argv[2], process.argv[3], "claim.json"].join("/");
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    j.executor = null;
    fs.writeFileSync(p, JSON.stringify(j) + "\n");
  ' "$AUTOPILOT_STATE_DIR/refill-claims" "$1" "$2"
}
# The JSON field of one --status row for one seat (--json mode). $1 = the reading's JSON,
# $2 = "<seat>.<dotted path>" under that seat. An unknown seat, or a path that is absent, yields
# "": an absent seat is NOT the same as a seat reading zero, so the two stay distinguishable.
status_json_for() { # json seat.path
  node -e '
    const d = JSON.parse(process.argv[1]);
    const dot = process.argv[2].indexOf(".");
    const seat = dot < 0 ? process.argv[2] : process.argv[2].slice(0, dot);
    const path = dot < 0 ? "" : process.argv[2].slice(dot + 1);
    const row = d.seats.find((s) => s.seat === seat);
    if (!row || !path) { process.stdout.write(""); process.exit(0); }
    let v = row;
    for (const k of path.split(".")) v = v && v[k];
    process.stdout.write(v === undefined || v === null ? "" : (typeof v === "object" ? JSON.stringify(v) : String(v)));
  ' "$1" "$2"
}
# Count the --status lines carrying one bucket label for one seat.
status_bucket_count() { # seat-label
  printf '%s\n' "$1" | grep -c "^  $2 " || true
}

# ============================ positive: two seats concurrent, right numbers and right ids =============
# alpha holds two live claims, beta holds one. Both seats must be read in ONE invocation and each
# must show its own count and its own ticket ids — the done_when's "兩席並發 fixture 顯示正確數字及原單號".
reset_claims
set_state "$$" alive
acquire "$T_A1" "$V1" alpha run-a1 "$$"
acquire "$T_A2" "$V1" alpha run-a2 "$$"
acquire "$T_B1" "$V1" beta  run-b1 "$$"
# Capture the exit code INSIDE the helper: `out="$(cmd)"` then `rc=$?` on the next line reads the
# assignment, not the command, so a failing sweep looks like a clean exit with empty output and
# every downstream assertion fails with "expected '2', got ''" instead of naming the error.
run_sweep() { # err-file <sweep args...> ; sets RC, OUT and ERR_FILE
  ERR_FILE="$1"; shift
  RC=0
  OUT="$(timeout 60 bash "$SWEEP" "$@" 2>"$ERR_FILE")" || RC=$?
}
run_sweep "$TEST_TMP/status.err" --status --json
st="$OUT"
st_rc=$RC
assert_eq "$st_rc" "0" "status: two-seat reading exits 0"
if [ "$st_rc" != "0" ]; then
  printf '%s\n' "--- status.err on failure ---" >&2
  sed -n '1,40p' "$TEST_TMP/status.err" >&2
fi
assert_eq "$(status_json_for "$st" alpha.running)" "2" "status: alpha shows two running"
assert_eq "$(status_json_for "$st" beta.running)" "1" "status: beta shows one running"
assert_eq "$(status_json_for "$st" alpha.tickets)" "[{\"ticket\":\"$T_A1\",\"version\":\"$V1\",\"run\":\"run-a1\",\"executor\":$$,\"lease_stale\":false},{\"ticket\":\"$T_A2\",\"version\":\"$V1\",\"run\":\"run-a2\",\"executor\":$$,\"lease_stale\":false}]" \
  "status: alpha names both of its original tickets with their versions"
assert_eq "$(status_json_for "$st" beta.tickets)" "[{\"ticket\":\"$T_B1\",\"version\":\"$V1\",\"run\":\"run-b1\",\"executor\":$$,\"lease_stale\":false}]" \
  "status: beta names its own ticket only (alpha's are not folded in)"
assert_eq "$(status_json_for "$st" alpha.undecidable)" "[]" "status: nothing on alpha is undecidable"
assert_eq "$(status_json_for "$st" beta.undecidable)" "[]" "status: nothing on beta is undecidable"
assert_eq "$(status_json_for "$st" alpha.stale)" "[]" "status: nothing on alpha is stale"
# The seat filter reads one seat without inventing the other's numbers.
st_alpha="$(timeout 60 bash "$SWEEP" --status --seat alpha --json 2>/dev/null)"
assert_eq "$(status_json_for "$st_alpha" alpha.running)" "2" "status: --seat alpha still shows two"
assert_eq "$(status_json_for "$st_alpha" beta.running)" "" "status: --seat alpha does not read beta"
# The readings claim nothing, start nothing and touch nothing but the source query.
assert_eq "$(grep -c . "$CALLS" 2>/dev/null || true)" "0" "status: the reading called the fleet not at all"
# The store is untouched by a READING: both claims this section acquired are still there, with
# their versions. Checked here rather than at the end of the file because every later section
# starts from reset_claims, which would empty the store and make this pass vacuously.
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-claims/active/$T_A1/$V1/claim.json" "read-only: --status left alpha's first claim in place"
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-claims/active/$T_A2/$V1/claim.json" "read-only: --status left alpha's second claim in place"
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-claims/active/$T_B1/$V1/claim.json" "read-only: --status left beta's claim in place"

# ============================ negative 1: a stale lease is listed, never freed and never silently alive =
# The executor is alive but lease_until is in the past. Expiry never frees a slot (the claim
# script's contract), so the claim stays COUNTED as running — but the reading must flag that its
# lease expired rather than presenting it as a healthy claim. Dropping it (the old fail-open) or
# reporting it without the flag both go red here.
reset_claims
set_state "$$" alive
acquire "$T_A1" "$V1" alpha run-a1 "$$"
acquire "$T_A2" "$V1" alpha run-a2 "$$"
acquire "$T_B1" "$V1" beta  run-b1 "$$"
expire_lease "$T_A1" "$V1"
st="$(timeout 60 bash "$SWEEP" --status --seat alpha --json 2>/dev/null)"
assert_eq "$(status_json_for "$st" alpha.running)" "2" "stale lease: an expired lease with a live executor still counts (never freed)"
assert_eq "$(status_json_for "$st" alpha.tickets)" "[{\"ticket\":\"$T_A1\",\"version\":\"$V1\",\"run\":\"run-a1\",\"executor\":$$,\"lease_stale\":true},{\"ticket\":\"$T_A2\",\"version\":\"$V1\",\"run\":\"run-a2\",\"executor\":$$,\"lease_stale\":false}]" \
  "stale lease: the expired claim is flagged lease_stale and the healthy one is not"
st_txt="$(timeout 60 bash "$SWEEP" --status --seat alpha 2>/dev/null)"
assert_contains "$st_txt" "lease_stale" "stale lease: the human row flags it"
assert_contains "$st_txt" "$T_A1" "stale lease: the human row names the original ticket"

# ============================ negative 2: a lost worker is stale, never active ======================
# The executor pid is confirmed dead. Nothing here verified an outcome, so it is NOT completed
# either: it is listed as stale with the reason, in its own bucket.
reset_claims
set_state "$$" alive
acquire "$T_A1" "$V1" alpha run-a1 "$$"
printf 'dead\n' > "$PROC_ROOT/424242"     # a worker pid confirmed gone
acquire "$T_A2" "$V1" alpha run-a2 424242
st="$(timeout 60 bash "$SWEEP" --status --seat alpha --json 2>/dev/null)"
assert_eq "$(status_json_for "$st" alpha.running)" "1" "lost worker: the live claim still counts"
assert_eq "$(status_json_for "$st" alpha.tickets)" "[{\"ticket\":\"$T_A1\",\"version\":\"$V1\",\"run\":\"run-a1\",\"executor\":$$,\"lease_stale\":false}]" \
  "lost worker: the live ticket is named and the dead one is not"
assert_eq "$(status_json_for "$st" alpha.stale)" "[{\"ticket\":\"$T_A2\",\"version\":\"$V1\",\"why\":\"executor_dead\"}]" \
  "lost worker: the dead executor's claim is listed as stale"
assert_neq "$(status_json_for "$st" alpha.stale)" "[]" "lost worker: a dead claim is never dropped silently"
st_txt="$(timeout 60 bash "$SWEEP" --status --seat alpha 2>/dev/null)"
assert_contains "$st_txt" "stale" "lost worker: the human row has a stale bucket"
assert_contains "$st_txt" "$T_A2" "lost worker: the human row names the dead worker's ticket"

# ============================ negative 3: a claim with no executor is undecidable ====================
# No pid at all means liveness cannot be confirmed: neither active nor finished. The claim store's
# own rule (refill-claim.sh: an executor whose liveness cannot be confirmed is kept and listed).
reset_claims
set_state "$$" alive
acquire "$T_B1" "$V1" beta run-b1 "$$"
drop_executor "$T_B1" "$V1"
st="$(timeout 60 bash "$SWEEP" --status --seat beta --json 2>/dev/null)"
assert_eq "$(status_json_for "$st" beta.running)" "0" "no executor: nothing counts as running"
assert_eq "$(status_json_for "$st" beta.undecidable)" "[{\"ticket\":\"$T_B1\",\"version\":\"$V1\",\"why\":\"executor_missing\"}]" \
  "no executor: the claim is listed as undecidable"
assert_eq "$(status_json_for "$st" beta.stale)" "[]" "no executor: undecidable is not the stale bucket"
st_txt="$(timeout 60 bash "$SWEEP" --status --seat beta 2>/dev/null)"
assert_contains "$st_txt" "undecidable" "no executor: the human row has an undecidable bucket"
assert_contains "$st_txt" "$T_B1" "no executor: the human row names the ticket"
# The header line itself says undecidable is not completed — the reading must not read as a
# clean seat when a claim sits unprovable.
assert_contains "$st_txt" "NOT completed and NOT active" "no executor: the note names the rule"
# An UNKNOWN executor is its own case: the proc root says the pid may still be there, so the
# claim is kept and listed as unprovable rather than counted active or dropped as dead.
reset_claims
printf 'unknown\n' > "$PROC_ROOT/434343"
acquire "$T_B2" "$V1" beta run-b2 434343
st_unk="$(timeout 60 bash "$SWEEP" --status --seat beta --json 2>/dev/null)"
assert_eq "$(status_json_for "$st_unk" beta.running)" "0" "unknown executor: nothing counts as running"
assert_eq "$(status_json_for "$st_unk" beta.undecidable)" "[{\"ticket\":\"$T_B2\",\"version\":\"$V1\",\"why\":\"executor_unknown\"}]" \
  "unknown executor: the claim is listed as unprovable, not active"

# ============================ an unreadable claim store is an exception, never an empty seat ========
# A store that cannot be read must not print "0 running" and leave: the reading lists the failure.
st_bad="$(REFILL_CLAIM_STORE="$TEST_TMP/no-such-claims" timeout 60 bash "$SWEEP" --status --seat alpha --json 2>/dev/null)"
assert_eq "$(printf '%s' "$st_bad" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(String(d.exceptions.length))' 2>/dev/null)" \
  "1" "unreadable store: one exception row"
assert_contains "$st_bad" "claim_store_unreadable" "unreadable store: the exception names the reason"

# ============================ cross-check: a live manifest proves liveness on its own ================
# A claim whose executor the proc root calls unknown is still ACTIVE when an open dispatch
# manifest for the same ticket carries a LIVE pid — the two sources are cross-checked, and here
# the manifest is the only one that can prove liveness. The pid must be genuinely alive: a pid
# that already exited makes the manifest no evidence at all and the case would pass for the wrong
# reason (a dead pid reads as "not alive", which looks like the negative control).
reset_claims
rm -rf "$TEST_TMP/manifests"; mkdir -p "$TEST_TMP/manifests"
sleep 30 >/dev/null 2>&1 & MANIFEST_PID=$!
printf 'unknown\n' > "$PROC_ROOT/444444"          # the proc root cannot confirm this executor
acquire "$T_NEW" "$V1" gamma run-g1 444444
printf '%s\n' "{\"fleet_task\":\"$T_NEW\",\"pid\":$MANIFEST_PID,\"ended_at\":null}" > "$TEST_TMP/manifests/run-g1.manifest.json"
st_manifest="$(AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/manifests" timeout 60 bash "$SWEEP" --status --seat gamma --json 2>/dev/null)"
assert_eq "$(status_json_for "$st_manifest" gamma.running)" "1" "manifest cross-check: a live manifest keeps the claim active"
assert_eq "$(status_json_for "$st_manifest" gamma.undecidable)" "[]" "manifest cross-check: the manifest resolves the unknown executor"
assert_contains "$(status_json_for "$st_manifest" gamma.tickets)" "$T_NEW" "manifest cross-check: the manifest-backed ticket is named"
# A manifest that HAS ended is no liveness evidence: the same claim goes back to unprovable.
printf '%s\n' "{\"fleet_task\":\"$T_NEW\",\"pid\":$MANIFEST_PID,\"ended_at\":\"2026-12-18T00:00:00Z\"}" > "$TEST_TMP/manifests/run-g1.manifest.json"
st_ended="$(AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/manifests" timeout 60 bash "$SWEEP" --status --seat gamma --json 2>/dev/null)"
assert_eq "$(status_json_for "$st_ended" gamma.running)" "0" "ended manifest: no longer liveness evidence"
assert_eq "$(status_json_for "$st_ended" gamma.undecidable)" "[{\"ticket\":\"$T_NEW\",\"version\":\"$V1\",\"why\":\"executor_unknown\"}]" \
  "ended manifest: the claim is listed as unprovable again"
kill "$MANIFEST_PID" 2>/dev/null || true
wait "$MANIFEST_PID" 2>/dev/null || true

# ============================ batch read: zero closures is 不可計算, never 0 ==========================
# No result records at all: nothing was accepted, so the denominator is zero. The ratio must say
# 不可計算 with the reason, and must never print 0 — a zero cost reading would be a false claim.
# The source query answers "none new", so the reading itself passes while the ratio stays
# not-computable: the two verdicts are independent.
runs_zero="$TEST_TMP/runs-zero"; mkdir -p "$runs_zero"
: > "$CALLS"
run_sweep "$TEST_TMP/batch-zero.err" --batch-read --state-dir "$AUTOPILOT_STATE_DIR" --runs-dir "$runs_zero" --window "1,9999999999999"
out_zero="$OUT"
rc_zero="$RC"
assert_eq "$rc_zero" "0" "zero closures: the reading itself succeeds"
assert_contains "$out_zero" "closed=0" "zero closures: the denominator is reported as zero"
assert_contains "$out_zero" "per_ticket=不可計算" "zero closures: the ratio is not computable"
assert_contains "$out_zero" "reason=zero_accepted_tickets" "zero closures: the reason is named"
assert_not_contains "$out_zero" "per_ticket=0 " "zero closures: the ratio is never printed as 0"
assert_not_contains "$out_zero" '"per_ticket":0' "zero closures: the JSON ratio is never 0"

# ============================ batch read: the three numbers when tickets WERE accepted ===============
# Two seats, three accepted tickets, one attributable usage row per seat. alpha closes 2 and beta
# closes 1, so the reading reports alpha, beta and total — and every one is a real number here.
runs_ok="$TEST_TMP/runs-ok"; mkdir -p "$runs_ok"
ledger="$TEST_TMP/ledger-state"; mkdir -p "$ledger"
mk_record() { # dir task owner run_id
  node -e '
    const fs = require("fs");
    const [dir, task, owner, runId] = process.argv.slice(1);
    fs.writeFileSync(dir + "/ticket-run-" + task + "-" + runId + ".json", JSON.stringify({
      run_id: runId, task, owner, terminal: "merged", verdict: "success", writeback: "written",
      done_when: [{ n: 1, text: "item", ref: "ev-1" }, { n: 2, text: "item2", ref: "ev-2" }],
    }));
  ' "$1" "$2" "$3" "$4"
}
# One record per accepted ticket, each under its own run id: the ledger reads rows of one run_id
# last-row-wins, so two seats sharing a run id would collapse into one row and one seat's tokens
# would vanish from the reading.
mk_record "$runs_ok" "$T_A1" alpha run-a1
mk_record "$runs_ok" "$T_A2" alpha run-a2
mk_record "$runs_ok" "$T_B1" beta  run-b1
# One usage row per run in the window. started_at/ended_at are epoch SECONDS (the ledger's unit).
node -e '
  const fs = require("fs");
  const rows = [
    { run_id: "run-a1", seat: "alpha", started_at: 100, ended_at: 200, usage: { input_tokens: 1000, output_tokens: 500 } },
    { run_id: "run-a2", seat: "alpha", started_at: 110, ended_at: 210, usage: { input_tokens: 0, output_tokens: 0 } },
    { run_id: "run-b1", seat: "beta", started_at: 150, ended_at: 250, usage: { input_tokens: 300, output_tokens: 100 } },
  ];
  fs.writeFileSync(process.argv[1] + "/dispatch-usage-197001.jsonl", rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
' "$ledger"
run_sweep "$TEST_TMP/batch-ok.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_ok="$OUT"
assert_eq "$RC" "0" "batch read: a computable reading exits 0"
if [ "$RC" != "0" ]; then sed -n "1,20p" "$TEST_TMP/batch-ok.err" >&2; fi
assert_contains "$out_ok" "closed=3" "batch read: the sum counts three distinct accepted tickets"
assert_contains "$out_ok" "[batch-read] alpha seat=alpha closed=2" "batch read: alpha closed two"
assert_contains "$out_ok" "[batch-read] beta seat=beta closed=1" "batch read: beta closed one"
assert_contains "$out_ok" "[batch-read] total seat=-" "batch read: the total is reported"
assert_contains "$out_ok" "per_ticket=750" "batch read: alpha (1000+500+0+0)/2 = 750"
assert_contains "$out_ok" "per_ticket=400" "batch read: beta (300+100)/1 = 400"
assert_contains "$out_ok" "per_ticket=633.33" "batch read: total (1500+400)/3 = 633.33"
assert_contains "$out_ok" "tokens=1500" "batch read: the raw token measurement is attached"
assert_contains "$out_ok" "tokens=400" "batch read: the raw token measurement is attached"
assert_contains "$out_ok" "[batch-read-scope] records_dir=$runs_ok" "batch read: the raw scope is attached"
assert_contains "$out_ok" "count=0" "batch read: the ticket-source query proved zero new tickets"
# Duplicate records for one ticket (a retry under a second run id) count the ticket ONCE: the
# denominator is distinct tickets, not records.
cp "$runs_ok/ticket-run-$T_A1-run-a1.json" "$runs_ok/ticket-run-$T_A1-run-a1retry.json"
run_sweep "$TEST_TMP/batch-dup.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_dup="$OUT"
assert_contains "$out_dup" "[batch-read] alpha seat=alpha closed=2" "batch read: a retried ticket is counted once"
assert_contains "$out_dup" "closed=3" "batch read: the retried ticket does not inflate the sum"

# ============================ negative 4: missing token usage is 不可計算, never 0 ===================
# The tickets were accepted, but no usage row covers the window. Missing usage is missing: the
# ratio says 不可計算 with the reason instead of reporting a zero cost.
run_sweep "$TEST_TMP/batch-notok.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "5000000000,5000999000"
out_notok="$OUT"
assert_contains "$out_notok" "closed=3" "missing token: the closures are still counted"
assert_contains "$out_notok" "per_ticket=不可計算" "missing token: the ratio is not computable"
assert_contains "$out_notok" "reason=token_usage_missing" "missing token: the reason is named"
assert_not_contains "$out_notok" "per_ticket=0 " "missing token: the ratio is never printed as 0"
# An unreadable ledger is the same story: missing usage, not zero usage.
broken_ledger="$TEST_TMP/ledger-broken"; mkdir -p "$broken_ledger"
cp "$ledger"/dispatch-usage-*.jsonl "$broken_ledger/" 2>/dev/null || true
printf 'not json\n' >> "$broken_ledger/dispatch-usage-197001.jsonl"
run_sweep "$TEST_TMP/batch-broken.err" --batch-read --state-dir "$broken_ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_broken="$OUT"
assert_contains "$out_broken" "closed=3" "broken ledger row: the closures are still counted"
assert_contains "$out_broken" "ledger_row_unparseable" "broken ledger row: the bad row is listed"

# ============ negative 5: usage with NO numeric field is missing, never a free 0 ===================
# A usage object that carries no numeric field (a stub, a truncated write, a renamed field) is a
# MISSING numerator, not usage of 0. Summing it as 0 would print per_ticket=0 — a real-looking cost
# for a measurement that was never taken. The same two accepted tickets as the section above, but
# the ledger rows carry only a prose field.
ledger_nonum="$TEST_TMP/ledger-nonum"; mkdir -p "$ledger_nonum"
node -e '
  const fs = require("fs");
  const rows = [
    { run_id: "run-a1", seat: "alpha", started_at: 100, ended_at: 200, usage: { note: "numbers were not recorded" } },
    { run_id: "run-a2", seat: "alpha", started_at: 110, ended_at: 210, usage: { note: "also none" } },
  ];
  fs.writeFileSync(process.argv[1] + "/dispatch-usage-197001.jsonl", rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
' "$ledger_nonum"
run_sweep "$TEST_TMP/batch-nonum.err" --batch-read --state-dir "$ledger_nonum" --runs-dir "$runs_ok" --window "100000,260000"
out_nonum="$OUT"
rc_nonum="$RC"
assert_contains "$out_nonum" "closed=3" "numeric-free usage: the closures are still counted"
assert_contains "$out_nonum" "per_ticket=不可計算" "numeric-free usage: the ratio is not computable"
assert_contains "$out_nonum" "reason=token_usage_missing" "numeric-free usage: the reason is named"
assert_not_contains "$out_nonum" "per_ticket=0" "numeric-free usage: no numeric ratio is printed"
assert_not_contains "$out_nonum" "tokens=0" "numeric-free usage: the numerator is never reported as 0"
# Belt and braces: the whole reading is checked for ANY numeric token count, not just the two
# spellings above — a row that printed `tokens=7` or `tokens=missing` differently would still show.
assert_eq "$(printf '%s\n' "$out_nonum" | grep -c 'tokens=[0-9]' || true)" "0" "numeric-free usage: no row carries a numeric token count"

# ============ negative 6: SOME rows missing usage makes the whole numerator missing ================
# One run measured and one run unmeasured is NOT a total: the sum would under-count and divide an
# under-count by tickets, printing a per-ticket cost that is silently too low. Every row must
# carry usage before the ratio prints a number at all.
ledger_mix="$TEST_TMP/ledger-mix"; mkdir -p "$ledger_mix"
node -e '
  const fs = require("fs");
  const rows = [
    { run_id: "run-a1", seat: "alpha", started_at: 100, ended_at: 200, usage: { input_tokens: 1000, output_tokens: 500 } },
    { run_id: "run-a2", seat: "alpha", started_at: 110, ended_at: 210 },
    { run_id: "run-b1", seat: "beta",  started_at: 150, ended_at: 250, usage: { input_tokens: 300, output_tokens: 100 } },
  ];
  fs.writeFileSync(process.argv[1] + "/dispatch-usage-197001.jsonl", rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
' "$ledger_mix"
run_sweep "$TEST_TMP/batch-mix.err" --batch-read --state-dir "$ledger_mix" --runs-dir "$runs_ok" --window "100000,260000"
out_mix="$OUT"
assert_contains "$out_mix" "closed=3" "partial usage: the closures are still counted"
assert_contains "$out_mix" "per_ticket=不可計算" "partial usage: the ratio is not computable"
assert_contains "$out_mix" "reason=token_usage_missing" "partial usage: the reason is named"
assert_not_contains "$out_mix" "per_ticket=750" "partial usage: the one-sided alpha sum is never reported"
assert_not_contains "$out_mix" "per_ticket=633.33" "partial usage: the partial total is never reported"
# The flip side: an EXPLICIT numeric 0 is real usage and still sums. The 1500/400 fixture above
# depends on this (run-a2 carries input_tokens 0, output_tokens 0); asserted here so tightening
# "no numeric field" cannot silently turn a measured zero into a missing row.
run_sweep "$TEST_TMP/batch-explicit-zero.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_zero_explicit="$OUT"
assert_contains "$out_zero_explicit" "per_ticket=750" "explicit zero: a measured 0 is real usage (alpha (1000+500+0+0)/2)"
assert_contains "$out_zero_explicit" "per_ticket=633.33" "explicit zero: the 1500/400 fixture still sums"

# ============================ new tickets: a non-zero count FAILS acceptance ========================
# The ticket-source query is what proves "no new tickets during the window". One new ticket in
# its answer is an acceptance FAILURE (exit 1), and an unanswerable query is not zero either.
# The stub answers with the rows `fleet tasks --json` gives; the reading itself filters created_at
# at or after the window start (100000 ms = 1970-01-01T00:01:40Z), because the live fleet CLI
# has no server-side created-since flag.
printf '[{"task_id":"%s","created_at":"1970-01-01T00:02:00Z"}]\n' "$T_NEW" > "$FAKE_TASKS_JSON"
: > "$CALLS"
run_sweep "$TEST_TMP/batch-new.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_new="$OUT"
rc_new="$RC"
assert_eq "$rc_new" "1" "new ticket: acceptance fails"
assert_contains "$out_new" "count=1" "new ticket: the count comes from the ticket-source query"
assert_contains "$out_new" "acceptance FAILS" "new ticket: the failure is stated"
assert_contains "$out_new" "$T_NEW" "new ticket: the offending ticket is named"
assert_contains "$(cat "$CALLS")" "tasks --json" "new ticket: the query went through the fleet"
# A zero answer passes and really did ask.
printf '[]\n' > "$FAKE_TASKS_JSON"
: > "$CALLS"
timeout 60 bash "$SWEEP" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000" >/dev/null 2>&1
rc_zero_new=$?
assert_eq "$rc_zero_new" "0" "no new ticket: acceptance passes"
assert_contains "$(cat "$CALLS")" "tasks --json" "no new ticket: the query IS run"
# The window filter is load-bearing: a row created BEFORE the window start is not a new ticket,
# so it must not count even though the fleet returned it.
printf '[{"task_id":"%s","created_at":"1970-01-01T00:01:00Z"}]\n' "$T_NEW" > "$FAKE_TASKS_JSON"
timeout 60 bash "$SWEEP" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000" >/dev/null 2>&1
assert_eq "$?" "0" "pre-window row: a ticket created before the window start is not new"
# A row that yields no Crockford ULID is not "no new tickets": filtering it out would quietly
# shorten the answer to 0 and pass acceptance. The whole reply is unparseable instead.
printf '[{"not_an_ulid":"x"},{"task_id":"nope"}]\n' > "$FAKE_TASKS_JSON"
run_sweep "$TEST_TMP/batch-junk.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_junk="$OUT"
rc_junk="$RC"
assert_eq "$rc_junk" "1" "unparseable rows: acceptance fails rather than claiming zero"
assert_contains "$out_junk" "source_query_unparseable" "unparseable rows: the reason is named"
assert_not_contains "$out_junk" "count=0" "unparseable rows: the count is never reported as 0"
# One real ticket ALONGSIDE a junk row: the shortened count must not stand in for the answer.
printf '[{"task_id":"%s","created_at":"1970-01-01T00:02:00Z"},{"not_an_ulid":"x"}]\n' "$T_NEW" > "$FAKE_TASKS_JSON"
run_sweep "$TEST_TMP/batch-mixrows.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_mixrows="$OUT"
assert_eq "$RC" "1" "mixed rows: acceptance fails rather than counting only the readable ones"
assert_contains "$out_mixrows" "source_query_unparseable" "mixed rows: the whole answer is unparseable"
printf '[]\n' > "$FAKE_TASKS_JSON"
# An unanswerable query is NOT zero: it fails the same way a non-zero count does.
export RESIDENT_SOURCE_QUERY='false'
run_sweep "$TEST_TMP/batch-badq.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_badq="$OUT"
rc_badq="$RC"
assert_eq "$rc_badq" "1" "unanswerable query: acceptance fails rather than claiming zero"
assert_contains "$out_badq" "did not prove zero" "unanswerable query: the reading says why"
# The DEFAULT query (no RESIDENT_SOURCE_QUERY) is what the live batch-read runs: it must go
# through the fleet seam — `"$FLEET" tasks --all --json` — not die on the unsupported
# `fleet tasks --created-since` the live CLI does not know (the 2026-12-20 pilot hit exactly
# that: source_query_failed). `--all` is required because `tasks --json` drops terminal rows.
# The stub here stands in for the fleet binary.
unset RESIDENT_SOURCE_QUERY
printf '[{"task_id":"%s","created_at":"1970-01-01T00:02:00Z"}]\n' "$T_NEW" > "$FAKE_TASKS_JSON"
: > "$CALLS"
run_sweep "$TEST_TMP/batch-defaultq.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_defaultq="$OUT"
assert_eq "$RC" "1" "default query: a new-ticket row fails acceptance through the default query"
assert_contains "$out_defaultq" "count=1" "default query: the default query counted the new ticket"
assert_contains "$(cat "$CALLS")" "tasks --all --json" "default query: the reading asked the fleet binary"
printf '[]\n' > "$FAKE_TASKS_JSON"
: > "$CALLS"
run_sweep "$TEST_TMP/batch-defaultq-zero.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
assert_eq "$RC" "0" "default query: an empty answer passes acceptance"
assert_contains "$(cat "$CALLS")" "tasks --all --json" "default query: the fleet binary was reached with no RESIDENT_SOURCE_QUERY"
export RESIDENT_SOURCE_QUERY='fleet tasks --json'

# Negative control [default-query-omits-closed]: a ticket created at/after the window start that
# already closed before --batch-read must still be counted. Live `tasks --json` drops terminal
# rows, so a default of that listing returns [], the created_at filter counts 0, and acceptance
# passes. Restoring `tasks --json` as the default makes this section red. The created_at filter
# stays: a closed row created BEFORE the window start is not new.
unset RESIDENT_SOURCE_QUERY
printf '[{"task_id":"%s","created_at":"1970-01-01T00:02:00Z","state":"closed"}]\n' "$T_NEW" > "$FAKE_TASKS_JSON"
: > "$CALLS"
run_sweep "$TEST_TMP/batch-closed-in-window.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_closed="$OUT"
assert_eq "$RC" "1" "closed-in-window: a finished ticket created in the window still fails acceptance"
assert_contains "$out_closed" "count=1" "closed-in-window: the default listing still counted the closed ticket"
assert_contains "$out_closed" "$T_NEW" "closed-in-window: the offending ticket is named"
assert_contains "$(cat "$CALLS")" "tasks --all --json" "closed-in-window: the default query asked the listing that keeps finished rows"
printf '[{"task_id":"%s","created_at":"1970-01-01T00:01:00Z","state":"closed"}]\n' "$T_NEW" > "$FAKE_TASKS_JSON"
: > "$CALLS"
run_sweep "$TEST_TMP/batch-closed-prewindow.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
assert_eq "$RC" "0" "closed-pre-window: a finished ticket created before the window start is not new"
assert_contains "$(cat "$CALLS")" "tasks --all --json" "closed-pre-window: the default query still used the --all listing"
printf '[]\n' > "$FAKE_TASKS_JSON"
export RESIDENT_SOURCE_QUERY='fleet tasks --json'

# ==================== negative 7: a window that is not ok runs NO query and fails ==================
# The window is the query scope. Unpinned or malformed, the query would run against literal null
# bounds and its "0" would prove nothing — so the query is not run and the window reason fails
# acceptance instead.
# The stub answers a well-formed EMPTY list, which on its own passes acceptance with count=0. That
# is the whole point of these controls: with a usable query in place, the ONLY thing that can stop
# the unpinned/malformed/inverted readings is the refusal to run the query at all. A reading that
# still reaches for it reports count=0 and exits 0 — the false zero this class is about.
#
# The query must be one that WORKS here. hooks/tests/lib.sh points FLEET_BIN at a
# nonexistent path, so the default query fails for an unrelated reason and every one of these
# assertions would pass on broken code. Pointing it at this section's own stub makes the
# "query is NOT run" assertions load-bearing: the difference between failing and passing is
# whether the reading reached for a query that would have answered.
export RESIDENT_SOURCE_QUERY="$STUB/fleet tasks --json"
printf '[]\n' > "$FAKE_TASKS_JSON"
for badwin in "unpinned:" "non-numeric:abc,def" "inverted:500000,100000"; do
  label="${badwin%%:*}"; win="${badwin#*:}"
  : > "$CALLS"
  if [ -n "$win" ]; then
    run_sweep "$TEST_TMP/batch-badwin-$label.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "$win"
  else
    run_sweep "$TEST_TMP/batch-badwin-$label.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok"
  fi
  out_badwin="$OUT"
  assert_eq "$RC" "1" "$label window: acceptance fails (a usable query must not turn it into a zero)"
  assert_eq "$(grep -c . "$CALLS" 2>/dev/null || true)" "0" "$label window: the ticket-source query is NOT run"
  assert_contains "$out_badwin" "count=unknown" "$label window: the new-ticket count is unknown, not 0"
  assert_not_contains "$out_badwin" "count=0" "$label window: no zero count is printed"
  assert_contains "$out_badwin" "acceptance FAILS" "$label window: the failure is stated"
  if [ "$label" = "inverted" ]; then
    assert_contains "$out_badwin" "window_malformed" "$label window: the failure names the window reason"
    assert_not_contains "$out_badwin" "batch_window_not_pinned" "$label window: a malformed pinned window is not relabelled as unpinned"
  else
    assert_contains "$out_badwin" "batch_window_not_pinned" "$label window: the failure names the window reason"
  fi
done
# A window that is numeric but inverted is refused as malformed, not silently relabelled as
# never pinned: the caller DID pin a window and it does not describe a usable range.
run_sweep "$TEST_TMP/batch-badwin-reason.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "500000,100000"
assert_contains "$OUT" "reason=window_malformed" "inverted window: the reading says the pinned window is malformed"
# The same working query, WITH a good window, does reach the fleet: the three refusals above are
# the window's doing, not a query that never answers in this section.
: > "$CALLS"
run_sweep "$TEST_TMP/batch-goodwin.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
assert_eq "$RC" "0" "pinned window: the same working query passes acceptance"
assert_contains "$(cat "$CALLS")" "tasks --json" "pinned window: the query IS run when the window is usable"

# ============================ no window pinned: usage is unattributable, never zero ==================
run_sweep "$TEST_TMP/batch-nowin.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok"
out_nowin="$OUT"
rc_nowin="$RC"
assert_eq "$rc_nowin" "1" "unpinned window: acceptance fails (zero cannot be proved)"
assert_contains "$out_nowin" "reason=batch_window_not_pinned" "unpinned window: the reason is named"
assert_contains "$out_nowin" "per_ticket=不可計算" "unpinned window: the ratio is not computable"

# ============================ large fleet listing: maxBuffer, not source_query_failed ==============
# Live `fleet tasks --all --json` is ~18.8MB. Node execFileSync defaults to a 1MB maxBuffer, so
# the default query died with ENOBUFS and printed source_query_failed. A >2MB stub listing must
# parse. Negative control: dropping maxBuffer from refill-sweep.sh makes THIS section red.
unset RESIDENT_SOURCE_QUERY
timeout 20 node -e '
  const fs = require("fs");
  const pad = "x".repeat(2 * 1024 * 1024 + 64);
  fs.writeFileSync(process.argv[1], JSON.stringify([{
    task_id: process.argv[2], created_at: "1970-01-01T00:00:00Z", pad
  }]) + "\n");
' "$FAKE_TASKS_JSON" "$T_NEW"
assert_eq "$([ "$(wc -c < "$FAKE_TASKS_JSON")" -gt 2097152 ] && echo yes || echo no)" "yes" \
  "large listing: the stub answer is over 2MB"
: > "$CALLS"
run_sweep "$TEST_TMP/batch-large.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
out_large="$OUT"
assert_eq "$RC" "0" "large listing: --batch-read parses a >2MB fleet JSON"
assert_not_contains "$out_large" "source_query_failed" "large listing: the reading does not print source_query_failed"
assert_contains "$out_large" "query=ok" "large listing: the ticket-source query succeeded"
assert_contains "$(cat "$CALLS")" "tasks --all --json" "large listing: the default query still reached the fleet stub"
printf '[]\n' > "$FAKE_TASKS_JSON"
export RESIDENT_SOURCE_QUERY='fleet tasks --json'

# ============================ data file owns the default query =====================================
# Negative control: if the script still hardcoded `tasks --all --json`, changing the data file
# would leave the recorded argv unchanged and this section would stay red on the new default.
# The rewrite lands on a TEST_TMP copy so the repo data file is never mutated.
RESIDENT_CFG="$REPO_ROOT/scripts/lane-pipe/resident-source.json"
assert_file_exists "$RESIDENT_CFG" "data file: resident-source.json is present"
SWEEP_CFG_DIR="$TEST_TMP/sweep-cfg"
mkdir -p "$SWEEP_CFG_DIR/lane-pipe"
cp "$SWEEP" "$SWEEP_CFG_DIR/refill-sweep.sh"
cp "$RESIDENT_CFG" "$SWEEP_CFG_DIR/lane-pipe/resident-source.json"
timeout 10 node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
  cfg.source_query = "{fleet} tasks --json";
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
' "$SWEEP_CFG_DIR/lane-pipe/resident-source.json"
unset RESIDENT_SOURCE_QUERY
printf '[]\n' > "$FAKE_TASKS_JSON"
: > "$CALLS"
SWEEP_SAVED="$SWEEP"
SWEEP="$SWEEP_CFG_DIR/refill-sweep.sh"
run_sweep "$TEST_TMP/batch-cfgq.err" --batch-read --state-dir "$ledger" --runs-dir "$runs_ok" --window "100000,260000"
SWEEP="$SWEEP_SAVED"
assert_eq "$RC" "0" "data file query: the rewritten default still answers"
assert_contains "$(cat "$CALLS")" "tasks --json" "data file query: the stub recorded the rewritten argv"
assert_not_contains "$(cat "$CALLS")" "tasks --all --json" "data file query: the previous default argv is not used"
export RESIDENT_SOURCE_QUERY='fleet tasks --json'

# ============================ the readings are read-only ===========================================
# Neither mode starts, claims, releases, comments or creates: every fleet verb it did call is in
# the log above and every one of them was the source query. (The claim store is asserted in the
# first section, right after the reading that must leave it alone — see above.)
assert_eq "$(grep -c '^task comment' "$CALLS" 2>/dev/null || true)" "0" "read-only: no comment was posted"
assert_eq "$(grep -c '^task create' "$CALLS" 2>/dev/null || true)" "0" "read-only: no ticket was created"
assert_eq "$(grep -c '^task dispatch' "$CALLS" 2>/dev/null || true)" "0" "read-only: nothing was dispatched"

# ============================ --help names the new options =========================================
help_txt="$(timeout 30 bash "$SWEEP" --help 2>&1 || true)"
assert_contains "$help_txt" "--status" "help: --status is documented"
assert_contains "$help_txt" "--batch-read" "help: --batch-read is documented"
assert_contains "$help_txt" "不可計算" "help: the not-computable rule is documented"

finalize_test