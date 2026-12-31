# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會經 bwrap 沙箱跑本機引擎，隔離裡開不了第二層
#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# Reviewer-seat cloud retreat (PM 01M726SXVB). The roster reviewer tuple retreats when its
# effective policy is cloud-fallback (reviewer_on_engine_unavailable, else the global).
# A cc-shim --endpoint call that is not that tuple uses the same effective reviewer
# policy and rung. A configured reviewer_cloud_fallback_rung is used whenever that
# policy is cloud-fallback, including when the reviewer field is empty and the global
# policy is inherited. With no reviewer rung, the walk keeps cloud_fallback_rung.
# Other runners stay tuple-only.
# A 503 on GET /v1/models retreats ONCE to reviewer_cloud_fallback_rung; a later 200 with the
# model listed returns to the local endpoint and writes no second cloud-fallbacks.jsonl row.
# No real network: the endpoint is a 127.0.0.1 stub, the cloud runner is a PATH stub.
. "$(dirname "$0")/lib.sh"
scrub_session_env
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH \
  REVIEW_LOOP_CONFIG_OVERRIDE AUTOPILOT_QUALIFICATION_OVERRIDE AUTOPILOT_PACE_FILE 2>/dev/null || true
# Never read the host's live capacity pace file: a WARN_*_low there would reorder the retreat walks.
export AUTOPILOT_PACE_FILE=/nonexistent/autopilot-test-no-pace.json
# 01MATJ43: these cases exercise the retreat itself, which now needs the opt-in (deny: cloud-optin-gate.test.sh).
export AUTOPILOT_ALLOW_CLOUD_FALLBACK=1
export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_PREPROBE=on
export AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake-token-not-real"
: > "$AUTOPILOT_ENDPOINTS_ENV"

MODEL_ID="Qwen3.8-27B-QUASAR-NVFP4"
SRV_JS="$TEST_TMP/models-server.js"
cat > "$SRV_JS" <<'NODE'
const http = require('http');
const fs = require('fs');
const [portFile, modeFile, hitsFile, modelId] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  fs.appendFileSync(hitsFile, `${req.method} ${req.url}\n`);
  const mode = fs.readFileSync(modeFile, 'utf8').trim();
  if (mode === 'busy') {
    res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
    return res.end('{"error":"busy"}');
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  if (req.method === 'GET') {
    return res.end(JSON.stringify({ object: 'list', data: [{ id: modelId }] }));
  }
  res.end('{"content":[{"type":"text","text":"not-a-review"}]}');
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
NODE
MODE_FILE="$TEST_TMP/srv.mode"; PORT_FILE="$TEST_TMP/srv.port"; HITS_FILE="$TEST_TMP/srv.hits"
printf 'busy' > "$MODE_FILE"; : > "$HITS_FILE"
node "$SRV_JS" "$PORT_FILE" "$MODE_FILE" "$HITS_FILE" "$MODEL_ID" &
SRV_PID=$!
trap 'kill "$SRV_PID" 2>/dev/null; cleanup_test_tmp' EXIT
for _ in $(seq 1 50); do [ -s "$PORT_FILE" ] && break; sleep 0.05; done
SRV_PORT="$(cat "$PORT_FILE")"
[ -n "$SRV_PORT" ] || fail "fake /models server did not start"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:$SRV_PORT"

DIFF="$TEST_TMP/diff.txt"
printf 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' > "$DIFF"
command -v bwrap >/dev/null 2>&1 || fail "bwrap is required"
REAL_BWRAP="$(command -v bwrap)"
RESOLVE="$REPO_ROOT/scripts/resolve-review-loop.sh"
REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
TEMPLATE="$REPO_ROOT/project-config-template/review-loop-config.md"

write_reviewer_cfg() { # $1 path, $2 extra lines (may be empty)
  {
    printf '%s\n' "- override: reviewer | until 2099-01-01 | reviewer cloud-fallback test"
    printf '%s\n' "- reviewer_engine: $MODEL_ID"
    printf '%s\n' "- reviewer_runner: anthropic-compatible"
    printf '%s\n' "- reviewer_effort: default"
    printf '%s\n' "- reviewer_endpoint: qwen_local"
    [ -n "$2" ] && printf '%s\n' "$2"
    # Incidental reviewer-seat fixture: pin the switches so this roster never
    # rides a changed consult/discuss default (Population B). Appended last.
    cat <<'PIN'
- consult_dispatch: off
- discuss_dispatch: off
PIN
  } > "$1"
}
CFG_FB="$TEST_TMP/reviewer-fb.md"
write_reviewer_cfg "$CFG_FB" "- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: gpt-6.1-sol/high@codex"
cat >> "$CFG_FB" <<'EOF'
- override: implementer | until 2099-01-01 | cross-family so the openai cloud rung stays runnable
- implementer_engine: grok-4.7
- implementer_runner: grok
- implementer_effort: low
- implementer_ladder:
EOF
CFG_ASK="$TEST_TMP/reviewer-ask.md"
# The reviewer field is omitted (follows the global); the global is pinned to ask because the
# shipped global default is cloud-fallback since PM 01M7AHAM.
write_reviewer_cfg "$CFG_ASK" "- on_engine_unavailable: ask"

jget() {
  node -e 'let v=JSON.parse(process.argv[1]); for (const k of process.argv[2].split(".")) v = v == null ? v : v[k]; process.stdout.write(v === null || v === undefined ? "null" : (typeof v === "object" ? JSON.stringify(v) : String(v)));' "$1" "$2"
}
json_line() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
row_count() {
  if [ -f "$1/cloud-fallbacks.jsonl" ]; then
    grep -c . "$1/cloud-fallbacks.jsonl"
  else
    printf '0\n'
  fi
}

# review_run <config> <tag> <preprobe on|off>
# sets RUN_OUT (last JSON line), RUN_RC, RUN_ARGV, RUN_CAP, RUN_HITS
review_run() {
  local cfg="$1" tag="$2" preprobe="$3"
  RUN_CAP="$TEST_TMP/cap-$tag"
  mkdir -p "$RUN_CAP"
  local bindir="$TEST_TMP/bin-$tag"
  mkdir -p "$bindir"
  RUN_ARGV="$TEST_TMP/codex-argv-$tag"
  RUN_BWRAP="$TEST_TMP/bwrap-argv-$tag"
  rm -f "$RUN_ARGV"
  : > "$RUN_BWRAP"
  cat > "$bindir/codex" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$RUN_ARGV"
printf 'not a review\n'
exit 0
EOF
  # PM 01M7AHAM: the retreat walks pace-roles fallback.reviewer (hydrogen@agy first), never codex.
  # agy is a stub; bwrap is wrapped so the agy launch argv is recorded outside the sandbox.
  cat > "$bindir/agy" <<'EOF'
#!/usr/bin/env bash
printf 'agy-stub-ran\n' >&2
exit 2
EOF
  cat > "$bindir/bwrap" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$RUN_BWRAP"
exec ${REAL_BWRAP} "\$@"
EOF
  chmod +x "$bindir/codex" "$bindir/agy" "$bindir/bwrap"
  make_agy_stub_versioned "$bindir/agy"
  : > "$HITS_FILE"
  local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag"
  set +e
  REVIEW_LOOP_CONFIG_OVERRIDE="$cfg" ENGINE_CAPABILITY_DIR="$RUN_CAP" \
    AUTOPILOT_ENDPOINT_PREPROBE="$preprobe" PATH="$bindir:$PATH" \
    "$REVIEW" --runner anthropic-compatible --model "$MODEL_ID" --effort default \
      --endpoint qwen_local --diff-file "$DIFF" --context-window off --timeout 30s \
      >"$out" 2>"$err" < /dev/null
  RUN_RC=$?
  set -uo pipefail
  RUN_OUT="$(json_line "$(cat "$out")")"
  RUN_HITS="$(cat "$HITS_FILE")"
}

# --- (4) invalid / local-runner rungs exit 3, before any dispatch ---------------------
bad_cfg() { # $1 path, $2 policy line, $3 rung line (optional)
  {
    printf '%s\n' "- override: reviewer | until 2099-01-01 | bad rung"
    printf '%s\n' "- reviewer_engine: $MODEL_ID"
    printf '%s\n' "- reviewer_runner: anthropic-compatible"
    printf '%s\n' "- reviewer_effort: default"
    printf '%s\n' "- reviewer_endpoint: qwen_local"
    printf '%s\n' "$2"
    [ -n "${3:-}" ] && printf '%s\n' "$3"
    # Same incidental pin as write_reviewer_cfg: the bad-rung fixtures are reviewer-only.
    cat <<'PIN'
- consult_dispatch: off
- discuss_dispatch: off
PIN
  } > "$1"
}
resolve_rc() {
  REVIEW_LOOP_CONFIG_OVERRIDE="$1" bash "$RESOLVE" >/dev/null 2>"$TEST_TMP/resolve.err"
  printf '%s' "$?"
}
BAD_LOCAL="$TEST_TMP/bad-local.md"
bad_cfg "$BAD_LOCAL" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: gpt-6.1-sol/high@cc-shim"
assert_eq "$(resolve_rc "$BAD_LOCAL")" "3" "local-runner reviewer_cloud_fallback_rung exits 3"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "invalid reviewer_cloud_fallback_rung" "local runner names the reviewer rung"
BAD_SHAPE="$TEST_TMP/bad-shape.md"
bad_cfg "$BAD_SHAPE" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: not-a-rung"
assert_eq "$(resolve_rc "$BAD_SHAPE")" "3" "malformed reviewer_cloud_fallback_rung exits 3"
BAD_FAMILY="$TEST_TMP/bad-family.md"
bad_cfg "$BAD_FAMILY" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: Qwen2.5-72B/high@codex"
assert_eq "$(resolve_rc "$BAD_FAMILY")" "3" "rung in the reviewer seat family exits 3"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "shares the reviewer seat family" "family refusal names the reviewer family"
BAD_MISSING="$TEST_TMP/bad-missing.md"
bad_cfg "$BAD_MISSING" "- reviewer_on_engine_unavailable: cloud-fallback" ""
assert_eq "$(resolve_rc "$BAD_MISSING")" "3" "cloud-fallback without a rung exits 3"
assert_eq "$(resolve_rc "$CFG_FB")" "0" "openai cloud rung against the qwen reviewer resolves"

# --- shipped template: reviewer retreat on, global default cloud-fallback (PM 01M7AHAM) ---
SHIP_POLICY="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEMPLATE" bash "$RESOLVE" --field reviewer_on_engine_unavailable 2>/dev/null)"
SHIP_RC=$?
assert_eq "$SHIP_RC" "0" "shipped template resolves reviewer_on_engine_unavailable"
assert_eq "$SHIP_POLICY" "cloud-fallback" "shipped qwen reviewer retreats to cloud"
SHIP_RUNG="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEMPLATE" bash "$RESOLVE" --field reviewer_cloud_fallback_rung 2>/dev/null)"
assert_contains "$SHIP_RUNG" "gemini-helium-high" "shipped rung engine is the first picker rung gemini-helium-high"
assert_contains "$SHIP_RUNG" "agy" "shipped rung runner is agy"
assert_not_contains "$SHIP_RUNG" "codex" "shipped rung is never codex"
SHIP_GLOBAL="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEMPLATE" bash "$RESOLVE" --field on_engine_unavailable 2>/dev/null)"
assert_eq "$SHIP_GLOBAL" "cloud-fallback" "global on_engine_unavailable defaults to cloud-fallback"
SHIP_GLOBAL_RUNG="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEMPLATE" bash "$RESOLVE" --field cloud_fallback_rung 2>/dev/null)"
assert_eq "$SHIP_GLOBAL_RUNG" "" "global cloud_fallback_rung stays empty"
ASK_POLICY="$(REVIEW_LOOP_CONFIG_OVERRIDE="$CFG_ASK" bash "$RESOLVE" --field reviewer_on_engine_unavailable 2>/dev/null)"
assert_eq "$ASK_POLICY" "" "an override that omits the field follows the global (empty)"

