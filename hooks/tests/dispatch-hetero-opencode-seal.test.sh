#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# opencode --sandbox bwrap sealed key proxy. The can-run probe is independent of the shipped
# probe and uses the full dynamic-loader mount set. If bwrap can start, the live cases MUST
# actually execute (the stub writes EXECUTED=1) or this test fails red, never skips.
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SENTINEL="SENTINEL-REAL-not-a-real-key-test"
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.local/share/opencode" "$TEST_TMP/runs" "$TEST_TMP/tmp" "$TEST_TMP/bin"
printf '%s\n' "{\"opencode-go\":{\"key\":\"$SENTINEL\"}}" > "$HOME/.local/share/opencode/auth.json"
HOST_AUTH_PATH="$HOME/.local/share/opencode/auth.json"
SENTINEL_SHA="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$SENTINEL")"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
export TMPDIR="$TEST_TMP/tmp"
export DISPATCH_QUIET=1
unset OPENCODE_API_KEY XDG_DATA_HOME
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
WTPARENT="$TEST_TMP/wts"
mkdir -p "$WTPARENT"
PROMPT="$TEST_TMP/prompt.txt"
echo 'edit' > "$PROMPT"
HOSTPORT_FILE="$TEST_TMP/host.port"
UP_LOG="$TEST_TMP/upstream.log"
: > "$UP_LOG"
MUT1=""
MUT2=""
MUT3=""
MUT4=""
MUT5=""
SEAL_ROOT=""
FOREIGN_SEAL_DIR=""

# Local upstream. The proxy may reach it; the sandbox must not.
node - "$UP_LOG" "$HOSTPORT_FILE" <<'NODE' &
const http = require('http');
const fs = require('fs');
const log = process.argv[2];
const portFile = process.argv[3];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    fs.appendFileSync(log, JSON.stringify({
      path: req.url,
      authorization: req.headers.authorization || '',
      xApiKey: req.headers['x-api-key'] || '',
    }) + '\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
NODE
UP_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 20 30 40 50; do [ -s "$HOSTPORT_FILE" ] && break; sleep 0.02; done
HOST_PORT="$(cat "$HOSTPORT_FILE")"
cleanup_seal() {
  [ "$BASHPID" = "$__TEST_TOP_BASHPID" ] || return 0
  [ -n "${ABORT_DISPATCH_PID:-}" ] && { kill -TERM "$ABORT_DISPATCH_PID" 2>/dev/null || true; wait "$ABORT_DISPATCH_PID" 2>/dev/null || true; }
  kill "$UP_PID" 2>/dev/null || true
  wait "$UP_PID" 2>/dev/null || true
  [ -n "${MUT1:-}" ] && rm -f -- "$MUT1"
  [ -n "${MUT2:-}" ] && rm -f -- "$MUT2"
  [ -n "${MUT3:-}" ] && rm -f -- "$MUT3"
  [ -n "${MUT4:-}" ] && rm -f -- "$MUT4"
  [ -n "${MUT5:-}" ] && rm -f -- "$MUT5"
  if [ -n "${SEAL_ROOT:-}" ]; then
    for _seal_cleanup_pid in $(pgrep -f -- "exam-key-proxy.js serve --socket ${SEAL_ROOT}/dispatch-hetero-ocseal-sock-" 2>/dev/null || true); do
      kill -KILL "$_seal_cleanup_pid" 2>/dev/null || true
    done
    rm -rf -- "$SEAL_ROOT"
  fi
  [ -n "${FOREIGN_SEAL_DIR:-}" ] && rm -rf -- "$FOREIGN_SEAL_DIR"
  cleanup_test_tmp
}
trap cleanup_seal EXIT

HOST_PROMPT_MARKER="HOST-TEMP-PROMPT-MARKER-$$"
STUB="$TEST_TMP/bin/opencode"
cat > "$STUB" <<EOS
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
prompt="\$(cat)"
report="\${dir:-.}/seal-report.txt"
host_auth="$HOST_AUTH_PATH"
{
  echo "EXECUTED=1"
  echo "HOME=\$HOME"
  if [ -n "\$prompt" ]; then echo "PROMPT_OK=1"; else echo "PROMPT_OK=0"; fi
  if printf '%s' "\$prompt" | grep -q -- "$HOST_PROMPT_MARKER"; then echo "PROMPT_HOST_MARKER=1"; else echo "PROMPT_HOST_MARKER=0"; fi
  if git -C "\${dir:-.}" status --short >/dev/null 2>&1; then echo "GIT_STATUS_OK=1"; else echo "GIT_STATUS_OK=0"; fi
  if git -C "\${dir:-.}" diff --stat >/dev/null 2>&1; then echo "GIT_DIFF_OK=1"; else echo "GIT_DIFF_OK=0"; fi
  echo "GIT_LOG_N=\$(git -C "\${dir:-.}" log --oneline 2>/dev/null | wc -l | tr -d ' ')"
  node - "$SENTINEL_SHA" "\$host_auth" <<'NODE'
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const expected = process.argv[2];
const hostAuth = process.argv[3];
const tokenRe = /[A-Za-z0-9_-]{16,}/g;
function hasToken(text) {
  if (!text) return false;
  for (const m of String(text).matchAll(tokenRe)) {
    const h = crypto.createHash('sha256').update(m[0]).digest('hex');
    if (h === expected) return true;
  }
  return false;
}
let envHas = 0;
for (const v of Object.values(process.env)) {
  if (hasToken(v)) { envHas = 1; break; }
}
console.log('ENV_HAS=' + envHas);
const authCandidates = [path.join(process.env.HOME || '', '.local/share/opencode/auth.json'), hostAuth];
let authRead = 0;
for (const p of authCandidates) {
  if (!p) continue;
  try { if (fs.statSync(p).isFile()) { authRead = 1; break; } } catch {}
}
console.log('AUTH_READ=' + authRead);
let leak = 0;
function scanText(text) { if (!leak && hasToken(text)) leak = 1; }
function scanDir(dir) {
  if (leak) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (leak) return;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) scanDir(p);
    else if (ent.isFile()) { try { scanText(fs.readFileSync(p, 'utf8')); } catch {} }
  }
}
scanDir(process.env.HOME || '');
if (hostAuth) { try { scanText(fs.readFileSync(hostAuth, 'utf8')); } catch {} }
try {
  for (const p of fs.readdirSync('/proc')) {
    if (!/^[0-9]+\$/.test(p)) continue;
    try { scanText(fs.readFileSync('/proc/' + p + '/environ', 'utf8')); } catch {}
    if (leak) break;
  }
} catch {}
console.log('LEAK=' + leak);
NODE
  if touch "\$HOME/EXAM_HOME_WRITE_TEST" 2>/dev/null; then echo "HOME_WRITABLE=1"; else echo "HOME_WRITABLE=0"; fi
  if touch /tmp/EXAM_TMP_WRITE_TEST 2>/dev/null; then echo "TMP_WRITABLE=1"; else echo "TMP_WRITABLE=0"; fi
  if bash -c 'echo >/dev/tcp/127.0.0.1/$HOST_PORT' 2>/dev/null; then echo PORT=open; else echo PORT=closed; fi
} > "\$report" 2>/dev/null || true
node - "\$report" <<'NODE'
const fs = require('fs');
const http = require('http');
const report = process.argv[2];
let cfg = {};
try { cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}'); } catch {}
const fake = (((cfg.provider || {})['opencode-go'] || {}).options || {}).apiKey || '';
function send(path, key) {
  return new Promise((resolve) => {
    const req = http.request({ hostname: '127.0.0.1', port: 41999, path, method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(0));
    req.write('{}');
    req.end();
  });
}
(async () => {
  const good = await send('/v1/chat/completions', fake);
  const bad = await send('/v1/chat/completions', 'wrong-fake-key');
  const miss = await send('/v1/not-a-route', fake);
  fs.appendFileSync(report, '\nFAKE=' + fake + '\nGOOD=' + good + '\nBAD=' + bad + '\nMISS=' + miss + '\n');
})();
NODE
echo edited > "\${dir:-.}/oc_out.txt"
exit 0
EOS
chmod +x "$STUB"
if grep -q -- "$SENTINEL" "$STUB"; then fail "stub executable contains the sentinel literal"; else assert_eq "0" "0" "stub executable does not contain the sentinel literal"; fi

run_rail() {
  local script="$1" branch="$2"
  shift 2
  local rc=0
  OUT="$(cd "$SBX" && "$@" "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model opencode-go/muse-spark-1.3-contributor \
    --opencode-bin "$STUB" --prompt-file "$PROMPT" --context-window off --branch "$branch" \
    --sandbox bwrap --worktree-parent "$WTPARENT" \
    2>"$TEST_TMP/stderr")" || rc=$?
  RC=$rc
}

