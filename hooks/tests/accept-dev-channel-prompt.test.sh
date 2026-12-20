# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# scripts/accept-dev-channel-prompt.sh against a fake fleet on PATH (never a real courier/pane).
# The fake also provides a tmux that records any call: the script must never touch it.
. "$(dirname "$0")/lib.sh"

SCRIPT="${ACCEPT_SCRIPT_OVERRIDE:-$REPO_ROOT/scripts/accept-dev-channel-prompt.sh}"
BIN="$TEST_TMP/bin"; mkdir -p "$BIN"
CALLS="$TEST_TMP/calls.log"; TMUX_CALLS="$TEST_TMP/tmux.log"; JOURNAL="$TEST_TMP/journal.log"
cat > "$BIN/fleet" <<'STUB'
#!/bin/sh
# argv: seat screen <member> -n 5 | seat action <full> devchannels.confirm [--dry-run] | whoami
echo "$*" >> "$CALLS_LOG"
case "$1 $2" in
  "seat screen") [ -n "${CAP_OUT:-}" ] && echo "$CAP_OUT"; exit "${CAP_RC:-0}" ;;
  "seat action") [ -n "${CONF_OUT:-}" ] && echo "$CONF_OUT"; exit "${CONF_RC:-0}" ;;
  "whoami"*) printf 'namespace: ns\ncourier:   c\n' ;;
esac
STUB
cat > "$BIN/tmux" <<'STUB'
#!/bin/sh
echo "$*" >> "$TMUX_LOG"
STUB
cat > "$BIN/logger" <<'STUB'
#!/bin/sh
echo "$*" >> "$JOURNAL_LOG"
STUB
chmod +x "$BIN/fleet" "$BIN/tmux" "$BIN/logger"
export PATH="$BIN:$PATH" CALLS_LOG="$CALLS" TMUX_LOG="$TMUX_CALLS" JOURNAL_LOG="$JOURNAL"

MATCH='# m--claude class=devchannels activity=idle source=screen fp=0123456789abcdef masked=0 audit=X'
OTHER='# m--claude class=busy activity=busy source=screen fp=fedcba9876543210 masked=0 audit=X'
confirms() { grep -c 'devchannels.confirm' "$CALLS" | tr -d ' '; }
tmuxn() { wc -c < "$TMUX_CALLS" | tr -d ' '; }
run() { : > "$CALLS"; : > "$TMUX_CALLS"; : > "$JOURNAL"
  OUT=$(bash "$SCRIPT" --seat ns/c/m--claude --timeout 3 --interval 1 </dev/null 2>"$TEST_TMP/err"); RC=$?; ERR=$(cat "$TEST_TMP/err"); }

CAP_OUT="$MATCH" run
assert_exit_code "$RC" 0 "match: accepted"
assert_eq "$(confirms)" 1 "match: devchannels.confirm called exactly once"
assert_contains "$(cat "$CALLS")" "seat action ns/c/m--claude devchannels.confirm" "match: confirm via the allowlisted rule on the full address"
assert_contains "$(cat "$CALLS")" "seat screen m--claude" "match: screen read by member name"
assert_contains "$OUT" "result=accepted" "match: machine line on stdout"
assert_eq "$(tmuxn)" 0 "match: tmux never called"

CAP_OUT="$OTHER" run
assert_exit_code "$RC" 1 "mismatch: exit 1"
assert_eq "$(confirms)" 0 "mismatch: no devchannels.confirm call"
assert_contains "$OUT" "result=not_seen" "mismatch: machine line"
assert_contains "$OUT" "reason=fingerprint_mismatch" "mismatch: machine line names the reason"
assert_eq "$(printf '%s\n' "$ERR" | wc -l | tr -d ' ')" 1 "mismatch: exactly one stderr line"
assert_contains "$ERR" "fingerprint_mismatch" "mismatch: stderr names the reason"

CAP_OUT='# m--claude class=devchannels-extra fp=0123456789abcdef' run
assert_eq "$(confirms)" 0 "near-miss type: no press"
CAP_OUT='# m--claude class=devchannels fp=0123' run
assert_eq "$(confirms)" 0 "short fingerprint: no press"
for c in dev-channels dev_channels; do
  CAP_OUT="# m--claude class=$c fp=0123456789abcdef" run
  assert_eq "$(confirms)" 0 "old guessed class $c: no press"
done

CAP_RC=1 run
assert_exit_code "$RC" 1 "capture failed: exit 1"
assert_eq "$(confirms)" 0 "capture failed: no press"
assert_contains "$OUT" "reason=capture_failed" "capture failed: reason"

