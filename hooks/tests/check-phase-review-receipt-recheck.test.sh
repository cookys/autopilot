# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: stub seat dispatches carry no Size/Role/Scope
# check-phase-review-receipt-recheck.test.sh — Mode A adopts a generation-cap repair recheck (recheck-g<N>.json)
# in place of SHIP-AS-IS, re-checking it field by field. Real git repo; the ledger is built by hetero-review-loop.js
# collect/finalize with a stub seat, the recheck artifact is hand-written so each field can be broken on its own.
. "$(dirname "$0")/lib.sh"

SCRIPT="${CHECKER_UNDER_TEST:-$REPO_ROOT/scripts/check-phase-review-receipt.js}"   # override only to show the cases red against an older checker
HETERO="$REPO_ROOT/scripts/hetero-review-loop.js"
R="$TEST_TMP/repo"; L="$TEST_TMP/ledger"; mkdir -p "$R" "$L"
g() { git -C "$R" "$@"; }
g init -q; g config user.email t@example.com; g config user.name t
echo base > "$R/a.txt"; g add a.txt; g commit -q -m b0; B0=$(g rev-parse HEAD)
g checkout -q -b work
echo bug1 > "$R/a.txt"; g commit -qam g1; H1=$(g rev-parse HEAD)
echo bug2 > "$R/a.txt"; g commit -qam g2; H2=$(g rev-parse HEAD)          # last reviewed head
echo fixed > "$R/a.txt"; g commit -qam repair; FIX=$(g rev-parse HEAD)   # repaired head = tip
g checkout -q -b side "$B0"; echo s > "$R/s.txt"; g add s.txt; g commit -qm side; SIDE=$(g rev-parse HEAD); g checkout -q work
g update-ref refs/remotes/origin/develop "$B0"

STUB="$TEST_TMP/dispatch-stub.sh"
printf '#!/usr/bin/env bash\necho "$STUB_SEAT_RESPONSE"\n' > "$STUB"; chmod +x "$STUB"
export AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$STUB"
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "FIX-THEN-SHIP", "findings": "{\"findings\":[{\"class\":\"logic-drift\",\"class_sites\":[\"a.txt:1\"],\"severity\":\"Major\",\"failure_scenario\":\"wrong value written to a.txt -> reader sees the stale value\",\"text\":\"wrong value written to a.txt\"}]}"}'
for gen in 1 2; do
  hd=$H1; [ "$gen" = 2 ] && hd=$H2
  g branch -q -f w "$hd"
  # gen 2 collects over the g1 findings: the class gate demands a class_scan for the class g1
  # reported (same class the stub raises each round), so the fixture provides one up front.
  if [ "$gen" = 2 ]; then
    mkdir -p "$L/review-P"
    echo '{"class_scan":[{"class":"logic-drift","sites":[{"site":"a.txt:1","test":"a.test.js"}]}]}' > "$L/review-P/class-scan.json"
  fi
  node "$HETERO" collect --implementer-engine claude-sonnet-5 --repo-root "$R" --ledger "$L" --phase P --generation "$gen" --branch w --phase-base "$B0" --seats "gpt-m1/low@codex" >/dev/null 2>&1
  fid=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).findings[0].id)' "$L/review-P/g$gen/findings.json")
  echo "{ \"schema_version\": 1, \"phase\": \"P\", \"generation\": $gen, \"findings\": [ { \"id\": \"$fid\", \"disposition\": \"verified\", \"rationale\": \"reproduced\" } ] }" > "$TEST_TMP/disp$gen.json"
  node "$HETERO" finalize --repo-root "$R" --ledger "$L" --phase P --generation "$gen" --branch w --dispositions "$TEST_TMP/disp$gen.json" >/dev/null 2>&1
done
g branch -q -D w
OPEN=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).open_findings.map(f=>f.id).join(","))' "$L/receipt-P.json")
assert_contains "$(cat "$L/receipt-P.json")" '"verdict": "FIX-THEN-SHIP"' "fixture: generation 2 receipt is FIX-THEN-SHIP"
[ -n "$OPEN" ]; assert_exit_code "$?" "0" "fixture: open findings exist"

