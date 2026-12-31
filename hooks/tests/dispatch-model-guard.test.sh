# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_GATE_ASSUME_BLOCK=1
# RED at 895b778d3: no model with first line "Engine: sonnet" still lists engine (missingBriefHeaders exited 2). 92 passed, 1 failed.
# RED at 48aa19a3fdc8eb21ab3a1036dbc7a32a6a61e0ef: 87 passed, 4 failed — both-missing deny had no "Lane:", no three-line template, and did not name subagent-budget.
# Test for dispatch-model-guard.js hook
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_FLEET_TASK   # the suite-wide Fleet-Task fixture would leak into seat-resolution cases

unset ANTHROPIC_BASE_URL ANTHROPIC_MODEL ANTHROPIC_DEFAULT_SONNET_MODEL CLAUDE_CODE_SUBAGENT_MODEL AUTOPILOT_CHAIR_FAMILY

# Exact fable/opus Cost line. Existing fable/opus fixtures include it.
COST_FABLE_OPUS="$(node -e 'process.stdout.write(require(process.argv[1]).costLineFor("opus"))' "$REPO_ROOT/hooks/lib/brief-header-template.js")"

# Brain-tier dispatch ledger (opus/fable Model-Reason gate) — sandboxed, never the real state dir.
export AUTOPILOT_STATE_DIR="$TEST_TMP/btr-state"
# No real fleet binary in any seat resolution (whoamiSession) this suite may trigger.
printf '#!/bin/sh\nexit 0\n' > "$TEST_TMP/fleet-noop"
chmod +x "$TEST_TMP/fleet-noop"
export FLEET_BIN="$TEST_TMP/fleet-noop"

# This suite is about the other guards (the PM Console Fleet-Task gate was removed on PM ruling
# 2026-12-19, 01MA7Q5280E081C83MCY7SBA7E), so it runs as an exempt caller.
export AUTOPILOT_DISPATCH_ROLE=probe-model-guard-test
# Missing Model-Reason only: allowed as sonnet via updatedInput with one advisory naming the original model.
assert_downgraded() { # $1 label, $2 original model
  assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "$1 allows via sonnet downgrade"
  assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "$1 rewrites model to sonnet"
  assert_contains "$__RUN_STDOUT" "原本 $2 → 換成 sonnet（缺 Model-Reason）；真的需要 $2 就在前 8 行加 Model-Reason: <原因> 重派" "$1 carries downgrade advisory naming $2"
  assert_contains "$__RUN_STDOUT" "\"systemMessage\":\"原本 $2 → 換成 sonnet（缺 Model-Reason）" "$1 carries downgrade advisory as top-level systemMessage"
}
# The Agent tool refuses model "inherit", so "keep the main model" is an updatedInput WITHOUT a model field.
assert_model_dropped() { # $1 hook stdout, $2 label
  printf '%s' "$1" | node -e '
    const h = JSON.parse(require("fs").readFileSync(0, "utf8")).hookSpecificOutput;
    process.exit(h.updatedInput && typeof h.updatedInput.prompt === "string" && !("model" in h.updatedInput) ? 0 : 1);
  ' >/dev/null 2>&1
  assert_eq 0 "$?" "$2"
}
# Case 1: default-on since v2.35.15 — the opt-OUT env silences it; without it the guard fires
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_DISPATCH_MODEL_GUARD_MODE=off run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case1-exit"
assert_eq "" "$__RUN_STDOUT" "case1-silent (opt-out env)"
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_downgraded "case1b-default-on" fable
assert_contains "$__RUN_STDOUT" "Model-Reason:" "case1b-reminder names the Model-Reason justification line"

# Case 2: Enabled, model fable → remind (deny carrying the reminder; v2.36.9, was ask)
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case2-exit"
assert_downgraded "case2-remind" fable
assert_contains "$__RUN_STDOUT" "fable" "case2-reason"

# Case 3: Enabled, model claude-fable-5 → ask (substring match)
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"claude-fable-5","prompt":"Engine: claude-fable-5@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case3-exit"
assert_downgraded "case3-remind" claude-fable-5
assert_contains "$__RUN_STDOUT" "claude-fable-5" "case3-reason"

# Case 4: Enabled, model FABLE (uppercase) → ask (case-insensitive)
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"FABLE","prompt":"Engine: FABLE@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case4-exit"
assert_downgraded "case4-remind" FABLE
assert_contains "$__RUN_STDOUT" "FABLE" "case4-reason"

# Case 5: Enabled, model haiku → silent
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku@agy effort=low\nRole: probe\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case5-exit"
assert_eq "" "$__RUN_STDOUT" "case5-silent"

# Case 6: Enabled, model absent → ALLOWED with the worker-level default:
# hookSpecificOutput.updatedInput sets model "sonnet" (every other tool_input field
# verbatim) and one advisory line (沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）) reaches stderr. No dialog, no deny.
PAYLOAD='{"tool_name":"Agent","tool_input":{"prompt":"Role: probe\n"},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case6-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "case6-allow (missing model defaults to the worker level, never a dialog)"
assert_contains "$__RUN_STDOUT" '"updatedInput"' "case6-updatedInput present"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "case6-updatedInput sets model sonnet"
assert_contains "$__RUN_STDERR" "沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）" "case6-advisory line"
assert_contains "$__RUN_STDOUT" '"systemMessage":"沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）"' "case6-advisory as top-level systemMessage"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"ask"' "case6-never ask"

# Local seats inherit the main model; an explicit Claude-family model is rewritten to inherit.
ANTHROPIC_BASE_URL=http://127.0.0.1:8780 ANTHROPIC_MODEL=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "local-inherit-exit"
assert_not_contains "$__RUN_STDOUT" '"model":"sonnet"' "local-inherit-no-rewrite"
assert_contains "$__RUN_STDERR" "預設 worker 等級 inherit" "local-inherit-advisory"
assert_not_contains "$__RUN_STDERR" "沒填 model、角色檔也沒寫" "local-inherit-no-sonnet-advisory"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet\nRole: probe\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
ANTHROPIC_BASE_URL=http://127.0.0.1:8780 ANTHROPIC_MODEL=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "local-explicit-allowed"
assert_model_dropped "$__RUN_STDOUT" "local-explicit-rewritten-to-inherit"
assert_contains "$__RUN_STDERR" "本地模型席：子代理模型 sonnet 改用 inherit" "local-explicit-advisory"

