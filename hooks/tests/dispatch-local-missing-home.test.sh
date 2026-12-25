#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# dispatch-local-missing-home.test.sh — end to end with a fake home and a fake
# gateway (stub engine on PATH, loopback base URL, no real gateway): a home
# WITHOUT ~/.claude still dispatches and the engine receives the task
# (Fleet-Task 01MAMFMJ6FAQAPX0EK9VZ8AKZS). Under --sandbox bwrap the worker
# additionally cannot read a secret parked in ~/.claude or behind a symlinked
# ~/.claude — the mask is applied at the resolved target, and the missing path
# case no longer aborts the dispatch at bwrap setup.
#
#   case A (no bwrap needed): cc-shim, no sandbox, home without .claude -> dispatch
#                             exits 0 and the stub engine ran.
#   case B1 (bwrap)         : home without .claude -> committed, stub ran.
#   case B2 (bwrap)         : .claude holds a secret -> worker cannot read it.
#   case B3 (bwrap)         : .claude is a live symlink to a secret dir -> the
#                             dispatch succeeds (pre-fix the bwrap argv carried the
#                             symlink path as a mount destination and aborted) and
#                             the worker cannot read the target's secret.
#   case B4 (bwrap)         : .claude is a symlink to a NON-EXISTENT target -> the
#                             dispatch commits and the run never creates the target.
#
# Evidence channel (why the stub writes into the worktree): under bwrap the root
# is ro-bind /, so the worker's only durable writable space is the worktree
# itself (the dispatch scratch is reaped after the run). The stub writes its
# marker and mask probe as worktree-relative files, and the rail's host-side
# round commit (git add -A) carries them onto the branch; the suite reads them
# back with git show — the same channel dispatch-hetero-local-lane-auth.test.sh
# uses (worktree-relative probe, git show readback). The pre-fix red: the stub
# wrote a host-path marker under the read-only root (silently EROFS), so the
# marker never appeared and the leak probe — written outside the repo — read
# back empty instead of EMPTY.
#
# HOME is always a mktemp sandbox; the real ~/.claude is never touched.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export AUTOPILOT_LIVE_DIR="$(mktemp -d -p /dev/shm autopilot-test-dlmh-XXXXXX 2>/dev/null || mktemp -d autopilot-test-dlmh-XXXXXX)"
trap 'rm -rf "$AUTOPILOT_LIVE_DIR"; cleanup_test_tmp' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export AUTOPILOT_SETTLE_MS=0
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# The fake gateway: a loopback discard port. The stub engine never dials it.
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="fixture-not-a-real-token"
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH \
  CLAUDE_CODE_SESSION_ID AUTOPILOT_SESSION_ID AUTOPILOT_PARENT_SESSION_ID \
  XDG_RUNTIME_DIR 2>/dev/null || true

GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
WTPARENT="$TEST_TMP/wts"; mkdir -p "$WTPARENT"   # outside every repo
PROMPT="$TEST_TMP/prompt.txt"; echo "say ok" > "$PROMPT"

BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
SENTINEL="$TEST_TMP/claude-spawned"
cat > "$BINDIR/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
# The worktree (cwd) is the only durable writable place for the worker: under
# bwrap the root is ro-bind / (worktree + reaped dispatch scratch only), so a
# host-path write there is EROFS. The committed copies below are the evidence;
# the host-path sentinel still lands for the non-sandbox case.
echo spawned > claude-spawned
{ echo spawned > "$SENTINEL"; } 2>/dev/null || true
echo edited >> sandbox-edit.txt
# Mask probe: can the worker read the fake home's Claude config content?
if c="\$(cat "\$HOME/.claude/secret.txt" 2>/dev/null)"; then
  printf '%s' "\$c" > leak-probe.txt
else
  echo EMPTY > leak-probe.txt
fi
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$BINDIR/claude"

dispatch_stderr_tail() { # <label>: last 20 lines of the dispatch stderr (diagnostic on failure)
  printf 'dispatch stderr tail (last 20 lines) — %s:\n' "$1" >&2
  tail -n 20 "$TEST_TMP/stderr" 2>/dev/null >&2
  printf -- '-- end dispatch stderr --\n' >&2
}

run_case() { # run_case <branch> [extra args...] -> OUT + RC
  local branch="$1"; shift
  RC=0
  OUT="$(cd "$SBX" && timeout 120 env -u REPO_ROOT -u CONSUMING_REPO_ROOT PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" \
    --model MiniMax-M3 --prompt-file "$PROMPT" --context-window off --branch "$branch" \
    --worktree-parent "$WTPARENT" "$@" 2>"$TEST_TMP/stderr")" || RC=$?
  # A non-zero dispatch prints its stderr tail: whether the worker was ever
  # started (pre-worker abort) or how the sandbox died.
  [ "$RC" -eq 0 ] || dispatch_stderr_tail "dispatch rc=$RC branch=$branch"
}

