#!/usr/bin/env bash
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

mkdir -p "$TEST_TMP/bin" "$TEST_TMP/worktrees" "$HOME/.claude"
touch "$HOME/.claude/.credentials.json"
cat > "$TEST_TMP/bin/claude" <<'SH'
#!/usr/bin/env bash
cat >/dev/null
case "$AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN" in
  '') expected=local-no-auth ;;
  *) expected="$AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN" ;;
esac
[[ "$ANTHROPIC_AUTH_TOKEN" == "$expected" ]] || exit 20
[[ -z "${ANTHROPIC_API_KEY+x}${CLAUDE_CODE_OAUTH_TOKEN+x}${CLAUDE_CODE_OAUTH_REFRESH_TOKEN+x}${CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR+x}" ]] || exit 21
[[ -d "$CLAUDE_CONFIG_DIR" && ! -e "$CLAUDE_CONFIG_DIR/.credentials.json" ]] || exit 22
touch shim-ok
printf '%s\n' '{"type":"result","is_error":false,"result":"ok"}'
SH
chmod +x "$TEST_TMP/bin/claude"
export PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/empty-tokens"
export CLAUDE_CODE_OAUTH_TOKEN=fixture CLAUDE_CODE_OAUTH_REFRESH_TOKEN=fixture
export CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=99 ANTHROPIC_API_KEY=fixture

check_dispatch() {
  local label="$1" runner="$2" url="$3" token="$4" expected="$5" output rc
  output="$(cd "$SBX" && AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="$url" AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="$token" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
    "$REAL_SCRIPT" --no-campaign --no-verify-tip --runner "$runner" --pin-reason fixture \
    --sandbox bwrap --endpoint glm_local --model mini --context-window off --branch "test/$label" \
    --prompt-file "$PROMPT" --worktree-parent "$TEST_TMP/worktrees" 2>&1)"
  rc=$?
  assert_eq "$rc" "$expected" "$label exit code"
  if [ "$expected" = 0 ]; then
    assert_contains "$output" '"status": "committed"' "$label stub accepted credentials"
  else
    assert_contains "$output" 'cc-shim requires ANTHROPIC_AUTH_TOKEN' "$label failed at the token guard"
  fi
  assert_not_contains "$output" 'local-no-auth' "$label output excludes shim token"
}

private='http://[fd00::1]:8000'
check_dispatch private-local local "$private" '' 0
check_dispatch private-key local "$private" explicit-key 0
check_dispatch private-shim cc-shim "$private" '' 2
check_dispatch loopback-local local http://127.0.0.1:8000 '' 2
assert_real_strike_store_untouched
finalize_test
