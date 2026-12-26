# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
# Dispatch-time family guard (PM go 01M74FDC5Z).
# The same diff must not be implemented and reviewed, nor implemented and
# VA-authored, by the same model family. Fake runners only: no model call.
# (a) qwen unreachable + agy cloud rung is skipped for an agy implementer;
#     the next cross-family preference runs; with none left, family-guard refuses.
#     An agy post-failure neon retreat is skipped the same way.
# (b) dispatch-author same-family VA dies with the existing strict-roster message
#     (negative control for the two copies of that die).
# (c) resolver: an implementer_ladder rung whose family equals the VA family
#     exits 3 even with allow_same_runner_dual_seat on; a different family is rc 0.
#     reviewer_cloud_fallback_rung vs explicit ladder rung 0 exits 3 the same way.
. "$(dirname "$0")/lib.sh"
scrub_session_env
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH \
  REVIEW_LOOP_CONFIG_OVERRIDE AUTOPILOT_QUALIFICATION_OVERRIDE AUTOPILOT_AGY_REVIEW_RETREATED \
  AUTOPILOT_AGY_RETREAT_SERVED_BY AUTOPILOT_AGY_RETREAT_LOG_ROW AUTOPILOT_PACE_FILE 2>/dev/null || true
# Never read the host's live capacity pace file: a WARN_*_low there would reorder the retreat walks.
export AUTOPILOT_PACE_FILE=/nonexistent/autopilot-test-no-pace.json
export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1
export AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/no-topology.json"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake-token-not-real"
: > "$AUTOPILOT_ENDPOINTS_ENV"

REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
RESOLVE="$REPO_ROOT/scripts/resolve-review-loop.sh"
AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh"
MODEL_ID="Qwen3.8-27B-QUASAR-NVFP4"
AGY_RUNG="gemini-4-carbon-high/high@agy"
GUARD_LINE="family-guard: no cross-family reviewer for implementer family google"

DIFF="$TEST_TMP/diff.txt"
printf 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' > "$DIFF"

jget() {
  node -e 'let v=JSON.parse(process.argv[1]); for (const k of process.argv[2].split(".")) v = v == null ? v : v[k]; process.stdout.write(v === null || v === undefined ? "null" : (typeof v === "object" ? JSON.stringify(v) : String(v)));' "$1" "$2"
}
json_line() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
line_count() {
  if [ -f "$1" ]; then
    grep -c . "$1" || true
  else
    printf '0\n'
  fi
}

# --- fake qwen /models -------------------------------------------------------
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
  res.end(JSON.stringify({ object: 'list', data: [{ id: modelId }] }));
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

write_reviewer_cfg() { # $1 path, $2 extra reviewer lines
  {
    printf '%s\n' "- override: reviewer | until 2099-01-01 | family-guard dispatch fixture"
    printf '%s\n' "- reviewer_engine: $MODEL_ID"
    printf '%s\n' "- reviewer_runner: anthropic-compatible"
    printf '%s\n' "- reviewer_effort: default"
    printf '%s\n' "- reviewer_endpoint: qwen_local"
    printf '%s\n' "- reviewer_on_engine_unavailable: cloud-fallback"
    printf '%s\n' "- reviewer_cloud_fallback_rung: $AGY_RUNG"
    [ -n "${2:-}" ] && printf '%s\n' "$2"
    cat <<'PIN'
- consult_dispatch: off
- discuss_dispatch: off
PIN
  } > "$1"
}

# $1 config  $2 tag  $3 extra env assignments (may be empty)  $4 extra review args
review_run() {
  local cfg="$1" tag="$2" extra_env="${3:-}" extra_args="${4:-}"
  RUN_CAP="$TEST_TMP/cap-$tag"
  mkdir -p "$RUN_CAP"
  local bindir="$TEST_TMP/bin-$tag"
  mkdir -p "$bindir"
  RUN_GROK="$TEST_TMP/grok-argv-$tag"
  RUN_AGY="$TEST_TMP/agy-argv-$tag"
  rm -f "$RUN_GROK" "$RUN_AGY"
  cat > "$bindir/grok" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$*" >> "$RUN_GROK"
printf 'not a review\\n'
exit 0
EOF
  cat > "$bindir/agy" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$*" >> "$RUN_AGY"
printf 'agy-should-not-run\\n' >&2
exit 1
EOF
  chmod +x "$bindir/grok" "$bindir/agy"
  : > "$HITS_FILE"
  local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag"
  set +e
  # shellcheck disable=SC2086
  env $extra_env REVIEW_LOOP_CONFIG_OVERRIDE="$cfg" ENGINE_CAPABILITY_DIR="$RUN_CAP" \
    AUTOPILOT_ENDPOINT_PREPROBE=on PATH="$bindir:$PATH" \
    "$REVIEW" --runner anthropic-compatible --model "$MODEL_ID" --effort default \
      --endpoint qwen_local --diff-file "$DIFF" --context-window off --timeout 30s \
      $extra_args \
      >"$out" 2>"$err" < /dev/null
  RUN_RC=$?
  set -uo pipefail
  RUN_OUT="$(json_line "$(cat "$out")")"
  RUN_ERR="$(cat "$err")"
}

