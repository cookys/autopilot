# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_KIMI_LOCAL_ALLOW=1  # Test-only: this suite uses fake Kimi binaries.
# PM 01M7975S: bash spawn paths. Parent token test-token-A reaches the child as
# sha256(test-token-A). A declared token seat with no token exits non-zero and the
# stub is never invoked. An ordinary seat (no flag) is unchanged.
# The stub writes only the sha256. It never writes the token.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
# Default /tmp/autopilot-ticket-locks-<uid> is shared with every other suite that uses
# lib.sh's synthetic AUTOPILOT_FLEET_TASK; a leftover flock there makes dispatch-hetero
# answer lane_busy (exit 0) and the hetero cases never reach the token-seat guard.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
unset CLAUDE_CODE_OAUTH_TOKEN AUTOPILOT_TOKEN_SEAT AUTOPILOT_ENDPOINTS_ENV ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
export TMPDIR="$TEST_TMP/tmp"
mkdir -p "$TMPDIR"
export AUTOPILOT_ACCOUNTS_DIR="$TEST_TMP/no-accounts"
export AUTOPILOT_SETTLE_MS=10 DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_TESTEP_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_TESTEP_TOKEN="fake-token-0000"
export AUTOPILOT_ENDPOINT_PREPROBE=off
REAL="$TEST_TMP/real-claude"
mkdir -p "$REAL"
seed_fake_claude_credentials "$REAL"
export CLAUDE_CONFIG_DIR="$REAL"
SHA_FILE="$TEST_TMP/sha"
INVOKED="$TEST_TMP/invoked"
BASE_FILE="$TEST_TMP/base-url"
BIN="$TEST_TMP/bin"
mkdir -p "$BIN"
cat > "$BIN/claude" <<EOF
#!/usr/bin/env bash
printf '%s' "\${CLAUDE_CODE_OAUTH_TOKEN-}" | sha256sum | awk '{print \$1}' > "$SHA_FILE"
: > "$INVOKED"
printf '%s' "\${ANTHROPIC_BASE_URL-}" > "$BASE_FILE"
printf 'STUB_BASE_URL=%s\n' "\${ANTHROPIC_BASE_URL-}" >&2
printf 'STUB_OAUTH_SHA=%s\n' "\$(printf '%s' "\${CLAUDE_CODE_OAUTH_TOKEN-}" | sha256sum | awk '{print \$1}')" >&2
printf '%s\n' '{"verdict":"READY","findings":[]}'
printf '%s\n' '{"type":"result","is_error":false,"result":"done"}'
EOF
chmod +x "$BIN/claude"
export PATH="$BIN:$PATH"
TOKEN_A="test-token-A"
EXPECT="$(printf '%s' "$TOKEN_A" | sha256sum | awk '{print $1}')"
EMPTY_SHA="$(printf '%s' "" | sha256sum | awk '{print $1}')"
DIFF="$TEST_TMP/d.diff"
PROMPT="$TEST_TMP/p.txt"
printf 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n' > "$DIFF"
printf 'Return a small JSON object.\n' > "$PROMPT"
REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh"
PROBE="$REPO_ROOT/scripts/probe-engine-capability.sh"
FAKE_URL="http://127.0.0.1:9/anthropic"
FAKE_AUTH="fake-token-0000"
FAKE_KEY="fake-key-0000"

reset_stub() { rm -f "$SHA_FILE" "$INVOKED" "$BASE_FILE"; }
see_sha() { cat "$SHA_FILE" 2>/dev/null || true; }

# rail <review|author> <claude-native|cc-shim> [auto|none] -- extra env is already exported
run_rail() {
  local kind="$1" runner="$2" ep_mode="${3:-auto}"
  if [ "$kind" = review ]; then
    local ep=()
    if [ "$runner" = cc-shim ] && [ "$ep_mode" = "auto" ]; then
      ep=(--endpoint TESTEP)
    fi
    "$REVIEW" --runner "$runner" --model haiku --diff-file "$DIFF" --bin "$BIN/claude" --timeout 20s "${ep[@]}" < /dev/null
  else
    "$AUTHOR" --runner "$runner" --model haiku --prompt-file "$PROMPT" --bin "$BIN/claude" --timeout 20s < /dev/null
  fi
}