# 01MAXEM0BM47407EM5TYMHPYZ7 (round 2): the Claude-family matcher matches aliases EXACTLY —
# a local model merely NAMED like one (sonnet-local) is not Claude: on a local seat it keeps
# its model (no inherit rewrite). Exact aliases and claude- ids on the same seat still rewrite.
PAYLOAD_LOCAL_ALIAS_NAMED='{"tool_name":"Agent","tool_input":{"model":"sonnet-local","prompt":"Engine: sonnet-local\nRole: probe\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
ANTHROPIC_BASE_URL=http://127.0.0.1:8780 ANTHROPIC_MODEL=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD_LOCAL_ALIAS_NAMED"
assert_eq 0 "$__RUN_EXIT" "local-alias-named-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "local-alias-named: dispatch allowed"
assert_not_contains "$__RUN_STDOUT" '"model":"inherit"' "local-alias-named: sonnet-local is not rewritten to inherit"
assert_not_contains "$__RUN_STDOUT" '"updatedInput"' "local-alias-named: model preserved (no rewrite)"
PAYLOAD_LOCAL_CLAUDE_ID='{"tool_name":"Agent","tool_input":{"model":"claude-sonnet-5-6","prompt":"Engine: claude-sonnet-5-6\nRole: probe\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
ANTHROPIC_BASE_URL=http://127.0.0.1:8780 ANTHROPIC_MODEL=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD_LOCAL_CLAUDE_ID"
assert_model_dropped "$__RUN_STDOUT" "local-claude-id: claude-sonnet-5-6 still rewritten to inherit"
assert_contains "$__RUN_STDERR" "本地模型席：子代理模型 claude-sonnet-5-6 改用 inherit" "local-claude-id: advisory names the model"
# Reverse: a Claude seat never reaches the local rewrite — sonnet-local passes through untouched.
run_hook dispatch-model-guard.js "$PAYLOAD_LOCAL_ALIAS_NAMED"
assert_eq 0 "$__RUN_EXIT" "claude-seat-alias-named-exit"
assert_not_contains "$__RUN_STDOUT" '"model":"inherit"' "claude-seat-alias-named: no inherit rewrite on a Claude seat"
assert_not_contains "$__RUN_STDOUT" '"updatedInput"' "claude-seat-alias-named: model preserved (no rewrite)"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "claude-seat-alias-named: dispatch allowed"

# Negative control: mutant carrying the OLD alias-PREFIX matcher -> the sonnet-local case goes
# RED on the mutant (rewritten to inherit), the real hook stays GREEN. Runs from a hooks/ copy
# so its relative requires (./lib, ./_shared, ../scripts) keep resolving. The replacement uses
# JS double quotes so the sed expression stays single-quote clean (same semantics as the old line).
MUTANT_PREFIX_HOOKS="$TEST_TMP/mutant-prefix-hooks"
mkdir -p "$MUTANT_PREFIX_HOOKS"
cp -a "$HOOKS_DIR/." "$MUTANT_PREFIX_HOOKS/"
ln -sfn "$REPO_ROOT/scripts" "$TEST_TMP/scripts"
sed_mutate "$MUTANT_PREFIX_HOOKS/dispatch-model-guard.js" 's#^  return s === .*#  return /^(?:sonnet|opus|haiku|fable|claude-)/i.test(String(m || "").trim()); // mutant: old alias-prefix matcher#'
MUTANT_PREFIX_OUT="$(ANTHROPIC_BASE_URL=http://127.0.0.1:8780 ANTHROPIC_MODEL=glm-5 HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" AUTOPILOT_STATE_DIR="$TEST_TMP/btr-state" node "$MUTANT_PREFIX_HOOKS/dispatch-model-guard.js" <<< "$PAYLOAD_LOCAL_ALIAS_NAMED")"
# Old matcher rewrites sonnet-local (drops model via updatedInput); the real hook preserves it (no updatedInput, checked above).
assert_contains "$MUTANT_PREFIX_OUT" '"updatedInput"' "alias-prefix-mutant: negative-control RED — the old matcher rewrites sonnet-local"

# Exercise model overrides and private-address boundaries independently.
PAYLOAD='{"tool_name":"Agent","tool_input":{"prompt":"Role: probe\n"},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
# Synthetic private-range boundaries, assembled at run time so the repo redactor never rewrites them into shell syntax.
ipv4() { local IFS=.; printf %s "$*"; }
for url in http://localhost:8780 "http://$(ipv4 127 2 3 4)" http://[::1]:8780 "http://$(ipv4 10 0 0 1)" "http://$(ipv4 192 168 1 1)" "http://$(ipv4 172 16 0 1)" "http://$(ipv4 172 31 255 255)" "http://$(ipv4 100 64 0 1)" "http://$(ipv4 100 127 255 255)"; do
  ANTHROPIC_BASE_URL="$url" run_hook dispatch-model-guard.js "$PAYLOAD"
  assert_contains "$__RUN_STDERR" "預設 worker 等級 inherit" "private-url-$url"
done
# Local proxy plus an explicit Claude seat still defaults model-less subagents to sonnet.
ANTHROPIC_BASE_URL=http://127.0.0.1:8780 ANTHROPIC_MODEL=claude-opus-4 run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "proxy-claude-model-sonnet"
ANTHROPIC_BASE_URL=http://127.0.0.1:8780 AUTOPILOT_CHAIR_FAMILY=claude run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "proxy-chair-family-sonnet"
ANTHROPIC_BASE_URL=http://127.0.0.1:8780 ANTHROPIC_MODEL=claude-opus-4 CLAUDE_CODE_SUBAGENT_MODEL=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDERR" "預設 worker 等級 inherit" "proxy-nonclaude-subagent-wins"
ANTHROPIC_BASE_URL=http://127.0.0.1:8780 CLAUDE_CODE_SUBAGENT_MODEL=sonnet run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDERR" "預設 worker 等級 inherit" "proxy-subagent-sonnet-not-declaration"
for url in https://api.anthropic.com http://172.15.0.1 http://172.32.0.1 http://100.63.255.255 http://100.128.0.1; do
  ANTHROPIC_BASE_URL="$url" run_hook dispatch-model-guard.js "$PAYLOAD"
  assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "public-url-$url"
done
ANTHROPIC_DEFAULT_SONNET_MODEL=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDERR" "預設 worker 等級 inherit" "sonnet-model-override"
CLAUDE_CODE_SUBAGENT_MODEL=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDERR" "預設 worker 等級 inherit" "subagent-model-override"
ANTHROPIC_MODEL=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDERR" "預設 worker 等級 inherit" "main-model-override"

# Case 6b: model absent with other tool_input fields → updatedInput keeps them verbatim.
PAYLOAD='{"tool_name":"Agent","tool_input":{"subagent_type":"general-purpose","description":"check the tests","prompt":"Engine: sonnet\nRole: probe\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
node -e '
const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
const h = o.hookSpecificOutput;
const ui = h.updatedInput;
if (h.permissionDecision !== undefined) process.exit(2);
if (ui.model !== "sonnet") process.exit(3);
if (ui.subagent_type !== "general-purpose") process.exit(4);
if (ui.description !== "check the tests") process.exit(5);
if (ui.prompt !== "Engine: sonnet\nRole: probe\nDo work.") process.exit(6);
if (ui.model === undefined && Object.keys(ui).length !== 4) process.exit(7);
' <<< "$__RUN_STDOUT"
assert_eq 0 "$?" "case6b-updatedInput keeps every other tool_input field verbatim"
assert_contains "$__RUN_STDERR" "沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）" "case6b-advisory line"

