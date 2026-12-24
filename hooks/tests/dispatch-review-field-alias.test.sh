# fast-gate: full-only (re-invokes dispatch-review.sh; over 10s in the full harness)
#!/usr/bin/env bash
# dispatch-review-field-alias.test.sh — the review battery accepts FIXED Chinese label
# aliases for the three anchored field names (fleet task 01MAHB15Z5J0B876MW1Z67MVT2):
#   VERDICT ← 判決|判定, FINDINGS ← 發現|發現問題, NO-FINDING-PROOF ← 無發現證明|無問題證明
# One shared list (scripts/lib/review-field-aliases.json) drives both dispatch-review.sh and
# dispatch-anthropic-review.js. The verdict VALUE stays English-only and exact; the proof's
# checked/evidence/conclusion field names are NOT aliased; anything outside the list is
# rejected (no fuzzy matching). Also pins the adjusted outer re-ask predicate: only the
# VERDICT-line error and the missing-proof-fields error re-ask, never anti-gaming or
# framing failures.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_STABLE_POLLS=1
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
. "$(dirname "$0")/lib.sh"

DR="$REPO_ROOT/scripts/dispatch-review.sh"
JS="$REPO_ROOT/scripts/dispatch-anthropic-review.js"
# Tests never call the real fleet CLI.
mkdir -p "$TEST_TMP/fakebin"
printf '#!/usr/bin/env bash\nexit 1\n' > "$TEST_TMP/fakebin/fleet"
chmod +x "$TEST_TMP/fakebin/fleet"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/fakebin/fleet"

DIFF="$TEST_TMP/d.diff"
cat > "$DIFF" <<'DIFF_EOF'
diff --git a/x.js b/x.js
--- a/x.js
+++ b/x.js
@@ -1 +1 @@
-const a = 1
+const a = 2
DIFF_EOF

