#!/usr/bin/env bash
# isolation-exempt: 會起派工沙箱與本機端點伺服器，隔離裡開不了第二層 bwrap、也綁不到埠
# suite-timeout-secs: 600
# dispatch-hetero-remote-sealed.test.sh — the FIRST old-mask seat moves into the sealed
# sandbox (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K): a cc-shim dispatch to a REMOTE
# (unlisted) endpoint that brings --sandbox bwrap runs the sealed networkless key-proxy
# sandbox (--sandbox-root exam, ccshim_exam_seal_setup) instead of the whole-root mask.
#   case 1  remote + --sandbox bwrap  → sealed: the result names the sealed profile, the
#           child sees a runtime-minted fake key and the proxy's loopback address, and the
#           real endpoint key is in no result, log or sandbox file (RED before the change:
#           the old mask handed the worker the real key and the whole host root).
#   case 2  remote without --sandbox  → unchanged (no sandbox at all, no sealed profile).
#   case 3  remote + --sandbox bwrap + explicit --sandbox-root host → refused, no engine.
#   case 4  --fleet-readonly and the local-busy cloud-fallback re-dispatch keep the old mask.
#   case 6  an unreadable endpoint list (rc 2) refuses a --sandbox bwrap dispatch before any
#           worktree, even for the two old-mask seats of case 4.
#   case 5  the host key proxy reaches an https endpoint with certificate verification and
#           never follows a redirect to another host.
# Fake bwrap: hooks/tests/lib/sealed-fixture.sh (plays the sealed argv on the host), wrapped
# by a recorder so every real launch's argv is asserted. Fake endpoint: a local node server.
# The real endpoint key AND the proxy's fake key are both minted at run time.
. "$(dirname "$0")/lib/sealed-fixture.sh"
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

export AUTOPILOT_TEST_CN_GATE_OFF=1
export DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_STRIKE_WRITER=off
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_FLEET_TASK 2>/dev/null || true

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
WORK="$TEST_TMP/work"; mkdir -p "$WORK"
FAKE_HOME="$WORK/home"; mkdir -p "$FAKE_HOME/.autopilot" "$FAKE_HOME/.claude" "$FAKE_HOME/.ssh"
export HOME="$FAKE_HOME"
SBX="$WORK/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
WTPARENT="$WORK/wts"; mkdir -p "$WTPARENT"
PROMPT="$WORK/prompt.txt"; printf 'edit answer.txt\n' > "$PROMPT"
KEEP_UNTIL="$(( $(date +%s) + 3600 ))"
TICKET="01MAEA6AGY0KW7Y5V3JM6HWT3K"
EP="remote_sealed_ep"                       # not in local-sandbox-endpoints.json, not in the pool
# Both keys are assembled at run time: the endpoint's real key here, the sandbox's fake key
# inside the key proxy (crypto.randomBytes(32).toString('hex')).
REAL_KEY="real-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"

# ── the fake endpoint: one local server the rail resolves as the remote base_url ─────────
# https when openssl can mint a throwaway certificate (the proxy cases 5b/5c need it), plain
# http otherwise — the dispatch cases below only need an unlisted endpoint the rail resolves.
EP_LOG="$WORK/endpoint.log"; : > "$EP_LOG"
EP_PORT_FILE="$WORK/endpoint.port"
EP_CERT="$WORK/endpoint-ca.pem"
EP_HTTPS=1
if ! command -v openssl >/dev/null 2>&1; then EP_HTTPS=0; fi
node - "$EP_LOG" "$EP_PORT_FILE" "$EP_CERT" "$EP_HTTPS" <<'NODE' &
const fs = require('fs');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');
const os = require('os');
const path = require('path');
const [logPath, portPath, certOut, wantHttps] = process.argv.slice(2);
const handler = (req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    fs.appendFileSync(logPath, JSON.stringify({ url: req.url, auth: req.headers.authorization || req.headers['x-api-key'] || null }) + '\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
};
let server;
if (wantHttps === '1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsealed-ep-'));
  const key = path.join(dir, 'k.pem');
  const cert = path.join(dir, 'c.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  fs.copyFileSync(cert, certOut);
  server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, handler);
} else {
  server = http.createServer(handler);
}
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portPath, String(server.address().port)));
NODE
EP_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 20 30 40 50 60 70 80 90 100; do [ -s "$EP_PORT_FILE" ] && break; sleep 0.05; done
EP_PORT="$(cat "$EP_PORT_FILE" 2>/dev/null || true)"
if [ -z "$EP_PORT" ]; then
  echo "SKIP: the fake remote endpoint could not start here; the sealed remote cases cannot run"
  kill "$EP_PID" 2>/dev/null || true
  finalize_test