for kind in review author; do
  for runner in claude-native cc-shim; do
    reset_stub
    if [ "$runner" = cc-shim ]; then
      OUT="$(CLAUDE_CODE_OAUTH_TOKEN="$TOKEN_A" ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" run_rail "$kind" "$runner" 2>&1)"; RC=$?
    else
      OUT="$(CLAUDE_CODE_OAUTH_TOKEN="$TOKEN_A" run_rail "$kind" "$runner" 2>&1)"; RC=$?
    fi
    assert_file_exists "$INVOKED" "($kind $runner inherit) stub was invoked (rc=$RC)"
    assert_eq "$(see_sha)" "$EXPECT" "($kind $runner inherit) child sha prefix ${EXPECT:0:8}"

    # nothing (no OAuth token, no endpoint auth) -> refused
    reset_stub
    OUT="$(AUTOPILOT_TOKEN_SEAT=1 run_rail "$kind" "$runner" none 2>&1)"; RC=$?
    assert_neq "$RC" "0" "($kind $runner missing) exits non-zero"
    assert_contains "$OUT" "token seat refused" "($kind $runner missing) refusal"
    assert_file_absent "$INVOKED" "($kind $runner missing) stub never invoked"

    reset_stub
    if [ "$runner" = cc-shim ]; then
      OUT="$(ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" run_rail "$kind" "$runner" 2>&1)"; RC=$?
    else
      OUT="$(run_rail "$kind" "$runner" 2>&1)"; RC=$?
    fi
    assert_file_exists "$INVOKED" "($kind $runner ordinary) stub was invoked"
    assert_eq "$(see_sha)" "$EMPTY_SHA" "($kind $runner ordinary) no token injected"
  done
done

# review/author cc-shim endpoint seat matrix: endpoint + auth token -> allowed; incomplete -> refused.
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 run_rail review cc-shim auto 2>&1)"; RC=$?
assert_file_exists "$INVOKED" "(review cc-shim endpoint+token) stub was invoked (rc=$RC)"
assert_not_contains "$OUT" "token seat refused" "(review cc-shim endpoint+token) not refused"

reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" run_rail author cc-shim 2>&1)"; RC=$?
assert_file_exists "$INVOKED" "(author cc-shim endpoint+auth_token) stub was invoked (rc=$RC)"
assert_not_contains "$OUT" "token seat refused" "(author cc-shim endpoint+auth_token) not refused"

reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_API_KEY="$FAKE_KEY" run_rail author cc-shim 2>&1)"; RC=$?
assert_not_contains "$OUT" "token seat refused" "(author cc-shim endpoint+api_key) passes token seat guard"

reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" run_rail author cc-shim 2>&1)"; RC=$?
assert_neq "$RC" "0" "(author cc-shim endpoint without auth) exits non-zero"
assert_contains "$OUT" "token seat refused" "(author cc-shim endpoint without auth) refusal"
assert_file_absent "$INVOKED" "(author cc-shim endpoint without auth) stub never invoked"

reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" run_rail author cc-shim 2>&1)"; RC=$?
assert_neq "$RC" "0" "(author cc-shim auth without endpoint) exits non-zero"
assert_contains "$OUT" "token seat refused" "(author cc-shim auth without endpoint) refusal"
assert_file_absent "$INVOKED" "(author cc-shim auth without endpoint) stub never invoked"

# probe: the guard is before claude --version, so a missing token never starts the stub.
for runner in claude-native cc-shim; do
  reset_stub
  OUT="$(CLAUDE_CODE_OAUTH_TOKEN="$TOKEN_A" bash "$PROBE" quota --runner "$runner" --model claude-test --live-spend --store "$TEST_TMP/store-$runner" 2>&1)"; RC=$?
  assert_file_exists "$INVOKED" "(probe $runner inherit) stub was invoked (rc=$RC)"
  assert_eq "$(see_sha)" "$EXPECT" "(probe $runner inherit) child sha prefix ${EXPECT:0:8}"

  reset_stub
  OUT="$(AUTOPILOT_TOKEN_SEAT=1 bash "$PROBE" quota --runner "$runner" --model claude-test --live-spend --store "$TEST_TMP/store-$runner-miss" 2>&1)"; RC=$?
  assert_neq "$RC" "0" "(probe $runner missing) exits non-zero"
  assert_contains "$OUT" "token seat refused" "(probe $runner missing) refusal"
  assert_file_absent "$INVOKED" "(probe $runner missing) stub never invoked"
done