# --- (1) 503 -> one retreat onto the first picker rung (never codex) ------------------
printf 'busy' > "$MODE_FILE"
review_run "$CFG_FB" "busy" "on"
assert_eq "$(jget "$RUN_OUT" runner)" "agy" "503 retreat lands on the agy runner (configured codex rung is never used)"
assert_eq "$(jget "$RUN_OUT" model)" "gemini-4-neon-high" "503 retreat lands on gemini-4-neon-high"
assert_eq "$(jget "$RUN_OUT" served_by)" "gemini-4-neon-high/high@agy" "503 served_by is the picker rung"
assert_eq "$(jget "$RUN_OUT" probe.decision)" "busy" "503 probe decision is busy"
assert_contains "$(cat "$RUN_BWRAP")" "--model gemini-4-neon-high" "agy was launched with the picker model"
[ ! -s "$RUN_ARGV" ] || fail "503 retreat must never invoke the codex stub"
assert_not_contains "$RUN_HITS" "POST /v1/messages" "503 retreat sends nothing to the local endpoint"
BUSY_ROWS="$(row_count "$RUN_CAP")"
assert_eq "$BUSY_ROWS" "1" "503 writes one cloud-fallbacks.jsonl row"
BUSY_ROW="$(head -n 1 "$RUN_CAP/cloud-fallbacks.jsonl")"
assert_eq "$(jget "$BUSY_ROW" error_class)" "endpoint_busy" "row error_class is endpoint_busy"
assert_eq "$(jget "$BUSY_ROW" from_endpoint)" "qwen_local" "row from_endpoint is qwen_local"
assert_eq "$(jget "$BUSY_ROW" to_rung)" "gemini-4-neon-high/high@agy" "row to_rung is the picker rung"
assert_eq "$(jget "$BUSY_ROW" outcome)" "$(jget "$RUN_OUT" status)" "row outcome is the dispatch status"
assert_eq "$(jget "$BUSY_ROW" probe.decision)" "busy" "row probe.decision is busy"

