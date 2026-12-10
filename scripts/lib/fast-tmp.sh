# shellcheck shell=bash
# autopilot_fast_tmp_default: when TMPDIR is unset (or plain /tmp), point it at the host's fast data disk so dispatch
# run dirs, sandboxes and build scratch never land on a small root filesystem (2026-12-10: the root fs reached 97%
# with ~6G of dispatch sandboxes per run; hangar 01M97NTZ8X / PM 01M9APHT2G).
# Root of the fast disk, first hit wins:
#   1. AUTOPILOT_FAST_ROOT (env; "off" disables the default);
#   2. the first line of ~/.config/autopilot/fast-root (host config);
#   3. /fast/<user> when it is a writable directory.
# An explicit TMPDIR other than /tmp is never touched. No fast root => unchanged (degrade, never block a dispatch).
autopilot_fast_root() {
  local r="${AUTOPILOT_FAST_ROOT:-}" cfg="${HOME:-}/.config/autopilot/fast-root"
  if [ -z "$r" ] && [ -r "$cfg" ]; then IFS= read -r r <"$cfg" || true; fi
  [ "$r" = off ] && return 1
  [ -n "$r" ] || r="/fast/$(id -un 2>/dev/null)"
  [ -d "$r" ] && [ -w "$r" ] || return 1
  printf '%s\n' "${r%/}"
}
autopilot_fast_tmp_default() {
  case "${TMPDIR:-}" in ""|/tmp|/tmp/) ;; *) return 0 ;; esac
  local r; r="$(autopilot_fast_root)" || return 0
  mkdir -p -- "$r/tmp" 2>/dev/null && [ -w "$r/tmp" ] && export TMPDIR="$r/tmp"
  return 0
}