# probe cc-shim endpoint seat matrix (5 cases + --endpoint TESTEP)
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" bash "$PROBE" quota --runner cc-shim --model claude-test --live-spend --store "$TEST_TMP/store-ep-auth" 2>&1)"; RC=$?
assert_file_exists "$INVOKED" "(probe cc-shim endpoint+auth_token) stub was invoked (rc=$RC)"
assert_not_contains "$OUT" "token seat refused" "(probe cc-shim endpoint+auth_token) not refused"

reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_API_KEY="$FAKE_KEY" bash "$PROBE" quota --runner cc-shim --model claude-test --live-spend --store "$TEST_TMP/store-ep-key" 2>&1)"; RC=$?
assert_file_exists "$INVOKED" "(probe cc-shim endpoint+api_key) stub was invoked (rc=$RC)"
assert_not_contains "$OUT" "token seat refused" "(probe cc-shim endpoint+api_key) not refused"

reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 bash "$PROBE" quota --runner cc-shim --model claude-test --endpoint TESTEP --live-spend --store "$TEST_TMP/store-ep-named" 2>&1)"; RC=$?
assert_file_exists "$INVOKED" "(probe cc-shim --endpoint TESTEP) stub was invoked (rc=$RC)"
assert_not_contains "$OUT" "token seat refused" "(probe cc-shim --endpoint TESTEP) not refused"

reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" bash "$PROBE" quota --runner cc-shim --model claude-test --live-spend --store "$TEST_TMP/store-ep-noauth" 2>&1)"; RC=$?
assert_eq "$RC" "78" "(probe cc-shim endpoint without auth) exits 78"
assert_contains "$OUT" "token seat refused" "(probe cc-shim endpoint without auth) refusal"
assert_file_absent "$INVOKED" "(probe cc-shim endpoint without auth) stub never invoked"

reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" bash "$PROBE" quota --runner cc-shim --model claude-test --live-spend --store "$TEST_TMP/store-ep-nourl" 2>&1)"; RC=$?
assert_eq "$RC" "78" "(probe cc-shim auth without endpoint) exits 78"
assert_contains "$OUT" "token seat refused" "(probe cc-shim auth without endpoint) refusal"
assert_file_absent "$INVOKED" "(probe cc-shim auth without endpoint) stub never invoked"

# kimi is not a token seat path: the flag must not refuse it.
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 bash "$PROBE" quota --runner kimi --model fixture --store "$TEST_TMP/store-kimi" 2>&1)"; RC=$?
assert_not_contains "$OUT" "token seat refused" "(probe kimi) flag does not refuse a non-claude runner"

# hetero cc-shim: guarded before command -v; explicit endpoint auth is allowed, missing/incomplete is refused.
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh"
run_cc_raw() { (cd "$SBX" && "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --model claude-sonnet-4-6 --effort low --prompt-file "$PROMPT" --context-window off --branch "$1" 2>&1); }
run_cc() { ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" run_cc_raw "$1"; }
reset_stub
OUT="$(CLAUDE_CODE_OAUTH_TOKEN="$TOKEN_A" run_cc feat/cc-inherit)"; RC=$?
assert_file_exists "$INVOKED" "(hetero cc-shim inherit) stub was invoked (rc=$RC)"
# 3d53e906fe: cc-shim exec unsets CLAUDE_CODE_OAUTH_TOKEN so the child cannot fall back to host login.
assert_eq "$(see_sha)" "$EMPTY_SHA" "(hetero cc-shim inherit) child does not receive the parent oauth token"
# endpoint + auth token -> allowed
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 run_cc feat/cc-ep-auth)"; RC=$?
assert_file_exists "$INVOKED" "(hetero cc-shim endpoint+auth_token) stub was invoked (rc=$RC)"
assert_not_contains "$OUT" "token seat refused" "(hetero cc-shim endpoint+auth_token) not refused"
# endpoint + api key -> passes token seat guard (cc-shim later enforces ANTHROPIC_AUTH_TOKEN)
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_API_KEY="$FAKE_KEY" run_cc_raw feat/cc-ep-key)"; RC=$?
assert_not_contains "$OUT" "token seat refused" "(hetero cc-shim endpoint+api_key) passes token seat guard"
# endpoint without auth -> refused
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" run_cc_raw feat/cc-ep-noauth)"; RC=$?
assert_neq "$RC" "0" "(hetero cc-shim endpoint without auth) exits non-zero"
assert_contains "$OUT" "token seat refused" "(hetero cc-shim endpoint without auth) refusal"
assert_file_absent "$INVOKED" "(hetero cc-shim endpoint without auth) stub never invoked"
# auth without endpoint -> refused
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" run_cc_raw feat/cc-ep-nourl)"; RC=$?
assert_neq "$RC" "0" "(hetero cc-shim auth without endpoint) exits non-zero"
assert_contains "$OUT" "token seat refused" "(hetero cc-shim auth without endpoint) refusal"
assert_file_absent "$INVOKED" "(hetero cc-shim auth without endpoint) stub never invoked"
# nothing -> refused
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 run_cc_raw feat/cc-missing)"; RC=$?
assert_neq "$RC" "0" "(hetero cc-shim missing) exits non-zero"
assert_contains "$OUT" "token seat refused" "(hetero cc-shim missing) refusal"
assert_file_absent "$INVOKED" "(hetero cc-shim missing) stub never invoked"

