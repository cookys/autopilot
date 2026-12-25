# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
# dispatch-hetero --sandbox read-only: the codex seat's OWN CLI read-only policy, for a
# read-only readback that must not write.
#   green  : codex + --fleet-readonly + --sandbox read-only dispatches; the stub codex's argv
#            carries `--sandbox read-only` and NOT the write bypass, and the prompt it reads on
#            stdin starts with the ticket text the rail prefetched from the fake fleet.
#   red 1  : codex + --sandbox read-only WITHOUT --fleet-readonly is refused (the ticket the
#            sandboxed worker could read has nowhere to come from).
#   red 2  : cc-shim + --sandbox read-only is refused (bwrap is that seat's sandbox).
#   red 3  : the fake `fleet task show` fails => exit 2 with the prefetch refusal line.
#   red 4  : `fleet task show` writes a stderr warning AND exits 0 => the prefetched ticket must
#            carry stdout only; the warning is not ticket text in the prompt.
#   keep   : cc-shim + --sandbox bwrap keeps its old behaviour (the flag is still accepted).
#   keep 2 : an ordinary (non-read-only) codex dispatch keeps --dangerously-bypass-approvals-and-sandbox
#            on its argv — the bypass default never silently disappears with --sandbox off.
# Negative controls are the three red cases: each one goes red for the reason it names, and
# the green case proves the argv really changed (the bypass flag is absent), so the suite is
# not green on a stub that ignores the flag. red 4 is a negative control on the stdout-only
# capture: reverting the fix (2>&1) puts the warning into the ticket and red 4 fails.
# Seam: stub codex + stub claude + stub fleet on PATH, sandbox HOME, temp dirs. No real CLI,
# no courier, no user config or credential read.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatches carry no Size/Role/Scope
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1
export HOME="$TEST_TMP/home"; mkdir -p "$HOME/.codex"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t"
export AUTOPILOT_NONCLAUDE_HOME_DENY=0   # no bwrap in this suite's scope; the read-only flag is the CLI's
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH CODEX_HOME 2>/dev/null || true

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
WTPARENT="$TEST_TMP/wts"; mkdir -p "$WTPARENT"   # outside every repo
PROMPT="$TEST_TMP/prompt.txt"; printf 'read the ticket and answer\n' > "$PROMPT"

TASK="01M9K9EM79K96S5PTNVZQ6WQER"
TICKET_BODY="原單標題：派 codex 唯讀核對帶沙箱旗標"
DONE_WHEN_BODY="1. [ ] 判準一
2. [ ] 判準二"

# --- fake fleet: `task show` / `task done-when ... show` are the only reads this rail makes.
# FLEET_STUB_SHOW_FAIL=1 turns the first read into a failure (the red-3 case).
# FLEET_STUB_SHOW_NOISY=1 makes the first read succeed WITH a stderr warning (the red-4 case).
FLEET_BIN="$TEST_TMP/fleet-bin"; mkdir -p "$FLEET_BIN"
cat > "$FLEET_BIN/fleet" <<EOF
#!/usr/bin/env bash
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

# --- stub codex: records its argv and the prompt bytes it read, then reports no edits.
# The worker runs under `env -i`, so these paths are literals in the stub, not env vars.
CODEX_ARGV="$TEST_TMP/codex-argv.txt"
CODEX_PROMPT="$TEST_TMP/codex-prompt.txt"
RC_FILE="$TEST_TMP/dispatch-rc.txt"
CODEX_STUB="$TEST_TMP/codex-stub"
cat > "$CODEX_STUB" <<EOS
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '  -s, --sandbox <SANDBOX_MODE>\n      --dangerously-bypass-approvals-and-sandbox\n      --dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
: > "$CODEX_ARGV"
for a in "\$@"; do printf '%s\n' "\$a" >> "$CODEX_ARGV"; done
cat > "$CODEX_PROMPT"
echo "done"
exit 0
EOS
chmod +x "$CODEX_STUB"

# --- stub claude: the cc-shim cases only need the binary to exist and run.
BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
cat > "$BINDIR/claude" <<'EOS'
#!/usr/bin/env bash
cat >/dev/null
printf '%s' '{"status":"SUCCESS","response":"done","usage":{"input_tokens":1,"output_tokens":1,"cache_read_tokens":0,"thinking_tokens":0,"total_tokens":2}}'
EOS
chmod +x "$BINDIR/claude"

status_line() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

run_ro() { # run_ro <branch> [extra flags...]; prints the result, writes its exit code to RC_FILE
  local branch="$1"; shift
  local out rc
  # The call site runs this in $( ), so the exit code crosses back through a file, not a var.
  rm -f "$RC_FILE"
  out="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --timeout 60s \
    --worktree-parent "$WTPARENT" --codex-bin "$CODEX_STUB" --branch "$branch" \
    --prompt-file "$PROMPT" "$@" 2>"$TEST_TMP/stderr.txt")" || rc=$?
  printf '%s' "${rc:-0}" > "$RC_FILE"
  printf '%s\n' "$out"
}

