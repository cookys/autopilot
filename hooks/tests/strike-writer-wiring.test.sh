# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# hooks/tests/strike-writer-wiring.test.sh
#
# Proves scripts/dispatch-hetero.sh's classify_outcome() actually CALLS the
# seat-scoped no-confidence strike writer (seat_strike_capture / writer id
# `dispatch_hetero_failclosed`, references/strike-decay.md) — not merely that
# the function is defined. Per references/evidence-discipline.md §1: "a
# module with no caller is indistinguishable from a module never written, and
# its own unit tests pass in both cases. Only an end-to-end run separates
# them."
#
# Test strategy (documented, not silently substituted):
#   - Tests 1, 2, 7 drive the REAL scripts/dispatch-hetero.sh CLI end-to-end
#     against a stub `agy`, exactly like hooks/tests/dispatch-hetero.test.sh.
#     Test 2 is the mandatory delete-the-wiring negative control.
#   - Tests 3-6, 8, 10 extract the REAL `_hetero_runner_token` /
#     `seat_strike_capture` function bodies verbatim out of the shipped
#     scripts/dispatch-hetero.sh (via sed range, not a reimplementation) and
#     invoke seat_strike_capture directly with the OUTCOME_* env vars
#     classify_outcome would have set, isolated per scenario. This is the
#     same code, just without paying full worktree/agy-stub scaffolding cost
#     per branch — legitimate because tests 1 and 2 already prove the CALL
#     SITE inside classify_outcome is real and load-bearing.
#   - Test 9 snapshots the REAL ~/.autopilot/engine-capability/strikes.jsonl
#     before/after the whole suite and asserts it never changed.

set -uo pipefail
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_STRIKE_WRITER 2>/dev/null || true

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT/scripts/dispatch-hetero.sh"
PASS=0; FAIL=0
TESTDIR="$(mktemp -d)"
export ENGINE_CAPABILITY_DIR="$TESTDIR"
SBX="$(mktemp -d)"
PROMPT="$(mktemp)"
trap 'chmod -R u+rwx "$TESTDIR" 2>/dev/null || true; rm -rf "$TESTDIR" "$SBX" "$PROMPT"; cleanup_test_tmp' EXIT

ok()  { PASS=$((PASS+1)); printf 'PASS: %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL: %s\n' "$1"; }

strike_count() {
  local f="$1"
  node -e '
    const fs = require("fs");
    const f = process.argv[1];
    if (!fs.existsSync(f)) { process.stdout.write("0"); process.exit(0); }
    const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
    process.stdout.write(String(lines.length));
  ' "$f"
}
strike_field() { # file field [line_index_from_end, default last]
  local f="$1" field="$2" idx="${3:-1}"
  node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
    const row = JSON.parse(lines[lines.length - Number(process.argv[3])]);
    process.stdout.write(String(row[process.argv[2]]));
  ' "$f" "$field" "$idx"
}

# ---------------------------------------------------------------------------
# 9a. Snapshot the REAL store BEFORE anything runs (landing assertion, §9).
# ---------------------------------------------------------------------------
REAL_STRIKES="$HOME/.autopilot/engine-capability/strikes.jsonl"
REAL_BEFORE_EXISTS=0; REAL_BEFORE_SIZE=0
if [ -f "$REAL_STRIKES" ]; then
  REAL_BEFORE_EXISTS=1
  REAL_BEFORE_SIZE="$(wc -c < "$REAL_STRIKES" | tr -d ' ')"
fi

# ---------------------------------------------------------------------------
# Sandbox git repo + agy stub builder (mirrors hooks/tests/dispatch-hetero.test.sh)
# ---------------------------------------------------------------------------
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
echo "create ok.txt" > "$PROMPT"

# D2 capability-claim precondition resolves its receipt relative to the running
# script's OWN SELF_DIR (scripts/../docs/...). Test 2 below runs a copy of the
# whole scripts/ tree from a different parent directory (so the copy's own
# lib/*.sh siblings still resolve) — pin the receipt to the real repo's file
# explicitly so that copy doesn't fail this unrelated precondition before ever
# reaching classify_outcome.
export AUTOPILOT_PLATFORM_CAPABILITY_RECEIPT="$ROOT/docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json"

