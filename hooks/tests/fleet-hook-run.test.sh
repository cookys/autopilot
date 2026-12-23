# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"

fail=0
ok() { printf 'ok - %s\n' "$*"; }
no() { printf 'not ok - %s\n' "$*" >&2; fail=$((fail + 1)); }

export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
unset FLEET_HOOK_OFF FLEET_HOOK_BIN FLEET_HOOK_NODE AUTOPILOT_HOOKQ
export FLEET_HOOKQ_BIN="$TEST_TMP/no-such-hookq"
export CLAUDE_PLUGIN_ROOT="$REPO_ROOT" AUTOPILOT_GUARD_STATS=off TEST_TMP
export XDG_RUNTIME_DIR="$TEST_TMP/noop-state"
mkdir -p "$XDG_RUNTIME_DIR"
export AUTOPILOT_NO_OP_RERUN_MODE=block
cd "$TEST_TMP" || exit 1

WRAP="${FLEET_HOOK_RUN_UNDER_TEST:-$REPO_ROOT/hooks/fleet-hook-run.sh}"
name=no-op-rerun-guard
allow='{"session_id":"t","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"true"}}'
block='{"session_id":"t","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"npm test","run_in_background":true},"cwd":"'"$REPO_ROOT"'"}'

# Seed no-op-rerun-guard so the block payload blocks deterministically: a check call pins
# the invocation, a record call marks `npm test` green at this HEAD, and the next check
# (AUTOPILOT_NO_OP_RERUN_MODE=block) denies with rc 2.
printf '%s\n' '{"session_id":"t","hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"npm test"},"tool_response":{"exit_code":0},"cwd":"'"$REPO_ROOT"'"}' >"$TEST_TMP/seed-record.json"
printf '%s' "$block" | node "$REPO_ROOT/hooks/$name.js" >/dev/null 2>&1
node "$REPO_ROOT/hooks/$name.js" <"$TEST_TMP/seed-record.json" >/dev/null 2>&1

parity() {
  local wrapper=$1 payload=$2
  printf '%s' "$payload" | node "$REPO_ROOT/hooks/$name.js" \
    >"$TEST_TMP/node.out" 2>"$TEST_TMP/node.err"
  node_status=$?
  printf '%s' "$payload" | timeout 10 sh "$wrapper" "$name" \
    >"$TEST_TMP/wrap.out" 2>"$TEST_TMP/wrap.err"
  wrap_status=$?
  [ "$node_status" -eq "$wrap_status" ] &&
    cmp -s "$TEST_TMP/node.out" "$TEST_TMP/wrap.out" &&
    cmp -s "$TEST_TMP/node.err" "$TEST_TMP/wrap.err"
}

check_parity() {
  local label=$1 payload=$2
  if parity "$WRAP" "$payload"; then ok "$label parity"; else no "$label parity"; fi
}

export FLEET_HOOK_BIN="$TEST_TMP/no-such-bin"
check_parity "missing binary allow" "$allow"
check_parity "missing binary block" "$block"

cp "$WRAP" "$TEST_TMP/non-executable-wrapper"
chmod 644 "$TEST_TMP/non-executable-wrapper"
if parity "$TEST_TMP/non-executable-wrapper" "$block" && [ "$wrap_status" -eq 2 ]; then
  ok "non-executable wrapper blocks through sh"
else
  no "non-executable wrapper blocks through sh"
fi

mkdir -p "$TEST_TMP/plugin/hooks"
cat >"$TEST_TMP/plugin/hooks/echoargs.js" <<'EOF'
process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\n');
process.stdin.pipe(process.stdout);
EOF
printf 'input preserved\n' >"$TEST_TMP/args.stdin"
printf '["a","b c"]\ninput preserved\n' >"$TEST_TMP/args.expected"
CLAUDE_PLUGIN_ROOT="$TEST_TMP/plugin" sh "$WRAP" echoargs a "b c" \
  <"$TEST_TMP/args.stdin" >"$TEST_TMP/args.out" 2>"$TEST_TMP/args.err"
status=$?
if [ "$status" -eq 0 ] && cmp -s "$TEST_TMP/args.expected" "$TEST_TMP/args.out" && [ ! -s "$TEST_TMP/args.err" ]; then
  ok "fallback arguments and stdin pass through"
else
  no "fallback arguments and stdin pass through"
fi

