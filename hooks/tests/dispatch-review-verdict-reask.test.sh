# fast-gate: full-only (re-invokes dispatch-review.sh; over 10s in the full harness)
#!/usr/bin/env bash
# dispatch-review-verdict-reask.test.sh — when a local model translates the machine-read
# field names (e.g. VERDICT -> 判決) the framed block is complete but has no anchored
# VERDICT line. dispatch-review.sh re-asks itself once with AUTOPILOT_REVIEW_RETRY_NOTE,
# bounded by the caller's --timeout. Parsing is unchanged: Chinese field names/verdicts
# remain invalid and are never guessed. Also pins the closing format reminder (part A).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_STABLE_POLLS=1
. "$(dirname "$0")/lib.sh"

DR="$REPO_ROOT/scripts/dispatch-review.sh"
# Tests never call the real fleet CLI (hetero-child-event's `timeout 5 fleet whoami`).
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

# Stateful fake runner: invocation count, per-call prompt/note capture, scripted replies.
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
mkdir -p "${FAKE_PROMPT_DIR:?}"
printf '%s' "$prompt" > "$FAKE_PROMPT_DIR/prompt.$n"
[ -n "${AUTOPILOT_REVIEW_RETRY_NOTE:-}" ] && printf '%s' "$AUTOPILOT_REVIEW_RETRY_NOTE" > "$FAKE_PROMPT_DIR/note.$n"
[ -n "${AUTOPILOT_REVIEW_SELF_RETRY:-}" ] && printf '%s' "$AUTOPILOT_REVIEW_SELF_RETRY" > "$FAKE_PROMPT_DIR/self_retry.$n"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
if [ -z "$begin" ] || [ -z "$end" ]; then exit 0; fi
emit_ok() {
  printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=the reask path and closure; evidence=an anchored English verdict was produced; conclusion=no in-scope blocker remains\n%s\n' "$begin" "$end"
}
emit_chinese() {
  printf '%s\n判決：無需修改即可發布\n發現：無\n無發現證明：檢查=規格與差異；證據=逐一比對；結論=沒有必須修正的項目\n%s\n' "$begin" "$end"
}
# Block until a signal or the 60s safe timeout (300 × 0.2s) — an engine that outlives a
# stopped review, exactly like the real codex engine (observed live on both). It must NOT
# watch ancestor processes: a fake engine that self-exits once the inner layer disappears
# turns "engine is gone" into a fake pass. Records runner/timeout/inner pids (one `ps`
# lookup at startup, no liveness checks) so the test can assert ONLY the inner layer is
# gone and later reap only the pids it recorded.
block_until_signaled() {
  mkdir -p "${FAKE_BLOCK_DIR:?}"
  local gp i=0
  gp="$(ps -o ppid= -p "$PPID" 2>/dev/null | tr -d ' ')"
  printf '%s %s %s\n' "$$" "$PPID" "${gp:-}" > "${FAKE_BLOCK_DIR:?}/call.$n.pids"
  : > "${FAKE_BLOCK_DIR:?}/call.$n.blocking"
  while [ "$i" -lt 300 ]; do
    sleep 0.2
    i=$((i + 1))
  done
}
case "${FAKE_SEQ:-ok}" in
  cn_then_ok) if [ "$n" -eq 1 ]; then emit_chinese; else emit_ok; fi ;;
  cn_always) emit_chinese ;;
  cn_then_ok_slow) if [ "$n" -eq 1 ]; then sleep 1; emit_chinese; else emit_ok; fi ;;
  block_first) block_until_signaled ;;
  cn_then_block) if [ "$n" -eq 1 ]; then emit_chinese; else block_until_signaled; fi ;;
  oversize_then_ok)
    if [ "$n" -eq 1 ]; then
      printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS:\n' "$begin"
      awk 'BEGIN { for (i = 0; i < 20000; i++) printf "x"; print "" }'
      printf 'NO-FINDING-PROOF: checked=oversized fixture; evidence=huge line; conclusion=size cap handled first\n%s\n' "$end"
    else
      emit_ok
    fi ;;
  leak_then_ok)
    if [ "$n" -eq 1 ]; then
      printf '%s\nVERDICT: FIX-THEN-SHIP\nFINDINGS:\nDiff under review:\n%s\n' "$begin" "$end"
    else
      emit_ok
    fi ;;
  ok) emit_ok ;;