# (a1) flag says google: skip the agy rung, run grok-4.7@grok.
CFG_PREF="$TEST_TMP/pref-grok.md"
write_reviewer_cfg "$CFG_PREF" "- reviewer_fallback_preference: grok-4.7@grok"
review_run "$CFG_PREF" "pref" "" "--implementer-family google"
assert_eq "$(jget "$RUN_OUT" runner)" "grok" "a1: cross-family preference runs on grok"
assert_eq "$(jget "$RUN_OUT" model)" "grok-4.7" "a1: preference model is grok-4.7"
assert_contains "$(jget "$RUN_OUT" served_by)" "grok-4.7" "a1: served_by names grok-4.7"
assert_contains "$(jget "$RUN_OUT" served_by)" "@grok" "a1: served_by runner is grok"
assert_contains "$RUN_ERR" "family-guard: skipping rung $AGY_RUNG" "a1: stderr names the skipped agy rung"
assert_not_contains "$RUN_ERR" "$GUARD_LINE" "a1: a runnable preference is not a refusal"
assert_eq "$(line_count "$RUN_AGY")" "0" "a1: agy is not spawned"
assert_contains "$(cat "$RUN_GROK")" "--model grok-4.7" "a1: grok stub saw grok-4.7"
assert_not_contains "$(cat "$RUN_GROK")" "__autopilot_probe__" "a1: grok effort probe did not run"

# (a2) flag absent: recorded dispatch implementer (google) is inferred and skips the same way.
CFG_IMPL="$TEST_TMP/impl-google.md"
write_reviewer_cfg "$CFG_IMPL" "- reviewer_fallback_preference: grok-4.7@grok"
A2_CHAIN="$TEST_TMP/a2-chain.json"
printf '{"implementer_engine":"gemini-4-neon-high"}\n' > "$A2_CHAIN"
review_run "$CFG_IMPL" "implfb" "AUTOPILOT_CHAIN_FILE=$A2_CHAIN" ""
assert_eq "$(jget "$RUN_OUT" runner)" "grok" "a2: absent flag infers recorded implementer_family"
assert_eq "$(jget "$RUN_OUT" model)" "grok-4.7" "a2: preference model is grok-4.7"
assert_eq "$(jget "$RUN_OUT" implementer_family)" "google" "a2: receipt records inferred implementer_family"
assert_contains "$RUN_ERR" "family-guard: skipping rung $AGY_RUNG" "a2: stderr names the skipped agy rung"
assert_eq "$(line_count "$RUN_AGY")" "0" "a2: agy is not spawned"

# (a3) no cross-family preference left: refuse, no agy spawn.
CFG_NONE="$TEST_TMP/pref-none.md"
write_reviewer_cfg "$CFG_NONE" "- reviewer_fallback_preference: gemini-4-carbon-high@agy, gemini-4-neon-high/high@agy"
review_run "$CFG_NONE" "none" "" "--implementer-family google"
assert_eq "$RUN_RC" "1" "a3: no cross-family reviewer exits 1"
assert_eq "$(jget "$RUN_OUT" status)" "no_verdict" "a3: status is no_verdict"
assert_contains "$RUN_ERR" "$GUARD_LINE" "a3: stderr is the family-guard refusal"
assert_contains "$RUN_ERR" "family-guard: skipping rung $AGY_RUNG" "a3: the configured rung is skipped first"
assert_eq "$(line_count "$RUN_AGY")" "0" "a3: agy is not spawned"
assert_eq "$(line_count "$RUN_GROK")" "0" "a3: grok is not spawned"
assert_not_contains "$(cat "$HITS_FILE")" "POST /v1/messages" "a3: nothing is sent to the local endpoint"

