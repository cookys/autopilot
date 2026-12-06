#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"

fail=0
ok() { printf 'ok - %s\n' "$*"; }
no() { printf 'not ok - %s\n' "$*" >&2; fail=$((fail + 1)); }

export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
unset FLEET_HOOK_OFF FLEET_HOOK_BIN FLEET_HOOK_NODE AUTOPILOT_BASH_TEST_TIMEOUT
export CLAUDE_PLUGIN_ROOT="$REPO_ROOT" AUTOPILOT_GUARD_STATS=off
cd "$TEST_TMP" || exit 1

WRAP="$REPO_ROOT/hooks/fleet-hook-run.sh"
name=bash-test-timeout-guard
allow='{"session_id":"t","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"true"}}'
block='{"session_id":"t","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"npm test"}}'

if [ -x "$WRAP" ]; then ok "wrapper is executable"; else no "wrapper is executable"; fi
if git -C "$REPO_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  mode=$(git -C "$REPO_ROOT" ls-files -s hooks/fleet-hook-run.sh)
  case "$mode" in
    '100755 '*) ok "wrapper has executable git mode" ;;
    *) no "wrapper has executable git mode" ;;
  esac
fi

# Outputs and statuses remain available to callers for additional assertions.
parity() {
  local wrapper=$1 payload=$2
  printf '%s' "$payload" | node "$REPO_ROOT/hooks/$name.js" \
    >"$TEST_TMP/node.out" 2>"$TEST_TMP/node.err"
  node_status=$?
  printf '%s' "$payload" | "$wrapper" "$name" \
    >"$TEST_TMP/wrap.out" 2>"$TEST_TMP/wrap.err"
  wrap_status=$?
  [ "$node_status" -eq "$wrap_status" ] &&
    cmp -s "$TEST_TMP/node.out" "$TEST_TMP/wrap.out" &&
    cmp -s "$TEST_TMP/node.err" "$TEST_TMP/wrap.err"
}

check_parity() {
  local label=$1 payload=$2
  if parity "$WRAP" "$payload"; then ok "$label parity"; else no "$label parity"; fi
  if [ "$payload" = "$block" ]; then
    if [ "$node_status" -eq 2 ] && [ -s "$TEST_TMP/node.err" ]; then
      ok "$label direct block exits 2 with stderr"
    else
      no "$label direct block exits 2 with stderr"
    fi
  fi
}

export FLEET_HOOK_BIN="$TEST_TMP/no-such-bin"
check_parity "missing binary allow" "$allow"
check_parity "missing binary block" "$block"

cat >"$TEST_TMP/fake-bin" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" >"$TEST_TMP/fake.args"
cat >"$TEST_TMP/fake.stdin"
printf 'from-fake\n'
exit 7
EOF
chmod +x "$TEST_TMP/fake-bin"
export TEST_TMP
export FLEET_HOOK_OFF=1 FLEET_HOOK_BIN="$TEST_TMP/fake-bin"
rm -f "$TEST_TMP/fake.args"
check_parity "disabled allow" "$allow"
check_parity "disabled block" "$block"
if [ ! -e "$TEST_TMP/fake.args" ]; then ok "disabled binary was not called"; else no "disabled binary was not called"; fi

unset FLEET_HOOK_OFF FLEET_HOOK_BIN
check_parity "default missing allow" "$allow"
check_parity "default missing block" "$block"

mkdir -p "$TEST_TMP/plugin/hooks"
cat >"$TEST_TMP/plugin/hooks/echoargs.js" <<'EOF'
process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\n');
process.stdin.pipe(process.stdout);
EOF
printf 'input preserved\n' >"$TEST_TMP/args.stdin"
printf '["a","b c"]\ninput preserved\n' >"$TEST_TMP/args.expected"
CLAUDE_PLUGIN_ROOT="$TEST_TMP/plugin" "$WRAP" echoargs a "b c" \
  <"$TEST_TMP/args.stdin" >"$TEST_TMP/args.out" 2>"$TEST_TMP/args.err"
