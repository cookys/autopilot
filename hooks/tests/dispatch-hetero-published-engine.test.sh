#!/usr/bin/env bash
# Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF: a published local_engines row naming an
# engine the code has never seen (fake fleet feed, fake loopback gateway that
# answers 401 without x-lane) is selected with no code change, and every
# published-local judgment in the gates agrees. No real runner, no real fleet.
# Negative controls: each numbered case below has its own assertion; reverting
# the data-class published-local branch makes the cc-shim/nova-1 case red
# (recorded in the commit message).
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
TEST_NAME="dispatch-hetero-published-engine"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
LIB="$REPO_ROOT/scripts/lib"
for __v in $(compgen -e | grep -E '^(AUTOPILOT_ENDPOINT_|AUTOPILOT_LOCAL_|AUTOPILOT_LANE$|FLEET_SEAT$)' || true); do unset "$__v"; done; unset __v
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home/.autopilot"
mkdir -p "$AUTOPILOT_HOME" "$TEST_TMP/bin" "$TEST_TMP/session-mode" "$TEST_TMP/capabilities"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env" AUTOPILOT_FAST_ROOT=off
export AUTOPILOT_LOCAL_SLOT_RR_FILE="$TEST_TMP/rr.json"
export AUTOPILOT_GROK_PROBE=off AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$TEST_TMP/capabilities"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json" AUTOPILOT_PACE_FILE="$TEST_TMP/missing-pace.json"
# Real runner binaries are never reachable: explicit paths and PATH stubs.
export GROK_BIN=/bin/false CODEX_BIN=/bin/false AGY_BIN=/bin/false CURSOR_AGENT_BIN=/bin/false
for _b in claude grok codex agy opencode cursor; do printf '#!/bin/sh\nexit 97\n' > "$TEST_TMP/bin/$_b"; chmod +x "$TEST_TMP/bin/$_b"; done
export PATH="$TEST_TMP/bin:$PATH"
export AUTOPILOT_TEST_POOL_LOOPBACK=1

ip4() { printf '%s.%s.%s.%s' "$1" "$2" "$3" "$4"; }

# --- fake gateway: 401 without x-lane, mode file switches ok / redirect / full --
PORT_FILE="$TEST_TMP/gw.port"; MODE_FILE="$TEST_TMP/gw.mode"; HITS_FILE="$TEST_TMP/gw.hits"
printf 'ok\n' > "$MODE_FILE"; : > "$HITS_FILE"
node - "$PORT_FILE" "$MODE_FILE" "$HITS_FILE" <<'EOF_GW' >/dev/null 2>&1 &
const http = require('http'), fs = require('fs');
const [portFile, modeFile, hitsFile] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  fs.appendFileSync(hitsFile, `x-lane=${req.headers['x-lane'] ?? ''} ${req.method} ${req.url}\n`);
  const mode = fs.readFileSync(modeFile, 'utf8').trim();
  if (mode === 'full') { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"busy"}'); }
  if (mode === 'redirect') {
    const target = fs.readFileSync(portFile.replace('.port', '.target'), 'utf8').trim();
    res.writeHead(302, { location: `http://127.0.0.1:${target}/v1/models` });
    return res.end();
  }
  if (!req.headers['x-lane']) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"unauthorized"}'); }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data: [{ id: 'nova-1' }, { id: 'kestrel-2' }, { id: 'glimmer-1.5' }] }));
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
EOF_GW
GW_PID=$!
# Second server: the redirect target. It must never be hit.
TARGET_PORT_FILE="$TEST_TMP/gw.target"; TARGET_HITS="$TEST_TMP/target.hits"; : > "$TARGET_HITS"
node - "$TARGET_PORT_FILE" "$TARGET_HITS" <<'EOF_TGT2' >/dev/null 2>&1 &
const http = require('http'), fs = require('fs');
const [portFile, hitsFile] = process.argv.slice(2);
const s = http.createServer((req, res) => {
  fs.appendFileSync(hitsFile, `${req.method} ${req.url}\n`);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data: [{ id: 'nova-1' }] }));
});
s.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(s.address().port)));
EOF_TGT2
TARGET_PID=$!
cleanup_pe() {
  if [ "$BASHPID" = "$__TEST_TOP_BASHPID" ]; then kill "$GW_PID" "$TARGET_PID" 2>/dev/null || true; wait "$GW_PID" "$TARGET_PID" 2>/dev/null || true; fi
  cleanup_test_tmp
}
trap cleanup_pe EXIT
for _i in $(seq 1 50); do [ -s "$PORT_FILE" ] && [ -s "$TARGET_PORT_FILE" ] && break; sleep 0.1; done
GW_PORT="$(cat "$PORT_FILE")"; TARGET_PORT="$(cat "$TARGET_PORT_FILE")"
[ -n "$GW_PORT" ] && [ -n "$TARGET_PORT" ] || fail "fake gateways did not start"

FLEET="$TEST_TMP/bin/fleet"
FEED_FILE="$TEST_TMP/feed.json"
cat > "$FLEET" <<EOF_FLEET
#!/bin/sh
case "\$1 \$2" in
  "feed show") cat "$FEED_FILE" ;;
  "whoami "*) echo '{"address":"testns/build/lane--claude","courier":"build"}' ;;
  *) echo '{"status":"open"}' ;;
esac
EOF_FLEET
chmod +x "$FLEET"
export AUTOPILOT_FLEET_BIN="$FLEET" FLEET_BIN="$FLEET" FLEET_ADDRESS="testns/build/lane--claude"

write_feed() { # <node-doc-file>: wrap a raw doc in the fleet.model-pool envelope
  node -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); fs.writeFileSync(process.argv[2], JSON.stringify({entries:[{name:"fleet.model-pool", payload: JSON.stringify(d)}]}))' "$1" "$FEED_FILE"
}
write_doc() { # <json> -> feed file
  printf '%s\n' "$1" > "$TEST_TMP/doc.json"
  write_feed "$TEST_TMP/doc.json"
}
nova_doc() { # <base_url> [extra dispatch fields]
  printf '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["nova-1","qwen4-a3b"]}},"engine_rules":[],"local_engines":[{"id":"nova-1","model":"nova-1","state":"ok","max_concurrency":3,"free":2,"dispatch":{"endpoint":"new_gw","base_url":"%s","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"nova-1","hint":"published"},{"runner":"cc-shim","model":"qwen4-a3b","hint":"builtin"}]}}}' "$1"
}
probe() { # run the dispatch selection (--probe-only) against the current feed
  node "$LIB/local-impl-slot.js" --probe-only --role implementer 2>"$TEST_TMP/probe.err"
}
engines() { node "$LIB/model-pool.js" local-engines implementer 2>"$TEST_TMP/engines.err"; }
local_engines_json() { engines; }

