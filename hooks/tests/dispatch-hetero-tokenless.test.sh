#!/usr/bin/env bash
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

# Every case below passes --sandbox bwrap, whose preflight (scripts/dispatch-hetero.sh)
# refuses to run when bwrap --unshare-net cannot start. On a host that forbids
# user namespaces that is a host restriction, not a product failure: SKIP the
# whole suite (not a pass) instead of reporting 9 precondition failures.
if ! command -v bwrap >/dev/null 2>&1 || ! bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind / / --proc /proc --dev /dev --tmpfs /tmp \
     --clearenv --setenv PATH /usr/bin:/bin -- true >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-tokenless] bwrap --unshare-net cannot start on this host (not a pass)"
  finalize_test
  exit 1  # whole-suite skip: not a pass
fi

mkdir -p "$TEST_TMP/bin" "$TEST_TMP/worktrees" "$HOME/.claude"
touch "$HOME/.claude/.credentials.json"
EXPECT_TOKEN_FILE="$TEST_TMP/expected-token"
cat > "$TEST_TMP/bin/claude" <<SH
#!/usr/bin/env bash
cat >/dev/null
expected="\$(cat "$EXPECT_TOKEN_FILE" 2>/dev/null || true)"
[ -n "\$expected" ] || expected=local-no-auth
[[ "\$ANTHROPIC_AUTH_TOKEN" == "\$expected" ]] || exit 20
[[ -z "\${ANTHROPIC_API_KEY+x}\${CLAUDE_CODE_OAUTH_TOKEN+x}\${CLAUDE_CODE_OAUTH_REFRESH_TOKEN+x}\${CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR+x}" ]] || exit 21
[[ -d "\$CLAUDE_CONFIG_DIR" && ! -e "\$CLAUDE_CONFIG_DIR/.credentials.json" ]] || exit 22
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
  printf '%s' "${token:-local-no-auth}" > "$EXPECT_TOKEN_FILE"
  output="$(cd "$SBX" && AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="$url" AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="$token" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
    "$REAL_SCRIPT" --no-campaign --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner "$runner" --pin-reason fixture \
    --sandbox bwrap --endpoint glm_local --model GLM-5.3-Flash --context-window off --branch "test/$label" \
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

# GLM-5.3-Flash is the glm_local model name the registry accepts
# (scripts/lib/local-sandbox-endpoints.json); the old placeholder 'mini' is
# rejected by the model precondition before any credential check runs.
private='http://[fd00::1]:8000'
check_dispatch private-local local "$private" '' 0
# glm_local is registry no_token=true (01MA8JJ0F257SGTV9FGK9PT0Z8): the local runner carries no
# bearer even when the endpoint env has one — the worker gets the placeholder, never the token.
check_dispatch private-key local "$private" explicit-key 0
check_dispatch private-shim cc-shim "$private" '' 2
check_dispatch loopback-local local http://127.0.0.1:8000 '' 0

# Tokenless local endpoint unavailable (pre-probe on, closed port): default fails closed
# with exit 1 + engine_unavailable instead of switching to cloud.
DEAD_PORT="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
UNAVAIL_OUT="$(cd "$SBX" && env -u AUTOPILOT_ALLOW_CLOUD_FALLBACK \
  AUTOPILOT_ENDPOINT_PREPROBE=on \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:${DEAD_PORT}" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
  "$REAL_SCRIPT" --no-campaign --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --pin-reason fixture \
  --sandbox bwrap --endpoint glm_local --model GLM-5.3-Flash --context-window off --branch "test/loopback-unavail" \
  --prompt-file "$PROMPT" --worktree-parent "$TEST_TMP/worktrees" 2>&1)"
UNAVAIL_RC=$?
assert_eq "$UNAVAIL_RC" "1" "loopback-unavailable (default) exits 1 without cloud fallback"
assert_contains "$UNAVAIL_OUT" '"status": "engine_unavailable"' "loopback-unavailable (default) reports engine_unavailable"
assert_not_contains "$UNAVAIL_OUT" '"fell_back":' "loopback-unavailable (default) does not fall back to cloud"
assert_real_strike_store_untouched
finalize_test
