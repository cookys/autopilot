#!/usr/bin/env bash
# check-phase-review-receipt-cross-seat.test.sh — Mode B cross-seat plan receipts.
# --min-families, --seat-verdicts (verdicts that ran on another seat), cap-generation
# dispositions (never auto-accepted), and --pm-freeze / --receipt-out.
. "$(dirname "$0")/lib.sh"

CHECKER="$REPO_ROOT/scripts/check-phase-review-receipt.js"
PM_ID="01M90J6910MMBQKXJQD3EPBDWT"
SRC_ID="01ARZ3NDEKTSV4RRFFQ69G5FAV"

# write_case <name> <spec.json> — plan + rubric + artifact + dispositions under TEST_TMP.
# Prints the plan sha256.
write_case() {
  local name="$1" spec="$2"
  local plan="$TEST_TMP/$name.plan.md" rubric="$TEST_TMP/$name.rubric.md"
  printf '%s\n' "# Plan $name" >"$plan"
  printf '%s\n' "# Rubric $name" >"$rubric"
  node - "$plan" "$rubric" "$TEST_TMP/$name.artifact.json" "$TEST_TMP/$name.disp.json" "$spec" <<'JS'
const fs = require('fs');
const crypto = require('crypto');
const [plan, rubric, artPath, dispPath, specPath] = process.argv.slice(2);
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const planSha = crypto.createHash('sha256').update(fs.readFileSync(plan)).digest('hex');
const rubricSha = crypto.createHash('sha256').update(fs.readFileSync(rubric)).digest('hex');
const artifact = {
  artifact_type: 'plan_review_artifact',
  logical_plan_id: spec.logical_plan_id || 'plan-cross-seat',
  generation: spec.generation == null ? 1 : spec.generation,
  plan_sha256: planSha,
  rubric_sha256: rubricSha,
  findings: spec.findings,
  reviewer_verdicts: spec.reviewer_verdicts || [],
};
if (spec.policy_reason !== undefined) artifact.policy_reason = spec.policy_reason;
if (spec.same_family_exception !== undefined) artifact.same_family_exception = spec.same_family_exception;
fs.writeFileSync(artPath, JSON.stringify(artifact));
fs.writeFileSync(dispPath, JSON.stringify({
  logical_plan_id: artifact.logical_plan_id,
  generation: artifact.generation,
  findings: spec.dispositions,
}));
process.stdout.write(planSha);
JS
}

check_case() {
  local name="$1"; shift
  node "$CHECKER" --plan-artifact "$TEST_TMP/$name.artifact.json" --dispositions "$TEST_TMP/$name.disp.json" \
    --plan-file "$TEST_TMP/$name.plan.md" --rubric-file "$TEST_TMP/$name.rubric.md" "$@" 2>&1
}

claude_seat='{"runner":"claude-native","model":"claude-fixture-1"}'
codex_seat='{"runner":"codex","model":"gpt-fixture"}'
note_finding='[{"id":"f1","candidate_blocker":false,"disposition":null}]'
note_disp='[{"id":"f1","disposition":"accepted_nonblocking","rationale":"noted"}]'

# --- 1. --min-families -------------------------------------------------------
SPEC="$TEST_TMP/spec-claude.json"
printf '%s\n' "{\"findings\":$note_finding,\"dispositions\":$note_disp,\"reviewer_verdicts\":[$claude_seat]}" >"$SPEC"
write_case min-claude "$SPEC" >/dev/null
OUT="$(check_case min-claude --min-families 2)"; RC=$?
assert_exit_code "$RC" "1" "min-families 2 with only a Claude seat fails"
assert_contains "$OUT" "min-families" "min-families 2 Claude-only names the flag"

SPEC="$TEST_TMP/spec-mixed.json"
printf '%s\n' "{\"findings\":$note_finding,\"dispositions\":$note_disp,\"reviewer_verdicts\":[$claude_seat,$codex_seat]}" >"$SPEC"
write_case min-mixed "$SPEC" >/dev/null
OUT="$(check_case min-mixed --min-families 2)"; RC=$?
assert_exit_code "$RC" "0" "min-families 2 with Claude and a non-Claude seat passes ($OUT)"

for bad in 0 -1 3x; do
  OUT="$(check_case min-mixed --min-families "$bad")"; RC=$?
  assert_exit_code "$RC" "1" "min-families '$bad' exits 1"
  assert_contains "$OUT" "canonical positive integer" "min-families '$bad' names the canonical-integer rule"