# Case 6c: mode: warn + missing model → the default still applies (it is not a block);
# the advisory line rides additionalContext.
printf '%s\n' "- mode: warn" > "$TEST_TMP/config6c.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config6c.md"
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case6c-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "case6c-warn mode still defaults to sonnet"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "case6c-updatedInput sonnet"
assert_contains "$__RUN_STDOUT" '"additionalContext"' "case6c-advisory on stdout"
assert_contains "$__RUN_STDERR" "沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）" "case6c-stderr line"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Case 6d: an old on_missing_model knob is dead config — it no longer changes the default.
printf '%s\n' "- on_missing_model: ask" > "$TEST_TMP/config6d.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config6d.md"
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case6d-exit"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "case6d-on_missing_model is no longer honoured"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"ask"' "case6d-no dialog"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Case 6e: opus/fable is acknowledged by the Model-Reason line (2026-11) — allowed
# silently (stderr note only). The (intentional:) Engine header ALONE no longer suffices
# for a brain tier (see case 6f).
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable\nRole: probe\n'"$COST_FABLE_OPUS"'\nModel-Reason: plan critique needs the strongest reader\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case6e-exit"
assert_eq "" "$__RUN_STDOUT" "case6e-silent stdout (Model-Reason acknowledged brain dispatch proceeds)"
assert_contains "$__RUN_STDERR" "acknowledged as intentional" "case6e-stderr note"

# Case 6f: the (intentional:) Engine header without a Model-Reason line no longer
# acknowledges a brain tier → deny naming the Model-Reason line.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable (intentional: plan critique needs the strongest reader)\nRole: probe\n'"$COST_FABLE_OPUS"'\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_downgraded "case6f" fable
assert_contains "$__RUN_STDOUT" "Model-Reason:" "case6f-denial names the Model-Reason line"

# Case 6g: a Model-Reason further down the prompt does not count (first 8 lines only),
# and an empty Model-Reason: does not count.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable\nRole: probe\n'"$COST_FABLE_OPUS"'\n1\n2\n3\n4\n5\n6\nModel-Reason: too late\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_downgraded "case6g" fable
assert_contains "$__RUN_STDOUT" "前 8 行" "case6g-denial names the 8-line window"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable\nRole: probe\n'"$COST_FABLE_OPUS"'\nModel-Reason:\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_downgraded "case6h" fable

# Case 6g (v2.36.9): mode: ask opts back into the interactive dialog for guarded engines (with Model-Reason present)
printf '%s\n' "- mode: ask" > "$TEST_TMP/config6g.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config6g.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nModel-Reason: needs strongest reader\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"ask"' "case6g-ask (opt back into the dialog)"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Case 7: Enabled, tool_name Bash → silent (not Agent/Task)
PAYLOAD='{"tool_name":"Bash","tool_input":{"model":"fable"},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case7-exit"
assert_eq "" "$__RUN_STDOUT" "case7-silent"

# Case 8: Enabled, garbage stdin → fail-open (stderr contains "fail-open")
run_hook dispatch-model-guard.js 'not json'
assert_eq 0 "$__RUN_EXIT" "case8-exit"
assert_eq "" "$__RUN_STDOUT" "case8-silent"
assert_contains "$__RUN_STDERR" "fail-open" "case8-fail-open"

# Case 9: Config guarded_models: fable,opus → opus asks, sonnet silent
printf '%s\n' "- guarded_models: fable,opus" > "$TEST_TMP/config9.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config9.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"opus","prompt":"Engine: opus@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case9a-exit"
assert_downgraded "case9a" opus
assert_contains "$__RUN_STDOUT" "opus" "case9a-reason"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet@agy effort=low\nRole: probe\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case9b-exit"
assert_eq "" "$__RUN_STDOUT" "case9b-silent"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Case 10: absent model defaults to sonnet via updatedInput regardless of on_missing_model
printf '%s\n' "- on_missing_model: allow" > "$TEST_TMP/config10.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config10.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"prompt":"Role: probe\n"},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case10-exit"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "case10-sonnet-default"
assert_contains "$__RUN_STDOUT" "沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）" "case10-advisory"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Case 10b: absent model defaults to sonnet on the allow path
printf '%s\n' "- on_missing_model: allow" > "$TEST_TMP/config10b.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config10b.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"prompt":"Role: probe\n"},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case10b-exit"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "case10b-sonnet-default (worker default wins over header check when model absent)"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Case 11: Config mode: off → model fable silent
printf '%s\n' "- mode: off" > "$TEST_TMP/config11.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config11.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable@agy effort=low\nRole: probe\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case11-exit"
assert_eq "" "$__RUN_STDOUT" "case11-silent"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Case 12: Config mode: warn → model fable without Model-Reason: remind-only never rewrites
# the model (PM ruling, fleet 01MAM0TYW9Q45M7T0KVAXZJBYD) — the dispatch proceeds on fable and
# the reminder rides stderr + additionalContext; no permissionDecision, no sonnet downgrade.
printf '%s\n' "- mode: warn" > "$TEST_TMP/config12.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config12.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case12-exit"
assert_contains "$__RUN_STDOUT" '"additionalContext"' "case12-stdout-advisory"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "case12-warn never permissionDecision"
assert_not_contains "$__RUN_STDOUT" '"model":"sonnet"' "case12-warn keeps the original model (no downgrade rewrite)"
assert_contains "$__RUN_STDERR" "requires its justification" "case12-stderr-carries-warn-reminder"
assert_not_contains "$__RUN_STDERR" "已改用 sonnet" "case12-warn stderr no longer carries the downgrade advisory"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Case 13: Config garbage mode: yolo → model fable reminded/denied (fail-closed, no dialog)
printf '%s\n' "- mode: yolo" > "$TEST_TMP/config13.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config13.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case13-exit"
assert_downgraded "case13" fable
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Case 14: mode: "plan", model: "opus" with Model-Reason → allowed (no ask/deny)
# Plan-mode opus is a reviewer/debugger dispatch and must NOT be guarded by guarded_models_implementing.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"opus","mode":"plan","prompt":"Engine: opus@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nModel-Reason: design plan-mode review\nReview this code."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case14-exit"
assert_eq "" "$__RUN_STDOUT" "case14-silent (plan-mode opus allowed)"

# Case 15: mode absent (or mode: "default"), model: "opus" → asks
# Implementation-shaped opus is guarded by the new default guarded_models_implementing: fable,opus; reason contains opus.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"opus","prompt":"Engine: opus@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nImplement this."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case15a-exit"
assert_downgraded "case15a" opus
assert_contains "$__RUN_STDOUT" "opus" "case15a-reason"

PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"opus","mode":"default","prompt":"Engine: opus@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nImplement this."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case15b-exit"
assert_downgraded "case15b" opus
assert_contains "$__RUN_STDOUT" "opus" "case15b-reason"

# Case 16: mode: "plan", model: "fable" → still asks
# Existing guarded_models: fable applies to ALL dispatches regardless of mode.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","mode":"plan","prompt":"Engine: fable@agy effort=low\nRole: probe\n'"$COST_FABLE_OPUS"'\nPlan this."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case16-exit"
assert_downgraded "case16" fable
assert_contains "$__RUN_STDOUT" "fable" "case16-reason"

# Case 17: tool_input.prompt first line is "Engine: sonnet@agy effort=low" and model: "sonnet" → allowed
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet@agy effort=low\nRole: probe\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case17-exit"
assert_eq "" "$__RUN_STDOUT" "case17-silent (matching engine header allowed)"

# Case 21: Config mode: warn → still allowed (exit 0, never a dialog); the advisory channel
# itself is pinned by case 6c (mode: warn + absent model).
printf '%s\n' "- mode: warn" > "$TEST_TMP/config21.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config21.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Role: probe\n"},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "case21-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "case21-warn never denies"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"ask"' "case21-warn never asks"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# Negative: all required lines stay allowed (same as a matching header on base).
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku\nRole: probe\nLane: alpha\nSize: S\nUsed-by: e2e\nStages: build,review,merged\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "hdrhint-complete-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "hdrhint-complete stays allowed"

