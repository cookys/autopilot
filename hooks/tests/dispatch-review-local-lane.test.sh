#!/usr/bin/env bash
# Local review seats use the same lane identity as local implementers.
. "$(dirname "$0")/lib.sh"
scrub_session_env
unset AUTOPILOT_LANE ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY
while IFS= read -r v; do unset "$v"; done < <(compgen -e | sed -n '/^AUTOPILOT_ENDPOINT_/p')
mkdir -p "$TEST_TMP/bin" "$TEST_TMP/home/.autopilot" "$TEST_TMP/repo" "$TEST_TMP/copy"
git -C "$TEST_TMP/repo" init -q
printf '{}\n' > "$TEST_TMP/home/.autopilot/config.json"
printf 'diff --git a/x b/x\n+fixture\n' > "$TEST_TMP/diff"
cp -a "$REPO_ROOT/scripts" "$TEST_TMP/copy/"
cp -a "$REPO_ROOT/src" "$REPO_ROOT/references" "$TEST_TMP/copy/"
mkdir -p "$TEST_TMP/copy/hooks"
cp -a "$REPO_ROOT/hooks/_shared" "$TEST_TMP/copy/hooks/"
cat > "$TEST_TMP/bin/claude" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "${ANTHROPIC_CUSTOM_HEADERS-}" | sed -n '/^[xX]-[lL][aA][nN][eE]:/p' >> "$LANE_LOG"
case "${ANTHROPIC_CUSTOM_HEADERS-}" in *inherited-secret*) exit 91 ;; esac
prompt="$(cat)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
if [ "${REASK_FIXTURE:-0}" = 1 ] && [ -z "${AUTOPILOT_REVIEW_RETRY_NOTE:-}" ]; then
  printf '%s\n判斷：通過\n%s\n' "$begin" "$end"
else
  printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance criteria; evidence=fixture reaches runner; conclusion=local dispatch works\n%s\n' "$begin" "$end"
fi
STUB
chmod +x "$TEST_TMP/bin/claude"
export HOME="$TEST_TMP/home" AUTOPILOT_CONFIG_FILE="$TEST_TMP/home/.autopilot/config.json"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/endpoints.env" AUTOPILOT_LOCAL_GATEWAY_HOSTS=localhost
printf '%s\n' 'AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://localhost:9876/anthropic' 'AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN=fixture' 'AUTOPILOT_ENDPOINT_OPENROUTER_URL=https://example.invalid/anthropic' 'AUTOPILOT_ENDPOINT_OPENROUTER_TOKEN=fixture' > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
export AUTOPILOT_ENDPOINT_PREPROBE=off FLEET_SEAT=seat-one DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_CONTEXT_WINDOW_GATE=off
export ANTHROPIC_CUSTOM_HEADERS='x-secret: inherited-secret'
run_case() {
  local tag="$1" script="$2"; shift 2
  : > "$TEST_TMP/$tag.lanes"
  (cd "$TEST_TMP/repo" && LANE_LOG="$TEST_TMP/$tag.lanes" PATH="$TEST_TMP/bin:$PATH" \
    bash "$script" --model "${TEST_MODEL:-GLM-5.3-Flash}" --diff-file "$TEST_TMP/diff" --timeout 90s --bin "$TEST_TMP/bin/claude" "$@" > "$TEST_TMP/$tag.out" 2> "$TEST_TMP/$tag.err")
  local rc=$?; if [ "$rc" -ne 0 ]; then cat "$TEST_TMP/$tag.out" "$TEST_TMP/$tag.err" >&2; fi; return "$rc"
}
review="$REPO_ROOT/scripts/dispatch-review.sh"
run_case cc "$review" --runner cc-shim --endpoint glm_local; assert_exit_code "$?" 0 'cc-shim succeeds'
assert_eq "$(cat "$TEST_TMP/cc.lanes")" 'x-lane: seat-one' 'cc-shim sends seat'
run_case local "$review" --runner local; assert_exit_code "$?" 0 'local succeeds'
assert_eq "$(cat "$TEST_TMP/local.lanes")" 'x-lane: seat-one' 'local sends seat'
AUTOPILOT_LANE=override run_case override "$review" --runner local
assert_eq "$(cat "$TEST_TMP/override.lanes")" 'x-lane: override' 'environment overrides seat'
node - "$TEST_TMP/copy/scripts/lib/local-sandbox-endpoints.json" <<'NODE'
const fs = require('fs'); const p = process.argv[2]; const d = JSON.parse(fs.readFileSync(p)); d.endpoints.glm_local.headers = {'x-lane':'registry-seat'}; fs.writeFileSync(p, JSON.stringify(d));
NODE
AUTOPILOT_LANE=override run_case registry "$TEST_TMP/copy/scripts/dispatch-review.sh" --runner local
assert_eq "$(cat "$TEST_TMP/registry.lanes")" 'x-lane: registry-seat' 'registry overrides environment'
TEST_MODEL=claude-sonnet-4 run_case cloud "$review" --runner cc-shim --endpoint openrouter; assert_exit_code "$?" 0 'cloud succeeds without inherited header'
assert_eq "$(cat "$TEST_TMP/cloud.lanes")" '' 'cloud sends no lane'
REASK_FIXTURE=1 run_case retry "$review" --runner local
assert_eq "$(cat "$TEST_TMP/retry.lanes")" $'x-lane: seat-one\nx-lane: seat-one' 're-ask sends same lane twice'
# Mutate only the new header append; the same behavioral assertions must fail.
python3 - "$TEST_TMP/copy/scripts/dispatch-review.sh" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1]); s=p.read_text(); old='    _FT_HEADER="${_FT_HEADER:+${_FT_HEADER}$\'\\n\'}x-lane: ${LOCAL_LANE}"'; assert old in s; p.write_text(s.replace(old, '    : # negative control: omit local lane', 1))
PY
bash -n "$TEST_TMP/copy/scripts/dispatch-review.sh" || fail 'mutant syntax'
for runner in cc-shim local; do
  args=(--runner "$runner"); [ "$runner" = local ] || args+=(--endpoint glm_local)
  run_case "mutant-$runner" "$TEST_TMP/copy/scripts/dispatch-review.sh" "${args[@]}"
  assert_neq "$(cat "$TEST_TMP/mutant-$runner.lanes")" 'x-lane: registry-seat' "negative control $runner loses lane"
done
finalize_test
