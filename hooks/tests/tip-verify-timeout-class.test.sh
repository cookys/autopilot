#!/usr/bin/env bash
# tip-verify-timeout-class: a tip-verify TIMEOUT is its own outcome class, and a
# repo's `## Tip Verify Command` section outranks `## Test Command`.
#
# A full-suite tip verify (`make courier-test` and friends) queues behind every
# other dispatch and regularly runs past --verify-timeout. The work was already
# delivered — commit, clean tree, agent exit 0 — so that timeout used to be
# recorded verify_failed with exit 3 and the delivered commit read as a failure.
# It is now verify_timeout: exit 0, error_category environment, commit and
# worktree kept, and ticket-run still moves to review. A command that really
# FAILS keeps the old verify_failed / exit 3 (case b, the negative control: this
# suite must go red if the timeout class swallows a real failure).
#
# Fleet-Task 01M9K9EM79K96S5PTNVZQ6WQER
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

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export DISPATCH_QUIET=1
export AUTOPILOT_GROK_EFFORT_PROBE=0
mkdir -p "$TEST_TMP/engine-capability"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
EMPTY_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION_MODE_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR"
unset AUTOPILOT_TIP_VERIFY_REQUIRE AUTOPILOT_TIP_VERIFY_GRACE_FILE

# The bwrap Claude-home deny probe fails closed where user namespaces are
# blocked; the documented override keeps the fixture runnable there (same knob
# dispatch-hetero-tip-verify-host-skip.test.sh and agy-worktree-git-test.test.sh
# use). Without it every case below refuses before the worker starts.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# The Fleet-Task gate fails closed without a task id. A fixture id plus the
# lib.sh FLEET_BIN (a missing binary) makes the open-state probe "unavailable"
# and the gate fail open, like the shed/kimi suites.
export AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

# Stub engine: answers the version/models probes, and for the stream-json run
# commits one file and prints the legacy envelope (make_agy_stub_versioned puts
# lib/agy-stdin-adapter.js in front, which hands the stub a `-p <prompt>` argv). The commit and
# the envelope both happen in that branch: AGY_FIXTURE_HELPER-style env
# does not survive the worker's env -i allowlist (same fixture shape as
# dispatch-hetero-tip-verify-host-skip.test.sh).
MARKER="$TEST_TMP/stub-ran"
STUB="$TEST_TMP/agy-commit"
cat > "$STUB" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then
  printf '1.1.10\n'
  exit 0
fi
if [ "\${1:-}" = "models" ]; then
  printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'
  exit 0
fi
case " \$* " in
  *" -p "*)
    echo ran > "$MARKER"
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "test: tip"
    printf '%s\n' '{"conversation_id":"fixture","duration_seconds":1,"num_turns":1,"response":"self-report: all green","status":"SUCCESS","usage":{"cache_read_tokens":0,"input_tokens":1,"output_tokens":1,"thinking_tokens":0,"total_tokens":2}}'
    exit 0
    ;;
esac
exit 1
EOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"

PROMPT_PLAIN="$TEST_TMP/prompt-plain.txt"
printf 'edit the tree\n' > "$PROMPT_PLAIN"

# A verify command that outlives --verify-timeout: the rail kills it with GNU
# timeout (exit 124), which the helper records as tip_verify status "timeout".
SLOW_VERIFY="sleep 20"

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

# run_case <branch> [extra args...] — prompt is $CASE_PROMPT (default plain).
run_case() {
  local br="$1"; shift
  local prompt="${CASE_PROMPT:-$PROMPT_PLAIN}"
  EXIT=0
  OUT="$(cd "$SBX" && "$SCRIPT" --branch "$br" --prompt-file "$prompt" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" "$@" 2>&1)" || EXIT=$?
  J="$(last_json "$OUT")"
}

# ---------------------------------------------------------------------------
# (a) A tip verify that times out is verify_timeout, exit 0, and the commit stays.
# ---------------------------------------------------------------------------
rm -f "$MARKER"
run_case tv-timeout --verify-cmd "$SLOW_VERIFY" --verify-timeout 2
assert_eq "$EXIT" "0" "timeout exits 0"
assert_eq "$(jget "$J" status)" "verify_timeout" "timeout status verify_timeout"
assert_eq "$(jget "$J" error_category)" "environment" "timeout error_category environment"
assert_eq "$(jget "$J" tip_verify.status)" "timeout" "timeout tip_verify.status timeout"
TIP="$(git -C "$SBX" rev-parse refs/heads/tv-timeout)"
assert_eq "$(jget "$J" commit)" "$TIP" "timeout keeps the commit on the branch"
assert_eq "$(jget "$J" tip_verify.commit)" "$TIP" "timeout records the tip it verified"
assert_neq "$(jget "$J" worktree)" "" "timeout keeps the worktree path"
assert_file_exists "$MARKER" "timeout: runner stub ran"
assert_neq "$(jget "$J" status)" "verify_failed" "timeout is not verify_failed"
assert_neq "$(jget "$J" status)" "committed" "timeout is not scored committed"

