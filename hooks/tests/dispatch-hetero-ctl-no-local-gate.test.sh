#!/usr/bin/env bash
# Ctl must not run tip-verify / suite gates locally (Fleet-Task 01MAA3KK6QPWZ14SGD5QD0444G).
# Fake ctl determination + fake remote runner; local bats/xargs counts live in files.
. "$(dirname "$0")/lib.sh"

install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i
unset FLEET_TRAIN_BUILD_HOST FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
# The ticket lock lives at /tmp/autopilot-ticket-locks-<uid> by default, which a
# read-only /tmp host cannot create; pin it under TEST_TMP (same as the other
# dispatch-hetero suites).
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export DISPATCH_QUIET=1
export AUTOPILOT_GROK_EFFORT_PROBE=0
mkdir -p "$TEST_TMP/engine-capability"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
EMPTY_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION_MODE_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR"
unset AUTOPILOT_TIP_VERIFY_REQUIRE AUTOPILOT_TIP_VERIFY_GRACE_FILE AUTOPILOT_DISPATCH_TIP_VERIFY
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59
export DISPATCH_DETACH=0

HOST_CONFIG="$HOME/.autopilot/config.json"
mkdir -p "$HOME/.autopilot"

# Local gate stubs: counts live in files, never in env.
STUB_BIN="$TEST_TMP/gate-stubs"
mkdir -p "$STUB_BIN"
BATS_COUNT="$TEST_TMP/bats.count"
XARGS_COUNT="$TEST_TMP/xargs.count"
REMOTE_COUNT="$TEST_TMP/remote.count"
: > "$BATS_COUNT"
: > "$XARGS_COUNT"
: > "$REMOTE_COUNT"

cat > "$STUB_BIN/bats" <<EOF
#!/usr/bin/env bash
printf '1\n' >> "$BATS_COUNT"
exit 0
EOF
cat > "$STUB_BIN/xargs" <<EOF
#!/usr/bin/env bash
printf '1\n' >> "$XARGS_COUNT"
# Drain stdin so a pipeline does not SIGPIPE; do not exec the real xargs.
cat >/dev/null || true
exit 0
EOF
chmod +x "$STUB_BIN/bats" "$STUB_BIN/xargs"
export PATH="$STUB_BIN:$PATH"

count_lines() {
  local f="$1" n=0
  if [ -f "$f" ]; then
    n="$(grep -c . "$f" 2>/dev/null || true)"
  fi
  printf '%s' "${n:-0}"
}

reset_counts() {
  : > "$BATS_COUNT"
  : > "$XARGS_COUNT"
  : > "$REMOTE_COUNT"
}

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

