#!/usr/bin/env bash
# Explicit --model is not replaced by the first /models id. The pre-probe notes
# first_request_at_ms before that GET is sent. Old behavior is a mutant that must go red.
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID 2>/dev/null || true
export AUTOPILOT_ENDPOINT_PREPROBE=on
export AUTOPILOT_ENDPOINT_GPU1_TOKEN="fixture-token"
export AUTOPILOT_ENDPOINT_GPU1_URL

ORDER_LOG="$TEST_TMP/order.log"
: > "$ORDER_LOG"
export ORDER_LOG
SRV_JS="$TEST_TMP/models-server.js"
cat > "$SRV_JS" <<'NODE'
const http = require('http');
const fs = require('fs');
const portFile = process.argv[2];
const server = http.createServer((req, res) => {
  fs.appendFileSync(process.env.ORDER_LOG, 'hit\n');
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ object: 'list', data: [{ id: 'other-model' }] }));
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
NODE
PORT_FILE="$TEST_TMP/srv.port"
node "$SRV_JS" "$PORT_FILE" &
SRV_PID=$!
trap 'kill "$SRV_PID" 2>/dev/null; cleanup_test_tmp' EXIT
for _ in $(seq 1 50); do [ -s "$PORT_FILE" ] && break; sleep 0.05; done
SRV_PORT="$(cat "$PORT_FILE")"
[ -n "$SRV_PORT" ] || fail "fake /models server did not start"
export AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:$SRV_PORT"

probe_json() {
  node "$1" --endpoint gpu1 --model caller-model ${2:+--strict-model} < /dev/null
}

# --- explicit model stays; unpinned adopts ids[0] ---
PINNED="$(probe_json "$REPO_ROOT/scripts/lib/endpoint-probe.js" strict)"
node -e 'const j=JSON.parse(process.argv[1]); if (j.decision!=="ok" || j.served_model) process.exit(1);' "$PINNED" \
  || fail "explicit --strict-model must stay ok without served_model: $PINNED"
UNPINNED="$(probe_json "$REPO_ROOT/scripts/lib/endpoint-probe.js")"
node -e 'const j=JSON.parse(process.argv[1]); if (j.decision!=="ok" || j.served_model!=="other-model") process.exit(1);' "$UNPINNED" \
  || fail "unpinned probe must adopt ids[0]: $UNPINNED"

# Reverse: drop the strict return and the old rewrite comes back.
MUT_TREE="$TEST_TMP/strict-mut"
mkdir -p "$MUT_TREE/lib"
cp "$REPO_ROOT/scripts/resolve-endpoint.sh" "$MUT_TREE/resolve-endpoint.sh"
MUT_MANAGED_ROOT="$TEST_TMP/absent-managed-root"
sed_mutant "$REPO_ROOT/scripts/load-endpoints-env.sh" "$MUT_TREE/load-endpoints-env.sh" \
  "s|/var/lib/hangar/managed|$MUT_MANAGED_ROOT|g" \
  || fail "strict mutant loader: default managed root rewrite did not apply"
assert_file_absent "$MUT_MANAGED_ROOT" "strict mutant loader: injected managed root stays absent"
grep -q '/var/lib/hangar/managed' "$MUT_TREE/load-endpoints-env.sh" \
  && fail "strict mutant loader still points at the real managed root"
grep -q "$MUT_MANAGED_ROOT" "$MUT_TREE/load-endpoints-env.sh" \
  || fail "strict mutant loader did not receive the sandbox managed root"
cp "$REPO_ROOT/scripts/lib/json-emit.sh" "$MUT_TREE/lib/json-emit.sh"
MUT="$MUT_TREE/lib/endpoint-probe.js"
cp "$REPO_ROOT/scripts/lib/endpoint-probe.js" "$MUT"
python3 - "$MUT" <<'PY'
import sys
p=sys.argv[1]
t=open(p).read()
old="""      if (strict) {
        done(result('ok', '', code, `model ${model} is not listed; request goes to the gateway as-is`));
        return; // strict-model keeps the caller id
      }
"""
if old not in t: raise SystemExit('guard block missing')
open(p,'w').write(t.replace(old,'',1))
PY
MUT_OUT="$(probe_json "$MUT" strict)"
node -e 'const j=JSON.parse(process.argv[1]); if (j.served_model!=="other-model") process.exit(1);' "$MUT_OUT" \
  || fail "mutant without the strict return must rewrite to ids[0] (old behavior): $MUT_OUT"

