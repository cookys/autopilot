#!/usr/bin/env bash
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d "${TMPDIR:?}/pm-seat.XXXXXX")
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/plugin/hooks/_shared"
cp "$ROOT/hooks/fleet-hook-run.sh" "$T/plugin/hooks/"
cp "$ROOT/hooks/pm-intake-a.sh" "$T/plugin/hooks/"
[ ! -f "$ROOT/hooks/_shared/pm-seat.sh" ] || cp "$ROOT/hooks/_shared/pm-seat.sh" "$T/plugin/hooks/_shared/"
cat >"$T/bin/node" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >>"$CALLS"
cat >"$INPUT"
printf 'node-out\n'
exit 2
STUB
chmod +x "$T/bin/node"
export PATH="$T/bin:$PATH" CALLS="$T/calls" INPUT="$T/input" CLAUDE_PLUGIN_ROOT="$T/plugin" FLEET_HOOK_OFF=1 AUTOPILOT_HOOKQ=0 AUTOPILOT_SH_EARLY_EXIT=0 AUTOPILOT_GATE_EVENTS=off
printf 'payload\n\n' >"$T/payload"
chain() { : >"$CALLS"; sh "$T/plugin/hooks/fleet-hook-run.sh" post-tool-chain --pre first pm-intake-c middle pm-terminal-call-guard last <"$T/payload" >"$T/out" || [ "$?" = 2 ]; }
export FLEET_ADDRESS=org/worker--claude
chain
[ "$(cat "$CALLS")" = "$T/plugin/hooks/post-tool-chain.js --pre first middle last" ] || { echo 'non-PM chain not filtered' >&2; exit 1; }
cmp "$T/payload" "$INPUT"
# Script-relative root works without the environment variable for both wrappers.
export FLEET_ADDRESS=org/worker--claude
: >"$CALLS"
env -u CLAUDE_PLUGIN_ROOT sh "$T/plugin/hooks/fleet-hook-run.sh" post-tool-chain --pre first pm-intake-c last <"$T/payload" >"$T/out" || [ "$?" = 2 ]
[ "$(cat "$CALLS")" = "$T/plugin/hooks/post-tool-chain.js --pre first last" ]
: >"$CALLS"
env -u CLAUDE_PLUGIN_ROOT sh "$T/plugin/hooks/pm-intake-a.sh" <"$T/payload"
[ ! -s "$CALLS" ]
# A missing helper must keep the original Node calls and arguments.
rm "$T/plugin/hooks/_shared/pm-seat.sh"
: >"$CALLS"
env -u CLAUDE_PLUGIN_ROOT sh "$T/plugin/hooks/fleet-hook-run.sh" post-tool-chain --pre first pm-intake-c last <"$T/payload" >"$T/out" || [ "$?" = 2 ]
[ "$(cat "$CALLS")" = "$T/plugin/hooks/post-tool-chain.js --pre first pm-intake-c last" ]
: >"$CALLS"
env -u CLAUDE_PLUGIN_ROOT sh "$T/plugin/hooks/pm-intake-a.sh" <"$T/payload" >"$T/out" || [ "$?" = 2 ]
[ "$(cat "$CALLS")" = "$T/plugin/hooks/pm-intake-a.js" ]
cmp "$T/payload" "$INPUT"
cp "$ROOT/hooks/_shared/pm-seat.sh" "$T/plugin/hooks/_shared/"
export FLEET_ADDRESS=org/pm--claude
chain
[ "$(cat "$CALLS")" = "$T/plugin/hooks/post-tool-chain.js --pre first pm-intake-c middle pm-terminal-call-guard last" ]
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
chain
[ "$(cat "$CALLS")" = "$T/plugin/hooks/post-tool-chain.js --pre first pm-intake-c middle pm-terminal-call-guard last" ]
export FLEET_ADDRESS=org/worker--claude
: >"$CALLS"
CLAUDE_PLUGIN_ROOT="$ROOT" sh "$ROOT/hooks/pm-intake-a.sh" <"$T/payload"
[ ! -s "$CALLS" ]
export FLEET_ADDRESS=org/pm--claude
CLAUDE_PLUGIN_ROOT="$ROOT" sh "$ROOT/hooks/pm-intake-a.sh" <"$T/payload" >"$T/out" || [ "$?" = 2 ]
[ "$(cat "$CALLS")" = "$ROOT/hooks/pm-intake-a.js" ]
cmp "$T/payload" "$INPUT"
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
: >"$CALLS"
CLAUDE_PLUGIN_ROOT="$ROOT" sh "$ROOT/hooks/pm-intake-a.sh" <"$T/payload" >"$T/out" || [ "$?" = 2 ]
[ "$(cat "$CALLS")" = "$ROOT/hooks/pm-intake-a.js" ]
cmp "$T/payload" "$INPUT"
# Empty, malformed and fallback addresses must retain the hooks.
for seat in '' 'org/' '@host'; do
  export FLEET_ADDRESS="$seat"
  chain
  [ "$(cat "$CALLS")" = "$T/plugin/hooks/post-tool-chain.js --pre first pm-intake-c middle pm-terminal-call-guard last" ]
done
unset FLEET_ADDRESS
export AUTOPILOT_FLEET_ADDRESS=org/worker--claude
chain
[ "$(cat "$CALLS")" = "$T/plugin/hooks/post-tool-chain.js --pre first middle last" ]
# The native path receives the unchanged pin, despite the absent chain member.
cat >"$T/hookq" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >"$CALLS"
printf '%s\n' "$FLEET_HOOK_NODE" >"$INPUT"
printf 'fleet-hook-ok v1 post-tool-chain allow\n' >&2
STUB
chmod +x "$T/hookq"
export FLEET_HOOK_OFF=0 AUTOPILOT_HOOKQ=1 FLEET_HOOKQ_BIN="$T/hookq"
sh "$T/plugin/hooks/fleet-hook-run.sh" post-tool-chain --pre first pm-intake-c middle pm-terminal-call-guard last <"$T/payload" >"$T/out"
[ "$(cat "$CALLS")" = 'post-tool-chain --pre first middle last' ]
[ "$(cat "$INPUT")" = 'decision-recall-guard,depth0-delegate-gate,pm-terminal-call-guard' ]
echo 'PM seat routing passed'