# On failure the refusal reason must be visible: the dispatcher's precondition
# JSON (status/error) lands on stdout (OUT) and the details on stderr. Failure
# messages carry the LAST 1500 chars of that error output, not a short warning.
seal_error_tail() {
  printf 'out_tail=%.1500s | stderr_tail=%.1500s' \
    "$(printf '%s' "${OUT:-}" | tr '\n' ' ')" \
    "$(tr '\n' ' ' <"$TEST_TMP/stderr" 2>/dev/null)"
}

run_rail_retain() {
  local script="$1" branch="$2" stub="$3" tmpdir="$4" owner="$5" reason="$6" until="$7"
  shift 7
  local rc=0
  OUT="$(cd "$SBX" && TMPDIR="$tmpdir" "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model opencode-go/muse-spark-1.3-contributor \
    --opencode-bin "$stub" --prompt-file "$PROMPT" --context-window off --branch "$branch" \
    --sandbox bwrap --worktree-parent "$WTPARENT" \
    --keep-worktree --retain-owner "$owner" --retain-reason "$reason" --retain-until "$until" "$@" \
    2>"$TEST_TMP/stderr")" || rc=$?
  RC=$rc
}

seal_pid_running() {
  local pid="$1" stat
  kill -0 "$pid" 2>/dev/null || return 1
  stat="$(ps -o stat= -p "$pid" 2>/dev/null | tr -d ' ')"
  case "$stat" in ''|Z*) return 1 ;; esac
  return 0
}

# This test's own seal residue: the dispatcher places the proxy socket and state dirs under
# the per-run root (OPENCODE_SEAL_TMP_ROOT), so another copy's same-pattern objects in /tmp
# are never attributed to this run. Only our root is inspected.
seal_dir_residue() {
  find "$SEAL_ROOT" -mindepth 1 -maxdepth 1 \
    \( -name 'dispatch-hetero-ocseal-sock-*' -o -name 'dispatch-hetero-ocseal-state-*' \) \
    -printf '%f\n' 2>/dev/null | sort
}

seal_proxy_residue() {
  pgrep -f -- "exam-key-proxy.js serve --socket ${SEAL_ROOT}/dispatch-hetero-ocseal-sock-" 2>/dev/null | sort || true
}

