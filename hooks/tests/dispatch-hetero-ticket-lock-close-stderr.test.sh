#!/usr/bin/env bash
# _ticket_lock_release with fd 2 ALREADY closed (a lane_busy early refusal may reach
# cleanup that way): the helper must skip the fd2 snapshot/restore instead of failing
# on the closed descriptor / aborting on the unset snapshot under set -u. It still
# closes the owned lock fd, truncates the metadata and keeps the caller's exit code.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
TLR_FN="$TEST_TMP/ticket-lock-release.fn.sh"
sed -n '/^_ticket_lock_release() {/,/^}/p' "$SCRIPT" > "$TLR_FN"
[ -s "$TLR_FN" ] || fail "could not extract _ticket_lock_release from $SCRIPT"
cat > "$TEST_TMP/tlr-driver.sh" <<'EOF'
set -uo pipefail
. "$FN"
lock="$1"; meta="$2"
printf 'stale-holder\n' > "$meta"
exec {_ticket_lock_fd}>"$lock"
_ticket_meta_fd=""
_ticket_lock_owner_pid="$$"
AUTOPILOT_TICKET_LOCK_PATH="$meta"
fd_before="$_ticket_lock_fd"
exec 2>&-
_ticket_lock_release
leak=no
[ -e "/proc/self/fd/$fd_before" ] && leak=yes
printf 'released fd_before=%s fd_after=%s owner=%s meta_size=%s leak=%s\n' \
  "$fd_before" "${_ticket_lock_fd:-}" "${_ticket_lock_owner_pid:-}" "$(wc -c < "$meta" 2>/dev/null || echo '?')" "$leak"
exit 75
EOF
TLR_LOCK="$TEST_TMP/tlr.lock"; TLR_META="$TEST_TMP/tlr.meta"
TLR_OUT="$TEST_TMP/tlr.out"; TLR_ERR="$TEST_TMP/tlr.err"
: > "$TLR_LOCK"; : > "$TLR_META"
TLR_RC=0
FN="$TLR_FN" bash "$TEST_TMP/tlr-driver.sh" "$TLR_LOCK" "$TLR_META" > "$TLR_OUT" 2> "$TLR_ERR" || TLR_RC=$?
assert_eq "$TLR_RC" "75" "fd2 closed: _ticket_lock_release preserves the caller exit code"
assert_contains "$(cat "$TLR_OUT")" "fd_after= owner= meta_size=0 leak=no" \
  "fd2 closed: lock fd closed, owner cleared, metadata cleared, no fd leak"
assert_eq "$(cat "$TLR_ERR")" "" "fd2 closed: no error printed (no Bad file descriptor / unbound variable)"

finalize_test
