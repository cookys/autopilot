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
if [ -n "${AUTH_LOG:-}" ]; then
  {
    printf 'token=%s\n' "${ANTHROPIC_AUTH_TOKEN-}"
    printf 'header=%s\n' "${ANTHROPIC_CUSTOM_HEADERS-}"
    printf 'oauth=%s\n' "${CLAUDE_CODE_OAUTH_TOKEN-unset}"
    # Counts only. $$ is this engine process. The sentinel is never written out.
    _key='HOSTKEY-SENTINEL-9f3a'
    _env_hits=0
    _cmd_hits=0
    if [ -r "/proc/$$/environ" ]; then
      _env_hits="$(grep -a -o -F "$_key" "/proc/$$/environ" | wc -l | tr -d ' ')"
    fi
    if [ -r "/proc/$$/cmdline" ]; then
      _cmd_hits="$(grep -a -o -F "$_key" "/proc/$$/cmdline" | wc -l | tr -d ' ')"
    fi
    printf 'engine_env=%s\n' "$_env_hits"
    printf 'engine_cmd=%s\n' "$_cmd_hits"
  } >> "$AUTH_LOG"
fi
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

# Key identity (01MAKKKJQP2B8J3Y1P95GPG4RC). Tokens are obvious fakes written only into the
# endpoints file. The stub records the child env and the command lines of itself and its parents.
HOST_KEY='HOSTKEY-SENTINEL-9f3a'
CLOUD_KEY='CLOUDKEY-SENTINEL-9f3a'
OAUTH_KEY='OAUTH-SENTINEL-9f3a'
cat > "$AUTOPILOT_ENDPOINTS_ENV" <<EOF
AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://localhost:9876/anthropic
AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=${HOST_KEY}
AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://localhost:9876/anthropic
AUTOPILOT_ENDPOINT_OPENROUTER_URL=https://example.invalid/anthropic
AUTOPILOT_ENDPOINT_OPENROUTER_TOKEN=${CLOUD_KEY}
EOF
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
export CLAUDE_CODE_OAUTH_TOKEN="$OAUTH_KEY"
assert_child_key() {
  local tag="$1" want="$2" lane="$3"
  local blob
  blob="$(cat "$TEST_TMP/$tag.auth" "$TEST_TMP/$tag.out" "$TEST_TMP/$tag.err")"
  assert_eq "$(sed -n 's/^token=//p' "$TEST_TMP/$tag.auth" | sort -u | paste -sd, -)" "$want" "$tag child token"
  if [ -n "$lane" ]; then
    assert_eq "$(sed -n 's/^header=//p' "$TEST_TMP/$tag.auth" | sort -u)" "x-lane: $lane" "$tag x-lane"
  else
    assert_eq "$(sed -n 's/^header=//p' "$TEST_TMP/$tag.auth" | paste -sd, -)" "" "$tag has no x-lane"
  fi
  if printf '%s' "$blob" | grep -F "$HOST_KEY" >/dev/null; then
    fail "$tag leaked the host key into the child env, command line, output, or log"
  fi
}
# a. Listed local endpoint on a listed gateway host: placeholder lane, seat header, no host key.
#    The re-ask inner process is a fresh dispatch-review and must see the same pair.
#    The fake key is in both the bearer and the endpoint token. PATH wrappers record only
#    how many times that string appears; they never write the value.
export AUTOPILOT_LOCAL_GATEWAY_HOSTS=localhost
REAL_TIMEOUT="$(command -v timeout)"
REAL_NODE="$(command -v node)"
cat > "$TEST_TMP/bin/timeout" <<EOF
#!/usr/bin/env bash
# Only the cc-shim engine launch (the timeout in front of env + claude). Other
# timeouts in this process are not that launch.
case "\$*" in
  *CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT*)
    _key='HOSTKEY-SENTINEL-9f3a'
    _hits=0
    if [ -r "/proc/\$\$/environ" ]; then
      _hits="\$(grep -a -o -F "\$_key" "/proc/\$\$/environ" | wc -l | tr -d ' ')"
    fi
    if [ -n "\${AUTH_LOG:-}" ]; then printf 'timeout_env=%s\n' "\$_hits" >> "\$AUTH_LOG"; fi
    ;;