fi
if [ "$EP_HTTPS" = "1" ]; then EP_URL="https://127.0.0.1:$EP_PORT"; else EP_URL="http://127.0.0.1:$EP_PORT"; fi
SKIP_COUNT=0
skip_case() { SKIP_COUNT=$((SKIP_COUNT + 1)); echo "SKIP: $1"; }

# ── bin dir: the recorder bwrap wraps the sealed-fixture bwrap; claude probes its own env ─
BIN="$WORK/bin"; mkdir -p "$BIN"
SEALED_BIN="$WORK/sealed-bin"; mkdir -p "$SEALED_BIN"
sealed_fixture_install "$SEALED_BIN" || { fail "sealed_fixture_install failed"; finalize_test; }
BWLOG="$WORK/bwrap.log"; : > "$BWLOG"
cat > "$BIN/bwrap" <<EOS
#!/usr/bin/env bash
# Records the argv of every REAL worker launch (the ones whose command is \`bash -c ...\`), then
# plays it back through the sealed-fixture bwrap. The rail's own ro-proof probe (the same prefix
# with /bin/sh) and the seal preflight are not launches and are not recorded.
rec=0
for a in "\$@"; do [ "\$a" = "bash" ] && rec=1; done
if [ "\$rec" = 1 ]; then printf '%s\0' "\$@" >> "$BWLOG"; printf '\0' >> "$BWLOG"; fi
exec "$SEALED_BIN/bwrap" "\$@"
EOS
chmod +x "$BIN/bwrap"
ENGINE_MARKER="$WORK/engine-ran"
cat > "$BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
printf '1\n' >> "$ENGINE_MARKER"
{
  echo "BASE_URL=\${ANTHROPIC_BASE_URL:-}"
  echo "TOKEN=\${ANTHROPIC_AUTH_TOKEN:-}"
  echo "TOKEN_LEN=\${#ANTHROPIC_AUTH_TOKEN}"
  echo "CWD=\$PWD"
} > seal-probe.txt
echo edited > answer.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$BIN/claude"
# fake fleet for the --fleet-readonly case (ticket prefetch + broker).
FLEET_STUB="$WORK/fleet"; cat > "$FLEET_STUB" <<'EOS'
#!/usr/bin/env bash
case "${1:-}" in
  whoami) printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'; exit 0 ;;
  task)
    case "${2:-}" in
      show) printf '%s\n' '原單標題：遠端唯讀核對'; exit 0 ;;
      done-when) printf '%s\n' '1. [ ] 判準一'; exit 0 ;;
    esac
    exit 0 ;;
esac
exit 0
EOS
chmod +x "$FLEET_STUB"

result_json() { # <file>: the last status-bearing JSON line
  node -e '
const s = require("fs").readFileSync(process.argv[1], "utf8");
let best = "";
for (const line of s.split("\n")) {
  const t = line.trim();
  if (!t.startsWith("{")) continue;
  try { const o = JSON.parse(t); if (o && typeof o === "object" && "status" in o) best = t; } catch {}
}
process.stdout.write(best);
' "$1"
}
jget() { # <json-file> <dotted.path>
  node -e 'let v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).pop()||"{}"); for (const k of process.argv[2].split(".")) v = v == null ? v : v[k]; console.log(v === null || v === undefined ? "null" : String(v));' "$1" "$2"
}
has_token() { # <needle> over the recorded bwrap launches
  node -e '
const argv = require("fs").readFileSync(process.argv[1], "utf8").split("\0");
process.stdout.write(argv.includes(process.argv[2]) ? "yes" : "no");
' "$BWLOG" "$1"
}
root_bind_present() { # the old-mask --ro-bind / / signature
  node -e '
const argv = require("fs").readFileSync(process.argv[1], "utf8").split("\0").filter((x, i, a) => !(i === a.length - 1 && x === ""));
let ok = false;
for (let i = 0; i + 2 < argv.length; i++) {
  if ((argv[i] === "--ro-bind" || argv[i] === "--bind") && argv[i + 1] === "/" && argv[i + 2] === "/") { ok = true; break; }
}
process.stdout.write(ok ? "yes" : "no");
' "$BWLOG"
}
launches() { node -e 'const a=require("fs").readFileSync(process.argv[1],"utf8").split("\0");process.stdout.write(String(a.filter((x)=>x==="--chdir").length));' "$BWLOG"; }

