# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Lane-gateway dispatches send x-lane with the resolved lane identity. Under the
# sealed exam sandbox (the daily default for local dispatches since 2026-12-23) the
# child bearer is always the key proxy's fake key: neither the placeholder `lane`
# nor the endpoint token reaches the worker — the credential check is that the
# endpoint token value never appears. A 429 body still splits reason.
# suite-timeout-secs: 180
# Sealed fixture first: it repins TMPDIR before the test tree allocates TEST_TMP and
# provides the fake bwrap that plays the sealed exam argv on this host.
. "$(dirname "$0")/lib/sealed-fixture.sh"
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

# The host's real fleet answers whoami on this seat, and the dispatch would
# resolve the seat lane from it instead of the fixture stubs. Point both bin
# vars at the suite's own stubs (written below) before any dispatch runs.
export FLEET_BIN="$TEST_TMP/bin/fleet"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/bin/fleet"
# pin_fake_build_host exports FLEET_ADDRESS (the ctl-host check needs it), and the
# seat-env lane (scripts/lib/dispatch-lane.sh) outranks the whoami stub: the
# fallback cases below lane to that address's seat, lane--claude, not to
# the account name. The whoami-driven case (lane-clean) clears FLEET_ADDRESS for its
# own dispatch so the stub member drives the lane there.
unset AUTOPILOT_LANE AUTOPILOT_LOCAL_GATEWAY_HOSTS AUTOPILOT_CONFIG 2>/dev/null || true
# The caller's own session headers (a harness seat can carry x-lane in
# ANTHROPIC_CUSTOM_HEADERS) stay in front of the appended lane line, and the
# claude stub below extracts the first x-lane line. Drop them so the stub sees
# only the lane the dispatch itself resolved.
unset ANTHROPIC_CUSTOM_HEADERS 2>/dev/null || true
mkdir -p "$TEST_TMP/no-gw-tokens" "$TEST_TMP/local-wts" "$TEST_TMP/local-runs" "$TEST_TMP/bin"
# Same pin pattern as dispatch-hetero-ticket-lock.test.sh: this suite's inherited
# TMPDIR chain (/fast/...) has uid-65534 ancestors runtime-paths.js refuses, and
# the shipped ticket-lock default /tmp/autopilot-ticket-locks-<uid> lives on a
# read-only /tmp on this host. Pin both inside the suite sandbox. The suite runs
# several dispatches of the SAME fixture ticket sequentially; the per-ticket
# lock (01M9SQR2HAGJFW0P9C8JKV761D) would lane_busy every case after the first,
# so this suite opts out with --allow-parallel (the lock has its own suite).
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Sealed exam sandbox: --runner local --endpoint qwen_local (a listed endpoint) forces
# --sandbox bwrap with the engine staged at /opt/exam-bin/claude. The fixture's fake
# bwrap (written into $TEST_TMP/bin, already first on PATH) maps the sealed argv back
# onto the host; a real bwrap cannot start here (user namespaces blocked).
LANE_RUNS="$TEST_TMP/local-runs"
LANE_WTS="$TEST_TMP/local-wts"
sealed_fixture_install "$TEST_TMP/bin"
# Host fleet must not supply a lane: whoami answers with the courier the ctl-host
# check needs, but carries NO member, so the lane falls back to the account name
# (id -un) — the original assertion (review round 2, item 3, updated by
# 01MAMFMJ6FAQAPX0EK9VZ8AKZS: the fixed "autopilot" default was removed).
cat > "$TEST_TMP/bin/fleet" <<'EOF'
#!/bin/sh
[ "$1" = whoami ] && { printf '%s\n' '{"courier":"fixture-courier"}'; exit 0; }
exit 1
EOF
chmod +x "$TEST_TMP/bin/fleet"
export AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability-lane"
mkdir -p "$ENGINE_CAPABILITY_DIR"

FIXTURE_TOKEN='fixture-token'
FIXTURE_HASH="$(printf '%s' "$FIXTURE_TOKEN" | sha256sum | awk '{print $1}')"
set_mode() {
  printf '%s\n' "$1" > "$SBX/stub-mode.txt"
  git -C "$SBX" add stub-mode.txt
  git -C "$SBX" -c user.name=fixture -c user.email=fixture commit -q -m "stub mode $1" || true
}
set_mode ok

