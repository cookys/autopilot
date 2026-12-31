# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# context-land-gate — T2/T3 land checklist (hooks/context-budget.js) plus the Stop gate (hooks/context-land-gate.js).
# (a) T2 fired, no handoff -> Stop blocked   (b) handoff after the fire -> silent (no restart line, no dispatch)
# (c) blocked twice -> third stop allowed + audit line   (d) T3 repeats the block; a landed T3 is silent
# (e) subagent never blocked   (f) mode off never blocks   (g) no fire -> no block
# HOME, XDG_RUNTIME_DIR, live dir and state dir are scratch dirs; nothing live is read or written.
set -u

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
BUDGET="$REPO_ROOT/hooks/context-budget.js"
GATE="$REPO_ROOT/hooks/context-land-gate.js"

TMP="$(mktemp -d "/dev/shm/context-land-gate-XXXXXX")"
export AUTOPILOT_MANAGED_SETTINGS_FILE="$TMP/.no-managed-settings.json"
trap 'rm -rf "$TMP"' EXIT

SID="55555555-6666-7777-8888-999999999999"
LIVE="$TMP/live"; XDG="$TMP/xdg"; PROJ="$TMP/proj"
mkdir -p "$LIVE/context" "$XDG" "$PROJ/.claude" "$TMP/home" "$TMP/claude"
chmod 0700 "$LIVE" "$XDG"
export HOME="$TMP/home" CLAUDE_CONFIG_DIR="$TMP/claude" CLAUDE_PROJECT_DIR="$PROJ" AUTOPILOT_LIVE_DIR="$LIVE"
export XDG_RUNTIME_DIR="$XDG" AUTOPILOT_CONTEXT_BUDGET_DIR="$TMP/state" CLAUDE_CODE_SESSION_ID="$SID"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW DISABLE_AUTO_COMPACT DISABLE_COMPACT
unset AUTOPILOT_CONTEXT_BUDGET_T1 AUTOPILOT_CONTEXT_BUDGET_T2 AUTOPILOT_CONTEXT_BUDGET_T3 AUTOPILOT_CONTEXT_BUDGET_STEP AUTOPILOT_CONTEXT_BUDGET_MODE
# T2 is point x t2_ratio. The cap binds only when the formula exceeds point-33000: T2 above point-33000-gap becomes point-33000-gap (200k -> 150k, 250k -> 200k, autoCompactWindow 320k -> 270k); a 1M model with point <= 200k uses round((point-33000) x t2_ratio) (autoCompactWindow 200k -> 141950). 1M with none set stays 850k. These land-flow cases pin T2 to 150k by env; the window formula has its own cases at the end.
export AUTOPILOT_CONTEXT_BUDGET_T2=150000
HANDOFF="$LIVE/handoff/$SID.md"
# Seat store (P2): a sandboxed handoff root and a quiet fake fleet, so nothing real is read or written.
export AUTOPILOT_HANDOFF_ROOT="$TMP/hroot" QUIET_RESUME="$TMP/resume.txt"
QUIET_FLEET="$TMP/quiet-fleet.sh"
cat > "$QUIET_FLEET" <<'SH'
#!/usr/bin/env bash
case "$*" in
  *--check*) echo '{"last_operator":""}' ;;
  *) [ -f "$QUIET_RESUME" ] && cat "$QUIET_RESUME"; true ;;
esac
SH
chmod +x "$QUIET_FLEET"
export FLEET_BIN="$QUIET_FLEET"
STATE="$TMP/state/$SID.json"

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf 'ok — %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL — %s\n' "$1"; }

TRANSCRIPT="$TMP/transcript.jsonl"
PAYLOAD="{\"transcript_path\":\"$TRANSCRIPT\",\"session_id\":\"$SID\",\"cwd\":\"$PROJ\"}"
STOP_PAYLOAD="{\"session_id\":\"$SID\",\"cwd\":\"$PROJ\",\"hook_event_name\":\"Stop\"}"

