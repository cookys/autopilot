#!/usr/bin/env bash
# qc-panel-codex-quota-fallback.test.sh — integration tests for runtime codex quota seat substitution
. "$(dirname "$0")/lib.sh"

DRIVER="$REPO_ROOT/scripts/hetero-review-loop.js"
CHECKER="$REPO_ROOT/scripts/check-phase-review-receipt.js"

SCRATCH_REPO="$TEST_TMP/repo"
mkdir -p "$SCRATCH_REPO/scripts"
(
  cd "$SCRATCH_REPO"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"
  echo "base line" > app.js
  git add app.js
  git commit -q -m "base"
)
PHASE_BASE=$(git -C "$SCRATCH_REPO" rev-parse HEAD)
(
  cd "$SCRATCH_REPO"
  git checkout -q -b work
  echo "feature line" >> app.js
  git add app.js
  git commit -q -m "feat: add feature line"
)

cp "$REPO_ROOT/scripts/check-redispatch-prompt.sh" "$SCRATCH_REPO/scripts/check-redispatch-prompt.sh"
chmod +x "$SCRATCH_REPO/scripts/check-redispatch-prompt.sh"
cp "$REPO_ROOT/scripts/check-dispatch-suppression.sh" "$SCRATCH_REPO/scripts/check-dispatch-suppression.sh"
chmod +x "$SCRATCH_REPO/scripts/check-dispatch-suppression.sh"

# Isolated config and capability store (no real operator config or paid calls)
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/config.json"
echo '{}' > "$AUTOPILOT_CONFIG_FILE"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-store"
mkdir -p "$ENGINE_CAPABILITY_DIR"

STUB_DISPATCH="$TEST_TMP/stub-dispatch-review.sh"
cat << 'STUB_EOF' > "$STUB_DISPATCH"
#!/usr/bin/env bash
RUNNER=""
MODEL=""
EFFORT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --runner) RUNNER="$2"; shift 2 ;;
    --model)  MODEL="$2"; shift 2 ;;
    --effort) EFFORT="$2"; shift 2 ;;
    *) shift ;;
  esac
done

if [ -n "${CALL_LOG:-}" ]; then
  printf 'seat=%s runner=%s model=%s effort=%s\n' "${STUB_SEAT_ID:-}" "$RUNNER" "$MODEL" "$EFFORT" >> "$CALL_LOG"
fi

if [ "$RUNNER" = "codex" ] && [ "$MODEL" != "gpt-6.1-terra" ]; then
  case "${CODEX_FAIL_MODE:-quota}" in
    quota)
      printf '{"runner":"codex","model":"%s","status":"no_verdict","verdict":null,"findings":"","no_finding_proof":null,"raw_log":null,"error":"You'\''ve hit your usage limit. Please try again later.","usage":null}\n' "$MODEL"
      exit 1
      ;;
    http429)
      printf '{"runner":"codex","model":"%s","status":"no_verdict","verdict":null,"findings":"","no_finding_proof":null,"raw_log":null,"error":"HTTP 429 Too Many Requests: rate limit reached","usage":null}\n' "$MODEL"
      exit 1
      ;;
    non_quota)
      printf '{"runner":"codex","model":"%s","status":"no_verdict","verdict":null,"findings":"","no_finding_proof":null,"raw_log":null,"error":"seat_idle_timeout: reviewer produced no output","usage":null}\n' "$MODEL"
      exit 1
      ;;
  esac
fi

if [ "${TERRA_FAIL:-0}" = "1" ] && [ "$MODEL" = "gpt-6.1-terra" ]; then
  printf '{"runner":"%s","model":"%s","status":"no_verdict","verdict":null,"findings":"","no_finding_proof":null,"raw_log":null,"error":"HTTP 429 Too Many Requests","usage":null}\n' "$RUNNER" "$MODEL"
  exit 1
fi

if [ "${AGY_FAIL_MODE:-}" = "empty" ] && [ "$RUNNER" = "agy" ]; then
  printf '{"runner":"agy","model":"%s","status":"no_verdict","verdict":null,"findings":"","no_finding_proof":null,"raw_log":null,"error":"","usage":null}\n' "$MODEL"
  exit 1
fi
if [ "${AGY_FAIL_MODE:-}" = "auth" ] && [ "$RUNNER" = "agy" ]; then
  printf '{"runner":"agy","model":"%s","status":"no_verdict","verdict":null,"findings":"","no_finding_proof":null,"raw_log":null,"error":"HTTP 401 Unauthorized: invalid API key","usage":null}\n' "$MODEL"
  exit 1