cat >"$TEST_TMP/fake-bin" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" >"$TEST_TMP/fake.args"
cat >"$TEST_TMP/fake.stdin"
printf 'from-fake-out\n'
printf 'from-fake-err\n' >&2
printf 'fleet-hook-ok v1 %s %s\n' "$2" "${FAKE_DECISION:-allow}" >&2
exit "${FAKE_STATUS:-0}"
EOF
chmod +x "$TEST_TMP/fake-bin"
export FLEET_HOOK_BIN="$TEST_TMP/fake-bin"
printf 'binary input\n' >"$TEST_TMP/fake.expected.stdin"
printf 'run\nno-op-rerun-guard\nextra\n' >"$TEST_TMP/fake.expected.args"
printf 'from-fake-out\n' >"$TEST_TMP/fake.expected.out"
printf 'from-fake-err\n' >"$TEST_TMP/fake.expected.err"

export FLEET_HOOK_OFF=1
rm -f "$TEST_TMP/fake.args"
check_parity "disabled block" "$block"
if [ ! -e "$TEST_TMP/fake.args" ]; then ok "OFF=1 skips binary"; else no "OFF=1 skips binary"; fi

for off in 0 ''; do
  export FLEET_HOOK_OFF="$off"
  rm -f "$TEST_TMP/fake.args"
  FAKE_STATUS=0 sh "$WRAP" "$name" extra <"$TEST_TMP/fake.expected.stdin" \
    >"$TEST_TMP/fake.out" 2>"$TEST_TMP/fake.err"
  status=$?
  if [ "$status" -eq 0 ] && [ -f "$TEST_TMP/fake.args" ]; then
    ok "OFF='$off' runs binary"
  else
    no "OFF='$off' runs binary"
  fi
done
unset FLEET_HOOK_OFF

for expected_status in 0 2; do
  FAKE_STATUS=$expected_status sh "$WRAP" "$name" extra <"$TEST_TMP/fake.expected.stdin" \
    >"$TEST_TMP/fake.out" 2>"$TEST_TMP/fake.err"
  status=$?
  if [ "$status" -eq "$expected_status" ] &&
     cmp -s "$TEST_TMP/fake.expected.args" "$TEST_TMP/fake.args" &&
     cmp -s "$TEST_TMP/fake.expected.stdin" "$TEST_TMP/fake.stdin" &&
     cmp -s "$TEST_TMP/fake.expected.out" "$TEST_TMP/fake.out" &&
     cmp -s "$TEST_TMP/fake.expected.err" "$TEST_TMP/fake.err"; then
    ok "binary exit $expected_status passes output, arguments and stdin"
  else
    no "binary exit $expected_status passes output, arguments and stdin"
  fi
done

for decision in warn block; do
  FAKE_STATUS=2 FAKE_DECISION="$decision" sh "$WRAP" "$name" extra <"$TEST_TMP/fake.expected.stdin" \
    >"$TEST_TMP/fake.out" 2>"$TEST_TMP/fake.err"
  status=$?
  if [ "$status" -eq 2 ] &&
     cmp -s "$TEST_TMP/fake.expected.out" "$TEST_TMP/fake.out" &&
     cmp -s "$TEST_TMP/fake.expected.err" "$TEST_TMP/fake.err"; then
    ok "binary $decision marker is adopted"
  else
    no "binary $decision marker is adopted"
  fi
done

cat >"$TEST_TMP/marker-bin" <<'EOF'
#!/bin/sh
printf 'binary stdout\n'
case "$MARKER_MODE" in
  none) printf 'binary stderr\n' >&2 ;;
  wrong-name) printf 'fleet-hook-ok v1 another-hook allow\n' >&2 ;;
  wrong-version) printf 'fleet-hook-ok v2 %s allow\n' "$2" >&2 ;;
  not-last) printf 'fleet-hook-ok v1 %s allow\nextra\n' "$2" >&2 ;;
  only) printf 'fleet-hook-ok v1 %s allow\n' "$2" >&2 ;;
esac
exit 0
EOF
chmod +x "$TEST_TMP/marker-bin"
export FLEET_HOOK_BIN="$TEST_TMP/marker-bin"
for mode in none wrong-name wrong-version not-last; do
  export MARKER_MODE="$mode"
  if parity "$WRAP" "$block" && [ "$node_status" -eq 2 ]; then
    ok "$mode marker falls back to Node"
  else
    no "$mode marker falls back to Node"
  fi
done
MARKER_MODE=only sh "$WRAP" "$name" <"$TEST_TMP/fake.expected.stdin" \
  >"$TEST_TMP/marker.out" 2>"$TEST_TMP/marker.err"
status=$?
if [ "$status" -eq 0 ] && [ "$(cat "$TEST_TMP/marker.out")" = 'binary stdout' ] &&
   [ ! -s "$TEST_TMP/marker.err" ]; then
  ok "marker-only stderr is stripped"
