#!/usr/bin/env bash
# BL-0448: anthropic-compatible accepts http private-range literals only with the
# named endpoint's plaintext-private opt-in, bound to that endpoint's URL.
# No non-loopback connection: an accepted URL still stops at the missing-token
# precondition, before postMessages.
. "$(dirname "$0")/lib.sh"
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
JS="$REPO_ROOT/scripts/dispatch-anthropic-review.js"
DR="$REPO_ROOT/scripts/dispatch-review.sh"
DIFF="$TEST_TMP/d.diff"
printf 'diff --git a/x b/x\n+x\n' > "$DIFF"
NONE="$TEST_TMP/no-endpoints.env"

REAL_NODE="$(command -v node)"
SENTINEL="$TEST_TMP/bin"
mkdir -p "$SENTINEL"
for bin in curl wget nc ssh; do
  printf '#!/bin/sh\necho %s >> "$TEST_NET_SENTINEL"\nexit 99\n' "$bin" > "$SENTINEL/$bin"
  chmod +x "$SENTINEL/$bin"
done
export TEST_NET_SENTINEL="$TEST_TMP/net-called"
export PATH="$SENTINEL:$(dirname "$REAL_NODE"):/usr/bin:/bin"

js() {
  local url="$1"
  shift
  local -a envargs=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do
    envargs+=("$1")
    shift
  done
  [ "${1:-}" = "--" ] && shift
  timeout 15 env \
    -u ANTHROPIC_COMPATIBLE_AUTH_TOKEN -u MINIMAX_API_KEY \
    -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY \
    -u AUTOPILOT_REVIEW_RESOLVED_BASE_URL -u AUTOPILOT_REVIEW_RESOLVED_TRANSPORT \
    -u AUTOPILOT_FLEET_TASK_ENDPOINT \
    -u AUTOPILOT_ENDPOINT_LAN_URL -u AUTOPILOT_ENDPOINT_LAN_TRANSPORT \
    -u AUTOPILOT_ENDPOINT_LAN_TOKEN \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINTS_ENV="$NONE" \
    PATH="$PATH" TEST_NET_SENTINEL="$TEST_NET_SENTINEL" \
    "${envargs[@]}" \
    node "$JS" --model X --diff-file "$DIFF" --timeout-ms 1000 --base-url "$url" \
    "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

assert_rejected() {
  local rc=$?
  local label="$1"
  assert_eq "2" "$rc" "$label exits 2"
  assert_contains "$(cat "$TEST_TMP/out")" "must use https://" "$label names the https rule"
  assert_file_absent "$TEST_NET_SENTINEL" "$label makes no network client call"
}

assert_accepted_before_connect() {
  local rc=$?
  local label="$1"
  assert_eq "2" "$rc" "$label stops before connect (no token)"
  assert_contains "$(cat "$TEST_TMP/out")" "missing explicit compatible auth token" "$label passed the URL check"
  assert_not_contains "$(cat "$TEST_TMP/out")" "must use https://" "$label did not reject the private URL"
  assert_file_absent "$TEST_NET_SENTINEL" "$label makes no network client call"
}

# Accepted: named endpoint, transport exactly plaintext-private, URL matches (slash-insensitive).
js "http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://<private-ip>:9/" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="plaintext-private" \
  -- --endpoint lan
assert_accepted_before_connect "opt-in private literal"

# Fleet env names the endpoint when --endpoint is absent (dispatch-review.sh sets it).
js "http://<private-ip>:9" \
  AUTOPILOT_FLEET_TASK_ENDPOINT="lan" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="plaintext-private"
assert_accepted_before_connect "fleet endpoint env"

# URL not in env: only the resolver class passed by dispatch-review.sh, bound to its URL.
js "http://<private-ip>:9" \
  AUTOPILOT_REVIEW_RESOLVED_BASE_URL="http://<private-ip>:9/" \
  AUTOPILOT_REVIEW_RESOLVED_TRANSPORT="plaintext_private" \
  -- --endpoint lan
assert_accepted_before_connect "resolved class when URL env is absent"

# Rejected.
js "http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://<private-ip>:9" \
  -- --endpoint lan
assert_rejected "no opt-in"

js "http://8.8.8.8:9" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://8.8.8.8:9" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="plaintext-private" \
  -- --endpoint lan
assert_rejected "public IP"

js "http://172.15.0.1:9" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://172.15.0.1:9" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="plaintext-private" \
  -- --endpoint lan
assert_rejected "172 outside private range"

js "http://gateway.internal:9" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://gateway.internal:9" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="plaintext-private" \
  -- --endpoint lan
assert_rejected "hostname"

js "http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="cleartext" \
  -- --endpoint lan
assert_rejected "unknown transport value"

js "http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="plaintext-private" \
  -- --endpoint lan
assert_rejected "opt-in URL does not match the base URL"

js "http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="plaintext-private"
assert_rejected "opt-in without an endpoint name"

# A visible URL env wins: a spoofed resolved class cannot widen it.
js "http://<private-ip>:9" \
  AUTOPILOT_ENDPOINT_LAN_URL="http://<private-ip>:9" \
  AUTOPILOT_REVIEW_RESOLVED_BASE_URL="http://<private-ip>:9" \
  AUTOPILOT_REVIEW_RESOLVED_TRANSPORT="plaintext_private" \
  -- --endpoint lan
assert_rejected "resolved class does not replace a missing transport var"

js "http://<private-ip>:9" \
  AUTOPILOT_REVIEW_RESOLVED_BASE_URL="http://<private-ip>:9" \
  AUTOPILOT_REVIEW_RESOLVED_TRANSPORT="plaintext_private" \
  -- --endpoint lan
assert_rejected "resolved class bound to a different URL"

# dispatch-review.sh forwards the resolver class when the URL is only in the endpoints file.
EF="$TEST_TMP/endpoints.env"
printf 'AUTOPILOT_ENDPOINT_LAN_URL=http://<private-ip>:9\nAUTOPILOT_ENDPOINT_LAN_TOKEN=fake-token-not-a-secret\n' > "$EF"
chmod 600 "$EF"
cat > "$SENTINEL/node" <<EOF
#!/bin/bash
for a in "\$@"; do
  case "\$a" in
    *dispatch-anthropic-review.js*)
      printf '%s\n' "\${AUTOPILOT_REVIEW_RESOLVED_BASE_URL-}" > "$TEST_TMP/resolved-url"
      printf '%s\n' "\${AUTOPILOT_REVIEW_RESOLVED_TRANSPORT-}" > "$TEST_TMP/resolved-transport"
      exit 0
      ;;
  esac