# --- (2) stub recovers -> next dispatch stays on qwen_local, no new row ---------------
printf 'ok' > "$MODE_FILE"
review_run "$CFG_FB" "ok" "on"
# keep the busy store: copy is not needed; count the ok store (fresh) AND confirm the
# busy store was not appended (review_run uses a per-tag store). Re-dispatch into the
# busy store below so "no new row" is the same file.
assert_eq "$(jget "$RUN_OUT" runner)" "anthropic-compatible" "recovered dispatch stays on the local runner"
assert_eq "$(jget "$RUN_OUT" model)" "$MODEL_ID" "recovered dispatch stays on the qwen model"
assert_eq "$(jget "$RUN_OUT" served_by)" "qwen_local" "recovered served_by is the local endpoint"
assert_eq "$(jget "$RUN_OUT" probe.decision)" "ok" "recovered probe decision is ok"
assert_contains "$RUN_HITS" "GET /v1/models" "recovered probe hits /v1/models"
assert_contains "$RUN_HITS" "POST /v1/messages" "recovered review is sent to the local endpoint"
if [ -f "$RUN_ARGV" ]; then
  fail "recovered dispatch must not invoke the codex stub"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
assert_eq "$(row_count "$RUN_CAP")" "0" "a healthy probe writes no cloud-fallbacks row"
# same store as the 503 retreat: one more healthy dispatch must not append
OK_SAME="$TEST_TMP/cap-busy"
review_run "$CFG_FB" "busy" "on"
assert_eq "$(row_count "$OK_SAME")" "1" "recovery against the same store adds no row"

# --- (3) empty reviewer policy keeps ask: no probe fields, no retreat, no row ---------
printf 'busy' > "$MODE_FILE"
review_run "$CFG_ASK" "ask-on" "on"
ASK_ON_JSON="$RUN_OUT"
assert_eq "$(jget "$ASK_ON_JSON" runner)" "anthropic-compatible" "empty policy does not retreat the runner"
assert_eq "$(jget "$ASK_ON_JSON" model)" "$MODEL_ID" "empty policy does not retreat the model"
assert_eq "$(jget "$ASK_ON_JSON" probe)" "null" "empty policy emits no probe"
assert_eq "$(jget "$ASK_ON_JSON" served_by)" "null" "empty policy emits no served_by"
assert_eq "$(row_count "$RUN_CAP")" "0" "empty policy writes no cloud-fallbacks row"
if [ -f "$RUN_ARGV" ]; then
  fail "empty policy must not invoke the codex stub"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
assert_contains "$RUN_HITS" "POST /v1/messages" "empty policy still dispatches to the named endpoint"
review_run "$CFG_ASK" "ask-off" "off"
ASK_OFF_JSON="$RUN_OUT"
STRIP='node -e "let j=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")); delete j.raw_log; process.stdout.write(JSON.stringify(j));"'
ON_STRIP="$(printf '%s' "$ASK_ON_JSON" | eval "$STRIP")"
OFF_STRIP="$(printf '%s' "$ASK_OFF_JSON" | eval "$STRIP")"
assert_eq "$ON_STRIP" "$OFF_STRIP" "empty policy with the probe knob on is byte-identical to probe off"

# a different model on the same endpoint is not the reviewer seat
DIFF_MODEL_OUT="$TEST_TMP/out-other"
set +e
REVIEW_LOOP_CONFIG_OVERRIDE="$CFG_FB" ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-other" \
  AUTOPILOT_ENDPOINT_PREPROBE=on PATH="$TEST_TMP/bin-busy:$PATH" \
  "$REVIEW" --runner anthropic-compatible --model GLM-5.3 --effort high \
    --endpoint qwen_local --diff-file "$DIFF" --context-window off --timeout 30s \
    >"$DIFF_MODEL_OUT" 2>"$TEST_TMP/err-other" < /dev/null
set -uo pipefail
OTHER_JSON="$(json_line "$(cat "$DIFF_MODEL_OUT")")"
assert_eq "$(jget "$OTHER_JSON" model)" "GLM-5.3" "a non-reviewer anthropic-compatible model is not retreated"
assert_eq "$(jget "$OTHER_JSON" probe)" "null" "a non-reviewer anthropic-compatible dispatch carries no probe"
assert_eq "$(row_count "$TEST_TMP/cap-other")" "0" "a non-reviewer anthropic-compatible dispatch writes no row"

