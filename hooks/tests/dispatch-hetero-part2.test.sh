#!/usr/bin/env bash
# suite-timeout-secs: 900
# fast-gate: full-only (heavy part; runs in post-merge-suite, deferred by affected-suites --fast)
# dispatch-hetero.sh integration test, part split out of dispatch-hetero.test.sh so the parts run in parallel (shared fixtures: lib/dispatch-hetero-prelude.sh)
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"
# 9. agy directive carries the ABSOLUTE worktree anchor (v2.25.9 fix).
# agy -p ignores process cwd; without an absolute-path anchor in the prompt it invents a
# scratch project and the worktree is left untouched (no_op). The script must PREPEND
# "Your ABSOLUTE working directory is: <worktree>" so agy edits in place. This stub runs IN
# the worktree (the script cd's there) and asserts the -p prompt names its own PWD.
ANCHOR_OUT="$TEST_TMP/anchor-capture"
STUB_ANCHOR="$TEST_TMP/agy-anchor"
cat > "$STUB_ANCHOR" <<'EOF'
#!/usr/bin/env bash
prompt=""
while [ $# -gt 0 ]; do case "$1" in -p) prompt="$2"; shift 2 ;; *) shift ;; esac; done
if grep -qF "ABSOLUTE working directory is: $PWD" < <(printf '%s' "$prompt"); then
  echo ANCHOR_OK > __ANCHOR_OUT__
else
  echo "ANCHOR_MISSING(pwd=$PWD)" > __ANCHOR_OUT__
fi
echo anchored > anchored.txt
git add anchored.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: anchor"
"$AGY_FIXTURE_HELPER" "anchor fixture"
EOF
sed -i "s#__ANCHOR_OUT__#$ANCHOR_OUT#g" "$STUB_ANCHOR"
chmod +x "$STUB_ANCHOR"
make_agy_stub_versioned "$STUB_ANCHOR"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/anchor --prompt-file "$PROMPT" --agy-bin "$STUB_ANCHOR" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "anchor stub committed → exit 0"
assert_contains "$OUT" '"status": "committed"' "anchor flow committed"
assert_file_exists "$ANCHOR_OUT" "anchor capture file written"
assert_eq "ANCHOR_OK" "$(cat "$ANCHOR_OUT" 2>/dev/null)" "agy directive injects absolute worktree anchor (Your ABSOLUTE working directory is: <wt>)"

# 10. passive capture test: a runner failure that indicates quota exhaustion
# surfaces as engine_unavailable (exit 1) AND records the event in the capability store.
STUB_QUOTA_FAIL="$TEST_TMP/agy-quota-fail"
cat > "$STUB_QUOTA_FAIL" <<'EOF'
#!/usr/bin/env bash
echo "ERROR: OpenAI billing quota exceeded" >&2
exit 123
EOF
chmod +x "$STUB_QUOTA_FAIL"
make_agy_stub_versioned "$STUB_QUOTA_FAIL"

# Override store to a test directory
CAP_TEST_DIR="$TEST_TMP/cap-store-hetero"
export ENGINE_CAPABILITY_DIR="$CAP_TEST_DIR"
rm -rf "$CAP_TEST_DIR"

# --runner agy is REQUIRED: without it, --model "gpt-5.5" auto-routes to codex and
# the agy quota stub is never exercised (the whole point of this case). A non-zero
# agy exit with no commit + quota_exhausted log → engine_unavailable (exit 1);
# passive_capture still records the quota event.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner agy --pin-reason "test fixture" --branch feat/quota-fail --prompt-file "$PROMPT" --agy-bin "$STUB_QUOTA_FAIL" --model "gpt-5.5" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "quota failure exit code remains 1"
assert_contains "$OUT" '"status": "engine_unavailable"' "quota failure status is engine_unavailable"
assert_contains "$OUT" "engine unavailable (quota_exhausted)" "quota failure error names the classification"

# Verify that the event was recorded in the capability store against the exact
# runner/model/effort/endpoint tuple (passive capture now binds effort + endpoint:null).
assert_file_exists "$CAP_TEST_DIR/capability.jsonl" "capability store contains recorded event"
recorded_status="$(node "$REPO_ROOT/scripts/engine-capability-state.js" current \
  --runner agy --model "gpt-5.5" --role implementer --effort xhigh --endpoint @none \
  --store "$CAP_TEST_DIR" | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(0, 'utf8')).capability.quota.status)")"
