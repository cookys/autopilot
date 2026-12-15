#!/usr/bin/env bash
# dispatch-hetero-sandbox-notmux.test.sh — the bwrap sandbox sees no tmux socket and
# carries no tmux session variables (Fleet-Task 01VWEA6WY1P8HSH38FYJ5222):
#   Part 1 (static, no bwrap): the top-level unset line, the SANDBOX_ARGV socket-dir
#     tmpfs + --unsetenv trio (argv extracted from sandbox_setup), the env-allowlist
#     belt + absence of the trio from WORKER_ENV_ALLOWLIST_BASE, the exec-env -u belts,
#     the nonclaude-home-deny prefix coverage, and the codex plugin mirror identity.
#   Part 2 (behavioral, real bwrap): a worker child under --sandbox bwrap sees
#     TMUX/TMUX_PANE/TMUX_TMPDIR empty even when the host exports all three,
#     /tmp/tmux-<uid> is empty inside, and a fake tmux server's socket under that dir
#     is unreachable from the same argv.
#   Part 3 (mutants): with the --unsetenv line removed (a) goes red; with the socket-dir
#     tmpfs line removed (c) goes red.
# tmux safety: this suite NEVER runs tmux without -S. The fake server uses a unique
# socket under /tmp/tmux-<uid>/<own-mark>/sock; the suite creates only its own files
# there and removes only its own files. Other sessions' sockets are never touched.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
MIRROR_SCRIPT="$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-hetero.sh"
DENY_LIB="$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
MIRROR_DENY_LIB="$REPO_ROOT/platforms/codex/plugin/scripts/lib/nonclaude-home-deny.sh"
UID_NUM="$(id -u)"
TMUX_DIR="/tmp/tmux-$UID_NUM"

# --- Part 0: codex plugin mirrors stay byte-identical ---
cmp -s "$SCRIPT" "$MIRROR_SCRIPT"
assert_eq "$?" "0" "codex plugin mirror matches scripts/dispatch-hetero.sh"
cmp -s "$DENY_LIB" "$MIRROR_DENY_LIB"
assert_eq "$?" "0" "codex plugin mirror matches scripts/lib/nonclaude-home-deny.sh"

# --- Part 1: static guards (no bwrap needed) ---
# 1a. exactly one top-level unset line, before any child, sandbox argv or state is built.
n="$(grep -cx 'unset TMUX TMUX_PANE TMUX_TMPDIR' "$SCRIPT")"
assert_eq "$n" "1" "exactly one 'unset TMUX TMUX_PANE TMUX_TMPDIR' line in dispatch-hetero.sh"
assert_neq "$n" "0" "top-level unset line exists (must not vanish)"

# 1b. SANDBOX_ARGV masks the socket dir and unsets the trio (extracted argv, cursor-sandbox-bind style).
FNS="$TEST_TMP/notmux-fns.sh"
: > "$FNS"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$FNS"
done
grep -q '^sandbox_setup() {' "$FNS" || fail "could not extract sandbox_setup"

FAKE_HOME="$TEST_TMP/fake-home"
WT_DIR="$TEST_TMP/wt-notmux"
mkdir -p "$FAKE_HOME" "$WT_DIR"

argv_for() { # argv_for <out-file> <tmux_tmpdir-or-empty>
  local out="$1" ttd="${2:-}"
  (
    export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
    if [ -n "$ttd" ]; then export TMUX_TMPDIR="$ttd"; else unset TMUX_TMPDIR; fi
    . "$FNS"
    sandbox_setup || exit 9
    printf '%s\n' "${SANDBOX_ARGV[@]}"
    rm -rf "$SANDBOX_TMP"
  ) > "$out"
}

ARGV_DEF="$TEST_TMP/argv-def.txt"
argv_for "$ARGV_DEF" "" || fail "sandbox_setup (default) failed"
assert_contains "$(paste -sd' ' "$ARGV_DEF")" "--tmpfs $TMUX_DIR" \
  "SANDBOX_ARGV masks the default socket dir with --tmpfs $TMUX_DIR"
