#!/usr/bin/env bash
# Re-exec sites must release this process's own ticket lock before exec. flock lives on
# the open descriptor, so without the release the re-exec opens the same lock file,
# loses flock -n to its predecessor's inherited descriptor, and exits lane_busy.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH REVIEW_LOOP_CONFIG_OVERRIDE \
  AUTOPILOT_QUALIFICATION_OVERRIDE AUTOPILOT_HETERO_FELL_BACK AUTOPILOT_HETERO_FELL_BACK_JSON \
  AUTOPILOT_ALLOW_CLOUD_FALLBACK AUTOPILOT_PACE_FILE ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN \
  ANTHROPIC_API_KEY LOCAL_BUSY_REDISPATCH AUTOPILOT_RESUME_REDISPATCH AUTOPILOT_RESUME_COUNT \
  AUTOPILOT_RESUMED_FROM_RUN 2>/dev/null || true

export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_PREPROBE=on
export AUTOPILOT_PACE_FILE="$TEST_TMP/no-pace.json"
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/no-qualified.json"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_DATA_CLASS_LANE_MODE=off
export AUTOPILOT_GROK_PROBE=off
export AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_HETERO_SAMPLE_S=1
export AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_EMPTY_GRACE_MS=200
export AUTOPILOT_STABLE_POLLS=1
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_LOCAL_SLOT_RR_FILE="$TEST_TMP/local-slot-rr.json"
: > "$AUTOPILOT_ENDPOINTS_ENV"; chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

# One local HTTP stub: /models 503 (pre-probe busy) and a granting lease endpoint.
SRV_PORT_FILE="$TEST_TMP/srv.port"
node - "$SRV_PORT_FILE" <<'NODE' >/dev/null 2>&1 &
const http = require('http'), fs = require('fs');
const [portFile] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  const chunks=[]; req.on('data', c=>chunks.push(c)); req.on('end', ()=>{
    if (req.method === 'GET' && req.url === '/v1/models') { res.writeHead(503, {'content-type':'application/json','retry-after':'1'}); res.end('{"error":"busy"}'); return; }
    if (req.method === 'POST' && req.url === '/v1/local/lease') { res.writeHead(201, {'content-type':'application/json'}); res.end(JSON.stringify({lease_id:'test-lease-id',ttl_s:180})); return; }
    if (req.method === 'POST' && req.url.endsWith('/heartbeat')) { res.writeHead(200); res.end('{}'); return; }
    if (req.method === 'POST' && req.url === '/v1/messages/count_tokens') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({input_tokens:1})); return; }
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    res.writeHead(404); res.end();
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
NODE
SRV_PID=$!
cleanup_reexec_test() {
  [ "$BASHPID" = "${__TEST_TOP_BASHPID:-}" ] || return 0
  kill "$SRV_PID" 2>/dev/null || true
  wait "$SRV_PID" 2>/dev/null || true
  cleanup_test_tmp
}
trap cleanup_reexec_test EXIT
for _ in $(seq 1 50); do [ -s "$SRV_PORT_FILE" ] && break; sleep 0.1; done
SRV_PORT="$(cat "$SRV_PORT_FILE")"
[ -n "$SRV_PORT" ] || fail "fake endpoint server did not start"
export AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:${SRV_PORT}"
export AUTOPILOT_ENDPOINT_GPU1_TOKEN="fake-token-not-real"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:${SRV_PORT}"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake-token-not-real"
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:${SRV_PORT}"
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN="fake-token-not-real"
export AUTOPILOT_LOCAL_SLOTS_CMD='printf %s '"'"'{"free":1,"draining":false}'"'"''

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nTask-Class: simple-script\nedit edited.txt\n' > "$PROMPT"
BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
GROK_ARGV_LOG="$TEST_TMP/grok.argv"
AGY_ARGV_LOG="$TEST_TMP/agy.argv"
CFG_FB="$TEST_TMP/cfg-fb.md"
printf -- '- on_engine_unavailable: cloud-fallback\n- cloud_fallback_rung: gemini-4-carbon-high/high@agy\n' > "$CFG_FB"

cat > "$BINDIR/grok" <<'EOS'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then echo "grok-cli 0.2.111 (test stub)"; exit 0; fi
printf '%s\n' "$*" >> "__GROK_ARGV_LOG__"
printf 'edited\n' >> edited.txt
EOS
cat > "$BINDIR/agy" <<'EOS'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "__AGY_ARGV_LOG__"
printf 'edited\n' >> edited.txt
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
exit 0
EOS
chmod +x "$BINDIR/grok" "$BINDIR/agy"
sed -i "s#__GROK_ARGV_LOG__#$GROK_ARGV_LOG#; s#__AGY_ARGV_LOG__#$AGY_ARGV_LOG#" "$BINDIR/grok" "$BINDIR/agy"
cat > "$BINDIR/bwrap" <<'BWRAP_SHIM'
#!/usr/bin/env bash
workdir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ro-bind|--ro-bind-try|--bind|--dev-bind|--rbind|--setenv|--symlink)
      case "$1" in --setenv) export "$2=$3" ;; esac
      shift 3 ;;
    --dev|--proc|--tmpfs) shift 2 ;;
    --chdir) workdir="$2"; shift 2 ;;
    --unsetenv|--perms) shift 2 ;;
    --die-with-parent|--new-session) shift 1 ;;
    --) shift 1; break ;;
    -*) shift 1 ;;
    *) break ;;
  esac
