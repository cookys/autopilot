#!/usr/bin/env bash
# PostToolUse context-budget reminders: one full land checklist per tier, then a one-line
# nag only after AUTOPILOT_CONTEXT_BUDGET_NAG_INTERVAL more tokens (default 20000), and
# silence for that tier once the seat store has a handoff newer than the tier's fire,
# except one end-the-turn reminder on the next PostToolUse after the handoff lands.
# Stop gate (context-land-gate) is not under test. HOME and state live under a scratch dir.
set -u

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
BUDGET="$REPO_ROOT/hooks/context-budget.js"

TMP="$(mktemp -d "/dev/shm/context-budget-nag-once-XXXXXX")"
export AUTOPILOT_MANAGED_SETTINGS_FILE="$TMP/.no-managed-settings.json"
trap 'rm -rf "$TMP"' EXIT

LIVE="$TMP/live"; XDG="$TMP/xdg"; PROJ="$TMP/proj"
mkdir -p "$LIVE/context" "$XDG" "$PROJ/.claude" "$TMP/home" "$TMP/claude"
chmod 0700 "$LIVE" "$XDG"
export HOME="$TMP/home" CLAUDE_CONFIG_DIR="$TMP/claude" CLAUDE_PROJECT_DIR="$PROJ" AUTOPILOT_LIVE_DIR="$LIVE"
export XDG_RUNTIME_DIR="$XDG" AUTOPILOT_CONTEXT_BUDGET_DIR="$TMP/state" AUTOPILOT_HANDOFF_ROOT="$TMP/hroot"
export AUTOPILOT_CONTEXT_BUDGET_T1=100000 AUTOPILOT_CONTEXT_BUDGET_T2=150000 AUTOPILOT_CONTEXT_BUDGET_T3=700000
export AUTOPILOT_CONTEXT_BUDGET_STEP=0
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW DISABLE_AUTO_COMPACT DISABLE_COMPACT AUTOPILOT_CONTEXT_BUDGET_MODE
unset AUTOPILOT_CONTEXT_BUDGET_NAG_INTERVAL

QUIET_FLEET="$TMP/quiet-fleet.sh"
cat > "$QUIET_FLEET" <<'SH'
#!/usr/bin/env bash
case "$*" in
  *--check*) echo '{"last_operator":""}' ;;
  *) true ;;
esac
SH
chmod +x "$QUIET_FLEET"
export FLEET_BIN="$QUIET_FLEET"
export FLEET_ADDRESS="cookys/testhost/pm--claude"

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf 'ok — %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL — %s\n' "$1"; }

use_sid() {
  SID="$1"
  export CLAUDE_CODE_SESSION_ID="$SID"
  TRANSCRIPT="$TMP/transcript-$SID.jsonl"
  PAYLOAD="{\"transcript_path\":\"$TRANSCRIPT\",\"session_id\":\"$SID\",\"cwd\":\"$PROJ\"}"
  STATE="$TMP/state/$SID.json"
  LOG="$TMP/state/$SID.remind.log"
}
use_context() {
  printf '%s\n' "{\"timestamp\":\"2026-10-12T08:00:00.000Z\",\"message\":{\"usage\":{\"input_tokens\":2,\"cache_read_input_tokens\":$1,\"cache_creation_input_tokens\":0,\"output_tokens\":10}}}" > "$TRANSCRIPT"
  cat > "$LIVE/context/$SID.json" <<JSON
{"cc_version":"2.1.296","schema_version":1,"session_id":"$SID",
 "model":{"display_name":"test","id":"claude-opus-5[1m]"},
 "context_window":{"context_window_size":1000000,"total_input_tokens":$1,
   "current_usage":{"input_tokens":2,"cache_read_input_tokens":$1,"cache_creation_input_tokens":0,"output_tokens":10},
   "used_percentage":0},
 "written_at":"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"}
JSON
}
fire() {
  printf '%s' "$PAYLOAD" | node "$BUDGET" >/dev/null 2>"$TMP/fire.err"
  echo $?
}
NOTE_JSON='{"intent":"把交接模型段入口做完並過驗證，讓每個席位壓縮後都拿到有內容的交接","next_steps":[{"kind":"wait","text":"等 PM 對下一階段的裁定","who":"pm"}],"decisions":[],"traps":[],"open_questions":[],"landing":["none"]}'
write_note() {
  local json="$NOTE_JSON"
  [ -n "${1:-}" ] && json="${NOTE_JSON/\"traps\":[]/\"traps\":[\"$1\"]}"
  printf '%s' "$json" | node "$REPO_ROOT/scripts/handoff-note.js" --seat pm--claude --role pm --trigger stop --cwd "$PROJ" >/dev/null 2>&1
}