fi
if [ "${CN_GATE_FAIL:-0}" = "1" ] && [ "$RUNNER" = "kimi" ]; then
  printf '{"runner":"kimi","model":"%s","status":"no_verdict","verdict":null,"findings":"","no_finding_proof":null,"raw_log":null,"error":"cn_model_dispatch_barred moonshot restricted_operator_not_public_source (01M7E2A1, d-1dfcf757)","usage":null}\n' "$MODEL"
  exit 1
fi

if [ "${SUBSTITUTE_FAIL:-0}" = "1" ] && { [ "$RUNNER" = "grok" ] || [ "$RUNNER" = "agy" ]; }; then
  printf '{"runner":"%s","model":"%s","status":"no_verdict","verdict":null,"findings":"","no_finding_proof":null,"raw_log":null,"error":"HTTP 429 Too Many Requests","usage":null}\n' "$RUNNER" "$MODEL"
  exit 1
fi

printf '{"runner":"%s","model":"%s","status":"reviewed","verdict":"SHIP-AS-IS","findings":"","no_finding_proof":"checked=app.js; evidence=feature line clean; conclusion=safe","raw_log":null,"error":null,"usage":null}\n' "$RUNNER" "$MODEL"
exit 0
STUB_EOF
chmod +x "$STUB_DISPATCH"
export AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$STUB_DISPATCH"

EMPTY_DISP="$TEST_TMP/empty-dispositions.json"
echo '{"schema_version":1,"phase":"p1","generation":1,"findings":[]}' > "$EMPTY_DISP"

# ─── Case 1: codex quota error -> grok-4.7@grok (effort high) substitutes once, Chinese line emitted, receipt validates ───
LEDGER1="$TEST_TMP/ledger1"
CALL_LOG1="$TEST_TMP/calls1.log"
: > "$CALL_LOG1"
C1_STDERR="$TEST_TMP/c1.stderr"
C1_STDOUT=$(CALL_LOG="$CALL_LOG1" CODEX_FAIL_MODE=quota node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER1" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-5.6-sol/max@codex,claude-fable-5-1/high@claude-native" 2>"$C1_STDERR"); C1_RC=$?
assert_exit_code "$C1_RC" "0" "case 1: collect exits 0 when substitute succeeds"
assert_contains "$(cat "$C1_STDERR")" "codex 額度用完，由 grok-4.7@grok 代打" "case 1: collect stderr carries verbatim Traditional Chinese notice"
assert_contains "$C1_STDOUT" "codex 額度用完，由 grok-4.7@grok 代打" "case 1: collect stdout summary carries verbatim notice"
assert_contains "$C1_STDOUT" '"reason": "quota_exhausted"' "case 1: machine-readable summary records quota_exhausted reason"
assert_contains "$(cat "$CALL_LOG1")" "seat=s0 runner=codex model=gpt-5.6-sol effort=max" "case 1: original codex seat ran first"
assert_contains "$(cat "$CALL_LOG1")" "seat=s0 runner=grok model=grok-4.7 effort=high" "case 1: grok-4.7@grok ran with effort high"

# Verify seat-s0.json and chain.json record original_seat, substitute, and reason
SEAT0_JSON=$(cat "$LEDGER1/review-p1/g1/seat-s0.json")
assert_contains "$SEAT0_JSON" '"engine": "gpt-5.6-sol"' "case 1: seat-s0.json records original_seat engine"
assert_contains "$SEAT0_JSON" '"engine": "grok-4.7"' "case 1: seat-s0.json records substitute engine"
assert_contains "$SEAT0_JSON" '"reason": "quota_exhausted"' "case 1: seat-s0.json records reason"