# Both dispatch copies pass pin only when --model was supplied.
for f in scripts/dispatch-hetero.sh platforms/codex/plugin/scripts/dispatch-hetero.sh; do
  grep -q 'endpoint_preprobe "$ENDPOINT" "$MODEL" pin' "$REPO_ROOT/$f" || fail "$f does not pin an explicit model"
  mut="$(sed 's/endpoint_preprobe "\$ENDPOINT" "\$MODEL" pin/endpoint_preprobe "$ENDPOINT" "$MODEL" ""/' "$REPO_ROOT/$f")"
  printf '%s\n' "$mut" | grep -q 'endpoint_preprobe "$ENDPOINT" "$MODEL" pin' \
    && fail "mutant of $f still pins; reverse control is blind"
done

# first_request line is emitted before GET /models when the note function exists.
: > "$ORDER_LOG"
DISPATCH_START_MS="$(date +%s%3N)"
export DISPATCH_START_MS
FIRST_GATEWAY_REQUEST_NOTED=0
note_first_gateway_request() {
  [ "${FIRST_GATEWAY_REQUEST_NOTED:-0}" -eq 1 ] && return 0
  FIRST_GATEWAY_REQUEST_NOTED=1
  export FIRST_GATEWAY_REQUEST_NOTED
  local now since
  now="$(date +%s%3N)"
  since=$((now - ${DISPATCH_START_MS:-now}))
  echo "dispatch-hetero: first_request_at_ms=${now} since_start_ms=${since}" >&2
  printf 'note\n' >> "$ORDER_LOG"
}
# shellcheck source=scripts/lib/endpoint-probe.sh
. "$REPO_ROOT/scripts/lib/endpoint-probe.sh"
endpoint_preprobe gpu1 caller-model pin >/dev/null 2>"$TEST_TMP/err1" || true
grep -q 'dispatch-hetero: first_request_at_ms=' "$TEST_TMP/err1" || fail "probe did not print first_request_at_ms: $(cat "$TEST_TMP/err1")"
assert_eq "note
hit" "$(cat "$ORDER_LOG")" "note must precede the /models hit"
# A second call in the same shell does not print again.
endpoint_preprobe gpu1 caller-model pin >/dev/null 2>"$TEST_TMP/err2" || true
grep -q 'first_request_at_ms=' "$TEST_TMP/err2" && fail "second probe reprinted first_request_at_ms"

# Reverse: a probe that never arms the note records the hit with no preceding note.
: > "$ORDER_LOG"
FIRST_GATEWAY_REQUEST_NOTED=0
LATE="$TEST_TMP/late-tree"
mkdir -p "$LATE/lib"
cp "$REPO_ROOT/scripts/lib/endpoint-probe.sh" "$LATE/lib/endpoint-probe.sh"
cp "$REPO_ROOT/scripts/lib/endpoint-probe.js" "$LATE/lib/endpoint-probe.js"
cp "$REPO_ROOT/scripts/resolve-endpoint.sh" "$LATE/resolve-endpoint.sh"
LATE_MANAGED_ROOT="$TEST_TMP/absent-managed-root-late"
sed_mutant "$REPO_ROOT/scripts/load-endpoints-env.sh" "$LATE/load-endpoints-env.sh" \
  "s|/var/lib/hangar/managed|$LATE_MANAGED_ROOT|g" \
  || fail "late mutant loader: default managed root rewrite did not apply"
assert_file_absent "$LATE_MANAGED_ROOT" "late mutant loader: injected managed root stays absent"
grep -q '/var/lib/hangar/managed' "$LATE/load-endpoints-env.sh" \
  && fail "late mutant loader still points at the real managed root"
grep -q "$LATE_MANAGED_ROOT" "$LATE/load-endpoints-env.sh" \
  || fail "late mutant loader did not receive the sandbox managed root"
cp "$REPO_ROOT/scripts/lib/json-emit.sh" "$LATE/lib/json-emit.sh"
sed -i '/armFirstRequestNote();/d' "$LATE/lib/endpoint-probe.js"
# shellcheck source=/dev/null
. "$LATE/lib/endpoint-probe.sh"
endpoint_preprobe gpu1 caller-model pin >/dev/null 2>&1 || true
assert_eq "hit" "$(cat "$ORDER_LOG")" "mutant that does not arm the note must show the old hit-first behavior"

# Probe off does not send and does not consume the one-shot line.
: > "$ORDER_LOG"
FIRST_GATEWAY_REQUEST_NOTED=0
AUTOPILOT_ENDPOINT_PREPROBE=off endpoint_preprobe gpu1 caller-model pin >/dev/null 2>&1 || true
assert_eq "" "$(cat "$ORDER_LOG")" "probe off must not note or hit"

echo "explicit-model-preprobe: pin, served id, and first_request order ok"
finalize_test