# ---------------------------------------------------------------- positive
printf 'ok\n' > "$MODE_FILE"; : > "$HITS_FILE"
write_doc "$(nova_doc "http://127.0.0.1:$GW_PORT")"
PROBE_OUT="$(probe)"; PROBE_RC=$?
assert_eq "$PROBE_RC" 0 "published new engine is selected (rc)"
assert_contains "$PROBE_OUT" '"choose":true' "published new engine choose=true"
assert_contains "$PROBE_OUT" '"endpoint":"new_gw"' "published new engine endpoint new_gw"
assert_contains "$PROBE_OUT" '"model":"nova-1"' "published new engine model nova-1"
assert_contains "$(cat "$HITS_FILE")" "x-lane=autopilot" "gateway saw x-lane"

# Remove the row: the next selection must not pick it.
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["nova-1","qwen4-a3b"]}},"engine_rules":[],"local_engines":[],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"nova-1","hint":"published"},{"runner":"cc-shim","model":"qwen4-a3b","hint":"builtin"}]}}}'
PROBE_OUT="$(probe)"; PROBE_RC=$?
assert_not_contains "$PROBE_OUT" '"endpoint":"new_gw"' "row removed: next selection does not pick the engine"

# ---------------------------------------------------------------- negative 1: public base_url
write_doc "$(nova_doc "http://$(ip4 8 8 8 8):9000")"
OUT="$(local_engines_json)"
assert_contains "$OUT" '"why":"base_url_not_private"' "public base_url row dropped"
assert_not_contains "$OUT" '"endpoint":"new_gw"' "public base_url row not listed"

# ---------------------------------------------------------------- negative 2: cloud-name collision
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["nova-2"]}},"engine_rules":[],"local_engines":[{"id":"minimax","model":"nova-2","state":"ok","max_concurrency":1,"free":1,"dispatch":{"endpoint":"nova2_gw","base_url":"http://127.0.0.1:9000","rank":1,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[]}}}'
OUT="$(local_engines_json)"
assert_contains "$OUT" '"why":"cloud_name"' "cloud-name id row dropped"

# ---------------------------------------------------------------- negative 3: cloud engine re-labelled local
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["nova-3","nova-4"]}},"engine_rules":[],"local_engines":[{"id":"nova-3","model":"grok-4.7","state":"ok","max_concurrency":1,"free":1,"dispatch":{"endpoint":"nova3_gw","base_url":"http://127.0.0.1:9000","rank":1,"roles":["implementer"],"family":"meta","aliases":[]}},{"id":"nova-4","model":"nova-4","state":"ok","max_concurrency":1,"free":1,"dispatch":{"endpoint":"QWEN38","base_url":"http://127.0.0.1:9001","rank":2,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[]}}}'
OUT="$(local_engines_json)"
assert_contains "$OUT" '"why":"cloud_model_name"' "cloud role_pools model id row dropped"
assert_contains "$OUT" '"why":"cloud_endpoint_label"' "example-file endpoint label row dropped"
assert_not_contains "$OUT" '"list":[{"id":"nova-3"' "cloud-model row not listed"
assert_not_contains "$OUT" '"list":[{"id":"nova-4"' "cloud-label row not listed"

# ---------------------------------------------------------------- negative 4: bad address spellings
for CASE in "169.254|http://$(ip4 169 254 10 20):9000" "decimal|http://2130706433:9000" "octal|http://0177.0.0.1:9000" "hostname|http://gw.lan:9000"; do
  NAME="${CASE%%|*}"; URL="${CASE#*|}"
  write_doc "$(nova_doc "$URL")"
  OUT="$(local_engines_json)"
  assert_contains "$OUT" '"why":"base_url_not_private"' "address spelling $NAME dropped"
done
# The ::ffff: form is a bracketed IPv6 literal in a valid shape but a mapped
# address, so the pool's own address floor drops it as not private.
write_doc "$(nova_doc 'http://[::ffff:127.0.0.1]:9000')"
OUT="$(local_engines_json)"
assert_contains "$OUT" '"why":"base_url_not_private"' "address spelling mapped dropped"

# ---------------------------------------------------------------- negative 5: loopback proof (pure function)
LOOP_TEST='const p=require(process.argv[1]); const fs=require("fs"); const os=require("os");
const feed=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
const mk=(env)=>{ const e={...process.env, HOME: env.HOME, AUTOPILOT_HOME: env.AUTOPILOT_HOME, AUTOPILOT_FLEET_BIN: env.AUTOPILOT_FLEET_BIN}; delete e.AUTOPILOT_TEST_POOL_LOOPBACK; if (env.AUTOPILOT_TEST_POOL_LOOPBACK) e.AUTOPILOT_TEST_POOL_LOOPBACK="1"; return {env:e}; };
const base={HOME:process.argv[3], AUTOPILOT_HOME:process.argv[4], AUTOPILOT_FLEET_BIN:process.argv[5]};
const row=(model)=>{ const d=JSON.parse(fs.readFileSync(process.argv[6],"utf8")); d.local_engines[0].model=model; d.local_engines[0].id=model; fs.writeFileSync(process.argv[2], JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]})); };
// no test var -> not local
row("nova-1"); const a=p.isPublishedLocalEndpoint("new_gw","",mk(base));
// test var + sandbox HOME -> local
const b=p.isPublishedLocalEndpoint("new_gw","",mk({...base, AUTOPILOT_TEST_POOL_LOOPBACK:"1"}));
// test var + real HOME -> not local
const c=p.isPublishedLocalEndpoint("new_gw","",mk({...base, HOME: os.userInfo().homedir, AUTOPILOT_TEST_POOL_LOOPBACK:"1"}));
// restricted name on loopback + test var -> not local
row("qoder-x"); const d2=p.isPublishedLocalEndpoint("new_gw","",mk({...base, AUTOPILOT_TEST_POOL_LOOPBACK:"1"}));
process.stdout.write(JSON.stringify({a,b,c,d:d2}));'
printf '%s\n' "$(nova_doc "http://127.0.0.1:$GW_PORT")" > "$TEST_TMP/doc.json"
node -e "$LOOP_TEST" "$LIB/published-local.js" "$FEED_FILE" "$TEST_TMP/home" "$AUTOPILOT_HOME" "$FLEET" "$TEST_TMP/doc.json" > "$TEST_TMP/loop.json"
assert_contains "$(cat "$TEST_TMP/loop.json")" '"a":false' "loopback without test var is not local"
assert_contains "$(cat "$TEST_TMP/loop.json")" '"b":true' "loopback with test var and sandbox HOME is local"
assert_contains "$(cat "$TEST_TMP/loop.json")" '"c":false' "loopback with test var but real HOME is not local"
assert_contains "$(cat "$TEST_TMP/loop.json")" '"d":false' "restricted name on loopback is not local"