# No model argument: a first line that starts with Engine: is not a missing engine.
NOMODEL="$(node -e '
  const { missingBriefHeaders } = require(process.argv[1]);
  const missing = missingBriefHeaders("Engine: sonnet\nRole: probe\nLane: alpha\n", "");
  if (missing.indexOf("engine") !== -1) process.exit(2);
  process.stdout.write(missing.join(","));
' "$REPO_ROOT/hooks/lib/brief-header-template.js" 2>"$TEST_TMP/nomodel.err")"
NOMODEL_EC=$?
assert_eq "$NOMODEL_EC" "0" "no model with Engine: sonnet does not list engine (exit ${NOMODEL_EC})"
assert_not_contains ",${NOMODEL}," ",engine," "no model with Engine: sonnet returns a list without engine"

# costLineFor table, the 6-line window, and the session hint (≤200, contains Cost:).
COST_SONNET="$(node -e 'process.stdout.write(require(process.argv[1]).costLineFor("sonnet"))' "$REPO_ROOT/hooks/lib/brief-header-template.js")"
COST_LIB="$(node -e '
  const t = require(process.argv[1]);
  const exp = t.costLineFor("opus");
  const mid = t.costLineFor("sonnet");
  const cases = [
    ["fable", exp], ["opus", exp], ["Fable", exp], ["claude-opus-5-5", exp],
    ["claude-fable-5-2", exp], ["opus@agy", exp], ["claude-opus-5-5@claude", exp],
    ["sonnet", mid], ["Sonnet", mid], ["claude-sonnet-4-6", mid], ["sonnet@agy", mid],
    ["haiku", ""], ["claude-haiku-4-5", ""], ["", ""], ["   ", ""], ["gpt-5", ""],
  ];
  for (const [m, want] of cases) {
    if (t.costLineFor(m) !== want) {
      process.stderr.write("costLineFor " + JSON.stringify(m) + "\n");
      process.exit(2);
    }
  }
  if (exp !== "Cost: 最貴的模型，會燒光共用池；只做最難的判斷，讀檔、搜尋、整理先派本機引擎，不行才 haiku") process.exit(3);
  if (mid !== "Cost: 中價模型；機械性讀檔與搜尋先派本機引擎，不行才 haiku") process.exit(4);
  if (!t.missingCostLine("Engine: opus\nRole: r\nLane: a\n", "claude-opus-5-5")) process.exit(5);
  if (t.missingCostLine("Engine: opus\nRole: r\nLane: a\n" + exp, "opus")) process.exit(6);
  if (t.missingCostLine("a\nb\nc\nd\ne\n" + exp, "fable")) process.exit(7);
  if (!t.missingCostLine("a\nb\nc\nd\ne\nf\n" + exp, "fable")) process.exit(8);
  if (t.missingCostLine("Engine: sonnet\n", "sonnet")) process.exit(9);
  if (t.missingCostLine("Engine: haiku\n", "haiku")) process.exit(10);
  const hint = t.sessionStartBriefHeaderLine();
  if (!hint.includes("\n") || !hint.includes("Cost:") || !hint.includes("Model-Reason:")) process.exit(11);
  if (hint.split("\n").some((l) => l.length > 200)) process.exit(11);
  const suffix = t.headerDenialSuffix("Engine: opus\nRole: r\nLane: a\n", "opus", { engineBy: "self", laneBy: "other" });
  if (!suffix.includes(exp)) process.exit(12);
  const suffixHaiku = t.headerDenialSuffix("no header", "haiku", { engineBy: "self", laneBy: "other" });
  if (suffixHaiku.includes("Cost:")) process.exit(13);
  process.stdout.write("costlib_ok");
' "$REPO_ROOT/hooks/lib/brief-header-template.js" 2>"$TEST_TMP/costlib.err")"
COST_LIB_EC=$?
assert_eq "$COST_LIB_EC" "0" "costLineFor table and session hint (exit ${COST_LIB_EC})"
assert_eq "costlib_ok" "$COST_LIB" "costLineFor table wrote costlib_ok"
assert_eq "Cost: 中價模型；機械性讀檔與搜尋先派本機引擎，不行才 haiku" "$COST_SONNET" "sonnet cost line text"

# BL-0338: copy the SessionStart hint's field lines, fill placeholders, and run both hooks.
# fable without Model-Reason stays denied.
node -e '
  const fs = require("fs");
  const t = require(process.argv[1]);
  const hint = t.sessionStartBriefHeaderLine();
  const cost = t.costLineFor("fable");
  const fieldRe = /^(Engine|Role|Lane|Size|Used-by|Cost|Model-Reason|Stages):/;
  const lines = hint.split(/\n/).map((l) => l.trim()).filter((l) => fieldRe.test(l));
  if (!lines.some((l) => /^Engine:\s*<model>\s+\(intentional:\s*<why>\)/.test(l))) process.exit(3);
  if (!lines.some((l) => l === "Model-Reason: <why>")) process.exit(4);
  if (!lines.includes(cost)) process.exit(5);
  const costAt = lines.indexOf(cost);
  const reasonAt = lines.indexOf("Model-Reason: <why>");
  if (costAt < 0 || costAt > 5 || reasonAt < 0 || reasonAt > 7) process.exit(6);
  function fill(model) {
    return lines.map((l) => l
      .replaceAll("<model>", model)
      .replaceAll("<why>", "hardest judgment only")
      .replaceAll("<role>", "probe")
      .replaceAll("<slug>", "alpha")
      .replaceAll("<reason>", "gate check"))
      .map((l) => {
        if (l.startsWith("Size:") && l.includes("|")) return "Size: S";
        if (l.startsWith("Used-by:") && l.includes("|")) return "Used-by: e2e";
        return l;
      }).join("\n") + "\nDo the work.";
  }
  const dir = process.argv[2];
  fs.writeFileSync(dir + "/hint-sonnet.json", JSON.stringify({
    tool_name: "Agent", tool_input: { model: "sonnet", prompt: fill("sonnet") },
    hook_event_name: "PreToolUse", cwd: dir,
  }));
  fs.writeFileSync(dir + "/hint-fable.json", JSON.stringify({
    tool_name: "Agent", tool_input: { model: "fable", prompt: fill("fable") },
    hook_event_name: "PreToolUse", cwd: dir,
  }));
  const noReason = fill("fable").split("\n").filter((l) => !l.startsWith("Model-Reason:")).join("\n");
  fs.writeFileSync(dir + "/hint-fable-noreason.json", JSON.stringify({
    tool_name: "Agent", tool_input: { model: "fable", prompt: noReason },
    hook_event_name: "PreToolUse", cwd: dir,
  }));
' "$REPO_ROOT/hooks/lib/brief-header-template.js" "$TEST_TMP"
assert_eq "$?" "0" "hint template names intentional Engine, Model-Reason, and the exact Cost line inside the windows"

run_hook dispatch-model-guard.js "$(cat "$TEST_TMP/hint-sonnet.json")"
assert_eq 0 "$__RUN_EXIT" "hint-sonnet-guard-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "hint-sonnet guard allows the filled template"
run_hook subagent-budget.js "$(cat "$TEST_TMP/hint-sonnet.json")"
assert_eq 0 "$__RUN_EXIT" "hint-sonnet-budget-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "hint-sonnet budget allows the filled template"