done

# Default (flag absent) stays the cross-family rule, including a sourced exception.
SPEC="$TEST_TMP/spec-exc.json"
printf '%s\n' "{\"findings\":$note_finding,\"dispositions\":$note_disp,\"reviewer_verdicts\":[$claude_seat],\"same_family_exception\":{\"source\":\"$PM_ID\",\"reason\":\"operator accepted a Claude-only plan review\"}}" >"$SPEC"
write_case min-exc "$SPEC" >/dev/null
OUT="$(check_case min-exc)"; RC=$?
assert_exit_code "$RC" "0" "without --min-families a sourced same-family exception still passes ($OUT)"

# --- 2. --seat-verdicts ------------------------------------------------------
PLAN_SHA="$(write_case seat-base "$SPEC")"
seat_file() {
  local path="$1" body="$2"
  printf '%s\n' "$body" >"$path"
}

seat_file "$TEST_TMP/seat-ok.json" "[{\"runner\":\"codex\",\"model\":\"gpt-fixture\",\"status\":\"reviewed\",\"plan_sha256\":\"$PLAN_SHA\",\"source\":\"$SRC_ID\"}]"
# The artifact itself is Claude-only; the other seat's verdict supplies the non-Claude family.
SPEC="$TEST_TMP/spec-local-claude.json"
printf '%s\n' "{\"findings\":$note_finding,\"dispositions\":$note_disp,\"reviewer_verdicts\":[$claude_seat]}" >"$SPEC"
PLAN_SHA="$(write_case seat-ok "$SPEC")"
seat_file "$TEST_TMP/seat-ok.json" "[{\"runner\":\"codex\",\"model\":\"gpt-fixture\",\"status\":\"reviewed\",\"plan_sha256\":\"$PLAN_SHA\",\"source\":\"$SRC_ID\"}]"
OUT="$(check_case seat-ok --seat-verdicts "$TEST_TMP/seat-ok.json")"; RC=$?
assert_exit_code "$RC" "0" "seat-verdicts from another seat merge before the family rule ($OUT)"

# Repeatable flags and a comma list both count.
seat_file "$TEST_TMP/seat-a.json" "{\"reviewer_verdicts\":[{\"runner\":\"codex\",\"model\":\"gpt-fixture\",\"status\":\"reviewed\",\"plan_sha256\":\"$PLAN_SHA\",\"source\":\"$SRC_ID\"}]}"
seat_file "$TEST_TMP/seat-b.json" "[{\"runner\":\"grok\",\"model\":\"grok-fixture\",\"status\":\"reviewed\",\"plan_sha256\":\"$PLAN_SHA\",\"source\":\"$PM_ID\"}]"
OUT="$(check_case seat-ok --min-families 3 --seat-verdicts "$TEST_TMP/seat-a.json" --seat-verdicts "$TEST_TMP/seat-b.json")"; RC=$?
assert_exit_code "$RC" "0" "repeated --seat-verdicts merge ($OUT)"
OUT="$(check_case seat-ok --min-families 3 --seat-verdicts "$TEST_TMP/seat-a.json,$TEST_TMP/seat-b.json")"; RC=$?
assert_exit_code "$RC" "0" "comma-separated --seat-verdicts merge ($OUT)"

seat_file "$TEST_TMP/seat-sha.json" "[{\"runner\":\"codex\",\"model\":\"gpt-fixture\",\"status\":\"reviewed\",\"plan_sha256\":\"$(printf 'ab%.0s' {1..32})\",\"source\":\"$SRC_ID\"}]"
OUT="$(check_case seat-ok --seat-verdicts "$TEST_TMP/seat-sha.json")"; RC=$?
assert_exit_code "$RC" "1" "seat-verdicts plan_sha256 mismatch fails"
assert_contains "$OUT" "plan_sha256" "sha mismatch names plan_sha256"

seat_file "$TEST_TMP/seat-nosrc.json" "[{\"runner\":\"codex\",\"model\":\"gpt-fixture\",\"status\":\"reviewed\",\"plan_sha256\":\"$PLAN_SHA\"}]"
OUT="$(check_case seat-ok --seat-verdicts "$TEST_TMP/seat-nosrc.json")"; RC=$?
assert_exit_code "$RC" "1" "seat-verdicts missing source fails"
assert_contains "$OUT" "source" "missing source names source"