# ---------------------------------------------------------------- negative 6: runner / transcript
printf '%s\n' "$(nova_doc "http://127.0.0.1:$GW_PORT")" > "$TEST_TMP/doc.json"; write_feed "$TEST_TMP/doc.json"
LANES="$TEST_TMP/lanes.json"
printf '{"lanes":{"priv":{"data_class":"private","origin":"manual"}}}' > "$LANES"
export AUTOPILOT_DATA_CLASS_LANES_PATH="$LANES" AUTOPILOT_DATA_CLASS_LANE_MODE=enforce
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --endpoint new_gw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "cc-shim + published local endpoint + unknown model allowed on private lane"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --endpoint new_gw --runner codex >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "codex + local endpoint name + unknown model refused on private lane"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --endpoint new_gw --runner cc-shim --data-class transcript >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "transcript on a published local endpoint stays refused"

# ---------------------------------------------------------------- negative 7: 302 not followed
printf 'redirect\n' > "$MODE_FILE"; : > "$HITS_FILE"; : > "$TARGET_HITS"
printf '%s\n' "$(nova_doc "http://127.0.0.1:$GW_PORT")" > "$TEST_TMP/doc.json"; write_feed "$TEST_TMP/doc.json"
PROBE_OUT="$(probe)"; PROBE_RC=$?
assert_eq "$PROBE_RC" 1 "redirecting endpoint is not chosen"
assert_not_contains "$PROBE_OUT" '"choose":true' "redirecting endpoint choose=false"
assert_eq "$(cat "$TARGET_HITS" | wc -l | tr -d ' ')" 0 "redirect target received zero requests"
PROBE_JSON="$(node "$LIB/endpoint-probe.js" --endpoint new_gw --model nova-1 2>/dev/null)"
assert_contains "$PROBE_JSON" '"decision":"unreachable"' "endpoint-probe treats 302 as unreachable"
assert_contains "$PROBE_JSON" '"status":302' "endpoint-probe reports the 302"
assert_eq "$(cat "$TARGET_HITS" | wc -l | tr -d ' ')" 0 "endpoint-probe never followed the redirect"

