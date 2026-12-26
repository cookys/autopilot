# fast-gate: full-only (three end-to-end dispatches + one TERM mid-run; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱（the rail's sandbox preflight needs the host namespace），同 dispatch-detach-functions.test.sh
#!/usr/bin/env bash
# dispatch-hetero-scaffold-reap.test.sh — no dispatch exit path may leave a
# dispatch-hetero-scaffold-prompt-* temp in the temp root (Fleet-Task 01MAEJYRZ78J2R6PKNBTW3730B).
#
# The tier-envelope temp used to be reaped only by abort_dispatch (signals), never by the
# normal EXIT cleanup, and the detach state file never carried it — so foreground completions
# and background (detached) runs piled it up in the temp root. Now:
#   (a) foreground completion: the EXIT cleanup reaps it
#   (b) background detach: the temp crosses in the state file, the parent clears its own
#       reference at spawn, and the child (the real consumer) deletes it once its own prompt
#       copy exists — the engine must have read the COMPLETE brief (envelope + task lines)
#   (c) failure: stub exit 3 still lands in the EXIT cleanup → reaped
#   (d) TERM mid-run: abort_dispatch reaps it (pre-existing) — pinned so it stays that way
export AUTOPILOT_STRIKE_WRITER=off
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH CODEX_HOME 2>/dev/null || true
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.codex"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
LEDGER_SH="$REPO_ROOT/scripts/run-ledger.sh"

# --- sandbox git repo (never touch the real repo) ---
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base

PROMPT="$TEST_TMP/prompt.txt"
printf 'create ok.txt\n' > "$PROMPT"

# The temp root lib.sh exports: every dispatch-hetero-scaffold-prompt-* lands here.
TMPROOT="$TMPDIR"
scaffold_temps() { find "$TMPROOT" -maxdepth 1 -name 'dispatch-hetero-scaffold-prompt-*' 2>/dev/null | wc -l | tr -d ' '; }

# --- codex stub: eats the brief from stdin, records it, then commits or exits N ---
# Records what the ENGINE actually received so (b) can prove the complete task book arrived
# (original brief line + the tier-envelope header). With SCAFFOLD_BLOCK=1 it waits for the go
# file so the TERM case kills a dispatch that is definitively mid-run. The stub's own exit
# code is baked in at creation (the worker env is not a channel the test relies on).
CAP="$TEST_TMP/capture"
mkdir -p "$CAP"
mk_stub() { # <path> <exit-code>
  cat > "$1" <<EOS
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
mkdir -p "$CAP"
cat > "$CAP/prompt.\$\$.txt"
printf 'started\n' > "$CAP/started.\$\$.txt"
if [ -n "\${SCAFFOLD_BLOCK:-}" ]; then
  i=0
  while [ ! -f "$CAP/go" ] && [ "\$i" -lt 300 ]; do sleep 0.2; i=\$((i + 1)); done
fi
if [ "$2" = "0" ]; then
  echo ok > ok.txt
  git add ok.txt
  git -c user.email=t@t -c user.name=t commit -q -m "stub: detached codex commit"
fi
exit $2
EOS
  chmod +x "$1"
}
STUB="$TEST_TMP/codex-ok"
mk_stub "$STUB" 0
STUB_FAIL="$TEST_TMP/codex-3"
mk_stub "$STUB_FAIL" 3

# run_dispatch <run-id> [extras...] — one end-to-end dispatch in the sandbox; the caller's
# DISPATCH_DETACH=0 forces the foreground path.
run_dispatch() { # <run-id> [extras...]
  local run_id="$1"; shift
  local ledger="$TEST_TMP/$run_id/ledger.jsonl"
  mkdir -p "$TEST_TMP/$run_id"
  bash "$LEDGER_SH" init --ledger "$ledger" >/dev/null
  rm -f "$CAP"/prompt.*.txt "$CAP"/started.*.txt
  (
    cd "$SBX" && DISPATCH_HEARTBEAT_SECS=1 bash "$SCRIPT" \
      --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch "feat/$run_id" --prompt-file "$PROMPT" \
      --runner codex --model gpt-5.3-codex-spark --codex-bin "$STUB" \
      --ledger "$ledger" --run-id "$run_id" --stage implement \
      --scaffold-tier T2 "$@"
  ) > "$TEST_TMP/$run_id.out" 2> "$TEST_TMP/$run_id.err"
}

