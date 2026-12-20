#!/usr/bin/env bash
# suite-timeout-secs: 300
# Registry no_token endpoints (--runner local) carry NO bearer. glm_local is no_token=true in
# local-sandbox-endpoints.json, so --runner local --endpoint glm_local must not hand the worker an
# endpoint or lane-file token; the result/manifest record gateway_token "no_token". Negative control:
# qwen_local is no_token=false and keeps carrying its endpoint token exactly as before.
# Live defect 01MA8JJ0F257SGTV9FGK9PT0Z8: the LOCAL_RUNNER branch looked up the lane file / endpoint
# token first and local_sandbox_endpoint_no_token only ran on the cc-shim elif, so the worker reached
# the gateway carrying a token and was refused (auth_failed).
# No token value is ever printed: the stub compares ANTHROPIC_AUTH_TOKEN against a sentinel file and
# commits a booleans-only probe (auth=placeholder|endpoint-token|other|unset).
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

# The suite's --model mini is not in the tracked endpoint roster; since 01M9R4ZATFV7TSNG0RNXT5TX0E
# the roster check refuses it. Stub the roster with the fixture pattern from
# dispatch-hetero-local-lane-auth.test.sh so the cases keep running the real dispatch path.
REAL_NODE="$(command -v node)"
# The node stub lands in $TEST_TMP/bin; the directory must exist before the stub
# file is written (01MA8JJ0F257SGTV9FGK9PT0Z8).
mkdir -p "$TEST_TMP/bin"
# runtime-paths.js refuses every absolute path when a user namespace maps root to
# overflow uid 65534 (the parent of / is not this user or uid 0). Manifest writes
# then skip. Same overflow fallback as dispatch-review-head-sha-lock.test.sh:
# answer only the runtime-paths CLI; every other node invocation stays real.
NT_TRUST_OVERFLOW=0
if ! "$REAL_NODE" -e '
  const rp = require(process.argv[1]);
  const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: process.argv[2] });
  process.exit(rp.evaluateRunsDir(env).decision === "refuse" ? 1 : 0);
' "$REPO_ROOT/scripts/lib/runtime-paths.js" "$TEST_TMP/nt-runs-probe" 2>/dev/null; then
  NT_TRUST_OVERFLOW=1
fi
cat > "$TEST_TMP/local-model-names-fixture.js" <<'NODE'
const names = require(process.argv[2]);
const doc = names.load();
// This suite's fixture model "mini" is not a roster name; accept it for any
// roster endpoint so the token cases exercise the real dispatch path. The stub
// forwards node's own argv: script=<...>/local-model-names.js at argv[2], "check"
// at argv[3], endpoint at argv[4], model at argv[5] (same shape as the
// lane-auth / local-default fixtures, 01MA8JJ0F257SGTV9FGK9PT0Z8).
const endpoint = process.argv[4];
const model = process.argv[5];
if (names.isRosterEndpoint(doc, endpoint) && String(model).toLowerCase() === 'mini') {
  process.exit(0);
}
const result = names.check(doc, endpoint, model);
for (const line of result.lines) process.stderr.write(line + '\n');
if (result.hint) process.stderr.write(result.hint + '\n');
process.exit(result.ok ? 0 : 2);
NODE
if [ "$NT_TRUST_OVERFLOW" = 1 ]; then
  cat > "$TEST_TMP/bin/node" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == */local-model-names.js && "\${2:-}" == check ]]; then
  exec "$REAL_NODE" "$TEST_TMP/local-model-names-fixture.js" "\$@"
fi
case "\${1:-}" in
  */runtime-paths.js)
    case "\${2:-}" in
      runs-dir|rail-runs-dir)
        mkdir -p "\${AUTOPILOT_DISPATCH_RUNS_DIR:-\$TMPDIR/runs}"
        chmod 700 "\${AUTOPILOT_DISPATCH_RUNS_DIR:-\$TMPDIR/runs}"
        printf '%s\n' "\${AUTOPILOT_DISPATCH_RUNS_DIR:-\$TMPDIR/runs}"
        exit 0
        ;;
      tmpdir)
        printf '%s\n' "\$TMPDIR"
        exit 0
        ;;
    esac
    ;;
esac
exec "$REAL_NODE" "\$@"
EOF
else
  cat > "$TEST_TMP/bin/node" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == */local-model-names.js && "\${2:-}" == check ]]; then
  exec "$REAL_NODE" "$TEST_TMP/local-model-names-fixture.js" "\$@"
