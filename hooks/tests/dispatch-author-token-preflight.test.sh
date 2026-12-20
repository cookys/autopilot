# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"
export AUTOPILOT_TEST_CN_GATE_OFF=1
mkdir -p "$TEST_TMP/repo/scripts"
cp -as "$REPO_ROOT/scripts/." "$TEST_TMP/repo/scripts/"
rm "$TEST_TMP/repo/scripts/dispatch-author.sh" "$TEST_TMP/repo/scripts/resolve-endpoint.sh"
cp "$REPO_ROOT/scripts/dispatch-author.sh" "$TEST_TMP/repo/scripts/dispatch-author.sh"
ln -s "$REPO_ROOT/hooks" "$TEST_TMP/repo/hooks"
cat > "$TEST_TMP/repo/scripts/resolve-endpoint.sh" <<'EOF'
#!/usr/bin/env bash
printf '{"base_url":"http://127.0.0.1:1234","token_env":"FAKE_ENDPOINT_TOKEN","token_present":%s,"transport_security":"loopback"}\n' "$FAKE_PRESENT"
exit "${FAKE_RC:-0}"
EOF
chmod +x "$TEST_TMP/repo/scripts/resolve-endpoint.sh"
printf 'Write a short response.\n' > "$TEST_TMP/prompt"
export FAKE_ENDPOINT_TOKEN=fixture
# --runner local's endpoint is read from routing-table roles.implementer.endpoint (01M9K9EM79K96S5PTNVZQ6WQER),
# which today is qwen4_35b_local — a no_token endpoint. So the token-requiring local case is exercised by
# name (cc-shim + qwen_local), and --runner local keeps proving it resolves and reaches the runner.
for present in false true; do
  OUT=$(FAKE_PRESENT="$present" DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin /nonexistent/fixture-runner 2>&1); RC=$?
  if [ "$present" = false ]; then
    assert_eq 2 "$RC" 'missing token exits 2'
    assert_contains "$OUT" '"status": "precondition_failed"' 'missing token fails precondition'
  else
    assert_contains "$OUT" 'fixture-runner' 'present token reaches runner check'
  fi
done
OUT=$(FAKE_PRESENT=false DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen_local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin /nonexistent/fixture-runner 2>&1); RC=$?
assert_eq 2 "$RC" 'token-requiring local endpoint missing token exits 2'
assert_contains "$OUT" '沒有權杖' 'missing token diagnostic'
OUT=$(FAKE_PRESENT=false FAKE_RC=1 DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen_local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin /nonexistent/fixture-runner 2>&1); RC=$?
assert_eq 2 "$RC" 'unready endpoint exits 2'
assert_contains "$OUT" '沒有權杖' 'unready endpoint reports missing token'
OUT=$(FAKE_PRESENT=false DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen4_35b_local --model qwen4-a3b --prompt-file "$TEST_TMP/prompt" --bin /nonexistent/fixture-runner 2>&1)
assert_not_contains "$OUT" '沒有權杖' 'no_token endpoint passes token preflight'
assert_contains "$OUT" 'fixture-runner' 'no_token endpoint reaches runner check'
# File-only, invalid permissions, and env precedence. The stub records only booleans.
cat > "$TEST_TMP/claude" <<'EOF'
#!/usr/bin/env bash
[ -n "${ANTHROPIC_AUTH_TOKEN:-}" ] || exit 9
echo token-nonempty >&2
if [ "${EXPECT_ENV:-0}" = 1 ]; then [ "$ANTHROPIC_AUTH_TOKEN" = env-fixture ] || exit 10; echo token-env-wins >&2; fi
prompt=$(cat)
begin=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -1)
end=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -1)
printf '%s\nfixture authored response\n%s\n' "$begin" "$end"
EOF
chmod +x "$TEST_TMP/claude"
printf 'file-fixture-secret\n' > "$TEST_TMP/token"
chmod 600 "$TEST_TMP/token"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN_FILE="$TEST_TMP/token"
unset FAKE_ENDPOINT_TOKEN AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN
OUT=$(FAKE_PRESENT=true DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen_local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude" 2>&1); RC=$?
assert_eq 0 "$RC" 'file token authors'
assert_contains "$OUT" '"status": "authored"' 'file token status authored'
assert_not_contains "$OUT" 'precondition_failed' 'file token passes preflight'
chmod 644 "$TEST_TMP/token"
OUT=$(FAKE_PRESENT=true DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen_local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude" 2>&1); RC=$?
assert_eq 2 "$RC" 'wide file mode rejected'
assert_contains "$OUT" 'precondition_failed' 'wide file mode precondition'
assert_not_contains "$OUT" 'file-fixture-secret' 'wide file mode never leaks token'
chmod 600 "$TEST_TMP/token"
OUT=$(EXPECT_ENV=1 FAKE_ENDPOINT_TOKEN=env-fixture AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=env-fixture FAKE_PRESENT=true DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen_local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude" 2>&1); RC=$?
assert_eq 0 "$RC" 'env token authors with file present'
assert_contains "$OUT" '"status": "authored"' 'env token status authored'
# Exercise the real resolver as well as the stubbed preflight seam.
cp "$REPO_ROOT/scripts/resolve-endpoint.sh" "$TEST_TMP/repo/scripts/resolve-endpoint.sh"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:1234
OUT=$(DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen_local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude" 2>&1); RC=$?
assert_eq 0 "$RC" 'real resolver file token authors'
assert_contains "$OUT" '"status": "authored"' 'real resolver status authored'
assert_not_contains "$OUT" 'file-fixture-secret' 'real resolver output never leaks token'
# anthropic-compatible never receives the file token, so a _TOKEN_FILE alone must not mark it ready.
# The stub resolver reports ready only when the endpoint's _TOKEN variable reaches it non-empty,
# which is exactly what --with-file-token injects.
cat > "$TEST_TMP/repo/scripts/resolve-endpoint.sh" <<'EOF2'
#!/usr/bin/env bash
if [ -n "${AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN:-}" ]; then
  printf '{"base_url":"http://127.0.0.1:1234","token_env":"AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN","token_present":true,"transport_security":"loopback"}\n'; exit 0
fi
printf '{"base_url":"http://127.0.0.1:1234","token_env":"AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN","token_present":false,"missing":["token"],"transport_security":"loopback"}\n'; exit 1
EOF2
chmod +x "$TEST_TMP/repo/scripts/resolve-endpoint.sh"
OUT=$(DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner anthropic-compatible --endpoint qwen_local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude" 2>&1); RC=$?
assert_eq 2 "$RC" 'anthropic-compatible with only a file token is not ready'
assert_contains "$OUT" 'not ready' 'anthropic-compatible file-only reports not ready'
assert_not_contains "$OUT" 'file-fixture-secret' 'anthropic-compatible output never leaks token'
finalize_test
