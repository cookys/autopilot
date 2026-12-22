# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Host-level tip-verify skip: env AUTOPILOT_DISPATCH_TIP_VERIFY / config
# dispatch.tip_verify=skip skips tip verification by default; an explicit
# --verify-cmd still runs. (Fleet-Task: 01M9KV5GG8H02E3E5HM1NKCMQ3)
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export DISPATCH_QUIET=1
export AUTOPILOT_GROK_EFFORT_PROBE=0
mkdir -p "$TEST_TMP/engine-capability"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
EMPTY_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION_MODE_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR"
unset AUTOPILOT_TIP_VERIFY_REQUIRE AUTOPILOT_TIP_VERIFY_GRACE_FILE AUTOPILOT_DISPATCH_TIP_VERIFY

# The bwrap Claude-home deny probe fails closed where user namespaces are
# blocked; the documented override keeps the fixture runnable there (same knob
# agy-worktree-git-test.test.sh and dispatch-hetero.test.sh use).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# The Fleet-Task gate fails closed without a task id. A fixture id plus the
# lib.sh FLEET_BIN (a missing binary) makes the open-state probe "unavailable"
# and the gate fail open, like the shed/kimi suites.
export AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59

# Sandbox host config. lib.sh already moved HOME to $TEST_TMP/home, so
# ${HOME}/.autopilot/config.json is this sandbox's file, never the real one.
HOST_CONFIG="$HOME/.autopilot/config.json"
mkdir -p "$HOME/.autopilot"

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

# Repo-level verify command: writes a marker file when it runs.
VERIFY_MARKER="$TEST_TMP/verify-ran"
mkdir -p "$SBX/.claude"
cat > "$SBX/.claude/quality-gate-config.md" <<EOF
## Test Command
\`\`\`bash
touch "$VERIFY_MARKER"
\`\`\`
EOF

# Stub engine: answers the version/models probes, and for the stream-json run
# commits one file and emits the native result envelope. The commit happens in
# the stream branch itself: AGY_FIXTURE_HELPER-style env does not survive the
# worker's env -i allowlist, so the envelope is printed inline.
STUB="$TEST_TMP/agy-host-skip"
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

PROMPT_PLAIN="$TEST_TMP/prompt-plain.txt"
printf 'edit the tree\n' > "$PROMPT_PLAIN"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() {
  printf '%s' "$1" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let o;
  try { o = JSON.parse(s); } catch (e) { process.stdout.write(""); return; }
  let c = o;
  for (const k of process.argv[1].split(".")) {
    if (c === null || c === undefined) { c = ""; break; }
    c = c[k];
  }
  if (c === undefined || c === null) process.stdout.write("");
  else if (typeof c === "object") process.stdout.write(JSON.stringify(c));
  else process.stdout.write(String(c));
});
' "$2"
}

# run_case <branch> [extra args...]
run_case() {
  local br="$1"; shift
  EXIT=0
  OUT="$(cd "$SBX" && "$SCRIPT" --branch "$br" --prompt-file "$PROMPT_PLAIN" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" "$@" 2>&1)" || EXIT=$?
  J="$(last_json "$OUT")"
}

SKIP_LINE="dispatch-hetero: tip verify skipped by host setting dispatch.tip_verify=skip (unverified)"

# --- (a) config dispatch.tip_verify=skip: the repo command must NOT run ---
rm -f "$VERIFY_MARKER"
printf '%s' '{"dispatch":{"tip_verify":"skip"}}' > "$HOST_CONFIG"
run_case tvhost-skip-config
assert_eq "$EXIT" "0" "host skip exits 0"
assert_eq "$(jget "$J" status)" "committed" "host skip status committed"
assert_eq "$(jget "$J" tip_verify)" "skipped_by_host" "host skip records skipped_by_host"
assert_file_absent "$VERIFY_MARKER" "host skip: the repo verify command never ran"
assert_contains "$OUT" "$SKIP_LINE" "host skip prints the stderr line"

# --- (a2) env wins over the config file and skips the same way ---
rm -f "$VERIFY_MARKER"
printf '%s' '{"dispatch":{"tip_verify":"off"}}' > "$HOST_CONFIG"
AUTOPILOT_DISPATCH_TIP_VERIFY=skip run_case tvhost-skip-env
assert_eq "$EXIT" "0" "env skip exits 0"
assert_eq "$(jget "$J" tip_verify)" "skipped_by_host" "env skip records skipped_by_host"
assert_file_absent "$VERIFY_MARKER" "env skip: the repo verify command never ran"

# --- (b) negative control: no host setting → the repo command runs ---
rm -f "$VERIFY_MARKER"
rm -f "$HOST_CONFIG"
run_case tvhost-nocfg
assert_eq "$EXIT" "0" "no host setting exits 0"
assert_eq "$(jget "$J" status)" "committed" "no host setting status committed"
assert_file_exists "$VERIFY_MARKER" "no host setting: the repo verify command ran"
assert_neq "$(jget "$J" tip_verify)" "skipped_by_host" "no host setting is not skipped_by_host"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "no host setting tip_verify passes"

# --- (b2) negative control: config present but the key absent → command runs ---
rm -f "$VERIFY_MARKER"
printf '%s' '{"dispatch":{}}' > "$HOST_CONFIG"
run_case tvhost-empty-key
assert_file_exists "$VERIFY_MARKER" "absent dispatch.tip_verify key: the repo verify command ran"
assert_neq "$(jget "$J" tip_verify)" "skipped_by_host" "absent key is not skipped_by_host"

# --- (c) skip setting but explicit --verify-cmd: the named command runs ---
rm -f "$VERIFY_MARKER"
printf '%s' '{"dispatch":{"tip_verify":"skip"}}' > "$HOST_CONFIG"
run_case tvhost-cmd --verify-cmd "touch $TEST_TMP/flagcmd-ran"
assert_eq "$EXIT" "0" "host skip with --verify-cmd exits 0"
assert_eq "$(jget "$J" status)" "committed" "host skip with --verify-cmd is committed"
assert_file_exists "$TEST_TMP/flagcmd-ran" "host skip with --verify-cmd: the named command ran"
assert_neq "$(jget "$J" tip_verify)" "skipped_by_host" "host skip with --verify-cmd is not skipped_by_host"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "host skip with --verify-cmd passes"
assert_file_absent "$VERIFY_MARKER" "host skip with --verify-cmd: the repo command did not run"
rm -f "$TEST_TMP/flagcmd-ran" "$HOST_CONFIG"

finalize_test