run_remote() { # <tag> [extra args...]: one cc-shim dispatch to the fake remote endpoint
  local tag="$1"; shift
  local out="$WORK/$tag.out" err="$WORK/$tag.err"
  : > "$BWLOG"
  rm -f "$ENGINE_MARKER"
  RUN_RC=0
  (cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
      "AUTOPILOT_ENDPOINT_${EP^^}_URL=$EP_URL" \
      "AUTOPILOT_ENDPOINT_${EP^^}_TOKEN=$REAL_KEY" \
      AUTOPILOT_FLEET_BIN="$FLEET_STUB" \
      PATH="$BIN:$PATH" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model mini \
      --endpoint "$EP" --pin-reason "test fixture" \
      --prompt-file "$PROMPT" --context-window off --branch "feat/rsealed-$tag" \
      --timeout 60s --worktree-parent "$WTPARENT" \
      --keep-worktree --retain-owner rsealed-test \
      --retain-reason test-reads-worktree --retain-until "$KEEP_UNTIL" \
      "$@" >"$out" 2>"$err") || RUN_RC=$?
  RUN_OUT="$out"; RUN_ERR="$err"
  result_json "$out" > "$WORK/$tag.json"
  RUN_JSON="$WORK/$tag.json"
  RUN_WT="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.worktree||"")}catch{}' "$RUN_JSON")"
  RUN_PROBE="$(cat "$RUN_WT/seal-probe.txt" 2>/dev/null || true)"
}

# ── case 1: remote endpoint + --sandbox bwrap runs SEALED ────────────────────────────────
run_remote sealed --sandbox bwrap
assert_eq "$RUN_RC" "0" "case1: remote + --sandbox bwrap exits 0 (stderr $(tail -c 300 "$RUN_ERR"))"
assert_eq "$(jget "$RUN_JSON" status)" "committed" "case1: the sealed remote dispatch commits (stderr $(tail -c 300 "$RUN_ERR"))"
assert_eq "$(jget "$RUN_JSON" sandbox.mode)" "bwrap" "case1: the result records the bwrap sandbox"
assert_contains "$(cat "$RUN_JSON")" "sealed-read-netless-keyproxy-v1" "case1: the result names the sealed exam sandbox profile"
assert_eq "$(launches)" "1" "case1: exactly one sandbox launch was recorded"
assert_eq "$(root_bind_present)" "no" "case1: the sealed argv has NO whole-root bind (old mask absent)"
assert_eq "$(has_token --unshare-net)" "yes" "case1: the sealed argv isolates the network"
assert_contains "$RUN_PROBE" "BASE_URL=http://127.0.0.1:41999" "case1: the child talks to the host key proxy's loopback bridge"
PROBE_TOKEN="$(printf '%s\n' "$RUN_PROBE" | sed -n 's/^TOKEN=//p' | head -1)"
assert_neq "$PROBE_TOKEN" "$REAL_KEY" "case1: the child never sees the endpoint's real key"
assert_eq "$(printf '%s' "$PROBE_TOKEN" | grep -cE '^[0-9a-f]{64}$')" "1" "case1: the child's key is the proxy's runtime-minted fake key (64 hex)"
LEAK="$(grep -rl -- "$REAL_KEY" "$WORK" "$AUTOPILOT_DISPATCH_RUNS_DIR" 2>/dev/null | head -5 || true)"
assert_eq "$LEAK" "" "case1: the real endpoint key is in no result, log or sandbox file"
assert_eq "$(wc -l < "$EP_LOG" 2>/dev/null || echo 0)" "0" "case1: the sandbox itself never reached the endpoint (network is closed)"

