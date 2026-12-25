#!/usr/bin/env bash
# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# dispatch-hetero start note (Fleet-Task 01MAAFWRG6WC769C2Z9JP4C0QX): with --fleet-task the
# start note lands as a `fleet task comment` carrying run_id, engine=<runner>/<model>,
# branch and base (12-hex) plus a trailing `start`; a refused comment is ONE stderr line
# (`dispatch-hetero: fleet-task start note failed: ...`) with the dispatch rc unchanged;
# without --fleet-task no comment is written.
# RED before the fix: the note went out as a swallowed `task update` (progress), which the
# live hub refuses (next_step_required / ticket not running) and `>/dev/null 2>&1 || true`
# hid — so patrols saw no progress. The stub never sees a `task comment`, so (a) is red.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_UPSTREAM_TASK_ID \
  AUTOPILOT_FLEET_TASK AUTOPILOT_TASK_FAIL_WRITE AUTOPILOT_STAGE_EVENT_JS 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off
export AUTOPILOT_DISPATCH_USAGE=off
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
# FLEET_STUB_FAIL_COMMENT=1, refuses `task comment` the way the live hub refuses a
# progress write (next_step_required) — other verbs still answer.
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
printf '%s\n' '{"status":"open"}'
exit 0
EOF
chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB"
export AUTOPILOT_FLEET_BIN="$FLEET_STUB"

TASK_ID="01MAAFWRG6WC769C2Z9JP4C0QX"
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

# Worker: commits and reports success — the run ends `committed`, so no stage-event
# (which would itself comment) fires on the path under test.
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

run_dispatch() { # $1=branch $2=fleet-task id ('' = none); rest = extra env KEY=VAL
  local branch="$1" ftask="$2"
  shift 2
  local bindir="$TEST_TMP/bin-$branch"
  mkdir -p "$bindir"
  ln -sfn "$STUB_OK" "$bindir/claude"
  OUT="$TEST_TMP/out-$branch"; ERRF="$TEST_TMP/err-$branch"
  : > "$FLEET_LOG"
  set +e
  (cd "$SBX" && env PATH="$bindir:$PATH" \
      FLEET_CALL_LOG="$FLEET_LOG" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="test-token" \
      "$@" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini \
      --branch "$branch" ${ftask:+--fleet-task "$ftask"} --prompt-file "$PROMPT" \
      --context-window off --timeout 60s) >"$OUT" 2>"$ERRF"
  RC=$?
  set +e
  RUN_OUT="$(cat "$OUT")"; RUN_ERR="$(cat "$ERRF")"
}

# (a) --fleet-task: the start note is ONE `task comment` with run_id / engine / branch / base / start.
run_dispatch feat-note-a "$TASK_ID"
assert_eq "$RC" "0" "(a) dispatch rc"
assert_contains "$RUN_OUT" '"committed"' "(a) committed status"
node -e '
  const fs = require("fs");
  const SEP = "\u001f";
  const rows = fs.readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.length);
  const all = rows.map((l) => l.split(SEP).filter((p) => p.length));
  const comments = all.filter((p) => p[0] === "task" && p[1] === "comment");
  if (comments.length !== 1) { console.error("comment calls:", comments.length, JSON.stringify(all)); process.exit(1); }
  const id = comments[0][2], text = comments[0][3] || "";
  const [taskId, base12, branch] = [process.argv[2], process.argv[3], process.argv[4]];
  if (id !== taskId) { console.error("task id", id); process.exit(1); }
  if (!text.startsWith("[dispatch:implementer]")) { console.error("role prefix", text); process.exit(1); }
  if (!/\brun_id=\S+/.test(text)) { console.error("no run_id", text); process.exit(1); }
  if (!text.includes("engine=cc-shim/mini")) { console.error("engine", text); process.exit(1); }
  if (!text.includes(`branch=${branch}`)) { console.error("branch", text); process.exit(1); }
  if (!text.includes(`base=${base12}`)) { console.error("base", text); process.exit(1); }
  if (!/\sstart$/.test(text)) { console.error("no trailing start", text); process.exit(1); }
  // negative pin: the old swallowed shape (`task update ... start`) must be gone.
  const oldShape = all.filter((p) => p[0] === "task" && p[1] === "update" && String(p[3] || "").endsWith(" start"));
  if (oldShape.length) { console.error("old progress shape still sent", JSON.stringify(oldShape)); process.exit(1); }
' "$FLEET_LOG" "$TASK_ID" "${BASE_SHA:0:12}" "feat-note-a" || fail "(a) start note comment content"

# (b) the hub refuses the comment: ONE stderr `start note failed` line, rc untouched, no retry.
run_dispatch feat-note-b "$TASK_ID" FLEET_STUB_FAIL_COMMENT=1
assert_eq "$RC" "0" "(b) refusal does not change dispatch rc"
assert_contains "$RUN_OUT" '"committed"' "(b) still committed"
assert_contains "$RUN_ERR" 'dispatch-hetero: fleet-task start note failed: next_step_required' "(b) failed line on stderr"
assert_eq "$(printf '%s\n' "$RUN_ERR" | grep -c 'fleet-task start note failed')" "1" "(b) exactly one failed line"
node -e '
  const fs = require("fs");
  const SEP = "\u001f";
  const rows = fs.readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.length);
  const comments = rows.map((l) => l.split(SEP)).filter((p) => p[0] === "task" && p[1] === "comment");
  if (comments.length !== 1) { console.error("expected exactly one (attempted) comment, got", comments.length); process.exit(1); }
' "$FLEET_LOG" || fail "(b) no retry on refusal"

# (c) no --fleet-task: no comment is written at all.
run_dispatch feat-note-c ""
assert_eq "$RC" "0" "(c) dispatch rc"
assert_contains "$RUN_OUT" '"committed"' "(c) committed status"
node -e '
  const fs = require("fs");
  const SEP = "\u001f";
  const rows = fs.readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.length);
  const comments = rows.map((l) => l.split(SEP)).filter((p) => p[0] === "task" && p[1] === "comment");
  if (comments.length !== 0) { console.error("unexpected comments", JSON.stringify(comments)); process.exit(1); }
' "$FLEET_LOG" || fail "(c) no comment without --fleet-task"
assert_not_contains "$RUN_ERR" "start note failed" "(c) no failure line"

finalize_test
