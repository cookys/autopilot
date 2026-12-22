#!/usr/bin/env bash
# hooks/tests/hookq-direct-registration.test.sh — the four direct fleet-hookq registrations.
#
# Runs the real command strings read out of hooks/hooks.json (never a copy) with a sandbox
# HOME/state and fake fleet-hookq clients:
#   1. hooks.json has exactly four rows naming fleet-hookq (one bash-test-timeout-guard,
#      three no-op-rerun-guard);
#   2. a client declaring wrapper-duties/1 and returning 2 wins: rc 2, byte-identical stdin
#      (including the trailing newline), and the wrapper is not called;
#   3. client absent / non-executable / empty / no capability declaration / crash,
#      AUTOPILOT_HOOKQ=0 and FLEET_HOOK_OFF=1 all fall back to the wrapper and block (rc 2);
#   4. negative control: removing only the crash fallback tail from a temp copy of the
#      command turns the crash case red (rc != 2);
#   5. a client that hangs on --capabilities or on the hook call is cut by the inner
#      timeout and falls back to the wrapper inside the 4.5s budget (rc 2 with the real
#      wrapper, wrapper stub sees the right name/stdin for all three no-op rows), plus a
#      negative control that removes the formal-call timeout and turns the second case red;
#   6. the capability probe requires exit 0 AND exact output: printing wrapper-duties/1
#      then hanging or exiting non-zero falls back to the wrapper;
#   7. a clean probe with a mismatched capability version keeps the original time budget,
#      while a probe timeout or crash uses the shortened 1900ms budget (verified via the
#      wrapper stub's received FLEET_HOOK_RUN_BUDGET_MS).
. "$(dirname "$0")/lib.sh"

HOOKS_JSON="$REPO_ROOT/hooks/hooks.json"
DIRECT_DIR="$TEST_TMP/direct"
mkdir -p "$DIRECT_DIR" "$TEST_TMP/home" "$TEST_TMP/tmp" "$TEST_TMP/state" \
  "$TEST_TMP/plugin/hooks" "$TEST_TMP/bin" "$TEST_TMP/live" "$TEST_TMP/modes"

export HOME="$TEST_TMP/home"
export TMPDIR="$TEST_TMP/tmp"
export XDG_RUNTIME_DIR="$TEST_TMP/state"
export XDG_STATE_HOME="$TEST_TMP/state"
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/modes"
export AUTOPILOT_GUARD_STATS=off
export AUTOPILOT_HOOK_LOG=off
export AUTOPILOT_GATE_EVENTS=off
export AUTOPILOT_BASH_TEST_TIMEOUT_NOW="2026-12-01T00:00:00+08:00"
unset AUTOPILOT_HOOKQ FLEET_HOOK_OFF FLEET_HOOK_BIN FLEET_HOOKQ_BIN FLEET_HOOK_NODE

# Extract the real fleet-hookq command strings from hooks.json. Each entry is written as a
# file; a tab-separated index records event, hook stem, timeout and file path.
timeout 20 node - "$HOOKS_JSON" "$DIRECT_DIR" <<'JS'
const fs = require('fs');
const path = require('path');
const manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const outDir = process.argv[3];
const rows = [];
let idx = 0;
for (const [event, groups] of Object.entries(manifest.hooks || {})) {
  for (const group of groups || []) {
    for (const hook of (group.hooks || [])) {
      const command = String(hook.command || '');
      if (!command.includes('fleet-hookq')) continue;
      const wraps = [...command.matchAll(/fleet-hook-run\.sh\s+([A-Za-z0-9_-]+)/g)];
      const stem = wraps.length ? wraps[wraps.length - 1][1] : '';
      const file = path.join(outDir, `${idx}.sh`);
      fs.writeFileSync(file, command);
      rows.push([event, stem, hook.timeout === undefined ? '' : String(hook.timeout), file].join('\t'));
      idx += 1;
    }
  }
}
fs.writeFileSync(path.join(outDir, 'entries.tsv'), rows.length ? `${rows.join('\n')}\n` : '');
JS
assert_eq "$?" "0" "extract fleet-hookq registrations from hooks.json"