# BL-0449: a manual cc-shim --endpoint call that is not the roster tuple uses the same
# effective reviewer policy and rung as the roster reviewer (reviewer field, else global).
CC_BIND="$TEST_TMP/bin-cc"
mkdir -p "$CC_BIND"
cat > "$CC_BIND/claude" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TEST_TMP/claude-argv"
printf 'not a review\n'
exit 0
EOF
cat > "$CC_BIND/agy" <<'EOF'
#!/usr/bin/env bash
printf 'agy-stub-ran\n' >&2
exit 2
EOF
cat > "$CC_BIND/grok" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TEST_TMP/grok-argv"
printf 'not a review\n'
exit 0
EOF
cat > "$CC_BIND/cursor" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TEST_TMP/cursor-argv"
printf 'not a review\n'
exit 0
EOF
cat > "$CC_BIND/bwrap" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TEST_TMP/cc-bwrap"
exec ${REAL_BWRAP} "\$@"
EOF
chmod +x "$CC_BIND/claude" "$CC_BIND/agy" "$CC_BIND/grok" "$CC_BIND/cursor" "$CC_BIND/bwrap"
make_agy_stub_versioned "$CC_BIND/agy"
cc_review() { # $1 config  $2 tag  $3 preprobe  $4 model
  local cfg="$1" tag="$2" preprobe="$3" model="$4"
  mkdir -p "$TEST_TMP/cap-$tag"
  rm -f "$TEST_TMP/claude-argv" "$TEST_TMP/cc-bwrap" "$TEST_TMP/grok-argv" "$TEST_TMP/cursor-argv"
  : > "$HITS_FILE"
  local out="$TEST_TMP/out-$tag"
  set +e
  REVIEW_LOOP_CONFIG_OVERRIDE="$cfg" ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-$tag" \
    AUTOPILOT_ENDPOINT_PREPROBE="$preprobe" PATH="$CC_BIND:$PATH" \
    "$REVIEW" --runner cc-shim --model "$model" --effort high \
      --endpoint qwen_local --diff-file "$DIFF" --context-window off --timeout 30s --bin "$CC_BIND/claude" \
      >"$out" 2>"$TEST_TMP/err-$tag" < /dev/null
  CC_RC=$?
  set -uo pipefail
  CC_OUT="$(json_line "$(cat "$out")")"
  CC_HITS="$(cat "$HITS_FILE")"
}
printf 'busy' > "$MODE_FILE"
cc_review "$CFG_FB" "cc-busy" "on" "GLM-5.3"
assert_eq "$(jget "$CC_OUT" runner)" "agy" "non-roster cc-shim 503 retreats to agy"
assert_eq "$(jget "$CC_OUT" model)" "gemini-4-neon-high" "non-roster cc-shim 503 lands on the picker model"
assert_eq "$(jget "$CC_OUT" probe.decision)" "busy" "non-roster cc-shim 503 probe is busy"
assert_eq "$(row_count "$TEST_TMP/cap-cc-busy")" "1" "non-roster cc-shim 503 writes one cloud-fallbacks row"
assert_not_contains "$CC_HITS" "POST" "non-roster cc-shim 503 sends nothing to the local endpoint"
[ ! -s "$TEST_TMP/claude-argv" ] || fail "non-roster cc-shim 503 must not start claude"
printf 'ok' > "$MODE_FILE"
# Same endpoint and model id as the roster seat, different runner: the tuple still does not match,
# and /models lists this id so the probe is healthy.
cc_review "$CFG_FB" "cc-ok" "on" "$MODEL_ID"
assert_eq "$(jget "$CC_OUT" runner)" "cc-shim" "healthy non-roster cc-shim stays on cc-shim"
assert_eq "$(jget "$CC_OUT" model)" "$MODEL_ID" "healthy non-roster cc-shim keeps the requested model"
assert_eq "$(jget "$CC_OUT" probe.decision)" "ok" "healthy non-roster cc-shim probe is ok"
assert_eq "$(row_count "$TEST_TMP/cap-cc-ok")" "0" "healthy non-roster cc-shim writes no row"
[ -s "$TEST_TMP/claude-argv" ] || fail "healthy non-roster cc-shim must start claude"
printf 'busy' > "$MODE_FILE"
cc_review "$CFG_FB" "cc-off" "off" "GLM-5.3"
assert_eq "$(jget "$CC_OUT" probe)" "null" "AUTOPILOT_ENDPOINT_PREPROBE=off skips the cc-shim probe"
assert_eq "$(jget "$CC_OUT" runner)" "cc-shim" "preprobe off does not retreat a dead cc-shim endpoint"
assert_eq "$(row_count "$TEST_TMP/cap-cc-off")" "0" "preprobe off writes no row"
CFG_GLOBAL_ASK="$TEST_TMP/reviewer-global-ask.md"
write_reviewer_cfg "$CFG_GLOBAL_ASK" "- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: gpt-6.1-sol/high@codex
- on_engine_unavailable: ask"
cc_review "$CFG_GLOBAL_ASK" "cc-ask" "on" "GLM-5.3"
assert_eq "$(jget "$CC_OUT" runner)" "agy" "reviewer cloud-fallback retreats a non-roster cc-shim call when global is ask"
assert_eq "$(jget "$CC_OUT" model)" "gemini-4-neon-high" "reviewer cloud-fallback with a codex rung walks the picker"
assert_eq "$(jget "$CC_OUT" probe.decision)" "busy" "reviewer cloud-fallback probes a non-roster cc-shim call when global is ask"
assert_eq "$(row_count "$TEST_TMP/cap-cc-ask")" "1" "reviewer cloud-fallback writes one row when global is ask"
assert_not_contains "$CC_HITS" "POST" "reviewer cloud-fallback sends nothing to the local endpoint when global is ask"
[ ! -s "$TEST_TMP/claude-argv" ] || fail "reviewer cloud-fallback must not start claude when global is ask"
# The two rungs differ: the manual call must land on the reviewer rung, not the global one.
CFG_RUNGS="$TEST_TMP/reviewer-rungs-differ.md"
write_reviewer_cfg "$CFG_RUNGS" "- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: grok-4.7/high@grok
- on_engine_unavailable: cloud-fallback
- cloud_fallback_rung: cursor-composer/high@cursor"
cc_review "$CFG_RUNGS" "cc-rungs" "on" "GLM-5.3"
assert_eq "$(jget "$CC_OUT" runner)" "grok" "non-roster cc-shim retreat uses the reviewer rung runner"
assert_eq "$(jget "$CC_OUT" model)" "grok-4.7" "non-roster cc-shim retreat uses the reviewer rung model"
assert_eq "$(jget "$CC_OUT" served_by)" "grok-4.7/high@grok" "non-roster cc-shim served_by is the reviewer rung"
assert_eq "$(jget "$CC_OUT" probe.decision)" "busy" "differing rungs still probe"
[ -s "$TEST_TMP/grok-argv" ] || fail "reviewer rung must start grok"
[ ! -s "$TEST_TMP/cursor-argv" ] || fail "global cloud_fallback_rung must not start cursor"
assert_eq "$(row_count "$TEST_TMP/cap-cc-rungs")" "1" "differing rungs write one cloud-fallbacks row"

# Empty reviewer_on_engine_unavailable inherits the global cloud-fallback policy, and the
# configured reviewer rung still wins over cloud_fallback_rung.
CFG_INHERIT="$TEST_TMP/reviewer-inherit.md"
write_reviewer_cfg "$CFG_INHERIT" "- reviewer_cloud_fallback_rung: grok-4.7/high@grok
- on_engine_unavailable: cloud-fallback
- cloud_fallback_rung: cursor-composer/high@cursor"
INHERIT_POL="$(REVIEW_LOOP_CONFIG_OVERRIDE="$CFG_INHERIT" bash "$RESOLVE" --field reviewer_on_engine_unavailable 2>/dev/null)"
assert_eq "$INHERIT_POL" "" "unset reviewer policy stays empty and inherits the global"
cc_review "$CFG_INHERIT" "cc-inherit" "on" "GLM-5.3"
assert_eq "$(jget "$CC_OUT" runner)" "grok" "inherited cloud-fallback uses the reviewer rung runner"
assert_eq "$(jget "$CC_OUT" model)" "grok-4.7" "inherited cloud-fallback uses the reviewer rung model"
assert_eq "$(jget "$CC_OUT" served_by)" "grok-4.7/high@grok" "inherited cloud-fallback served_by is the reviewer rung"
[ -s "$TEST_TMP/grok-argv" ] || fail "inherited cloud-fallback must start grok"
[ ! -s "$TEST_TMP/cursor-argv" ] || fail "inherited cloud-fallback must not start the global rung"

# No reviewer rung: the inherited policy keeps cloud_fallback_rung.
CFG_NORUNG="$TEST_TMP/reviewer-norung.md"
write_reviewer_cfg "$CFG_NORUNG" "- on_engine_unavailable: cloud-fallback
- cloud_fallback_rung: cursor-composer/high@cursor"
cc_review "$CFG_NORUNG" "cc-norung" "on" "GLM-5.3"
assert_eq "$(jget "$CC_OUT" runner)" "agy" "no reviewer rung keeps the picker walk"
assert_eq "$(jget "$CC_OUT" model)" "gemini-4-neon-high" "no reviewer rung keeps the picker model"
assert_eq "$(jget "$CC_OUT" served_by)" "gemini-4-neon-high/high@agy" "no reviewer rung served_by stays the picker rung"
[ ! -s "$TEST_TMP/cursor-argv" ] || fail "no reviewer rung must not pin cloud_fallback_rung"
[ ! -s "$TEST_TMP/grok-argv" ] || fail "no reviewer rung must not start grok"