__sf_reap_q="$(printf '%q' "$TEST_TMP/bin/sealed-fixture-reap-own-bridge")"
__sf_log_q="$(printf '%q' "$TEST_TMP/bin/.sealed-fixture-bridge-pids")"
cat > "$TEST_TMP/bin/claude" <<STUB_HEADER
#!/usr/bin/env bash
# Record and end THIS run's exam-key-proxy bridge (a child of this worker: the
# worker bash execs the engine). Never a host-wide name search. The paths are
# absolute: the worker env is env -i'd and the sealed PATH never carries this
# suite's bin dir, so neither a fixture variable nor a bare name reaches here.
# They are shell-quoted at generation time (printf %q into the assignments
# below) and the trap references them double-quoted: TEST_TMP can contain
# spaces, and a word-split trap command would lose the bridge reclamation.
__sf_reap=$__sf_reap_q
__sf_log=$__sf_log_q
trap '"\$__sf_reap" "\$__sf_log"' EXIT
STUB_HEADER
cat >> "$TEST_TMP/bin/claude" <<'EOF'
cat >/dev/null
mode="$(cat stub-mode.txt 2>/dev/null || echo ok)"
{
  printf 'x-lane:%s\n' "$(printf '%s\n' "${ANTHROPIC_CUSTOM_HEADERS-}" | awk -F: '/^x-lane:/{sub(/^x-lane:[[:space:]]*/,""); print; exit}')"
  if [ "${ANTHROPIC_AUTH_TOKEN-}" = "lane" ]; then
    printf 'auth:lane\n'
  else
    printf 'auth:%s\n' "$(printf '%s' "${ANTHROPIC_AUTH_TOKEN-}" | sha256sum | awk '{print $1}')"
  fi
} > local-lane-auth.txt
if [ "$mode" = "quota" ]; then
  printf '%s' '{"type":"result","is_error":true,"result":"Request rejected (429): 身分 seat-dev 每日額度已滿（上限 2000000 tokens，額度 2026-12-12 00:00 重置）"}'
  exit 1
fi
if [ "$mode" = "down" ]; then
  printf '%s' '{"type":"result","is_error":true,"result":"Request rejected (429): upstream closed"}'
  exit 1
fi
git add local-lane-auth.txt
git -c user.name=fixture -c user.email=fixture commit -q -m "lane auth probe"
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$TEST_TMP/bin/claude"

# The suite's --model mini is not in the tracked endpoint roster; since
# 01M9R4ZATFV7TSNG0RNXT5TX0E the roster check refuses it. Stub the roster with
# the fixture pattern from dispatch-hetero-local-default.test.sh so the lane
# cases keep running the real dispatch path (the refusal itself has its own
# coverage there).
REAL_NODE="$(command -v node)"
cat > "$TEST_TMP/local-model-names-fixture.js" <<'NODE'
const names = require(process.argv[2]);
const doc = names.load();
// This suite's fixture model "mini" is not a roster name; accept it for any
// roster endpoint so the lane cases exercise the real dispatch path.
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
cat > "$TEST_TMP/bin/node" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == */local-model-names.js && "\${2:-}" == check ]]; then
  exec "$REAL_NODE" "$TEST_TMP/local-model-names-fixture.js" "\$@"
fi
if [[ "\${1:-}" == */exam-key-proxy.js && "\${2:-}" == serve ]]; then
  if [ -n "\${FAKE_KEY_PROBE:-}" ]; then
    # Proxy-side source of truth: copy the fake key the proxy mints (its
    # --fake-out file) so the suite hashes it INDEPENDENTLY of the worker probe.
    __fake_out=""
    __prev=""
    for __a in "\$@"; do
      [ "\$__prev" = "--fake-out" ] && [ -n "\$__a" ] && { __fake_out="\$__a"; break; }
      __prev="\$__a"
    done
    if [ -n "\$__fake_out" ]; then
      (
        for __i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
          [ -s "\$__fake_out" ] && break
          sleep 0.05
        done
        [ -s "\$__fake_out" ] && cat "\$__fake_out" > "\${FAKE_KEY_PROBE}" 2>/dev/null
      ) &
    fi
  fi
  if [ -n "\${UPSTREAM_CLASS_PROBE:-}" ]; then
    # The handover point for the upstream credential (the proxy reads it from
    # stdin): record ONE classification — lane token file, gateway placeholder,
    # endpoint credential or other — never the value. Reverse control: removing
    # the lane token file flips token-file to endpoint-token and the lane-file
    # case goes red.
    __uc_key="\$(cat)"
    __uc="other"
    if [ -n "\$__uc_key" ] && [ -n "\${UPSTREAM_LANE_FILE_TOKEN_FILE:-}" ] \\
       && [ -r "\${UPSTREAM_LANE_FILE_TOKEN_FILE}" ] \\
       && [ "\$__uc_key" = "\$(cat "\${UPSTREAM_LANE_FILE_TOKEN_FILE}" 2>/dev/null)" ]; then
      __uc="token-file"
    elif [ "\$__uc_key" = "lane" ]; then
      __uc="gateway-placeholder"
    elif [ -n "\${UPSTREAM_ENDPOINT_TOKEN_FILE:-}" ] \\
       && [ "\$__uc_key" = "\$(cat "\${UPSTREAM_ENDPOINT_TOKEN_FILE}" 2>/dev/null)" ]; then
      __uc="endpoint-token"
    fi
    printf 'upstream_class=%s\n' "\$__uc" > "\${UPSTREAM_CLASS_PROBE}"
    exec "$REAL_NODE" "\$@" <<< "\$__uc_key"
  fi
