#!/usr/bin/env bash
# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# dispatch-hetero writes NO fleet comment on dispatch start and none on a normal (committed)
# end (Fleet-Task 01MADH1YJND6JC30JQXR4DP99G): the run is located from the local usage ledger
# (`node scripts/lib/dispatch-usage.js list --task <id>` carries the run_id). Failure, blocked
# (engine_unavailable) and timeout (verify_timeout) each write exactly ONE `fleet task comment`
# `[fail:實作/<n|->]`; the timeout one is uncounted (slot `-` — a slow environment must never
# strike the ticket). A refused comment is ONE stderr line with the dispatch rc unchanged; a
# missing fleet binary still lets the dispatch complete.
# RED on the base: before the removal the start note was a `task comment` carrying a trailing
# `start`, so (a) counted 1 comment — red against 7f371c9^ before green (negative control).
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_UPSTREAM_TASK_ID \
  AUTOPILOT_FLEET_TASK AUTOPILOT_TASK_FAIL_WRITE AUTOPILOT_STAGE_EVENT_JS 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off
# The usage ledger stays ON and points at the fixture state dir: (e) locates the run via
# `node scripts/lib/dispatch-usage.js list --task <id>` — the replacement for start notes.
export AUTOPILOT_STATE_DIR="$TEST_TMP/state"
mkdir -p "$AUTOPILOT_STATE_DIR"
export AUTOPILOT_CODEFORGE_COLLECT=off
export AUTOPILOT_GROK_PROBE=off
export DISPATCH_QUIET=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
# Same ticket-lock seam as dispatch-hetero-fail-line.test.sh: the per-ticket lock dir is
# fixed at /tmp/autopilot-ticket-locks-<uid> by design; tests must not touch the shared one.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"

# fleet stub: logs every call (unit-separator-joined argv) and, when
# FLEET_STUB_FAIL_COMMENT=1, refuses `task comment` (exit 3, next_step_required — not a
# seat-identity refusal, so nothing is queued); other verbs answer. `task show` carries an
# empty comments array, so a counted fail line numbers deterministically from /1.
FLEET_LOG="$TEST_TMP/fleet-calls.log"
FLEET_STUB="$TEST_TMP/fleet"
cat > "$FLEET_STUB" <<'EOF'
#!/usr/bin/env bash
if [ -n "${FLEET_CALL_LOG:-}" ]; then
  { for a in "$@"; do printf '%s\x1f' "$a"; done; printf '\n'; } >> "$FLEET_CALL_LOG"
