#!/usr/bin/env bash
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
command=$(/usr/bin/env node -e 'const h=require(process.argv[1]); console.log(h.hooks.PreToolUse.find(x=>x.matcher===".*").hooks[0].command)' "$root/hooks/hooks.json")
mkdir -p "$tmp/bin"
cat > "$tmp/bin/node" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$TEST_TMP/node.calls"
cat > "$TEST_TMP/node.input"
STUB
cat > "$tmp/bin/fleet-hook" <<'STUB'
#!/bin/sh
exit 1
STUB
cat > "$tmp/bin/fleet-hookq" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" > "$TEST_TMP/q.args"
case "$ANSWER" in
  inapplicable) exit 0 ;;
  decision) printf 'denied\n'; exit 2 ;;
  unsupported) exec node "$CLAUDE_PLUGIN_ROOT/hooks/$1.js" "${@:2}" ;;
  failure) exit 1 ;;
esac
STUB
# hookq's unsupported path owns Node fallback; use bash for the fake's argument slicing.
sed -i '1c#!/usr/bin/env bash' "$tmp/bin/fleet-hookq"
chmod +x "$tmp/bin/"*
export TEST_TMP="$tmp" CLAUDE_PLUGIN_ROOT="$root" FLEET_HOOK_BIN="$tmp/bin/fleet-hook" FLEET_HOOKQ_BIN="$tmp/bin/fleet-hookq" PATH="$tmp/bin:$PATH" FLEET_HOOK_RUN_SWEEP=1
unset FLEET_HOOK_OFF AUTOPILOT_HOOKQ
for answer in inapplicable decision unsupported failure; do
  rm -f "$tmp/node.calls" "$tmp/q.args"
  rc=0
  printf 'payload\n' | ANSWER="$answer" sh -c "$command" > "$tmp/out" 2> "$tmp/err" || rc=$?
  [ -f "$tmp/q.args" ] || { echo "$answer: hookq not called" >&2; exit 1; }
  case "$answer" in
    inapplicable) [ "$rc" -eq 0 ] && [ ! -e "$tmp/node.calls" ] ;;
    decision) [ "$rc" -eq 2 ] && [ ! -e "$tmp/node.calls" ] && [ "$(cat "$tmp/out")" = denied ] ;;
    unsupported|failure) [ "$rc" -eq 0 ] && [ -f "$tmp/node.calls" ] && [ "$(cat "$tmp/node.input")" = payload ] ;;
  esac || { echo "$answer: unexpected result" >&2; exit 1; }
  grep -q '^post-tool-chain --pre .*lease-progress-emit .*lease-reclaim-guard$' "$tmp/q.args"
done
printf 'pre-chain hookq routing: ok\n'
