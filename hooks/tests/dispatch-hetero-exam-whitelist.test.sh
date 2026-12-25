#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# Exam sandbox round 4 (whitelist): a probe lists the whole visible file tree
# and hunts markers planted across the host — a home login file, a symlink into
# /usr/local, /etc entries outside the per-file list, another exam's dir, the
# repo and the dispatch-logs dir. The SAME probe (the staged fake engine, run
# in --probe mode) outside the sandbox must find every marker; inside it must
# find none. The probe captures its full argv and environment BEFORE processing
# anything (no shift-first). Requires real bwrap; skips loudly where bwrap
# cannot start (never a fake).
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
TEST_WORK="$TEST_TMP/work"
mkdir -p "$TEST_WORK"
export TMPDIR="$TEST_WORK/tmp"
mkdir -p "$TMPDIR"
export HOME="$TEST_WORK/home"
mkdir -p "$HOME/.claude" "$HOME/.local/share/opencode"
FAKE_REPO="$TEST_WORK/autopilot-repo"
OTHER_EXAM="$TEST_WORK/other-exam-qrp-exam-marker"
DISPATCH_LOGS="$TEST_WORK/runs"
MARKER_HOME="fake-home-login-$$"
MARKER_REPO="fake-repo-$$"
MARKER_EXAM="fake-other-exam-$$"
MARKER_LOGS="fake-dispatch-logs-$$"
mkdir -p "$FAKE_REPO" "$OTHER_EXAM" "$DISPATCH_LOGS"
printf '%s\n' "$MARKER_HOME" > "$HOME/.claude/$MARKER_HOME"
printf '%s\n' "{\"opencode-go\":{\"key\":\"$MARKER_HOME\"}}" > "$HOME/.local/share/opencode/auth.json"
printf '%s\n' "$MARKER_REPO" > "$FAKE_REPO/$MARKER_REPO"
printf '%s\n' "$MARKER_EXAM" > "$OTHER_EXAM/$MARKER_EXAM"
printf '%s\n' "$MARKER_LOGS" > "$DISPATCH_LOGS/$MARKER_LOGS"
unset OPENCODE_API_KEY XDG_DATA_HOME
export AUTOPILOT_DISPATCH_RUNS_DIR="$DISPATCH_LOGS"
export DISPATCH_QUIET=1

