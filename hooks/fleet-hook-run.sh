#!/bin/sh
# hooks/fleet-hook-run.sh <hook-name> [args...]  (proposed autopilot file; stdin = the hook's stdin)
# Runs the hook through `fleet-hook run` (Rust port, node only as the fallback inside it); with no fleet-hook binary on the
# host, or FLEET_HOOK_OFF=1, it is exactly the old `node hooks/<name>.js <args>`.
# Per-hook rollback: FLEET_HOOK_NODE=<name>[,<name>...] (or all) forces the node script inside fleet-hook.
name=$1
bin=${FLEET_HOOK_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hook}
if [ -z "$FLEET_HOOK_OFF" ] && [ -x "$bin" ]; then
  exec "$bin" run "$@"
fi
shift
exec node "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"