run_hook dispatch-model-guard.js "$(cat "$TEST_TMP/hint-fable.json")"
assert_eq 0 "$__RUN_EXIT" "hint-fable-guard-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "hint-fable guard allows the filled template"
run_hook subagent-budget.js "$(cat "$TEST_TMP/hint-fable.json")"
assert_eq 0 "$__RUN_EXIT" "hint-fable-budget-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "hint-fable budget allows the filled template"

run_hook dispatch-model-guard.js "$(cat "$TEST_TMP/hint-fable-noreason.json")"
assert_eq 0 "$__RUN_EXIT" "hint-fable-noreason-exit"
assert_downgraded "hint-fable-noreason" fable
assert_contains "$__RUN_STDOUT" "Model-Reason:" "fable without Model-Reason names the missing line"

# opus brief without Cost → deny, reason contains the exact line.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"opus","prompt":"Engine: opus\nRole: probe\nLane: alpha\nDo the hard judgment."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "costline-opus-missing-exit"
assert_downgraded "costline-opus-missing" opus
assert_contains "$__RUN_STDOUT" "Model-Reason:" "costline-opus-missing still names Model-Reason after cost-line deny removal"
assert_not_contains "$__RUN_STDOUT" "require_cost_line" "costline-opus-missing is not a cost deny"

# opus with the Cost line, Model-Reason, and an intentional Engine header → allowed (other checks allow).
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"opus","prompt":"Engine: opus (intentional: hardest judgment only)\nRole: probe\nLane: alpha\n'"$COST_FABLE_OPUS"'\nModel-Reason: design hardest judgment only\nSize: S\nUsed-by: e2e\nStages: build,review,merged\nDo the hard judgment."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "costline-opus-present-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "costline-opus-present allowed when other checks allow"
assert_not_contains "$__RUN_STDOUT" "require_cost_line" "costline-opus-present is not a cost deny"

# fable with (intentional: x) but no Cost line → deny. Intentional does not skip it.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable (intentional: x)\nRole: probe\nLane: alpha\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "costline-fable-intentional-exit"
assert_downgraded "costline-fable-intentional" fable
assert_contains "$__RUN_STDOUT" "Model-Reason:" "costline-fable-intentional still names Model-Reason after cost-line deny removal"

# full id claude-opus-5-5 is treated as opus.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"claude-opus-5-5","prompt":"Engine: claude-opus-5-5\nRole: probe\nLane: alpha\nDo the hard judgment."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "costline-full-id-exit"
assert_downgraded "costline-full-id" claude-opus-5-5
assert_contains "$__RUN_STDOUT" "Model-Reason:" "costline-full-id still names Model-Reason after cost-line deny removal"

# sonnet and haiku without a Cost line → no deny from this check.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet\nRole: probe\nLane: alpha\nSize: S\nUsed-by: e2e\nStages: build,review,merged\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "costline-sonnet-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "costline-sonnet no deny"
assert_not_contains "$__RUN_STDERR" "require_cost_line" "costline-sonnet stderr silent"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku\nRole: probe\nLane: alpha\nSize: S\nUsed-by: e2e\nStages: build,review,merged\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "costline-haiku-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "costline-haiku no deny"

# require_cost_line: off → no deny, even for intentional fable with Model-Reason and without a Cost line.
printf '%s\n' "- require_cost_line: off" > "$TEST_TMP/config-cost-off.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config-cost-off.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable (intentional: x)\nRole: probe\nLane: alpha\nModel-Reason: intentional\nSize: S\nUsed-by: e2e\nStages: build,review,merged\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "costline-off-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "costline-off no deny"
assert_contains "$__RUN_STDERR" "acknowledged as intentional" "costline-off still allows the intentional engine"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# garbage require_cost_line → on (fail-closed).
printf '%s\n' "- require_cost_line: maybe" > "$TEST_TMP/config-cost-garbage.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config-cost-garbage.md"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"opus","mode":"plan","prompt":"Engine: opus\nRole: probe\nLane: alpha\nReview."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_downgraded "costline-garbage" opus
assert_contains "$__RUN_STDOUT" "Model-Reason:" "costline-garbage names Model-Reason after cost-line deny removal"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# model absent → worker-level sonnet default applies, so no fable/opus costline deny.
PAYLOAD='{"tool_name":"Agent","tool_input":{"prompt":"Engine: claude-fable-5-2\nRole: probe\nLane: alpha\nSize: S\nUsed-by: e2e\nStages: build,review,merged\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "costline-engine-token defaults absent model to sonnet"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "costline-engine-token does not deny absent model"

# model omitted + Engine: opus + no Cost line → worker-level sonnet default applies (allow + updatedInput.model "sonnet").
PAYLOAD='{"tool_name":"Agent","tool_input":{"prompt":"Engine: opus\nRole: probe\nLane: alpha\nDo the hard judgment."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "costline-absent-deny-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "costline-absent-deny allows with sonnet default"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "costline-absent-deny sets model sonnet"
assert_not_contains "$__RUN_STDOUT" "require_cost_line" "costline-absent-deny is not a cost deny"

# model omitted + Engine: sonnet + no Cost line → worker-level sonnet default applies, even with dead on_missing_model: ask.
PAYLOAD='{"tool_name":"Agent","tool_input":{"prompt":"Engine: sonnet\nRole: probe\nLane: alpha\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "costline-absent-sonnet-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "costline-absent-sonnet allows with sonnet default"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "costline-absent-sonnet sets model sonnet"
assert_not_contains "$__RUN_STDOUT" "require_cost_line" "costline-absent-sonnet is not a cost deny"
printf '%s\n' "- on_missing_model: ask" > "$TEST_TMP/config-cost-ask-sonnet.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config-cost-ask-sonnet.md"
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "costline-absent-sonnet-ask allows with sonnet default"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "costline-absent-sonnet-ask sets model sonnet"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"ask"' "costline-absent-sonnet-ask never asks"
assert_not_contains "$__RUN_STDOUT" "require_cost_line" "costline-absent-sonnet-ask is not a cost deny"
unset DISPATCH_GUARD_CONFIG_OVERRIDE

# A Cost line on line 7 does not count. Line 6 does. Model-Reason would otherwise allow.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"opus","mode":"plan","prompt":"Engine: opus\nRole: probe\nLane: alpha\nSize: S\nUsed-by: e2e\nStages: build,review,merged\n'"$COST_FABLE_OPUS"'\nModel-Reason: design plan-mode review"},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "costline-line7 no longer denies after cost-line deny removal"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"opus","mode":"plan","prompt":"Engine: opus\nRole: probe\nLane: alpha\nSize: S\nUsed-by: e2e\n'"$COST_FABLE_OPUS"'\nStages: build,review,merged\nModel-Reason: design plan-mode review"},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "costline-line6 counts"

# No Role on Agent passes: the worker-role deny (claude-worker-agent-block) is deleted
# (operator ruling 2026-12-19, fleet 01MA7R9VKDB3BBTVEJJW4R13CZ).
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku\nLane: alpha\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "hdrhint-role-only-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "hdrhint-no-role no longer denies (worker deny deleted)"
assert_not_contains "$__RUN_STDOUT" "claude-worker-agent-block" "hdrhint-no-role no worker block message"