# ── case 2: remote WITHOUT --sandbox is unchanged ─────────────────────────────────────────
run_remote nosandbox
assert_eq "$RUN_RC" "0" "case2: remote without --sandbox exits 0 (stderr $(tail -c 300 "$RUN_ERR"))"
assert_eq "$(jget "$RUN_JSON" status)" "committed" "case2: remote without --sandbox still commits"
assert_eq "$(launches)" "0" "case2: no sandbox launch at all (behaviour unchanged)"
assert_not_contains "$(cat "$RUN_JSON")" "sealed-read-netless-keyproxy-v1" "case2: no sealed profile on a non-sandboxed remote dispatch"
assert_not_contains "$RUN_PROBE" "BASE_URL=http://127.0.0.1:41999" "case2: the child does not get the sealed key-proxy bridge"

# ── case 3: explicit --sandbox-root host on a remote endpoint is REFUSED ──────────────────
run_remote hostroot --sandbox bwrap --sandbox-root host
assert_eq "$RUN_RC" "2" "case3: --sandbox-root host on a remote endpoint exits 2 (stderr $(tail -c 300 "$RUN_ERR"))"
assert_eq "$(jget "$RUN_JSON" status)" "precondition_failed" "case3: the refusal reports precondition_failed"
assert_contains "$(cat "$RUN_ERR")$(cat "$RUN_JSON")" "不退回舊遮罩" "case3: the refusal says it does not fall back to the old mask"
assert_file_absent "$ENGINE_MARKER" "case3: the engine never started"
assert_eq "$(launches)" "0" "case3: no sandbox launch on a refusal"

# ── case 4a: --fleet-readonly keeps the old whole-root mask ───────────────────────────────
run_remote readonly --sandbox bwrap --fleet-readonly --fleet-task "$TICKET"
assert_eq "$(launches)" "1" "case4a: the fleet-readonly dispatch launched its sandbox (stderr $(tail -c 300 "$RUN_ERR"))"
assert_eq "$(root_bind_present)" "yes" "case4a: --fleet-readonly keeps the whole-root old mask"
assert_eq "$(has_token --unshare-net)" "no" "case4a: the old mask does not isolate the network"
assert_not_contains "$(cat "$RUN_JSON")" "sealed-read-netless-keyproxy-v1" "case4a: --fleet-readonly is not sealed"

