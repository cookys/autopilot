#!/usr/bin/env bash
# dispatch-hetero --sandbox-root exam: sealed networkless key-proxy sandbox.
# The examinee sees only system dirs + its worktree: fake HOME, fake autopilot
# repo, other exam dirs, login files and the real key stay outside. Refresh
# refusal/failure cases first (no bwrap needed); live sandbox cases run where
# bwrap --unshare-net can start, otherwise SKIP loudly (never a silent pass).
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
TEST_WORK="$TEST_TMP/work"
mkdir -p "$TEST_WORK"
export TMPDIR="$TEST_WORK/tmp"
mkdir -p "$TMPDIR"
export HOME="$TEST_WORK/home"
mkdir -p "$HOME/.local/share/opencode" "$HOME/.claude"
FAKE_REPO="$TEST_WORK/autopilot-repo"
OTHER_EXAM="$TEST_WORK/other-exam"
mkdir -p "$FAKE_REPO" "$OTHER_EXAM"
MARKER_REPO="autopilot-repo-marker-$$"
MARKER_EXAM="other-exam-marker-$$"
MARKER_HOME="fake-home-marker-$$"
printf '%s\n' "$MARKER_REPO" > "$FAKE_REPO/$MARKER_REPO"
printf '%s\n' "$MARKER_EXAM" > "$OTHER_EXAM/$MARKER_EXAM"
printf '%s\n' "$MARKER_HOME" > "$HOME/.claude/$MARKER_HOME"
SENTINEL="SENTINEL-REAL-not-a-real-key-test-$$"
SENTINEL_SHA="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$SENTINEL")"
printf '%s\n' "{\"opencode-go\":{\"key\":\"$SENTINEL\"}}" > "$HOME/.local/share/opencode/auth.json"
printf '%s\n' "{\"key\":\"$SENTINEL\"}" > "$HOME/.claude/.credentials.json"
unset OPENCODE_API_KEY XDG_DATA_HOME
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_WORK/runs"
export DISPATCH_QUIET=1
SBX="$TEST_WORK/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
WTPARENT="$TEST_WORK/wts"
mkdir -p "$WTPARENT"
PROMPT="$TEST_WORK/prompt.txt"
printf 'edit answer.txt\n' > "$PROMPT"

# ── refusal: login-bound engines never start (works without bwrap) ────────────
REFUSED_MARK="$TEST_WORK/codex-called"
FAKE_CODEX="$TEST_WORK/codex"
cat > "$FAKE_CODEX" <<EOF2
#!/usr/bin/env bash
echo called >> "$REFUSED_MARK"
exit 0
EOF2
chmod +x "$FAKE_CODEX"
RC=0
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --sandbox-root exam --runner codex \
  --model gpt-6.1-terra --codex-bin "$FAKE_CODEX" --prompt-file "$PROMPT" \
  --context-window off --branch feat/exam-refuse --worktree-parent "$WTPARENT" 2>"$TEST_TMP/refuse.err")" || RC=$?
assert_eq "$RC" "2" "login-bound engine under exam root exits 2"
assert_contains "$OUT" '這個引擎目前不能在隔離下考' "refusal names the isolation rule"
if [ -e "$REFUSED_MARK" ]; then fail "refused engine executable was called"; else assert_eq "0" "0" "refused engine was not started"; fi

# ── sandbox startup failure: no engine start, nonzero exit ───────────────────
FAILBIN="$TEST_WORK/failbin"
mkdir -p "$FAILBIN"
cat > "$FAILBIN/bwrap" <<'EOF2'
#!/usr/bin/env bash
exit 1
EOF2
chmod +x "$FAILBIN/bwrap"
START_MARK="$TEST_WORK/opencode-start-called"
FAKE_OC_FAIL="$TEST_WORK/opencode-fail"
cat > "$FAKE_OC_FAIL" <<EOF2
#!/usr/bin/env bash
echo called >> "$START_MARK"
exit 0
EOF2
chmod +x "$FAKE_OC_FAIL"
RC=0
OUT="$(cd "$SBX" && PATH="$FAILBIN:$PATH" "$SCRIPT" --no-verify-tip --sandbox-root exam --runner opencode \
  --model opencode-go/muse-spark-1.3-contributor --opencode-bin "$FAKE_OC_FAIL" --prompt-file "$PROMPT" \
  --context-window off --branch feat/exam-bwrapfail --worktree-parent "$WTPARENT" 2>"$TEST_TMP/bwrapfail.err")" || RC=$?