fi
exec "$REAL_NODE" "\$@"
EOF
chmod +x "$TEST_TMP/bin/node"
# Endpoint credential comparison file for the handover classification: the stub
# compares against the FILE's content, so the token value itself is never an
# argument and never lands in the record.
printf '%s' "$FIXTURE_TOKEN" > "$TEST_TMP/endpoint-token"

# Classifier contract, before any dispatch. These stay red until the 429 line is scoped.
REASON_JS="$REPO_ROOT/scripts/lib/local-unavailable-reason.js"
: > "$TEST_TMP/empty-env.txt"
printf '%s\n' 'note: context limit is configured' > "$TEST_TMP/limit-log.txt"
printf '%s\n' 'connect ECONNREFUSED 127.0.0.1' > "$TEST_TMP/down-env.txt"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/limit-log.txt" --envelope "$TEST_TMP/down-env.txt" --status 502)"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "engine_down" "5xx envelope wins over a log line that says limit"
printf '%s\n' 'earlier 額度 mention in the agent log' > "$TEST_TMP/quota-word-log.txt"
printf '%s\n' 'Request rejected (429): upstream closed' > "$TEST_TMP/closed-env.txt"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/quota-word-log.txt" --envelope "$TEST_TMP/closed-env.txt" --status "")"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "engine_down" "non-quota 429 envelope is engine_down"
assert_not_contains "$OUT" "quota_exhausted" "agent-log quota words do not override the envelope"
printf '%s\n' 'HTTP 500 upstream' 'hint: raise the limit' > "$TEST_TMP/five.txt"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/five.txt" --envelope "$TEST_TMP/empty-env.txt" --status 500)"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "engine_down" "5xx whose log says limit is engine_down"
printf '%s\n' '2020-01-01 00:00 worker noted a token limit' 'Request rejected (429): 身分 seat-dev 每日額度已滿（上限 2000000 tokens，額度 2026-12-12 00:00 重置）' > "$TEST_TMP/quota-log.txt"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/quota-log.txt" --envelope "$TEST_TMP/empty-env.txt" --status "")"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "quota_exhausted" "429 quota line is quota_exhausted"
DETAIL="$(printf '%s\n' "$OUT" | sed -n '2p')"
assert_contains "$DETAIL" "seat-dev" "detail identity comes from the quota line"
assert_contains "$DETAIL" "2026-12-12 00:00" "detail reset time comes from the quota line"
assert_not_contains "$DETAIL" "2020-01-01" "detail ignores an earlier timestamp"
assert_eq "$(printf '%s\n' "$OUT" | grep -c .)" "2" "quota detail stays on one line"
OUT="$(node "$REASON_JS" --log "$TEST_TMP/quota-log.txt" --envelope "$TEST_TMP/empty-env.txt" --status 503)"
assert_eq "$(printf '%s\n' "$OUT" | sed -n '1p')" "engine_down" "explicit 5xx status wins over an earlier 429 quota line in the log"

# 權杖檔優先於端點憑證: the per-lane token file holds a UNIQUE fake value (never
# the literal placeholder "lane"), so the proxy handover can only classify it as
# token-file when the product really read the lane file. This lane resolves to
# the account name (id -un), the seatless fallback since the fixed "autopilot"
# default was removed (01MAMFMJ6FAQAPX0EK9VZ8AKZS).
# Removing the file flips the handover to endpoint-token and this case goes red.
GW_LANE_FILE_TOKEN='gw-lane-token-7f3a9c-d41e'
mkdir -p "$TEST_TMP/gw-tokens"
printf '%s' "$GW_LANE_FILE_TOKEN" > "$TEST_TMP/gw-tokens/$(id -un)"
printf '%s' "$GW_LANE_FILE_TOKEN" > "$TEST_TMP/gw-lane-file-token"

run_local() {
  local branch="$1"
  shift
  # -u FLEET_ADDRESS: the seat-env lane must not outrank the whoami-driven
  # fallback this suite proves; the courier-only fleet stub above keeps the
  # ctl-host check alive (review round 2, item 3).
  (cd "$SBX" && env -u FLEET_ADDRESS PATH="$TEST_TMP/bin:$PATH" \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
    AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
    AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/gw-tokens" \
    FAKE_KEY_PROBE="$TEST_TMP/fake-key-gw" \
    UPSTREAM_CLASS_PROBE="$TEST_TMP/upstream-class-gw" \
    UPSTREAM_ENDPOINT_TOKEN_FILE="$TEST_TMP/endpoint-token" \
    UPSTREAM_LANE_FILE_TOKEN_FILE="$TEST_TMP/gw-lane-file-token" \
    LOCAL_LANE_EXPECT_FILE="$TEST_TMP/expect-token" \
    "$@" \
    "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
    --model mini --worktree-parent "$LANE_WTS" \
    --branch "$branch" --prompt-file "$PROMPT")
}

