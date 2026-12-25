# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# dispatch-hetero --fleet-readonly on the cc-shim seat: the ticket is PREFETCHED by the rail,
# exactly like the codex read-only seat already does (shared prefetch_ticket_into_prompt).
#   green  : cc-shim + --fleet-task + --fleet-readonly + --sandbox bwrap dispatches; the stub
#            claude's stdin starts with the ticket section the rail read from the fake fleet
#            (stdout only), the done_when checklist follows it, and the brief survives behind.
#            --runner local (the shorthand that resolves to cc-shim + bwrap) is the same seat.
#   red 1  : the fake `fleet task show` fails => exit 2, precondition_failed, the refusal carries
#            the prefetch line AND a "hint:" line; claude never starts; no worktree.
#   red 2  : AUTOPILOT_FLEET_BIN points at a fleet that is not on PATH => exit 2, same shape.
#   red 3  : --fleet-readonly without a sandbox is refused before the prefetch (unchanged gate),
#            and the fake fleet records no `task show` call at all.
#   keep   : cc-shim + --fleet-task WITHOUT --fleet-readonly: the worker still runs (the stub
#            edits nothing, so the verdict is no_op/agent_declined rc 1 — the rail's expected
#            verdict for a non-read-only worker that changed nothing, NOT a dispatch failure),
#            and the fake fleet is never asked for `task show` (preflight's `tasks --all` is a
#            different read); the prompt head is not the ticket section.
# Negative controls: red 1 fails if the failure is swallowed into a dispatch (the stub claude
# would then run and the argv file would exist); red 3 fails if a --fleet-readonly-less dispatch
# started calling `task show`; keep fails if the prefetch section leaks into a non-readonly
# prompt. green proves the ticket really arrived by pinning the section header, the ticket text
# and the done_when text in the worker's own stdin capture.
# Seam: stub claude + stub bwrap + fake fleet on PATH, sandbox HOME, temp dirs. The bwrap stub
# passes the probe (`--ro-bind / / ... true`) and shifts its own argv past the standalone `--`
# before exec'ing the worker, so the suite runs on hosts where bubblewrap cannot start; the
# prefetch and the prompt assembly under test are dispatcher-side, outside any sandbox.
# No real CLI, no courier, no user config or credential read.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatches carry no Size/Role/Scope
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_PREPROBE=off   # no GET to the stub endpoint URL
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="t"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t"
export AUTOPILOT_NONCLAUDE_HOME_DENY=0   # cc-shim is a Claude runner (exempt); the switch keeps the suite quiet either way
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
WTPARENT="$TEST_TMP/wts"; mkdir -p "$WTPARENT"   # outside every repo
PROMPT="$TEST_TMP/prompt.txt"; printf 'read the ticket and answer\n' > "$PROMPT"

TASK="01M9K9EM79K96S5PTNVZQ6WQER"
TICKET_BODY="原單標題：派本機 cc-shim 唯讀核對"
DONE_WHEN_BODY="1. [ ] 判準一
2. [ ] 判準二"