# Stateful fake runner: call n answers with block template n (@BEGIN@/@END@ substituted);
# a missing template = empty answer.
cat > "$TEST_TMP/fake-runner.sh" <<'RUNNER_EOF'
#!/usr/bin/env bash
n_file="${FAKE_COUNT_FILE:?}"
n=$(( $(cat "$n_file" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$n_file"
prompt=""
i=1
while [ "$i" -le "$#" ]; do
  arg="${!i}"
  if [ "$arg" = "--prompt-file" ] || [ "$arg" = "-p" ]; then
    ni=$((i+1)); na="${!ni}"
    if [ -n "$na" ] && [ -f "$na" ]; then prompt="$(cat "$na")"; else prompt="$na"; fi
    break
  fi
  i=$((i+1))
done
[ -z "$prompt" ] && prompt="$(cat)"
mkdir -p "${FAKE_PROMPT_DIR:?}" "${FAKE_BLOCK_DIR:?}"
printf '%s' "$prompt" > "$FAKE_PROMPT_DIR/prompt.$n"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
if [ -z "$begin" ] || [ -z "$end" ]; then exit 0; fi
block="$FAKE_BLOCK_DIR/block.$n"
[ -f "$block" ] || exit 0
sed -e "s|@BEGIN@|$begin|" -e "s|@END@|$end|" "$block"
RUNNER_EOF
chmod +x "$TEST_TMP/fake-runner.sh"
FAKE="$TEST_TMP/fake-runner.sh"
export FAKE_COUNT_FILE="$TEST_TMP/count" FAKE_PROMPT_DIR="$TEST_TMP/prompts" FAKE_BLOCK_DIR="$TEST_TMP/blocks"

# reset_dr: clear per-run state. run_dr <tag> [env... via caller prefix]: runs the script;
# sets RC, OUT, OUT_FILE, COUNT. set_block <n>: block template from stdin.
# Each reset points the runner at FRESH `mktemp -d` prompt/block dirs (no rm: the old
# dirs and everything else under TEST_TMP are removed by the EXIT trap's cleanup).
reset_dr() {
  FAKE_PROMPT_DIR="$(mktemp -d "$TEST_TMP/prompts-XXXXXX")"
  FAKE_BLOCK_DIR="$(mktemp -d "$TEST_TMP/blocks-XXXXXX")"
  export FAKE_PROMPT_DIR FAKE_BLOCK_DIR
  printf '0' > "$FAKE_COUNT_FILE"
}
set_block() { cat > "$FAKE_BLOCK_DIR/block.$1"; }
run_dr() {
  local tag="$1" script="${DR_SCRIPT:-$DR}"; shift
  bash "$script" --runner codex --model gpt-test --diff-file "$DIFF" --bin "$FAKE" "$@" \
    > "$TEST_TMP/out-$tag.json" 2> "$TEST_TMP/err-$tag.txt"
  RC=$?
  OUT="$(cat "$TEST_TMP/out-$tag.json")"
  OUT_FILE="$TEST_TMP/out-$tag.json"
  COUNT="$(cat "$FAKE_COUNT_FILE" 2>/dev/null || echo 0)"
}
json_field() {
  node -e 'const fs=require("fs"); const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8").trim());
    const v=o[process.argv[2]];
    process.stdout.write(v===undefined?"<missing>":(v===null?"<null>":String(v)));' "$1" "$2"
}

# Reusable English proof (its field names are never aliased; semicolon separators keep the
# fixture valid for the JS reader too, which is stricter about separators than the shell).
PROOF='NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains'
ALIAS_PROOF='無發現證明: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains'

# ── 1. 判決：SHIP-AS-IS (full-width colon), English FINDINGS + proof → reviewed ──
reset_dr
set_block 1 <<'BLK'
@BEGIN@
判決：SHIP-AS-IS
FINDINGS: none
NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains
@END@
BLK
run_dr q1
assert_eq "$RC" "0" "q1: full-width colon Chinese verdict is reviewed"
assert_eq "$(json_field "$OUT_FILE" status)" "reviewed" "q1: status reviewed"
assert_eq "$(json_field "$OUT_FILE" verdict)" "SHIP-AS-IS" "q1: verdict SHIP-AS-IS"
assert_eq "$(json_field "$OUT_FILE" field_alias)" "true" "q1: field_alias true"
assert_eq "$COUNT" "1" "q1: no re-ask needed"

# half-width colon variant (判決: SHIP-AS-IS) is accepted the same way
reset_dr
set_block 1 <<'BLK'
@BEGIN@
判決: SHIP-AS-IS
FINDINGS: none
NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains
@END@
BLK
run_dr q1b
assert_eq "$RC" "0" "q1b: half-width colon Chinese verdict is reviewed"
assert_eq "$(json_field "$OUT_FILE" verdict)" "SHIP-AS-IS" "q1b: verdict SHIP-AS-IS"
assert_eq "$(json_field "$OUT_FILE" field_alias)" "true" "q1b: field_alias true"

# Negative control for q1: the same block with an English verdict reviews and carries NO
# field_alias field (the flag appears only when a Chinese label was used).
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: SHIP-AS-IS
FINDINGS: none
NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains
@END@
BLK
run_dr q1ctl
assert_eq "$RC" "0" "q1 control: English block reviews"
assert_not_contains "$OUT" '"field_alias"' "q1 control: English-only block has no field_alias field"

# ── 2. every listed alias is accepted ──
alias_case() { # <tag> <verdict-line> <findings-line> <proof-line>
  local tag="$1"
  printf '@BEGIN@\n%s\n%s\n%s\n@END@\n' "$2" "$3" "$4" > "$FAKE_BLOCK_DIR/block.1"
  run_dr "$tag"
}
reset_dr
alias_case q2v "判定：SHIP-AS-IS" "FINDINGS: none" "$PROOF"
assert_eq "$RC" "0" "q2v: 判定 accepted"
assert_eq "$(json_field "$OUT_FILE" verdict)" "SHIP-AS-IS" "q2v: verdict parsed"
assert_eq "$(json_field "$OUT_FILE" field_alias)" "true" "q2v: field_alias true"
reset_dr
alias_case q2fa "VERDICT: SHIP-AS-IS" "發現: none" "$PROOF"
assert_eq "$RC" "0" "q2fa: 發現 accepted"
assert_eq "$(json_field "$OUT_FILE" field_alias)" "true" "q2fa: field_alias true"
reset_dr
alias_case q2fa2 "VERDICT: SHIP-AS-IS" "發現問題: none" "$PROOF"
assert_eq "$RC" "0" "q2fa2: �現問題 variant accepted"
assert_eq "$(json_field "$OUT_FILE" field_alias)" "true" "q2fa2: field_alias true"
reset_dr
alias_case q2p "VERDICT: SHIP-AS-IS" "FINDINGS: none" "$ALIAS_PROOF"
assert_eq "$RC" "0" "q2p: 無發現證明 accepted"
assert_eq "$(json_field "$OUT_FILE" field_alias)" "true" "q2p: field_alias true"
reset_dr
alias_case q2p2 "VERDICT: SHIP-AS-IS" "FINDINGS: none" "無問題證明: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains"
assert_eq "$RC" "0" "q2p2: 無問題證明 accepted"
assert_eq "$(json_field "$OUT_FILE" field_alias)" "true" "q2p2: field_alias true"

# Negative control for case 2 (shared): a mutant with the alias support removed (labels
# pinned back to English-only) must reject the same 判決 block.
ALIAS_MUT="$TEST_TMP/alias-mutant"
cp -a "$REPO_ROOT/scripts" "$ALIAS_MUT"
sed_mutate "$ALIAS_MUT/dispatch-review.sh" \
  's/local verdict_labels="VERDICT${REVIEW_ALIAS_VERDICT:+|$REVIEW_ALIAS_VERDICT}"/local verdict_labels="VERDICT"/'
sed_mutate "$ALIAS_MUT/dispatch-review.sh" \
  's/local findings_labels="FINDINGS${REVIEW_ALIAS_FINDINGS:+|$REVIEW_ALIAS_FINDINGS}"/local findings_labels="FINDINGS"/'
sed_mutate "$ALIAS_MUT/dispatch-review.sh" \
  's/local proof_labels="NO-FINDING-PROOF${REVIEW_ALIAS_PROOF:+|$REVIEW_ALIAS_PROOF}"/local proof_labels="NO-FINDING-PROOF"/'
reset_dr
printf '@BEGIN@\n判決：SHIP-AS-IS\nFINDINGS: none\n%s\n@END@\n' "$PROOF" > "$FAKE_BLOCK_DIR/block.1"
printf '@BEGIN@\nVERDICT: SHIP-AS-IS\nFINDINGS: none\n%s\n@END@\n' "$PROOF" > "$FAKE_BLOCK_DIR/block.2"
DR_SCRIPT="$ALIAS_MUT/dispatch-review.sh" AUTOPILOT_REVIEW_SELF_RETRY=0 run_dr q2mut
assert_eq "$RC" "1" "q2 negative control: without the alias support the 判決 block is no_verdict"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q2 negative control: not reviewed"

# ── 3. an unlisted alias (裁決) is not accepted — no fuzzy matching, never guessed ──
reset_dr
printf '@BEGIN@\n裁決：SHIP-AS-IS\nFINDINGS: none\n%s\n@END@\n' "$PROOF" > "$FAKE_BLOCK_DIR/block.1"
printf '@BEGIN@\n裁決：SHIP-AS-IS\nFINDINGS: none\n%s\n@END@\n' "$PROOF" > "$FAKE_BLOCK_DIR/block.2"
run_dr q3
assert_eq "$RC" "1" "q3: unlisted alias exits 1 after the one re-ask"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q3: no_verdict"
assert_eq "$(json_field "$OUT_FILE" verdict)" "<null>" "q3: verdict never guessed"
assert_eq "$COUNT" "2" "q3: the VERDICT-line failure is re-asked once"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "1" "q3: format_retries is 1"

# ── 4. 判決：維持原樣發布 (SHIP-AS-IS) is not read as SHIP-AS-IS; the B re-ask runs; ──
#    the second, English answer is reviewed with format_retries = 1.
reset_dr
printf '@BEGIN@\n判決：維持原樣發布 (SHIP-AS-IS)\n發現: none\n無發現證明: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains\n@END@\n' > "$FAKE_BLOCK_DIR/block.1"
printf '@BEGIN@\nVERDICT: SHIP-AS-IS\nFINDINGS: none\n%s\n@END@\n' "$PROOF" > "$FAKE_BLOCK_DIR/block.2"
run_dr q4
assert_eq "$RC" "0" "q4: second English answer is reviewed"
assert_eq "$(json_field "$OUT_FILE" status)" "reviewed" "q4: status reviewed"
assert_eq "$(json_field "$OUT_FILE" verdict)" "SHIP-AS-IS" "q4: verdict SHIP-AS-IS"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "1" "q4: format_retries is 1"
assert_eq "$COUNT" "2" "q4: fake runner called exactly twice"
assert_contains "$OUT" '"format_retry_first_reason": "response wrapped block has no single valid anchored VERDICT line"' \
  "q4: the first reason is the VERDICT error"

# ── 5. an English VERDICT line AND a Chinese 判決 line = two label lines = format error ──
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: SHIP-AS-IS
判決：SHIP-AS-IS
FINDINGS: none
NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains
@END@
BLK
AUTOPILOT_REVIEW_SELF_RETRY=0 run_dr q5
assert_eq "$RC" "1" "q5: two verdict label lines are rejected"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q5: no_verdict"
assert_contains "$OUT" "no single valid anchored VERDICT line" "q5: the verdict-count rule fired"

# ── 5b. a second verdict line whose VALUE is broken is still a verdict label line ──
# Counting happens before value validation, so a valid line plus a broken-value
# duplicate is a duplicate verdict, never a silently accepted single verdict.
reset_dr
set_block 1 <<'BLK'
@BEGIN@
判決：SHIP-AS-IS
判決：維持原樣發布
FINDINGS: none
NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains
@END@
BLK
AUTOPILOT_REVIEW_SELF_RETRY=0 run_dr q5b
assert_eq "$RC" "1" "q5b: a valid verdict line plus a broken-value duplicate is rejected"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q5b: no_verdict"
assert_eq "$(json_field "$OUT_FILE" verdict)" "<null>" "q5b: verdict never guessed"
assert_contains "$OUT" "no single valid anchored VERDICT line" "q5b: the verdict-count rule fired"

# ── 6. position rules: a 判決：SHIP-AS-IS line that is not THE anchored verdict line ──
#    never decides the verdict. FIX-THEN-SHIP reviews quoting it stay FIX-THEN-SHIP.
# 6a. findings body text (mid-line)
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: FIX-THEN-SHIP
FINDINGS: the module docstring quotes 判決：SHIP-AS-IS verbatim; move the example into the test fixture
@END@
BLK
run_dr q6a
assert_eq "$RC" "0" "q6a: quoted verdict inside findings body does not decide"
assert_eq "$(json_field "$OUT_FILE" verdict)" "FIX-THEN-SHIP" "q6a: verdict stays FIX-THEN-SHIP"
assert_not_contains "$OUT" '"field_alias"' "q6a: no anchored Chinese label, no field_alias"
# 6b. blockquote
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: FIX-THEN-SHIP
FINDINGS:
> 判決：SHIP-AS-IS
> the quoted docstring line; move it to the fixture
@END@
BLK
run_dr q6b
assert_eq "$RC" "0" "q6b: blockquoted verdict line does not decide"
assert_eq "$(json_field "$OUT_FILE" verdict)" "FIX-THEN-SHIP" "q6b: verdict stays FIX-THEN-SHIP"
# 6c. code fence (the verdict counter must be fence-aware)
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: FIX-THEN-SHIP
FINDINGS:
the docstring echoes an example verdict:
```
判決：SHIP-AS-IS
```
move that example into the test fixture
@END@
BLK
run_dr q6c
assert_eq "$RC" "0" "q6c: fenced verdict line does not decide"
assert_eq "$(json_field "$OUT_FILE" verdict)" "FIX-THEN-SHIP" "q6c: verdict stays FIX-THEN-SHIP"
# 6d. leading chrome BEFORE the frame (outside the block)
reset_dr
set_block 1 <<'BLK'
判決：SHIP-AS-IS
@BEGIN@
VERDICT: FIX-THEN-SHIP
FINDINGS: none
@END@
BLK
run_dr q6d
assert_eq "$RC" "0" "q6d: a verdict line outside the frame does not decide"
assert_eq "$(json_field "$OUT_FILE" verdict)" "FIX-THEN-SHIP" "q6d: verdict stays FIX-THEN-SHIP"
# 6e. a FINDINGS label inside a code fence is a quoted example, not the field: the
#     label scan and the capture both skip fenced labels, so a FINDINGS line that
#     appears only inside a fence is a missing field — rejected.
reset_dr
set_block 1 <<'BLK'
@BEGIN@
判決：FIX-THEN-SHIP
```
FINDINGS: quoted-example-in-fence
```
@END@
BLK
run_dr q6e
assert_eq "$RC" "1" "q6e: FINDINGS only inside a code fence is a missing field"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q6e: no_verdict"
assert_contains "$OUT" "missing a parseable FINDINGS line" "q6e: the findings rule fired"
# 6f. a fenced example plus the real FINDINGS line: the field is read from the
#     unfenced line and the fenced copy never decides the content.
reset_dr
set_block 1 <<'BLK'
@BEGIN@
判決：FIX-THEN-SHIP
```
FINDINGS: quoted-example-in-fence
```
FINDINGS: none
@END@
BLK
run_dr q6f
assert_eq "$RC" "0" "q6f: the real FINDINGS line outside the fence is accepted"
assert_eq "$(json_field "$OUT_FILE" verdict)" "FIX-THEN-SHIP" "q6f: verdict stays FIX-THEN-SHIP"
assert_eq "$(json_field "$OUT_FILE" findings)" "none" "q6f: findings come from the unfenced line"
# 6g. two anchored FINDINGS lines in one block: every labelled line outside a fence loses
#     its label and contributes its content — byte-identical to the pre-alias reader
#     (git 7d755b9ca457), whose FINDINGS rule carries no capture guard. A `!capture &&`
#     guard on that rule makes the second line fall through to the plain body-print rule
#     and keeps its label.
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: SHIP-AS-IS
FINDINGS: first
FINDINGS: second
NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains
@END@
BLK
run_dr q6g
assert_eq "$RC" "0" "q6g: a block with two FINDINGS lines is reviewed"
assert_eq "$(json_field "$OUT_FILE" findings)" "$(printf 'first\nsecond')" \
  "q6g: both FINDINGS lines extract without their labels (7d755b9ca457 parity)"
# Negative control: restoring the `!capture &&` guard on the extraction rule (the bug this
# pins) must change the result — the second label leaks into the findings verbatim.
CAP_MUT="$TEST_TMP/capture-mutant"
cp -a "$REPO_ROOT/scripts" "$CAP_MUT"
sed_mutate "$CAP_MUT/dispatch-review.sh" \
  '/^  BATTERY_FINDINGS="\$(awk/,/^      capture = 1/ s/!in_fence && \$0/!in_fence \&\& !capture \&\& $0/'
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: SHIP-AS-IS
FINDINGS: first
FINDINGS: second
NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains
@END@
BLK
DR_SCRIPT="$CAP_MUT/dispatch-review.sh" run_dr q6gmut
assert_eq "$(json_field "$OUT_FILE" findings)" "$(printf 'first\nFINDINGS: second')" \
  "q6g negative control: with !capture restored the second label leaks into findings"

# ── 7. the adjusted outer re-ask predicate: exactly two re-askable errors ──
# 7a. translated proof field names (檢查/證據/結論 — checked/evidence/conclusion are never
#     aliased) → the proof-fields error → re-ask once; the English second answer reviews.
reset_dr
printf '@BEGIN@\nVERDICT: SHIP-AS-IS\nFINDINGS: none\n無發現證明: 檢查=規格與差異；證據=逐一比對測試；結論=沒有必須修正的項目\n@END@\n' > "$FAKE_BLOCK_DIR/block.1"
printf '@BEGIN@\nVERDICT: SHIP-AS-IS\nFINDINGS: none\n%s\n@END@\n' "$PROOF" > "$FAKE_BLOCK_DIR/block.2"
run_dr q7a
assert_eq "$RC" "0" "q7a: proof with translated field names re-asks, English second answer reviews"
assert_eq "$COUNT" "2" "q7a: re-asked once"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "1" "q7a: format_retries is 1"
assert_contains "$OUT" '"format_retry_first_reason": "NO-FINDING-PROOF must contain non-empty checked, evidence, and conclusion fields"' \
  "q7a: the first reason is the proof-fields error"
# 7b. proof fields missing twice → no_verdict
reset_dr
printf '@BEGIN@\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=the diff and its contract; conclusion=nothing blocking remains\n@END@\n' > "$FAKE_BLOCK_DIR/block.1"
printf '@BEGIN@\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=the diff and its contract; conclusion=nothing blocking remains\n@END@\n' > "$FAKE_BLOCK_DIR/block.2"
run_dr q7b
assert_eq "$RC" "1" "q7b: proof fields missing twice exits 1"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q7b: no_verdict"
assert_eq "$COUNT" "2" "q7b: re-asked once, then stop"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "1" "q7b: format_retries is 1"
# 7c–f. anti-gaming and framing failures are NEVER re-asked (fake runner called once).
# 7c. size cap
reset_dr
printf '@BEGIN@\nVERDICT: SHIP-AS-IS\nFINDINGS:\n' > "$FAKE_BLOCK_DIR/block.1"
awk 'BEGIN { for (i = 0; i < 20000; i++) printf "x"; print "" }' >> "$FAKE_BLOCK_DIR/block.1"
printf 'NO-FINDING-PROOF: checked=oversized fixture; evidence=huge line; conclusion=size cap handled first\n@END@\n' >> "$FAKE_BLOCK_DIR/block.1"
run_dr q7c
assert_eq "$RC" "1" "q7c: size-cap reject exits 1"
assert_eq "$COUNT" "1" "q7c: size cap is not re-asked"
assert_not_contains "$OUT" '"format_retries"' "q7c: no format_retries field"
# 7d. prompt leakage
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: FIX-THEN-SHIP
FINDINGS:
Diff under review:
@END@
BLK
run_dr q7d
assert_eq "$RC" "1" "q7d: leakage reject exits 1"
assert_eq "$COUNT" "1" "q7d: leakage is not re-asked"
assert_not_contains "$OUT" '"format_retries"' "q7d: no format_retries field"
# 7e. incomplete frame (no END marker)
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: SHIP-AS-IS
FINDINGS: none
NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains
BLK
run_dr q7e
assert_eq "$RC" "1" "q7e: incomplete frame exits 1"
assert_eq "$COUNT" "1" "q7e: incomplete frame is not re-asked"
assert_not_contains "$OUT" '"format_retries"' "q7e: no format_retries field"
# 7f. trailing non-blank content after the END marker
reset_dr
set_block 1 <<'BLK'
@BEGIN@
VERDICT: SHIP-AS-IS
FINDINGS: none
NO-FINDING-PROOF: checked=the alias parse path and its callers; evidence=the shared label list drives both readers; conclusion=no in-scope blocker remains
@END@
trailing stray line
BLK
run_dr q7f
assert_eq "$RC" "1" "q7f: trailing content exits 1"
assert_eq "$COUNT" "1" "q7f: trailing content is not re-asked"
assert_not_contains "$OUT" '"format_retries"' "q7f: no format_retries field"

# ── 8. one shared JSON: both readers follow the same list ──
# 8a. shell: a copy with 裁決 added to the verdict aliases accepts 裁決：SHIP-AS-IS.
ALIAS_EXT="$TEST_TMP/alias-extended"
cp -a "$REPO_ROOT/scripts" "$ALIAS_EXT"
sed_mutate "$ALIAS_EXT/lib/review-field-aliases.json" \
  's/"verdict": \["判決", "判定"\]/"verdict": ["判決", "判定", "裁決"]/'
reset_dr
printf '@BEGIN@\n裁決：SHIP-AS-IS\nFINDINGS: none\n%s\n@END@\n' "$PROOF" > "$FAKE_BLOCK_DIR/block.1"
printf '@BEGIN@\nVERDICT: SHIP-AS-IS\nFINDINGS: none\n%s\n@END@\n' "$PROOF" > "$FAKE_BLOCK_DIR/block.2"
DR_SCRIPT="$ALIAS_EXT/dispatch-review.sh" run_dr q8a
assert_eq "$RC" "0" "q8a: the extended list makes the shell accept 裁決"
assert_eq "$(json_field "$OUT_FILE" status)" "reviewed" "q8a: reviewed"
assert_eq "$COUNT" "1" "q8a: accepted on the first answer"
# Negative control: an unmodified copy of the scripts rejects 裁決 (red without the edit).
ALIAS_RAW="$TEST_TMP/alias-raw"
cp -a "$REPO_ROOT/scripts" "$ALIAS_RAW"
reset_dr
printf '@BEGIN@\n裁決：SHIP-AS-IS\nFINDINGS: none\n%s\n@END@\n' "$PROOF" > "$FAKE_BLOCK_DIR/block.1"
DR_SCRIPT="$ALIAS_RAW/dispatch-review.sh" AUTOPILOT_REVIEW_SELF_RETRY=0 run_dr q8neg
assert_eq "$RC" "1" "q8 negative control: with the original list 裁決 is rejected"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q8 negative control: no_verdict"

# 8b. JS: the real dispatch-anthropic-review.js against a local HTTP server whose response
# text comes from $RESP_FILE.
RESP_FILE="$TEST_TMP/js-resp.txt"
LOG="$TEST_TMP/js.log"; PORTF="$TEST_TMP/port"; PIDF="$TEST_TMP/pid"
node - "$LOG" "$PORTF" "$PIDF" "$RESP_FILE" <<'NODE' &
const fs = require('fs'), http = require('http');
const [logPath, portPath, pidPath, respPath] = process.argv.slice(2);
http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    fs.appendFileSync(logPath, 'hit\n');
    let text = '';
    try { text = fs.readFileSync(respPath, 'utf8'); } catch (_e) { text = ''; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text }] }));
  });
}).listen(0, '127.0.0.1', function () {
  fs.writeFileSync(portPath, String(this.address().port)); fs.writeFileSync(pidPath, String(process.pid));
});
NODE
W=0; while { [ ! -f "$PORTF" ] || [ ! -f "$PIDF" ]; } && [ "$W" -lt 50 ]; do sleep 0.1; W=$((W+1)); done
PORT="$(cat "$PORTF")"; MPID="$(cat "$PIDF")"
run_js() { # <script-path> <out-file>
  env -u AUTOPILOT_SESSION_ID AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
    ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="tok-alias" \
    node "$1" --model GLM-5 --diff-file "$DIFF" > "$2" 2>/dev/null < /dev/null
}
JS_BLOCK="$TEST_TMP/js-block.txt"
# 8b-i: the shipped list accepts 判決：SHIP-AS-IS and records field_alias.
{ printf '判決：SHIP-AS-IS\nFINDINGS: none\n%s\n' "$PROOF"; } > "$JS_BLOCK"
printf '%s' "$(cat "$JS_BLOCK")" > "$RESP_FILE"
run_js "$JS" "$TEST_TMP/js-out-1.json"; JS_RC=$?
assert_eq "$JS_RC" "0" "q8b: the JS reviews a 判決 answer"
assert_contains "$(cat "$TEST_TMP/js-out-1.json")" '"verdict": "SHIP-AS-IS"' "q8b: JS verdict parsed"
assert_contains "$(cat "$TEST_TMP/js-out-1.json")" '"field_alias": true' "q8b: JS result carries field_alias"
# 8b-ii: a copy with 裁決 added accepts 裁決 too (same list, same behavior).
ALIAS_EXT2="$TEST_TMP/alias-extended-js"
cp -a "$REPO_ROOT/scripts" "$ALIAS_EXT2"
sed_mutate "$ALIAS_EXT2/lib/review-field-aliases.json" \
  's/"verdict": \["判決", "判定"\]/"verdict": ["判決", "判定", "裁決"]/'
{ printf '裁決：SHIP-AS-IS\nFINDINGS: none\n%s\n' "$PROOF"; } > "$RESP_FILE"
run_js "$ALIAS_EXT2/dispatch-anthropic-review.js" "$TEST_TMP/js-out-2.json"; JS_RC=$?
assert_eq "$JS_RC" "0" "q8c: the JS copy with the extended list accepts 裁決"
assert_contains "$(cat "$TEST_TMP/js-out-2.json")" '"field_alias": true' "q8c: JS field_alias recorded"
# 8d. JS negative control for the count-first rule: a valid verdict line plus a
#     duplicate whose value is broken must be rejected, not silently ignored (the
#     second line used to vanish because only value-valid lines were counted).
{ printf '判決：SHIP-AS-IS\n判決：維持原樣發布\nFINDINGS: none\n%s\n' "$PROOF"; } > "$RESP_FILE"
run_js "$JS" "$TEST_TMP/js-out-4.json"; JS_RC=$?
assert_eq "$JS_RC" "1" "q8d: JS rejects a duplicate verdict line with a broken value"
assert_contains "$(cat "$TEST_TMP/js-out-4.json")" '"status": "no_verdict"' "q8d: no_verdict"
# 8b-iii negative control: the shipped (unextended) list rejects 裁決 (red without the edit).
{ printf '裁決：SHIP-AS-IS\nFINDINGS: none\n%s\n' "$PROOF"; } > "$RESP_FILE"
run_js "$JS" "$TEST_TMP/js-out-3.json"; JS_RC=$?
assert_eq "$JS_RC" "1" "q8 negative control: the shipped JS list rejects 裁決"
assert_contains "$(cat "$TEST_TMP/js-out-3.json")" '"status": "no_verdict"' "q8 negative control: no_verdict"
kill "$MPID" 2>/dev/null

finalize_test
