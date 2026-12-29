#!/usr/bin/env bash
# fast-gate: full-only (14-day gate review: over 10s, real cc-shim dispatches like dispatch-hetero-agent-declined.test.sh; runs in post-merge-suite only)
# Review-class no_op with a verdict in the log is reviewed, not agent_declined:
# **FIX-THEN-SHIP** / **SHIP-AS-IS** / **REJECT** bold conclusions (and the
# legacy VERDICT: form) reclassify a clean no_op review seat to status=reviewed
# with a verdict field. Negative controls: a review seat with no verdict stays
# no_op/agent_declined, and a non-review seat never reclassifies on a verdict
# token. The cc-shim stub prints only a result envelope and touches no files.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
export DISPATCH_QUIET=1

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base

last_json() {
  printf '%s\n' "$1" | grep '^{' | tail -n 1
}

assert_status() {
  local json="$1" expected="$2" label="$3"
  node -e '
    const o = JSON.parse(process.argv[1]);
    if (o.status !== process.argv[2]) { console.error("status", JSON.stringify(o.status)); process.exit(1); }
  ' "$json" "$expected" || fail "$label"
}

assert_verdict() {
  local json="$1" expected="$2" label="$3"
  node -e '
    const o = JSON.parse(process.argv[1]);
    if (o.verdict !== process.argv[2]) { console.error("verdict", JSON.stringify(o.verdict)); process.exit(1); }
  ' "$json" "$expected" || fail "$label"
}

assert_error_category() {
  local json="$1" expected="$2" label="$3"
  node -e '
    const o = JSON.parse(process.argv[1]);
    const exp = process.argv[2] === "null" ? null : process.argv[2];
    if (!Object.prototype.hasOwnProperty.call(o, "error_category") || o.error_category !== exp) {
      console.error("error_category", JSON.stringify(o.error_category)); process.exit(1);
    }
  ' "$json" "$expected" || fail "$label"
}

assert_no_key() {
  local json="$1" key="$2" label="$3"
  node -e '
    const o = JSON.parse(process.argv[1]);
    if (Object.prototype.hasOwnProperty.call(o, process.argv[2])) { console.error(process.argv[2], JSON.stringify(o[process.argv[2]])); process.exit(1); }
  ' "$json" "$key" || fail "$label"
}

make_stub() {
  local path="$1" text="$2"
  cat > "$path" <<EOF
#!/usr/bin/env bash
node -e 'process.stdout.write(JSON.stringify({type:"result",is_error:false,result:process.argv[1]})+"\\n")' ${text@Q}
exit 0
EOF
  chmod +x "$path"
}