# ── case 4b: the local-busy cloud-fallback re-dispatch keeps the old mask ─────────────────
: > "$BWLOG"
rm -f "$ENGINE_MARKER"
FB_RC=0
(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
    "AUTOPILOT_ENDPOINT_${EP^^}_URL=$EP_URL" \
    "AUTOPILOT_ENDPOINT_${EP^^}_TOKEN=$REAL_KEY" \
    AUTOPILOT_HETERO_FELL_BACK=1 \
    PATH="$BIN:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model mini \
    --endpoint "$EP" --sandbox bwrap --pin-reason "test fixture" \
    --prompt-file "$PROMPT" --context-window off --branch "feat/rsealed-fellback" \
    --timeout 60s --worktree-parent "$WTPARENT" \
    >"$WORK/fellback.out" 2>"$WORK/fellback.err") || FB_RC=$?
assert_eq "$(launches)" "1" "case4b: the cloud-fallback re-dispatch launched its sandbox (rc=$FB_RC stderr $(tail -c 300 "$WORK/fellback.err"))"
assert_eq "$(root_bind_present)" "yes" "case4b: the cloud-fallback re-dispatch keeps the whole-root old mask"
assert_eq "$(has_token --unshare-net)" "no" "case4b: the old mask does not isolate the network (fallback)"
result_json "$WORK/fellback.out" > "$WORK/fellback.json"
assert_not_contains "$(cat "$WORK/fellback.json")" "sealed-read-netless-keyproxy-v1" "case4b: the cloud-fallback re-dispatch is not sealed"

# ── case 6: an unreadable endpoint list refuses, ahead of the two old-mask seats ─────────
# Registry rc 2 (missing/unparseable): with --sandbox bwrap the rail cannot tell
# local from remote, so it must refuse BEFORE creating any worktree — even for
# the two seats that otherwise keep the old mask (--fleet-readonly and
# AUTOPILOT_HETERO_FELL_BACK=1, case 4). Both cases run a copy of the scripts
# tree whose registry JSON is broken (the dispatch-review-c pattern); the
# refusal must name the unreadable list and never start the engine.
BROKEN_SCRIPTS="$WORK/broken-registry-scripts"
mkdir -p "$BROKEN_SCRIPTS"
cp -a "$REPO_ROOT/scripts/." "$BROKEN_SCRIPTS/"
printf '{ broken json' > "$BROKEN_SCRIPTS/lib/local-sandbox-endpoints.json"
WT_BEFORE="$(ls -A "$WTPARENT" | wc -l | tr -d ' ')"

# case 6a: unreadable list + --sandbox bwrap + --fleet-readonly → refused
rm -f "$ENGINE_MARKER"
BROKEN_RC=0
(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
    "AUTOPILOT_ENDPOINT_${EP^^}_URL=$EP_URL" \
    "AUTOPILOT_ENDPOINT_${EP^^}_TOKEN=$REAL_KEY" \
    AUTOPILOT_FLEET_BIN="$FLEET_STUB" \
    PATH="$BIN:$PATH" \
    bash "$BROKEN_SCRIPTS/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model mini \
    --endpoint "$EP" --sandbox bwrap --fleet-readonly --fleet-task "$TICKET" --pin-reason "test fixture" \
    --prompt-file "$PROMPT" --context-window off --branch "feat/rsealed-brokenlist-ro" \
    --timeout 60s --worktree-parent "$WTPARENT" \
    --keep-worktree --retain-owner rsealed-test \
    --retain-reason test-reads-worktree --retain-until "$KEEP_UNTIL" \
    >"$WORK/brokenlist-ro.out" 2>"$WORK/brokenlist-ro.err") || BROKEN_RC=$?
assert_eq "$BROKEN_RC" "2" "case6a: unreadable list + --fleet-readonly exits 2 (stderr $(tail -c 300 "$WORK/brokenlist-ro.err" 2>/dev/null))"
result_json "$WORK/brokenlist-ro.out" > "$WORK/brokenlist-ro.json"
assert_eq "$(jget "$WORK/brokenlist-ro.json" status)" "precondition_failed" "case6a: the refusal reports precondition_failed"
assert_contains "$(cat "$WORK/brokenlist-ro.err")$(cat "$WORK/brokenlist-ro.json")" "端點清單讀不到" "case6a: the refusal names the unreadable endpoint list"
assert_file_absent "$ENGINE_MARKER" "case6a: the engine never started"

# case 6b: unreadable list + --sandbox bwrap + AUTOPILOT_HETERO_FELL_BACK=1 → refused
rm -f "$ENGINE_MARKER"
BROKEN_RC=0
(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
    "AUTOPILOT_ENDPOINT_${EP^^}_URL=$EP_URL" \
    "AUTOPILOT_ENDPOINT_${EP^^}_TOKEN=$REAL_KEY" \
    AUTOPILOT_HETERO_FELL_BACK=1 \
    PATH="$BIN:$PATH" \
    bash "$BROKEN_SCRIPTS/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model mini \
    --endpoint "$EP" --sandbox bwrap --pin-reason "test fixture" \
    --prompt-file "$PROMPT" --context-window off --branch "feat/rsealed-brokenlist-fb" \
    --timeout 60s --worktree-parent "$WTPARENT" \
    >"$WORK/brokenlist-fb.out" 2>"$WORK/brokenlist-fb.err") || BROKEN_RC=$?
assert_eq "$BROKEN_RC" "2" "case6b: unreadable list + cloud-fallback re-dispatch exits 2 (stderr $(tail -c 300 "$WORK/brokenlist-fb.err" 2>/dev/null))"
result_json "$WORK/brokenlist-fb.out" > "$WORK/brokenlist-fb.json"
assert_eq "$(jget "$WORK/brokenlist-fb.json" status)" "precondition_failed" "case6b: the refusal reports precondition_failed"
assert_contains "$(cat "$WORK/brokenlist-fb.err")$(cat "$WORK/brokenlist-fb.json")" "端點清單讀不到" "case6b: the refusal names the unreadable endpoint list"
assert_file_absent "$ENGINE_MARKER" "case6b: the engine never started"
assert_eq "$(ls -A "$WTPARENT" | wc -l | tr -d ' ')" "$WT_BEFORE" "case6: both refusals land before any worktree is created"

# ── case 5: the host key proxy — https upstream, certificate verification, no redirect ────
# The proxy's unix socket needs a SHORT path (107-byte sun_path), so it lives outside TEST_TMP.
PROXY_DIR=""
for _c in /dev/shm /tmp "${TMPDIR:-/tmp}"; do
  [ -n "$_c" ] && [ -d "$_c" ] && [ -w "$_c" ] || continue
  _d="$(mktemp -d "$_c/rsp-XXXXXX" 2>/dev/null)" || continue
  if [ "${#_d}" -le 60 ]; then PROXY_DIR="$_d"; break; fi
  rm -rf -- "$_d"
done
if [ -z "$PROXY_DIR" ]; then
  skip_case "case5: no short writable root for the key-proxy socket"
  PROXY_DIR="$WORK/proxy"
fi
mkdir -p -m 0700 "$PROXY_DIR"
trap "kill \${EP_PID:-} \${OTHER_PID:-} \${REDIRECT_PID:-} 2>/dev/null || true; rm -rf -- '$PROXY_DIR' 2>/dev/null || true; cleanup_test_tmp" EXIT
SOCK="$PROXY_DIR/p.sock"
FAKEOUT="$PROXY_DIR/fake"
ENVFAIL="$PROXY_DIR/env-fail"
# 5a: an upstream that answers 302 to ANOTHER host — the proxy must not follow it.
OTHER_LOG="$WORK/other-host.log"; : > "$OTHER_LOG"
OTHER_PORT_FILE="$WORK/other.port"
node - "$OTHER_LOG" "$OTHER_PORT_FILE" <<'NODE' &
const http = require('http');
const fs = require('fs');
const server = http.createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    fs.appendFileSync(process.argv[2], `${req.method} ${req.url}\n`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"other":true}');
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[3], String(server.address().port)));
NODE
OTHER_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 20 30 40 50; do [ -s "$OTHER_PORT_FILE" ] && break; sleep 0.05; done
OTHER_PORT="$(cat "$OTHER_PORT_FILE" 2>/dev/null || true)"
REDIRECT_LOG="$WORK/redirect.log"; : > "$REDIRECT_LOG"
REDIRECT_PORT_FILE="$WORK/redirect.port"
node - "$REDIRECT_LOG" "$REDIRECT_PORT_FILE" "$OTHER_PORT" <<'NODE' &
const http = require('http');
const fs = require('fs');
const server = http.createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    fs.appendFileSync(process.argv[2], `${req.method} ${req.url}\n`);
    res.writeHead(302, { location: `http://127.0.0.1:${process.argv[4]}/v1/messages`, 'content-type': 'text/plain' });
    res.end('go elsewhere');
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[3], String(server.address().port)));
NODE
REDIRECT_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 20 30 40 50; do [ -s "$REDIRECT_PORT_FILE" ] && break; sleep 0.05; done
REDIRECT_PORT="$(cat "$REDIRECT_PORT_FILE" 2>/dev/null || true)"