seat_file "$TEST_TMP/seat-consult.json" "[{\"runner\":\"codex\",\"model\":\"gpt-fixture\",\"status\":\"reviewed\",\"plan_sha256\":\"$PLAN_SHA\",\"source\":\"$SRC_ID\",\"role\":\"consult\"}]"
OUT="$(check_case seat-ok --seat-verdicts "$TEST_TMP/seat-consult.json")"; RC=$?
assert_exit_code "$RC" "1" "seat-verdicts consult result fails"
assert_contains "$OUT" "consult" "consult result names consult"

seat_file "$TEST_TMP/seat-status.json" "[{\"runner\":\"codex\",\"model\":\"gpt-fixture\",\"status\":\"advised\",\"plan_sha256\":\"$PLAN_SHA\",\"source\":\"$SRC_ID\"}]"
OUT="$(check_case seat-ok --seat-verdicts "$TEST_TMP/seat-status.json")"; RC=$?
assert_exit_code "$RC" "1" "seat-verdicts wrong status fails"
assert_contains "$OUT" 'status must be "reviewed"' "wrong status says reviewed is required"

# A seat file must itself establish a known non-Claude family. Claude-only seats must
# not be merged (and must not be dropped quietly) just because the artifact already
# has a non-Claude reviewer, which would let --min-families pass on the artifact alone.
MIXED_SHA="$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(a.plan_sha256)' "$TEST_TMP/min-mixed.artifact.json")"
seat_file "$TEST_TMP/seat-claude-only.json" "[{\"runner\":\"claude-native\",\"model\":\"claude-fixture-1\",\"status\":\"reviewed\",\"plan_sha256\":\"$MIXED_SHA\",\"source\":\"$SRC_ID\"}]"
OUT="$(check_case min-mixed --min-families 2 --seat-verdicts "$TEST_TMP/seat-claude-only.json")"; RC=$?
assert_exit_code "$RC" "1" "Claude-only seat-verdicts file is refused even when the artifact already has a non-Claude family"
assert_contains "$OUT" "non-Claude" "Claude-only seat file names the non-Claude family requirement"

# --- 3. cap-generation dispositions (no auto-accept) -------------------------
blocker='[{"id":"b1","candidate_blocker":true,"disposition":null}]'
blocker_ok='[{"id":"b1","disposition":"accepted_blocker","rationale":"still broken at the cap"}]'
SPEC="$TEST_TMP/spec-cap.json"
printf '%s\n' "{\"generation\":2,\"policy_reason\":\"generation_cap_with_accepted_blockers\",\"findings\":$blocker,\"dispositions\":$blocker_ok,\"reviewer_verdicts\":[$claude_seat,$codex_seat]}" >"$SPEC"
write_case cap-ok "$SPEC" >/dev/null
OUT="$(check_case cap-ok)"; RC=$?
assert_exit_code "$RC" "0" "cap policy generation_cap_with_accepted_blockers still accepts a real dispositions file ($OUT)"

SPEC="$TEST_TMP/spec-cap-adj.json"
printf '%s\n' "{\"generation\":2,\"policy_reason\":\"generation_cap_requires_depth_0_adjudication\",\"findings\":$blocker,\"dispositions\":$blocker_ok,\"reviewer_verdicts\":[$codex_seat]}" >"$SPEC"
write_case cap-adj "$SPEC" >/dev/null
OUT="$(check_case cap-adj)"; RC=$?
assert_exit_code "$RC" "0" "cap policy generation_cap_requires_depth_0_adjudication judges the supplied dispositions ($OUT)"

SPEC="$TEST_TMP/spec-cap-miss.json"
printf '%s\n' "{\"generation\":2,\"policy_reason\":\"generation_cap_with_accepted_blockers\",\"findings\":$blocker,\"dispositions\":[],\"reviewer_verdicts\":[$claude_seat,$codex_seat]}" >"$SPEC"
write_case cap-miss "$SPEC" >/dev/null
OUT="$(check_case cap-miss)"; RC=$?
assert_exit_code "$RC" "1" "cap-generation finding with no disposition still fails"
assert_contains "$OUT" "missing in dispositions" "missing cap disposition is named"

