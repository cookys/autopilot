# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Fleet-Task 01M9K9EM79K96S5PTNVZQ6WQER — dispatch-review / dispatch-author tokenless local endpoint.
#
# A token seat (AUTOPILOT_TOKEN_SEAT=1) with no CLAUDE_CODE_OAUTH_TOKEN normally refuses every
# claude-spawning rail (token_seat_guard). The cc-shim path is exempt ONLY when the resolved
# --endpoint is a loopback/plaintext-private base_url carrying no bearer: the child then launches
# with that ANTHROPIC_BASE_URL and a placeholder bearer (local-no-auth), and CLAUDE_CODE_OAUTH_TOKEN
# is unset so it can never fall back to the host login (same exemption dispatch-hetero already had).
#
# Positive: --runner local (→ cc-shim + qwen_local) or --endpoint <local> on a token seat, no OAuth,
#           reaches the stub runner (no "token seat refused") and the child sees the loopback base_url,
#           the placeholder bearer, and NO host-login env.
# Negative controls (same token-seat env): a public https endpoint, or cc-shim with no local endpoint,
#           is still refused and the stub is never invoked.
#
# Sandbox: fake claude on PATH + sandbox HOME, no network, every dispatch under `timeout`.
. "$(dirname "$0")/lib.sh"

# BL-0474: isolate from any fleet.model-pool feed/cache on the host. lib.sh unsets
# AUTOPILOT_FLEET_BIN and puts a sentinel fleet first on PATH; point the pool reader at a
# path that does not exist so the feed is unreadable, and pin AUTOPILOT_HOME into the
# sandbox so a host model-pool.cache.json cannot override the loopback endpoint declared
# below. Without this, a published qwen_local base_url wins over AUTOPILOT_ENDPOINT_QWEN_LOCAL_*
# and the positive cases fail with direct_endpoint_refused.
export AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-fleet-bin/fleet"
export AUTOPILOT_HOME="$TEST_TMP/home/.autopilot"

# The suite exercises the guard itself, so it sets the seat flag per command (lib.sh unsets it above).
# Drop any ambient endpoint/auth/session identity so the only endpoint is the one this test declares.
unset CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_REFRESH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR \
  ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_COMPATIBLE_BASE_URL \
  ANTHROPIC_COMPATIBLE_AUTH_TOKEN AUTOPILOT_ENDPOINTS_ENV
while IFS= read -r _endpoint_var; do unset "$_endpoint_var"; done \
  < <(compgen -e | sed -n '/^AUTOPILOT_ENDPOINT_/p')
unset _endpoint_var
scrub_session_env

REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh"
BIN="$TEST_TMP/bin"
mkdir -p "$BIN" "$TEST_TMP/home" "$TEST_TMP/repo" "$TEST_TMP/scratch"
export HOME="$TEST_TMP/home"
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/home/.autopilot/config.json"
printf '{}\n' > "$AUTOPILOT_CONFIG_FILE"

# A loopback endpoint with NO bearer: URL set, TOKEN set-but-empty ⇒ resolver reports token_present:false
# and transport_security:loopback. Port 9 (discard) is never dialed — the stub never makes a request.
LOCAL_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="$LOCAL_URL"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=""          # set-but-empty ⇒ token_present:false
export AUTOPILOT_ENDPOINT_PREPROBE=off                  # no /models probe against the dead port
export AUTOPILOT_TEST_CN_GATE_OFF=1                     # qwen is a roster local name; isolate from the CN gate
export DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_REVIEW_LANE=autopilot                  # declared lane (a scratch repo has no origin to infer from)

DIFF="$TEST_TMP/d.diff"
printf 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-x\n+y\n' > "$DIFF"
PROMPT="$TEST_TMP/p.txt"
printf 'Write a one-line note.\n' > "$PROMPT"

# Per-case markers the stub touches so we can prove it ran (positive) or never ran (negative).
INVOKED="$TEST_TMP/invoked"
FACTS="$TEST_TMP/facts"

# Fake claude: record the child env facts to a file, then emit a well-formed frame parsed from the
# prompt's derived markers. It writes ONLY non-secret facts (base_url, whether OAuth is set, the
# placeholder bearer) — never a token value.
cat > "$BIN/claude" <<STUB
#!/usr/bin/env bash
: > "$INVOKED"
{
  printf 'BASE_URL=%s\n' "\${ANTHROPIC_BASE_URL-}"
  if [ -n "\${CLAUDE_CODE_OAUTH_TOKEN-}" ]; then printf 'OAUTH=set\n'; else printf 'OAUTH=unset\n'; fi
  printf 'AUTH=%s\n' "\${ANTHROPIC_AUTH_TOKEN-}"
  printf 'API_KEY=%s\n' "\${ANTHROPIC_API_KEY-}"
} > "$FACTS"
prompt=\$(cat || true)
begin=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-\\(REVIEW\\|AUTHOR\\)-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
end=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
[ -n "\$begin" ] && [ -n "\$end" ] || exit 1
case "\$begin" in
  *AUTOPILOT-REVIEW*)
    printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture; evidence=stub; conclusion=stub verdict\n%s\n' "\$begin" "\$end" ;;
  *AUTOPILOT-AUTHOR*)
    printf '%s\nOK authored\n%s\n' "\$begin" "\$end" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$BIN/claude"