fi
exec "$REAL_NODE" "\$@"
EOF
fi
chmod +x "$TEST_TMP/bin/node"

# User namespaces are blocked in this environment (the real bwrap refuses to start), so --runner
# local's implied --sandbox bwrap preflight would refuse every case before the worker. Same bwrap
# stub as dispatch-hetero-local-lane-auth.test.sh: drop the bind flags and run the command.
cat > "$TEST_TMP/bin/bwrap" <<'EOF'
#!/usr/bin/bash
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  case "${args[$i]}" in
    bash|true) exec "${args[@]:$i}" ;;
  esac
  i=$((i + 1))
done
printf '%s\n' "bwrap stub found no command" >&2
exit 2
EOF
chmod +x "$TEST_TMP/bin/bwrap"
# user namespaces blocked: mount-isolation probe would fail closed without this
# (same override as dispatch-hetero-local-default.test.sh).
export WORKER_MOUNT_FORCE_MODE=no_root

# Fake cc-shim worker (fake claude on PATH): record env facts as booleans only, then commit them so
# the suite reads them back from the branch. NO_TOKEN_EXPECT_FILE holds the endpoint sentinel the
# stub compares against; the value never reaches this suite's output. ($TEST_TMP/bin was created
# above, before the node stub.)
cat > "$TEST_TMP/bin/claude" <<'STUB'
#!/usr/bin/env bash
cat >/dev/null
{
  if [ "${ANTHROPIC_AUTH_TOKEN-}" = "local-no-auth" ]; then
    printf 'auth=placeholder\n'
  elif [ -n "${ANTHROPIC_AUTH_TOKEN-}" ]; then
    if [ -n "${NO_TOKEN_EXPECT_FILE:-}" ] && [ -r "${NO_TOKEN_EXPECT_FILE}" ] \
       && [ "${ANTHROPIC_AUTH_TOKEN-}" = "$(cat "${NO_TOKEN_EXPECT_FILE}")" ]; then
      printf 'auth=endpoint-token\n'
    else
      printf 'auth=other\n'
    fi
  else
    printf 'auth=unset\n'
  fi
  printf 'xlane=%s\n' "$(printf '%s\n' "${ANTHROPIC_CUSTOM_HEADERS-}" | awk -F: '/^x-lane:/{sub(/^x-lane:[[:space:]]*/,""); print; exit}')"
} > local-token-probe.txt
git add local-token-probe.txt
git -c user.name=fixture -c user.email=fixture commit -q -m "token probe"
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
chmod +x "$TEST_TMP/bin/claude"

# Sentinels: set-but-empty elsewhere would read token_present:false; here the endpoint env DOES
# carry a token, which is exactly the pre-fix condition (the worker got it and was refused).
NT_SENTINEL='nt-endpoint-sentinel-4b1c'
NL_SENTINEL='nl-endpoint-sentinel-9d2e'
printf '%s' "$NT_SENTINEL" > "$TEST_TMP/nt-expect"
printf '%s' "$NL_SENTINEL" > "$TEST_TMP/nl-expect"
mkdir -p "$TEST_TMP/worktrees" "$TEST_TMP/no-gw-tokens"

# Keep the host's endpoints.env out of the resolver; every endpoint var below is explicit.
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/absent-endpoints.env"
: > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
unset AUTOPILOT_LOCAL_GATEWAY_HOSTS AUTOPILOT_CONFIG 2>/dev/null || true
# The harness seat carries an inherited x-lane header (and possibly other caller headers); a
# local dispatch keeps the caller's headers and appends ITS resolved lane after them, so a
# first-x-lane probe would read the inherited seat lane instead of this case's. Drop them so
# the stub sees only the lane the dispatch itself resolved (same hygiene as
# dispatch-hetero-local-lane-auth.test.sh, 01MA8JJ0F257SGTV9FGK9PT0Z8).
unset ANTHROPIC_CUSTOM_HEADERS 2>/dev/null || true