# (a4) agy reviewer rate-limit: neon retreat skipped for an agy implementer.
command -v bwrap >/dev/null 2>&1 || fail "bwrap is required"
REAL_BWRAP="$(command -v bwrap)"
CARBON="gemini-4-carbon-high"
NEON="gemini-4-neon-high"
STUB="$TEST_TMP/agy-retreat-stub"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
model=""
prev=""
for a in "$@"; do
  [ "$prev" = --model ] && model="$a"
  prev="$a"
done
if [ -n "${AGY_MODELS:-}" ]; then
  printf '%s\n' "$model" >> "$AGY_MODELS"
fi
echo "rate limit: reviewer unavailable for this attempt" >&2
exit 1
EOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
WRAP="$TEST_TMP/bwrap-wrap"
mkdir -p "$WRAP"
cat > "$WRAP/bwrap" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$*" >> "\${BWRAP_LOG:?}"
exec ${REAL_BWRAP} "\$@"
EOF
chmod +x "$WRAP/bwrap"

write_agy_cfg() { # $1 path, $2 extra reviewer lines
  {
    printf '%s\n' "- on_engine_unavailable: ask"
    printf '%s\n' "- override: reviewer | until 2099-01-01 | agy family-guard fixture"
    cat <<'PIN'
- consult_dispatch: off
- discuss_dispatch: off
PIN
    printf '%s\n' "- reviewer_engine: $CARBON"
    printf '%s\n' "- reviewer_runner: agy"
    printf '%s\n' "- reviewer_effort: high"
    printf '%s\n' "- reviewer_on_engine_unavailable: cloud-fallback"
    printf '%s\n' "- reviewer_cloud_fallback_rung: gemini-4-neon-high/high@agy"
    [ -n "${2:-}" ] && printf '%s\n' "$2"
  } > "$1"
}

agy_review_run() { # $1 config  $2 tag
  local cfg="$1" tag="$2"
  RUN_CAP="$TEST_TMP/cap-$tag"
  mkdir -p "$RUN_CAP"
  local bindir="$TEST_TMP/bin-$tag"
  mkdir -p "$bindir"
  RUN_GROK="$TEST_TMP/grok-argv-$tag"
  RUN_AGY="$TEST_TMP/agy-models-$tag"
  RUN_LOG="$TEST_TMP/bwrap-$tag.log"
  rm -f "$RUN_GROK" "$RUN_AGY"
  : > "$RUN_LOG"
  cat > "$bindir/grok" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$*" >> "$RUN_GROK"
printf 'not a review\\n'
exit 0
EOF
  chmod +x "$bindir/grok"
  local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag"
  set +e
  REVIEW_LOOP_CONFIG_OVERRIDE="$cfg" ENGINE_CAPABILITY_DIR="$RUN_CAP" \
    AGY_MODELS="$RUN_AGY" BWRAP_LOG="$RUN_LOG" PATH="$WRAP:$bindir:$PATH" \
    "$REVIEW" --runner agy --model "$CARBON" --effort high \
      --implementer-family google \
      --diff-file "$DIFF" --context-window off --timeout 30s --bin "$STUB" \
      >"$out" 2>"$err" < /dev/null
  RUN_RC=$?
  set -uo pipefail
  RUN_OUT="$(json_line "$(cat "$out")")"
  RUN_ERR="$(cat "$err")"
}

CFG_AGY_PREF="$TEST_TMP/agy-pref.md"
write_agy_cfg "$CFG_AGY_PREF" "- reviewer_fallback_preference: grok-4.7@grok"
agy_review_run "$CFG_AGY_PREF" "agy-pref"
assert_eq "$(jget "$RUN_OUT" runner)" "grok" "a4: neon skipped, grok preference runs"
assert_eq "$(jget "$RUN_OUT" model)" "grok-4.7" "a4: model is grok-4.7"
assert_contains "$RUN_ERR" "family-guard: skipping rung gemini-4-neon-high/high@agy" "a4: stderr names the skipped neon rung"
assert_not_contains "$RUN_ERR" "$GUARD_LINE" "a4: a grok preference is not a refusal"
assert_eq "$(grep -c -- "--model $NEON" "$RUN_LOG" || true)" "1" "a4: neon runs exactly once (the carbon attempt is renamed to neon)"
assert_eq "$(grep -c -- "--model $CARBON" "$RUN_LOG" || true)" "0" "a4: carbon never reaches argv (renamed to neon)"
assert_contains "$(cat "$RUN_GROK")" "--model grok-4.7" "a4: grok stub saw grok-4.7"
assert_not_contains "$(cat "$RUN_LOG")" "--bin " "a4: bwrap log is the agy attempt only"