# (a) handoff in the store is newer than this tier's fire → five calls, zero reminders.
use_sid "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
use_context 160000
ec=$(fire)
err="$(cat "$TMP/fire.err")"
if printf '%s' "$err" | grep -q '先落地'; then ok "a seed fire is the full checklist"; else bad "a seed fire missing full checklist (exit $ec): $err"; fi
if write_note "a-landed"; then
  ok "a write_note succeeded"
else
  bad "a write_note failed"
fi
a_full=0; a_other=0; a_landed=0
for i in 1 2 3 4 5; do
  # Each step grows by more than the nag interval, so a broken handoff check would still speak.
  use_context $((160000 + i * 25000))
  ec=$(fire)
  err="$(cat "$TMP/fire.err")"
  if printf '%s' "$err" | grep -q '先落地'; then a_full=$((a_full+1));
  elif printf '%s' "$err" | grep -q '交接已寫好，結束這一輪'; then a_landed=$((a_landed+1));
  elif [ -n "$(printf '%s' "$err" | tr -d '[:space:]')" ]; then a_other=$((a_other+1)); fi
  [ "$ec" = 0 ] || a_other=$((a_other+1))
done
if [ "$a_full" -eq 0 ] && [ "$a_other" -eq 0 ] && [ "$a_landed" -eq 1 ]; then ok "a after a newer handoff: one end-the-turn reminder, then silence"; else bad "a expected one landed reminder, full=$a_full other=$a_other landed=$a_landed"; fi

# (b) no handoff: one full text, then nothing until +20000 tokens, and that next output is one line.
use_sid "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee"
b_full=0; b_line=0
for i in 1 2 3 4 5; do
  use_context 160000
  fire >/dev/null
  err="$(cat "$TMP/fire.err")"
  if printf '%s' "$err" | grep -q '先落地'; then b_full=$((b_full+1));
  elif [ -n "$(printf '%s' "$err" | tr -d '[:space:]')" ]; then b_line=$((b_line+1)); fi
done
if [ "$b_full" -eq 1 ] && [ "$b_line" -eq 0 ]; then ok "b flat usage: one full checklist and no one-liners"; else bad "b flat full=$b_full line=$b_line"; fi
use_context 180000
ec=$(fire)
err="$(cat "$TMP/fire.err")"
if [ "$ec" = 0 ] && printf '%s' "$err" | grep -q 'T2' && printf '%s' "$err" | grep -q 'handoff' && ! printf '%s' "$err" | grep -q '先落地'; then
  ok "b +20000 tokens is one line, not the checklist"
else
  bad "b +20000 expected one line exit 0, got exit $ec: $err"
fi
use_context 185000
ec=$(fire)
err="$(cat "$TMP/fire.err")"
if [ "$ec" = 0 ] && [ -z "$(printf '%s' "$err" | tr -d '[:space:]')" ]; then ok "b under +20000 after the one-liner stays silent"; else bad "b short growth still spoke (exit $ec): $err"; fi
if [ -f "$LOG" ] && grep -q 't2 chars=.*完整段' "$LOG" && grep -q 't2 chars=.*一行' "$LOG"; then ok "b remind log records tier, length, full and one-line"; else bad "b remind log missing: $(cat "$LOG" 2>/dev/null)"; fi

