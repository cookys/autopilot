#!/usr/bin/env bash
# opencode --sandbox bwrap sealed key proxy. The can-run probe is independent of the shipped
# probe and uses the full dynamic-loader mount set. If bwrap can start, the live cases MUST
# actually execute (the stub writes EXECUTED=1) or this test fails red, never skips.
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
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
  cleanup_test_tmp
}
trap cleanup_seal EXIT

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
  OUT="$(cd "$SBX" && "$@" "$script" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor \
    --opencode-bin "$STUB" --prompt-file "$PROMPT" --context-window off --branch "$branch" \
    --sandbox bwrap --worktree-parent "$WTPARENT" \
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

# Host-wide seal residue: snapshot the pre-existing socket dirs and proxy processes so another
# suite's leftovers (or its live run) do not count; only entries that appear during our runs do.
snapshot_seal_objects() {
  local tag="$1"
  find /tmp -maxdepth 1 -mindepth 1 -name 'dispatch-hetero-ocseal-sock-*' -printf '%f\n' 2>/dev/null | sort > "$TEST_TMP/seal-socks.$tag"
  pgrep -f -- 'exam-key-proxy.js serve --socket /tmp/dispatch-hetero-ocseal-sock-' 2>/dev/null | sort > "$TEST_TMP/seal-proxies.$tag" || true
}

assert_no_new_seal_objects() {
  local label="$1" tag new_socks new_proxies
  tag="$(printf '%s' "$label" | tr -c 'A-Za-z0-9_-' '-')"
  snapshot_seal_objects "$tag"
  new_socks="$(comm -13 "$TEST_TMP/seal-socks.base" "$TEST_TMP/seal-socks.$tag")"
  new_proxies="$(comm -13 "$TEST_TMP/seal-proxies.base" "$TEST_TMP/seal-proxies.$tag")"
  if [ -n "$new_proxies" ]; then
    fail "$label: new proxy process remains: $(printf '%s' "$new_proxies" | tr '\n' ' ')"
  else
    assert_eq "0" "0" "$label: no new proxy process"
  fi
  if [ -n "$new_socks" ]; then
    fail "$label: new socket dir remains: $(printf '%s' "$new_socks" | tr '\n' ' ')"
  else
    assert_eq "0" "0" "$label: no new socket dir"
  fi
}

run_rail_abort_term() {
  local script="$1" branch="$2" marker="$3"
  local out_file="$TEST_TMP/abort-out" err_file="$TEST_TMP/abort-err"
  local dispatched_pid marker_path="" i=0
  (cd "$SBX" && exec "$script" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor \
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
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model other/vendor-model \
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
OUT="$(cd "$SBX" && PATH="$NOBW" "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor \
  --opencode-bin "$TEST_TMP/bin/opencode-mark" --prompt-file "$PROMPT" --context-window off --branch feat/oc-nobwrap \
  --sandbox bwrap --worktree-parent "$WTPARENT" 2>"$TEST_TMP/stderr")" || RC=$?
assert_eq "$RC" "2" "missing bwrap exits 2"
assert_contains "$OUT" 'bwrap' "missing bwrap names bwrap (out: ${OUT:0:400})"
if [ -s "$SPAWN_MARK" ]; then fail "missing bwrap started the stub"; else assert_eq "0" "0" "missing bwrap did not start the stub"; fi

# Test-only can-run probe: independent of the shipped probe, using the full mount set.
if ! bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind /usr /usr --ro-bind-try /bin /bin --ro-bind-try /sbin /sbin \
     --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 --ro-bind-try /etc /etc \
     --proc /proc --dev /dev --tmpfs /tmp --clearenv --setenv PATH /usr/bin:/bin -- true >/dev/null 2>&1; then
  echo "SKIP sealed opencode cases: bwrap --unshare-net cannot start (not a pass)"
  finalize_test
fi

export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
export EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:${HOST_PORT}"
snapshot_seal_objects base
: > "$UP_LOG"
run_rail "$SCRIPT" feat/oc-seal
assert_eq "$RC" "0" "sealed opencode exits 0 (stderr $(tail -c 300 "$TEST_TMP/stderr"))"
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
assert_eq "$RC" "0" "sealed opencode with long TMPDIR exits 0 (stderr $(tail -c 300 "$TEST_TMP/stderr"))"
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

# Negative control 1: keep the sealed empty root and bind a sentinel-bearing fake home into the sandbox.
MUT1_HOME="$TEST_TMP/mut-home"
mkdir -p "$MUT1_HOME"
printf '%s\n' "$SENTINEL" > "$MUT1_HOME/leak.txt"
MUT1="$(mktemp "$REPO_ROOT/scripts/dispatch-hetero.seal-mut1-XXXXXX.sh")"
cp "$SCRIPT" "$MUT1"
chmod +x "$MUT1"
sed -i "s|--bind \"\$SANDBOX_TMP/home\" /sandbox/home|--bind \"\$SANDBOX_TMP/home\" /sandbox/home --bind \"$MUT1_HOME\" /sandbox/home|" "$MUT1"
if ! grep -q -- "--bind \"$MUT1_HOME\" /sandbox/home" "$MUT1"; then fail "negative control 1 mutation did not apply"; fi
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
finalize_test
