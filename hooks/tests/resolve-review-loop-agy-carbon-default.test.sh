#!/usr/bin/env bash
# The agy reviewer default (the gemini-flash alias) resolves to the fleet model pool's
# reviewer default (gemini-4-neon-high). The forced cloud-fallback policy is carbon-seat
# behaviour only: a neon reviewer with an empty reviewer_cloud_fallback_rung keeps it
# empty (null) and an empty reviewer_on_engine_unavailable stays empty (follows the
# global on_engine_unavailable, default cloud-fallback). An explicitly spelled
# gemini-4-carbon-* reviewer is renamed to its live id and, with no written retreat,
# retreats to a seat of another family (see resolve-review-loop-agy-carbon-policy.test.sh).
# The roster loop reviewer stays the local qwen and its rung is gemini-4-hydrogen-high/high@agy
# (never codex). The roster qc google seat is neon-high.
. "$(dirname "$0")/lib.sh"

unset REVIEW_LOOP_CONFIG_OVERRIDE ENGINE_CAPABILITY_DIR ENGINE_CAPABILITY_FILE ENGINE_SCORECARD_DIR AUTOPILOT_QUALIFICATION_OVERRIDE
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/no-topology.json"

SCRIPT="$REPO_ROOT/scripts/resolve-review-loop.sh"

jget() {
  node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=d[process.argv[1]];process.stdout.write(v===undefined?"":(typeof v==="string"?v:JSON.stringify(v)));' "$1"
}

CFG="$TEST_TMP/agy-reviewer.md"
cat > "$CFG" <<'EOF'
- override: reviewer | until 2099-01-01 | agy carbon default
- reviewer_engine: gemini-flash
- reviewer_runner: agy
- reviewer_effort: high
EOF
OUT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$CFG" bash "$SCRIPT" 2>"$TEST_TMP/agy.err")"
RC=$?
assert_eq "$RC" "0" "agy reviewer default resolves (exit 0)"
assert_eq "$(printf '%s' "$OUT" | jget reviewer_engine)" "gemini-4-neon-high" \
  "agy reviewer default (gemini-flash) resolves to neon-high"
assert_eq "$(printf '%s' "$OUT" | jget reviewer_runner)" "agy" "runner stays agy"
assert_eq "$(printf '%s' "$OUT" | jget reviewer_effort)" "high" "effort stays high"
assert_eq "$(printf '%s' "$OUT" | jget reviewer_cloud_fallback_rung)" "null" \
  "empty rung stays null: the same-tier fill is carbon-seat behaviour only"
assert_eq "$(printf '%s' "$OUT" | jget reviewer_on_engine_unavailable)" "" \
  "empty reviewer policy stays empty and follows the global on_engine_unavailable"
assert_eq "$(printf '%s' "$OUT" | jget on_engine_unavailable)" "cloud-fallback" \
  "global on_engine_unavailable defaults to cloud-fallback"

# An explicit rung is not replaced. A different-family rung still passes the family check.
KEEP="$TEST_TMP/agy-reviewer-keep.md"
cat > "$KEEP" <<'EOF'
- override: reviewer | until 2099-01-01 | keep an explicit rung
- reviewer_engine: gemini-flash
- reviewer_runner: agy
- reviewer_effort: high
- reviewer_cloud_fallback_rung: gpt-6.1-sol/high@codex
- reviewer_on_engine_unavailable: cloud-fallback
EOF
KEEP_OUT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$KEEP" bash "$SCRIPT" 2>"$TEST_TMP/keep.err")"
KEEP_RC=$?
assert_eq "$KEEP_RC" "0" "explicit rung still resolves"
assert_eq "$(printf '%s' "$KEEP_OUT" | jget reviewer_engine)" "gemini-4-neon-high" \
  "alias still normalizes when a rung is explicit"
assert_eq "$(printf '%s' "$KEEP_OUT" | jget reviewer_cloud_fallback_rung)" \
  '{"engine":"gpt-6.1-sol","effort":"high","runner":"codex"}' \
  "an explicit rung is not overwritten"