use_context() {  # $1 = tokens (1M window, fresh live file)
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
fire() {  # run the PostToolUse hook; stderr in $TMP/fire.err, exit code echoed
  printf '%s' "$PAYLOAD" | node "$BUDGET" >/dev/null 2>"$TMP/fire.err"; echo $?
}
stop() {  # $1 optional extra json merged into the payload; prints the hook's stdout, stderr to $TMP/stop.err
  local payload="$STOP_PAYLOAD"
  if [ -n "${1:-}" ]; then payload="$(printf '%s' "$STOP_PAYLOAD" | node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8"));Object.assign(p,JSON.parse(process.argv[1]));process.stdout.write(JSON.stringify(p))' "$1")"; fi
  local rc
  printf '%s' "$payload" | node "$GATE" >"$TMP/stop.out" 2>"$TMP/stop.err"; rc=$?
  cat "$TMP/stop.out"
  if [ "$rc" -ne 0 ] || [ -s "$TMP/stop.out" ]; then
    printf 'STOP_FAILED rc=%s\n' "$rc" | tee "$TMP/stop.err" >&2
    [ -s "$TMP/stop.out" ] || printf 'STOP_FAILED rc=%s\n' "$rc"
  fi
  return "$rc"
}
undelivered() { node -e 'const f=process.argv[1],s=JSON.parse(require("fs").readFileSync(f,"utf8"));if(s.tierPrompted){delete s.tierPrompted[process.argv[2]];delete s.tierPrompted[String(process.argv[2]).toLowerCase()];}require("fs").writeFileSync(f,JSON.stringify(s))' "$STATE" "${1:-T2}"; }
NOTE_JSON='{"intent":"把交接模型段入口做完並過驗證，讓每個席位壓縮後都拿到有內容的交接","next_steps":[{"kind":"wait","text":"等 PM 對下一階段的裁定","who":"pm"}],"decisions":[],"traps":[],"open_questions":[],"landing":["none"]}'
write_note() {  # $1 = seat member name: file a valid model section through the real entry
  local role=worker; [ "$1" = "pm--claude" ] && role=pm
  local json="$NOTE_JSON"; [ -n "${2:-}" ] && json="${NOTE_JSON/\"traps\":[]/\"traps\":[\"$2\"]}"
  printf '%s' "$json" | node "$REPO_ROOT/scripts/handoff-note.js" --seat "$1" --role "$role" --trigger stop --cwd "$PROJ" >/dev/null 2>&1
}
note_path() { printf '%s/%s/%s' "$TMP/hroot" "$1" "$(cat "$TMP/hroot/$1/LATEST_WITH_NOTE" 2>/dev/null)"; }
write_handoff() {  # legacy file (mtime 60 s in the future so it is newer than any fire); with $1 = seat, also a valid note in that seat's store
  mkdir -p "$(dirname "$HANDOFF")"; printf '# handoff\n' > "$HANDOFF"
  node -e 'const t=Date.now()/1000+60;require("fs").utimesSync(process.argv[1],t,t)' "$HANDOFF"
  [ -n "${1:-}" ] && write_note "$1"
  return 0
}
reset() { rm -rf "$TMP/state" "$LIVE/handoff" "$TMP/hroot" "$QUIET_RESUME"; }
has() { case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac; }

# (d2) explicit t3 via env fires below 70% and below the 1M default
reset; use_context 410000
AUTOPILOT_CONTEXT_BUDGET_T3=400000 fire >/dev/null; err="$(cat "$TMP/fire.err")"
has "$err" 'Context budget T3' && ok "(d2) AUTOPILOT_CONTEXT_BUDGET_T3 sets the T3 threshold" || bad "(d2) no T3: $err"


# --- T2 wording: the land checklist, not "keep working ... backup"
reset; use_context 160000
rc="$(fire)"; err="$(cat "$TMP/fire.err")"
[ "$rc" = 0 ] && ok "T2 fires with exit 0 (prompt, never a block)" || bad "T2 exit code $rc: $err"
has "$err" '/handoff' && has "$err" 'references/knowledge-routing.md' && has "$err" "$HANDOFF" && ok "T2 message: land checklist with routing doc and handoff path" || bad "T2 message lacks checklist: $err"
has "$err" 'BACKUP' && bad "T2 message still has the old backup wording" || ok "T2 message has no old backup wording"
has "$err" '交接寫完就結束這一輪，清對話會自動送' && ok "T2 message tells the model to end the turn after the handoff" || bad "T2 message lacks end-the-turn sentence: $err"
has "$err" '清完對話先收在途單，再補單' && ok "T2 message tells the model to sweep in-flight tickets before adding new ones" || bad "T2 message lacks sweep-in-flight sentence: $err"

# (p) handoff written but the turn is still running: the next PostToolUse reminds once (exit 0, no block); a second one stays silent
reset; use_context 160000; fire >/dev/null; write_handoff
rc="$(fire)"; err="$(cat "$TMP/fire.err")"
[ "$rc" = 0 ] && has "$err" '交接已寫好，結束這一輪，清對話會自動送' && ok "(p1) landed handoff, turn still running: next PostToolUse reminds once, exit 0" || bad "(p1) rc=$rc err=$err"
rc="$(fire)"; err="$(cat "$TMP/fire.err")"
[ "$rc" = 0 ] && ! has "$err" '交接已寫好，結束這一輪' && ok "(p2) landed-handoff reminder fires only once" || bad "(p2) rc=$rc err=$err"
# (p3) no handoff yet: no landed reminder
reset; use_context 160000; fire >/dev/null
rc="$(fire)"; err="$(cat "$TMP/fire.err")"
[ "$rc" = 0 ] && ! has "$err" '交接已寫好，結束這一輪' && ok "(p3) handoff not written: no landed reminder" || bad "(p3) rc=$rc err=$err"

# (a) fired, no handoff -> the Stop PROMPTS once on stderr, exit 0, no decision:block
out="$(stop)"; serr="$(cat "$TMP/stop.err")"
[ -z "$out" ] && [ -z "$serr" ] && ok "(a) delivered T2: Stop is silent" || bad "(a) duplicate prompt stdout=$out stderr=$serr"
undelivered
out="$(stop)"; serr="$(cat "$TMP/stop.err")"
[ -z "$out" ] && has "$serr" '已觸發' && has "$serr" '/handoff' && ok "(a2) undelivered fire: Stop prompts" || bad "(a2) stdout=$out stderr=$serr"

# (b) T2 handoff after the fire, no resolvable seat -> silent. Dispatch count is asserted in (j-t2-unresolved).
write_handoff
out="$(stop)"
[ -z "$out" ] && ok "(b) T2 landed, unresolved seat: empty stdout" || bad "(b) expected silence, got: $out"
rc=0; out="$(stop)" || rc=$?; serr="$(cat "$TMP/stop.err")"
[ "$rc" = 0 ] && [ -z "$out" ] && [ -z "$serr" ] && ok "(b) later stop stays silent" || bad "(b) second stop rc=$rc stdout=$out stderr=$serr"