make_agy_stub_versioned() {
  local stub="$1"
  local implementation="${stub}.agy-implementation"
  mv "$stub" "$implementation"
  cat > "$stub" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then
  printf '1.1.10\n'
  exit 0
fi
if [ "${1:-}" = "models" ]; then
  # Model inventory is part of the minimum contract: the built-in --model default is an agy
  # *alias*, so every --model-less dispatch resolves it here. A fixture that answers `models`
  # needs a different inventory sets AGY_STUB_MODELS (delegating to the implementation is NOT an
  # option: these stubs commit files and print fixture JSON for every argv shape).
  # Two columns on purpose — real `agy models` prints "<id><TAB><Display Name>", and an id-only
  # fixture is exactly what hid the whole-line alias-matching bug until 2026-09-02.
  if [ -n "${AGY_STUB_MODELS:-}" ]; then
    printf '%s\n' "$AGY_STUB_MODELS"
    exit 0
  fi
  printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'
  printf 'gemini-3.7-flash-medium\tGemini 3.7 Flash (Medium)\n'
  printf 'gemini-3.7-flash-low\tGemini 3.7 Flash (Low)\n'
  exit 0
fi
exec "${0}.agy-implementation" "$@"
STUB
  chmod +x "$stub"
}

# Fail-closed stub: commits cleanly, then exits non-zero → OUTCOME_STATUS=failure
# (post-dispatcher_called fail-closed; cause_class maps to "ambiguous").
STUB_FAIL="$(mktemp)"
cat > "$STUB_FAIL" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: committed then errored"
exit 3
EOF
chmod +x "$STUB_FAIL"
make_agy_stub_versioned "$STUB_FAIL"

# =========================================================================
# 1. End-to-end: real fail-closed dispatch lands a strike row.
# =========================================================================
E2E1_DIR="$TESTDIR/e2e-1"
mkdir -p "$E2E1_DIR"
OUT1="$(cd "$SBX" && "$SCRIPT" --branch feat/strike-e2e-1 --prompt-file "$PROMPT" \
  --agy-bin "$STUB_FAIL" --model "strike-engine-1" --runner agy --store "$E2E1_DIR" 2>&1)"
EXIT1=$?
WT1="$(printf '%s' "$OUT1" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
[ "$EXIT1" = "1" ] && ok "1: dispatch exit code is 1 (failure)" || bad "1: dispatch exit code is 1 (failure), got $EXIT1"
[ -n "$(printf '%s' "$OUT1" | grep -o '"status": "failure"')" ] && ok "1: status is failure" || bad "1: status is failure"

STRIKES1="$E2E1_DIR/strikes.jsonl"
if [ -f "$STRIKES1" ]; then
  ok "1: strikes.jsonl created under the isolated store"
  [ "$(strike_count "$STRIKES1")" = "1" ] && ok "1: exactly one strike row" || bad "1: exactly one strike row (got $(strike_count "$STRIKES1"))"
  [ "$(strike_field "$STRIKES1" writer)" = "dispatch_hetero_failclosed" ] && ok "1: writer=dispatch_hetero_failclosed" || bad "1: writer field wrong: $(strike_field "$STRIKES1" writer)"
  [ "$(strike_field "$STRIKES1" engine)" = "strike-engine-1" ] && ok "1: engine field" || bad "1: engine field wrong: $(strike_field "$STRIKES1" engine)"
  [ "$(strike_field "$STRIKES1" runner)" = "agy" ] && ok "1: runner field" || bad "1: runner field wrong: $(strike_field "$STRIKES1" runner)"
  [ "$(strike_field "$STRIKES1" role)" = "implementer" ] && ok "1: role field" || bad "1: role field wrong: $(strike_field "$STRIKES1" role)"
  [ "$(strike_field "$STRIKES1" class)" = "ordinary_strike" ] && ok "1: class=ordinary_strike" || bad "1: class field wrong: $(strike_field "$STRIKES1" class)"
  SHA1="$(strike_field "$STRIKES1" artifact_sha256)"
  grep -qE '^[0-9a-f]{64}$' < <(printf '%s' "$SHA1") && ok "1: artifact_sha256 is a real 64-hex digest" || bad "1: artifact_sha256 malformed: $SHA1"
  RECEIPT1="$(strike_field "$STRIKES1" receipt_ref)"
  [ -n "$RECEIPT1" ] && [ "$RECEIPT1" != "undefined" ] && ok "1: receipt_ref non-empty" || bad "1: receipt_ref empty/missing"
else
  bad "1: strikes.jsonl created under the isolated store"
  bad "1: exactly one strike row"
  bad "1: writer field"
  bad "1: engine field"
  bad "1: runner field"
  bad "1: role field"
  bad "1: class=ordinary_strike"
  bad "1: artifact_sha256 is a real 64-hex digest"
  bad "1: receipt_ref non-empty"
fi
[ -n "$WT1" ] && git -C "$SBX" worktree remove --force "$WT1" >/dev/null 2>&1 || true