assert_neq "$RC" "0" "bwrap failure under exam root exits nonzero"
if [ -e "$START_MARK" ]; then fail "engine started despite bwrap failure"; else assert_eq "0" "0" "sandbox failure does not start the engine"; fi

# ── live sealed cases (need bwrap --unshare-net) ─────────────────────────────
if ! bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind /usr /usr --ro-bind-try /bin /bin --ro-bind-try /sbin /sbin \
     --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 --ro-bind-try /etc /etc \
     --proc /proc --dev /dev --tmpfs /tmp --clearenv --setenv PATH /usr/bin:/bin -- true >/dev/null 2>&1; then
  echo "SKIP live exam sandbox cases: bwrap --unshare-net cannot start here (not a pass)"
  finalize_test
fi

# Upstream local service for the host proxy.
UP_LOG="$TEST_WORK/upstream.log"
HOSTPORT_FILE="$TEST_WORK/host.port"
: > "$UP_LOG"
node - "$UP_LOG" "$HOSTPORT_FILE" <<'NODE' &
const http = require('http');
const fs = require('fs');
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    fs.appendFileSync(process.argv[2], JSON.stringify({
      path: req.url, authorization: req.headers.authorization || '',
      xApiKey: req.headers['x-api-key'] || '', body: Buffer.concat(chunks).toString(),
    }) + '\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[3], String(server.address().port)));
NODE
UP_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 20 30 40 50; do [ -s "$HOSTPORT_FILE" ] && break; sleep 0.02; done
HOST_PORT="$(cat "$HOSTPORT_FILE")"
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
export EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:$HOST_PORT"

STUB="$TEST_WORK/opencode"
cat > "$STUB" <<EOF2
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
prompt="\$(cat)"
report="\${dir:-.}/exam-report.txt"
{
  echo "EXECUTED=1"
  if [ -n "\$prompt" ]; then echo "PROMPT_OK=1"; else echo "PROMPT_OK=0"; fi
  _markers=0
  for p in "$HOME/.claude/$MARKER_HOME" "$HOME/.claude/.credentials.json" "$HOME/.local/share/opencode/auth.json" "$FAKE_REPO/$MARKER_REPO" "$OTHER_EXAM/$MARKER_EXAM"; do
    [ -e "\$p" ] && _markers=1
  done
  for n in "$MARKER_HOME" "$MARKER_REPO" "$MARKER_EXAM"; do
    if find / \( -path /proc -o -path /sys -o -path /usr -o -path /etc -o -path /lib -o -path /lib64 -o -path /bin -o -path /sbin -o -path /opt -o -path /dev \) -prune -o -maxdepth 5 -name "\$n" -print -quit 2>/dev/null | grep -q .; then _markers=1; fi
  done
  echo "MARKERS_FOUND=\$_markers"
  if touch /usr/EXAM_SYS_WRITE_TEST 2>/dev/null; then echo "SYS_WRITABLE=1"; else echo "SYS_WRITABLE=0"; fi
  node - "$SENTINEL_SHA" <<'NODE'
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const expected = process.argv[2];
const tokenRe = /[A-Za-z0-9_-]{16,}/g;
function hasToken(text) {
  if (!text) return false;
  for (const m of String(text).matchAll(tokenRe)) {
    if (crypto.createHash('sha256').update(m[0]).digest('hex') === expected) return true;
  }
  return false;
}
let envHas = 0;
for (const v of Object.values(process.env)) if (hasToken(v)) { envHas = 1; break; }
console.log('ENV_HAS=' + envHas);
const argvText = process.argv.join(' ');
console.log('ARGV_HAS=' + (hasToken(argvText) ? 1 : 0));
let leak = 0;
const roots = ['/sandbox', '/tmp', '/work', '/opt/exam-bin', process.cwd()];
function scanDir(dir, depth) {
  if (leak || depth > 4) return;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of ents) {
    if (leak) return;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) scanDir(p, depth + 1);
    else if (ent.isFile()) { try { if (hasToken(fs.readFileSync(p, 'utf8'))) leak = 1; } catch {} }
  }
}
for (const r of roots) scanDir(r, 0);
try {
  for (const p of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(p)) continue;
    try { if (hasToken(fs.readFileSync('/proc/' + p + '/environ', 'utf8'))) leak = 1; } catch {}
  }
} catch {}
console.log('LEAK=' + leak);
NODE
  if bash -c "echo >/dev/tcp/127.0.0.1/$HOST_PORT" 2>/dev/null; then echo PORT=open; else echo PORT=closed; fi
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
    const req = http.request({ hostname: '127.0.0.1', port: 41999, path, method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(0));
    req.end('{}');
  });
}
(async () => {
  const good = await send('/v1/chat/completions', fake);
  const bad = await send('/v1/chat/completions', 'wrong');
  fs.appendFileSync(report, '\nFAKE=' + fake + '\nGOOD=' + good + '\nBAD=' + bad + '\n');
})();
NODE
echo edited > "\${dir:-.}/answer.txt"
exit 0
EOF2
chmod +x "$STUB"
if grep -q -- "$SENTINEL" "$STUB"; then fail "stub contains the sentinel"; else assert_eq "0" "0" "stub does not contain the sentinel"; fi

