#!/usr/bin/env bash
# opencode --sandbox bwrap sealed key proxy. bwrap namespace unavailable -> SKIP the
# live seal cases (never a fake pass). The missing-bwrap and non-opencode-go refusals
# always run.
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SENTINEL="SENTINEL-REAL-not-a-real-key-test"
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.local/share/opencode" "$TEST_TMP/runs" "$TEST_TMP/tmp" "$TEST_TMP/bin"
printf '%s\n' "{\"opencode-go\":{\"key\":\"$SENTINEL\"}}" > "$HOME/.local/share/opencode/auth.json"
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
  kill "$UP_PID" 2>/dev/null || true
  wait "$UP_PID" 2>/dev/null || true
  rm -f "$REPO_ROOT/scripts/dispatch-hetero.seal-mut1.sh" "$REPO_ROOT/scripts/dispatch-hetero.seal-mut2.sh"
  cleanup_test_tmp
}
trap cleanup_seal EXIT

STUB="$TEST_TMP/bin/opencode"
cat > "$STUB" <<EOS
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
cat >/dev/null
report="\${dir:-.}/seal-report.txt"
{
  echo "HOME=\$HOME"
  echo "ENV_HAS=\$(env | grep -c '$SENTINEL' || true)"
  python3 - <<'PY' || true
import os
p = "$HOME/.local/share/opencode/auth.json"
print("AUTH_READ=" + ("1" if os.path.exists(p) else "0"))
PY
  leak=0
  if grep -R -a -q '$SENTINEL' "\$HOME" /proc/*/environ 2>/dev/null; then leak=1; fi
  if [ -r "$HOME/.local/share/opencode/auth.json" ] && grep -q '$SENTINEL' "$HOME/.local/share/opencode/auth.json"; then leak=1; fi
  echo "LEAK=\$leak"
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

if ! bwrap --die-with-parent --unshare-net --unshare-pid --ro-bind /usr /usr --dev /dev --proc /proc true >/dev/null 2>&1; then
  echo "SKIP sealed opencode cases: bwrap --unshare-net cannot start (not a pass)"
  finalize_test
fi

export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
export EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:${HOST_PORT}"
: > "$UP_LOG"
run_rail "$SCRIPT" feat/oc-seal
assert_eq "$RC" "0" "sealed opencode exits 0 (stderr $(tail -c 300 "$TEST_TMP/stderr"))"
assert_contains "$OUT" 'sealed-read-netless-keyproxy-v1' "result names the sealed sandbox"
WT_LINE="$(printf '%s\n' "$OUT" | grep -o '"worktree": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')"
REPORT="$WT_LINE/seal-report.txt"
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
if pgrep -f 'exam-key-proxy.js serve' >/dev/null; then fail "proxy still running"; else assert_eq "0" "0" "proxy stopped"; fi
if find "$TMPDIR" -name 'proxy.sock' 2>/dev/null | grep -q .; then fail "socket remains"; else assert_eq "0" "0" "socket removed"; fi

# Negative control 1: ro-bind / exposes the sentinel. The "cannot read" check must go red.
cp "$SCRIPT" "$REPO_ROOT/scripts/dispatch-hetero.seal-mut1.sh"
sed -i 's|--ro-bind /usr /usr|--ro-bind / /|' "$REPO_ROOT/scripts/dispatch-hetero.seal-mut1.sh"
: > "$UP_LOG"
run_rail "$REPO_ROOT/scripts/dispatch-hetero.seal-mut1.sh" feat/oc-mut1
WT_LINE="$(printf '%s\n' "$OUT" | grep -o '"worktree": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')"
if grep -q 'LEAK=1' "$WT_LINE/seal-report.txt" 2>/dev/null; then
  assert_eq "0" "0" "negative control ro-bind / is red (sentinel readable)"
else
  fail "negative control ro-bind / did not go red"
fi
rm -f "$REPO_ROOT/scripts/dispatch-hetero.seal-mut1.sh"

# Negative control 2: real key injected into the sandbox env. The env check must go red.
cp "$SCRIPT" "$REPO_ROOT/scripts/dispatch-hetero.seal-mut2.sh"
sed -i "s|--clearenv|--clearenv --setenv OPENCODE_API_KEY $SENTINEL|" "$REPO_ROOT/scripts/dispatch-hetero.seal-mut2.sh"
run_rail "$REPO_ROOT/scripts/dispatch-hetero.seal-mut2.sh" feat/oc-mut2
WT_LINE="$(printf '%s\n' "$OUT" | grep -o '"worktree": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')"
if grep -q 'ENV_HAS=1' "$WT_LINE/seal-report.txt" 2>/dev/null || grep -q "$SENTINEL" "$WT_LINE/seal-report.txt" 2>/dev/null; then
  assert_eq "0" "0" "negative control real-key env is red"
else
  fail "negative control real-key env did not go red"
fi
rm -f "$REPO_ROOT/scripts/dispatch-hetero.seal-mut2.sh"
finalize_test
