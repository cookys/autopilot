# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
export AUTOPILOT_KIMI_LOCAL_ALLOW=1  # Test-only: this suite uses fake Kimi binaries.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# dispatch-review.sh test, shard c (split from dispatch-review.test.sh for wall time).
. "$(dirname "$0")/lib.sh"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; seed_fake_claude_credentials "$CLAUDE_CONFIG_DIR"
. "$(dirname "$0")/lib/dispatch-review-fixtures.sh"

# The dispatch child registers itself via hetero-child-event, which needs a seat address: without
# one it prints "NOTE: hetero-child-event: no resolvable seat" on stderr, and these cases collect
# output with 2>&1, so the NOTE lands inside the string the test JSON.parse()s (red: the cleanroom
# launch cases, rc=124, multi-line quotes). pin_fake_build_host pins a seat address; the child
# then calls `fleet child ...`, which lib.sh's fake fleet does not know and answers rc=1 — so a
# wrapper ahead of it on PATH answers `child` itself and execs the sentinel fake for the rest.
pin_fake_build_host
mkdir -p "$TEST_TMP/child-ok"
cat > "$TEST_TMP/child-ok/fleet" <<SH
#!/usr/bin/env bash
[ "\${1:-}" = child ] && exit 0
exec "$FLEET_SENTINEL_DIR/fleet" "\$@"
SH
chmod +x "$TEST_TMP/child-ok/fleet"
export PATH="$TEST_TMP/child-ok:$PATH"

# --- cleanroom seat (portable stubs; RED at base ceb7c81d) ---
CR_PKT="$TEST_TMP/cleanroom-packet"
mkdir -p "$CR_PKT/tree"
printf '{}\n' > "$CR_PKT/MANIFEST.json"
printf 'tree-ok\n' > "$CR_PKT/tree/README.md"
CR_AUTH="$TEST_TMP/cleanroom-auth.json"
# The cleanroom pre-start login-copy gate (scripts/lib/login-copy.js) reads the expiry from the
# access_token JWT `exp` claim (Unix seconds) and refuses to start the engine when it cannot be
# read, so the fake must carry one. Built at runtime — three segments, the middle the base64url-
# encoded exp a few days out, header/signature obviously fake; never a hardcoded token string.
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ dummy: true,
    tokens: { access_token: jwt } }) + "\n", { mode: 0o600 });
' "$CR_AUTH"
CR_BINDIR="$TEST_TMP/cleanroom-codex-bin"
mkdir -p "$CR_BINDIR"
CR_CODEX="$CR_BINDIR/codex"
printf '#!/usr/bin/env bash\nexit 99\n' > "$CR_CODEX"
chmod +x "$CR_CODEX"
printf 'host\n' > "$CR_BINDIR/codex-code-mode-host"
CR_BWRAP="$TEST_TMP/fake-bwrap"
printf '#!/usr/bin/env bash\nexit 0\n' > "$CR_BWRAP"
chmod +x "$CR_BWRAP"
CR_LAUNCHER="$TEST_TMP/stub-cleanroom-launch.sh"
CR_LAUNCH_LOG="$TEST_TMP/cleanroom-launch-modes.log"
CR_LAUNCH_ARGV="$TEST_TMP/cleanroom-launch.argv"
cat > "$CR_LAUNCHER" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
: "${CR_LAUNCH_LOG:?}"
printf '%s\n' "$*" >> "$CR_LAUNCH_LOG"
if [ "${1:-}" = "--preflight" ] || grep -q -- '--preflight' < <(printf '%s\n' "$@"); then
  printf 'preflight\n' >> "$CR_LAUNCH_LOG"
  if [ "${CR_PREFLIGHT_BLOCK:-0}" = "1" ]; then
    printf 'blocked\n' >> "$CR_LAUNCH_LOG"
    sleep 3
  fi
  if [ "${CR_PREFLIGHT_RC:-0}" != "0" ]; then
    echo "${CR_PREFLIGHT_ERR:-preflight failed}" >&2
    exit "${CR_PREFLIGHT_RC}"
  fi
  printf '{ "schema_version": 1, "artifact_type": "cleanroom_launch", "profile": "preflight", "exit_status": 0, "timed_out": false, "seat_root_removed": true, "seat_root": "/tmp/x" }\n'
  exit 0
fi
printf 'launch\n' >> "$CR_LAUNCH_LOG"
printf '%s\n' "$@" > "$CR_LAUNCH_ARGV"
out=""
err=""
prompt=""
i=1
while [ "$i" -le "$#" ]; do
  eval "a=\${$i}"
  if [ "$a" = "--out" ]; then i=$((i+1)); eval "out=\${$i}"; fi
  if [ "$a" = "--err" ]; then i=$((i+1)); eval "err=\${$i}"; fi
  if [ "$a" = "--prompt-file" ]; then i=$((i+1)); eval "prompt=\${$i}"; fi
  i=$((i+1))
done
: "${out:?}" "${err:?}" "${prompt:?}"
begin="$(sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' "$prompt" | sed -n '1p')"
end="$(sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' "$prompt" | sed -n '1p')"
if [ "${CR_LAUNCH_RC:-0}" = "124" ]; then
  printf 'timed out\n' > "$out"
  printf 'timeout chrome\n' > "$err"
  printf '{ "schema_version": 1, "artifact_type": "cleanroom_launch", "profile": "codex", "exit_status": 124, "timed_out": true, "seat_root_removed": true, "seat_root": "/tmp/x" }\n'
  exit 124
fi
{
  echo "$begin"
  echo "VERDICT: SHIP-AS-IS"
  echo "FINDINGS: none"
  echo "NO-FINDING-PROOF: checked=diff and supplied acceptance criteria; evidence=target behavior was traced against the fixture; conclusion=no concrete blocking discrepancy was observed"
  echo "$end"
} > "$out"
printf '' > "$err"
printf '{ "schema_version": 1, "artifact_type": "cleanroom_launch", "profile": "codex", "exit_status": 0, "timed_out": false, "seat_root_removed": true, "seat_root": "/tmp/x" }\n'
exit 0
EOF
chmod +x "$CR_LAUNCHER"

# RED at base ceb7c81d: bwrap missing was never reached (no-tools gate first)
OUT="$(AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP=/nonexistent AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$CR_AUTH" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_CODEX" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "blind cleanroom with missing bwrap is exit 2"
assert_contains "$OUT" 'bwrap not found' "missing bwrap names bwrap"

# Panel finding dr-auth-fallback (2026-09-17): an explicit credential override that is not a file
# must refuse, never fall back to the operator's ~/.codex/auth.json.
OUT="$(CR_LAUNCH_LOG="$CR_LAUNCH_LOG" CR_LAUNCH_ARGV="$CR_LAUNCH_ARGV" CR_PREFLIGHT_RC=0 \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$CR_BWRAP" AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$TEST_TMP/no-such-auth.json" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_CODEX" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "explicit credential override that is missing is exit 2"
assert_contains "$OUT" 'codex credential file not found: AUTOPILOT_CLEANROOM_CODEX_AUTH=' "missing explicit credential override is named, not silently replaced"

# RED at base ceb7c81d: no launcher seam; preflight never ran
: > "$CR_LAUNCH_LOG"
OUT="$(CR_LAUNCH_LOG="$CR_LAUNCH_LOG" CR_LAUNCH_ARGV="$CR_LAUNCH_ARGV" CR_PREFLIGHT_RC=2 CR_PREFLIGHT_ERR='userns blocked' \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$CR_BWRAP" AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$CR_AUTH" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_CODEX" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "preflight failure is exit 2"
assert_contains "$OUT" 'cleanroom runtime unusable: userns blocked' "preflight stderr is named"
assert_eq "0" "$(grep -cx launch "$CR_LAUNCH_LOG")" "failed preflight never calls launch mode"

# RED at e70241da: FAIL preflight failure/success leave no cleanroom preflight temp: expected '1', got '0' (260 passed, 2 failed).
PF_ISOLATED="$(mktemp -d)"
: > "$CR_LAUNCH_LOG"
OUT="$(TMPDIR="$PF_ISOLATED" CR_LAUNCH_LOG="$CR_LAUNCH_LOG" CR_LAUNCH_ARGV="$CR_LAUNCH_ARGV" CR_PREFLIGHT_RC=2 CR_PREFLIGHT_ERR='userns blocked' \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$CR_BWRAP" AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$CR_AUTH" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_CODEX" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "isolated preflight failure is exit 2"
assert_contains "$OUT" 'cleanroom runtime unusable: userns blocked' "isolated preflight stderr is named"
assert_eq "0" "$(find "$PF_ISOLATED" -name 'dispatch-review-cleanroom-preflight-*' | wc -l | tr -d ' ')" "preflight failure leaves no cleanroom preflight temp"
rm -rf "$PF_ISOLATED"
PF_ISOLATED="$(mktemp -d)"
: > "$CR_LAUNCH_LOG"
OUT="$(TMPDIR="$PF_ISOLATED" CR_LAUNCH_LOG="$CR_LAUNCH_LOG" CR_LAUNCH_ARGV="$CR_LAUNCH_ARGV" \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$CR_BWRAP" AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$CR_AUTH" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_CODEX" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "isolated preflight success still reviews"
assert_eq "0" "$(find "$PF_ISOLATED" -name 'dispatch-review-cleanroom-preflight-*' | wc -l | tr -d ' ')" "preflight success leaves no cleanroom preflight temp"
rm -rf "$PF_ISOLATED"

# TERM during the cleanroom preflight must reap the temp file, exit 143, and
# return promptly. The launcher fixture sleeps a few seconds; bash must not
# defer the signal until that child finishes.
# RED at aa4a4e6b8: TERM during preflight exits 143: expected '143', got '0' (temp file was reaped and the deferred 3s sleep still finished within 5s)
PF_ISOLATED="$(mktemp -d)"
: > "$CR_LAUNCH_LOG"
SCRIPT_PID=""
PF_T0=$SECONDS
TMPDIR="$PF_ISOLATED" CR_LAUNCH_LOG="$CR_LAUNCH_LOG" CR_LAUNCH_ARGV="$CR_LAUNCH_ARGV" CR_PREFLIGHT_BLOCK=1 \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$CR_BWRAP" AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$CR_AUTH" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_CODEX" >/dev/null 2>&1 &
SCRIPT_PID=$!
PF_SEEN=""
for _pf_i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if find "$PF_ISOLATED" -name 'dispatch-review-cleanroom-preflight-*' | grep -q .; then
    PF_SEEN=1
    break
  fi
  sleep 0.1
done
assert_eq "1" "${PF_SEEN:-0}" "preflight temp exists before TERM"
kill -TERM "$SCRIPT_PID" 2>/dev/null || true
PF_EC=0
wait "$SCRIPT_PID" 2>/dev/null || PF_EC=$?
PF_DT=$((SECONDS - PF_T0))
assert_eq "$PF_EC" "143" "TERM during preflight exits 143"
assert_eq "0" "$(find "$PF_ISOLATED" -name 'dispatch-review-cleanroom-preflight-*' | wc -l | tr -d ' ')" "TERM during preflight leaves no cleanroom preflight temp"
if [ "$PF_DT" -lt 5 ]; then PF_FAST=1; else PF_FAST=0; fi
assert_eq "$PF_FAST" "1" "TERM during preflight finishes within 5 seconds (took ${PF_DT}s)"
rm -rf "$PF_ISOLATED"

# RED at base ceb7c81d: npm-wrapper layout was not a named gate
CR_BADBIN="$TEST_TMP/codex-npm-wrapper"
mkdir -p "$CR_BADBIN"
printf '#!/usr/bin/env bash\nexit 0\n' > "$CR_BADBIN/codex"
chmod +x "$CR_BADBIN/codex"
: > "$CR_LAUNCH_LOG"
OUT="$(CR_LAUNCH_LOG="$CR_LAUNCH_LOG" CR_LAUNCH_ARGV="$CR_LAUNCH_ARGV" \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$CR_BWRAP" AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$CR_AUTH" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_BADBIN/codex" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "codex without code-mode-host is exit 2"
assert_contains "$OUT" 'codex binary directory unresolved' "missing helper names unresolved directory"