# ---------------------------------------------------------------- negative 8: bad row drops alone
printf 'ok\n' > "$MODE_FILE"
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["nova-1"]}},"engine_rules":[],"local_engines":[{"id":"bad-rank","model":"bad-rank","state":"ok","max_concurrency":1,"free":1,"dispatch":{"endpoint":"bad_gw","base_url":"http://127.0.0.1:9000","rank":"high","roles":["implementer"],"family":"meta","aliases":[]}},{"id":"nova-1","model":"nova-1","state":"ok","max_concurrency":3,"free":2,"dispatch":{"endpoint":"new_gw","base_url":"http://127.0.0.1:9000","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"nova-1","hint":"published"}]}}}'
OUT="$(local_engines_json)"
assert_contains "$OUT" '"why":"rank"' "bad-format row dropped with its reason"
assert_contains "$OUT" '"id":"nova-1"' "good row still listed beside the bad row"

# ---------------------------------------------------------------- negative 9: in-code endpoints are never published-local
# llmgw stays judged by the in-code roster, not by a published row: the shared
# judgment returns false for it, and a published llmgw row on a private
# address that is not a listed gateway host does not change the cn-gate
# verdict for llmgw versus having no row at all.
node -e 'const p=require(process.argv[1]); process.stdout.write(JSON.stringify({ llmgw: p.isPublishedLocalEndpoint("llmgw",""), qwen: p.isPublishedLocalEndpoint("qwen_local","") }));' "$LIB/published-local.js" > "$TEST_TMP/incode.json"
assert_contains "$(cat "$TEST_TMP/incode.json")" '"llmgw":false' "in-code llmgw is not published-local"
assert_contains "$(cat "$TEST_TMP/incode.json")" '"qwen":false' "in-code qwen_local is not published-local"
cn_gate_llmgw() { # <model>: rc of cn-gate check for llmgw with the current feed
  node "$LIB/cn-model-dispatch-gate.js" check --runner cc-shim --model "$1" --endpoint llmgw >/dev/null 2>&1; echo $?
}
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["glimmer-1.5"]}},"engine_rules":[],"local_engines":[],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"glimmer-1.5","hint":"published"}]}}}'
BASE_RC="$(cn_gate_llmgw qwen5-next)"
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["glimmer-1.5"]}},"engine_rules":[],"local_engines":[{"id":"glimmer-1.5","model":"glimmer-1.5","state":"ok","max_concurrency":39,"free":12,"dispatch":{"endpoint":"llmgw","base_url":"http://[fd00::1]:8780","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"glimmer-1.5","hint":"published"}]}}}'
ROW_RC="$(cn_gate_llmgw qwen5-next)"
assert_eq "$ROW_RC" "$BASE_RC" "published llmgw row on unlisted private IPv6 does not change cn-gate verdict (both $BASE_RC)"

# ---------------------------------------------------------------- negative 10: published new endpoint on loopback + restricted name
# The test-sandbox allowance never releases a restricted name on loopback,
# even with AUTOPILOT_TEST_POOL_LOOPBACK=1 and a sandbox HOME.
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["qwen5-next"]}},"engine_rules":[],"local_engines":[{"id":"qwen5-next","model":"qwen5-next","state":"ok","max_concurrency":3,"free":2,"dispatch":{"endpoint":"new_gw","base_url":"http://127.0.0.1:9000","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"qwen5-next","hint":"published"}]}}}'
export AUTOPILOT_ENDPOINT_NEW_GW_URL="http://127.0.0.1:9000"
node "$LIB/cn-model-dispatch-gate.js" check --runner cc-shim --model qwen5-next --endpoint new_gw >/dev/null 2>&1; RC=$?
assert_eq "$RC" 2 "published new endpoint on loopback with restricted model name is refused (test var set)"
unset AUTOPILOT_ENDPOINT_NEW_GW_URL

# ---------------------------------------------------------------- positive 2: a new model name on the in-code llmgw
# The main scenario of Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF: the roster adds a
# model the code has never seen (kestrel-2) under the in-code endpoint llmgw,
# no code change. Unpinned selection must pick it (rank 3 beats glimmer-1.5's
# rank 5, and the first row must not hide the second), and check-lane must
# allow cc-shim/local on a private lane. The gateway serves both ids.
kestrel_doc() { # <base_url>: glimmer-1.5 rank 5 + kestrel-2 rank 3 on llmgw
  printf '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["kestrel-2","glimmer-1.5"]}},"engine_rules":[],"local_engines":[{"id":"glimmer-1.5","model":"glimmer-1.5","state":"ok","max_concurrency":39,"free":12,"dispatch":{"endpoint":"llmgw","base_url":"%s","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}},{"id":"kestrel-2","model":"kestrel-2","state":"ok","max_concurrency":39,"free":12,"dispatch":{"endpoint":"llmgw","base_url":"%s","rank":3,"roles":["implementer"],"family":"meta","aliases":["kestrel-2-gw"]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"kestrel-2","hint":"published"},{"runner":"cc-shim","model":"glimmer-1.5","hint":"published"}]}}}' "$1" "$1"
}
printf 'ok\n' > "$MODE_FILE"; : > "$HITS_FILE"
write_doc "$(kestrel_doc "http://127.0.0.1:$GW_PORT")"
PROBE_OUT="$(probe)"; PROBE_RC=$?
assert_eq "$PROBE_RC" 0 "llmgw + published kestrel-2 is selected (rc)"
assert_contains "$PROBE_OUT" '"choose":true' "llmgw + published kestrel-2 choose=true"
assert_contains "$PROBE_OUT" '"endpoint":"llmgw"' "llmgw + published kestrel-2 endpoint llmgw"
assert_contains "$PROBE_OUT" '"model":"kestrel-2"' "llmgw + published kestrel-2 model kestrel-2 (not the first row)"
assert_contains "$(cat "$HITS_FILE")" "x-lane=autopilot" "llmgw gateway saw x-lane for kestrel-2"
# The in-code endpoint itself still never rides the published-local judgment.
node -e 'const p=require(process.argv[1]); process.stdout.write(JSON.stringify({ llmgw: p.isPublishedLocalEndpoint("llmgw","") }));' "$LIB/published-local.js" > "$TEST_TMP/incode2.json"
assert_contains "$(cat "$TEST_TMP/incode2.json")" '"llmgw":false' "in-code llmgw still not published-local after kestrel-2 row"
printf '{"lanes":{"priv":{"data_class":"private","origin":"manual"},"pub":{"data_class":"internal","origin":"manual"}}}' > "$LANES"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "private lane cc-shim + llmgw + published kestrel-2 allowed"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner local >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "private lane local runner + llmgw + published kestrel-2 allowed"
node "$LIB/data-class-policy.js" check-lane --lane pub --engine kestrel-2 --endpoint llmgw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "internal lane cc-shim + llmgw + published kestrel-2 allowed"

# ---------------------------------------------------------------- negative 11: llmgw kestrel-2 row removed
# No row names kestrel-2 any more: selection falls back to glimmer-1.5 and
# check-lane refuses the unknown name again.
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["glimmer-1.5"]}},"engine_rules":[],"local_engines":[{"id":"glimmer-1.5","model":"glimmer-1.5","state":"ok","max_concurrency":39,"free":12,"dispatch":{"endpoint":"llmgw","base_url":"http://127.0.0.1:'$GW_PORT'","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"glimmer-1.5","hint":"published"}]}}}'
PROBE_OUT="$(probe)"; PROBE_RC=$?
assert_eq "$PROBE_RC" 0 "row removed: llmgw selection still succeeds on glimmer-1.5"
assert_not_contains "$PROBE_OUT" '"model":"kestrel-2"' "row removed: next selection does not pick kestrel-2"
assert_contains "$PROBE_OUT" '"model":"glimmer-1.5"' "row removed: next selection picks glimmer-1.5"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "row removed: check-lane refuses kestrel-2 again"

# ---------------------------------------------------------------- negative 12: llmgw kestrel-2, cloud runner / transcript / public row / public env override
write_doc "$(kestrel_doc "http://127.0.0.1:$GW_PORT")"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner codex >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "codex runner + llmgw + published kestrel-2 refused"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner cc-shim --data-class transcript >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "transcript + llmgw + published kestrel-2 refused"
write_doc "$(kestrel_doc "http://$(ip4 8 8 8 8):9000")"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "public base_url row + llmgw + kestrel-2 refused"
write_doc "$(kestrel_doc "http://127.0.0.1:$GW_PORT")"
export AUTOPILOT_ENDPOINT_LLMGW_URL="http://$(ip4 8 8 8 8):9000"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "public AUTOPILOT_ENDPOINT_LLMGW_URL override + kestrel-2 refused"
unset AUTOPILOT_ENDPOINT_LLMGW_URL

# ---------------------------------------------------------------- negative 13: host-config override to a PUBLIC address
# The published row is private, but the host points the name somewhere public:
# the actual address wins everywhere — check-lane refuses, supplier-preflight
# does not judge it local, and engine selection does not pick it. Same via the
# endpoints config file (mode 600, regular file — the strictness
# resolve-endpoint.sh itself enforces).
write_doc "$(nova_doc "http://127.0.0.1:$GW_PORT")"
export AUTOPILOT_ENDPOINT_NEW_GW_URL="http://$(ip4 8 8 8 8):9000"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --endpoint new_gw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "env override to public address: check-lane refuses a private roster row"
node -e 'const s=require(process.argv[1]); process.stdout.write(String(s.isLocalEndpointFor("new_gw","")));' "$LIB/supplier-preflight.js" > "$TEST_TMP/pf13.env"
assert_contains "$(cat "$TEST_TMP/pf13.env")" "false" "env override to public address: supplier-preflight not local"
# Engine selection under the override: the published row is no longer a local
# seat (the actual address is public), so its probe carries no x-lane seat
# proof, and a selection that would mark it local is caught here — the fake
# gateway records every request, so an x-lane-marked probe of new_gw while the
# host points it public fails loudly.
: > "$HITS_FILE"
PROBE_OUT="$(probe)"; PROBE_RC=$?
assert_not_contains "$(cat "$HITS_FILE")" "x-lane=autopilot" "env override to public address: engine selection marks new_gw local nowhere (no x-lane probe)"
unset AUTOPILOT_ENDPOINT_NEW_GW_URL
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --endpoint new_gw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "env override removed: the private row is allowed again"
ENDPOINTS_FILE="$TEST_TMP/endpoints-13.env"
printf 'AUTOPILOT_ENDPOINT_NEW_GW_URL=http://%s:9000\n' "$(ip4 8 8 8 8)" > "$ENDPOINTS_FILE"
chmod 600 "$ENDPOINTS_FILE"
export AUTOPILOT_ENDPOINTS_ENV="$ENDPOINTS_FILE"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --endpoint new_gw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "config file override to public address: check-lane refuses"
node -e 'const s=require(process.argv[1]); process.stdout.write(String(s.isLocalEndpointFor("new_gw","")));' "$LIB/supplier-preflight.js" > "$TEST_TMP/pf13.file"
assert_contains "$(cat "$TEST_TMP/pf13.file")" "false" "config file override to public address: supplier-preflight not local"
: > "$HITS_FILE"
PROBE_OUT="$(probe)"; PROBE_RC=$?
assert_not_contains "$(cat "$HITS_FILE")" "x-lane=autopilot" "config file override to public address: engine selection marks new_gw local nowhere (no x-lane probe)"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"

# ---------------------------------------------------------------- negative 14: supplier-preflight given a public baseUrl
# A preflight that is GIVEN a public baseUrl and names a rostered new endpoint
# is judged by that baseUrl alone: not local, whatever the name would resolve
# to on its own. The row's own private address does not release it.
node -e 'const s=require(process.argv[1]); process.stdout.write(String(s.isLocalEndpointFor("new_gw",process.argv[2])));' "$LIB/supplier-preflight.js" "http://$(ip4 8 8 8 8):9000" > "$TEST_TMP/pf14"
assert_contains "$(cat "$TEST_TMP/pf14")" "false" "supplier-preflight: public baseUrl + rostered new endpoint is not local"
node -e 'const s=require(process.argv[1]); process.stdout.write(String(s.isLocalEndpointFor("new_gw",process.argv[2])));' "$LIB/supplier-preflight.js" "http://127.0.0.1:$GW_PORT" > "$TEST_TMP/pf14b"
assert_contains "$(cat "$TEST_TMP/pf14b")" "true" "supplier-preflight: the row's own private baseUrl is still local"

# ---------------------------------------------------------------- negative 15: llmgw + new model + config file points llmgw public
# The in-code endpoint keeps its per-gate behaviour, but the ACTUAL address is
# judged too: a config file that points llmgw at a public address refuses the
# published new model name (isInCodePublishedLocalModel sees the override).
write_doc "$(kestrel_doc "http://127.0.0.1:$GW_PORT")"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "llmgw + kestrel-2 allowed without an override"
LLMGW_FILE="$TEST_TMP/endpoints-15.env"
printf 'AUTOPILOT_ENDPOINT_LLMGW_URL=http://%s:9000\n' "$(ip4 8 8 8 8)" > "$LLMGW_FILE"
chmod 600 "$LLMGW_FILE"
export AUTOPILOT_ENDPOINTS_ENV="$LLMGW_FILE"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "config file points llmgw public: the new model name is refused"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"

# ---------------------------------------------------------------- negative 16: loopback, first row general, later row or model name restricted
# The test-sandbox allowance never releases a restricted family name on
# loopback: cn-gate refuses BEFORE the shared release, scanning every row of
# the endpoint AND the dispatched model name (a general first row must not
# hide a restricted second one), and check-lane scans the same. The cn-gate
# refusal is judged on the address the host actually points the name at: a
# host-config override to the loopback gateway (the test-sandbox address), so
# the resolver's roster-priority answer cannot hide it.
restricted_doc() { # <base_url>: general first row + restricted second row on new_gw
  printf '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["nova-1","qwen5-next"]}},"engine_rules":[],"local_engines":[{"id":"nova-1","model":"nova-1","state":"ok","max_concurrency":3,"free":2,"dispatch":{"endpoint":"new_gw","base_url":"%s","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}},{"id":"qwen5-next","model":"qwen5-next","state":"ok","max_concurrency":3,"free":2,"dispatch":{"endpoint":"new_gw","base_url":"%s","rank":6,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"nova-1","hint":"published"}]}}}' "$1" "$1"
}
write_doc "$(restricted_doc "http://127.0.0.1:$GW_PORT")"
export AUTOPILOT_ENDPOINT_NEW_GW_URL="http://127.0.0.1:$GW_PORT"
node "$LIB/cn-model-dispatch-gate.js" check --runner cc-shim --model qwen5-next --endpoint new_gw >/dev/null 2>&1; RC=$?
assert_eq "$RC" 2 "loopback + restricted second row: cn-gate refuses the restricted model name"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --endpoint new_gw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "loopback + restricted second row: check-lane refuses the general engine too"
unset AUTOPILOT_ENDPOINT_NEW_GW_URL

# ---------------------------------------------------------------- negative 17: restricted name is judged on LOOPBACK only
# A restricted family name on a published new endpoint is refused on loopback
# and allowed on a private (non-loopback) address: the address decides that
# seat, the name does not. Reverse control (recorded in the commit message):
# moving the restricted check back ahead of the address judgment turns the
# private-release assertions below red.
PRIVATE_IP="$(ip4 10 20 30 40)"
private_restricted_doc() { # <base_url>: one restricted-model row on new_gw
  printf '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["qwen5-next"]}},"engine_rules":[],"local_engines":[{"id":"qwen5-next","model":"qwen5-next","state":"ok","max_concurrency":3,"free":2,"dispatch":{"endpoint":"new_gw","base_url":"%s","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"qwen5-next","hint":"published"}]}}}' "$1"
}
# The pool's own address floor keeps a private-range row; the shared judgment
# sees that same row, so a private address releases a restricted name.
write_doc "$(private_restricted_doc "http://$PRIVATE_IP:9000")"
node "$LIB/cn-model-dispatch-gate.js" check --runner cc-shim --model qwen5-next --endpoint new_gw >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "private (non-loopback) address + restricted model name: cn-gate allows"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine qwen5-next --endpoint new_gw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "private (non-loopback) address + restricted model name: check-lane allows"
node -e 'const s=require(process.argv[1]); process.stdout.write(String(s.isLocalEndpointFor("new_gw","")));' "$LIB/supplier-preflight.js" > "$TEST_TMP/pf17.private"
assert_contains "$(cat "$TEST_TMP/pf17.private")" "true" "private (non-loopback) address + restricted model name: supplier-preflight judges local"

# Loopback: the same restricted name stays refused, with the test var set.
write_doc "$(private_restricted_doc "http://127.0.0.1:$GW_PORT")"
export AUTOPILOT_ENDPOINT_NEW_GW_URL="http://127.0.0.1:$GW_PORT"
node "$LIB/cn-model-dispatch-gate.js" check --runner cc-shim --model qwen5-next --endpoint new_gw >/dev/null 2>&1; RC=$?
assert_eq "$RC" 2 "loopback (test var set) + restricted model name: cn-gate refuses"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --model qwen5-next --endpoint new_gw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "loopback (test var set) + general engine and restricted model: check-lane refuses"
node -e 'const s=require(process.argv[1]); process.stdout.write(String(s.isLocalEndpointFor("new_gw","","qwen5-next")));' "$LIB/supplier-preflight.js" > "$TEST_TMP/pf17.loop"
assert_contains "$(cat "$TEST_TMP/pf17.loop")" "false" "loopback (test var set) + restricted model: supplier-preflight does not judge local"
unset AUTOPILOT_ENDPOINT_NEW_GW_URL

# ---------------------------------------------------------------- negative 18: each name is judged on its own, never joined
# data-class-policy used to hand the shared judgment `names.join(' ')`, one
# string for every name in the dispatch. A name judged inside a longer string
# is judged by the whole string, so a general name earlier in it could carry a
# restricted name later in it. endpointRestrictedHit now takes the list and
# judges each entry separately.
node -e 'const p=require(process.argv[1]);
const mk=(env)=>({env});
const feed={entries:[{name:"fleet.model-pool",payload:JSON.stringify({schema:"fleet.model-pool/1",version:9,generated_at:"2026-12-23T08:00:00Z",roles:{implementer:{cloud:[],local:["nova-1"]}},engine_rules:[],local_engines:[{id:"nova-1",model:"nova-1",state:"ok",max_concurrency:3,free:2,dispatch:{endpoint:"sep_gw",base_url:"http://127.0.0.1:9000",rank:5,roles:["implementer"],family:"meta",aliases:[]}}],role_pools:{implementer:{cloud:[],local:[]}}})}]};
require("fs").writeFileSync(process.argv[2], JSON.stringify(feed));
const out={
  generalOnly: p.endpointRestrictedHit("sep_gw", ["nova-1"], {}),
  restrictedLater: p.endpointRestrictedHit("sep_gw", ["nova-1","qwen5-next"], {}),
  restrictedFirst: p.endpointRestrictedHit("sep_gw", ["qwen5-next","nova-1"], {}),
  joinedString: p.endpointRestrictedHit("sep_gw", "nova-1 qwen5-next", {}),
  bareString: p.endpointRestrictedHit("sep_gw", "qwen5-next", {}),
  emptyList: p.endpointRestrictedHit("sep_gw", [], {}),
  unknownName: p.endpointRestrictedHit("sep_gw", ["nova-1","kestrel-2"], {}),
};
process.stdout.write(JSON.stringify(out));' "$LIB/published-local.js" "$FEED_FILE" > "$TEST_TMP/sep18.json"
SEP18="$(cat "$TEST_TMP/sep18.json")"
assert_contains "$SEP18" '"generalOnly":false' "restricted hit: a list of general names is not a hit"
assert_contains "$SEP18" '"restrictedLater":true' "restricted hit: a restricted name later in the list is a hit"
assert_contains "$SEP18" '"restrictedFirst":true' "restricted hit: a restricted name first in the list is a hit"
assert_contains "$SEP18" '"joinedString":true' "restricted hit: a joined string still hits (unchanged)"
assert_contains "$SEP18" '"bareString":true' "restricted hit: a bare string still hits (unchanged)"
assert_contains "$SEP18" '"emptyList":false' "restricted hit: an empty list is not a hit"
assert_contains "$SEP18" '"unknownName":false' "restricted hit: unknown names are not a hit"

# ---------------------------------------------------------------- negative 19: BOTH addresses are judged
# The loopback judgment and the shared judgment each see the host override AND
# the resolver's answer (the published list has priority there). An override
# that points the name at a private address must not mask a loopback LIST
# address: the row stays loopback, so the restricted name is still refused and
# the shared judgment still refuses the name-only caller. Addresses are built
# with ip4, never written as literals. Reverse control (recorded in the commit
# message): with the fix removed (override-only judgment) the refusals below
# turn red — the old code released them.
OVERWRITE_PRIVATE="$(ip4 192 168 57 9)"
OVERWRITE_PRIVATE_URL="http://$OVERWRITE_PRIVATE:9000"
# (a) the shared judgment: loopback row + override to a private address, name-only
write_doc "$(nova_doc "http://127.0.0.1:$GW_PORT")"
node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.isPublishedLocalEndpoint("new_gw","",{})));' "$LIB/published-local.js" > "$TEST_TMP/ov19a"
assert_eq "$(cat "$TEST_TMP/ov19a")" "true" "loopback row alone: the shared judgment stays local with the test var"
export AUTOPILOT_ENDPOINT_NEW_GW_URL="$OVERWRITE_PRIVATE_URL"
node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.isPublishedLocalEndpoint("new_gw","",{})));' "$LIB/published-local.js" > "$TEST_TMP/ov19b"
assert_eq "$(cat "$TEST_TMP/ov19b")" "false" "override to a private address + loopback row: the shared judgment refuses"
# (b) cn-gate: loopback row + restricted model + env override to a private address
write_doc "$(private_restricted_doc "http://127.0.0.1:$GW_PORT")"
node "$LIB/cn-model-dispatch-gate.js" check --runner cc-shim --model qwen5-next --endpoint new_gw >/dev/null 2>&1; RC=$?
assert_eq "$RC" 2 "loopback row + restricted model + env override to private: cn-gate refuses"
# (c) the same through the endpoints config file (mode 600, the strictness
# resolve-endpoint.sh itself enforces)
ENDPOINTS_FILE_19="$TEST_TMP/endpoints-19.env"
printf 'AUTOPILOT_ENDPOINT_NEW_GW_URL=%s\n' "$OVERWRITE_PRIVATE_URL" > "$ENDPOINTS_FILE_19"
chmod 600 "$ENDPOINTS_FILE_19"
unset AUTOPILOT_ENDPOINT_NEW_GW_URL
export AUTOPILOT_ENDPOINTS_ENV="$ENDPOINTS_FILE_19"
node "$LIB/cn-model-dispatch-gate.js" check --runner cc-shim --model qwen5-next --endpoint new_gw >/dev/null 2>&1; RC=$?
assert_eq "$RC" 2 "loopback row + restricted model + config-file override to private: cn-gate refuses"
node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.isPublishedLocalEndpoint("new_gw","",{})));' "$LIB/published-local.js" > "$TEST_TMP/ov19c"
assert_eq "$(cat "$TEST_TMP/ov19c")" "false" "config-file override to a private address + loopback row: the shared judgment refuses"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
# (d) an override to a PRIVATE address with a private row stays allowed: the
# judgment refuses the loopback/list mismatch, not private overrides per se.
write_doc "$(nova_doc "http://$OVERWRITE_PRIVATE:9000")"
export AUTOPILOT_ENDPOINT_NEW_GW_URL="$OVERWRITE_PRIVATE_URL"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --endpoint new_gw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "private override + private row: check-lane still allows"
node "$LIB/cn-model-dispatch-gate.js" check --runner cc-shim --model nova-1 --endpoint new_gw >/dev/null 2>&1; RC=$?
assert_eq "$RC" 0 "private override + private row: cn-gate still allows"
unset AUTOPILOT_ENDPOINT_NEW_GW_URL
# (e) isInCodePublishedLocalModel judges BOTH addresses too. The loopback
# source is checked WITHOUT the sandbox proof in the env the function sees (the
# suite's own proof must not mask the judgment): the old override-only code
# released the name on the private override alone; the fixed code sees the
# loopback resolved address and refuses. Reverse control (recorded in the
# commit message): with the fix removed this assertion turns red.
INCODE_LOOP="$(ip4 127 0 0 7)"
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["kestrel-2","glimmer-1.5"]}},"engine_rules":[],"local_engines":[{"id":"glimmer-1.5","model":"glimmer-1.5","state":"ok","max_concurrency":39,"free":12,"dispatch":{"endpoint":"llmgw","base_url":"http://127.0.0.1:'$GW_PORT'","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}},{"id":"kestrel-2","model":"kestrel-2","state":"ok","max_concurrency":39,"free":12,"dispatch":{"endpoint":"llmgw","base_url":"http://'$INCODE_LOOP':9000","rank":3,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"kestrel-2","hint":"published"}]}}}'
export AUTOPILOT_ENDPOINT_LLMGW_URL="http://$(ip4 10 77 0 1):9000"
node -e '
const p=require(process.argv[1]);
const e={...process.env}; delete e.AUTOPILOT_TEST_POOL_LOOPBACK;
process.stdout.write(String(p.isInCodePublishedLocalModel("llmgw","kestrel-2",{env:e})));
' "$LIB/published-local.js" > "$TEST_TMP/ov19d"
assert_eq "$(cat "$TEST_TMP/ov19d")" "false" "in-code model: private override + loopback resolved address without the proof is not released"
# With the proof the same pair stays released: the judgment refuses loopback
# WITHOUT proof, never loopback with it.
node -e '
const p=require(process.argv[1]);
process.stdout.write(String(p.isInCodePublishedLocalModel("llmgw","kestrel-2",{})));
' "$LIB/published-local.js" > "$TEST_TMP/ov19d2"
assert_eq "$(cat "$TEST_TMP/ov19d2")" "true" "in-code model: private override + loopback resolved address with the proof stays released"
unset AUTOPILOT_ENDPOINT_LLMGW_URL
# The override pointing somewhere the LIST does not describe stays refused
# (the dispatch would send there): a public override on a private row.
write_doc "$(nova_doc "http://127.0.0.1:$GW_PORT")"
export AUTOPILOT_ENDPOINT_NEW_GW_URL="http://$(ip4 8 8 8 8):9000"
node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.isPublishedLocalEndpoint("new_gw","",{})));' "$LIB/published-local.js" > "$TEST_TMP/ov19e"
assert_eq "$(cat "$TEST_TMP/ov19e")" "false" "public override + private row: the shared judgment refuses (unchanged)"
unset AUTOPILOT_ENDPOINT_NEW_GW_URL
# No address on any source: the judgment fails closed.
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["glimmer-1.5"]}},"engine_rules":[],"local_engines":[],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"glimmer-1.5","hint":"published"}]}}}'
node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.isPublishedLocalEndpoint("no_such_ep_gw","",{})));' "$LIB/published-local.js" > "$TEST_TMP/ov19f"
assert_eq "$(cat "$TEST_TMP/ov19f")" "false" "no published row and no address: the shared judgment fails closed"