VERIFY_MARKER="$TEST_TMP/verify-ran"
mkdir -p "$SBX/.claude"
cat > "$SBX/.claude/quality-gate-config.md" <<EOF
## Test Command
\`\`\`bash
bats "$TEST_TMP/dummy.bats"
printf 'gate\n' | xargs -P16 echo
touch "$VERIFY_MARKER"
\`\`\`
EOF

STUB="$TEST_TMP/agy-ctl-gate"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then
  printf '1.1.10\n'
  exit 0
fi
if [ "${1:-}" = "models" ]; then
  printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'
  exit 0
fi
case " $* " in
  *" --input-format "*)
    cat >/dev/null
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "test: tip"
    printf '%s\n' '{"event":"result","result":{"conversation_id":"fixture","duration_seconds":1,"num_turns":1,"response":"self-report: all green","status":"SUCCESS","usage":{"cache_read_tokens":0,"input_tokens":1,"output_tokens":1,"thinking_tokens":0,"total_tokens":2}}}'
    exit 0
    ;;
esac
exit 1
EOF
chmod +x "$STUB"

# Fake remote runner: records the gate host; never invokes local bats/xargs.
FAKE_FLEET="$TEST_TMP/fake-fleet"
cat > "$FAKE_FLEET" <<EOF
#!/usr/bin/env bash
set -u
cmd="\${1:-}"
shift || true
case "\$cmd" in
  dispatch)
    printf '1\n' >> "$REMOTE_COUNT"
    printf '%s\n' "\$*" >> "$TEST_TMP/remote.dispatch"
    printf '{"ok":true,"message_id":"01CTLGATEFAKEREMOTE00000001","task_id":"01CTLGATEFAKEREMOTE00000001"}\n'
    exit 0
    ;;
  watch)
    exit 0
    ;;
  task)
    if [ "\${1:-}" = "show" ]; then
      printf '%s\n' '{"task":{"id":"01CTLGATEFAKEREMOTE00000001","comments":[{"text":"[ctl-gate] rc=0"}],"progress":"[ctl-gate] rc=0"}}'
      exit 0
    fi
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
EOF
chmod +x "$FAKE_FLEET"

PROMPT_PLAIN="$TEST_TMP/prompt-plain.txt"
printf 'edit the tree\n' > "$PROMPT_PLAIN"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

run_case() {
  local br="$1"; shift
  EXIT=0
  OUT="$(cd "$SBX" && "$SCRIPT" --branch "$br" --prompt-file "$PROMPT_PLAIN" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" "$@" 2>&1)" || EXIT=$?
}

# --- (a) ctl + build host: gate goes remote; local bats/xargs stay 0 ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
# Fake ctl determination: seat courier ends with -ctl.
export FLEET_ADDRESS="testns/test-ctl/lane--claude"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case ctl-gate-remote --gate-host "testns/build/lane--claude"
assert_eq "$EXIT" "0" "ctl with gate host exits 0"
assert_eq "$(count_lines "$BATS_COUNT")" "0" "ctl with gate host: local bats count is 0"
assert_eq "$(count_lines "$XARGS_COUNT")" "0" "ctl with gate host: local xargs count is 0"
assert_neq "$(count_lines "$REMOTE_COUNT")" "0" "ctl with gate host: remote runner was invoked"
assert_file_absent "$VERIFY_MARKER" "ctl with gate host: local verify command never ran"

# --- (b) negative control: ctl + no build host → non-zero, local stubs stay 0 ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
export FLEET_ADDRESS="testns/test-ctl/lane--claude"
unset FLEET_TRAIN_BUILD_HOST
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case ctl-gate-no-host
assert_neq "$EXIT" "0" "ctl without build host exits non-zero"
assert_contains "$OUT" "ctl 不跑閘門，找不到建置主機" "ctl without build host names the refusal"
assert_eq "$(count_lines "$BATS_COUNT")" "0" "ctl without build host: local bats count is 0"
assert_eq "$(count_lines "$XARGS_COUNT")" "0" "ctl without build host: local xargs count is 0"
assert_eq "$(count_lines "$REMOTE_COUNT")" "0" "ctl without build host: remote runner was not invoked"
assert_file_absent "$VERIFY_MARKER" "ctl without build host: local verify command never ran"

# --- (c) non-ctl: gates still run locally ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
export FLEET_ADDRESS="testns/buildhost/lane--claude"
unset FLEET_TRAIN_BUILD_HOST
# Restore the hermetic missing fleet so a non-ctl run cannot offload.
export FLEET_BIN="/nonexistent/fleet-not-for-tests"
unset AUTOPILOT_FLEET_BIN
run_case nonctl-gate-local
assert_eq "$EXIT" "0" "non-ctl exits 0"
assert_neq "$(count_lines "$BATS_COUNT")" "0" "non-ctl: local bats ran"
assert_neq "$(count_lines "$XARGS_COUNT")" "0" "non-ctl: local xargs ran"
assert_eq "$(count_lines "$REMOTE_COUNT")" "0" "non-ctl: remote runner was not invoked"
assert_file_exists "$VERIFY_MARKER" "non-ctl: local verify command ran"

finalize_test