else
  no "marker-only stderr is stripped"
fi
unset MARKER_MODE

default_bin="$HOME/.local/share/fleet/current/bin/fleet-hook"
mkdir -p "$(dirname "$default_bin")"
cp "$TEST_TMP/fake-bin" "$default_bin"
unset FLEET_HOOK_BIN
rm -f "$TEST_TMP/fake.args"
FAKE_STATUS=0 sh "$WRAP" "$name" extra <"$TEST_TMP/fake.expected.stdin" \
  >"$TEST_TMP/fake.out" 2>"$TEST_TMP/fake.err"
status=$?
if [ "$status" -eq 0 ] &&
   cmp -s "$TEST_TMP/fake.expected.args" "$TEST_TMP/fake.args" &&
   cmp -s "$TEST_TMP/fake.expected.stdin" "$TEST_TMP/fake.stdin" &&
   cmp -s "$TEST_TMP/fake.expected.out" "$TEST_TMP/fake.out" &&
   cmp -s "$TEST_TMP/fake.expected.err" "$TEST_TMP/fake.err"; then
  ok "default binary is used"
else
  no "default binary is used"
fi
rm -f "$default_bin"

mkdir -p "$TEST_TMP/wtmp"
tmp_empty() {
  [ -z "$(ls -A "$TEST_TMP/wtmp")" ]
}

cat >"$TEST_TMP/broken-bin" <<'EOF'
#!/bin/sh
printf 'junk stdout\n'
printf 'junk stderr\n' >&2
printf 'fleet-hook-ok v1 %s allow\n' "$2" >&2
case "$BROKEN_MODE" in
  crash) kill -SEGV $$; exit 99 ;;
  hang) sleep 30; exit 99 ;;
  *) exit "$BROKEN_MODE" ;;
esac
EOF
chmod +x "$TEST_TMP/broken-bin"
: >"$TEST_TMP/not-executable"
chmod 644 "$TEST_TMP/not-executable"

guards=(
  no-op-rerun-guard
)
payloads=(
  '{"session_id":"t","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"npm test","run_in_background":true},"cwd":"'"$REPO_ROOT"'"}'
)

for i in "${!guards[@]}"; do
  name=${guards[$i]}
  payload=${payloads[$i]}
  printf '%s' "$payload" >"$TEST_TMP/payload"
  AUTOPILOT_GATE_ASSUME_BLOCK=1 node "$REPO_ROOT/hooks/$name.js" <"$TEST_TMP/payload" \
    >"$TEST_TMP/reference.out" 2>"$TEST_TMP/reference.err"
  reference_status=$?
  if { [ "$reference_status" -eq 2 ] && [ -s "$TEST_TMP/reference.err" ]; } ||
     { [ "$reference_status" -eq 0 ] && grep -q '"permissionDecision"[[:space:]]*:[[:space:]]*"deny"' "$TEST_TMP/reference.out"; }; then
    ok "$name direct Node hook blocks"
  else
    no "$name direct Node hook blocks"
  fi

  for mode in crash non-executable 1 7 126 127 hang; do
    if [ "$mode" = non-executable ]; then
      binary="$TEST_TMP/not-executable"
    else
      binary="$TEST_TMP/broken-bin"
    fi
    start=$(date +%s)
    TMPDIR="$TEST_TMP/wtmp" FLEET_HOOK_BIN="$binary" BROKEN_MODE="$mode" AUTOPILOT_GATE_ASSUME_BLOCK=1 \
      timeout 10 sh "$WRAP" "$name" <"$TEST_TMP/payload" \
      >"$TEST_TMP/matrix.out" 2>"$TEST_TMP/matrix.err"
    status=$?
    elapsed=$(( $(date +%s) - start ))
    if [ "$status" -eq "$reference_status" ] &&
       cmp -s "$TEST_TMP/reference.out" "$TEST_TMP/matrix.out" &&
       cmp -s "$TEST_TMP/reference.err" "$TEST_TMP/matrix.err"; then
      ok "$name $mode falls back to Node"
    else
      no "$name $mode falls back to Node"
    fi
    if [ "$mode" = hang ]; then
      if [ "$elapsed" -lt 5 ]; then ok "$name hang returns within budget"; else no "$name hang returns within budget"; fi
    fi
    if [ "$mode" = crash ] || [ "$mode" = hang ]; then
      if tmp_empty; then ok "$name $mode cleans temporary directory"; else no "$name $mode cleans temporary directory"; fi
    fi
  done
done