# A label on the artifact is not an accepted blocker: the dispositions file is what is judged.
SPEC="$TEST_TMP/spec-cap-label.json"
printf '%s\n' "{\"generation\":2,\"policy_reason\":\"generation_cap_with_accepted_blockers\",\"findings\":[{\"id\":\"b1\",\"candidate_blocker\":true,\"disposition\":\"accepted_blocker\"}],\"dispositions\":[{\"id\":\"b1\",\"disposition\":\"rejected\",\"rationale\":\"not a blocker\"}],\"reviewer_verdicts\":[$codex_seat]}" >"$SPEC"
write_case cap-label "$SPEC" >/dev/null
OUT="$(check_case cap-label)"; RC=$?
assert_exit_code "$RC" "0" "cap label does not override a rejected disposition in the file ($OUT)"

# --- 4. --pm-freeze ----------------------------------------------------------
SPEC="$TEST_TMP/spec-freeze.json"
printf '%s\n' "{\"generation\":2,\"policy_reason\":\"generation_cap_requires_depth_0_adjudication\",\"findings\":$blocker,\"dispositions\":$blocker_ok,\"reviewer_verdicts\":[$claude_seat,$codex_seat]}" >"$SPEC"
FREEZE_SHA="$(write_case freeze "$SPEC")"
OUT="$(check_case freeze --pm-freeze "$PM_ID:$FREEZE_SHA" --receipt-out "$TEST_TMP/freeze-receipt.json")"; RC=$?
assert_exit_code "$RC" "0" "pm-freeze at the cap with every finding dispositioned exits 0 ($OUT)"
REC="$(node -e 'process.stdout.write(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))))' "$TEST_TMP/freeze-receipt.json")"
assert_eq "$REC" "{\"receipt_type\":\"plan_depth0_freeze\",\"pm_message_id\":\"$PM_ID\",\"frozen_plan_sha256\":\"$FREEZE_SHA\",\"logical_plan_id\":\"plan-cross-seat\",\"generation\":2}" "pm-freeze receipt records the message id and the frozen plan sha"

# without --pm-freeze the same artifact still passes and writes nothing
rm -f "$TEST_TMP/no-freeze.json"
OUT="$(check_case freeze --receipt-out "$TEST_TMP/no-freeze.json")"; RC=$?
assert_exit_code "$RC" "1" "receipt-out without --pm-freeze is refused"
assert_file_absent "$TEST_TMP/no-freeze.json" "receipt-out without --pm-freeze writes no file"
OUT="$(check_case freeze)"; RC=$?
assert_exit_code "$RC" "0" "without --pm-freeze the cap artifact is unchanged ($OUT)"

SPEC="$TEST_TMP/spec-notcap.json"
printf '%s\n' "{\"generation\":1,\"policy_reason\":\"no_accepted_blockers\",\"findings\":$note_finding,\"dispositions\":$note_disp,\"reviewer_verdicts\":[$claude_seat,$codex_seat]}" >"$SPEC"
NOTCAP_SHA="$(write_case notcap "$SPEC")"
OUT="$(check_case notcap --pm-freeze "$PM_ID:$NOTCAP_SHA")"; RC=$?
assert_exit_code "$RC" "1" "pm-freeze when not at the generation cap exits 1"
assert_contains "$OUT" "generation cap" "not-at-cap message names the generation cap"

OUT="$(check_case cap-miss --pm-freeze "$PM_ID:$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(a.plan_sha256)' "$TEST_TMP/cap-miss.artifact.json")")"; RC=$?
assert_exit_code "$RC" "1" "pm-freeze with a finding missing a disposition exits 1"

OTHER="$(printf 'cd%.0s' {1..32})"
OUT="$(check_case freeze --pm-freeze "$PM_ID:$OTHER")"; RC=$?
assert_exit_code "$RC" "1" "pm-freeze sha mismatch exits 1"
assert_contains "$OUT" "plan_sha256" "sha mismatch names plan_sha256"

OUT="$(check_case freeze --pm-freeze "not-a-ulid:$FREEZE_SHA")"; RC=$?
assert_exit_code "$RC" "1" "pm-freeze malformed message id exits 1"
assert_contains "$OUT" "ULID" "malformed id names ULID"