esac
exec ${REAL_TIMEOUT} "\$@"
EOF
cat > "$TEST_TMP/bin/node" <<EOF
#!/usr/bin/env bash
if printf '%s\n' "\$*" | grep -F gateway-host >/dev/null; then
  _key='HOSTKEY-SENTINEL-9f3a'
  _hits=0
  if [ -r "/proc/\$\$/environ" ]; then
    _hits="\$(grep -a -o -F "\$_key" "/proc/\$\$/environ" | wc -l | tr -d ' ')"
  fi
  if [ -n "\${AUTH_LOG:-}" ]; then printf 'probe_env=%s\n' "\$_hits" >> "\$AUTH_LOG"; fi
fi
exec ${REAL_NODE} "\$@"
EOF
chmod +x "$TEST_TMP/bin/timeout" "$TEST_TMP/bin/node"
export ANTHROPIC_AUTH_TOKEN="$HOST_KEY" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$HOST_KEY"
assert_launch_clean() {
  local tag="$1"
  local auth="$TEST_TMP/$tag.auth"
  assert_eq "$(sed -n 's/^engine_env=//p' "$auth" | sort -u)" 0 "$tag engine env"
  assert_eq "$(sed -n 's/^engine_cmd=//p' "$auth" | sort -u)" 0 "$tag engine cmdline"
  assert_eq "$(sed -n 's/^timeout_env=//p' "$auth" | sort -u)" 0 "$tag timeout env"
  assert_eq "$(sed -n 's/^probe_env=//p' "$auth" | sort -u)" 0 "$tag gateway-check env"
  node - "$TEST_TMP/$tag.out" "$HOST_KEY" <<'NODE'
const fs = require('fs');
const text = fs.readFileSync(process.argv[2], 'utf8');
const key = process.argv[3];
const paths = new Set();
for (const line of text.split('\n')) {
  if (!line.trim().startsWith('{')) continue;
  let j; try { j = JSON.parse(line); } catch { continue; }
  if (typeof j.raw_log === 'string' && j.raw_log) paths.add(j.raw_log);
  if (typeof j.format_retry_first_raw_log === 'string' && j.format_retry_first_raw_log) paths.add(j.format_retry_first_raw_log);
}
if (paths.size === 0) { console.error('no raw_log in ' + process.argv[2]); process.exit(2); }
let bad = 0;
for (const p of paths) {
  const buf = fs.readFileSync(p);
  let n = 0, i = 0;
  while ((i = buf.indexOf(key, i)) !== -1) { n++; i += key.length; }
  if (n !== 0) { console.error('raw_log hits ' + n); bad = 1; }
}
process.exit(bad);
NODE
  assert_exit_code "$?" 0 "$tag RAW_LOG has no host key"
}
AUTH_LOG="$TEST_TMP/gw.auth" run_case gw "$review" --runner cc-shim --endpoint qwen_local --model Qwen3.8-27B-QUASAR-NVFP4
assert_exit_code "$?" 0 'gateway local succeeds'
assert_child_key gw lane seat-one
assert_eq "$(sed -n 's/^oauth=//p' "$TEST_TMP/gw.auth")" unset 'gateway child drops host oauth'
assert_launch_clean gw
REASK_FIXTURE=1 AUTH_LOG="$TEST_TMP/gw-reask.auth" run_case gw-reask "$review" --runner cc-shim --endpoint qwen_local --model Qwen3.8-27B-QUASAR-NVFP4
assert_exit_code "$?" 0 'gateway re-ask succeeds'
assert_eq "$(sed -n 's/^token=//p' "$TEST_TMP/gw-reask.auth")" $'lane\nlane' 're-ask inner gets lane too'
assert_eq "$(sed -n 's/^header=//p' "$TEST_TMP/gw-reask.auth")" $'x-lane: seat-one\nx-lane: seat-one' 're-ask inner keeps the seat'
if cat "$TEST_TMP/gw-reask.auth" "$TEST_TMP/gw-reask.out" "$TEST_TMP/gw-reask.err" | grep -F "$HOST_KEY" >/dev/null; then
  fail 're-ask leaked the host key'
