#!/bin/sh
# scripts/hook-native-status.sh — read-only: how the native (Rust) hook path is configured on this host.
# Prints key=value lines: FLEET_HOOK_OFF, FLEET_HOOK_NODE, AUTOPILOT_NATIVE_ENFORCE, fleet-hook binary presence,
# and the effective mode of decision-gate-guard / class-close-guard as fleet-hook-run.sh would hand the binary.
# Reads only env vars and the binary's file mode; never reads ~/.claude, config files or credentials.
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