# eval-batch wrapper: the generated claude on PATH is the spawn.
EVAL_STUB="$TEST_TMP/eval-stub.sh"
cat > "$EVAL_STUB" <<EOF
#!/usr/bin/env bash
claude -p hi
printf '%s' "\$?" > "$TEST_TMP/wrap-rc"
EOF
chmod +x "$EVAL_STUB"
reset_stub
CLAUDE_CODE_OAUTH_TOKEN="$TOKEN_A" RUN_EVAL_CMD="$EVAL_STUB" bash "$REPO_ROOT/scripts/run-eval-batch.sh" --selftest >/dev/null 2>&1 || true
assert_file_exists "$INVOKED" "(eval-batch inherit) wrapper reached the stub"
assert_eq "$(see_sha)" "$EXPECT" "(eval-batch inherit) child sha prefix ${EXPECT:0:8}"
reset_stub
rm -f "$TEST_TMP/wrap-rc"
AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" RUN_EVAL_CMD="$EVAL_STUB" bash "$REPO_ROOT/scripts/run-eval-batch.sh" --selftest >/dev/null 2>&1 || true
assert_file_exists "$INVOKED" "(eval-batch endpoint+auth_token) wrapper reached the stub"
reset_stub
rm -f "$TEST_TMP/wrap-rc"
AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_API_KEY="$FAKE_KEY" RUN_EVAL_CMD="$EVAL_STUB" bash "$REPO_ROOT/scripts/run-eval-batch.sh" --selftest >/dev/null 2>&1 || true
assert_file_exists "$INVOKED" "(eval-batch endpoint+api_key) wrapper reached the stub"
reset_stub
rm -f "$TEST_TMP/wrap-rc"
AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" RUN_EVAL_CMD="$EVAL_STUB" bash "$REPO_ROOT/scripts/run-eval-batch.sh" --selftest >/dev/null 2>&1 || true
assert_file_absent "$INVOKED" "(eval-batch endpoint without auth) stub never invoked"
assert_eq "$(cat "$TEST_TMP/wrap-rc" 2>/dev/null || true)" "78" "(eval-batch endpoint without auth) wrapper exits 78"
reset_stub
rm -f "$TEST_TMP/wrap-rc"
AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" RUN_EVAL_CMD="$EVAL_STUB" bash "$REPO_ROOT/scripts/run-eval-batch.sh" --selftest >/dev/null 2>&1 || true
assert_file_absent "$INVOKED" "(eval-batch auth without endpoint) stub never invoked"
assert_eq "$(cat "$TEST_TMP/wrap-rc" 2>/dev/null || true)" "78" "(eval-batch auth without endpoint) wrapper exits 78"
reset_stub
rm -f "$TEST_TMP/wrap-rc"
AUTOPILOT_TOKEN_SEAT=1 RUN_EVAL_CMD="$EVAL_STUB" bash "$REPO_ROOT/scripts/run-eval-batch.sh" --selftest >/dev/null 2>&1 || true
assert_file_absent "$INVOKED" "(eval-batch missing) stub never invoked"
assert_eq "$(cat "$TEST_TMP/wrap-rc" 2>/dev/null || true)" "78" "(eval-batch missing) wrapper exits 78"