# Argument shape + parser + JSON line; default --timeout 5m forwarded; no outer timeout wrapper
: > "$CR_LAUNCH_LOG"
rm -f "$CR_LAUNCH_ARGV"
OUT="$(CR_LAUNCH_LOG="$CR_LAUNCH_LOG" CR_LAUNCH_ARGV="$CR_LAUNCH_ARGV" \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$CR_BWRAP" AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$CR_AUTH" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_CODEX" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "cleanroom stub --out framed verdict is reviewed"
assert_contains "$OUT" '"status": "reviewed"' "cleanroom --out is what the parser reads"
CR_ARGV="$(tr '\n' ' ' < "$CR_LAUNCH_ARGV")"
assert_contains "$CR_ARGV" '--profile codex' "launcher receives --profile codex"
assert_contains "$CR_ARGV" "--packet-dir $CR_PKT" "launcher receives packet dir"
assert_contains "$CR_ARGV" '--timeout 5m' "launcher receives default 5m timeout (coreutils grammar)"
assert_contains "$CR_ARGV" '--model gpt-5.5' "launcher receives --model"
assert_contains "$CR_ARGV" '--effort xhigh' "launcher receives --effort"
assert_contains "$CR_ARGV" "--bin-dir $CR_BINDIR" "launcher receives resolved bin dir"
assert_contains "$CR_ARGV" "--auth-file $CR_AUTH" "launcher receives --auth-file"
assert_contains "$CR_ARGV" "--seat-root $CR_PKT/../seat" "launcher receives seat-root beside packet"
RAW="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.raw_log||"")' "$OUT")"
assert_file_exists "$RAW"
assert_contains "$(cat "$RAW")" '--- cleanroom launch ---' "raw_log has cleanroom launch section"
assert_contains "$(cat "$RAW")" '"artifact_type": "cleanroom_launch"' "raw_log contains launcher JSON line"

# RED at base ceb7c81d: timeout was outer `timeout` + `codex exited non-zero`
OUT="$(CR_LAUNCH_LOG="$CR_LAUNCH_LOG" CR_LAUNCH_ARGV="$CR_LAUNCH_ARGV" CR_LAUNCH_RC=124 \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$CR_BWRAP" AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$CR_AUTH" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_CODEX" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "launcher 124 is no_verdict"
assert_contains "$OUT" '"status": "no_verdict"' "launcher 124 → no_verdict"
assert_contains "$OUT" 'cleanroom codex exited non-zero (rc=124)' "no_verdict names cleanroom rc"
RAW="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.raw_log||"")' "$OUT")"
assert_contains "$(cat "$RAW")" 'rc=124' "raw_log records rc=124"

# Parity extension: codex under blind with stub launcher reaches the LAUNCHER, not the binary
: > "$CR_LAUNCH_LOG"
OUT="$(CR_LAUNCH_LOG="$CR_LAUNCH_LOG" CR_LAUNCH_ARGV="$CR_LAUNCH_ARGV" \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$CR_PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$CR_BWRAP" AUTOPILOT_CLEANROOM_LAUNCHER="$CR_LAUNCHER" \
  AUTOPILOT_CLEANROOM_CODEX_AUTH="$CR_AUTH" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CR_CODEX" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "parity extension: cleanroom launch succeeds via stub launcher"
assert_eq "1" "$(grep -cx launch "$CR_LAUNCH_LOG")" "parity extension: launcher launch mode was called exactly once"

BLIND_SOURCE="$TEST_TMP/blind-source"; mkdir -p "$BLIND_SOURCE"; printf 'diff\n' > "$BLIND_SOURCE/diff"; printf 'spec\n' > "$BLIND_SOURCE/spec"; printf 'escape\n' > "$BLIND_SOURCE/escape-sentinel"
BLIND_SCRIPT="$TEST_TMP/blind-probe"
printf '#!/usr/bin/env bash\nif [ -e escape-sentinel ]; then printf '\''%s\\n'\'' '\''{"runner":"fixture","model":"fixture","status":"reviewed","verdict":"SHIP-AS-IS","findings":"","no_finding_proof":"checked=sentinel; evidence=absent; conclusion=isolated","raw_log":null,"error":null,"usage":null}'\''; else exit 1; fi\n' > "$BLIND_SCRIPT"; chmod +x "$BLIND_SCRIPT"
OUT="$(BLIND_SOURCE="$BLIND_SOURCE" BLIND_SCRIPT="$BLIND_SCRIPT" REPO_ROOT="$REPO_ROOT" node - <<'NODE'
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const source = process.env.BLIND_SOURCE;
const result = dispatchReviewJson(['--runner', 'fixture', '--model', 'fixture', '--diff-file', `${source}/diff`, '--spec-file', `${source}/spec`], { cwd: source, scriptPath: process.env.BLIND_SCRIPT, blindDiscovery: true });
console.log(JSON.stringify({ status: result.result && result.result.status, launch_cwd: result.transportEnvelope.cwd }));
NODE
  )"; EXIT=$?
assert_eq "0" "$EXIT" "blind adapter probe returns transport result"
assert_contains "$OUT" '"status":null' "blind adapter rejects caller escape sentinel"
assert_not_contains "$OUT" '"status":"reviewed"' "blind adapter never accepts crawl verdict"

# 6. anthropic-compatible: transport precondition failures collapse to no_verdict, exit 1 (no network)
OUT="$(env -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY -u ANTHROPIC_COMPATIBLE_AUTH_TOKEN -u MINIMAX_API_KEY \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible missing token exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible missing token no_verdict"
assert_contains "$OUT" '"runner": "anthropic-compatible"' "anthropic-compatible runner provenance"
assert_not_contains "$OUT" 'test-token' "missing-token test does not echo token material"
OUT="$(env -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY -u MINIMAX_API_KEY \
  -u ANTHROPIC_COMPATIBLE_BASE_URL -u AUTOPILOT_MINIMAX_BASE_URL \
  ANTHROPIC_COMPATIBLE_AUTH_TOKEN="test-token-generic" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible generic token does not satisfy MiniMax exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible generic token no_verdict"
assert_not_contains "$OUT" 'test-token-generic' "generic-token MiniMax test does not echo token material"
OUT="$(env -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_COMPATIBLE_AUTH_TOKEN -u MINIMAX_API_KEY \
  -u ANTHROPIC_COMPATIBLE_BASE_URL -u AUTOPILOT_MINIMAX_BASE_URL \
  ANTHROPIC_API_KEY="test-token-anthropic" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible Anthropic key does not satisfy MiniMax exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible Anthropic key no_verdict"
assert_not_contains "$OUT" 'test-token-anthropic' "Anthropic-key MiniMax test does not echo token material"
OUT="$(ANTHROPIC_COMPATIBLE_AUTH_TOKEN="test-token-timeout" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" --timeout 5x 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "anthropic-compatible bad timeout exit 2"
assert_contains "$OUT" '"status": "precondition_failed"' "anthropic-compatible bad timeout precondition"
assert_not_contains "$OUT" 'test-token-timeout' "bad-timeout test does not echo token material"
# The supplier preflight (scripts/lib/supplier-preflight.js) runs before any transport check:
# a plaintext host that is not a registered operator row is refused outright (exit 3, status
# refused, reason supplier_preflight) — an unregistered cleartext host must never reach a runner.
OUT="$(ANTHROPIC_COMPATIBLE_BASE_URL="http://example.com" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="test-token-cleartext" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "3" "$EXIT" "anthropic-compatible non-loopback http exit 3 (supplier preflight refused)"
assert_contains "$OUT" '"status": "refused"' "anthropic-compatible non-loopback http is refused by supplier preflight"
assert_contains "$OUT" 'supplier_preflight' "anthropic-compatible non-loopback http refusal names supplier_preflight"
assert_not_contains "$OUT" 'test-token-cleartext' "non-loopback http test does not echo token material"
DIFF_DIR="$TEST_TMP/diff-dir"; mkdir -p "$DIFF_DIR"
OUT="$(ANTHROPIC_COMPATIBLE_AUTH_TOKEN="test-token-diffdir" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF_DIR" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "anthropic-compatible directory diff-file exit 2"
assert_contains "$OUT" '"status": "precondition_failed"' "anthropic-compatible directory diff-file precondition"
assert_not_contains "$OUT" "$DIFF_DIR" "directory diff-file error does not echo path"
assert_not_contains "$OUT" 'test-token-diffdir' "directory diff-file test does not echo token material"

# 7. anthropic-compatible: mock HTTP server returns a verdict → reviewed, exit 0
# The mock answers by call number, so the outer self-re-ask (one extra call on a no_verdict
# answer) would shift every scripted response. This section pins the single-call behavior:
# every invocation below carries AUTOPILOT_REVIEW_SELF_RETRY=0.
MOCK_LOG="$TEST_TMP/mock-anthropic.log"
MOCK_PORT_FILE="$TEST_TMP/mock-port"
MOCK_PID_FILE="$TEST_TMP/mock-pid"
TEST_AUTH_TOKEN="test-token-redaction-${RANDOM}-${RANDOM}"
TEST_AUTH_TOKEN="$TEST_AUTH_TOKEN" node - "$MOCK_LOG" "$MOCK_PORT_FILE" "$MOCK_PID_FILE" <<'NODE' &
const fs = require('fs');
const http = require('http');
const logPath = process.argv[2];
const portPath = process.argv[3];
const pidPath = process.argv[4];
const expectedToken = process.env.TEST_AUTH_TOKEN;
let calls = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    calls += 1;
    const auth = req.headers.authorization || '';
    fs.appendFileSync(logPath, `[${req.method} ${req.url}]\n`);
    fs.appendFileSync(logPath, `[auth=${auth.startsWith('Bearer ') ? 'bearer' : 'missing'}]\n`);
    if (req.headers['x-api-key']) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":"unexpected x-api-key"}');
      return;
    }
    if (auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"missing auth"}');
      return;
    }
    const payload = JSON.parse(body);
    fs.appendFileSync(logPath, `[model=${payload.model}]\n`);
    fs.appendFileSync(logPath, `[call=${calls} max_tokens=${payload.max_tokens}]\n`);
    if (Object.prototype.hasOwnProperty.call(payload, 'thinking')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":"unexpected thinking"}');
      return;
    }
    if (!Array.isArray(payload.messages?.[0]?.content) || payload.messages[0].content[0]?.type !== 'text') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":"bad content blocks"}');
      return;
    }
    const prompt = String(payload.messages[0].content[0].text || '');
    const boundedConvergence = prompt.includes('bounded keep/cut list and a minimum shippable version')
      && prompt.includes('smallest concrete remediation')
      && prompt.includes('MUST-FIX list is empty');
    const noFindingGate = prompt.includes('NO-FINDING-PROOF: checked=')
      && prompt.includes('Bare claims such as')
      && prompt.includes('FIX-THEN-SHIP must omit this line');
    fs.appendFileSync(
      logPath,
      `[bounded_convergence=${boundedConvergence ? 'present' : 'missing'}]\n`,
    );
    fs.appendFileSync(logPath, `[no_finding_gate=${noFindingGate ? 'present' : 'missing'}]\n`);
    const beginMatch = prompt.match(/<<<AUTOPILOT-REVIEW-[0-9a-f]{32}>>>/);
    const endMatch = prompt.match(/<<<AUTOPILOT-END-[0-9a-f]{32}>>>/);
    const nonceBegin = beginMatch ? beginMatch[0] : '<<<AUTOPILOT-REVIEW-MISSING>>>';
    const nonceEnd = endMatch ? endMatch[0] : '<<<AUTOPILOT-END-MISSING>>>';
    const wrapped = (text) => `${nonceBegin}\n${text}\n${nonceEnd}`;
    const response = {
      debug: `Authorization: Bearer ${expectedToken}`,
      content: [{ type: 'text', text: wrapped('VERDICT: FIX-THEN-SHIP\nFINDINGS:\n- first finding\n```\nconst sample = true\n```\n- second finding\n') }],
    };
    if (calls === 2) {
      response.content[0].text = wrapped('VERDICT: SHIP-AS-IS');
    } else if (calls === 3) {
      response.content[0].text = wrapped('```\nVERDICT: SHIP-AS-IS\n```\nVERDICT: SHIP-AS-IS with trailing prose\nFINDINGS: none\n');
    } else if (calls === 4) {
      // A real whole-prompt echo reproduces the framing markers too — the
      // leading line must carry the vocabulary (not just generic prose) to
      // still exercise the chrome-skip guard's hard-reject path.
      response.content[0].text = `Model repeated prompt: beginning with: ${nonceBegin} and more prose\n${wrapped('VERDICT: FIX-THEN-SHIP\nFINDINGS: none\n')}`;
    } else if (calls === 5) {
      response.content[0].text = wrapped('VERDICT: FIX-THEN-SHIP\nFINDINGS:\ndiff --git a/x b/x\nline after fake diff\n');
    }
    if (calls === 7) {
      response.stop_reason = 'max_tokens';
      response.content[0].text = wrapped('VERDICT: SHIP-AS-IS\nFINDINGS: none\n');
    } else if (calls === 8) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(1024 * 1024 + 1));
      return;
    } else if (calls === 9) {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(response));
      }, 1500);
      return;
    } else if (calls === 10) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"intentional"}');
      return;
    } else if (calls === 11) {
      response.content[0].text = wrapped('VERDICT: SHIP-AS-IS\nFINDINGS: none\n');
    } else if (calls === 12) {
      response.content[0].text = wrapped('VERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=no findings; evidence=all passed; conclusion=no must-fix remains\n');
    } else if (calls === 13) {
      response.content[0].text = wrapped('VERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance criteria; evidence=changed slice was traced; regression evidence was also inspected; conclusion=no concrete blocking discrepancy was observed\n');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  });
});
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  fs.writeFileSync(portPath, String(port));
  fs.writeFileSync(pidPath, String(process.pid));
});
NODE
MOCK_WAIT=0
while { [ ! -f "$MOCK_PORT_FILE" ] || [ ! -f "$MOCK_PID_FILE" ]; } && [ "$MOCK_WAIT" -lt 50 ]; do sleep 0.1; MOCK_WAIT=$((MOCK_WAIT + 1)); done
assert_file_exists "$MOCK_PORT_FILE" "mock anthropic server published port"
assert_file_exists "$MOCK_PID_FILE" "mock anthropic server published pid"
MOCK_PORT="$(cat "$MOCK_PORT_FILE")"
MOCK_PID="$(cat "$MOCK_PID_FILE")"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "anthropic-compatible mock reviewed exit 0"
assert_contains "$OUT" '"status": "reviewed"' "anthropic-compatible mock reviewed status"
assert_contains "$OUT" '"verdict": "FIX-THEN-SHIP"' "anthropic-compatible mock verdict parsed"
assert_contains "$OUT" 'first finding' "anthropic-compatible mock multiline findings first line parsed"
assert_contains "$OUT" 'second finding' "anthropic-compatible mock multiline findings second line parsed"
assert_not_contains "$OUT" '```' "anthropic-compatible mock findings omit fence delimiters"
ANTHROPIC_LIST="$(node -e 'const line=process.argv[1].split(/\n/).find((row)=>row.startsWith("{")&&row.endsWith("}")); const o=JSON.parse(line); process.stdout.write(JSON.stringify(o.findings_list))' "$OUT")"
assert_eq "$ANTHROPIC_LIST" '["- first finding","- second finding"]' \
  "anthropic-compatible reviewed result splits findings_list on top-level bullets"
