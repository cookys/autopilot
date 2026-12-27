# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
# dispatch-author-strict-roster — strict roster authorization gates test.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/dispatch-author.sh"
PROMPT="$TEST_TMP/prompt.txt"
printf '%s' "Write a verification plan." > "$PROMPT"

export SENTINEL="$TEST_TMP/sentinel_touched"
export AUTOPILOT_TEST_LIB="$REPO_ROOT/hooks/tests/lib.sh"
FAKE_RUNNER="$TEST_TMP/fake-runner"
cat <<'EOF' > "$FAKE_RUNNER"
#!/usr/bin/env bash
touch "$SENTINEL"
echo "OK-WRITTEN"
exit 0
EOF
chmod +x "$FAKE_RUNNER"

assert_precondition_failed() {
  local out="$1"
  local exit_code="$2"
  local error_needle="$3"
  local desc="$4"

  assert_eq "2" "$exit_code" "$desc: exit code 2"
  assert_contains "$out" '"status": "precondition_failed"' "$desc: status precondition_failed"
  assert_contains "$out" '"raw_log": null' "$desc: raw_log null"
  # The diagnostic may come from the JSON error (stdout) or from the resolver's
  # own stderr; OUT is stdout only (the JSON contract), ERR holds stderr.
  assert_contains "$out
${ERR:-}" "$error_needle" "$desc: semantic diagnostic contains '$error_needle'"

  assert_file_absent "$SENTINEL" "$desc: fake-runner sentinel was never created"
  rm -f "$SENTINEL"
}

# Case 1: strict mode rejects manually supplied --runner/--model/--effort/--endpoint
# even when a valid project roster exists. Include regression string "GPT-OSS 120B (Medium)"
# only as rejected input; it must never reach a runner.
CASE1_DIR="$TEST_TMP/case1"
mkdir -p "$CASE1_DIR/.claude"
cat <<EOF > "$CASE1_DIR/.claude/review-loop-config.md"
- override: verification_author | until 2099-01-01 | test fixture seat
- verification_author_present: true
- verification_author_engine: glm-5.2
- verification_author_runner: cc-shim
- verification_author_effort: high
- verification_author_endpoint: TESTEP
- override: implementer | until 2099-01-01 | test fixture seat
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
EOF

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --strict-roster --repo-root "$CASE1_DIR" --model "GPT-OSS 120B (Medium)" --prompt-file "$PROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_precondition_failed "$OUT" "$EXIT" "manual" "Case 1: manual model rejects"

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --strict-roster --repo-root "$CASE1_DIR" --runner cc-shim --prompt-file "$PROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_precondition_failed "$OUT" "$EXIT" "manual" "Case 1: manual runner rejects"

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --strict-roster --repo-root "$CASE1_DIR" --effort high --prompt-file "$PROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_precondition_failed "$OUT" "$EXIT" "manual" "Case 1: manual effort rejects"

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --strict-roster --repo-root "$CASE1_DIR" --endpoint TESTEP --prompt-file "$PROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_precondition_failed "$OUT" "$EXIT" "manual" "Case 1: manual endpoint rejects"

# Case 2: strict mode with a consuming repo lacking .claude/review-loop-config.md fails closed.
CASE2_DIR="$TEST_TMP/case2"
mkdir -p "$CASE2_DIR"

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 REVIEW_LOOP_CONFIG_OVERRIDE="$CASE1_DIR/.claude/review-loop-config.md" "$SCRIPT" --strict-roster --repo-root "$CASE2_DIR" --prompt-file "$PROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_precondition_failed "$OUT" "$EXIT" "config" "Case 2: lacking config fails closed"

# Case 3: project roster with verification_author_present:false and an empty tuple fails closed.
CASE3_DIR="$TEST_TMP/case3"
mkdir -p "$CASE3_DIR/.claude"
cat <<EOF > "$CASE3_DIR/.claude/review-loop-config.md"
- override: verification_author | until 2099-01-01 | test fixture seat
- verification_author_present: false
- verification_author_engine:
- verification_author_runner:
- verification_author_effort:
- verification_author_endpoint:
- override: implementer | until 2099-01-01 | test fixture seat
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
EOF

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --strict-roster --repo-root "$CASE3_DIR" --prompt-file "$PROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_precondition_failed "$OUT" "$EXIT" "present" "Case 3: present=false empty tuple fails closed"