run_cc() {
  local stub="$1" branch="$2"
  local bindir="$TEST_TMP/bin-$branch"
  mkdir -p "$bindir"
  ln -sfn "$stub" "$bindir/claude"
  (cd "$SBX" && env PATH="$bindir:$PATH" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="test-token" \
      AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$ENGINE_CAPABILITY_DIR" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini --branch "$branch" \
      --prompt-file "$PROMPT" --context-window off 2>&1)
}

PROMPT="$TEST_TMP/prompt-review.txt"
printf 'Role: reviewer\nReview the branch and report a verdict.\n' > "$PROMPT"

# (a) bold FIX-THEN-SHIP + gap text -> reviewed, verdict, exit 0, clean fields
STUB_A="$TEST_TMP/claude-review-fix"
make_stub "$STUB_A" '**FIX-THEN-SHIP** Gap: the probe reaches an unguarded path; fix it before shipping.'
OUT="$(run_cc "$STUB_A" feat/review-fix)"; RC=$?
[ "$RC" -eq 0 ] || fail "reviewed dispatch exits 0 (rc $RC)"
JSON="$(last_json "$OUT")"
assert_status "$JSON" reviewed "(a) review seat with bold verdict is reviewed"
assert_verdict "$JSON" "FIX-THEN-SHIP" "(a) verdict is FIX-THEN-SHIP"
assert_error_category "$JSON" null "(a) reviewed error_category is null"
assert_no_key "$JSON" no_op_kind "(a) reviewed has no no_op_kind"
assert_no_key "$JSON" agent_last_message "(a) reviewed has no agent_last_message"

# (b) bold SHIP-AS-IS -> reviewed
STUB_B="$TEST_TMP/claude-review-ship"
make_stub "$STUB_B" '**SHIP-AS-IS** No gaps found.'
OUT="$(run_cc "$STUB_B" feat/review-ship)"
JSON="$(last_json "$OUT")"
assert_status "$JSON" reviewed "(b) review seat with SHIP-AS-IS is reviewed"
assert_verdict "$JSON" "SHIP-AS-IS" "(b) verdict is SHIP-AS-IS"
assert_error_category "$JSON" null "(b) reviewed error_category is null"

# (c) review prompt, prose only, no verdict -> still no_op / agent_declined
STUB_C="$TEST_TMP/claude-review-prose"
make_stub "$STUB_C" 'I looked at the change and have some general thoughts, but no conclusion yet.'
OUT="$(run_cc "$STUB_C" feat/review-prose)"
JSON="$(last_json "$OUT")"
assert_status "$JSON" no_op "(c) review seat without a verdict stays no_op"
assert_error_category "$JSON" agent_declined "(c) no-verdict review seat stays agent_declined"
assert_no_key "$JSON" verdict "(c) no_op has no verdict field"

# (d) non-review prompt with a verdict token -> never reclassifies
PROMPT="$TEST_TMP/prompt-impl.txt"
printf 'implement the feature\n' > "$PROMPT"
STUB_D="$TEST_TMP/claude-impl-verdict"
make_stub "$STUB_D" '**FIX-THEN-SHIP** this text must not promote an implementer dispatch'
OUT="$(run_cc "$STUB_D" feat/impl-verdict)"
JSON="$(last_json "$OUT")"
assert_status "$JSON" no_op "(d) implementer seat with verdict token stays no_op"
assert_error_category "$JSON" agent_declined "(d) implementer seat stays agent_declined"
assert_no_key "$JSON" verdict "(d) implementer no_op has no verdict field"

# (e) extraction unit tests: shipped review_verdict_from_log, eval'd verbatim
def="$(awk '/^# review_verdict_from_log/{inblock=1} inblock{print} /^review_verdict_from_log\(\) \{/{grab=1} grab && /^}$/{exit}' "$SCRIPT")"
if [ -z "$def" ]; then fail "could not extract review_verdict_from_log"; finalize_test; fi
eval "$def"
declare -F review_verdict_from_log >/dev/null 2>&1 || { fail "review_verdict_from_log did not load"; finalize_test; }
VLOG="$TEST_TMP/verdict.log"
printf 'VERDICT: REJECT\n**FIX-THEN-SHIP**\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "FIX-THEN-SHIP" "(e) mixed forms take the last occurrence (bold last)"
printf '**SHIP-AS-IS**\nVERDICT: REJECT\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "REJECT" "(e) mixed forms take the last occurrence (VERDICT last)"
printf 'VERDICT: FIX-THEN-SHIP\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "FIX-THEN-SHIP" "(e) legacy VERDICT: form unchanged"
printf '**NOT-A-VERDICT** and **REJECT**\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "" "(e) mid-line bold mentions are not verdicts"
printf 'I cannot determine whether **SHIP-AS-IS** applies\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "" "(e) prose mention of a verdict token is not a verdict"
printf 'tokens used\\n22,624\\n**FIX-THEN-SHIP**\\nfindings follow\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "FIX-THEN-SHIP" "(e) JSON-escaped newline before bold verdict counts"
printf '{"type":"result","result":"**FIX-THEN-SHIP** Gap: unguarded path"}\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "FIX-THEN-SHIP" "(e) bold verdict after JSON quote counts"
printf '{"type":"result","result":"I cannot determine whether **SHIP-AS-IS** applies"}\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "" "(e) JSON prose mention after a word is not a verdict"
printf '**FIX-THEN-SHIP** See VERDICT: REJECT for the alternative\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "REJECT" "(e) bold then VERDICT: on one line takes the later VERDICT:"
printf 'Conclusion: VERDICT: REJECT\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "REJECT" "(e) legacy VERDICT: mid-line still counts"
printf 'VERDICT: REJECT**SHIP-AS-IS**\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "REJECT" "(e) bold glued after a VERDICT match is not a new line start"
printf 'VERDICT: PENDING\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "" "(e) unknown VERDICT token is not a conclusion"
printf 'VERDICT: SHIP-AS-IS-NOT-APPROVED\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "" "(e) hyphen-extended verdict token is not a conclusion"
printf '{"type":"result","result":"I cannot determine whether \\"**SHIP-AS-IS**\\" applies"}\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "" "(e) escaped-quote prose mention is not a verdict"
printf 'plain prose, no verdict\n' > "$VLOG"
assert_eq "$(LOG="$VLOG" review_verdict_from_log)" "" "(e) no verdict prints empty"

finalize_test