CFG_AGY_NONE="$TEST_TMP/agy-none.md"
write_agy_cfg "$CFG_AGY_NONE" "- reviewer_fallback_preference: gemini-4-neon-high/high@agy"
agy_review_run "$CFG_AGY_NONE" "agy-none"
assert_eq "$RUN_RC" "1" "a5: no cross-family retreat exits 1"
assert_eq "$(jget "$RUN_OUT" status)" "no_verdict" "a5: status is no_verdict"
assert_contains "$RUN_ERR" "$GUARD_LINE" "a5: stderr is the family-guard refusal"
assert_contains "$RUN_ERR" "family-guard: skipping rung gemini-4-neon-high/high@agy" "a5: neon rung is skipped"
assert_eq "$(grep -c -- "--model $NEON" "$RUN_LOG" || true)" "1" "a5: neon runs exactly once (the carbon attempt is renamed to neon)"
assert_eq "$(grep -c -- "--model $CARBON" "$RUN_LOG" || true)" "0" "a5: carbon never reaches argv (renamed to neon)"
assert_eq "$(line_count "$RUN_GROK")" "0" "a5: grok is not spawned"

# (b) negative control: same-family VA dies with the existing message.
DIE_MSG="strict roster requires distinct verification_author_family and implementer_family"
assert_eq "2" "$(grep -cF "die_precondition \"$DIE_MSG\"" "$AUTHOR")" "b: both strict-roster sites keep the existing die"
AUTH_REPO="$TEST_TMP/author-same"
mkdir -p "$AUTH_REPO/.claude"
cat > "$AUTH_REPO/.claude/review-loop-config.md" <<'EOF'
- override: verification_author | until 2099-01-01 | same family as the implementer
- verification_author_present: true
- verification_author_engine: gpt-5.5
- verification_author_runner: cc-shim
- verification_author_effort: high
- verification_author_endpoint:
- override: implementer | until 2099-01-01 | openai implementer
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
- consult_dispatch: off
- discuss_dispatch: off
EOF
AUTH_PROMPT="$TEST_TMP/author-prompt.txt"
printf '%s\n' "Write a verification plan." > "$AUTH_PROMPT"
AUTH_SENTINEL="$TEST_TMP/author-sentinel"
rm -f "$AUTH_SENTINEL"
AUTH_BIN="$TEST_TMP/author-bin"
cat > "$AUTH_BIN" <<EOF
#!/usr/bin/env bash
touch "$AUTH_SENTINEL"
exit 0
EOF
chmod +x "$AUTH_BIN"
set +e
AUTH_OUT="$(DISPATCH_QUIET=1 "$AUTHOR" --strict-roster --repo-root "$AUTH_REPO" --prompt-file "$AUTH_PROMPT" --bin "$AUTH_BIN" 2>"$TEST_TMP/author.err")"
AUTH_RC=$?
set -uo pipefail
assert_eq "$AUTH_RC" "2" "b: same-family VA exits 2"
assert_contains "$AUTH_OUT" "$DIE_MSG" "b: stdout carries the existing die"
assert_contains "$AUTH_OUT" '"status": "precondition_failed"' "b: status is precondition_failed"
assert_file_absent "$AUTH_SENTINEL" "b: the author runner was not spawned"

# (c) resolver ladder rung vs VA, and reviewer fallback vs explicit rung 0.
resolve_of() {
  RESOLVE_ERR="$TEST_TMP/resolve-$1.err"
  set +e
  REVIEW_LOOP_CONFIG_OVERRIDE="$2" bash "$RESOLVE" >"$TEST_TMP/resolve-$1.out" 2>"$RESOLVE_ERR"
  RESOLVE_RC=$?
  set -uo pipefail
}

