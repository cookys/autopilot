#!/usr/bin/env bash
# m6-receipt.test.sh — scripts/m6-receipt.sh, with negative controls (each refusal writes nothing).
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/m6-receipt.sh"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
PM="01M8Y7V847CK81GC5CR79ZXMW5"

R="$TEST_TMP/repo"; mkdir -p "$R/scripts" "$R/docs"
git -C "$R" init -q -b develop
printf '# plan\n```yaml\nscope:\n  - { id: demo, repo: autopilot, paths: [scripts/demo.js] }\n```\n' > "$R/docs/plan.md"
echo base > "$R/README.md"
git -C "$R" add -A; git -C "$R" commit -q -m base
PLAN_SHA=$(git -C "$R" rev-parse HEAD)
git -C "$R" switch -q -c feat; echo 'module.exports = 1;' > "$R/scripts/demo.js"
git -C "$R" add -A; git -C "$R" commit -q -m impl
TIP=$(git -C "$R" rev-parse HEAD)
git -C "$R" switch -q develop

mkrev() { printf '{"runner":"grok","model":"grok-4.7","status":"reviewed","verdict":"SHIP-AS-IS","findings":"none","head_sha":"%s"}\n' "$1" > "$TEST_TMP/review-$2.json"; }
mkrev "$TIP" good; mkrev "$PLAN_SHA" old; mkrev "0000000000000000000000000000000000000000" bad
OUT="$TEST_TMP/out"
run() { "$SCRIPT" --repo-root "$R" --out-dir "$OUT" "$@" 2>&1; }
OKARGS=(--plan "docs/plan.md@$PLAN_SHA" --id demo --impl-branch feat --review-json "$TEST_TMP/review-good.json" --pm-msg "$PM")

# positive
out=$(run "${OKARGS[@]}"); assert_eq "$?" "0" "positive: exit 0"
assert_file_exists "$OUT/mech-receipt-demo.json"; assert_file_exists "$OUT/trio-demo.json"
node -e '
  const r = require(process.argv[1]); const [tip, plan] = process.argv.slice(2);
  const ok = r.plan === `autopilot:docs/plan.md@${plan}#demo` && r.plan_base_sha === plan && r.trio_artifact === "trio-demo.json"
    && r.pm_ruling === process.argv[4] && r.impl_review.verdict === "implements" && r.impl_review.mechanism_id === "demo"
    && r.impl_review.source_head_sha === tip && r.impl_review.reviewer === "grok/grok-4.7"
    && r.files.length === 1 && r.files[0].path === "scripts/demo.js" && r.files[0].before === null && r.files[0].mode === "100644";
  process.exit(ok ? 0 : 1);' "$OUT/mech-receipt-demo.json" "$TIP" "$PLAN_SHA" "$PM"
assert_eq "$?" "0" "positive: receipt fields match the gate precedent"