done
exec "$REAL_NODE" "\$@"
EOF
chmod +x "$SENTINEL/node"
timeout 30 env -u AUTOPILOT_ENDPOINT_LAN_URL \
  AUTOPILOT_ENDPOINTS_ENV="$EF" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="plaintext-private" \
  AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_TEST_CN_GATE_OFF=1 \
  AUTOPILOT_DISPATCH_RUNS_DIR="$AUTOPILOT_DISPATCH_RUNS_DIR" \
  PATH="$PATH" \
  bash "$DR" --runner anthropic-compatible --model GLM-5 --endpoint lan \
  --diff-file "$DIFF" --timeout 5s >"$TEST_TMP/review.out" 2>"$TEST_TMP/review.err" || true
assert_eq "http://<private-ip>:9" "$(cat "$TEST_TMP/resolved-url")" "dispatcher passes the resolved base URL"
assert_eq "plaintext_private" "$(cat "$TEST_TMP/resolved-transport")" "dispatcher passes plaintext_private"
assert_file_absent "$TEST_NET_SENTINEL" "dispatcher path makes no network client call"

rm -f "$TEST_TMP/resolved-url" "$TEST_TMP/resolved-transport"
timeout 30 env -u AUTOPILOT_ENDPOINT_LAN_URL -u AUTOPILOT_ENDPOINT_LAN_TRANSPORT \
  AUTOPILOT_ENDPOINTS_ENV="$EF" \
  AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_TEST_CN_GATE_OFF=1 \
  AUTOPILOT_DISPATCH_RUNS_DIR="$AUTOPILOT_DISPATCH_RUNS_DIR" \
  PATH="$PATH" \
  bash "$DR" --runner anthropic-compatible --model GLM-5 --endpoint lan \
  --diff-file "$DIFF" --timeout 5s >"$TEST_TMP/review-no.out" 2>"$TEST_TMP/review-no.err" || true
assert_file_absent "$TEST_TMP/resolved-url" "no opt-in never starts the reviewer"
assert_contains "$(cat "$TEST_TMP/review-no.err" "$TEST_TMP/review-no.out")" "not ready" "no opt-in is not ready"

finalize_test