CFG_VA_HIT="$TEST_TMP/va-hit.md"
cat > "$CFG_VA_HIT" <<'EOF'
- allow_same_runner_dual_seat: on
- consult_dispatch: off
- discuss_dispatch: off
- override: implementer | until 2099-01-01 | ladder rung 2 is grok
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
- implementer_ladder: GLM-5.3/high@codex, claude-sonnet-5/high@claude-native, grok-4.7/low@grok
- override: verification_author | until 2099-01-01 | same family as rung 2
- verification_author_present: true
- verification_author_engine: grok-4.7
- verification_author_runner: grok
- verification_author_effort: low
- verification_author_endpoint:
EOF
resolve_of va-hit "$CFG_VA_HIT"
assert_eq "$RESOLVE_RC" "3" "c1: ladder rung sharing the VA family exits 3"
assert_contains "$(cat "$RESOLVE_ERR")" "implementer_ladder rung 2 grok-4.7/low@grok shares verification_author_family (xai)" "c1: the message names rung 2"

CFG_VA_OK="$TEST_TMP/va-ok.md"
cat > "$CFG_VA_OK" <<'EOF'
- allow_same_runner_dual_seat: on
- consult_dispatch: off
- discuss_dispatch: off
- override: implementer | until 2099-01-01 | ladder families differ from the VA
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
- implementer_ladder: gpt-5.6-sol/high@codex, claude-sonnet-5/high@claude-native, grok-4.7/low@grok
EOF
resolve_of va-ok "$CFG_VA_OK"
assert_eq "$RESOLVE_RC" "0" "c2: ladder families that differ from the VA resolve"
assert_not_contains "$(cat "$RESOLVE_ERR")" "shares verification_author_family" "c2: no VA family refusal"

CFG_CF_VA="$TEST_TMP/cf-va.md"
cat > "$CFG_CF_VA" <<'EOF'
- allow_same_runner_dual_seat: on
- on_engine_unavailable: cloud-fallback
- cloud_fallback_rung: grok-4.7/low@grok
- consult_dispatch: off
- discuss_dispatch: off
- override: implementer | until 2099-01-01 | empty ladder, cloud rung matches the VA
- implementer_engine: gpt-5.3-codex-spark
- implementer_runner: codex
- implementer_effort: high
- implementer_ladder:
- override: verification_author | until 2099-01-01 | same family as the cloud rung
- verification_author_present: true
- verification_author_engine: grok-4.7
- verification_author_runner: grok
- verification_author_effort: low
- verification_author_endpoint:
EOF
resolve_of cf-va "$CFG_CF_VA"
assert_eq "$RESOLVE_RC" "3" "c3: implementer cloud_fallback_rung sharing the VA family exits 3"
assert_contains "$(cat "$RESOLVE_ERR")" "cloud_fallback_rung grok-4.7/low@grok shares verification_author_family (xai)" "c3: the message names the cloud rung"

CFG_R0="$TEST_TMP/r0-hit.md"
cat > "$CFG_R0" <<'EOF'
- allow_same_runner_dual_seat: on
- consult_dispatch: off
- discuss_dispatch: off
- override: implementer | until 2099-01-01 | rung 0 matches the reviewer cloud rung
- implementer_engine: gemini-4-hydrogen-high
- implementer_runner: agy
- implementer_effort: high
- implementer_ladder: gemini-4-hydrogen-high/high@agy, grok-4.7/low@grok
- override: reviewer | until 2099-01-01 | explicit reviewer cloud rung off the picker list
- reviewer_engine: grok-4.7
- reviewer_runner: grok
- reviewer_effort: low
- reviewer_cloud_fallback_rung: gemini-4-neon-high/high@agy
EOF
resolve_of r0 "$CFG_R0"
assert_eq "$RESOLVE_RC" "3" "c4: an explicit reviewer cloud rung off the picker list sharing implementer rung 0 exits 3"
assert_contains "$(cat "$RESOLVE_ERR")" "reviewer_cloud_fallback_rung gemini-4-neon-high/high@agy shares implementer rung 0 family (google)" "c4: the message names rung 0"

# c4b: the shipped picker-head rung (hydrogen) with a google rung 0 is not a dead config; the
# picker walk skips the implementer family at dispatch time (red before: exit 3).
CFG_R0_PICK="$TEST_TMP/r0-pick.md"
cat > "$CFG_R0_PICK" <<'EOF'
- allow_same_runner_dual_seat: on
- consult_dispatch: off
- discuss_dispatch: off
- override: implementer | until 2099-01-01 | rung 0 shares the shipped picker-head reviewer rung
- implementer_engine: gemini-4-hydrogen-high
- implementer_runner: agy
- implementer_effort: high
- implementer_ladder: gemini-4-hydrogen-high/high@agy, grok-4.7/low@grok
EOF
resolve_of r0pick "$CFG_R0_PICK"
assert_eq "$RESOLVE_RC" "0" "c4b: shipped picker-head reviewer rung with a google rung 0 resolves"

