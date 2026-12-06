#!/usr/bin/env bash
# accept-dev-channel-prompt.sh --seat <ns/courier/member> --pane <%ID|tmux target> [--timeout <s>] [--interval <s>]
#
# Accepts Claude Code's startup dialog "WARNING: Loading development channels" for an
# unattended lane (claude started with --dangerously-load-development-channels).
#
# Key-press safety boundary: this script NEVER injects keys itself (no tmux send-keys, no
# shell fallback). The only press is the courier allowlisted action `devchannels.confirm`,
# and only after the screen fingerprint matches the dev-channel prompt:
#   1. fleet seat screen <seat> -n 5   -> "# <seat> class=<c> ... fp=<16 hex> ..."
#   2. class must be exactly devchannels (courierd seat_ops/action.rs), else NO press (poll again)
#   3. fleet seat action <seat> devchannels.confirm [--dry-run]   (at most one press per run)
# The courier recognises the box itself at press time and refuses forbidden options; a
# refusal is a failure, not retried. The installed CLI on this host takes the rule as a
# positional argument and has no --expect-fp yet (the courier's own box recognition is the
# press-time gate); when the CLI gains `--rule ... --expect-fp`, change only courier_action().
# The screen text is untrusted data: only the first line's key=value fields are parsed.
#
# Options: --seat <member|ns/courier/member> (a bare member is qualified with this courier via `fleet whoami`)
#           --timeout <s>  --interval <s>  --dry-run
# (--dry-run: the courier recognises and audits but does not press; reports result=dry_run).
#
# Exit codes: 0 accepted (or dry_run recognised); 1 not_seen (never matched within --timeout) or
# confirm_failed (courier refused or failed the press, e.g. forbidden_option; not retried);
# 2 usage; 4 action_unavailable (fleet missing / verb unknown) or caller_not_allowed (this
# caller is not in the target courier's [seat_restart].callers); never a fallback.
#
# Output per run: one human line on stderr and one machine-readable line on stdout,
#   result=<outcome> seat=<seat> waited=<n>s [reason=<token>]
# (also to the journal with tag accept-dev-channel-prompt when `logger` exists).
#
# Example unit line (the seat must be fixed):
#   ExecStartPost=/path/to/autopilot/scripts/accept-dev-channel-prompt.sh --seat lane--claude --timeout 90
set -u

seat=""; timeout=90; interval=2; dry=""
FLEET_BIN=${FLEET_BIN:-fleet}
usage() { echo "usage: accept-dev-channel-prompt.sh --seat <seat> [--timeout <s>] [--interval <s>] [--dry-run]" >&2; }
log_line() {
  local line="result=$1 seat=$seat waited=${2}s${3:+ reason=$3}"
  command -v logger >/dev/null 2>&1 && logger -t accept-dev-channel-prompt -- "$line" || true
  echo "accept-dev-channel-prompt: $1${3:+ ($3)} seat=$seat" >&2
  echo "$line"
}

# The single seam to the courier. stdout+stderr of the verb; rc = its rc.
# screen reads the local seat by member name; action needs the full ns/courier/member address.
courier_screen() { "$FLEET_BIN" seat screen "${seat##*/}" -n 5 2>&1; }
courier_confirm() { "$FLEET_BIN" seat action "$full" devchannels.confirm ${dry:+--dry-run} 2>&1; }
qualify() { # bare member -> this courier's full address (namespace/courier from `fleet whoami`)
  case "$seat" in */*/*) full=$seat; return 0 ;; esac
  local w ns co; w=$("$FLEET_BIN" whoami 2>/dev/null) || return 1
  ns=$(printf '%s\n' "$w" | awk '/^namespace:/{print $2; exit}'); co=$(printf '%s\n' "$w" | awk '/^courier:/{print $2; exit}')
  [ -n "$ns" ] && [ -n "$co" ] || return 1
  full="$ns/$co/$seat"
}
# Courier refusal classes shared by both verbs: caller_not_allowed (exit 4) / verb missing (exit 4).
caller_denied() { printf '%s' "$1" | grep -q 'result=caller_not_allowed'; }
unavailable() { # <rc> <out>
  [ "$1" -eq 127 ] || printf '%s' "$2" | grep -qiE 'unknown (sub)?command|unknown argument|not allowlisted|no such action'
}

pos_int() { case "$1" in ""|0*|*[!0-9]*) return 1 ;; esac; }
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1; shift ;;
    --seat|--timeout|--interval)
      [ $# -ge 2 ] || { usage; log_line usage 0 missing_value >/dev/null; exit 2; }
      case "$1" in --seat) seat="$2" ;; --timeout) timeout="$2" ;; --interval) interval="$2" ;; esac
      shift 2 ;;
    *) usage; log_line usage 0 >/dev/null; exit 2 ;;
  esac
done
if [ -z "$seat" ]; then usage; log_line usage 0 missing_seat >/dev/null; exit 2; fi
pos_int "$timeout" || { usage; log_line usage 0 bad_timeout >/dev/null; exit 2; }
pos_int "$interval" || { usage; log_line usage 0 bad_interval >/dev/null; exit 2; }

full=""
qualify || { log_line action_unavailable 0 whoami; exit 4; }
start=$SECONDS
last=fingerprint_mismatch
while :; do
  out=$(courier_screen); rc=$?
  if caller_denied "$out"; then log_line caller_not_allowed $((SECONDS - start)) caller_not_allowed; exit 4; fi
  if unavailable "$rc" "$out"; then log_line action_unavailable $((SECONDS - start)) screen; exit 4; fi
  if [ "$rc" -eq 0 ]; then
    fp=$(printf '%s\n' "$out" | grep -m1 '^# ' | sed -nE 's/^# [^ ]+ class=devchannels( .*)? fp=([0-9a-f]{16})( .*)?$/\2/p')
    if [ -n "$fp" ]; then
      out=$(courier_confirm); rc=$?
      if caller_denied "$out"; then log_line caller_not_allowed $((SECONDS - start)) caller_not_allowed; exit 4; fi
      if unavailable "$rc" "$out"; then log_line action_unavailable $((SECONDS - start)) devchannels.confirm; exit 4; fi
      if printf '%s' "$out" | grep -q 'forbidden_option'; then log_line confirm_failed $((SECONDS - start)) forbidden_option; exit 1; fi
      if [ "$rc" -eq 0 ] && ! printf '%s' "$out" | grep -qE 'result=(refused|failed|error)'; then
        if [ -n "$dry" ]; then log_line dry_run $((SECONDS - start)); else log_line accepted $((SECONDS - start)); fi
        exit 0
      fi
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
