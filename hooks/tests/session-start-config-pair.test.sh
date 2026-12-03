#!/usr/bin/env bash
# session-start-config-pair.test.sh — BL-0250: a non-version-update SessionStart surfaces
# only a t2_gap_over_window mismatch (at most 2 lines), and a version-update SessionStart
# still prints that finding exactly once via the existing config-audit block.
# RED at 56095b46c: non-version-update mismatch printed no t2_gap_over_window (pair section 0 lines)
. "$(dirname "$0")/lib.sh"

export CLAUDE_CONFIG_DIR="$HOOK_HOME/.claude" AUTOPILOT_MANAGED_SETTINGS_FILE="$TEST_TMP/no-managed.json"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW DISABLE_AUTO_COMPACT DISABLE_COMPACT CLAUDE_PROJECT_DIR
unset AUTOPILOT_CONTEXT_BUDGET_T1 AUTOPILOT_CONTEXT_BUDGET_T2 AUTOPILOT_CONTEXT_BUDGET_GAP AUTOPILOT_CONTEXT_BUDGET_MODE
unset AUTOPILOT_UPDATE_CHECK AUTOPILOT_CONFIG_PAIR_CHECK
mkdir -p "$CLAUDE_CONFIG_DIR" "$HOOK_HOME/.autopilot"

ROOT="$TEST_TMP/root"; mkdir -p "$ROOT/.claude-plugin"
printf '{"name":"autopilot","version":"3.0.1"}' > "$ROOT/.claude-plugin/plugin.json"
printf '## v3.0.1 - Something\n## v3.0.0 - Baseline\n' > "$ROOT/CHANGELOG.md"
WS="$TEST_TMP/ws"; mkdir -p "$WS"
PAYLOAD="{\"source\":\"startup\",\"cwd\":\"$WS\"}"
CFG="$AUTOPILOT_CONFIG_FILE"

ctx_of() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j?.hookSpecificOutput?.additionalContext||j?.additional_context||"")}catch{}})'; }
run_hook() { # [extra env]
  env HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$ROOT" ${1:+"$1"} node "$HOOKS_DIR/session-start.js" <<< "$PAYLOAD" 2>/dev/null | ctx_of
}
pair_section() { # lines of the pair section only (header plus following "- " lines; no cap)
  printf '%s\n' "$1" | awk '/^\[Autopilot config pair\]/{p=1; print; next} p && /^- /{print; next} p{exit}'
}

# non-version-update + mismatch
# 887f7ae92: t2_gap_over_window reads only env AUTOPILOT_CONTEXT_BUDGET_T2 (a config-file t2 is superseded).
export AUTOPILOT_CONTEXT_BUDGET_T2=150000
printf '%s' "3.0.1" > "$HOOK_HOME/.autopilot/last-seen-version"
printf '{"autoCompactWindow":200000}' > "$CLAUDE_CONFIG_DIR/settings.json"
printf '%s' '{"config_schema_version":2,"context_budget":{"t2":150000,"gap":50000}}' > "$CFG"
OUT="$(run_hook)"
assert_contains "$OUT" "t2_gap_over_window" "mismatch, no version change: finding is shown"
assert_not_contains "$OUT" "[Autopilot config check:" "mismatch, no version change: not the upgrade block"
SEC="$(pair_section "$OUT")"
SEC_LINES="$(printf '%s\n' "$SEC" | grep -c . || true)"
if [ "$SEC_LINES" -ge 1 ] && [ "$SEC_LINES" -le 2 ]; then echo "ok pair section lines: $SEC_LINES"; else fail "pair section has $SEC_LINES lines (want 1..2): $SEC"; fi

# negative control: pair fits (env t2 unset: this case's config t2 is the one that fits)
unset AUTOPILOT_CONTEXT_BUDGET_T2
printf '%s' '{"config_schema_version":2,"context_budget":{"t2":100000,"gap":20000}}' > "$CFG"
OUT="$(run_hook)"
assert_not_contains "$OUT" "t2_gap_over_window" "fitting pair: no finding"
assert_not_contains "$OUT" "[Autopilot config pair]" "fitting pair: no section"

