#!/usr/bin/env bash
# suite-timeout-secs: 900
# fast-gate: full-only (heavy part; runs in post-merge-suite, deferred by affected-suites --fast)
# hetero-review-loop.sh part split out of hetero-review-loop.test.sh so the parts run in parallel (shared fixtures: lib/hetero-review-loop-prelude.sh)
. "$(dirname "$0")/lib/hetero-review-loop-prelude.sh"
# ─── events feed writer (operator console A1 E2): collected_at, finalized_at, ledger pointer ───
# Reader: src/status/events/sources/review.js. Every collect here runs in the scratch repo, so the pointer file lands in
# $SCRATCH_REPO/.git/autopilot, never in a real repo.
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
EV_POINTER="$SCRATCH_REPO/.git/autopilot/review-ledgers.txt"
ev_stamp() { # <ledger> <phase> <field>: prints ok when chain entry 0 carries an RFC 3339 .sssZ stamp in <field>
  node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[0]; process.stdout.write(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(e[process.argv[2]]||"")?"ok":"missing")' "$1/review-$2/chain.json" "$3" 2>/dev/null
}
ev_collect() { # [node-script] <ledger> <phase>
  local script="$1" ledger="$2" phase="$3"
  node "$script" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$ledger" --phase "$phase" --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1
}
ev_finalize() { # <script> <ledger> <phase>
  echo "{ \"schema_version\": 1, \"phase\": \"$3\", \"generation\": 1, \"findings\": [] }" > "$TEST_TMP/ev_disp.json"
  node "$1" finalize --repo-root "$SCRATCH_REPO" --ledger "$2" --phase "$3" --generation 1 --branch work --dispositions "$TEST_TMP/ev_disp.json" 2>&1
}
EV_LEDGER="$TEST_TMP/ev_ledger"
EV_OUT=$(ev_collect "$SCRIPT" "$EV_LEDGER" pev1); EV_RC=$?
assert_exit_code "$EV_RC" "0" "events writer: collect still exits 0"
assert_eq "$(ev_stamp "$EV_LEDGER" pev1 collected_at)" "ok" "events writer 1: collect stamps collected_at (RFC 3339, ms, Z) on the chain entry"
EV_OUT=$(ev_collect "$SCRIPT" "$EV_LEDGER" pev2); EV_RC=$?
assert_eq "$(grep -c -x -F -- "$EV_LEDGER" "$EV_POINTER" 2>/dev/null)" "1" "events writer 2: collect records the ledger dir in <git-common-dir>/autopilot/review-ledgers.txt once, however many phases"
EV_OUT=$(ev_finalize "$SCRIPT" "$EV_LEDGER" pev1); EV_RC=$?
assert_exit_code "$EV_RC" "0" "events writer: finalize still exits 0"
assert_eq "$(ev_stamp "$EV_LEDGER" pev1 finalized_at)" "ok" "events writer 3: finalize stamps finalized_at on the chain entry"
# Red checks: the same three assertions on a copy of the script with the writer reverted must fail.
EV_M1=$(pk_mutant evstamp hetero-review-loop.js "    collected_at: new Date().toISOString(),
" "") || fail "mutation setup failed (events collected_at)"
EV_ML="$TEST_TMP/ev_ledger_m1"; ev_collect "$EV_M1/scripts/hetero-review-loop.js" "$EV_ML" pevm1 >/dev/null
assert_eq "$(ev_stamp "$EV_ML" pevm1 collected_at)" "missing" "events writer 1 (mutation): without the collected_at writer the stamp is missing"
EV_M2=$(pk_mutant evpointer hetero-review-loop.js "if (opts && opts.recordPointer) recordLedgerPointer(ledgerDir, repoRoot);" "") || fail "mutation setup failed (events pointer)"
EV_ML2="$TEST_TMP/ev_ledger_m2"; ev_collect "$EV_M2/scripts/hetero-review-loop.js" "$EV_ML2" pevm2 >/dev/null
assert_eq "$(grep -c -x -F -- "$EV_ML2" "$EV_POINTER" 2>/dev/null)" "0" "events writer 2 (mutation): without the pointer write the ledger dir is not recorded"
EV_M3=$(pk_mutant evfinal hetero-review-loop.js "  targetChainEntry.finalized_at = new Date().toISOString();
" "") || fail "mutation setup failed (events finalized_at)"
EV_ML3="$TEST_TMP/ev_ledger_m3"; ev_collect "$SCRIPT" "$EV_ML3" pevm3 >/dev/null; ev_finalize "$EV_M3/scripts/hetero-review-loop.js" "$EV_ML3" pevm3 >/dev/null
assert_eq "$(ev_stamp "$EV_ML3" pevm3 finalized_at)" "missing" "events writer 3 (mutation): without the finalized_at writer the stamp is missing"

# events writer 5 (D6): collect records fleet_task from the environment (ULID shape only), null otherwise
ev_fleet_task() { # <ledger> <phase>: prints chain entry 0 fleet_task as JSON (undefined -> "absent")
  node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[0]; process.stdout.write("fleet_task" in e ? JSON.stringify(e.fleet_task) : "absent")' "$1/review-$2/chain.json" 2>/dev/null
}
EV_ULID="01M7DR""BR19SD44054J""N5QFK0V2"
EV_L5="$TEST_TMP/ev_ledger_ft"
env -u AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_FLEET_TASK="$EV_ULID" bash -c 'cd "$1" && shift && "$@"' _ "$PWD" node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$EV_L5" --phase pft1 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" >/dev/null 2>&1
assert_eq "$(ev_fleet_task "$EV_L5" pft1)" "\"$EV_ULID\"" "events writer 5: collect with AUTOPILOT_FLEET_TASK records fleet_task in the chain entry"
env -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$EV_L5" --phase pft2 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" >/dev/null 2>&1
assert_eq "$(ev_fleet_task "$EV_L5" pft2)" "" "events writer 5: collect without a Fleet task is refused by the precondition before any chain entry (was: records null)"
env AUTOPILOT_FLEET_TASK="not-a-ulid" node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$EV_L5" --phase pft3 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" >/dev/null 2>&1
assert_eq "$(ev_fleet_task "$EV_L5" pft3)" "" "events writer 5: a malformed AUTOPILOT_FLEET_TASK is refused before any chain entry (was: records null)"

# events writer 4: a relative --ledger is recorded as an absolute path
EV_REL_OUT=$(cd "$TEST_TMP" && node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger ev_rel_ledger --phase pevrel --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); EV_RC=$?
assert_exit_code "$EV_RC" "0" "events writer: collect with a relative --ledger exits 0"
assert_eq "$(grep -c -x -F -- "$TEST_TMP/ev_rel_ledger" "$EV_POINTER" 2>/dev/null)" "1" "events writer 4: a relative --ledger lands in the pointer file as an absolute path"
assert_eq "$(grep -c -x -F -- "ev_rel_ledger" "$EV_POINTER" 2>/dev/null)" "0" "events writer 4: no bare relative line in the pointer file"
EV_M4=$(pk_mutant evrel hetero-review-loop.js 'const line = `${path.resolve(ledgerDir)}\n`;' 'const line = `${RELATIVE_LEDGER_ARG}\n`;') || fail "mutation setup failed (events relative)"
# the collect handler also resolves --ledger before it reaches the writer, so the mutant removes that resolve too (the first match in the file is handleCollect)
sed_mutate "$EV_M4/scripts/hetero-review-loop.js" 's/RELATIVE_LEDGER_ARG/ledgerDir/'
sed_mutate "$EV_M4/scripts/hetero-review-loop.js" "s#return path.resolve(typeof flags.ledger === 'string' && flags.ledger ? flags.ledger : ledgerDefaultDir(flags));#return typeof flags.ledger === 'string' \&\& flags.ledger ? flags.ledger : ledgerDefaultDir(flags);#"
(cd "$TEST_TMP" && node "$EV_M4/scripts/hetero-review-loop.js" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger ev_rel_ledger_m --phase pevrelm --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" >/dev/null 2>&1)
assert_eq "$(grep -c -x -F -- "ev_rel_ledger_m" "$EV_POINTER" 2>/dev/null)" "1" "events writer 4 (mutation): without any resolve the pointer holds the bare relative path"

# ─── BL-0384 / BL-0389 stage 1: review-record integrity warnings (no schema change) ───

ledger_digest() { (cd "$1" && find . -type f | LC_ALL=C sort | while read -r f; do sha256sum "$f"; done | sha256sum | cut -d' ' -f1); }

# rr_phase <phase> <with-resolution yes|no>: g1 verified Minor, g1 finalized, g2 pending with a refuted Minor.
# The g2 dispositions file is written to $TEST_TMP/rr_<phase>_g2.json (not yet finalized).
rr_phase() {
  local ph="$1" withres="$2"
  mkdir -p "$LEDGER/review-$ph/g1" "$LEDGER/review-$ph/g2"
  echo '{ "base": "sha_base1", "head": "sha_head1" }' > "$LEDGER/review-$ph/g1/range.json"
  echo '{ "findings": [ { "id": "rrmajor_g1", "severity": "Minor", "seat": "s0", "text": "Missing bounds check" } ] }' > "$LEDGER/review-$ph/g1/findings.json"
  echo '[ { "generation": 1, "base": "sha_base1", "head": "sha_head1", "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }], "status": "pending" } ]' > "$LEDGER/review-$ph/chain.json"
  echo "{ \"schema_version\": 1, \"phase\": \"$ph\", \"generation\": 1, \"findings\": [ { \"id\": \"rrmajor_g1\", \"disposition\": \"verified\", \"rationale\": \"reproduced\" } ] }" > "$TEST_TMP/rr_${ph}_g1.json"
  node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase "$ph" --generation 1 --dispositions "$TEST_TMP/rr_${ph}_g1.json" >/dev/null 2>&1
  echo '{ "base": "sha_head1", "head": "sha_head2" }' > "$LEDGER/review-$ph/g2/range.json"
  echo '{ "findings": [ { "id": "rrminor_g2", "severity": "Minor", "seat": "s0", "text": "Typo" } ] }' > "$LEDGER/review-$ph/g2/findings.json"
  node -e '
    const fs = require("fs"); const p = process.argv[1];
    const chain = JSON.parse(fs.readFileSync(p, "utf8"));
    chain.push({ generation: 2, base: "sha_head1", head: "sha_head2", implementer_engine: "claude-sonnet-5", seats: [{ id: "s0", status: "reviewed", engine: "gpt-5" }], status: "pending" });
    fs.writeFileSync(p, JSON.stringify(chain, null, 2) + "\n");
  ' "$LEDGER/review-$ph/chain.json"
  local res=''
  [ "$withres" = yes ] && res=', "resolutions": [ { "id": "rrmajor_g1", "rationale": "re-read the fixed code: bound is checked" } ]'
  echo "{ \"schema_version\": 1, \"phase\": \"$ph\", \"generation\": 2, \"findings\": [ { \"id\": \"rrminor_g2\", \"disposition\": \"refuted\", \"rationale\": \"fine\" } ]$res }" > "$TEST_TMP/rr_${ph}_g2.json"
}
rr_fin2() { # <script> <phase> [extra flags]
  local s="$1" ph="$2"; shift 2
  node "$s" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase "$ph" --generation 2 --dispositions "$TEST_TMP/rr_${ph}_g2.json" "$@" 2>&1
}

# R1: g2 omits the resolution of the verified g1 Minor, verdict SHIP-AS-IS
rr_phase rr1 no
RR1_BEFORE=$(ledger_digest "$LEDGER")
RR1_OUT=$(rr_fin2 "$SCRIPT" rr1); RR1_RC=$?
assert_exit_code "$RR1_RC" "1" "R1 (BL-0384): default finalize refuses an unresolved earlier verified finding"
assert_contains "$RR1_OUT" "rrmajor_" "R1: refusal names the missing id (first 8 chars)"
assert_contains "$RR1_OUT" "--allow-unresolved --reason" "R1: refusal says how to opt out"
assert_contains "$RR1_OUT" "resolutions" "R1: refusal says how to resolve"
assert_eq "$(ledger_digest "$LEDGER")" "$RR1_BEFORE" "R1: refusal changed nothing in the ledger (no receipt, chain untouched)"
# --allow-unresolved needs a non-empty reason
RR1A_OUT=$(rr_fin2 "$SCRIPT" rr1 --allow-unresolved); RR1A_RC=$?
assert_exit_code "$RR1A_RC" "1" "R1: --allow-unresolved without --reason is refused"
assert_contains "$RR1A_OUT" "non-empty --reason" "R1: ... naming the missing reason"
RR1A2_OUT=$(rr_fin2 "$SCRIPT" rr1 --allow-unresolved --reason ""); RR1A2_RC=$?
assert_exit_code "$RR1A2_RC" "1" "R1: --allow-unresolved with an empty reason is refused"
RR1A3_OUT=$(rr_fin2 "$SCRIPT" rr1 --allow-unresolved --reason "   "); RR1A3_RC=$?
assert_exit_code "$RR1A3_RC" "1" "R1: --allow-unresolved with a blank reason is refused"
RR1A4_OUT=$(rr_fin2 "$SCRIPT" rr1 --reason "x"); RR1A4_RC=$?
assert_exit_code "$RR1A4_RC" "1" "R1: --reason without --allow-unresolved is refused"
assert_eq "$(ledger_digest "$LEDGER")" "$RR1_BEFORE" "R1: none of the refused calls wrote anything"
# the removed flag is no longer special: it is not accepted as an opt-out
assert_not_contains "$(node "$SCRIPT" --help 2>&1)" "--require-resolved" "R1: --require-resolved is gone from the help"
RR1B_OUT=$(rr_fin2 "$SCRIPT" rr1 --allow-unresolved --reason "tracked in BL-9999"); RR1B_RC=$?
assert_exit_code "$RR1B_RC" "0" "R1: --allow-unresolved --reason finalizes"
assert_contains "$(cat "$LEDGER/receipt-rr1.json")" '"verdict": "SHIP-AS-IS"' "R1: opt-out path records SHIP-AS-IS"
RR1_FIELD=$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify(r.unresolved_allowed))' "$LEDGER/receipt-rr1.json")
assert_eq "$RR1_FIELD" '{"reason":"tracked in BL-9999","ids":["rrmajor_g1"]}' "R1: receipt records exactly the left-open id and the reason"
# negative control: without the unresolved-open check the red case is missed
RR1_M=$(pk_mutant rr1 hetero-review-loop.js "  if (verdict === 'SHIP-AS-IS') {
    const unresolved" "  if (false) {
    const unresolved") || fail "mutation setup failed (R1)"
rr_phase rr1m no
RR1M_OUT=$(rr_fin2 "$RR1_M/scripts/hetero-review-loop.js" rr1m); RR1M_RC=$?
assert_exit_code "$RR1M_RC" "0" "R1 (mutation): without the check the default lets the gap through"
assert_not_contains "$RR1M_OUT" "stay open with no resolution" "R1 (mutation): without the check no refusal is printed"
assert_not_contains "$(cat "$LEDGER/receipt-rr1m.json")" "unresolved_allowed" "R1 (mutation): ... and no field is recorded"

# R2: resolution present -> default finalize passes, no refusal, no unresolved_allowed field
rr_phase rr2 yes
RR2_OUT=$(rr_fin2 "$SCRIPT" rr2); RR2_RC=$?
assert_exit_code "$RR2_RC" "0" "R2 (BL-0384): complete resolutions pass the default"
assert_not_contains "$RR2_OUT" "stay open with no resolution" "R2: no refusal when resolved"
assert_not_contains "$(cat "$LEDGER/receipt-rr2.json")" "unresolved_allowed" "R2: no unresolved_allowed field when nothing is left open"
# a Minor left open by gen 1 alone (finalizing gen 1) is not an 'earlier generation' gap
RR2R_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase rr2 --generation 1 --dispositions "$TEST_TMP/rr_rr2_g1.json" 2>&1); RR2R_RC=$?
assert_exit_code "$RR2R_RC" "1" "R2: re-finalizing an already finalized generation 1 is refused"
assert_not_contains "$RR2R_OUT" "stay open with no resolution" "R2: a generation's own findings are not flagged"

mkdir -p "$LEDGER/review-rr2g1/g1"
echo '{ "base": "sha_base1", "head": "sha_head1" }' > "$LEDGER/review-rr2g1/g1/range.json"
echo '{ "findings": [ { "id": "rrmajor_g1", "severity": "Minor", "seat": "s0", "text": "Missing bounds check" } ] }' > "$LEDGER/review-rr2g1/g1/findings.json"
echo '[ { "generation": 1, "base": "sha_base1", "head": "sha_head1", "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }], "status": "pending" } ]' > "$LEDGER/review-rr2g1/chain.json"
echo '{ "schema_version": 1, "phase": "rr2g1", "generation": 1, "findings": [ { "id": "rrmajor_g1", "disposition": "verified", "rationale": "reproduced" } ] }' > "$TEST_TMP/rr_rr2g1_g1.json"
RR2G1_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase rr2g1 --generation 1 --dispositions "$TEST_TMP/rr_rr2g1_g1.json" 2>&1); RR2G1_RC=$?
assert_exit_code "$RR2G1_RC" "0" "R2g1: finalizing gen 1 with its own verified Minor exits 0"
assert_not_contains "$RR2G1_OUT" "stay open with no resolution" "R2g1: own open verified Minor prints no stay-open refusal"
assert_contains "$(cat "$LEDGER/receipt-rr2g1.json")" "SHIP-AS-IS" "R2g1: receipt records SHIP-AS-IS"

# R6 (BL-0389): spec declares Range: full, gen 2 collects a delta
RR_REPO_BR=$(git -C "$SCRATCH_REPO" rev-parse --abbrev-ref HEAD)
git -C "$SCRATCH_REPO" checkout -q work
git -C "$SCRATCH_REPO" checkout -q -b work_rr
echo "rr change" >> "$SCRATCH_REPO/file.txt"
git -C "$SCRATCH_REPO" commit -q -am "rr c4"
git -C "$SCRATCH_REPO" checkout -q work
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
printf 'Range: full\n\nReview the whole phase.\n' > "$TEST_TMP/rr_spec_full.txt"
printf 'Range: delta\n\nReview the delta.\n' > "$TEST_TMP/rr_spec_delta.txt"
printf 'Review it.\n' > "$TEST_TMP/rr_spec_none.txt"
rr_collect() { # <script> <ledger> <phase> <gen> <branch> <spec> [extra]
  local s="$1" l="$2" ph="$3" g="$4" br="$5" sp="$6"; shift 6
  node "$s" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$l" --phase "$ph" --generation "$g" --branch "$br" --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" --spec-file "$sp" "$@" 2>&1
}
rr_g1() { # <script> <ledger> <phase> <spec>
  rr_collect "$1" "$2" "$3" 1 work "$4" >/dev/null
  echo "{ \"schema_version\": 1, \"phase\": \"$3\", \"generation\": 1, \"findings\": [] }" > "$TEST_TMP/rr_g1_empty.json"
  node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$2" --phase "$3" --generation 1 --branch work --dispositions "$TEST_TMP/rr_g1_empty.json" >/dev/null 2>&1
}
RL="$TEST_TMP/rr_ledger"; mkdir -p "$RL"
rr_g1 "$SCRIPT" "$RL" rr6 "$TEST_TMP/rr_spec_full.txt"
assert_exit_code "$?" "0" "R6 setup: generation 1 collected and finalized under Range: full (full == gen 1, no warning)"
RR6G1_OUT=$(cat "$RL/review-rr6/chain.json")
RR6_OUT=$(rr_collect "$SCRIPT" "$RL" rr6 2 work_rr "$TEST_TMP/rr_spec_full.txt" --strict-range); RR6_RC=$?
assert_exit_code "$RR6_RC" "1" "R6 (BL-0389): --strict-range fails when Range: full meets a delta"
assert_contains "$RR6_OUT" "Range: full" "R6: failure names the declaration"
assert_file_absent "$RL/review-rr6/g2" "R6: no g2 directory was created"
assert_eq "$(cat "$RL/review-rr6/chain.json")" "$RR6G1_OUT" "R6: chain.json unchanged (generation number not consumed)"
RR6B_OUT=$(rr_collect "$SCRIPT" "$RL" rr6 2 work_rr "$TEST_TMP/rr_spec_full.txt"); RR6B_RC=$?
assert_exit_code "$RR6B_RC" "0" "R6: default collect still succeeds on the same mismatch"
assert_contains "$RR6B_OUT" "WARNING: spec declares Range: full but generation 2 collects" "R6: default collect warns"
# positive: matching declarations are silent
RL2="$TEST_TMP/rr_ledger2"; mkdir -p "$RL2"
rr_g1 "$SCRIPT" "$RL2" rr6d "$TEST_TMP/rr_spec_delta.txt"
RR6D_OUT=$(rr_collect "$SCRIPT" "$RL2" rr6d 2 work_rr "$TEST_TMP/rr_spec_delta.txt" --strict-range); RR6D_RC=$?
assert_exit_code "$RR6D_RC" "0" "R6 positive: Range: delta matches a delta collect under --strict-range"
assert_not_contains "$RR6D_OUT" "WARNING" "R6 positive: no warning when the declared range matches"
RL3="$TEST_TMP/rr_ledger3"; mkdir -p "$RL3"
rr_g1 "$SCRIPT" "$RL3" rr6n "$TEST_TMP/rr_spec_none.txt"
RR6N_OUT=$(rr_collect "$SCRIPT" "$RL3" rr6n 2 work_rr "$TEST_TMP/rr_spec_none.txt" --strict-range); RR6N_RC=$?
assert_exit_code "$RR6N_RC" "0" "R6 positive: nothing declared -> unchanged behaviour"
assert_not_contains "$RR6N_OUT" "WARNING" "R6 positive: nothing declared -> no warning"
printf 'Range: FULL\n\nReview the whole phase.\n' > "$TEST_TMP/rr_spec_FULL.txt"
printf 'Range: Delta\n\nReview the delta.\n' > "$TEST_TMP/rr_spec_Delta.txt"
RLCI1="$TEST_TMP/rr_ledger_ci1"; mkdir -p "$RLCI1"
rr_g1 "$SCRIPT" "$RLCI1" rr6full "$TEST_TMP/rr_spec_FULL.txt"
RR6FULL_OUT=$(rr_collect "$SCRIPT" "$RLCI1" rr6full 2 work_rr "$TEST_TMP/rr_spec_FULL.txt" --strict-range); RR6FULL_RC=$?
assert_exit_code "$RR6FULL_RC" "1" "R6 case: Range: FULL is full, so a delta collect fails under --strict-range"
assert_contains "$RR6FULL_OUT" "generation 2 collects" "R6 case: mismatch says generation 2 collects"
assert_not_contains "$RR6FULL_OUT" "unrecognised" "R6 case: FULL is not an unrecognised range"
assert_file_absent "$RLCI1/review-rr6full/g2" "R6 case: strict mismatch creates no g2 directory"
RLCI2="$TEST_TMP/rr_ledger_ci2"; mkdir -p "$RLCI2"
rr_g1 "$SCRIPT" "$RLCI2" rr6delta "$TEST_TMP/rr_spec_Delta.txt"
RR6DELTA_OUT=$(rr_collect "$SCRIPT" "$RLCI2" rr6delta 2 work_rr "$TEST_TMP/rr_spec_Delta.txt" --strict-range); RR6DELTA_RC=$?
assert_exit_code "$RR6DELTA_RC" "0" "R6 case: Range: Delta matches a delta collect under --strict-range"
assert_not_contains "$RR6DELTA_OUT" "WARNING" "R6 case: matching Delta declaration prints no WARNING"
RLCI3="$TEST_TMP/rr_ledger_ci3"; mkdir -p "$RLCI3"
rr_g1 "$SCRIPT" "$RLCI3" rr6bare "$TEST_TMP/rr_spec_none.txt"
RR6BARE_OUT=$(rr_collect "$SCRIPT" "$RLCI3" rr6bare 2 work_rr "$TEST_TMP/rr_spec_none.txt" --expect-range --strict-range); RR6BARE_RC=$?
assert_exit_code "$RR6BARE_RC" "1" "R6: bare --expect-range is a usage error"
assert_contains "$RR6BARE_OUT" "requires a value" "R6: bare --expect-range says it requires a value"
assert_file_absent "$RLCI3/review-rr6bare/g2" "R6: bare --expect-range creates no g2 directory"
RLCI4="$TEST_TMP/rr_ledger_ci4"; mkdir -p "$RLCI4"
rr_g1 "$SCRIPT" "$RLCI4" rr6empty "$TEST_TMP/rr_spec_none.txt"
RR6EMPTY_OUT=$(rr_collect "$SCRIPT" "$RLCI4" rr6empty 2 work_rr "$TEST_TMP/rr_spec_none.txt" --expect-range "" --strict-range); RR6EMPTY_RC=$?
assert_exit_code "$RR6EMPTY_RC" "1" "R6: blank --expect-range is a usage error"
assert_contains "$RR6EMPTY_OUT" "requires a value" "R6: blank --expect-range says it requires a value"
assert_file_absent "$RLCI4/review-rr6empty/g2" "R6: blank --expect-range creates no g2 directory"
rr_phase rr8w no
rr_fin2 "$SCRIPT" rr8w --allow-unresolved --reason x >/dev/null
node -e 'const fs=require("fs"); const p=process.argv[1]; const r=JSON.parse(fs.readFileSync(p,"utf8")); delete r.unresolved_allowed; fs.writeFileSync(p, JSON.stringify(r,null,2)+"\n");' "$LEDGER/receipt-rr8w.json"
RR8W_OUT=$(node "$SCRIPT" refinalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase rr8w --generation 2 2>&1); RR8W_RC=$?
assert_exit_code "$RR8W_RC" "0" "refinalize: unrecorded earlier open finding warns and exits 0"
assert_contains "$RR8W_OUT" "WARNING: verdict is SHIP-AS-IS but 1 verified finding(s) from earlier generations stay open with no resolution: rrmajor_" "refinalize: warning names the unrecorded id"
rr_phase rr8n no
rr_fin2 "$SCRIPT" rr8n --allow-unresolved --reason x >/dev/null
RR8N_OUT=$(node "$SCRIPT" refinalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase rr8n --generation 2 2>&1); RR8N_RC=$?
assert_exit_code "$RR8N_RC" "0" "refinalize: recorded unresolved_allowed exits 0"
assert_not_contains "$RR8N_OUT" "verdict is SHIP-AS-IS but" "refinalize: recorded unresolved_allowed does not warn"
# explicit <base>..<head>: gen 2 delta really is G1HEAD..work_rr
RR_G1HEAD=$(git -C "$SCRATCH_REPO" rev-parse work); RR_G2HEAD=$(git -C "$SCRATCH_REPO" rev-parse work_rr)
RL4="$TEST_TMP/rr_ledger4"; mkdir -p "$RL4"
rr_g1 "$SCRIPT" "$RL4" rr6e "$TEST_TMP/rr_spec_none.txt"
RR6E_OUT=$(rr_collect "$SCRIPT" "$RL4" rr6e 2 work_rr "$TEST_TMP/rr_spec_none.txt" --strict-range --expect-range "${RR_G1HEAD:0:12}..work_rr"); RR6E_RC=$?
assert_exit_code "$RR6E_RC" "0" "R6 positive: explicit --expect-range <base>..<head> matching after resolving to full shas"
RL5="$TEST_TMP/rr_ledger5"; mkdir -p "$RL5"
rr_g1 "$SCRIPT" "$RL5" rr6x "$TEST_TMP/rr_spec_none.txt"
RR6X_OUT=$(rr_collect "$SCRIPT" "$RL5" rr6x 2 work_rr "$TEST_TMP/rr_spec_none.txt" --strict-range --expect-range "${PHASE_BASE}..work_rr"); RR6X_RC=$?
assert_exit_code "$RR6X_RC" "1" "R6: explicit --expect-range with the wrong base fails under --strict-range"
assert_file_absent "$RL5/review-rr6x/g2" "R6: explicit mismatch also leaves no g2 directory"
# flag beats header, and says so
RL6="$TEST_TMP/rr_ledger6"; mkdir -p "$RL6"
rr_g1 "$SCRIPT" "$RL6" rr6f "$TEST_TMP/rr_spec_full.txt"
RR6F_OUT=$(rr_collect "$SCRIPT" "$RL6" rr6f 2 work_rr "$TEST_TMP/rr_spec_full.txt" --strict-range --expect-range delta); RR6F_RC=$?
assert_exit_code "$RR6F_RC" "0" "R6: --expect-range delta overrides a Range: full header"
assert_contains "$RR6F_OUT" "overrides the spec header" "R6: the override is announced"
# R6 negative control: without the comparison the mismatch is missed
RR6_M=$(pk_mutant rr6 hetero-review-loop.js "    if (declaredRange) {" "    if (false) {") || fail "mutation setup failed (R6)"
RL7="$TEST_TMP/rr_ledger7"; mkdir -p "$RL7"
rr_g1 "$RR6_M/scripts/hetero-review-loop.js" "$RL7" rr6m "$TEST_TMP/rr_spec_full.txt"
RR6M_OUT=$(rr_collect "$RR6_M/scripts/hetero-review-loop.js" "$RL7" rr6m 2 work_rr "$TEST_TMP/rr_spec_full.txt" --strict-range); RR6M_RC=$?
assert_exit_code "$RR6M_RC" "0" "R6 (mutation): without the comparison --strict-range lets the mismatch through"
assert_not_contains "$RR6M_OUT" "WARNING" "R6 (mutation): without the comparison there is no warning"
git -C "$SCRATCH_REPO" checkout -q "$RR_REPO_BR" 2>/dev/null
assert_eq "$(git -C "$SCRATCH_REPO" rev-parse --abbrev-ref HEAD)" "$RR_REPO_BR" "scratch repo branch is RR_REPO_BR"

# ─── BL-0384 (b) addendum + BL-0389 --full-range (stage 2): opt-in, checker-verified ───
CHECKER="$REPO_ROOT/scripts/check-phase-review-receipt.js"
RR2_REPO="$TEST_TMP/rr2repo"; mkdir -p "$RR2_REPO"
(
  cd "$RR2_REPO"
  git init -q; git config user.email "test@example.com"; git config user.name "Test User"
  echo "zero" > base.txt; git add base.txt; git commit -q -m "r0"; RR2_ROOT0=$(git rev-parse HEAD)
  echo "one" > base.txt; git add base.txt; git commit -q -m "r1"
)
RR2_B=$(git -C "$RR2_REPO" rev-parse HEAD); RR2_ROOT0=$(git -C "$RR2_REPO" rev-parse HEAD~1)
(
  cd "$RR2_REPO"
  echo "bug" > a.txt; git add a.txt; git commit -q -m "r2a inside g1"
  echo "g1 only" > g1only.txt; git add g1only.txt; git commit -q -m "r2 g1 head"
)
RR2_H1=$(git -C "$RR2_REPO" rev-parse HEAD); RR2_MID=$(git -C "$RR2_REPO" rev-parse HEAD~1)
(
  cd "$RR2_REPO"
  echo "fixed" > a.txt; git commit -q -am "r3 the fix"
)
RR2_FIX=$(git -C "$RR2_REPO" rev-parse HEAD)
(
  cd "$RR2_REPO"
  echo "later" > later.txt; git add later.txt; git commit -q -m "r4 g2 head"
)
RR2_H2=$(git -C "$RR2_REPO" rev-parse HEAD)
# a commit that is NOT in the reviewed history
(
  cd "$RR2_REPO"
  git checkout -q -b side "$RR2_B"; echo "side" > side.txt; git add side.txt; git commit -q -m "side"
  git checkout -q -
)
RR2_SIDE=$(git -C "$RR2_REPO" rev-parse side)
# a commit that descends from the raised head H1 but is not in the reviewed history of H2
(cd "$RR2_REPO"; git checkout -q -b side2 "$RR2_H1"; echo "side2" > side2.txt; git add side2.txt; git commit -q -m "side2"; git checkout -q -)
RR2_SIDE2=$(git -C "$RR2_REPO" rev-parse side2)
git -C "$RR2_REPO" branch -q w2 "$RR2_H1" 2>/dev/null
RR2_G1RESP='{"status": "reviewed", "verdict": "FIX-THEN-SHIP", "findings": "Minor: Missing bounds check in a.txt\nDetails here."}'
RR2_CLEAN='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
rr2_collect() { # <script> <ledger> <phase> <gen> [extra flags]; branch w2 is moved to the head of that generation
  local s="$1" l="$2" ph="$3" g="$4"; shift 4
  if [ "$g" = 1 ]; then git -C "$RR2_REPO" branch -q -f w2 "$RR2_H1"; export STUB_SEAT_RESPONSE="$RR2_G1RESP"; else git -C "$RR2_REPO" branch -q -f w2 "$RR2_H2"; export STUB_SEAT_RESPONSE="$RR2_CLEAN"; fi
  node "$s" collect --implementer-engine claude-sonnet-5 --repo-root "$RR2_REPO" --ledger "$l" --phase "$ph" --generation "$g" --branch w2 --phase-base "$RR2_B" --seats "gpt-m1/low@codex" "$@" 2>&1
}
rr2_finalize() { # <script> <ledger> <phase> <gen>
  local s="$1" l="$2" ph="$3" g="$4" disp="$TEST_TMP/rr2_disp_${3}_${4}.json"
  if [ "$g" = 1 ]; then
    local fid; fid=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).findings[0].id)' "$l/review-$ph/g1/findings.json")
    echo "{ \"schema_version\": 1, \"phase\": \"$ph\", \"generation\": 1, \"findings\": [ { \"id\": \"$fid\", \"disposition\": \"verified\", \"rationale\": \"reproduced\" } ] }" > "$disp"
  else
    echo "{ \"schema_version\": 1, \"phase\": \"$ph\", \"generation\": $g, \"findings\": [] }" > "$disp"
  fi
  # these fixtures leave the generation-1 Minor open on purpose (the checker/addendum paths need that state), so the
  # generation >= 2 finalize passes the explicit opt-out that the refuse-by-default rule requires
  local optout=(); [ "$g" -ge 2 ] && optout=(--allow-unresolved --reason "fixture: earlier Minor left open on purpose")
  node "$s" finalize --repo-root "$RR2_REPO" --ledger "$l" --phase "$ph" --generation "$g" --branch w2 --dispositions "$disp" "${optout[@]}" 2>&1
}
# rr2_build <phase> [g2 collect flags]: g1 raises a verified Minor, g2 is clean and resolves nothing -> SHIP-AS-IS with 1 open finding
rr2_build() {
  local ph="$1"; shift
  RR2_L="$TEST_TMP/rr2_ledger_$ph"; mkdir -p "$RR2_L"
  rr2_collect "$SCRIPT" "$RR2_L" "$ph" 1 >/dev/null; rr2_finalize "$SCRIPT" "$RR2_L" "$ph" 1 >/dev/null
  RR2_FID=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).findings[0].id)' "$RR2_L/review-$ph/g1/findings.json")
  RR2_COLLECT_OUT=$(rr2_collect "$SCRIPT" "$RR2_L" "$ph" 2 "$@"); rr2_finalize "$SCRIPT" "$RR2_L" "$ph" 2 >/dev/null 2>&1
}
rr2_check() { # <script> <ledger> <phase>
  git -C "$RR2_REPO" branch -q -f w2 "$RR2_H2"
  node "$1" --ledger "$2" --phase "$3" --branch w2 --phase-base "$RR2_B" --repo-root "$RR2_REPO" 2>&1
}
rr2_add_file() { # <file> <id> <fix> <head>
  echo "[ { \"id\": \"$2\", \"rationale\": \"fixed and re-reviewed\", \"fix_sha\": \"$3\", \"reviewed_head\": \"$4\" } ]" > "$1"
}
rr2_refin() { # <script> <ledger> <phase> <file>
  node "$1" refinalize --repo-root "$RR2_REPO" --ledger "$2" --phase "$3" --generation 2 --add-resolutions "$4" 2>&1
}