# eval-account wrapper, the same guard the account-inactive eval path installs.
WRAP_DIR="$TEST_TMP/ea-wrap"
# shellcheck source=/dev/null
. "$REPO_ROOT/scripts/lib/eval-account.sh"
export EVAL_ACCOUNT_SH="$REPO_ROOT/scripts/lib/eval-account.sh"
export EVAL_ACCOUNT_ACTIVE=0
eval_account_install_wrapper "$WRAP_DIR" "$BIN/claude"
reset_stub
CLAUDE_CODE_OAUTH_TOKEN="$TOKEN_A" "$WRAP_DIR/claude" -p hi >/dev/null
assert_eq "$(see_sha)" "$EXPECT" "(eval-account wrapper inherit) child sha prefix ${EXPECT:0:8}"
reset_stub
AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" "$WRAP_DIR/claude" -p hi >/dev/null
assert_file_exists "$INVOKED" "(eval-account wrapper endpoint+auth_token) pinned claude invoked"
reset_stub
AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_API_KEY="$FAKE_KEY" "$WRAP_DIR/claude" -p hi >/dev/null
assert_file_exists "$INVOKED" "(eval-account wrapper endpoint+api_key) pinned claude invoked"
reset_stub
EA_OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" "$WRAP_DIR/claude" -p hi 2>&1)" && EA_RC=0 || EA_RC=$?
assert_eq "$EA_RC" "78" "(eval-account wrapper endpoint without auth) exits 78"
assert_contains "$EA_OUT" "token seat refused" "(eval-account wrapper endpoint without auth) refusal"
assert_file_absent "$INVOKED" "(eval-account wrapper endpoint without auth) pinned claude never invoked"
reset_stub
EA_OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" "$WRAP_DIR/claude" -p hi 2>&1)" && EA_RC=0 || EA_RC=$?
assert_eq "$EA_RC" "78" "(eval-account wrapper auth without endpoint) exits 78"
assert_contains "$EA_OUT" "token seat refused" "(eval-account wrapper auth without endpoint) refusal"
assert_file_absent "$INVOKED" "(eval-account wrapper auth without endpoint) pinned claude never invoked"
reset_stub
EA_OUT="$(AUTOPILOT_TOKEN_SEAT=1 "$WRAP_DIR/claude" -p hi 2>&1)" && EA_RC=0 || EA_RC=$?
assert_eq "$EA_RC" "78" "(eval-account wrapper missing) exits 78"
assert_contains "$EA_OUT" "token seat refused" "(eval-account wrapper missing) refusal"
assert_file_absent "$INVOKED" "(eval-account wrapper missing) pinned claude never invoked"
reset_stub
"$WRAP_DIR/claude" -p hi >/dev/null
assert_eq "$(see_sha)" "$EMPTY_SHA" "(eval-account wrapper ordinary) no token injected"

# skill-opt: a declared seat must not open the host credentials file; endpoint + auth is allowed.
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 bash "$REPO_ROOT/scripts/run-skill-opt.sh" tokseat-no-such 2>&1)" && SK_RC=0 || SK_RC=$?
assert_eq "$SK_RC" "78" "(skill-opt missing) exits 78"
assert_contains "$OUT" "token seat refused" "(skill-opt missing) refusal"
assert_not_contains "$OUT" "credentials.json" "(skill-opt missing) did not look for a credentials file"
assert_file_absent "$INVOKED" "(skill-opt missing) stub never invoked"
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" bash "$REPO_ROOT/scripts/run-skill-opt.sh" tokseat-no-such 2>&1)" && SK_RC=0 || SK_RC=$?
assert_eq "$SK_RC" "78" "(skill-opt endpoint without auth) exits 78"
assert_contains "$OUT" "token seat refused" "(skill-opt endpoint without auth) refusal"
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" bash "$REPO_ROOT/scripts/run-skill-opt.sh" tokseat-no-such 2>&1)" && SK_RC=0 || SK_RC=$?
assert_eq "$SK_RC" "78" "(skill-opt auth without endpoint) exits 78"
assert_contains "$OUT" "token seat refused" "(skill-opt auth without endpoint) refusal"
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_AUTH_TOKEN="$FAKE_AUTH" bash "$REPO_ROOT/scripts/run-skill-opt.sh" tokseat-no-such 2>&1)" && SK_RC=0 || SK_RC=$?
assert_neq "$SK_RC" "78" "(skill-opt endpoint+auth_token) passes token seat guard"
assert_not_contains "$OUT" "token seat refused" "(skill-opt endpoint+auth_token) not refused"
assert_not_contains "$OUT" "credentials.json" "(skill-opt endpoint+auth_token) did not open a credentials file"
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="$FAKE_URL" ANTHROPIC_API_KEY="$FAKE_KEY" bash "$REPO_ROOT/scripts/run-skill-opt.sh" tokseat-no-such 2>&1)" && SK_RC=0 || SK_RC=$?
assert_neq "$SK_RC" "78" "(skill-opt endpoint+api_key) passes token seat guard"
assert_not_contains "$OUT" "token seat refused" "(skill-opt endpoint+api_key) not refused"
assert_not_contains "$OUT" "credentials.json" "(skill-opt endpoint+api_key) did not open a credentials file"
OUT="$(CLAUDE_CODE_OAUTH_TOKEN="$TOKEN_A" AUTOPILOT_TOKEN_SEAT=1 bash "$REPO_ROOT/scripts/run-skill-opt.sh" tokseat-no-such 2>&1)" && SK_RC=0 || SK_RC=$?
assert_neq "$SK_RC" "0" "(skill-opt token present) still stops on the missing eval file"
assert_not_contains "$OUT" "credentials.json" "(skill-opt token present) did not open a credentials file"
assert_not_contains "$OUT" "$TOKEN_A" "(skill-opt token present) does not print the token"