# env opt-out (mismatch is live again via AUTOPILOT_CONTEXT_BUDGET_T2, 887f7ae92)
export AUTOPILOT_CONTEXT_BUDGET_T2=150000
printf '%s' '{"config_schema_version":2,"context_budget":{"t2":150000,"gap":50000}}' > "$CFG"
OUT="$(run_hook AUTOPILOT_CONFIG_PAIR_CHECK=0)"
assert_not_contains "$OUT" "t2_gap_over_window" "AUTOPILOT_CONFIG_PAIR_CHECK=0: no finding"
assert_not_contains "$OUT" "[Autopilot config pair]" "AUTOPILOT_CONFIG_PAIR_CHECK=0: no section"

# update_check opt-out alone, mismatch still configured
OUT="$(run_hook AUTOPILOT_UPDATE_CHECK=0)"
assert_not_contains "$OUT" "t2_gap_over_window" "AUTOPILOT_UPDATE_CHECK=0: no finding"
assert_not_contains "$OUT" "[Autopilot config pair]" "AUTOPILOT_UPDATE_CHECK=0: no section"

# version-update: the finding is printed once (existing block only)
printf '%s' "3.0.0" > "$HOOK_HOME/.autopilot/last-seen-version"
OUT="$(run_hook)"
COUNT="$(printf '%s\n' "$OUT" | grep -o 't2_gap_over_window' | wc -l | tr -d ' ')"
assert_eq "$COUNT" "1" "version-update + mismatch: t2_gap_over_window exactly once"
assert_contains "$OUT" "[Autopilot config check:" "version-update: existing block still prints"
assert_not_contains "$OUT" "[Autopilot config pair]" "version-update: pair section not added on top"
unset AUTOPILOT_CONTEXT_BUDGET_T2

# same t2/gap only in the config file: the env gate is what the rule reads (887f7ae92)
printf '%s' "3.0.1" > "$HOOK_HOME/.autopilot/last-seen-version"
printf '%s' '{"config_schema_version":2,"context_budget":{"t2":150000,"gap":50000}}' > "$CFG"
OUT="$(run_hook)"
assert_not_contains "$OUT" "t2_gap_over_window" "config-file t2 alone: no t2_gap_over_window"

# empty temp HOME: nothing configured, no pair section
rm -f "$CLAUDE_CONFIG_DIR/settings.json" "$CFG"
printf '%s' "3.0.1" > "$HOOK_HOME/.autopilot/last-seen-version"
OUT="$(run_hook)"
assert_not_contains "$OUT" "t2_gap_over_window" "empty home: no finding"
assert_not_contains "$OUT" "[Autopilot config pair]" "empty home: no section"
assert_not_contains "$OUT" "[Autopilot config check:" "empty home: no upgrade block"
assert_contains "$OUT" "You have **Autopilot**" "empty home: baseline context still present"

# auto-compact off: one fail-open line. On: that line is absent.
OFF_LINE="auto-compact is off: this session will not compact itself; set autoCompact true / autoCompactWindow"
OUT="$(run_hook DISABLE_AUTO_COMPACT=1)"
assert_contains "$OUT" "$OFF_LINE" "DISABLE_AUTO_COMPACT: warns that compaction is off"
OUT="$(run_hook)"
assert_not_contains "$OUT" "$OFF_LINE" "compaction on: no off warning"
printf '{"autoCompactEnabled":false}' > "$CLAUDE_CONFIG_DIR/settings.json"
OUT="$(run_hook)"
assert_contains "$OUT" "$OFF_LINE" "autoCompactEnabled false: warns that compaction is off"
rm -f "$CLAUDE_CONFIG_DIR/settings.json"
OUT="$(run_hook)"
assert_not_contains "$OUT" "$OFF_LINE" "settings removed: no off warning"

finalize_test
