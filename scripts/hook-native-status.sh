#!/bin/sh
# scripts/hook-native-status.sh — read-only: how the native (Rust) hook path is configured on this host.
# Prints key=value lines: FLEET_HOOK_OFF, FLEET_HOOK_NODE, AUTOPILOT_NATIVE_ENFORCE, fleet-hook binary presence,
# and the effective mode of decision-gate-guard / class-close-guard as fleet-hook-run.sh would hand the binary.
# hookcut A3: also prints, per hook registered in hooks/hooks.json, whether that hook goes through the
# daemon (registered as a direct fleet-hookq client command) or not (node / sh wrapper / other).
# Reads only env vars, file modes and hooks/hooks.json; never reads ~/.claude, config files or credentials.
bin=${FLEET_HOOK_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hook}
if [ -f "$bin" ] && [ -x "$bin" ]; then present=present; else present=absent; fi
printf 'FLEET_HOOK_OFF=%s\n' "${FLEET_HOOK_OFF:-}"
printf 'FLEET_HOOK_NODE=%s\n' "${FLEET_HOOK_NODE:-}"
printf 'AUTOPILOT_NATIVE_ENFORCE=%s\n' "${AUTOPILOT_NATIVE_ENFORCE:-}"
printf 'fleet_hook_binary=%s\n' "$present"
if [ "${FLEET_HOOK_OFF:-}" = 1 ] || [ "$present" = absent ]; then
  route=node
else
  route=binary
fi
printf 'route=%s\n' "$route"
mode() { # <env value> -> effective mode
  if [ -n "$1" ]; then printf '%s' "$1"
  elif [ "$route" = binary ] && [ "${AUTOPILOT_NATIVE_ENFORCE:-1}" != 0 ]; then printf enforce
  else printf shadow; fi
}
printf 'decision_gate_guard_mode=%s\n' "$(mode "${AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD:-}")"
printf 'class_close_guard_mode=%s\n' "$(mode "${AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD:-}")"

# hookcut A3: per-hook daemon routing read back from the real registration (hooks/hooks.json).
# A hook goes through the daemon when its registration runs the fleet client directly:
#   q="${FLEET_HOOKQ_BIN:-…/fleet-hookq}"; "$q" <name> [args]
# (the client asks fleet-guardd; daemon dead/hung falls back to fleet-hook run, then node).
# Everything else (node …, sh …/fleet-hook-run.sh …, other) does not.
repo=$(cd "$(dirname "$0")/.." && pwd)
manifest="$repo/hooks/hooks.json"
if [ ! -f "$manifest" ]; then
  printf 'hook_daemon_routing=unavailable\n'
  exit 0
fi
node_bin=${FLEET_HOOK_NODE_BIN:-node}
"$node_bin" -e '
const fs = require("fs");
const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const DIRECT = /^q="\$\{FLEET_HOOKQ_BIN:-[^"]*\/fleet-hookq\}"; "\$q" ([A-Za-z0-9_-]+)/;
const seen = new Map(); // stem -> Set(event)
for (const [event, groups] of Object.entries(manifest.hooks || {})) {
  for (const g of groups || []) for (const h of g.hooks || []) {
    const m = DIRECT.exec(h.command || "");
    if (!m) continue;
    const stem = m[1];
    if (!seen.has(stem)) seen.set(stem, new Set());
    seen.get(stem).add(event);
  }
}
if (seen.size === 0) { console.log("hook_daemon_routing=none"); process.exit(0); }
for (const [stem, events] of [...seen].sort()) {
  console.log(`hook_daemon_routing=${stem}=${[...events].sort().join(",")}`);
}
' "$manifest"