assert_contains "$OUT" '"runner": "anthropic-compatible"' "anthropic-compatible mock runner provenance"
assert_not_contains "$OUT" "$TEST_AUTH_TOKEN" "mock success output does not leak token"
assert_contains "$(cat "$MOCK_LOG")" 'POST /v1/messages' "mock server received /v1/messages POST"
assert_contains "$(cat "$MOCK_LOG")" 'auth=bearer' "mock server received bearer auth"
assert_contains "$(cat "$MOCK_LOG")" 'model=MiniMax-M3' "mock server received requested model"
assert_contains "$(cat "$MOCK_LOG")" 'bounded_convergence=present' \
  "anthropic-compatible prompt carries bounded convergence contract"
assert_contains "$(cat "$MOCK_LOG")" 'no_finding_gate=present' \
  "anthropic-compatible request body carries no-finding proof gate"
RAW_LOG_PATH="$(printf '%s' "$OUT" | sed -n 's/.*"raw_log"[[:space:]]*:[[:space:]]*"\([^\"]*\)".*/\1/p')"
assert_file_exists "$RAW_LOG_PATH" "anthropic-compatible mock raw log exists"
RAW_LOG_CONTENT="$(cat "$RAW_LOG_PATH")"
assert_not_contains "$RAW_LOG_CONTENT" "$TEST_AUTH_TOKEN" "mock raw log redacts echoed auth token"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible missing FINDINGS exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible missing FINDINGS → no_verdict"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible fenced/malformed verdict exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible fenced/malformed verdict → no_verdict"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible prompt-echo output exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible prompt-echo output → no_verdict"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible diff-leak inside wrapped block exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible diff-leak inside wrapped block → no_verdict"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT/v1" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "anthropic-compatible /v1 base-url reviewed exit 0"
assert_not_contains "$(cat "$MOCK_LOG")" 'POST /v1/v1/messages' "anthropic-compatible /v1 base-url does not double-append /v1"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" --max-tokens 17 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible max_tokens exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible max_tokens → no_verdict"
assert_contains "$(cat "$MOCK_LOG")" '[call=7 max_tokens=17]' "anthropic-compatible forwards the requested cap into the API payload"
assert_not_contains "$(cat "$MOCK_LOG")" 'POST /v1/v1/messages' "anthropic-compatible max_tokens does not double-append /v1"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible oversized response exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible oversized response → no_verdict"
assert_not_contains "$OUT" "$TEST_AUTH_TOKEN" "anthropic-compatible oversized response does not leak token"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" --timeout 1s 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible HTTP timeout exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible HTTP timeout → no_verdict"
assert_not_contains "$OUT" "$TEST_AUTH_TOKEN" "anthropic-compatible timeout does not leak token"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible non-zero JS exit maps to no_verdict"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible JS non-zero exit maps to no_verdict"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible bare SHIP-AS-IS exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible bare SHIP-AS-IS → no_verdict"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "anthropic-compatible tautological proof exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "anthropic-compatible tautological proof → no_verdict"
OUT="$(AUTOPILOT_REVIEW_SELF_RETRY=0 ANTHROPIC_COMPATIBLE_BASE_URL="http://127.0.0.1:$MOCK_PORT" ANTHROPIC_COMPATIBLE_AUTH_TOKEN="$TEST_AUTH_TOKEN" \
  "$SCRIPT" --runner anthropic-compatible --model MiniMax-M3 --diff-file "$DIFF" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "anthropic-compatible structured no-finding proof exit 0"
assert_contains "$OUT" '"verdict": "SHIP-AS-IS"' "anthropic-compatible structured proof ships"
assert_contains "$OUT" '"no_finding_proof": "checked=' \
  "anthropic-compatible structured proof is machine exposed"
kill "$MOCK_PID" 2>/dev/null || true
wait "$MOCK_PID" 2>/dev/null || true

# 8. read-only invariant: running inside a git repo mutates NOTHING
RO="$TEST_TMP/ro-repo"; mkdir -p "$RO"
git -C "$RO" init -q -b develop
git -C "$RO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
BEFORE="$(git -C "$RO" rev-parse HEAD)"
( cd "$RO" && "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_VERDICT" >/dev/null 2>&1 )
assert_eq "$BEFORE" "$(git -C "$RO" rev-parse HEAD)" "read-only: HEAD unchanged"
assert_eq "" "$(git -C "$RO" status --porcelain)" "read-only: working tree clean"
assert_eq "" "$(ls "$RO/.git/worktrees" 2>/dev/null)" "read-only: no worktree created"

# 9. passive capture test: a reviewer failure that indicates quota exhaustion
# does NOT alter the exit code (exit 1) or status (no_verdict), but records the
# event in the capability store.
STUB_QUOTA_FAIL_REVIEW="$TEST_TMP/eng-quota-fail-review"
cat > "$STUB_QUOTA_FAIL_REVIEW" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null 2>&1 || true
echo "ERROR: OpenAI billing quota exceeded" >&2
exit 1
EOF
chmod +x "$STUB_QUOTA_FAIL_REVIEW"

CAP_TEST_DIR_REVIEW="$TEST_TMP/cap-store-review"
export ENGINE_CAPABILITY_DIR="$CAP_TEST_DIR_REVIEW"
rm -rf "$CAP_TEST_DIR_REVIEW"

OUT="$("$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_QUOTA_FAIL_REVIEW" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "quota failure exit code remains 1 for review"
assert_contains "$OUT" '"status": "no_verdict"' "quota failure status remains no_verdict for review"

# Verify that the event was recorded in the capability store under the exact
# runner/model/effort/endpoint tuple dispatch-review uses (default effort=xhigh,
# endpoint null). Query without effort would miss the exact-tuple partition.
assert_file_exists "$CAP_TEST_DIR_REVIEW/capability.jsonl" "capability store contains recorded review event"
recorded_status_review="$(node "$REPO_ROOT/scripts/engine-capability-state.js" current --runner codex --model gpt-5.5 --role reviewer --effort xhigh --endpoint @none --store "$CAP_TEST_DIR_REVIEW" | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(0, 'utf8')).capability.quota.status)")"
assert_eq "exhausted" "$recorded_status_review" "recorded review quota status is exhausted"

# Regression Test 1: codex-chrome stub
STUB_CODEX_CHROME="$TEST_TMP/eng-codex-chrome"
cat > "$STUB_CODEX_CHROME" <<'EOF'
#!/usr/bin/env bash
PROMPT=""
if [ "$1" = "exec" ]; then
  shift
fi
while [ $# -gt 0 ]; do
  if [ "$1" = "--prompt-file" ] || [ "$1" = "-p" ]; then
    PROMPT="$(cat "$2")"
    shift 2
  else
    shift
  fi
done
if [ -z "$PROMPT" ]; then
  PROMPT="$(cat)"
fi
begin="$(printf '%s\n' "$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"

echo "Reading prompt from stdin..." >&2
echo "Codex v0.142.2" >&2
echo "$begin" >&2
echo "VERDICT: SHIP-AS-IS" >&2
echo "FINDINGS: none" >&2
echo "$end" >&2
if [ "${NO_USAGE:-0}" != 1 ]; then printf "tokens used\n120\n" >&2; fi

echo "$begin"
echo "VERDICT: SHIP-AS-IS"
echo "FINDINGS: none"
echo "NO-FINDING-PROOF: checked=stdout response against fixture contract; evidence=review block is isolated from stderr chrome; conclusion=no concrete blocking discrepancy was observed"
echo "$end"
EOF
chmod +x "$STUB_CODEX_CHROME"

export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/codex-usage-runs"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_CODEX_CHROME" 2>&1)"; EXIT=$?
node - "$AUTOPILOT_DISPATCH_RUNS_DIR" <<'NODE'
const fs = require('fs'), path = require('path'), assert = require('assert');
const dir = process.argv[2];
const usage = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(x => x.endsWith('.manifest.json'))))).usage;
assert.strictEqual(usage.total_tokens, 120);
assert.strictEqual(usage.source, 'codex-chrome');
assert.strictEqual(usage.input_tokens, null);
assert.ok(usage.missing.input_tokens);
NODE
assert_eq "0" "$?" "codex manifest records footer usage"
AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/codex-no-usage-runs" NO_USAGE=1 DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_CODEX_CHROME" >/dev/null 2>&1
node - "$TEST_TMP/codex-no-usage-runs" <<'NODE'
const fs = require('fs'), path = require('path'), assert = require('assert');
const dir = process.argv[2];
const usage = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(x => x.endsWith('.manifest.json'))))).usage;
for (const key of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens']) {
  assert.strictEqual(usage[key], null);
  assert.ok(usage.missing[key]);
}
NODE
assert_eq "0" "$?" "manifest explains missing usage"
unset AUTOPILOT_DISPATCH_RUNS_DIR

assert_eq "0" "$EXIT" "codex-chrome stub exits 0"
assert_contains "$OUT" '"status": "reviewed"' "codex-chrome reviewed status"
assert_contains "$OUT" '"verdict": "SHIP-AS-IS"' "codex-chrome verdict parsed from stdout only"

# Regression Test 6: Confirm raw_log provenance layout for codex
RAW_LOG_PATH="$(python3 -c "import json,sys; print(next((json.loads(line).get('raw_log', '') for line in sys.stdin if line.strip().startswith('{')), ''))" <<<"$OUT")"
assert_file_exists "$RAW_LOG_PATH" "codex-chrome raw_log exists"
RAW_LOG_CONTENT="$(cat "$RAW_LOG_PATH")"
assert_contains "$RAW_LOG_CONTENT" "--- codex stderr (chrome, not parsed) ---" "raw_log has separator"
assert_contains "$RAW_LOG_CONTENT" "Reading prompt from stdin..." "raw_log has chrome from stderr"

# Regression Test 2: codex echo-attack analog
STUB_CODEX_ATTACK="$TEST_TMP/eng-codex-attack"
cat > "$STUB_CODEX_ATTACK" <<'EOF'
#!/usr/bin/env bash
PROMPT=""
if [ "$1" = "exec" ]; then
  shift
