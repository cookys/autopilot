#!/usr/bin/env bash
# Isolated regression: a recorded T2 survives missing state; background work is bounded; old notes do not land.
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d /dev/shm/context-store-restart-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/home" "$TMP/live/context" "$TMP/xdg" "$TMP/project" "$TMP/state"
chmod 700 "$TMP/live" "$TMP/xdg"
export HOME="$TMP/home" AUTOPILOT_LIVE_DIR="$TMP/live" XDG_RUNTIME_DIR="$TMP/xdg"
export AUTOPILOT_CONTEXT_BUDGET_DIR="$TMP/state" AUTOPILOT_HANDOFF_ROOT="$TMP/store"
export AUTOPILOT_MANAGED_SETTINGS_FILE="$TMP/missing" AUTOPILOT_AUTO_RESTART=1 AUTOPILOT_CONTEXT_BUDGET_T2=150000
export FLEET_ADDRESS='test/courier/ops--claude' FLEET_BIN="$TMP/fleet" FLEET_LOG="$TMP/fleet.log"
export AUTOPILOT_DEFER_POLL_MS=60000
cat > "$FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FLEET_LOG"
[ "$2" = clear ] && printf 'seat_clear seat=x result=ok\n'
exit 0
STUB
chmod +x "$FLEET_BIN"
SID=store-test
STATE="$TMP/state/$SID.json"
TRANSCRIPT="$TMP/transcript"
printf '%s\n' '{"message":{"usage":{"input_tokens":160000}}}' > "$TRANSCRIPT"
NOTE='{"intent":"把交接模型段入口做完並過驗證，讓每個席位壓縮後都拿到有內容的交接","next_steps":[{"kind":"wait","text":"等 PM 對下一階段的裁定","who":"pm"}],"decisions":[],"traps":[],"open_questions":[],"landing":["none"]}'
fire() {
  printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s"}' "$SID" "$TRANSCRIPT" "$TMP/project" | node "$ROOT/hooks/context-budget.js" >/dev/null 2>&1 || [ "$?" = 2 ]
  test -f "$STATE.fires"
}
note() { printf '%s' "$NOTE" | node "$ROOT/scripts/handoff-note.js" --seat ops--claude --role worker --trigger stop --cwd "$TMP/project" >/dev/null; }
stop() { printf '{"session_id":"%s","cwd":"%s","background_tasks":%s}' "$SID" "$TMP/project" "${1:-[]}" | node "$ROOT/hooks/context-land-gate.js" >/dev/null; }
# SessionStart's record of the seat's conversation: the background path sends nothing without it.
conversation() { printf '{"sid":"%s"}' "$SID" > "$TMP/state/current-session-ops--claude.json"; }
reset_case() { rm -rf "$TMP/state" "$TMP/store" "$FLEET_LOG"; mkdir -p "$TMP/state"; conversation; }
# (a) Recovery reads a fire written by the actual budget hook; removing the product state must still request clear.
fire
note
rm -f "$FLEET_LOG"
rm "$STATE"
stop
grep -q 'seat clear' "$FLEET_LOG"
node -e 'const s=require(process.argv[1]);if(s.autoRestart.outcome!=="requested")process.exit(1)' "$STATE"
# (b) A running task defers; advance the persisted timer, then the next stop must force the request.
reset_case
fire
note
rm -f "$FLEET_LOG"
stop '[{"id":"background-1","status":"running"}]'
test ! -s "$FLEET_LOG"
node -e 'const fs=require("fs"),p=process.argv[1],s=JSON.parse(fs.readFileSync(p));if(s.autoRestart.outcome!=="deferred")process.exit(1);s.clearDefer.backgroundSince=Date.now()-601000;fs.writeFileSync(p,JSON.stringify(s))' "$STATE"
stop '[{"id":"background-1","status":"running"}]'
grep -q 'seat clear' "$FLEET_LOG"
# (b2) A subagent or background shell holds the clear past the timer; once it is gone the clear goes out.
for KIND in subagent shell; do
  reset_case
  fire
  note
  rm -f "$FLEET_LOG"
  stop "[{\"id\":\"bg-1\",\"type\":\"$KIND\",\"status\":\"running\"}]"
  node -e 'const fs=require("fs"),p=process.argv[1],s=JSON.parse(fs.readFileSync(p));if(s.autoRestart.outcome!=="deferred")process.exit(1);s.clearDefer.backgroundSince=Date.now()-601000;fs.writeFileSync(p,JSON.stringify(s))' "$STATE"
  stop "[{\"id\":\"bg-1\",\"type\":\"$KIND\",\"status\":\"running\"}]"
  test ! -s "$FLEET_LOG"
  stop "[{\"id\":\"bg-1\",\"type\":\"$KIND\",\"status\":\"completed\"}]"
  grep -q 'seat clear' "$FLEET_LOG"
done
# (c) A valid note with an index timestamp older than the fire does not request clear.
reset_case
note
fire
rm -f "$FLEET_LOG"
node -e 'const fs=require("fs"),p=process.argv[1],rows=fs.readFileSync(p,"utf8").trim().split("\n").map(JSON.parse);for(const r of rows)r.ts="2000-01-01T00:00:00.000Z";fs.writeFileSync(p,rows.map(JSON.stringify).join("\n")+"\n")' "$TMP/store/ops--claude/index.jsonl"
rm "$STATE"
stop
test ! -s "$FLEET_LOG"
echo 'PASS context-store-auto-restart'
