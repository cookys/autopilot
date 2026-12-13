#!/usr/bin/env bash
# dispatch-readback-endpoint.test.sh — dispatch-readback.sh resolves its local checker endpoint
# through the SAME shared path as dispatch-author (lib/endpoint-resolve.sh, 01M9K9EM79K96S5PTNVZQ6WQER):
# endpoints env load + _TOKEN_FILE credential + resolve-endpoint.sh.
#
# The endpoint is configured ONLY through AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL +
# AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN_FILE (no _TOKEN in the environment), with a FAKE
# resolve-endpoint.sh stubbed into the copied scripts/ tree (the existing dispatch-author-token-
# preflight手法). The stub server records the Authorization header the rail sends, so the test
# proves the bearer rode from the token file.
#
# Negative controls (each must go red when its step is removed):
#   (N1) the file-token branch of the lib's resolver call — remove it and the resolver is called
#        bare (no placeholder), sees no token, the rail fails precondition and the model is never
#        called;
#   (N2) the hint line — the no-bearer refusal must carry a "hint:" naming the var NAMES only.
. "$(dirname "$0")/lib.sh"
export AUTOPILOT_TEST_CN_GATE_OFF=1

REPO="$TEST_TMP/repo"
mkdir -p "$REPO/scripts"
cp -R "$REPO_ROOT/scripts/." "$REPO/scripts/"
ln -s "$REPO_ROOT/hooks" "$REPO/hooks"
printf 'fixture repo\n' > "$REPO/readme.txt"

# ---- the fake resolver -----------------------------------------------------------------------------
# token_env is the NAMESPACE var the real resolver reports; token_present follows the env the stub
# is invoked with, so the token-file placeholder injection is observable. The stub answers with the
# stub server's URL ($STUB_PORT below is fixed BEFORE this file is written).
STUB_PORT="${STUB_PORT:-18391}"
cat > "$REPO/scripts/resolve-endpoint.sh" <<EOF
#!/usr/bin/env bash
if [ -n "\${AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN:-}" ]; then
  printf '{"name":"qwen4_35b_local","base_url":"http://127.0.0.1:$STUB_PORT","token_env":"AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN","token_present":true,"token_source":"env","url_safe":true,"transport_security":"loopback","ready":true,"missing":[],"source":"autopilot-namespace"}\n'
  exit 0
fi
printf '{"name":"qwen4_35b_local","base_url":"http://127.0.0.1:$STUB_PORT","token_env":"AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN","token_present":false,"token_source":"","url_safe":true,"transport_security":"loopback","ready":false,"missing":["AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN"],"source":"autopilot-namespace"}\n'
exit 1
EOF
chmod +x "$REPO/scripts/resolve-endpoint.sh"

# ---- stub fleet: answers the two fixed reads; records every argv ----------------------------------
STUB_BIN="$TEST_TMP/stub-bin"
mkdir -p "$STUB_BIN"
CALLS="$TEST_TMP/fleet-calls.log"
cat > "$STUB_BIN/fleet" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$CALLS"
case "\$1 \$2" in
  "task show") echo '{"task_id":"01M9RBGATX0000000000000000","title":"stub card","state":"waiting"}' ;;
  "task done-when") echo '1. [x] rail ships  check=judgment  evidence=-' ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$STUB_BIN/fleet"

# ---- fixtures --------------------------------------------------------------------------------------
TOKEN_FILE="$TEST_TMP/endpoint-token"
# A fixture value, deliberately short and non-key-shaped: no secret, no realism.
printf 'fixture-token\n' > "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"

run_rail() {
  # $1..: rail args. Env: the endpoint URL + TOKEN_FILE only; no _TOKEN anywhere.
  env -i \
    PATH="$STUB_BIN:$PATH" \
    HOME="$TEST_TMP/home" \
    TMPDIR="$TEST_TMP/tmp" \
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:$STUB_PORT" \
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN_FILE="$TOKEN_FILE" \
    AUTOPILOT_LANE="readback-endpoint-test" \
    bash "$REPO/scripts/dispatch-readback.sh" "$@" 2>&1
}

mkdir -p "$TEST_TMP/home" "$TEST_TMP/tmp"
RAIL_ARGS=(--task 01M9RBGATX0000000000000000 --repo-root "$REPO" --engine qwen4-a3b --max-turns 2 --timeout 30)