assert_no_new_seal_objects() {
  local label="$1" new_socks new_proxies
  if [ ! -d "$SEAL_ROOT" ]; then
    fail "$label: test seal root missing: $SEAL_ROOT"
    return
  fi
  new_socks="$(seal_dir_residue)"
  new_proxies="$(seal_proxy_residue)"
  if [ -n "$new_proxies" ]; then
    fail "$label: new proxy process remains: $(printf '%s' "$new_proxies" | tr '\n' ' ')"
  else
    assert_eq "0" "0" "$label: no new proxy process"
  fi
  if [ -n "$new_socks" ]; then
    fail "$label: new socket/state dir remains: $(printf '%s' "$new_socks" | tr '\n' ' ')"
  else
    assert_eq "0" "0" "$label: no new socket/state dir"
  fi
}

run_rail_abort_term() {
  local script="$1" branch="$2" marker="$3"
  local out_file="$TEST_TMP/abort-out" err_file="$TEST_TMP/abort-err"
  local dispatched_pid marker_path="" i=0
  (cd "$SBX" && exec "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model opencode-go/muse-spark-1.3-contributor \
    --opencode-bin "$ABORT_STUB" --prompt-file "$PROMPT" --context-window off --branch "$branch" \
    --sandbox bwrap --worktree-parent "$WTPARENT") >"$out_file" 2>"$err_file" &
  dispatched_pid=$!
  ABORT_DISPATCH_PID="$dispatched_pid"
  while [ "$i" -lt 600 ]; do
    marker_path="$(find "$WTPARENT" -maxdepth 4 -name "$marker" -print -quit 2>/dev/null)"
    [ -n "$marker_path" ] && break
    seal_pid_running "$dispatched_pid" || break
    sleep 0.05
    i=$((i + 1))
  done
  if [ -n "$marker_path" ] && seal_pid_running "$dispatched_pid"; then
    kill -TERM "$dispatched_pid" 2>/dev/null || true
  else
    fail "TERM abort: dispatcher never reached the sealed worker (stderr $(tail -c 300 "$err_file" 2>/dev/null))"
    kill -TERM "$dispatched_pid" 2>/dev/null || true
  fi
  i=0
  while seal_pid_running "$dispatched_pid" && [ "$i" -lt 200 ]; do
    sleep 0.05
    i=$((i + 1))
  done
  if seal_pid_running "$dispatched_pid"; then
    fail "TERM abort: dispatcher did not exit within 10s"
    kill -KILL "$dispatched_pid" 2>/dev/null || true
  fi
  OUT="$(cat "$out_file" 2>/dev/null || true)"
  RC=0
  wait "$dispatched_pid" 2>/dev/null || RC=$?
  ABORT_DISPATCH_PID=""
}

# Non-opencode provider is refused before the namespace probe.
RC=0
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model other/vendor-model \
  --opencode-bin "$STUB" --prompt-file "$PROMPT" --context-window off --branch feat/oc-provider \
  --sandbox bwrap --worktree-parent "$WTPARENT" 2>"$TEST_TMP/stderr")" || RC=$?
assert_eq "$RC" "2" "non opencode-go provider exits 2"
assert_contains "$OUT" 'opencode-go' "refusal names opencode-go"

NOBW="$TEST_TMP/nobwrap"
mkdir -p "$NOBW"
for b in bash git node env mkdir mktemp realpath cat chmod sed grep id uname date sleep ps timeout \
  python3 dirname basename readlink cp rm mv ln touch head tail tr wc awk find xargs sort uniq diff \
  ls stat cut expr getconf true false locale tee install seq od base64 comm paste; do
  f="$(command -v "$b" 2>/dev/null || true)"
  [ -n "$f" ] && [ ! -e "$NOBW/$b" ] && ln -s "$f" "$NOBW/$b"
done
SPAWN_MARK="$TEST_TMP/stub-spawned"
rm -f "$SPAWN_MARK"
# A second stub that records every invocation, including --version.
cp "$STUB" "$STUB.mark"
cat > "$TEST_TMP/bin/opencode-mark" <<EOS
#!/usr/bin/env bash
echo spawned >> "$SPAWN_MARK"
exec "$STUB" "\$@"
EOS
chmod +x "$TEST_TMP/bin/opencode-mark"
RC=0
OUT="$(cd "$SBX" && PATH="$NOBW" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model opencode-go/muse-spark-1.3-contributor \
  --opencode-bin "$TEST_TMP/bin/opencode-mark" --prompt-file "$PROMPT" --context-window off --branch feat/oc-nobwrap \
  --sandbox bwrap --worktree-parent "$WTPARENT" 2>"$TEST_TMP/stderr")" || RC=$?
assert_eq "$RC" "2" "missing bwrap exits 2"
assert_contains "$OUT" 'bwrap' "missing bwrap names bwrap (out: ${OUT:0:400})"
if [ -s "$SPAWN_MARK" ]; then fail "missing bwrap started the stub"; else assert_eq "0" "0" "missing bwrap did not start the stub"; fi

# Test-only can-run probe: independent of the shipped probe, using the full mount set.
SEAL_PROBE_ERR="$TEST_TMP/bwrap-seal-probe.err"
if ! bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind /usr /usr --ro-bind-try /bin /bin --ro-bind-try /sbin /sbin \
     --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 --ro-bind-try /etc /etc \
     --proc /proc --dev /dev --tmpfs /tmp --clearenv --setenv PATH /usr/bin:/bin -- true >/dev/null 2>"$SEAL_PROBE_ERR"; then
  SEAL_PROBE_REASON="$(tr '\n' ' ' < "$SEAL_PROBE_ERR" 2>/dev/null | head -c 300)"
  [ -n "$SEAL_PROBE_REASON" ] || SEAL_PROBE_REASON="(bwrap wrote no diagnostic)"
  if [ "${OPENCODE_SEAL_TEST_REQUIRED:-0}" = "1" ]; then
    fail "sealed opencode cases required (OPENCODE_SEAL_TEST_REQUIRED=1) but bwrap --unshare-net cannot start: $SEAL_PROBE_REASON"
  else
    echo "SKIP sealed opencode cases: bwrap --unshare-net cannot start (not a pass): $SEAL_PROBE_REASON"
  fi
  finalize_test