esac
RUNNER_EOF
chmod +x "$TEST_TMP/fake-runner.sh"
FAKE="$TEST_TMP/fake-runner.sh"
export FAKE_COUNT_FILE="$TEST_TMP/count" FAKE_PROMPT_DIR="$TEST_TMP/prompts"

# Log each `timeout <value>` the inner dispatch applies to the codex runner.
REAL_TIMEOUT="$(command -v timeout)"
TIMEOUT_BIN="$TEST_TMP/timeout-bin"
mkdir -p "$TIMEOUT_BIN"
export TIMEOUT_LOG="$TEST_TMP/timeout.log"
cat > "$TIMEOUT_BIN/timeout" <<SHIM_EOF
#!/usr/bin/env bash
printf '%s\n' "\$1" >> "$TIMEOUT_LOG"
exec "$REAL_TIMEOUT" "\$@"
SHIM_EOF
chmod +x "$TIMEOUT_BIN/timeout"

# run_dr <tag> [extra args...]
# Sets RC, OUT, ELAPSED and COUNT. Callers prefix env overrides (FAKE_SEQ=..., PATH=...).
run_dr() {
  local tag="$1" script="${DR_SCRIPT:-$DR}"; shift
  rm -rf "$FAKE_PROMPT_DIR"; mkdir -p "$FAKE_PROMPT_DIR"
  printf '0' > "$FAKE_COUNT_FILE"
  : > "$TIMEOUT_LOG"
  local t0 t1
  t0="$(date +%s)"
  bash "$script" --runner codex --model gpt-test --diff-file "$DIFF" --bin "$FAKE" "$@" \
    > "$TEST_TMP/out-$tag.json" 2> "$TEST_TMP/err-$tag.txt"
  RC=$?
  t1="$(date +%s)"; ELAPSED=$((t1 - t0))
  OUT="$(cat "$TEST_TMP/out-$tag.json")"
  COUNT="$(cat "$FAKE_COUNT_FILE" 2>/dev/null || echo 0)"
  OUT_FILE="$TEST_TMP/out-$tag.json"
}
json_field() {
  node -e 'const fs=require("fs"); const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8").trim());
    const v=o[process.argv[2]];
    process.stdout.write(v===undefined?"<missing>":(v===null?"<null>":String(v)));' "$1" "$2"
}
runner_timeouts() { grep -E '^[0-9]+[smh]$' "$TIMEOUT_LOG" 2>/dev/null || true; }
timeout_secs() {
  local v="$1"
  case "$v" in
    *m) printf '%s' "$(( ${v%m} * 60 ))" ;;
    *s) printf '%s' "${v%s}" ;;
    *h) printf '%s' "$(( ${v%h} * 3600 ))" ;;
    *) if [[ "$v" =~ ^[0-9]+$ ]]; then printf '%s' "$(( v / 1000 ))"; fi ;;
  esac
}