# BL-0592: the manual cc-shim call names endpoint X (qwen_local — the helper pins it) and the
# rung family_guard_select walks carries the SAME endpoint. Retreating onto the endpoint that
# just failed the probe is refused: the dispatch ends no_verdict, writes no row, and X's claude
# stand-in never starts. The roster seat sits on a different endpoint (primary_a) so the config
# still resolves; the codex reviewer rung only satisfies the resolver (a cloud-fallback policy
# needs a rung) and stays out of the walk (codex is never custom), leaving the preference entry
# as the retreat target.
#
# Negative control (BL-0592 mutation evidence): the refusal is caused by the endpoint-inequality
# clause of the retreat guard in scripts/dispatch-review.sh ("Never retreat onto the endpoint
# that just failed"), not by any other guard. To reproduce red/green: copy the repo to a
# temporary tree, delete ONLY the `&& [[ -z "$_FG_ENDPOINT" || "$_FG_ENDPOINT" != "$ENDPOINT" ]]`
# clause from that line, and run this suite — the refusal assertions below must fail (the
# retreat proceeds onto qwen_local: served_by flips to the rung, one cloud-fallbacks row is
# written, and the qwen_local claude stand-in starts). With the clause restored the suite is
# green again. Recorded 2026-12-09 (Fleet-Task 01M99NQP8Z2JJ1959P3G58A98J): guard intact 115/115
# pass; clause removed 112 pass / 3 fail (115 outcomes — the same-endpoint claude check is
# counted once since the pass increment moved into its success branch) — exactly the
# assertions below. Both `timeout 600 bash hooks/tests/reviewer-cloud-fallback.test.sh`
# transcripts are attached to the fleet-task report.
bl_0592_same_endpoint_refusal() {
  CFG_SAME_EP="$TEST_TMP/reviewer-same-endpoint.md"
  write_reviewer_cfg "$CFG_SAME_EP" "- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: grok-4.7/high@codex
- reviewer_fallback_preference: glm-5.3/high@cc-shim#qwen_local"
  # The seat's own endpoint A differs from the rung endpoint X the manual call names.
  sed -i 's/^- reviewer_endpoint: qwen_local$/- reviewer_endpoint: primary_a/' "$CFG_SAME_EP"
  cat >> "$CFG_SAME_EP" <<'EOF'
- override: implementer | until 2099-01-01 | cross-family so the glm rung stays runnable
- implementer_engine: grok-4.7
- implementer_runner: grok
- implementer_effort: low
- implementer_ladder:
EOF
  assert_eq "$(resolve_rc "$CFG_SAME_EP")" "0" "same-endpoint preference rung config resolves"
  export AUTOPILOT_ENDPOINT_PRIMARY_A_URL="https://192.0.2.30/anthropic"
  export AUTOPILOT_ENDPOINT_PRIMARY_A_TOKEN="fake-primary-token-not-real"
  printf 'busy' > "$MODE_FILE"
  cc_review "$CFG_SAME_EP" "cc-same-ep" "on" "GLM-5.3"
  assert_eq "$(jget "$CC_OUT" probe.decision)" "busy" "same-endpoint 503 probe is busy"
  assert_eq "$(jget "$CC_OUT" runner)" "cc-shim" "refused retreat leaves the manual call on cc-shim"
  assert_eq "$(jget "$CC_OUT" status)" "no_verdict" "retreating onto the called endpoint refuses the dispatch"
  assert_eq "$(jget "$CC_OUT" served_by)" "qwen_local" "refused retreat keeps serving from the called endpoint"
  assert_eq "$(row_count "$TEST_TMP/cap-cc-same-ep")" "0" "refused retreat writes no cloud-fallbacks row"
  if [ ! -s "$TEST_TMP/claude-argv" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "same-endpoint retreat must not start the qwen_local claude"
  fi
}
bl_0592_same_endpoint_refusal

# BL-0591 (Fleet-Task 01MASS4CFZD3CNT6RBKD59ZJQR): the walk SKIPS a fallback rung that names
# the endpoint which just failed the probe and takes the NEXT eligible rung, instead of the
# endpoint-inequality clause refusing the whole retreat. With no other eligible rung the
# dispatch still ends no_verdict and the failed endpoint is never called again. The rungs
# below go through the custom reviewer_fallback_preference walk (the codex reviewer rung only
# satisfies the resolver and is never custom); the roster seat sits on primary_a so the config
# resolves.
#
# Negative control (BL-0591 mutation evidence): the skip is what makes case (a) pass. To
# reproduce red/green, make `family_guard_endpoint_avoided` in scripts/dispatch-review.sh always
# `return 1` (the skip removed) and run this suite — case (a) must fail (the call-site
# inequality clause then refuses the retreat outright: served_by qwen_local, no
# cloud-fallbacks row, the second endpoint never called), while case (b) and BL-0592 stay
# green. Recorded 2026-12-27 (Fleet-Task 01MASS4CFZD3CNT6RBKD59ZJQR): skip intact 124 pass /
# 8 fail (the 8 pre-existing gemini-helium-high vs gemini-4-neon-high reds); skip removed
# 120 pass / 12 fail — those 8 plus 4 case-(a) assertions.
BL0591_BIND="$TEST_TMP/bin-bl0591"
mkdir -p "$BL0591_BIND"
cat > "$BL0591_BIND/claude" <<EOF
#!/usr/bin/env bash
printf 'model=%s :: %s\n' "\$ANTHROPIC_BASE_URL" "\$*" >> "$TEST_TMP/bl0591-claude-argv"
printf 'not a review\n'
exit 0
EOF
cat > "$BL0591_BIND/agy" <<'EOF'
#!/usr/bin/env bash
printf 'agy-stub-ran\n' >&2
exit 2
EOF
cat > "$BL0591_BIND/grok" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TEST_TMP/bl0591-grok-argv"
printf 'not a review\n'
exit 0
EOF
cat > "$BL0591_BIND/bwrap" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TEST_TMP/bl0591-bwrap"
exec ${REAL_BWRAP} "\$@"
EOF
chmod +x "$BL0591_BIND/claude" "$BL0591_BIND/agy" "$BL0591_BIND/grok" "$BL0591_BIND/bwrap"
make_agy_stub_versioned "$BL0591_BIND/agy"
bl_0591_cfg() { # $1 path  $2 reviewer_fallback_preference value
  write_reviewer_cfg "$1" "- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: grok-4.7/high@codex
- reviewer_fallback_preference: $2"
  sed -i 's/^- reviewer_endpoint: qwen_local$/- reviewer_endpoint: primary_a/' "$1"
  cat >> "$1" <<'EOF'
- override: implementer | until 2099-01-01 | cross-family so the glm rungs stay runnable
- implementer_engine: grok-4.7
- implementer_runner: grok
- implementer_effort: low
- implementer_ladder:
EOF
}
bl_0591_review() { # $1 config  $2 tag  $3 model
  mkdir -p "$TEST_TMP/cap-$2"
  rm -f "$TEST_TMP/bl0591-claude-argv" "$TEST_TMP/bl0591-grok-argv" "$TEST_TMP/bl0591-bwrap"
  : > "$HITS_FILE"
  set +e
  REVIEW_LOOP_CONFIG_OVERRIDE="$1" ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-$2" \
    AUTOPILOT_ENDPOINT_PREPROBE=on PATH="$BL0591_BIND:$PATH" \
    "$REVIEW" --runner cc-shim --model "$3" --effort high \
      --endpoint qwen_local --diff-file "$DIFF" --context-window off --timeout 30s --bin "$BL0591_BIND/claude" \
      >"$TEST_TMP/out-$2" 2>"$TEST_TMP/err-$2" < /dev/null
  BL_RC=$?
  set -uo pipefail
  BL_OUT="$(json_line "$(cat "$TEST_TMP/out-$2")")"
  BL_HITS="$(cat "$HITS_FILE")"
}
export AUTOPILOT_ENDPOINT_PRIMARY_A_URL="https://192.0.2.30/anthropic"
export AUTOPILOT_ENDPOINT_PRIMARY_A_TOKEN="fake-primary-token-not-real"
# The second endpoint is the registered `glm` operator (same values the BL-0450 block re-exports
# below), so the supplier preflight accepts the dispatch; the cn gate is off for this suite.
export AUTOPILOT_ENDPOINT_GLM_URL="https://192.0.2.10/anthropic"
export AUTOPILOT_ENDPOINT_GLM_TOKEN="fake-glm-token-not-real"

# (a) first eligible rung names the failed endpoint, a second eligible rung exists.
CFG_BL0591_NEXT="$TEST_TMP/reviewer-bl0591-next.md"
bl_0591_cfg "$CFG_BL0591_NEXT" "glm-5.3/high@cc-shim#qwen_local, glm-5.3/high@cc-shim#glm"
assert_eq "$(resolve_rc "$CFG_BL0591_NEXT")" "0" "BL-0591 two-preference config resolves"
printf 'busy' > "$MODE_FILE"
bl_0591_review "$CFG_BL0591_NEXT" "bl0591-next" "GLM-5.3"
assert_eq "$(jget "$BL_OUT" probe.decision)" "busy" "BL-0591 next-eligible probe is busy"
assert_eq "$(jget "$BL_OUT" runner)" "cc-shim" "BL-0591 next-eligible retreat stays on the cc-shim runner"
assert_eq "$(jget "$BL_OUT" model)" "glm-5.3" "BL-0591 next-eligible retreat uses the second rung model"
assert_eq "$(jget "$BL_OUT" served_by)" "glm-5.3/high@cc-shim#glm" "BL-0591 skips the failed endpoint and lands on the next eligible rung"
assert_eq "$(row_count "$TEST_TMP/cap-bl0591-next")" "1" "BL-0591 next-eligible retreat writes one cloud-fallbacks row"
assert_contains "$(cat "$TEST_TMP/bl0591-claude-argv")" "192.0.2.10" "BL-0591 next-eligible retreat calls the second endpoint"
assert_not_contains "$(cat "$TEST_TMP/bl0591-claude-argv")" "$SRV_PORT" "BL-0591 next-eligible retreat never calls the endpoint that just failed"
assert_not_contains "$BL_HITS" "POST" "BL-0591 next-eligible retreat sends nothing to the failed endpoint"

# (b) every eligible rung names the failed endpoint: still no_verdict, endpoint never called.
CFG_BL0591_ONLY="$TEST_TMP/reviewer-bl0591-only.md"
bl_0591_cfg "$CFG_BL0591_ONLY" "glm-5.3/high@cc-shim#qwen_local"
assert_eq "$(resolve_rc "$CFG_BL0591_ONLY")" "0" "BL-0591 same-endpoint-only config resolves"
bl_0591_review "$CFG_BL0591_ONLY" "bl0591-only" "GLM-5.3"
assert_eq "$(jget "$BL_OUT" probe.decision)" "busy" "BL-0591 same-endpoint-only probe is busy"
assert_eq "$(jget "$BL_OUT" status)" "no_verdict" "BL-0591 same-endpoint-only fallback still ends no_verdict"
assert_eq "$(jget "$BL_OUT" runner)" "cc-shim" "BL-0591 same-endpoint-only leaves the manual call on cc-shim"
assert_eq "$(jget "$BL_OUT" served_by)" "qwen_local" "BL-0591 same-endpoint-only keeps serving from the called endpoint"
assert_eq "$(row_count "$TEST_TMP/cap-bl0591-only")" "0" "BL-0591 same-endpoint-only writes no cloud-fallbacks row"
if [ ! -s "$TEST_TMP/bl0591-claude-argv" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "BL-0591 same-endpoint-only fallback must not start the failed endpoint's claude"
fi
assert_not_contains "$BL_HITS" "POST" "BL-0591 same-endpoint-only never calls the failed endpoint again"

# BL-0450: an endpoint-backed cloud reviewer rung (GLM) is allowed when it is not the
# local endpoint that is down. The written rung carries the endpoint dispatch-review
# selects. A loopback, plaintext-private, or same-as-down endpoint is still refused.
# The implementer cloud_fallback_rung allowlist is unchanged.
export AUTOPILOT_ENDPOINT_GLM_URL="https://192.0.2.10/anthropic"
export AUTOPILOT_ENDPOINT_GLM_TOKEN="fake-glm-token-not-real"
GLM_CFG="$TEST_TMP/reviewer-glm.md"
write_reviewer_cfg "$GLM_CFG" "- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#glm"
cat >> "$GLM_CFG" <<'EOF'
- override: implementer | until 2099-01-01 | cross-family so the glm rung stays runnable
- implementer_engine: grok-4.7
- implementer_runner: grok
- implementer_effort: low
- implementer_ladder:
EOF
assert_eq "$(resolve_rc "$GLM_CFG")" "0" "public tls glm endpoint rung resolves"
GLM_RUNG="$(REVIEW_LOOP_CONFIG_OVERRIDE="$GLM_CFG" bash "$RESOLVE" --field reviewer_cloud_fallback_rung 2>/dev/null)"
assert_eq "$(jget "$GLM_RUNG" engine)" "glm-5.3" "glm rung engine"
assert_eq "$(jget "$GLM_RUNG" effort)" "high" "glm rung effort"
assert_eq "$(jget "$GLM_RUNG" runner)" "cc-shim" "glm rung runner"
assert_eq "$(jget "$GLM_RUNG" endpoint)" "glm" "glm rung carries the endpoint dispatch needs"

LOOP_CFG="$TEST_TMP/reviewer-loopback.md"
bad_cfg "$LOOP_CFG" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#loop"
export AUTOPILOT_ENDPOINT_LOOP_URL="http://127.0.0.1:${SRV_PORT}"
export AUTOPILOT_ENDPOINT_LOOP_TOKEN="fake-loop-token"
assert_eq "$(resolve_rc "$LOOP_CFG")" "3" "loopback endpoint reviewer rung exits 3"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "invalid reviewer_cloud_fallback_rung" "loopback refusal names the reviewer rung"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "loopback" "loopback refusal says loopback"

PRIV_CFG="$TEST_TMP/reviewer-private.md"
bad_cfg "$PRIV_CFG" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#lan"
_lan_ip="$(printf '%s.%s.%s.%s' 10 1 2 3)"
AUTOPILOT_ENDPOINT_LAN_URL="http://${_lan_ip}/v1" AUTOPILOT_ENDPOINT_LAN_TOKEN="fake" \
  AUTOPILOT_ENDPOINT_LAN_TRANSPORT="plaintext-private" \
  REVIEW_LOOP_CONFIG_OVERRIDE="$PRIV_CFG" bash "$RESOLVE" >/dev/null 2>"$TEST_TMP/resolve.err"
assert_eq "$?" "3" "plaintext-private endpoint reviewer rung exits 3"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "private" "private refusal says private"

# transport_security=tls does not make a non-public host acceptable.
TLS_PRIV="$TEST_TMP/reviewer-tls-private.md"
bad_cfg "$TLS_PRIV" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#tlspriv"
AUTOPILOT_ENDPOINT_TLSPRIV_URL="https://${_lan_ip}/v1" AUTOPILOT_ENDPOINT_TLSPRIV_TOKEN="fake" \
  REVIEW_LOOP_CONFIG_OVERRIDE="$TLS_PRIV" bash "$RESOLVE" >/dev/null 2>"$TEST_TMP/resolve.err"
assert_eq "$?" "3" "tls to a private host exits 3"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "private" "tls private refusal says private"

_ll_ip="$(printf '%s.%s.%s.%s' 169 254 1 1)"
TLS_LL="$TEST_TMP/reviewer-tls-linklocal.md"
bad_cfg "$TLS_LL" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#tlsll"
AUTOPILOT_ENDPOINT_TLSLL_URL="https://${_ll_ip}/v1" AUTOPILOT_ENDPOINT_TLSLL_TOKEN="fake" \
  REVIEW_LOOP_CONFIG_OVERRIDE="$TLS_LL" bash "$RESOLVE" >/dev/null 2>"$TEST_TMP/resolve.err"
assert_eq "$?" "3" "tls to a link-local host exits 3"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "link-local" "tls link-local refusal says link-local"

TLS_LOOP="$TEST_TMP/reviewer-tls-loop.md"
bad_cfg "$TLS_LOOP" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#tlsloop"
AUTOPILOT_ENDPOINT_TLSLOOP_URL="https://127.0.0.1/v1" AUTOPILOT_ENDPOINT_TLSLOOP_TOKEN="fake" \
  REVIEW_LOOP_CONFIG_OVERRIDE="$TLS_LOOP" bash "$RESOLVE" >/dev/null 2>"$TEST_TMP/resolve.err"
assert_eq "$?" "3" "tls to loopback exits 3"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "loopback" "tls loopback refusal says loopback"

NX_CFG="$TEST_TMP/reviewer-nx.md"
bad_cfg "$NX_CFG" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#nx"
AUTOPILOT_ENDPOINT_NX_URL="https://no-such-host.invalid/v1" AUTOPILOT_ENDPOINT_NX_TOKEN="fake" \
  REVIEW_LOOP_CONFIG_OVERRIDE="$NX_CFG" bash "$RESOLVE" >/dev/null 2>"$TEST_TMP/resolve.err"
assert_eq "$?" "3" "unresolvable fallback host exits 3"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "cannot be resolved" "unresolvable refusal says it cannot be resolved"

# Fleet-Task 01MB5T3JKXD0ECQ6XB0R6RP4X1: a fallback host that does not resolve drops THAT rung
# only. reviewer_cloud_fallback_rung holds one rung; the rungs after it are the
# reviewer_fallback_preference walk, so the drop hands the retreat to them. A DNS blip used to
# exit 3 here and block every review dispatch. The loopback / private / link-local refusals
# above are unchanged: those are still exit 3. With no other rung the explicit cloud-fallback
# policy still fails closed (the NX case above stays exit 3).
# Negative control: put `exit 3` back in the `unresolved)` arm of the host-class case in
# scripts/resolve-review-loop.sh (reviewer_cloud_fallback_rung) and the "resolves" and
# "rung dropped" assertions below go red; the loopback / private assertions stay green.
# The nx endpoint is scoped to these calls (the NX case above scopes it the same way).
NX_THEN_GLM_CFG="$TEST_TMP/reviewer-nx-then-glm.md"
bl_0591_cfg "$NX_THEN_GLM_CFG" "glm-5.3/high@cc-shim#glm"
sed -i 's|^- reviewer_cloud_fallback_rung: grok-4.7/high@codex$|- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#nx|' "$NX_THEN_GLM_CFG"
assert_contains "$(cat "$NX_THEN_GLM_CFG")" "reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#nx" "nx-then-glm fixture names the unresolvable rung"
nx_scoped() { # run a command with the unresolvable endpoint defined
  ( export AUTOPILOT_ENDPOINT_NX_URL="https://no-such-host.invalid/v1" AUTOPILOT_ENDPOINT_NX_TOKEN="fake"
    "$@" )
}
set +e
nx_scoped env REVIEW_LOOP_CONFIG_OVERRIDE="$NX_THEN_GLM_CFG" bash "$RESOLVE" >"$TEST_TMP/nx-then-glm.out" 2>"$TEST_TMP/nx-then-glm.err"
NX_THEN_GLM_RC=$?
set -uo pipefail
assert_eq "$NX_THEN_GLM_RC" "0" "unresolvable rung with a second rung resolves"
assert_contains "$(cat "$TEST_TMP/nx-then-glm.err")" "cannot be resolved" "the dropped rung names the host that cannot be resolved"
assert_contains "$(cat "$TEST_TMP/nx-then-glm.err")" "rung dropped" "the dropped rung says it is dropped"
assert_not_contains "$(cat "$TEST_TMP/nx-then-glm.err")" "invalid reviewer_cloud_fallback_rung" "an unresolvable host is not reported as an invalid rung"
NX_THEN_GLM_JSON="$(json_line "$(cat "$TEST_TMP/nx-then-glm.out")")"
assert_eq "$(jget "$NX_THEN_GLM_JSON" reviewer_cloud_fallback_rung)" "null" "only the unresolvable rung is dropped from the resolved rung"
assert_contains "$(jget "$NX_THEN_GLM_JSON" reviewer_fallback_preference)" "glm-5.3/high@cc-shim#glm" "the second rung is kept"
printf 'busy' > "$MODE_FILE"
nx_scoped bl_0591_review "$NX_THEN_GLM_CFG" "nx-then-glm" "GLM-5.3"
NX_OUT="$(json_line "$(cat "$TEST_TMP/out-nx-then-glm")")"
assert_eq "$(jget "$NX_OUT" probe.decision)" "busy" "nx-then-glm probe is busy"
assert_eq "$(jget "$NX_OUT" served_by)" "glm-5.3/high@cc-shim#glm" "the retreat takes the rung after the dropped one"
assert_eq "$(row_count "$TEST_TMP/cap-nx-then-glm")" "1" "nx-then-glm retreat writes one cloud-fallbacks row"
assert_contains "$(cat "$TEST_TMP/bl0591-claude-argv")" "192.0.2.10" "nx-then-glm retreat calls the second rung's endpoint"
assert_not_contains "$(cat "$TEST_TMP/bl0591-claude-argv")" "$SRV_PORT" "nx-then-glm retreat never calls the endpoint that just failed"

# Inherited policy (no explicit reviewer_on_engine_unavailable): the dropped rung leaves the
# same walk an unset rung has. The resolve must not fail.
NX_INHERIT_CFG="$TEST_TMP/reviewer-nx-inherit.md"
write_reviewer_cfg "$NX_INHERIT_CFG" "- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#nx
- on_engine_unavailable: cloud-fallback"
set +e
nx_scoped env REVIEW_LOOP_CONFIG_OVERRIDE="$NX_INHERIT_CFG" bash "$RESOLVE" >"$TEST_TMP/nx-inherit.out" 2>"$TEST_TMP/nx-inherit.err"
NX_INHERIT_RC=$?
set -uo pipefail
assert_eq "$NX_INHERIT_RC" "0" "unresolvable rung under the inherited policy resolves"
assert_contains "$(cat "$TEST_TMP/nx-inherit.err")" "rung dropped" "inherited policy: the dropped rung says it is dropped"
assert_eq "$(jget "$(json_line "$(cat "$TEST_TMP/nx-inherit.out")")" reviewer_cloud_fallback_rung)" "null" "inherited policy: only the unresolvable rung is dropped"

SAME_CFG="$TEST_TMP/reviewer-same-host.md"
bad_cfg "$SAME_CFG" "- reviewer_on_engine_unavailable: cloud-fallback" "- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#twin"
AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://192.0.2.10:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" \
  AUTOPILOT_ENDPOINT_TWIN_URL="https://192.0.2.10/v1" AUTOPILOT_ENDPOINT_TWIN_TOKEN="fake" \
  REVIEW_LOOP_CONFIG_OVERRIDE="$SAME_CFG" bash "$RESOLVE" >/dev/null 2>"$TEST_TMP/resolve.err"
assert_eq "$?" "3" "fallback host equal to the down endpoint host exits 3"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "down endpoint" "same-host refusal names the down endpoint"

IMPL_EP="$TEST_TMP/impl-endpoint.md"
{
  printf '%s\n' "- override: reviewer | until 2099-01-01 | impl rung unchanged"
  printf '%s\n' "- reviewer_engine: $MODEL_ID"
  printf '%s\n' "- reviewer_runner: anthropic-compatible"
  printf '%s\n' "- reviewer_effort: default"
  printf '%s\n' "- reviewer_endpoint: qwen_local"
  printf '%s\n' "- on_engine_unavailable: cloud-fallback"
  printf '%s\n' "- cloud_fallback_rung: glm-5.3/high@cc-shim#glm"
  printf '%s\n' "- consult_dispatch: off"
  printf '%s\n' "- discuss_dispatch: off"
} > "$IMPL_EP"
assert_eq "$(resolve_rc "$IMPL_EP")" "3" "implementer cloud_fallback_rung still refuses an endpoint runner"
assert_contains "$(cat "$TEST_TMP/resolve.err")" "invalid cloud_fallback_rung" "implementer refusal names cloud_fallback_rung"

# One retreat onto the glm endpoint. claude is invoked once; the local /messages path is not used.
GLM_BIND="$TEST_TMP/bin-glm"
mkdir -p "$GLM_BIND"
cat > "$GLM_BIND/claude" <<EOF
#!/usr/bin/env bash
printf '%s\n' "model=\$ANTHROPIC_BASE_URL :: \$*" >> "$TEST_TMP/glm-claude-argv"
printf 'not a review\n'
exit 0
EOF
cat > "$GLM_BIND/agy" <<'EOF'
#!/usr/bin/env bash
printf 'agy-stub-ran\n' >&2
exit 2
EOF
cat > "$GLM_BIND/bwrap" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TEST_TMP/glm-bwrap"
exec ${REAL_BWRAP} "\$@"
EOF
chmod +x "$GLM_BIND/claude" "$GLM_BIND/agy" "$GLM_BIND/bwrap"
make_agy_stub_versioned "$GLM_BIND/agy"
printf 'busy' > "$MODE_FILE"
rm -f "$TEST_TMP/glm-claude-argv"
: > "$HITS_FILE"
GLM_CAP="$TEST_TMP/cap-glm"
mkdir -p "$GLM_CAP"
set +e
REVIEW_LOOP_CONFIG_OVERRIDE="$GLM_CFG" ENGINE_CAPABILITY_DIR="$GLM_CAP" \
  AUTOPILOT_ENDPOINT_PREPROBE=on PATH="$GLM_BIND:$PATH" \
  "$REVIEW" --runner anthropic-compatible --model "$MODEL_ID" --effort default \
    --endpoint qwen_local --diff-file "$DIFF" --context-window off --timeout 30s \
    >"$TEST_TMP/out-glm" 2>"$TEST_TMP/err-glm" < /dev/null
GLM_RC=$?
set -uo pipefail
GLM_OUT="$(json_line "$(cat "$TEST_TMP/out-glm")")"
assert_eq "$(jget "$GLM_OUT" runner)" "cc-shim" "503 retreat dispatches the glm cc-shim rung"
assert_eq "$(jget "$GLM_OUT" model)" "glm-5.3" "503 retreat uses the glm model"
assert_eq "$(jget "$GLM_OUT" served_by)" "glm-5.3/high@cc-shim#glm" "503 served_by carries the glm endpoint"
assert_eq "$(row_count "$GLM_CAP")" "1" "glm retreat writes one cloud-fallbacks row"
[ -s "$TEST_TMP/glm-claude-argv" ] || fail "glm retreat must start claude once"
assert_eq "$(wc -l < "$TEST_TMP/glm-claude-argv" | tr -d ' ')" "1" "glm retreat is one shot, no second loop"
assert_contains "$(cat "$TEST_TMP/glm-claude-argv")" "192.0.2.10" "claude sees the glm base url"
assert_contains "$(cat "$TEST_TMP/glm-claude-argv")" "--model glm-5.3" "claude is started with the glm model"
assert_not_contains "$(cat "$HITS_FILE")" "POST" "glm retreat sends nothing to the down local endpoint"
[ ! -s "$TEST_TMP/glm-bwrap" ] || fail "glm retreat must not also launch agy"

# CN gate still bars the glm operator on this private worktree. The rung is not dispatched.
printf 'busy' > "$MODE_FILE"
rm -f "$TEST_TMP/glm-claude-argv"
set +e
env -u AUTOPILOT_TEST_CN_GATE_OFF \
  REVIEW_LOOP_CONFIG_OVERRIDE="$GLM_CFG" ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-glm-cn" \
  AUTOPILOT_ENDPOINT_PREPROBE=on PATH="$GLM_BIND:$PATH" \
  AUTOPILOT_ENDPOINT_GLM_URL="$AUTOPILOT_ENDPOINT_GLM_URL" \
  AUTOPILOT_ENDPOINT_GLM_TOKEN="$AUTOPILOT_ENDPOINT_GLM_TOKEN" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="$AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN" \
  "$REVIEW" --runner anthropic-compatible --model "$MODEL_ID" --effort default \
    --endpoint qwen_local --diff-file "$DIFF" --context-window off --timeout 30s \
    >"$TEST_TMP/out-glm-cn" 2>"$TEST_TMP/err-glm-cn" < /dev/null
set -uo pipefail
CN_OUT="$(json_line "$(cat "$TEST_TMP/out-glm-cn")")"
assert_neq "$(jget "$CN_OUT" runner)" "cc-shim" "cn gate does not dispatch the glm fallback"
assert_contains "$(cat "$TEST_TMP/err-glm-cn")" "cn_model_dispatch_barred" "cn gate refusal is unchanged"
[ ! -s "$TEST_TMP/glm-claude-argv" ] || fail "cn gate must not start the glm claude"

finalize_test
