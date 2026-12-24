#!/usr/bin/env bash
# iso-verified.sh — single source of truth for "am I really inside an
# isolated-run.sh namespace?" (hooks/tests/lib.sh and
# hooks/tests/isolate-self.js both defer to this; do not re-implement the
# check in callers). Prints 1 and exits 0 only when ALL hold, mirroring the
# nested-call check in scripts/isolated-run.sh:
#   AUTOPILOT_ISOLATED=1, AUTOPILOT_ISO_MARKER / AUTOPILOT_ISO_TOKEN /
#   AUTOPILOT_ISO_OUTER_PIDNS all non-empty, the marker file exists and its
#   contents equal the token, and readlink /proc/self/ns/pid differs from
#   the recorded outer PID namespace. A bare AUTOPILOT_ISOLATED=1 (e.g. left
#   over in the host environment) never suffices. Prints 0, exits 1 otherwise.
[ "${AUTOPILOT_ISOLATED:-}" = "1" ] || { printf '0\n'; exit 1; }
[ -n "${AUTOPILOT_ISO_MARKER:-}" ] || { printf '0\n'; exit 1; }
[ -n "${AUTOPILOT_ISO_TOKEN:-}" ] || { printf '0\n'; exit 1; }
[ -n "${AUTOPILOT_ISO_OUTER_PIDNS:-}" ] || { printf '0\n'; exit 1; }
[ -f "$AUTOPILOT_ISO_MARKER" ] || { printf '0\n'; exit 1; }
_iso_v_marker="$(cat "$AUTOPILOT_ISO_MARKER" 2>/dev/null || true)"
[ "$_iso_v_marker" = "$AUTOPILOT_ISO_TOKEN" ] || { printf '0\n'; exit 1; }
_iso_v_cur="$(readlink /proc/self/ns/pid 2>/dev/null || true)"
[ -n "$_iso_v_cur" ] && [ "$_iso_v_cur" != "$AUTOPILOT_ISO_OUTER_PIDNS" ] || { printf '0\n'; exit 1; }
printf '1\n'
exit 0
