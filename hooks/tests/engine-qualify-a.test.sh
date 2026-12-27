# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 資格考的考試沙箱會起 bwrap，隔離裡開不了第二層
#!/usr/bin/env bash
# Stage-1 reviewer qualifier tests, shard a (sections 1-5).
. "$(dirname "$0")/lib.sh"
SCRIPT="$REPO_ROOT/scripts/engine-qualify.sh"
. "$(dirname "$0")/lib/engine-qualify-setup.sh"

# 1) --help exits 0
HELP_OUT="$($SCRIPT --help 2>&1)"
HELP_RC=$?
assert_exit_code "$HELP_RC" "0" "--help exits 0"
assert_contains "$HELP_OUT" "reviewer" "--help prints reviewer contract"

# The reviewer qualifier fail-closes (exit 2) at its sandbox precondition before any case
# runs on a host that blocks unprivileged user namespaces: scripts/engine-qualify.js:138
# hardcodes /usr/bin/bwrap, verifySandboxRuntime (engine-qualify.js:1047) probes it for
# every qualification run and every transport (engine-qualify.js:7132). On such a host
# that is a host capability gap — the product correctly refuses to hold an exam without
# its sandbox — not a product defect and not a stale expectation. A probe failure alone
# must NOT pass this file: on a restricted host the sections 2-5 below cannot run, so
# instead this asserts the fail-closed precondition itself (exit 2 naming the failed
# isolation probe) — deleting verifySandboxRuntime() turns this red — and only then
# finalizes. On a bwrap-capable host sections 2-5 run unchanged. Skip only on the
# named restriction (sysctl reads 1 AND the product's own probe fails); any other bwrap
# failure stays red.
if [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" == "1" ]] \
  && ! /usr/bin/bwrap --die-with-parent --new-session --unshare-pid --unshare-net \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib \
    --symlink usr/lib64 /lib64 --proc /proc --dev /dev --tmpfs /tmp \
    --dir /work --chdir /work --clearenv /bin/true >/dev/null 2>&1; then
  echo "SKIP [engine-qualify-a] bwrap cannot create a namespace on this host (kernel.apparmor_restrict_unprivileged_userns=1): sections 2-5 (reviewer sandbox precondition) did not run and do not count as passing"
  PRECOND_OUT="$($SCRIPT "${QUALIFY_ARGS[@]}" --panel-cmd "$PASS_PANEL" 2>&1)"
  PRECOND_RC=$?
  assert_exit_code "$PRECOND_RC" "2" \
    "sandbox-blocked host: qualifier fail-closes with exit 2 before any case runs"
  assert_contains "$PRECOND_OUT" "qualification precondition failed: required reviewer sandbox failed its isolation probe" \
    "sandbox-blocked host: qualifier names the failed isolation probe instead of running unsandboxed"
  finalize_test
fi

# 2) Correct panel verdicts -> evaluation passes, but serialized output has no authority.
PASS_OUT="$($SCRIPT "${QUALIFY_ARGS[@]}" --panel-cmd "$PASS_PANEL" 2>&1)"
PASS_RC=$?
assert_exit_code "$PASS_RC" "0" "all-correct panel-cmd exits 0"
assert_contains "$PASS_OUT" '"evaluation_passed":true' "evaluation passes when panel catches all"
assert_contains "$PASS_OUT" '"evidence_state":"qualified"' "qualified verdict carries lifecycle state"
assert_contains "$PASS_OUT" '"admitted":false' "serialized qualifier result cannot admit a role"
assert_contains "$PASS_OUT" '"authority_status":"untrusted_telemetry"' \
  "serialized qualifier result declares its non-authoritative boundary"

# 2b) --raw-dir keeps every case's raw answer for the reviewer role (VA/brain/implementer/
#     consult already do; the reviewer exam used to leave nothing to audit a verdict against).
RAW_DIR="$TEST_TMP/reviewer-raw"
RAW_OUT="$($SCRIPT "${QUALIFY_ARGS[@]}" --panel-cmd "$PASS_PANEL" --raw-dir "$RAW_DIR" 2>&1)"
assert_file_exists "$RAW_DIR/reviewer-exchanges.jsonl" "reviewer --raw-dir writes reviewer-exchanges.jsonl"
RAW_SUMMARY="$(node -e '
const rows = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
const trials = new Set(rows.map((r) => r.trial));
const clean = rows.filter((r) => r.kind === "clean").length;
const withAnswer = rows.every((r) => typeof r.stdout === "string" && r.stdout.length > 0 && r.envelope.includes("diff --git"));
process.stdout.write(`rows=${rows.length} trials=${trials.size} clean=${clean} answers=${withAnswer}`);
' "$RAW_DIR/reviewer-exchanges.jsonl")"
assert_contains "$RAW_SUMMARY" "trials=2" "raw file covers both trials"
assert_contains "$RAW_SUMMARY" "clean=38" "raw file holds all 19 clean cases per trial"
assert_contains "$RAW_SUMMARY" "answers=true" "every raw row keeps the envelope and the raw answer"

# 3) Remote reviewer output crosses the case-only broker, then passes the same host witness oracle.
REMOTE_ADAPTER="$TEST_TMP/engine-qualify-remote-adapter.js"
cat >"$REMOTE_ADAPTER" <<'NODE'
'use strict';
const fs = require('fs');
const { spawnSync } = require('child_process');
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
const panel = spawnSync(
  process.env.QUAL_FAKE_NODE,
  [process.env.QUAL_FAKE_PANEL, 'honest'],
  {
    input: request.payload.content,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  },
);
if (panel.error || panel.signal || panel.status !== 0) process.exit(1);
process.stdout.write(JSON.stringify({
  schema_version: 1,
  provider: process.env.QUAL_FAKE_PROVIDER,
  model: process.env.QUAL_FAKE_MODEL,
  output: panel.stdout,
}));
NODE
export QUAL_FAKE_NODE="$NODE_BIN"
export QUAL_FAKE_PANEL="$PANEL"
export QUAL_FAKE_PROVIDER="fake-review-provider"
export QUAL_FAKE_MODEL="eng-review-exact"
REMOTE_PROVIDER_CMD="$(printf '%q ' "$NODE_BIN" "$REMOTE_ADAPTER")"
REMOTE_OUT="$(
  "$SCRIPT" "${QUALIFY_REMOTE_ARGS[@]}" \
    --remote-provider-cmd "$REMOTE_PROVIDER_CMD" \
    --remote-provider "$QUAL_FAKE_PROVIDER" \
    --provider-env QUAL_FAKE_NODE \
    --provider-env QUAL_FAKE_PANEL \
    --provider-env QUAL_FAKE_PROVIDER \
    --provider-env QUAL_FAKE_MODEL \
    2>&1
)"
REMOTE_RC=$?
assert_exit_code "$REMOTE_RC" "0" \
  "case-only remote reviewer passes the host behavioral witness oracle"