assert_eq "$recorded_status" "exhausted" "recorded quota status is exhausted"
# Legacy/neighboring lookup without the exact effort must not inherit the observation.
legacy_status="$(node "$REPO_ROOT/scripts/engine-capability-state.js" current \
  --runner agy --model "gpt-5.5" --role implementer --store "$CAP_TEST_DIR" \
  | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(0, 'utf8')).capability.quota.status)")"
assert_neq "$legacy_status" "exhausted" "legacy incomplete observation does not authorize exact-tuple exhaustion"

# 10b. real grok 402 fixture string → engine_unavailable (the BACKLOG gap that
# previously mislabelled HTTP 402 quota death as question_suspected).
STUB_GROK_402="$TEST_TMP/agy-grok-402"
cat > "$STUB_GROK_402" <<'EOF'
#!/usr/bin/env bash
echo "API error (status 402 Payment Required): Grok Build usage balance exhausted" >&2
exit 1
EOF
chmod +x "$STUB_GROK_402"
make_agy_stub_versioned "$STUB_GROK_402"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner agy --pin-reason "test fixture" --branch feat/grok-402 --prompt-file "$PROMPT" --agy-bin "$STUB_GROK_402" --model "gpt-5.5" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "grok 402 fixture exit code is 1"
assert_contains "$OUT" '"status": "engine_unavailable"' "grok 402 fixture status is engine_unavailable"
assert_contains "$OUT" "engine unavailable (quota_exhausted)" "grok 402 error names quota_exhausted"
G402_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
git -C "$SBX" worktree remove --force "$G402_WT" >/dev/null 2>&1 || true

# 11. Omission of --skill-mode defaults to off
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-default --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "default skill mode exit code"
assert_contains "$OUT" '"skill_mode_effective": "off"' "provenance shows off"
assert_contains "$OUT" '"skills_injected": []' "provenance shows empty skills injected"

# 12. --skill-mode prompt with repeatable --skill prepends skill contents.
# NOTE: the capture path is BAKED into the stub (unquoted heredoc expands $TEST_TMP at
# creation time) — the worker runs inside a systemd-run --scope where the test shell's
# $TEST_TMP env var is NOT propagated, so a run-time "$TEST_TMP" would resolve empty.
# Runtime vars ($#, $1, $2, $prompt) are escaped so they expand when the stub runs.
STUB_CAPTURE_PROMPT="$TEST_TMP/agy-capture-prompt"
cat > "$STUB_CAPTURE_PROMPT" <<EOF
#!/usr/bin/env bash
prompt=""; newproject=0
while [ \$# -gt 0 ]; do
  case "\$1" in
    -p) prompt="\$2"; shift 2 ;;
    --new-project) newproject=1; shift ;;
    *) shift ;;
  esac
done
echo "\$prompt" > "$TEST_TMP/captured_prompt.txt"
echo "\$newproject" > "$TEST_TMP/captured_newproject.txt"
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: capture-prompt"
"$AGY_FIXTURE_HELPER" "capture prompt fixture"
exit 0
EOF
chmod +x "$STUB_CAPTURE_PROMPT"
make_agy_stub_versioned "$STUB_CAPTURE_PROMPT"

rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-prompt --prompt-file "$PROMPT" --agy-bin "$STUB_CAPTURE_PROMPT" --skill-mode prompt --skill autopilot:dev-flow 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "skill prompt mode exit code"
assert_contains "$OUT" '"skill_mode_effective": "prompt"' "effective skill mode is prompt"
assert_contains "$OUT" '"skills_injected": ["autopilot:dev-flow"]' "skills injected array matches"
assert_file_exists "$TEST_TMP/captured_prompt.txt" "captured prompt file exists"
assert_contains "$(cat "$TEST_TMP/captured_prompt.txt")" "=== SKILL: autopilot:dev-flow ===" "prompt contains skill delimiter"
assert_contains "$(cat "$TEST_TMP/captured_prompt.txt")" "# Development Flow" "prompt contains skill content (SKILL.md heading)"
assert_contains "$(cat "$TEST_TMP/captured_prompt.txt")" "name: dev-flow" "prompt contains the dev-flow skill frontmatter"
# 11b. agy is launched with --new-project: without it agy resumes a conversation keyed by an
# ancestor path and commits into THAT conversation's repository (308-8f rail probe, reproduced
# 2026-09-13 — autopilot's own main checkout took a stray `probe2` commit from a scratch worktree).
assert_eq "1" "$(cat "$TEST_TMP/captured_newproject.txt")" "agy argv carries --new-project (mechanism behind the worktree anchor)"

# 12a. A sealed bounded campaign without a Mission projection is its own
# authority under a live L6 session marker (supersedes 8d7e61c2, 2026-07-28).
CAMPAIGN_CONTRACT="$TEST_TMP/campaign-boundary.json"
CAMPAIGN_SEAL="$TEST_TMP/campaign-boundary.seal.json"
CAMPAIGN_BASE="$(git -C "$SBX" rev-parse develop)"
CAMPAIGN_REPO_ID="$(node - "$REPO_ROOT" "$SBX" <<'NODE'
const path = require('path');
const [root, repo] = process.argv.slice(2);
const { canonicalRepoIdentity } = require(path.join(root, 'scripts', 'implementation-campaign-check'));
process.stdout.write(canonicalRepoIdentity(repo));
NODE
)"
printf '%s\n' \
  "{\"schema_version\":1,\"ticket\":\"campaign-boundary\",\"profile\":\"poc\",\"mission_grant_ref\":null,\"repo_identity\":\"$CAMPAIGN_REPO_ID\",\"base_sha\":\"$CAMPAIGN_BASE\",\"branch\":\"feat/campaign-boundary\",\"vertical_acceptance\":[\"capture bounded prompt\"],\"allowed_path_prefixes\":[\"ok.txt\"],\"max_changed_files\":2,\"baseline_churn\":10,\"max_growth_ratio\":1.5,\"max_extra_churn\":5,\"max_repair_generations\":2,\"max_wall_seconds\":120,\"verify_cmd\":\"true\",\"rubric_ids\":[\"R1\"]}" \
  > "$CAMPAIGN_CONTRACT"
SEAL_OUT="$(node "$REPO_ROOT/scripts/implementation-campaign-check.js" seal \
  --contract "$CAMPAIGN_CONTRACT" --repo "$SBX" --mission-mode off \
  --out "$CAMPAIGN_SEAL" 2>&1)"; SEAL_EXIT=$?
assert_eq "0" "$SEAL_EXIT" "campaign boundary fixture seals: $SEAL_OUT"
CAMPAIGN_CONTRACT_SHA="$(node -e '
  const crypto = require("crypto");
  const fs = require("fs");
  process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
' "$CAMPAIGN_CONTRACT")"
CAMPAIGN_SESSION_MODE_DIR="$TEST_TMP/campaign-session-mode"
mkdir -p "$CAMPAIGN_SESSION_MODE_DIR"

# A legacy v1 campaign remains admissible outside strict Mission/L5/L6 policy.
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/empty-session-mode" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-boundary --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$CAMPAIGN_CONTRACT_SHA" \
  --campaign-seal "$CAMPAIGN_SEAL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "sealed v1 campaign remains compatible outside strict governance"
assert_file_exists "$TEST_TMP/captured_prompt.txt" \
  "legacy v1 shadow/off campaign still reaches its runner"