done
if [ -n "$workdir" ]; then cd "$workdir" || exit 9; fi
exec "$@"
BWRAP_SHIM
chmod +x "$BINDIR/bwrap"
make_agy_stub_versioned "$BINDIR/agy"
STUB_GROK="$BINDIR/grok"

json_status() {
  node -e '
const s = require("fs").readFileSync(process.argv[1], "utf8");
let best = "";
for (const line of s.split("\n")) {
  const t = line.trim();
  if (!t.startsWith("{")) continue;
  try { const o = JSON.parse(t); if (o && typeof o === "object" && typeof o.status === "string") best = o.status; } catch {}
}
process.stdout.write(best);
' "$1"
}

# (1) pre-probe busy retreat (hetero_endpoint_cloud_fallback): explicit endpoint/runner.
: > "$GROK_ARGV_LOG"; : > "$AGY_ARGV_LOG"
RUNS="$TEST_TMP/runs-preprobe"; mkdir -p "$RUNS"
(cd "$SBX" && timeout 90 env PATH="$BINDIR:$PATH" REVIEW_LOOP_CONFIG_OVERRIDE="$CFG_FB" \
  AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --allow-cloud-fallback \
  --runner cc-shim --model mini --effort high --endpoint gpu1 --sandbox off \
  --branch feat/reexec-preprobe --prompt-file "$PROMPT" --context-window off --scaffold-tier off --skill-mode off \
  --grok-bin "$STUB_GROK" >"$TEST_TMP/preprobe.out" 2>"$TEST_TMP/preprobe.err") || true
assert_eq "$(json_status "$TEST_TMP/preprobe.out")" "committed" "(1) pre-probe busy re-exec reaches the second engine (err=$(tail -c 400 "$TEST_TMP/preprobe.err"))"
assert_contains "$(cat "$TEST_TMP/preprobe.out")" "actual_engine:" "(1) pre-probe retreat announces the second engine"
assert_not_contains "$(cat "$TEST_TMP/preprobe.out")" "lane_busy" "(1) pre-probe re-exec must not answer lane_busy to itself"
[ -s "$AGY_ARGV_LOG" ] || fail "(1) the second engine (agy) never ran"

# (2) busy-at-run / local default (redispatch_cloud_default_busy): no seat flags, only env opt-in.
: > "$GROK_ARGV_LOG"; : > "$AGY_ARGV_LOG"
RUNS="$TEST_TMP/runs-busy"; mkdir -p "$RUNS"
(cd "$SBX" && timeout 90 env PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  AUTOPILOT_ALLOW_CLOUD_FALLBACK=1 \
  "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
  --branch feat/reexec-busy --prompt-file "$PROMPT" --context-window off --scaffold-tier off --skill-mode off \
  --grok-bin "$STUB_GROK" >"$TEST_TMP/busy.out" 2>"$TEST_TMP/busy.err") || true
assert_contains "$(cat "$TEST_TMP/busy.out")" "actual_engine: grok/grok-4.7" "(2) implicit local busy re-dispatches to grok (err=$(tail -c 400 "$TEST_TMP/busy.err"))"
assert_eq "$(json_status "$TEST_TMP/busy.out")" "committed" "(2) implicit local busy re-exec reaches the second engine (err=$(tail -c 400 "$TEST_TMP/busy.err"))"
assert_not_contains "$(cat "$TEST_TMP/busy.out")" "lane_busy" "(2) busy-at-run re-exec must not answer lane_busy to itself"
[ -s "$GROK_ARGV_LOG" ] || fail "(2) the second engine (grok) never ran"

# (3) timeout resume (maybe_resume_on_timeout) with a resolved ticket lock held by the first attempt.
RESUME_STUB="$BINDIR/grok-resume"
cat > "$RESUME_STUB" <<'EOS'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then echo "grok-cli 0.2.111 (test stub)"; exit 0; fi
n="$(git rev-list --count HEAD 2>/dev/null || echo 0)"
if [ "$n" -le 1 ]; then
  printf 'partial\n' > partial.txt
  git add partial.txt
  git -c user.email=t@t -c user.name=t commit -q -m candidate
  sleep 300
else
  printf 'resumed\n' > deliverable.txt
fi
EOS
chmod +x "$RESUME_STUB"
RUNS="$TEST_TMP/runs-resume"; mkdir -p "$RUNS"
(cd "$SBX" && timeout 90 env PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --resume-on-timeout \
  --runner grok --pin-reason "test fixture" --model grok-4.5 --effort low \
  --grok-bin "$RESUME_STUB" \
  --branch feat/reexec-resume --prompt-file "$PROMPT" \
  --timeout 4s --idle-timeout 1s --commit-quiet-secs 0 \
  --context-window off --scaffold-tier off --skill-mode off \
  >"$TEST_TMP/resume.out" 2>"$TEST_TMP/resume.err") || true
assert_not_contains "$(cat "$TEST_TMP/resume.out")" "lane_busy" "(3) timeout resume must not answer lane_busy to itself"
assert_eq "$(json_status "$TEST_TMP/resume.out")" "committed" "(3) timeout resume finishes on the second engine (err=$(tail -c 400 "$TEST_TMP/resume.err"))"
assert_contains "$(grep -a '^{' "$TEST_TMP/resume.out" | tail -n 1)" '"resume_count": 1' "(3) the final result is the resumed attempt"

finalize_test