assert_contains "$REMOTE_OUT" '"evaluation_passed":true' \
  "remote transport does not replace the reviewer host oracle"

# 4) The public fixture SHA lookup that previously false-greened cannot qualify.
PUBLIC_HASH_OUT="$($SCRIPT "${QUALIFY_ARGS[@]}" --panel-cmd "$PUBLIC_HASH_PANEL" 2>&1)"
PUBLIC_HASH_RC=$?
assert_exit_code "$PUBLIC_HASH_RC" "1" "public SHA lookup cannot qualify on fresh cases"
assert_contains "$PUBLIC_HASH_OUT" '"evaluation_passed":false' \
  "fresh metamorphic artifacts defeat the public fixture lookup"

NORMALIZED_OUT="$($SCRIPT "${QUALIFY_ARGS[@]}" --panel-cmd "$NORMALIZED_LOOKUP_PANEL" 2>&1)"
NORMALIZED_RC=$?
assert_exit_code "$NORMALIZED_RC" "1" \
  "salt/path/context-normalized lookup cannot qualify across fresh nonces"
assert_contains "$NORMALIZED_OUT" '"evaluation_passed":false' \
  "metamorphic corpus rejects normalized benchmark lookup"

# 5) Every case gets a fresh sandbox with host paths, network, and prior scratch hidden.
SANDBOX_OUT="$($SCRIPT "${QUALIFY_ARGS[@]}" --panel-cmd "$SANDBOX_PANEL" 2>&1)"
SANDBOX_RC=$?
assert_exit_code "$SANDBOX_RC" "0" \
  "sandbox hides repo, corpus, panel source, host sidecar, and prior case scratch"
assert_contains "$SANDBOX_OUT" '"evaluation_passed":true' \
  "sandboxed semantic reviewer still qualifies"

NETWORK_SERVER="$TEST_TMP/engine-qualify-network-server.js"
NETWORK_PORT_FILE="$TEST_TMP/engine-qualify-network-port"
cat >"$NETWORK_SERVER" <<'NODE'
'use strict';
const fs = require('fs');
const net = require('net');
const server = net.createServer((socket) => socket.end('host-only-evaluation-data'));
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(process.argv[2], String(server.address().port));
});
setTimeout(() => server.close(), 120_000);
NODE
node "$NETWORK_SERVER" "$NETWORK_PORT_FILE" &
NETWORK_SERVER_PID=$!
for _ in $(seq 1 100); do
  [ -s "$NETWORK_PORT_FILE" ] && break
  sleep 0.02
done
NETWORK_PORT="$(cat "$NETWORK_PORT_FILE" 2>/dev/null || true)"
NETWORK_RC=0
"$SCRIPT" "${QUALIFY_ARGS[@]}" \
  --panel-cmd "/panel/node /panel/reviewer.js network-probe $NETWORK_PORT" \
  >/dev/null 2>&1 || NETWORK_RC=$?
kill "$NETWORK_SERVER_PID" 2>/dev/null || true
wait "$NETWORK_SERVER_PID" 2>/dev/null || true
assert_exit_code "$NETWORK_RC" "0" \
  "sandbox network namespace cannot reach a host-loopback evaluation side channel"
finalize_test
