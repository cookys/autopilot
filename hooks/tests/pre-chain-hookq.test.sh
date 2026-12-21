#!/usr/bin/env bash
# pre-chain-hookq.test.sh — the PreToolUse `.*` registration runs the fleet client directly (hookcut A3).
# Probes, through the REAL registered command string from hooks/hooks.json:
#   1. the client is called with the full chain argv (post-tool-chain --pre <13 members>);
#   2. daemon answers (inapplicable / decision) pass through with the daemon's rc;
#   3. daemon absent: the client's fleet-hook stage runs and its rc passes through (guard still blocks
#      when the deciding stage blocks);
#   4. AUTOPILOT_HOOKQ=0 (rollback switch): the client goes straight to the node script — no daemon
#      contact, no fleet-hook stage — and the node rc passes through.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
command=$(/usr/bin/env node -e 'const h=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(h.hooks.PreToolUse.find(x=>x.matcher===".*").hooks[0].command)' "$root/hooks/hooks.json")
mkdir -p "$tmp/bin" "$tmp/plug/hooks"
printf 'process.exit(0)\n' > "$tmp/plug/hooks/post-tool-chain.js"
cat > "$tmp/bin/node" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$TEST_TMP/node.calls"
cat > "$TEST_TMP/node.input"
exit "${FAKE_NODE_RC:-0}"
STUB
cat > "$tmp/bin/fleet-hook" <<'STUB'
#!/bin/sh
# Stands in for the client's fleet_hook_run stage: hookq.rs runs `fleet-hook run <name>` with the
# same stdin and passes its rc straight through. The stub records the args it was given and exits
# with FAKE_HOOK_RC (default 0 = the stage decided allow).
printf '%s\n' "$*" >> "$TEST_TMP/hook.args"
exit "${FAKE_HOOK_RC:-0}"
STUB
cat > "$tmp/bin/fleet-hookq" <<'STUB'
#!/usr/bin/env bash
# Stands in for the real client (hookq.rs): daemon answers pass through; AUTOPILOT_HOOKQ=0 skips
# the daemon AND fleet-hook and goes straight to the node script; no daemon -> fleet-hook run ->
# (binary absent) node. Each stage's rc passes through.
printf '%s\n' "$*" > "$TEST_TMP/q.args"
if [ "${AUTOPILOT_HOOKQ:-}" = 0 ]; then
  exec node "$CLAUDE_PLUGIN_ROOT/hooks/$1.js" "${@:2}"
fi
case "${DAEMON_ANSWER:-none}" in
  inapplicable) exit 0 ;;
  decision) printf 'denied\n'; exit 2 ;;
  none)
    if [ -n "${FLEET_HOOK_BIN:-}" ] && [ -x "${FLEET_HOOK_BIN}" ]; then
      exec "${FLEET_HOOK_BIN}" run "$1" "${@:2}"
    fi ;;
esac
exec node "$CLAUDE_PLUGIN_ROOT/hooks/$1.js" "${@:2}"
STUB
chmod +x "$tmp/bin/"*
export TEST_TMP="$tmp" PATH="$tmp/bin:/usr/bin:/bin" FLEET_HOOKQ_BIN="$tmp/bin/fleet-hookq" FLEET_HOOK_NODE_BIN="$tmp/bin/node"

# 1-2. daemon answers, through the real registered command.
for answer in inapplicable decision; do
  rm -f "$tmp/node.calls" "$tmp/q.args" "$tmp/hook.args" "$tmp/out" "$tmp/err"
  rc=0
  printf 'payload\n' | env CLAUDE_PLUGIN_ROOT="$tmp/plug" FLEET_HOOK_BIN="$tmp/bin/fleet-hook" DAEMON_ANSWER="$answer" \
    sh -c "$command" > "$tmp/out" 2> "$tmp/err" || rc=$?
  [ -f "$tmp/q.args" ] || { echo "$answer: client not called" >&2; exit 1; }
  grep -q '^post-tool-chain --pre .*lease-progress-emit .*lease-reclaim-guard$' "$tmp/q.args" \
    || { echo "$answer: wrong client argv: $(cat "$tmp/q.args")" >&2; exit 1; }
  [ ! -e "$tmp/hook.args" ] || { echo "$answer: fleet-hook stage ran despite a daemon answer" >&2; exit 1; }
  case "$answer" in
    inapplicable) [ "$rc" -eq 0 ] ;;
    decision) [ "$rc" -eq 2 ] && [ "$(cat "$tmp/out")" = denied ] ;;
  esac || { echo "$answer: unexpected result rc=$rc" >&2; exit 1; }
done

# 3. daemon absent: the fleet-hook stage decides and its rc passes through — a blocking decision blocks.
rm -f "$tmp/node.calls" "$tmp/q.args" "$tmp/hook.args" "$tmp/out" "$tmp/err"
rc=0
printf 'payload\n' | env CLAUDE_PLUGIN_ROOT="$tmp/plug" FLEET_HOOK_BIN="$tmp/bin/fleet-hook" FAKE_HOOK_RC=2 DAEMON_ANSWER=none \
  sh -c "$command" > "$tmp/out" 2> "$tmp/err" || rc=$?
grep -q '^run post-tool-chain' "$tmp/hook.args" || { echo "no-daemon: fleet-hook stage did not run: $(cat "$tmp/hook.args" 2>/dev/null)" >&2; exit 1; }
[ "$rc" -eq 2 ] || { echo "no-daemon: blocking rc not passed through (rc=$rc)" >&2; exit 1; }
[ ! -e "$tmp/node.calls" ] || { echo "no-daemon: node ran despite a decided fleet-hook stage" >&2; exit 1; }

# 4. rollback switch AUTOPILOT_HOOKQ=0: straight to node, no daemon, no fleet-hook stage, rc passthrough.
rm -f "$tmp/node.calls" "$tmp/q.args" "$tmp/hook.args" "$tmp/out" "$tmp/err"
rc=0
printf 'payload\n' | env CLAUDE_PLUGIN_ROOT="$tmp/plug" FLEET_HOOK_BIN="$tmp/bin/fleet-hook" FAKE_NODE_RC=2 AUTOPILOT_HOOKQ=0 DAEMON_ANSWER=decision \
  sh -c "$command" > "$tmp/out" 2> "$tmp/err" || rc=$?
[ -f "$tmp/q.args" ] || { echo "hookq0: client not called" >&2; exit 1; }
grep -q '^post-tool-chain --pre ' "$tmp/q.args" || { echo "hookq0: wrong client argv" >&2; exit 1; }
[ ! -e "$tmp/hook.args" ] || { echo "hookq0: fleet-hook stage ran despite the switch" >&2; exit 1; }
[ -f "$tmp/node.calls" ] || { echo "hookq0: node did not run" >&2; exit 1; }
[ "$(cat "$tmp/node.input")" = payload ] || { echo "hookq0: node stdin wrong" >&2; exit 1; }
[ "$rc" -eq 2 ] || { echo "hookq0: node rc not passed through (rc=$rc)" >&2; exit 1; }

printf 'pre-chain hookq routing: ok\n'