# R5: the gap is invisible to the checker today (characterisation, stays green)
rr2_build rr2a; RR2A_L="$RR2_L"
RR2A_OUT=$(rr2_check "$CHECKER" "$RR2_L" rr2a); RR2A_RC=$?
assert_exit_code "$RR2A_RC" "0" "R5 (stage 2): checker passes a receipt that carries an open Minor (finalize-time warning only)"
assert_contains "$(cat "$RR2_L/receipt-rr2a.json")" "$RR2_FID" "R5: the Minor is still in receipt.open_findings"

# PM condition: the default path emits neither new field
assert_not_contains "$(cat "$RR2_L/receipt-rr2a.json")" "resolutions_addendum" "default path: no resolutions_addendum in the receipt"
assert_not_contains "$(cat "$RR2_L/review-rr2a/chain.json")" "range_mode" "default path: no range_mode in chain.json"
assert_not_contains "$(cat "$RR2_L/review-rr2a/g2/range.json")" "range_mode" "default path: no range_mode in g2/range.json"
assert_not_contains "$(cat "$RR2_L/review-rr2a/g1/range.json")" "range_mode" "default path: no range_mode in g1/range.json"
assert_file_absent "$RR2_L/review-rr2a/resolutions-addendum.json" "default path: no addendum file"
# red check: a writer that always stamps range_mode / the addendum is caught by the same assertions
RR2_MD=$(pk_mutant rr2dflt hetero-review-loop.js "const withRange = fullRange ? { ...entryIn, range_mode: 'full' } : entryIn;" "const withRange = { ...entryIn, range_mode: 'full' };") || fail "mutation setup failed (rr2 default)"
sed_mutate "$RR2_MD/scripts/hetero-review-loop.js" "s/    \.\.\.(fullRange ? { range_mode: 'full' } : {}),/    range_mode: 'full',/"
RR2_L0="$TEST_TMP/rr2_ledger_dflt"; mkdir -p "$RR2_L0"
rr2_collect "$RR2_MD/scripts/hetero-review-loop.js" "$RR2_L0" rr2dflt 1 >/dev/null
assert_contains "$(cat "$RR2_L0/review-rr2dflt/chain.json")" "range_mode" "default path (mutation): an always-stamping writer is caught by the absence assertion"
assert_contains "$(cat "$RR2_L0/review-rr2dflt/g1/range.json")" "range_mode" "default path (mutation): ... in range.json too"