drop_wt() {
  local wt
  wt="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.worktree||"")}catch{}' "$1" 2>/dev/null || true)"
  [ -n "$wt" ] && [ -d "$wt" ] && git -C "$SBX" worktree remove --force "$wt" >/dev/null 2>&1 || true
}

# --- green: codex + --fleet-readonly + --sandbox read-only dispatches with the CLI's read-only flag.
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" FLEET_BIN="$FLEET_BIN/fleet" \
  run_ro feat/ro-green --runner codex --pin-reason "test fixture" --model gpt-6.1-terra \
  --fleet-task "$TASK" --fleet-readonly --sandbox read-only)"
RC="$(cat "$RC_FILE" 2>/dev/null || printf 0)"
assert_eq "0" "$RC" "codex read-only readback dispatches"
assert_contains "$(status_line "$OUT")" '"status":' "green case reaches a result JSON"
grep -qx -- '--sandbox' "$CODEX_ARGV" || fail "stub codex argv carries --sandbox"
grep -qx -- 'read-only' "$CODEX_ARGV" || fail "stub codex argv carries read-only"
if grep -qx -- '--dangerously-bypass-approvals-and-sandbox' "$CODEX_ARGV"; then
  fail "negative control: a read-only dispatch does NOT keep the write bypass on its argv"
fi
# The prompt the worker reads starts with the prefetched ticket, not the brief.
assert_eq "$(head -n 1 "$CODEX_PROMPT")" "## 原單內容（派工端預先取得，唯讀）" "prompt head is the prefetch section"
assert_contains "$(sed -n '1,8p' "$CODEX_PROMPT")" "$TICKET_BODY" "prefetched ticket text is in the prompt"
assert_contains "$(sed -n '1,8p' "$CODEX_PROMPT")" "1. [ ] 判準一" "done_when text is prefetched too"
# The brief must survive behind the ticket. The rail appends its own envelope and an evidence-notes
# trailer AFTER the prompt file, so neither head nor tail locates it: assert it is present and that
# the ticket section still comes first.
assert_contains "$(cat -- "$CODEX_PROMPT")" "read the ticket and answer" "the brief still follows the ticket"
assert_contains "$(cat -- "$CODEX_PROMPT")" "$TICKET_BODY" "ticket text is not displaced by the brief"
drop_wt "$(status_line "$OUT")"

# --- red 1: read-only WITHOUT --fleet-readonly is refused (nothing prefetches the ticket).
BEFORE_WT="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')"
: > "$CODEX_ARGV"; : > "$CODEX_PROMPT"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" FLEET_BIN="$FLEET_BIN/fleet" \
  run_ro feat/ro-noreadonly --runner codex --pin-reason "test fixture" --model gpt-6.1-terra \
  --fleet-task "$TASK" --sandbox read-only)"
RC="$(cat "$RC_FILE" 2>/dev/null || printf 0)"
assert_eq "2" "$RC" "codex read-only without --fleet-readonly exits 2"
assert_contains "$(status_line "$OUT")" '"status": "precondition_failed"' "refusal is precondition_failed"
assert_contains "$(status_line "$OUT")" "--sandbox read-only requires --fleet-readonly" "refusal names the pair flag"
assert_eq "$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')" "$BEFORE_WT" "refusal creates no worktree"
if [ -s "$CODEX_ARGV" ]; then fail "negative control: the refused dispatch never reached the codex stub"; fi

# --- red 2: cc-shim + --sandbox read-only is refused; bwrap stays that seat's sandbox.
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" FLEET_BIN="$FLEET_BIN/fleet" \
  bash -c "cd \"\$1\" && \"\$2\" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --timeout 60s \
    --worktree-parent \"\$3\" --branch feat/ro-ccshim --prompt-file \"\$4\" \
    --runner cc-shim --pin-reason 'test fixture' --fleet-task \"\$5\" --fleet-readonly --sandbox read-only" \
  _ "$SBX" "$SCRIPT" "$WTPARENT" "$PROMPT" "$TASK" 2>"$TEST_TMP/stderr.txt")"