# (c) prompted once -> every later stop is silent (the old 2-block ladder is gone; one prompt per session)
reset; use_context 160000; fire >/dev/null; undelivered
stop >/dev/null; e1="$(cat "$TMP/stop.err")"
stop >/dev/null; e2="$(cat "$TMP/stop.err")"
stop >/dev/null; e3="$(cat "$TMP/stop.err")"
stop >/dev/null; e4="$(cat "$TMP/stop.err")"
printf '%s' "$e1" | grep -q '已觸發' && ok "(c) first stop prompts" || bad "(c) first stop silent: [$e1]"
[ -z "$e2" ] && [ -z "$e3" ] && [ -z "$e4" ] && ok "(c) second and later stops stay silent" || bad "(c) later stops spoke: [$e2] [$e3] [$e4]"

# (c2) same threshold, second fire in the same session: the Stop prompt is NOT repeated
# (the old gate blocked twice per fire; the prompt fires once per session per tier, full stop)
reset; use_context 160000; fire >/dev/null; undelivered
stop >/dev/null; e1="$(cat "$TMP/stop.err")"
use_context 160000; fire >/dev/null   # a second fire of the SAME tier in the same session
stop >/dev/null; e2="$(cat "$TMP/stop.err")"
stop >/dev/null; e3="$(cat "$TMP/stop.err")"
printf '%s' "$e1" | grep -q '已觸發' && [ -z "$e2" ] && [ -z "$e3" ] && ok "(c2) same tier re-fires: no second prompt" || bad "(c2) [$e1] [$e2] [$e3]"

# (d) T3 repeats the flow after a T2 handoff
reset; use_context 160000; fire >/dev/null
write_handoff; stop >/dev/null
node -e 'const t=Date.now()/1000-300;require("fs").utimesSync(process.argv[1],t,t)' "$HANDOFF"  # the T2 handoff is now older than any later fire
use_context 720000
rc="$(fire)"; err="$(cat "$TMP/fire.err")"
has "$err" 'T3' && ok "(d) T3 fires at 70% of the 1M window" || bad "(d) no T3 (rc=$rc): $err"
undelivered T3
stop >/dev/null; out="$(cat "$TMP/stop.err")"
printf '%s' "$out" | grep -q 'T3' && printf '%s' "$out" | grep -q '已觸發' && ok "(d) T3 fired after a T2 handoff: Stop prompts again (new tier)" || bad "(d) expected a T3 prompt, got: $out"
node -e 'const t=Date.now()/1000+120;require("fs").utimesSync(process.argv[1],t,t)' "$HANDOFF"
out="$(stop)"
[ -z "$out" ] && ok "(d) T3 handoff landed: silent, no restart line" || bad "(d) T3 landed was not silent: $out"

# (e) subagent never prompted; a subagent PostToolUse never records a fire
reset; use_context 160000; fire >/dev/null
stop '{"agent_id":"agent-1"}' >/dev/null
[ -z "$(cat "$TMP/stop.err")" ] && ok "(e) subagent Stop never prompted" || bad "(e) subagent was prompted"
reset; use_context 160000
printf '%s' "${PAYLOAD%\}},\"agent_id\":\"agent-1\"}" | node "$BUDGET" >/dev/null 2>&1
stop >/dev/null
[ ! -f "$STATE" ] && [ -z "$(cat "$TMP/stop.err")" ] && ok "(e) subagent PostToolUse records no fire" || bad "(e) subagent PostToolUse left state"

# (f) mode off disables the gate
reset; use_context 160000; fire >/dev/null
AUTOPILOT_CONTEXT_BUDGET_MODE=off stop >/dev/null
[ -z "$(cat "$TMP/stop.err")" ] && ok "(f) mode off: never prompts" || bad "(f) mode off prompted: $(cat "$TMP/stop.err")"

# (g) below every tier: no fire, no prompt
reset; use_context 20000; fire >/dev/null
stop >/dev/null
[ -z "$(cat "$TMP/stop.err")" ] && ok "(g) no fire, no prompt" || bad "(g) prompted without a fire"

# (h) AUTOPILOT_MODEL_HANDOFF_DIR: the checklist and the gate both use compaction-handoff's modelNotePath
reset; use_context 160000
ALT="$TMP/alt-handoff"; MNP="$ALT/$SID.md"
AUTOPILOT_MODEL_HANDOFF_DIR="$ALT" fire >/dev/null; err="$(cat "$TMP/fire.err")"
has "$err" "$MNP" && ok "(h) checklist names the AUTOPILOT_MODEL_HANDOFF_DIR path" || bad "(h) checklist path differs from modelNotePath: $err"
mkdir -p "$ALT"; printf '# handoff\n' > "$MNP"; node -e 'const t=Date.now()/1000+60;require("fs").utimesSync(process.argv[1],t,t)' "$MNP"
out="$(AUTOPILOT_MODEL_HANDOFF_DIR="$ALT" stop)"
[ -z "$out" ] && ok "(h) handoff only in the model-handoff dir: allowed, silent" || bad "(h) gate looked elsewhere or spoke: $out"