name=no-op-rerun-guard
printf '%s' "$block" >"$TEST_TMP/payload"
cat >"$TEST_TMP/silent-bin" <<'EOF'
#!/bin/sh
printf 'fleet-hook-ok v1 %s allow\n' "$2" >&2
exit 0
EOF
chmod +x "$TEST_TMP/silent-bin"
TMPDIR="$TEST_TMP/wtmp" FLEET_HOOK_BIN="$TEST_TMP/silent-bin" \
  timeout 10 sh "$WRAP" "$name" <"$TEST_TMP/payload" \
  >"$TEST_TMP/success.out" 2>"$TEST_TMP/success.err"
status=$?
if [ "$status" -eq 0 ] && tmp_empty; then
  ok "successful binary cleans temporary directory"
else
  no "successful binary cleans temporary directory"
fi

node "$REPO_ROOT/hooks/$name.js" <"$TEST_TMP/payload" \
  >"$TEST_TMP/reference.out" 2>"$TEST_TMP/reference.err"
reference_status=$?
TMPDIR="$TEST_TMP/no/such/dir" FLEET_HOOK_BIN="$TEST_TMP/silent-bin" \
  timeout 10 sh "$WRAP" "$name" <"$TEST_TMP/payload" \
  >"$TEST_TMP/mktemp.out" 2>"$TEST_TMP/mktemp.err"
status=$?
if [ "$reference_status" -eq 2 ] && [ "$status" -eq "$reference_status" ] &&
   cmp -s "$TEST_TMP/reference.out" "$TEST_TMP/mktemp.out" &&
   cmp -s "$TEST_TMP/reference.err" "$TEST_TMP/mktemp.err"; then
  ok "mktemp failure falls back and blocks"
else
  no "mktemp failure falls back and blocks"
fi

guards+=(no-op-rerun-guard)
for hook in "${guards[@]}"; do
  if timeout 10 node - "$REPO_ROOT/hooks/hooks.json" "$hook" <<'EOF'
const h = require(process.argv[2]);
const hook = process.argv[3];
const commands = [];
(function visit(v) {
  if (Array.isArray(v)) v.forEach(visit);
  else if (v && typeof v === 'object') {
    if (typeof v.command === 'string') commands.push(v.command);
    Object.values(v).forEach(visit);
  }
})(h);
function wrappersExact(command, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expected = new RegExp('(^|[\\s;&|({])sh \\$\\{CLAUDE_PLUGIN_ROOT\\}/hooks/fleet-hook-run\\.sh ' + escaped + '(?=[;\\s]|$)', 'g');
  const all = command.match(/fleet-hook-run\.sh/g) || [];
  const good = command.match(expected) || [];
  return all.length > 0 && all.length === good.length;
}
const matched = commands.filter((c) => c.includes('fleet-hookq') && c.includes('fleet-hook-run.sh ' + hook));
const longer = matched[0] && matched[0].replace('sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh', 'bash ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh');
const ok = matched.some((c) => wrappersExact(c, hook)) &&
  !!longer && longer !== matched[0] && !wrappersExact(longer, hook);
const dollarSh = matched[0] && matched[0].replace(
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec $sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
);
const computedSh = matched[0] && matched[0].replace(
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec $(printf ba)sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
);
process.exit(ok && !!dollarSh && dollarSh !== matched[0] && !wrappersExact(dollarSh, hook) &&
  !!computedSh && computedSh !== matched[0] && !wrappersExact(computedSh, hook) ? 0 : 1);
EOF
  then
    if [ -f "$REPO_ROOT/hooks/$hook.js" ]; then
      ok "$hook registration and script"
    else
      no "$hook registration and script"
    fi
  else
    no "$hook registration and script"
  fi
done

FLEET_HOOK_BIN="$TEST_TMP/no-such-bin" sh -c 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh" no-op-rerun-guard' \
  <"$TEST_TMP/payload" >"$TEST_TMP/shell.out" 2>"$TEST_TMP/shell.err"
status=$?
if [ "$status" -eq 2 ]; then ok "hooks.json shell command blocks"; else no "hooks.json shell command blocks"; fi

