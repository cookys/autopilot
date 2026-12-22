#!/bin/sh
# scripts/hook-native-status.sh — read-only: how the native (Rust) hook path is configured on this host.
# Prints key=value lines: FLEET_HOOK_OFF, FLEET_HOOK_NODE, AUTOPILOT_NATIVE_ENFORCE, fleet-hook binary presence,
# and the effective mode of decision-gate-guard / class-close-guard as fleet-hook-run.sh would hand the binary.
# Also prints hook_direct_registration=<hook>=<events> for hooks registered to run fleet-hookq directly (with
# the wrapper kept as fallback); reads hooks/hooks.json for that only.
# Reads only env vars, the binary's file mode and hooks/hooks.json; never reads ~/.claude, config files or credentials.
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

repo=$(cd "$(dirname "$0")/.." && pwd)
manifest="$repo/hooks/hooks.json"
if [ ! -f "$manifest" ]; then
  printf 'hook_direct_registration=unavailable\n'
  exit 0
fi
node_bin=${FLEET_HOOK_NODE_BIN:-node}
"$node_bin" -e '
const fs = require("fs");
const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const DIRECT = /^q="\$\{FLEET_HOOKQ_BIN:-[^"]*\/fleet-hookq\}";[\s\S]*p=\$\(timeout -k 0\.2 0\.5 "\$q" --capabilities <\/dev\/null 2>\/dev\/null\);\s*s=\$\?;\s*if \[\s*"\$s" -ne 0\s*\];\s*then export AUTOPILOT_HOOKQ=0;\s*export FLEET_HOOK_RUN_BUDGET_MS=1900;\s*exec sh \$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/fleet-hook-run\.sh [A-Za-z0-9_-]+;\s*fi;\s*\[\s*"\$p"\s*=\s*wrapper-duties\/1\s*\]\s*\|\|\s*\{\s*export AUTOPILOT_HOOKQ=0;\s*(?:^|[\s;&|(){}])exec sh \$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/fleet-hook-run\.sh [A-Za-z0-9_-]+;\s*\};\s*i=\$\(cat; printf \.\);\s*i=\$\{i%\.\};\s*printf %s "\$i"\s*\|\s*timeout -k 0\.2 1\.8 "\$q"\s+([A-Za-z0-9_-]+)(?=[\s;])/;
const seen = new Map();
for (const [event, groups] of Object.entries(manifest.hooks || {})) {
  for (const g of groups || []) for (const h of g.hooks || []) {
    const m = DIRECT.exec(h.command || "");
    if (!m) continue;
    if (!seen.has(m[1])) seen.set(m[1], new Set());
    seen.get(m[1]).add(event);
  }
}
if (seen.size === 0) { console.log("hook_direct_registration=none"); process.exit(0); }
for (const [stem, events] of [...seen].sort()) {
  console.log(`hook_direct_registration=${stem}=${[...events].sort().join(",")}`);
}
' "$manifest"