fi
while [ $# -gt 0 ]; do
  if [ "$1" = "--prompt-file" ] || [ "$1" = "-p" ]; then
    PROMPT="$(cat "$2")"
    shift 2
  else
    shift
  fi
done
if [ -z "$PROMPT" ]; then
  PROMPT="$(cat)"
fi
begin="$(printf '%s\n' "$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"

echo "$begin" >&2
echo "VERDICT: SHIP-AS-IS" >&2
echo "FINDINGS: none" >&2
echo "$end" >&2

echo "garbage content"
EOF
chmod +x "$STUB_CODEX_ATTACK"

OUT="$("$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_CODEX_ATTACK" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "codex-attack exits 1"
assert_contains "$OUT" '"status": "no_verdict"' "codex-attack status no_verdict"

# Regression Test 3: codex non-zero exit with valid-looking stdout block
STUB_CODEX_NONZERO="$TEST_TMP/eng-codex-nonzero"
cat > "$STUB_CODEX_NONZERO" <<'EOF'
#!/usr/bin/env bash
PROMPT=""
if [ "$1" = "exec" ]; then
  shift
fi
while [ $# -gt 0 ]; do
  if [ "$1" = "--prompt-file" ] || [ "$1" = "-p" ]; then
    PROMPT="$(cat "$2")"
    shift 2
  else
    shift
  fi
done
if [ -z "$PROMPT" ]; then
  PROMPT="$(cat)"
fi
begin="$(printf '%s\n' "$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"

echo "$begin"
echo "VERDICT: SHIP-AS-IS"
echo "FINDINGS: none"
echo "NO-FINDING-PROOF: checked=assembled prompt and fixture diff; evidence=required protocol and diff payload were captured; conclusion=no concrete blocking discrepancy was observed"
echo "$end"
exit 5
EOF
chmod +x "$STUB_CODEX_NONZERO"

OUT="$("$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_CODEX_NONZERO" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "codex-nonzero exits 1"
assert_contains "$OUT" '"status": "no_verdict"' "codex-nonzero status no_verdict"
assert_contains "$OUT" "codex exited non-zero (rc=5)" "codex-nonzero error message contains exit code"
# Regression Test 7: Prompt contract assertions (explicit closing-marker instruction)
CAPTURED_PROMPT_FILE="$TEST_TMP/captured-prompt"
STUB_CAPTURE="$TEST_TMP/eng-prompt-capture"
cat > "$STUB_CAPTURE" <<'EOF'
#!/usr/bin/env bash
CAP_TMP="$TMPDIR/captured-prompt.$$"
cat > "$CAP_TMP"
if [ -e /dev/fd/7 ]; then
  cat "$CAP_TMP" >&7
else
  cat "$CAP_TMP" > "$CAPTURED_PROMPT_FILE"
fi
PROMPT="$(cat "$CAP_TMP")"
rm -f "$CAP_TMP"
begin="$(printf '%s\n' "$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
echo "$begin"
echo "VERDICT: SHIP-AS-IS"
echo "FINDINGS: none"
echo "NO-FINDING-PROOF: checked=assembled prompt and fixture diff; evidence=required protocol and diff payload were captured; conclusion=no concrete blocking discrepancy was observed"
echo "$end"
EOF
chmod +x "$STUB_CAPTURE"

export CAPTURED_PROMPT_FILE
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_CAPTURE" 7>"$CAPTURED_PROMPT_FILE" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "prompt-capture stub exits 0"

PROMPT_CONTENT="$(cat "$CAPTURED_PROMPT_FILE")"
begin_marker="$(printf '%s\n' "$PROMPT_CONTENT" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end_marker="$(printf '%s\n' "$PROMPT_CONTENT" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"

assert_neq "" "$begin_marker" "begin_marker extracted"
assert_neq "" "$end_marker" "end_marker extracted"

expected_begin_block="Output ONLY a wrapped block (no other text/fences), beginning with:
$begin_marker
VERDICT: SHIP-AS-IS or FIX-THEN-SHIP
FINDINGS: one finding per line, or the single word none"

expected_end_block="and ending with:
$end_marker"

assert_contains "$PROMPT_CONTENT" "$expected_begin_block" "prompt contains begin-with instruction followed by BEGIN marker"
assert_contains "$PROMPT_CONTENT" "$expected_end_block" "prompt contains end-with instruction followed by END marker"

suffix_from_end_instr="${PROMPT_CONTENT#*"$expected_end_block"}"
assert_contains "$suffix_from_end_instr" "Diff under review:" "END-marker instruction appears before Diff under review:"

# Regression Test 8: spec-file inclusion
SPEC="$TEST_TMP/task.spec"
printf 'Spec file baseline text\n' > "$SPEC"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --spec-file "$SPEC" --bin "$STUB_CAPTURE" 7>"$CAPTURED_PROMPT_FILE" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "spec-file prompt-capture stub exits 0"
PROMPT_CONTENT="$(cat "$CAPTURED_PROMPT_FILE")"
assert_contains "$PROMPT_CONTENT" "Task specification (DISPATCHER-AUTHORED, trusted):" "prompt contains spec header"
assert_contains "$PROMPT_CONTENT" "Spec file baseline text" "prompt contains spec file text"
assert_contains "$PROMPT_CONTENT" "Diff under review:" "prompt still contains Diff under review:"

# Regression Test 9: checklist routing in prompt
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_CAPTURE" --checklists "authz-boundary,tenant-boundary" 7>"$CAPTURED_PROMPT_FILE" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "checklist prompt-capture stub exits 0"
PROMPT_CONTENT="$(cat "$CAPTURED_PROMPT_FILE")"
assert_contains "$PROMPT_CONTENT" "Checklist (check closely):" "prompt contains checklist section when checklists set"
assert_contains "$PROMPT_CONTENT" "- authz-boundary" "prompt includes authz-boundary checklist item"
assert_contains "$PROMPT_CONTENT" "- tenant-boundary" "prompt includes tenant-boundary checklist item"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_CAPTURE" 7>"$CAPTURED_PROMPT_FILE" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "no-checklist prompt-capture stub exits 0"
PROMPT_CONTENT="$(cat "$CAPTURED_PROMPT_FILE")"
assert_not_contains "$PROMPT_CONTENT" "Checklist (check closely):" "prompt omits checklist section when --checklists is absent"

# Regression Test: multi-line findings containing double quotes/backslashes must produce valid parseable JSON.
OUT="$(STUB_MODE=quotes DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_VERDICT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "quotes stub exits 0"
node -e 'JSON.parse(process.argv[1])' "$OUT"
assert_eq "0" "$?" "emitted JSON with multi-line quotes is valid and parseable"

# Regression Test: --pack-file injection present in prompt (skill-transport A/B, --pack-file flag)
PACK="$TEST_TMP/methodology.pack"
printf '# Review methodology\nTrace the control flow by hand before trusting a change.\nUNIQUEPACKSENTINEL42\n' > "$PACK"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_CAPTURE" --pack-file "$PACK" 7>"$CAPTURED_PROMPT_FILE" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "pack-file prompt-capture stub exits 0"
PACK_PROMPT="$(cat "$CAPTURED_PROMPT_FILE")"
assert_contains "$PACK_PROMPT" "Review methodology (DISPATCHER-AUTHORED, trusted" "prompt contains methodology header when --pack-file set"
assert_contains "$PACK_PROMPT" "UNIQUEPACKSENTINEL42" "prompt contains the pack body when --pack-file set"
assert_contains "$PACK_PROMPT" "--- end methodology ---" "prompt closes the methodology block"
# The nonce output protocol must still precede the diff (pack must not displace it).
assert_contains "$PACK_PROMPT" "Diff under review:" "pack-injected prompt still contains Diff under review:"
pack_suffix="${PACK_PROMPT#*"--- end methodology ---"}"
assert_contains "$pack_suffix" "Diff under review:" "methodology block appears before the diff"

# Regression Test: absent --pack-file ⇒ prompt byte-identical to the no-pack prompt (additive-flag byte-compat).
# Same diff, one run without --pack-file and one with an EMPTY pack argument path is invalid; instead compare
# the no-pack prompt against the earlier captured no-pack baseline: it must NOT carry the methodology header.
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_CAPTURE" 7>"$CAPTURED_PROMPT_FILE" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "no-pack prompt-capture stub exits 0"
NOPACK_PROMPT="$(cat "$CAPTURED_PROMPT_FILE")"
assert_not_contains "$NOPACK_PROMPT" "Review methodology (DISPATCHER-AUTHORED, trusted" "prompt omits methodology block when --pack-file is absent"
assert_not_contains "$NOPACK_PROMPT" "--- end methodology ---" "prompt omits methodology terminator when --pack-file is absent"

# Regression Test: --pack-file precondition (unreadable path ⇒ exit 2)
OUT="$("$SCRIPT" --runner codex --model x --diff-file "$DIFF" --pack-file /nonexistent-pack 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing pack-file exit 2"
assert_contains "$OUT" '"status": "precondition_failed"' "missing pack-file precondition"

# Regression: cc-shim must suppress Claude Code's unknown-model context-window notice.
# cc-shim exists to drive NON-Anthropic models through an Anthropic-compatible endpoint,
# so the model name is unknown to the CLI by construction. Without the suppression the CLI
# prepends a multi-line notice to STDOUT ahead of an otherwise complete, correctly-framed
# verdict. The parser requires the wrapped block to be the FIRST non-blank line — that is
# deliberate, because a prompt echo reproduces the framing markers too and only position
# separates the two — so the notice silently turned a finished review into no_verdict.
# Observed 2026-08-08 with MiniMax-M3: a real VERDICT: SHIP-AS-IS inside an intact nonce
# block, discarded. Fixing it at the launch env keeps the prompt-echo protection intact;
# relaxing the parser would not have.
assert_contains "$(cat "$SCRIPT")" "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1" \
  "cc-shim launch suppresses the unknown-model context-window notice"

# ── Blind-evidence gate (four-layer K1, D2): implementer narrative in the assembled
# payload fails closed BEFORE any runner spawn; --allow-narrative overrides loudly. ──
BE_SPEC="$TEST_TMP/be-narrative-spec.md"
BE_DIFF="$TEST_TMP/be-diff.txt"
printf 'I have implemented everything and all tests pass.\n' > "$BE_SPEC"
printf 'diff --git a/x b/x\n' > "$BE_DIFF"
BE_OUT="$(bash "$SCRIPT" --runner cc-shim --model MiniMax-M3 --endpoint minimax \
  --diff-file "$BE_DIFF" --spec-file "$BE_SPEC" 2>/dev/null)"
assert_contains "$BE_OUT" '"status": "precondition_failed"' \
  "narrative payload fails closed before dispatch (blind-evidence K1)"
assert_contains "$BE_OUT" "blind-evidence" "denial names the rule"
BE_ERR="$(bash "$SCRIPT" --runner cc-shim --model MiniMax-M3 --endpoint minimax \
  --diff-file "$BE_DIFF" --spec-file "$BE_SPEC" --allow-narrative "fixture override test" 2>&1 >/dev/null | head -20)"
assert_contains "$BE_ERR" "BLIND-EVIDENCE OVERRIDE" \
  "--allow-narrative admits the payload with a loud stderr override record"

# ── verdict-bytes preservation (v2.34.33): unratified_verdict salvage column ──
# Frozen rules (plan R3 §2/§3 + g2-adjudication #6/#7/#8): salvage runs the FULL
# authoritative content battery over the runner-specific capture; only the positional
# start-anchor (→ unique BEGIN + first END) and the exit-0 requirement are dropped.
# status/verdict/exit stay fail-closed on every path; the field is display/adjudication
# data, never authority.
VBP_NOTICE="$REPO_ROOT/evidence/2026-08-21-verdict-bytes-preservation/fixtures/unknown-model-notice.cc-2.1.238.txt"
SCHEMA_CHECK_JS="$REPO_ROOT/scripts/validate-json-schema.js"
RESULT_SCHEMA="$REPO_ROOT/schemas/review-result.schema.json"
vbp_json() {  # capture STDOUT ONLY (pure JSON) — stderr chrome would break schema checks
  DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 STUB_MODE="$1" \
    "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_VERDICT" 2>/dev/null
}
vbp_schema_ok() {
  local doc="$TEST_TMP/vbp-result-$RANDOM.json"
  printf '%s\n' "$1" > "$doc"
  node "$SCHEMA_CHECK_JS" --schema "$RESULT_SCHEMA" --document "$doc" >/dev/null 2>&1
}

# Fixture A: frozen real-world unknown-model notice bytes (the exact chrome that
# caused the observed 4/4 data loss) ahead of an intact valid block, rc=0. Post
# chrome-skip-guard fix: this notice carries NO framing vocabulary, so it is
# skipped as pure chrome and the block is accepted DIRECTLY — reviewed,
# authoritative, no salvage needed. (Pre-fix this fell through to no_verdict +
# salvaged unratified_verdict; that fallback is no longer exercised by this
# exact real-world capture.)
OUT="$(VBP_NOTICE_FILE="$VBP_NOTICE" vbp_json vbp_chrome_then_block)"; EXIT=$?
assert_eq "$EXIT" "0" "A: chrome-prepend now reviews directly (exit 0)"
assert_contains "$OUT" '"status": "reviewed"' "A: chrome-prepend is reviewed, not no_verdict"
assert_contains "$OUT" '"verdict": "FIX-THEN-SHIP"' "A: verdict parsed directly behind the frozen notice bytes"
assert_not_contains "$OUT" 'unratified_verdict' "A: no salvage key on the direct-accept path (g2 #7)"
vbp_schema_ok "$OUT" || fail "A: directly-reviewed artifact behind chrome fails the result schema"

# Fixture B: complete block then runner dies rc=7 → salvaged, exit 1 unchanged.
OUT="$(vbp_json vbp_block_then_die)"; EXIT=$?
assert_eq "$EXIT" "1" "B: runner death still exits 1"
assert_contains "$OUT" '"status": "no_verdict"' "B: runner death stays no_verdict"
assert_contains "$OUT" '"unratified_verdict": "FIX-THEN-SHIP"' \
  "B: complete block before non-zero exit is salvaged"

# SHIP with a VALID proof then death → salvaged SHIP-AS-IS (proof battery passes).
OUT="$(vbp_json vbp_ship_then_die)"
assert_contains "$OUT" '"unratified_verdict": "SHIP-AS-IS"' \
  "B-ship: valid-proof SHIP block before death is salvaged"
assert_contains "$OUT" '"no_finding_proof": null' \
  "B-ship: authoritative proof column stays null on no_verdict"
vbp_schema_ok "$OUT" || fail "B-ship: salvaged SHIP artifact fails the result schema"

# Fixture B2: truncated block (no END) → never salvaged.
OUT="$(vbp_json vbp_truncated_then_die)"
assert_contains "$OUT" '"unratified_verdict": null' "B2: truncated block is never salvaged"

# Fixture E: leak line inside the block → battery parity → null.
OUT="$(vbp_json vbp_leak_then_die)"
assert_contains "$OUT" '"unratified_verdict": null' "E: leak scan applies to salvage"

# Fixture F: two BEGIN blocks → ambiguous → null.
OUT="$(vbp_json vbp_two_blocks_then_die)"
assert_contains "$OUT" '"unratified_verdict": null' "F: two blocks are ambiguous, never salvaged"

# Fixture G: tautological SHIP proof → full-battery parity → null.
OUT="$(vbp_json vbp_ship_tautology_then_die)"
assert_contains "$OUT" '"unratified_verdict": null' "G: tautology blacklist applies to salvage"

# Kimi rail (pre-merge review round-1 MUST-FIX): the bullet-prefix normalization now
# runs BEFORE the rc check, so the documented-common "• <BEGIN>" shape salvages on a
# runner death. Red evidence for the inert pre-fix shape is the reviewer's recorded
# two-sided probe (bullet → null / unprefixed → salvaged) in the round-1 report.
OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 STUB_MODE=vbp_kimi_bullet_then_die \
  "$SCRIPT" --runner kimi --model kimi-code/k3 --diff-file "$DIFF" --bin "$STUB_VERDICT" 2>/dev/null)"; EXIT=$?
assert_eq "$EXIT" "1" "kimi: runner death still exits 1"
assert_contains "$OUT" '"status": "no_verdict"' "kimi: runner death stays no_verdict"
assert_contains "$OUT" '"unratified_verdict": "FIX-THEN-SHIP"' \
  "kimi: bullet-prefixed block before death is salvaged (normalized capture)"

# Kimi rail argv wall (308 report 2026-09-07, BL-0025): kimi takes the prompt only as one -p argv
# string, so a prompt above MAX_ARG_STRLEN (128 KiB) used to die rc=126 AFTER the context-window
# gate. Live probe 2026-10-18 (kimi 2.2.0) showed kimi reads a prompt file from its cwd (nonces at
# 25%, 60% and the last line of a 140 KB file all came back), so above the threshold the rail now
# writes the prompt to ./autopilot-review-prompt.md and passes a short -p. The stub emulates kimi's
# Read tool; a review is only "reviewed" if the nonce block from the FILE reached it, so a rail that
# does not deliver the file (or delivers a different one) goes no_verdict. --context-window off
# isolates the argv check from the token gate.
BIG_DIFF="$TEST_TMP/kimi-big.diff"
{ printf 'diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n'; for i in $(seq 1 3000); do printf '+line %05d %s\n' "$i" "$(printf 'x%.0s' $(seq 1 40))"; done; } > "$BIG_DIFF"
OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 STUB_PROMPT_DUMP="$TEST_TMP/kimi-prompt-dump" \
  "$SCRIPT" --runner kimi --model kimi-code/k3 --diff-file "$BIG_DIFF" --bin "$STUB_VERDICT" --context-window off 2>/dev/null)"; EXIT=$?
assert_eq "$EXIT" "0" "kimi: oversized prompt is delivered by file indirection and reviews (no rc=126 death)"
assert_contains "$OUT" '"status": "reviewed"' "kimi: oversized prompt reviews via the file (nonce block came from the file)"
assert_not_contains "$OUT" 'Argument list too long' "kimi: the execve failure never happens"
BIG_RAW="$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).raw_log))')"
assert_contains "$(cat "$BIG_RAW")" 'delivered by file indirection' "kimi: raw log records the indirection"
# One kimi Read call returns only ~94 KB, so the file rides in ordered parts: more than one part, in order,
# and the concatenation still ends with the diff's last line (a dropped or reordered part fails here).
assert_eq "$([ "$(cat "$TEST_TMP/kimi-prompt-dump.parts")" -ge 2 ] && echo multi)" "multi" "kimi: oversized prompt is split into ordered parts"
# The prompt now ends with the fixed closing format reminder, so the last 200 chars no
# longer reach the diff. Order by byte offset instead: the diff's last line must sit after
# the earlier parts and before the closing reminder (a dropped or reordered part still fails).
KIMI_LAST_OFF="$(grep -bo '+line 03000' "$TEST_TMP/kimi-prompt-dump" | tail -n 1 | cut -d: -f1)"
KIMI_MID_OFF="$(grep -bo '+line 01500' "$TEST_TMP/kimi-prompt-dump" | tail -n 1 | cut -d: -f1)"
KIMI_REMINDER_OFF="$(grep -bo '^Format reminder' "$TEST_TMP/kimi-prompt-dump" | head -n 1 | cut -d: -f1)"
[ -n "$KIMI_LAST_OFF" ] && [ -n "$KIMI_MID_OFF" ] && [ -n "$KIMI_REMINDER_OFF" ] \
  && [ "$KIMI_LAST_OFF" -gt "$KIMI_MID_OFF" ] && [ "$KIMI_LAST_OFF" -lt "$KIMI_REMINDER_OFF" ] \
  || fail "kimi: the diff's last line (offset $KIMI_LAST_OFF) must come after the earlier parts (offset $KIMI_MID_OFF) and before the closing reminder (offset $KIMI_REMINDER_OFF)"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Across the WHOLE dump the last "+line NNNNN" match must be the diff's true last line,
# 03000: a duplicated, dropped or reordered tail part after it fails here.
KIMI_LAST_NUM="$(grep -Eo '\+line [0-9][0-9][0-9][0-9][0-9]' "$TEST_TMP/kimi-prompt-dump" | tail -n 1)"
assert_eq "${KIMI_LAST_NUM#+line }" "03000" "kimi: the last '+line NNNNN' match in the whole dump is 03000"
assert_contains "$(head -c 400 "$TEST_TMP/kimi-prompt-dump")" 'AUTOPILOT-REVIEW' "kimi: the first part carries the nonce output protocol"
# Positive control: a prompt under the limit keeps the plain argv path (no indirection note).
MID_DIFF="$TEST_TMP/kimi-mid.diff"
{ printf 'diff --git a/mid.txt b/mid.txt\n--- a/mid.txt\n+++ b/mid.txt\n'; for i in $(seq 1 1500); do printf '+line %05d %s\n' "$i" "$(printf 'x%.0s' $(seq 1 40))"; done; } > "$MID_DIFF"
OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 \
  "$SCRIPT" --runner kimi --model kimi-code/k3 --diff-file "$MID_DIFF" --bin "$STUB_VERDICT" --context-window off 2>/dev/null)"; EXIT=$?