# --- hookq route: stub fleet-hookq present -> called once, marker stripped, exit passed through, node never run ---
cat >"$TEST_TMP/hookq-stub" <<'EOF'
#!/bin/sh
printf 'x\n' >>"$TEST_TMP/hookq.calls"
printf '%s\n' "$@" >"$TEST_TMP/hookq.args"
cat >"$TEST_TMP/hookq.stdin"
printf 'q-out\n'
printf 'q-err\n' >&2
[ "${HQ_MARKER:-1}" = 1 ] && printf 'fleet-hook-ok v1 %s %s\n' "$1" "${HQ_DECISION:-block}" >&2
exit "${HQ_STATUS:-2}"
EOF
chmod +x "$TEST_TMP/hookq-stub"
mkdir -p "$TEST_TMP/hq-plugin/hooks"
cat >"$TEST_TMP/hq-plugin/hooks/hqhook.js" <<'EOF'
require('fs').appendFileSync(process.env.TEST_TMP + '/hookq.node-ran', 'x\n');
EOF
export FLEET_HOOKQ_BIN="$TEST_TMP/hookq-stub" FLEET_HOOK_BIN="$TEST_TMP/fake-bin"
printf 'hq input\n' >"$TEST_TMP/hq.stdin"
rm -f "$TEST_TMP"/hookq.calls "$TEST_TMP"/hookq.node-ran "$TEST_TMP/fake.args"
HQ_STATUS=2 CLAUDE_PLUGIN_ROOT="$TEST_TMP/hq-plugin" sh "$WRAP" hqhook extra <"$TEST_TMP/hq.stdin" \
  >"$TEST_TMP/hq.out" 2>"$TEST_TMP/hq.err"
status=$?
if [ "$status" -eq 2 ] && [ "$(wc -l <"$TEST_TMP/hookq.calls")" -eq 1 ] &&
   [ "$(cat "$TEST_TMP/hq.out")" = q-out ] && [ "$(cat "$TEST_TMP/hq.err")" = q-err ] &&
   cmp -s "$TEST_TMP/hq.stdin" "$TEST_TMP/hookq.stdin" &&
   [ "$(tr '\n' ' ' <"$TEST_TMP/hookq.args")" = 'hqhook extra ' ] &&
   [ ! -e "$TEST_TMP/hookq.node-ran" ] && [ ! -e "$TEST_TMP/fake.args" ]; then
  ok "hookq: called once, marker stripped, exit passed, node and fleet-hook not run"
else
  no "hookq: called once, marker stripped, exit passed, node and fleet-hook not run"
fi

rm -f "$TEST_TMP"/hookq.calls "$TEST_TMP"/hookq.node-ran
HQ_MARKER=0 HQ_STATUS=0 CLAUDE_PLUGIN_ROOT="$TEST_TMP/hq-plugin" sh "$WRAP" hqhook <"$TEST_TMP/hq.stdin" \
  >"$TEST_TMP/hq.out" 2>"$TEST_TMP/hq.err"
status=$?
printf 'q-out\n' >"$TEST_TMP/hq.exp.out"
printf 'q-err\n' >"$TEST_TMP/hq.exp.err"
if [ "$status" -eq 0 ] && [ "$(wc -l <"$TEST_TMP/hookq.calls")" -eq 1 ] &&
   cmp -s "$TEST_TMP/hq.exp.out" "$TEST_TMP/hq.out" && cmp -s "$TEST_TMP/hq.exp.err" "$TEST_TMP/hq.err" &&
   [ ! -e "$TEST_TMP/hookq.node-ran" ]; then
  ok "hookq: no marker passes output as is, node not run"
else
  no "hookq: no marker passes output as is, node not run"
fi

rm -f "$TEST_TMP"/hookq.calls "$TEST_TMP"/hookq.node-ran "$TEST_TMP/fake.args"
AUTOPILOT_HOOKQ=0 HQ_STATUS=0 FAKE_STATUS=0 CLAUDE_PLUGIN_ROOT="$TEST_TMP/hq-plugin" sh "$WRAP" hqhook <"$TEST_TMP/hq.stdin" \
  >"$TEST_TMP/hq.out" 2>"$TEST_TMP/hq.err"
status=$?
if [ "$status" -eq 0 ] && [ ! -e "$TEST_TMP/hookq.calls" ] && [ -f "$TEST_TMP/fake.args" ] &&
   [ "$(cat "$TEST_TMP/hq.out")" = from-fake-out ]; then
  ok "hookq: AUTOPILOT_HOOKQ=0 uses the fleet-hook path"
else
  no "hookq: AUTOPILOT_HOOKQ=0 uses the fleet-hook path"
fi

rm -f "$TEST_TMP"/hookq.calls "$TEST_TMP"/hookq.node-ran "$TEST_TMP/fake.args"
FLEET_HOOK_OFF=1 CLAUDE_PLUGIN_ROOT="$TEST_TMP/hq-plugin" sh "$WRAP" hqhook <"$TEST_TMP/hq.stdin" \
  >"$TEST_TMP/hq.out" 2>"$TEST_TMP/hq.err"