# (i) live dir and XDG differ: the printed path equals modelNotePath
reset; use_context 160000; rm -rf "$ALT"
ALT_LIVE="$TMP/live2"; mkdir -p "$ALT_LIVE/context"; chmod 0700 "$ALT_LIVE"; cp "$LIVE/context/$SID.json" "$ALT_LIVE/context/"
EXPECT="$(AUTOPILOT_LIVE_DIR="$ALT_LIVE" node -e 'process.stdout.write(require(process.argv[1]).modelNotePath(process.argv[2],{}))' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$SID")"
AUTOPILOT_LIVE_DIR="$ALT_LIVE" fire >/dev/null; err="$(cat "$TMP/fire.err")"
has "$err" "$EXPECT" && ok "(i) checklist path equals modelNotePath under a different live dir" || bad "(i) expected $EXPECT in: $err"

# (j) a landed handoff is silent for every seat and tier: no restart line, no fleet dispatch.
# Blocking while the handoff is still missing stays in (a), (k) and (l).
FAKE_FLEET="$TMP/fake-fleet.sh"
FLEET_LOG="$TMP/fleet-calls.log"
cat > "$FAKE_FLEET" <<'SH'
#!/usr/bin/env bash
if [ "$1" = peers ]; then
  [ -n "${FAKE_PEERS_EMPTY:-}" ] && { echo '{"members":[]}'; exit 0; }
  echo '{"members":[{"member":"hangar--claude","namespace":"user","courier":"old-court","state":"offline"},{"member":"hangar--claude","namespace":"user","courier":"host-d","state":"live"},{"member":"ops--claude","namespace":"user","courier":"host-d","state":"live"}]}'
  exit 0
fi
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "${FAKE_FLEET_EXIT:-0}" -ne 0 ]; then
  echo "simulated hub error" >&2
  exit "${FAKE_FLEET_EXIT}"
fi
echo '{"ok":true,"id":"01M80TESTTASK0000000000001"}'
SH
chmod +x "$FAKE_FLEET"

fire3() { AUTOPILOT_CONTEXT_BUDGET_T3=155000 fire; }  # 160k is past T3; T2-only cases use fire
fires_done() {
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const f=s.landFire||{}; const open=Object.entries(f).filter(([,v])=>v&&v.done!==true).map(([k])=>k); process.stdout.write(open.length?"open:"+open.join(","):"done")' "$STATE"
}
# $1 label  $2 seat member or "" (unresolved: session file only)  $3 fleet address or ""  $4 fire|fire3
land_silent() {
  local label="$1" seat="${2:-}" addr="${3:-}" how="${4:-fire}"
  reset; rm -f "$FLEET_LOG"; use_context 160000
  if [ "$how" = fire3 ]; then fire3 >/dev/null; else fire >/dev/null; fi
  if [ -n "$seat" ]; then write_handoff "$seat"; else write_handoff; fi
  if [ -n "$addr" ]; then
    out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="$addr" stop)"
  else
    out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" stop)"
  fi
  calls="$(grep -c 'dispatch' "$FLEET_LOG" 2>/dev/null || true)"
  [ -z "$out" ] && [ "${calls:-0}" -eq 0 ] && [ "$(fires_done)" = done ] && ok "$label" || bad "$label out=$out calls=${calls:-0} fires=$(fires_done) log=$(cat "$FLEET_LOG" 2>/dev/null)"
}

land_silent "(j-t2-pm) T2 landed, PM seat: empty stdout, no dispatch" pm--claude "user/testhost/pm--claude" fire
land_silent "(j-t2-unresolved) T2 landed, unresolved seat: empty stdout, no dispatch" "" "" fire
land_silent "(j-t2-worker) T2 landed, worker seat: empty stdout, no dispatch" ops--claude "user/host-d/ops--claude" fire
land_silent "(j-t3-pm) T3 landed, PM seat: empty stdout, no dispatch" pm--claude "user/testhost/pm--claude" fire3
land_silent "(j-t3-unresolved) T3 landed, unresolved seat: empty stdout, no dispatch" "" "" fire3
land_silent "(j-t3-worker) T3 landed, worker seat: empty stdout, no dispatch" ops--claude "user/host-d/ops--claude" fire3

# (j1) worker T3, second Stop still silent and still no dispatch
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; write_handoff ops--claude
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/host-d/ops--claude" stop)"
out2="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/host-d/ops--claude" stop)"
calls="$(grep -c 'dispatch' "$FLEET_LOG" 2>/dev/null || true)"
[ -z "$out" ] && [ -z "$out2" ] && [ "${calls:-0}" -eq 0 ] && ok "(j1) worker T3: both stops silent, zero dispatches" || bad "(j1) out=$out out2=$out2 calls=${calls:-0}"

# (j2) PM T3: same silence (the old operator relay is gone)
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; write_handoff pm--claude
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/testhost/pm--claude" stop)"
calls="$(grep -c 'dispatch' "$FLEET_LOG" 2>/dev/null || true)"
[ -z "$out" ] && [ "${calls:-0}" -eq 0 ] && ! has "$out" "接續" && ok "(j2) PM T3 landed: silent, no relay line" || bad "(j2) calls=${calls:-0} out=$out"

# (j3) fleet that exits 1 still gets no dispatch and no operator fallback
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; write_handoff ops--claude
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FAKE_FLEET_EXIT=1 FLEET_ADDRESS="user/host-d/ops--claude" stop)"
calls="$(grep -c 'dispatch' "$FLEET_LOG" 2>/dev/null || true)"
[ -z "$out" ] && [ "${calls:-0}" -eq 0 ] && ok "(j3) fleet failure: silent, no fallback relay" || bad "(j3) calls=${calls:-0} out=$out"