# Case 4: present tuple whose author is the same OpenAI family as the Spark implementer fails closed.
CASE4_DIR="$TEST_TMP/case4"
mkdir -p "$CASE4_DIR/.claude"
cat <<EOF > "$CASE4_DIR/.claude/review-loop-config.md"
- override: verification_author | until 2099-01-01 | test fixture seat
- verification_author_present: true
- verification_author_engine: gpt-5.5
- verification_author_runner: cc-shim
- verification_author_effort: high
- verification_author_endpoint:
- override: implementer | until 2099-01-01 | test fixture seat
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
EOF

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --strict-roster --repo-root "$CASE4_DIR" --prompt-file "$PROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_precondition_failed "$OUT" "$EXIT" "family" "Case 4: same family fails closed"

# Case 5: present tuple with an unknown author family fails closed.
CASE5_DIR="$TEST_TMP/case5"
mkdir -p "$CASE5_DIR/.claude"
cat <<EOF > "$CASE5_DIR/.claude/review-loop-config.md"
- override: verification_author | until 2099-01-01 | test fixture seat
- verification_author_present: true
- verification_author_engine: unknown-spec-engine-name
- verification_author_runner: cc-shim
- verification_author_effort: high
- verification_author_endpoint:
- override: implementer | until 2099-01-01 | test fixture seat
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
EOF

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --strict-roster --repo-root "$CASE5_DIR" --prompt-file "$PROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_precondition_failed "$OUT" "$EXIT" "unknown" "Case 5: unknown family fails closed"

# Case 6: present=true but incomplete tuple (missing/empty runner) fails closed.
CASE6_DIR="$TEST_TMP/case6"
mkdir -p "$CASE6_DIR/.claude"
cat <<EOF > "$CASE6_DIR/.claude/review-loop-config.md"
- override: verification_author | until 2099-01-01 | test fixture seat
- verification_author_present: true
- verification_author_engine: glm-5.2
- verification_author_runner:
- verification_author_effort: high
- verification_author_endpoint:
- override: implementer | until 2099-01-01 | test fixture seat
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
EOF

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --strict-roster --repo-root "$CASE6_DIR" --prompt-file "$PROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_precondition_failed "$OUT" "$EXIT" "incomplete" "Case 6: incomplete tuple fails closed"

# Cases 7 and 8 dispatch non-Claude runners (grok / agy), so both go behind bwrap:
#   - case 7 via the Claude-home deny sandbox: scripts/lib/nonclaude-home-deny.sh:480
#     nonclaude_home_deny_prepare probes `bwrap --bind / / --dev-bind /dev /dev --proc /proc true`
#     and fails closed at :529 with error nonclaude_home_deny_bwrap_unavailable (exit 2);
#   - case 8 also via the agy containment wrapper scripts/dispatch-author.sh:2818, which puts the
#     runner behind `bwrap --ro-bind / / --unshare-pid --die-with-parent` unconditionally.
# On a host whose kernel refuses unprivileged user namespaces (this one: `bwrap --bind / / true`
# exits 1 "No permissions to create a new namespace") a real bwrap cannot start, so neither
# dispatch reaches its fake runner. That must not SKIP the cases: skipping turned the whole
# strict-roster grok/agy contract into a pass-by-absence. Instead install the same fake-bwrap
# seam hooks/tests/agy-usage-and-roster.test.sh:69 uses — sandbox flags are dropped and the
# command that follows them is exec'd, so every composition assertion below still runs against
# the real dispatch-author.sh resolution/argv. The one isolation property a pass-through
# cannot fake is case 8's host-sentinel write: the shim unsets SENTINEL only when the inner
# command is the isolated fake-agy-runner, so the `assert_file_absent` below still fails if
# the wrapper ever hands the runner a reachable host path. Installed only from here on, so
# cases 1-6 above keep exercising the unshimmed host.
mkdir -p "$TEST_TMP/fakebin"
cat > "$TEST_TMP/fakebin/bwrap" <<'EOS'
#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ro-bind|--bind|--dev-bind|--bind-src|--bind-dst|--symlink|--file|--dir) shift 3 ;;
    --dev|--proc|--tmpfs|--chdir|--unsetenv|--setenv|--perms|--uid|--gid|--group|--cap-add|--seccomp) shift 2 ;;
    --unshare-pid|--unshare-user|--unshare-net|--unshare-uts|--unshare-ipc|--unshare-cgroup|--die-with-parent|--new-session|--clearenv) shift ;;
    --) shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
[ "$#" -eq 0 ] && exit 0
case "$(basename "$1")" in
  fake-agy-runner) unset SENTINEL ;;
esac
exec "$@"
EOS
chmod +x "$TEST_TMP/fakebin/bwrap"
export PATH="$TEST_TMP/fakebin:$PATH"

