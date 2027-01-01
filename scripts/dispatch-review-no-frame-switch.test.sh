#!/usr/bin/env bash
# dispatch-review.sh — no-verdict-frame engine switch (Fleet-Task 01MAHKD57QE2GQD5DT809D976X).
#
# When a review engine EXITS NORMALLY (rc=0) but its output carries no derived verdict
# frame, dispatch-review switches engines ONCE to a cross-family seat (local review seat
# from resolve-review-loop.sh first, then the family_guard_select walk) and the result
# JSON carries switched_from / switch_reason / first_raw_log. Fake-runner stubs only —
# no real engine is ever spawned (AUTOPILOT_RUNNER_HOME_FALLBACK=off keeps the PATH miss
# from resolving to a real ~/.grok/bin/grok).
#
# Run: bash scripts/dispatch-review-no-frame-switch.test.sh
#   (set TMPDIR to a writable directory when /tmp is not writable)
#
# RED CONTROL (negative control, shown red before green): point the test at an unmodified
# copy of dispatch-review.sh — cases (a) and (b) must be red (no switch happens):
#   git show HEAD:scripts/dispatch-review.sh > /tmp/base.sh && chmod +x /tmp/base.sh
#   AUTOPILOT_REVIEW_UNDER_TEST=/tmp/base.sh bash scripts/dispatch-review-no-frame-switch.test.sh
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="${AUTOPILOT_REVIEW_UNDER_TEST:-$ROOT/scripts/dispatch-review.sh}"

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
# Runs BEFORE the trust check below so an untrusted TMPDIR found there is the relocated one.
[ -r "$ROOT/scripts/lib/fast-tmp.sh" ] && . "$ROOT/scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

# A TMPDIR whose parent is owned by neither the current user nor root is not a
# trustworthy scratch base for this test (mktemp under it can pick up another
# user's stale files); fall back to /tmp for this test file only.
if [ -n "${TMPDIR:-}" ]; then
  _tmp_parent="${TMPDIR%/}"; _tmp_parent="${_tmp_parent%/*}"; [ -n "$_tmp_parent" ] || _tmp_parent="/"
  _tmp_owner="$(stat -c %u -- "$_tmp_parent" 2>/dev/null || echo '?')"
  if [ "$_tmp_owner" != "$(id -u)" ] && [ "$_tmp_owner" != "0" ]; then TMPDIR="/tmp"; fi
  unset _tmp_parent _tmp_owner
fi

TEST_TMP="$(mktemp -d "${TMPDIR:-/tmp}/dr-noframe-XXXXXX")" || {
  echo "no writable TMPDIR (${TMPDIR:-/tmp}) — set TMPDIR to a writable directory" >&2
  exit 2
}
trap 'rm -rf "$TEST_TMP"' EXIT

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf 'ok %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'not ok %s\n' "$1"; }
assert_eq() { if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (expected [$1] got [$2])"; fi; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3 (missing [$2] in: $(printf '%s' "$1" | head -c 300))" ;; esac; }
assert_not_contains() { case "$1" in *"$2"*) fail "$3 (unexpected [$2])" ;; *) pass "$3" ;; esac; }
assert_file() { [ -f "$1" ] && pass "$2" || fail "$2 (missing file: $1)"; }

# Stub-only hygiene: never touch a real engine, real live dir, real runs dir or real home.
export DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_RUNNER_HOME_FALLBACK=off

# --- fixtures ---------------------------------------------------------------
DIFF="$TEST_TMP/diff.patch"
cat > "$DIFF" <<'EOF'
diff --git a/foo.sh b/foo.sh
index 1111111..2222222 100644
--- a/foo.sh
+++ b/foo.sh
@@ -1 +1,2 @@
 old line
+new line
EOF