# --- fake fleet: logs every call; `task show` / `task done-when ... show` serve the fixture ticket.
# FLEET_STUB_SHOW_FAIL=1 turns the show into a failure (red 1). FLEET_STUB_SHOW_NOISY=1 makes it
# succeed WITH a stderr warning (negative control: the warning is not ticket text).
FLEET_BIN="$TEST_TMP/fleet-bin"; mkdir -p "$FLEET_BIN"
FLEET_LOG="$TEST_TMP/fleet-calls.log"
cat > "$FLEET_BIN/fleet" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FLEET_LOG"
if [ "\${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
if [ "\${1:-}" = "task" ] && [ "\${2:-}" = "show" ]; then
  [ "\${FLEET_STUB_SHOW_FAIL:-0}" = "1" ] && { echo "fleet: courier unreachable" >&2; exit 1; }
  [ "\${FLEET_STUB_SHOW_NOISY:-0}" = "1" ] && echo "fleet: cached view, courier sync pending" >&2
  printf '%s\n' '$TICKET_BODY'
  exit 0
fi
if [ "\${1:-}" = "task" ] && [ "\${2:-}" = "done-when" ] && [ "\${4:-}" = "show" ]; then
  printf '%s\n' '$DONE_WHEN_BODY'
  exit 0
fi
exit 0
EOF
chmod +x "$FLEET_BIN/fleet"

# --- stub bwrap: the rail's probe (`bwrap --ro-bind / / --dev /dev --proc /proc true`) must pass,
# and the worker invocation shifts past the standalone `--` and execs the worker command. A probe
# argv carries no `--`, so its last word is the command to "run" (true).
BWBIN="$TEST_TMP/bwrap-bin"; mkdir -p "$BWBIN"
cat > "$BWBIN/bwrap" <<'EOS'
#!/usr/bin/env bash
args=("$@")
i=0
while [ $i -lt ${#args[@]} ]; do
  if [ "${args[$i]}" = "--" ]; then
    if [ $((i + 1)) -lt ${#args[@]} ]; then exec "${args[@]:$((i + 1))}"; fi
    exit 0
  fi
  i=$((i + 1))
done
exec "${args[-1]}"
EOS
chmod +x "$BWBIN/bwrap"

# --- stub claude: records the prompt bytes it reads on stdin, then reports success with no edits.
# The worker runs under `env -i`, so the capture path is a literal in the stub, not an env var.
BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
CLAUDE_PROMPT="$TEST_TMP/claude-prompt.txt"
cat > "$BINDIR/claude" <<EOS
#!/usr/bin/env bash
cat > "$CLAUDE_PROMPT"
printf '%s' '{"type":"result","is_error":false,"result":"done","usage":{"input_tokens":1,"output_tokens":1,"cache_read_tokens":0,"thinking_tokens":0,"total_tokens":2}}'
EOS
chmod +x "$BINDIR/claude"

status_line() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

run_ro() { # run_ro <branch> [extra flags...]; prints the result, writes its exit code to RC_FILE
  local branch="$1"; shift
  local out rc
  # The call site runs this in $( ), so the exit code crosses back through a file, not a var.
  rm -f "$TEST_TMP/dispatch-rc.txt"
  out="$(cd "$SBX" && timeout 120 env PATH="$BWBIN:$BINDIR:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --timeout 60s \
    --worktree-parent "$WTPARENT" --branch "$branch" \
    --prompt-file "$PROMPT" "$@" 2>"$TEST_TMP/stderr.txt")" || rc=$?
  printf '%s' "${rc:-0}" > "$TEST_TMP/dispatch-rc.txt"
  printf '%s\n' "$out"
}

# Same as run_ro, but the env override (e.g. AUTOPILOT_FLEET_BIN) rides on the SAME env(1) as the
# PATH swap, so the stub bwrap and stub claude stay on PATH. Red 2 needs a nonexistent fleet path
# WITHOUT losing the stubs: with the real bwrap the preflight probe fails first (user namespaces
# blocked on some hosts) and the refusal would name the wrong thing.
run_ro_env() { # run_ro_env <branch> <VAR=value...> -- [extra flags...]
  local branch="$1"; shift
  local -a envs=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  [ "$#" -gt 0 ] && shift   # drop the --
  local out rc
  rm -f "$TEST_TMP/dispatch-rc.txt"
  out="$(cd "$SBX" && env "${envs[@]}" timeout 120 env PATH="$BWBIN:$BINDIR:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --timeout 60s \
    --worktree-parent "$WTPARENT" --branch "$branch" \
    --prompt-file "$PROMPT" "$@" 2>"$TEST_TMP/stderr.txt")" || rc=$?
  printf '%s' "${rc:-0}" > "$TEST_TMP/dispatch-rc.txt"
  printf '%s\n' "$out"
}

drop_wt() {
  local wt
  wt="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.worktree||"")}catch{}' "$1" 2>/dev/null || true)"
  [ -n "$wt" ] && [ -d "$wt" ] && git -C "$SBX" worktree remove --force "$wt" >/dev/null 2>&1 || true
}

# --- green: cc-shim + --fleet-task + --fleet-readonly + --sandbox bwrap prefetches the ticket.
: > "$FLEET_LOG"; : > "$CLAUDE_PROMPT"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" \
  run_ro feat/lro-green --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
  --endpoint qwen_local --fleet-task "$TASK" --fleet-readonly --sandbox bwrap)"
RC="$(cat "$TEST_TMP/dispatch-rc.txt" 2>/dev/null || printf 0)"
assert_eq "0" "$RC" "cc-shim read-only readback dispatches"
assert_contains "$(status_line "$OUT")" '"status":' "green case reaches a result JSON"
grep -q "^task show $TASK\$" "$FLEET_LOG" || fail "the fake fleet was asked for task show"
grep -q "^task done-when $TASK show\$" "$FLEET_LOG" || fail "the fake fleet was asked for done-when show"
assert_contains "$(cat -- "$CLAUDE_PROMPT")" "## 原單內容（派工端預先取得，唯讀）" "the prefetched ticket section is in the worker prompt"
assert_contains "$(cat -- "$CLAUDE_PROMPT")" "$TICKET_BODY" "prefetched ticket text is in the worker prompt"
assert_contains "$(cat -- "$CLAUDE_PROMPT")" "1. [ ] 判準一" "done_when text is prefetched too"
# The ticket section must come BEFORE the brief: the rail prepends it at the head of the prompt
# file, and the cc-shim arm adds its HARNESS DIRECTIVE banner in front of that, so the order is
# banner -> ticket section -> brief. Assert the relative order, not head -n 1.
_t_sec="$(grep -n '^## 原單內容（派工端預先取得，唯讀）$' "$CLAUDE_PROMPT" | head -n 1 | cut -d: -f1)"
_t_brief="$(grep -n '^read the ticket and answer$' "$CLAUDE_PROMPT" | head -n 1 | cut -d: -f1)"
[ -n "$_t_sec" ] && [ -n "$_t_brief" ] && [ "$_t_sec" -lt "$_t_brief" ] \
  || fail "the ticket section precedes the brief (sec=$_t_sec brief=$_t_brief)"
assert_contains "$(head -n 1 "$CLAUDE_PROMPT")" "=== HARNESS DIRECTIVE" "the cc-shim banner still leads the prompt"
drop_wt "$(status_line "$OUT")"

# --- green 2: --runner local is the same seat (the shorthand resolves to cc-shim + bwrap).
: > "$FLEET_LOG"; : > "$CLAUDE_PROMPT"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" \
  run_ro feat/lro-local --runner local --pin-reason "test fixture" --model qwen-local \
  --fleet-task "$TASK" --fleet-readonly --sandbox bwrap)"
RC="$(cat "$TEST_TMP/dispatch-rc.txt" 2>/dev/null || printf 0)"
assert_eq "0" "$RC" "--runner local read-only readback dispatches"
grep -q "^task show $TASK\$" "$FLEET_LOG" || fail "--runner local also prefetched the ticket (task show)"
assert_contains "$(cat -- "$CLAUDE_PROMPT")" "## 原單內容（派工端預先取得，唯讀）" "the --runner local prompt carries the ticket section"
assert_contains "$(cat -- "$CLAUDE_PROMPT")" "$TICKET_BODY" "the --runner local prompt carries the ticket text"
drop_wt "$(status_line "$OUT")"

# --- red 1: the ticket cannot be read => exit 2 with the prefetch line and a hint, no worker.
BEFORE_WT="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')"
: > "$FLEET_LOG"; : > "$CLAUDE_PROMPT"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" FLEET_STUB_SHOW_FAIL=1 \
  run_ro feat/lro-prefetch-fail --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
  --endpoint qwen_local --fleet-task "$TASK" --fleet-readonly --sandbox bwrap)"
RC="$(cat "$TEST_TMP/dispatch-rc.txt" 2>/dev/null || printf 0)"
assert_eq "2" "$RC" "unreadable ticket exits 2"
assert_contains "$(status_line "$OUT")" '"status": "precondition_failed"' "prefetch failure is precondition_failed"
assert_contains "$(status_line "$OUT")" "cannot prefetch ticket for sandboxed readonly dispatch" "prefetch failure names the reason"
assert_contains "$(status_line "$OUT")" "hint:" "prefetch failure carries a hint line"
assert_eq "$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')" "$BEFORE_WT" "prefetch failure creates no worktree"
if [ -s "$CLAUDE_PROMPT" ]; then fail "negative control: a failed prefetch never reached the claude stub"; fi

# --- red 2: the fleet binary is not reachable at the configured path => exit 2, same shape.
: > "$FLEET_LOG"; : > "$CLAUDE_PROMPT"
OUT="$(run_ro_env feat/lro-nofleet "AUTOPILOT_FLEET_BIN=$TEST_TMP/no-such-fleet" -- \
  --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
  --endpoint qwen_local --fleet-task "$TASK" --fleet-readonly --sandbox bwrap)"
