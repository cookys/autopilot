# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# hooks/tests/dispatch-author-upstream-429.test.sh
# Fleet-Task 01M9QWHG73DD1H2GZ3TJCX2PV9 — when the model gateway rejects with HTTP 429
# (daily quota full), dispatch-author.sh must name the REAL upstream error (never the
# generate_session_title chrome line) and exit non-zero.
# Cases: rc=1 quota 429 -> quota_exhausted/6; rc=0 quota 429 (stdout, no frame) ->
# quota_exhausted/6; rate-limit-only 429 -> rate_limited/3; key-like string masked.
# Negative control: against develop-int's dispatch-author.sh this suite is red.
. "$(dirname "$0")/lib.sh"
export HOME="$TEST_TMP/home" CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"
mkdir -p "$HOME"
seed_fake_claude_credentials "$CLAUDE_CONFIG_DIR"
# Dead endpoint + fake token: the stub never makes a request; the preconditions only
# need the env present. Nothing here touches a real gateway.
export ANTHROPIC_BASE_URL=http://127.0.0.1:1 ANTHROPIC_AUTH_TOKEN=dGVzdC10b2tlbg==
export AUTOPILOT_SETTLE_MS=10 AUTOPILOT_EMPTY_GRACE_MS=10
export AUTOPILOT_TEST_CN_GATE_OFF=1
printf 'hello\n' > "$TEST_TMP/prompt"

# The generate_session_title chrome line, byte-exact (the CLI's own prepend).
CHROME='[claude-code:unrecognized_model] {"query_source":"generate_session_title"}'

# Key-like fixture: s + k + - + 24 hex characters, assembled from printf pieces so no
# contiguous literal ever appears in this file (task requirement).
KEYLIKE_PATH="$TEST_TMP/keylike.txt"
{
  printf 's'
  printf 'k'
  printf '-'
  printf '1a2b3c4d5e6f7a8b9c0d1e2f'
  printf '\n'
} > "$KEYLIKE_PATH"
KEYLIKE="$(cat "$KEYLIKE_PATH")"

# Stub runner: chrome line to stderr FIRST (the mis-attributed cause), then the real
# upstream error per $FAKE_MODE. rc=1 and rc=0 variants per $FAKE_RC.
cat > "$TEST_TMP/claude" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$CHROME" >&2
case "$FAKE_MODE" in
  quota)
    printf 'API Error: 429 {"error":{"message":"daily quota exceeded for identity x"}}\n'
    ;;
  rate)
    printf 'API Error: 429 {"error":{"message":"rate limit reached for model"}}\n'
    ;;
  forbidden)
    # 403 is neither quota nor rate: the rail keeps the legacy backend: cause path, which
    # must recognize `API Error: <code>` when it is NOT at the start of the line.
    if [ "$FAKE_KEY" = 1 ]; then
      printf 'Failed to authenticate. API Error: 403 token %s\n' "$(cat "$KEYLIKE_FILE")"
    else
      printf 'Failed to authenticate. API Error: 403 {"error":{"message":"forbidden for identity x"}}\n'
    fi
    ;;
esac
if [ "$FAKE_KEY" = 1 ]; then
  # Key-like token rides the SAME last line as the error: the masked cause is what
  # the rail prints; the raw bytes stay only in the run's own log file.
  printf 'API Error: 429 {"error":{"message":"daily quota exceeded for identity x"}} token %s\n' "$(cat "$KEYLIKE_FILE")"
fi
exit "$FAKE_RC"
STUB
chmod +x "$TEST_TMP/claude"

# jget <json-line> <field> — one JSON field via node (built-ins only).
jget() {
  printf '%s\n' "$1" | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      try { const o = JSON.parse(s); process.stdout.write(String(o[process.argv[2]] ?? "")); } catch { }
    });' - "$2"
}

run_case() { # <out-file> <err-file> <rc> <mode> <key:0|1>
  local out="$1" err="$2" rc="$3" mode="$4" key="$5" json rc_out
  FAKE_RC="$rc" FAKE_MODE="$mode" FAKE_KEY="$key" \
  DISPATCH_QUIET=1 CHROME="$CHROME" KEYLIKE_FILE="$KEYLIKE_PATH" \
    "$REPO_ROOT/scripts/dispatch-author.sh" \
    --runner cc-shim --model claude-fable-5-1 \
    --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude" --timeout 10s \
    > "$out" 2> "$err"
  rc_out=$?
  json="$(grep '^{' "$out" | tail -n 1)"
  printf '%s\n' "$rc_out" > "$out.rc"
  printf '%s\n' "$json" > "$out.json"
}