# Case 7: an isolated tracked roster selects the Grok 4.5 verification author
# for the Spark implementer without allowing caller-supplied tuple flags.
CASE7_DIR="$TEST_TMP/case7"
mkdir -p "$CASE7_DIR/.claude"
cat <<'EOF' > "$CASE7_DIR/.claude/review-loop-config.md"
- override: verification_author | until 2099-01-01 | test fixture seat
- verification_author_present: true
- verification_author_engine: grok-4.5
- verification_author_runner: grok
- verification_author_effort: high
- verification_author_endpoint:
- override: implementer | until 2099-01-01 | test fixture seat
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
EOF

GROK_ARGS="$TEST_TMP/grok-args"
export GROK_ARGS
FAKE_GROK_RUNNER="$TEST_TMP/fake-grok-runner"
cat <<EOF > "$FAKE_GROK_RUNNER"
#!/usr/bin/env bash
$(declare -f read_fake_runner_prompt extract_autopilot_frame_markers print_autopilot_frame_markers)
printf '%s\\n' "\$@" > "\$GROK_ARGS"
touch "\$SENTINEL"
BODY="GROK-AUTHORED"
if MARKERS="\$(print_autopilot_frame_markers AUTOPILOT-AUTHOR "\$@")"; then
  BEGIN="\$(printf '%s\\n' "\$MARKERS" | sed -n '1p')"
  END="\$(printf '%s\\n' "\$MARKERS" | sed -n '2p')"
  printf '%s\\n%s\\n%s\\n' "\$BEGIN" "\$BODY" "\$END"
else
  printf '%s\\n' "\$BODY"
fi
EOF
chmod +x "$FAKE_GROK_RUNNER"

rm -f "$SENTINEL" "$GROK_ARGS"
OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --strict-roster --repo-root "$CASE7_DIR" --prompt-file "$PROMPT" --bin "$FAKE_GROK_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_eq "0" "$EXIT" "Case 7: tracked Grok roster succeeds"
assert_contains "$OUT" '"status": "authored"' "Case 7: status authored"
assert_contains "$OUT" '"selection_source": "strict_roster"' "Case 7: strict_roster selection"
assert_contains "$OUT" '"selection_path": "'"$CASE7_DIR/.claude/review-loop-config.md"'"' "Case 7: selection path is temporary repo config"
assert_contains "$OUT" '"verification_author": { "engine": "grok-4.5", "runner": "grok", "effort": "high", "endpoint": "", "family": "xai" }' "Case 7: resolved Grok verification-author tuple"
assert_file_exists "$SENTINEL" "Case 7: fake Grok runner executed"
GROK_ARG_TEXT="$(cat "$GROK_ARGS")"
assert_contains "$GROK_ARG_TEXT" '--prompt-file' "Case 7: Grok prompt-file composition"
assert_contains "$GROK_ARG_TEXT" 'grok-4.5' "Case 7: Grok model composition"
assert_contains "$GROK_ARG_TEXT" '--output-format' "Case 7: Grok output-format composition"
assert_contains "$GROK_ARG_TEXT" 'plain' "Case 7: Grok plain output composition"
assert_contains "$GROK_ARG_TEXT" '--disable-web-search' "Case 7: Grok web-search disabled"
assert_not_contains "$GROK_ARG_TEXT" '--runner' "Case 7: no manual runner flag"
assert_not_contains "$GROK_ARG_TEXT" '--effort' "Case 7: no manual effort flag"
assert_not_contains "$GROK_ARG_TEXT" '--endpoint' "Case 7: no manual endpoint flag"

# Case 8: isolated roster selects the Board-authorized Gemini 3.1 Pro (High)
# AGY verification author for the Spark implementer.
CASE8_DIR="$TEST_TMP/case8"
mkdir -p "$CASE8_DIR/.claude"
cat <<'EOF' > "$CASE8_DIR/.claude/review-loop-config.md"
- override: verification_author | until 2099-01-01 | test fixture seat
- verification_author_present: true
- verification_author_engine: Gemini 3.1 Pro (High)
- verification_author_runner: agy
- verification_author_effort: high
- verification_author_endpoint:
- override: implementer | until 2099-01-01 | test fixture seat
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
EOF