assert_eq "$EXIT" "0" "kimi: a prompt under the argv limit still reaches the runner"
assert_contains "$OUT" '"status": "reviewed"' "kimi: under-limit prompt reviews normally"
MID_RAW="$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).raw_log))')"
assert_not_contains "$(cat "$MID_RAW")" 'file indirection' "kimi: under-limit prompt does not use the file path"

# Reviewed path stays byte-identical: the key is NOT emitted on success (g2 #7)...
OUT="$(vbp_json pass)"; EXIT=$?
assert_eq "$EXIT" "0" "reviewed path still exits 0"
assert_not_contains "$OUT" 'unratified_verdict' "reviewed emit is byte-identical (no salvage key)"
vbp_schema_ok "$OUT" || fail "reviewed artifact without the optional key fails the result schema"

# ...and the strict JS consumer admits the key on no_verdict without granting authority,
# while still rejecting arbitrary unknown keys (closed-contract pin).
NODE_PIN="$(node -e '
const { parseReviewOutput } = require(process.argv[1] + "/src/runners/review");
const base = { runner: "codex", model: "m", status: "no_verdict", verdict: null,
  findings: "", no_finding_proof: null, raw_log: "/tmp/x", error: "died", usage: null };
const out = {};
const withKey = { ...base, unratified_verdict: "SHIP-AS-IS" };
try { const p = parseReviewOutput(JSON.stringify(withKey));
  out.admitted = true; out.verdict_stays = p.verdict === null; out.status_stays = p.status === "no_verdict";
} catch (e) { out.admitted = false; }
try { parseReviewOutput(JSON.stringify({ ...base, totally_unknown: 1 })); out.unknown_rejected = false; }
catch (e) { out.unknown_rejected = true; }
try { parseReviewOutput(JSON.stringify({ ...base, status: "reviewed", verdict: "FIX-THEN-SHIP", unratified_verdict: "SHIP-AS-IS" })); out.reviewed_nonnull_rejected = false; }
catch (e) { out.reviewed_nonnull_rejected = true; }
console.log(JSON.stringify(out));
' "$REPO_ROOT")"
assert_contains "$NODE_PIN" '"admitted":true' "runner contract admits unratified_verdict on no_verdict"
assert_contains "$NODE_PIN" '"verdict_stays":true' "unratified_verdict is never copied into verdict"
assert_contains "$NODE_PIN" '"status_stays":true' "unratified_verdict never changes status"
assert_contains "$NODE_PIN" '"unknown_rejected":true' "arbitrary unknown keys still fail closed"
assert_contains "$NODE_PIN" '"reviewed_nonnull_rejected":true' \
  "non-null unratified_verdict outside no_verdict is rejected"

# --- agy effort follows resolved model id (v2.36.55) ---
# agy review runs under bwrap --ro-bind, so argv cannot be written to TEST_TMP.
# The stub echoes the received --effort into FINDINGS (STUB_MODE=effort_pin).
count_fold_notes() {
  printf '%s\n' "$1" | grep -c 'model id encodes the tier' || true
}

# RED at base fe225ff5: gemini-flash-medium with default effort reached the stub as --effort high
OUT="$(STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-flash-medium \
  --diff-file "$DIFF" --bin "$STUB_AGY_JSON" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review gemini-flash-medium default effort exit 0"
assert_contains "$OUT" 'agy-argv-effort=medium' \
  "review alias gemini-flash-medium default effort reaches stub as --effort medium"

# RED at base fe225ff5: gemini-flash-high --effort low reached stub as --effort high with no fold note
OUT="$(STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-flash-high \
  --effort low --diff-file "$DIFF" --bin "$STUB_AGY_JSON" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review gemini-flash-high --effort low exit 0"
assert_contains "$OUT" 'agy-argv-effort=high' \
  "review gemini-flash-high --effort low reaches stub as --effort high"
assert_eq "1" "$(count_fold_notes "$OUT")" "review fold note exactly one line when values differ"
assert_contains "$OUT" "agy effort low (clamped low) folded to high: model id encodes the tier" \
  "review fold note names requested, folded tier, and model-id reason"

# (preservation, green at base) gemini-flash-high --effort high: --effort high, zero fold notes
OUT="$(STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-flash-high \
  --effort high --diff-file "$DIFF" --bin "$STUB_AGY_JSON" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review gemini-flash-high --effort high exit 0"
assert_contains "$OUT" 'agy-argv-effort=high' \
  "review gemini-flash-high --effort high stays --effort high"
assert_eq "0" "$(count_fold_notes "$OUT")" "review zero fold notes when requested clamp matches suffix"

# (preservation, green at base) gemini-flash-high default xhigh: --effort high, zero fold notes
OUT="$(STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-flash-high \
  --diff-file "$DIFF" --bin "$STUB_AGY_JSON" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review gemini-flash-high default effort exit 0"
assert_contains "$OUT" 'agy-argv-effort=high' \
  "review gemini-flash-high default xhigh reaches stub as --effort high"
assert_eq "0" "$(count_fold_notes "$OUT")" "review zero fold notes for default xhigh on -high id"