# 1. Exactly four rows name fleet-hookq, with the expected hook/event pairs.
assert_eq "$(grep -c 'fleet-hookq' "$HOOKS_JSON")" "4" "hooks.json names fleet-hookq on exactly four lines"
assert_eq "$(wc -l < "$DIRECT_DIR/entries.tsv" | tr -d ' ')" "4" "exactly four direct fleet-hookq registrations"
entry_count() {
  awk -F '\t' -v event="$1" -v stem="$2" '$1 == event && $2 == stem { n++ } END { print n + 0 }' "$DIRECT_DIR/entries.tsv"
}
assert_eq "$(entry_count PreToolUse bash-test-timeout-guard)" "1" "PreToolUse bash-test-timeout-guard direct row"
assert_eq "$(entry_count PreToolUse no-op-rerun-guard)" "1" "PreToolUse no-op-rerun-guard direct row"
assert_eq "$(entry_count PostToolUse no-op-rerun-guard)" "1" "PostToolUse no-op-rerun-guard direct row"
assert_eq "$(entry_count Stop no-op-rerun-guard)" "1" "Stop no-op-rerun-guard direct row"
assert_eq "$(awk -F '\t' '$1 == "PreToolUse" && $2 == "bash-test-timeout-guard" { print $3 }' "$DIRECT_DIR/entries.tsv")" "5" "bash-test-timeout-guard timeout unchanged"
assert_eq "$(awk -F '\t' '$2 == "no-op-rerun-guard" && $3 == "5" { n++ } END { print n + 0 }' "$DIRECT_DIR/entries.tsv")" "3" "no-op-rerun-guard timeouts unchanged"

BASH_CMD_FILE="$(awk -F '\t' '$1 == "PreToolUse" && $2 == "bash-test-timeout-guard" { print $4 }' "$DIRECT_DIR/entries.tsv")"
assert_file_exists "$BASH_CMD_FILE" "bash-test-timeout-guard command file extracted"

PAYLOAD="$TEST_TMP/payload.json"
printf '%s\n' '{"session_id":"hookq-direct","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"true"}}' > "$PAYLOAD"

# Fake client: --capabilities answers wrapper-duties/1; a hook call records argv and reads
# stdin byte-for-byte, then exits with FAKE_RC.
FAKE_HOOKQ="$TEST_TMP/bin/fleet-hookq"
cat > "$FAKE_HOOKQ" <<'SH'
#!/bin/sh
if [ "${1:-}" = "--capabilities" ]; then
  printf '%s\n' "${FAKE_CAPS:-wrapper-duties/1}"
  exit 0
fi
printf '%s\n' "$*" > "${FAKE_ARGS:?}"
cat > "${FAKE_STDIN:?}"
exit "${FAKE_RC:-2}"
SH
chmod 755 "$FAKE_HOOKQ"

WRAPPER_STUB="$TEST_TMP/plugin/hooks/fleet-hook-run.sh"
cat > "$WRAPPER_STUB" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "${WRAPPER_CALLS:?}"
printf '%s\n' "${FLEET_HOOK_RUN_BUDGET_MS-}" >> "${WRAPPER_BUDGETS:-/dev/null}"
cat > "${WRAPPER_STDIN:-/dev/null}"
exit 99
SH
chmod 755 "$WRAPPER_STUB"