# ---- D8b: Size: / Used-by: / Stages: on autopilot briefs (Lane: present) ----
FULL_TMPL='Engine: <model>\nRole: <role>\nLane: <slug>\nSize: XS|S|M|L|XL\nUsed-by: user|e2e|n/a <reason>'

# Default warn mode: autopilot brief missing Size: and Used-by: allows with advisory message.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku\nRole: probe\nLane: alpha\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "d8b-warn-missing-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "d8b-warn-missing does not deny"
assert_contains "$__RUN_STDOUT" '"additionalContext"' "d8b-warn-missing emits additionalContext"
assert_contains "$__RUN_STDOUT" "brief_size_used_by" "d8b-warn-missing names config key"
assert_contains "$__RUN_STDOUT" "$FULL_TMPL" "d8b-warn-missing carries extended BRIEF_HEADER_TEMPLATE"

# Deny mode: autopilot brief missing Size: / Used-by: -> permissionDecision: deny with template.
printf '%s\n' "- brief_size_used_by: deny" > "$TEST_TMP/config-d8b-deny.md"
export DISPATCH_GUARD_CONFIG_OVERRIDE="$TEST_TMP/config-d8b-deny.md"
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "d8b-deny-missing-exit"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "d8b-deny-missing denies"
assert_contains "$__RUN_STDOUT" "$FULL_TMPL" "d8b-deny-missing carries extended BRIEF_HEADER_TEMPLATE"

# Deny mode: bare `Used-by: n/a` without <reason> or invalid Size is also denied.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku\nRole: probe\nLane: alpha\nSize: M\nUsed-by: n/a\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "d8b-deny-na-without-reason denies"
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku\nRole: probe\nLane: alpha\nSize: XXL\nUsed-by: user\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "d8b-deny-bad-size denies"

# Stages: absent when Size: M and valid Used-by: are present -> NOT denied even in deny mode; suggests coarse list for M.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku\nRole: probe\nLane: alpha\nSize: M\nUsed-by: n/a internal gate\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "d8b-stages-m-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "d8b-stages-m does not deny even under brief_size_used_by: deny"
assert_contains "$__RUN_STDOUT" '"additionalContext"' "d8b-stages-m emits additionalContext"
assert_contains "$__RUN_STDOUT" "Stages: plan,build,review,merged" "d8b-stages-m computes default M stages list"

# Verify XS/S and L/XL computed Stages: lines.
STAGES_CHECK="$(node -e '
  const t = require(process.argv[1]);
  const want = {
    XS: "Stages: build,review,merged",
    S: "Stages: build,review,merged",
    M: "Stages: plan,build,review,merged",
    L: "Stages: explore,plan,build,review,merged,shipped,used",
    XL: "Stages: explore,plan,build,review,merged,shipped,used",
  };
  for (const [sz, exp] of Object.entries(want)) {
    if (t.stagesLineForSize(sz) !== exp) {
      process.stderr.write(sz + " got " + t.stagesLineForSize(sz) + "\n");
      process.exit(2);
    }
  }
  process.stdout.write("stages_ok");
' "$REPO_ROOT/hooks/lib/brief-header-template.js")"
assert_eq "stages_ok" "$STAGES_CHECK" "d8b-stages-map matches XS/S, M, L/XL defaults"

# Complete autopilot brief (with Size:, Used-by:, Stages:) -> silent even in deny mode.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku\nRole: probe\nLane: alpha\nSize: M\nUsed-by: user\nStages: plan,build,review,merged\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "d8b-complete-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "d8b-complete silent in deny mode"

# Non-autopilot brief (without Lane:) -> untouched even in deny mode.
PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: haiku\nRole: probe\nExplore the codebase."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "d8b-no-lane-exit"
assert_eq "" "$__RUN_STDOUT" "d8b-no-lane untouched in deny mode"
unset DISPATCH_GUARD_CONFIG_OVERRIDE


# 8. Brain-tier dispatch JSONL ledger: opus with Model-Reason appends allowed:true; without Model-Reason downgrades (allowed:false, downgraded:'sonnet')
STATE_DIR_LEDGER="$TEST_TMP/ledger-state"
mkdir -p "$STATE_DIR_LEDGER"
PAYLOAD_OPUS_OK='{"session_id":"sess-ledger-1","tool_name":"Agent","tool_input":{"model":"opus","prompt":"Engine: opus\nRole: probe\nLane: core\n'"$COST_FABLE_OPUS"'\nModel-Reason: design architecture decision\nSize: S\nUsed-by: e2e\nStages: build,review,merged\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_STATE_DIR="$STATE_DIR_LEDGER" run_hook dispatch-model-guard.js "$PAYLOAD_OPUS_OK"
assert_eq 0 "$__RUN_EXIT" "ledger-opus-ok-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "ledger-opus-ok-silent"
PAYLOAD_OPUS_NO='{"session_id":"sess-ledger-1","tool_name":"Agent","tool_input":{"model":"opus","prompt":"Engine: opus\nRole: probe\nLane: core\n'"$COST_FABLE_OPUS"'\nSize: S\nUsed-by: e2e\nStages: build,review,merged\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_STATE_DIR="$STATE_DIR_LEDGER" run_hook dispatch-model-guard.js "$PAYLOAD_OPUS_NO"
assert_downgraded "ledger-opus-no" opus
LEDGER_CHECK="$(node -e '
  const fs = require("fs");
  const lines = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
  if (lines.length !== 2) process.exit(2);
  if (lines[0].lane !== "core" || lines[0].model !== "opus" || lines[0].reason !== "design architecture decision" || lines[0].allowed !== true) process.exit(3);
  if (lines[1].lane !== "core" || lines[1].model !== "opus" || lines[1].reason !== null || lines[1].allowed !== false || lines[1].downgraded !== "sonnet") process.exit(4);
  process.stdout.write("ledger_ok");
' "$STATE_DIR_LEDGER/brain-tier-dispatch.jsonl")"
assert_eq "ledger_ok" "$LEDGER_CHECK" "ledger-jsonl-entries"
# Overloaded Claude pool + mechanical subagent cases
PACE_OVERLOADED="$TEST_TMP/pace-overloaded.json"
cat > "$PACE_OVERLOADED" <<'EOF'
{"schema":"capacity.pace/1","burn_more":{"targets_in_order":["agy","minimax"]},"rows":[{"pool":"claude","class":"claude","used_pct":100,"status":"ALERT_ahead"},{"pool":"agy","class":"other","used_pct":20}]}
EOF
PACE_OK="$TEST_TMP/pace-ok.json"
cat > "$PACE_OK" <<'EOF'
{"schema":"capacity.pace/1","burn_more":{"targets_in_order":["agy","minimax"]},"rows":[{"pool":"claude","class":"claude","used_pct":30,"status":"ok"},{"pool":"agy","class":"other","used_pct":20}]}
EOF

