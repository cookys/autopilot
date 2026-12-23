#!/usr/bin/env bash
# scripts/dispatch-refill.sh re-drive wiring for completion-repair (plan
# project/plans/2026-12-19-u3-repair-wiring.md): a re-dispatch of a ticket whose completion row is
# committed with no merge receipt runs completion-repair —
#   1. positive: completion/repairs/<task>/ gets exactly one reservation file, the old row gets
#      superseded_by, and the dispatch still goes out;
#   1b. a real failure (rejection) on the REPAIRED tip re-drives it exactly once — the failure
#      branch is not blocked by the tip's repair record — and the tip that second repair produced
#      is never re-repaired;
#   2. a re-dispatch with a reservation already on the unsuperseded stuck row is refused by the
#      reservation (already_reserved, rc 6 reported): still exactly one reservation file,
#      superseded_by empty, and the dispatch itself still goes out;
#   3. negative control: a copy of dispatch-refill.sh with the wiring call removed still dispatches
#      (exit 0 + refill: dispatched — a mutant that dies is a vacuous control, never a green one)
#      and creates no reservation and supersedes nothing (red on the mutant, green on the real
#      script);
#   4. --dry-run never repairs.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/dispatch-refill-fixture.sh"

export REFILL_CLAIM_STORE="$TEST_TMP/claims"
STORE="$REFILL_CLAIM_STORE"
CQ="$REPO_ROOT/scripts/lib/completion-queue.js"
CR="$REPO_ROOT/scripts/completion-repair.js"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
CLASS_CMD="$TEST_TMP/class-fix.sh"
printf '#!/usr/bin/env bash\necho repaired >> fixed.txt\nexit 0\n' > "$CLASS_CMD"; chmod +x "$CLASS_CMD"
export REFILL_REPAIR_CLASS_CMD="$CLASS_CMD"

seed_row() { # a committed, unmerged completion row for ID_B plus the claim that fences it
  rm -rf "$STORE"; mkdir -p "$STORE/active/$ID_B/ver1"
  printf '{"fencing":"tok1","fencing_generation":1}\n' > "$STORE/active/$ID_B/ver1/claim.json"
  REJ="$(git -C "$WORK" rev-parse HEAD)"
  # No --branch: the seed row needs no branch metadata, and a named branch
  # makes completion-repair move that ref on a clean repair — the fixture
  # must not carry a live branch the repair would rewrite.
  node "$CQ" enqueue --store "$STORE" --task "$ID_B" --version ver1 --token tok1 --sha "$REJ" --repo "$WORK" >/dev/null
}
n_resv() { find "$STORE/completion/repairs/$ID_B" -name '*.json' 2>/dev/null | wc -l | tr -d ' '; }
row_field() { # <sha> <field> — one field of one row, "" when the row is gone
  node "$CQ" list --store "$STORE" --task "$ID_B" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).rows.find(x=>x.commit_sha===process.argv[1]);process.stdout.write(r?String(r[process.argv[2]??""]??""):"")})' "$1" "$2"
}
superseded() { row_field "$REJ" superseded_by; }

# ---- 1. positive -----------------------------------------------------------------------------------------
setup_fleet; seed_row
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "redrive1: exit 0"
assert_contains "$out" "refill: dispatched" "redrive1: still dispatches"
assert_eq "$(n_resv)" "1" "redrive1: one reservation file under completion/repairs/<task>/"
NEW="$(superseded)"
assert_eq "$(printf '%s' "$NEW" | grep -Ec '^[0-9a-f]{40}$')" "1" "redrive1: old row carries a 40-hex superseded_by (got '$NEW')"
# The repair's NEW (task, new_sha) row lands at stage committed (re-review and every gate re-run
# from scratch). A plain committed row is NOT by itself proof the repaired-tip rule works (the old
# filter also skips it via !r.repair) — redrive1b below pins the two behaviours that rule adds.
assert_eq "$(row_field "$NEW" stage)" "committed" "redrive1: the repair landed a new committed row for the repaired tip"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true

# ---- 1b. a real failure on the REPAIRED tip re-drives it once, and its result is never re-repaired ------
# The repaired tip row carries a repair record: a BLANKET `!r.repair` skip (the pre-fix shape) would
# refuse to re-repair it even after a LATER real failure. The shipped filter's failure branch
# ignores repair records, so the rejection re-drives exactly once — and the tip that second repair
# produced is never picked again.
setup_fleet
node "$CQ" set --store "$STORE" --task "$ID_B" --version ver1 --token tok1 --sha "$NEW" \
  --json '{"failure":{"kind":"gate_red"}}' >/dev/null