# ---- stub model server: records the Authorization header, answers one valid verdict ----------------
REQ_FILE="$TEST_TMP/requests.jsonl"
node -e '
const fs = require("fs"), http = require("http");
const [reqFile, port] = process.argv.slice(1);
const verdict = {
  schema: "readback-verdict/1", task: "01M9RBGATX0000000000000000", status: "verdict", turns: 1,
  commands_run: [], rejected_requests: [],
  criteria: [{ n: 1, text: "rail ships", reading: "1. [x] rail ships  check=judgment  evidence=-", matches: true, missing_step: null, recommend: { action: "deliverable", waiting_on: null } }],
  summary: { deliverable: 1, send_back: 0, keep_waiting: 0, named_waits: [] },
};
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    fs.appendFileSync(reqFile, JSON.stringify({ auth: req.headers.authorization || null }) + "\n");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "stub", type: "message", role: "assistant", model: "qwen4-a3b", content: [{ type: "text", text: JSON.stringify(verdict) }], stop_reason: "end_turn" }));
  });
});
srv.listen(Number(port), "127.0.0.1");
' "$REQ_FILE" "$STUB_PORT" &
STUB_PID=$!
port_up() { node -e "const n=require('net');const s=n.connect($STUB_PORT,'127.0.0.1',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1));" 2>/dev/null; }
for _ in 1 2 3 4 5 6 7 8 9 10; do port_up && break; sleep 0.2; done
if ! port_up; then
  echo "stub server did not start on port $STUB_PORT" >&2; kill "$STUB_PID" 2>/dev/null; finalize_test
fi

# ---- (1) the token-file bearer rides the model call -----------------------------------------------
: > "$REQ_FILE"
OUT="$(run_rail "${RAIL_ARGS[@]}")"; RC=$?
assert_eq 0 "$RC" "token-file endpoint reaches a verdict (rc)"
assert_contains "$OUT" '"status":"verdict"' "token-file endpoint verdict status"
node -e '
const fs = require("fs");
const reqs = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
if (!reqs.length) { console.error("no model requests recorded"); process.exit(1); }
const bad = reqs.filter((q) => q.auth !== "Bearer fixture-token");
if (bad.length) { console.error("unexpected auth: " + JSON.stringify(bad)); process.exit(1); }
' "$REQ_FILE"
assert_eq 0 $? "the bearer came from the _TOKEN_FILE, not the env"

# ---- (N1) negative control: without the file-token branch the rail must refuse ---------------------
# Mutant: the lib's resolver call injects the placeholder only when a file token was read
# (`env "${ns_token_var}=present" ...`). Strip that condition (single sed command per helper call,
# hooks/tests/lib.sh rule): the resolver is then called bare, sees no token, fails readiness —
# the rail must fail precondition and the model must never be called.
sed_mutant "$REPO/scripts/lib/endpoint-resolve.sh" "$TEST_TMP/endpoint-resolve-nomutation.sh" \
  's/if \[ -n "\$endpoint_resolve_file_token" \]; then/if [ -n "" ]; then/'
# red-before-green: the mutant must be shown failing (no verdict, model never called) BEFORE the
# same mutation is applied to the fixture tree and asserted green.
cp "$TEST_TMP/endpoint-resolve-nomutation.sh" "$REPO/scripts/lib/endpoint-resolve.sh"
: > "$REQ_FILE"
OUT_N1="$(run_rail "${RAIL_ARGS[@]}")"; RC_N1=$?
if [ "$RC_N1" -eq 0 ]; then
  fail "negative control is vacuous: the mutated lib still let the rail finish (rc 0)"
fi
if grep -q '"status":"verdict"' "$REQ_FILE" 2>/dev/null; then
  fail "negative control is vacuous: the mutated lib still reached the model"
fi
# restore the pristine lib from the fixture source, never from the mutated tree
cp "$REPO_ROOT/scripts/lib/endpoint-resolve.sh" "$REPO/scripts/lib/endpoint-resolve.sh"
assert_neq 0 "$RC_N1" "negative control: no file-token branch means no verdict (rc)"
assert_contains "$OUT_N1" '"status":"precondition_failed"' "negative control: precondition_failed status"
assert_eq 0 "$(wc -l < "$REQ_FILE" | tr -d ' ')" "negative control: the model is never called without the file step"

# ---- (N2) negative control: the no-bearer refusal carries a hint naming var NAMES only -------------
# No token file, no token env: the rail must refuse with a hint that names the vars, never a value.
env -i \
  PATH="$STUB_BIN:$PATH" \
  HOME="$TEST_TMP/home" \
  TMPDIR="$TEST_TMP/tmp" \
  AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:$STUB_PORT" \
  AUTOPILOT_LANE="readback-endpoint-test" \
  bash "$REPO/scripts/dispatch-readback.sh" "${RAIL_ARGS[@]}" > "$TEST_TMP/n2.out" 2>&1
RC_N2=$?
assert_neq 0 "$RC_N2" "no bearer at all fails closed (rc)"
OUT_N2="$(cat "$TEST_TMP/n2.out")"
assert_contains "$OUT_N2" '"status":"precondition_failed"' "no bearer precondition status"
assert_contains "$OUT_N2" 'hint:' "no bearer refusal carries a hint"
assert_contains "$OUT_N2" 'AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN_FILE' "hint names the TOKEN_FILE var"
assert_not_contains "$OUT_N2" 'fixture-token' "hint never carries the token value"

kill "$STUB_PID" 2>/dev/null || true
wait "$STUB_PID" 2>/dev/null || true
finalize_test