# =========================================================================
# 2. THE DELETE-THE-WIRING NEGATIVE CONTROL (mandatory).
#    Copy dispatch-hetero.sh, mechanically remove the seat_strike_capture
#    CALL (not the function) from classify_outcome, run the SAME scenario,
#    assert no strike lands. Then re-run the unmodified script and assert
#    one DOES land.
# =========================================================================
# dispatch-hetero.sh is not self-contained: it resolves scripts/lib/*.sh
# siblings AND repo-relative paths (../src/engine/work-order.js,
# ../docs/projects/_archive/.../platform-capabilities.json) off its OWN
# SELF_DIR. A copy dropped in an unrelated tmp dir cannot see any of that
# and dies on an unrelated precondition before ever reaching
# classify_outcome — which would make this negative control vacuous (it
# must fail on the ACTUAL removed call, not on a missing-sibling error).
# So the mutated copy is placed IN PLACE as a scratch sibling of the real
# script (dotfile-prefixed, git-ignorable, always removed by the trap below
# even on failure) — this is the ONLY way its own relative resolution
# matches production. It is never left behind: STRICT FILE OWNERSHIP still
# holds for what this session leaves in the working tree.
UNWIRED_SCRIPT="$ROOT/scripts/.strike-writer-wiring-unwired-test.sh"
rm -f "$UNWIRED_SCRIPT"
trap 'rm -f "$UNWIRED_SCRIPT"; chmod -R u+rwx "$TESTDIR" 2>/dev/null || true; rm -rf "$TESTDIR" "$SBX" "$PROMPT"; cleanup_test_tmp' EXIT
cp "$SCRIPT" "$UNWIRED_SCRIPT"
chmod +x "$UNWIRED_SCRIPT"
# The call site is a single standalone line "  seat_strike_capture" right
# before classify_outcome's closing brace — NOT the function definition line
# "seat_strike_capture() {". Verify uniqueness before mutating, so this test
# fails loudly instead of silently no-op'ing if the call site's shape ever
# changes.
CALL_SITE_COUNT="$(grep -c '^  seat_strike_capture$' "$SCRIPT")"
if [ "$CALL_SITE_COUNT" = "1" ]; then
  ok "2: exactly one seat_strike_capture call site found to remove"
else
  bad "2: expected exactly one '  seat_strike_capture' call line, found $CALL_SITE_COUNT — negative control cannot proceed reliably"
fi
sed -i '/^  seat_strike_capture$/d' "$UNWIRED_SCRIPT"
if grep -q '^  seat_strike_capture$' "$UNWIRED_SCRIPT"; then
  bad "2: call site still present in the mutated copy (sed removal failed)"
else
  ok "2: call site removed from the mutated copy (function definition left intact)"
fi
grep -q '^seat_strike_capture() {' "$UNWIRED_SCRIPT" && ok "2: seat_strike_capture FUNCTION definition still present (only the call was cut)" \
  || bad "2: function definition was accidentally removed too — negative control invalid"

E2E2_UNWIRED_DIR="$TESTDIR/e2e-2-unwired"
E2E2_WIRED_DIR="$TESTDIR/e2e-2-wired"
mkdir -p "$E2E2_UNWIRED_DIR" "$E2E2_WIRED_DIR"

echo "=== delete-the-wiring negative control: UNWIRED copy run ==="
OUT2_UNWIRED="$(cd "$SBX" && "$UNWIRED_SCRIPT" --branch feat/strike-e2e-2-unwired --prompt-file "$PROMPT" \
  --agy-bin "$STUB_FAIL" --model "strike-engine-1" --runner agy --store "$E2E2_UNWIRED_DIR" 2>&1)"
EXIT2_UNWIRED=$?
echo "$OUT2_UNWIRED"
echo "exit=$EXIT2_UNWIRED"
WT2U="$(printf '%s' "$OUT2_UNWIRED" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
[ -n "$WT2U" ] && git -C "$SBX" worktree remove --force "$WT2U" >/dev/null 2>&1 || true

echo "=== delete-the-wiring negative control: WIRED (unmodified) run ==="
OUT2_WIRED="$(cd "$SBX" && "$SCRIPT" --branch feat/strike-e2e-2-wired --prompt-file "$PROMPT" \
  --agy-bin "$STUB_FAIL" --model "strike-engine-1" --runner agy --store "$E2E2_WIRED_DIR" 2>&1)"
EXIT2_WIRED=$?
echo "$OUT2_WIRED"
echo "exit=$EXIT2_WIRED"
WT2W="$(printf '%s' "$OUT2_WIRED" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
[ -n "$WT2W" ] && git -C "$SBX" worktree remove --force "$WT2W" >/dev/null 2>&1 || true

