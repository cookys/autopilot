#!/usr/bin/env bash
# repro-nc.sh — reproduce the failing negative-control test environment manually:
# turn 1 requests the held fixed read, turn 2 delivers a verdict. Shipped rail must end rc=0.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/readback-out"
D="$(mktemp -d)"
PORT_FILE="$D/stub.port"; REQ_FILE="$D/stub-requests.jsonl"; SEQ_FILE="$D/stub-sequence.json"
TASK="01M9RBGATX0000000000000000"
REPO="$D/repo"; mkdir -p "$REPO"; echo fixture > "$REPO/readme.txt"
BIN="$D/bin"; mkdir -p "$BIN"
CALLS="$D/exec-calls.jsonl"
NODE_BIN="$(command -v node)"

cat > "$BIN/fleet" <<EOF
#!$NODE_BIN
const fs = require("fs");
const argv = process.argv.slice(2);
fs.appendFileSync("$CALLS", JSON.stringify(argv) + "\n");
if (argv[0] === "task" && argv[1] === "show") { process.stdout.write("{\"task_id\":\"" + (argv[2] || "") + "\",\"title\":\"stub card\",\"state\":\"waiting\"}"); process.exit(0); }
if (argv[0] === "task" && argv[1] === "done-when") { process.stdout.write("1. [x] rail ships  check=judgment  evidence=-\n"); process.exit(0); }
process.stdout.write("stub fleet: unsupported\n");
process.exit(1);
EOF
chmod +x "$BIN/fleet"

cat > "$BIN/git" <<EOF
#!$NODE_BIN
require("fs").appendFileSync("$CALLS", JSON.stringify(process.argv.slice(2)) + "\n");
process.stdout.write("stubref1234567890\n");
EOF
chmod +x "$BIN/git"

node -e '
const fs = require("fs");
const TASK = process.argv[1];
const decision = (argv) => JSON.stringify({ schema: "readback-decision/1", requests: [{ argv }] });
const verdict = {
  schema: "readback-verdict/1", task: TASK, status: "verdict", turns: 2,
  commands_run: [], rejected_requests: [],
  criteria: [{ n: 1, text: "rail ships", reading: "1. [x] rail ships  check=judgment  evidence=-", matches: true, missing_step: null, recommend: { action: "deliverable", waiting_on: null } }],
  summary: { deliverable: 1, send_back: 0, keep_waiting: 0, named_waits: [] }, error: null,
};
fs.writeFileSync(process.argv[2], JSON.stringify([decision(["fleet", "task", "show", TASK, "--json"]), JSON.stringify(verdict)]));
' "$TASK" "$SEQ_FILE"

node "$OUT/.stub-server.js" "$SEQ_FILE" "$PORT_FILE" "$REQ_FILE" &
STUB_PID=$!
for i in $(seq 1 100); do [ -f "$PORT_FILE" ] && break; node -e "setTimeout(()=>{},20)"; done
STUB_PORT="$(cat "$PORT_FILE")"
echo "== run 1: shipped rail (turn1=held-read request, turn2=verdict) =="
PATH="$BIN:$PATH" HOME="$D/home" AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:$STUB_PORT" \
AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN="fake-test-token" AUTOPILOT_LANE="rb-verify" \
  bash "$ROOT/scripts/dispatch-readback.sh" --task "$TASK" --repo-root "$REPO" --engine qwen4-a3b --max-turns 3 > "$D/rail1.json" 2> "$D/rail1.err"
echo "rc=$?"
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(JSON.stringify({status:j.status,turns:j.turns,error:j.error}))' "$D/rail1.json"
echo "== stub requests (turn count) =="
wc -l < "$REQ_FILE"
cat "$REQ_FILE"
echo "== exec calls (fleet show count) =="
grep -c '"task"' "$CALLS" 2>/dev/null || true
kill "$STUB_PID" 2>/dev/null; wait "$STUB_PID" 2>/dev/null
echo REPRO_DONE