#!/usr/bin/env bash
# accept-dev-channel-prompt.sh --seat <ns/courier/member> --pane <%ID|tmux target> [--timeout <s>] [--interval <s>]
#
# Accepts Claude Code's startup dialog "WARNING: Loading development channels" for an
# unattended lane (claude started with --dangerously-load-development-channels).
#
# Key-press safety boundary: this script NEVER injects keys itself (no tmux send-keys, no
# shell fallback). The only press is the courier allowlisted action `devchannels.confirm`,
# and only after the screen fingerprint matches the dev-channel prompt:
#   1. courier_action capture  -> "fingerprint=<16 hex> ... type=<screen type>"
#   2. type must be exactly dev-channels, else NO press (poll again until --timeout)
#   3. courier_action devchannels.confirm --expect-fp <fp>  (at most one press per run)
# The courier re-checks the fingerprint at press time; a refusal is a failure, not retried.
#
# COURIER VERB (stub): the fleet lane has not shipped the verb yet. All courier calls go through
# the single function courier_action() below, currently
#   $FLEET_BIN seat action <seat> <action> --pane <pane> [--expect-fp <fp>]
# Change only that function when fleet publishes the real verb. FLEET_BIN defaults to `fleet`.
#
# Exit codes: 0 accepted; 1 not_seen (never matched within --timeout) or confirm_failed
# (courier refused or failed the press; not retried); 2 usage; 4 action_unavailable (fleet
# missing, or the courier lacks/does not allow the action; clear error, never a fallback).
# --timeout (default 90) and --interval (default 2) are positive integers; each sleep is capped
# at the time left.
#
# Output per run: one human line on stderr and one machine-readable line on stdout,
#   result=<outcome> seat=<seat> pane=<pane> waited=<n>s [reason=<token>]
# (also to the journal with tag accept-dev-channel-prompt when `logger` exists). The screen
# text is never logged.
#
# Example unit line (seat and pane must be fixed):
#   ExecStartPost=/path/to/autopilot/scripts/accept-dev-channel-prompt.sh --seat ns/courier/lane--claude --pane %5 --timeout 90
set -u

seat=""; pane=""; timeout=90; interval=2
FLEET_BIN=${FLEET_BIN:-fleet}
usage() { echo "usage: accept-dev-channel-prompt.sh --seat <ns/courier/member> --pane <pane> [--timeout <s>] [--interval <s>]" >&2; }
log_line() {
  local line="result=$1 seat=$seat pane=$pane waited=${2}s${3:+ reason=$3}"
  command -v logger >/dev/null 2>&1 && logger -t accept-dev-channel-prompt -- "$line" || true
  echo "accept-dev-channel-prompt: $1${3:+ ($3)} seat=$seat pane=$pane" >&2
  echo "$line"
}

# The single seam to the courier (stub verb, see header). stdout+stderr of the action; rc = its rc.
courier_action() { # <action> [extra args...]
  local action=$1; shift
  "$FLEET_BIN" seat action "$seat" "$action" --pane "$pane" "$@" 2>&1
}
unavailable() { # <rc> <out>: the verb/action does not exist or is not allowlisted
  [ "$1" -eq 127 ] || printf '%s' "$2" | grep -qiE 'unknown (sub)?command|usage: fleet|not allowlisted|not allowed|unavailable|no such action'
}

pos_int() { case "$1" in ""|0*|*[!0-9]*) return 1 ;; esac; }
while [ $# -gt 0 ]; do
  case "$1" in
    --seat|--pane|--timeout|--interval)
      [ $# -ge 2 ] || { usage; log_line usage 0 missing_value >/dev/null; exit 2; }
      case "$1" in --seat) seat="$2" ;; --pane) pane="$2" ;; --timeout) timeout="$2" ;; --interval) interval="$2" ;; esac
      shift 2 ;;
    *) usage; log_line usage 0 >/dev/null; exit 2 ;;
  esac
done
if [ -z "$pane" ]; then usage; log_line usage 0 missing_pane >/dev/null; exit 2; fi
if [ -z "$seat" ]; then usage; log_line usage 0 missing_seat >/dev/null; exit 2; fi
pos_int "$timeout" || { usage; log_line usage 0 bad_timeout >/dev/null; exit 2; }
pos_int "$interval" || { usage; log_line usage 0 bad_interval >/dev/null; exit 2; }

start=$SECONDS
last=text_absent
while :; do
  out=$(courier_action capture); rc=$?
  if unavailable "$rc" "$out"; then log_line action_unavailable $((SECONDS - start)) capture; exit 4; fi
  if [ "$rc" -eq 0 ]; then
    fp=$(printf '%s\n' "$out" | sed -nE 's/^fingerprint=([0-9a-f]{16}) .*type=dev-channels$/\1/p' | head -1)
    if [ -n "$fp" ]; then
      out=$(courier_action devchannels.confirm --expect-fp "$fp"); rc=$?
      if unavailable "$rc" "$out"; then log_line action_unavailable $((SECONDS - start)) devchannels.confirm; exit 4; fi
      if [ "$rc" -eq 0 ]; then log_line accepted $((SECONDS - start)); exit 0; fi
      log_line confirm_failed $((SECONDS - start)) "rc$rc"; exit 1
    fi
    last=fingerprint_mismatch
  else
    last=capture_failed
  fi
  left=$((timeout - (SECONDS - start)))
  [ "$left" -le 0 ] && break
  [ "$interval" -lt "$left" ] && sleep "$interval" || sleep "$left"
done
log_line not_seen $((SECONDS - start)) "$last"
exit 1