OUT="$(run_local feat/lane-gw \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  2>"$TEST_TMP/lane-gw.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'lane gateway diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-gw.err")" >&2
assert_eq "$EXIT" "0" "lane gateway dispatch exits 0"
GW_SHA="$(git -C "$SBX" rev-parse feat/lane-gw)"
GW_PROBE="$(git -C "$SBX" show "${GW_SHA}:local-lane-auth.txt")"
# Sealed exam root: the endpoint env file carries the key proxy's fake key (the exam
# arm in dispatch-hetero.sh), so the child bearer is neither the placeholder nor the
# endpoint token — the bearer must be EXACTLY the proxy fake key, hashed
# independently from the proxy's own --fake-out artifact (review round 2, item 1).
assert_file_exists "$TEST_TMP/fake-key-gw" "the gateway case's proxy fake key was captured at serve time"
GW_FAKE_HASH="$(printf '%s' "$(cat "$TEST_TMP/fake-key-gw")" | sha256sum | awk '{print $1}')"
assert_contains "$GW_PROBE" "auth:$GW_FAKE_HASH" "lane gateway child bearer is exactly the proxy fake key (independent hash equality)"
# Handover classification (the class only, never the value): 權杖檔優先於端點憑證
# (the lane token file wins over the endpoint credential). The unique lane-file
# value reaches the proxy as token-file, not the personal endpoint token.
assert_file_exists "$TEST_TMP/upstream-class-gw" "the lane token file case's proxy handover classification was recorded"
assert_contains "$(cat "$TEST_TMP/upstream-class-gw")" "upstream_class=token-file" "權杖檔優先於端點憑證: the lane token file wins over the endpoint credential at the proxy handover"
assert_not_contains "$(cat "$TEST_TMP/upstream-class-gw")" "upstream_class=endpoint-token" "reverse control: removing the lane token file hands the endpoint credential instead (red)"
assert_not_contains "$(cat "$TEST_TMP/upstream-class-gw")" "upstream_class=gateway-placeholder" "the unique token-file value is not a planted gateway placeholder"
assert_not_contains "$GW_PROBE" "auth:$FIXTURE_HASH" "lane gateway child bearer is not the endpoint credential's hash"
assert_not_contains "$GW_PROBE" "auth:lane" "sealed exam arm replaces the placeholder bearer with the proxy fake key"
assert_contains "$GW_PROBE" "x-lane:$(id -un)" "lane gateway child sends x-lane (whoami without a member falls back to the account name)"
assert_not_contains "$GW_PROBE" "$FIXTURE_TOKEN" "lane gateway probe file has no endpoint token"
assert_not_contains "$OUT" "$FIXTURE_TOKEN" "lane gateway result does not print the endpoint token"
# The fixture reaps only its own bridge: this case's bridge PID was recorded and
# is gone again, so the next case's bridge gets 127.0.0.1:41999 (review round 2, item 4).
assert_file_exists "$SEALED_FIXTURE_BRIDGE_PIDS" "the sealed fixture records the bridge pid of the run"
GW_BRIDGE_PID="$(head -n 1 "$SEALED_FIXTURE_BRIDGE_PIDS" 2>/dev/null)"
if [ -n "$GW_BRIDGE_PID" ] && ! kill -0 "$GW_BRIDGE_PID" 2>/dev/null; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "sealed fixture: the recorded bridge pid is missing or still alive after the dispatch"
fi

# 已知缺口，密封派工對閘道沒有換成佔位值 (known gap: the sealed dispatch does not
# swap a gateway host to the placeholder). With the host listed as a gateway but
# no per-lane token file, the product falls back to the endpoint credential
# (GATEWAY_TOKEN_SOURCE=endpoint) and, under the sealed exam arm, hands that
# endpoint token to the proxy as the upstream credential. This case asserts the
# CURRENT behavior so a product fix flips it red and forces this expectation to
# be updated; it records the gap and is NOT protection.
OUT="$(run_local feat/lane-gw-no-file \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  FAKE_KEY_PROBE="$TEST_TMP/fake-key-gw-nofile" \
  UPSTREAM_CLASS_PROBE="$TEST_TMP/upstream-class-gw-nofile" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  2>"$TEST_TMP/lane-gw-nofile.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'lane gateway no-file diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-gw-nofile.err")" >&2