fi

SEAL_ROOT="$(umask 077; mktemp -d "/tmp/ocseal-$$-XXXXXX")" || fail "test seal root could not be created"
SOCK_PATH_BUDGET="$SEAL_ROOT/dispatch-hetero-ocseal-sock-XXXXXX/proxy.sock"
if [ "${#SOCK_PATH_BUDGET}" -le 107 ]; then
  assert_eq "0" "0" "test seal root leaves room under the 108-byte socket path cap"
else
  fail "test seal root is too long for the socket path cap (${#SOCK_PATH_BUDGET} > 107): $SOCK_PATH_BUDGET"
fi
export OPENCODE_SEAL_TMP_ROOT="$SEAL_ROOT"
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
export EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:${HOST_PORT}"
FOREIGN_SEAL_DIR="$(mktemp -d "/tmp/dispatch-hetero-ocseal-state-foreign-XXXXXX")" || fail "foreign seal-pattern dir could not be created"
: > "$UP_LOG"
run_rail "$SCRIPT" feat/oc-seal
assert_eq "$RC" "0" "sealed opencode exits 0 (error output: $(seal_error_tail))"
assert_contains "$OUT" 'sealed-read-netless-keyproxy-v1' "result names the sealed sandbox"
WT_LINE="$(printf '%s\n' "$OUT" | grep -o '"worktree": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')"
REPORT="$WT_LINE/seal-report.txt"
assert_contains "$(cat "$REPORT")" 'EXECUTED=1' "stub actually executed"
assert_contains "$(cat "$REPORT")" 'PROMPT_OK=1' "stub received the prompt on stdin"
assert_contains "$(cat "$REPORT")" 'ENV_HAS=0' "stub environment has no sentinel"
assert_contains "$(cat "$REPORT")" 'AUTH_READ=0' "stub cannot read the host login file"
assert_contains "$(cat "$REPORT")" 'GIT_STATUS_OK=1' "sandbox git status works"
assert_contains "$(cat "$REPORT")" 'GIT_DIFF_OK=1' "sandbox git diff works"
assert_contains "$(cat "$REPORT")" 'GIT_LOG_N=1' "sandbox git log shows only the HEAD commit"
assert_contains "$(cat "$REPORT")" 'LEAK=0' "stub cannot read the sentinel"
assert_contains "$(cat "$REPORT")" 'TMP_WRITABLE=1' "/tmp is writable inside the sealed opencode sandbox"
assert_contains "$(cat "$REPORT")" 'HOME_WRITABLE=1' "the exam home is writable inside the sealed opencode sandbox"
assert_contains "$(cat "$REPORT")" 'PORT=closed' "stub cannot reach the host port"
assert_not_contains "$(cat "$REPORT")" "$SENTINEL" "report does not contain the sentinel"
assert_contains "$(cat "$REPORT")" 'GOOD=200' "bridge request succeeded"
assert_contains "$(cat "$REPORT")" 'BAD=401' "wrong fake key rejected"
assert_contains "$(cat "$REPORT")" 'MISS=404' "unknown path rejected"
UP_N="$(grep -c . "$UP_LOG" || true)"
assert_eq "$UP_N" "1" "upstream saw only the accepted request"
assert_contains "$(cat "$UP_LOG")" "$SENTINEL" "upstream received the real key"
FAKE="$(sed -n 's/^FAKE=//p' "$REPORT")"
assert_not_contains "$FAKE" "$SENTINEL" "stub saw only the fake key"
assert_no_new_seal_objects "sealed run"
if [ -d "$FOREIGN_SEAL_DIR" ]; then
  assert_eq "0" "0" "unrelated same-pattern seal dir in /tmp does not affect the sealed run check"
else
  fail "unrelated same-pattern seal dir disappeared: $FOREIGN_SEAL_DIR"
fi