# rc <jq-free mutation js> : write recheck-g2.json from the good template, then apply the mutation to object r
rc() {
  node -e '
    const fs = require("fs"); const crypto = require("crypto"); const [out, head, fix, open, mut] = process.argv.slice(1);
    const r = { schema_version: 1, artifact_type: "code_review_recheck", phase: "P", generation: 2, reviewed_head: head, repaired_head: fix,
      verdict: "SHIP-AS-IS", policy_reason: "generation_cap_repair_recheck_passed", terminal: true, findings: [],
      recheck: { status: "passed", seat: { id: "s0", family: "openai", runner: "codex", model: "gpt-6-astra", effort: "medium" },
        results: open.split(",").map((id) => ({ id, status: "fixed" })), not_fixed_ids: [], refutation_failed_ids: [] } };
    // the seat output the recheck relies on: a JSON answer listing every id, bound by path + sha256
    const ap = out.replace(/recheck-g2\.json$/, "seat-answer.json");
    const body = JSON.stringify({ results: open.split(",").map((id) => ({ id, status: "fixed" })) }) + "\n";
    fs.writeFileSync(ap, body);
    r.recheck.seat.artifact = { path: "review-P/seat-answer.json", sha256: crypto.createHash("sha256").update(body).digest("hex") };
    new Function("r", "fs", "ap", "crypto", mut)(r, fs, ap, crypto);
    fs.writeFileSync(out, JSON.stringify(r, null, 2) + "\n");' "$L/review-P/recheck-g2.json" "$H2" "${FIXV:-$FIX}" "$OPEN" "${1:-}"
}
PH="$TEST_TMP/ph.json"
printf '{"schema":"post-head-ledger/1","phase":"P","reviewed_head":"%s","ruling":"PM ruling d-test","commits":[{"sha":"%s","paths":["a.txt"],"verification":"recheck g2"}]}\n' "$H2" "$FIX" > "$PH"
run() { node "$SCRIPT" --ledger "$L" --phase P --branch work --phase-base "$B0" --repo-root "$R" --post-head-ledger "$PH" --post-head-target "$B0" 2>&1; }

# N0: no recheck file -> FIX-THEN-SHIP is refused as before
rm -f "$L/review-P/recheck-g2.json"
OUT=$(run); assert_exit_code "$?" "1" "N0: without a recheck artifact FIX-THEN-SHIP is refused"; assert_contains "$OUT" "is not SHIP-AS-IS" "N0: old message"

# G1: a passed recheck, cross-family seat, repaired head on the branch -> adopted, post-head ledger covers the repair
rc ''
OUT=$(run); assert_exit_code "$?" "0" "G1: a valid repair recheck is adopted"; assert_contains "$OUT" "Repair recheck adopted" "G1: adopted line"

# red cases: each breaks one field
neg() { # <label> <mutation> <expected text>
  rc "$2"; local out rc_; out=$(run); rc_=$?
  assert_exit_code "$rc_" "1" "$1: exits 1"; assert_contains "$out" "$3" "$1: names the rule"
}
neg R1-not-fixed "r.recheck.not_fixed_ids = [r.recheck.results[0].id]; r.recheck.results[0].status = \"not_fixed\"" "not_fixed_ids is not empty"
neg R2-generation "r.generation = 1" "generation 1 != last chain generation 2"
neg R3-head "r.reviewed_head = \"$H1\"" "reviewed_head $H1 != last generation head"
neg R4-same-family "r.recheck.seat = { id: \"s0\", runner: \"claude\", model: \"claude-haiku-5\" }" "is not outside the implementer families"
neg R5-status "r.recheck.status = \"failed\"" "recheck.status is"
neg R6-result-missing "r.recheck.results = []" "not fixed or refutation_holds"
FIXV=$SIDE neg R7-repaired-off-branch "" "repaired_head $SIDE is not on work"
FIXV=$H2 neg R8-no-repair "" "is not a repair commit after the reviewed head"
FIXV=$B0 neg R9-repaired-is-base "" "is not a repair commit after the reviewed head"
neg R10-duplicate-result "r.recheck.results.push({ id: r.recheck.results[0].id, status: \"fixed\" })" "is missing or duplicated"
neg R11-extra-not-fixed "r.recheck.results.push({ id: \"other\", status: \"not_fixed\" })" "is \"not_fixed\", not fixed or refutation_holds"
neg R12-codex-runs-claude "r.recheck.seat = { id: \"s0\", runner: \"codex\", model: \"claude-haiku-5\" }" "is not outside the implementer families"
neg R13-no-artifact "delete r.recheck.seat.artifact" "seat artifact"
neg R14-artifact-sha-mismatch "r.recheck.seat.artifact.sha256 = \"0\".repeat(64)" "seat artifact sha256 mismatch"
neg R15-artifact-unanswered-id "const b = JSON.stringify({ results: [{ id: \"zz-unanswered\", status: \"fixed\" }].concat(JSON.parse(fs.readFileSync(ap, \"utf8\")).results) }) + \"\\n\"; fs.writeFileSync(ap, b); r.recheck.seat.artifact.sha256 = crypto.createHash(\"sha256\").update(b).digest(\"hex\")" "has no result entry in the recheck"
neg R16-artifact-missing "r.recheck.seat.artifact.path = \"review-P/nope.json\"" "does not exist"
finalize_test