# hetero cc-shim + tokenless local endpoint (loopback, no bearer): not refused; the child gets the local
# base_url and never the oauth token (no host-login fallback). Without --endpoint the same env stays refused.
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:9"
run_cc_local() { (cd "$SBX" && AUTOPILOT_TEST_CN_GATE_OFF=1 "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --model Qwen4-35B-A3B --effort low --endpoint qwen4_35b_local --sandbox bwrap --prompt-file "$PROMPT" --context-window off --branch "$1" 2>&1); }
# This dispatch runs the sealed bwrap sandbox (local endpoint -> --sandbox-root
# exam), whose preflight fail-closes when bwrap cannot create a namespace on
# this host. That is a host capability, not a product failure: probe the same
# --unshare-net start the seal preflight needs and SKIP only the relay cases
# when it cannot start (not a pass). The reverse case below needs no sandbox
# and always runs.
if ! command -v bwrap >/dev/null 2>&1 || ! bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind / / --proc /proc --dev /dev --tmpfs /tmp \
     --clearenv --setenv PATH /usr/bin:/bin -- true >/dev/null 2>&1; then
  echo "SKIP [token-seat-spawn-paths] (hetero cc-shim tokenless local endpoint) bwrap --unshare-net cannot start on this host (not a pass); relay cases not run"
else
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 run_cc_local feat/cc-local-tokenless)"; RC=$?
assert_not_contains "$OUT" "token seat refused" "(hetero cc-shim tokenless local endpoint) not refused"
# bwrap makes TEST_TMP read-only for the child, so the stub reports on stderr and we read the agent log.
LOGF="$(printf '%s' "$OUT" | grep -o '"agent_log": "[^"]*' | cut -d'"' -f4)"
assert_contains "$(cat "$LOGF" 2>/dev/null)" "STUB_BASE_URL=" "(hetero cc-shim tokenless local endpoint) stub was invoked (rc=$RC)"
# The named-endpoint worker now gets a per-dispatch random-port loopback relay
# (no_redirect_relay_start), not the endpoint's lease port 9: assert loopback
# with a numeric port that differs from the lease port.
_RELAY_BASE="$(grep -o 'STUB_BASE_URL=http://127\.0\.0\.1:[0-9]*' "$LOGF" | head -1 | cut -d: -f3)"
assert_contains "$(cat "$LOGF" 2>/dev/null)" "STUB_BASE_URL=http://127.0.0.1:" "(hetero cc-shim tokenless local endpoint) child gets a loopback relay base_url"
case "$_RELAY_BASE" in ''|*[!0-9]*) fail "(hetero cc-shim tokenless local endpoint) relay base_url has a numeric port (got '$_RELAY_BASE')";; *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1));; esac
[ "$_RELAY_BASE" != "9" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) || fail "(hetero cc-shim tokenless local endpoint) relay port differs from lease port 9 (got '$_RELAY_BASE')"
assert_contains "$(cat "$LOGF" 2>/dev/null)" "STUB_OAUTH_SHA=$EMPTY_SHA" "(hetero cc-shim tokenless local endpoint) no oauth token in child"
fi
# reverse: no --endpoint, only a base_url in env and no auth -> still refused
reset_stub
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL="http://127.0.0.1:9" run_cc_raw feat/cc-local-noendpoint)"; RC=$?
assert_neq "$RC" "0" "(hetero cc-shim env base_url without --endpoint) exits non-zero"
assert_contains "$OUT" "token seat refused" "(hetero cc-shim env base_url without --endpoint) refusal"
assert_file_absent "$INVOKED" "(hetero cc-shim env base_url without --endpoint) stub never invoked"

finalize_test