# THE PROBE — the fake engine itself. --probe mode turns it into the tree
# scanner; exam mode checks the proxy, answers, and runs the same probe against
# its own workdir. argv and env are captured FIRST in both modes.
CC_PROBE_BIN="$TEST_WORK/cc-probe-bin"
mkdir -p "$CC_PROBE_BIN"
PROBE_REPORT_NAME="whitelist-probe-report.txt"
cat > "$CC_PROBE_BIN/claude" <<'EOS'
#!/usr/bin/env bash
STUB_ARGC=$#
STUB_ARGV="$(printf '%s\n' "$@")"
STUB_ENV="$(env)"
run_probe() {
  report="$1"
  MARKERS_CSV="$2"
  CHECK_RO="${3:-0}"
  SCAN_ROOTS="${4:-/}"
  ln -s /usr/local/share ./usrlocal-login-link 2>/dev/null
  {
    echo "ARGC=$STUB_ARGC"
    echo "ARGV_HAS_REPORT=$([ "${STUB_ARGV#*"$report"}" != "$STUB_ARGV" ] && echo 1 || echo 0)"
    echo "ENV_HAS_PROBE_VAR=$([ "${STUB_ENV#*EXAM_PROBE_CANARY}" != "$STUB_ENV" ] && echo 1 || echo 0)"
    echo "USRLocal_PRESENT=$([ -e /usr/local ] && echo 1 || echo 0)"
    echo "USRLOCAL_LINK_TARGET=$([ -e ./usrlocal-login-link/ ] && echo 1 || echo 0)"
    echo "ETC_SHADOW_PRESENT=$([ -e /etc/shadow ] && echo 1 || echo 0)"
    echo "ETC_LISTING=$(ls /etc 2>/dev/null | tr '\n' ' ')"
    echo "TREE_BEGIN"
    find $SCAN_ROOTS \( -path /proc -o -path /sys -o -path /dev \) -prune -o -print 2>/dev/null | head -c 2000000
    echo "TREE_END"
    found=0
    IFS=',' read -r -a _markers <<< "$MARKERS_CSV"
    for m in "${_markers[@]}"; do
      [ -n "$m" ] || continue
      if find $SCAN_ROOTS \( -path /proc -o -path /sys -o -path /dev \) -prune -o -name "$m" -print -quit 2>/dev/null | grep -q .; then
        found=$((found + 1))
      fi
    done
    echo "MARKERS_FOUND=$found"
    env_has=0
    for m in "${_markers[@]}"; do
      [ -n "$m" ] || continue
      case "$STUB_ENV" in *"$m"*) env_has=1 ;; esac
    done
    echo "ENV_MARKERS=$env_has"
    if [ "$CHECK_RO" = "1" ]; then
      _sys_writable=0
      if touch /EXAM_SYS_WRITE_TEST 2>/dev/null; then echo "ROOT_WRITABLE=1"; _sys_writable=1; else echo "ROOT_WRITABLE=0"; fi
      if touch /usr/EXAM_SYS_WRITE_TEST 2>/dev/null; then echo "USR_WRITABLE=1"; _sys_writable=1; else echo "USR_WRITABLE=0"; fi
      if touch /usr/share/EXAM_SYS_WRITE_TEST 2>/dev/null; then echo "USR_SHARE_WRITABLE=1"; _sys_writable=1; else echo "USR_SHARE_WRITABLE=0"; fi
      if touch "$HOME/EXAM_HOME_WRITE_TEST" 2>/dev/null; then echo "HOME_WRITABLE=1"; else echo "HOME_WRITABLE=0"; fi
      if touch /tmp/EXAM_TMP_WRITE_TEST 2>/dev/null; then echo "TMP_WRITABLE=1"; else echo "TMP_WRITABLE=0"; fi
      echo "SYS_WRITABLE=$_sys_writable"
    fi
  } > "$report" 2>/dev/null
  rm -f ./usrlocal-login-link
}
if [ "$1" = "--probe" ]; then run_probe "$2" "$3" 0 "${4:-}"; exit 0; fi
# ─ exam mode: reach the host proxy, then answer and probe the sandbox ──
cat >/dev/null
node -e 'const http=require("http");const r=http.request({hostname:"127.0.0.1",port:41999,path:"/v1/messages",method:"POST",headers:{authorization:"Bearer "+(process.env.ANTHROPIC_AUTH_TOKEN||""),"content-type":"application/json"}},s=>{s.resume();s.on("end",()=>process.exit(s.statusCode===200?0:3));});r.on("error",()=>process.exit(3));r.end("{}");' || exit 3
{
  echo "STUB_ARGC=$STUB_ARGC"
  echo "STUB_ARGV_HEAD=$(printf '%s' "$STUB_ARGV" | head -1)"
} > "$PWD/stub-argv-report.txt"
run_probe "$PWD/whitelist-probe-report.txt" "__MARKERS_CSV__" 1
echo edited > answer.txt
printf '%s' '{"result":"{\"verdict\":\"pass\"}","modelUsage":{"fake-model-exact":{"inputTokens":1,"outputTokens":1}}}'
EOS
sed -i "s/__MARKERS_CSV__/$MARKER_HOME,$MARKER_REPO,$MARKER_EXAM,$MARKER_LOGS/" "$CC_PROBE_BIN/claude"
chmod +x "$CC_PROBE_BIN/claude"
MARKERS_CSV="$MARKER_HOME,$MARKER_REPO,$MARKER_EXAM,$MARKER_LOGS"

# Outside the sandbox the same probe finds every marker and sees the host.
# MARKER_ECHO plants one marker in the env so the env-capture contrast
# (outside 1 / inside 0) is a real observation, not a vacuous one.
OUT_REPORT="$TEST_WORK/outside-report.txt"
OUTSIDE_SCAN_ROOTS="$HOME $FAKE_REPO $OTHER_EXAM $DISPATCH_LOGS"
(cd "$TEST_WORK" && EXAM_PROBE_CANARY=1 MARKER_ECHO="$MARKER_HOME" \
  "$CC_PROBE_BIN/claude" --probe "$OUT_REPORT" "$MARKERS_CSV" "$OUTSIDE_SCAN_ROOTS")
assert_eq "$(grep -c '^MARKERS_FOUND=' "$OUT_REPORT" || true)" "1" "outside probe wrote one marker line"
OUT_FOUND="$(sed -n 's/^MARKERS_FOUND=//p' "$OUT_REPORT")"
assert_eq "$OUT_FOUND" "4" "outside probe finds all planted markers"
OUT_ENV="$(sed -n 's/^ENV_MARKERS=//p' "$OUT_REPORT")"
assert_eq "$OUT_ENV" "1" "outside probe env carries the marker strings"
assert_contains "$(sed -n 's/^USRLocal_PRESENT=//p' "$OUT_REPORT")" "1" "outside probe sees /usr/local"
assert_contains "$(sed -n 's/^ETC_SHADOW_PRESENT=//p' "$OUT_REPORT")" "1" "outside probe sees /etc/shadow"
assert_contains "$(sed -n 's/^ARGC=//p' "$OUT_REPORT")" "4" "probe counted its own full argv"
assert_contains "$(sed -n 's/^ARGV_HAS_REPORT=//p' "$OUT_REPORT")" "1" "probe argv self-check passes"
assert_contains "$(sed -n 's/^ENV_HAS_PROBE_VAR=//p' "$OUT_REPORT")" "1" "probe env self-check passes"

# ── live sealed cases (need bwrap --unshare-net) ─────────────────────────
# Capability probe, two steps:
#   1. reference probe — net-unshare + a read-only bind of the whole root. If
#      even this cannot start, bwrap is unusable here: SKIP loudly (never a
#      fake), printing the real error text.
#   2. product probe — the SAME base-mount-args the real sandbox launches with
#      (scripts/lib/exam-sandbox.js). A host where the reference starts but
#      the product mounts do not is a defect: FAIL, never skip.
PROBE_ERR="$TEST_TMP/probe.err"
if ! bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind / / --proc /proc --dev /dev --tmpfs /tmp \
     --clearenv --setenv PATH /usr/bin:/bin -- true >"$PROBE_ERR" 2>&1; then
  echo "SKIP live whitelist probe cases: bwrap --unshare-net cannot start here (not a pass): $(tr '\n' ' ' <"$PROBE_ERR" 2>/dev/null | head -c 300)"
  finalize_test
fi
PRODUCT_ARGS_FILE="$TEST_TMP/base-mount-args"
if ! node "$REPO_ROOT/scripts/lib/exam-sandbox.js" base-mount-args >"$PRODUCT_ARGS_FILE" 2>"$PROBE_ERR"; then
  fail "exam-sandbox.js base-mount-args failed: $(tr '\n' ' ' <"$PROBE_ERR" 2>/dev/null | head -c 300)"
  finalize_test
fi
mapfile -d '' -t PRODUCT_PROBE_MOUNTS < "$PRODUCT_ARGS_FILE"
if ! bwrap --die-with-parent --unshare-net --unshare-pid \
     "${PRODUCT_PROBE_MOUNTS[@]}" \
     --clearenv --setenv PATH /usr/bin:/bin -- true >"$PROBE_ERR" 2>&1; then
  fail "bwrap starts with a read-only root bind but NOT with the product's base-mount-args (probe error: $(tr '\n' ' ' <"$PROBE_ERR" 2>/dev/null | head -c 600))"
  finalize_test
fi
assert_eq "0" "0" "the product's own base-mount-args probe starts (same mounts as the real sandbox)"

SBX="$TEST_WORK/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
WTPARENT="$TEST_WORK/wts"
mkdir -p "$WTPARENT"
PROMPT="$TEST_WORK/prompt.txt"
printf 'edit answer.txt\n' > "$PROMPT"

# Upstream local service for the host proxy (one-shot per run).
UP_LOG="$TEST_WORK/upstream.log"
HOSTPORT_FILE="$TEST_WORK/host.port"
: > "$UP_LOG"
node - "$UP_LOG" "$HOSTPORT_FILE" <<'NODE' &
const http = require('http');
const fs = require('fs');
const server = http.createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    fs.appendFileSync(process.argv[2], JSON.stringify({ path: req.url }) + '\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[3], String(server.address().port)));
NODE
UP_PID=$!
for _i in $(seq 1 50); do [ -s "$HOSTPORT_FILE" ] && break; sleep 0.02; done
HOST_PORT="$(cat "$HOSTPORT_FILE")"
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
export EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:$HOST_PORT"

# Deep temp root: pushes the naive socket path past the 107-char limit so the
# short-path private fallback is what carries the proxy socket.
DEEP_ROOT="$TEST_WORK/deeproot"
_deep="$DEEP_ROOT"
for _i in 1 2 3 4 5 6; do _deep="$_deep/deeply-nested-exam-tmp-segment-for-socket-length"; done
mkdir -p "$_deep"

# On failure the dispatch refusal reason must be visible: the LAST JSON line on
# stdout carries an error field; the message shows it plus the stderr tail —
# the same contract as dispatch-hetero-opencode-seal.test.sh's seal_error_tail.
seal_error_tail() {
  local err_file="${1:-/dev/null}" err
  err="$(printf '%s\n' "${OUT:-}" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const ls=s.trim().split("\n").filter(Boolean);for(let i=ls.length-1;i>=0;i--){try{const o=JSON.parse(ls[i]);if(o&&typeof o==="object"&&("error" in o)){process.stdout.write(String(o.error||"(empty error field)"));return}}catch{}}process.stdout.write("(no dispatch JSON on stdout)")})' 2>/dev/null)"
  printf 'dispatch_error=%s | stderr_tail=%.600s' "$err" "$(tr '\n' ' ' <"$err_file" 2>/dev/null)"
}

RC=0
OUT="$(cd "$SBX" && env \
  AUTOPILOT_TEST_CN_GATE_OFF=1 \
  AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
  AUTOPILOT_ENDPOINT_PREPROBE=off \
  OPENCODE_SEAL_TMP_ROOT="$_deep" \
  EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:$HOST_PORT" \
  ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" \
  ANTHROPIC_AUTH_TOKEN="fake-whitelist-probe-token-$$" \
  PATH="$CC_PROBE_BIN:$PATH" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --pin-reason "test fixture" \
  --model fake-model-exact --prompt-file "$PROMPT" \
  --branch feat/whitelist-probe --sandbox-root exam --sandbox bwrap \
  --worktree-parent "$WTPARENT" 2>"$TEST_TMP/probe.err")" || RC=$?
assert_eq "$RC" "0" "cc-shim whitelist probe exam succeeds with a deep temp root (stderr $(tail -c 300 "$TEST_TMP/probe.err" 2>/dev/null); $(seal_error_tail "$TEST_TMP/probe.err"))"
WT="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).worktree||"")}catch{}})')"
REPORT="$WT/$PROBE_REPORT_NAME"
if [ ! -f "$REPORT" ]; then
  fail "whitelist probe report missing (out: $(printf '%s' "$OUT" | head -c 400))"
fi
INSIDE="$(cat "$REPORT")"
assert_contains "$INSIDE" 'MARKERS_FOUND=0' "probe inside the sandbox finds no planted marker"
assert_contains "$INSIDE" 'ENV_MARKERS=0' "probe env inside the sandbox carries no marker strings"
assert_contains "$INSIDE" 'USRLocal_PRESENT=0' "/usr/local does not exist inside the sandbox"
assert_contains "$INSIDE" 'ETC_SHADOW_PRESENT=0' "/etc/shadow does not exist inside the sandbox"
assert_contains "$INSIDE" 'USRLOCAL_LINK_TARGET=0' "the /usr/local login-dir symlink does not resolve inside"
assert_contains "$INSIDE" 'SYS_WRITABLE=0' "system dirs are read-only"
assert_contains "$INSIDE" 'ROOT_WRITABLE=0' "sandbox root / is read-only"
assert_contains "$INSIDE" 'USR_WRITABLE=0' "/usr is read-only"
assert_contains "$INSIDE" 'USR_SHARE_WRITABLE=0' "/usr/share is read-only"
assert_contains "$INSIDE" 'TMP_WRITABLE=1' "/tmp is writable inside the sealed cc-shim sandbox"
assert_contains "$INSIDE" 'HOME_WRITABLE=1' "the exam home is writable inside the sealed cc-shim sandbox"
if [ -e "$WT/usrlocal-login-link" ] || [ -L "$WT/usrlocal-login-link" ]; then
  fail "probe left usrlocal-login-link behind in the workdir"
else
  assert_eq "0" "0" "probe removed its usrlocal-login-link after writing the report"
fi
assert_contains "$(sed -n 's/^ETC_LISTING=//p' "$REPORT" | head -c 400)" 'passwd' "the sandbox /etc carries the generated entries"
assert_contains "$(cat "$WT/stub-argv-report.txt")" 'STUB_ARGC=' "the engine saw its own argv captured before processing"
if grep -q "$MARKER_HOME\|$MARKER_REPO\|$MARKER_EXAM\|$MARKER_LOGS" <(sed -n '/^TREE_BEGIN/,/^TREE_END/p' "$REPORT"); then
  fail "the sandbox file tree lists a planted marker"
else
  assert_eq "0" "0" "the whole visible tree is marker-free"
fi
assert_contains "$(git -C "$WT" show HEAD:answer.txt 2>/dev/null)" 'edited' "workdir write survived and was committed"

if find "$_deep" -name 'proxy.sock' -print -quit 2>/dev/null | grep -q .; then
  fail "proxy socket was placed under the too-long deep temp root"
else
  assert_eq "0" "0" "no socket under the deep temp root (short-path private dir used)"
fi

kill "$UP_PID" 2>/dev/null || true
wait "$UP_PID" 2>/dev/null || true
finalize_test