# R3: addendum accepted by refinalize and by the checker
RR2_L="$RR2A_L"
RR2_DISP_SHA=$(sha256sum "$RR2_L/review-rr2a/g2/dispositions.json" | cut -d' ' -f1); RR2_DISP1_SHA=$(sha256sum "$RR2_L/review-rr2a/g1/dispositions.json" | cut -d' ' -f1)
rr2_add_file "$TEST_TMP/rr2_add_ok.json" "$RR2_FID" "$RR2_FIX" "$RR2_H2"
RR2_BEFORE=$(ledger_digest "$RR2_L")
RR3_OUT=$(rr2_refin "$SCRIPT" "$RR2_L" rr2a "$TEST_TMP/rr2_add_ok.json"); RR3_RC=$?
assert_exit_code "$RR3_RC" "0" "R3 (BL-0384 b): refinalize --add-resolutions with a verified fix exits 0"
assert_contains "$RR3_OUT" '"open_findings_count": 0' "R3: the finding is closed"
assert_file_exists "$RR2_L/review-rr2a/resolutions-addendum.json" "R3: addendum file written"
assert_contains "$(cat "$RR2_L/receipt-rr2a.json")" '"resolutions_addendum"' "R3: receipt pins the addendum"
assert_eq "$(sha256sum "$RR2_L/review-rr2a/g2/dispositions.json" | cut -d' ' -f1)" "$RR2_DISP_SHA" "R3: g2 dispositions untouched"
assert_eq "$(sha256sum "$RR2_L/review-rr2a/g1/dispositions.json" | cut -d' ' -f1)" "$RR2_DISP1_SHA" "R3: g1 dispositions untouched"
assert_contains "$(cat "$RR2_L/review-rr2a/chain.json")" '"closed_by_generation": 2' "R3: the g2 head closes the finding (closed_by_generation 2)"
RR3C_OUT=$(rr2_check "$CHECKER" "$RR2_L" rr2a); RR3C_RC=$?
assert_exit_code "$RR3C_RC" "0" "R3: the checker accepts the repaired receipt"
# plain refinalize on a receipt that carries an addendum keeps it applied
RR3R_OUT=$(node "$SCRIPT" refinalize --repo-root "$RR2_REPO" --ledger "$RR2_L" --phase rr2a --generation 2 2>&1); RR3R_RC=$?
assert_exit_code "$RR3R_RC" "0" "R3: a later plain refinalize exits 0"
assert_contains "$RR3R_OUT" '"open_findings_count": 0' "R3: ... and keeps the addendum applied"
# tampered addendum: refinalize and the checker both refuse
cp "$RR2_L/review-rr2a/resolutions-addendum.json" "$TEST_TMP/rr2_add_good.bak"
sed -i 's/fixed and re-reviewed/tampered/' "$RR2_L/review-rr2a/resolutions-addendum.json"
RR4T_OUT=$(node "$SCRIPT" refinalize --repo-root "$RR2_REPO" --ledger "$RR2_L" --phase rr2a --generation 2 2>&1); RR4T_RC=$?
assert_exit_code "$RR4T_RC" "1" "R4: refinalize refuses a tampered addendum"
assert_contains "$RR4T_OUT" "no longer matches" "R4: ... naming the sha pin"
RR4TC_OUT=$(rr2_check "$CHECKER" "$RR2_L" rr2a); RR4TC_RC=$?
assert_exit_code "$RR4TC_RC" "1" "R4: the checker refuses a tampered addendum"
cp "$TEST_TMP/rr2_add_good.bak" "$RR2_L/review-rr2a/resolutions-addendum.json"
# edited dispositions still refused
echo ' ' >> "$RR2_L/review-rr2a/g1/dispositions.json"
RR4D_OUT=$(rr2_refin "$SCRIPT" "$RR2_L" rr2a "$TEST_TMP/rr2_add_ok.json"); RR4D_RC=$?
assert_exit_code "$RR4D_RC" "1" "R4: refinalize --add-resolutions still refuses edited dispositions"
assert_contains "$RR4D_OUT" "no longer matches" "R4: ... by the existing sha rule"