F1_STDERR="$TEST_TMP/f1.stderr"
F1_STDOUT=$(node "$DRIVER" finalize \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER1" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --dispositions "$EMPTY_DISP" 2>"$F1_STDERR"); F1_RC=$?
assert_exit_code "$F1_RC" "0" "case 1: finalize exits 0"
assert_contains "$(cat "$F1_STDERR")" "codex 額度用完，由 grok-4.7@grok 代打" "case 1: finalize stderr carries verbatim notice"
assert_contains "$F1_STDOUT" '"verdict": "SHIP-AS-IS"' "case 1: finalize verdict is SHIP-AS-IS"
assert_contains "$(cat "$LEDGER1/receipt-p1.json")" "codex 額度用完，由 grok-4.7@grok 代打" "case 1: receipt-p1.json carries verbatim notice"

CHK1_OUT=$(node "$CHECKER" --repo-root "$SCRATCH_REPO" --ledger "$LEDGER1" --phase p1 --branch work --phase-base "$PHASE_BASE" 2>&1); CHK1_RC=$?
assert_exit_code "$CHK1_RC" "0" "case 1: check-phase-review-receipt validates substituted receipt"

# ─── Case 2: implementer is grok-4.7 (xai) -> skips grok-4.7@grok, substitutes gpt-6.1-terra@codex (effort high) ───
LEDGER2="$TEST_TMP/ledger2"
CALL_LOG2="$TEST_TMP/calls2.log"
: > "$CALL_LOG2"
C2_STDERR="$TEST_TMP/c2.stderr"
C2_STDOUT=$(CALL_LOG="$CALL_LOG2" CODEX_FAIL_MODE=http429 node "$DRIVER" collect \
  --implementer-engine grok-4.7 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER2" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-5.6-sol/max@codex,claude-fable-5-1/high@claude-native" 2>"$C2_STDERR"); C2_RC=$?
assert_exit_code "$C2_RC" "0" "case 2: collect exits 0 via second substitute when implementer is xai"
assert_not_contains "$(cat "$CALL_LOG2")" "runner=grok" "case 2: grok substitute skipped due to implementer family"
assert_contains "$(cat "$CALL_LOG2")" "seat=s0 runner=codex model=gpt-6.1-terra effort=high" "case 2: gpt-6.1-terra@codex ran with effort high"
assert_contains "$(cat "$C2_STDERR")" "codex 額度用完，由 gpt-6.1-terra@codex 代打" "case 2: stderr carries gpt-6.1-terra@codex notice"
assert_contains "$C2_STDOUT" '"reason": "rate_limited"' "case 2: summary records rate_limited reason for HTTP 429"

# ─── Case 3: another panel seat already xai in 2-seat panel -> skips grok-4.7@grok, uses gpt-6.1-terra@codex ───
LEDGER3="$TEST_TMP/ledger3"
CALL_LOG3="$TEST_TMP/calls3.log"
: > "$CALL_LOG3"
C3_STDERR="$TEST_TMP/c3.stderr"
C3_STDOUT=$(CALL_LOG="$CALL_LOG3" CODEX_FAIL_MODE=quota node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER3" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-5.6-sol/max@codex,grok-4.6/high@grok" 2>"$C3_STDERR"); C3_RC=$?
assert_exit_code "$C3_RC" "0" "case 3: collect exits 0 via terra substitute when xai already in 2-seat panel"
assert_not_contains "$(cat "$CALL_LOG3")" "seat=s0 runner=grok" "case 3: s0 did not substitute to grok when s1 is already xai"
assert_contains "$(cat "$CALL_LOG3")" "seat=s0 runner=codex model=gpt-6.1-terra effort=high" "case 3: s0 substituted to gpt-6.1-terra@codex"
assert_contains "$(cat "$C3_STDERR")" "codex 額度用完，由 gpt-6.1-terra@codex 代打" "case 3: stderr carries gpt-6.1-terra@codex notice"

# ─── Case 4: CN-gate refusal -> NO substitution; idle-timeout no_verdict DOES substitute ───
LEDGER4="$TEST_TMP/ledger4"
CALL_LOG4="$TEST_TMP/calls4.log"
: > "$CALL_LOG4"
C4_OUT=$(CALL_LOG="$CALL_LOG4" CN_GATE_FAIL=1 node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER4" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "kimi-code/kimi-for-coding/high@kimi,claude-fable-5-1/high@claude-native" 2>&1); C4_RC=$?
assert_exit_code "$C4_RC" "1" "case 4: CN-gate refusal still exits 1 (seat_gap)"
assert_not_contains "$C4_OUT" "代打" "case 4: CN-gate refusal emits no substitution notice"
assert_not_contains "$(cat "$CALL_LOG4")" "runner=grok" "case 4: CN-gate refusal does not invoke grok substitute"
assert_not_contains "$(cat "$CALL_LOG4")" "model=gpt-6.1-terra" "case 4: CN-gate refusal does not invoke terra substitute"

LEDGER4B="$TEST_TMP/ledger4b"
CALL_LOG4B="$TEST_TMP/calls4b.log"
: > "$CALL_LOG4B"
C4B_OUT=$(CALL_LOG="$CALL_LOG4B" CODEX_FAIL_MODE=non_quota node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER4B" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-5.6-sol/max@codex,claude-fable-5-1/high@claude-native" 2>&1); C4B_RC=$?
assert_exit_code "$C4B_RC" "0" "case 4: idle-timeout no_verdict substitutes and collect exits 0"
assert_contains "$(cat "$CALL_LOG4B")" "seat=s0 runner=grok model=grok-4.7 effort=high" "case 4: idle-timeout no_verdict invokes grok substitute"

# ─── Case 5: first substitute fails -> cascade to terra (case B shape) ───
LEDGER5="$TEST_TMP/ledger5"
CALL_LOG5="$TEST_TMP/calls5.log"
: > "$CALL_LOG5"
C5_OUT=$(CALL_LOG="$CALL_LOG5" CODEX_FAIL_MODE=quota SUBSTITUTE_FAIL=1 node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER5" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-5.6-sol/max@codex,claude-fable-5-1/high@claude-native" 2>&1); C5_RC=$?
assert_exit_code "$C5_RC" "0" "case 5: grok substitute failure cascades to terra and exits 0"
assert_contains "$(cat "$CALL_LOG5")" "seat=s0 runner=grok model=grok-4.7 effort=high" "case 5: first eligible substitute ran"
assert_contains "$(cat "$CALL_LOG5")" "seat=s0 runner=codex model=gpt-6.1-terra effort=high" "case 5: cascades to gpt-6.1-terra@codex after grok fails"

# ─── Negative control: mutant with empty qc_panel.codex_quota_substitutes blocks substitution on Case 1 shape ───
EMPTY_SUB_CFG="$TEST_TMP/empty-sub-config.json"
echo '{"qc_panel":{"codex_quota_substitutes":[]}}' > "$EMPTY_SUB_CFG"
LEDGER_NC="$TEST_TMP/ledger-nc"
NC_OUT=$(AUTOPILOT_CONFIG_FILE="$EMPTY_SUB_CFG" CODEX_FAIL_MODE=quota node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER_NC" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-5.6-sol/max@codex,claude-fable-5-1/high@claude-native" 2>&1); NC_RC=$?
assert_exit_code "$NC_RC" "1" "negative control: disabling substitutes turns codex quota failure red (seat_gap)"
assert_contains "$(cat "$LEDGER_NC/review-p1/chain.json")" '"reason": "seat_gap"' "negative control: empty substitute table records seat_gap"

# ─── Case A: astra quota -> grok-4.7@grok, finalize SHIP-AS-IS, receipt checker green ───
LEDGER_A="$TEST_TMP/ledgerA"
CALL_LOG_A="$TEST_TMP/callsA.log"
: > "$CALL_LOG_A"
CA_STDERR="$TEST_TMP/cA.stderr"
CA_STDOUT=$(CALL_LOG="$CALL_LOG_A" CODEX_FAIL_MODE=quota node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER_A" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-6-astra/max@codex,claude-fable-5-1/high@claude-native" 2>"$CA_STDERR"); CA_RC=$?
assert_exit_code "$CA_RC" "0" "case A: collect exits 0 when astra quota substitutes"
assert_contains "$(cat "$CALL_LOG_A")" "seat=s0 runner=codex model=gpt-6-astra effort=max" "case A: original astra seat ran first"
assert_contains "$(cat "$CALL_LOG_A")" "seat=s0 runner=grok model=grok-4.7 effort=high" "case A: grok-4.7@grok ran after astra"
CA_CALLS=$(tr '\n' '|' < "$CALL_LOG_A")
assert_contains "$CA_CALLS" "model=gpt-6-astra" "case A: CALL_LOG names astra"
# order: astra line appears before grok line
CA_ASTRA_LINE=$(grep -n 'model=gpt-6-astra' "$CALL_LOG_A" | head -n1 | cut -d: -f1)
CA_GROK_LINE=$(grep -n 'model=grok-4.7' "$CALL_LOG_A" | head -n1 | cut -d: -f1)
[ -n "$CA_ASTRA_LINE" ] && [ -n "$CA_GROK_LINE" ] && [ "$CA_ASTRA_LINE" -lt "$CA_GROK_LINE" ]; CA_ORDER_RC=$?
assert_exit_code "$CA_ORDER_RC" "0" "case A: CALL_LOG order is original seat then grok-4.7@grok"
assert_contains "$(cat "$LEDGER_A/review-p1/g1/seat-s0.json")" '"substitution"' "case A: seat json records substitution"
FA_STDOUT=$(node "$DRIVER" finalize \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER_A" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --dispositions "$EMPTY_DISP" 2>"$TEST_TMP/fA.stderr"); FA_RC=$?
assert_exit_code "$FA_RC" "0" "case A: finalize exits 0"
assert_contains "$FA_STDOUT" '"verdict": "SHIP-AS-IS"' "case A: finalize verdict is SHIP-AS-IS"
CHKA_OUT=$(node "$CHECKER" --repo-root "$SCRATCH_REPO" --ledger "$LEDGER_A" --phase p1 --branch work --phase-base "$PHASE_BASE" 2>&1); CHKA_RC=$?
assert_exit_code "$CHKA_RC" "0" "case A: check-phase-review-receipt validates substituted receipt"

# ─── Case B: astra quota, grok also quota -> terra reviews, attempts length 2 ───
LEDGER_B="$TEST_TMP/ledgerB"
CALL_LOG_B="$TEST_TMP/callsB.log"
: > "$CALL_LOG_B"
CB_STDOUT=$(CALL_LOG="$CALL_LOG_B" CODEX_FAIL_MODE=quota SUBSTITUTE_FAIL=1 node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER_B" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-6-astra/max@codex,claude-fable-5-1/high@claude-native" 2>"$TEST_TMP/cB.stderr"); CB_RC=$?
assert_exit_code "$CB_RC" "0" "case B: collect exits 0 after terra substitution"
CB_GROK_LINE=$(grep -n 'model=grok-4.7' "$CALL_LOG_B" | head -n1 | cut -d: -f1)
CB_TERRA_LINE=$(grep -n 'model=gpt-6.1-terra' "$CALL_LOG_B" | head -n1 | cut -d: -f1)
[ -n "$CB_GROK_LINE" ] && [ -n "$CB_TERRA_LINE" ] && [ "$CB_GROK_LINE" -lt "$CB_TERRA_LINE" ]; CB_ORDER_RC=$?
assert_exit_code "$CB_ORDER_RC" "0" "case B: CALL_LOG shows grok then gpt-6.1-terra@codex"
CB_ATTEMPTS=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log((j.substitution&&j.substitution.attempts||[]).length)' "$LEDGER_B/review-p1/g1/seat-s0.json")
assert_eq "$CB_ATTEMPTS" "2" "case B: substitution.attempts has two entries"

# ─── Case C: panel already has grok -> skip grok, terra substitutes ───
LEDGER_C="$TEST_TMP/ledgerC"
CALL_LOG_C="$TEST_TMP/callsC.log"
: > "$CALL_LOG_C"
CC_STDOUT=$(CALL_LOG="$CALL_LOG_C" CODEX_FAIL_MODE=quota node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER_C" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-6-astra/max@codex,grok-4.6/high@grok" 2>"$TEST_TMP/cC.stderr"); CC_RC=$?
assert_exit_code "$CC_RC" "0" "case C: collect exits 0 via terra when grok already seated"
assert_not_contains "$(cat "$CALL_LOG_C")" "seat=s0 runner=grok" "case C: s0 did not substitute to grok"
assert_contains "$(cat "$CALL_LOG_C")" "seat=s0 runner=codex model=gpt-6.1-terra effort=high" "case C: s0 substituted to gpt-6.1-terra@codex"

# ─── Case D: non-codex agy no_verdict (empty) and 401 both substitute ───
LEDGER_D1="$TEST_TMP/ledgerD1"
CALL_LOG_D1="$TEST_TMP/callsD1.log"
: > "$CALL_LOG_D1"
CD1_STDOUT=$(CALL_LOG="$CALL_LOG_D1" AGY_FAIL_MODE=empty node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER_D1" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gemini-4-carbon-high/high@agy,claude-fable-5-1/high@claude-native" 2>"$TEST_TMP/cD1.stderr"); CD1_RC=$?
assert_exit_code "$CD1_RC" "0" "case D: agy empty no_verdict substitutes and exits 0"
assert_contains "$(cat "$CALL_LOG_D1")" "seat=s0 runner=grok model=grok-4.7 effort=high" "case D: agy empty failure invokes grok substitute"

LEDGER_D2="$TEST_TMP/ledgerD2"
CALL_LOG_D2="$TEST_TMP/callsD2.log"
: > "$CALL_LOG_D2"
CD2_STDOUT=$(CALL_LOG="$CALL_LOG_D2" AGY_FAIL_MODE=auth node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER_D2" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gemini-4-carbon-high/high@agy,claude-fable-5-1/high@claude-native" 2>"$TEST_TMP/cD2.stderr"); CD2_RC=$?
assert_exit_code "$CD2_RC" "0" "case D: agy 401 substitutes and exits 0"
assert_contains "$(cat "$CALL_LOG_D2")" "seat=s0 runner=grok model=grok-4.7 effort=high" "case D: agy 401 invokes grok substitute"

# ─── Case E: every candidate fails -> exit 1, seat_gap, attempts = candidate count ───
LEDGER_E="$TEST_TMP/ledgerE"
CALL_LOG_E="$TEST_TMP/callsE.log"
: > "$CALL_LOG_E"
CE_STDOUT=$(CALL_LOG="$CALL_LOG_E" CODEX_FAIL_MODE=quota SUBSTITUTE_FAIL=1 TERRA_FAIL=1 node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER_E" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-6-astra/max@codex,claude-fable-5-1/high@claude-native" 2>"$TEST_TMP/cE.stderr"); CE_RC=$?
assert_exit_code "$CE_RC" "1" "case E: all substitutes failing exits 1"
assert_contains "$(cat "$LEDGER_E/review-p1/chain.json")" '"reason": "seat_gap"' "case E: chain records seat_gap"
CE_ATTEMPTS=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log((j.substitution&&j.substitution.attempts||[]).length)' "$LEDGER_E/review-p1/g1/seat-s0.json")
assert_eq "$CE_ATTEMPTS" "2" "case E: attempts count equals candidate list length"

# ─── Negative control: empty substitutes on case A shape ───
LEDGER_NCA="$TEST_TMP/ledger-ncA"
NCA_OUT=$(AUTOPILOT_CONFIG_FILE="$EMPTY_SUB_CFG" CODEX_FAIL_MODE=quota node "$DRIVER" collect \
  --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER_NCA" \
  --phase p1 \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-6-astra/max@codex,claude-fable-5-1/high@claude-native" 2>&1); NCA_RC=$?
assert_exit_code "$NCA_RC" "1" "negative control: empty substitutes on case A exits 1"
assert_contains "$(cat "$LEDGER_NCA/review-p1/chain.json")" '"reason": "seat_gap"' "negative control: case A empty substitutes records seat_gap"

# ─── Negative control: mutant restores codex-only single substitute; A/B/C/D must go red ───
MUT_DIR="$TEST_TMP/mut-driver"
mkdir -p "$MUT_DIR"
ln -s "$REPO_ROOT/scripts/lib" "$MUT_DIR/lib"
# Other requires from hetero-review-loop.js sit next to lib/.
for dep in engine-capability-state.js; do
  ln -s "$REPO_ROOT/scripts/$dep" "$MUT_DIR/$dep"
done
node -e '
  const fs = require("fs");
  const src = fs.readFileSync(process.argv[1], "utf8");
  const from = "    if (!res || !res.seat || res.status === '\''reviewed'\'') {";
  const to = "    if (!res || !res.seat || res.seat.runner !== '\''codex'\'' || res.status === '\''reviewed'\'') {";
  if (src.split(from).length !== 2) { console.error("MUTATION TARGET 1 NOT UNIQUE"); process.exit(3); }
  let out = src.replace(from, to);
  const from2 = "    const gapFailure = codexFallback.classifySeatGapFailure({";
  const to2 = "    const gapFailure = codexFallback.classifyCodexQuotaFailure({";
  if (out.split(from2).length !== 2) { console.error("MUTATION TARGET 2 NOT UNIQUE"); process.exit(3); }
  out = out.replace(from2, to2);
  const from3 = "    const candidates = codexFallback.listCodexQuotaSubstitutes({";
  const to3 = "    const candidates = [codexFallback.selectCodexQuotaSubstitute({";
  if (out.split(from3).length !== 2) { console.error("MUTATION TARGET 3 NOT UNIQUE"); process.exit(3); }
  out = out.replace(from3, to3);
  const from4 = "      allowSameFamily: Boolean(flags['\''allow-same-family'\'']),\n    });\n    if (!candidates.length) continue;";
  const to4 = "      allowSameFamily: Boolean(flags['\''allow-same-family'\'']),\n    })].filter(Boolean);\n    if (!candidates.length) continue;";
  if (out.split(from4).length !== 2) { console.error("MUTATION TARGET 4 NOT UNIQUE"); process.exit(3); }
  out = out.replace(from4, to4);
  fs.writeFileSync(process.argv[2], out);
' "$DRIVER" "$MUT_DIR/hetero-review-loop.js" || fail "mutation setup failed"
MUT_DRIVER="$MUT_DIR/hetero-review-loop.js"
# Mutant needs sibling scripts the driver resolves via __dirname for dispatch default; tests set AUTOPILOT_DISPATCH_REVIEW_SCRIPT.
MUTA_RC=0
CALL_LOG="$TEST_TMP/calls-mutA.log" CODEX_FAIL_MODE=quota node "$MUT_DRIVER" collect \
  --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$TEST_TMP/ledger-mutA" \
  --phase p1 --generation 1 --branch work --phase-base "$PHASE_BASE" \
  --seats "gpt-6-astra/max@codex,claude-fable-5-1/high@claude-native" >"$TEST_TMP/mutA.out" 2>"$TEST_TMP/mutA.err" || MUTA_RC=$?
# Case A still succeeds on mutant because astra is codex quota and first substitute is grok.
# Cases that the old logic cannot satisfy: B (cascade), C (grok already seated -> terra), D (agy).
MUTB_RC=0
CALL_LOG="$TEST_TMP/calls-mutB.log" CODEX_FAIL_MODE=quota SUBSTITUTE_FAIL=1 node "$MUT_DRIVER" collect \
  --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$TEST_TMP/ledger-mutB" \
  --phase p1 --generation 1 --branch work --phase-base "$PHASE_BASE" \
  --seats "gpt-6-astra/max@codex,claude-fable-5-1/high@claude-native" >"$TEST_TMP/mutB.out" 2>"$TEST_TMP/mutB.err" || MUTB_RC=$?
assert_exit_code "$MUTB_RC" "1" "negative control: mutant single-substitute cannot cascade B"
# Old single-pick walked to the next eligible row; with the new default that next row is terra,
# so case C would stay green. Pin the mutant table to the first row only: grok already seated
# then leaves no substitute, which is the pre-cascade failure shape.
MUT_C_CFG="$TEST_TMP/mut-c-config.json"
echo '{"qc_panel":{"codex_quota_substitutes":["grok-4.7/high@grok"]}}' > "$MUT_C_CFG"
MUTC_RC=0
AUTOPILOT_CONFIG_FILE="$MUT_C_CFG" CALL_LOG="$TEST_TMP/calls-mutC.log" CODEX_FAIL_MODE=quota node "$MUT_DRIVER" collect \
  --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$TEST_TMP/ledger-mutC" \
  --phase p1 --generation 1 --branch work --phase-base "$PHASE_BASE" \
  --seats "gpt-6-astra/max@codex,grok-4.6/high@grok" >"$TEST_TMP/mutC.out" 2>"$TEST_TMP/mutC.err" || MUTC_RC=$?
assert_exit_code "$MUTC_RC" "1" "negative control: mutant cannot pick terra when grok already seated"
MUTD_RC=0
CALL_LOG="$TEST_TMP/calls-mutD.log" AGY_FAIL_MODE=auth node "$MUT_DRIVER" collect \
  --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$TEST_TMP/ledger-mutD" \
  --phase p1 --generation 1 --branch work --phase-base "$PHASE_BASE" \
  --seats "gemini-4-carbon-high/high@agy,claude-fable-5-1/high@claude-native" >"$TEST_TMP/mutD.out" 2>"$TEST_TMP/mutD.err" || MUTD_RC=$?
assert_exit_code "$MUTD_RC" "1" "negative control: mutant ignores non-codex 401"
MUT_OUT=$(cat "$TEST_TMP/mutB.err" "$TEST_TMP/mutC.err" "$TEST_TMP/mutD.err")
assert_neq "$MUT_OUT" "" "negative control: mutant reruns produce non-empty output"

finalize_test