[ "$EXIT2_UNWIRED" = "1" ] && ok "2: unwired run still classifies as failure/exit 1 (only the strike write is cut)" \
  || bad "2: unwired run exit code changed ($EXIT2_UNWIRED) — mutation touched more than the call site"
if [ -f "$E2E2_UNWIRED_DIR/strikes.jsonl" ]; then
  bad "2: strike row LANDED with the wiring removed — negative control failed to detect the removal"
else
  ok "2: NO strike row with the wiring removed (deleting the call turns this red, as required)"
fi
if [ -f "$E2E2_WIRED_DIR/strikes.jsonl" ] && [ "$(strike_count "$E2E2_WIRED_DIR/strikes.jsonl")" = "1" ]; then
  ok "2: exactly one strike row with the unmodified (wired) script"
else
  bad "2: expected exactly one strike row with the unmodified script"
fi

# =========================================================================
# Extracted-function harness for tests 3-6, 8, 10 (see header comment).
# =========================================================================
FN_FRAGMENT="$TESTDIR/strike-fns.sh"
{
  sed -n '/^_hetero_runner_token() {/,/^}/p' "$SCRIPT"
  echo
  # seat_strike_capture's engine_unavailable branch (BLOCKER 3 fix) calls
  # _is_engine_unavailable() to re-derive the exclusion from AGENT_EXIT alone —
  # extract it too, verbatim, or the unit-style scenarios below would silently
  # run against a shell "command not found" no-op instead of the real predicate.
  sed -n '/^_is_engine_unavailable() {/,/^}/p' "$SCRIPT"
  echo
  sed -n '/^STRIKE_DETECTOR_VERSION=/p' "$SCRIPT"
  echo
  sed -n '/^seat_strike_capture() {/,/^}/p' "$SCRIPT"
} > "$FN_FRAGMENT"
FRAGMENT_LINES="$(wc -l < "$FN_FRAGMENT" | tr -d ' ')"
if [ "$FRAGMENT_LINES" -ge 20 ] && grep -q 'seat_strike_capture' "$FN_FRAGMENT" && grep -q '_hetero_runner_token' "$FN_FRAGMENT" && grep -q '_is_engine_unavailable' "$FN_FRAGMENT"; then
  ok "setup: extracted the real seat_strike_capture/_hetero_runner_token/_is_engine_unavailable bodies ($FRAGMENT_LINES lines)"
else
  bad "setup: function extraction from dispatch-hetero.sh looks empty/wrong ($FRAGMENT_LINES lines) — unit-style tests below are not trustworthy"
fi
# shellcheck disable=SC1090
. "$FN_FRAGMENT"

SELF_DIR="$ROOT/scripts"

# run_scenario STORE_DIR OUTCOME_STATUS DISPATCHER_CALLED RUN_ID [STRIKE_WRITER_ENV] [AGENT_EXIT] [LOG_TEXT]
# AGENT_EXIT feeds seat_strike_capture's BLOCKER-3 re-derivation (classify-error
# --exit-code alone) — a real host-observed exit code, independent of LOG_TEXT.
# LOG_TEXT only ever reached classify-error upstream, in passive_capture/
# classify_outcome (which set OUTCOME_STATUS before seat_strike_capture runs); it
# is written to $logf here purely for readability of the fixture, and is NOT
# reclassified by seat_strike_capture itself — it only reads OUTCOME_STATUS and
# AGENT_EXIT, per the fix.
run_scenario() {
  local store="$1" status="$2" dcalled="$3" run_id="$4" writer_env="${5:-on}" agent_exit="${6:-0}" log_text="${7:-}"
  mkdir -p "$store"
  local logf="$store/agent.log"
  if [ -n "$log_text" ]; then
    printf '%s\n' "$log_text" > "$logf"
  else
    printf 'fixture agent log for scenario %s (status=%s)\n' "$run_id" "$status" > "$logf"
  fi
  (
    SELF_DIR="$ROOT/scripts"
    MODEL="strike-engine-1"
    IS_CODEX=0; IS_GROK=0; IS_CCSHIM=0; IS_PI=0
    OUTCOME_STATUS="$status"
    OUTCOME_DISPATCHER_CALLED="$dcalled"
    OUTCOME_COMMIT=""; OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT=""; OUTCOME_ERR="unit-test scenario"
    LOG="$logf"
    AGENT_EXIT="$agent_exit"
    DISPATCH_RUN_ID="$run_id"
    BASE_SHA="0000000000000000000000000000000000base"
    HEAD_SHA="1111111111111111111111111111111111head"
    ENGINE_CAPABILITY_DIR="$store"
    AUTOPILOT_STRIKE_WRITER="$writer_env"
    seat_strike_capture
  )
}