# gemini-4-neon-xhigh: the -xhigh suffix must win (before the fix *-high swallowed
# it and folded to --effort=high, which agy rejects as conflicting with the model).
OUT="$(STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-4-neon-xhigh \
  --diff-file "$DIFF" --bin "$STUB_AGY_JSON" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review gemini-4-neon-xhigh default effort exit 0"
assert_contains "$OUT" 'agy-argv-effort=xhigh' \
  "review gemini-4-neon-xhigh default xhigh reaches stub as --effort xhigh"
OUT="$(STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-4-neon-xhigh \
  --effort high --diff-file "$DIFF" --bin "$STUB_AGY_JSON" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review gemini-4-neon-xhigh --effort high exit 0"
assert_contains "$OUT" 'agy-argv-effort=xhigh' \
  "review gemini-4-neon-xhigh --effort high still reaches stub as --effort xhigh"

# (preservation, green at base) bare (non-suffixed) agy id under default effort → --effort high
OUT="$(STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-3.6-flash \
  --diff-file "$DIFF" --bin "$STUB_AGY_JSON" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review bare agy id exit 0"
assert_contains "$OUT" 'agy-argv-effort=high' \
  "review bare agy id under default effort reaches stub as --effort high"

# (preservation, green at base) grok/codex/cc-shim complete argv is the frozen literal (path/uuid-normalized)
normalize_argv() {
  sed -E \
    -e 's#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}#UUID#g' \
    -e 's#/tmp/[^[:space:]]+#PATH#g' \
    -e 's#'"$TEST_TMP"'[^[:space:]]*#PATH#g'
}

REVIEW_GROK_ARGV="$TEST_TMP/review-grok.argv"
cat > "$TEST_TMP/review-grok-stub" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$REVIEW_GROK_ARGV"
exec "$STUB_VERDICT" "\$@"
EOF
chmod +x "$TEST_TMP/review-grok-stub"
OUT="$(STUB_MODE=ship AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner grok --model grok-4.6 \
  --diff-file "$DIFF" --bin "$TEST_TMP/review-grok-stub" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review grok argv capture exit 0"
assert_eq "$(normalize_argv < "$REVIEW_GROK_ARGV")" "$(printf '%s\n' \
  --prompt-file PATH --cwd PATH --model grok-4.6 --reasoning-effort xhigh \
  --no-alt-screen --output-format plain --disable-web-search)" \
  "review grok argv matches frozen literal (preservation, green at base)"

REVIEW_CODEX_ARGV="$TEST_TMP/review-codex.argv"
cat > "$TEST_TMP/review-codex-stub" <<EOF
#!/usr/bin/env bash
if [ -e /dev/fd/7 ]; then
  printf '%s\n' "\$@" >&7
else
  printf '%s\n' "\$@" > "$REVIEW_CODEX_ARGV"
fi
PROMPT="\$(cat)"
begin="\$(printf '%s\n' "\$PROMPT" | sed -n 's/^\\(<<<AUTOPILOT-REVIEW-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
end="\$(printf '%s\n' "\$PROMPT" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
echo "\$begin"
echo "VERDICT: SHIP-AS-IS"
echo "FINDINGS: none"
echo "NO-FINDING-PROOF: checked=fixture; evidence=slice traced; conclusion=no blocking discrepancy observed"
echo "\$end"
EOF
chmod +x "$TEST_TMP/review-codex-stub"
OUT="$(AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner codex --model gpt-5.5 \
  --diff-file "$DIFF" --bin "$TEST_TMP/review-codex-stub" 7>"$REVIEW_CODEX_ARGV" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review codex argv capture exit 0"
# Under default nonclaude-home-deny outer bwrap (--ro-bind / /), inner codex uses
# --sandbox danger-full-access because nested --sandbox read-only cannot create a userns.
assert_eq "$(normalize_argv < "$REVIEW_CODEX_ARGV")" "$(printf '%s\n' \
  exec --model gpt-5.5 --sandbox danger-full-access -c 'model_reasoning_effort="xhigh"' \
  --disable fast_mode --disable ultrafast_mode)" \
  "review codex argv matches frozen literal (preservation, green at base)"

REVIEW_CC_ARGV="$TEST_TMP/review-cc.argv"
cat > "$TEST_TMP/review-cc-stub" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$REVIEW_CC_ARGV"
PROMPT="\$(cat)"
begin="\$(printf '%s\n' "\$PROMPT" | sed -n 's/^\\(<<<AUTOPILOT-REVIEW-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
end="\$(printf '%s\n' "\$PROMPT" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
echo "\$begin"
echo "VERDICT: SHIP-AS-IS"
echo "FINDINGS: none"
echo "NO-FINDING-PROOF: checked=fixture; evidence=slice traced; conclusion=no blocking discrepancy observed"
echo "\$end"
EOF
chmod +x "$TEST_TMP/review-cc-stub"
export AUTOPILOT_ENDPOINT_TESTEP_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_TESTEP_TOKEN="t"
OUT="$(AUTOPILOT_SETTLE_MS=0 \
  "$SCRIPT" --runner cc-shim --model mini --diff-file "$DIFF" --bin "$TEST_TMP/review-cc-stub" \
  --endpoint TESTEP 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review cc-shim argv capture exit 0"
assert_eq "$(normalize_argv < "$REVIEW_CC_ARGV" | sed -E 's#^\{"hooks":.*#SETTINGS_JSON#')" "$(printf '%s\n' \
  -p --session-id UUID --model mini --setting-sources project --strict-mcp-config --tools '' --settings SETTINGS_JSON)" \
  "review cc-shim argv matches frozen literal (no --effort given => none sent; the script's xhigh default is not forwarded)"

# File-only bearer reaches only the runner; insecure file is refused without disclosure.
printf 'fixture-file-bearer' > "$TEST_TMP/review-token"
chmod 600 "$TEST_TMP/review-token"
export AUTOPILOT_ENDPOINT_TESTEP_TOKEN_FILE="$TEST_TMP/review-token"
unset AUTOPILOT_ENDPOINT_TESTEP_TOKEN ANTHROPIC_AUTH_TOKEN
sed -i '2i [ "${ANTHROPIC_AUTH_TOKEN:-}" = fixture-file-bearer ] || exit 98' "$TEST_TMP/review-cc-stub"
OUT="$(AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner cc-shim --model mini --diff-file "$DIFF" --bin "$TEST_TMP/review-cc-stub" --endpoint TESTEP 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "review file-only token reaches child"
chmod 644 "$TEST_TMP/review-token"
OUT="$(AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner cc-shim --model mini --diff-file "$DIFF" --bin "$TEST_TMP/review-cc-stub" --endpoint TESTEP 2>&1)"; EXIT=$?
assert_contains "$OUT" 'precondition_failed' "review rejects insecure token file"
assert_not_contains "$OUT" 'fixture-file-bearer' "review does not disclose token"
unset AUTOPILOT_ENDPOINT_TESTEP_TOKEN_FILE
export AUTOPILOT_ENDPOINT_TESTEP_TOKEN=t
sed -i '2d' "$TEST_TMP/review-cc-stub"

# cc-shim / claude-native forward the seat effort to `claude -p --effort` (they used to send nothing, so the
# scorecard's effort label was not the value on the wire). `default` sends nothing; a value claude does not
# accept is refused at the precondition, never remapped. Negative control: remove ${6:+--effort "$6"} from the
# bash -c templates in scripts/dispatch-review.sh and the three "forwards" assertions below go red.
for _rv_runner in cc-shim claude-native; do
  _rv_ep=(); [ "$_rv_runner" = "cc-shim" ] && _rv_ep=(--endpoint TESTEP)
  # Unspecified effort: the script default (xhigh) is a constant, not a seat decision => nothing is sent.
  rm -f "$REVIEW_CC_ARGV"
  OUT="$(AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner "$_rv_runner" --model haiku --diff-file "$DIFF" \
    --bin "$TEST_TMP/review-cc-stub" ${_rv_ep[@]+"${_rv_ep[@]}"} 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "review $_rv_runner without --effort exit 0"
  assert_not_contains "$(cat "$REVIEW_CC_ARGV")" "--effort" "review $_rv_runner without --effort sends no --effort"
  for _rv_eff in low medium high xhigh max; do
    rm -f "$REVIEW_CC_ARGV"
    OUT="$(AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner "$_rv_runner" --model haiku --diff-file "$DIFF" \
      --bin "$TEST_TMP/review-cc-stub" --effort "$_rv_eff" ${_rv_ep[@]+"${_rv_ep[@]}"} 2>&1)"; EXIT=$?
    assert_eq "0" "$EXIT" "review $_rv_runner --effort $_rv_eff exit 0"
    assert_contains "$(tr '\n' ' ' < "$REVIEW_CC_ARGV")" "--effort $_rv_eff " "review $_rv_runner forwards --effort $_rv_eff to claude"
  done
  rm -f "$REVIEW_CC_ARGV"
  OUT="$(AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner "$_rv_runner" --model haiku --diff-file "$DIFF" \
    --bin "$TEST_TMP/review-cc-stub" --effort default ${_rv_ep[@]+"${_rv_ep[@]}"} 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "review $_rv_runner --effort default exit 0"
  assert_not_contains "$(cat "$REVIEW_CC_ARGV")" "--effort" "review $_rv_runner --effort default sends no --effort"
  rm -f "$REVIEW_CC_ARGV"
  OUT="$(AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner "$_rv_runner" --model haiku --diff-file "$DIFF" \
    --bin "$TEST_TMP/review-cc-stub" --effort ultra ${_rv_ep[@]+"${_rv_ep[@]}"} 2>&1)"; EXIT=$?
  assert_eq "2" "$EXIT" "review $_rv_runner invalid --effort ultra exits 2"
  assert_contains "$OUT" "precondition_failed" "review $_rv_runner invalid effort is a precondition failure"
  assert_file_absent "$REVIEW_CC_ARGV" "review $_rv_runner invalid effort never launched claude"
done

# RED at base 004cb2da: stdout "/poison|poison" (ambient packet env inherited)
# RED at base 004cb2da: no packet key on dispatchReviewJson result; args end in diff.file.input
# RED at base 004cb2da: bad candidate still launched the stub
PKT_REPO="$TEST_TMP/pkt-repo"
git init --object-format=sha1 -q "$PKT_REPO"
git -C "$PKT_REPO" config user.email placeholder-id
git -C "$PKT_REPO" config user.name t
printf 'a\n' > "$PKT_REPO/a.txt"
git -C "$PKT_REPO" add a.txt
git -C "$PKT_REPO" commit -q -m b
printf 'b\n' > "$PKT_REPO/a.txt"
git -C "$PKT_REPO" add a.txt
git -C "$PKT_REPO" commit -q -m c
PKT_B="$(git -C "$PKT_REPO" rev-parse HEAD^)"
PKT_C="$(git -C "$PKT_REPO" rev-parse HEAD)"
PKT_DIFF="$TEST_TMP/pkt.diff"
git -C "$PKT_REPO" diff --no-ext-diff --no-textconv "$PKT_B..$PKT_C" > "$PKT_DIFF"
PKT_SPEC="$TEST_TMP/pkt.spec"
printf 'spec\n' > "$PKT_SPEC"
PKT_DUMP="$TEST_TMP/pkt-dump"; mkdir -p "$PKT_DUMP"
PKT_STUB="$TEST_TMP/pkt-stub"
cat > "$PKT_STUB" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$PKT_DUMP/args"
printenv > "$PKT_DUMP/env"
touch "$PKT_DUMP/invoked"
printf '%s\n' '{"runner":"fixture","model":"fixture","status":"reviewed","verdict":"SHIP-AS-IS","findings":"","no_finding_proof":"checked=sentinel; evidence=absent; conclusion=isolated","raw_log":null,"error":null,"usage":null}'
EOF
chmod +x "$PKT_STUB"

