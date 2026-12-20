#!/usr/bin/env bash
# verify-p7-rail.sh — P7 readback rail 實跑：stub Anthropic 端點 + 真實 rail + 真實 fleet 讀
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/readback-out"
D="$(mktemp -d)"
PORT_FILE="$D/stub.port"; REQ_FILE="$D/stub-requests.jsonl"; SEQ_FILE="$D/stub-sequence.json"
TASK_ID="01M9QYW4XSG9YYVZ8RDM9Q79Y0"
node -e "
const fs = require(\"fs\");
const verdict = {
  schema: \"readback-verdict/1\", task: process.argv[1], status: \"verdict\", turns: 1,
  summary: { deliverable: 1, send_back: 0, keep_waiting: 0, named_waits: [] },
  criteria: [{ n: 1, text: \"done_when 1\", reading: \"stub-verifier\", matches: true, missing_step: null,
               recommend: { action: \"deliverable\", waiting_on: null } }],
  commands_run: [], rejected_requests: [], error: null,
};
fs.writeFileSync(process.argv[2], JSON.stringify([JSON.stringify(verdict)]));
" "$TASK_ID" "$SEQ_FILE"
node "$OUT/.stub-server.js" "$SEQ_FILE" "$PORT_FILE" "$REQ_FILE" &
STUB_PID=$!
for i in $(seq 1 100); do [ -f "$PORT_FILE" ] && break; node -e "setTimeout(()=>{},20)"; done
[ -f "$PORT_FILE" ] || { echo "STUB_START_FAILED"; exit 1; }
STUB_PORT="$(cat "$PORT_FILE")"
echo "== stub started on 127.0.0.1:$STUB_PORT (pid $STUB_PID) =="
echo "== rail run: dispatch-readback.sh --task $TASK_ID --engine qwen4-a3b =="
AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:$STUB_PORT" \
AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN="fake-test-token" \
AUTOPILOT_LANE="rb-verify" \
  bash "$ROOT/scripts/dispatch-readback.sh" --task "$TASK_ID" --repo-root "$ROOT" --engine qwen4-a3b --max-turns 3 --timeout 60s > "$D/rail.json" 2> "$D/rail.err"
RAIL_RC=$?
echo "rail rc=$RAIL_RC"
echo "== rail stdout (result JSON, compact) =="
node -e "const j=JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")); console.log(JSON.stringify({schema:j.schema,status:j.status,engine:j.engine,turns:j.turns,summary:j.summary,commands_run:(j.commands_run||[]).map(c=>({argv:c.argv,rc:c.rc})),rejected_requests:j.rejected_requests,error:j.error}))" "$D/rail.json" 2>&1 | head -20
echo "== rail stderr (first 5 lines) =="
head -5 "$D/rail.err"
echo "== stub requests (model, x-lane, url, max_tokens, hasTools) =="
cat "$REQ_FILE" 2>/dev/null
kill "$STUB_PID" 2>/dev/null
wait "$STUB_PID" 2>/dev/null
echo "VERIFY_DONE rc=$RAIL_RC"