proxy_call() { # <upstream-url> <extra env assignments...>  → prints "<status> <location?> <body-head>"
  local upstream="$1"; shift
  rm -f "$SOCK" "$FAKEOUT" "$ENVFAIL"
  local -a penv=(env -u OPENCODE_API_KEY EXAM_KEY_PROXY_KEY_STDIN=1 "$@")
  printf '%s' "$REAL_KEY" | "${penv[@]}" node "$REPO_ROOT/scripts/lib/exam-key-proxy.js" serve \
    --service anthropic --upstream "$upstream" --socket "$SOCK" --fake-out "$FAKEOUT" \
    --env-fail "$ENVFAIL" >"$PROXY_DIR/out" 2>"$PROXY_DIR/err" &
  local pid=$!
  local n
  for n in 1 2 3 4 5 6 7 8 9 10 20 30 40 50 60 70 80 90 100; do
    [ -S "$SOCK" ] && [ -s "$FAKEOUT" ] && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.05
  done
  if [ ! -S "$SOCK" ] || [ ! -s "$FAKEOUT" ]; then
    kill "$pid" 2>/dev/null || true
    printf 'PROXY_NOT_STARTED %s\n' "$(tail -c 200 "$PROXY_DIR/err" 2>/dev/null)"
    return 0
  fi
  local fake; fake="$(cat "$FAKEOUT")"
  node -e '
const http = require("http");
const body = JSON.stringify({ probe: 1 });
const req = http.request({ socketPath: process.argv[1], path: "/v1/messages", method: "POST",
  headers: { "content-type": "application/json", "x-api-key": process.argv[2], "content-length": Buffer.byteLength(body) } },
  (res) => {
    let out = "";
    res.on("data", (c) => { out += c; });
    res.on("end", () => process.stdout.write(`${res.statusCode}|${res.headers.location || ""}|${out.slice(0, 120)}`));
  });
req.on("error", (e) => process.stdout.write(`ERR|${e.code || e.message}|`));
req.end(body);
' "$SOCK" "$fake"
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  printf '\n'
}