assert_eq "$EXIT" "0" "known gap (gateway host, no token file) dispatch exits 0"
assert_file_exists "$TEST_TMP/upstream-class-gw-nofile" "known gap: the gateway host without a token file recorded its proxy handover classification"
assert_contains "$(cat "$TEST_TMP/upstream-class-gw-nofile")" "upstream_class=endpoint-token" "已知缺口，密封派工對閘道沒有換成佔位值: today the proxy receives the endpoint credential (endpoint-token)"
assert_not_contains "$(cat "$TEST_TMP/upstream-class-gw-nofile")" "upstream_class=gateway-placeholder" "known gap: the gateway host without a token file does not hand the proxy the gateway placeholder"
assert_not_contains "$(cat "$TEST_TMP/lane-gw-nofile.err" 2>/dev/null)" "$FIXTURE_TOKEN" "known gap probe stderr does not print the endpoint token"

# Unlisted host: the endpoint token is unchanged.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS= \
  FAKE_KEY_PROBE="$TEST_TMP/fake-key-dir" \
  UPSTREAM_CLASS_PROBE="$TEST_TMP/upstream-class-dir" \
  UPSTREAM_ENDPOINT_TOKEN_FILE="$TEST_TMP/endpoint-token" \
  LOCAL_LANE_EXPECT_FILE="$TEST_TMP/expect-token" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --endpoint qwen_local --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-direct --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-direct.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'direct diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-direct.err")" >&2
assert_eq "$EXIT" "0" "direct engine dispatch exits 0"
DIR_SHA="$(git -C "$SBX" rev-parse feat/lane-direct)"
DIR_PROBE="$(git -C "$SBX" show "${DIR_SHA}:local-lane-auth.txt")"
# Under the seal the direct arm's child bearer is also the proxy fake key: hash
# it independently from the proxy's --fake-out artifact and require equality
# (review round 2, item 1).
assert_file_exists "$TEST_TMP/fake-key-dir" "the direct case's proxy fake key was captured at serve time"
DIR_FAKE_HASH="$(printf '%s' "$(cat "$TEST_TMP/fake-key-dir")" | sha256sum | awk '{print $1}')"
assert_contains "$DIR_PROBE" "auth:$DIR_FAKE_HASH" "direct engine child bearer is exactly the proxy fake key (independent hash equality)"
# Handover classification: the direct arm is the one place the endpoint credential
# itself is handed over (to the proxy, which upstreams the endpoint with it).
assert_file_exists "$TEST_TMP/upstream-class-dir" "the direct case's proxy handover classification was recorded"
assert_contains "$(cat "$TEST_TMP/upstream-class-dir")" "upstream_class=endpoint-token" "direct arm handover gives the proxy the endpoint credential"
assert_not_contains "$DIR_PROBE" "auth:$FIXTURE_HASH" "direct engine child never sees the endpoint token under the seal"
assert_not_contains "$DIR_PROBE" "auth:lane" "direct engine child does not get the placeholder"

cat > "$TEST_TMP/bin/fleet" <<'EOF'
#!/bin/sh
# courier: the ctl-host check reads a courier field from whoami --json; member
# drives the lane the case asserts on.
printf '%s\n' '{"member":"autopilot--cla ude!","courier":"fixture-courier"}'
EOF
chmod +x "$TEST_TMP/bin/fleet"
# -u FLEET_ADDRESS: the seat-env lane would outrank the whoami stub; this case
# proves the whoami member itself is sanitized into the lane.
OUT="$(cd "$SBX" && env -u FLEET_ADDRESS PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  FLEET_BIN="$TEST_TMP/bin/fleet" \
  LOCAL_LANE_EXPECT_FILE="$TEST_TMP/expect-token" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-clean --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-clean.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'clean diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-clean.err")" >&2
assert_eq "$EXIT" "0" "sanitized whoami lane dispatch exits 0"
CLEAN_SHA="$(git -C "$SBX" rev-parse feat/lane-clean)"
assert_contains "$(git -C "$SBX" show "${CLEAN_SHA}:local-lane-auth.txt")" "x-lane:autopilot--claude" "whoami member keeps only lane charset"
# Back to the member-less whoami for the fallback cases below: the lane must
# fall to the account name, never to the whoami member or the seat env (review
# round 2, item 3; fixed default removed by 01MAMFMJ6FAQAPX0EK9VZ8AKZS).
cat > "$TEST_TMP/bin/fleet" <<'EOF'
#!/bin/sh
[ "$1" = whoami ] && { printf '%s\n' '{"courier":"fixture-courier"}'; exit 0; }
exit 1
EOF
chmod +x "$TEST_TMP/bin/fleet"
# --- brief header Lane: line (01M9THDVPV) ------------------------------------
# No seat fleet here (bin/fleet exits 1), so the brief block is the only source.
printf '%s\n' 'Lane: gpu-lead' 'create ok.txt' > "$TEST_TMP/prompt-lane.txt"
# Body first, blank line, then a Lane line: the header block (before the first
# blank line) holds no Lane line, so the fallback must stay.
printf '%s\n' 'create ok.txt' '' 'Lane: gpu-lead' > "$TEST_TMP/prompt-no-header-lane.txt"
# Blank first line: the header block is empty, so a Lane line below it does not count.
printf '%s\n' '' 'Lane: gpu-lead' > "$TEST_TMP/prompt-blank-then-lane.txt"