fi
if [ "${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
if [ "${1:-}" = "task" ] && [ "${2:-}" = "comment" ] && [ "${FLEET_STUB_FAIL_COMMENT:-0}" = "1" ]; then
  printf 'next_step_required\n' >&2
  exit 3
fi
printf '%s\n' '{"status":"open","comments":[]}'
exit 0
EOF
chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB"
export AUTOPILOT_FLEET_BIN="$FLEET_STUB"

TASK_ID="01MADH1YJND6JC30JQXR4DP99G"
# The ledger rows must carry the fleet task so `list --task` can find the run.
export AUTOPILOT_FLEET_TASK="$TASK_ID"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email fixture
git -C "$SBX" config user.name fixture
git -C "$SBX" commit -q --allow-empty -m base
BASE_SHA="$(git -C "$SBX" rev-parse HEAD)"
PROMPT="$TEST_TMP/prompt.txt"
printf 'update repo file\n' > "$PROMPT"

# Worker stubs. OK: commits and reports success — the run ends `committed`, so no stage-event
# (which would itself comment) fires on the path under test. FAIL: exits 1 (question_suspected,
# a counted fail line). QUOTA: reports api_error_status 529 (engine_unavailable, uncounted).
STUB_OK="$TEST_TMP/claude-ok"
cat > "$STUB_OK" <<'EOF'
#!/usr/bin/env bash
printf 'ok\n' > ok.txt
git add ok.txt
git -c user.email=fixture -c user.name=fixture -c core.hooksPath=/dev/null commit -q -m smoke
node -e 'process.stdout.write(JSON.stringify({type:"result",is_error:false,subtype:"success",result:"done"})+"\n")'
exit 0
EOF
chmod +x "$STUB_OK"

STUB_FAIL="$TEST_TMP/claude-fail"
cat > "$STUB_FAIL" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$STUB_FAIL"

STUB_QUOTA="$TEST_TMP/claude-quota"
cat > "$STUB_QUOTA" <<'EOF'
#!/usr/bin/env bash
node -e 'process.stdout.write(JSON.stringify({type:"result",is_error:true,api_error_status:529,terminal_reason:"api_error",result:"overloaded"})+"\n")'
exit 1
EOF
chmod +x "$STUB_QUOTA"

run_dispatch() { # $1=branch $2=fleet-task id ('' = none); rest = extra env KEY=VAL
  local branch="$1" ftask="$2"
  shift 2
  local bindir="$TEST_TMP/bin-$branch"
  mkdir -p "$bindir"
  ln -sfn "${WORKER_STUB:-$STUB_OK}" "$bindir/claude"
  OUT="$TEST_TMP/out-$branch"; ERRF="$TEST_TMP/err-$branch"
  : > "$FLEET_LOG"
  set +e
  (cd "$SBX" && env PATH="$bindir:$PATH" \
      FLEET_CALL_LOG="$FLEET_LOG" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="test-token" \
      "$@" \
      "$SCRIPT" "${VERIFY_FLAGS[@]}" --runner cc-shim --pin-reason "test fixture" --model mini \
      --branch "$branch" ${ftask:+--fleet-task "$ftask"} --prompt-file "$PROMPT" \
      --context-window off --timeout 60s) >"$OUT" 2>"$ERRF"
  RC=$?
  set +e
  RUN_OUT="$(cat "$OUT")"; RUN_ERR="$(cat "$ERRF")"
}

# comments_of <log> — the `task comment` rows of the fleet log, as a JSON array
# ([id, text] pairs); the only verb the rules under test are allowed to speak.
comments_of() {
  node -e '
    const fs = require("fs");
    const SEP = "\u001f";
    const rows = fs.readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.length);
    const comments = rows.map((l) => l.split(SEP).filter((p) => p.length)).filter((p) => p[0] === "task" && p[1] === "comment");
    process.stdout.write(JSON.stringify(comments) + "\n");
  ' "$1"
}

# (a) dispatch start AND normal (committed) end: the fake fleet receives ZERO `task comment`
#     calls across the whole lifecycle. RED on the base: the start note alone was one.
VERIFY_FLAGS=(--no-verify-tip --no-verify-reason test-stub-scores-own-output)
run_dispatch feat-note-a "$TASK_ID" DISPATCH_QUIET=
assert_eq "$RC" "0" "(a) dispatch rc"
assert_contains "$RUN_OUT" '"committed"' "(a) committed status"
assert_eq "$(comments_of "$FLEET_LOG")" "[]" || fail "(a) start and committed end write no comment"

# (e) the run is findable from the local usage ledger: `list --task` carries this run_id
#     (from the stderr banner) — the replacement for the removed start note.
RUN_ID="$(printf '%s\n' "$RUN_ERR" | sed -n 's/.*run_id=\([^ ]*\).*/\1/p' | head -n 1)"
[ -n "$RUN_ID" ] || fail "(e) run_id banner on stderr"
USAGE_LIST="$TEST_TMP/usage-list.txt"
node "$REPO_ROOT/scripts/lib/dispatch-usage.js" list --task "$TASK_ID" >"$USAGE_LIST" 2>/dev/null || fail "(e) list --task rc"
assert_contains "$(cat "$USAGE_LIST")" "$RUN_ID" "(e) ledger list carries the run_id"

# (b) failure (worker exit 1 -> question_suspected): exactly ONE counted comment, numbered /1.
WORKER_STUB="$STUB_FAIL"
VERIFY_FLAGS=(--no-verify-tip --no-verify-reason test-stub-scores-own-output)
run_dispatch feat-note-b "$TASK_ID"
assert_eq "$RC" "1" "(b) failure rc"
assert_contains "$RUN_OUT" '"question_suspected"' "(b) failure status"
node -e '
  const comments = JSON.parse(process.argv[1]);
  if (comments.length !== 1) { console.error("comment calls:", comments.length, process.argv[1]); process.exit(1); }
  const id = comments[0][2], text = comments[0][3] || "";
  if (id !== process.argv[2]) { console.error("task id", id); process.exit(1); }
  if (!text.startsWith("[fail:實作/1] question_suspected ")) { console.error("counted shape", text); process.exit(1); }
  if (!/\brun=\S+/.test(text)) { console.error("no run_id", text); process.exit(1); }
  if (!text.includes("engine=cc-shim/mini")) { console.error("engine", text); process.exit(1); }
