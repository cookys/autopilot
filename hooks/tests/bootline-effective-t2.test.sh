#!/usr/bin/env bash
# bootline-effective-t2 (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6) — the SessionStart budget line states
# the EFFECTIVE T2 the context-budget judgment fires at (context-budget-lib.js tiersForKnownWindow with
# the seat's autoCompactWindow and per-model config), never the raw configured t2. The incident printed
# "T2 750k" while the judgment fired at 300k under a 350k autoCompactWindow. When the effective T2
# cannot be read at all the line says 讀不到 instead of stating a guessed number. Every case has a
# negative control. Black box through hooks/session-start.js; HOME, the live dir and the state dir are
# scratch dirs (the host ~/.autopilot is never read or written).
. "$(dirname "$0")/lib.sh"

export CLAUDE_CONFIG_DIR="$HOOK_HOME/.claude" AUTOPILOT_MANAGED_SETTINGS_FILE="$TEST_TMP/no-managed.json"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW DISABLE_AUTO_COMPACT DISABLE_COMPACT CLAUDE_PROJECT_DIR \
  AUTOPILOT_CONTEXT_BUDGET_T1 AUTOPILOT_CONTEXT_BUDGET_T2 AUTOPILOT_CONTEXT_BUDGET_GAP AUTOPILOT_CONTEXT_BUDGET_MODE \
  AUTOPILOT_CONTEXT_WINDOW AUTOPILOT_LIVE_DIR
mkdir -p "$CLAUDE_CONFIG_DIR" "$HOOK_HOME/.autopilot" "$TEST_TMP/cbstate"
# The incident seat: 350k autoCompactWindow (compaction point 317000) with a configured t2 of 750000.
printf '{"autoCompactWindow":350000}' > "$CLAUDE_CONFIG_DIR/settings.json"
printf '%s' '{"context_budget":{"t2":750000}}' > "$AUTOPILOT_CONFIG_FILE"

ROOT="$TEST_TMP/root"; mkdir -p "$ROOT/.claude-plugin"
printf '{"name":"autopilot","version":"3.0.0"}' > "$ROOT/.claude-plugin/plugin.json"
printf '## v3.0.0 - Baseline\n' > "$ROOT/CHANGELOG.md"
WS="$TEST_TMP/ws"; mkdir -p "$WS"
SID="bbbbbbbb-1111-2222-3333-444444444444"
LIVE="$(mktemp -d /dev/shm/bootline-live-XXXXXX)"; chmod 0700 "$LIVE"; mkdir -p "$LIVE/context"
trap 'rm -rf "$LIVE"' EXIT

ctx_of() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j?.hookSpecificOutput?.additionalContext||j?.additional_context||"")}catch{}})'; }
run_at() { # <hooks-dir>
  local pl="{\"source\":\"startup\",\"cwd\":\"$WS\",\"session_id\":\"$SID\"}"
  env HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$ROOT" AUTOPILOT_LIVE_DIR="$LIVE" AUTOPILOT_CONTEXT_BUDGET_DIR="$TEST_TMP/cbstate" \
    node "$1/session-start.js" <<< "$pl" 2>/dev/null | ctx_of
}
# The judgment's own effective T2 for the same inputs, straight from the lib (the value the bootline must state).
eff_t2() { # <config-file> <window> <acw>
  node -e '
const { readContextBudget } = require(process.argv[1]);
const lib = require(process.argv[2]);
const cfg = readContextBudget({ env: { AUTOPILOT_CONFIG_FILE: process.argv[3] } });
const w = Number(process.argv[4]), acw = Number(process.argv[5]);
console.log(w > 0 ? lib.tiersForKnownWindow(cfg, w, null, acw).t2 : lib.scaleTiers(cfg, lib.inferWindowTokens(0)).t2);
' "$REPO_ROOT/scripts/lib/config-path.js" "$REPO_ROOT/hooks/context-budget-lib.js" "$AUTOPILOT_CONFIG_FILE" "$1" "$2"
}

# --- 1. no model window anywhere (unknown window), no fixed override: the configured t2 is window-dependent
# (the formula supersedes it once the window is known), so the line cannot state a number — 讀不到, never 750k.
# (Match the budget line's own phrase: a bare 讀不到 also appears in the [fleet pm resume] line.)
OUT="$(run_at "$HOOKS_DIR")"
assert_contains "$OUT" "the effective T2 is window-dependent and 讀不到" "unknown window: the window-dependent T2 cannot be stated"
assert_not_contains "$OUT" "T2 750k" "unknown window: the configured 750k is not guessed"
assert_not_contains "$OUT" "Window that fits" "unknown window: no suggestion without a number"

# --- 2. the incident: a 1M model window in the (stale) statusline live file -> the judgment fires at the
# effective 300k (350k point - 33k buffer - 17k gap, fixed margin), which fits, so no warning at all.
printf '%s' "{\"schema_version\":1,\"session_id\":\"$SID\",\"written_at\":\"2026-10-17T00:00:00.000Z\",\"model\":{\"id\":\"claude-fable-5\"},\"context_window\":{\"context_window_size\":1000000,\"total_input_tokens\":1}}" > "$LIVE/context/$SID.json"
E="$(eff_t2 1000000 350000)"
assert_eq "$E" "300000" "judgment value: effective T2 is 300000 under a 350k autoCompactWindow"
OUT="$(run_at "$HOOKS_DIR")"
assert_not_contains "$OUT" "T2 750k" "incident: the configured 750k is never stated with a known window"
assert_not_contains "$OUT" "Context budget config:" "incident: effective 300k + 17k gap fits under the 317k compaction point -> no warning"