PAYLOAD_MECH='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet\nRole: implementer\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
# These briefs carry no Lane: header, so the guard falls back to the seat's lane (BL-0534). Pin it: otherwise the
# result depends on whether the suite's cwd sits under ~/projects/<repo>.
export AUTOPILOT_LANE=autopilot
# Role implementer is no longer denied by a worker-role gate (claude-worker-agent-block deleted,
# operator ruling 2026-12-19): with an overloaded Claude pool the mechanical-subagent gate is what
# denies, and it names a non-Claude engine to switch to.
AUTOPILOT_PACE_FILE="$PACE_OVERLOADED" run_hook dispatch-model-guard.js "$PAYLOAD_MECH"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "overloaded-claude-mechanical-blocks"
assert_contains "$__RUN_STDOUT" "Claude pool is overloaded" "overloaded-claude-mechanical-names-overload"
assert_contains "$__RUN_STDOUT" "agy" "overloaded-claude-mechanical-suggests-engine"
assert_not_contains "$__RUN_STDOUT" "claude-worker-agent-block" "overloaded-claude-mechanical-no-worker-block"

AUTOPILOT_PACE_FILE="$PACE_OVERLOADED" AUTOPILOT_DISPATCH_MODEL_GUARD_MODE=warn run_hook dispatch-model-guard.js "$PAYLOAD_MECH"
assert_eq 0 "$__RUN_EXIT" "overloaded-claude-mechanical-warn-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "overloaded-claude-mechanical-warn-no-deny"
assert_contains "$__RUN_STDOUT" "Claude pool is overloaded" "overloaded-claude-mechanical-warn-advisory"

PAYLOAD_NONMECH='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet\nRole: probe\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_PACE_FILE="$PACE_OVERLOADED" run_hook dispatch-model-guard.js "$PAYLOAD_NONMECH"
assert_eq 0 "$__RUN_EXIT" "overloaded-claude-nonmechanical-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "overloaded-claude-nonmechanical-allowed"

AUTOPILOT_PACE_FILE="$PACE_OK" run_hook dispatch-model-guard.js "$PAYLOAD_MECH"
assert_eq 0 "$__RUN_EXIT" "nonoverloaded-claude-mechanical-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "nonoverloaded-claude-mechanical-allowed"

# agy at or above hetero reserve line (50%) -> skipped in favor of minimax
PACE_AGY_RESERVE="$TEST_TMP/pace-agy-reserve.json"
cat > "$PACE_AGY_RESERVE" <<'EOF'
{"schema":"capacity.pace/1","burn_more":{"targets_in_order":["agy","minimax"]},"rows":[{"pool":"claude","class":"claude","used_pct":100,"status":"ALERT_ahead"},{"pool":"agy","class":"other","used_pct":55},{"pool":"minimax","class":"other","used_pct":20}]}
EOF
AUTOPILOT_PACE_FILE="$PACE_AGY_RESERVE" run_hook dispatch-model-guard.js "$PAYLOAD_MECH"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "overloaded-claude-mechanical-agy-reserve-blocks"
assert_contains "$__RUN_STDOUT" "minimax" "overloaded-claude-mechanical-agy-reserve-suggests-minimax"

# Negative control: an unregistered seat lane stays Claude-only even with a listed hetero target.
AUTOPILOT_LANE=no-such-lane AUTOPILOT_PACE_FILE="$PACE_OVERLOADED" run_hook dispatch-model-guard.js "$PAYLOAD_MECH"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "overloaded-claude-unregistered-ambient-lane-blocks"
assert_contains "$__RUN_STDOUT" "Claude pool is overloaded" "overloaded-claude-unregistered-ambient-lane-names-overload"
assert_not_contains "$__RUN_STDOUT" "agy" "overloaded-claude-unregistered-ambient-lane-no-agy"

# stale generated_at (> 24h old) -> treated as stale, does nothing
PACE_STALE_GEN="$TEST_TMP/pace-stale-gen.json"
cat > "$PACE_STALE_GEN" <<'EOF'
{"schema":"capacity.pace/1","generated_at":"2020-01-01T00:00:00Z","burn_more":{"targets_in_order":["agy","minimax"]},"rows":[{"pool":"claude","class":"claude","used_pct":100,"status":"ALERT_ahead"},{"pool":"agy","class":"other","used_pct":20}]}
EOF
AUTOPILOT_PACE_FILE="$PACE_STALE_GEN" run_hook dispatch-model-guard.js "$PAYLOAD_MECH"
assert_eq 0 "$__RUN_EXIT" "overloaded-claude-mechanical-stale-gen-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "overloaded-claude-mechanical-stale-gen-allows"

# Private lane (unregistered private-demo) + overloaded Claude pool -> never suggests non-Claude engines
PAYLOAD_MECH_PRIVATE_DEMO='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet\nRole: implementer\nLane: private-demo\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_PACE_FILE="$PACE_OVERLOADED" run_hook dispatch-model-guard.js "$PAYLOAD_MECH_PRIVATE_DEMO"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "overloaded-claude-private-lane-private-demo-blocks"
assert_not_contains "$__RUN_STDOUT" "agy" "overloaded-claude-private-lane-private-demo-no-agy"
assert_not_contains "$__RUN_STDOUT" "minimax" "overloaded-claude-private-lane-private-demo-no-minimax"
assert_contains "$__RUN_STDOUT" "Claude pool is overloaded" "overloaded-claude-private-lane-private-demo-names-overload"

# Non-private lane (autopilot) + overloaded Claude pool -> unchanged behavior (suggests agy)
PAYLOAD_MECH_AUTOPILOT='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet\nRole: implementer\nLane: autopilot\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_PACE_FILE="$PACE_OVERLOADED" run_hook dispatch-model-guard.js "$PAYLOAD_MECH_AUTOPILOT"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "overloaded-claude-nonprivate-lane-blocks"
assert_contains "$__RUN_STDOUT" "agy" "overloaded-claude-nonprivate-lane-suggests-agy"

# Empty AUTOPILOT_DISPATCH_MODEL_GUARD_PRIVATE_LANES -> falls back to current logic
AUTOPILOT_PACE_FILE="$PACE_OVERLOADED" AUTOPILOT_DISPATCH_MODEL_GUARD_PRIVATE_LANES="" run_hook dispatch-model-guard.js "$PAYLOAD_MECH_PRIVATE_DEMO"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "overloaded-claude-empty-private-lanes-blocks"
assert_contains "$__RUN_STDOUT" "Claude pool is overloaded" "overloaded-claude-empty-private-lanes-names-overload"

# 01MAANREBRQW3A2VC299F3RWKS: trio-seat is caller-controlled, so it must not skip
# Model-Reason. Negative control: Engine: + trio-seat without Model-Reason is denied.
PAYLOAD_TRIO_SEAT='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable\nRole: probe\n'"$COST_FABLE_OPUS"'\ntrio-seat: claude-fable-5-2\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD_TRIO_SEAT"
assert_eq 0 "$__RUN_EXIT" "trio-seat-spoof-exit"
assert_downgraded "trio-seat-spoof" fable
assert_contains "$__RUN_STDOUT" "Model-Reason:" "trio-seat spoof denial names Model-Reason"
PAYLOAD_TRIO_OK='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable\nRole: probe\n'"$COST_FABLE_OPUS"'\ntrio-seat: claude-fable-5-2\nModel-Reason: hetero-panel in-session fable seat\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD_TRIO_OK"
assert_eq 0 "$__RUN_EXIT" "trio-seat-with-reason-exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "trio-seat with Model-Reason and Engine: line 1 is acknowledged"
PAYLOAD_NO_TRIO='{"tool_name":"Agent","tool_input":{"model":"fable","prompt":"Engine: fable\nRole: probe\n'"$COST_FABLE_OPUS"'\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD_NO_TRIO"
assert_downgraded "fable-no-trio" fable
assert_contains "$__RUN_STDOUT" "Model-Reason:" "unmarked fable denial names Model-Reason"