fi
assert_launch_clean gw-reask
unset ANTHROPIC_AUTH_TOKEN AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN
# b. Listed local endpoint whose host is not a gateway host: the endpoint key is unchanged.
export AUTOPILOT_LOCAL_GATEWAY_HOSTS=gw-review.example
printf '%s\n' "AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9876/anthropic" "AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=${HOST_KEY}" > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
unset AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN
AUTH_LOG="$TEST_TMP/nongw.auth" run_case nongw "$review" --runner cc-shim --endpoint qwen_local --model Qwen3.8-27B-QUASAR-NVFP4
assert_exit_code "$?" 0 'non-gateway local succeeds'
assert_eq "$(sed -n 's/^token=//p' "$TEST_TMP/nongw.auth")" "$HOST_KEY" 'non-gateway keeps the endpoint key'
assert_eq "$(sed -n 's/^header=//p' "$TEST_TMP/nongw.auth")" 'x-lane: seat-one' 'non-gateway still sends the seat'
assert_neq "$(sed -n 's/^engine_env=//p' "$TEST_TMP/nongw.auth")" 0 'non-gateway engine still receives the endpoint key'
# c. Cloud endpoint, not on the local list: its own key, no x-lane.
export AUTOPILOT_LOCAL_GATEWAY_HOSTS=localhost
cat > "$AUTOPILOT_ENDPOINTS_ENV" <<EOF
AUTOPILOT_ENDPOINT_OPENROUTER_URL=https://example.invalid/anthropic
AUTOPILOT_ENDPOINT_OPENROUTER_TOKEN=${CLOUD_KEY}
EOF
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
unset AUTOPILOT_ENDPOINT_OPENROUTER_URL AUTOPILOT_ENDPOINT_OPENROUTER_TOKEN
AUTH_LOG="$TEST_TMP/cloudkey.auth" TEST_MODEL=claude-sonnet-4 run_case cloudkey "$review" --runner cc-shim --endpoint openrouter
assert_exit_code "$?" 0 'cloud key case succeeds'
assert_eq "$(sed -n 's/^token=//p' "$TEST_TMP/cloudkey.auth")" "$CLOUD_KEY" 'cloud keeps its own key'
assert_eq "$(sed -n 's/^header=//p' "$TEST_TMP/cloudkey.auth")" '' 'cloud sends no x-lane'
# d. Local busy, one retreat onto a cloud endpoint: that cloud key, no lane placeholder.
BUSY_PORT_FILE="$TEST_TMP/busy.port"
BUSY_STOP="$TEST_TMP/busy.stop"
node -e 'const http=require("http"); const fs=require("fs"); const s=http.createServer((q,r)=>{r.writeHead(503); r.end("busy");}); const stop=process.argv[2]; s.listen(0,"127.0.0.1",()=>{fs.writeFileSync(process.argv[1], String(s.address().port));}); const t=setInterval(()=>{ if (fs.existsSync(stop)) { clearInterval(t); s.close(()=>process.exit(0)); } }, 50);' "$BUSY_PORT_FILE" "$BUSY_STOP" &
BUSY_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 20 30 40; do
  [ -s "$BUSY_PORT_FILE" ] && break
  sleep 0.05
done
BUSY_PORT="$(cat "$BUSY_PORT_FILE")"
cat > "$AUTOPILOT_ENDPOINTS_ENV" <<EOF
AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:${BUSY_PORT}/anthropic
AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=${HOST_KEY}
AUTOPILOT_ENDPOINT_GLM_URL=https://192.0.2.1/anthropic
AUTOPILOT_ENDPOINT_GLM_TOKEN=${CLOUD_KEY}
EOF
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
unset AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN AUTOPILOT_ENDPOINT_GLM_URL AUTOPILOT_ENDPOINT_GLM_TOKEN
export AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1
RETREAT_CFG="$TEST_TMP/retreat-cfg.md"
cat > "$RETREAT_CFG" <<'EOF'
- override: reviewer | until 2099-01-01 | local-lane retreat
- reviewer_engine: Qwen3.8-27B-QUASAR-NVFP4
- reviewer_runner: cc-shim
- reviewer_endpoint: qwen_local
- reviewer_effort: default
- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#glm
- consult_dispatch: off
- discuss_dispatch: off
EOF
AUTH_LOG="$TEST_TMP/retreat.auth" AUTOPILOT_ENDPOINT_PREPROBE=on AUTOPILOT_TEST_CN_GATE_OFF=1 REVIEW_LOOP_CONFIG_OVERRIDE="$RETREAT_CFG" \
  run_case retreat "$review" --runner cc-shim --endpoint qwen_local --model Qwen3.8-27B-QUASAR-NVFP4