# --- Case 1: rc=1, quota 429 in stdout (the last-message/stdout shape) ------------
run_case "$TEST_TMP/c1.out" "$TEST_TMP/c1.err" 1 quota 0
assert_eq "6" "$(cat "$TEST_TMP/c1.out.rc")" "case1: exit non-zero (quota_exhausted=6)"
assert_eq "quota_exhausted" "$(jget "$(cat "$TEST_TMP/c1.out.json")" status)" "case1: status quota_exhausted"
c1_err="$(cat "$TEST_TMP/c1.err")"
assert_contains "$c1_err" "upstream HTTP 429" "case1: stderr names upstream HTTP 429"
assert_contains "$c1_err" "daily quota exceeded for identity x" "case1: stderr carries the original first line"
# The chrome line must never be reported AS the cause: the cause line starts with
# `upstream HTTP`; the chrome may only appear as a bounded stderr excerpt or in the
# diagnostic cli_last_line field, never as the error's subject.
assert_eq "upstream HTTP 429: API Error: 429" "$(jget "$(cat "$TEST_TMP/c1.out.json")" error | cut -c1-33)" "case1: error starts with the upstream HTTP cause, not the chrome line"

# --- Case 2: rc=0, quota 429 on stdout, no frame ----------------------------------
run_case "$TEST_TMP/c2.out" "$TEST_TMP/c2.err" 0 quota 0
assert_eq "6" "$(cat "$TEST_TMP/c2.out.rc")" "case2: rc=0 runner still exits non-zero (6)"
assert_eq "quota_exhausted" "$(jget "$(cat "$TEST_TMP/c2.out.json")" status)" "case2: status quota_exhausted"
c2_err="$(cat "$TEST_TMP/c2.err")"
# rc=0 skips die_runner_failed; the cause line is the result JSON's error field
# (with DISPATCH_QUIET the stderr line is muted by contract).
assert_contains "$(jget "$(cat "$TEST_TMP/c2.out.json")" error)" "upstream HTTP 429" "case2: error names upstream HTTP 429"
assert_contains "$(jget "$(cat "$TEST_TMP/c2.out.json")" error)" "daily quota exceeded for identity x" "case2: error carries the original first line"
assert_not_contains "$(jget "$(cat "$TEST_TMP/c2.out.json")" error)" "frame_missing" "case2: the upstream error replaces bare frame_missing"

# --- Case 3: rate-limit-only 429 --------------------------------------------------
run_case "$TEST_TMP/c3.out" "$TEST_TMP/c3.err" 1 rate 0
assert_eq "3" "$(cat "$TEST_TMP/c3.out.rc")" "case3: exit non-zero (rate_limited=3)"
assert_eq "rate_limited" "$(jget "$(cat "$TEST_TMP/c3.out.json")" status)" "case3: status rate_limited"
assert_contains "$(cat "$TEST_TMP/c3.err")" "upstream HTTP 429" "case3: stderr names upstream HTTP 429"
assert_contains "$(cat "$TEST_TMP/c3.err")" "rate limit reached for model" "case3: stderr carries the original first line"

# --- Case 4: key-like string in the error line is masked ---------------------------
run_case "$TEST_TMP/c4.out" "$TEST_TMP/c4.err" 1 quota 1
assert_eq "6" "$(cat "$TEST_TMP/c4.out.rc")" "case4: exit non-zero (quota_exhausted=6)"
c4_all="$(cat "$TEST_TMP/c4.out")$(cat "$TEST_TMP/c4.err")$(cat "$TEST_TMP/c4.out.json")"
assert_not_contains "$c4_all" "$KEYLIKE" "case4: key-like string is masked out of every surface"
# secret-patterns' redact maps the sk- shape to <REDACTED>; accept either mask form.
case "$(cat "$TEST_TMP/c4.err")" in
  *"token <REDACTED>"*|*"token ***"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "case4: masked marker (<REDACTED> or ***) present in stderr" ;;
esac

# --- Case 5 (negative control inside the suite): chrome alone is never a cause ----
# A run whose captures hold ONLY the chrome line (no real HTTP error) must NOT print
# `[claude-code:unrecognized_model]` as the cause; it fails as an ordinary failure.
cat > "$TEST_TMP/claude-chrome-only" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$CHROME" >&2
exit 1
STUB
chmod +x "$TEST_TMP/claude-chrome-only"
FAKE_RC=1 FAKE_MODE=quota FAKE_KEY=0 CHROME="$CHROME" \
  DISPATCH_QUIET=1 "$REPO_ROOT/scripts/dispatch-author.sh" \
  --runner cc-shim --model claude-fable-5-1 \
  --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude-chrome-only" --timeout 10s \
  > "$TEST_TMP/c5.out" 2> "$TEST_TMP/c5.err"
