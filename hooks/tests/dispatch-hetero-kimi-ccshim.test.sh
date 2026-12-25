# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# kimi through cc-shim (Anthropic-compatible Moonshot endpoint), explicit only. Covers: the stub endpoint is selected and
# the default model is applied; a missing roster entry is refused with no broker/CLI fallback; the CN gate judges
# kimi like minimax (non-autopilot/fleet origin refused). Each case has a negative control.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH REVIEW_LOOP_CONFIG_OVERRIDE \
  AUTOPILOT_QUALIFICATION_OVERRIDE ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY \
  AUTOPILOT_ENDPOINT_KIMI_URL AUTOPILOT_ENDPOINT_KIMI_TOKEN AUTOPILOT_KIMI_CCSHIM_MODEL 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off DISPATCH_QUIET=1 AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/endpoints.env"
: > "$AUTOPILOT_ENDPOINTS_ENV"; chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
FL="$TEST_TMP/fleet-open"
cat > "$FL" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "whoami" ]; then
  echo '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
echo '{"status":"open"}'
EOF
chmod +x "$FL"
export FLEET_BIN="$FL" AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59
SBX="$TEST_TMP/repo"; mkdir -p "$SBX" "$TEST_TMP/bin" "$TEST_TMP/cap"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t; git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
printf 'test prompt\n' > "$TEST_TMP/prompt"
CLAUDE_LOG="$TEST_TMP/claude.log"
for cli in codex grok agy opencode kimi cursor; do printf '#!/bin/sh\nexit 97\n' > "$TEST_TMP/bin/$cli"; chmod +x "$TEST_TMP/bin/$cli"; done
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s"\nexit 97\n' "$CLAUDE_LOG" > "$TEST_TMP/bin/claude"; chmod +x "$TEST_TMP/bin/claude"
export PATH="$TEST_TMP/bin:$PATH" ENGINE_CAPABILITY_DIR="$TEST_TMP/cap" AUTOPILOT_TEST_CN_GATE_OFF=1

RUN_N=0
run_d() { RUN_N=$((RUN_N+1)); (cd "$SBX" && timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --branch feat/t$RUN_N --prompt-file "$TEST_TMP/prompt" --context-window off "$@" < /dev/null > "$TEST_TMP/out" 2> "$TEST_TMP/err"); }

# 1. endpoint missing: refused clearly; claude never started (so no broker or kimi CLI fallback either).
run_d --endpoint kimi; rc=$?
assert_eq "$rc" 2 "missing kimi endpoint refused (precondition)"
assert_contains "$(cat "$TEST_TMP/err" "$TEST_TMP/out")" 'kimi endpoint not in the endpoint roster' "missing endpoint message names the roster"
assert_file_absent "$CLAUDE_LOG" "no claude launch when the endpoint is missing"

# 2. stub endpoint present: kimi is selected on cc-shim with the default model.
export AUTOPILOT_ENDPOINT_KIMI_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_KIMI_TOKEN="[REDACTED]"
run_d --endpoint kimi
assert_file_exists "$CLAUDE_LOG" "claude (cc-shim) launched for endpoint kimi"
assert_contains "$(cat "$CLAUDE_LOG" 2>/dev/null)" 'kimi-for-coding' "default kimi coding model applied"
assert_not_contains "$(cat "$TEST_TMP/err")" 'not in the endpoint roster' "no roster refusal when the endpoint resolves"

# File-only bearer is delivered via the private child environment file.
printf 'fixture-file-bearer' > "$TEST_TMP/token"
chmod 600 "$TEST_TMP/token"
export AUTOPILOT_ENDPOINT_KIMI_TOKEN_FILE="$TEST_TMP/token"
unset AUTOPILOT_ENDPOINT_KIMI_TOKEN ANTHROPIC_AUTH_TOKEN
printf '#!/bin/sh\n[ "$ANTHROPIC_AUTH_TOKEN" = fixture-file-bearer ] && touch "%s"\nexit 97\n' "$TEST_TMP/token-received" > "$TEST_TMP/bin/claude"
run_d --endpoint kimi
assert_file_exists "$TEST_TMP/token-received" "hetero file-only token reaches child"
chmod 644 "$TEST_TMP/token"
run_d --endpoint kimi; rc=$?
assert_eq "$rc" 2 "hetero rejects insecure token file"
assert_contains "$(cat "$TEST_TMP/out" "$TEST_TMP/err")" 'precondition_failed' "hetero emits precondition failure"
assert_not_contains "$(cat "$TEST_TMP/out" "$TEST_TMP/err")" 'fixture-file-bearer' "hetero does not disclose token"
unset AUTOPILOT_ENDPOINT_KIMI_TOKEN_FILE
export AUTOPILOT_ENDPOINT_KIMI_TOKEN="[REDACTED]"
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s"\nexit 97\n' "$CLAUDE_LOG" > "$TEST_TMP/bin/claude"

# 3. override: AUTOPILOT_KIMI_CCSHIM_MODEL, then explicit --model wins.
: > "$CLAUDE_LOG"; AUTOPILOT_KIMI_CCSHIM_MODEL=kimi-alt-x run_d --endpoint kimi
assert_contains "$(cat "$CLAUDE_LOG" 2>/dev/null)" 'kimi-alt-x' "env override of the model"
: > "$CLAUDE_LOG"; AUTOPILOT_KIMI_CCSHIM_MODEL=kimi-alt-x run_d --endpoint kimi --model explicit-m
assert_contains "$(cat "$CLAUDE_LOG" 2>/dev/null)" 'explicit-m' "explicit --model wins"
assert_not_contains "$(cat "$CLAUDE_LOG" 2>/dev/null)" 'kimi-alt-x' "explicit --model beats the env default"

# 4. CN gate: kimi judged like minimax, by the origin of the working repo (real gate, gate-off unset).
unset AUTOPILOT_TEST_CN_GATE_OFF; export AUTOPILOT_ENDPOINT_KIMI_URL="https://api.moonshot.ai/anthropic"
GATE="$REPO_ROOT/scripts/lib/cn-model-dispatch-gate.js"
gate() { node "$GATE" check --runner cc-shim --model "$1" --endpoint "$2" --cwd "$SBX" --prompt-file "$TEST_TMP/prompt" >/dev/null 2>&1; echo $?; }
git -C "$SBX" remote add origin https://github.com/someone/private-thing.git
assert_neq "$(gate kimi-for-coding kimi)" 0 "non-allowlisted origin: kimi refused"
assert_neq "$(gate MiniMax-M3 minimax)" 0 "non-allowlisted origin: minimax refused (same verdict)"
git -C "$SBX" remote set-url origin https://github.com/cookys/autopilot.git
assert_eq "$(gate kimi-for-coding kimi)" 0 "autopilot origin: kimi allowed"
assert_eq "$(gate MiniMax-M3 minimax)" 0 "autopilot origin: minimax allowed (same verdict)"
finalize_test