# --- 3a. Host-corroborated exclusion: engine_unavailable status BACKED BY a real
#     host-observed exit code (429, engine-capability-state.js's own exit-code map)
#     appends NO strike — this remains a legitimate external-cause exclusion.
D3A="$TESTDIR/unit-3a-engine-unavailable-host-corroborated"
run_scenario "$D3A" "engine_unavailable" 1 "run-3a" "on" 429
if [ -f "$D3A/strikes.jsonl" ]; then
  bad "3a: engine_unavailable with host-corroborated exit code 429 appended a strike (must stay excluded)"
else
  ok "3a: engine_unavailable with host-corroborated exit code 429 appends NO strike"
fi

# --- 3b. BLOCKER 3 fix: engine_unavailable status derived ONLY from the engine's
#     OWN LOG TEXT ("rate limit reached...") but backed by an ORDINARY host exit
#     code (no transport signal in the exit code itself) must NOT be excluded — a
#     runner is never trusted to label its own failure "transport" (ADR-0001,
#     strike-decay.md). It accrues as ordinary_strike, cause_class: ambiguous.
#     Reproduces the review's exact repro:
#       printf 'I could not finish. Note for the operator: rate limit reached on
#       the upstream provider.' | classify-error --exit-code 3 => rate_limited
#       (text-derived) => OUTCOME_STATUS=engine_unavailable upstream, but
#       classify-error --exit-code 3 ALONE (no text) => unknown => not excluded.
D3B="$TESTDIR/unit-3b-engine-unavailable-text-only"
run_scenario "$D3B" "engine_unavailable" 1 "run-3b" "on" 3 \
  "I could not finish. Note for the operator: rate limit reached on the upstream provider."
if [ -f "$D3B/strikes.jsonl" ]; then
  ok "3b: engine_unavailable derived only from LOG TEXT (ordinary exit code 3) DOES accrue a strike"
  [ "$(strike_field "$D3B/strikes.jsonl" cause_class)" = "ambiguous" ] \
    && ok "3b: cause_class is ambiguous (diagnostic only, not exclusionary)" \
    || bad "3b: cause_class wrong: $(strike_field "$D3B/strikes.jsonl" cause_class)"
  [ "$(strike_field "$D3B/strikes.jsonl" class)" = "ordinary_strike" ] \
    && ok "3b: class is ordinary_strike" \
    || bad "3b: class wrong: $(strike_field "$D3B/strikes.jsonl" class)"
else
  bad "3b: engine_unavailable derived only from LOG TEXT did not accrue a strike — the measured subject can still suppress its own strike with prose"
  bad "3b: cause_class is ambiguous"
  bad "3b: class is ordinary_strike"
fi

# --- 4. Pre-dispatch abort: OUTCOME_DISPATCHER_CALLED=0 appends NO strike. ---
D4="$TESTDIR/unit-4-predispatch-abort"
# status is deliberately "failure" (which WOULD strike) to prove the
# dispatcher_called=0 guard is checked independently of OUTCOME_STATUS.
run_scenario "$D4" "failure" 0 "run-4"
if [ -f "$D4/strikes.jsonl" ]; then
  bad "4: dispatcher_called=0 appended a strike (nothing was routed — must be excluded)"
else
  ok "4: OUTCOME_DISPATCHER_CALLED=0 appends NO strike (pre-dispatch host abort)"
fi

# --- 5. Success appends nothing. ---
D5="$TESTDIR/unit-5-success"
run_scenario "$D5" "committed" 1 "run-5"
if [ -f "$D5/strikes.jsonl" ]; then
  bad "5: a successful (committed) outcome appended a strike"
else
  ok "5: success (committed) appends nothing"
fi
D5B="$TESTDIR/unit-5b-noop"
run_scenario "$D5B" "no_op" 1 "run-5b"
[ -f "$D5B/strikes.jsonl" ] && bad "5b: no_op appended a strike" || ok "5b: no_op appends nothing"
D5C="$TESTDIR/unit-5c-question"
run_scenario "$D5C" "question_suspected" 1 "run-5c"
[ -f "$D5C/strikes.jsonl" ] && bad "5c: question_suspected appended a strike" || ok "5c: question_suspected appends nothing"

# --- 6. Dedup: same root incident twice ⇒ exactly ONE line. ---
D6="$TESTDIR/unit-6-dedup"
run_scenario "$D6" "failure" 1 "run-6-same-incident"
run_scenario "$D6" "failure" 1 "run-6-same-incident"
if [ -f "$D6/strikes.jsonl" ]; then
  [ "$(strike_count "$D6/strikes.jsonl")" = "1" ] && ok "6: two appends of the same root incident dedup to exactly one line" \
    || bad "6: expected exactly one line after dedup, got $(strike_count "$D6/strikes.jsonl")"