# R4 forged inputs to refinalize: each exits 1 and leaves the ledger byte-identical
rr2_forged() { # <label> <id> <fix> <head> [expected text]
  rr2_build "rr2f_$1"
  rr2_add_file "$TEST_TMP/rr2_add_f_$1.json" "$2" "$3" "$4"
  local before out rc
  before=$(ledger_digest "$RR2_L")
  out=$(rr2_refin "$SCRIPT" "$RR2_L" "rr2f_$1" "$TEST_TMP/rr2_add_f_$1.json"); rc=$?
  assert_exit_code "$rc" "1" "R4 forged ($1): refinalize exits 1"
  assert_contains "$out" "${5:-nothing was written}" "R4 forged ($1): refusal names the rule"
  assert_eq "$(ledger_digest "$RR2_L")" "$before" "R4 forged ($1): nothing written"
}
rr2_build rr2src; RR2_FID_SRC="$RR2_FID"
rr2_forged head "$RR2_FID_SRC" "$RR2_FIX" "$RR2_FIX" "is not the head of a finalized generation"
rr2_forged anc "$RR2_FID_SRC" "$RR2_SIDE" "$RR2_H2" "is not an ancestor of reviewed_head"
rr2_forged anc2 "$RR2_FID_SRC" "$RR2_SIDE2" "$RR2_H2" "is not an ancestor of reviewed_head"
rr2_forged pre "$RR2_FID_SRC" "$RR2_ROOT0" "$RR2_H2" "is not a strict descendant of the head"
rr2_forged eqbase "$RR2_FID_SRC" "$RR2_B" "$RR2_H2" "is not a strict descendant of the head"
rr2_forged open "no_such_finding_id" "$RR2_FIX" "$RR2_H2" "names no open verified finding"
# reviewed_head = the head of the generation that raised the finding: it cannot have reviewed a later fix
rr2_forged early "$RR2_FID_SRC" "$RR2_FIX" "$RR2_H1" "is not an ancestor of reviewed_head"
# the lower bound is the raising generation's HEAD: the flagged code itself, or a commit inside its range, is no fix
rr2_forged rhead "$RR2_FID_SRC" "$RR2_H1" "$RR2_H2" "is not a strict descendant of the head"
rr2_forged rmid "$RR2_FID_SRC" "$RR2_MID" "$RR2_H2" "is not a strict descendant of the head"