git -C "$SBX" branch -D feat/campaign-boundary >/dev/null 2>&1 || true

printf '%s\n' \
  "{\"level\":\"l6\",\"repo_root\":\"$(cd "$SBX" && pwd -P)\",\"started_at\":\"2026-07-28T00:00:00Z\",\"expires_at\":\"2099-01-01T00:00:00Z\"}" \
  > "$CAMPAIGN_SESSION_MODE_DIR/l6.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-boundary --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$CAMPAIGN_CONTRACT_SHA" \
  --campaign-seal "$CAMPAIGN_SEAL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "sealed bounded campaign dispatches under a live L6 marker"
assert_file_exists "$TEST_TMP/captured_prompt.txt" \
  "sealed bounded campaign under live L6 reaches its runner"

# 12b. A contract changed after intake is noted and the dispatch continues.
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-drift --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$(printf '0%.0s' {1..64})" \
  --campaign-seal "$CAMPAIGN_SEAL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "campaign contract digest drift does not abort"
assert_contains "$OUT" "NOTE — campaign contract digest changed after intake" \
  "campaign contract drift prints a NOTE"
assert_file_exists "$TEST_TMP/captured_prompt.txt" \
  "campaign contract drift still reaches its runner"

# 12c. Contract, digest, and intake seal are one inseparable managed boundary.
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-unbound --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "unbound campaign contract exit code"
assert_contains "$OUT" "are required together" \
  "campaign contract without its intake digest and seal fails closed"

# 12d. A self-hashed campaign JSON without the intake seal cannot bypass L6.
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-missing-seal --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$CAMPAIGN_CONTRACT_SHA" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "campaign contract without seal exit code"
assert_contains "$OUT" "--campaign-seal" "missing campaign seal names the required admission input"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "missing campaign seal spawns no runner"

# 12e. A forged seal cannot authorize the campaign leaf.
FORGED_CAMPAIGN_SEAL="$TEST_TMP/campaign-boundary.forged.seal.json"
node - "$CAMPAIGN_SEAL" "$FORGED_CAMPAIGN_SEAL" <<'NODE'
const fs = require('fs');
const [source, target] = process.argv.slice(2);
const seal = JSON.parse(fs.readFileSync(source, 'utf8'));
seal.contract_sha256 = '0'.repeat(64);
fs.writeFileSync(target, `${JSON.stringify(seal)}\n`);
NODE
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-forged-seal --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$CAMPAIGN_CONTRACT_SHA" \
  --campaign-seal "$FORGED_CAMPAIGN_SEAL" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "forged campaign seal exit code"
assert_contains "$OUT" "campaign contract checker failed" \
  "forged campaign seal fails the canonical checker"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "forged campaign seal spawns no runner"

# 12f. The new campaign admission path does not weaken the prompt-only session gate.
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-non-strict --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "non-strict dispatch remains blocked under active L6"
assert_contains "$OUT" "active session-mode=l6 requires a sealed campaign strict projection" \
  "non-strict L6 diagnostic names the required authority"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "bare dispatch under live L6 spawns no runner"

# 12g. A malformed marker in the authoritative namespace fails closed.
MALFORMED_SESSION_MODE_DIR="$TEST_TMP/campaign-session-mode-malformed"
mkdir -p "$MALFORMED_SESSION_MODE_DIR"
printf '%s\n' 'not-json' > "$MALFORMED_SESSION_MODE_DIR/corrupt.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$MALFORMED_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-malformed-marker --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "malformed authoritative session marker fails closed"
assert_contains "$OUT" "authoritative session-mode marker is invalid" \
  "malformed marker rejection names the authoritative namespace"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "malformed marker rejection spawns no runner"

