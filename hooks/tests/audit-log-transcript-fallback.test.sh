#!/usr/bin/env bash
# audit-log after the bash-commands.log removal (2026-12-25): with no stdin (ENXIO on real PostToolUse),
# audit-log fails open with exit 0 and writes no command log — a transcript present changes nothing.
. "$(dirname "$0")/lib.sh"

export CLAUDE_CODE_SESSION_ID="dddd0000-1111-2222-3333-444455556666"
TDIR="$HOOK_HOME/.claude/projects/-enc"
mkdir -p "$TDIR"
cat > "$TDIR/$CLAUDE_CODE_SESSION_ID.jsonl" <<'EOF'
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"echo hello-from-transcript","description":"x"}}]}}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"b1","content":"hello-from-transcript","is_error":false}]}}
EOF

run_hook audit-log.js   # empty stdin → no hosted leg, fail-open
assert_exit_code "$__RUN_EXIT" 0 "fail-open with empty stdin"

LOG="$HOOK_HOME/.claude/bash-commands.log"
assert_file_absent "$LOG" "bash-commands.log no longer written (audit trail removed 2026-12-25)"

# Negative: no transcript → still fail-open, still no log.
rm -f "$TDIR/$CLAUDE_CODE_SESSION_ID.jsonl"
export CLAUDE_CODE_SESSION_ID="00000000-0000-0000-0000-000000000000"
run_hook audit-log.js
assert_exit_code "$__RUN_EXIT" 0 "fail-open when no transcript"
assert_file_absent "$LOG" "no command log without a transcript either"

finalize_test