assert_full_brief_arrived() { # <tag>
  local tag="$1" cap_file body
  cap_file="$(ls "$CAP"/prompt.*.txt 2>/dev/null | head -1)"
  if [ -z "$cap_file" ]; then fail "$tag: the engine stub never received a brief"; return; fi
  body="$(cat "$cap_file")"
  assert_contains "$body" "create ok.txt" "$tag: the engine read the original task lines"
  assert_contains "$body" "=== SCAFFOLD ENVELOPE (tier" "$tag: the engine read the complete envelope-augmented brief"
}

# ── (a) foreground completion ────────────────────────────────────────────────
DISPATCH_DETACH=0 run_dispatch scaffold-fg
RC_A=$?
assert_eq "0" "$RC_A" "foreground: dispatch exits 0"
assert_eq "0" "$(scaffold_temps)" "foreground: no dispatch-hetero-scaffold-prompt-* left in the temp root"
assert_full_brief_arrived "foreground"

# ── (b) background (detach is the default with ledger coords) ────────────────
run_dispatch scaffold-bg
RC_B=$?
assert_eq "0" "$RC_B" "background: dispatch exits 0 (parent relays the child's exit)"
assert_eq "0" "$(scaffold_temps)" "background: the detached child reaped the envelope temp"
assert_full_brief_arrived "background"

# ── (c) failure (stub exits 3 without committing) ────────────────────────────
run_dispatch scaffold-fail --codex-bin "$STUB_FAIL"
RC_C=$?
assert_neq "0" "$RC_C" "failure: stub exit 3 relays a nonzero exit"
assert_eq "0" "$(scaffold_temps)" "failure: no dispatch-hetero-scaffold-prompt-* left in the temp root"

# ── (d) TERM mid-run (foreground; the stub blocks until released) ────────────
LEDGER_D="$TEST_TMP/scaffold-term/ledger.jsonl"
mkdir -p "$TEST_TMP/scaffold-term"
bash "$LEDGER_SH" init --ledger "$LEDGER_D" >/dev/null
rm -f "$CAP"/prompt.*.txt "$CAP"/started.*.txt "$CAP/go"
(
  cd "$SBX" && exec env DISPATCH_HEARTBEAT_SECS=1 SCAFFOLD_BLOCK=1 bash "$SCRIPT" \
    --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch "feat/scaffold-term" --prompt-file "$PROMPT" \
    --runner codex --model gpt-5.3-codex-spark --codex-bin "$STUB" \
    --ledger "$LEDGER_D" --run-id scaffold-term --stage implement \
    --scaffold-tier T2
) > "$TEST_TMP/scaffold-term.out" 2> "$TEST_TMP/scaffold-term.err" &
DISPATCH_PID=$!
# Wait until the engine is verifiably running (scaffold temp long since created), then TERM.
_term_i=0
while [ -z "$(ls "$CAP"/started.*.txt 2>/dev/null)" ] && [ "$_term_i" -lt 150 ]; do
  sleep 0.2; _term_i=$((_term_i + 1))
done
kill -TERM "$DISPATCH_PID" 2>/dev/null
wait "$DISPATCH_PID"; RC_D=$?
assert_neq "0" "$RC_D" "term: the interrupted dispatch exits nonzero"
printf 'go\n' > "$CAP/go" # release the blocked engine stub so nothing straggles
sleep 1
assert_eq "0" "$(scaffold_temps)" "term: no dispatch-hetero-scaffold-prompt-* left in the temp root"

# Worktree hygiene: reap what the rounds left registered under the sandbox repo.
git -C "$SBX" worktree prune 2>/dev/null || true

finalize_test
