#!/usr/bin/env bash
# isolated-run.sh — run a command inside a private bubblewrap namespace.
#
# Usage: scripts/isolated-run.sh [--] <command...>
#
# Why: on 2026-12-23 a test's stop helper signalled PID 1 as a process group
# and killed every process of the account. Tests and dispatch children that
# may signal PIDs must run here instead: the command gets its own user, PID
# and IPC namespaces, so a signal to any PID number inside can never reach
# the host. This is an execution environment, not a gate — the filesystem
# (read/write) and the network are passed through unchanged.
#
# Contract:
#   - exit code is the command's; a command killed by a signal reports
#     128 + signal number (bash convention). stdin/stdout/stderr pass through.
#   - /tmp is private: a fresh directory is allocated under
#     $AUTOPILOT_ISO_TMP_PARENT, else $TMPDIR, else the system temp dir, and
#     bound over /tmp. It is removed on exit, and only that exact path.
#     If $TMPDIR points under /tmp, the same path is created inside the
#     private /tmp so it exists; $TMPDIR itself is never changed.
#   - /run/user is an empty tmpfs; DBUS_SESSION_BUS_ADDRESS, TMUX and
#     TMUX_PANE are unset. Every other environment variable passes through.
#   - AUTOPILOT_ISOLATED=1 is set inside.
#   - Nested calls: when already inside, the command runs directly, without
#     a second wrap. The check is not env-only: the outer run drops a unique
#     marker file in the private /tmp and records the host PID namespace;
#     a nested call proceeds only when the marker file is present with the
#     matching token AND the current PID namespace differs from the recorded
#     one. Setting AUTOPILOT_ISOLATED=1 by hand outside therefore still wraps.
#   - No bwrap on PATH, or bwrap cannot start a namespace: one stderr line
#     and exit 97. Never falls back to running the command directly.
#   - No command: usage on stderr, exit 2.
#
# Fleet-Task: 01MAFSGAJCGYME0Y7DQTEMEW3T

set -uo pipefail

_iso_prog="${0##*/}"
_iso_usage() { printf 'Usage: %s [--] <command...>\n' "$_iso_prog" >&2; }

if [ "${1:-}" = "--" ]; then shift; fi
if [ "$#" -eq 0 ]; then
  _iso_usage
  exit 2
fi

# Already isolated? Verify the outer marker file (in the private /tmp) and
# that we are in a different PID namespace from the one recorded at outer
# start. A hand-set AUTOPILOT_ISOLATED=1 alone does not satisfy either check.
if [ "${AUTOPILOT_ISOLATED:-}" = "1" ] \
  && [ -n "${AUTOPILOT_ISO_MARKER:-}" ] \
  && [ -n "${AUTOPILOT_ISO_TOKEN:-}" ] \
  && [ -n "${AUTOPILOT_ISO_OUTER_PIDNS:-}" ] \
  && [ -f "$AUTOPILOT_ISO_MARKER" ] \
  && [ "$(cat "$AUTOPILOT_ISO_MARKER" 2>/dev/null || true)" = "$AUTOPILOT_ISO_TOKEN" ]; then
  _iso_cur_pidns="$(readlink /proc/self/ns/pid 2>/dev/null || true)"
  if [ -n "$_iso_cur_pidns" ] && [ "$_iso_cur_pidns" != "$AUTOPILOT_ISO_OUTER_PIDNS" ]; then
    exec "$@"
  fi
fi

_bwrap="$(command -v bwrap 2>/dev/null || true)"
if [ -z "$_bwrap" ]; then
  printf '%s: bwrap not found on PATH; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
fi

# Private /tmp parent: AUTOPILOT_ISO_TMP_PARENT, else TMPDIR, else /tmp.
if [ -n "${AUTOPILOT_ISO_TMP_PARENT:-}" ]; then
  _iso_parent="$AUTOPILOT_ISO_TMP_PARENT"
elif [ -n "${TMPDIR:-}" ]; then
  _iso_parent="$TMPDIR"
else
  _iso_parent="/tmp"