result_json() {
  node -e '
const s = require("fs").readFileSync(0, "utf8");
let best = "";
for (const line of s.split("\n")) {
  const t = line.trim();
  if (!t.startsWith("{")) continue;
  try { const o = JSON.parse(t); if (o && typeof o === "object" && !Array.isArray(o) && "status" in o) best = t; } catch {}
}
if (best === "") process.exit(3);
process.stdout.write(best);
'
}
status_of() { printf '%s' "$OUT" | result_json | node -e '
const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
process.stdout.write(o.status === undefined ? "<absent>" : String(o.status));
'; }
assert_dispatch_ok() { # <label> [branch]
  # With a branch (the bwrap cases) the "stub ran" proof is the COMMITTED marker:
  # inside the sandbox the host scratch is read-only, so the host-path sentinel
  # is never written there. Without a branch (case A) the host-path sentinel is used.
  local label="$1" branch="${2:-}"
  assert_eq "$RC" "0" "$label: dispatch exits 0"
  assert_eq "$(status_of)" "committed" "$label: round commits"
  if [ -n "$branch" ]; then
    assert_eq "$(git -C "$SBX" show "$branch:claude-spawned" 2>/dev/null)" "spawned" "$label: stub engine received the task (committed marker)"
  else
    assert_file_exists "$SENTINEL" "$label: stub engine received the task"
  fi
}

# --- case A: no sandbox, home without .claude (runs on every host) -----------
rm -f "$SENTINEL"
A_HOME="$TEST_TMP/a-home"; mkdir -p "$A_HOME"
OUT_HOME_SAVED="$HOME"
export HOME="$A_HOME"
run_case feat/a-missing-home
export HOME="$OUT_HOME_SAVED"
assert_dispatch_ok "case A (no sandbox, no .claude)"

# --- bwrap cases: skipped when namespaces are unavailable --------------------
if command -v bwrap >/dev/null 2>&1 && bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then

  # B1: home without .claude, sandbox on — the reported incident shape.
  rm -f "$SENTINEL"
  B1_HOME="$TEST_TMP/b1-home"; mkdir -p "$B1_HOME"
  export HOME="$B1_HOME"
  run_case feat/b1-missing-home --sandbox bwrap
  export HOME="$OUT_HOME_SAVED"
  __case_fails=${#__TEST_FAIL_MSGS[@]}
  assert_dispatch_ok "case B1 (bwrap, no .claude)" feat/b1-missing-home
  assert_eq "$(git -C "$SBX" show "feat/b1-missing-home:leak-probe.txt" 2>/dev/null)" "EMPTY" "case B1: nothing to read at .claude"
  if [ "${#__TEST_FAIL_MSGS[@]}" -gt "$__case_fails" ]; then dispatch_stderr_tail "case B1 (bwrap, no .claude)"; fi

  # B2: .claude holds a secret — the worker must not read its content.
  rm -f "$SENTINEL"
  B2_HOME="$TEST_TMP/b2-home"; mkdir -p "$B2_HOME/.claude"
  printf 'CANARY_B2_SECRET_9817\n' > "$B2_HOME/.claude/secret.txt"
  export HOME="$B2_HOME"
  run_case feat/b2-masked --sandbox bwrap
  export HOME="$OUT_HOME_SAVED"
  __case_fails=${#__TEST_FAIL_MSGS[@]}
  assert_dispatch_ok "case B2 (bwrap, .claude with a secret)" feat/b2-masked
  assert_eq "$(git -C "$SBX" show "feat/b2-masked:leak-probe.txt" 2>/dev/null)" "EMPTY" "case B2: the worker cannot read the .claude secret"
  if [ "${#__TEST_FAIL_MSGS[@]}" -gt "$__case_fails" ]; then dispatch_stderr_tail "case B2 (bwrap, .claude with a secret)"; fi

  # B3: .claude is a live symlink to a secret dir — the pre-fix dispatch died in
  # bwrap setup ("Can't bind mount"); now it commits and the secret stays masked.
  rm -f "$SENTINEL"
  B3_HOME="$TEST_TMP/b3-home"; mkdir -p "$B3_HOME/target-dir"
  printf 'CANARY_B3_SECRET_2713\n' > "$B3_HOME/target-dir/secret.txt"
  ln -s "$B3_HOME/target-dir" "$B3_HOME/.claude"
  export HOME="$B3_HOME"
  run_case feat/b3-symlinked --sandbox bwrap
  export HOME="$OUT_HOME_SAVED"
  __case_fails=${#__TEST_FAIL_MSGS[@]}
  assert_dispatch_ok "case B3 (bwrap, symlinked .claude)" feat/b3-symlinked
  assert_eq "$(git -C "$SBX" show "feat/b3-symlinked:leak-probe.txt" 2>/dev/null)" "EMPTY" "case B3: the worker cannot read the symlink target's secret"
  if [ "${#__TEST_FAIL_MSGS[@]}" -gt "$__case_fails" ]; then dispatch_stderr_tail "case B3 (bwrap, symlinked .claude)"; fi

  # B4: .claude is a symlink to a target that does NOT exist (dangling) — the
  # pre-fix mask logic resolved the target as a mount destination and the bwrap
  # setup aborted; now the dispatch commits (the stub marker is read back from
  # the commit, like every branch case) and the run never creates the missing
  # target.
  rm -f "$SENTINEL"
  B4_HOME="$TEST_TMP/b4-home"; mkdir -p "$B4_HOME"
  B4_TARGET="$B4_HOME/.claude-dangling-target"
  ln -s "$B4_TARGET" "$B4_HOME/.claude"
  export HOME="$B4_HOME"
  run_case feat/b4-dangling --sandbox bwrap
  export HOME="$OUT_HOME_SAVED"
  __case_fails=${#__TEST_FAIL_MSGS[@]}
  assert_dispatch_ok "case B4 (bwrap, dangling .claude symlink)" feat/b4-dangling
  assert_eq "$(git -C "$SBX" show "feat/b4-dangling:leak-probe.txt" 2>/dev/null)" "EMPTY" "case B4: the worker cannot read the missing target's secret"
  assert_file_absent "$B4_TARGET" "case B4: the missing symlink target was never created by the dispatch"
  if [ "${#__TEST_FAIL_MSGS[@]}" -gt "$__case_fails" ]; then dispatch_stderr_tail "case B4 (bwrap, dangling .claude symlink)"; fi
else
  echo "SKIP [dispatch-local-missing-home] bwrap cases cannot run on this host (host rerun covers B1-B4)"
fi

finalize_test