run_case() { # <branch> <runs-dir> <run-id> <expect-file> <extra env assignments...> -- <script args...>
  local branch="$1" runs="$2" run_id="$3" expect="$4"
  shift 4
  local extra=()
  while [ "${1:-}" != "--" ]; do extra+=("$1"); shift; done
  shift
  (cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
    AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
    NO_TOKEN_EXPECT_FILE="$expect" \
    "${extra[@]}" \
    "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --allow-parallel \
    --run-id "$run_id" \
    --pin-reason "test fixture" --model mini \
    --worktree-parent "$TEST_TMP/worktrees" \
    --branch "$branch" --prompt-file "$PROMPT" "$@")
}

# --- Positive: glm_local is registry no_token=true. The endpoint env carries a token (the exact
# pre-fix condition); the worker must still receive no bearer, and gateway_token is no_token.
GLM_RUNS="$TEST_TMP/runs-nt"; mkdir -p "$GLM_RUNS"; chmod 700 "$GLM_RUNS"
OUT="$(run_case feat/nt-glm "$GLM_RUNS" local-nt-glm "$TEST_TMP/nt-expect" \
  AUTOPILOT_LANE=nt-lane \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="$NT_SENTINEL" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
  -- --endpoint glm_local 2>"$TEST_TMP/nt-glm.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (nt glm): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/nt-glm.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "no_token glm_local dispatch exits 0 despite an endpoint token in env"
GLM_SHA="$(git -C "$SBX" rev-parse feat/nt-glm)"
GLM_PROBE="$(git -C "$SBX" show "${GLM_SHA}:local-token-probe.txt")"
assert_contains "$GLM_PROBE" "auth=placeholder" "no_token glm_local: worker carries the placeholder, not the endpoint token"
assert_contains "$GLM_PROBE" "xlane=nt-lane" "no_token glm_local: lane identity (x-lane) still reaches the worker"
NT_MF="$GLM_RUNS/local-nt-glm.manifest.json"
assert_file_exists "$NT_MF" "no_token glm_local manifest written"
# The manifest is re-serialized compact (JSON.stringify) once engine_preflight lands, so a
# space-sensitive grep would miss it; parse the JSON instead (sibling convention,
# dispatch-hetero-local-default.test.sh json_get). 01MA8JJ0F257SGTV9FGK9PT0Z8.
NT_MF_GT="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m.gateway_token??""))' "$NT_MF")"
assert_eq "no_token" "$NT_MF_GT" "no_token glm_local manifest records gateway_token no_token"
NT_GT="$(printf '%s' "$OUT" | node -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{let o={};try{o=JSON.parse(t.trim().split("\n").pop())}catch{}process.stdout.write(String(o.gateway_token||""))})')"
assert_eq "no_token" "$NT_GT" "no_token glm_local result records gateway_token no_token"
# The sentinel must not leak into the result, the manifest, or stderr.
NT_LEAK=""
printf '%s' "$OUT" | grep -F -q -- "$NT_SENTINEL" && NT_LEAK="${NT_LEAK} result"
grep -F -q -- "$NT_SENTINEL" "$NT_MF" && NT_LEAK="${NT_LEAK} manifest"
grep -F -q -- "$NT_SENTINEL" "$TEST_TMP/nt-glm.err" && NT_LEAK="${NT_LEAK} stderr"
assert_eq "$NT_LEAK" "" "no_token glm_local: the endpoint token value stays out of result, manifest and stderr"

# --- Negative control: qwen_local is no_token=false. The endpoint token is carried as before.
NL_RUNS="$TEST_TMP/runs-nl"; mkdir -p "$NL_RUNS"; chmod 700 "$NL_RUNS"
OUT="$(run_case feat/nl-qwen "$NL_RUNS" local-nl-qwen "$TEST_TMP/nl-expect" \
  AUTOPILOT_LANE=nl-lane \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$NL_SENTINEL" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT=plaintext-private \
  -- --endpoint qwen_local 2>"$TEST_TMP/nl-qwen.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (nl qwen): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/nl-qwen.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "no_token=false qwen_local dispatch exits 0"
NL_SHA="$(git -C "$SBX" rev-parse feat/nl-qwen)"
NL_PROBE="$(git -C "$SBX" show "${NL_SHA}:local-token-probe.txt")"
assert_contains "$NL_PROBE" "auth=endpoint-token" "no_token=false qwen_local: worker still carries the endpoint token"
NL_MF="$NL_RUNS/local-nl-qwen.manifest.json"
assert_file_exists "$NL_MF" "no_token=false qwen_local manifest written"
NL_MF_GT="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m.gateway_token??""))' "$NL_MF")"
assert_eq "endpoint" "$NL_MF_GT" "no_token=false qwen_local manifest records gateway_token endpoint"

assert_real_strike_store_untouched
finalize_test