else
  bad "6: dedup scenario produced no strike row at all (expected exactly one)"
fi
# Distinct incident (different DISPATCH_RUN_ID) must NOT collide with the above.
run_scenario "$D6" "failure" 1 "run-6-different-incident"
[ -f "$D6/strikes.jsonl" ] && [ "$(strike_count "$D6/strikes.jsonl")" = "2" ] \
  && ok "6b: a genuinely different root incident is NOT collapsed by dedup" \
  || bad "6b: expected 2 rows after a distinct incident, got $(strike_count "$D6/strikes.jsonl" 2>/dev/null || echo missing)"

# --- 8. Escape hatch: AUTOPILOT_STRIKE_WRITER=off appends nothing. ---
D8="$TESTDIR/unit-8-escape-hatch"
run_scenario "$D8" "failure" 1 "run-8" "off"
if [ -f "$D8/strikes.jsonl" ]; then
  bad "8: AUTOPILOT_STRIKE_WRITER=off still wrote a strike"
else
  ok "8: AUTOPILOT_STRIKE_WRITER=off appends nothing (operator escape hatch)"
fi
# Sanity: the SAME scenario with the escape hatch off (default 'on') DOES strike,
# proving 8's absence is the flag, not a broken scenario.
D8B="$TESTDIR/unit-8b-control"
run_scenario "$D8B" "failure" 1 "run-8b" "on"
[ -f "$D8B/strikes.jsonl" ] && ok "8b: control (writer=on) appends a strike, confirming 8 is the flag's effect" \
  || bad "8b: control (writer=on) unexpectedly appended nothing"

# --- 10. Replay fixture: agy envelope corruption (2026-08) ⇒ ordinary_strike,
#     cause_class runner_delivery, and it STILL ACCRUES (not excluded). ---
D10="$TESTDIR/unit-10-envelope-corruption"
run_scenario "$D10" "no_verdict" 1 "run-10-envelope-corruption"
if [ -f "$D10/strikes.jsonl" ]; then
  ok "10: envelope-corruption-shaped outcome (no_verdict) DOES accrue a strike"
  [ "$(strike_field "$D10/strikes.jsonl" cause_class)" = "runner_delivery" ] \
    && ok "10: cause_class is runner_delivery (diagnostic, not exclusionary)" \
    || bad "10: cause_class wrong: $(strike_field "$D10/strikes.jsonl" cause_class)"
  [ "$(strike_field "$D10/strikes.jsonl" class)" = "ordinary_strike" ] \
    && ok "10: class is ordinary_strike (dispatch-hetero never emits critical_reexam_trigger)" \
    || bad "10: class wrong: $(strike_field "$D10/strikes.jsonl" class)"
else
  bad "10: envelope-corruption-shaped outcome (no_verdict) did not accrue a strike"
  bad "10: cause_class is runner_delivery"
  bad "10: class is ordinary_strike"
fi

# =========================================================================
# 7. Fail-soft: unwritable store never changes exit code or stdout.
# =========================================================================
E7_WRITABLE_DIR="$TESTDIR/e2e-7-writable"
E7_UNWRITABLE_DIR="$TESTDIR/e2e-7-unwritable"
mkdir -p "$E7_WRITABLE_DIR" "$E7_UNWRITABLE_DIR"

OUT7_WRITABLE="$(cd "$SBX" && "$SCRIPT" --branch feat/strike-e2e-7-writable --prompt-file "$PROMPT" \
  --agy-bin "$STUB_FAIL" --model "strike-engine-1" --runner agy --store "$E7_WRITABLE_DIR" \
  --run-id strike-e2e-7-fixed-run-id 2>/dev/null)"
EXIT7_WRITABLE=$?
WT7W="$(printf '%s' "$OUT7_WRITABLE" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
[ -n "$WT7W" ] && git -C "$SBX" worktree remove --force "$WT7W" >/dev/null 2>&1 || true

chmod 000 "$E7_UNWRITABLE_DIR"
OUT7_UNWRITABLE="$(cd "$SBX" && "$SCRIPT" --branch feat/strike-e2e-7-unwritable --prompt-file "$PROMPT" \
  --agy-bin "$STUB_FAIL" --model "strike-engine-1" --runner agy --store "$E7_UNWRITABLE_DIR" \
  --run-id strike-e2e-7-fixed-run-id 2>/dev/null)"