# (j5) hangar--claude seat is also silent (no dispatch to ops)
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; write_handoff hangar--claude
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/host-d/hangar--claude" stop)"
calls="$(grep -c 'dispatch' "$FLEET_LOG" 2>/dev/null || true)"
[ -z "$out" ] && [ "${calls:-0}" -eq 0 ] && ok "(j5) hangar seat landed T3: silent, no dispatch" || bad "(j5) calls=${calls:-0} out=$out"

# (j6) ops seat, empty peer directory: still no dispatch and no relay
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; write_handoff ops--claude
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FAKE_PEERS_EMPTY=1 FLEET_ADDRESS="user/host-d/ops--claude" stop)"
calls="$(grep -c 'dispatch' "$FLEET_LOG" 2>/dev/null || true)"
[ -z "$out" ] && [ "${calls:-0}" -eq 0 ] && ok "(j6) empty directory: silent, no dispatch" || bad "(j6) calls=${calls:-0} out=$out"

# (j7) FLEET_BIN unset and fleet present at $HOME/.local/bin: a landed T3 still does not call it
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; write_handoff ops--claude
mkdir -p "$TMP/home/.local/bin" "$TMP/pathbin"; cp "$FAKE_FLEET" "$TMP/home/.local/bin/fleet"; ln -sf "$(command -v node)" "$TMP/pathbin/node"
out="$(env -u FLEET_BIN PATH="$TMP/pathbin:/usr/bin:/bin" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/host-d/ops--claude" bash -c 'printf "%s" "$0" | node "$1" 2>/dev/null' "$STOP_PAYLOAD" "$GATE")"
calls="$(grep -c 'dispatch' "$FLEET_LOG" 2>/dev/null || true)"
[ -z "$out" ] && [ "${calls:-0}" -eq 0 ] && ok "(j7) landed T3 does not call ~/.local/bin/fleet" || bad "(j7) out=$out calls=${calls:-0}"
rm -rf "$TMP/home/.local/bin/fleet"

# (k) t2_hard_block is a no-op now: every stop for the tier prompts once on stderr, never blocks
reset; rm -f "$TMP/home/.autopilot/config.json"; use_context 160000; fire >/dev/null; undelivered
FLEET_ADDRESS="user/testhost/pm--claude" stop >/dev/null; e1="$(cat "$TMP/stop.err")"
FLEET_ADDRESS="user/testhost/pm--claude" stop >/dev/null; e2="$(cat "$TMP/stop.err")"
FLEET_ADDRESS="user/testhost/pm--claude" stop >/dev/null; e3="$(cat "$TMP/stop.err")"
printf '%s' "$e1" | grep -q '已觸發' && [ -z "$e2" ] && [ -z "$e3" ] && ok "(k1) PM seat default: one prompt, later stops silent" || bad "(k1) [$e1] [$e2] [$e3]"

reset; mkdir -p "$TMP/home/.autopilot"
printf '{"context_budget":{"t2_hard_block":true}}\n' > "$TMP/home/.autopilot/config.json"
use_context 160000; fire >/dev/null; undelivered
FLEET_ADDRESS="user/testhost/pm--claude" stop >/dev/null; h1="$(cat "$TMP/stop.err")"
FLEET_ADDRESS="user/testhost/pm--claude" stop >/dev/null; h2="$(cat "$TMP/stop.err")"
FLEET_ADDRESS="user/testhost/pm--claude" stop >/dev/null; h3="$(cat "$TMP/stop.err")"
rm -f "$TMP/home/.autopilot/config.json"
printf '%s' "$h1" | grep -q '已觸發' && [ -z "$h2" ] && [ -z "$h3" ] && ok "(k2) t2_hard_block:true no longer blocks: one prompt, then silent" || bad "(k2) [$h1] [$h2] [$h3]"

# (l) seat store gate: content, not mtime. The legacy file at a fresh mtime does not count for a fleet seat.
PMA="user/testhost/pm--claude"
reset; use_context 160000; fire >/dev/null; write_handoff; undelivered   # legacy file only, no note
FLEET_ADDRESS="$PMA" stop >/dev/null; e1="$(cat "$TMP/stop.err")"
printf '%s' "$e1" | grep -q '已觸發' && printf '%s' "$e1" | grep -q 'handoff-note.js' && ok "(l1) fleet seat with only a fresh legacy file: prompted, told to use handoff-note" || bad "(l1) $e1"
# (l2) prompted once -> every later stop silent (the give-up handoff-write ladder is gone)
FLEET_ADDRESS="$PMA" stop >/dev/null; e2="$(cat "$TMP/stop.err")"
FLEET_ADDRESS="$PMA" stop >/dev/null; e3="$(cat "$TMP/stop.err")"
FLEET_ADDRESS="$PMA" stop >/dev/null; e4="$(cat "$TMP/stop.err")"
[ -z "$e2" ] && [ -z "$e3" ] && [ -z "$e4" ] && ok "(l2) later stops silent after the one prompt" || bad "(l2) [$e2] [$e3] [$e4]"
[ ! -d "$TMP/hroot/pm--claude" ] && ok "(l2) give-up no longer writes a handoff" || bad "(l2) a handoff was written"
n="$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String((s.landAudit||[]).length))' "$STATE")"
[ "$n" = 0 ] && ok "(l2) no audit line (nothing to give up on)" || bad "(l2) audit lines: $n"
# (l3) a model section carried over by precompact is not a fresh one
reset; use_context 160000; fire >/dev/null; write_note pm--claude; undelivered
node "$REPO_ROOT/scripts/handoff-write.js" --seat pm--claude --role pm --trigger precompact --cwd "$PROJ" >/dev/null 2>&1
FLEET_ADDRESS="$PMA" stop >/dev/null; e="$(cat "$TMP/stop.err")"
printf '%s' "$e" | grep -q 'carried' && ok "(l3) carried-over section does not satisfy the gate: prompted" || bad "(l3) $e"
# (l4) open work changed after the note: the note is stale
reset; use_context 160000; fire >/dev/null; undelivered
printf 'IN_FLIGHT (1)\n  01M8Q7AVS0DF2PRNWNXBK7J5H8 working x\n' > "$QUIET_RESUME"; write_note pm--claude
printf 'IN_FLIGHT (1)\n  01M8Q7AVS0DF2PRNWNXBK7J5H9 working y\n' > "$QUIET_RESUME"
node "$REPO_ROOT/scripts/handoff-write.js" --seat pm--claude --role pm --trigger manual --cwd "$PROJ" >/dev/null 2>&1
FLEET_ADDRESS="$PMA" stop >/dev/null; e="$(cat "$TMP/stop.err")"
printf '%s' "$e" | grep -q 'open work changed' && ok "(l4) open_ids changed after the note: prompted" || bad "(l4) $e"
write_note pm--claude "換了一張在途單，交接已跟著更新"
FLEET_ADDRESS="$PMA" stop >/dev/null; e="$(cat "$TMP/stop.err")"
[ -z "$e" ] && ok "(l4) fresh note after the change: gate passes silently" || bad "(l4) $e"
rm -f "$QUIET_RESUME"