# --- 5. help text --------------------------------------------------------------
HELP="$(node "$CHECKER" --help 2>&1)"; HRC=$?
assert_exit_code "$HRC" "0" "--help exits 0"
assert_contains "$HELP" "--min-families" "help documents --min-families"
assert_contains "$HELP" "--seat-verdicts" "help documents --seat-verdicts"
assert_contains "$HELP" "--pm-freeze" "help documents --pm-freeze"
assert_contains "$HELP" "--receipt-out" "help documents --receipt-out"

# Delivered plan artifacts contribute both reviewers and findings.
SPEC="$TEST_TMP/spec-delivered.json"
printf '%s\n' "{\"findings\":$note_finding,\"dispositions\":$note_disp,\"reviewer_verdicts\":[{\"runner\":\"agy\",\"model\":\"gemini-fixture\"}]}" >"$SPEC"
write_case delivered "$SPEC" >/dev/null
node - "$TEST_TMP/delivered.artifact.json" "$TEST_TMP/delivered-seat.json" <<'JS'
const fs = require('fs');
const a = JSON.parse(fs.readFileSync(process.argv[2]));
fs.writeFileSync(process.argv[3], JSON.stringify({
  artifact_type: 'plan_review_artifact', logical_plan_id: a.logical_plan_id,
  generation: a.generation, plan_sha256: a.plan_sha256, rubric_sha256: a.rubric_sha256,
  transport_status: 'complete', findings: [],
  reviewer_verdicts: [{ runner: 'claude-native', model: 'claude-fixture-1' }],
}));
JS
OUT="$(check_case delivered --min-families 2 --seat-verdicts "$TEST_TMP/delivered-seat.json")"; RC=$?
assert_exit_code "$RC" "0" "delivered Claude artifact merges with local agy ($OUT)"
node - "$TEST_TMP/delivered-seat.json" <<'JS'
const fs = require('fs');
const p = process.argv[2], a = JSON.parse(fs.readFileSync(p));
a.findings = [{ id: 'delivered-blocker', candidate_blocker: true, disposition: null }];
fs.writeFileSync(p, JSON.stringify(a));
JS
OUT="$(check_case delivered --seat-verdicts "$TEST_TMP/delivered-seat.json")"; RC=$?
assert_exit_code "$RC" "1" "delivered blocker needs a disposition"
node - "$TEST_TMP/delivered.disp.json" <<'JS'
const fs = require('fs');
const p = process.argv[2], a = JSON.parse(fs.readFileSync(p));
a.findings.push({ id: 'delivered-blocker', disposition: 'rejected', rationale: 'resolved' });
fs.writeFileSync(p, JSON.stringify(a));
JS
OUT="$(check_case delivered --seat-verdicts "$TEST_TMP/delivered-seat.json")"; RC=$?
assert_exit_code "$RC" "0" "delivered blocker with disposition passes ($OUT)"
node - "$TEST_TMP/delivered.artifact.json" "$TEST_TMP/delivered-seat.json" <<'JS'
const fs = require('fs');
const p = process.argv[2], a = JSON.parse(fs.readFileSync(p));
a.reviewer_verdicts = [{ runner: 'claude-native', model: 'claude-fixture-1' }];
fs.writeFileSync(p, JSON.stringify(a));
JS
OUT="$(check_case delivered --seat-verdicts "$TEST_TMP/delivered-seat.json")"; RC=$?
assert_exit_code "$RC" "1" "local and delivered Claude-only artifacts fail"
node - "$TEST_TMP/delivered.artifact.json" <<'JS'
const fs = require('fs');
const p = process.argv[2], a = JSON.parse(fs.readFileSync(p));
a.reviewer_verdicts = [{ runner: 'agy', model: 'gemini-fixture' }];
fs.writeFileSync(p, JSON.stringify(a));
JS
for field in plan_sha256 rubric_sha256 logical_plan_id; do
  node - "$TEST_TMP/delivered-seat.json" "$TEST_TMP/delivered-bad.json" "$field" <<'JS'
const fs = require('fs');
const a = JSON.parse(fs.readFileSync(process.argv[2]));
a[process.argv[4]] = 'wrong';
fs.writeFileSync(process.argv[3], JSON.stringify(a));
JS
  OUT="$(check_case delivered --seat-verdicts "$TEST_TMP/delivered-bad.json")"; RC=$?
  assert_exit_code "$RC" "1" "delivered artifact with wrong $field fails"
  assert_contains "$OUT" "$field" "delivered mismatch names $field"
done

