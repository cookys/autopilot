#!/usr/bin/env bash
# Fleet-local GLM via cc-shim is allowed; Chinese-operated cloud GLM stays barred.
unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY \
  ANTHROPIC_COMPATIBLE_BASE_URL ANTHROPIC_COMPATIBLE_AUTH_TOKEN \
  AUTOPILOT_ENDPOINTS_ENV AUTOPILOT_MINIMAX_BASE_URL MINIMAX_API_KEY
while IFS= read -r _endpoint_var; do unset "$_endpoint_var"; done \
  < <(compgen -e | sed -n '/^AUTOPILOT_ENDPOINT_/p')
unset _endpoint_var AUTOPILOT_CN_WORK_TIER
. "$(dirname "$0")/lib.sh"
scrub_session_env

REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
DIFF="$TEST_TMP/diff.txt"
BIN="$TEST_TMP/bin"
mkdir -p "$BIN" "$TEST_TMP/home" "$TEST_TMP/repo"
printf '%s\n' 'diff --git a/x b/x' '+fixture' > "$DIFF"
git -C "$TEST_TMP/repo" init -q
cat > "$BIN/claude" <<'STUB'
#!/usr/bin/env bash
printf 'spawned\n' >> "$STUB_RUN_MARKER"
prompt="$(cat)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
[ -n "$begin" ] && [ -n "$end" ] || exit 1
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance criteria; evidence=the fixture reaches the runner; conclusion=the local endpoint gate permits dispatch\n%s\n' "$begin" "$end"
STUB
chmod +x "$BIN/claude"
export HOME="$TEST_TMP/home"
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/home/.autopilot/config.json"
mkdir -p "$(dirname "$AUTOPILOT_CONFIG_FILE")"
printf '{}\n' > "$AUTOPILOT_CONFIG_FILE"
export AUTOPILOT_LOCAL_GATEWAY_HOSTS=localhost
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/endpoints.env"
printf '%s\n' \
  'AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://localhost:9876/anthropic' \
  'AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN=fixture-token' \
  'AUTOPILOT_ENDPOINT_GLM_CLOUD_URL=https://api.bigmodel.cn/anthropic' \
  'AUTOPILOT_ENDPOINT_GLM_CLOUD_TOKEN=fixture-token' > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"

run_review() {
  local tag="$1"; shift
  (cd "$TEST_TMP/repo" && STUB_RUN_MARKER="$TEST_TMP/$tag.spawned" PATH="$BIN:$PATH" \
    DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_CONTEXT_WINDOW_GATE=off \
    AUTOPILOT_TEST_CN_GATE_OFF=0 \
    "$REVIEW" --runner cc-shim --model GLM-5.3 --diff-file "$DIFF" --timeout 5s \
      --bin "$BIN/claude" "$@" >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err")
}

run_review explicit --endpoint glm_local; RC=$?
assert_exit_code "$RC" "0" "fleet-local GLM with explicit endpoint is allowed"
assert_not_contains "$(cat "$TEST_TMP/explicit.err")$(cat "$TEST_TMP/explicit.out")" \
  "cn_model_dispatch_barred" "explicit local endpoint has no gate refusal"
assert_not_contains "$(cat "$TEST_TMP/explicit.err")$(cat "$TEST_TMP/explicit.out")" \
  '"status": "precondition_failed"' "explicit local endpoint has no precondition failure"
assert_file_exists "$TEST_TMP/explicit.spawned" "explicit local endpoint reaches stub runner"

ANTHROPIC_BASE_URL=http://localhost:9876/anthropic ANTHROPIC_AUTH_TOKEN=fixture-token \
  run_review default
RC=$?
assert_exit_code "$RC" "0" "fleet-local GLM with default endpoint resolution is allowed"
assert_not_contains "$(cat "$TEST_TMP/default.err")$(cat "$TEST_TMP/default.out")" \
  "cn_model_dispatch_barred" "default endpoint has no gate refusal"
assert_not_contains "$(cat "$TEST_TMP/default.err")$(cat "$TEST_TMP/default.out")" \
  '"status": "precondition_failed"' "default endpoint has no precondition failure"
assert_file_exists "$TEST_TMP/default.spawned" "default endpoint reaches stub runner"

run_review cloud --endpoint glm_cloud; RC=$?
assert_exit_code "$RC" "2" "Chinese-operated cloud GLM stays barred"
assert_contains "$(cat "$TEST_TMP/cloud.out")$(cat "$TEST_TMP/cloud.err")" "cn_model_dispatch_barred zhipu restricted_operator_not_public_source" \
  "cloud GLM refusal identifies restricted operator (undeclared work tier)"
assert_file_absent "$TEST_TMP/cloud.spawned" "cloud GLM is refused before runner spawn"

# A declared public tier still does not open a private workdir.
AUTOPILOT_CN_WORK_TIER=T0 run_review cloud_t0 --endpoint glm_cloud; RC=$?
assert_exit_code "$RC" "2" "cloud GLM with a declared tier stays barred from a private workdir"
assert_contains "$(cat "$TEST_TMP/cloud_t0.out")$(cat "$TEST_TMP/cloud_t0.err")" "cn_model_dispatch_barred zhipu restricted_operator_private_workdir" \
  "declared-tier refusal identifies the private workdir"
assert_file_absent "$TEST_TMP/cloud_t0.spawned" "declared-tier cloud GLM is refused before runner spawn"

# When the operator gate lets a China model through, host facts in the diff still stop it.
# The gate is switched off with the test knob; the runner is the stub, nothing leaves this box.
# The sample address is built at runtime so this file carries no literal private IP.
run_gate_open() {
  local tag="$1" diff="$2"
  (cd "$TEST_TMP/repo" && STUB_RUN_MARKER="$TEST_TMP/$tag.spawned" PATH="$BIN:$PATH" \
    DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_CONTEXT_WINDOW_GATE=off \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_OUTBOUND_HOST_NAMES="$TEST_TMP/names.txt" \
    "$REVIEW" --runner cc-shim --model GLM-5.3 --endpoint glm_cloud --diff-file "$diff" \
      --timeout 5s --bin "$BIN/claude" >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err")
}
printf 'zz-fakebox7\n' > "$TEST_TMP/names.txt"
printf '%s\n+server = %s%s\n' 'diff --git a/x b/x' '10.77.' '88.99' > "$TEST_TMP/hostip.txt"
printf '%s\n' 'diff --git a/x b/x' '+deploy to zz-fakebox7' > "$TEST_TMP/hostname.txt"

run_gate_open open_clean "$DIFF"; RC=$?
assert_exit_code "$RC" "0" "gate open: a clean diff reaches the China model"
assert_file_exists "$TEST_TMP/open_clean.spawned" "gate open: clean diff spawns the stub runner"
for kind in hostip hostname; do
  run_gate_open "open_$kind" "$TEST_TMP/$kind.txt"; RC=$?
  assert_exit_code "$RC" "2" "gate open: $kind in the diff is refused"
  assert_contains "$(cat "$TEST_TMP/open_$kind.out")$(cat "$TEST_TMP/open_$kind.err")" "host_fact" \
    "gate open: $kind refusal names host_fact"
  assert_file_absent "$TEST_TMP/open_$kind.spawned" "gate open: $kind never reaches the runner"
done

finalize_test