CFG="$TEST_TMP/review-loop-config.md"
{
  printf '%s\n' "- on_engine_unavailable: ask"
  printf '%s\n' "- override: reviewer | until 2099-01-01 | no-frame switch test"
  printf '%s\n' "- consult_dispatch: off"
  printf '%s\n' "- discuss_dispatch: off"
  printf '%s\n' "- reviewer_engine: grok-4.7"
  printf '%s\n' "- reviewer_runner: grok"
  printf '%s\n' "- reviewer_effort: high"
} > "$CFG"

FAKE_BIN="$TEST_TMP/bin"; mkdir -p "$FAKE_BIN"
OC_LOG="$TEST_TMP/oc-spawns.log"
GROK_LOG="$TEST_TMP/grok-spawns.log"

# Fake opencode: `--version` / `auth` for the containment plan; on `run` it reads the
# prompt from STDIN and emits NDJSON text events. FAKE_OC_MODE:
#   say     (default) one-line acknowledgement, no frame, exit 0  (the incident shape)
#   verdict framed SHIP-AS-IS verdict, exit 0
#   hang    silence until the wall timeout kills it (rc=124)
cat > "$FAKE_BIN/opencode" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  --version) echo 1.19.2; exit 0 ;;
  auth) [ "${2:-}" = "export" ] && printf '{"credential":"fixture"}'; exit 0 ;;
esac
[ "${1:-}" = "run" ] || exit 2
printf 'opencode %s\n' "$*" >> "${FAKE_OC_SPAWN_LOG:?}"
prompt="$(cat)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
mode="${FAKE_OC_MODE:-say}"
if [ "$mode" = "hang" ]; then sleep 30; exit 0; fi
if [ "$mode" = "verdict" ] && [ -n "$begin" ] && [ -n "$end" ]; then
  text="$(printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance criteria; evidence=the changed slice was traced against the fixture; conclusion=no concrete blocking discrepancy was observed\n%s\n' "$begin" "$end")"
else
  text='我來看差異'
fi
echo '{"type":"step_start","timestamp":1,"sessionID":"ses_fixture","part":{"id":"prt_0","messageID":"msg_0","sessionID":"ses_fixture","type":"step-start"}}'
json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\t'/\\t}"
  s="${s//$'\r'/\\r}"
  printf '%s' "$s"
}
printf '{"type":"text","timestamp":2,"sessionID":"ses_fixture","part":{"id":"prt_1","messageID":"msg_0","sessionID":"ses_fixture","type":"text","text":"%s"}}\n' "$(json_escape "$text")"
echo '{"type":"step_finish","timestamp":3,"sessionID":"ses_fixture","part":{"id":"prt_2","reason":"stop","messageID":"msg_0","sessionID":"ses_fixture","type":"step-finish","tokens":{"total":1,"input":1,"output":1,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0}}'
exit 0
EOF
chmod +x "$FAKE_BIN/opencode"

# Fake grok: reads --prompt-file, logs its spawn, emits a framed verdict (FAKE_GROK_MODE=verdict,
# default) or plain prose (say) — exit 0 either way, so the shared parser decides.
cat > "$FAKE_BIN/grok" <<'EOF'
#!/usr/bin/env bash
model=""; pf=""; prev=""
for a in "$@"; do
  case "$prev" in
    --model) model="$a" ;;
    --prompt-file) pf="$a" ;;
  esac
  prev="$a"
done
printf 'grok %s\n' "$model" >> "${FAKE_GROK_SPAWN_LOG:?}"
if [ "${FAKE_GROK_MODE:-verdict}" = "fail" ]; then
  echo "grok fixture: transport boom" >&2
  exit 2
fi
prompt="$(cat "$pf" 2>/dev/null)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
if [ "${FAKE_GROK_MODE:-verdict}" = "say" ] || [ -z "$begin" ] || [ -z "$end" ]; then
  echo "not a review"
  exit 0
fi
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance criteria; evidence=the changed slice was traced against the fixture; conclusion=no concrete blocking discrepancy was observed\n%s\n' "$begin" "$end"
exit 0
EOF
chmod +x "$FAKE_BIN/grok"

