#!/usr/bin/env bash
# dispatch-detach-peer-pid.test.sh — regression for peer_pid_mismatch recurrence
# (Fleet-Task 01MB793RE7EG24Q5W0AJSPCX3P).
#
# A setsid-detached child is no longer in the caller session's process tree,
# but it inherited CLAUDE_PID/CLAUDECODE/CLAUDE_CODE_SESSION_ID. Any `fleet`
# call from the detached child then named a pid outside its own tree and the
# courier refused it (hangar hetero-1798775933-2160203-6ec4: request names
# Claude pid 4023501, caller kernel pid 2163606 not in tree). The fix unsets
# the caller identity at every detach boundary instead of relaxing the check.
#
# This test drives the real lib/dispatch-detach.sh supervise path with a stub
# self that reports whether the identity variables survived the setsid hop.
. "$(dirname "$0")/lib.sh"

LEDGER="$TEST_TMP/ledger.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER" >/dev/null

STUB="$TEST_TMP/stub-self.sh"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
printf 'IDENTITY CLAUDE_PID=%s CLAUDECODE=%s SID=%s\n' \
  "${CLAUDE_PID-UNSET}" "${CLAUDECODE-UNSET}" "${CLAUDE_CODE_SESSION_ID-UNSET}"
exit 0
EOF
chmod +x "$STUB"

# Caller runs as a Claude session: identity present in its environment.
OUT="$(CLAUDE_PID=4023501 CLAUDECODE=1 CLAUDE_CODE_SESSION_ID=deadbeef-session \
  bash -c '
    . "$1/scripts/lib/dispatch-detach.sh"
    dispatch_detach_supervise "$2" "$3" peerpid-test implement "$1/scripts" -- --ignored
  ' _ "$REPO_ROOT" "$STUB" "$LEDGER" 2>"$TEST_TMP/stub.err")"
RC=$?

assert_eq "$RC" "0" "detached stub run exits 0"
assert_contains "$OUT" "IDENTITY CLAUDE_PID=UNSET CLAUDECODE=UNSET SID=UNSET" \
  "detached child must not inherit caller CLAUDE_PID/CLAUDECODE/CLAUDE_CODE_SESSION_ID"
assert_file_exists "${LEDGER}.results/peerpid-test.implement.result.json" \
  "detached child still lands its durable result"

# Static pins for the other detach boundaries (same recurrence shape).
assert_contains "$(cat "$REPO_ROOT/scripts/dispatch-refill.sh")" \
  "setsid nohup env -u CLAUDE_PID -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID" \
  "dispatch-refill target spawn scrubs caller identity"
assert_contains "$(cat "$REPO_ROOT/scripts/dispatch-refill.sh")" \
  'printf '"'"'#!/usr/bin/env bash\nset -u\nunset CLAUDE_PID CLAUDECODE CLAUDE_CODE_SESSION_ID\n'"'"'' \
  "dispatch-refill generated wrapper unsets caller identity"
assert_contains "$(cat "$REPO_ROOT/scripts/dispatch-ticket.sh")" \
  'printf '"'"'#!/usr/bin/env bash\nset -u\nunset CLAUDE_PID CLAUDECODE CLAUDE_CODE_SESSION_ID\n'"'"'' \
  "dispatch-ticket generated wrapper unsets caller identity"
assert_contains "$(cat "$REPO_ROOT/scripts/dispatch-hetero.sh")" \
  "CLAUDE_PID CLAUDECODE CLAUDE_SESSION_ID" \
  "dispatch-hetero relay unsets caller identity"
assert_contains "$(cat "$REPO_ROOT/scripts/lib/cli-when.js")" \
  "for (const k of ['CLAUDE_PID', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID']) delete childEnv[k];" \
  "cli-when setsid detach scrubs caller identity"
assert_contains "$(cat "$REPO_ROOT/scripts/bg-quiet.sh")" \
  "unset CLAUDE_PID CLAUDECODE CLAUDE_CODE_SESSION_ID" \
  "bg-quiet setsid child unsets caller identity"

finalize_test