# 12g1. stage-events.json (stage-event.js's dedupe store) shares the marker directory but is not a
# marker (no `level`). It must not fail the gate: the first dispatch after a stage event used to die
# "marker level is invalid" until the sweep removed the file, and the rerun passed.
STAGE_EVENTS_DIR="$TEST_TMP/campaign-session-mode-stage-events"
mkdir -p "$STAGE_EVENTS_DIR"
printf '%s\n' '{"keys":{"T\nreview/qc-fail\nabc":true}}' > "$STAGE_EVENTS_DIR/stage-events.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$STAGE_EVENTS_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-stage-events --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_not_contains "$OUT" "session-mode marker is invalid" "stage-events.json is not read as a session marker"
assert_eq "true" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "a dir holding only stage-events.json still spawns the runner"

# 12g1b. task-fail-keys.json (the fail-line dedupe store before it became .state) left on a host
# made every dispatch after one failure precondition_failed. A leftover copy must not fail the gate.
printf '%s\n' '{"keys":{"T\nrun-1\nconflict":true}}' > "$STAGE_EVENTS_DIR/task-fail-keys.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$STAGE_EVENTS_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-fail-keys --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_not_contains "$OUT" "session-mode marker is invalid" "leftover task-fail-keys.json is not read as a session marker"
assert_eq "true" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "a dir holding a leftover task-fail-keys.json still spawns the runner"
# Every *.json marker glob in the script skips the stage-event stores (the campaign bridge loop did not).
N_GLOB="$(grep -c 'for marker in "\$marker_dir"/\*\.json\|markers=("\$marker_dir"/\*\.json)' "$REAL_SCRIPT")"
N_SKIP="$(grep -c 'in stage-events.json|task-fail-keys.json) continue' "$REAL_SCRIPT")"
assert_eq "$N_SKIP" "$N_GLOB" "every marker glob skips the stage-event stores"

# 12g2-12g4. Several markers: the gate classifies them in one node process and maps the
# results back by position, so each case puts the deciding marker SECOND — an index slip
# would read the first marker's verdict instead. First offender in glob order wins.
multi_marker_dir() {
  local dir="$TEST_TMP/session-mode-multi-$1"
  rm -rf "$dir"; mkdir -p "$dir"
  printf '%s' "$dir"
}
# 12g2. expired marker first, live L6 marker second ⇒ still blocked by the second.
MM_DIR="$(multi_marker_dir active-second)"
node -e 'const fs=require("fs"); const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); m.expires_at=new Date(Date.now()-3600e3).toISOString(); fs.writeFileSync(process.argv[2], JSON.stringify(m));' \
  "$CAMPAIGN_SESSION_MODE_DIR/l6.json" "$MM_DIR/a-expired.json"
cp "$CAMPAIGN_SESSION_MODE_DIR/l6.json" "$MM_DIR/b-live.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$MM_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/multi-marker-active --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "a live marker after an expired one still blocks"
assert_contains "$OUT" "active session-mode=l6 requires a sealed campaign strict projection" \
  "the second marker's ACTIVE verdict is the one reported"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "live second marker spawns no runner"
# 12g3. corrupt marker first, live marker second ⇒ the FIRST offender (invalid) is reported.
MM_DIR="$(multi_marker_dir invalid-first)"
printf '%s\n' 'not-json' > "$MM_DIR/a-corrupt.json"
cp "$CAMPAIGN_SESSION_MODE_DIR/l6.json" "$MM_DIR/b-live.json"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$MM_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/multi-marker-invalid --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "corrupt first marker fails closed"
assert_contains "$OUT" "authoritative session-mode marker is invalid" \
  "first offender in glob order (the corrupt marker) decides"
assert_not_contains "$OUT" "active session-mode=l6" \
  "the later live marker is not reached"
# 12g4. a non-regular '*.json' entry first ⇒ rejected before any marker is trusted.
MM_DIR="$(multi_marker_dir dir-first)"
mkdir -p "$MM_DIR/a-dir.json"
cp "$CAMPAIGN_SESSION_MODE_DIR/l6.json" "$MM_DIR/b-live.json"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$MM_DIR" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/multi-marker-dir --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "non-regular marker entry fails closed"
assert_contains "$OUT" "authoritative session-mode marker is not a regular file" \
  "non-regular entry is named before the live marker is read"