status=$?
if [ "$status" -eq 0 ] && cmp -s "$TEST_TMP/args.expected" "$TEST_TMP/args.out" && [ ! -s "$TEST_TMP/args.err" ]; then
  ok "arguments and stdin pass through"
else
  no "arguments and stdin pass through"
fi

printf 'binary input\n' >"$TEST_TMP/fake.expected.stdin"
printf 'run\nbash-test-timeout-guard\nextra\n' >"$TEST_TMP/fake.expected.args"
printf 'from-fake\n' >"$TEST_TMP/fake.expected.out"
export FLEET_HOOK_BIN="$TEST_TMP/fake-bin"
"$WRAP" "$name" extra <"$TEST_TMP/fake.expected.stdin" >"$TEST_TMP/fake.out"
status=$?
if [ "$status" -eq 7 ] && cmp -s "$TEST_TMP/fake.expected.args" "$TEST_TMP/fake.args" &&
   cmp -s "$TEST_TMP/fake.expected.stdin" "$TEST_TMP/fake.stdin" &&
   cmp -s "$TEST_TMP/fake.expected.out" "$TEST_TMP/fake.out"; then
  ok "configured binary receives arguments and stdin"
else
  no "configured binary receives arguments and stdin"
fi

default_bin="$HOME/.local/share/fleet/current/bin/fleet-hook"
mkdir -p "$(dirname "$default_bin")"
cp "$TEST_TMP/fake-bin" "$default_bin"
chmod +x "$default_bin"
unset FLEET_HOOK_BIN
rm -f "$TEST_TMP/fake.args"
"$WRAP" "$name" extra <"$TEST_TMP/fake.expected.stdin" >"$TEST_TMP/fake.out"
status=$?
if [ "$status" -eq 7 ] && cmp -s "$TEST_TMP/fake.expected.args" "$TEST_TMP/fake.args" &&
   cmp -s "$TEST_TMP/fake.expected.stdin" "$TEST_TMP/fake.stdin" &&
   cmp -s "$TEST_TMP/fake.expected.out" "$TEST_TMP/fake.out"; then
  ok "default binary is used"
else
  no "default binary is used"
fi
rm -f "$default_bin"

: >"$TEST_TMP/not-executable"
chmod 644 "$TEST_TMP/not-executable"
export FLEET_HOOK_BIN="$TEST_TMP/not-executable"
check_parity "non-executable binary block" "$block"

for hook in bash-test-timeout-guard waiting-typed-guard fleet-quota-wait-guard promise-needs-id-guard; do
  if grep -qF "\"command\": \"\${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh $hook\"" "$REPO_ROOT/hooks/hooks.json" &&
     [ -f "$REPO_ROOT/hooks/$hook.js" ]; then
    ok "$hook registration and script"
  else
    no "$hook registration and script"
  fi
done

printf '%s' "$block" | sh -c '${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh bash-test-timeout-guard' \
  >"$TEST_TMP/shell.out" 2>"$TEST_TMP/shell.err"
status=$?
if [ "$status" -eq 2 ]; then ok "hooks.json shell command blocks"; else no "hooks.json shell command blocks"; fi

sed 's|^exec node "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"$|node "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"; exit 0|' \
  "$WRAP" >"$TEST_TMP/mutant"
chmod +x "$TEST_TMP/mutant"
if ! cmp -s "$WRAP" "$TEST_TMP/mutant"; then ok "mutant differs"; else no "mutant differs"; fi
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
for (const name of [
  'bash-test-timeout-guard',
  'waiting-typed-guard',
  'fleet-quota-wait-guard',
  'promise-needs-id-guard',
]) {
  const command = '${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh ' + name;
  assert.ok(commands.includes(command), `missing ${name}`);
  assert.equal(unwrapHookCommand(command), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/' + name + '.js');
}
EOF
then
  ok "inventory unwraps all four commands"
else
  no "inventory unwraps all four commands"
fi

exit "$fail"