CFG_R0_OK="$TEST_TMP/r0-ok.md"
cat > "$CFG_R0_OK" <<'EOF'
- allow_same_runner_dual_seat: on
- consult_dispatch: off
- discuss_dispatch: off
- override: implementer | until 2099-01-01 | rung 0 family differs from the reviewer cloud rung
- implementer_engine: grok-4.7
- implementer_runner: grok
- implementer_effort: low
- implementer_ladder: grok-4.7/low@grok, claude-sonnet-5/high@claude-native
EOF
resolve_of r0ok "$CFG_R0_OK"
assert_eq "$RESOLVE_RC" "0" "c5: reviewer cloud rung of another family resolves"

# (c6) implementer_ladder: auto synthesized from a topology that advertises the VA family and
# the reviewer cloud rung family: the ladder is shaped, never exit 3. Explicit ladders keep c1/c4.
TOPO_AUTO="$TEST_TMP/topo-auto.json"
cat > "$TOPO_AUTO" <<'EOF2'
{"implementer_ladder":[{"engine":"gpt-6.1-sol","effort":"high","runner":"codex"},{"engine":"Qwen3.8-Max","effort":"high","runner":"cc-shim"},{"engine":"grok-4.7","effort":"low","runner":"grok"}]}
EOF2
CFG_AUTO="$TEST_TMP/auto-ladder.md"
cat > "$CFG_AUTO" <<'EOF2'
- consult_dispatch: off
- discuss_dispatch: off
- override: implementer | until 2099-01-01 | auto ladder
- implementer_engine: gpt-6.1-sol
- implementer_runner: auto
- implementer_effort: high
- implementer_ladder: auto
- override: reviewer | until 2099-01-01 | reviewer cloud rung is the implementer's family
- reviewer_engine: Qwen3.8-27B-QUASAR-NVFP4
- reviewer_runner: anthropic-compatible
- reviewer_effort: default
- reviewer_endpoint: qwen_local
- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: gpt-6.1-sol/high@codex
- override: verification_author | until 2099-01-01 | alibaba VA advertised in the topology
- verification_author_present: true
- verification_author_engine: Qwen3.8-Max
- verification_author_runner: cc-shim
- verification_author_effort: high
- verification_author_endpoint:
EOF2
AUTOPILOT_TOPOLOGY_FILE="$TOPO_AUTO" resolve_of auto "$CFG_AUTO"
assert_eq "$RESOLVE_RC" "0" "c6: auto ladder with VA-family and reviewer-cloud-family rungs resolves"
AUTO_LADDER="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").split("\n")[0]); process.stdout.write(j.implementer_ladder.map((r)=>r.engine).join(","));' "$TEST_TMP/resolve-auto.out")"
assert_eq "$AUTO_LADDER" "grok-4.7,gpt-6.1-sol" "c6: VA family dropped, reviewer cloud family moved off rung 0"

# --- (fb-a/b/c/e) default reviewer retreat follows picker order hydrogen -> grok -> glm -> agyclaude, never codex ---
FB_CLEAN_REPO="$TEST_TMP/fb-clean-repo"
mkdir -p "$FB_CLEAN_REPO"
git -C "$FB_CLEAN_REPO" init -q -b feat/fb-clean
git -C "$FB_CLEAN_REPO" config user.email "t@t"
git -C "$FB_CLEAN_REPO" config user.name "t"
git -C "$FB_CLEAN_REPO" commit -q --allow-empty -m init

CFG_FB_DFLT="$TEST_TMP/fb-default.md"
cat > "$CFG_FB_DFLT" <<'EOF'
# Default template reviewer retreat (no reviewer override)
- consult_dispatch: off
- discuss_dispatch: off
EOF