# (m) ctx threshold: a stale fire is dropped; a live one with a landed handoff is silent (no restart dispatch)
setctx() { node -e 'const f=process.argv[1],s=JSON.parse(require("fs").readFileSync(f,"utf8"));s.lastContext=+process.argv[2];require("fs").writeFileSync(f,JSON.stringify(s))' "$STATE" "$1"; }
ndisp() { if [ -f "$FLEET_LOG" ]; then grep -c 'dispatch' "$FLEET_LOG" || true; else echo 0; fi; }
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; setctx 210000; write_handoff ops--claude
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/host-d/ops--claude" stop)"
[ "$(ndisp)" -eq 0 ] && [ -z "$out" ] && ok "(m1) ctx at/over the threshold + handoff: silent, no dispatch" || bad "(m1) dispatches=$(ndisp) out=$out"
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; setctx 21000; write_handoff ops--claude
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/host-d/ops--claude" stop)"
[ "$(ndisp)" -eq 0 ] && [ -z "$out" ] && ok "(m2) low ctx + handoff: no dispatch, no block" || bad "(m2) dispatches=$(ndisp) out=$out"
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; setctx 21000
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/host-d/ops--claude" stop)"
[ -z "$out" ] && ok "(m3) low ctx, no handoff: stale fire does not block the stop" || bad "(m3) out=$out"
# (m4) first handoff after a restart (SessionStart resume on the same sid) -> no dispatch, even if ctx still reads high
reset; rm -f "$FLEET_LOG"; use_context 160000; fire3 >/dev/null; setctx 210000; write_handoff ops--claude
printf '{"session_id":"%s","cwd":"%s","source":"resume","hook_event_name":"SessionStart"}' "$SID" "$PROJ" | node "$REPO_ROOT/hooks/session-start.js" >/dev/null 2>&1
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/host-d/ops--claude" stop)"
[ "$(ndisp)" -eq 0 ] && ok "(m4) first handoff after a restart: no dispatch" || bad "(m4) dispatches=$(ndisp) out=$out"