# 1. Brief header Lane line becomes x-lane. (Negative control: reverting the
# apply_runner_local brief read makes this case red — x-lane falls back to the
# account name.)
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-brief --prompt-file "$TEST_TMP/prompt-lane.txt" 2>"$TEST_TMP/lane-brief.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'brief-lane diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-brief.err")" >&2
assert_eq "$EXIT" "0" "brief Lane line dispatch exits 0"
BRIEF_SHA="$(git -C "$SBX" rev-parse feat/lane-brief)"
BRIEF_PROBE="$(git -C "$SBX" show "${BRIEF_SHA}:local-lane-auth.txt")"
assert_contains "$BRIEF_PROBE" "x-lane:gpu-lead" "brief header Lane line sets x-lane"

# 2. AUTOPILOT_LANE wins over the brief block.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_LANE=env-lane \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-env-wins --prompt-file "$TEST_TMP/prompt-lane.txt" 2>"$TEST_TMP/lane-env-wins.err")"; EXIT=$?
assert_eq "$EXIT" "0" "env lane over brief dispatch exits 0"
ENVWIN_SHA="$(git -C "$SBX" rev-parse feat/lane-env-wins)"
assert_contains "$(git -C "$SBX" show "${ENVWIN_SHA}:local-lane-auth.txt")" "x-lane:env-lane" "AUTOPILOT_LANE still wins over the brief block"

# 3. No Lane line in the header block: seat/account-name fallback stays.
# FLEET_ADDRESS is cleared and the fleet stub answers whoami with a courier but
# no member, so the fallback is the account name (review round 2, item 3). The fixture
# has a blank line after the body, so the Lane line below it is outside the
# header block and does not count.
OUT="$(cd "$SBX" && env -u FLEET_ADDRESS PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-no-header-lane --prompt-file "$TEST_TMP/prompt-no-header-lane.txt" 2>"$TEST_TMP/lane-no-header-lane.err")"; EXIT=$?
assert_eq "$EXIT" "0" "no header Lane line dispatch exits 0"
NOHL_SHA="$(git -C "$SBX" rev-parse feat/lane-no-header-lane)"
NOHL_PROBE="$(git -C "$SBX" show "${NOHL_SHA}:local-lane-auth.txt")"
assert_contains "$NOHL_PROBE" "x-lane:$(id -un)" "Lane line outside the header block falls back to the account name"

OUT="$(cd "$SBX" && env -u FLEET_ADDRESS PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-blank-first --prompt-file "$TEST_TMP/prompt-blank-then-lane.txt" 2>"$TEST_TMP/lane-blank-first.err")"; EXIT=$?
assert_eq "$EXIT" "0" "blank-first-line brief dispatch exits 0"
BLANK_SHA="$(git -C "$SBX" rev-parse feat/lane-blank-first)"
assert_contains "$(git -C "$SBX" show "${BLANK_SHA}:local-lane-auth.txt")" "x-lane:$(id -un)" "Lane line after a leading blank line is outside the header block"

# 4. A set-but-empty `Lane:` header is refused (exit 2), not silently replaced
# by the seat or the account name. Negative control: reverting the presence-vs-value split
# makes this red — the empty value reads as "no header" and the dispatch exits 0.
printf 'Lane:\n' > "$TEST_TMP/prompt-empty-lane.txt"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-empty-brief --prompt-file "$TEST_TMP/prompt-empty-lane.txt" 2>"$TEST_TMP/lane-empty-brief.err")"; EXIT=$?
[ "$EXIT" -eq 2 ] || printf 'empty-brief diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-empty-brief.err")" >&2
assert_eq "$EXIT" "2" "set-but-empty brief Lane header is refused with exit 2"
assert_contains "$OUT" "precondition_failed" "empty brief Lane refusal is precondition_failed"

