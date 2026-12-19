#!/usr/bin/env bash
# scripts/dispatch-refill.sh re-drive wiring for completion-repair (plan
# project/plans/2026-12-19-u3-repair-wiring.md): a re-dispatch of a ticket whose completion row is
# committed with no merge receipt runs completion-repair —
#   1. positive: completion/repairs/<task>/ gets exactly one reservation file, the old row gets
#      superseded_by, and the dispatch still goes out;
#   2. a second re-dispatch is refused by the reservation (still exactly one reservation file, the
#      new tip is not repaired again);
#   3. negative control: a copy of dispatch-refill.sh with the wiring call removed creates no
#      reservation and supersedes nothing (red on the mutant, green on the real script);
#   4. --dry-run never repairs.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/dispatch-refill-fixture.sh"

export REFILL_CLAIM_STORE="$TEST_TMP/claims"
STORE="$REFILL_CLAIM_STORE"
CQ="$REPO_ROOT/scripts/lib/completion-queue.js"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
CLASS_CMD="$TEST_TMP/class-fix.sh"
printf '#!/usr/bin/env bash\necho repaired >> fixed.txt\nexit 0\n' > "$CLASS_CMD"; chmod +x "$CLASS_CMD"
export REFILL_REPAIR_CLASS_CMD="$CLASS_CMD"

seed_row() { # a committed, unmerged completion row for ID_B plus the claim that fences it
  rm -rf "$STORE"; mkdir -p "$STORE/active/$ID_B/ver1"
  printf '{"fencing":"tok1","fencing_generation":1}\n' > "$STORE/active/$ID_B/ver1/claim.json"
  REJ="$(git -C "$WORK" rev-parse HEAD)"
  node "$CQ" enqueue --store "$STORE" --task "$ID_B" --version ver1 --token tok1 --sha "$REJ" --branch feat/x --repo "$WORK" >/dev/null
}
n_resv() { find "$STORE/completion/repairs/$ID_B" -name '*.json' 2>/dev/null | wc -l | tr -d ' '; }
superseded() { node "$CQ" list --store "$STORE" --task "$ID_B" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).rows.find(x=>x.commit_sha===process.argv[1]);process.stdout.write((r&&r.superseded_by)||"")})' "$REJ"; }

# ---- 1. positive -----------------------------------------------------------------------------------------
setup_fleet; seed_row
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "redrive1: exit 0"
assert_contains "$out" "refill: dispatched" "redrive1: still dispatches"
assert_eq "$(n_resv)" "1" "redrive1: one reservation file under completion/repairs/<task>/"
NEW="$(superseded)"
assert_eq "$(printf '%s' "$NEW" | grep -Ec '^[0-9a-f]{40}$')" "1" "redrive1: old row carries a 40-hex superseded_by (got '$NEW')"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true

# ---- 2. second re-dispatch: the reservation holds ---------------------------------------------------------
setup_fleet
node "$CQ" list --store "$STORE" --task "$ID_B" >/dev/null
out2="$(run_refill)"; rc2=$?
assert_eq "$rc2" "0" "redrive2: exit 0"
assert_eq "$(n_resv)" "1" "redrive2: no second reservation for the same rejected tip"
assert_eq "$(superseded)" "$NEW" "redrive2: superseded_by unchanged"

# ---- 3. negative control: wiring removed ------------------------------------------------------------------
MUT="$TEST_TMP/mutant-scripts"; mkdir -p "$MUT"
grep -v 'refill-completion-redrive' "$SCRIPT" > "$MUT/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUT/dispatch-refill.sh"; then
  fail "redrive3: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUT/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUT/lib"
  setup_fleet; seed_row
  bash "$MUT/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" >/dev/null 2>&1
  assert_eq "$(n_resv)" "0" "redrive3: RED — without the wiring call no reservation is created"
  assert_eq "$(superseded)" "" "redrive3: RED — without the wiring call nothing is superseded"
fi

# ---- 4. dry-run never repairs ------------------------------------------------------------------------------
setup_fleet; seed_row
run_refill --dry-run >/dev/null
assert_eq "$(n_resv)" "0" "redrive4: dry-run creates no reservation"

finalize_test