assert_contains "$(paste -sd' ' "$ARGV_DEF")" "--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR" \
  "SANDBOX_ARGV carries the --unsetenv trio"

# 1c. TMUX_TMPDIR, when a carrier sets one, gets its own tmpfs overlay.
TTD="$TEST_TMP/fake-tmux-tmpdir"
mkdir -p "$TTD"
ARGV_TTD="$TEST_TMP/argv-ttd.txt"
argv_for "$ARGV_TTD" "$TTD" || fail "sandbox_setup (TMUX_TMPDIR set) failed"
assert_contains "$(paste -sd' ' "$ARGV_TTD")" "--tmpfs $TTD" \
  "SANDBOX_ARGV masks a caller-set TMUX_TMPDIR with its own --tmpfs"

# 1d. env allowlist belt: a stray tmux entry never reaches WORKER_ENV_ARGS, and the
# skip case exists in worker_env_build.
ENV_FNS="$TEST_TMP/notmux-env-fns.sh"
: > "$ENV_FNS"
awk -v f="worker_env_build" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$ENV_FNS"
grep -q '^worker_env_build() {' "$ENV_FNS" || fail "could not extract worker_env_build"
assert_contains "$(cat "$ENV_FNS")" 'case "$_var" in TMUX|TMUX_PANE|TMUX_TMPDIR) continue ;; esac' \
  "worker_env_build carries the tmux-skip belt"
ENV_OUT="$(
  (
    export TMUX="0,host-notmux,99" TMUX_PANE="%99" TMUX_TMPDIR="$TTD"
    . "$ENV_FNS"
    WORKER_ENV_ALLOWLIST_BASE=(PATH TMUX TMUX_PANE TMUX_TMPDIR)
    worker_env_build
    printf '%s\n' "${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"}"
  )
)"
assert_not_contains "$ENV_OUT" "TMUX=" "worker_env_build drops a stray TMUX entry"
assert_not_contains "$ENV_OUT" "TMUX_PANE=" "worker_env_build drops a stray TMUX_PANE entry"
assert_not_contains "$ENV_OUT" "TMUX_TMPDIR=" "worker_env_build drops a stray TMUX_TMPDIR entry"
assert_contains "$ENV_OUT" "PATH=" "worker_env_build still forwards a normal allowlist entry"

# 1e. exec-env belts: the codex (x2) and cc-shim (x1) launch lines strip the trio.
n="$(grep -c 'exec env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR' "$SCRIPT")"
assert_eq "$n" "3" "three exec-env launch lines strip the tmux trio (codex x2, cc-shim x1)"

# 1f. nonclaude-home-deny prefix: both bwrap branches mask the socket dir, and the
# bwrap argv carries the unsetenv trio (that path bypasses the env allowlist).
n="$(grep -c -- '--tmpfs "/tmp/tmux-$(id -u)"' "$DENY_LIB")"
assert_eq "$n" "2" "nonclaude-home-deny prefix masks the socket dir in both branches"
assert_contains "$(cat "$DENY_LIB")" \
  'NONCLAUDE_HOME_DENY_BWRAP_ARGS+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)' \
  "nonclaude-home-deny bwrap argv carries the unsetenv trio"

# --- Part 2: behavioral (real bwrap). Skip with reason when bwrap is missing or
# user namespaces are impossible; Part 1 above already ran.
if ! command -v bwrap >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] bwrap not installed: behavioral cases (a)-(c) and mutant (d) are skipped, not passed"
  finalize_test
  exit 0
fi
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] bwrap cannot create a namespace on this host: behavioral cases (a)-(c) and mutant (d) are skipped, not passed"
  finalize_test
  exit 0
fi