# --- 3. known window where the warning still fires: the stated T2 is the judgment value, and the fit suggestion
# is recomputed from it. (export, not an assignment prefix: a bare `VAR=x OUT="$(...)"` would never reach the
# command substitution's environment.)
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000
OUT="$(run_at "$HOOKS_DIR")"
E="$(eff_t2 1000000 100000)"
assert_eq "$E" "56950" "judgment value: round((100000 - 33000) x 0.85) for a 1M model"
assert_contains "$OUT" "T2 57k + gap 17k" "firing case: the stated T2 is the effective 57k, not the configured 750k"
assert_not_contains "$OUT" "T2 750k" "firing case: the configured 750k is not stated"
# Point 3: the effective 57k is still under the 67k compaction point — only the gap after it is insufficient.
assert_contains "$OUT" "insufficient (間距不足)" "firing case: T2 is reached, the gap after it is insufficient"
assert_not_contains "$OUT" "T2 is never reached" "firing case: a reached T2 is not called 'never reached'"
assert_contains "$OUT" "Window that fits: $((E + 17000 + 33000))" "firing case: the suggestion is recomputed from the effective T2"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW

# --- 4. the window remembered in the context-budget state file (the live path's remembered source)
rm -f "$LIVE/context/$SID.json"
printf '%s' '{"calls":0,"lastT2Context":0,"knownWindow":1000000}' > "$TEST_TMP/cbstate/$SID.json"
OUT="$(run_at "$HOOKS_DIR")"
assert_not_contains "$OUT" "Context budget config:" "state-file window 1M: effective 300k fits under 317k -> no warning"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000
OUT="$(run_at "$HOOKS_DIR")"
assert_contains "$OUT" "T2 57k + gap 17k" "state-file window 1M: the firing case states the effective 57k"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW
rm -f "$TEST_TMP/cbstate/$SID.json"

# --- 5. the AUTOPILOT_CONTEXT_WINDOW override (the judgment's override source)
export AUTOPILOT_CONTEXT_WINDOW=1000000
OUT="$(run_at "$HOOKS_DIR")"
assert_not_contains "$OUT" "Context budget config:" "override window 1M: effective 300k fits -> no warning"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000
OUT="$(run_at "$HOOKS_DIR")"
assert_contains "$OUT" "T2 57k + gap 17k" "override window 1M: the firing case states the effective 57k"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW AUTOPILOT_CONTEXT_WINDOW

# --- 6. env T2: the formula is off in the judgment (env wins), so the env value is stated when it does not fit
export AUTOPILOT_CONTEXT_BUDGET_T2=750000
OUT="$(run_at "$HOOKS_DIR")"
assert_contains "$OUT" "T2 750k + gap 17k" "env T2 wins over the formula in the judgment, so 750k is stated"
unset AUTOPILOT_CONTEXT_BUDGET_T2

# --- 6b. point 4: the suggested window exceeds the model window -> no unreachable suggestion, state the ceiling.
# env T2 180k, model window 200k, acw 200k: compaction point 167k; T2+gap 197k is above it (fires), the suggested
# 230k is above the 200k model window, so no "Window that fits" — the ceiling is stated instead.
export AUTOPILOT_CONTEXT_BUDGET_T2=180000 AUTOPILOT_CONTEXT_WINDOW=200000 CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000
OUT="$(run_at "$HOOKS_DIR")"
assert_contains "$OUT" "200k window is the ceiling" "point 4: the model's 200k window is the ceiling"
assert_not_contains "$OUT" "Window that fits" "point 4: no unreachable suggestion is given"
assert_not_contains "$OUT" "230000" "point 4: the suggested number above the model window is not printed"
unset AUTOPILOT_CONTEXT_BUDGET_T2 AUTOPILOT_CONTEXT_WINDOW CLAUDE_CODE_AUTO_COMPACT_WINDOW

# --- 6c. point 2: a window config that throws (context_budget.window set to a non-number) -> the block states
# 讀不到, never silent, never a number.
printf '%s' '{"context_budget":{"t2":750000,"window":true}}' > "$AUTOPILOT_CONFIG_FILE"
OUT="$(run_at "$HOOKS_DIR")"
assert_contains "$OUT" "could not be computed from the config" "point 2: a throwing window config states 讀不到"
assert_not_contains "$OUT" "T2 750k" "point 2: no number is guessed on a throwing config"
assert_not_contains "$OUT" "Window that fits" "point 2: no suggestion on a throwing config"
printf '%s' '{"context_budget":{"t2":750000}}' > "$AUTOPILOT_CONFIG_FILE"  # restore for the negative control below

# --- 7. the effective T2 unreadable: the line says 讀不到 and states no number (negative control: the intact
# tree of case 2 already proves the number path; here the tier function is deliberately missing)
mk_mut() { # <name>
  local m="$TEST_TMP/$1"; mkdir -p "$m"
  cp -r "$HOOKS_DIR/." "$m/hooks"; cp -r "$REPO_ROOT/scripts/." "$m/scripts"; cp -r "$REPO_ROOT/src" "$m/src"
  printf '%s' "$m"
}
M="$(mk_mut m1)"
sed_mutate "$M/scripts/lib/compaction-handoff.js" "s|require('../../hooks/context-budget-lib.js')|require('../../hooks/context-budget-lib-MISSING.js')|"
grep -q 'context-budget-lib-MISSING' "$M/scripts/lib/compaction-handoff.js" || fail "mutant 1: line not replaced"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000
OUT="$(run_at "$M/hooks")"
assert_contains "$OUT" "讀不到" "unreadable tier function: the line says 讀不到"
assert_not_contains "$OUT" "T2 750k" "unreadable tier function: no configured number is guessed"
assert_not_contains "$OUT" "Window that fits" "unreadable tier function: no suggestion without a number"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW
finalize_test
