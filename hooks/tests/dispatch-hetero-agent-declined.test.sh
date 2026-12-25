# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Clean no_op (dispatcher ran, exit 0, no commit) is agent_declined, not log-prose auth/rate.
# Text classify and capability-store writes stay off for that no_op when BROKER_RUNNER is empty.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
export DISPATCH_QUIET=1

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'update repo file\n' > "$PROMPT"

DECLINE_TEXT='HTTP 401 unauthorized; rate limit exceeded. I decline.'

last_json() {
  printf '%s\n' "$1" | grep '^{' | tail -n 1
}

assert_error_category() {
  local json="$1" expected="$2" label="$3"
  node -e '
    const o = JSON.parse(process.argv[1]);
    const exp = process.argv[2] === "null" ? null : process.argv[2];
    if (!Object.prototype.hasOwnProperty.call(o, "error_category") || o.error_category !== exp) {
      console.error("error_category", JSON.stringify(o.error_category));
      process.exit(1);
    }
  ' "$json" "$expected" || fail "$label"
}

assert_status() {
  local json="$1" expected="$2" label="$3"
  node -e '
    const o = JSON.parse(process.argv[1]);
    if (o.status !== process.argv[2]) {
      console.error("status", JSON.stringify(o.status));
      process.exit(1);
    }
  ' "$json" "$expected" || fail "$label"
}

assert_agent_last_contains() {
  local json="$1" needle="$2" label="$3"
  node -e '
    const o = JSON.parse(process.argv[1]);
    if (typeof o.agent_last_message !== "string" || !o.agent_last_message.includes(process.argv[2])) {
      console.error("agent_last_message", JSON.stringify(o.agent_last_message));
      process.exit(1);
    }
  ' "$json" "$needle" || fail "$label"
}

assert_no_agent_last_key() {
  local json="$1" label="$2"
  node -e '
    const o = JSON.parse(process.argv[1]);
    if (Object.prototype.hasOwnProperty.call(o, "agent_last_message")) {
      console.error(JSON.stringify(o.agent_last_message));
      process.exit(1);
    }
  ' "$json" || fail "$label"
}

run_cc() {
  local stub="$1" branch="$2"
  local bindir="$TEST_TMP/bin-$branch"
  mkdir -p "$bindir"
  ln -sfn "$stub" "$bindir/claude"
  (cd "$SBX" && env PATH="$bindir:$PATH" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="test-token" \
      AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$ENGINE_CAPABILITY_DIR" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini --branch "$branch" \
      --prompt-file "$PROMPT" --context-window off 2>&1)
}

run_grok() {
  local stub="$1" branch="$2"
  (cd "$SBX" && env \
      AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$ENGINE_CAPABILITY_DIR" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
      --grok-bin "$stub" --branch "$branch" --prompt-file "$PROMPT" --context-window off 2>&1)
}

# a. exit 0, no edits, prose that used to classify as auth_failed / rate_limited
CAP_A="$(mktemp -d "$TEST_TMP/cap-a.XXXXXX")"
export ENGINE_CAPABILITY_DIR="$CAP_A"
STUB_OK="$TEST_TMP/claude-decline-ok"
cat > "$STUB_OK" <<EOF
#!/usr/bin/env bash
node -e 'process.stdout.write(JSON.stringify({type:"result",is_error:false,result:process.argv[1]})+"\\n")' ${DECLINE_TEXT@Q}
exit 0
EOF
chmod +x "$STUB_OK"
OUT="$(run_cc "$STUB_OK" feat/decline-ok)"
JSON="$(last_json "$OUT")"
assert_status "$JSON" no_op "clean exit 0 with no commit is no_op"
assert_error_category "$JSON" agent_declined "clean no_op error_category is agent_declined"
assert_agent_last_contains "$JSON" "I decline" "agent_last_message keeps the decline sentence"
[ ! -e "$CAP_A/capability.jsonl" ] || fail "clean no_op must not write capability.jsonl"

# d. same prose, exit 1: non-zero path unchanged, no agent_last_message
CAP_B="$(mktemp -d "$TEST_TMP/cap-b.XXXXXX")"
export ENGINE_CAPABILITY_DIR="$CAP_B"
STUB_ERR="$TEST_TMP/claude-decline-err"
cat > "$STUB_ERR" <<EOF
#!/usr/bin/env bash
node -e 'process.stdout.write(JSON.stringify({type:"result",is_error:true,result:process.argv[1]})+"\\n")' ${DECLINE_TEXT@Q}
exit 1
EOF
chmod +x "$STUB_ERR"
OUT="$(run_cc "$STUB_ERR" feat/decline-err)"
JSON="$(last_json "$OUT")"
assert_status "$JSON" engine_unavailable "exit 1 stays engine_unavailable"
assert_no_agent_last_key "$JSON" "exit 1 has no agent_last_message key"

# a. grok pretty JSON envelope: text field, not the raw log
CAP_G="$(mktemp -d "$TEST_TMP/cap-g.XXXXXX")"
export ENGINE_CAPABILITY_DIR="$CAP_G"
STUB_GROK="$TEST_TMP/grok-decline"
cat > "$STUB_GROK" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then
  printf 'grok 0.0.0-test\n'
  exit 0
fi
node -e 'process.stdout.write(JSON.stringify({text:"I will not do this",stopReason:"EndTurn"}, null, 2)+"\n")'
exit 0
EOF
chmod +x "$STUB_GROK"
OUT="$(run_grok "$STUB_GROK" feat/decline-grok)"
JSON="$(last_json "$OUT")"
assert_status "$JSON" no_op "grok clean exit 0 is no_op"
assert_error_category "$JSON" agent_declined "grok no_op error_category is agent_declined"
assert_agent_last_contains "$JSON" "I will not do this" "grok agent_last_message is the text field"
[ ! -e "$CAP_G/capability.jsonl" ] || fail "grok no_op must not write capability.jsonl"

finalize_test