# Fake-server setup for case (c). Safety: tmux is only ever run WITH -S pointing at
# this suite's own socket path; only this suite's own files are created/removed.
TMUX_BIN="$(command -v tmux 2>/dev/null || true)"
if [ -z "$TMUX_BIN" ]; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] tmux not installed: case (c) fake-socket coverage is skipped, not passed"
  finalize_test
  exit 0
fi
OWN_MARK="notmux-$$-$(date +%s)"
OWN_DIR="$TMUX_DIR/$OWN_MARK"
OWN_SOCK="$OWN_DIR/sock"
OWN_DIR_CREATED=0
if ! mkdir -p "$OWN_DIR" 2>/dev/null; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] cannot create $OWN_DIR: case (c) fake-socket coverage is skipped, not passed"
  finalize_test
  exit 0
fi
OWN_DIR_CREATED=1
tmux_own_cleanup() {
  # Kill ONLY this suite's own fake server, with the same -S. Never a bare tmux call.
  "$TMUX_BIN" -S "$OWN_SOCK" kill-server >/dev/null 2>&1 || true
  rm -f -- "$OWN_SOCK"
  if [ "$OWN_DIR_CREATED" = 1 ]; then rmdir -- "$OWN_DIR" >/dev/null 2>&1 || true; fi
}
trap tmux_own_cleanup EXIT
if ! "$TMUX_BIN" -S "$OWN_SOCK" new-session -d -s notmux-fake >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] fake tmux server did not start: case (c) is skipped, not passed"
  finalize_test
  exit 0
fi

# --- dispatch fixture (same shape as dispatch-hetero-sandbox-hide Part 3) ---
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nprobe tmux isolation\n' > "$PROMPT"
WTS="$TEST_TMP/wts"; mkdir -p "$WTS"

# The stub claude runs INSIDE the sandbox and writes its findings into the worktree;
# the dispatch commits them, so the test reads them back with git show.
CLAUDE_STUB="$TEST_TMP/claude-stub-bin"
mkdir -p "$CLAUDE_STUB"
cat > "$CLAUDE_STUB/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
{
  printf 'TMUX:[%s]\n' "\${TMUX-}"
  printf 'TMUX_PANE:[%s]\n' "\${TMUX_PANE-}"
  printf 'TMUX_TMPDIR:[%s]\n' "\${TMUX_TMPDIR-}"
  if ls -A -- "$TMUX_DIR" >/dev/null 2>&1; then echo "LS_OK:$TMUX_DIR"; else echo "LS_FAIL:$TMUX_DIR"; fi
} > notmux-probe.txt 2>/dev/null || echo "PROBE_FAIL" > notmux-probe.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$CLAUDE_STUB/claude"