EXIT7_UNWRITABLE=$?
chmod 700 "$E7_UNWRITABLE_DIR"
WT7U="$(printf '%s' "$OUT7_UNWRITABLE" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
[ -n "$WT7U" ] && git -C "$SBX" worktree remove --force "$WT7U" >/dev/null 2>&1 || true

[ "$EXIT7_WRITABLE" = "$EXIT7_UNWRITABLE" ] && ok "7: exit code identical, writable vs unwritable store ($EXIT7_WRITABLE)" \
  || bad "7: exit code differs — writable=$EXIT7_WRITABLE unwritable=$EXIT7_UNWRITABLE"

# Normalize the fields that are inherently per-run (mktemp log path, worktree
# path, branch name — two different branch names were used deliberately so
# reusing one branch's leftover worktree/failure state can't contaminate the
# other run — the fresh commit sha each run produces, and wall-clock
# seconds). Everything else must match exactly.
normalize() {
  sed -E \
    -e 's#"agent_log": "[^"]*"#"agent_log": "<LOG>"#' \
    -e 's#"worktree": "[^"]*"#"worktree": "<WT>"#' \
    -e 's#"branch": "[^"]*"#"branch": "<BRANCH>"#' \
    -e 's#"commit": "[^"]*"#"commit": "<COMMIT>"#' \
    -e 's#"wall_secs": [0-9]+#"wall_secs": <N>#'
}
NORM7_WRITABLE="$(printf '%s' "$OUT7_WRITABLE" | normalize)"
NORM7_UNWRITABLE="$(printf '%s' "$OUT7_UNWRITABLE" | normalize)"
if [ "$NORM7_WRITABLE" = "$NORM7_UNWRITABLE" ]; then
  ok "7: stdout byte-identical after normalizing only the inherently per-run mktemp/branch/wall_secs fields"
else
  bad "7: stdout diverged beyond the normalized per-run fields"
  echo "  writable:   $NORM7_WRITABLE"
  echo "  unwritable: $NORM7_UNWRITABLE"
fi

[ -f "$E7_WRITABLE_DIR/strikes.jsonl" ] && ok "7: strike landed in the writable store" \
  || bad "7: expected a strike in the writable store"
if [ -f "$E7_UNWRITABLE_DIR/strikes.jsonl" ]; then
  bad "7: a strike row landed despite the unwritable store (should have failed soft with nothing written)"
else
  ok "7: no strike row under the unwritable store — write failed soft, dispatch outcome unaffected"
fi

# =========================================================================
# 9b. Landing assertion: the REAL ~/.autopilot/engine-capability/strikes.jsonl
#     was NOT created or grown by anything in this suite.
# =========================================================================
REAL_AFTER_EXISTS=0; REAL_AFTER_SIZE=0
if [ -f "$REAL_STRIKES" ]; then
  REAL_AFTER_EXISTS=1
  REAL_AFTER_SIZE="$(wc -c < "$REAL_STRIKES" | tr -d ' ')"
fi
if [ "$REAL_BEFORE_EXISTS" = "$REAL_AFTER_EXISTS" ] && [ "$REAL_BEFORE_SIZE" = "$REAL_AFTER_SIZE" ]; then
  ok "9: real ~/.autopilot/engine-capability/strikes.jsonl untouched (exists=$REAL_AFTER_EXISTS size=$REAL_AFTER_SIZE)"
else
  bad "9: real ~/.autopilot/engine-capability/strikes.jsonl CHANGED — before(exists=$REAL_BEFORE_EXISTS,size=$REAL_BEFORE_SIZE) after(exists=$REAL_AFTER_EXISTS,size=$REAL_AFTER_SIZE)"
fi

# =========================================================================
# 11. FINDING 6 (2026-08-22 review repair) — AUTOPILOT_STRIKE_WRITER=off must be
#     LOUD, not a silent kill-switch. End-to-end, real script, real manifest
#     sidecar (never this script's own stdout/exit code — those stay unchanged,
#     asserted below).
# =========================================================================
E11_MANIFEST_DIR="$TESTDIR/e2e-11-manifests"
E11_OFF_STORE="$TESTDIR/e2e-11-off-store"
E11_ON_STORE="$TESTDIR/e2e-11-on-store"
mkdir -p "$E11_MANIFEST_DIR" "$E11_OFF_STORE" "$E11_ON_STORE"