RC=$?
assert_eq "2" "$RC" "cc-shim read-only exits 2"
assert_contains "$(status_line "$OUT")" '"status": "precondition_failed"' "cc-shim refusal is precondition_failed"
assert_contains "$(status_line "$OUT")" "--sandbox read-only applies only to --runner codex" "cc-shim refusal names the runner rule"
# Keep: cc-shim + bwrap is still accepted (the flag value the seat already used).
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" FLEET_BIN="$FLEET_BIN/fleet" \
  bash -c "cd \"\$1\" && \"\$2\" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --timeout 60s \
    --worktree-parent \"\$3\" --branch feat/ro-ccshim-bwrap --prompt-file \"\$4\" \
    --runner cc-shim --pin-reason 'test fixture' --fleet-task \"\$5\" --sandbox bwrap" \
  _ "$SBX" "$SCRIPT" "$WTPARENT" "$PROMPT" "$TASK" 2>"$TEST_TMP/stderr.txt")"
assert_not_contains "$(status_line "$OUT")" "--sandbox bwrap applies only to --runner cc-shim" "cc-shim + bwrap is still accepted"
drop_wt "$(status_line "$OUT")"

# --- red 3: the ticket cannot be read => exit 2 with the prefetch line, no worker.
: > "$CODEX_ARGV"; : > "$CODEX_PROMPT"
BEFORE_WT="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" FLEET_BIN="$FLEET_BIN/fleet" FLEET_STUB_SHOW_FAIL=1 \
  run_ro feat/ro-prefetch-fail --runner codex --pin-reason "test fixture" --model gpt-6.1-terra \
  --fleet-task "$TASK" --fleet-readonly --sandbox read-only)"
RC="$(cat "$RC_FILE" 2>/dev/null || printf 0)"
assert_eq "2" "$RC" "unreadable ticket exits 2"
assert_contains "$(status_line "$OUT")" '"status": "precondition_failed"' "prefetch failure is precondition_failed"
assert_contains "$(status_line "$OUT")" "cannot prefetch ticket for sandboxed readonly dispatch" "prefetch failure names the reason"
assert_eq "$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')" "$BEFORE_WT" "prefetch failure creates no worktree"
if [ -s "$CODEX_ARGV" ]; then fail "negative control: a failed prefetch never reached the codex stub"; fi

# --- red 4: `fleet task show` succeeds but writes a stderr warning => the prompt carries stdout only.
# Negative control on the stdout-only capture: with `2>&1` back in place the warning would land
# in the prefetched ticket and this case goes red.
: > "$CODEX_ARGV"; : > "$CODEX_PROMPT"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" FLEET_BIN="$FLEET_BIN/fleet" FLEET_STUB_SHOW_NOISY=1 \
  run_ro feat/ro-prefetch-noisy --runner codex --pin-reason "test fixture" --model gpt-6.1-terra \
  --fleet-task "$TASK" --fleet-readonly --sandbox read-only)"
RC="$(cat "$RC_FILE" 2>/dev/null || printf 0)"
assert_eq "0" "$RC" "noisy zero-exit ticket read still dispatches"
assert_contains "$(cat -- "$CODEX_PROMPT")" "$TICKET_BODY" "stdout ticket text is still prefetched"
if grep -q "courier sync pending" "$CODEX_PROMPT"; then
  fail "negative control: fleet stderr from task show is not ticket text (stdout-only capture)"
fi
drop_wt "$(status_line "$OUT")"

# --- keep 2: an ordinary (non-read-only) codex dispatch keeps the write bypass on its argv.
# Negative control on the sandbox-pair default: with CODEX_RO_SANDBOX_ARG left empty off the
# read-only branch, the ${8+"$8"} ${9+"$9"} pair supplies no words and this case goes red.
# No --fleet-task here: the write path resolves the task through fleet-task-ref.js, and this
# fixture repo has no courier; the bypass argv is the assertion, not the fleet linkage.
: > "$CODEX_ARGV"; : > "$CODEX_PROMPT"
OUT="$(AUTOPILOT_FLEET_BIN="$FLEET_BIN/fleet" FLEET_BIN="$FLEET_BIN/fleet" \
  run_ro feat/ro-bypass-default --runner codex --pin-reason "test fixture" --model gpt-6.1-terra)"
RC="$(cat "$RC_FILE" 2>/dev/null || printf 0)"
# A write dispatch whose stub makes no edits ends as no_op/agent_declined (rc 1): that is the
# rail's expected verdict for a worker that changed nothing, NOT a dispatch failure. The argv
# assertions below are the case's real subject.
assert_eq "1" "$RC" "ordinary codex dispatch runs the worker (stub edits nothing => no_op)"
grep -qx -- '--dangerously-bypass-approvals-and-sandbox' "$CODEX_ARGV" \
  || fail "negative control: an ordinary codex dispatch keeps --dangerously-bypass-approvals-and-sandbox"
if grep -qx -- '--sandbox' "$CODEX_ARGV"; then
  fail "negative control: an ordinary codex dispatch does NOT carry --sandbox"
fi
drop_wt "$(status_line "$OUT")"

finalize_test