run_probe() { # run_probe <tag> <script>
  local tag="$1" script="$2"
  local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag" rc=0
  # The host exports all three vars; a correct rail strips them before the sandbox.
  (cd "$SBX" && timeout 90 env PATH="$CLAUDE_STUB:$PATH" HOME="$FAKE_HOME" \
      TMUX="$OWN_SOCK,0,hostfake" TMUX_PANE="%99" TMUX_TMPDIR="$TTD" \
      AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
      AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$tag" \
      "$script" --no-verify-tip --no-campaign --runner cc-shim --pin-reason "test fixture" \
      --model mini --endpoint qwen_local --sandbox bwrap --worktree-parent "$WTS" \
      --prompt-file "$PROMPT" --context-window off --branch "feat/notmux-$tag" \
      >"$out" 2>"$err" < /dev/null) || rc=$?
  PROBE_RC="$rc"
  PROBE_ERR="$(cat "$err" 2>/dev/null || true)"
}
probe_text() { # probe_text <branch> -> worktree file content
  git -C "$SBX" show "$1:notmux-probe.txt" 2>/dev/null || true
}

run_probe fixed "$SCRIPT"
PROBE="$(probe_text "feat/notmux-fixed")"
assert_eq "$PROBE_RC" "0" "fixed: cc-shim bwrap dispatch exits 0 (stderr=$(printf '%s' "$PROBE_ERR" | tail -c 200))"
assert_contains "$PROBE" "TMUX:[]" "(a) sandboxed child sees no TMUX even though the host exported it"
assert_contains "$PROBE" "TMUX_PANE:[]" "(a) sandboxed child sees no TMUX_PANE even though the host exported it"
assert_contains "$PROBE" "TMUX_TMPDIR:[]" "sandboxed child sees no TMUX_TMPDIR"
# (b) the socket dir is an empty tmpfs inside: ls succeeds but lists nothing.
if printf '%s' "$PROBE" | grep -q '^LS_OK:'; then
  if printf '%s' "$PROBE" | grep -q "LS_OK:$TMUX_DIR"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "(b) sandbox ls reported an unexpected dir: $(printf '%s' "$PROBE" | grep '^LS_' | head -1)"
  fi
else
  fail "(b) sandboxed ls of $TMUX_DIR failed (expected an empty tmpfs listing)"
fi
assert_not_contains "$PROBE" "$OWN_MARK" "(b) host socket-dir content ($OWN_MARK) is not visible inside the sandbox"

# (c) with the same argv shape, a fake server's socket under that dir is unreachable.
SOCK_SEEN=1
if bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs "$TMUX_DIR" -- \
    sh -c "ls -A -- '$OWN_DIR'" 2>/dev/null | grep -q '^sock$'; then SOCK_SEEN=0; fi
assert_eq "$SOCK_SEEN" "1" "(c) inside the masked argv the fake socket file is not listed"

# --- Part 3: mutants — remove the fix, (a) and (c) must go red ---
# 3a. drop the SANDBOX_ARGV --unsetenv trio -> the child keeps TMUX/TMUX_PANE (a red).
MUT_A="$TEST_TMP/mut-unsetenv"
make_pre_tree "$MUT_A"
rm -f "$MUT_A/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$MUT_A/scripts/dispatch-hetero.sh" \
  '/^  SANDBOX_ARGV+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)$/d' \
  || fail "mutant anchor (SANDBOX_ARGV unsetenv line) did not match"
chmod +x "$MUT_A/scripts/dispatch-hetero.sh"
run_probe mut-unsetenv "$MUT_A/scripts/dispatch-hetero.sh"
PROBE_A="$(probe_text "feat/notmux-mut-unsetenv")"
if printf '%s' "$PROBE_A" | grep -q '^TMUX:\[' && ! printf '%s' "$PROBE_A" | grep -q '^TMUX:\[\]'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "mutant (no --unsetenv) should leak TMUX into the child; got: $(printf '%s' "$PROBE_A" | tr '\n' ' ' | head -c 200)"
fi

# 3b. drop the socket-dir tmpfs -> the host socket dir content is visible (c red).
MUT_C="$TEST_TMP/mut-tmpfs"
make_pre_tree "$MUT_C"
rm -f "$MUT_C/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$MUT_C/scripts/dispatch-hetero.sh" \
  '/^    --tmpfs "\/tmp\/tmux-\$(id -u)"$/d' \
  || fail "mutant anchor (socket-dir tmpfs line) did not match"
chmod +x "$MUT_C/scripts/dispatch-hetero.sh"
run_probe mut-tmpfs "$MUT_C/scripts/dispatch-hetero.sh"
PROBE_C="$(probe_text "feat/notmux-mut-tmpfs")"
assert_contains "$PROBE_C" "$OWN_MARK" "mutant (no socket-dir tmpfs): host socket-dir content visible inside (c red)"

# Same mutant argv shape, direct check: without the tmpfs the fake socket is reachable.
SOCK_SEEN=1
if bwrap --ro-bind / / --dev /dev --proc /proc -- \
    sh -c "ls -A -- '$OWN_DIR'" 2>/dev/null | grep -q '^sock$'; then SOCK_SEEN=0; fi
assert_eq "$SOCK_SEEN" "0" "mutant (no tmpfs): unmasked argv lists the fake socket file (c control)"

finalize_test