# 12h. Invalid authoritative Mission governance cannot become an implicit off mode.
mkdir -p "$SBX/.claude" "$TEST_TMP/empty-session-mode"
printf '%s\n' '{"mission_convergence":' > "$SBX/.claude/owner-kernel-governance.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/empty-session-mode" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/campaign-invalid-governance --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "invalid authoritative Mission governance fails closed"
assert_contains "$OUT" "authoritative Mission governance is invalid" \
  "Mission admission preserves the governance projection error"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "invalid governance rejection spawns no runner"
rm -f "$SBX/.claude/owner-kernel-governance.json"

# 13. --skill-mode prompt with non-existent skill fails with exit 2
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-nonexistent --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode prompt --skill autopilot:nonexistent 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "nonexistent skill exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "nonexistent skill returns precondition_failed"

# 14. --skill-mode native fails when capability state says unknown/unsupported
CAP_NATIVE_DIR="$TEST_TMP/cap-store-native"
rm -rf "$CAP_NATIVE_DIR"
export ENGINE_CAPABILITY_DIR="$CAP_NATIVE_DIR"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-native-fail --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode native --model "gpt-5.5" --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "unsupported native skill exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "unsupported native skill returns precondition_failed"

# 15. --skill-mode native succeeds when capability state says native is supported
NATIVE_EVENT_JSON='{"schema_version":1,"observed_at":"2026-07-02T00:00:00Z","runner":"agy","model":"gpt-5.5","role":"implementer","runner_version":"v1.0.0","capability":{"quota":{"status":"available","confidence":"high","ttl_seconds":3600,"evidence":"test"},"skill_transport":{"native":"supported","prompt_pack":"supported"}}}'
echo "$NATIVE_EVENT_JSON" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null

OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-native-pass --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode native --model "gpt-5.5" --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "supported native skill exit code"
assert_contains "$OUT" '"skill_mode_effective": "native"' "provenance shows native skill transport"

# 16. --skill-mode auto resolves to native when supported and fresh
FRESH_DATE="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
FRESH_NATIVE_EVENT_JSON="{\"schema_version\":1,\"observed_at\":\"$FRESH_DATE\",\"runner\":\"agy\",\"model\":\"gpt-5.5\",\"role\":\"implementer\",\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"available\",\"confidence\":\"high\",\"ttl_seconds\":3600,\"evidence\":\"test\"},\"skill_transport\":{\"native\":\"supported\",\"prompt_pack\":\"supported\"}}}"
echo "$FRESH_NATIVE_EVENT_JSON" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null

OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-auto-fresh --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode auto --model "gpt-5.5" --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "auto fresh exit code"
assert_contains "$OUT" '"skill_mode_effective": "native"' "auto resolves to native when fresh"

# 17. --skill-mode auto falls back to prompt when native is stale
STALE_DATE="$(node -e 'const d = new Date(); d.setDate(d.getDate() - 2); console.log(d.toISOString())')"
STALE_NATIVE_EVENT_JSON="{\"schema_version\":1,\"observed_at\":\"$STALE_DATE\",\"runner\":\"agy\",\"model\":\"gpt-5.5\",\"role\":\"implementer\",\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"available\",\"confidence\":\"high\",\"ttl_seconds\":3600,\"evidence\":\"test\"},\"skill_transport\":{\"native\":\"supported\",\"prompt_pack\":\"supported\"}}}"
rm -rf "$CAP_NATIVE_DIR"
echo "$STALE_NATIVE_EVENT_JSON" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null

OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-auto-stale --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode auto --model "gpt-5.5" --runner agy --pin-reason "test fixture" --skill autopilot:dev-flow 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "auto stale exit code"
assert_contains "$OUT" '"skill_mode_effective": "prompt"' "auto falls back to prompt when native is stale"