# ── RT(1) non-Claude chair inherit pin (moved from agent-dispatch-shed.test.sh, batch-C teardown 2026-12-25) ──
# resolveSubagentModel moved verbatim to hooks/lib/chair.js: the haiku row exists only with a Claude chair.
SHED_INHERIT_PROMPT=$'Engine: sonnet\nRole: inventory\nSize: S\nLane: alpha\nInventory files.'
resolve_model() { # $1 chair family
  AUTOPILOT_CHAIR_FAMILY="$1" node -e '
    const { resolveSubagentModel } = require(process.argv[1]);
    process.stdout.write(String(resolveSubagentModel({ prompt: process.argv[2] })));
  ' "$REPO_ROOT/hooks/lib/chair.js" "$SHED_INHERIT_PROMPT" 2>/dev/null
}
assert_eq "$(resolve_model local)" "inherit" "rt-1: local chair, no model -> inherit"
assert_eq "$(resolve_model glm-5)" "inherit" "rt-1: non-Claude chair, no model -> inherit"
assert_eq "$(resolve_model claude)" "haiku" "rt-1: Claude chair keeps the haiku row"

# End-to-end through this hook: non-Claude chair + no explicit model -> allow + updatedInput.model=inherit
# (the rewrite agent-dispatch-shed used to own), same output shape as the retired shed hook.
PAYLOAD_INHERIT='{"tool_name":"Agent","tool_input":{"prompt":"Engine: sonnet\nRole: inventory\nSize: S\nLane: alpha\nInventory files."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_CHAIR_FAMILY=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD_INHERIT"
assert_eq 0 "$__RUN_EXIT" "rt-1-e2e-exit"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"allow"' "rt-1-e2e-allow"
assert_model_dropped "$__RUN_STDOUT" "rt-1-e2e: non-Claude chair, no model -> inherit pin"
assert_not_contains "$__RUN_STDOUT" '"model":"sonnet"' "rt-1-e2e: no sonnet rewrite on a non-Claude chair"

# Explicit model on the call is never rewritten (non-Claude chair included).
PAYLOAD_INHERIT_EXPLICIT='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Engine: sonnet\nRole: inventory\nSize: S\nLane: alpha\nInventory files."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_CHAIR_FAMILY=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD_INHERIT_EXPLICIT"
assert_not_contains "$__RUN_STDOUT" "updatedInput" "rt-1-e2e: explicit model untouched on a non-Claude chair"

# Claude chair keeps the worker-level sonnet default (no inherit pin).
AUTOPILOT_CHAIR_FAMILY=claude run_hook dispatch-model-guard.js "$PAYLOAD_INHERIT"
assert_contains "$__RUN_STDOUT" '"model":"sonnet"' "rt-1-e2e: Claude chair keeps the sonnet default"

# A deny still wins over the pin (mechanical reroute on the PM seat runs before the model default).
AUTOPILOT_SEAT_ROLE=pm AUTOPILOT_CHAIR_FAMILY=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD_INHERIT"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "rt-1-e2e: deny wins over the inherit pin"

# Negative control: mutant guard without the pin step -> the first e2e case goes RED, the real hook stays GREEN.
# The mutant runs from a hooks/ copy so its relative requires (./lib, ./_shared, ../scripts) keep resolving.
MUTANT_HOOKS="$TEST_TMP/mutant-hooks"
mkdir -p "$MUTANT_HOOKS"
cp -a "$HOOKS_DIR/." "$MUTANT_HOOKS/"
ln -sfn "$REPO_ROOT/scripts" "$TEST_TMP/scripts"
node -e '
  const fs = require("fs");
  const src = fs.readFileSync(process.argv[1], "utf8");
  const mutated = src.replace("if (!chairIsClaude()) {", "if (false) { // mutant: inherit pin removed");
  if (mutated === src) process.exit(2);
  fs.writeFileSync(process.argv[1], mutated, "utf8");
' "$MUTANT_HOOKS/dispatch-model-guard.js"
assert_eq "$?" 0 "rt-1: built no-inherit-pin mutant"
MUTANT_OUT="$(AUTOPILOT_CHAIR_FAMILY=glm-5 HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" AUTOPILOT_STATE_DIR="$TEST_TMP/btr-state" node "$MUTANT_HOOKS/dispatch-model-guard.js" <<< "$PAYLOAD_INHERIT")"
assert_not_contains "$MUTANT_OUT" '"model":"inherit"' "rt-1: negative-control RED without the pin step"
assert_contains "$MUTANT_OUT" '"model":"sonnet"' "rt-1: mutant falls through to the sonnet default (ran at all)"
AUTOPILOT_CHAIR_FAMILY=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD_INHERIT"
assert_model_dropped "$__RUN_STDOUT" "rt-1: GREEN on the real hook"

# rmgateD2 (2026-12-25): the seat allow used to exit before the inherit pin, so a non-Claude
# seat on a non-Claude chair never got the model rewrite. Pin now runs first; the worker-level
# inherit hint is kept on the pin path.
ANTHROPIC_MODEL=glm-5 AUTOPILOT_CHAIR_FAMILY=glm-5 run_hook dispatch-model-guard.js "$PAYLOAD_INHERIT"
assert_eq 0 "$__RUN_EXIT" "rt-1-e2e-seat-exit"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"allow"' "rt-1-e2e-seat: non-Claude seat on a non-Claude chair is allowed"
assert_model_dropped "$__RUN_STDOUT" "rt-1-e2e-seat: non-Claude seat + non-Claude chair, no model -> updatedInput.model=inherit"
assert_not_contains "$__RUN_STDOUT" '"model":"sonnet"' "rt-1-e2e-seat: no sonnet rewrite on the seat+chair pin path"
assert_contains "$__RUN_STDERR" "預設 worker 等級 inherit" "rt-1-e2e-seat: worker-level inherit hint kept"
# The seat axis survives the chair axis: a named non-Claude model wins over the chair family
# (same precedence as proxy-nonclaude-subagent-wins above), so a non-Claude seat still rewrites
# the model-less default to inherit even when AUTOPILOT_CHAIR_FAMILY=claude; the chair axis only
# owns the pin shape (allow + updatedInput) and the Claude-seat sonnet default.
ANTHROPIC_MODEL=glm-5 AUTOPILOT_CHAIR_FAMILY=claude run_hook dispatch-model-guard.js "$PAYLOAD_INHERIT"
assert_eq 0 "$__RUN_EXIT" "rt-1-e2e-claude-chair-exit"
assert_model_dropped "$__RUN_STDOUT" "rt-1-e2e: Claude chair, non-Claude seat still rewrites to inherit"
assert_contains "$__RUN_STDERR" "預設 worker 等級 inherit" "rt-1-e2e: Claude chair, non-Claude seat keeps the inherit advisory"
assert_not_contains "$__RUN_STDOUT" '"model":"sonnet"' "rt-1-e2e: Claude chair, non-Claude seat never lands on the sonnet default"

finalize_test