out1b="$(node scripts/refill-completion-redrive.js --task "$ID_B" --repo "$WORK" 2>&1)"
assert_contains "$out1b" '"candidates":1' "redrive1b: a real failure on the repaired tip IS stuck again"
assert_contains "$out1b" '"gate_red"' "redrive1b: the class key comes from the failure kind"
NEW2="$(row_field "$NEW" superseded_by)"
assert_eq "$(printf '%s' "$NEW2" | grep -Ec '^[0-9a-f]{40}$')" "1" "redrive1b: the second repair superseded the failed tip (got '$NEW2')"
out1c="$(node scripts/refill-completion-redrive.js --task "$ID_B" --repo "$WORK" 2>&1)"
assert_contains "$out1c" '"candidates":0' "redrive1b: the tip the second repair produced is not re-repaired"

# ---- 2. an existing reservation on the unsuperseded stuck row refuses the re-dispatch ------------------
# The row is NOT superseded (the repair never ran), so the redrive hook reaches completion-repair.js
# and the atomic reservation refuses it (exit 6 already_reserved, reported on the hook's stderr —
# never fatal): no second reservation file, the row keeps no superseded_by, the class command never
# runs, and the dispatch itself still goes out.
setup_fleet; seed_row
node "$CR" reserve --store "$STORE" --task "$ID_B" --version ver1 --token tok1 \
  --rejected-sha "$REJ" --class-key committed_unmerged >/dev/null 2>&1
assert_eq "$(n_resv)" "1" "redrive2: pre-seeded reservation file in place"
out2="$(run_refill 2>&1)"; rc2=$?
assert_eq "$rc2" "0" "redrive2: exit 0"
assert_contains "$out2" "refill: dispatched" "redrive2: the dispatch still goes out under the refusal"
assert_contains "$out2" "already_reserved" "redrive2: the hook reports the reservation's refusal (rc 6)"
assert_eq "$(n_resv)" "1" "redrive2: no second reservation for the same rejected tip"
assert_eq "$(superseded)" "" "redrive2: the refused row keeps no superseded_by"
assert_eq "$(find "$WORK" -name fixed.txt -not -path '*/.git/*' 2>/dev/null | wc -l | tr -d ' ')" "0" "redrive2: the class command never ran"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true

# ---- 3. negative control: wiring removed ------------------------------------------------------------------
# The mutant is built by replacing the wiring's node call with `:` — the block's if/fi shape stays
# syntactically whole, so the mutant is a REAL dispatch (asserted below) that simply never runs the
# hook. A grep-based strip of the node line would leave an orphaned `fi` (bash aborts, rc 2) and
# the control would pass without ever executing dispatch — vacuous, never green.
MUT="$TEST_TMP/mutant-scripts"; mkdir -p "$MUT"
sed 's|^  node "\$SELF_DIR/refill-completion-redrive\.js".*$|  :|' "$SCRIPT" > "$MUT/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUT/dispatch-refill.sh"; then
  fail "redrive3: mutant identical to the real script (mutation anchor missed)"
elif ! bash -n "$MUT/dispatch-refill.sh"; then
  fail "redrive3: mutant is not valid bash (the control would be vacuous)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUT/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUT/lib"
  setup_fleet; seed_row
  out3="$(bash "$MUT/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc3=$?
  assert_eq "$rc3" "0" "redrive3: the mutant dispatch itself succeeds (the control is not vacuous)"
  assert_contains "$out3" "refill: dispatched" "redrive3: the mutant really dispatches"
  assert_eq "$(n_resv)" "0" "redrive3: RED — without the wiring call no reservation is created"
  assert_eq "$(superseded)" "" "redrive3: RED — without the wiring call nothing is superseded"
fi

# ---- 4. dry-run never repairs ------------------------------------------------------------------------------
setup_fleet; seed_row
run_refill --dry-run >/dev/null
assert_eq "$(n_resv)" "0" "redrive4: dry-run creates no reservation"

# ---- 5. default mode: NO class command configured anywhere (live hosts set none) ----------------------
# The re-dispatch itself is the repair: a reservation lands, the row stays, the dispatch goes out.
setup_fleet; seed_row
out5="$(env -u REFILL_REPAIR_CLASS_CMD bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc5=$?
assert_eq "$rc5" "0" "redrive5: exit 0"
assert_contains "$out5" "refill: dispatched" "redrive5: dispatches"
assert_eq "$(n_resv)" "1" "redrive5: no env set => one repairs reservation"
assert_eq "$(superseded)" "" "redrive5: row not superseded before the re-run enqueues a new sha"
# negative control: the disable seam leaves none
setup_fleet; seed_row
env -u REFILL_REPAIR_CLASS_CMD REFILL_COMPLETION_REDRIVE=0 bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" >/dev/null 2>&1
assert_eq "$(n_resv)" "0" "redrive5: RED — REFILL_COMPLETION_REDRIVE=0 => no reservation"

finalize_test
