# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# dispatch-review.sh --last-message regression:
# - the opt-in mode parses verdict/findings from the engine's LAST message only
#   (codex --output-last-message sidecar, then stdout/JSONL fallback; and a
#   non-codex runner's last frame);
# - a last message with no usable frame never falls back to an earlier message;
# - without the flag the existing single-message behaviour and the existing
#   multi-frame rejection are unchanged.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/lib/dispatch-review-fixtures.sh"

export DISPATCH_QUIET=1
export AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_REVIEW_INFLIGHT_GUARD=0

LAST_MSG_STUB="$TEST_TMP/lastmsg-engine"
cat > "$LAST_MSG_STUB" <<'STUB'
#!/usr/bin/env bash
prompt=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--prompt-file" ] && [ -f "$a" ]; then
    prompt="$(cat "$a")"
  fi
  prev="$a"
done
if [ -z "$prompt" ]; then
  prompt="$(cat)"
fi

sidecar=""
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  if [ "${args[$i]}" = "--output-last-message" ]; then
    i=$((i + 1))
    if [ "$i" -lt "${#args[@]}" ]; then
      sidecar="${args[$i]}"
    fi
  fi
  i=$((i + 1))
done
if [ -n "${LASTMSG_ARGS_FILE:-}" ]; then
  printf '%s\n' "$@" > "$LASTMSG_ARGS_FILE"
fi

begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
if [ -z "$begin" ] || [ -z "$end" ]; then
  exit 0
fi

first_block() {
  printf '%s\n' \
    "$begin" \
    'VERDICT: FIX-THEN-SHIP' \
    'FINDINGS: earlier message finding' \
    "$end"
}
second_block() {
  printf '%s\n' \
    "$begin" \
    'VERDICT: SHIP-AS-IS' \
    'FINDINGS: none' \
    'NO-FINDING-PROOF: checked=second message diff and its acceptance surfaces; evidence=the second message traced each changed branch; conclusion=no concrete must-fix discrepancy remains in the second message' \
    "$end"
}

case "${LASTMSG_MODE:-single}" in
  single)
    first_block
    if [ -n "$sidecar" ]; then first_block > "$sidecar"; fi
    ;;
  sidecar_final)
    first_block
    second_block
    if [ -n "$sidecar" ]; then second_block > "$sidecar"; fi
    ;;
  frames_fallback)
    # The stub does not write the sidecar: extraction must pick the last frame
    # from stdout.
    first_block
    second_block
    ;;
  sidecar_no_frame)
    # Final message is prose with no frame; the earlier stdout frame must not be
    # used as a fallback when --last-message is on.
    first_block
    if [ -n "$sidecar" ]; then
      printf '%s\n' 'The final message has no structured review frame.' > "$sidecar"
    fi
    ;;
  jsonl_messages)
    M1="$(first_block)" M2="$(second_block)" node -e '
      const out = (t) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: t } });
      process.stdout.write(out(process.env.M1) + "\n" + out(process.env.M2) + "\n");
    '
    ;;
  *)
    first_block
    ;;
esac
exit 0
STUB
chmod +x "$LAST_MSG_STUB"

LASTMSG_ARGS_FILE="$TEST_TMP/lastmsg.args"
export LASTMSG_ARGS_FILE

json_result() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => s += d).on("end", () => {
      let obj = null;
      for (const l of s.split(/\n/)) {
        if (l.startsWith("{") && l.endsWith("}")) {
          try { obj = JSON.parse(l); } catch (_e) {}
        }
      }
      if (!obj) process.exit(2);
      const v = obj[process.argv[1]];
      process.stdout.write(v === null ? "null" : typeof v === "string" ? v : JSON.stringify(v));
    });
  ' "$1"
}

# 1. Baseline without the flag: a single-message response is reviewed exactly as
#    before and the runner receives no --output-last-message sidecar flag.
rm -f "$LASTMSG_ARGS_FILE"
OUT="$(LASTMSG_MODE=single "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$LAST_MSG_STUB" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "single message without --last-message exits 0"
assert_eq "reviewed" "$(printf '%s' "$OUT" | json_result status)" "single message without flag stays reviewed"
assert_eq "FIX-THEN-SHIP" "$(printf '%s' "$OUT" | json_result verdict)" "single message without flag keeps its verdict"
assert_eq "earlier message finding" "$(printf '%s' "$OUT" | json_result findings)" "single message without flag keeps its findings"
assert_not_contains "$(paste -sd ' ' "$LASTMSG_ARGS_FILE")" '--output-last-message' \
  "without --last-message codex receives no last-message sidecar flag"

# 2. Single-message opt-in passes the sidecar flag and still parses the same verdict.
rm -f "$LASTMSG_ARGS_FILE"
OUT="$(LASTMSG_MODE=single "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$LAST_MSG_STUB" --last-message 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "single message with --last-message exits 0"
assert_eq "reviewed" "$(printf '%s' "$OUT" | json_result status)" "single message with flag stays reviewed"
assert_eq "FIX-THEN-SHIP" "$(printf '%s' "$OUT" | json_result verdict)" "single message with flag keeps its verdict"
assert_contains "$(paste -sd ' ' "$LASTMSG_ARGS_FILE")" '--output-last-message' \
  "--last-message passes codex the last-message sidecar flag"

