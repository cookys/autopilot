#!/usr/bin/env bash
# (A live file written before the PostCompact arm is the pre-compaction value and is skipped, so each case writes the live file AFTER post_compact.)
# BL-0271: after PostCompact, the next context-budget read of the statusline live file
# advises once when the remaining tokens exceed context_budget.post_compact_warn.
# RED at 84f106ad43771bd0387f00c5208f48ca1073ae7b: no post-compact advisory; 120000 after PostCompact left the advisory count at 0, so the exactly-one check exited 1.
. "$(dirname "$0")/lib.sh"

SID="postcompact-size"
TRANSCRIPT="$TEST_TMP/t.jsonl"
printf '%s\n' '{"type":"assistant","message":{"role":"assistant","usage":{"input_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":1}}}' > "$TRANSCRIPT"

# Keep T1/T2 above every fixture so the only advisory under test is the post-compact one.
export AUTOPILOT_CONTEXT_BUDGET_T1=1000000
export AUTOPILOT_CONTEXT_BUDGET_T2=2000000

write_live() {
  local tokens="$1"
  mkdir -p "$AUTOPILOT_LIVE_DIR/context"
  node -e '
    const fs = require("fs");
    const [file, sid, tokens] = process.argv.slice(1);
    fs.writeFileSync(file, JSON.stringify({
      schema_version: 1,
      session_id: sid,
      written_at: new Date().toISOString(),
      writer: "statusline",
      model: {},
      context_window: {
        context_window_size: 200000,
        // Consistent with the token total: liveTotalOf reads the percentage estimate BEFORE
        // total_input_tokens, so a fixed used_percentage:1 would measure 2000 at any fixture
        // size. Same shape the real statusline record carries (maybeWriteLive).
        used_percentage: Math.round(Number(tokens) / 2000),
        total_input_tokens: Number(tokens),
      },
    }));
  ' "$AUTOPILOT_LIVE_DIR/context/${SID}.json" "$SID" "$tokens"
}

reset_case() {
  rm -rf "$AUTOPILOT_LIVE_DIR/advisories" "$AUTOPILOT_LIVE_DIR/context-budget"
  rm -f "$HOOK_HOME/.autopilot/config.json"
  unset AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN
}

post_compact() {
  local payload
  payload="$(node -e 'process.stdout.write(JSON.stringify({session_id:process.argv[1],hook_event_name:"PostCompact",trigger:"auto",compact_summary:"x",cwd:process.argv[2],transcript_path:process.argv[3]}))' "$SID" "$TEST_TMP" "$TRANSCRIPT")"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    node "$HOOKS_DIR/state-checkpoint.js" >"$TEST_TMP/.pc.out" 2>"$TEST_TMP/.pc.err" <<< "$payload"
  PC_EXIT=$?
}

budget() {
  local payload
  payload="$(node -e 'process.stdout.write(JSON.stringify({session_id:process.argv[1],transcript_path:process.argv[2],cwd:process.argv[3]}))' "$SID" "$TRANSCRIPT" "$TEST_TMP")"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    node "$HOOKS_DIR/context-budget.js" >"$TEST_TMP/.cb.out" 2>"$TEST_TMP/.cb.err" <<< "$payload"
  CB_EXIT=$?
}

advisory_count() {
  local f="$AUTOPILOT_LIVE_DIR/advisories/${SID}.jsonl"
  if [ ! -f "$f" ]; then
    echo 0
    return
  fi
  grep -c 'tokens remain after compaction' "$f" || true
}

# Measurement history (Fleet-Task 01MAYTB7W5ZSGPVS2T8K2JFXVD): append-only JSONL beside the state
# file ($AUTOPILOT_LIVE_DIR/context-budget, cleared by reset_case). The state file keeps only the
# LATEST value; every successful measurement appends one row here. Read with node (every row
# parsed) — never grep-counted.
HISTORY_FILE="$AUTOPILOT_LIVE_DIR/context-budget/${SID}.history.jsonl"
STATE_FILE="$AUTOPILOT_LIVE_DIR/context-budget/${SID}.json"

history_lines() {
  node -e '
    const fs = require("fs");
    let n = 0;
    try { n = fs.readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.trim()).length; } catch { /* absent: zero rows */ }
    process.stdout.write(String(n));
  ' "$HISTORY_FILE"
}

history_tokens() { # <1-based row number>
  node -e '
    const fs = require("fs");
    let v = "MISSING";
    try {
      const rows = fs.readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.trim());
      v = String(JSON.parse(rows[Number(process.argv[2]) - 1]).tokens);
    } catch { /* missing row or bad JSON */ }
    process.stdout.write(v);
  ' "$HISTORY_FILE" "$1"
}