# (n) T2 = effective compaction point x 0.85 (autoCompactWindow if set, else the model window); env T2 is unset here
fire_w() {  # run the hook without the env T2 pin; prints the exit code
  printf '%s' "$PAYLOAD" | env -u AUTOPILOT_CONTEXT_BUDGET_T2 node "$BUDGET" >/dev/null 2>"$TMP/fire.err"; echo $?
}
t2fired() { node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write((s.landFire&&(s.landFire.T2||s.landFire.t2))?"yes":"no")' "$STATE" 2>/dev/null || echo no; }
# A prompt below the seat's land T2 (soft/hard trigger) keys its fire to landFire.soft with thr = the
# threshold actually used; landFire.T2/t2 stay unset for it. $1 = expected thr.
t2softfired() { node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const f=s.landFire||{};process.stdout.write(f.soft&&f.soft.thr===+process.argv[2]&&!(f.T2||f.t2)?"yes":"no")' "$STATE" "${1:-0}" 2>/dev/null || echo no; }
set_window() {  # $1 = window size of the live file
  node -e 'const f=process.argv[1],j=JSON.parse(require("fs").readFileSync(f,"utf8"));j.context_window.context_window_size=+process.argv[2];require("fs").writeFileSync(f,JSON.stringify(j))' "$LIVE/context/$SID.json" "$1"
}
reset; use_context 178000
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = no ] && ok "(n1) 1M seat at 178k: no T2" || bad "(n1) rc=$rc fired=$(t2fired): $(cat "$TMP/fire.err")"
reset; use_context 850000
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = yes ] && ok "(n2) 1M seat at 850k: T2 fires" || bad "(n2) rc=$rc fired=$(t2fired)"
reset; use_context 150000; set_window 200000
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = yes ] && ok "(n3) 200k seat at 150k: T2 fires" || bad "(n3) rc=$rc: $(cat "$TMP/fire.err")"
reset; use_context 149000; set_window 200000
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = no ] && ok "(n3b) 200k seat at 149k: below 150k, no T2" || bad "(n3b) rc=$rc"
printf '{"autoCompactWindow":320000}\n' > "$TMP/claude/settings.json"
mkdir -p "$TMP/home/.autopilot"
printf '{"context_budget":{"hard_trigger":0}}\n' > "$TMP/home/.autopilot/config.json"
reset; use_context 269000
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = no ] && ok "(n4a) autoCompactWindow 320k seat at 269k (hard_trigger off): below the capped 270k, no T2" || bad "(n4a) rc=$rc"
reset; use_context 270000
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = yes ] && ok "(n4b) autoCompactWindow 320k seat at 270k: capped T2 fires" || bad "(n4b) rc=$rc fired=$(t2fired)"
reset; use_context 272000
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = yes ] && ok "(n4) autoCompactWindow 320k seat at 272k: T2 fires" || bad "(n4) rc=$rc fired=$(t2fired)"
rm -f "$TMP/home/.autopilot/config.json"
reset; use_context 269000
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2softfired 260000)" = yes ] && has "$(cat "$TMP/fire.err")" 'threshold 260k' && ok "(n4c) autoCompactWindow 320k seat at 269k (default hard_trigger 260k): below-land-T2 prompt recorded in landFire.soft (thr 260k), no landFire.T2" || bad "(n4c) rc=$rc soft=$(t2softfired 260000) err=$(cat "$TMP/fire.err")"
reset; use_context 272000; printf '{"context_budget":{"t2_ratio":0.5}}\n' > "$TMP/home/.autopilot/config.json"
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = yes ] && ok "(n5) context_budget.t2_ratio is read (0.5 of 320k = 160k)" || bad "(n5) rc=$rc"
reset; use_context 150000
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = no ] && ok "(n5b) t2_ratio 0.5: 150k is below 160k" || bad "(n5b) rc=$rc"
# (n6) a config-file t2 (the old absolute 177k) no longer sets T2 on a known window
reset; use_context 178000; printf '{"context_budget":{"t2":177000}}\n' > "$TMP/home/.autopilot/config.json"
rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = no ] && ok "(n6) config t2=177k on a 1M seat at 178k: superseded, no T2" || bad "(n6) rc=$rc"
# (n7) a per-model autoCompactWindow (what /autocompact writes) is honoured from the first call
printf '{"modelSettings":{"claude-opus-5":{"autoCompactWindow":320000}}}\n' > "$TMP/claude/settings.json"
printf '{"context_budget":{"hard_trigger":0}}\n' > "$TMP/home/.autopilot/config.json"
reset; use_context 269000; rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = no ] && ok "(n7a) per-model autoCompactWindow 320k at 269k (hard_trigger off): below the capped 270k, no T2" || bad "(n7a) rc=$rc"
reset; use_context 272000; rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2fired)" = yes ] && ok "(n7) per-model autoCompactWindow 320k at 272k: T2 fires" || bad "(n7) rc=$rc"
rm -f "$TMP/home/.autopilot/config.json"
reset; use_context 269000; rc="$(fire_w)"; [ "$rc" = 0 ] && [ "$(t2softfired 260000)" = yes ] && has "$(cat "$TMP/fire.err")" 'threshold 260k' && ok "(n7b) per-model autoCompactWindow 320k at 269k (default hard_trigger 260k): below-land-T2 prompt recorded in landFire.soft (thr 260k), no landFire.T2" || bad "(n7b) rc=$rc soft=$(t2softfired 260000) err=$(cat "$TMP/fire.err")"
rm -f "$TMP/claude/settings.json" "$TMP/home/.autopilot/config.json"

# (o) store freshness: an old valid store note does not land a newer fire (one canonical handoff = the store)
reset; use_context 160000; write_note pm--claude "舊交接"; sleep 1.1; fire >/dev/null; write_handoff; undelivered   # old note, then fire, then only the session file
FLEET_ADDRESS="$PMA" stop >/dev/null; e="$(cat "$TMP/stop.err")"
printf '%s' "$e" | grep -q '比這次' && printf '%s' "$e" | grep -q 'handoff-note.js' && ! printf '%s' "$e" | grep -q "$(note_path pm--claude)" && ok "(o1) old store note + fire after it + only session file: prompted, no old path printed" || bad "(o1) $e"
write_note pm--claude "新交接"
FLEET_ADDRESS="$PMA" stop >/dev/null; e="$(cat "$TMP/stop.err")"
[ -z "$e" ] && ok "(o2) fresh store note after the fire: silent, no 接續 line" || bad "(o2) $e"
# (o3) T2 checklist: seat session is told to use the store, no-seat session keeps the session-file wording
reset; use_context 160000
FLEET_ADDRESS="$PMA" fire >/dev/null; err="$(cat "$TMP/fire.err")"
has "$err" 'handoff-note.js' && has "$err" 'pm--claude' && ! has "$err" "$HANDOFF" && ok "(o3) T2 checklist for a seat session points at the store, not the session file" || bad "(o3) $err"
# (o4) no-seat session keeps the old mtime behaviour
reset; use_context 160000; fire >/dev/null; write_handoff
o="$(stop)"
[ -z "$o" ] && ok "(o4) no-seat session: session file newer than fire lands silently" || bad "(o4) $o"