# ---------------------------------------------------------------- negative 20: unparseable addresses are refused, never dropped
# The previous round made each source parse with parseBaseUrl and treated a
# null as "no source", so a non-empty-but-unparseable address (query string,
# userinfo, IPv4-mapped IPv6) was dropped and a private roster row released
# the dispatch. Every source that is non-empty but unparseable refuses now.
# All addresses are built with ip4, never written as literals.
# (a) env override is a PUBLIC address with a query string, private row:
#     check-lane refuses and the shared judgment is false.
write_doc "$(nova_doc "http://127.0.0.1:$GW_PORT")"
export AUTOPILOT_ENDPOINT_NEW_GW_URL="http://$(ip4 8 8 8 8):9000?token=x"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine nova-1 --endpoint new_gw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "unparseable env override (public address + query): check-lane refuses a private roster row"
node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.isPublishedLocalEndpoint("new_gw","",{})));' "$LIB/published-local.js" > "$TEST_TMP/ov20a"
assert_eq "$(cat "$TEST_TMP/ov20a")" "false" "unparseable env override (public address + query): the shared judgment is false"
# (b) supplier-preflight given the same unparseable baseUrl plus a new
#     endpoint name: not judged local.
node -e 'const s=require(process.argv[1]); process.stdout.write(String(s.isLocalEndpointFor("new_gw",process.argv[2])));' "$LIB/supplier-preflight.js" "http://$(ip4 8 8 8 8):9000?token=x" > "$TEST_TMP/ov20b"
assert_contains "$(cat "$TEST_TMP/ov20b")" "false" "supplier-preflight: unparseable baseUrl (public address + query) + rostered new endpoint is not local"
unset AUTOPILOT_ENDPOINT_NEW_GW_URL
# (c) llmgw + a new model name, override is a PUBLIC address with userinfo:
#     check-lane refuses (the in-code release sees the unparseable override).
write_doc "$(kestrel_doc "http://127.0.0.1:$GW_PORT")"
export AUTOPILOT_ENDPOINT_LLMGW_URL="http://user@$(ip4 8 8 8 8):9000"
node "$LIB/data-class-policy.js" check-lane --lane priv --engine kestrel-2 --endpoint llmgw --runner cc-shim >/dev/null 2>&1; RC=$?
assert_eq "$RC" 3 "llmgw + new model + unparseable override (public address + userinfo): check-lane refuses"
node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.isInCodePublishedLocalModel("llmgw","kestrel-2",{})));' "$LIB/published-local.js" > "$TEST_TMP/ov20c"
assert_eq "$(cat "$TEST_TMP/ov20c")" "false" "llmgw + new model + unparseable override (public address + userinfo): the in-code release is false"
unset AUTOPILOT_ENDPOINT_LLMGW_URL