# 2. Normal path through the fake client: declared wrapper-duties/1, rc 2, stdin exact,
# wrapper never called.
NORMAL_DIR="$TEST_TMP/normal"
mkdir -p "$NORMAL_DIR"
while IFS=$'\t' read -r event stem timeout cmdfile; do
  rm -f "$NORMAL_DIR/args" "$NORMAL_DIR/stdin" "$NORMAL_DIR/wrapper.calls" "$NORMAL_DIR/wrapper.stdin"
  rc=0
  env -u AUTOPILOT_HOOKQ -u FLEET_HOOK_OFF \
    HOME="$HOME" CLAUDE_PLUGIN_ROOT="$TEST_TMP/plugin" TMPDIR="$TMPDIR" \
    XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" XDG_STATE_HOME="$XDG_STATE_HOME" \
    FLEET_HOOKQ_BIN="$FAKE_HOOKQ" FAKE_RC=2 \
    FAKE_ARGS="$NORMAL_DIR/args" FAKE_STDIN="$NORMAL_DIR/stdin" \
    WRAPPER_CALLS="$NORMAL_DIR/wrapper.calls" WRAPPER_STDIN="$NORMAL_DIR/wrapper.stdin" \
    timeout 20 sh "$cmdfile" < "$PAYLOAD" > "$NORMAL_DIR/out" 2> "$NORMAL_DIR/err" || rc=$?
  assert_eq "$rc" "2" "normal $event/$stem returns the client's 2"
  assert_eq "$(cat "$NORMAL_DIR/args" 2>/dev/null)" "$stem" "normal $event/$stem passes the hook name"
  cmp -s "$PAYLOAD" "$NORMAL_DIR/stdin"
  assert_eq "$?" "0" "normal $event/$stem preserves stdin bytes including trailing newline"
  assert_file_absent "$NORMAL_DIR/wrapper.calls" "normal $event/$stem does not call the wrapper"
done < "$DIRECT_DIR/entries.tsv"

# 3. Failure fallbacks: a background test command without timeout must still be blocked.
BLOCK_PAYLOAD="$TEST_TMP/block-payload.json"
printf '%s\n' '{"session_id":"hookq-direct","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"npm test","run_in_background":true}}' > "$BLOCK_PAYLOAD"

NOEXEC_HOOKQ="$TEST_TMP/bin/noexec-hookq"
printf '#!/bin/sh\nexit 0\n' > "$NOEXEC_HOOKQ"
chmod 644 "$NOEXEC_HOOKQ"
EMPTY_HOOKQ="$TEST_TMP/bin/empty-hookq"
: > "$EMPTY_HOOKQ"
chmod 755 "$EMPTY_HOOKQ"
CRASH_HOOKQ="$TEST_TMP/bin/crash-hookq"
cat > "$CRASH_HOOKQ" <<'SH'
#!/bin/sh
if [ "${1:-}" = "--capabilities" ]; then
  printf 'wrapper-duties/1\n'
  exit 0
fi
kill -KILL $$
SH
chmod 755 "$CRASH_HOOKQ"
CAP_HANG_HOOKQ="$TEST_TMP/bin/cap-hang-hookq"
cat > "$CAP_HANG_HOOKQ" <<'SH'
#!/bin/sh
if [ "${1:-}" = "--capabilities" ]; then
  exec sleep 10
fi
exit "${FAKE_RC:-2}"
SH
chmod 755 "$CAP_HANG_HOOKQ"
CAP_PRINT_HANG_HOOKQ="$TEST_TMP/bin/cap-print-hang-hookq"
cat > "$CAP_PRINT_HANG_HOOKQ" <<'SH'
#!/bin/sh
if [ "${1:-}" = "--capabilities" ]; then
  printf 'wrapper-duties/1\n'
  exec sleep 10
fi
exit "${FAKE_RC:-0}"
SH
chmod 755 "$CAP_PRINT_HANG_HOOKQ"
CAP_PRINT_FAIL_HOOKQ="$TEST_TMP/bin/cap-print-fail-hookq"
cat > "$CAP_PRINT_FAIL_HOOKQ" <<'SH'
#!/bin/sh
if [ "${1:-}" = "--capabilities" ]; then
  printf 'wrapper-duties/1\n'
  exit 1
fi
exit "${FAKE_RC:-0}"
SH
chmod 755 "$CAP_PRINT_FAIL_HOOKQ"
EXEC_HANG_HOOKQ="$TEST_TMP/bin/exec-hang-hookq"
cat > "$EXEC_HANG_HOOKQ" <<'SH'
#!/bin/sh
if [ "${1:-}" = "--capabilities" ]; then
  printf '%s\n' "wrapper-duties/1"
  exit 0
fi
exec sleep 10
SH
chmod 755 "$EXEC_HANG_HOOKQ"