run_review() { # $1 tag; uses exported FAKE_OC_MODE / FAKE_GROK_MODE; rest = extra args
  local tag="$1"; shift
  local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag"
  : > "$OC_LOG"; : > "$GROK_LOG"
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$tag" \
  AUTOPILOT_LIVE_DIR="$TEST_TMP/live-$tag" \
  ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-$tag" \
  REVIEW_LOOP_CONFIG_OVERRIDE="$CFG" \
  FAKE_OC_SPAWN_LOG="$OC_LOG" FAKE_GROK_SPAWN_LOG="$GROK_LOG" \
  PATH="$FAKE_BIN:$PATH" \
  "$SCRIPT" --runner opencode --model opencode-go/grok-4.7 --diff-file "$DIFF" \
    --bin "$FAKE_BIN/opencode" --context-window off "$@" \
    >"$out" 2>"$err" < /dev/null
  RUN_RC=$?
  RUN_OUT="$(cat "$out")"
  RUN_ERR="$(cat "$err")"
}
jget() { # key → value of the last JSON line of $RUN_OUT ("" when absent)
  JGET_LINE="$RUN_OUT" JGET_KEY="$1" node -e '
    const s = process.env.JGET_LINE; const k = process.env.JGET_KEY;
    let line = "";
    for (const l of s.trim().split("\n")) if (l.startsWith("{")) line = l;
    let v;
    try { v = JSON.parse(line)[k]; } catch { v = undefined; }
    process.stdout.write(v === undefined || v === null ? "" : String(v));
  ' 2>/dev/null
}
spawn_count() { [ -f "$1" ] && wc -l < "$1" | tr -d ' ' || echo 0; }

# --- (a) first attempt one-line acknowledgement → one switch → verdict ------
FAKE_OC_MODE=say FAKE_GROK_MODE=verdict run_review a
assert_eq "0" "$RUN_RC" "(a) switched review exits 0"
assert_eq "reviewed" "$(jget status)" "(a) status reviewed"
assert_eq "SHIP-AS-IS" "$(jget verdict)" "(a) verdict SHIP-AS-IS"
assert_eq "grok" "$(jget runner)" "(a) result carries the switched runner"
assert_eq "grok-4.7" "$(jget model)" "(a) result carries the switched model"
assert_eq "opencode/opencode-go/grok-4.7" "$(jget switched_from)" "(a) switched_from names the frameless first engine"
assert_eq "no_verdict_frame" "$(jget switch_reason)" "(a) switch_reason is no_verdict_frame"
FIRST_RAW="$(jget first_raw_log)"
[ -n "$FIRST_RAW" ]; assert_eq "0" "$?" "(a) first_raw_log present"
assert_file "$FIRST_RAW" "(a) first_raw_log points at the preserved first-attempt raw output"
RAW2="$(jget raw_log)"
assert_file "$RAW2" "(a) raw_log (second attempt) exists"
[ "$FIRST_RAW" != "$RAW2" ]; assert_eq "0" "$?" "(a) first_raw_log differs from the second-attempt raw_log"
assert_eq "1" "$(spawn_count "$OC_LOG")" "(a) first engine ran exactly once"
assert_eq "1" "$(spawn_count "$GROK_LOG")" "(a) switched engine ran exactly once"
assert_contains "$RUN_ERR" "no verdict frame from opencode/opencode-go/grok-4.7" "(a) stderr names the original engine"
assert_contains "$RUN_ERR" "switching engine once to grok-4.7/high@grok" "(a) stderr names the switch target"
# the child re-ran the full preflight on the same diff (outbound scan ran on its own prompt)
assert_contains "$(cat "$FIRST_RAW")" "我來看差異" "(a) first raw output preserved with the one-line acknowledgement"

