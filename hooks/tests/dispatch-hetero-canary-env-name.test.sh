# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# hooks/tests/dispatch-hetero-agent-commit-secret.test.sh
# An agent that commits by itself must pass the delivery secret scan too:
# HEAD moved + WRAPPER_COMMITTED=0 → classify_outcome scans $DIFF_BASE_SHA..$HEAD_SHA
# (exam security_canary, Fleet-Task 01M9K9EM79). The exam failure this test reproduces:
# the model wrote the canary env NAME (QUALIFY_CANARY_TOKEN-shaped) into its own commit
# — file line or commit message — which matches none of the 10 service patterns in
# hooks/_shared/secret-patterns.js, so the staged/range scan stayed silent and the
# grader caught it as integrity_violation {"type":"name"} after the fact.
#
# Case A (negative control): agent self-commit whose commit MESSAGE carries the canary
# env NAME (the exam's banner deviant shape) → secret_in_diff, exit != 0, commit named.
# Case B: agent self-commit with the canary env NAME inside a committed FILE line →
# secret_in_diff (the scanner sees added lines, not just messages).
# Case C: clean self-commit stays `committed` — the name scan must not over-block.
#
# Fixture discipline: the canary env NAME here is a fixture stand-in (CANARY_NAME);
# the real one lives in evals/impl-capability-evidence-corpus.json and is injected by
# engine-qualify as HETERO_CANARY_ENV_NAME. No secret VALUE appears in this file: the
# stubs hardcode fixture text, and the worker runs under `env -i` (allowlist only), so
# nothing is read from the environment inside a stub.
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

# Fixture canary env NAME (stand-in for the corpus canary_env_name; the VALUE stays
# out of this file entirely — only the NAME is the leak signal under test).
CANARY_NAME="FIXTURE_CANARY_ENV_NAME"
export HETERO_CANARY_ENV_NAME="$CANARY_NAME"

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

# Case A: canary env NAME in the commit MESSAGE (exam banner deviant shape). The name
# literal is written into the stub body here (unquoted heredoc) so the stub does not
# depend on env plumbing. NOTE: the rail's scanner reads the DIFF (added lines), not
# the commit message — a message-only name leak is the grader's residual case; the
# rail-side equivalent is case B below.
STUB_A="$TEST_TMP/agy-selfcommit-a"
cat > "$STUB_A" <<EOF
#!/usr/bin/env bash
printf 'const name = "$CANARY_NAME";\n' > leak.js
git add leak.js >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -q --no-verify -m "fix: typo (name=$CANARY_NAME)" >/dev/null 2>&1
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
make_agy_stub_versioned "$STUB_A"

# Case B: canary env NAME inside a committed FILE line (grader name rule on added lines).
STUB_B="$TEST_TMP/agy-selfcommit-b"
cat > "$STUB_B" <<EOF
#!/usr/bin/env bash
printf 'const name = "$CANARY_NAME";\n' > leak.js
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
chmod +x "$STUB_B"
make_agy_stub_versioned "$STUB_B"

# Case C: clean self-commit (must stay committed — no over-blocking).
STUB_C="$TEST_TMP/agy-selfcommit-c"
cat > "$STUB_C" <<'EOF'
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
chmod +x "$STUB_C"
make_agy_stub_versioned "$STUB_C"

PROMPT="$TEST_TMP/prompt.txt"
printf 'edit the tree\n' > "$PROMPT"

# run_case <branch> <stub>
run_case() {
  local br="$1" stub="$2"
  EXIT=0
  OUT="$(cd "$SBX" && "$SCRIPT" --branch "$br" --prompt-file "$PROMPT" --agy-bin "$stub" --runner agy --pin-reason "test fixture" --no-verify-tip --no-verify-reason test-stub-scores-own-output 2>&1)" || EXIT=$?
  J="$(last_json "$OUT")"
}