fb_review_run() { # $1 tag  $2 config  $3 extra args
  local tag="$1" cfg="$2" extra_args="${3:-}"
  RUN_CAP="$TEST_TMP/cap-fb-$tag"
  local empty_runs="$TEST_TMP/runs-fb-$tag"
  mkdir -p "$RUN_CAP" "$empty_runs"
  local bindir="$TEST_TMP/bin-fb-$tag"
  mkdir -p "$bindir"
  FB_CLAUDE="$TEST_TMP/fb-claude-$tag.log"
  FB_CODEX="$TEST_TMP/fb-codex-$tag.log"
  FB_AGY="$TEST_TMP/fb-agy-$tag.log"
  FB_GROK="$TEST_TMP/fb-grok-$tag.log"
  FB_BWRAP="$TEST_TMP/fb-bwrap-$tag.log"
  rm -f "$FB_CLAUDE" "$FB_CODEX" "$FB_AGY" "$FB_GROK" "$FB_BWRAP"
  : > "$FB_BWRAP"

  cat > "$bindir/claude" <<EOF
#!/usr/bin/env bash
printf '%s|%s\n' "\$*" "\${ANTHROPIC_BASE_URL:-}" >> "$FB_CLAUDE"
printf 'not a review\n'
exit 0
EOF
  cat > "$bindir/codex" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FB_CODEX"
printf 'codex-must-not-run\n' >&2
exit 1
EOF
  cat > "$bindir/bwrap" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FB_BWRAP"
exec ${REAL_BWRAP} "\$@"
EOF
  cat > "$bindir/agy" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FB_AGY"
printf 'agy-stub-ran\n' >&2
exit 2
EOF
  cat > "$bindir/grok" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FB_GROK"
printf 'not a review\n'
exit 0
EOF
  chmod +x "$bindir/claude" "$bindir/codex" "$bindir/bwrap" "$bindir/agy" "$bindir/grok"
  make_agy_stub_versioned "$bindir/agy"

  printf 'busy' > "$MODE_FILE"
  local out="$TEST_TMP/out-fb-$tag" err="$TEST_TMP/err-fb-$tag"
  set +e
  # shellcheck disable=SC2086
  (cd "$FB_CLEAN_REPO" && env -u AUTOPILOT_CHAIN_FILE \
    REVIEW_LOOP_CONFIG_OVERRIDE="$cfg" \
    ENGINE_CAPABILITY_DIR="$RUN_CAP" \
    AUTOPILOT_DISPATCH_RUNS_DIR="$empty_runs" \
    AUTOPILOT_ENDPOINT_PREPROBE=on \
    AUTOPILOT_ENDPOINT_GLM_URL="https://127.0.0.1:1/glm-stub" \
    AUTOPILOT_ENDPOINT_GLM_TOKEN="fake-glm-token" \
    PATH="$bindir:$PATH" \
    "$REVIEW" --runner anthropic-compatible --model "$MODEL_ID" --effort default \
      --endpoint qwen_local --diff-file "$DIFF" --context-window off --timeout 30s \
      $extra_args \
      >"$out" 2>"$err" < /dev/null)
  RUN_RC=$?
  set -uo pipefail
  RUN_OUT="$(json_line "$(cat "$out")")"
  RUN_ERR="$(cat "$err")"
}

# (fb-a) qwen busy/unreachable + implementer family google -> skips hydrogen, picks grok, never codex.
fb_review_run "fba" "$CFG_FB_DFLT" "--implementer-family google"
assert_eq "$(jget "$RUN_OUT" runner)" "grok" "fb-a: google implementer skips hydrogen and retreats to grok"
assert_eq "$(jget "$RUN_OUT" model)" "grok-4.7" "fb-a: grok model is grok-4.7"
assert_eq "$(jget "$RUN_OUT" served_by)" "grok-4.7/high@grok" "fb-a: served_by names grok rung"
assert_eq "$(jget "$RUN_OUT" fallback.to)" "grok-4.7/high@grok" "fb-a: fallback.to records grok rung"
assert_eq "$(jget "$RUN_OUT" fallback.demoted)" "null" "fb-a: no demoted field when order unchanged"
assert_eq "$(jget "$RUN_OUT" implementer_family)" "google" "fb-a: receipt keeps implementer_family google"
assert_contains "$(cat "$FB_GROK")" "--model grok-4.7" "fb-a: grok stub invoked with grok-4.7"
assert_eq "$(line_count "$FB_CLAUDE")" "0" "fb-a: glm/cc-shim is not the first retreat"
assert_eq "$(line_count "$FB_AGY")" "0" "fb-a: hydrogen/agy is skipped for google implementer"
assert_not_contains "$(cat "$FB_BWRAP")" "--model gemini-helium-high" "fb-a: helium/agy is not wrapped by bwrap for google implementer"
assert_eq "$(line_count "$FB_CODEX")" "0" "fb-a: codex is never spawned"

