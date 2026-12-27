#!/usr/bin/env bash
# 01MATJ43: a local engine that cannot be reached fails without --allow-cloud-fallback /
# AUTOPILOT_ALLOW_CLOUD_FALLBACK=1, and no cloud runner is invoked. No network beyond a dead
# loopback port; every cloud runner is a stub that records the call.
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_ALLOW_CLOUD_FALLBACK ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN 2>/dev/null || true
export AUTOPILOT_PACE_FILE=/nonexistent/no-pace.json AUTOPILOT_STRIKE_WRITER=off DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_PREPROBE=on AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"; : > "$AUTOPILOT_ENDPOINTS_ENV"; chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
DEAD_PORT="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
export AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:${DEAD_PORT}" AUTOPILOT_ENDPOINT_GPU1_TOKEN="[REDACTED]"

BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
CLOUD_CALLS="$TEST_TMP/cloud.calls"; export CLOUD_CALLS
for r in agy grok codex cursor-agent; do
  cat > "$BINDIR/$r" <<'EOS'
#!/usr/bin/env bash
case "${1:-}" in --version|--help) echo stub; exit 0 ;; models) exit 0 ;; esac
echo "$(basename "$0")" >> "${CLOUD_CALLS:?}"
exit 1
EOS
done
printf '#!/usr/bin/env bash\ncat >/dev/null\nexit 1\n' > "$BINDIR/claude"
printf '#!/usr/bin/env bash\necho "author $*" >> "${CLOUD_CALLS:?}"\nexit 1\n' > "$BINDIR/author"
OVR="$TEST_TMP/ovr.json"
printf '{"schema":1,"overrides":[{"engine":"mini","runner":"cc-shim","role":"consult","reason":"cloud-optin-gate.test.sh fixture","operator":"cookys","expires":"2099-01-01"}]}\n' > "$OVR"
chmod +x "$BINDIR"/*

CFG="$TEST_TMP/cfg.md"
printf -- '- override: reviewer | until 2099-01-01 | test\n- override: consult | until 2099-01-01 | test\n- consult_dispatch: on\n- on_engine_unavailable: cloud-fallback\n- cloud_fallback_rung: grok-4.7/high@grok\n- reviewer_cloud_fallback_rung: grok-4.7/high@grok\n- reviewer_engine: mini\n- reviewer_runner: cc-shim\n- reviewer_endpoint: gpu1\n- reviewer_effort: high\n- consult_engine: mini\n- consult_runner: cc-shim\n- consult_endpoint: gpu1\n- consult_effort: high\n' > "$CFG"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n' > "$TEST_TMP/d.diff"
printf 'which way\n' > "$TEST_TMP/q.txt"

: >> "$ENGINE_SCORECARD_DIR/scorecard.jsonl"
FAILS=0
# run <tag> <expect: none|some> <env-assignments> <script> <args...>
run() {
  local tag="$1" want="$2" extra="$3" script="$4"; shift 4
  : > "$CLOUD_CALLS"
  local rc=0 cap="$TEST_TMP/cap-$tag"; mkdir -p "$cap"
  (cd "$SBX" && timeout 150 env PATH="$BINDIR:$PATH" ENGINE_CAPABILITY_DIR="$cap" \
    REVIEW_LOOP_CONFIG_OVERRIDE="$CFG" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$tag" AUTOPILOT_QUALIFICATION_OVERRIDE="$OVR" $extra \
    bash "$REPO_ROOT/scripts/$script" "$@" >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err" </dev/null) || rc=$?
  # A cloud request shows as a stub call, a printed retreat, or a cloud-fallbacks row.
  local n=$(( $(grep -c . "$CLOUD_CALLS") + $(grep -c 'retreating once to cloud rung' "$TEST_TMP/$tag.err") \
    + $(cat "$cap/cloud-fallbacks.jsonl" 2>/dev/null | grep -c .) ))
  echo "$tag rc=$rc cloud_signals=$n"
  if [ "$want" = none ]; then
    { [ "$n" = 0 ] && [ "$rc" != 0 ]; } || { echo "  FAIL $tag: want rc!=0 and no cloud signal"; tail -c 600 "$TEST_TMP/$tag.err"; FAILS=$((FAILS+1)); }
  else
    [ "$n" != 0 ] || { echo "  FAIL $tag: opt-in must still retreat to the cloud"; tail -c 900 "$TEST_TMP/$tag.err"; FAILS=$((FAILS+1)); }
  fi
}

REVIEW=(--runner cc-shim --model mini --endpoint gpu1 --effort high --diff-file "$TEST_TMP/d.diff" --timeout 60s)
CONSULT=(--question-file "$TEST_TMP/q.txt" --artifact "$TEST_TMP/d.diff" --repo-root "$SBX" --dispatch-author-bin "$BINDIR/author" --timeout 60s)
run review-deny none "" dispatch-review.sh "${REVIEW[@]}"
run review-env some AUTOPILOT_ALLOW_CLOUD_FALLBACK=1 dispatch-review.sh "${REVIEW[@]}"
run review-flag some "" dispatch-review.sh "${REVIEW[@]}" --allow-cloud-fallback
run consult-deny none "" dispatch-consult.sh "${CONSULT[@]}"
run consult-env some AUTOPILOT_ALLOW_CLOUD_FALLBACK=1 dispatch-consult.sh "${CONSULT[@]}"
run consult-flag some "" dispatch-consult.sh "${CONSULT[@]}" --allow-cloud-fallback

[ "$FAILS" = 0 ] || fail "$FAILS case(s) let an unreachable local engine reach the cloud (or blocked the opt-in)"
[ "$FAILS" = 0 ] || exit 1
echo PASS