RC="$(cat "$TEST_TMP/dispatch-rc.txt" 2>/dev/null || printf 0)"
assert_eq "2" "$RC" "missing fleet binary exits 2"
assert_contains "$(status_line "$OUT")" '"status": "precondition_failed"' "missing-fleet refusal is precondition_failed"
assert_contains "$(status_line "$OUT")" "is not on PATH" "missing-fleet refusal names the binary"
assert_contains "$(status_line "$OUT")" "hint:" "missing-fleet refusal carries a hint line"
if [ -s "$CLAUDE_PROMPT" ]; then fail "negative control: the missing-fleet refusal never reached the claude stub"; fi

# --- red 3: --fleet-readonly without a sandbox is refused before the prefetch (unchanged gate);
# no fleet read happens at all.
: > "$FLEET_LOG"; : > "$CLAUDE_PROMPT"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" \
  run_ro feat/lro-nosandbox --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
  --endpoint qwen_local --fleet-task "$TASK" --fleet-readonly)"
RC="$(cat "$TEST_TMP/dispatch-rc.txt" 2>/dev/null || printf 0)"
assert_eq "2" "$RC" "fleet-readonly without bwrap exits 2"
assert_contains "$(status_line "$OUT")" "--fleet-readonly requires --sandbox bwrap" "the unchanged refusal names the pair flag"
if grep -q "^task show" "$FLEET_LOG"; then
  fail "negative control: the refused dispatch never called fleet task show"