manifest_field() { # manifest_dir run_id field
  local mf="$1/${2}.manifest.json"
  [ -f "$mf" ] || { echo "__missing__"; return; }
  node -e '
    const fs = require("fs");
    let d;
    try { d = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch (e) { process.stdout.write("__unparseable__"); process.exit(0); }
    const v = d[process.argv[2]];
    process.stdout.write(v === undefined ? "__absent__" : String(v));
  ' "$mf" "$3"
}

# 11a: hatch OFF + a fail-closed outcome ⇒ NO strike row, but the manifest
# DOES carry the suppression marker naming the seat. AUTOPILOT_DISPATCH_RUNS_DIR
# must be set on the WRITING invocation (write_manifest reads it at run time),
# not just on the later read.
OUT11_OFF="$(cd "$SBX" && AUTOPILOT_DISPATCH_RUNS_DIR="$E11_MANIFEST_DIR" AUTOPILOT_STRIKE_WRITER=off "$SCRIPT" --branch feat/strike-e2e-11-off --prompt-file "$PROMPT" \
  --agy-bin "$STUB_FAIL" --model "strike-engine-1" --runner agy --store "$E11_OFF_STORE" \
  --run-id strike-e2e-11-off-run 2>&1)"
EXIT11_OFF=$?
WT11OFF="$(printf '%s' "$OUT11_OFF" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
[ -n "$WT11OFF" ] && git -C "$SBX" worktree remove --force "$WT11OFF" >/dev/null 2>&1 || true

if [ -f "$E11_OFF_STORE/strikes.jsonl" ]; then
  bad "11a: AUTOPILOT_STRIKE_WRITER=off still wrote a strike row (hatch not honored)"
else
  ok "11a: AUTOPILOT_STRIKE_WRITER=off writes NO strike row"
fi

SUPP_FLAG="$(manifest_field "$E11_MANIFEST_DIR" "strike-e2e-11-off-run" strike_writer_suppressed)"
SUPP_SEAT="$(manifest_field "$E11_MANIFEST_DIR" "strike-e2e-11-off-run" strike_writer_suppressed_seat)"
[ "$SUPP_FLAG" = "true" ] \
  && ok "11c: hatch OFF stamps strike_writer_suppressed:true into the manifest sidecar" \
  || bad "11c: strike_writer_suppressed=$SUPP_FLAG (expected true) — suppression is silent"
[ "$SUPP_SEAT" = "strike-engine-1/agy/implementer" ] \
  && ok "11d: manifest names the suppressed seat (strike-engine-1/agy/implementer)" \
  || bad "11d: strike_writer_suppressed_seat=$SUPP_SEAT (expected strike-engine-1/agy/implementer)"

# 11b: same scenario, hatch ON (default) ⇒ one strike row lands, and the
# manifest carries NO suppression marker at all (field absent, not false).
OUT11_ON="$(cd "$SBX" && AUTOPILOT_DISPATCH_RUNS_DIR="$E11_MANIFEST_DIR" "$SCRIPT" --branch feat/strike-e2e-11-on --prompt-file "$PROMPT" \
  --agy-bin "$STUB_FAIL" --model "strike-engine-1" --runner agy --store "$E11_ON_STORE" \
  --run-id strike-e2e-11-on-run 2>&1)"
EXIT11_ON=$?
WT11ON="$(printf '%s' "$OUT11_ON" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
[ -n "$WT11ON" ] && git -C "$SBX" worktree remove --force "$WT11ON" >/dev/null 2>&1 || true

[ -f "$E11_ON_STORE/strikes.jsonl" ] && [ "$(strike_count "$E11_ON_STORE/strikes.jsonl")" = "1" ] \
  && ok "11b: hatch ON (default) writes exactly one strike row (control)" \
  || bad "11b: expected exactly one strike row with the hatch on, got $([ -f "$E11_ON_STORE/strikes.jsonl" ] && strike_count "$E11_ON_STORE/strikes.jsonl" || echo missing)"

ON_SUPP_FLAG="$(manifest_field "$E11_MANIFEST_DIR" "strike-e2e-11-on-run" strike_writer_suppressed)"
[ "$ON_SUPP_FLAG" = "__absent__" ] \
  && ok "11e: hatch ON (default) — manifest has NO strike_writer_suppressed field at all" \
  || bad "11e: strike_writer_suppressed field present/wrong with hatch on: $ON_SUPP_FLAG"

# 11f: the hatch's suppression NEVER changes this script's own exit code —
# same fail-closed exit (1) as the wired-on control, only the strike write differs.
[ "$EXIT11_OFF" = "$EXIT11_ON" ] \
  && ok "11f: exit code identical regardless of the hatch (off=$EXIT11_OFF on=$EXIT11_ON)" \
  || bad "11f: exit code differs by hatch state — off=$EXIT11_OFF on=$EXIT11_ON"

# =========================================================================
printf '\n%s: %d passed, %d failed\n' "strike-writer-wiring" "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
exit 0