c5_rc=$?
assert_neq "0" "$c5_rc" "case5: chrome-only failure still exits non-zero"
c5_json="$(grep '^{' "$TEST_TMP/c5.out" | tail -n 1)"
assert_neq "upstream HTTP" "$(jget "$c5_json" error | cut -c1-13)" "case5: chrome line alone is not reported as an upstream HTTP cause"

# --- Case 6: `API Error: <code>` mid-line (Failed to authenticate. …) reaches the error field ---
# The legacy backend: cause extraction used to anchor the pattern to the start of the line and
# missed this shape entirely; it must match anywhere in the line and keep the same mask.
run_case "$TEST_TMP/c6.out" "$TEST_TMP/c6.err" 1 forbidden 0
assert_eq "3" "$(cat "$TEST_TMP/c6.out.rc")" "case6: exit non-zero (403 is other -> runner_failed=3)"
c6_error="$(jget "$(cat "$TEST_TMP/c6.out.json")" error)"
assert_contains "$c6_error" "backend: Failed to authenticate. API Error: 403" "case6: mid-line API Error 403 becomes the backend cause"
assert_contains "$c6_error" "forbidden for identity x" "case6: the whole cause line is carried"

# --- Case 7: the original line-start form still works ------------------------------
cat > "$TEST_TMP/claude-503" <<'STUB'
#!/usr/bin/env bash
printf 'API Error: 503 service unavailable\n'
exit 1
STUB
chmod +x "$TEST_TMP/claude-503"
DISPATCH_QUIET=1 "$REPO_ROOT/scripts/dispatch-author.sh" \
  --runner cc-shim --model claude-fable-5-1 \
  --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude-503" --timeout 10s \
  > "$TEST_TMP/c7.out" 2> "$TEST_TMP/c7.err"
assert_eq "3" "$?" "case7: 503 exits runner_failed=3"
c7_error="$(jget "$(grep '^{' "$TEST_TMP/c7.out" | tail -n 1)" error)"
assert_contains "$c7_error" "backend: API Error: 503" "case7: line-start API Error still becomes the backend cause"

# --- Case 8: the key-like token in the mid-line cause is masked like before ---------
# A dedicated stub: the shared stub's trailing FAKE_KEY=1 block would add a 429 line that
# takes over the cause (upstream override), which is case 4's business, not this case's.
cat > "$TEST_TMP/claude-403-key" <<'STUB'
#!/usr/bin/env bash
printf 'Failed to authenticate. API Error: 403 token %s\n' "$(cat "$KEYLIKE_FILE")"
exit 1
STUB
chmod +x "$TEST_TMP/claude-403-key"
DISPATCH_QUIET=1 KEYLIKE_FILE="$KEYLIKE_PATH" "$REPO_ROOT/scripts/dispatch-author.sh" \
  --runner cc-shim --model claude-fable-5-1 \
  --prompt-file "$TEST_TMP/prompt" --bin "$TEST_TMP/claude-403-key" --timeout 10s \
  > "$TEST_TMP/c8.out" 2> "$TEST_TMP/c8.err"
c8_rc=$?
assert_eq "3" "$c8_rc" "case8: 403 is other -> runner_failed=3"
c8_all="$(cat "$TEST_TMP/c8.out")$(cat "$TEST_TMP/c8.err")"
assert_not_contains "$c8_all" "$KEYLIKE" "case8: key-like string is masked out of every surface"
assert_contains "$c8_all" "API Error: 403" "case8: the mid-line cause itself still surfaces"
assert_contains "$c8_all" "token [REDACTED]" "case8: the key rides the cause line masked"

# Both shipped classifier copies must distinguish rate limits and unrelated failures
# from explicit quota and billing exhaustion.
for classifier in "$REPO_ROOT/scripts/lib/upstream-error.sh" "$REPO_ROOT/platforms/codex/plugin/scripts/lib/upstream-error.sh"; do
  . "$classifier"
  while IFS='|' read -r expected message; do
    printf 'API Error: %s\n' "$message" > "$TEST_TMP/classify.log"
    actual="$(upstream_error_json --raw-log "$TEST_TMP/classify.log")"
    assert_eq "$(jget "$actual" class)" "$expected" "$classifier: $message"
  done <<'CASES'
rate_limited|429 Rate limit exceeded
other|400 context length exceeded
other|413 request size limit exceeded
other|504 deadline exceeded
other|400 daily report unavailable
quota_exhausted|429 daily quota exceeded
quota_exhausted|429 weekly limit reached
quota_exhausted|400 insufficient_credits
quota_exhausted|400 billing problem
CASES
done

finalize_test