status=$?
if [ "$status" -eq 0 ] && [ ! -e "$TEST_TMP/hookq.calls" ] && [ ! -e "$TEST_TMP/fake.args" ] &&
   [ -f "$TEST_TMP/hookq.node-ran" ]; then
  ok "hookq: FLEET_HOOK_OFF=1 runs node only"
else
  no "hookq: FLEET_HOOK_OFF=1 runs node only"
fi
# Review 01M94WNXCK: a crashed hookq (signal 137) and a hung one must fall back to fleet-hook, not fail open.
rm -f "$TEST_TMP"/hookq.calls "$TEST_TMP"/hookq.node-ran "$TEST_TMP/fake.args"
HQ_MARKER=0 HQ_STATUS=137 FAKE_STATUS=2 FAKE_DECISION=block CLAUDE_PLUGIN_ROOT="$TEST_TMP/hq-plugin" sh "$WRAP" hqhook <"$TEST_TMP/hq.stdin" \
  >"$TEST_TMP/hq.out" 2>"$TEST_TMP/hq.err"
status=$?
if [ "$status" -eq 2 ] && [ -f "$TEST_TMP/fake.args" ] && cmp -s "$TEST_TMP/hq.stdin" "$TEST_TMP/fake.stdin" &&
   [ "$(cat "$TEST_TMP/hq.out")" = from-fake-out ]; then
  ok "hookq: a crashed hookq (137) falls back to fleet-hook and still blocks"
else
  no "hookq: a crashed hookq (137) falls back to fleet-hook and still blocks"
fi

printf '#!/bin/sh\ncat >/dev/null\nsleep 30\n' >"$TEST_TMP/hookq-hang"
chmod +x "$TEST_TMP/hookq-hang"
rm -f "$TEST_TMP/fake.args"
t0=$(date +%s)
FLEET_HOOKQ_BIN="$TEST_TMP/hookq-hang" FAKE_STATUS=2 FAKE_DECISION=block CLAUDE_PLUGIN_ROOT="$TEST_TMP/hq-plugin" sh "$WRAP" hqhook <"$TEST_TMP/hq.stdin" \
  >"$TEST_TMP/hq.out" 2>"$TEST_TMP/hq.err"
status=$?
t1=$(date +%s)
if [ "$status" -eq 2 ] && [ -f "$TEST_TMP/fake.args" ] && [ $((t1 - t0)) -lt 5 ]; then
  ok "hookq: a hung hookq is cut at 2.5s and the fleet-hook path decides inside the 5s hook limit"
else
  no "hookq: a hung hookq is cut at 2.5s and the fleet-hook path decides inside the 5s hook limit (status=$status, $((t1 - t0))s)"
fi

export FLEET_HOOKQ_BIN="$TEST_TMP/no-such-hookq" FLEET_HOOK_BIN="$TEST_TMP/no-such-bin"

sed 's|^  exec node "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"$|  node "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"; exit 0|' \
  "$WRAP" >"$TEST_TMP/mutant"
if ! cmp -s "$WRAP" "$TEST_TMP/mutant"; then ok "mutant differs"; else no "mutant differs"; fi
export FLEET_HOOK_BIN="$TEST_TMP/no-such-bin"
if parity "$TEST_TMP/mutant" "$block"; then no "mutant fails parity"; else ok "mutant fails parity"; fi