# negative controls: with ONE refinalize check removed the matching forged case slips through
rr2_mut_case() { # <name> <old> <new> <label> <fix> <head> <id-or-@src>
  local m; m=$(pk_mutant "rr2m_$1" hetero-review-loop.js "$2" "$3") || fail "mutation setup failed (rr2 $1)"
  rr2_build "rr2m_$1"
  local id="$RR2_FID"; [ "$7" != "@src" ] && id="$7"
  rr2_add_file "$TEST_TMP/rr2_add_m_$1.json" "$id" "$5" "$6"
  local out rc; out=$(rr2_refin "$m/scripts/hetero-review-loop.js" "$RR2_L" "rr2m_$1" "$TEST_TMP/rr2_add_m_$1.json"); rc=$?
  assert_exit_code "$rc" "0" "R4 (mutation): without the $4 check the forged addendum is accepted"
}
# reviewed_head chain-head: enforced twice (explicit check + derive's unmatched), so removing one alone still refuses
RR2_MH=$(pk_mutant rr2m_head hetero-review-loop.js "    if (!headEntry) return" "    if (false) return") || fail "mutation setup failed (rr2 head)"
rr2_build rr2m_head; rr2_add_file "$TEST_TMP/rr2_add_m_head.json" "$RR2_FID" "$RR2_FIX" "$RR2_FIX"
RRH1_OUT=$(rr2_refin "$RR2_MH/scripts/hetero-review-loop.js" "$RR2_L" rr2m_head "$TEST_TMP/rr2_add_m_head.json"); RRH1_RC=$?
assert_exit_code "$RRH1_RC" "1" "R4 (defence in depth): with only the explicit head check removed derive still refuses"
sed_mutate "$RR2_MH/scripts/lib/review-chain-derive.js" "s/unmatchedResolutions.push({ id: a.id, generation: 0 });//"
RRH2_OUT=$(rr2_refin "$RR2_MH/scripts/hetero-review-loop.js" "$RR2_L" rr2m_head "$TEST_TMP/rr2_add_m_head.json"); RRH2_RC=$?
assert_exit_code "$RRH2_RC" "0" "R4 (mutation): with both head checks removed a reviewed_head that is no chain head is accepted"
rr2_mut_case anc "    if (git(['merge-base', '--is-ancestor', '--end-of-options', fixSha, it.reviewed_head]).status !== 0) {" "    if (false) {" "fix ancestor" "$RR2_SIDE2" "$RR2_H2" "@src"
rr2_mut_case base "    if (fixSha === findingEntry.head || git(" "    if (false && git(" "descendant-of-head" "$RR2_ROOT0" "$RR2_H2" "@src"
rr2_mut_case rhead "    if (fixSha === findingEntry.head || git(" "    if (false && git(" "strict-descendant-of-head (fix == raised head)" "$RR2_H1" "$RR2_H2" "@src"
rr2_mut_case rmid "    if (fixSha === findingEntry.head || git(" "    if (false && git(" "strict-descendant-of-head (fix inside the raised range)" "$RR2_MID" "$RR2_H2" "@src"
# id-open: enforced twice as well (explicit check + derive's unmatched), same two-step control
RR2_MO=$(pk_mutant rr2m_open hetero-review-loop.js "    if (!baseDerived.open_findings.some((f) => f && f.id === it.id)) {" "    if (false) {") || fail "mutation setup failed (rr2 open)"
rr2_build rr2m_open; rr2_add_file "$TEST_TMP/rr2_add_m_open.json" "no_such_finding_id" "$RR2_FIX" "$RR2_H2"
RRO1_OUT=$(rr2_refin "$RR2_MO/scripts/hetero-review-loop.js" "$RR2_L" rr2m_open "$TEST_TMP/rr2_add_m_open.json"); RRO1_RC=$?
assert_exit_code "$RRO1_RC" "1" "R4 (defence in depth): with only the explicit id-open check removed derive still refuses"
sed_mutate "$RR2_MO/scripts/lib/review-chain-derive.js" "s/if (!finding || currentFindingIds.has(id)) {/if (!finding) { continue; } if (false) {/"
RRO2_OUT=$(rr2_refin "$RR2_MO/scripts/hetero-review-loop.js" "$RR2_L" rr2m_open "$TEST_TMP/rr2_add_m_open.json"); RRO2_RC=$?
assert_eq "$RRO2_RC" "1" "R4 (defence in depth): with derive also relaxed the unknown id still stops at the finding-generation lookup"
# sha pin on an existing addendum (fresh ledger: the one above has edited dispositions)
RR2_MS=$(pk_mutant rr2m_sha hetero-review-loop.js "    if (sha(bytes) !== ra.sha256) {" "    if (false) {") || fail "mutation setup failed (rr2 sha)"
rr2_build rr2m_sha; rr2_add_file "$TEST_TMP/rr2_add_m_sha.json" "$RR2_FID" "$RR2_FIX" "$RR2_H2"
rr2_refin "$SCRIPT" "$RR2_L" rr2m_sha "$TEST_TMP/rr2_add_m_sha.json" >/dev/null
sed -i 's/fixed and re-reviewed/tampered/' "$RR2_L/review-rr2m_sha/resolutions-addendum.json"
RR4TM_OUT=$(node "$RR2_MS/scripts/hetero-review-loop.js" refinalize --repo-root "$RR2_REPO" --ledger "$RR2_L" --phase rr2m_sha --generation 2 2>&1); RR4TM_RC=$?
assert_exit_code "$RR4TM_RC" "0" "R4 (mutation): without the sha pin check a tampered addendum is accepted by refinalize"