# 5. A CR next to the slug survives space/tab-only trimming and the documented
# CR rule refuses it (exit 2). Negative control: reverting to the old
# [[:space:]] trim makes this red — the CR is stripped and the lane accepted.
printf 'Lane:\rgpu-lead\r\n' > "$TEST_TMP/prompt-cr-lane.txt"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-cr-brief --prompt-file "$TEST_TMP/prompt-cr-lane.txt" 2>"$TEST_TMP/lane-cr-brief.err")"; EXIT=$?
[ "$EXIT" -eq 2 ] || printf 'cr-brief diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-cr-brief.err")" >&2
assert_eq "$EXIT" "2" "CR next to the brief Lane slug is refused with exit 2"
assert_contains "$OUT" "precondition_failed" "CR-adjacent Lane refusal is precondition_failed"

# 6. A CRLF blank line ends the header block: the Lane line after it is a BODY
# line and must NOT override the header's Lane. Negative control: reverting the
# LF-consumed-CR normalization makes this red — the lone CR on the blank line
# reads as a non-blank line, the header block never ends, and the body
# Lane line wins (x-lane:body-lane instead of x-lane:gpu-lead).
printf 'Lane: gpu-lead\r\n\r\nLane: body-lane\r\n' > "$TEST_TMP/prompt-crlf-blank-lane.txt"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-crlf-blank --prompt-file "$TEST_TMP/prompt-crlf-blank-lane.txt" 2>"$TEST_TMP/lane-crlf-blank.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'crlf-blank diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-crlf-blank.err")" >&2
assert_eq "$EXIT" "0" "CRLF blank line brief dispatch exits 0"
CRLFB_SHA="$(git -C "$SBX" rev-parse feat/lane-crlf-blank)"
assert_contains "$(git -C "$SBX" show "${CRLFB_SHA}:local-lane-auth.txt")" "x-lane:gpu-lead" "CRLF blank line ends the header block (body Lane does not override)"

# 7. An unterminated final Lane line keeps its trailing CR (read never consumed
# LF), so the documented CR rule refuses it (exit 2). Negative control:
# stripping the trailing CR unconditionally makes this red — the lane is
# accepted instead of refused.
printf 'x\r\nLane: gpu-lead\r' > "$TEST_TMP/prompt-unterminated-cr-lane.txt"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-unterminated-cr --prompt-file "$TEST_TMP/prompt-unterminated-cr-lane.txt" 2>"$TEST_TMP/lane-unterminated-cr.err")"; EXIT=$?
[ "$EXIT" -eq 2 ] || printf 'unterminated-cr diagnostic: %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/lane-unterminated-cr.err")" >&2
assert_eq "$EXIT" "2" "unterminated final Lane line with trailing CR is refused with exit 2"
assert_contains "$OUT" "precondition_failed" "unterminated-CR Lane refusal is precondition_failed"

# --- x-lane lowercasing (gateway rejects uppercase x-lane with 401) -----------
# Every resolution source must reach the header lowercased, unified at the end
# of resolve_local_lane. Negative control: removing the final lowercasing makes
# each case below send the uppercase value and go red.
OUT="$(run_local feat/lane-uppercase-env \
  AUTOPILOT_LANE='GPU-Lead' \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  2>"$TEST_TMP/lane-uppercase-env.err")"; EXIT=$?
assert_eq "$EXIT" "0" "uppercase AUTOPILOT_LANE dispatch exits 0"
assert_contains "$(git -C "$SBX" show "$(git -C "$SBX" rev-parse feat/lane-uppercase-env):local-lane-auth.txt")" "x-lane:gpu-lead" "uppercase AUTOPILOT_LANE is sent lowercased"

printf '%s\n' 'Lane: Mixed-Case_Seat' 'create ok.txt' > "$TEST_TMP/prompt-mixed-lane.txt"
OUT="$(cd "$SBX" && env -u FLEET_ADDRESS PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-uppercase-brief --prompt-file "$TEST_TMP/prompt-mixed-lane.txt" 2>"$TEST_TMP/lane-uppercase-brief.err")"; EXIT=$?
assert_eq "$EXIT" "0" "uppercase brief Lane dispatch exits 0"
assert_contains "$(git -C "$SBX" show "$(git -C "$SBX" rev-parse feat/lane-uppercase-brief):local-lane-auth.txt")" "x-lane:mixed-case_seat" "uppercase brief Lane line is sent lowercased"

cat > "$TEST_TMP/bin/fleet" <<'EOF'
#!/bin/sh
[ "$1" = whoami ] && { printf '%s\n' '{"member":"Seat-Dev","courier":"fixture-courier"}'; exit 0; }
exit 1
EOF
chmod +x "$TEST_TMP/bin/fleet"
OUT="$(cd "$SBX" && env -u FLEET_ADDRESS PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LOCAL_GATEWAY_HOSTS=127.0.0.1 \
  FLEET_BIN="$TEST_TMP/bin/fleet" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-uppercase-whoami --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-uppercase-whoami.err")"; EXIT=$?