OUT="$(REPO_ROOT="$REPO_ROOT" PKT_REPO="$PKT_REPO" PKT_B="$PKT_B" PKT_C="$PKT_C" PKT_DIFF="$PKT_DIFF" PKT_SPEC="$PKT_SPEC" PKT_STUB="$PKT_STUB" PKT_DUMP="$PKT_DUMP" node - <<'NODE'
const fs = require('fs');
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const result = dispatchReviewJson([
  '--runner', 'fixture', '--model', 'fixture',
  '--diff-file', process.env.PKT_DIFF, '--spec-file', process.env.PKT_SPEC,
], {
  scriptPath: process.env.PKT_STUB,
  blindDiscovery: true,
  packet: { repo: process.env.PKT_REPO, baseSha: process.env.PKT_B, candidateSha: process.env.PKT_C },
});
const args = fs.readFileSync(`${process.env.PKT_DUMP}/args`, 'utf8');
const env = fs.readFileSync(`${process.env.PKT_DUMP}/env`, 'utf8');
process.stdout.write(JSON.stringify({
  args,
  envDir: (env.match(/^AUTOPILOT_REVIEW_PACKET_DIR=(.*)$/m) || [])[1] || '',
  envHash: (env.match(/^AUTOPILOT_REVIEW_PACKET_HASH=(.*)$/m) || [])[1] || '',
  blind: /AUTOPILOT_BLIND_DISCOVERY=1/.test(env),
  packet: result.packet,
}));
NODE
)"
assert_eq "0" "$?" "packet dispatch node exits 0"
assert_contains "$OUT" '/packet/diff.patch' "packet mode --diff-file ends /packet/diff.patch"
assert_contains "$OUT" '/packet/spec.md' "packet mode --spec-file ends /packet/spec.md"
assert_contains "$OUT" '"blind":true' "packet mode sets AUTOPILOT_BLIND_DISCOVERY=1"
node -e '
const o=JSON.parse(process.argv[1]);
if (!o.packet || o.packet.packet_hash !== o.envHash) process.exit(2);
if (!/^[0-9a-f]{64}$/.test(o.envHash)) process.exit(3);
if (!o.args.includes("/packet/diff.patch")) process.exit(4);
if (!o.envDir.endsWith("/packet")) process.exit(5);
' "$OUT"
assert_eq "0" "$?" "packet.packet_hash equals env hash; DIR is packet dir"

rm -f "$PKT_DUMP/args" "$PKT_DUMP/env" "$PKT_DUMP/invoked"
OUT="$(REPO_ROOT="$REPO_ROOT" PKT_REPO="$PKT_REPO" PKT_B="$PKT_B" PKT_C="$PKT_C" PKT_DIFF="$PKT_DIFF" PKT_STUB="$PKT_STUB" PKT_DUMP="$PKT_DUMP" node - <<'NODE'
const fs = require('fs');
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const result = dispatchReviewJson([
  '--runner', 'fixture', '--model', 'fixture',
  '--diff-file', process.env.PKT_DIFF,
], {
  scriptPath: process.env.PKT_STUB,
  blindDiscovery: true,
  packet: { repo: process.env.PKT_REPO, baseSha: process.env.PKT_B, candidateSha: process.env.PKT_C },
});
const args = fs.readFileSync(`${process.env.PKT_DUMP}/args`, 'utf8');
process.stdout.write(JSON.stringify({ args, packet: result.packet }));
NODE
)"
assert_not_contains "$OUT" '--spec-file' "no --spec-file arg when omitted"
# zero-byte spec was in packet dir during launch; reconstruct via entries_count/hash still
node -e 'const o=JSON.parse(process.argv[1]); if (o.args.includes("--spec-file")) process.exit(2);' "$OUT"
assert_eq "0" "$?" "omitted spec-file not added"

# rebuild to inspect spec.md: run buildReviewPacket
node - "$REPO_ROOT/src/runners/review-packet.js" "$PKT_REPO" "$PKT_B" "$PKT_C" "$PKT_DIFF" "$TEST_TMP/pkt-nospec" <<'NODE'
const fs = require('fs');
const { buildReviewPacket } = require(process.argv[2]);
const r = buildReviewPacket({
  repo: process.argv[3], baseSha: process.argv[4], candidateSha: process.argv[5],
  diffFile: process.argv[6], specFile: null, outDir: process.argv[7], denyList: [],
});
if (fs.readFileSync(require('path').join(r.dir, 'spec.md')).length !== 0) process.exit(2);
NODE
assert_eq "0" "$?" "no --spec-file yields zero-byte packet/spec.md"

# preservation: no options.packet
rm -f "$PKT_DUMP/args" "$PKT_DUMP/env"
OUT="$(REPO_ROOT="$REPO_ROOT" PKT_DIFF="$PKT_DIFF" PKT_SPEC="$PKT_SPEC" PKT_STUB="$PKT_STUB" PKT_DUMP="$PKT_DUMP" node - <<'NODE'
const fs = require('fs');
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const result = dispatchReviewJson([
  '--runner', 'fixture', '--model', 'fixture',
  '--diff-file', process.env.PKT_DIFF, '--spec-file', process.env.PKT_SPEC,
], { scriptPath: process.env.PKT_STUB, blindDiscovery: true });
const args = fs.readFileSync(`${process.env.PKT_DUMP}/args`, 'utf8');
process.stdout.write(JSON.stringify({ args, packet: result.packet }));
NODE
)"
assert_contains "$OUT" 'diff.input' "legacy blind args end in diff.file.input (preservation, green at base)"
assert_contains "$OUT" 'spec.input' "legacy blind args end in spec.file.input (preservation, green at base)"
assert_contains "$OUT" '"packet":null' "legacy blind packet is null (preservation)"

# poisoned ambient env
rm -f "$PKT_DUMP/args" "$PKT_DUMP/env"
OUT="$(REPO_ROOT="$REPO_ROOT" PKT_DIFF="$PKT_DIFF" PKT_SPEC="$PKT_SPEC" PKT_STUB="$PKT_STUB" PKT_DUMP="$PKT_DUMP" node - <<'NODE'
const fs = require('fs');
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const env = { ...process.env, AUTOPILOT_REVIEW_PACKET_DIR: '/poison', AUTOPILOT_REVIEW_PACKET_HASH: 'poison' };
dispatchReviewJson([
  '--runner', 'fixture', '--model', 'fixture',
  '--diff-file', process.env.PKT_DIFF, '--spec-file', process.env.PKT_SPEC,
], { scriptPath: process.env.PKT_STUB, blindDiscovery: true, env });
const e = fs.readFileSync(`${process.env.PKT_DUMP}/env`, 'utf8');
process.stdout.write(e);
NODE
)"
assert_not_contains "$OUT" '/poison' "legacy blind launch does not inherit AUTOPILOT_REVIEW_PACKET_DIR"
assert_not_contains "$OUT" 'PACKET_HASH=poison' "legacy blind launch does not inherit AUTOPILOT_REVIEW_PACKET_HASH"

rm -f "$PKT_DUMP/env"
OUT="$(REPO_ROOT="$REPO_ROOT" PKT_DIFF="$PKT_DIFF" PKT_SPEC="$PKT_SPEC" PKT_STUB="$PKT_STUB" PKT_DUMP="$PKT_DUMP" node - <<'NODE'
const fs = require('fs');
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const env = { ...process.env, AUTOPILOT_REVIEW_PACKET_DIR: '/poison', AUTOPILOT_REVIEW_PACKET_HASH: 'poison' };
dispatchReviewJson([
  '--runner', 'fixture', '--model', 'fixture',
  '--diff-file', process.env.PKT_DIFF, '--spec-file', process.env.PKT_SPEC,
], { scriptPath: process.env.PKT_STUB, env });
const e = fs.readFileSync(`${process.env.PKT_DUMP}/env`, 'utf8');
process.stdout.write(e);
NODE
)"
assert_not_contains "$OUT" '/poison' "non-blind launch does not inherit AUTOPILOT_REVIEW_PACKET_DIR"
assert_not_contains "$OUT" 'PACKET_HASH=poison' "non-blind launch does not inherit AUTOPILOT_REVIEW_PACKET_HASH"

# bad candidate: never invoke stub
rm -f "$PKT_DUMP/invoked"
OUT="$(REPO_ROOT="$REPO_ROOT" PKT_REPO="$PKT_REPO" PKT_B="$PKT_B" PKT_DIFF="$PKT_DIFF" PKT_SPEC="$PKT_SPEC" PKT_STUB="$PKT_STUB" node - <<'NODE'
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const result = dispatchReviewJson([
  '--runner', 'fixture', '--model', 'fixture',
  '--diff-file', process.env.PKT_DIFF, '--spec-file', process.env.PKT_SPEC,
], {
  scriptPath: process.env.PKT_STUB,
  blindDiscovery: true,
  packet: { repo: process.env.PKT_REPO, baseSha: process.env.PKT_B, candidateSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' },
});
process.stdout.write(JSON.stringify({
  hasError: Boolean(result.error),
  status: result.status,
  packet: result.packet,
}));
NODE
)"
assert_contains "$OUT" '"hasError":true' "bad candidate returns error"
assert_contains "$OUT" '"status":null' "bad candidate status null"
assert_contains "$OUT" '"packet":null' "bad candidate packet null"
assert_file_absent "$PKT_DUMP/invoked" "bad candidate never invokes stub"

# child-error / parse-error / missing-script → packet null
CHILD_STUB="$TEST_TMP/child-err"
printf '#!/usr/bin/env bash\nexit 1\n' > "$CHILD_STUB"; chmod +x "$CHILD_STUB"
OUT="$(REPO_ROOT="$REPO_ROOT" PKT_DIFF="$PKT_DIFF" CHILD_STUB="$CHILD_STUB" node - <<'NODE'
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const result = dispatchReviewJson(['--runner', 'fixture', '--model', 'fixture', '--diff-file', process.env.PKT_DIFF], { scriptPath: process.env.CHILD_STUB });
process.stdout.write(JSON.stringify({ packet: result.packet, status: result.status }));
NODE
)"
assert_contains "$OUT" '"packet":null' "child-error branch packet null"

PARSE_STUB="$TEST_TMP/parse-err"
printf '#!/usr/bin/env bash\necho not-json\n' > "$PARSE_STUB"; chmod +x "$PARSE_STUB"
OUT="$(REPO_ROOT="$REPO_ROOT" PKT_DIFF="$PKT_DIFF" PARSE_STUB="$PARSE_STUB" node - <<'NODE'
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const result = dispatchReviewJson(['--runner', 'fixture', '--model', 'fixture', '--diff-file', process.env.PKT_DIFF], { scriptPath: process.env.PARSE_STUB });
process.stdout.write(JSON.stringify({ packet: result.packet, parse: Boolean(result.parseError) }));
NODE
)"
assert_contains "$OUT" '"packet":null' "parse-error branch packet null"

OUT="$(REPO_ROOT="$REPO_ROOT" PKT_DIFF="$PKT_DIFF" node - <<'NODE'
const { dispatchReviewJson } = require(`${process.env.REPO_ROOT}/src/runners/review`);
const result = dispatchReviewJson(['--runner', 'fixture', '--model', 'fixture', '--diff-file', process.env.PKT_DIFF], { scriptPath: '/no/such/dispatch-review.sh' });
process.stdout.write(JSON.stringify({ packet: result.packet, hasError: Boolean(result.error) }));
NODE
)"
assert_contains "$OUT" '"packet":null' "missing-script branch packet null"

# --- --runner local resolves the endpoint from the model registry (01MAHB15Z5J0B876MW1Z67MVT2) ---
# 2026-12-23 twgame seat: --runner local --model GLM-5.3-Flash silently dispatched to qwen_local,
# so the second review seat could share the first one's supplier. The mapping now resolves the
# endpoint whose models/aliases list --model (the shared lib/local-endpoint-for-model.sh, the same
# copy dispatch-author.sh sources), refuses an unknown model BEFORE the runner spawns, keeps a
# matching --endpoint, and keeps the pre-registry qwen_local default when no --model is given.
# Every registry endpoint here points at the loopback fixture, so a resolved dispatch runs the
# stub instead of a gateway.
LOCAL_EP_ENV=(AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://127.0.0.1:9
  AUTOPILOT_ENDPOINT_LLMGW_URL=http://127.0.0.1:9
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN=fake-test-token
  AUTOPILOT_ENDPOINT_LLMGW_TOKEN=fake-test-token
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token)

# 1. Registry resolution, positive (incl. case-insensitive model names).
for LOCAL_ROW in "GLM-5.3-Flash|glm_local" "glimmer-1.5|llmgw" "Qwen3.8-27B-QUASAR-NVFP4|qwen_local" "glm-5.3-flash|glm_local" "GLIMMER-1.5|llmgw"; do
  LOCAL_M="${LOCAL_ROW%%|*}"; LOCAL_EP="${LOCAL_ROW#*|}"
  OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
    "$SCRIPT" --runner local --model "$LOCAL_M" --diff-file "$DIFF" --bin "$STUB_VERDICT" --context-window off 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "local rail model $LOCAL_M reviews (exit 0)"
  assert_contains "$OUT" '"status": "reviewed"' "local rail model $LOCAL_M is reviewed"
  assert_contains "$OUT" "\"endpoint\": \"$LOCAL_EP\"" "local rail model $LOCAL_M resolves endpoint $LOCAL_EP"
done