fi
if [ -s "$CLAUDE_PROMPT" ]; then fail "negative control: the refused dispatch never reached the claude stub"; fi

# --- keep: WITHOUT --fleet-readonly the dispatch proceeds and `task show` is never called.
# Negative control on the gate: if the prefetch ran for every cc-shim dispatch, this case would
# find a `task show` line and a ticket section in the prompt.
: > "$FLEET_LOG"; : > "$CLAUDE_PROMPT"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" \
  run_ro feat/lro-keep --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
  --endpoint qwen_local --fleet-task "$TASK" --sandbox bwrap)"
RC="$(cat "$TEST_TMP/dispatch-rc.txt" 2>/dev/null || printf 0)"
# The stub claude makes no edits and this dispatch is NOT --fleet-readonly, so the rail's verdict
# is no_op/agent_declined with rc 1 (a read-only readback is the only shape whose no_op is rc 0).
# That is the rail's expected verdict for a worker that changed nothing, NOT a dispatch failure;
# the case's real subject is the two negative controls below (no `task show`, no ticket section).
assert_eq "1" "$RC" "ordinary cc-shim dispatch runs the worker (stub edits nothing => no_op)"
assert_contains "$(status_line "$OUT")" '"status": "no_op"' "ordinary cc-shim dispatch lands no_op"
if grep -q "^task show" "$FLEET_LOG"; then
  fail "negative control: a non-read-only dispatch does not call fleet task show"
fi
if grep -q "## 原單內容（派工端預先取得，唯讀）" "$CLAUDE_PROMPT"; then
  fail "negative control: a non-read-only prompt carries no ticket section"
fi
assert_contains "$(cat -- "$CLAUDE_PROMPT")" "read the ticket and answer" "the brief reaches the worker unchanged"
drop_wt "$(status_line "$OUT")"

# --- keep 2: a noisy zero-exit `task show` still carries stdout only into the cc-shim prompt.
# Negative control on the stdout-only capture, same as the codex suite's red 4.
: > "$FLEET_LOG"; : > "$CLAUDE_PROMPT"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" FLEET_STUB_SHOW_NOISY=1 \
  run_ro feat/lro-noisy --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
  --endpoint qwen_local --fleet-task "$TASK" --fleet-readonly --sandbox bwrap)"
RC="$(cat "$TEST_TMP/dispatch-rc.txt" 2>/dev/null || printf 0)"
assert_eq "0" "$RC" "noisy zero-exit ticket read still dispatches"
assert_contains "$(cat -- "$CLAUDE_PROMPT")" "$TICKET_BODY" "stdout ticket text is still prefetched"
if grep -q "courier sync pending" "$CLAUDE_PROMPT"; then
  fail "negative control: fleet stderr from task show is not ticket text (stdout-only capture)"
fi
drop_wt "$(status_line "$OUT")"

finalize_test