' "$(comments_of "$FLEET_LOG")" "$TASK_ID" || fail "(b) exactly one counted fail comment"

# (c) blocked (engine refuses with 529 -> engine_unavailable): exactly ONE uncounted comment.
WORKER_STUB="$STUB_QUOTA"
run_dispatch feat-note-c "$TASK_ID"
assert_eq "$RC" "1" "(c) engine_unavailable rc"
assert_contains "$RUN_OUT" '"engine_unavailable"' "(c) engine_unavailable status"
node -e '
  const comments = JSON.parse(process.argv[1]);
  if (comments.length !== 1) { console.error("comment calls:", comments.length, process.argv[1]); process.exit(1); }
  const text = comments[0][3] || "";
  if (!text.startsWith("[fail:實作/-] engine_unavailable ")) { console.error("uncounted shape", text); process.exit(1); }
' "$(comments_of "$FLEET_LOG")" || fail "(c) exactly one uncounted fail comment"

# (d) timeout (tip verify cut short -> verify_timeout): exactly ONE comment and it is
#     UNCOUNTED (slot `-`): a timeout never accumulates the ticket's failure count.
WORKER_STUB=""
VERIFY_FLAGS=(--verify-cmd 'sleep 5' --verify-timeout 1)
run_dispatch feat-note-d "$TASK_ID"
assert_eq "$RC" "0" "(d) verify_timeout rc"
assert_contains "$RUN_OUT" '"verify_timeout"' "(d) verify_timeout status"
node -e '
  const comments = JSON.parse(process.argv[1]);
  if (comments.length !== 1) { console.error("comment calls:", comments.length, process.argv[1]); process.exit(1); }
  const text = comments[0][3] || "";
  if (!text.startsWith("[fail:實作/-] ")) { console.error("timeout comment must be uncounted (-)", text); process.exit(1); }
  if (text.startsWith("[fail:實作/1]")) { console.error("timeout comment counted", text); process.exit(1); }
' "$(comments_of "$FLEET_LOG")" || fail "(d) exactly one uncounted timeout comment"
VERIFY_FLAGS=(--no-verify-tip --no-verify-reason test-stub-scores-own-output)

# (f) the fleet binary is missing entirely: the dispatch still completes committed.
run_dispatch feat-note-f "$TASK_ID" FLEET_BIN="$TEST_TMP/fleet-no-such" AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet-no-such"
assert_eq "$RC" "0" "(f) missing fleet keeps dispatch rc"
assert_contains "$RUN_OUT" '"committed"' "(f) missing fleet still committed"

# (g) the hub refuses the comment on a failing run: ONE attempted comment, the refused row
#     is recorded locally (task-failures.jsonl, stage-event's durable record), and the
#     dispatch still completes (its own rc and result JSON untouched).
WORKER_STUB="$STUB_FAIL"
run_dispatch feat-note-g "$TASK_ID" FLEET_STUB_FAIL_COMMENT=1
assert_eq "$RC" "1" "(g) refusal keeps the failure rc"
assert_contains "$RUN_OUT" '"question_suspected"' "(g) refusal still completes the result"
node -e '
  const comments = JSON.parse(process.argv[1]);
  if (comments.length !== 1) { console.error("comment attempts:", comments.length, process.argv[1]); process.exit(1); }
' "$(comments_of "$FLEET_LOG")" || fail "(g) exactly one attempted comment"
[ -n "$(find "$TEST_TMP/session-mode" -name task-failures.jsonl -size +0 2>/dev/null)" ] || fail "(g) refused comment recorded in task-failures.jsonl"
WORKER_STUB=""

# (h) no --fleet-task: no comment is written at all.
run_dispatch feat-note-h ""
assert_eq "$RC" "0" "(h) dispatch rc"
assert_contains "$RUN_OUT" '"committed"' "(h) committed status"
assert_eq "$(comments_of "$FLEET_LOG")" "[]" || fail "(h) no comment without --fleet-task"

finalize_test