run_fallback() { # <label> <hookq-bin> [env NAME=VALUE...]
  local label="$1" hookq_bin="$2"
  shift 2
  local rc=0
  env -u AUTOPILOT_HOOKQ -u FLEET_HOOK_OFF \
    HOME="$HOME" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" TMPDIR="$TMPDIR" \
    XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" XDG_STATE_HOME="$XDG_STATE_HOME" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" AUTOPILOT_SESSION_MODE_DIR="$AUTOPILOT_SESSION_MODE_DIR" \
    AUTOPILOT_GUARD_STATS=off AUTOPILOT_HOOK_LOG=off AUTOPILOT_GATE_EVENTS=off \
    AUTOPILOT_BASH_TEST_TIMEOUT_NOW="$AUTOPILOT_BASH_TEST_TIMEOUT_NOW" \
    FLEET_HOOK_BIN="$TEST_TMP/bin/no-such-fleet-hook" FLEET_HOOKQ_BIN="$hookq_bin" \
    "$@" \
    timeout 20 sh "$BASH_CMD_FILE" < "$BLOCK_PAYLOAD" > "$TEST_TMP/fail.out" 2> "$TEST_TMP/fail.err" || rc=$?
  assert_eq "$rc" "2" "$label falls back to the wrapper and blocks with 2"
}

run_fallback "absent client" "$TEST_TMP/bin/absent-hookq"
run_fallback "non-executable client" "$NOEXEC_HOOKQ"
run_fallback "empty executable client" "$EMPTY_HOOKQ"
run_fallback "client without capability declaration" "$FAKE_HOOKQ" \
  FAKE_CAPS="other-duties/1" FAKE_ARGS="$TEST_TMP/caps.args" FAKE_STDIN="$TEST_TMP/caps.stdin" FAKE_RC=0
run_fallback "client declaring then crashing" "$CRASH_HOOKQ"
run_fallback "AUTOPILOT_HOOKQ=0" "$FAKE_HOOKQ" \
  AUTOPILOT_HOOKQ=0 FAKE_ARGS="$TEST_TMP/hookq0.args" FAKE_STDIN="$TEST_TMP/hookq0.stdin" FAKE_RC=0
assert_file_absent "$TEST_TMP/hookq0.args" "AUTOPILOT_HOOKQ=0 skips the client"
run_fallback "FLEET_HOOK_OFF=1" "$FAKE_HOOKQ" \
  FLEET_HOOK_OFF=1 FAKE_ARGS="$TEST_TMP/off.args" FAKE_STDIN="$TEST_TMP/off.stdin" FAKE_RC=0
assert_file_absent "$TEST_TMP/off.args" "FLEET_HOOK_OFF=1 skips the client"

# 4. Negative control: copy the command into temp, remove only the post-crash fallback tail,
# and prove the crash case no longer returns 2.
MUT_DIR="$TEST_TMP/mutant"
mkdir -p "$MUT_DIR"
MUT_CMD="$MUT_DIR/cmd.sh"
timeout 20 node - "$BASH_CMD_FILE" "$MUT_CMD" <<'JS'
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');
const tail = '; export AUTOPILOT_HOOKQ=0; export FLEET_HOOK_RUN_BUDGET_MS=1900; printf %s "$i" | sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh ';
const at = src.lastIndexOf(tail);
if (at < 0) process.exit(1);
const mutated = src.slice(0, at);
if (!mutated || mutated === src || mutated.includes('printf %s "$i" | sh ')) process.exit(1);
fs.writeFileSync(process.argv[3], mutated);
JS
assert_eq "$?" "0" "crash-fallback mutation applied only in the temp directory"