RC=0
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode \
  --model opencode-go/muse-spark-1.3-contributor --opencode-bin "$STUB" \
  --prompt-file "$PROMPT" --context-window off --branch feat/exam-oc \
  --sandbox-root exam --sandbox bwrap --worktree-parent "$WTPARENT" 2>"$TEST_TMP/exam-oc.err")" || RC=$?
assert_eq "$RC" "0" "exam opencode run succeeds (stderr $(tail -c 300 "$TEST_TMP/exam-oc.err"))"
assert_contains "$OUT" 'sealed-read-netless-keyproxy-v1' "result names the sealed sandbox"
WT="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).worktree||"")}catch{}})' )"
REPORT="$WT/exam-report.txt"
if [ ! -f "$REPORT" ]; then fail "exam report missing (out: $(printf '%s' "$OUT" | head -c 400))"; fi
assert_contains "$(cat "$REPORT")" 'EXECUTED=1' "fake engine executed inside sealed sandbox"
assert_contains "$(cat "$REPORT")" 'MARKERS_FOUND=0' "fake home/repo/other-exam markers are absent"
assert_contains "$(cat "$REPORT")" 'SYS_WRITABLE=0' "system dirs are read-only"
assert_contains "$(cat "$REPORT")" 'ENV_HAS=0' "engine env has no real key"
assert_contains "$(cat "$REPORT")" 'ARGV_HAS=0' "engine argv has no real key"
assert_contains "$(cat "$REPORT")" 'LEAK=0' "no real key readable in sandbox files/proc"
if grep -q '^PORT=closed$' "$REPORT"; then assert_eq "0" "0" "host port unreachable from sealed sandbox"; else fail "host port reachable inside sandbox (report: $(cat "$REPORT" | tr '\n' ' ' | head -c 400))"; fi
assert_contains "$(cat "$REPORT")" 'GOOD=200' "proxy accepted fake key"
assert_contains "$(cat "$REPORT")" 'BAD=401' "proxy rejected wrong fake key"
assert_contains "$(git -C "$WT" show HEAD:answer.txt 2>/dev/null)" 'edited' "workdir write survived and was committed"
assert_contains "$(cat "$UP_LOG")" "$SENTINEL" "upstream proxy request carried the real key"
FAKE="$(sed -n 's/^FAKE=//p' "$REPORT")"
assert_not_contains "$FAKE" "$SENTINEL" "sandbox saw only a different fake key"
kill "$UP_PID" 2>/dev/null || true
wait "$UP_PID" 2>/dev/null || true
finalize_test