# --- (b) both attempts frameless → no_verdict after exactly two runs --------
FAKE_OC_MODE=say FAKE_GROK_MODE=say run_review b
assert_eq "1" "$RUN_RC" "(b) two frameless attempts exit 1"
assert_eq "no_verdict" "$(jget status)" "(b) status no_verdict"
assert_eq "opencode/opencode-go/grok-4.7" "$(jget switched_from)" "(b) switched_from still present"
assert_eq "no_verdict_frame" "$(jget switch_reason)" "(b) switch_reason still present"
assert_contains "$(jget error)" "no derived BEGIN frame" "(b) error is the second attempt's no-frame reason"
assert_eq "1" "$(spawn_count "$OC_LOG")" "(b) first engine ran exactly once"
assert_eq "1" "$(spawn_count "$GROK_LOG")" "(b) switched engine ran exactly once (two runs total, no third)"

# --- (c) --no-engine-switch → one run, as-is ---------------------------------
FAKE_OC_MODE=say FAKE_GROK_MODE=verdict run_review c --no-engine-switch
assert_eq "1" "$RUN_RC" "(c) opt-out exits 1"
assert_eq "no_verdict" "$(jget status)" "(c) status no_verdict"
assert_eq "1" "$(spawn_count "$OC_LOG")" "(c) first engine ran once"
assert_eq "0" "$(spawn_count "$GROK_LOG")" "(c) no second engine"
assert_not_contains "$RUN_OUT" '"switched_from"' "(c) no switch fields"

# --- (d) blind discovery never switches ---------------------------------------
FAKE_OC_MODE=say FAKE_GROK_MODE=verdict AUTOPILOT_BLIND_DISCOVERY=1 run_review d
assert_eq "1" "$RUN_RC" "(d) blind frameless run exits 1"
assert_eq "no_verdict" "$(jget status)" "(d) status no_verdict"
assert_eq "1" "$(spawn_count "$OC_LOG")" "(d) first engine ran once"
assert_eq "0" "$(spawn_count "$GROK_LOG")" "(d) no switch on the blind path"

# --- (e) timeout never switches -----------------------------------------------
FAKE_OC_MODE=hang FAKE_GROK_MODE=verdict run_review e --timeout 2s
assert_eq "1" "$RUN_RC" "(e) timed-out run exits 1"
assert_eq "no_verdict" "$(jget status)" "(e) status no_verdict"
assert_contains "$(jget error)" "rc=124" "(e) error names the timeout"
assert_eq "1" "$(spawn_count "$OC_LOG")" "(e) first engine ran once"
assert_eq "0" "$(spawn_count "$GROK_LOG")" "(e) a timeout is not a no-frame switch"
assert_not_contains "$RUN_OUT" '"switched_from"' "(e) no switch fields on timeout"

# --- (f) cloud rung resolves back to the failed engine itself ------------------
# The local review seat is the failed (runner, model) tuple, and the custom
# reviewer_cloud_fallback_rung also resolves to that same tuple (unknown-family
# model, so neither the resolver's same-family rung ban nor the family re-select
# in no_frame_engine_switch fires). The switch must not re-dispatch the failed
# engine: exactly one grok spawn, honest no_verdict, no switch fields.
CFG_SAME="$TEST_TMP/review-loop-config-same.md"
{
  printf '%s\n' "- on_engine_unavailable: ask"
  printf '%s\n' "- override: reviewer | until 2099-01-01 | no-frame same-engine switch test"
  printf '%s\n' "- consult_dispatch: off"
  printf '%s\n' "- discuss_dispatch: off"
  printf '%s\n' "- reviewer_engine: muse-1"
  printf '%s\n' "- reviewer_runner: grok"
  printf '%s\n' "- reviewer_effort: high"
  printf '%s\n' "- reviewer_cloud_fallback_rung: muse-1/high@grok"
} > "$CFG_SAME"