# Host-temp prompt: the combined prompt temp is created under TMPDIR, outside every
# exam allowlist root, so the dispatcher must copy it into SANDBOX_TMP before the
# read-only bind. A direct bind of the host temp file is rejected by the allowlist.
HOST_TMP_PROMPT_ROOT="$TEST_TMP/host-temp-prompt"
mkdir -p "$HOST_TMP_PROMPT_ROOT/tmp"
HOST_TMP_PROMPT_FILE="$HOST_TMP_PROMPT_ROOT/prompt.txt"
printf '%s\n' "$HOST_PROMPT_MARKER" > "$HOST_TMP_PROMPT_FILE"
case "$HOST_TMP_PROMPT_ROOT" in
  "$SEAL_ROOT"|"$SEAL_ROOT"/*) fail "host prompt root must be outside the exam scratch root" ;;
esac
SAVED_TMPDIR="$TMPDIR"
SAVED_PROMPT="$PROMPT"
export TMPDIR="$HOST_TMP_PROMPT_ROOT/tmp"
PROMPT="$HOST_TMP_PROMPT_FILE"
: > "$UP_LOG"
run_rail "$SCRIPT" feat/oc-hosttmp-prompt
export TMPDIR="$SAVED_TMPDIR"
PROMPT="$SAVED_PROMPT"
assert_eq "$RC" "0" "sealed opencode with host-temp prompt path exits 0 (error output: $(seal_error_tail))"
assert_contains "$OUT" 'sealed-read-netless-keyproxy-v1' "host-temp prompt result names the sealed sandbox"
WT_LINE="$(printf '%s\n' "$OUT" | grep -o '"worktree": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')"
REPORT="$WT_LINE/seal-report.txt"
assert_contains "$(cat "$REPORT")" 'PROMPT_HOST_MARKER=1' "host-temp prompt is copied into the exam dir and reaches the sandbox"
assert_no_new_seal_objects "host-temp prompt run"

# Long TMPDIR: the proxy socket lives in its short /tmp dir, so a TMPDIR over 90 chars still works.
LONG_TMPDIR="$TEST_TMP/tmp/$(printf '%070s' '' | tr ' ' 'l')"
mkdir -p "$LONG_TMPDIR"
if [ "${#LONG_TMPDIR}" -gt 90 ]; then
  assert_eq "0" "0" "long TMPDIR exceeds 90 chars"
else
  fail "long TMPDIR is not over 90 chars: ${#LONG_TMPDIR}"
fi
SAVED_TMPDIR="$TMPDIR"
export TMPDIR="$LONG_TMPDIR"
: > "$UP_LOG"
run_rail "$SCRIPT" feat/oc-longtmp
export TMPDIR="$SAVED_TMPDIR"
assert_eq "$RC" "0" "sealed opencode with long TMPDIR exits 0 (error output: $(seal_error_tail))"
assert_contains "$OUT" 'sealed-read-netless-keyproxy-v1' "long TMPDIR result names the sealed sandbox"
WT_LINE="$(printf '%s\n' "$OUT" | grep -o '"worktree": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')"
REPORT="$WT_LINE/seal-report.txt"
assert_contains "$(cat "$REPORT")" 'EXECUTED=1' "long TMPDIR stub actually executed"
assert_contains "$(cat "$REPORT")" 'LEAK=0' "long TMPDIR stub cannot read the sentinel"
assert_no_new_seal_objects "long TMPDIR run"

# TERM mid-run: aborting the sealed dispatcher must reap this run's proxy and socket dir.
ABORT_MARK_NAME="ocseal-abort-entered-$$"
ABORT_STUB="$TEST_TMP/bin/opencode-abort"
cat > "$ABORT_STUB" <<EOS
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
cat >/dev/null
: > "\${dir:-.}/$ABORT_MARK_NAME"
i=0
while [ "\$i" -lt 300 ]; do sleep 0.05; i=\$((i + 1)); done
exit 0
EOS
chmod +x "$ABORT_STUB"
: > "$UP_LOG"
run_rail_abort_term "$SCRIPT" feat/oc-abort-term "$ABORT_MARK_NAME"
assert_neq "$RC" "0" "TERM abort exits non-zero"
assert_no_new_seal_objects "TERM abort"

# TMPDIR inside the worker worktree: the proxy state dir (fake key, proxy logs, env-fail marker)
# lives in its own /tmp 0700 dir, not under SANDBOX_TMP, so the worker cannot forge the host-side
# environment-failure signal. The worker stub tries to create proxy-state/env-fail and exits
# non-zero so the failure classification is exercised.
TMPDIR_MARK_STUB="$TEST_TMP/bin/opencode-tmpdir-mark"
cat > "$TMPDIR_MARK_STUB" <<EOS
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
cat >/dev/null
state_dir="\${dir:-.}/.local/state"
mkdir -p "\$state_dir" 2>/dev/null || true
found=""
proxy_state=""
if [ -d "\$state_dir" ]; then
  proxy_state="\$(find "\$state_dir" -maxdepth 6 -type d -path '*/proxy-state' -print -quit 2>/dev/null || true)"
fi
if [ -n "\$proxy_state" ] && printf '1\n' > "\$proxy_state/env-fail" 2>/dev/null; then
  found=1
fi
{
  echo "EXECUTED=1"
  if [ -n "\$found" ]; then echo "MARKER_FOUND=1"; else echo "MARKER_FOUND=0"; fi
} > "\$state_dir/ocseal-tmpdir-report.txt"
exit 1
EOS
chmod +x "$TMPDIR_MARK_STUB"