if node - "$REPO_ROOT" <<'EOF'
const assert = require('node:assert/strict');
const path = require('node:path');
const root = process.argv[2];
const { unwrapHookCommand } = require(path.join(root, 'scripts/lib/chain-command.js'));
const manifest = require(path.join(root, 'hooks/hooks.json'));
const commands = [];
function visit(value) {
  if (Array.isArray(value)) {
    for (const item of value) visit(item);
  } else if (value && typeof value === 'object') {
    if (typeof value.command === 'string') commands.push(value.command);
    for (const item of Object.values(value)) visit(item);
  }
}
visit(manifest);
assert.equal(commands.filter((c) => c.includes('fleet-hookq')).length, 3, 'exactly three direct fleet-hookq registrations');
function wrappersExact(command, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expected = new RegExp('(^|[\\s;&|({])sh \\$\\{CLAUDE_PLUGIN_ROOT\\}/hooks/fleet-hook-run\\.sh ' + escaped + '(?=[;\\s]|$)', 'g');
  const all = command.match(/fleet-hook-run\.sh/g) || [];
  const good = command.match(expected) || [];
  return all.length > 0 && all.length === good.length;
}
for (const name of [
  'no-op-rerun-guard',
]) {
  const matching = commands.filter((c) => c.includes('fleet-hookq') && c.includes(name));
  assert.ok(matching.length > 0, `missing ${name}`);
  for (const command of matching) {
    assert.ok(wrappersExact(command, name), `wrapper path must be exactly sh \${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh ${name}`);
    assert.equal(unwrapHookCommand(command), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/' + name + '.js');
  }
}
const noopRegistration = commands.find((c) => c.includes('fleet-hookq') && c.includes('no-op-rerun-guard'));
assert.ok(noopRegistration, 'missing no-op-rerun-guard registration for negative control');
const mutatedNoop = noopRegistration.replace(
  '${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
  '${CLAUDE_PLUGIN_ROOT}/missing/fleet-hook-run.sh',
);
assert.notEqual(mutatedNoop, noopRegistration, 'negative control mutation must change the no-op-rerun-guard command');
assert.equal(wrappersExact(mutatedNoop, 'no-op-rerun-guard'), false, 'negative control: missing wrapper path must be rejected');
const longerNoop = noopRegistration.replace(
  'sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
  'bash ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
);
assert.notEqual(longerNoop, noopRegistration, 'negative control mutation must replace sh with a longer filename');
assert.equal(wrappersExact(longerNoop, 'no-op-rerun-guard'), false, 'negative control: a longer filename ending in sh must be rejected');
const dollarShNoop = noopRegistration.replace(
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec $sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
);
assert.notEqual(dollarShNoop, noopRegistration, 'negative control mutation must replace the capability-path exec sh with exec $sh');
assert.equal(wrappersExact(dollarShNoop, 'no-op-rerun-guard'), false, 'negative control: capability fallback via $sh must be rejected');
const computedShNoop = noopRegistration.replace(
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
  '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec $(printf ba)sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh',
);
assert.notEqual(computedShNoop, noopRegistration, 'negative control mutation must replace the capability-path exec sh with exec $(printf ba)sh');
assert.equal(wrappersExact(computedShNoop, 'no-op-rerun-guard'), false, 'negative control: capability fallback via $(printf ba)sh must be rejected');
assert.equal(
  unwrapHookCommand('sh "x/hooks/fleet-hook-run.sh" foo extra'),
  'node "x/hooks/foo.js" extra'
);
assert.equal(
  unwrapHookCommand('x/hooks/fleet-hook-run.sh foo'),
  'x/hooks/fleet-hook-run.sh foo'
);
assert.equal(
  unwrapHookCommand('echo sh x/hooks/fleet-hook-run.sh foo'),
  'echo sh x/hooks/fleet-hook-run.sh foo'
);
assert.equal(unwrapHookCommand(null), '');
EOF
then
  ok "inventory unwraps all three commands"
else
  no "inventory unwraps all three commands"
fi

# F5 (r8 loop g1): hookq and fleet-hook that ignore TERM must not add up past the 5 s hook limit before the node fallback starts.
mkdir -p "$TEST_TMP/hung/hooks"
echo 'console.log("node-ran")' >"$TEST_TMP/hung/hooks/hungname.js"
printf '#!/bin/sh\ntrap "" TERM\nsleep 9\n' >"$TEST_TMP/hung/hookq"
cp "$TEST_TMP/hung/hookq" "$TEST_TMP/hung/hook"
chmod +x "$TEST_TMP/hung/hookq" "$TEST_TMP/hung/hook"
t0=$(date +%s%N)
out=$(printf '{}' | CLAUDE_PLUGIN_ROOT="$TEST_TMP/hung" FLEET_HOOKQ_BIN="$TEST_TMP/hung/hookq" FLEET_HOOK_BIN="$TEST_TMP/hung/hook" timeout 20 sh "$WRAP" hungname 2>/dev/null)
ms=$(( ($(date +%s%N) - t0) / 1000000 ))
if [ "$out" = "node-ran" ] && [ "$ms" -lt 4600 ]; then ok "hung hookq+hook still reach node inside the shared budget (${ms}ms)"; else no "hung stages overran the shared budget (${ms}ms, out=$out)"; fi

# Temp-dir residue: normal, failure, SIGKILL leftovers, unsavable input.
residue() { find "$1" -maxdepth 1 -name 'autopilot-fleet-hook.*' 2>/dev/null | wc -l; }
mkdir -p "$TEST_TMP/res/hooks"
echo 'console.log("node-ran")' >"$TEST_TMP/res/hooks/resname.js"
printf '#!/bin/sh\ncat >/dev/null\necho hq-out\nexit 0\n' >"$TEST_TMP/res/hookq-ok"
printf '#!/bin/sh\ncat >/dev/null\necho q-out\nprintf "fleet-hook-ok v1 resname allow\\n" >&2\nexit 0\n' >"$TEST_TMP/res/hook-ok"
printf '#!/bin/sh\ncat >/dev/null\nexit 7\n' >"$TEST_TMP/res/hook-fail"
printf '#!/bin/sh\nsleep 30\n' >"$TEST_TMP/res/hookq-hang"
chmod +x "$TEST_TMP"/res/hook*
runres() { # <tmpdir> <hookq> <hook> [env...]
  local d=$1 q=$2 h=$3; shift 3
  printf '{}' | env "$@" TMPDIR="$d" CLAUDE_PLUGIN_ROOT="$TEST_TMP/res" FLEET_HOOKQ_BIN="$q" FLEET_HOOK_BIN="$h" FLEET_HOOK_RUN_BUDGET_MS=3000 timeout 20 sh "$WRAP" resname 2>"$TEST_TMP/res.err"
}
d=$TEST_TMP/res-normal; mkdir -p "$d"
runres "$d" "$TEST_TMP/res/hookq-ok" "$TEST_TMP/res/hook-ok" >/dev/null
if [ "$(residue "$d")" = 0 ]; then ok "normal path leaves no temp dir"; else no "normal path leaves temp dir"; fi
d=$TEST_TMP/res-fail; mkdir -p "$d"
out=$(runres "$d" "$TEST_TMP/res/no-hookq" "$TEST_TMP/res/hook-fail")
if [ "$out" = node-ran ] && [ "$(residue "$d")" = 0 ]; then ok "fleet-hook failure + node fallback leaves no temp dir"; else no "fleet-hook failure leaves temp dir (out=$out)"; fi
d=$TEST_TMP/res-kill; mkdir -p "$d"
out=$(runres "$d" "$TEST_TMP/res/hookq-hang" "$TEST_TMP/res/hook-fail" AUTOPILOT_HOOKQ=1)
if [ "$out" = node-ran ] && [ "$(residue "$d")" = 0 ]; then ok "killed hookq leaves no temp dir"; else no "killed hookq leaves temp dir (out=$out)"; fi
# No fork on the hot path: the wrapper must never spawn a cleanup `find` (the old $$-sweep forked one
# on about one call in ten; leftover autopilot-fleet-hook.* dirs now belong to the hangar tmp-gc timer).
# A fake find on PATH logs every invocation to $TEST_TMP/find.calls, passed through explicitly via
# FLEET_TEST_FIND_CALLS so the log path cannot drift with the runner's environment. The loop passes
# FLEET_HOOK_RUN_SWEEP=0 straight to the wrapper: the old code sweeps synchronously whenever that var
# ends in 0, so a single run reproduces the old hot-path fork regardless of the shell PID; the fixed
# wrapper ignores the variable and never forks find. Negative control: restore the pre-fix case block
# (git show a143cd0f63 -- hooks/fleet-hook-run.sh) into the wrapper and run this same loop; it then
# fails with a non-zero find count.
d=$TEST_TMP/res-nofind; mkdir -p "$d" "$TEST_TMP/findbin"
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>"$FLEET_TEST_FIND_CALLS"\nexit 0\n' >"$TEST_TMP/findbin/find"
chmod +x "$TEST_TMP/findbin/find"
rm -f "$TEST_TMP/find.calls"
nofind_i=0
while [ "$nofind_i" -lt 20 ]; do
  runres "$d" "$TEST_TMP/res/hookq-ok" "$TEST_TMP/res/hook-ok" FLEET_HOOK_RUN_SWEEP=0 FLEET_TEST_FIND_CALLS="$TEST_TMP/find.calls" PATH="$TEST_TMP/findbin:$PATH" >/dev/null
  nofind_i=$((nofind_i + 1))
done
if [ ! -e "$TEST_TMP/find.calls" ]; then ok "no find fork on the hook hot path"; else no "find forked on the hook hot path: $(head -c 200 "$TEST_TMP/find.calls" | tr '\n' ' ')"; fi
d=$TEST_TMP/res-save; mkdir -p "$d"
runres "$d" "$TEST_TMP/res/hookq-ok" "$TEST_TMP/res/hook-ok" FLEET_HOOK_RUN_TEST_FAIL_SAVE=1 >/dev/null
st=$?
if [ "$st" = 0 ] && grep -q 'could not save hook input' "$TEST_TMP/res.err" && [ "$(residue "$d")" = 0 ]; then ok "unsavable input allows with a stderr line"; else no "unsavable input (status=$st)"; fi

[ "$fail" -eq 0 ] || fail "fleet-hook-run: $fail check(s) failed"
finalize_test