# (c) crossing into the next tier posts the full checklist again.
use_sid "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee"
c_full=0
use_context 160000; fire >/dev/null
use_context 160000; fire >/dev/null
use_context 700000
ec=$(fire)
err="$(cat "$TMP/fire.err")"
c_log="$(cat "$LOG" 2>/dev/null || true)"
fulls=$(printf '%s\n' "$c_log" | grep -c '完整段' || true)
if [ "$ec" = 0 ] && printf '%s' "$err" | grep -q '先落地' && printf '%s' "$err" | grep -q 'T3' && [ "$fulls" -eq 2 ]; then
  ok "c next tier posts the full checklist once more"
else
  bad "c expected a second full T3, exit $ec fulls=$fulls: $err"
fi

# (d) corrupt state: exit 0, no reminder, one log line.
use_sid "dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee"
mkdir -p "$TMP/state"
printf '{{{corrupt' > "$STATE"
use_context 160000
ec=$(fire)
err="$(cat "$TMP/fire.err")"
if [ "$ec" = 0 ] && [ -z "$(printf '%s' "$err" | tr -d '[:space:]')" ] && [ -f "$LOG" ] && [ "$(wc -l < "$LOG" | tr -d ' ')" -ge 1 ]; then
  ok "d corrupt state fails open and appends a log line"
else
  bad "d expected silent exit 0 plus a log line, exit $ec log=$(cat "$LOG" 2>/dev/null) err=$err"
fi

# (e) Hard trigger emits a T2 decision below the land T2. Nag state must follow landFire.soft:
# one full paste, then a one-liner only after +20000, then silence once a newer handoff lands.
# A reset that deletes nag.t2 on every call below land T2 re-pastes the full checklist.
saved_t2="${AUTOPILOT_CONTEXT_BUDGET_T2}"
export AUTOPILOT_CONTEXT_BUDGET_T2=850000
use_sid "eeeeeeee-bbbb-cccc-dddd-eeeeeeeeeeee"
use_context 270000
ec=$(fire)
err="$(cat "$TMP/fire.err")"
if [ "$ec" = 0 ] && printf '%s' "$err" | grep -q '先落地'; then ok "e soft-band seed is the full checklist"; else bad "e seed expected full exit 0, got $ec: $err"; fi
use_context 270000
ec=$(fire)
err="$(cat "$TMP/fire.err")"
if [ "$ec" = 0 ] && [ -z "$(printf '%s' "$err" | tr -d '[:space:]')" ]; then ok "e flat soft-band usage stays silent"; else bad "e flat re-fired (exit $ec): $err"; fi
use_context 295000
ec=$(fire)
err="$(cat "$TMP/fire.err")"
if [ "$ec" = 0 ] && printf '%s' "$err" | grep -q 'T2' && printf '%s' "$err" | grep -q 'handoff' && ! printf '%s' "$err" | grep -q '先落地'; then
  ok "e +25000 in the soft band is one line"
else
  bad "e +25000 expected one line exit 0, got exit $ec: $err"
fi
if write_note "e-landed"; then ok "e write_note succeeded"; else bad "e write_note failed"; fi
e_spoke=0; e_landed=0
for i in 1 2 3 4 5; do
  use_context $((295000 + i * 25000))
  ec=$(fire)
  err="$(cat "$TMP/fire.err")"
  if printf '%s' "$err" | grep -q '交接已寫好，結束這一輪'; then e_landed=$((e_landed+1));
  elif [ "$ec" != 0 ] || [ -n "$(printf '%s' "$err" | tr -d '[:space:]')" ]; then e_spoke=$((e_spoke+1)); fi
done
if [ "$e_spoke" -eq 0 ] && [ "$e_landed" -eq 1 ]; then ok "e newer handoff: one end-the-turn reminder, then silence"; else bad "e expected one landed reminder then silence, spoke=$e_spoke landed=$e_landed"; fi
if [ -f "$LOG" ] && grep -q 'soft chars=.*完整段' "$LOG" && grep -q 'soft chars=.*一行' "$LOG"; then
  ok "e remind log keys the soft band"
else
  bad "e remind log missing soft tier: $(cat "$LOG" 2>/dev/null)"
fi
export AUTOPILOT_CONTEXT_BUDGET_T2="$saved_t2"

printf '\n%s\n' "context-budget-nag-once: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