# ---------------------------------------------------------------- end-to-end: real dispatch-hetero.sh, no --runner / --model / --endpoint
# Everything above only ran selection (local-impl-slot --probe-only). This
# segment actually runs scripts/dispatch-hetero.sh, copied from
# dispatch-hetero-local-pool-engine.test.sh: stub claude / grok / codex, a test
# git repo, a prompt file and a run_case helper. The fake gateway (already
# answering 401 without x-lane and listing kestrel-2) is the only endpoint the
# feed names, so no real cloud runner can be reached.
# Earlier segments may have changed AUTOPILOT_ENDPOINTS_ENV,
# AUTOPILOT_ENDPOINT_*_URL and LANES: reset to clean values before dispatching.
for __v in $(compgen -e | grep -E '^(AUTOPILOT_ENDPOINT_|AUTOPILOT_LOCAL_|AUTOPILOT_LANE$|FLEET_SEAT$)' || true); do unset "$__v"; done; unset __v
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
unset AUTOPILOT_DATA_CLASS_LANES_PATH AUTOPILOT_DATA_CLASS_LANE_MODE LANES
export AUTOPILOT_FLEET_TASK=01MAF5TRCK0CETR6Q0D2DNC9CF
# Since 2026-12-23 a cc-shim dispatch on a listed local endpoint implies --sandbox
# bwrap (dispatch-hetero.sh require_local_implementer_sandbox) and needs a
# disk-backed worktree parent outside the repo (local-sandbox-parent.js,
# fail-closed): without both the real dispatch below dies in precondition with no
# manifest. The shared sealed fixture plays that shape where a real bwrap cannot
# start (its fake bwrap parses the sealed argv) and pins
# AUTOPILOT_LOCAL_SANDBOX_PARENT through the product's own judge when the ambient
# chain cannot qualify — same adoption as dispatch-hetero-local-default.test.sh.
# Sourced AFTER the reset loop above, which unsets every AUTOPILOT_LOCAL_* var and
# would otherwise erase the fixture's pin.
. "$(dirname "$0")/lib/sealed-fixture.sh"
sealed_fixture_install "$TEST_TMP/bin"
cat > "$TEST_TMP/bin/claude" <<'EOF_CLAUDE'
#!/usr/bin/bash
cat >/dev/null
printf 'local fixture\n' > local-result.txt
git add local-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub local change'
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF_CLAUDE
cat > "$TEST_TMP/bin/grok" <<'EOF_GROK'
#!/usr/bin/bash
printf 'grok fixture\n' > grok-result.txt
git add grok-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub grok change'
EOF_GROK
cat > "$TEST_TMP/bin/codex" <<'EOF_CODEX'
#!/usr/bin/bash
case "$*" in *"--version"*) echo 'codex-cli 9.9.9 (test stub)' ;; esac
exit 0
EOF_CODEX
chmod +x "$TEST_TMP/bin/claude" "$TEST_TMP/bin/grok" "$TEST_TMP/bin/codex"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t
git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: %s\nWork-Class: 文件\nTask-Shape: from-scratch\nPlease make a tiny change.\n' "$AUTOPILOT_FLEET_TASK" > "$PROMPT"
# run_case <tag> [extra dispatch args...]
run_case() {
  local tag="$1"; shift
  local runs="$TEST_TMP/runs-$tag"; mkdir -p "$runs"
  CASE_EXIT=0
  (cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --codex-bin "$TEST_TMP/bin/codex" \
    --branch "feat/pool-$tag" --prompt-file "$PROMPT" "$@") \
    </dev/null >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err" || CASE_EXIT=$?
  CASE_OUT="$(cat "$TEST_TMP/$tag.out")"
  CASE_ERR="$(cat "$TEST_TMP/$tag.err")"
  CASE_MANIFEST="$(ls "$runs"/*.manifest.json 2>/dev/null | head -n 1)"
  if [ -n "${POOL_DEBUG:-}" ]; then
    echo "=== $tag rc=$CASE_EXIT"; cat "$TEST_TMP/$tag.out"; tail -n 30 "$TEST_TMP/$tag.err"; [ -z "$CASE_MANIFEST" ] || cat "$CASE_MANIFEST"
  fi
}
manifest_get() { node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const v=process.argv[2].split(".").reduce((a,k)=>a==null?a:a[k],o); process.stdout.write(v==null?"":String(v))' "$CASE_MANIFEST" "$1" 2>/dev/null; }

# llmgw roster with kestrel-2 ranked ahead of glimmer-1.5: an unpinned dispatch
# takes the published kestrel-2 through the whole rail.
printf 'ok\n' > "$MODE_FILE"; : > "$HITS_FILE"
write_doc "$(kestrel_doc "http://127.0.0.1:$GW_PORT")"
run_case e2e-kestrel --grok-bin "$TEST_TMP/bin/grok"
assert_eq "$CASE_EXIT" 0 'e2e: unpinned dispatch on published kestrel-2 exits 0'
assert_eq "$(manifest_get runner)" local 'e2e: manifest records runner local'
assert_eq "$(manifest_get model)" kestrel-2 'e2e: manifest records model kestrel-2'
assert_eq "$(manifest_get endpoint)" llmgw 'e2e: manifest records endpoint llmgw'
assert_contains "$(cat "$HITS_FILE")" "x-lane=autopilot" 'e2e: fake gateway saw x-lane for the kestrel-2 dispatch'

# kestrel-2 row removed from the roster: the next unpinned dispatch must not
# record kestrel-2.
write_doc '{"schema":"fleet.model-pool/1","version":9,"generated_at":"2026-12-23T08:00:00Z","roles":{"implementer":{"cloud":[],"local":["glimmer-1.5"]}},"engine_rules":[],"local_engines":[{"id":"glimmer-1.5","model":"glimmer-1.5","state":"ok","max_concurrency":39,"free":12,"dispatch":{"endpoint":"llmgw","base_url":"http://127.0.0.1:'$GW_PORT'","rank":5,"roles":["implementer"],"family":"meta","aliases":[]}}],"role_pools":{"implementer":{"cloud":[],"local":[{"runner":"cc-shim","model":"glimmer-1.5","hint":"published"}]}}}'
run_case e2e-glimmer --grok-bin "$TEST_TMP/bin/grok"
assert_eq "$CASE_EXIT" 0 'e2e: unpinned dispatch after kestrel-2 row removed exits 0'
assert_neq "$(manifest_get model)" kestrel-2 'e2e: row removed: manifest model is not kestrel-2'

sealed_fixture_shim_leak_check published-engine
sealed_fixture_cleanup
finalize_test
