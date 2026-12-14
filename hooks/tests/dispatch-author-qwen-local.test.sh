#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"
export HOME="$TEST_TMP/home" CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"
mkdir -p "$HOME"
seed_fake_claude_credentials "$CLAUDE_CONFIG_DIR"
export ANTHROPIC_BASE_URL=http://127.0.0.1:1 ANTHROPIC_AUTH_TOKEN=dGVzdC10b2tlbg==
export AUTOPILOT_SETTLE_MS=10
export AUTOPILOT_TEST_CN_GATE_OFF=1
export ARGS_FILE="$TEST_TMP/args"
printf 'hello\n' > "$TEST_TMP/prompt"
cat > "$TEST_TMP/claude" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$ARGS_FILE"
printf 'API Error: 400 earlier error.\nAPI Error: 500 Unexpected reasoning effort high. abcdefghijklmnopqrstuvwxyz012345\n'
exit 1
STUB
chmod +x "$TEST_TMP/claude"
run_case() {
  rm -f "$ARGS_FILE"
  "$REPO_ROOT/scripts/dispatch-author.sh" --runner cc-shim --model "$1" --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude" --timeout 10s "${@:2}" > "$TEST_TMP/out" 2> "$TEST_TMP/err" || true
}
run_case qwen-local
assert_contains "$(cat "$ARGS_FILE" 2>/dev/null)" $'--effort\nmedium' 'qwen-local default medium'
assert_contains "$(cat "$TEST_TMP/out")" 'backend: API Error: 500 Unexpected reasoning effort high.' 'result includes last backend error'
assert_contains "$(cat "$TEST_TMP/err")" 'backend: API Error: 500 Unexpected reasoning effort high.' 'stderr includes backend error'
assert_not_contains "$(cat "$TEST_TMP/out")$(cat "$TEST_TMP/err")" 'abcdefghijklmnopqrstuvwxyz012345' 'backend token redacted'
manifest="$(sed -n 's/.* manifest=\([^ ]*\).*/\1/p' "$TEST_TMP/err" | head -n 1)"
assert_contains "$(cat "$manifest" 2>/dev/null)" 'backend: API Error: 500 Unexpected reasoning effort high.' 'manifest includes backend error'
run_case qwen-local --effort low
assert_contains "$(cat "$ARGS_FILE" 2>/dev/null)" $'--effort\nlow' 'explicit low wins'
run_case other-model
assert_not_contains "$(cat "$ARGS_FILE" 2>/dev/null)" '--effort' 'other model has no default effort'
finalize_test