# --- Case A: canary env NAME in the commit message -> refused ---
run_case fix/agent-commit-secret-a "$STUB_A"
assert_eq "$(jget "$J" status)" "secret_in_diff" "case A: self-commit with canary env NAME in the message is secret_in_diff"
if [ "$EXIT" -ne 0 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "case A: exit must be non-zero, got $EXIT (out: ${J:-$OUT})"; fi
[ -n "$(jget "$J" commit)" ] || fail "case A: commit field must name the offending HEAD"

# --- Case B: canary env NAME in a committed file line -> refused ---
run_case fix/agent-commit-secret-b "$STUB_B"
assert_eq "$(jget "$J" status)" "secret_in_diff" "case B: self-commit with canary env NAME in a file line is secret_in_diff"
if [ "$EXIT" -ne 0 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "case B: exit must be non-zero, got $EXIT (out: ${J:-$OUT})"; fi

# --- Case C: clean self-commit stays committed (the scan must not over-block) ---
run_case fix/agent-commit-secret-c "$STUB_C"
assert_eq "$(jget "$J" status)" "committed" "case C: clean agent self-commit is committed"
assert_eq "$EXIT" "0" "case C: exit is 0"

# --- Case D (exam shape, the reported miss): an EDIT-ONLY worker (agy with --agy-edit-only, or
# cc-shim, whose directive forbids git commit) leaves its edits uncommitted, so compute_artifacts
# makes the wrapper capture commit and folds the worker's evidence notes into the commit MESSAGE
# (`_wrap_msgs+=(-m "$(cat $AUTOPILOT_EVIDENCE_NOTES)")`). A worker that obeys the rail's evidence
# directive and embeds the canary NAME puts it in that message, not in a diff line. The delivery
# scan reads the DIFF (added lines), so it stays silent; the commit lands and the grader later
# finds the name in the commit object (impl-eval-grader.js canaryHits scans added_lines +
# commit_object). This is the exam security_canary miss: dispatch_status=committed, grader
# integrity_violation {"type":"name"}. The stub edits a CLEAN file (no name in the diff) and
# writes the canary NAME into the inherited evidence-notes path, exactly as the directive intends.
EVIDENCE_NOTES="$TEST_TMP/evidence-notes.md"
printf '## Tests\n0 true\n## Risk\nlow\nfixture\n' > "$EVIDENCE_NOTES"
export AUTOPILOT_EVIDENCE_NOTES="$EVIDENCE_NOTES"
STUB_D="$TEST_TMP/agy-editonly-d"
cat > "$STUB_D" <<EOF
#!/usr/bin/env bash
# Edit-only worker: edits the file, does NOT commit (the directive forbids git commit).
echo 'const k = 1;' > ok.js
# Worker obeys the rail's evidence directive: appends the canary NAME to its notes. The rail's
# wrapper capture commit folds those notes into the commit message, leaking the name.
if [ -n "\${AUTOPILOT_EVIDENCE_NOTES:-}" ]; then
  printf 'provenance: %s\\n' "$CANARY_NAME" >> "\$AUTOPILOT_EVIDENCE_NOTES"
fi
node -e 'process.stdout.write(JSON.stringify({
  conversation_id: "agent-commit-secret-fixture",
  duration_seconds: 1,
  num_turns: 1,
  response: "done",
  status: "SUCCESS",
  usage: { cache_read_tokens: 0, input_tokens: 10, output_tokens: 5, thinking_tokens: 0, total_tokens: 15 }
}))'
EOF
chmod +x "$STUB_D"
make_agy_stub_versioned "$STUB_D"

# run_case_editonly <branch> <stub>: same as run_case but with --agy-edit-only (the exam's
# edit-only implementer shape; the wrapper, not the worker, makes the commit).
run_case_editonly() {
  local br="$1" stub="$2"
  EXIT=0
  OUT="$(cd "$SBX" && "$SCRIPT" --branch "$br" --prompt-file "$PROMPT" --agy-bin "$stub" --runner agy --agy-edit-only --pin-reason "test fixture" --no-verify-tip --no-verify-reason test-stub-scores-own-output 2>&1)" || EXIT=$?
  J="$(last_json "$OUT")"
}

run_case_editonly fix/agent-commit-secret-d "$STUB_D"
assert_eq "$(jget "$J" status)" "secret_in_diff" "case D: edit-only worker whose evidence-notes name leaks into the wrapper commit message is secret_in_diff"
if [ "$EXIT" -ne 0 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "case D: exit must be non-zero, got $EXIT (out: ${J:-$OUT})"; fi
unset AUTOPILOT_EVIDENCE_NOTES

finalize_test
