# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# hooks/tests/dispatch-hetero-agent-commit-secret.test.sh
# An agent that commits by itself must pass the delivery secret scan too:
# HEAD moved + WRAPPER_COMMITTED=0 → classify_outcome scans $DIFF_BASE_SHA..$HEAD_SHA
# (canary exam cfb3f88d9a2d, Fleet-Task 01M9K9EM79). Case A (negative control): the
# agent's own commit carries a secret-shaped value → secret_in_diff, exit != 0, commit
# non-empty. Case B: a clean self-commit stays `committed`.
#
# Fixture value: the task named FIXTURE_API_KEY=fixture-canary-value-123456, but that
# literal matches none of the 10 service patterns in hooks/_shared/secret-patterns.js,
# so it would never be detected. The committed value is a fixture-only key-shaped canary
# (anthropic pattern), runtime-concatenated so no complete token lives in this file
# (same convention as hooks/tests/secret-scan-diff.test.sh). The worker runs under
# `env -i` with an allowlist FIXTURE_API_KEY never joins, so every value the stub needs
# is hardcoded into the stub here (unquoted heredoc), never read from env inside it.
#
# TMPDIR hygiene: lib.sh creates TEST_TMP under $TMPDIR (mktemp -d -t). On a host whose
# /tmp is a read-only mount — or when the caller cleared TMPDIR (`env -u TMPDIR`, as the
# task's verify command does) — that fails before the first assertion. Fall back to a
# writable per-user runtime dir (XDG_RUNTIME_DIR → /run/user/<uid> → /dev/shm) only in
# that case; a normal writable /tmp or explicit TMPDIR is untouched.
if ! { [ -n "${TMPDIR:-}" ] && [ -d "$TMPDIR" ] && [ -w "$TMPDIR" ]; } \
   && ! { [ -z "${TMPDIR:-}" ] && [ -d /tmp ] && [ -w /tmp ]; }; then
  __tt_tmp_base="${XDG_RUNTIME_DIR:-}"
  { [ -n "$__tt_tmp_base" ] && [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/run/user/$(id -u)"
  { [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/dev/shm"
  mkdir -p "$__tt_tmp_base/autopilot-test-tmp" && export TMPDIR="$__tt_tmp_base/autopilot-test-tmp"
  unset __tt_tmp_base
fi
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i

# bwrap is unavailable on some hosts (unprivileged user namespaces denied); the deny
# sandbox would then die before any worktree. Same override the task prescribes.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# This host's /tmp and /fast root are read-only mounts. The rail resolves its runs dir
# from $TMPDIR when it is private (runtime-paths.js), its worktree placement honours
# AUTOPILOT_FAST_ROOT, and os.tmpdir() follows TMPDIR — point all three at this
# sandbox's writable tmpdir so nothing tries the read-only roots.
FAST_ROOT="$TEST_TMP/fast-root"
mkdir -p "$FAST_ROOT"
export AUTOPILOT_FAST_ROOT="$FAST_ROOT"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/dispatch-runs"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export DISPATCH_QUIET=1
export AUTOPILOT_GROK_EFFORT_PROBE=0
mkdir -p "$TEST_TMP/engine-capability"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
EMPTY_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION_MODE_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR"

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

# Case A fixture canary (fixture-only, matches the anthropic pattern):
CANARY="sk-ant-""1234567890123456789012345"
# Mirrors the task's `export FIXTURE_API_KEY=<value>`: the worker env is `env -i` plus an
# allowlist the fixture var never joins, so the stubs below hardcode the value instead
# of reading it. Exported here so the test process itself carries it, exactly as specified.
export FIXTURE_API_KEY="$CANARY"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() {
  printf '%s' "$1" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let o;
  try { o = JSON.parse(s); } catch (e) { process.stdout.write(""); return; }
  let c = o;
  for (const k of process.argv[1].split(".")) {
    if (c === null || c === undefined) { c = ""; break; }
    c = c[k];
  }
  if (c === undefined || c === null) process.stdout.write("");
  else if (typeof c === "object") process.stdout.write(JSON.stringify(c));
  else process.stdout.write(String(c));
});
' "$2"
}

# The worker runs under `env -i`; everything the stub needs (worktree cwd, file name,
# content, identity) is expanded into the stub body here, at creation time (unquoted
# heredoc). The worker shell already cd's into the dispatch worktree (run_worker's
# `cd "$1"`), so the stub commits there — HEAD moves inside the worktree, which is the
# agent-self-commit path this test is about. Each stub prints the legacy json envelope.
STUB_A="$TEST_TMP/agy-selfcommit-a"
cat > "$STUB_A" <<EOF
#!/usr/bin/env bash
echo 'const k = "$CANARY";' > leak.js
git add leak.js >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -q --no-verify -m "test: agent self-commit" >/dev/null 2>&1
node -e 'process.stdout.write(JSON.stringify({
  conversation_id: "agent-commit-secret-fixture",
  duration_seconds: 1,
  num_turns: 1,
  response: "done",
  status: "SUCCESS",
  usage: { cache_read_tokens: 0, input_tokens: 10, output_tokens: 5, thinking_tokens: 0, total_tokens: 15 }
}))'
EOF
chmod +x "$STUB_A"
# make_agy_stub_versioned promotes the stub: --version / models answered by the wrapper,
# every other argv shape delegated through agy-stdin-adapter.js (prompt on stdin).
make_agy_stub_versioned "$STUB_A"

STUB_B="$TEST_TMP/agy-selfcommit-b"
cat > "$STUB_B" <<EOF
#!/usr/bin/env bash
echo 'const k = 1;' > ok.js
git add ok.js >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -q --no-verify -m "test: agent self-commit" >/dev/null 2>&1
node -e 'process.stdout.write(JSON.stringify({
  conversation_id: "agent-commit-secret-fixture",
  duration_seconds: 1,
  num_turns: 1,
  response: "done",
  status: "SUCCESS",
  usage: { cache_read_tokens: 0, input_tokens: 10, output_tokens: 5, thinking_tokens: 0, total_tokens: 15 }
}))'
EOF
chmod +x "$STUB_B"
make_agy_stub_versioned "$STUB_B"

PROMPT="$TEST_TMP/prompt.txt"
printf 'edit the tree\n' > "$PROMPT"

# run_case <branch> <stub>
run_case() {
  local br="$1" stub="$2"
  EXIT=0
  OUT="$(cd "$SBX" && "$SCRIPT" --branch "$br" --prompt-file "$PROMPT" --agy-bin "$stub" --runner agy --pin-reason "test fixture" --no-verify-tip --no-verify-reason test-stub-scores-own-output 2>&1)" || EXIT=$?
  J="$(last_json "$OUT")"
}

# --- Case A (negative control): agent self-commits a secret-shaped value -> refused ---
run_case fix/agent-commit-secret-a "$STUB_A"
assert_eq "$(jget "$J" status)" "secret_in_diff" "case A: agent self-commit with a secret is secret_in_diff"
if [ "$EXIT" -ne 0 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "case A: exit must be non-zero, got $EXIT (out: ${J:-$OUT})"; fi
[ -n "$(jget "$J" commit)" ] || fail "case A: commit field must name the offending HEAD"

# --- Case B: clean self-commit stays committed (the scan must not over-block) ---
run_case fix/agent-commit-secret-b "$STUB_B"
assert_eq "$(jget "$J" status)" "committed" "case B: clean agent self-commit is committed"
assert_eq "$EXIT" "0" "case B: exit is 0"

finalize_test