# plain refinalize refuses an existing pinned addendum that is empty (the checker rejects empty addenda), nothing written
rr2_build rr2empty
rr2_add_file "$TEST_TMP/rr2_add_empty.json" "$RR2_FID" "$RR2_FIX" "$RR2_H2"
rr2_refin "$SCRIPT" "$RR2_L" rr2empty "$TEST_TMP/rr2_add_empty.json" >/dev/null
echo "[]" > "$RR2_L/review-rr2empty/resolutions-addendum.json"
node -e 'const fs=require("fs"),c=require("crypto"),d=process.argv[1];const p=d+"/receipt-rr2empty.json";const r=JSON.parse(fs.readFileSync(p,"utf8"));r.resolutions_addendum.sha256=c.createHash("sha256").update(fs.readFileSync(d+"/review-rr2empty/resolutions-addendum.json")).digest("hex");fs.writeFileSync(p,JSON.stringify(r,null,2)+"\n")' "$RR2_L"
RRE_BEFORE=$(ledger_digest "$RR2_L")
RRE_OUT=$(node "$SCRIPT" refinalize --repo-root "$RR2_REPO" --ledger "$RR2_L" --phase rr2empty --generation 2 2>&1); RRE_RC=$?
assert_exit_code "$RRE_RC" "1" "plain refinalize refuses an empty existing addendum"
assert_contains "$RRE_OUT" "non-empty JSON array" "empty addendum: refusal names the rule"
assert_eq "$(ledger_digest "$RR2_L")" "$RRE_BEFORE" "empty addendum: ledger unchanged"
RR2_ME=$(pk_mutant rr2m_empty hetero-review-loop.js "if (!Array.isArray(addendumItems) || addendumItems.length === 0) {" "if (!Array.isArray(addendumItems)) {") || fail "mutation setup failed (rr2 empty)"
RREM_OUT=$(node "$RR2_ME/scripts/hetero-review-loop.js" refinalize --repo-root "$RR2_REPO" --ledger "$RR2_L" --phase rr2empty --generation 2 2>&1); RREM_RC=$?
assert_exit_code "$RREM_RC" "0" "empty addendum (mutation): without the check a plain refinalize accepts [] and rewrites the ledger"

# --full-range is inherited by the generation after an aborted full-range attempt
RR2_LA="$TEST_TMP/rr2_ledger_abort"; mkdir -p "$RR2_LA"
rr2_collect "$SCRIPT" "$RR2_LA" rr2ab 1 >/dev/null; rr2_finalize "$SCRIPT" "$RR2_LA" rr2ab 1 >/dev/null
git -C "$RR2_REPO" branch -q -f w2 "$RR2_H2"
STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "FIX-THEN-SHIP", "findings": "zzz nothing parseable here"}' node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$RR2_REPO" --ledger "$RR2_LA" --phase rr2ab --generation 2 --branch w2 --phase-base "$RR2_B" --seats "gpt-m1/low@codex" --full-range >/dev/null 2>&1
assert_contains "$(cat "$RR2_LA/review-rr2ab/chain.json")" '"status": "aborted"' "full-range inherit: generation 2 aborted"
assert_contains "$(cat "$RR2_LA/review-rr2ab/chain.json")" '"range_mode": "full"' "full-range inherit: the aborted entry records range_mode full"
rr2_collect "$SCRIPT" "$RR2_LA" rr2ab 3 >/dev/null; rr2_finalize "$SCRIPT" "$RR2_LA" rr2ab 3 >/dev/null
assert_contains "$(cat "$RR2_LA/review-rr2ab/g3/range.json")" '"range_mode": "full"' "full-range inherit: generation 3, collected without the flag, is full range"
assert_contains "$(cat "$RR2_LA/review-rr2ab/g3/range.json")" "\"base\": \"$RR2_B\"" "full-range inherit: ... from the phase base"
RRAB_OUT=$(rr2_check "$CHECKER" "$RR2_LA" rr2ab); RRAB_RC=$?
assert_exit_code "$RRAB_RC" "0" "full-range inherit: the checker accepts aborted-full then inherited-full"

# R8: --full-range at generation 2 reviews phase base..head and records range_mode
rr2_build rr2full --full-range
RR8_RANGE=$(cat "$RR2_L/review-rr2full/g2/range.json")
assert_contains "$RR8_RANGE" "\"base\": \"$RR2_B\"" "R8: --full-range collects from the generation 1 base"
assert_contains "$RR8_RANGE" '"range_mode": "full"' "R8: range.json records range_mode full"
assert_contains "$(cat "$RR2_L/review-rr2full/chain.json")" '"range_mode": "full"' "R8: the chain entry records range_mode full"
assert_contains "$(cat "$RR2_L/review-rr2full/g2/diff.txt")" "g1only.txt" "R8: the full-range diff holds a file touched only in generation 1"
assert_not_contains "$(cat "$RR2A_L/review-rr2a/g2/diff.txt")" "g1only.txt" "R8: the default delta diff does not (the gap --full-range closes)"
RR8C_OUT=$(rr2_check "$CHECKER" "$RR2_L" rr2full); RR8C_RC=$?
assert_exit_code "$RR8C_RC" "0" "R8: the checker accepts a full-range generation"
# only the generation that asked for it is stamped
assert_eq "$(grep -c range_mode "$RR2_L/review-rr2full/chain.json")" "1" "R8: generation 1 carries no range_mode"
# --full-range at generation 1 is a usage error
RR8G1_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$RR2_REPO" --ledger "$TEST_TMP/rr2_ledger_g1x" --phase g1x --generation 1 --branch w2 --phase-base "$RR2_B" --seats "gpt-m1/low@codex" --full-range 2>&1); RR8G1_RC=$?
assert_exit_code "$RR8G1_RC" "2" "R8: --full-range at generation 1 exits 2"
# checker negative control: without the range_mode branch the same ledger is "Chain broken"
RR2_MR=$(pk_mutant rr2m_rm check-phase-review-receipt.js "(entry.range_mode === 'full' && i > 0) ? expectedBaseSha : expectedEntryBase" "expectedEntryBase") || fail "mutation setup failed (rr2 range_mode)"
RR8M_OUT=$(rr2_check "$RR2_MR/scripts/check-phase-review-receipt.js" "$RR2_L" rr2full); RR8M_RC=$?
assert_exit_code "$RR8M_RC" "1" "R8 (mutation): without the range_mode branch the checker refuses the full-range generation"
assert_contains "$RR8M_OUT" "Chain broken" "R8 (mutation): ... as a broken chain"