# Roster: qc google seat is neon-high; the qwen reviewer's rung is unchanged.
STUB="$TEST_TMP/stub.md"
printf '# stub\n\n- loop_max_rounds: 5\n' > "$STUB"
STUB_OUT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$STUB" bash "$SCRIPT" 2>/dev/null)"
STUB_RC=$?
assert_eq "$STUB_RC" "0" "roster stub resolves"
assert_eq "$(printf '%s' "$STUB_OUT" | jget reviewer_engine)" "Qwen3.8-27B-QUASAR-NVFP4" \
  "roster loop reviewer stays the local qwen"
assert_eq "$(printf '%s' "$STUB_OUT" | jget reviewer_cloud_fallback_rung)" \
  '{"engine":"gemini-4-hydrogen-high","effort":"high","runner":"agy"}' \
  "qwen reviewer_cloud_fallback_rung follows picker order gemini-4-hydrogen-high/high@agy"
assert_eq "$(printf '%s' "$STUB_OUT" | jget qc_panel)" \
  '["gpt-6-astra","gpt-6.1-sol","GLM-5.3","gemini-4-neon-high"]' \
  "roster qc google seat is neon-high"

# agy implementer carbon-low, ladder left empty: rung 0 is the live (renamed) seat and rung 1 is
# a seat of another family — never the renamed seat itself.
IMPL="$TEST_TMP/agy-impl.md"
cat > "$IMPL" <<'EOF'
- override: implementer | until 2099-01-01 | agy carbon implementer
- implementer_engine: gemini-4-carbon-low
- implementer_runner: agy
- implementer_effort: low
EOF
IMPL_OUT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$IMPL" bash "$SCRIPT" 2>"$TEST_TMP/impl.err")"
IMPL_RC=$?
assert_eq "$IMPL_RC" "0" "agy carbon implementer resolves"
assert_eq "$(printf '%s' "$IMPL_OUT" | jget implementer_engine)" "gemini-4-neon-high" \
  "a written gemini-4-carbon-low implementer resolves to the live id"
IMPL_LADDER="$(printf '%s' "$IMPL_OUT" | node -e '
const d = JSON.parse(require("fs").readFileSync(0, "utf8"));
const fam = (e) => {
  const s = String(e || "").toLowerCase();
  if (/gemini|flash|bison/.test(s)) return "google";
  if (/grok|composer/.test(s)) return "xai";
  if (/gpt|codex/.test(s)) return "openai";
  if (/claude|opus|sonnet|haiku/.test(s)) return "anthropic";
  if (/glm|zhipu/.test(s)) return "zhipu";
  if (/kimi|moonshot/.test(s)) return "moonshot";
  if (/qwen|qwq/.test(s)) return "alibaba";
  if (/deepseek/.test(s)) return "deepseek";
  if (/minimax|abab/.test(s)) return "minimax";
  return "unknown";
};
const l = Array.isArray(d.implementer_ladder) ? d.implementer_ladder : [];
const r0 = l[0] || {};
const r1 = l[1] || {};
process.stdout.write(JSON.stringify({
  n: l.length,
  r0_engine: r0.engine || "",
  r0_runner: r0.runner || "",
  r1_family: fam(r1.engine),
  r1_is_r0: Boolean(r1.engine) && r1.engine === r0.engine,
}));
')"
assert_eq "$(node -e 'const v=JSON.parse(process.argv[1]);process.stdout.write(String(v.n));' "$IMPL_LADDER")" "2" \
  "empty implementer ladder is synthesized as two rungs"
assert_eq "$(node -e 'const v=JSON.parse(process.argv[1]);process.stdout.write(v.r0_engine + "@" + v.r0_runner);' "$IMPL_LADDER")" "gemini-4-neon-high@agy" \
  "rung 0 is the live agy seat"
assert_neq "$(node -e 'const v=JSON.parse(process.argv[1]);process.stdout.write(v.r1_family);' "$IMPL_LADDER")" "google" \
  "rung 1 is another family, not the renamed seat itself"
assert_eq "$(node -e 'const v=JSON.parse(process.argv[1]);process.stdout.write(String(v.r1_is_r0));' "$IMPL_LADDER")" "false" \
  "rung 1 never repeats rung 0"

finalize_test