# 3. Multi-message fixture with a codex last-message sidecar: stdout carries both
#    messages, the sidecar carries only the final one. --last-message takes the
#    last message's verdict and findings.
rm -f "$LASTMSG_ARGS_FILE"
OUT="$(LASTMSG_MODE=sidecar_final "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$LAST_MSG_STUB" --last-message 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "multi-message sidecar with --last-message exits 0"
assert_eq "reviewed" "$(printf '%s' "$OUT" | json_result status)" "multi-message sidecar is reviewed"
assert_eq "SHIP-AS-IS" "$(printf '%s' "$OUT" | json_result verdict)" "verdict comes from the LAST message (sidecar)"
assert_eq "none" "$(printf '%s' "$OUT" | json_result findings)" "findings come from the LAST message (sidecar)"
assert_contains "$(printf '%s' "$OUT" | json_result no_finding_proof)" 'second message' \
  "no-finding proof comes from the LAST message (sidecar)"

# 4. Same multi-message fixture WITHOUT the flag keeps current behaviour: the
#    existing locator rejects the second frame after END (fail-closed), and no
#    sidecar flag is synthesized.
rm -f "$LASTMSG_ARGS_FILE"
OUT="$(LASTMSG_MODE=sidecar_final "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$LAST_MSG_STUB" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "multi-message response without --last-message stays fail-closed"
assert_eq "no_verdict" "$(printf '%s' "$OUT" | json_result status)" "multi-message without flag remains no_verdict"
assert_eq "null" "$(printf '%s' "$OUT" | json_result verdict)" "multi-message without flag does not pick a verdict"
assert_not_contains "$(paste -sd ' ' "$LASTMSG_ARGS_FILE")" '--output-last-message' \
  "multi-message without flag still receives no sidecar flag"

# 5. stdout fallback (sidecar never written): a plain-text capture with two
#    frames is narrowed to the last frame when --last-message is opted in.
OUT="$(LASTMSG_MODE=frames_fallback "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$LAST_MSG_STUB" --last-message 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "two stdout frames with --last-message exits 0"
assert_eq "reviewed" "$(printf '%s' "$OUT" | json_result status)" "stdout last-frame fallback is reviewed"
assert_eq "SHIP-AS-IS" "$(printf '%s' "$OUT" | json_result verdict)" "stdout fallback verdict comes from the LAST frame"
assert_eq "none" "$(printf '%s' "$OUT" | json_result findings)" "stdout fallback findings come from the LAST frame"

# 6. JSONL multi-message capture (two agent_message events) with no sidecar:
#    --last-message extracts the final assistant message.
OUT="$(LASTMSG_MODE=jsonl_messages "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$LAST_MSG_STUB" --last-message 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "JSONL multi-message with --last-message exits 0"
assert_eq "reviewed" "$(printf '%s' "$OUT" | json_result status)" "JSONL multi-message is reviewed"
assert_eq "SHIP-AS-IS" "$(printf '%s' "$OUT" | json_result verdict)" "JSONL verdict comes from the LAST assistant message"
assert_contains "$(printf '%s' "$OUT" | json_result no_finding_proof)" 'second message' \
  "JSONL proof comes from the LAST assistant message"

# 7. Fail-closed last message: when the final message has no framed verdict,
#    --last-message must NOT fall back to the earlier valid frame.
OUT="$(LASTMSG_MODE=sidecar_no_frame "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$LAST_MSG_STUB" --last-message 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "frameless last message with --last-message exits 1"
assert_eq "no_verdict" "$(printf '%s' "$OUT" | json_result status)" "frameless last message fails closed"
assert_eq "null" "$(printf '%s' "$OUT" | json_result verdict)" "frameless last message never falls back to an earlier verdict"
#    Without the flag, the same fixture is just the earlier single frame (unchanged).
OUT="$(LASTMSG_MODE=sidecar_no_frame "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$LAST_MSG_STUB" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "frameless-sidecar fixture without flag exits 0"
assert_eq "reviewed" "$(printf '%s' "$OUT" | json_result status)" "without flag the stdout frame is reviewed as before"
assert_eq "FIX-THEN-SHIP" "$(printf '%s' "$OUT" | json_result verdict)" "without flag the stdout verdict is unchanged"

# 8. Non-codex runner: grok also takes the last frame with --last-message.
OUT="$(LASTMSG_MODE=frames_fallback "$SCRIPT" --runner grok --model grok-4.6 --diff-file "$DIFF" --bin "$LAST_MSG_STUB" --last-message 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "grok two-frame response with --last-message exits 0"
assert_eq "reviewed" "$(printf '%s' "$OUT" | json_result status)" "grok last-frame response is reviewed"
assert_eq "SHIP-AS-IS" "$(printf '%s' "$OUT" | json_result verdict)" "grok verdict comes from the LAST frame"
assert_eq "none" "$(printf '%s' "$OUT" | json_result findings)" "grok findings come from the LAST frame"

finalize_test