# 2. Unknown model: refused before the runner spawns, naming the model and what IS registered.
SPAWN_MARKER_FILE="$TEST_TMP/local-unknown-model-spawn"; export SPAWN_MARKER_FILE
rm -f "$SPAWN_MARKER_FILE"
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --model no-such-local-model --diff-file "$DIFF" --bin "$STUB_SPAWN_MARKER" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "unknown local model exits 2 (precondition)"
assert_contains "$OUT" '"status": "precondition_failed"' "unknown local model is a precondition failure"
assert_contains "$OUT" "no registered local endpoint lists model no-such-local-model" "unknown local model refusal names the model"
assert_contains "$OUT" "glm_local: GLM-5.3-Flash" "unknown local model refusal lists the registered endpoints and models"
assert_file_absent "$SPAWN_MARKER_FILE" "unknown local model spawns no runner"
node -e 'JSON.parse(process.argv[1].split("\n").find(l => l.startsWith("{")))' "$OUT"
assert_eq "0" "$?" "unknown local model refusal emits valid JSON"

# 3. A supplied endpoint must agree with the resolved one: match passes, conflict refuses
#    with the correct endpoint named.
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --endpoint glm_local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$STUB_VERDICT" --context-window off 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "local rail matching --endpoint glm_local passes"
assert_contains "$OUT" '"endpoint": "glm_local"' "local rail matching --endpoint keeps glm_local"
SPAWN_MARKER_FILE="$TEST_TMP/local-conflict-spawn"; export SPAWN_MARKER_FILE
rm -f "$SPAWN_MARKER_FILE"
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --endpoint qwen_local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$STUB_SPAWN_MARKER" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "local rail conflicting --endpoint exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "local rail conflicting --endpoint is a precondition failure"
assert_contains "$OUT" "model GLM-5.3-Flash resolves to --endpoint glm_local" "conflicting --endpoint refusal names the resolved endpoint"
assert_file_absent "$SPAWN_MARKER_FILE" "conflicting --endpoint spawns no runner"

# 4. No --model: the pre-registry behavior is unchanged (qwen_local default; --model stays
#    required on this rail, so the run still refuses before any spawn).
SPAWN_MARKER_FILE="$TEST_TMP/local-no-model-spawn"; export SPAWN_MARKER_FILE
rm -f "$SPAWN_MARKER_FILE"
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --diff-file "$DIFF" --bin "$STUB_SPAWN_MARKER" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "local rail without --model still requires --model"
assert_contains "$OUT" '"status": "precondition_failed"' "local rail without --model is a precondition failure"
assert_contains "$OUT" '"endpoint": "qwen_local"' "local rail without --model keeps the qwen_local default"
assert_file_absent "$SPAWN_MARKER_FILE" "local rail without --model spawns no runner"

# 5. Negative control: a mutant reverting the resolution to the fixed endpoint must turn
#    case 1 (GLM-5.3-Flash -> glm_local) red — i.e. the mutant answers qwen_local.
LOCAL_MUT="$TEST_TMP/local-ep-mut-repo"
mkdir -p "$LOCAL_MUT/scripts"
cp -a "$REPO_ROOT/scripts/." "$LOCAL_MUT/scripts/"
sed_mutant "$REPO_ROOT/scripts/dispatch-review.sh" "$LOCAL_MUT/scripts/dispatch-review.sh" \
  's/_local_ep="$(local_sandbox_endpoint_for_model "$MODEL")"/_local_ep="qwen_local"/'
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  bash "$LOCAL_MUT/scripts/dispatch-review.sh" --runner local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$STUB_VERDICT" --context-window off 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "local rail mutant runs"
assert_contains "$OUT" '"endpoint": "qwen_local"' "mutant reverting the resolution answers qwen_local (negative control is red on glm_local)"

# 6. served_model is a fixed field on the result JSON: null when no transport output named
#    the responding model (no extra request is ever sent for it).
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$STUB_VERDICT" --context-window off 2>&1)"; EXIT=$?
assert_contains "$OUT" '"served_model": null' "reviewed result carries served_model null when no output named the model"

# --- 01MAHB15Z5J0B876MW1Z67MVT2: served_model reads the child transcript; qwen_local effort ---
# The local-rail runs above already launch the cc-shim runner, so the transcript seam and the
# launch argv are exercised the same way. A dedicated stub writes a transcript under its
# (scratch) HOME at the --session-id it was given, then answers with the ship frame.
LOCAL_TX_STUB="$TEST_TMP/tx-writer-stub"
cat > "$LOCAL_TX_STUB" <<'EOF'
#!/usr/bin/env bash
prompt="$(cat)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
sid=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--session-id" ]; then sid="$a"; fi
  prev="$a"
done
if [ -n "${TX_LINES_FILE:-}" ] && [ -n "$sid" ] && [ -f "$TX_LINES_FILE" ]; then
  mkdir -p "$HOME/.claude/projects/-scratch"
  cat "$TX_LINES_FILE" > "$HOME/.claude/projects/-scratch/$sid.jsonl"
fi
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\n' "$begin"
  echo "VERDICT: SHIP-AS-IS"
  echo "FINDINGS: none"
  echo "NO-FINDING-PROOF: checked=diff and supplied acceptance criteria; evidence=target behavior was traced against the fixture; conclusion=no concrete blocking discrepancy was observed"
  printf '%s\n' "$end"
fi
exit 0
EOF
chmod +x "$LOCAL_TX_STUB"
LOCAL_TX_RUNS="$TEST_TMP/tx-writer-runs"; mkdir -p "$LOCAL_TX_RUNS"

# 7. The transcript names a DIFFERENT model than requested: served_model is the transcript's
#    (an alias spelling here — GLM-5.3-Flash asked, GLM-5.3-Flash-NVFP4 answered), and the
#    review still succeeds.
TX_LINES="$TEST_TMP/tx-lines-ok.jsonl"
printf '%s\n' \
  '{"type":"user","message":{"role":"user","content":"hi"}}' \
  '{"type":"assistant","message":{"model":"GLM-5.3-Flash-NVFP4","role":"assistant","content":[{"type":"text","text":"ok"}]}}' \
  > "$TX_LINES"
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 AUTOPILOT_DISPATCH_RUNS_DIR="$LOCAL_TX_RUNS" TX_LINES_FILE="$TX_LINES" \
  "$SCRIPT" --runner local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$LOCAL_TX_STUB" --context-window off 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "transcript-named model: review exits 0"
assert_contains "$OUT" '"status": "reviewed"' "transcript-named model: review is reviewed"
assert_contains "$OUT" '"served_model": "GLM-5.3-Flash-NVFP4"' "served_model is the transcript model, not the requested one"

# 8. A transcript whose only assistant model is the CLI's <synthetic> marker, behind a bad
#    line: served_model is null and the review still succeeds.
TX_SYNTH="$TEST_TMP/tx-lines-synthetic.jsonl"
printf '%s\n' \
  'not-json-at-all' \
  '{"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"ok"}]}}' \
  > "$TX_SYNTH"
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 AUTOPILOT_DISPATCH_RUNS_DIR="$LOCAL_TX_RUNS" TX_LINES_FILE="$TX_SYNTH" \
  "$SCRIPT" --runner local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$LOCAL_TX_STUB" --context-window off 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "synthetic-only transcript: review exits 0"
assert_contains "$OUT" '"status": "reviewed"' "synthetic-only transcript: review is reviewed"
assert_contains "$OUT" '"served_model": null' "synthetic-only transcript: served_model null"

# 9. A transcript with a bad line between good assistant lines: the bad line is skipped, the
#    last good one wins; the review still succeeds.
TX_BAD="$TEST_TMP/tx-lines-bad.jsonl"
printf '%s\n' \
  '{"type":"assistant","message":{"model":"GLM-5.3-Flash-NVFP4","content":[{"type":"text","text":"ok"}]}}' \
  '{"broken json line' \
  '{"type":"assistant","message":{"model":"GLM-5.3-Flash-NVFP4","content":[{"type":"text","text":"ok"}]}}' \
  > "$TX_BAD"
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 AUTOPILOT_DISPATCH_RUNS_DIR="$LOCAL_TX_RUNS" TX_LINES_FILE="$TX_BAD" \
  "$SCRIPT" --runner local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$LOCAL_TX_STUB" --context-window off 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "bad-line transcript: review exits 0"
assert_contains "$OUT" '"served_model": "GLM-5.3-Flash-NVFP4"' "bad-line transcript: good line still wins"

# 10. No transcript at all (the stub writes nothing): served_model null, review succeeds.
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 AUTOPILOT_DISPATCH_RUNS_DIR="$LOCAL_TX_RUNS" \
  "$SCRIPT" --runner local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$LOCAL_TX_STUB" --context-window off 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "no transcript: review exits 0"
assert_contains "$OUT" '"served_model": null' "no transcript: served_model null"

# 11. qwen_local without an explicit effort reaches the child as --effort medium (the 27B
#     backend rejects the CLI's default high); an explicit --effort low is forwarded as low;
#     another endpoint (glm_local) is untouched.
OUT="$(env "${LOCAL_EP_ENV[@]}" STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --model Qwen3.8-27B-QUASAR-NVFP4 --diff-file "$DIFF" --bin "$STUB_MARKER" --context-window off 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "qwen_local default effort exit 0"
assert_contains "$OUT" 'agy-argv-effort=medium' "qwen_local without effort reaches the child as --effort medium"
OUT="$(env "${LOCAL_EP_ENV[@]}" STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --model Qwen3.8-27B-QUASAR-NVFP4 --effort low --diff-file "$DIFF" --bin "$STUB_MARKER" --context-window off 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "qwen_local explicit low exit 0"
assert_contains "$OUT" 'agy-argv-effort=low' "qwen_local explicit --effort low is forwarded as low"
OUT="$(env "${LOCAL_EP_ENV[@]}" STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$STUB_MARKER" --context-window off 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "glm_local default effort exit 0"
assert_contains "$OUT" 'agy-argv-effort=missing' "glm_local stays effortless (no medium residue)"

# 12. qwen_local unreachable + cloud-fallback policy: the one-shot retreat lands on a cc-shim
#     cloud rung (endpoint glm, a registered zhipu operator name); the retreated child inherits
#     NO medium — the launch-time resolution sees ENDPOINT != qwen_local and EFFORT_EXPLICIT=1
#     from the rung. AUTOPILOT_ENDPOINT_PREPROBE=on re-arms the probe (lib.sh exports off).
RETREAT_CFG="$TEST_TMP/retreat-cfg.md"
cat > "$RETREAT_CFG" <<'EOF'
- override: reviewer | until 2099-01-01 | rvlocalfix2 retreat residue
- reviewer_engine: Qwen3.8-27B-QUASAR-NVFP4
- reviewer_runner: cc-shim
- reviewer_endpoint: qwen_local
- reviewer_effort: default
- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: glm-5.3/high@cc-shim#glm
- consult_dispatch: off
- discuss_dispatch: off
EOF
RETREAT_RUNS="$TEST_TMP/retreat-runs"; mkdir -p "$RETREAT_RUNS"
RETREAT_CAP="$TEST_TMP/retreat-cap"; mkdir -p "$RETREAT_CAP"
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_ENDPOINT_PREPROBE=on AUTOPILOT_ENDPOINT_GLM_URL=https://192.0.2.1 AUTOPILOT_ENDPOINT_GLM_TOKEN=fake-test-token \
  REVIEW_LOOP_CONFIG_OVERRIDE="$RETREAT_CFG" ENGINE_CAPABILITY_DIR="$RETREAT_CAP" AUTOPILOT_DISPATCH_RUNS_DIR="$RETREAT_RUNS" \
  STUB_MODE=effort_pin AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --model Qwen3.8-27B-QUASAR-NVFP4 --diff-file "$DIFF" --bin "$STUB_MARKER" --context-window off --timeout 30s 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "retreat to cc-shim cloud rung exits 0"
assert_contains "$OUT" '"served_by": "glm-5.3/high@cc-shim#glm"' "retreat engaged (served_by is the cloud rung)"
assert_contains "$OUT" '"fallback"' "retreat wrote the fallback record"
assert_contains "$OUT" 'agy-argv-effort=missing' "retreated cloud child inherits no medium residue"

# 13. Registry unreadable/broken: the refusal names the registry, not a model-listing miss
#     (negative side: test 2's readable-registry refusal still says no endpoint lists it).
LOCAL_BROKEN="$TEST_TMP/broken-registry-repo/scripts"
mkdir -p "$LOCAL_BROKEN"
cp -a "$REPO_ROOT/scripts/." "$LOCAL_BROKEN/"
printf '{ broken json' > "$LOCAL_BROKEN/lib/local-sandbox-endpoints.json"
OUT="$(env "${LOCAL_EP_ENV[@]}" AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
  bash "$LOCAL_BROKEN/dispatch-review.sh" --runner local --model GLM-5.3-Flash --diff-file "$DIFF" --bin "$STUB_VERDICT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "broken registry exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "broken registry is a precondition failure"
assert_contains "$OUT" "local-sandbox-endpoints.json is missing, unparseable or shape-broken" "broken registry refusal names the registry"

finalize_test