# 18. --skill-mode auto resolves to off when native is stale and no skills given
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-auto-stale-noskill --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode auto --model "gpt-5.5" --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "auto stale noskill exit code"
assert_contains "$OUT" '"skill_mode_effective": "off"' "auto resolves to off when stale and no skills given"

# 19. (P6 F4) auto must judge native freshness on the native event's OWN observed_at, not the
#     aggregate: a STALE native event followed by a FRESH quota-only event must resolve to
#     prompt (native is stale), never native. Without the per-field fix the fresh quota-only
#     event's timestamp would make the stale native signal look fresh.
rm -rf "$CAP_NATIVE_DIR"
F4_STALE="$(node -e 'const d=new Date();d.setDate(d.getDate()-2);console.log(d.toISOString())')"
F4_FRESH="$(node -e 'console.log(new Date().toISOString())')"
echo "{\"schema_version\":1,\"observed_at\":\"$F4_STALE\",\"runner\":\"agy\",\"model\":\"gpt-5.5\",\"role\":\"implementer\",\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"unknown\",\"confidence\":\"low\",\"ttl_seconds\":0,\"evidence\":\"t\"},\"skill_transport\":{\"native\":\"supported\",\"prompt_pack\":\"unknown\"}}}" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null
echo "{\"schema_version\":1,\"observed_at\":\"$F4_FRESH\",\"runner\":\"agy\",\"model\":\"gpt-5.5\",\"role\":\"implementer\",\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"available\",\"confidence\":\"high\",\"ttl_seconds\":3600,\"evidence\":\"t\"}}}" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-auto-f4 --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode auto --model "gpt-5.5" --runner agy --pin-reason "test fixture" --skill autopilot:dev-flow 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "auto F4 exit code"
assert_contains "$OUT" '"skill_mode_effective": "prompt"' "auto reads native_observed_at: a fresh quota-only event does not make a stale native signal look fresh"

# 20. (P6 F3) reject skill names that are bare path segments (. / ..): '/' is blocked but the
#     charset permits '.', so 'skills/..' would escape the skills/<name>/ boundary to repo root.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-dotdot --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode prompt --skill .. 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "reject '..' skill name exit code"
assert_contains "$OUT" "invalid skill name" "'..' skill name rejected"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/skill-dot --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode prompt --skill . 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "reject '.' skill name exit code"

# 21. R1 detach gate falls back to inline when `setsid --help --wait` is unavailable.
# HAVE_SETSID needs --wait in help; the plain fallback still invokes bare `setsid env`
# when setsid exists, so the shim must omit --wait AND exec (a always-exit-1 stub
# makes the worker die with question_suspected). Sibling: dispatch-runner-session-id-scrub.
SETSIDLESS_BIN="$TEST_TMP/no-setsid"
mkdir -p "$SETSIDLESS_BIN"
REAL_SETSID_NOWAIT="$(command -v setsid)"
cat > "$SETSIDLESS_BIN/setsid" <<EOF
#!/usr/bin/env bash
[ "\${1:-}" = "--help" ] && { echo "usage: setsid [options] program"; exit 0; }
exec "$REAL_SETSID_NOWAIT" "\$@"
EOF
chmod +x "$SETSIDLESS_BIN/setsid"
LEDGER_NOSET="$TEST_TMP/no-setsid-ledger/ledger.jsonl"
mkdir -p "$TEST_TMP/no-setsid-ledger"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER_NOSET" >/dev/null
OUT="$(cd "$SBX" && PATH="$SETSIDLESS_BIN:$PATH" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/no-setsid --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --ledger "$LEDGER_NOSET" --run-id rn --stage implement 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (no setsid): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "missing setsid support falls back to inline dispatch"
assert_contains "$OUT" '"status": "committed"' "setsid-unavailable fallback still returns committed outcome"
HB_COUNT="$(grep -c '\"kind\":\"heartbeat\"' "$LEDGER_NOSET" 2>/dev/null)"; HB_COUNT="${HB_COUNT:-0}"
assert_eq "0" "$HB_COUNT" "setsid-unavailable fallback bypasses detach-side heartbeats"
assert_file_absent "${LEDGER_NOSET}.results/rn.implement.result.json" "setsid-unavailable fallback does not emit detached durable result"