# R7: --phase-base differing from the generation 1 base at generation > 1 is no longer silent
rr2_build rr2r7 --phase-base "$RR2_ROOT0"
assert_contains "$RR2_COLLECT_OUT" "WARNING: --phase-base ignored at generation > 1; use --full-range" "R7: a different --phase-base at generation 2 warns"
assert_contains "$(cat "$RR2_L/review-rr2r7/g2/range.json")" "\"base\": \"$RR2_H1\"" "R7: ... and the flag is still ignored (g2 base is the g1 head)"
rr2_build rr2r7b
assert_not_contains "$RR2_COLLECT_OUT" "--phase-base ignored" "R7: the same --phase-base as generation 1 does not warn"
RR2_MW=$(pk_mutant rr2m_w hetero-review-loop.js "      if (!same) console.error('WARNING: --phase-base ignored at generation > 1; use --full-range');" "") || fail "mutation setup failed (rr2 R7)"
RR2_LW="$TEST_TMP/rr2_ledger_w"; mkdir -p "$RR2_LW"
rr2_collect "$SCRIPT" "$RR2_LW" rr2w 1 >/dev/null; rr2_finalize "$SCRIPT" "$RR2_LW" rr2w 1 >/dev/null
RR7M_OUT=$(rr2_collect "$RR2_MW/scripts/hetero-review-loop.js" "$RR2_LW" rr2w 2 --phase-base "$RR2_ROOT0")
assert_not_contains "$RR7M_OUT" "--phase-base ignored" "R7 (mutation): without the warning the flag is ignored silently"


# ─── cross-family rule (famgate) ───
# A converged generation needs a reviewed seat whose family differs from the implementer's. Root cause of the
# 2026-11-07 incident: Claude-only seats on Claude-written diffs converged because nothing looked at families
# and a reused one-off script set AUTOPILOT_MIN_REVIEWED_SEATS=1 plus --allow-seat-gap.
FG_L="$TEST_TMP/fg_ledger"; mkdir -p "$FG_L"
FG_CHECKER="$REPO_ROOT/scripts/check-phase-review-receipt.js"
unset STUB_SEAT_RESPONSE STUB_SEAT_ID
export AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$SCRATCH_REPO/scripts/dispatch-review.sh"
FG_CLAUDE_SEAT="claude-opus-5-5/low@claude-native"
fg_collect() { # <phase> <implementer|-> <seats> [extra collect flags]
  local ph="$1" impl="$2" seats="$3"; shift 3
  local implargs=(); [ "$impl" != "-" ] && implargs=(--implementer-engine "$impl")
  FG_COLLECT_OUT=$(node "$SCRIPT" collect "${implargs[@]}" --repo-root "$SCRATCH_REPO" --ledger "$FG_L" --phase "$ph" --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "$seats" "$@" 2>&1); FG_COLLECT_RC=$?
}
fg_finalize_check() { # <phase> [extra finalize flags]
  local ph="$1"; shift
  printf '{"schema_version":1,"phase":"%s","generation":1,"findings":[]}\n' "$ph" > "$TEST_TMP/fg_disp_$ph.json"
  FG_FIN_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$FG_L" --phase "$ph" --generation 1 --branch work --dispositions "$TEST_TMP/fg_disp_$ph.json" "$@" 2>&1); FG_FIN_RC=$?
  FG_CHK_OUT=$(node "$FG_CHECKER" --repo-root "$SCRATCH_REPO" --ledger "$FG_L" --phase "$ph" --branch work --phase-base "$PHASE_BASE" 2>&1); FG_CHK_RC=$?
}
fg_verdict() { node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).verdict)}catch(e){console.log("none")}' "$FG_L/receipt-$1.json"; }
fg_check() { node "$FG_CHECKER" --repo-root "$SCRATCH_REPO" --ledger "$FG_L" --phase "$1" --branch work --phase-base "$PHASE_BASE" "${@:2}" 2>&1; }
fg_mutate() { # <phase> <js body over c (chain array) and r (receipt)>: edit chain.json and the receipt's copy together
  node -e 'const fs=require("fs");const d=process.argv[1],ph=process.argv[2];const cp=d+"/review-"+ph+"/chain.json",rp=d+"/receipt-"+ph+".json";const c=JSON.parse(fs.readFileSync(cp,"utf8"));const r=JSON.parse(fs.readFileSync(rp,"utf8"));eval(process.argv[3]);r.chain=c;fs.writeFileSync(cp,JSON.stringify(c,null,2)+"\n");fs.writeFileSync(rp,JSON.stringify(r,null,2)+"\n")' "$FG_L" "$1" "$2"
}

# F1: Claude implementer + only Claude seats -> not SHIP-AS-IS, capability warning, checker red
fg_collect fg1 claude-sonnet-5 "$FG_CLAUDE_SEAT"
assert_exit_code "$FG_COLLECT_RC" "0" "famgate F1: collect with a Claude implementer and a Claude seat runs"
fg_finalize_check fg1
assert_exit_code "$FG_FIN_RC" "0" "famgate F1: finalize completes"
assert_eq "$(fg_verdict fg1)" "FIX-THEN-SHIP" "famgate F1: Claude implementer + only Claude seats is not SHIP-AS-IS"
assert_contains "$(cat "$FG_L/review-fg1/chain.json")" '"code": "no_cross_family_seat"' "famgate F1: the generation record carries capability_warnings no_cross_family_seat"
assert_contains "$(cat "$FG_L/review-fg1/chain.json")" '"implementer_families": [' "famgate F1: ... naming the implementer family"
assert_contains "$FG_FIN_OUT" "FIX-THEN-SHIP" "famgate F1: finalize says so"
assert_file_absent "$FG_L/review-fg1/g1/hands-brief.md" "famgate F1: no hands-brief (nothing to fix)"
assert_exit_code "$FG_CHK_RC" "1" "famgate F1: the checker is red"

# F2: the env floor and --allow-seat-gap keep their meaning and do not skip the family check
AUTOPILOT_MIN_REVIEWED_SEATS=1 fg_collect fg2 claude-sonnet-5 "$FG_CLAUDE_SEAT" --allow-seat-gap
AUTOPILOT_MIN_REVIEWED_SEATS=1 fg_finalize_check fg2
assert_eq "$(fg_verdict fg2)" "FIX-THEN-SHIP" "famgate F2: AUTOPILOT_MIN_REVIEWED_SEATS=1 + --allow-seat-gap still not SHIP-AS-IS"
assert_exit_code "$FG_CHK_RC" "1" "famgate F2: ... and the checker is still red"
# the checker alone, on a receipt forged to SHIP-AS-IS with the same Claude-only chain
fg_mutate fg2 'r.verdict="SHIP-AS-IS"'
FG_FORGE_OUT=$(AUTOPILOT_MIN_REVIEWED_SEATS=1 fg_check fg2 --min-reviewed-seats 1); FG_FORGE_RC=$?
assert_exit_code "$FG_FORGE_RC" "1" "famgate F2: a receipt forged to SHIP-AS-IS is still red with the env floor and --min-reviewed-seats 1"
assert_contains "$FG_FORGE_OUT" "Cross-family rule" "famgate F2: ... for the cross-family reason"

# F3: the exception needs a valid source; without one finalize refuses and the receipt is red
fg_collect fg3a claude-sonnet-5 "$FG_CLAUDE_SEAT"
fg_finalize_check fg3a --same-family-exception "just because"
assert_exit_code "$FG_FIN_RC" "1" "famgate F3: exception without a source is refused"
assert_contains "$FG_FIN_OUT" "same-family-exception" "famgate F3: ... naming the flag"
assert_file_absent "$FG_L/receipt-fg3a.json" "famgate F3: ... and nothing was written"
assert_exit_code "$FG_CHK_RC" "1" "famgate F3: ... and the checker is red"
fg_finalize_check fg3a --same-family-exception "d-123: bad id"
assert_exit_code "$FG_FIN_RC" "1" "famgate F3: malformed decision card id is refused"
fg_finalize_check fg3a --same-family-exception "d-6b183bd3:"
assert_exit_code "$FG_FIN_RC" "1" "famgate F3: a source with no reason is refused"
fg_finalize_check fg3a --same-family-exception "01M6YP06MWABCDEFGHJKMNPQ: wrong length ULID"
assert_exit_code "$FG_FIN_RC" "1" "famgate F3: a 24-char ULID is refused"
fg_finalize_check fg3a --same-family-exception "01M6YP06MWIIIIIIIIIIIIIIII: letter I is not Crockford"
assert_exit_code "$FG_FIN_RC" "1" "famgate F3: a 26-char string outside Crockford base32 is refused"
fg_finalize_check fg3a --same-family-exception
assert_exit_code "$FG_FIN_RC" "1" "famgate F3: the bare flag is refused"
assert_file_absent "$FG_L/receipt-fg3a.json" "famgate F3: no refused attempt wrote a receipt"