mrc=0
env -u AUTOPILOT_HOOKQ -u FLEET_HOOK_OFF \
  HOME="$HOME" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" TMPDIR="$TMPDIR" \
  XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" XDG_STATE_HOME="$XDG_STATE_HOME" \
  AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" AUTOPILOT_SESSION_MODE_DIR="$AUTOPILOT_SESSION_MODE_DIR" \
  AUTOPILOT_GUARD_STATS=off AUTOPILOT_HOOK_LOG=off AUTOPILOT_GATE_EVENTS=off \
  AUTOPILOT_BASH_TEST_TIMEOUT_NOW="$AUTOPILOT_BASH_TEST_TIMEOUT_NOW" \
  FLEET_HOOK_BIN="$TEST_TMP/bin/no-such-fleet-hook" FLEET_HOOKQ_BIN="$CRASH_HOOKQ" \
  timeout 20 sh "$MUT_CMD" < "$BLOCK_PAYLOAD" > "$MUT_DIR/out" 2> "$MUT_DIR/err" || mrc=$?
assert_neq "$mrc" "2" "negative control: crash without the fallback tail no longer blocks"

# 5. Hung client deadlines: the inner timeouts cut each call and fall back to the wrapper
# inside the shared 2.7s budget, under the real 5s outer timeout.
run_hang_real() { # <label> <hookq-bin>
  local label="$1" hookq_bin="$2"
  local rc=0 start_ns end_ns elapsed_ms
  start_ns=$(date +%s%N)
  env -u AUTOPILOT_HOOKQ -u FLEET_HOOK_OFF -u FLEET_HOOK_RUN_BUDGET_MS \
    HOME="$HOME" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" TMPDIR="$TMPDIR" \
    XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" XDG_STATE_HOME="$XDG_STATE_HOME" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" AUTOPILOT_SESSION_MODE_DIR="$AUTOPILOT_SESSION_MODE_DIR" \
    AUTOPILOT_GUARD_STATS=off AUTOPILOT_HOOK_LOG=off AUTOPILOT_GATE_EVENTS=off \
    AUTOPILOT_BASH_TEST_TIMEOUT_NOW="$AUTOPILOT_BASH_TEST_TIMEOUT_NOW" \
    FLEET_HOOK_BIN="$TEST_TMP/bin/no-such-fleet-hook" FLEET_HOOKQ_BIN="$hookq_bin" \
    timeout -k 1 5 sh "$BASH_CMD_FILE" < "$BLOCK_PAYLOAD" \
    > "$TEST_TMP/hang.out" 2> "$TEST_TMP/hang.err" || rc=$?
  end_ns=$(date +%s%N)
  elapsed_ms=$(( (end_ns - start_ns) / 1000000 ))
  assert_eq "$rc" "2" "$label falls back to the wrapper and blocks with 2"
  assert_eq "$((elapsed_ms < 4500))" "1" "$label total elapsed ${elapsed_ms}ms < 4500ms"
}

run_hang_real "capabilities hang" "$CAP_HANG_HOOKQ"
run_hang_real "execution hang" "$EXEC_HANG_HOOKQ"

run_hang_stub() { # <label> <hookq-bin> <command-file>
  local label="$1" hookq_bin="$2" cmdfile="$3"
  local dir="$TEST_TMP/hang-stub" rc=0 start_ns end_ns elapsed_ms
  mkdir -p "$dir"
  rm -f "$dir/calls" "$dir/stdin"
  start_ns=$(date +%s%N)
  env -u AUTOPILOT_HOOKQ -u FLEET_HOOK_OFF -u FLEET_HOOK_RUN_BUDGET_MS \
    HOME="$HOME" CLAUDE_PLUGIN_ROOT="$TEST_TMP/plugin" TMPDIR="$TMPDIR" \
    XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" XDG_STATE_HOME="$XDG_STATE_HOME" \
    FLEET_HOOKQ_BIN="$hookq_bin" \
    WRAPPER_CALLS="$dir/calls" WRAPPER_STDIN="$dir/stdin" \
    timeout -k 1 5 sh "$cmdfile" < "$BLOCK_PAYLOAD" \
    > "$dir/out" 2> "$dir/err" || rc=$?
  end_ns=$(date +%s%N)
  elapsed_ms=$(( (end_ns - start_ns) / 1000000 ))
  assert_eq "$rc" "99" "$label reaches the wrapper stub"
  assert_eq "$(cat "$dir/calls" 2>/dev/null)" "no-op-rerun-guard" "$label wrapper stub receives the hook name"
  cmp -s "$BLOCK_PAYLOAD" "$dir/stdin"
  assert_eq "$?" "0" "$label wrapper stub receives the original stdin bytes"
  assert_eq "$((elapsed_ms < 4500))" "1" "$label total elapsed ${elapsed_ms}ms < 4500ms"
}