# the receipt it writes passes the real gate
printf 'Plan: autopilot:docs/plan.md@%s#demo\n' "$PLAN_SHA" > "$TEST_TMP/msg.txt"
(cd "$R" && node -e '
  const g = require(process.argv[1]);
  process.exit(g.run({ "repo-root": process.argv[2], base: "develop", tip: "feat", "plan-repo-root": process.argv[2], ledger: process.argv[3], "message-file": process.argv[4], "no-ticket": true }, { ...process.env, HOME: process.argv[5] }));' \
  "$REPO_ROOT/scripts/lib/new-mechanism-gate.js" "$R" "$OUT" "$TEST_TMP/msg.txt" "$TEST_TMP" >"$TEST_TMP/gate.out" 2>&1)
assert_eq "$?" "0" "the written receipt passes the real M6 gate"
assert_contains "$(cat "$TEST_TMP/gate.out")" "plan_receipt_ok" "gate verdict is plan_receipt_ok"

neg() { # <label> <args...> : must exit 2 and write nothing
  rm -rf "$OUT"; local lbl="$1"; shift; local o; o=$(run "$@"); local rc=$?
  assert_eq "$rc" "2" "negative: $lbl exits 2 ($o)"
  assert_file_absent "$OUT/mech-receipt-demo.json" "negative: $lbl writes nothing"
}
neg "missing --pm-msg" --plan "docs/plan.md@$PLAN_SHA" --id demo --impl-branch feat --review-json "$TEST_TMP/review-good.json"
neg "missing --id" --plan "docs/plan.md@$PLAN_SHA" --impl-branch feat --review-json "$TEST_TMP/review-good.json" --pm-msg "$PM"
neg "bad pm id" --plan "docs/plan.md@$PLAN_SHA" --id demo --impl-branch feat --review-json "$TEST_TMP/review-good.json" --pm-msg nope
neg "plan sha not in repo" --plan "docs/plan.md@1111111111111111111111111111111111111111" --id demo --impl-branch feat --review-json "$TEST_TMP/review-good.json" --pm-msg "$PM"
neg "id not in plan scope" --plan "docs/plan.md@$PLAN_SHA" --id other --impl-branch feat --review-json "$TEST_TMP/review-good.json" --pm-msg "$PM"
neg "review head unknown" --plan "docs/plan.md@$PLAN_SHA" --id demo --impl-branch feat --review-json "$TEST_TMP/review-bad.json" --pm-msg "$PM"
neg "unknown impl branch" --plan "docs/plan.md@$PLAN_SHA" --id demo --impl-branch nope --review-json "$TEST_TMP/review-good.json" --pm-msg "$PM"
# review head that is not on the branch: a commit on develop-only side
git -C "$R" switch -q -c side develop; echo s > "$R/side.txt"; git -C "$R" add -A; git -C "$R" commit -q -m side
mkrev "$(git -C "$R" rev-parse HEAD)" side; git -C "$R" switch -q develop
neg "review head not an ancestor of the branch tip" --plan "docs/plan.md@$PLAN_SHA" --id demo --impl-branch feat --review-json "$TEST_TMP/review-side.json" --pm-msg "$PM"

# verdict vocabulary: only SHIP / SHIP-AS-IS / pass (case-insensitive) may become "implements"
mkrevv() { printf '{"runner":"grok","model":"grok-4.7","status":"reviewed","verdict":"%s","findings":"x","head_sha":"%s"}\n' "$1" "$TIP" > "$TEST_TMP/review-v-$2.json"; }
for v in BLOCK FAIL fail needs-work; do
  mkrevv "$v" "$v"
  neg "review verdict $v" --plan "docs/plan.md@$PLAN_SHA" --id demo --impl-branch feat --review-json "$TEST_TMP/review-v-$v.json" --pm-msg "$PM"
done
for v in SHIP ship Pass; do
  mkrevv "$v" "$v"; rm -rf "$OUT"; o=$(run --plan "docs/plan.md@$PLAN_SHA" --id demo --impl-branch feat --review-json "$TEST_TMP/review-v-$v.json" --pm-msg "$PM")
  assert_eq "$?" "0" "positive: review verdict $v accepted"
done

[ -x "$SCRIPT" ]; assert_eq "$?" "0" "script has the executable bit"
# --plan-repo-name: cross-repo plans (pm:...) get a receipt the gate can read; default prefix unchanged
rm -rf "$OUT"; run "${OKARGS[@]}" >/dev/null
assert_contains "$(cat "$OUT/mech-receipt-demo.json")" "\"plan\": \"autopilot:docs/plan.md@" "no flag: prefix stays the config repo"
rm -rf "$OUT"; o=$(run "${OKARGS[@]}" --plan-repo-name pm); assert_eq "$?" "0" "positive: --plan-repo-name pm exits 0"
node -e 'const r = require(process.argv[1]); process.exit(r.plan === `pm:docs/plan.md@${process.argv[2]}#demo` ? 0 : 1);' "$OUT/mech-receipt-demo.json" "$PLAN_SHA"
assert_eq "$?" "0" "positive: receipt plan is pm:<path>@<sha>#<id>"
git clone -q "$R" "$TEST_TMP/pm"   # the plan repo is a clone named pm
printf 'Plan: pm:docs/plan.md@%s#demo\n' "$PLAN_SHA" > "$TEST_TMP/msg-pm.txt"
(cd "$R" && node -e '
  const g = require(process.argv[1]);
  process.exit(g.run({ "repo-root": process.argv[2], base: "develop", tip: "feat", "plan-repo-root": process.argv[6], ledger: process.argv[3], "message-file": process.argv[4], "no-ticket": true }, { ...process.env, HOME: process.argv[5] }));' \
  "$REPO_ROOT/scripts/lib/new-mechanism-gate.js" "$R" "$OUT" "$TEST_TMP/msg-pm.txt" "$TEST_TMP" "$TEST_TMP/pm" >"$TEST_TMP/gate-pm.out" 2>&1)
assert_eq "$?" "0" "the pm: receipt passes the real M6 gate"
assert_contains "$(cat "$TEST_TMP/gate-pm.out")" "plan_receipt_ok" "pm: gate verdict is plan_receipt_ok"
neg "illegal --plan-repo-name" "${OKARGS[@]}" --plan-repo-name 'bad name'
neg "illegal --plan-repo-name with colon" "${OKARGS[@]}" --plan-repo-name 'a:b'

# PM adjudication at the generation cap: a non-passing review is kept as given and the gate accepts it.
FOLLOWS="01M90P27MG6F5FSGVVGADXYGSM"
mkrevv "FIX" fix
# #13: a v2 receipt at the cap must carry a convergence block that re-derives (here: a cap handoff at generation 5).
node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
  j.convergence={policy_version:2,generation:5,prior_blockers:[{id:"b1",locus_key:"locus-a",kind:"accepted",status:"open"}],
    findings:[],changed_loci:[],prior_checks:[{id:"b1",status:"not_fixed"}],digest_unchanged:false,new_rejected_ids:[],
    open_history:[1,1,1,1,1],open:{items:[{id:"b1",kind:"accepted",reason:"not_fixed"}],count:1},handoff_reason:null,outcome:"cap"};
  fs.writeFileSync(process.argv[2],JSON.stringify(j));' "$TEST_TMP/review-v-fix.json" "$TEST_TMP/review-cap.json"
rm -rf "$OUT"
o=$(run "${OKARGS[@]}" --review-json "$TEST_TMP/review-cap.json" --pm-adjudicated --generation 5 --follows "$FOLLOWS")
assert_eq "$?" "0" "pm_adjudicated at cap: exit 0"
node -e '
  const r = require(process.argv[1]);
  const ir = r.impl_review;
  const ok = ir.basis === "pm_adjudicated" && ir.verdict === "FIX" && ir.source_verdict === "FIX"
    && ir.generation === 5 && ir.generation_cap === 5 && ir.policy_version === 2 && ir.pm_msg === process.argv[2] && ir.follows_task === process.argv[3];
  process.exit(ok ? 0 : 1);' "$OUT/mech-receipt-demo.json" "$PM" "$FOLLOWS"
assert_eq "$?" "0" "pm_adjudicated receipt keeps FIX and stamps cap fields"
printf 'Plan: autopilot:docs/plan.md@%s#demo\n' "$PLAN_SHA" > "$TEST_TMP/msg-adj.txt"
(cd "$R" && node -e '
  const g = require(process.argv[1]);
  process.exit(g.run({ "repo-root": process.argv[2], base: "develop", tip: "feat", "plan-repo-root": process.argv[2], ledger: process.argv[3], "message-file": process.argv[4], "no-ticket": true }, { ...process.env, HOME: process.argv[5] }));' \
  "$REPO_ROOT/scripts/lib/new-mechanism-gate.js" "$R" "$OUT" "$TEST_TMP/msg-adj.txt" "$TEST_TMP" >"$TEST_TMP/gate-adj.out" 2>&1)
assert_eq "$?" "0" "pm_adjudicated receipt passes the real M6 gate"
assert_contains "$(cat "$TEST_TMP/gate-adj.out")" "plan_receipt_ok" "adjudicated gate verdict is plan_receipt_ok"
# negative control (#13): the same cap receipt without its convergence block is blocked by the real gate.
rm -rf "$OUT"
o=$(run "${OKARGS[@]}" --review-json "$TEST_TMP/review-v-fix.json" --pm-adjudicated --generation 5 --follows "$FOLLOWS")
(cd "$R" && node -e '
  const g = require(process.argv[1]);
  process.exit(g.run({ "repo-root": process.argv[2], base: "develop", tip: "feat", "plan-repo-root": process.argv[2], ledger: process.argv[3], "message-file": process.argv[4], "no-ticket": true }, { ...process.env, HOME: process.argv[5] }));' \
  "$REPO_ROOT/scripts/lib/new-mechanism-gate.js" "$R" "$OUT" "$TEST_TMP/msg-adj.txt" "$TEST_TMP" >"$TEST_TMP/gate-noblock.out" 2>&1)
assert_eq "$?" "1" "cap receipt without a convergence block: gate blocks"
assert_contains "$(cat "$TEST_TMP/gate-noblock.out")" "pm_adjudication_convergence_mismatch" "cap receipt without a block: reason convergence_mismatch"

# finding 10: a plain receipt is stamped with the default version 2; a review that carries convergence hands it to the gate field
rm -rf "$OUT"
o=$(run "${OKARGS[@]}")
assert_eq "$?" "0" "plain receipt: exit 0"
node -e 'const ir=require(process.argv[1]).impl_review; process.exit(ir.policy_version===2 && ir.convergence===undefined ? 0 : 1);' "$OUT/mech-receipt-demo.json"
assert_eq "$?" "0" "plain receipt is stamped policy_version 2 (default)"
node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));j.convergence={policy_version:2,generation:3,marker:"carried"};fs.writeFileSync(process.argv[2],JSON.stringify(j));' "$TEST_TMP/review-v-fix.json" "$TEST_TMP/review-conv.json"
rm -rf "$OUT"
o=$(run "${OKARGS[@]}" --review-json "$TEST_TMP/review-conv.json" --pm-adjudicated --generation 3 --follows "$FOLLOWS")
node -e 'const ir=require(process.argv[1]).impl_review; process.exit(ir.convergence && ir.convergence.marker==="carried" ? 0 : 1);' "$OUT/mech-receipt-demo.json"
assert_eq "$?" "0" "the writer carries review convergence into impl_review.convergence"
neg "a new version-1 receipt is refused" "${OKARGS[@]}" --policy-version 1
rm -rf "$OUT"
o=$(run "${OKARGS[@]}" --review-json "$TEST_TMP/review-v-fix.json" --pm-adjudicated --generation 5 --follows "$FOLLOWS")

# below the cap: the writer still records the generation; the gate refuses with its own reason
rm -rf "$OUT"
o=$(run "${OKARGS[@]}" --review-json "$TEST_TMP/review-v-fix.json" --pm-adjudicated --generation 1 --follows "$FOLLOWS")
assert_eq "$?" "0" "pm_adjudicated below cap: writer exits 0"
(cd "$R" && node -e '
  const g = require(process.argv[1]);
  process.exit(g.run({ "repo-root": process.argv[2], base: "develop", tip: "feat", "plan-repo-root": process.argv[2], ledger: process.argv[3], "message-file": process.argv[4], "no-ticket": true }, { ...process.env, HOME: process.argv[5] }));' \
  "$REPO_ROOT/scripts/lib/new-mechanism-gate.js" "$R" "$OUT" "$TEST_TMP/msg-adj.txt" "$TEST_TMP" >"$TEST_TMP/gate-low.out" 2>&1)
assert_eq "$?" "1" "pm_adjudicated below cap: gate exits 1"
assert_contains "$(cat "$TEST_TMP/gate-low.out")" "pm_adjudication_generation_not_at_cap" "below cap reason"

neg "pm_adjudicated missing --follows" "${OKARGS[@]}" --review-json "$TEST_TMP/review-v-fix.json" --pm-adjudicated --generation 2
neg "pm_adjudicated bad --follows" "${OKARGS[@]}" --review-json "$TEST_TMP/review-v-fix.json" --pm-adjudicated --generation 2 --follows nope
neg "pm_adjudicated missing --generation" "${OKARGS[@]}" --review-json "$TEST_TMP/review-v-fix.json" --pm-adjudicated --follows "$FOLLOWS"
# a non-passing review without the adjudication flag is still refused and writes nothing
neg "FIX without --pm-adjudicated" "${OKARGS[@]}" --review-json "$TEST_TMP/review-v-fix.json"

finalize_test