# 21a. A detached Grok dispatch must carry the clamped reasoning effort into the
# serialized child. `run_agent` is serialized for the detached rail, so its
# sourced Grok helpers must be serialized too; otherwise command substitution
# yields an empty --reasoning-effort value and Grok exits before a model request.
STUB_GROK_EFFORT="$TEST_TMP/grok-effort"
GROK_EFFORT_CAPTURE="$TEST_TMP/grok-effort.txt"
cat > "$STUB_GROK_EFFORT" <<'EOF'
#!/usr/bin/env bash
# Real grok answers the per-model effort probe (lib/grok-effort.sh) by printing its enum and exiting
# before any session/model request — mirror that, and never record it as a dispatch.
case " $* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2
  exit 1 ;;
esac
effort=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --reasoning-effort) effort="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s' "$effort" > "$GROK_EFFORT_CAPTURE"
[ "$effort" = "high" ] || exit 64
printf 'grok detached effort\n' > grok-effort.txt
EOF
chmod +x "$STUB_GROK_EFFORT"
LEDGER_GROK="$TEST_TMP/grok-detached-ledger/ledger.jsonl"
mkdir -p "$TEST_TMP/grok-detached-ledger"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER_GROK" >/dev/null
OUT="$(cd "$SBX" && env GROK_EFFORT_CAPTURE="$GROK_EFFORT_CAPTURE" DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$STUB_GROK_EFFORT" \
  --branch feat/grok-detached-effort --prompt-file "$PROMPT" --ledger "$LEDGER_GROK" \
  --run-id grok-detached-effort --stage implement 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (detached Grok): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "detached Grok effort path exit code"
assert_contains "$OUT" '"status": "committed"' "detached Grok effort path commits"
assert_file_exists "$GROK_EFFORT_CAPTURE" "detached Grok stub received reasoning effort"
assert_eq "high" "$(cat "$GROK_EFFORT_CAPTURE" 2>/dev/null)" \
  "detached Grok receives the clamped high effort"

# Controller execution discipline: campaign sealed authority treats output.paths as
# authorized create/modify surface (narrow subset of listed outputs is OK).
# Unit contracts without campaign authority still require every output.paths entry.
CTRL_OUTPUT_SEM="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const [root] = process.argv.slice(2);
const src = fs.readFileSync(path.join(root, 'scripts/dispatch-hetero.sh'), 'utf8');
assert.ok(
  src.includes('outside sealed output surface'),
  'campaign authority rejects unauthorized changed paths',
);
assert.ok(
  src.includes('CAMPAIGN_STRICT_AUTHORITY'),
  'campaign authority gate present',
);
assert.ok(
  src.includes('missing from changed files'),
  'legacy unit contract still requires declared outputs',
);
assert.ok(
  src.includes('"boundary": "rejected"') || src.includes('boundary": "rejected"'),
  'boundary_rejected emits parseable boundary field',
);
assert.ok(
  src.includes('mutation_failed": false') || src.includes('mutation_failed": false'),
  'boundary_rejected never fabricates mutation_failed',
);
console.log(JSON.stringify({
  campaign_authorized_surface: true,
  legacy_required_outputs: true,
  boundary_parseable: true,
}));
NODE
)"
assert_exit_code "$?" "0" "controller output-path semantics present in dispatch-hetero"
assert_contains "$CTRL_OUTPUT_SEM" '"campaign_authorized_surface":true' \
  "campaign output surface is authorization not mandatory touch"
assert_contains "$CTRL_OUTPUT_SEM" '"legacy_required_outputs":true' \
  "legacy unit contracts still require declared outputs"
assert_contains "$CTRL_OUTPUT_SEM" '"boundary_parseable":true' \
  "boundary_rejected is parseable first-class"

assert_real_strike_store_untouched
finalize_test