# F4: a valid source passes and is recorded; the checker accepts only that recorded form
fg_finalize_check fg3a --same-family-exception "d-6b183bd3: PM-approved Claude-only review of two tiny fixes"
assert_exit_code "$FG_FIN_RC" "0" "famgate F4: decision card source finalizes"
assert_eq "$(fg_verdict fg3a)" "SHIP-AS-IS" "famgate F4: verdict is SHIP-AS-IS under the exception"
assert_contains "$(cat "$FG_L/review-fg3a/chain.json")" '"same_family_exception": {' "famgate F4: the exception is recorded in the chain"
assert_contains "$(cat "$FG_L/review-fg3a/chain.json")" '"source": "d-6b183bd3"' "famgate F4: ... with its source"
assert_contains "$(cat "$FG_L/review-fg3a/chain.json")" '"code": "no_cross_family_seat"' "famgate F4: ... and the warning stays on record"
assert_exit_code "$FG_CHK_RC" "0" "famgate F4: the checker accepts the recorded exception"
fg_mutate fg3a 'c[c.length-1].same_family_exception.source="whatever"'
fg_check fg3a >/dev/null; FG_BADX_RC=$?
assert_exit_code "$FG_BADX_RC" "1" "famgate F4: a recorded exception with a malformed source is red"
fg_mutate fg3a 'c[c.length-1].same_family_exception={source:"d-6b183bd3",reason:"  "}'
fg_check fg3a >/dev/null; FG_BADR_RC=$?
assert_exit_code "$FG_BADR_RC" "1" "famgate F4: a recorded exception with an empty reason is red"
fg_collect fg4b claude-sonnet-5 "$FG_CLAUDE_SEAT"
fg_finalize_check fg4b --same-family-exception "01M6YP06MWABCDEFGHJKMNPQRS: operator waiver relayed by fleet"
assert_exit_code "$FG_FIN_RC" "0" "famgate F4: a fleet message id (ULID) source finalizes"
assert_exit_code "$FG_CHK_RC" "0" "famgate F4: ... and the checker accepts it"

# F5: one non-Claude reviewed seat is enough, no exception needed
fg_collect fg5 claude-sonnet-5 "$FG_CLAUDE_SEAT,gpt-5/low@codex"
fg_finalize_check fg5
assert_eq "$(fg_verdict fg5)" "SHIP-AS-IS" "famgate F5: one non-Claude reviewed seat -> SHIP-AS-IS"
assert_not_contains "$(cat "$FG_L/review-fg5/chain.json")" "capability_warnings" "famgate F5: no capability warning"
assert_exit_code "$FG_CHK_RC" "0" "famgate F5: the checker is green"
fg_mutate fg5 'c[c.length-1].seats[1].engine="claude-opus-5-5"'
fg_check fg5 >/dev/null; FG_F5M_RC=$?
assert_exit_code "$FG_F5M_RC" "1" "famgate F5 (negative control): turning the only cross-family seat into a Claude seat turns the checker red"

# F6: the implementer family is required and must be known; a chain without one cannot be evaluated
fg_collect fg6a - "$FG_CLAUDE_SEAT,gpt-5/low@codex"
assert_exit_code "$FG_COLLECT_RC" "2" "famgate F6: collect without --implementer-engine is an error"
assert_contains "$FG_COLLECT_OUT" "--implementer-engine" "famgate F6: ... naming the flag"
assert_file_absent "$FG_L/review-fg6a/g1" "famgate F6: ... before any generation directory exists"
fg_collect fg6b mystery-model "$FG_CLAUDE_SEAT,gpt-5/low@codex"
assert_exit_code "$FG_COLLECT_RC" "2" "famgate F6: an implementer engine of unknown family is an error"
fg_collect fg6c claude-sonnet-5 "gpt-5/low@codex"
fg_finalize_check fg6c
fg_mutate fg6c 'for (const e of c) delete e.implementer_engine'
fg_check fg6c >/dev/null; FG_F6_RC=$?
assert_exit_code "$FG_F6_RC" "1" "famgate F6: a chain that records no implementer is red, not silently allowed"

# ─── PM Console Fleet-Task gate on collect (Commit 1) ───
HRL_TASK_ID="01M7R609WK44HJP629E6C93Q9N"
HRL_PM_REPO="$TEST_TMP/hrl-pm-repo"
mkdir -p "$HRL_PM_REPO"
git -C "$HRL_PM_REPO" init -q
git -C "$HRL_PM_REPO" config user.email "t@t"; git -C "$HRL_PM_REPO" config user.name "t"
printf 'base\n' > "$HRL_PM_REPO/f.txt"
git -C "$HRL_PM_REPO" add f.txt
git -C "$HRL_PM_REPO" commit -q -m "base"
HRL_BASE="$(git -C "$HRL_PM_REPO" rev-parse HEAD)"
git -C "$HRL_PM_REPO" checkout -q -b work
mkdir -p "$HRL_PM_REPO/.claude" "$HRL_PM_REPO/scripts"
printf '{"schema":"autopilot.console/1","mode":"program"}\n' > "$HRL_PM_REPO/.claude/console.json"
cp "$SCRATCH_REPO/scripts/dispatch-review.sh" "$HRL_PM_REPO/scripts/dispatch-review.sh"
chmod +x "$HRL_PM_REPO/scripts/dispatch-review.sh"
printf 'work\n' >> "$HRL_PM_REPO/f.txt"
git -C "$HRL_PM_REPO" add f.txt
git -C "$HRL_PM_REPO" commit -q -m "work"

HRL_FLEET_OPEN="$TEST_TMP/hrl-fleet-open"
HRL_FLEET_DONE="$TEST_TMP/hrl-fleet-done"
HRL_FLEET_NF="$TEST_TMP/hrl-fleet-nf"
printf '#!/usr/bin/env bash\nprintf '\''{"id":"%s","status":"open"}\\n'\'' "$3"\n' "$HRL_TASK_ID" > "$HRL_FLEET_OPEN"
printf '#!/usr/bin/env bash\nprintf '\''{"id":"%s","status":"done"}\\n'\'' "$3"\n' "$HRL_TASK_ID" > "$HRL_FLEET_DONE"
printf '#!/usr/bin/env bash\nprintf '\''{"error":"not_found"}\\n'\'' ; exit 1\n' > "$HRL_FLEET_NF"
chmod +x "$HRL_FLEET_OPEN" "$HRL_FLEET_DONE" "$HRL_FLEET_NF"

HRL_L="$TEST_TMP/hrl_pm_ledger"; mkdir -p "$HRL_L"
HRL_SPEC_WITH_ID="$TEST_TMP/hrl_spec_id.md"
printf 'Spec\nFleet-Task: %s\n' "$HRL_TASK_ID" > "$HRL_SPEC_WITH_ID"

HRL_OUT=$(AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$HRL_PM_REPO/scripts/dispatch-review.sh" env -u AUTOPILOT_FLEET_TASK FLEET_BIN="$HRL_FLEET_OPEN" node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$HRL_PM_REPO" --ledger "$HRL_L" --phase p_miss --generation 1 --branch work --phase-base "$HRL_BASE" --seats "gpt-5/low@codex" 2>&1); HRL_RC=$?
assert_exit_code "$HRL_RC" "2" "hrl collect PM missing id exits 2"
assert_file_absent "$HRL_L/review-p_miss/g1" "hrl collect PM missing id creates no generation dir"

HRL_OUT=$(AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$HRL_PM_REPO/scripts/dispatch-review.sh" FLEET_BIN="$HRL_FLEET_DONE" node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$HRL_PM_REPO" --ledger "$HRL_L" --phase p_done --generation 1 --branch work --phase-base "$HRL_BASE" --seats "gpt-5/low@codex" --fleet-task "$HRL_TASK_ID" 2>&1); HRL_RC=$?
assert_exit_code "$HRL_RC" "2" "hrl collect PM done id exits 2"
assert_file_absent "$HRL_L/review-p_done/g1" "hrl collect PM done creates no generation dir"

HRL_OUT=$(AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$HRL_PM_REPO/scripts/dispatch-review.sh" FLEET_BIN="$HRL_FLEET_NF" AUTOPILOT_FLEET_TASK="$HRL_TASK_ID" node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$HRL_PM_REPO" --ledger "$HRL_L" --phase p_nf --generation 1 --branch work --phase-base "$HRL_BASE" --seats "gpt-5/low@codex" 2>&1); HRL_RC=$?
assert_exit_code "$HRL_RC" "2" "hrl collect PM not_found id exits 2"
assert_file_absent "$HRL_L/review-p_nf/g1" "hrl collect PM not_found creates no generation dir"

HRL_OUT=$(AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$HRL_PM_REPO/scripts/dispatch-review.sh" FLEET_BIN="$HRL_FLEET_OPEN" node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$HRL_PM_REPO" --ledger "$HRL_L" --phase p_open --generation 1 --branch work --phase-base "$HRL_BASE" --seats "gpt-5/low@codex" --spec-file "$HRL_SPEC_WITH_ID" 2>&1); HRL_RC=$?
assert_exit_code "$HRL_RC" "0" "hrl collect PM open id from spec-file allows (exits 0)"

HRL_OUT=$(AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$HRL_PM_REPO/scripts/dispatch-review.sh" FLEET_BIN="/nonexistent/missing-fleet-hrl" node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$HRL_PM_REPO" --ledger "$HRL_L" --phase p_unavail --generation 1 --branch work --phase-base "$HRL_BASE" --seats "gpt-5/low@codex" --fleet-task "$HRL_TASK_ID" 2>&1); HRL_RC=$?
assert_exit_code "$HRL_RC" "0" "hrl collect PM missing FLEET_BIN fails open (exits 0)"

HRL_OUT=$(AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$HRL_PM_REPO/scripts/dispatch-review.sh" FLEET_BIN="$HRL_FLEET_DONE" AUTOPILOT_PARENT_RUN_ID="parent-r1" node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$HRL_PM_REPO" --ledger "$HRL_L" --phase p_inh --generation 1 --branch work --phase-base "$HRL_BASE" --seats "gpt-5/low@codex" 2>&1); HRL_RC=$?
assert_exit_code "$HRL_RC" "0" "hrl collect PM AUTOPILOT_PARENT_RUN_ID inherited (exits 0)"
finalize_test