assert_eq "$EXIT" "0" "uppercase whoami member dispatch exits 0"
assert_contains "$(git -C "$SBX" show "$(git -C "$SBX" rev-parse feat/lane-uppercase-whoami):local-lane-auth.txt")" "x-lane:seat-dev" "uppercase whoami member is sent lowercased"
cat > "$TEST_TMP/bin/fleet" <<'EOF'
#!/bin/sh
[ "$1" = whoami ] && { printf '%s\n' '{"courier":"fixture-courier"}'; exit 0; }
exit 1
EOF
chmod +x "$TEST_TMP/bin/fleet"

# Probe: PROBE_LANE arrives uppercase; the probe must send it lowercased, and a
# 401 on a keyless probe that already carried x-lane is endpoint_auth_refused,
# not endpoint_unreachable. Negative control: reverting either change makes the
# first case 401 (endpoint_unreachable) and the second case unreachable.
XL_MODE="$TEST_TMP/xlane-probe.mode"; XL_PORT="$TEST_TMP/xlane-probe.port"
cat > "$TEST_TMP/xlane-probe-server.js" <<'NODE'
const http = require('http');
const fs = require('fs');
const [modeFile, portFile] = process.argv.slice(2);
const srv = http.createServer((req, res) => {
  const mode = fs.readFileSync(modeFile, 'utf8').trim();
  if (mode === 'always401') { res.writeHead(401); return res.end('{}'); }
  if (req.headers['x-lane'] === 'gpu-lead') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'mini' }] }));
  }
  res.writeHead(401); res.end('{}');
});
srv.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(srv.address().port)));
NODE
printf 'upper401' > "$XL_MODE"
"$REAL_NODE" "$TEST_TMP/xlane-probe-server.js" "$XL_MODE" "$XL_PORT" &
XL_PID=$!
for _ in $(seq 1 50); do [ -s "$XL_PORT" ] && break; sleep 0.1; done
XL_OUT="$(env -u AUTOPILOT_ENDPOINT_XLANEPROBE_TOKEN PROBE_LANE='GPU-Lead' AUTOPILOT_ENDPOINT_XLANEPROBE_URL="http://127.0.0.1:$(cat "$XL_PORT")" "$REAL_NODE" "$REPO_ROOT/scripts/lib/endpoint-probe.js" --endpoint xlaneprobe --model mini 2>/dev/null)"
assert_contains "$XL_OUT" '"decision":"ok"' "probe sends PROBE_LANE lowercased (gateway 401s uppercase)"
printf 'always401' > "$XL_MODE"
XL_OUT="$(env -u AUTOPILOT_ENDPOINT_XLANEPROBE_TOKEN PROBE_LANE='GPU-Lead' AUTOPILOT_ENDPOINT_XLANEPROBE_URL="http://127.0.0.1:$(cat "$XL_PORT")" "$REAL_NODE" "$REPO_ROOT/scripts/lib/endpoint-probe.js" --endpoint xlaneprobe --model mini 2>/dev/null)"
assert_contains "$XL_OUT" '"class":"endpoint_auth_refused"' "probe 401 with x-lane on a keyless endpoint is endpoint_auth_refused"
assert_not_contains "$XL_OUT" '"class":"endpoint_unreachable"' "probe 401 with x-lane is not endpoint_unreachable"
kill "$XL_PID" 2>/dev/null || true

set_mode quota
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-quota --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-quota.err")"; EXIT=$?
assert_eq "$EXIT" "1" "quota 429 keeps engine_unavailable exit 1"
assert_contains "$OUT" '"status": "engine_unavailable"' "quota 429 status stays engine_unavailable"
assert_contains "$OUT" '"reason": "quota_exhausted"' "quota wording is quota_exhausted"
assert_contains "$OUT" "seat-dev" "quota detail keeps the identity"
assert_contains "$OUT" "2026-12-12 00:00" "quota detail keeps the reset time"

set_mode down
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$LANE_RUNS" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="$FIXTURE_TOKEN" \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel --pin-reason "test fixture" \
  --model mini --worktree-parent "$LANE_WTS" \
  --branch feat/lane-down --prompt-file "$PROMPT" 2>"$TEST_TMP/lane-down.err")"; EXIT=$?
assert_eq "$EXIT" "1" "other 429 keeps exit 1"
assert_contains "$OUT" '"status": "engine_unavailable"' "other 429 status stays engine_unavailable"
assert_contains "$OUT" '"reason": "engine_down"' "other 429 is engine_down"
assert_not_contains "$OUT" "quota_exhausted" "other 429 is not quota_exhausted"

# Sealed fixture leak guard: the fake bwrap's own record must list every shim
# dir it built, each directly inside this suite's bin dir (the bwrap appends at
# creation time, so other tests' concurrent dirs can neither trip nor mask it).
sealed_fixture_shim_leak_check lane-auth
sealed_fixture_cleanup
finalize_test