REDIRECT_RESULT="$(proxy_call "http://127.0.0.1:$REDIRECT_PORT")"
assert_not_contains "$REDIRECT_RESULT" "PROXY_NOT_STARTED" "case5a: the key proxy started against the redirecting upstream"
assert_eq "$(printf '%s' "$REDIRECT_RESULT" | cut -d'|' -f1)" "302" "case5a: the redirect status reaches the client unfollowed"
assert_eq "$(printf '%s' "$REDIRECT_RESULT" | cut -d'|' -f2)" "" "case5a: the redirect's location header is NOT forwarded"
assert_eq "$(wc -l < "$OTHER_LOG" 2>/dev/null || echo 0)" "0" "case5a: the proxy never contacted the other host"
assert_eq "$(wc -l < "$REDIRECT_LOG" 2>/dev/null || echo 0)" "1" "case5a: the proxy made exactly one upstream call"

# 5b: an https upstream whose certificate is NOT trusted is refused (certificate verification),
#     even with NODE_TLS_REJECT_UNAUTHORIZED=0 in the proxy's environment.
# 5c: the same https endpoint WITH its CA trusted is reached (the proxy really speaks https).
if [ "$EP_HTTPS" != "1" ]; then
  skip_case "case5b/5c: no openssl here, so no https fake endpoint — certificate verification not exercised"
else
  UNTRUSTED_RESULT="$(proxy_call "$EP_URL" NODE_TLS_REJECT_UNAUTHORIZED=0)"
  assert_not_contains "$UNTRUSTED_RESULT" "PROXY_NOT_STARTED" "case5b: the key proxy started against the https upstream"
  assert_eq "$(printf '%s' "$UNTRUSTED_RESULT" | cut -d'|' -f1)" "502" "case5b: an untrusted https certificate is refused (no request delivered)"
  assert_eq "$(wc -l < "$EP_LOG" 2>/dev/null || echo 0)" "0" "case5b: the untrusted https endpoint received nothing"
  assert_file_exists "$ENVFAIL" "case5b: the proxy recorded the upstream failure"

  TRUSTED_RESULT="$(proxy_call "$EP_URL" "NODE_EXTRA_CA_CERTS=$EP_CERT")"
  assert_not_contains "$TRUSTED_RESULT" "PROXY_NOT_STARTED" "case5c: the key proxy started against the trusted https upstream"
  assert_eq "$(printf '%s' "$TRUSTED_RESULT" | cut -d'|' -f1)" "200" "case5c: a verified https endpoint is reached (body $(printf '%s' "$TRUSTED_RESULT" | cut -d'|' -f3))"
  assert_eq "$(wc -l < "$EP_LOG" 2>/dev/null || echo 0)" "1" "case5c: exactly one verified https request reached the endpoint"
  assert_contains "$(cat "$EP_LOG")" "$REAL_KEY" "case5c: the real key rode the host proxy's outbound request, not the sandbox"
fi

kill "$EP_PID" "$OTHER_PID" "$REDIRECT_PID" 2>/dev/null || true
wait "$EP_PID" "$OTHER_PID" "$REDIRECT_PID" 2>/dev/null || true
[ "$SKIP_COUNT" -eq 0 ] || echo "有案例略過（SKIP $SKIP_COUNT 項）：略過不算通過"
sealed_fixture_shim_leak_check "remote-sealed"
finalize_test
