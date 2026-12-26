#!/usr/bin/env bash
# resolve-endpoint-transport.test.sh — pin endpoint transport consistency:
#   1. http private-range IP literal WITH AUTOPILOT_ENDPOINT_<NAME>_TRANSPORT=plaintext-private
#      -> ready:true, url_safe:true, transport_security:plaintext_private
#   2. SAME http private-range endpoint WITHOUT the opt-in
#      -> ready:false, missing[] contains url_unsafe + transport_optin_required,
#         and dispatch-hetero.sh notes an unlisted --endpoint instead of refusing it
#   3. http HOSTNAME endpoint (DNS name, not IP literal) even WITH the opt-in
#      -> ready:false, missing[] contains url_unsafe
#   4. Unlisted endpoint name with --runner local
#      -> dispatch-hetero.sh prints a NOTE and does not refuse the name

. "$(dirname "$0")/lib.sh"
pin_fake_build_host

RESOLVE_SH="$REPO_ROOT/scripts/resolve-endpoint.sh"
DISPATCH_SH="$REPO_ROOT/scripts/dispatch-hetero.sh"
EMPTY_ENV="$TEST_TMP/nonexistent-endpoints.env"

# 1. http private-range literal WITH plaintext-private opt-in
rc=0
out="$(
  AUTOPILOT_ENDPOINTS_ENV="$EMPTY_ENV" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://10.1.2.3:8780" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="fake-token-not-a-secret" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT="plaintext-private" \
  bash "$RESOLVE_SH" glm_local 2>/dev/null
)" || rc=$?
assert_eq "0" "$rc" "private-range http with plaintext-private opt-in exits 0"
assert_contains "$out" '"ready":true' "private-range http with opt-in is ready:true"
assert_contains "$out" '"url_safe":true' "private-range http with opt-in is url_safe:true"
assert_contains "$out" '"transport_security":"plaintext_private"' "private-range http with opt-in has transport_security:plaintext_private"

# 2. SAME http private-range endpoint WITHOUT the opt-in
rc=0
out="$(
  AUTOPILOT_ENDPOINTS_ENV="$EMPTY_ENV" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://10.1.2.3:8780" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="fake-token-not-a-secret" \
  bash "$RESOLVE_SH" glm_local 2>/dev/null
)" || rc=$?
assert_eq "1" "$rc" "private-range http without opt-in exits 1"
assert_contains "$out" '"ready":false' "private-range http without opt-in is ready:false"
assert_contains "$out" '"url_unsafe"' "private-range http without opt-in missing[] has url_unsafe"
assert_contains "$out" '"transport_optin_required"' "private-range http without opt-in missing[] has transport_optin_required"
if ! grep -q 'NOTE — --endpoint' "$DISPATCH_SH"; then
  fail "dispatch-hetero.sh missing unlisted-endpoint NOTE"
fi
if grep -q 'refuses unlisted --endpoint' "$DISPATCH_SH"; then
  fail "dispatch-hetero.sh still refuses an unlisted --endpoint"
fi

# 3. http HOSTNAME endpoint (DNS name, not IP literal) even WITH the opt-in
rc=0
out="$(
  AUTOPILOT_ENDPOINTS_ENV="$EMPTY_ENV" \
  AUTOPILOT_ENDPOINT_TEST_HOST_URL="http://gateway.internal.example:8780" \
  AUTOPILOT_ENDPOINT_TEST_HOST_TOKEN="fake-token-not-a-secret" \
  AUTOPILOT_ENDPOINT_TEST_HOST_TRANSPORT="plaintext-private" \
  bash "$RESOLVE_SH" test_host 2>/dev/null
)" || rc=$?
assert_eq "1" "$rc" "http hostname with plaintext-private opt-in exits 1"
assert_contains "$out" '"ready":false' "http hostname with opt-in is ready:false"
assert_contains "$out" '"url_unsafe"' "http hostname with opt-in missing[] has url_unsafe"

# 4. Unlisted endpoint name with --runner local -> NOTE, not a refusal of the name.
# apply_runner_local runs only after the caller is inside a git checkout.
UNLISTED_REPO="$TEST_TMP/unlisted-repo"
mkdir -p "$UNLISTED_REPO" "$TEST_TMP/unlisted-tmp"
git -C "$UNLISTED_REPO" init -q
git -C "$UNLISTED_REPO" config user.email t@example.com
git -C "$UNLISTED_REPO" config user.name T
git -C "$UNLISTED_REPO" commit -q --allow-empty -m base
printf 'x\n' > "$TEST_TMP/unlisted-prompt.txt"
rc=0
err="$(
  cd "$UNLISTED_REPO" && AUTOPILOT_ENDPOINTS_ENV="$EMPTY_ENV" TMPDIR="$TEST_TMP/unlisted-tmp" \
  bash "$DISPATCH_SH" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" \
    --endpoint unlisted_test_ep --prompt-file "$TEST_TMP/unlisted-prompt.txt" --branch feat/unlisted 2>&1 >/dev/null
)" || rc=$?
assert_contains "$err" "NOTE — --endpoint unlisted_test_ep is not listed" "unlisted endpoint prints a NOTE"
assert_not_contains "$err" "refuses unlisted --endpoint" "unlisted endpoint is not refused"

# 5. No token: loopback and opted-in private-range endpoints are ready; public ones are not.
res() { # <name> <url> [transport] -> out, rc (no token variable is set at all)
  rc=0
  out="$(
    AUTOPILOT_ENDPOINTS_ENV="$EMPTY_ENV" \
    env "AUTOPILOT_ENDPOINT_$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')_URL=$2" \
        "AUTOPILOT_ENDPOINT_$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')_TRANSPORT=${3:-}" \
    bash "$RESOLVE_SH" "$1" 2>/dev/null
  )" || rc=$?
}
res nt_loop "http://127.0.0.1:8780"
assert_eq "0" "$rc" "no token: loopback http exits 0"
assert_contains "$out" '"ready":true' "no token: loopback http is ready:true"
assert_contains "$out" '"token_present":false' "no token: loopback http still reports token_present:false"
res nt_loop6 "http://[::1]:8780"
assert_contains "$out" '"ready":true' "no token: loopback IPv6 is ready:true"
res nt_priv "http://10.1.2.3:8780" plaintext-private
assert_eq "0" "$rc" "no token: private-range http with opt-in exits 0"
assert_contains "$out" '"ready":true' "no token: private-range http with opt-in is ready:true"
# reverse probes: the token is still required wherever the transport is not local
res nt_pub "https://api.example.com/anthropic"
assert_eq "1" "$rc" "no token: public https exits 1"
assert_contains "$out" '"ready":false' "no token: public https is ready:false"
res nt_privnooptin "http://10.1.2.3:8780"
assert_contains "$out" '"ready":false' "no token: private-range http without opt-in is ready:false"
res nt_pubhttp "http://8.8.8.8:8780" plaintext-private
assert_contains "$out" '"ready":false' "no token: public IP over plaintext is ready:false"
res nt_host "http://gateway.internal.example:8780" plaintext-private
assert_contains "$out" '"ready":false' "no token: http hostname is ready:false"

finalize_test