SPEC="$TEST_TMP/spec-recheck-freeze.json"
printf '%s\n' "{\"generation\":2,\"policy_reason\":\"generation_cap_repair_recheck_passed\",\"findings\":[],\"dispositions\":[],\"reviewer_verdicts\":[$codex_seat]}" >"$SPEC"
RECHECK_SHA="$(write_case recheck-freeze "$SPEC")"
node - "$TEST_TMP/recheck-freeze.artifact.json" passed <<'JS'
const fs = require('fs');
const p = process.argv[2], a = JSON.parse(fs.readFileSync(p));
a.recheck = { status: process.argv[3] };
fs.writeFileSync(p, JSON.stringify(a));
JS
OUT="$(check_case recheck-freeze --pm-freeze "$PM_ID:$RECHECK_SHA")"; RC=$?
assert_exit_code "$RC" "0" "passed generation-2 recheck permits pm-freeze ($OUT)"
node - "$TEST_TMP/recheck-freeze.artifact.json" <<'JS'
const fs = require('fs');
const p = process.argv[2], a = JSON.parse(fs.readFileSync(p));
a.recheck.status = 'failed';
fs.writeFileSync(p, JSON.stringify(a));
JS
OUT="$(check_case recheck-freeze --pm-freeze "$PM_ID:$RECHECK_SHA")"; RC=$?
assert_exit_code "$RC" "1" "failed recheck refuses pm-freeze"

finalize_test

# --- 5. fable (other seat, delivered artifact) + agy (local) ------------------
# The author seat holds only the agy review; the fable review ran on another seat and arrives as that
# seat's raw plan_review_artifact (the exported file). Two families converge only with a non-Claude seat.
agy_seat='{"runner":"agy","model":"gemini-3-pro"}'
fable_seat='{"runner":"claude-native","model":"claude-fable-5","status":"reviewed"}'
claude2_seat='{"runner":"claude-native","model":"claude-opus-4-7"}'
deliver() { # <case> <out> <verdicts-json>
  node - "$TEST_TMP/$1.artifact.json" "$TEST_TMP/$2" "$3" <<'JS'
const fs = require('fs');
const [src, out, v] = process.argv.slice(2);
const a = JSON.parse(fs.readFileSync(src, 'utf8'));
fs.writeFileSync(out, JSON.stringify({ ...a, transport_status: 'complete', findings: [], reviewer_verdicts: JSON.parse(v) }));
JS
}
SPEC="$TEST_TMP/spec-xs-agy.json"
printf '%s\n' "{\"findings\":$note_finding,\"dispositions\":$note_disp,\"reviewer_verdicts\":[$agy_seat]}" >"$SPEC"
write_case xs-agy "$SPEC" >/dev/null
deliver xs-agy xs-fable.json "[$fable_seat]"
OUT="$(check_case xs-agy --min-families 2 --seat-verdicts "$TEST_TMP/xs-fable.json")"; RC=$?
assert_exit_code "$RC" "0" "imported fable + local agy passes --min-families 2 ($OUT)"
OUT="$(check_case xs-agy --min-families 3 --seat-verdicts "$TEST_TMP/xs-fable.json")"; RC=$?
assert_exit_code "$RC" "1" "imported fable + local agy fails --min-families 3 (only two families)"

# Negative control: both Claude (fable imported + local Claude) never passes, with or without the flag.
SPEC="$TEST_TMP/spec-xs-claude.json"
printf '%s\n' "{\"findings\":$note_finding,\"dispositions\":$note_disp,\"reviewer_verdicts\":[$claude2_seat]}" >"$SPEC"
write_case xs-claude "$SPEC" >/dev/null
deliver xs-claude xs-fable2.json "[$fable_seat]"
OUT="$(check_case xs-claude --min-families 2 --seat-verdicts "$TEST_TMP/xs-fable2.json")"; RC=$?
assert_exit_code "$RC" "1" "imported fable + local Claude fails --min-families 2"
OUT="$(check_case xs-claude --seat-verdicts "$TEST_TMP/xs-fable2.json")"; RC=$?
assert_exit_code "$RC" "1" "imported fable + local Claude fails the default cross-family rule"

# Negative control: only the one non-Claude family, no import, cannot reach 2 families.
OUT="$(check_case xs-agy --min-families 2)"; RC=$?
assert_exit_code "$RC" "1" "local agy alone fails --min-families 2"