fi
_iso_tmp="$(mktemp -d "$_iso_parent/autopilot-iso-tmp-XXXXXX" 2>/dev/null || true)"
if [ -z "$_iso_tmp" ] || [ ! -d "$_iso_tmp" ]; then
  printf '%s: cannot allocate a private /tmp under %s; refusing to run without isolation\n' "$_iso_prog" "$_iso_parent" >&2
  exit 97
fi
# Cleanup removes ONLY the exact directory this run created, never a sibling.
_iso_cleanup() {
  if [ -n "${_iso_tmp:-}" ] && [ -d "$_iso_tmp" ]; then
    case "$_iso_tmp" in
      */autopilot-iso-tmp-*) rm -rf -- "$_iso_tmp" 2>/dev/null || true ;;
    esac
  fi
}
trap _iso_cleanup EXIT

_iso_outer_pidns="$(readlink /proc/self/ns/pid 2>/dev/null || true)"
if [ -z "$_iso_outer_pidns" ]; then
  printf '%s: cannot read the current PID namespace; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
fi

# Marker file inside the private /tmp: unique per run, content is the token
# the inner environment must present back. Lives at /tmp/<name> once bound.
_iso_marker_file="$(mktemp "$_iso_tmp/.autopilot-iso-marker-XXXXXX" 2>/dev/null || true)"
if [ -z "$_iso_marker_file" ] || [ ! -f "$_iso_marker_file" ]; then
  printf '%s: cannot allocate the isolation marker; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
fi
_iso_token="${_iso_marker_file##*-}"
printf '%s\n' "$_iso_token" > "$_iso_marker_file" || {
  printf '%s: cannot write the isolation marker; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
}

# If TMPDIR points under /tmp, recreate the same path inside the private
# /tmp so the bound /tmp still contains it. TMPDIR itself is left unchanged.
if [ -n "${TMPDIR:-}" ]; then
  case "$TMPDIR" in
    /tmp|/tmp/*)
      if [ "$TMPDIR" != "/tmp" ]; then
        mkdir -p "$_iso_tmp$TMPDIR" 2>/dev/null || {
          printf '%s: cannot recreate TMPDIR %s inside the private /tmp; refusing to run without isolation\n' "$_iso_prog" "$TMPDIR" >&2
          exit 97
        }
      fi
      ;;
  esac
fi

# Probe: if bwrap cannot start a namespace at all (kernel/AppArmor policy),
# fail closed with 97 instead of running unwrapped or surfacing a raw error.
if ! "$_bwrap" --unshare-user --unshare-pid --unshare-ipc --share-net \
    --die-with-parent --bind / / --dev-bind /dev /dev --proc /proc -- true >/dev/null 2>&1; then
  printf '%s: bwrap cannot create a namespace on this host; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
fi

_iso_args=(
  "$_bwrap"
  --unshare-user
  --unshare-pid
  --unshare-ipc
  --share-net
  --die-with-parent
  --bind / /
  --dev-bind /dev /dev
  --proc /proc
  --bind "$_iso_tmp" /tmp
)
if [ -d /run/user ]; then
  _iso_args+=(--tmpfs /run/user)
fi
_iso_args+=(
  --unsetenv DBUS_SESSION_BUS_ADDRESS
  --unsetenv TMUX
  --unsetenv TMUX_PANE
  --setenv AUTOPILOT_ISOLATED 1
  --setenv AUTOPILOT_ISO_MARKER "/tmp/${_iso_marker_file##*/}"
  --setenv AUTOPILOT_ISO_TOKEN "$_iso_token"
  --setenv AUTOPILOT_ISO_OUTER_PIDNS "$_iso_outer_pidns"
)
if [ -n "${TMPDIR:-}" ]; then
  _iso_args+=(--setenv TMPDIR "$TMPDIR")
fi
_iso_args+=(--)

# --die-with-parent makes bwrap kill the command when this script dies, so
# children started inside do not outlive the outer run.
"${_iso_args[@]}" "$@"
_iso_rc=$?
# bwrap already reports a signal-killed child as 128 + signal number; pass
# every code through unchanged.
if [ "$_iso_rc" -gt 128 ] && [ "$_iso_rc" -le 192 ]; then
  exit "$_iso_rc"
fi
exit "$_iso_rc"