# ---------------------------------------------------------------------------
# (b) NEGATIVE CONTROL: a tip verify that really fails is still verify_failed / 3.
#     If the timeout class swallowed real failures this case goes red. The command
#     must be red only on the tip (ok.txt exists only there): a base-red command
#     now classifies verify_inconclusive, not verify_failed.
# ---------------------------------------------------------------------------
rm -f "$MARKER"
run_case tv-timeout-real-fail --verify-cmd 'test ! -f ok.txt' --verify-timeout 20
assert_eq "$EXIT" "3" "real failure still exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "real failure status verify_failed"
assert_eq "$(jget "$J" tip_verify.status)" "fail" "real failure tip_verify.status fail"
assert_neq "$(jget "$J" status)" "verify_timeout" "a real failure is never verify_timeout"
assert_eq "$(jget "$J" error_category)" "" "a real failure carries no environment category"

# ---------------------------------------------------------------------------
# (b2) NEGATIVE CONTROL: one command fails and another times out. A real failure
# must win: verify_timeout (exit 0) may only mean nothing failed.
run_case tv-fail-and-timeout --verify-cmd 'false' --verify-cmd "$SLOW_VERIFY" --verify-timeout 2
assert_eq "$EXIT" "3" "fail plus timeout still exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "fail plus timeout is verify_failed"
assert_eq "$(jget "$J" tip_verify.status)" "fail" "fail plus timeout tip_verify.status fail"

# (c) `## Tip Verify Command` outranks `## Test Command`, and the command sees
#     the affected range: base sha, head sha, and one changed path per line.
# ---------------------------------------------------------------------------
SCOPE_DUMP="$TEST_TMP/tip-verify-scope.txt"
rm -f "$SCOPE_DUMP" "$MARKER"
mkdir -p "$SBX/.claude"
cat > "$SBX/.claude/quality-gate-config.md" <<EOF
# repo default

## Test Command