# Mutant scripts dir: symlink every scripts entry except dispatch-review.sh, copy that file.
make_mutant() {
  local dest="$1"
  mkdir -p "$dest"
  local entry base
  for entry in "$REPO_ROOT"/scripts/*; do
    base="$(basename "$entry")"
    [ "$base" = "dispatch-review.sh" ] && continue
    ln -s "$entry" "$dest/$base"
  done
  cp "$REPO_ROOT/scripts/dispatch-review.sh" "$dest/dispatch-review.sh"
}

# ── 1. Chinese field names first, valid English second -> reviewed, one re-ask ──
FAKE_SEQ=cn_then_ok run_dr q1
assert_eq "$RC" "0" "q1: second English answer is reviewed (exit 0)"
assert_eq "$(json_field "$OUT_FILE" status)" "reviewed" "q1: final status reviewed"
assert_eq "$(json_field "$OUT_FILE" verdict)" "SHIP-AS-IS" "q1: final verdict parsed"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "1" "q1: format_retries is 1"
assert_eq "$COUNT" "2" "q1: fake runner called exactly twice"
assert_contains "$OUT" '"format_retry_first_reason": "response wrapped block has no single valid anchored VERDICT line"' \
  "q1: first reason is the VERDICT error"
assert_contains "$OUT" '"format_retry_first_raw_log": "'
assert_not_contains "$(cat "$FAKE_PROMPT_DIR/prompt.1")" "Retry notice:" "q1: first prompt carries no retry note"
assert_contains "$(cat "$FAKE_PROMPT_DIR/prompt.2")" "Retry notice:" "q1: second prompt carries the retry notice"
assert_contains "$(cat "$FAKE_PROMPT_DIR/prompt.2")" "field names were translated" "q1: retry notice explains translated field names"
assert_contains "$(cat "$FAKE_PROMPT_DIR/prompt.2")" "VERDICT line is missing" "q1: retry notice names the missing VERDICT line"
# Negative control (environment switch): disable the outer self-retry -> no re-ask, red.
FAKE_SEQ=cn_then_ok AUTOPILOT_REVIEW_SELF_RETRY=0 run_dr q1neg
assert_eq "$RC" "1" "q1 negative control: without self-retry the Chinese answer is no_verdict"
assert_eq "$COUNT" "1" "q1 negative control: only one call without self-retry"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "<missing>" "q1 negative control: no format_retries field"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q1 negative control: not reviewed"

# ── 2. Chinese field names twice -> no_verdict, never guess a verdict ──
FAKE_SEQ=cn_always run_dr q2
assert_eq "$RC" "1" "q2: two Chinese answers still exit 1"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q2: final status no_verdict"
assert_eq "$(json_field "$OUT_FILE" verdict)" "<null>" "q2: verdict stays null (no Chinese guess)"
assert_not_contains "$OUT" '"verdict": "SHIP-AS-IS"' "q2: Chinese 無需修改 is not read as SHIP-AS-IS"
assert_not_contains "$OUT" '"verdict": "FIX-THEN-SHIP"' "q2: Chinese is not read as FIX-THEN-SHIP"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "1" "q2: format_retries is 1"
assert_eq "$COUNT" "2" "q2: fake runner called twice"
# Negative control (environment switch): with the outer retry off -> only one call, red.
FAKE_SEQ=cn_always AUTOPILOT_REVIEW_SELF_RETRY=0 run_dr q2neg
assert_eq "$COUNT" "1" "q2 negative control: only one call without self-retry"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "<missing>" "q2 negative control: no format_retries field"
assert_eq "$RC" "1" "q2 negative control: still no_verdict"

# ── 3. Anti-gaming rejects (size cap, prompt leakage) are never re-asked ──
FAKE_SEQ=oversize_then_ok run_dr q3size
assert_eq "$RC" "1" "q3 size cap: rejected exit 1"
assert_eq "$COUNT" "1" "q3 size cap: not re-asked (one call)"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "<missing>" "q3 size cap: no format_retries field"
assert_eq "$(json_field "$OUT_FILE" status)" "no_verdict" "q3 size cap: no_verdict"
FAKE_SEQ=leak_then_ok run_dr q3leak
assert_eq "$RC" "1" "q3 leakage: rejected exit 1"
assert_eq "$COUNT" "1" "q3 leakage: not re-asked (one call)"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "<missing>" "q3 leakage: no format_retries field"
assert_contains "$OUT" "prompt-text leakage" "q3 leakage: leakage reason preserved"

# Negative control (mutant): loosen the re-ask predicate to any no_verdict -> anti-gaming
# results ARE re-asked and become reviewed, so the q3 assertions above would go red.
# (anchor moved 01MAHB15Z5J0B876MW1Z67MVT2: the predicate now matches a Set of two re-askable
# errors — the VERDICT-line error plus the missing-proof-fields error — so the loosening
# mutation targets `REASKABLE.has(o.error)`, formerly the literal `o.error ===` comparison.)
MUT_Q3="$TEST_TMP/mut-q3"
make_mutant "$MUT_Q3"
sed_mutate "$MUT_Q3/dispatch-review.sh" \
  's/o && o.status === "no_verdict" && o.format_reject === true/o \&\& o.status === "no_verdict" \&\& true/'
sed_mutate "$MUT_Q3/dispatch-review.sh" \
  's/&& REASKABLE.has(o.error) ? 0 : 1);/\&\& true ? 0 : 1);/'
DR_SCRIPT="$MUT_Q3/dispatch-review.sh" FAKE_SEQ=oversize_then_ok run_dr q3mut
assert_eq "$COUNT" "2" "q3 negative control mutant: loose predicate re-asks the size-cap reject"
assert_eq "$(json_field "$OUT_FILE" status)" "reviewed" "q3 negative control mutant: loose predicate turns the reject into reviewed (q3 goes red)"

# ── 4. Timeout budget: short timeout / little remaining time does not re-ask; the
#      second attempt receives a strictly smaller --timeout; total stays within --timeout ──
PATH="$TIMEOUT_BIN:$PATH" FAKE_SEQ=cn_then_ok run_dr q4short --timeout 30s
assert_eq "$COUNT" "1" "q4 short timeout: remaining < 60s does not re-ask"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "<missing>" "q4 short timeout: no format_retries"
assert_eq "$RC" "1" "q4 short timeout: no_verdict preserved"
assert_eq "$(runner_timeouts | wc -l | tr -d ' ')" "1" "q4 short timeout: one runner timeout invocation"
# Negative control (mutant): drop the 60-second floor -> the 30s caller is re-asked, red.
MUT_Q4="$TEST_TMP/mut-q4"
make_mutant "$MUT_Q4"
sed_mutate "$MUT_Q4/dispatch-review.sh" \
  's/if \[ "$_dr_outer_remaining_s" -ge 60 \]; then/if [ "$_dr_outer_remaining_s" -ge 0 ]; then/'
PATH="$TIMEOUT_BIN:$PATH" DR_SCRIPT="$MUT_Q4/dispatch-review.sh" FAKE_SEQ=cn_then_ok run_dr q4shortmut --timeout 30s
assert_eq "$COUNT" "2" "q4 negative control mutant: without the 60s floor the short timeout re-asks (q4 goes red)"

# Retry allowed: --timeout appears mid-argv; first call spends ~1s; second timeout < original.
PATH="$TIMEOUT_BIN:$PATH" FAKE_SEQ=cn_then_ok_slow run_dr q4long --effort xhigh --timeout 120s --context-window off
assert_eq "$RC" "0" "q4 long timeout: retry succeeds"
assert_eq "$COUNT" "2" "q4 long timeout: re-asked once"
T1_SECS="$(timeout_secs "$(runner_timeouts | sed -n '1p')")"
T2_SECS="$(timeout_secs "$(runner_timeouts | sed -n '2p')")"
assert_eq "$T1_SECS" "120" "q4 long timeout: first attempt got the caller timeout"
[ -n "$T2_SECS" ] && [ "$T2_SECS" -lt "$T1_SECS" ] || fail "q4 long timeout: second timeout ($T2_SECS) must be smaller than first ($T1_SECS)"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
[ "$T2_SECS" -le 119 ] || fail "q4 long timeout: second timeout ($T2_SECS) must subtract the ~1s already spent"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
[ "$ELAPSED" -le 120 ] || fail "q4 long timeout: total elapsed ($ELAPSED) exceeded --timeout 120s"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

# Missing --timeout: default 5m is used, and the retry invocation gets --timeout appended.
PATH="$TIMEOUT_BIN:$PATH" FAKE_SEQ=cn_then_ok run_dr q4default
assert_eq "$COUNT" "2" "q4 default timeout: re-asked once"
assert_eq "$(timeout_secs "$(runner_timeouts | sed -n '1p')")" "300" "q4 default timeout: first attempt uses default 5m"
T2_DEF="$(timeout_secs "$(runner_timeouts | sed -n '2p')")"
[ -n "$T2_DEF" ] && [ "$T2_DEF" -lt 300 ] || fail "q4 default timeout: appended --timeout ($T2_DEF) must be smaller than default 300s"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

# ── 5. Self-retry disabled by env switch or by an existing retry note ──
FAKE_SEQ=cn_then_ok run_dr q5negctl
assert_eq "$COUNT" "2" "q5 negative control: without the switches the same input re-asks"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "1" "q5 negative control: format_retries present"
FAKE_SEQ=cn_then_ok AUTOPILOT_REVIEW_SELF_RETRY=0 run_dr q5switch
assert_eq "$COUNT" "1" "q5: AUTOPILOT_REVIEW_SELF_RETRY=0 disables the outer wrapper"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "<missing>" "q5: switch 0 adds no format_retries"
FAKE_SEQ=cn_then_ok AUTOPILOT_REVIEW_RETRY_NOTE="previous format failure" run_dr q5note
assert_eq "$COUNT" "1" "q5: existing AUTOPILOT_REVIEW_RETRY_NOTE disables the outer wrapper"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "<missing>" "q5: existing retry note adds no format_retries"
assert_contains "$(cat "$FAKE_PROMPT_DIR/prompt.1")" "Retry notice: your previous answer" \
  "q5: existing retry note still reaches the prompt"

# ── 7-ish. Closing reminder sanity (part A also pinned in prompt-skeleton.test.sh) ──
FAKE_SEQ=ok run_dr q7
assert_eq "$RC" "0" "q7: ok answer reviewed"
TAIL6="$(tail -n 6 "$FAKE_PROMPT_DIR/prompt.1")"
assert_contains "$TAIL6" "VERDICT: SHIP-AS-IS" "q7: closing reminder names VERDICT: SHIP-AS-IS"
assert_contains "$TAIL6" "FIX-THEN-SHIP" "q7: closing reminder names FIX-THEN-SHIP"
BEGIN_REAL="$(printf '%s\n' "$(cat "$FAKE_PROMPT_DIR/prompt.1")" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
assert_contains "$TAIL6" "$BEGIN_REAL" "q7: closing reminder repeats the actual BEGIN marker line"
assert_not_contains "$TAIL6" "NO-FINDING-PROOF: checked=" "q7: closing reminder has no copyable proof example"

# ── 8. TERM stops the review rail: the outer exits 143 and the re-ask inner goes down
#      with it ──
# The caller TERMs the rail on stop. Asserted here, inside ONE five-second budget that
# starts just before the TERM is sent (no extra time on top): the outer's 143 and the
# INNER layer's disappearance. Whether the engine process itself is supposed to stop is a
# separate ticket — the fake engine blocks until signaled (60s safe timeout) and never
# watches its ancestors, so a dying inner layer cannot fake the engine's death.
# term_case <tag> <block_call> <seq> [expect_gone]: spawn in the background with an isolated
# TMPDIR, TERM once the runner of call <block_call> is blocking, then assert: 143 within 5s
# and — with expect_gone=1 (the default) — the recorded inner pid gone and no temp dirs
# left. With expect_gone=0 (the mutant negative control) only the exit shape is asserted
# and the caller reads TERM_GONE. Before returning, reaps ONLY the pids the runner recorded
# (fake engine + `timeout` outlive the stopped review; the no-forwarding mutant's inner
# survivor dies there too).
term_case() {
  local tag="$1" block_call="$2" seq="$3" expect_gone="${4:-1}" script="${DR_SCRIPT:-$DR}"
  local iso_tmp="$TEST_TMP/term-$tag-tmp" block_dir="$TEST_TMP/term-$tag-block"
  rm -rf "$iso_tmp" "$block_dir" "$TEST_TMP/out-$tag.json" "$TEST_TMP/err-$tag.txt"
  mkdir -p "$iso_tmp" "$block_dir"
  rm -rf "$FAKE_PROMPT_DIR"; mkdir -p "$FAKE_PROMPT_DIR"
  printf '0' > "$FAKE_COUNT_FILE"
  : > "$TIMEOUT_LOG"
  local t0 rc dt waited=0 bg gone p pidline run_pid to_pid inner_pid
  TMPDIR="$iso_tmp" FAKE_SEQ="$seq" FAKE_BLOCK_DIR="$block_dir" \
    bash "$script" --runner codex --model gpt-test --diff-file "$DIFF" --bin "$FAKE" \
    > "$TEST_TMP/out-$tag.json" 2> "$TEST_TMP/err-$tag.txt" &
  bg=$!
  while [ ! -f "$block_dir/call.$block_call.blocking" ] && [ "$waited" -lt 100 ]; do
    sleep 0.1
    waited=$((waited + 1))
  done
  assert_file_exists "$block_dir/call.$block_call.blocking" \
    "term $tag: runner of call $block_call is blocking before TERM"
  t0="$(date +%s)"
  kill -TERM "$bg" 2>/dev/null || true
  rc=0
  wait "$bg" 2>/dev/null || rc=$?
  dt=$(( $(date +%s) - t0 ))
  assert_eq "$rc" "143" "term $tag: outer exits 143"
  # 10s: the outer's stop now also waits for the inner layer's own teardown (its
  # _dr_stop_child 2s backstop plus engine death) before removing the tmpdir and exiting —
  # deliberate, so the kill has landed before the outer disappears. A hang still trips this.
  [ "$dt" -lt 10 ] || fail "term $tag: outer took ${dt}s, must end within 10s"
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  # Same five-second budget, no extra time: the inner layer must be gone before the same
  # deadline. ONLY the inner pid (third field of the pids file) is asserted — the engine
  # and its `timeout` wrapper outlive a stopped review, so asserting their death here
  # would be exactly the fake pass this test once had.
  gone=0
  while [ "$(date +%s)" -lt $((t0 + 5)) ]; do
    gone=1
    for pidline in "$block_dir"/call.*.pids; do
      [ -f "$pidline" ] || continue
      run_pid=""; to_pid=""; inner_pid=""
      read -r run_pid to_pid inner_pid < "$pidline"
      if [ -z "$inner_pid" ] || kill -0 "$inner_pid" 2>/dev/null; then gone=0; fi
    done
    [ "$gone" = 1 ] && break
    sleep 0.2
  done
  TERM_GONE="$gone"
  if [ "$expect_gone" = "1" ]; then
    assert_eq "1" "$gone" "term $tag: the inner review layer is gone within the shared 5s (engine lifetime out of scope here)"
    assert_eq "0" "$(find "$iso_tmp" -name 'dispatch-review-*' ! -name 'dispatch-review-log-*' 2>/dev/null | wc -l | tr -d ' ')" \
      "term $tag: no temp dirs left in the isolated TMPDIR"
  fi
  # Reap ONLY the pids this test recorded: the fake engine and its `timeout` wrapper are
  # still alive by design after a stopped review, and the no-forwarding mutant leaves the
  # inner alive too. No process-name searches, no pids outside these files.
  for pidline in "$block_dir"/call.*.pids; do
    [ -f "$pidline" ] || continue
    for p in $(cat "$pidline"); do
      [ -n "$p" ] || continue
      # A recorded parent can be the user's systemd, and an unreadable name proves nothing: signal neither.
      c="$(cat "/proc/$p/comm" 2>/dev/null)" || c=""; [ -n "$c" ] && [ "$c" != systemd ] || continue
      if kill -0 "$p" 2>/dev/null; then kill -9 "$p" 2>/dev/null || true; fi
    done
  done
}
term_case t1 1 block_first
term_case t2 2 cn_then_block

# Negative control (mutant): forwarding removed — the trap stops only the outer, the
# backgrounded inner and its runner survive orphaned, and both TERM cases above go red.
# The mutant removes BOTH the outer trap's kill and its wait (the wait alone would keep the
# outer alive until the inner finishes naturally): the outer then exits at once without
# forwarding, and the backgrounded inner plus its runner survive orphaned — both TERM cases
# above go red.
MUT_TERM="$TEST_TMP/mut-term"
make_mutant "$MUT_TERM"
sed_mutate "$MUT_TERM/dispatch-review.sh" -e 's/kill -s "\$2" "\$_target" 2>\/dev\/null/true/'
sed_mutate "$MUT_TERM/dispatch-review.sh" -e 's/^      wait "\$_target" 2>\/dev\/null$/true/'
DR_SCRIPT="$MUT_TERM/dispatch-review.sh" term_case t1mut 1 block_first 0
assert_eq "0" "$TERM_GONE" "term negative control: without forwarding the inner survives (t1mut goes red)"
DR_SCRIPT="$MUT_TERM/dispatch-review.sh" term_case t2mut 2 cn_then_block 0
assert_eq "0" "$TERM_GONE" "term negative control: without forwarding the inner survives (t2mut goes red)"

# No signal: exit code and output are exactly the foreground form's.
FAKE_SEQ=cn_then_ok run_dr t3
assert_eq "$RC" "0" "no-signal: exit 0 unchanged"
assert_eq "$(json_field "$OUT_FILE" status)" "reviewed" "no-signal: status reviewed"
assert_eq "$(json_field "$OUT_FILE" verdict)" "SHIP-AS-IS" "no-signal: verdict parsed"
assert_eq "$(json_field "$OUT_FILE" format_retries)" "1" "no-signal: the re-ask is still recorded"
assert_eq "$COUNT" "2" "no-signal: runner called exactly twice"

finalize_test
