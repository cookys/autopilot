# shellcheck shell=bash
# autopilot_fast_tmp_default: when TMPDIR is unset (or plain /tmp), point it at the host's fast data disk so dispatch
# run dirs, sandboxes and build scratch never land on a small root filesystem (2026-12-10: the root fs reached 97%
# with ~6G of dispatch sandboxes per run; hangar 01M97NTZ8X / PM 01M9APHT2G).
# Root of the fast disk, first hit wins:
#   1. AUTOPILOT_FAST_ROOT (env; "off" disables the default);
#   2. the first line of ~/.config/autopilot/fast-root (host config);
#   3. /fast/<user> when it is a writable directory.
# An explicit TMPDIR other than /tmp is never touched — EXCEPT one under /run/user. The dispatch
# sandbox masks /run/user (bwrap --tmpfs /run/user in dispatch-hetero.sh's SANDBOX_ARGV), so a
# prompt/scratch file a caller placed there is invisible inside the sandbox and the dispatch dies
# with a missing file (Fleet-Task 01M9TH43500T3NVNW7517GKB3V gap 3, amended on the ticket
# 2026-12-14: TMPDIR 不得在 /run/user 下，改由 disk-guard 給替代路徑). Such a TMPDIR is therefore
# REPLACED by the fast-root alternate <root>/tmp (the same target the unset case picks).
# AUTOPILOT_FAST_ROOT=off is an operator shutdown of the fast-root candidate: the masked value is
# then kept but the replacement is announced on stderr — a loud line, never a silent masked run.
# No fast root => unchanged (degrade, never block a dispatch).
# Every assignment exports AUTOPILOT_FAST_TMPDIR=<assigned value> alongside TMPDIR:
# the origin marker runtime-paths.js's ensureRail* require before they may fall back
# from a TMPDIR equal to <root>/tmp. A user who sets that path by hand never gets the
# marker, so the equality is never mistaken for a rail assignment. The explicit
# (* ) branch clears a stale marker from an inherited environment.
autopilot_fast_root() {
  local r="${AUTOPILOT_FAST_ROOT:-}" cfg="${HOME:-}/.config/autopilot/fast-root"
  if [ -z "$r" ] && [ -r "$cfg" ]; then IFS= read -r r <"$cfg" || true; fi
  [ "$r" = off ] && return 1
  [ -n "$r" ] || r="/fast/$(id -un 2>/dev/null)"
  [ -d "$r" ] && [ -w "$r" ] || return 1
  printf '%s\n' "${r%/}"
}
autopilot_fast_tmp_default() {
  case "${TMPDIR:-}" in ""|/tmp|/tmp/) ;;
    # Gap 3 (amended): a TMPDIR under /run/user is masked by the dispatch sandbox — relocate it
    # to the fast-root alternate instead of handing the sandbox a path it cannot see.
    /run/user|/run/user/*)
      local r
      if r="$(autopilot_fast_root)"; then
        mkdir -p -- "$r/tmp" 2>/dev/null && [ -w "$r/tmp" ] && export TMPDIR="$r/tmp" AUTOPILOT_FAST_TMPDIR="$r/tmp" && return 0
      fi
      # No usable fast-root alternate: keep the (masked) value but say so — degrade, never block.
      echo "dispatch: TMPDIR=${TMPDIR:-} is under /run/user (masked by the dispatch sandbox); no fast-root alternate available, keeping it — files written there may be invisible to the sandbox" >&2
      return 0 ;;
    *) unset AUTOPILOT_FAST_TMPDIR; return 0 ;; # explicit TMPDIR: not rail-assigned
  esac
  local r; r="$(autopilot_fast_root)" || return 0
  mkdir -p -- "$r/tmp" 2>/dev/null && [ -w "$r/tmp" ] && export TMPDIR="$r/tmp" AUTOPILOT_FAST_TMPDIR="$r/tmp"
  return 0
}