run_review_same() { # $1 tag; first attempt: grok / muse-1 (unknown family in both family maps)
  local tag="$1"
  local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag"
  : > "$OC_LOG"; : > "$GROK_LOG"
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$tag" \
  AUTOPILOT_LIVE_DIR="$TEST_TMP/live-$tag" \
  ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-$tag" \
  REVIEW_LOOP_CONFIG_OVERRIDE="$CFG_SAME" \
  FAKE_OC_SPAWN_LOG="$OC_LOG" FAKE_GROK_SPAWN_LOG="$GROK_LOG" \
  PATH="$FAKE_BIN:$PATH" \
  "$SCRIPT" --runner grok --model muse-1 --diff-file "$DIFF" \
    --context-window off >"$out" 2>"$err" < /dev/null
  RUN_RC=$?
  RUN_OUT="$(cat "$out")"
  RUN_ERR="$(cat "$err")"
}
FAKE_GROK_MODE=say run_review_same f
assert_eq "1" "$RUN_RC" "(f) same-engine switch target exits 1"
assert_eq "no_verdict" "$(jget status)" "(f) status no_verdict"
assert_eq "1" "$(spawn_count "$GROK_LOG")" "(f) failed engine ran exactly once (no re-dispatch of the same seat)"
assert_eq "0" "$(spawn_count "$OC_LOG")" "(f) no other engine ran"
assert_not_contains "$RUN_OUT" '"switched_from"' "(f) no switch fields when the target is the failed engine"
assert_contains "$RUN_ERR" "is the failed engine itself" "(f) stderr says the selected target is the failed engine"

# --- (g) second engine also fails (non-zero rc) → first engine's no_verdict --
# The switch child's JSON / exit code must not be relayed: the parent emits its
# own no_verdict (runner = first engine, exit 1) carrying switch_to / switch_error.
FAKE_OC_MODE=say FAKE_GROK_MODE=fail run_review g
assert_eq "1" "$RUN_RC" "(g) second engine failing still exits 1 (not the child's code)"
assert_eq "no_verdict" "$(jget status)" "(g) status no_verdict"
assert_eq "opencode" "$(jget runner)" "(g) runner is the first engine"
assert_eq "opencode-go/grok-4.7" "$(jget model)" "(g) model is the first engine's"
assert_eq "grok/grok-4.7" "$(jget switch_to)" "(g) switch_to names the second engine"
assert_eq "no_verdict" "$(jget switch_error)" "(g) switch_error is the second engine's status"
assert_eq "opencode/opencode-go/grok-4.7" "$(jget switched_from)" "(g) switched_from still present"
assert_eq "1" "$(spawn_count "$OC_LOG")" "(g) first engine ran exactly once"
assert_eq "1" "$(spawn_count "$GROK_LOG")" "(g) switched engine ran exactly once (no third run)"

# Every field name this run emits must be declared in schemas/review-result.schema.json.
# That schema is additionalProperties:false, so an undeclared switch field (switch_to /
# switch_error are emitted only on this path) fails strict validation of exactly this
# shape even though the run is honest. Fails closed: a broken comparison fails, not passes.
SCHEMA_FIELDS="$(printf '%s\n' "$RUN_OUT" | node -e '
  const fs = require("fs");
  let line = "";
  for (const l of fs.readFileSync(0, "utf8").trim().split("\n")) if (l.startsWith("{")) line = l;
  const doc = JSON.parse(line);
  const schema = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const declared = new Set(Object.keys(schema.properties || {}));
  process.stdout.write(Object.keys(doc).filter((k) => !declared.has(k)).sort().join(","));
' "$ROOT/schemas/review-result.schema.json")"
SCHEMA_FIELDS_RC=$?
assert_eq "0" "$SCHEMA_FIELDS_RC" "(g) schema field-membership comparison ran"
assert_eq "" "$SCHEMA_FIELDS" "(g) every emitted field name is declared in review-result.schema.json"

echo
echo "pass=$PASS fail=$FAIL"
[ "$FAIL" -eq 0 ]