\`\`\`bash
false
\`\`\`

## Tip Verify Command

\`\`\`bash
bash "$TEST_TMP/dump-scope.sh"
\`\`\`
EOF
cat > "$TEST_TMP/dump-scope.sh" <<'EOF'
#!/usr/bin/env bash
{
  printf 'base=%s\n' "${AUTOPILOT_TIP_VERIFY_BASE:-}"
  printf 'head=%s\n' "${AUTOPILOT_TIP_VERIFY_HEAD:-}"
  printf 'changed_file=%s\n' "${AUTOPILOT_TIP_VERIFY_CHANGED_FILE:-}"
  if [ -n "${AUTOPILOT_TIP_VERIFY_CHANGED_FILE:-}" ] && [ -r "${AUTOPILOT_TIP_VERIFY_CHANGED_FILE}" ]; then
    cat "${AUTOPILOT_TIP_VERIFY_CHANGED_FILE}"
  else
    printf 'changed_file_unreadable\n'
  fi
} > "$SCOPE_DUMP_PATH"
exit 0
EOF
chmod +x "$TEST_TMP/dump-scope.sh"
export SCOPE_DUMP_PATH="$SCOPE_DUMP"

run_case tv-scoped
assert_eq "$EXIT" "0" "scoped repo config exits 0"
assert_eq "$(jget "$J" status)" "committed" "scoped repo config is committed"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "scoped repo config passes"
assert_eq "$(jget "$J" tip_verify.source)" "repo_config" "scoped repo config source"
# The manifest passes through mask-secrets.js, which masks a mktemp dir name whose random suffix looks
# high-entropy; compare against the same masking so the case does not depend on the suffix drawn.
EXPECT_CMD="$(node -e 'const m=require(process.argv[1]);process.stdout.write(m.maskSecrets(process.argv[2]))' "$REPO_ROOT/scripts/lib/mask-secrets.js" "bash \"$TEST_TMP/dump-scope.sh\"")"
assert_eq "$(jget "$J" tip_verify.commands.0.cmd)" "$EXPECT_CMD" "Tip Verify Command ran, not the Test Command fence"
assert_file_exists "$SCOPE_DUMP" "the scoped command saw its scope variables"
SCOPE_HEAD="$(git -C "$SBX" rev-parse refs/heads/tv-scoped)"
assert_contains "$(cat "$SCOPE_DUMP")" "head=$SCOPE_HEAD" "AUTOPILOT_TIP_VERIFY_HEAD is the committed tip"
assert_contains "$(cat "$SCOPE_DUMP")" "changed_file=$TEST_TMP/" "AUTOPILOT_TIP_VERIFY_CHANGED_FILE is a temp path"
# The commit changed exactly ok.txt over the base, so the changed-file list names it.
SCOPE_FILE="$(sed -n 's/^changed_file=//p' "$SCOPE_DUMP" | head -n 1)"
assert_file_exists "$SCOPE_FILE" "the changed-file list is readable after the run"
assert_contains "$(cat "$SCOPE_FILE")" "ok.txt" "the changed-file list names the file the worker committed"
BASE_SHA_TV="$(git -C "$SBX" rev-parse develop)"
assert_contains "$(cat "$SCOPE_DUMP")" "base=$BASE_SHA_TV" "AUTOPILOT_TIP_VERIFY_BASE is the diff base"

# A Tip Verify Command section that yields no command must not mask Test Command.
rm -f "$SCOPE_DUMP" "$MARKER"
cat > "$SBX/.claude/quality-gate-config.md" <<'EOF'
# repo default

## Tip Verify Command

prose only — not a command

## Test Command

```bash
true
```
EOF
run_case tv-scoped-empty
assert_eq "$EXIT" "0" "empty Tip Verify Command exits 0"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "empty Tip Verify Command falls back to Test Command"
assert_eq "$(jget "$J" tip_verify.commands.0.cmd)" "true" "fallback command is the Test Command fence"

# ---------------------------------------------------------------------------
# (d) The reader module itself: precedence and the untouched no-section path.
# ---------------------------------------------------------------------------
READER="$REPO_ROOT/scripts/lib/tip-verify-repo-default.js"
CFG_BOTH="$TEST_TMP/both.md"
CFG_TEST_ONLY="$TEST_TMP/test-only.md"
cat > "$CFG_BOTH" <<'EOF'
## Test Command

```bash
make courier-test
```

## Tip Verify Command

```bash
node scripts/affected-suites.js --fast --run
```
EOF
cat > "$CFG_TEST_ONLY" <<'EOF'
## Test Command

```bash
make courier-test
```
EOF
assert_eq "$(node "$READER" "$CFG_BOTH")" '["node scripts/affected-suites.js --fast --run"]' "reader prefers Tip Verify Command"
assert_eq "$(node "$READER" "$CFG_TEST_ONLY")" '["make courier-test"]' "reader is unchanged without a Tip Verify Command section"

# ---------------------------------------------------------------------------
# (e) ticket-run: verify_timeout with a commit still reaches review, and the
#     impl step records "verify_timeout" — neither ok nor impl_failed.
#     A real verify failure stays terminal impl_failed: the other half of the
#     negative control, one layer up.
#     ticket-run takes every external script from an env override
#     (TICKET_RUN_HETERO / _REVIEW / _SUITES), so the rail, the reviewer and
#     the suite runner are all stand-ins and no real dispatch or merge happens.
# ---------------------------------------------------------------------------
TR_REPO="$TEST_TMP/ticket-repo"
mkdir -p "$TR_REPO"
git -C "$TR_REPO" init -q -b develop
git -C "$TR_REPO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
git -C "$TR_REPO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "second commit on develop"
# The branch the fake rail "delivers": review reads the tip, tests check it out,
# and merge merges it — so it must be a real ref on a real commit.
git -C "$TR_REPO" -c user.email=t@t -c user.name=t checkout -q -b feat/tv
# ticket-run refuses to review an empty diff, so the delivered commit carries a file.
echo delivered > "$TR_REPO/delivered.txt"
git -C "$TR_REPO" add delivered.txt
git -C "$TR_REPO" -c user.email=t@t -c user.name=t commit -q -m "delivered work"
TR_TIP="$(git -C "$TR_REPO" rev-parse HEAD)"
git -C "$TR_REPO" checkout -q develop
TR_BASE="$(git -C "$TR_REPO" rev-parse develop)"
# ticket-run's merge step runs `pull --ff-only` on develop, which needs an upstream: give the fixture a
# local bare remote with develop pushed (same shape as ticket-run.test.sh make_repo).
TR_BARE="$TEST_TMP/ticket-bare.git"
git init -q --bare "$TR_BARE"
git -C "$TR_REPO" remote add origin "$TR_BARE"
git -C "$TR_REPO" push -q -u origin develop feat/tv

# A rail that prints one result document and stops. Its own exit code is the
# rail's, so a nonzero rail rc is observable too.
FAKE_RAIL="$TEST_TMP/fake-rail.sh"
cat > "$FAKE_RAIL" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$FAKE_RAIL_JSON"
exit "${FAKE_RAIL_RC:-0}"
EOF
chmod +x "$FAKE_RAIL"
REVIEW_STUB="$TEST_TMP/fake-review.sh"
cat > "$REVIEW_STUB" <<'EOF'
#!/usr/bin/env bash
# Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A (round 2, fail closed): the receipt must carry the
# reviewed tip or the merge refuses — echo the --head-sha argv the run handed us.
_prev=""
_head=""
for _a in "$@"; do
  if [ "$_prev" = "--head-sha" ]; then _head="$_a"; fi
  _prev="$_a"
done
printf '{"verdict":"SHIP-AS-IS","model":"fixture","head_sha":"%s"}\n' "$_head"
exit 0
EOF
chmod +x "$REVIEW_STUB"
SUITES_STUB="$TEST_TMP/fake-suites.js"
printf '%s\n' 'process.exit(0);' > "$SUITES_STUB"

TR_STATE="$TEST_TMP/ticket-run-out.json"
# run_ticket <rail-json> <rail-rc> — one ticket-run to the merge step.
run_ticket() {
  rm -f "$TR_STATE"
  EXIT=0
  # lib.sh points FLEET_BIN at a missing binary; a given ticket version skips the task show ask.
  OUT="$(AUTOPILOT_TICKET_VERSION=v1 TICKET_RUN_HETERO="$FAKE_RAIL" TICKET_RUN_REVIEW="$REVIEW_STUB" \
    TICKET_RUN_SUITES="$SUITES_STUB" FAKE_RAIL_JSON="$1" FAKE_RAIL_RC="${2:-0}" \
    bash "$REPO_ROOT/scripts/ticket-run.sh" --brief "$PROMPT_PLAIN" \
      --fleet-task 01ARZ3NDEKTSV4RRFFQ69G5FAV --branch feat/tv --base "$TR_BASE" \
      --repo-root "$TR_REPO" --out "$TR_STATE" --no-push --allow-merged 2>&1)" || EXIT=$?
  TR_JSON="$(cat "$TR_STATE" 2>/dev/null || true)"
}

# step_status <step> — the recorded status of one step in the terminal state.
step_status() {
  printf '%s' "$TR_JSON" | node -e '
    let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{
      let o;try{o=JSON.parse(s)}catch(e){process.stdout.write("");return}
      const st=(o.steps||[]).find(x=>x.step===process.argv[1]);
      process.stdout.write(st?String(st.status??""):"");
    });' "$1"
}

run_ticket "{\"status\":\"verify_timeout\",\"commit\":\"$TR_TIP\",\"tip_verify\":{\"status\":\"timeout\"}}"
assert_eq "$(step_status impl)" "verify_timeout" "ticket-run records the impl step verify_timeout"
assert_neq "$(step_status impl)" "impl_failed" "verify_timeout is not impl_failed"
assert_neq "$(step_status impl)" "ok" "verify_timeout is not ok"
assert_eq "$(step_status review)" "ok" "verify_timeout still reaches the review step"
assert_eq "$(jget "$TR_JSON" terminal)" "merged" "verify_timeout merges, not impl_failed"

# The negative control, one layer up: a rail that reports a real verify failure
# is terminal impl_failed and never reaches review.
run_ticket "{\"status\":\"verify_failed\",\"commit\":\"$TR_TIP\",\"tip_verify\":{\"status\":\"fail\"}}"
assert_eq "$(step_status impl)" "impl_failed" "a real verify failure is impl_failed"
assert_eq "$(step_status review)" "skipped" "a real verify failure skips review"
assert_eq "$(jget "$TR_JSON" terminal)" "impl_failed" "a real verify failure is terminal impl_failed"

# --- The verify environment lacks a program: tip and base stop on the same missing name.
# Every red command classifies env_error (scripts/lib/tip-verify-verdict.js), so the run is
# verify_env_error with exit 0 and the error carries the found-program line.
# One run, every shape. Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R, retyped 01MAVT43MVH272QAGS4G1MQ791.
run_case tvc-missing \
  --verify-cmd "echo 'run-tests: missing-dependency: batsx not installed (see README)' >&2; exit 3" \
  --verify-cmd "no-such-prog-batsx --run" \
  --verify-cmd "bash -c '/opt/no-such-dir/bin/batsx --version'" \
  --verify-cmd "ignored-probe || true; bash -c '/opt/no-such-dir/bin/after-bare'" \
  --verify-cmd "missing-runner || { rc=\$?; cat < ./reports/result.xml || true; exit \"\$rc\"; }" \
  --verify-cmd "'/opt/no such dir/bin/spaced'"
assert_eq "$EXIT" "0" "missing programs: exits 0"
assert_eq "$(jget "$J" status)" "verify_env_error" "missing programs: verify_env_error"
assert_contains "$(jget "$J" error)" "沒驗到：找不到程式：batsx" "missing programs: the error names the first command's missing program"
assert_eq "$(jget "$J" tip_verify.commands.1.baseline.missing_program)" "no-such-prog-batsx" "a single missing program is listed alone"
assert_eq "$(jget "$J" tip_verify.commands.3.baseline.missing_program)" "ignored-probe、/opt/no-such-dir/bin/after-bare" "an ignored probe and the path after it are both listed"
assert_eq "$(jget "$J" tip_verify.commands.4.baseline.missing_program)" "missing-runner、./reports/result.xml" "the runner stays listed next to a missing redirection target"
assert_eq "$(jget "$J" tip_verify.commands.5.baseline.missing_program)" "/opt/no such dir/bin/spaced" "a path with spaces is named whole"
# The same names in another order on the base, and two long paths that differ only at the end.
DEEP="/opt/$(printf 'deep%.0s' {1..60})"
run_case tvc-missing-same \
  --verify-cmd "if test -f ok.txt; then no-prog-b; no-prog-a; else no-prog-a; no-prog-b; fi" \
  --verify-cmd "bash -c '$DEEP/a; $DEEP/b'"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.missing_program)" "no-prog-b、no-prog-a" "the order on the base does not matter"
assert_eq "$(jget "$J" tip_verify.commands.1.baseline.missing_program)" "$DEEP/a、$DEEP/b" "long paths are listed whole"
# Negative controls. Commands 0-1: only the tip lacks it (the change broke it). 2: the words without
# rc 127. 3: really missing on both, and still not blamed while another command is red for real.
run_case tvc-missing-not \
  --verify-cmd "if test -f ok.txt; then no-such-prog-batsx; else true; fi" \
  --verify-cmd "if test -f ok.txt; then /opt/no-such-dir/bin/batsx; else true; fi" \
  --verify-cmd "/opt/no-such-dir/bin/batsx; exit 1" \
  --verify-cmd "no-such-prog-batsx"
assert_eq "$EXIT" "3" "not the environment: exits 3"
assert_not_contains "$(jget "$J" error)" "核對指令回報找不到" "not the environment: the error does not blame it"
for _i in 0 1 2; do
  assert_eq "$(jget "$J" "tip_verify.commands.$_i.baseline.missing_program")" "" "command $_i names no missing program"
done
assert_eq "$(jget "$J" tip_verify.commands.3.baseline.missing_program)" "no-such-prog-batsx" "command 3 names its missing program"

# --- The CLI refuses its own arguments at startup: no model ran, so it is not a question. Colour as
# a CLI prints it: an OSC title and a bare reset line (CRLF), then a red "error:".
STARTUP_LINE='error: invalid model selection (--model "x-1" --effort "high"): --effort is not supported for model "x-1"'
printf '#!/usr/bin/env bash\nprintf "\\033]0;agy\\007\\033[0m\\r\\n\\033[1;31merror:\\033[0m %%s\\n" %q >&2\nexit 1\n' "${STARTUP_LINE#error: }" > "$TEST_TMP/agy-colour"
printf '#!/usr/bin/env bash\nprintf "Which file?\\n%%s\\n" %q >&2\nexit 1\n' "$STARTUP_LINE" > "$TEST_TMP/agy-quotes-it"
chmod +x "$TEST_TMP/agy-colour" "$TEST_TMP/agy-quotes-it"
make_agy_stub_versioned "$TEST_TMP/agy-colour"
make_agy_stub_versioned "$TEST_TMP/agy-quotes-it"
STUB_KEEP="$STUB"
STUB="$TEST_TMP/agy-colour"; run_case tvc-startup-colour --no-verify-tip --no-verify-reason test-stub-scores-own-output
assert_eq "$(jget "$J" status)" "failure" "startup argument error is a failure, not a question"
assert_eq "$(jget "$J" error)" "$STARTUP_LINE" "startup argument error carries the CLI's own line, without colour codes"
STUB="$TEST_TMP/agy-quotes-it"; run_case tvc-startup-quoted --no-verify-tip --no-verify-reason test-stub-scores-own-output
assert_eq "$(jget "$J" status)" "question_suspected" "the same words after other output stay a question"
STUB="$STUB_KEEP"

finalize_test