FAKE_AGY_RUNNER="$TEST_TMP/fake-agy-runner"
# The rail sends the prompt to agy on STDIN as stream-json and reads the `result` event back
# (scripts/lib/agy-stream-json.js; there is no `-p <prompt>` argv any more). The fake decodes the
# prompt from the stdin NDJSON line and answers with a stream-json `result` event. Header and body
# are written separately: only the header needs the shell-function expansion.
{
  printf '#!/usr/bin/env bash\n'
  declare -f extract_autopilot_frame_markers
  cat <<'EOF'
touch "$SENTINEL" 2>/dev/null || true
# Echo argv and the stdin prompt into the response for the composition checks below (the isolated
# AGY runner cannot write host files). Each item is flattened to one line with < > neutralised,
# because the prompt carries the frame marker lines and a literal <tool_call> instruction, which
# the frame parser would otherwise read as a second frame / tool narration.
STDIN_PROMPT_RAW="$(node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const l=d.split("\n").find(x=>x.trim());process.stdout.write(JSON.parse(l).message.content)})')"
ARG_LINES=""
for _arg in "$@"; do
  ARG_LINES="$ARG_LINES
ARG=$(printf '%s' "$_arg" | tr '\n<>' ' __')"
done
ARG_LINES="$ARG_LINES
STDIN_PROMPT=$(printf '%s' "$STDIN_PROMPT_RAW" | tr '\n<>' ' __')"
BODY="AGY-AUTHORED$ARG_LINES"
if MARKERS="$(extract_autopilot_frame_markers AUTOPILOT-AUTHOR "$STDIN_PROMPT_RAW")"; then
  BODY="$(printf '%s\n%s\n%s' "$(printf '%s\n' "$MARKERS" | sed -n '1p')" "$BODY" "$(printf '%s\n' "$MARKERS" | sed -n '2p')")"
fi
BODY="$BODY" node -e 'process.stdout.write(JSON.stringify({event:"result",result:{status:"SUCCESS",response:process.env.BODY}})+"\n")'
EOF
} > "$FAKE_AGY_RUNNER"
chmod +x "$FAKE_AGY_RUNNER"

rm -f "$SENTINEL"
OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --strict-roster --repo-root "$CASE8_DIR" --prompt-file "$PROMPT" --bin "$FAKE_AGY_RUNNER" 2>"$TEST_TMP/dispatch.stderr")"; EXIT=$?; ERR="$(cat "$TEST_TMP/dispatch.stderr")"
assert_eq "0" "$EXIT" "Case 8: isolated Gemini roster succeeds"
assert_contains "$OUT" '"status": "authored"' "Case 8: status authored"
assert_contains "$OUT" '"selection_source": "strict_roster"' "Case 8: strict_roster selection"
assert_contains "$OUT" '"selection_path": "'"$CASE8_DIR/.claude/review-loop-config.md"'"' "Case 8: selection path is isolated config"
assert_contains "$OUT" '"verification_author": { "engine": "Gemini 3.1 Pro (High)", "runner": "agy", "effort": "high", "endpoint": "", "family": "google" }' "Case 8: resolved Gemini verification-author tuple"
assert_file_absent "$SENTINEL" "Case 8: isolated AGY runner cannot write its host sentinel"
AGY_RAW_LOG_PATH="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
assert_file_exists "$AGY_RAW_LOG_PATH" "Case 8: fake AGY runner produced a raw log"
AGY_ARG_TEXT="$(cat "$AGY_RAW_LOG_PATH")"
assert_contains "$AGY_ARG_TEXT" 'AGY-AUTHORED' "Case 8: fake AGY runner executed"
assert_contains "$AGY_ARG_TEXT" '--print=' "Case 8: AGY stdin stream-json transport flag composition"
assert_contains "$AGY_ARG_TEXT" 'ARG=stream-json' "Case 8: AGY stream-json format flags composition"
assert_contains "$AGY_ARG_TEXT" 'Write a verification plan.' "Case 8: AGY prompt composition"
assert_contains "$AGY_ARG_TEXT" '--model' "Case 8: AGY model flag composition"
assert_contains "$AGY_ARG_TEXT" 'Gemini 3.1 Pro (High)' "Case 8: AGY model composition"
assert_contains "$AGY_ARG_TEXT" '--dangerously-skip-permissions' "Case 8: AGY permission composition"
assert_not_contains "$AGY_ARG_TEXT" '--runner' "Case 8: no manual runner flag"
assert_contains "$AGY_ARG_TEXT" '--effort' "Case 8: AGY effort flag composition (agy 1.1.26 requires it; roster effort, not a manual flag)"
assert_contains "$AGY_ARG_TEXT" 'ARG=high' "Case 8: AGY effort value is the roster effort"
assert_not_contains "$AGY_ARG_TEXT" '--endpoint' "Case 8: no manual endpoint flag"

finalize_test