# --- restart loop (a lane seat, 2026-12-02, handoff seq 25/26)
SESSION_START="$REPO_ROOT/hooks/session-start.js"
session_start() {  # $1 = source
  printf '{"session_id":"%s","cwd":"%s","hook_event_name":"SessionStart","source":"%s"}' "$SID" "$PROJ" "$1" | node "$SESSION_START" >/dev/null 2>&1
}
# (L1) a zero live total right after a compaction is not a measurement: the landed fire stays, no second handoff / dispatch
reset; use_context 160000; fire >/dev/null; write_handoff; stop >/dev/null
# right after a compaction the status line publishes total 0 and the transcript tail ends at compact_boundary (no usage row)
use_context 0; printf '{"type":"system","subtype":"compact_boundary"}\n' > "$TRANSCRIPT"; fire >/dev/null
use_context 160000; rc="$(fire)"; out="$(stop)"
[ "$rc" = 0 ] && [ -z "$out" ] && ok "(L1) zero live total does not re-arm a landed fire" || bad "(L1) rc=$rc out=$out err=$(cat "$TMP/fire.err")"
# (L2..) fresh restart on a 1M model with a 200k auto-compact window (T2 = round((200000-33000)*0.85) = 141950)
age_fresh() { node -e 'const f=process.argv[1],s=JSON.parse(require("fs").readFileSync(f,"utf8"));if(s.freshAt)s.freshAt-=31*60*1000;require("fs").writeFileSync(f,JSON.stringify(s))' "$STATE"; }
printf '{"autoCompactWindow":200000}\n' > "$TMP/claude/settings.json"
reset; session_start startup; use_context 142000; rc="$(fire_w)"; out="$(stop)"
[ "$rc" = 0 ] && [ "$(t2fired)" = no ] && [ -z "$out" ] && ok "(L2) fresh session within 30 min: no T2, no Stop block" || bad "(L2) rc=$rc out=$out err=$(cat "$TMP/fire.err")"
age_fresh; rc="$(fire_w)"; err="$(cat "$TMP/fire.err")"
[ "$rc" = 0 ] && [ "$(t2fired)" = yes ] && ok "(L3) after 30 min T2 fires" || bad "(L3) rc=$rc err=$err"
has "$err" '71% of the ~200k auto-compact window' && has "$err" 'threshold 142k' && ! has "$err" '12% of' && ok "(L3b) percentage uses the same window as the threshold" || bad "(L3b) $err"
reset; use_context 117000; rc="$(fire_w)"
[ "$rc" = 0 ] && [ "$(t2fired)" = no ] && ok "(L3d) 1M + autoCompactWindow 200k at 117k: below the ratio cap, no T2" || bad "(L3d) rc=$rc err=$(cat "$TMP/fire.err")"
reset; use_context 230000; rc="$(fire_w)"; err="$(cat "$TMP/fire.err")"
has "$err" '115% of the ~200k auto-compact window' && ok "(L3c) usage past the compaction point: T2 still reports against it" || bad "(L3c) rc=$rc $err"
# (L3e/L3f) startup / clear over a leftover state file of the same session id restamps a missing or expired freshAt
for src in startup clear; do
  reset; mkdir -p "$TMP/state"; printf '{"calls":3,"lastT2Context":0}\n' > "$STATE"; session_start "$src"; use_context 142000; rc="$(fire_w)"
  [ "$rc" = 0 ] && ok "(L3e $src) leftover state without freshAt is restamped: no T2" || bad "(L3e $src) rc=$rc"
  reset; mkdir -p "$TMP/state"; printf '{"calls":3,"freshAt":1}\n' > "$STATE"; session_start "$src"; use_context 142000; rc="$(fire_w)"
  [ "$rc" = 0 ] && ok "(L3f $src) leftover state with expired freshAt is restamped: no T2" || bad "(L3f $src) rc=$rc"
done
reset; session_start resume; use_context 142000; rc="$(fire_w)"; err="$(cat "$TMP/fire.err")"
[ "$rc" = 0 ] && has "$err" 'Context budget T2' && ok "(L4) resumed session is not exempt: T2 fires" || bad "(L4) rc=$rc err=$err"
reset; session_start startup; session_start resume; use_context 142000; rc="$(fire_w)"; err="$(cat "$TMP/fire.err")"
[ "$rc" = 0 ] && has "$err" 'Context budget T2' && ok "(L5) startup then resume is not exempt: T2 fires" || bad "(L5) rc=$rc err=$err"
rm -f "$TMP/claude/settings.json"
reset; session_start startup; use_context 720000; rc="$(fire)"
[ "$rc" = 0 ] && has "$(cat "$TMP/fire.err")" 'T3' && ok "(L6) T3 is not held back by the fresh grace" || bad "(L6) rc=$rc"
# (L7) T2 only asks for the handoff: a landed T2 dispatches no restart and does not block
reset; rm -f "$FLEET_LOG"; use_context 160000; fire >/dev/null; write_handoff ops--claude
out="$(FLEET_BIN="$FAKE_FLEET" FAKE_FLEET_LOG="$FLEET_LOG" FLEET_ADDRESS="user/host-d/ops--claude" stop)"
[ "$(ndisp)" -eq 0 ] && [ -z "$out" ] && ok "(L7) landed T2: no restart dispatch" || bad "(L7) dispatches=$(ndisp) out=$out"

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] && { echo "PASS [context-land-gate]"; exit 0; }
echo "FAIL [context-land-gate]"; exit 1