export PATH="$BIN:$PATH"

reset_case() { rm -f "$INVOKED" "$FACTS"; }

# run_review / run_author: dispatch from a scratch cwd, every call under `timeout`. Capture stdout+stderr.
run_review() { (cd "$TEST_TMP/scratch" && timeout 60 "$REVIEW" --runner "$1" --model "$2" \
    --diff-file "$DIFF" --bin "$BIN/claude" --timeout 30s 2>&1); }
run_author() { (cd "$TEST_TMP/scratch" && timeout 60 "$AUTHOR" --runner "$1" --model "$2" \
    --prompt-file "$PROMPT" --bin "$BIN/claude" --timeout 30s ${3:+--endpoint "$3"} 2>&1); }

# --- Positive: review --runner local (token seat, no OAuth, loopback qwen_local) is NOT refused. ---
reset_case
OUT="$(AUTOPILOT_TOKEN_SEAT=1 run_review local qwen-local)"; RC=$?
assert_exit_code "$RC" "0" "(review --runner local) tokenless local endpoint dispatches (rc 0)"
assert_not_contains "$OUT" "token seat refused" "(review --runner local) no token-seat refusal"
assert_file_exists "$INVOKED" "(review --runner local) stub was invoked"
assert_contains "$(cat "$FACTS" 2>/dev/null)" "BASE_URL=$LOCAL_URL" "(review --runner local) child got the loopback base_url"
assert_contains "$(cat "$FACTS" 2>/dev/null)" "OAUTH=unset" "(review --runner local) child has CLAUDE_CODE_OAUTH_TOKEN unset"
assert_contains "$(cat "$FACTS" 2>/dev/null)" "AUTH=local-no-auth" "(review --runner local) child got the placeholder bearer"
assert_not_contains "$(cat "$FACTS" 2>/dev/null)" "API_KEY=fixture" "(review --runner local) child has no API key"

# --- Positive: author --endpoint qwen_local (token seat, no OAuth) is NOT refused. ---
# (author --runner local additionally wraps in bwrap, which this host blocks; the cc-shim+endpoint
#  path exercises the same tokenless exemption without the sandbox.)
reset_case
OUT="$(AUTOPILOT_TOKEN_SEAT=1 run_author cc-shim qwen-local qwen_local)"; RC=$?
assert_exit_code "$RC" "0" "(author --endpoint qwen_local) tokenless local endpoint dispatches (rc 0)"
assert_not_contains "$OUT" "token seat refused" "(author --endpoint qwen_local) no token-seat refusal"
assert_file_exists "$INVOKED" "(author --endpoint qwen_local) stub was invoked"
assert_contains "$(cat "$FACTS" 2>/dev/null)" "BASE_URL=$LOCAL_URL" "(author --endpoint qwen_local) child got the loopback base_url"
assert_contains "$(cat "$FACTS" 2>/dev/null)" "OAUTH=unset" "(author --endpoint qwen_local) child has CLAUDE_CODE_OAUTH_TOKEN unset"
assert_contains "$(cat "$FACTS" 2>/dev/null)" "AUTH=local-no-auth" "(author --endpoint qwen_local) child got the placeholder bearer"

# --- Negative control 1: token seat + a PUBLIC https endpoint is still refused (no local exemption). ---
reset_case
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL=https://api.minimax.io/anthropic \
  run_review cc-shim MiniMax-M3)"; RC=$?
assert_neq "$RC" "0" "(review public https) exits non-zero"
assert_contains "$OUT" "token seat refused" "(review public https) still refused"
assert_file_absent "$INVOKED" "(review public https) stub never invoked"

# --- Negative control 2: token seat + cc-shim with NO local endpoint is still refused. ---
reset_case
OUT="$(AUTOPILOT_TOKEN_SEAT=1 ANTHROPIC_BASE_URL=https://api.minimax.io/anthropic \
  run_author cc-shim MiniMax-M3)"; RC=$?
assert_neq "$RC" "0" "(author cc-shim no local endpoint) exits non-zero"
assert_contains "$OUT" "token seat refused" "(author cc-shim no local endpoint) still refused"
assert_file_absent "$INVOKED" "(author cc-shim no local endpoint) stub never invoked"

# --- Negative control 3: token seat + review cc-shim with NO endpoint at all is still refused. ---
reset_case
OUT="$(AUTOPILOT_TOKEN_SEAT=1 run_review cc-shim haiku)"; RC=$?
assert_neq "$RC" "0" "(review cc-shim no endpoint) exits non-zero"
assert_contains "$OUT" "token seat refused" "(review cc-shim no endpoint) still refused"
assert_file_absent "$INVOKED" "(review cc-shim no endpoint) stub never invoked"

finalize_test