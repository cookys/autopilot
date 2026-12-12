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
for present in false true; do
  OUT=$(FAKE_PRESENT="$present" DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin /nonexistent/fixture-runner 2>&1); RC=$?
  if [ "$present" = false ]; then
    assert_eq 2 "$RC" 'missing token exits 2'
    assert_contains "$OUT" '"status": "precondition_failed"' 'missing token fails precondition'
    assert_contains "$OUT" '沒有權杖' 'missing token diagnostic'
  else
    assert_not_contains "$OUT" '沒有權杖' 'present token passes token preflight'
    assert_contains "$OUT" 'fixture-runner' 'present token reaches runner check'
  fi
done
OUT=$(FAKE_PRESENT=false FAKE_RC=1 DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen_local --model qwen-local --prompt-file "$TEST_TMP/prompt" --bin /nonexistent/fixture-runner 2>&1); RC=$?
assert_eq 2 "$RC" 'unready endpoint exits 2'
assert_contains "$OUT" '沒有權杖' 'unready endpoint reports missing token'
OUT=$(FAKE_PRESENT=false DISPATCH_QUIET=1 bash "$TEST_TMP/repo/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen4_35b_local --model qwen4-a3b --prompt-file "$TEST_TMP/prompt" --bin /nonexistent/fixture-runner 2>&1)
assert_not_contains "$OUT" '沒有權杖' 'no_token endpoint passes token preflight'
assert_contains "$OUT" 'fixture-runner' 'no_token endpoint reaches runner check'
finalize_test