CAP_OUT="$MATCH" CONF_RC=3 CONF_OUT=refused-fingerprint run
assert_exit_code "$RC" 1 "confirm refused: exit 1"
assert_eq "$(confirms)" 1 "confirm refused: one attempt, no retry"
assert_contains "$OUT" "result=confirm_failed" "confirm refused: machine line"
assert_eq "$(tmuxn)" 0 "confirm refused: no tmux fallback"

CAP_OUT="unknown argument: screen" CAP_RC=2 run
assert_exit_code "$RC" 4 "capture unavailable: exit 4"
assert_contains "$OUT" "result=action_unavailable" "capture unavailable: machine line"
assert_contains "$ERR" "action_unavailable" "capture unavailable: clear stderr"
assert_eq "$(tmuxn)" 0 "capture unavailable: no tmux fallback"
CAP_OUT="$MATCH" CONF_RC=2 CONF_OUT="unknown argument: devchannels.confirm" run
assert_exit_code "$RC" 4 "confirm unavailable: exit 4"
assert_contains "$OUT" "reason=devchannels.confirm" "confirm unavailable: names the action"
assert_eq "$(tmuxn)" 0 "confirm unavailable: no tmux fallback"

CAP_OUT="$MATCH" CONF_RC=1 CONF_OUT="seat_action seat=x rule=devchannels.confirm result=forbidden_option" run
assert_exit_code "$RC" 1 "forbidden_option: exit 1"
assert_contains "$OUT" "reason=forbidden_option" "forbidden_option: clear reason"
assert_eq "$(confirms)" 1 "forbidden_option: not retried"
assert_eq "$(tmuxn)" 0 "forbidden_option: no tmux fallback"

CAP_OUT="$MATCH" CONF_RC=0 CONF_OUT="seat_action seat=x rule=devchannels.confirm result=caller_not_allowed op=- fp_before=- fp_after=-" run
assert_exit_code "$RC" 4 "caller_not_allowed on action: exit 4"
assert_contains "$OUT" "reason=caller_not_allowed" "caller_not_allowed: reason"
assert_eq "$(confirms)" 1 "caller_not_allowed: not retried"
assert_eq "$(tmuxn)" 0 "caller_not_allowed: no tmux fallback"
CAP_OUT="op_id=1 result=caller_not_allowed reason=only a callers" run
assert_exit_code "$RC" 4 "caller_not_allowed on screen: exit 4"
assert_eq "$(confirms)" 0 "caller_not_allowed on screen: no press"

: > "$CALLS"; OUT=$(CAP_OUT="$MATCH" bash "$SCRIPT" --seat ns/c/m--claude --timeout 3 --dry-run </dev/null 2>/dev/null); RC=$?
assert_exit_code "$RC" 0 "dry-run: ok"
assert_contains "$OUT" "result=dry_run" "dry-run: reported as dry_run, not accepted"
assert_contains "$(cat "$CALLS")" "devchannels.confirm --dry-run" "dry-run: flag passed to the courier"
: > "$TMUX_CALLS"
OUT=$(FLEET_BIN=/nonexistent/fleet bash "$SCRIPT" --seat s --timeout 3 </dev/null 2>/dev/null); RC=$?
assert_exit_code "$RC" 4 "fleet binary missing: exit 4"
assert_eq "$(tmuxn)" 0 "fleet missing: no tmux fallback"

assert_eq "$(grep -v '^ *#' "$SCRIPT" | grep -cE 'tmux|send-keys')" 0 "script has no tmux/send-keys outside comments"

bash "$SCRIPT" </dev/null >/dev/null 2>&1; assert_exit_code "$?" 2 "missing --seat: exit 2"
for args in '--timeout ""' '--interval 0' '--timeout 0' '--interval x' '--timeout' '--timeout 08' '--interval 08'; do
  : > "$CALLS"; eval "CAP_OUT='$MATCH' bash \"$SCRIPT\" --seat s $args" </dev/null >/dev/null 2>&1; rc=$?
  assert_exit_code "$rc" 2 "bad args [$args]: usage exit 2"
  assert_eq "$(wc -c < "$CALLS" | tr -d ' ')" 0 "bad args [$args]: no courier call"
done

t0=$SECONDS
CAP_OUT="$OTHER" timeout 10 bash "$SCRIPT" --seat s --timeout 2 --interval 3600 </dev/null >/dev/null 2>&1; rc=$?
el=$((SECONDS - t0))
assert_exit_code "$rc" 1 "huge interval: exits 1 at the deadline"
[ "$el" -lt 5 ] && assert_eq ok ok "huge interval: returned in ${el}s" || assert_eq "$el" "<5" "huge interval: took too long"

finalize_test