assert_exit_code "$?" 0 'busy retreat succeeds'
assert_eq "$(sed -n 's/^token=//p' "$TEST_TMP/retreat.auth")" "$CLOUD_KEY" 'retreat uses the cloud key'
assert_eq "$(sed -n 's/^header=//p' "$TEST_TMP/retreat.auth")" '' 'retreat sends no x-lane'
if grep -F 'lane' "$TEST_TMP/retreat.auth" | grep -F 'token=lane' >/dev/null; then fail 'retreat used the lane placeholder'; fi
: > "$BUSY_STOP"
wait "$BUSY_PID" 2>/dev/null || true
# e. Tokenless listed endpoint on a gateway host keeps the tokenless placeholder.
export AUTOPILOT_LOCAL_GATEWAY_HOSTS=localhost AUTOPILOT_ENDPOINT_PREPROBE=off
cat > "$AUTOPILOT_ENDPOINTS_ENV" <<'EOF'
AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://localhost:9876/anthropic
EOF
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
unset AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN AUTOPILOT_ENDPOINT_GLM_LOCAL_URL
AUTH_LOG="$TEST_TMP/notoken.auth" TEST_MODEL=GLM-5.3-Flash run_case notoken "$review" --runner cc-shim --endpoint glm_local
assert_exit_code "$?" 0 'tokenless succeeds'
assert_eq "$(sed -n 's/^token=//p' "$TEST_TMP/notoken.auth")" 'local-no-auth' 'tokenless keeps its placeholder'
# f. Drop the new gateway decision; case (a) must go red.
export AUTOPILOT_LOCAL_GATEWAY_HOSTS=localhost
cat > "$AUTOPILOT_ENDPOINTS_ENV" <<EOF
AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://localhost:9876/anthropic
AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=${HOST_KEY}
EOF
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
unset AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN
mkdir -p "$TEST_TMP/mutgw"
cp -a "$REPO_ROOT/scripts" "$TEST_TMP/mutgw/scripts"
cp -a "$REPO_ROOT/src" "$REPO_ROOT/references" "$TEST_TMP/mutgw/"
python3 - "$TEST_TMP/mutgw/scripts/dispatch-review.sh" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1])
s = p.read_text()
old = '''    if [ "$_listed_gw" = "yes" ]; then
      _LOCAL_LANE_GATEWAY_ENV=(-u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_OAUTH_REFRESH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ANTHROPIC_AUTH_TOKEN=lane)
      _DR_LANE_BEFORE_TIMEOUT=1
    fi'''
assert old in s, 'gateway decision anchor missing'
p.write_text(s.replace(old, '    : # negative control: gateway decision removed', 1))
PY
bash -n "$TEST_TMP/mutgw/scripts/dispatch-review.sh" || fail 'gateway mutant syntax'
AUTH_LOG="$TEST_TMP/mutgw.auth" run_case mutgw "$TEST_TMP/mutgw/scripts/dispatch-review.sh" --runner cc-shim --endpoint qwen_local --model Qwen3.8-27B-QUASAR-NVFP4
assert_exit_code "$?" 0 'mutant still reviews'
assert_neq "$(sed -n 's/^token=//p' "$TEST_TMP/mutgw.auth")" lane 'negative control loses the lane placeholder'
assert_eq "$(sed -n 's/^token=//p' "$TEST_TMP/mutgw.auth")" "$HOST_KEY" 'negative control falls back to the host key'
unset CLAUDE_CODE_OAUTH_TOKEN
export AUTOPILOT_LOCAL_GATEWAY_HOSTS=localhost AUTOPILOT_ENDPOINT_PREPROBE=off
printf '%s\n' 'AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://localhost:9876/anthropic' 'AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN=fixture' 'AUTOPILOT_ENDPOINT_OPENROUTER_URL=https://example.invalid/anthropic' 'AUTOPILOT_ENDPOINT_OPENROUTER_TOKEN=fixture' > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
unset AUTOPILOT_ENDPOINT_GLM_LOCAL_URL AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN AUTOPILOT_ENDPOINT_OPENROUTER_URL AUTOPILOT_ENDPOINT_OPENROUTER_TOKEN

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