while IFS=$'\t' read -r event stem timeout cmdfile; do
  [ "$stem" = "no-op-rerun-guard" ] || continue
  run_hang_stub "$event capabilities hang" "$CAP_HANG_HOOKQ" "$cmdfile"
  run_hang_stub "$event execution hang" "$EXEC_HANG_HOOKQ" "$cmdfile"
done < "$DIRECT_DIR/entries.tsv"

# Negative control: remove only the formal-call timeout in a temp copy; the execution-hang
# case must no longer return 2 (the outer 5s timeout cuts it instead).
MUT_TIMEOUT_CMD="$MUT_DIR/cmd-no-exec-timeout.sh"
timeout 20 node - "$BASH_CMD_FILE" "$MUT_TIMEOUT_CMD" <<'JS'
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');
const from = 'printf %s "$i" | timeout -k 0.2 1.8 "$q" ';
const to = 'printf %s "$i" | "$q" ';
const at = src.indexOf(from);
if (at < 0 || src.indexOf(from, at + from.length) !== -1) process.exit(1);
const mutated = src.slice(0, at) + to + src.slice(at + from.length);
if (!mutated || mutated === src) process.exit(1);
fs.writeFileSync(process.argv[3], mutated);
JS
assert_eq "$?" "0" "execution-timeout mutation applied only in the temp directory"

mrc=0
env -u AUTOPILOT_HOOKQ -u FLEET_HOOK_OFF -u FLEET_HOOK_RUN_BUDGET_MS \
  HOME="$HOME" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" TMPDIR="$TMPDIR" \
  XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" XDG_STATE_HOME="$XDG_STATE_HOME" \
  AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" AUTOPILOT_SESSION_MODE_DIR="$AUTOPILOT_SESSION_MODE_DIR" \
  AUTOPILOT_GUARD_STATS=off AUTOPILOT_HOOK_LOG=off AUTOPILOT_GATE_EVENTS=off \
  AUTOPILOT_BASH_TEST_TIMEOUT_NOW="$AUTOPILOT_BASH_TEST_TIMEOUT_NOW" \
  FLEET_HOOK_BIN="$TEST_TMP/bin/no-such-fleet-hook" FLEET_HOOKQ_BIN="$EXEC_HANG_HOOKQ" \
  timeout -k 1 5 sh "$MUT_TIMEOUT_CMD" < "$BLOCK_PAYLOAD" \
  > "$MUT_DIR/timeout.out" 2> "$MUT_DIR/timeout.err" || mrc=$?
assert_neq "$mrc" "2" "negative control: execution hang without the formal timeout no longer returns 2"

# 6. Capability probe requires exit 0 AND exact output; print-then-hang and print-then-fail
# fall back to the wrapper (the fake client would exit 0 on a direct hook call, so rc 99
# proves the wrapper stub ran).
PROBE_DIR="$TEST_TMP/probe"
run_probe_case() { # <hookq-bin> <cmdfile> [env NAME=VALUE...]
  local hookq_bin="$1" cmdfile="$2"
  shift 2
  local start_ns end_ns
  rm -rf "$PROBE_DIR"
  mkdir -p "$PROBE_DIR"
  PROBE_RC=0
  start_ns=$(date +%s%N)
  env -u AUTOPILOT_HOOKQ -u FLEET_HOOK_OFF \
    HOME="$HOME" CLAUDE_PLUGIN_ROOT="$TEST_TMP/plugin" TMPDIR="$TMPDIR" \
    XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" XDG_STATE_HOME="$XDG_STATE_HOME" \
    FLEET_HOOKQ_BIN="$hookq_bin" \
    WRAPPER_CALLS="$PROBE_DIR/calls" WRAPPER_STDIN="$PROBE_DIR/stdin" WRAPPER_BUDGETS="$PROBE_DIR/budget" \
    "$@" \
    timeout -k 1 5 sh "$cmdfile" < "$BLOCK_PAYLOAD" \
    > "$PROBE_DIR/out" 2> "$PROBE_DIR/err" || PROBE_RC=$?
  end_ns=$(date +%s%N)
  PROBE_ELAPSED=$(( (end_ns - start_ns) / 1000000 ))
}