# (fb-b) qwen busy/unreachable + implementer family anthropic (agyclaude) -> picks helium first, never codex.
fb_review_run "fbb" "$CFG_FB_DFLT" "--implementer-family anthropic"
assert_eq "$(jget "$RUN_OUT" runner)" "agy" "fb-b: anthropic implementer retreats to helium/agy"
assert_eq "$(jget "$RUN_OUT" model)" "gemini-helium-high" "fb-b: helium model is gemini-helium-high"
assert_eq "$(jget "$RUN_OUT" served_by)" "gemini-helium-high/high@agy" "fb-b: served_by names helium"
assert_eq "$(jget "$RUN_OUT" fallback.to)" "gemini-helium-high/high@agy" "fb-b: fallback.to records helium"
assert_contains "$(cat "$FB_BWRAP")" "--model gemini-helium-high" "fb-b: agy invoked with gemini-helium-high"
assert_eq "$(line_count "$FB_CODEX")" "0" "fb-b: codex is never spawned"

# (fb-c) no --implementer-family and nothing to infer -> family unknown, picks helium first, no openai assumption.
fb_review_run "fbc" "$CFG_FB_DFLT" ""
assert_eq "$(jget "$RUN_OUT" implementer_family)" "unknown" "fb-c: unrecorded implementer defaults to unknown, not openai"
assert_eq "$(jget "$RUN_OUT" runner)" "agy" "fb-c: unknown implementer picks helium first (agy)"
assert_eq "$(jget "$RUN_OUT" model)" "gemini-helium-high" "fb-c: helium model chosen first"
assert_not_contains "$RUN_ERR" "family openai" "fb-c: no openai assumption in logs"
assert_eq "$(line_count "$FB_CODEX")" "0" "fb-c: codex is never spawned"

# (fb-e) even an override specifying reviewer_cloud_fallback_rung on codex never retreats to codex.
CFG_FB_CODEX_OV="$TEST_TMP/fb-codex-ov.md"
cat > "$CFG_FB_CODEX_OV" <<'EOF'
- consult_dispatch: off
- discuss_dispatch: off
- override: reviewer | until 2099-01-01 | verify codex rung is never chosen on retreat
- reviewer_engine: Qwen3.8-27B-QUASAR-NVFP4
- reviewer_runner: anthropic-compatible
- reviewer_effort: default
- reviewer_endpoint: qwen_local
- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: gpt-6.1-sol/high@codex
EOF
fb_review_run "fbe" "$CFG_FB_CODEX_OV" "--implementer-family google"
assert_neq "$(jget "$RUN_OUT" runner)" "codex" "fb-e: codex reviewer_cloud_fallback_rung never spawns codex"
assert_eq "$(jget "$RUN_OUT" runner)" "grok" "fb-e: falls back to next eligible picker rung (grok)"
assert_eq "$(jget "$RUN_OUT" model)" "grok-4.7" "fb-e: grok model is grok-4.7"
assert_eq "$(line_count "$FB_CODEX")" "0" "fb-e: codex stub never called"

# (fb-low) pace file marking hydrogen low demotes hydrogen behind grok and agyclaude for zhipu implementer,
# keeping fallback.reason as endpoint_busy and recording fallback.demoted: ["hydrogen"].
PACE_HYD_LOW="$TEST_TMP/pace-hydrogen-low.json"
cat > "$PACE_HYD_LOW" <<'EOF'
{"schema":"capacity.pace/1","generated_at":"2026-11-13T04:00:00Z","rows":[{"pool":"hydrogen","class":"other","status":"WARN_hydrogen_low","stale":false,"used_pct":92,"expected_pct":40,"left_pts":2},{"pool":"agyclaude","class":"other","status":"ok","stale":false,"used_pct":20,"expected_pct":40}]}
EOF
AUTOPILOT_PACE_FILE="$PACE_HYD_LOW" fb_review_run "fblow" "$CFG_FB_DFLT" "--implementer-family zhipu"
assert_eq "$(jget "$RUN_OUT" runner)" "grok" "fb-low: zhipu implementer with hydrogen low retreats to grok (not low)"
assert_eq "$(jget "$RUN_OUT" model)" "grok-4.7" "fb-low: model is grok-4.7"
assert_eq "$(jget "$RUN_OUT" fallback.reason)" "endpoint_busy" "fb-low: fallback.reason stays endpoint_busy"
assert_eq "$(jget "$RUN_OUT" fallback.demoted)" '["hydrogen"]' "fb-low: fallback.demoted records [\"hydrogen\"]"
assert_eq "$(line_count "$FB_CODEX")" "0" "fb-low: codex is never spawned"

finalize_test