state_field() { # <field name>
  node -e '
    const fs = require("fs");
    let v = "none";
    try { v = String(JSON.parse(fs.readFileSync(process.argv[1], "utf8"))[process.argv[2]]); } catch { /* absent */ }
    process.stdout.write(v);
  ' "$STATE_FILE" "$1"
}

[ -n "${AUTOPILOT_LIVE_DIR:-}" ] || fail "AUTOPILOT_LIVE_DIR was not set to a temp live dir"
case "$AUTOPILOT_LIVE_DIR" in
  "$HOME"|"$HOME"/*) fail "live dir must not be the real home" ;;
esac

# 40000 is at or below the default 100000: no advisory.
reset_case
post_compact
sleep 0.05
write_live 40000
assert_exit_code "$PC_EXIT" 0 "PostCompact exits 0 at 40000"
budget
assert_exit_code "$CB_EXIT" 0 "context-budget exits 0 at 40000"
assert_eq "$(advisory_count)" "0" "40000 produces no post-compact advisory"

# 120000 advises exactly once; a second tool call after the same compaction stays silent.
reset_case
post_compact
sleep 0.05
write_live 120000
budget
assert_exit_code "$CB_EXIT" 0 "context-budget exits 0 at 120000"
assert_eq "$(advisory_count)" "1" "120000 produces exactly one post-compact advisory"
assert_contains "$(cat "$TEST_TMP/.cb.err" "$AUTOPILOT_LIVE_DIR/advisories/${SID}.jsonl")" "120000 tokens remain after compaction" "advisory states the remaining tokens"
assert_contains "$(cat "$AUTOPILOT_LIVE_DIR/advisories/${SID}.jsonl")" "43K" "advisory cites the fresh-conversation figure"
assert_contains "$(cat "$AUTOPILOT_LIVE_DIR/advisories/${SID}.jsonl")" "unverified" "the 43K figure is marked unverified"
assert_contains "$(cat "$AUTOPILOT_LIVE_DIR/advisories/${SID}.jsonl")" "state file" "advisory suggests updating the state file"
assert_contains "$(cat "$AUTOPILOT_LIVE_DIR/advisories/${SID}.jsonl")" "hand off" "advisory suggests handing off"
assert_eq "$(history_lines)" "1" "the first measurement appends one history row"
assert_eq "$(history_tokens 1)" "120000" "the history row records the measured tokens"
budget
assert_eq "$(advisory_count)" "1" "a second call after the same compaction stays silent"
assert_eq "$(history_lines)" "1" "a second budget in the same compaction adds no history row"

# A new PostCompact re-arms the one reminder.
post_compact
sleep 0.05
write_live 120000
budget
assert_eq "$(advisory_count)" "2" "a second PostCompact re-arms one advisory"
assert_eq "$(history_lines)" "2" "the second measurement appends a second row (append, not overwrite)"
assert_eq "$(history_tokens 1)" "120000" "the first row survives the second measurement"
assert_eq "$(history_tokens 2)" "120000" "the second row records the new measurement"
assert_eq "$(state_field postCompactTokens)" "120000" "the state file keeps the latest postCompactTokens"

# Failed history append leaves the generation un-seen, so the next call retries it.
reset_case
post_compact
sleep 0.05
mkdir -p "$AUTOPILOT_LIVE_DIR/context-budget/${SID}.history.jsonl"
write_live 120000
budget
assert_exit_code "$CB_EXIT" 0 "unwritable history file fails open"
assert_eq "$(state_field postCompactSeen)" "undefined" "failed append does not advance postCompactSeen"
rmdir "$AUTOPILOT_LIVE_DIR/context-budget/${SID}.history.jsonl"
budget
assert_eq "$(history_lines)" "1" "the retry after a failed append writes the history row"
assert_eq "$(history_tokens 1)" "120000" "the retried row records the measured tokens"

# 0 disables.
reset_case
export AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN=0
post_compact
sleep 0.05
write_live 120000
budget
assert_eq "$(advisory_count)" "0" "post_compact_warn 0 disables the advisory"
unset AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN

# Invalid value falls back to 100000, so 120000 still advises once.
reset_case
export AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN=nope
post_compact
sleep 0.05
write_live 120000
budget
assert_eq "$(advisory_count)" "1" "invalid post_compact_warn falls back to 100000"
unset AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN

# Env override beats the default: 200000 is above 120000, so no advisory.
reset_case
export AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN=200000
post_compact
sleep 0.05
write_live 120000
budget
assert_eq "$(advisory_count)" "0" "env AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN overrides the default"
unset AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN

# Missing live file: measure fails open, exit 0, no advisory.
reset_case
rm -f "$AUTOPILOT_LIVE_DIR/context/${SID}.json"
post_compact
budget
assert_exit_code "$CB_EXIT" 0 "missing live file fails open with exit 0"
assert_eq "$(advisory_count)" "0" "missing live file produces no advisory"

finalize_test