run_probe_case "$CAP_PRINT_HANG_HOOKQ" "$BASH_CMD_FILE"
assert_eq "$PROBE_RC" "99" "probe printing capability then hanging falls back to the wrapper"
assert_eq "$(cat "$PROBE_DIR/calls" 2>/dev/null)" "bash-test-timeout-guard" "probe hang fallback receives the hook name"
run_probe_case "$CAP_PRINT_FAIL_HOOKQ" "$BASH_CMD_FILE"
assert_eq "$PROBE_RC" "99" "probe printing capability then exiting non-zero falls back to the wrapper"
assert_eq "$(cat "$PROBE_DIR/calls" 2>/dev/null)" "bash-test-timeout-guard" "probe failure fallback receives the hook name"

# 7. Clean probe with a mismatched capability version preserves the original budget;
# only a probe timeout or crash uses the shortened 1900ms budget.
run_probe_case "$FAKE_HOOKQ" "$BASH_CMD_FILE" \
  FAKE_CAPS="other-duties/1" FLEET_HOOK_RUN_BUDGET_MS=3000 \
  FAKE_ARGS="$PROBE_DIR/fake.args" FAKE_STDIN="$PROBE_DIR/fake.stdin" FAKE_RC=0
assert_eq "$PROBE_RC" "99" "capability version mismatch falls back to the wrapper"
assert_eq "$(cat "$PROBE_DIR/budget" 2>/dev/null)" "3000" "capability version mismatch keeps the original time budget"
run_probe_case "$CAP_PRINT_HANG_HOOKQ" "$BASH_CMD_FILE"
assert_eq "$(cat "$PROBE_DIR/budget" 2>/dev/null)" "1900" "probe timeout uses the shortened time budget"
run_probe_case "$CAP_PRINT_FAIL_HOOKQ" "$BASH_CMD_FILE"
assert_eq "$(cat "$PROBE_DIR/budget" 2>/dev/null)" "1900" "probe crash uses the shortened time budget"

# 8. The two Exact parsers require a positive token boundary before sh: the
# capability-mismatch fallback via $sh must not be recognised as a direct
# registration, while the registered command still is.
timeout 20 node - "$BASH_CMD_FILE" "$REPO_ROOT/scripts/hook-native-status.sh" "$REPO_ROOT/scripts/lib/chain-command.js" <<'JS'
const fs = require('fs');
const path = require('path');
const { unwrapHookCommand } = require(process.argv[4]);
const registered = fs.readFileSync(process.argv[2], 'utf8');
const mutated = registered.replace(
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec $sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
);
if (mutated === registered) process.exit(1);
if (unwrapHookCommand(mutated) !== mutated) process.exit(2);
// hook-native-status.sh embeds the same DIRECT rule; extract it and run it
// against both commands so the two parsers cannot drift apart.
const src = fs.readFileSync(process.argv[3], 'utf8');
const m = src.match(/const DIRECT = (\/[\s\S]*?\/);/);
if (!m) process.exit(3);
const DIRECT = eval(m[1]);
const hit = (cmd) => { const x = DIRECT.exec(cmd); return x ? x[1] : null; };
if (hit(registered) !== 'bash-test-timeout-guard') process.exit(4);
if (hit(mutated) !== null) process.exit(5);
const computed = registered.replace(
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec $(printf ba)sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
);
if (computed === registered) process.exit(6);
if (unwrapHookCommand(computed) !== computed) process.exit(7);
if (hit(computed) !== null) process.exit(8);
process.exit(0);
JS
assert_eq "$?" "0" "capability fallback via \$(printf ba)sh is not a direct registration in either parser"

finalize_test