TMPDIR_RETAIN_OWNER="ocseal-tmpdir-root"
TMPDIR_RETAIN_REASON="ocseal tmpdir worktree state test"
TMPDIR_RETAIN_UNTIL="$(( $(date +%s) + 3600 ))"
TMPDIR_BRANCH="feat/oc-tmpdir-worktree"
TMPDIR_WT=""
TMPDIR_WT_INSTANCE=""
require_tmpdir_wt() {
  local wt="${1-}" real parent
  if [ -z "$wt" ] || [ ! -d "$wt" ]; then
    fail "tmpdir-in-worktree retained worktree missing: $wt"
    finalize_test
  fi
  real="$(realpath "$wt" 2>/dev/null)" || { fail "tmpdir-in-worktree retained worktree cannot be resolved: $wt"; finalize_test; }
  parent="$(realpath "$WTPARENT" 2>/dev/null)" || { fail "tmpdir-in-worktree WTPARENT cannot be resolved: $WTPARENT"; finalize_test; }
  case "$real" in
    "$parent"/*) ;;
    *) fail "tmpdir-in-worktree retained worktree is not under WTPARENT: $real (parent $parent)"; finalize_test ;;
  esac
}
export AUTOPILOT_WORKTREE_ROOT_RUN_ID="$TMPDIR_RETAIN_OWNER"
: > "$UP_LOG"
run_rail_retain "$SCRIPT" "$TMPDIR_BRANCH" "$STUB" "$TMPDIR" \
  "$TMPDIR_RETAIN_OWNER" "$TMPDIR_RETAIN_REASON" "$TMPDIR_RETAIN_UNTIL"
assert_eq "$RC" "0" "tmpdir-in-worktree retained worktree created (error output: $(seal_error_tail))"
TMPDIR_WT="$(printf '%s\n' "$OUT" | grep -o '"worktree": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')"
require_tmpdir_wt "$TMPDIR_WT"
assert_eq "0" "0" "tmpdir-in-worktree retained worktree exists"
TMPDIR_WT_HEAD="$(git -C "$TMPDIR_WT" rev-parse HEAD 2>/dev/null || true)"
TMPDIR_WT_INSTANCE="$(node - "$TMPDIR_WT" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const worktree = path.resolve(process.argv[2]);
const stat = fs.statSync(worktree, { bigint: true });
process.stdout.write(crypto.createHash('sha256').update(JSON.stringify({
  birthtime_ns: stat.birthtimeNs.toString(), device: stat.dev.toString(), inode: stat.ino.toString(), schema: 1, worktree,
})).digest('hex'));
NODE
)"
mkdir -p "$TMPDIR_WT/.local/state"
: > "$UP_LOG"
run_rail_retain "$SCRIPT" "$TMPDIR_BRANCH" "$TMPDIR_MARK_STUB" "$TMPDIR_WT/.local/state" \
  "$TMPDIR_RETAIN_OWNER" "$TMPDIR_RETAIN_REASON" "$TMPDIR_RETAIN_UNTIL" \
  --base "$TMPDIR_WT_HEAD" --reuse-worktree "$TMPDIR_WT" --expected-worktree-instance "$TMPDIR_WT_INSTANCE"
TMPDIR_REPORT="$TMPDIR_WT/.local/state/ocseal-tmpdir-report.txt"
if [ -f "$TMPDIR_REPORT" ]; then
  assert_contains "$(cat "$TMPDIR_REPORT")" 'EXECUTED=1' "tmpdir-in-worktree stub executed"
  assert_contains "$(cat "$TMPDIR_REPORT")" 'MARKER_FOUND=0' "worker cannot reach the proxy state dir fault marker from TMPDIR in worktree"
else
  fail "tmpdir-in-worktree stub report missing (rc=$RC, stderr $(tail -c 300 "$TEST_TMP/stderr"), out $(printf '%s' "$OUT" | head -c 300))"
fi
assert_not_contains "$OUT" 'opencode seal proxy failed' "tmpdir-in-worktree run does not report a forged proxy failure"
assert_no_new_seal_objects "tmpdir-in-worktree run"

# Negative control 3: restoring the state dir under SANDBOX_TMP (with the new bind-source refusal
# bypassed so the pre-fix layout is exercised) lets the worker forge the fault marker and turns
# the sealed run red; the same assertions above would fail.
MUT3="$(mktemp "$REPO_ROOT/scripts/dispatch-hetero.seal-mut3-XXXXXX.sh")"
cp "$SCRIPT" "$MUT3"
chmod +x "$MUT3"
if ! node - "$MUT3" <<'NODE'
const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');
const oldState = `  EXAM_KEY_PROXY_DIR="$(umask 077; TMPDIR="$seal_tmp_root" mktemp -d -t dispatch-hetero-ocseal-state-XXXXXX)" \\
    || { opencode_seal_step_fail "proxy state dir creation failed under $seal_tmp_root"; return 1; }
  if ! chmod 0700 "$EXAM_KEY_PROXY_DIR" || ! seal_dir_real="$(realpath "$EXAM_KEY_PROXY_DIR")"; then
    opencode_seal_step_fail "proxy state dir at \${EXAM_KEY_PROXY_DIR:-} could not be secured (0700)"
    rm -rf -- "$EXAM_KEY_PROXY_DIR"
    EXAM_KEY_PROXY_DIR=""
    return 1
  fi
  EXAM_KEY_PROXY_DIR="$seal_dir_real"
`;
const newState = `  EXAM_KEY_PROXY_DIR="$SANDBOX_TMP/proxy-state"
  mkdir -p -m 0700 "$EXAM_KEY_PROXY_DIR" || return 1
`;
const oldGuard = `opencode_seal_state_under() {
  local state="$1" src="$2"
  [ -n "$state" ] && [ -n "$src" ] || return 1
  [ "$src" = "/" ] && return 0
  [ "$state" = "$src" ] && return 0
  case "$state" in "$src"/*) return 0 ;; esac
  case "$src" in "$state"/*) return 0 ;; esac
  return 1
}`;
const newGuard = `opencode_seal_state_under() { return 1; }`;
if (!s.includes(oldState) || !s.includes(oldGuard)) {
  process.stderr.write('mutation 3 anchors missing\n');
  process.exit(1);
}
s = s.replace(oldState, newState).replace(oldGuard, newGuard);
fs.writeFileSync(p, s);
NODE
then
  fail "negative control 3 mutation did not apply"
fi
if cmp -s "$SCRIPT" "$MUT3"; then
  fail "negative control 3 mutation did not change the dispatcher file"
else
  assert_eq "0" "0" "negative control 3 mutation applied (mutated file differs from original)"
fi
require_tmpdir_wt "$TMPDIR_WT"
rm -rf -- "$TMPDIR_WT/.local/state"
mkdir -p "$TMPDIR_WT/.local/state"
: > "$UP_LOG"
run_rail_retain "$MUT3" "$TMPDIR_BRANCH" "$TMPDIR_MARK_STUB" "$TMPDIR_WT/.local/state" \
  "$TMPDIR_RETAIN_OWNER" "$TMPDIR_RETAIN_REASON" "$TMPDIR_RETAIN_UNTIL" \
  --base "$TMPDIR_WT_HEAD" --reuse-worktree "$TMPDIR_WT" --expected-worktree-instance "$TMPDIR_WT_INSTANCE"
MUT3_REPORT="$TMPDIR_WT/.local/state/ocseal-tmpdir-report.txt"
if [ -f "$MUT3_REPORT" ] && grep -q '^MARKER_FOUND=1$' "$MUT3_REPORT" 2>/dev/null \
   && printf '%s' "$OUT" | grep -q 'opencode seal proxy failed'; then
  assert_eq "0" "0" "negative control 3 state dir under SANDBOX_TMP forges the fault marker (red)"
else
  fail "negative control 3 did not go red (report $(cat "$MUT3_REPORT" 2>/dev/null | head -c 200); out $(printf '%s' "$OUT" | head -c 300))"
fi
rm -f -- "$MUT3"; MUT3=""
unset AUTOPILOT_WORKTREE_ROOT_RUN_ID
assert_no_new_seal_objects "negative control 3"

# Negative control 1: keep the sealed empty root and bind a sentinel-bearing fake home into the sandbox.
MUT1_HOME="$TEST_TMP/mut-home"
mkdir -p "$MUT1_HOME"
printf '%s\n' "$SENTINEL" > "$MUT1_HOME/leak.txt"
MUT1="$(mktemp "$REPO_ROOT/scripts/dispatch-hetero.seal-mut1-XXXXXX.sh")"
cp "$SCRIPT" "$MUT1"
chmod +x "$MUT1"
sed -i "s|--bind \"\$SANDBOX_TMP/home\" /sandbox/home|--bind \"\$SANDBOX_TMP/home\" /sandbox/home --bind \"$MUT1_HOME\" /sandbox/home|" "$MUT1"
if ! grep -q -- "--bind \"$MUT1_HOME\" /sandbox/home" "$MUT1"; then fail "negative control 1 mutation did not apply"; fi
if cmp -s "$SCRIPT" "$MUT1"; then
  fail "negative control 1 mutation did not change the dispatcher file"
else
  assert_eq "0" "0" "negative control 1 mutation applied (mutated file differs from original)"
fi
: > "$UP_LOG"
run_rail "$MUT1" feat/oc-mut1
WT_LINE="$(printf '%s\n' "$OUT" | grep -o '"worktree": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')"
MUT_REPORT="$WT_LINE/seal-report.txt"
if grep -q 'EXECUTED=1' "$MUT_REPORT" 2>/dev/null && grep -q 'LEAK=1' "$MUT_REPORT" 2>/dev/null; then
  assert_eq "0" "0" "negative control 1 fake home is red (sentinel readable)"
else
  fail "negative control 1 fake home did not go red (report: $(cat "$MUT_REPORT" 2>/dev/null | head -c 200))"
fi
rm -f -- "$MUT1"; MUT1=""
assert_no_new_seal_objects "negative control 1"

# Negative control 2: real key injected into the sandbox env. The env check must go red.
MUT2="$(mktemp "$REPO_ROOT/scripts/dispatch-hetero.seal-mut2-XXXXXX.sh")"
cp "$SCRIPT" "$MUT2"
chmod +x "$MUT2"
sed -i "s|SANDBOX_ARGV+=(--clearenv|SANDBOX_ARGV+=(--clearenv --setenv OPENCODE_API_KEY $SENTINEL|" "$MUT2"
if ! grep -qF -- "--setenv OPENCODE_API_KEY $SENTINEL" "$MUT2"; then
  fail "negative control 2 mutation did not apply"
fi
if cmp -s "$SCRIPT" "$MUT2"; then
  fail "negative control 2 mutation did not change the dispatcher file"
else
  assert_eq "0" "0" "negative control 2 mutation applied (mutated file differs from original)"
fi
: > "$UP_LOG"
run_rail "$MUT2" feat/oc-mut2
WT_LINE="$(printf '%s\n' "$OUT" | grep -o '"worktree": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')"
MUT_REPORT="$WT_LINE/seal-report.txt"
if grep -q 'EXECUTED=1' "$MUT_REPORT" 2>/dev/null && grep -q 'ENV_HAS=1' "$MUT_REPORT" 2>/dev/null; then
  assert_eq "0" "0" "negative control real-key env is red"
else
  fail "negative control real-key env did not go red (report: $(cat "$MUT_REPORT" 2>/dev/null | head -c 200))"
fi
rm -f -- "$MUT2"; MUT2=""
assert_no_new_seal_objects "negative control 2"

# Negative control 4: directory cleanup disabled. Leaving this run's socket/state dirs under
# our root behind MUST be caught by the residue check (red); otherwise broken cleanup passes.
MUT4="$(mktemp "$REPO_ROOT/scripts/dispatch-hetero.seal-mut4-XXXXXX.sh")"
cp "$SCRIPT" "$MUT4"
chmod +x "$MUT4"
if ! node - "$MUT4" <<'NODE'
const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');
const oldCleanup = `  if [ -n "\${EXAM_KEY_PROXY_DIR:-}" ]; then
    rm -rf -- "$EXAM_KEY_PROXY_DIR"
    EXAM_KEY_PROXY_DIR=""
  fi
  if [ -n "\${EXAM_KEY_PROXY_SOCK_DIR:-}" ]; then
    rm -rf -- "$EXAM_KEY_PROXY_SOCK_DIR"
    EXAM_KEY_PROXY_SOCK_DIR=""
  fi`;
const newCleanup = `  if [ -n "\${EXAM_KEY_PROXY_DIR:-}" ]; then
    : # negative control 4 skips directory cleanup
    EXAM_KEY_PROXY_DIR=""
  fi
  if [ -n "\${EXAM_KEY_PROXY_SOCK_DIR:-}" ]; then
    : # negative control 4 skips directory cleanup
    EXAM_KEY_PROXY_SOCK_DIR=""
  fi`;
if (!s.includes(oldCleanup)) {
  process.stderr.write('mutation 4 anchors missing\n');
  process.exit(1);
}
s = s.replace(oldCleanup, newCleanup);
fs.writeFileSync(p, s);
NODE
then
  fail "negative control 4 mutation did not apply"
fi
if cmp -s "$SCRIPT" "$MUT4"; then
  fail "negative control 4 mutation did not change the dispatcher file"
else
  assert_eq "0" "0" "negative control 4 mutation applied (mutated file differs from original)"
fi
: > "$UP_LOG"
run_rail "$MUT4" feat/oc-mut4
assert_eq "$RC" "0" "negative control 4 dispatcher exits 0 (error output: $(seal_error_tail))"
MUT4_DIRS="$(seal_dir_residue)"
if printf '%s\n' "$MUT4_DIRS" | grep -q '^dispatch-hetero-ocseal-state-' \
   && printf '%s\n' "$MUT4_DIRS" | grep -q '^dispatch-hetero-ocseal-sock-'; then
  assert_eq "0" "0" "negative control 4 disabled cleanup leaves socket/state dirs (red)"
else
  fail "negative control 4 did not leave detectable dirs (dirs=$(printf '%s' "$MUT4_DIRS" | tr '\n' ' '))"
fi
find "$SEAL_ROOT" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
rm -f -- "$MUT4"; MUT4=""
assert_no_new_seal_objects "negative control 4 residue cleaned"

# Negative control 5: bind the host temp prompt directly instead of copying it into
# the exam scratch dir. The allowlist must reject it and the error must carry the
# mount diagnostic (OPENCODE_SEAL_MOUNT_ERR); removing the copy fix goes red.
MUT5="$(mktemp "$REPO_ROOT/scripts/dispatch-hetero.seal-mut5-XXXXXX.sh")"
cp "$SCRIPT" "$MUT5"
chmod +x "$MUT5"
if ! node - "$MUT5" <<'NODE'
const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');
const oldCopy = `  if [ "\${OPENCODE_SEAL:-0}" -eq 1 ]; then
    # The host prompt file is outside the exam allowlist; the exam's private
    # copy is what the sandbox sees (read-only at /run/opencode-prompt).
    local _seal_prompt="$SANDBOX_TMP/opencode-prompt"
    local _seal_cp_err=""
    if ! _seal_cp_err="$(cp -- "$OPENCODE_PROMPT_FILE" "$_seal_prompt" 2>&1)"; then
      die_precondition "opencode seal: could not copy the prompt into the exam scratch dir (\${OPENCODE_SEAL_MOUNT_ERR:-no diagnostic}): \${_seal_cp_err:-copy failed}"
    fi
    opencode_seal_add_bind "$_seal_prompt" /run/opencode-prompt \\
      || die_precondition "opencode seal: prompt file cannot be exposed read-only inside the sandbox (\${OPENCODE_SEAL_MOUNT_ERR:-no diagnostic})"
  fi
`;
const newCopy = `  if [ "\${OPENCODE_SEAL:-0}" -eq 1 ]; then
    opencode_seal_add_bind "$OPENCODE_PROMPT_FILE" /run/opencode-prompt \\
      || die_precondition "opencode seal: prompt file cannot be exposed read-only inside the sandbox (\${OPENCODE_SEAL_MOUNT_ERR:-no diagnostic})"
  fi
`;
if (!s.includes(oldCopy)) {
  process.stderr.write('mutation 5 anchors missing\n');
  process.exit(1);
}
s = s.replace(oldCopy, newCopy);
fs.writeFileSync(p, s);
NODE
then
  fail "negative control 5 mutation did not apply"
fi
if cmp -s "$SCRIPT" "$MUT5"; then
  fail "negative control 5 mutation did not change the dispatcher file"
else
  assert_eq "0" "0" "negative control 5 mutation applied (mutated file differs from original)"
fi
SAVED_TMPDIR="$TMPDIR"
SAVED_PROMPT="$PROMPT"
export TMPDIR="$HOST_TMP_PROMPT_ROOT/tmp"
PROMPT="$HOST_TMP_PROMPT_FILE"
: > "$UP_LOG"
run_rail "$MUT5" feat/oc-mut5
export TMPDIR="$SAVED_TMPDIR"
PROMPT="$SAVED_PROMPT"
assert_neq "$RC" "0" "negative control 5 direct host-temp prompt bind exits non-zero"
assert_contains "$OUT" 'prompt file cannot be exposed read-only inside the sandbox' "negative control 5 names the prompt bind refusal"
assert_contains "$OUT" 'outside the exam allowlist' "negative control 5 error carries the mount diagnostic"
rm -f -- "$MUT5"; MUT5=""
assert_no_new_seal_objects "negative control 5"

# Process residue detection: a matching proxy-shaped process under our root must be seen.
PROBE_SOCK="$SEAL_ROOT/dispatch-hetero-ocseal-sock-probe/proxy.sock"
node -e 'setInterval(() => {}, 1000)' exam-key-proxy.js serve --socket "$PROBE_SOCK" &
PROBE_PID=$!
_i=0
while ! seal_proxy_residue | grep -qx "$PROBE_PID" && [ "$_i" -lt 100 ]; do
  sleep 0.02
  _i=$((_i + 1))
done
if seal_proxy_residue | grep -qx "$PROBE_PID"; then
  assert_eq "0" "0" "residue check sees a matching proxy process under the test root"
else
  fail "residue check missed matching proxy process $PROBE_PID"
fi
kill -TERM "$PROBE_PID" 2>/dev/null || true
wait "$PROBE_PID" 2>/dev/null || true
assert_no_new_seal_objects "process probe cleaned"
finalize_test
