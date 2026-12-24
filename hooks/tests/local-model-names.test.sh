#!/usr/bin/env bash
# isolation-exempt: 會經 bwrap 沙箱跑本機引擎，隔離裡開不了第二層
# local-model-names.test.sh — Fleet-Task 01M9K9EM79K96S5PTNVZQ6WQER.
# lib/local-model-names.js check <endpoint> <model>: legal name (full or alias) rc 0;
# a wrong name rc 2 listing every local endpoint's accepted names, plus a hint: line
# naming the endpoint the model belongs to. The dispatch-author.sh gate refuses a
# local-endpoint dispatch with a wrong model name before any runner starts; the
# negative control removes the gate call and shows the wrong name is no longer blocked.
# Sandbox HOME and temp dirs only; dispatch-author's slow suite is not run here.
. "$(dirname "$0")/lib.sh"

LMN="$REPO_ROOT/scripts/lib/local-model-names.js"
SCRIPT="$REPO_ROOT/scripts/dispatch-author.sh"

# ─── 1. CLI: legal names are rc 0 ───
OUT="$(node "$LMN" check qwen_local qwen-local 2>&1)"; RC=$?
assert_eq "0" "$RC" "cli: full name qwen-local is accepted (rc 0)"
OUT="$(node "$LMN" check qwen_local Qwen3.8-27B-QUASAR-NVFP4 2>&1)"; RC=$?
assert_eq "0" "$RC" "cli: expected model Qwen3.8-27B-QUASAR-NVFP4 is accepted (rc 0)"
OUT="$(node "$LMN" check qwen_local qwen_local 2>&1)"; RC=$?
assert_eq "0" "$RC" "cli: alias qwen_local is accepted (rc 0)"
OUT="$(node "$LMN" check QWEN_LOCAL QWEN-LOCAL 2>&1)"; RC=$?
assert_eq "0" "$RC" "cli: matching is case-insensitive (rc 0)"
OUT="$(node "$LMN" check glm_local GLM-5.3-Flash-NVFP4 2>&1)"; RC=$?
assert_eq "0" "$RC" "cli: glm_local full name is accepted (rc 0)"

# ─── 2. CLI: a wrong name is rc 2 and lists the endpoints ───
OUT="$(node "$LMN" check qwen_local glm 2>"$TEST_TMP/wrong.err")"; RC=$?
ERR="$(cat "$TEST_TMP/wrong.err")"
assert_eq "2" "$RC" "cli: wrong name glm exits 2"
assert_contains "$ERR" "qwen_local accepts:" "cli: the endpoint's own accepted names are listed"
assert_contains "$ERR" "qwen-local" "cli: the list includes qwen-local"
assert_contains "$ERR" "glm_local accepts:" "cli: the other local endpoints are listed"
assert_contains "$ERR" "GLM-5.3-Flash" "cli: glm_local's accepted names are listed"
assert_contains "$ERR" "qwen4_35b_local accepts:" "cli: qwen4_35b_local is listed too"
assert_contains "$ERR" "hint: use --runner cc-shim --endpoint glm_local --model GLM-5.3-Flash --sandbox bwrap" "cli: a glm-looking name gets the glm_local hint line"
OUT="$(node "$LMN" check qwen_local claude-opus 2>"$TEST_TMP/wrong2.err")"; RC=$?
ERR="$(cat "$TEST_TMP/wrong2.err")"
assert_eq "2" "$RC" "cli: a name that belongs to no local endpoint exits 2"
assert_contains "$ERR" "qwen_local accepts:" "cli: listing is printed even without a hint"
case "$ERR" in *"hint:"*) fail "cli: no hint line when the model belongs to no local endpoint" ;; *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;; esac

# ─── 3. dispatch-author gate: a wrong local model name is refused before dispatch ───
export AUTOPILOT_TEST_CN_GATE_OFF=1
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01M9K9EM79K96S5PTNVZQ6WQER\n\nWrite a one-line note.\n' > "$PROMPT"
STUB="$TEST_TMP/claude-stub"
cat > "$STUB" <<'STUBEOF'
#!/usr/bin/env bash
cat >/dev/null
echo "stub-ran" > "$STUB_RAN"
echo ok
STUBEOF
chmod +x "$STUB"
export STUB_RAN="$TEST_TMP/stub-ran"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake-test-token"
export AUTOPILOT_ENDPOINT_PREPROBE=off DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0
unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN

rm -f "$STUB_RAN"
OUT="$("$SCRIPT" --runner local --model glm --prompt-file "$PROMPT" --bin "$STUB" --context-window off 2>&1)"; RC=$?
assert_eq "2" "$RC" "gate: --runner local --model glm is refused (rc 2)"
assert_contains "$OUT" "precondition_failed" "gate: the refusal is a precondition failure"
assert_contains "$OUT" "hint: use --runner cc-shim --endpoint glm_local" "gate: the glm_local hint reaches the caller"
assert_file_absent "$STUB_RAN" "gate: the runner never starts on a refused model name"

# A legal name is not refused by the gate (the stub runs; the endpoint is dead but the
# name check itself must pass — a non-model failure later is fine and not asserted).
rm -f "$STUB_RAN"
OUT="$("$SCRIPT" --runner local --model qwen-local --prompt-file "$PROMPT" --bin "$STUB" --context-window off 2>&1)"; RC=$?
case "$OUT" in
  *precondition_failed*|*"not a name of local endpoint"*) fail "gate: a legal name qwen-local is not refused (rc $RC)" ;;
  *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
esac

# ─── 4. Negative control: with the gate call removed, the wrong name is no longer blocked ───
MUT="$TEST_TMP/mut"; mkdir -p "$MUT/scripts"
cp -r "$REPO_ROOT/scripts/." "$MUT/scripts/" 2>/dev/null || cp -as "$REPO_ROOT/scripts/." "$MUT/scripts/"
node -e '
  const fs = require("fs"); const f = process.argv[1];
  const o = "node \"$_AUTHOR_SELF_DIR/lib/local-model-names.js\" check \"$ENDPOINT\" \"$MODEL\" 2>&1";
  const s = fs.readFileSync(f, "utf8");
  if (s.split(o).length !== 2) { console.error("MUTATION TARGET NOT UNIQUE"); process.exit(3); }
  fs.writeFileSync(f, s.replace(o, () => "true"));' "$MUT/scripts/dispatch-author.sh" \
  || fail "mutation setup failed"
rm -f "$STUB_RAN"
OUT="$(AUTOPILOT_TEST_LIB="$TEST_TMP/lib.sh" bash "$MUT/scripts/dispatch-author.sh" --runner local --model glm --prompt-file "$PROMPT" --bin "$STUB" --context-window off 2>&1)"; RC=$?
# Past the gate = the rail emits its result JSON for model glm (the engine was launched; inside the
# bwrap sandbox the stub's marker file is not visible here, so the JSON is the signal). A shell
# syntax error or the refusal text means the mutation did not withdraw the gate cleanly.
case "$OUT" in
  *"syntax error"*|*"not a name of local endpoint"*) fail "negative control: mutated rail did not get past the gate cleanly (rc $RC)" ;;
  *'"model": "glm"'*'"status"'*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "negative control: no result JSON for glm from the mutated rail (rc $RC)" ;;
esac

finalize_test