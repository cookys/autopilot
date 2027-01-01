#!/usr/bin/env bash
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
# suite-timeout-secs: 900
# fast-gate: full-only (heavy part; runs in post-merge-suite, deferred by affected-suites --fast)
# dispatch-hetero.sh integration test, part split out of dispatch-hetero.test.sh so the parts run in parallel (shared fixtures: lib/dispatch-hetero-prelude.sh)
# Sealed fixture FIRST: it repins TMPDIR before the test tree allocates TEST_TMP, pins
# WORKER_MOUNT_FORCE_MODE=no_root for the whole suite, and provides the fake bwrap that
# plays the sealed exam argv (the daily default for listed local endpoints since
# 2026-12-23) where a real bwrap cannot start. The local/cc-shim cases install it into
# hetero-local-bin below; the fake bwrap is how the fake claude is reached under the seal.
. "$(dirname "$0")/lib/sealed-fixture.sh"
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"
# The non-Claude home-deny sandbox (agy/grok/codex worker containment) needs a real bwrap.
# On a host where none can start (nested sandbox, isolation-exempt), take the product's own
# documented seam so the agy/grok/codex cases still run: they assert argv shapes and probe
# files, not the home-deny mask. A host with a working bwrap keeps the deny active.
if ! bwrap --die-with-parent --unshare-pid --bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi
# --- agy effort follows resolved model id (v2.36.55) ---
agy_effort_from_argv() {
  awk '$0=="--effort"{getline; print; exit}' "$1"
}
count_fold_notes() {
  printf '%s\n' "$1" | grep -c 'model id encodes the tier' || true
}
# TEST_TMP / SBX are matched BEFORE the generic /tmp rule: lib/sealed-fixture.sh repins TMPDIR
# when the host's own temp root is unusable (hooks/tests/lib/sealed-fixture.sh:70-89, e.g.
# /dev/shm/autopilot-sealed-<uid>/tmp), so a TEST_TMP that merely CONTAINS /tmp would
# otherwise be cut at the inner "/tmp/" and leave the repinned prefix behind
# ("/dev/shm/autopilot-sealed-1002PATH" instead of "PATH").
normalize_argv() {
  sed -E \
    -e 's#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}#UUID#g' \
    -e 's#'"$TEST_TMP"'[^[:space:]]*#PATH#g' \
    -e 's#'"$SBX"'[^[:space:]]*#PATH#g' \
    -e 's#/tmp/[^[:space:]]+#PATH#g'
}

STUB_EFFORT_ARGV="$TEST_TMP/agy-effort-argv"
cat > "$STUB_EFFORT_ARGV" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$TEST_TMP/hetero-agy.argv"
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: effort-argv"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_EFFORT_ARGV"
make_agy_stub_versioned "$STUB_EFFORT_ARGV"

# Pool-rename era (01MAPY2SXRVQSA1C3FJ4W1CZZQ): gemini-flash* is renamed to gemini-4-neon-high
# before alias resolution, so the DEFAULT effort follows the renamed id (high). The historical
# fe225ff5 pin (alias-suffix decides effort, i.e. medium) predates the rename gate.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/effort-medium --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-flash-medium --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero gemini-flash-medium default effort exit 0"
assert_eq "high" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero alias gemini-flash-medium default effort reaches stub as --effort high (pool rename)"

# RED at base fe225ff5: gemini-flash-high --effort low reached stub as --effort high with no fold note
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/effort-fold --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-flash-high --effort low --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero gemini-flash-high --effort low exit 0"
assert_eq "high" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero gemini-flash-high --effort low reaches stub as --effort high"
assert_eq "1" "$(count_fold_notes "$OUT")" "hetero fold note exactly one line when values differ"
assert_contains "$OUT" "agy effort low (clamped low) folded to high: model id encodes the tier" \
  "hetero fold note names requested, folded tier, and model-id reason"

# (preservation, green at base)
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/effort-high --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-flash-high --effort high --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "high" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero gemini-flash-high --effort high stays --effort high"
assert_eq "0" "$(count_fold_notes "$OUT")" "hetero zero fold notes when clamp matches suffix"

OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/effort-xhigh --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-flash-high --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "high" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero gemini-flash-high default xhigh reaches stub as --effort high"
assert_eq "0" "$(count_fold_notes "$OUT")" "hetero zero fold notes for default xhigh on -high id"

# gemini-4-neon-xhigh: the -xhigh suffix must win (before the fix *-high swallowed
# it and fold to --effort=high, which agy rejects as conflicting with the model).
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/effort-neon-xhigh --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-4-neon-xhigh --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero gemini-4-neon-xhigh exit 0"
assert_eq "xhigh" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero gemini-4-neon-xhigh reaches stub as --effort xhigh"

OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/effort-neon-xhigh-explicit --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-4-neon-xhigh --effort high --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero gemini-4-neon-xhigh --effort high exit 0"
assert_eq "xhigh" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero gemini-4-neon-xhigh --effort high still reaches stub as --effort xhigh"

# (preservation, green at base) bare non-suffixed agy id
export AGY_STUB_MODELS="$(printf '%s\n' \
  'gemini-3.7-flash	Gemini 3.7 Flash' \
  'gemini-3.7-flash-high	Gemini 3.7 Flash (High)')"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/effort-bare --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-3.7-flash --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
unset AGY_STUB_MODELS
assert_eq "0" "$EXIT" "hetero bare agy id exit 0"
assert_eq "high" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero bare agy id under default effort reaches stub as --effort high"

STUB_GROK_ARGV="$TEST_TMP/grok-argv"
HETERO_GROK_ARGV="$TEST_TMP/hetero-grok.argv"
cat > "$STUB_GROK_ARGV" <<EOF
#!/usr/bin/env bash
# Mirror real grok on the per-model effort probe (lib/grok-effort.sh): print the enum, exit, record nothing.
case " \$* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2
  exit 1 ;;
esac
printf '%s\n' "\$@" > "$HETERO_GROK_ARGV"
printf 'grok argv\n' > grok-argv.txt
EOF
chmod +x "$STUB_GROK_ARGV"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$STUB_GROK_ARGV" \
  --branch feat/grok-argv --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero grok argv capture exit 0"
assert_eq "$(normalize_argv < "$HETERO_GROK_ARGV")" "$(printf '%s\n' \
  --session-id UUID --prompt-file PATH --cwd PATH --model grok-4.5 \
  --reasoning-effort high --always-approve --no-alt-screen --output-format json)" \
  "hetero grok argv matches frozen literal (preservation, green at base)"

STUB_CODEX_ARGV="$TEST_TMP/codex-argv"
# The argv probe lives in the WORKTREE, not in TEST_TMP: a codex worker always runs under the
# non-Claude Claude-home deny bwrap prefix, whose root is `--ro-bind / /` with only the
# worktree, the managed CODEX_HOME and the private TMPDIR writable
# (scripts/lib/nonclaude-home-deny.sh:175 nonclaude_home_deny_build_prefix, codex branch
# `--ro-bind / /` at :311). A probe file under TEST_TMP is EROFS there, so the stub never
# recorded argv on a host where bwrap starts. The wrapper commit folds the worktree file into
# the branch (same seam as dispatch-hetero.test.sh's codex_uncommitted.txt read-back).
CODEX_ARGV_FILE="codex-argv-full.txt"
cat > "$STUB_CODEX_ARGV" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
printf '%s\n' "\$@" > "$CODEX_ARGV_FILE"
printf 'codex argv\n' > codex-argv.txt
EOF
chmod +x "$STUB_CODEX_ARGV"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --effort high \
  --codex-bin "$STUB_CODEX_ARGV" --branch feat/codex-argv --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero codex argv capture exit 0"
CODEX_ARGV_TXT="$(git -C "$SBX" show "feat/codex-argv:$CODEX_ARGV_FILE" 2>/dev/null || true)"
assert_neq "" "$CODEX_ARGV_TXT" "hetero codex worker argv reached the worktree probe (committed by the wrapper)"
assert_eq "$(printf '%s\n' "$CODEX_ARGV_TXT" | normalize_argv)" "$(printf '%s\n' \
  exec --ignore-user-config --model gpt-5.3-codex-spark \
  --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust \
  -c shell_environment_policy.inherit=all \
  -c 'model_reasoning_effort="high"' \
  --disable fast_mode --disable ultrafast_mode)" \
  "hetero codex argv matches frozen literal incl. shell_environment_policy.inherit=all (cx-inherit)"

STUB_CC_ARGV="$TEST_TMP/cc-argv"
HETERO_CC_ARGV="$TEST_TMP/hetero-cc.argv"
cat > "$STUB_CC_ARGV" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$HETERO_CC_ARGV"
printf 'cc argv\n' > cc-argv.txt
EOF
chmod +x "$STUB_CC_ARGV"
mkdir -p "$TEST_TMP/hetero-cc-bin"
ln -sf "$STUB_CC_ARGV" "$TEST_TMP/hetero-cc-bin/claude"
export AUTOPILOT_ENDPOINT_TESTEP_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_TESTEP_TOKEN="t"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-cc-bin:$PATH" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --branch feat/cc-argv --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero cc-shim argv capture exit 0"
assert_eq "$(normalize_argv < "$HETERO_CC_ARGV")" "$(printf '%s\n' \
  -p --session-id UUID --model mini --strict-mcp-config --dangerously-skip-permissions --disallowedTools TaskCreate,TaskUpdate,TaskGet,TaskList --output-format json)" \
  "hetero cc-shim argv matches frozen literal (no --effort given => none sent; the script's xhigh default is not forwarded)"

# Seat effort rides to `claude -p --effort` on the implementer path too; `default` sends nothing; invalid is
# refused at the precondition. Negative control: drop ${6:+--effort "$6"} from the cc-shim run_worker template
# in scripts/dispatch-hetero.sh and the "forwards" assertions go red.
for _he_eff in low medium high xhigh max; do
  rm -f "$HETERO_CC_ARGV"
  OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-cc-bin:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --effort "$_he_eff" --branch "feat/cc-eff-$_he_eff" --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "hetero cc-shim --effort $_he_eff exit 0"
  assert_contains "$(tr '\n' ' ' < "$HETERO_CC_ARGV")" "--effort $_he_eff " "hetero cc-shim forwards --effort $_he_eff to claude"
done
# Detached rail (--ledger/--run-id/--stage): run_agent is serialized into a setsid child via `declare -p`, so
# CLAUDE_EFFORT_ARG must be in that list or the child sees an unbound variable and claude never starts.
# Negative control: drop CLAUDE_EFFORT_ARG from the `declare -p MODEL BASE TIMEOUT ...` line in
# scripts/dispatch-hetero.sh and this case goes red (claude never launched => no argv file).
rm -f "$HETERO_CC_ARGV"
LEDGER_CC="$TEST_TMP/cc-detached-ledger/ledger.jsonl"
mkdir -p "$TEST_TMP/cc-detached-ledger"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER_CC" >/dev/null
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-cc-bin:$PATH" DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --effort low --branch feat/cc-detached-effort \
  --prompt-file "$PROMPT" --ledger "$LEDGER_CC" --run-id cc-detached-effort --stage implement 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (detached cc-shim): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "detached hetero cc-shim --effort low exit 0"
assert_file_exists "$HETERO_CC_ARGV" "detached hetero cc-shim started claude"
assert_contains "$(tr '\n' ' ' < "$HETERO_CC_ARGV" 2>/dev/null)" "--effort low " "detached hetero cc-shim forwards --effort low to claude"
rm -f "$HETERO_CC_ARGV"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-cc-bin:$PATH" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --effort default --branch feat/cc-eff-default --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero cc-shim --effort default exit 0"
assert_not_contains "$(cat "$HETERO_CC_ARGV")" "--effort" "hetero cc-shim --effort default sends no --effort"
rm -f "$HETERO_CC_ARGV"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-cc-bin:$PATH" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --effort ultra --branch feat/cc-eff-bad --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero cc-shim invalid --effort ultra exits 2"
assert_contains "$OUT" "precondition_failed" "hetero cc-shim invalid effort is a precondition failure"
assert_file_absent "$HETERO_CC_ARGV" "hetero cc-shim invalid effort never launched claude"

# --runner local is cc-shim + qwen_local + bwrap. The public runner stays local.
# This suite's fixture model "mini" is not a name of any local endpoint; since the
# hetero-model-name gate (scripts/lib/local-model-names.js) refuses a dispatch whose
# model is not a name of a LISTED endpoint, the roster check would kill every local
# case before the worker starts. Stub the roster with the fixture pattern from
# dispatch-hetero-local-default.test.sh / dispatch-hetero-local-lane-auth.test.sh so
# the lane cases keep running the real dispatch path; the refusal itself has its own
# coverage in dispatch-hetero-local-default.test.sh. The stub reads the sandbox's own
# tracked roster (scripts/lib/local-sandbox-endpoints.json via SELF_DIR), never a host
# copy, and forwards every other node invocation verbatim.
REAL_NODE="$(command -v node)"
cat > "$TEST_TMP/local-model-names-fixture.js" <<'NODE'
const names = require(process.argv[2]);
const doc = names.load();
// This suite's fixture model "mini" is not a roster name; accept it for any
// roster endpoint so the local cases exercise the real dispatch path.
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
mkdir -p "$TEST_TMP/hetero-roster-bin"
# The roster node wrapper itself is written further below (after the local stub), where it
# also carries the exam-key-proxy serve interception the sealed cases need.
# Empty token dir: these cases must not stat the real ~/.config gateway token dir.
mkdir -p "$TEST_TMP/no-gw-tokens"
export AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens"
# Sealed exam sandbox: --runner local on a listed endpoint forces --sandbox bwrap with the
# engine staged at /opt/exam-bin/claude (scripts/dispatch-hetero.sh ccshim_exam_seal_setup).
# The fixture's fake bwrap plays that sealed argv; the probe files below record what the
# child ACTUALLY sees under the seal: the bearer is the key proxy's fake key (the endpoint
# and lane tokens stay on the host proxy, never enter the sandbox), and the base URL is the
# proxy's loopback bridge URL (dispatch-hetero.sh exam arm: ANTHROPIC_BASE_URL=http://127.0.0.1:41999).
STUB_LOCAL="$TEST_TMP/cc-local"
cat > "$STUB_LOCAL" <<EOF
#!/usr/bin/env bash
cat >/dev/null
# bwrap keeps everything outside the worktree read-only, so the probe stays in cwd.
printf '%s\n' "\$@" > local-argv.txt
{
  printf 'TOOL_SEARCH=%s\n' "\${ENABLE_TOOL_SEARCH-<unset>}"
  if [ -n "\${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC+x}" ]; then
    printf 'DISABLE_TRAFFIC=set\n'
  else
    printf 'DISABLE_TRAFFIC=unset\n'
  fi
} > local-runner-probe.txt
# Record only the x-lane line. Other header values stay out of this file.
printf '%s\n' "\${ANTHROPIC_CUSTOM_HEADERS-}" | grep -E '^x-lane: ' > local-lane.txt || true
# Header names only, in order. Values never land in the worktree.
printf '%s\n' "\${ANTHROPIC_CUSTOM_HEADERS-}" | awk -F: '{ gsub(/\r/, "", \$1); if (\$1 != "") print \$1 }' > local-header-names.txt
# Bearer evidence: hash only, never the value. Under the sealed exam arm this is the
# key proxy's fake key; the suite compares the hash against the proxy's own --fake-out
# capture (FAKE_KEY_PROBE), the way dispatch-hetero-local-lane-auth.test.sh does.
printf 'auth:%s\n' "\$(printf '%s' "\${ANTHROPIC_AUTH_TOKEN-}" | sha256sum | awk '{print \$1}')" > local-auth.txt
printf 'base:%s\n' "\${ANTHROPIC_BASE_URL-}" > local-base.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$STUB_LOCAL"
mkdir -p "$TEST_TMP/hetero-local-bin" "$TEST_TMP/local-wts"
ln -sf "$STUB_LOCAL" "$TEST_TMP/hetero-local-bin/claude"
# The fake bwrap that plays the sealed exam argv lands next to the fake claude: both are
# reached through the sealed PATH mapping, and the local cases' PATH already leads here.
sealed_fixture_install "$TEST_TMP/hetero-local-bin"
# Capture the proxy's fake key at serve time: the seal's key proxy (host side) writes its
# --fake-out file via the REAL node, so the roster node wrapper below records a copy the
# suite can hash INDEPENDENTLY of the worker probe (same seam as
# dispatch-hetero-local-lane-auth.test.sh's FAKE_KEY_PROBE).
mkdir -p "$TEST_TMP/hetero-roster-bin"
cat > "$TEST_TMP/hetero-roster-bin/node" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == */local-model-names.js && "\${2:-}" == check ]]; then
  exec "$REAL_NODE" "$TEST_TMP/local-model-names-fixture.js" "\$@"
fi
if [[ "\${1:-}" == */exam-key-proxy.js && "\${2:-}" == serve ]]; then
  if [ -n "\${FAKE_KEY_PROBE:-}" ]; then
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
fi
exec "$REAL_NODE" "\$@"
EOF
chmod +x "$TEST_TMP/hetero-roster-bin/node"
# Hash of the endpoint credential the local cases hand to the endpoint env: under the seal
# this value must NEVER reach the child (only the proxy fake key does).
EP_TOKEN_HASH="$(printf '%s' 'fake-test-token' | sha256sum | awk '{print $1}')"
mkdir -p "$TEST_TMP/local-runs"
# A harness seat carries its own lane identity in the environment (x-lane in
# ANTHROPIC_CUSTOM_HEADERS). The local cases below assert the x-lane the dispatch
# ITSELF resolves, so drop the inherited session headers exactly like
# dispatch-hetero-local-lane-auth.test.sh does before its local dispatches.
unset ANTHROPIC_CUSTOM_HEADERS 2>/dev/null || true
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  AUTOPILOT_LANE=autopilot \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-runner --prompt-file "$PROMPT" 2>"$TEST_TMP/local-runner.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-runner.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero --runner local exit 0"
assert_contains "$OUT" '"runner":"local"' "hetero local result runner is local"
assert_contains "$OUT" '"resolved_runner":"cc-shim"' "hetero local result resolved_runner is cc-shim"
assert_contains "$OUT" '"endpoint":"qwen_local"' "hetero local result endpoint is qwen_local"
assert_contains "$OUT" '"mode":"bwrap"' "hetero local result sandbox is bwrap"
PROBE_SHA="$(git -C "$SBX" rev-parse feat/local-runner)"
LOCAL_ARGV="$(git -C "$SBX" show "${PROBE_SHA}:local-argv.txt" | tr '\n' ' ')"
assert_contains "$LOCAL_ARGV" "-p " "hetero local claude argv is the cc-shim -p form"
PROBE_TXT="$(git -C "$SBX" show "${PROBE_SHA}:local-runner-probe.txt")"
# Under the sealed exam root the local child no longer gets ENABLE_TOOL_SEARCH=false: the
# cc-shim worker only sets it when SANDBOX_ROOT != exam (dispatch-hetero.sh cc-shim worker
# exec line, the ${10:+ENABLE_TOOL_SEARCH=false} slot fed by
# `[ "${LOCAL_RUNNER:-0}" -eq 1 ] && [ "${SANDBOX_ROOT:-host}" != "exam" ]`).
assert_contains "$PROBE_TXT" "TOOL_SEARCH=<unset>" "hetero local sealed child does not set ENABLE_TOOL_SEARCH"
assert_contains "$PROBE_TXT" "DISABLE_TRAFFIC=unset" "hetero local child does not set CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"
LANE_TXT="$(git -C "$SBX" show "${PROBE_SHA}:local-lane.txt")"
assert_eq "x-lane: autopilot" "$LANE_TXT" "hetero local default child x-lane is autopilot"
LOCAL_MF="$(find "$TEST_TMP/local-runs" -name '*.manifest.json' | head -1)"
# The manifest on disk is COMPACT JSON: the dispatcher's initial spaced write
# (dispatch-hetero.sh:7637) is re-serialized without spaces by the manifest
# rewrite at dispatch-hetero.sh:1387 (JSON.stringify), so assert the compact form.
assert_contains "$(cat "$LOCAL_MF")" '"runner":"local"' "hetero local manifest runner is local"
assert_contains "$(cat "$LOCAL_MF")" '"resolved_runner":"cc-shim"' "hetero local manifest resolved_runner is cc-shim"
# (m) No --endpoint: the endpoint follows --model via local-sandbox-endpoints.json models/aliases.
# qwen4-a3b lists qwen4_35b_local; qwen-local lists qwen_local.
# Stub endpoints only (pre-probe off, dead ports, fake tokens): no live gateway.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model qwen4-a3b \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-by-model-qwen4 --branch feat/local-by-model-qwen4 --prompt-file "$PROMPT" 2>"$TEST_TMP/local-by-model-qwen4.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local by-model qwen4): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-by-model-qwen4.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero --runner local --model qwen4-a3b (no --endpoint) exits 0"
BM_Q4_EP="$(printf '%s' "$OUT" | node -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{let o={};try{o=JSON.parse(t.trim().split("\n").pop())}catch{}process.stdout.write(String(o.endpoint||""))})')"
assert_eq "qwen4_35b_local" "$BM_Q4_EP" "hetero local no-endpoint --model qwen4-a3b resolves the endpoint by model"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model qwen-local \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-by-model-qwenlocal --branch feat/local-by-model-qwenlocal --prompt-file "$PROMPT" 2>"$TEST_TMP/local-by-model-qwenlocal.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local by-model qwen-local): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-by-model-qwenlocal.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero --runner local --model qwen-local (no --endpoint) exits 0"
BM_QL_EP="$(printf '%s' "$OUT" | node -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{let o={};try{o=JSON.parse(t.trim().split("\n").pop())}catch{}process.stdout.write(String(o.endpoint||""))})')"
assert_eq "qwen_local" "$BM_QL_EP" "hetero local no-endpoint --model qwen-local keeps the qwen_local endpoint"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  AUTOPILOT_ENDPOINT_OTHER_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_OTHER_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --endpoint other --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-other --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero --runner local --endpoint other exits 0"
assert_contains "$OUT" "NOTE — --endpoint other is not listed" "hetero local unlisted endpoint prints a NOTE"
assert_contains "$OUT" '"endpoint":"other"' "hetero local unlisted endpoint is recorded"
# (a) listed --endpoint glm_local is the endpoint recorded, and the child sees x-lane.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_LANE=fleet-glm \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --endpoint glm_local --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-glm --branch feat/local-glm --prompt-file "$PROMPT" 2>"$TEST_TMP/local-glm.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local glm): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-glm.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero --runner local --endpoint glm_local exit 0"
assert_contains "$OUT" '"endpoint":"glm_local"' "hetero local glm result endpoint is glm_local"
GLM_SHA="$(git -C "$SBX" rev-parse feat/local-glm)"
assert_eq "x-lane: fleet-glm" "$(git -C "$SBX" show "${GLM_SHA}:local-lane.txt")" "hetero local glm child sees x-lane"
GLM_MF="$TEST_TMP/local-runs/local-glm.manifest.json"
assert_contains "$(cat "$GLM_MF")" '"endpoint":"glm_local"' "hetero local glm manifest endpoint is glm_local"
# (c) unlisted glm_cloud is noted and still dispatched.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  AUTOPILOT_ENDPOINT_GLM_CLOUD_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_GLM_CLOUD_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --endpoint glm_cloud --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-glm-cloud --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero --runner local --endpoint glm_cloud exits 0"
assert_contains "$OUT" "NOTE — --endpoint glm_cloud is not listed" "hetero local glm_cloud prints a NOTE"
assert_contains "$OUT" '"endpoint":"glm_cloud"' "hetero local glm_cloud records the endpoint"
if ! git -C "$SBX" rev-parse --verify feat/local-glm-cloud >/dev/null 2>&1; then
  fail "hetero local glm_cloud did not dispatch"
fi

# Caller headers survive a local dispatch, and x-lane is appended after them.
# Seat-identity isolation (same unset list as dispatch-seat-header.test.sh:54, minus the
# vars this case sets itself): when a seat resolves (seat-source env, or the session
# whoami fallback behind fleet-task-header.js --seat), the product appends x-fleet-seat
# after x-lane and the three-name literal below can never match on a fleet host. Unsetting
# the sources makes --seat resolve '' (no seat line) deterministically on any host.
OUT="$(cd "$SBX" && env -u FLEET_ADDRESS -u FLEET_SEAT -u AUTOPILOT_REQUESTER_MEMBER -u CLAUDE_CODE_SESSION_ID \
  PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE=fleet-keep \
  AUTOPILOT_UPSTREAM_TASK_ID= \
  ANTHROPIC_CUSTOM_HEADERS=$'X-Caller-Keep: hidden-value\nX-Second: also-hidden' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-headers --prompt-file "$PROMPT" 2>"$TEST_TMP/local-headers.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local headers): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-headers.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero local keeps caller headers and exits 0"
HDR_SHA="$(git -C "$SBX" rev-parse feat/local-headers)"
HDR_NAMES="$(git -C "$SBX" show "${HDR_SHA}:local-header-names.txt")"
assert_eq "$(printf '%s\n' X-Caller-Keep X-Second x-lane)" "$HDR_NAMES" "hetero local header names keep the caller header and put x-lane last"
assert_not_contains "$HDR_NAMES" "hidden-value" "hetero local header-name file has no header value"
assert_not_contains "$(git -C "$SBX" show "${HDR_SHA}:local-lane.txt")" "hidden-value" "hetero local lane file has no caller header value"
# A lane value with CR or LF is refused before the child starts.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE=$'bad\nlane' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model mini \
  --branch feat/local-lane-lf --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero local AUTOPILOT_LANE with LF exits 2"
assert_contains "$OUT" "contains a newline" "hetero local LF lane error is one line naming the newline"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE=$'bad\rlane' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model mini \
  --branch feat/local-lane-cr --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero local AUTOPILOT_LANE with CR exits 2"
assert_contains "$OUT" "contains a newline" "hetero local CR lane error is one line naming the newline"
# Lane is one path segment. ../x and a/b are refused before any child, and the
# error does not repeat bytes from a file outside the token dir.
printf '%s\n' 'outside-lane-marker' > "$TEST_TMP/x"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE='../x' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-lane-dotdot --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero local AUTOPILOT_LANE=../x exits 2"
assert_contains "$OUT" "precondition_failed" "hetero local ../x lane is a precondition failure"
assert_not_contains "$OUT" "outside-lane-marker" "hetero local ../x error does not echo a file outside the token dir"
if git -C "$SBX" rev-parse --verify feat/local-lane-dotdot >/dev/null 2>&1; then
  fail "hetero local AUTOPILOT_LANE=../x spawned a worktree"
fi
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE='a/b' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-lane-slash --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero local AUTOPILOT_LANE=a/b exits 2"
assert_contains "$OUT" "precondition_failed" "hetero local a/b lane is a precondition failure"
if git -C "$SBX" rev-parse --verify feat/local-lane-slash >/dev/null 2>&1; then
  fail "hetero local AUTOPILOT_LANE=a/b spawned a worktree"
fi
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE='' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model mini \
  --branch feat/local-lane-empty --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero local empty AUTOPILOT_LANE exits 2"
if git -C "$SBX" rev-parse --verify feat/local-lane-empty >/dev/null 2>&1; then
  fail "hetero local empty AUTOPILOT_LANE spawned a worktree"
fi

# Per-lane gateway token. The sentinel lives only in the token file and the expect file.
GW_DIR="$TEST_TMP/gw-tokens"
mkdir -p "$GW_DIR"
GW_LANE="gw-lane"
GW_SENTINEL='lane-file-sentinel-7f3a'
printf '%s\n' "  ${GW_SENTINEL}  " > "$GW_DIR/$GW_LANE"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$GW_DIR" \
  FAKE_KEY_PROBE="$TEST_TMP/fake-key-gw" \
  AUTOPILOT_LANE="$GW_LANE" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-gw --branch feat/local-gw --prompt-file "$PROMPT" 2>"$TEST_TMP/local-gw.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local gateway token): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-gw.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero local lane gateway token exits 0"
GW_SHA="$(git -C "$SBX" rev-parse feat/local-gw)"
# Sealed exam arm: the child bearer is EXACTLY the key proxy's fake key — hashed
# independently from the proxy's own --fake-out artifact. Neither the lane token file
# value nor the endpoint token reaches the worker (dispatch-hetero.sh exam arm writes
# ANTHROPIC_AUTH_TOKEN="$EXAM_KEY_PROXY_FAKE_KEY" into the endpoint env file).
assert_file_exists "$TEST_TMP/fake-key-gw" "the gateway case's proxy fake key was captured at serve time"
GW_FAKE_HASH="$(printf '%s' "$(cat "$TEST_TMP/fake-key-gw")" | sha256sum | awk '{print $1}')"
assert_contains "$(git -C "$SBX" show "${GW_SHA}:local-auth.txt")" "auth:$GW_FAKE_HASH" "hetero local child bearer is exactly the proxy fake key (independent hash equality)"
assert_not_contains "$(git -C "$SBX" show "${GW_SHA}:local-auth.txt")" "auth:$EP_TOKEN_HASH" "hetero local child bearer is not the endpoint credential"
assert_not_contains "$(git -C "$SBX" show "${GW_SHA}:local-auth.txt")" "$GW_SENTINEL" "hetero local child bearer is not the lane file token"
assert_eq "base:http://127.0.0.1:41999" "$(git -C "$SBX" show "${GW_SHA}:local-base.txt")" "hetero local sealed child base URL is the proxy bridge"
assert_contains "$OUT" '"gateway_token":"lane-file"' "hetero local result records gateway_token lane-file"
GW_MF="$TEST_TMP/local-runs/local-gw.manifest.json"
assert_contains "$(cat "$GW_MF")" '"gateway_token":"lane-file"' "hetero local manifest records gateway_token lane-file"
# The sentinel must not appear in the result, the manifest, the stderr log, the agent log,
# or the files this child wrote. The sandbox tree also contains a copy of this test, which
# names the sentinel, so the search is limited to the probe files.
GW_WHERE=""
printf '%s\n' "$OUT" | grep -F -q -- "$GW_SENTINEL" && GW_WHERE="${GW_WHERE} result"
grep -F -q -- "$GW_SENTINEL" "$GW_MF" && GW_WHERE="${GW_WHERE} manifest"
grep -F -q -- "$GW_SENTINEL" "$TEST_TMP/local-gw.err" && GW_WHERE="${GW_WHERE} stderr"
GW_HIT="$(git -C "$SBX" grep -F -l -e "$GW_SENTINEL" "$GW_SHA" -- \
  local-argv.txt local-auth.txt local-header-names.txt local-lane.txt local-runner-probe.txt 2>/dev/null || true)"
[ -n "$GW_HIT" ] && GW_WHERE="${GW_WHERE} commit"
GW_LOG="$(node -e 'const fs=require("fs"); try{process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).log_path||"")}catch{}' "$GW_MF")"
if [ -n "$GW_LOG" ] && [ -f "$GW_LOG" ]; then
  grep -F -q -- "$GW_SENTINEL" "$GW_LOG" && GW_WHERE="${GW_WHERE} agent-log"
fi
assert_eq "$GW_WHERE" "" "hetero local lane token value is absent from result, manifest, stderr and the commit"
# (b) no lane file: the endpoint key remains the upstream credential at the proxy, recorded
# as endpoint. The child still sees only the proxy fake key — never the endpoint token.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE=missing-lane \
  FAKE_KEY_PROBE="$TEST_TMP/fake-key-gw-absent" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-gw-absent --branch feat/local-gw-absent --prompt-file "$PROMPT" 2>"$TEST_TMP/local-gw-absent.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local gateway absent): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-gw-absent.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero local absent lane token file exits 0"
ABSENT_SHA="$(git -C "$SBX" rev-parse feat/local-gw-absent)"
# Sealed exam arm: even with the lane file absent the child bearer is the proxy fake key;
# the endpoint token stays on the host side of the proxy (dispatch-hetero.sh exam arm).
assert_file_exists "$TEST_TMP/fake-key-gw-absent" "the absent-lane case's proxy fake key was captured at serve time"
ABSENT_FAKE_HASH="$(printf '%s' "$(cat "$TEST_TMP/fake-key-gw-absent")" | sha256sum | awk '{print $1}')"
assert_contains "$(git -C "$SBX" show "${ABSENT_SHA}:local-auth.txt")" "auth:$ABSENT_FAKE_HASH" "hetero local absent lane file still bears the proxy fake key"
assert_not_contains "$(git -C "$SBX" show "${ABSENT_SHA}:local-auth.txt")" "auth:$EP_TOKEN_HASH" "hetero local absent lane file child never sees the endpoint token"
assert_contains "$OUT" '"gateway_token":"endpoint"' "hetero local absent lane file records gateway_token endpoint"
assert_contains "$(cat "$TEST_TMP/local-runs/local-gw-absent.manifest.json")" '"gateway_token":"endpoint"' "hetero local absent manifest records gateway_token endpoint"
# Non-local cc-shim with the same endpoint ignores a present lane token file
# and does not forward an inherited ANTHROPIC_CUSTOM_HEADERS name.
NL_LANE="nl-lane"
printf '%s\n' 'lane-only-sentinel-9c2e' > "$GW_DIR/$NL_LANE"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-roster-bin:$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$GW_DIR" \
  AUTOPILOT_LANE="$NL_LANE" \
  FAKE_KEY_PROBE="$TEST_TMP/fake-key-nl" \
  ANTHROPIC_CUSTOM_HEADERS=$'X-Not-For-Child: hidden' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --pin-reason "test fixture" --sandbox bwrap --endpoint qwen_local --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-gw-nonlocal --branch feat/local-gw-nonlocal --prompt-file "$PROMPT" 2>"$TEST_TMP/local-gw-nonlocal.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (nonlocal gateway): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-gw-nonlocal.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero cc-shim ignores a lane token file and exits 0"
NL_SHA="$(git -C "$SBX" rev-parse feat/local-gw-nonlocal)"
# Sealed exam arm on the listed endpoint: the cc-shim child bearer is the proxy fake key,
# not the endpoint token (the lane token file is ignored on the non-local rail).
assert_file_exists "$TEST_TMP/fake-key-nl" "the nonlocal case's proxy fake key was captured at serve time"
NL_FAKE_HASH="$(printf '%s' "$(cat "$TEST_TMP/fake-key-nl")" | sha256sum | awk '{print $1}')"
assert_contains "$(git -C "$SBX" show "${NL_SHA}:local-auth.txt")" "auth:$NL_FAKE_HASH" "hetero cc-shim child bearer is the proxy fake key under the seal"
assert_not_contains "$(git -C "$SBX" show "${NL_SHA}:local-auth.txt")" "auth:$EP_TOKEN_HASH" "hetero cc-shim child never sees the endpoint token under the seal"
assert_not_contains "$(git -C "$SBX" show "${NL_SHA}:local-header-names.txt")" "X-Not-For-Child" "hetero cc-shim child does not receive an inherited ANTHROPIC_CUSTOM_HEADERS name"
NL_MF_GW="$(node -e '
  const fs = require("fs");
  const mf = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(Object.prototype.hasOwnProperty.call(mf, "gateway_token") ? "present" : "absent");
' "$TEST_TMP/local-runs/local-gw-nonlocal.manifest.json")"
assert_eq "absent" "$NL_MF_GW" "hetero cc-shim manifest has no gateway_token field"

# --- --pace-role: pace-aware engine selection & manifest engine_choice ---
PACE_RUNS_DIR="$TEST_TMP/pace-runs"
mkdir -p "$PACE_RUNS_DIR"
chmod 700 "$PACE_RUNS_DIR"

# (1) --pace-role without --runner selects codex from scarce-codex.json and records engine_choice in manifest.
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$PACE_RUNS_DIR" \
  AUTOPILOT_PACE_FILE="$REPO_ROOT/scripts/fixtures/pace-select/scarce-codex.json" \
  AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json" \
  DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --pace-role implementer --codex-bin "$STUB_CODEX_ARGV" \
  --run-id pace-codex-pick --branch feat/pace-codex-pick --prompt-file "$PROMPT" 2>"$TEST_TMP/pace-codex.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (--pace-role codex): out=%s err=%s\n' "$OUT" "$(cat "$TEST_TMP/pace-codex.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero --pace-role implementer selects codex and exits 0"
assert_contains "$OUT" '"runner":"codex"' "hetero --pace-role stdout reports chosen runner codex"
assert_contains "$OUT" '"model":"gpt-6.1-terra"' "hetero --pace-role stdout reports chosen model gpt-6.1-terra"
PACE_CODEX_ARGV_TXT="$(git -C "$SBX" show "feat/pace-codex-pick:$CODEX_ARGV_FILE" 2>/dev/null || true)"
assert_contains "$(printf '%s\n' "$PACE_CODEX_ARGV_TXT" | tr '\n' ' ')" "--model gpt-6.1-terra " "hetero --pace-role passes chosen model to codex"
PACE_MF_CHECK="$(node -e '
  const fs = require("fs");
  const mf = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const ec = mf.engine_choice;
  if (!ec || typeof ec !== "object") process.exit(2);
  const ok = mf.runner === "codex"
    && mf.model === "gpt-6.1-terra"
    && ec.engine === "codex"
    && ec.runner === "codex"
    && ec.model === "gpt-6.1-terra"
    && ec.pool === "codex A"
    && ec.slack_pts === -35
    && ec.over_pace === true
    && ec.role === "implementer"
    && Array.isArray(ec.candidates);
  process.stdout.write(ok ? "ok" : JSON.stringify(mf));
' "$PACE_RUNS_DIR/pace-codex-pick.manifest.json")"
assert_eq "ok" "$PACE_MF_CHECK" "manifest records full selector JSON as engine_choice when --pace-role is used"

# (2) Without --pace-role, manifest has no engine_choice field.
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$PACE_RUNS_DIR" \
  DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$STUB_GROK_ARGV" \
  --run-id pace-absent --branch feat/pace-absent --prompt-file "$PROMPT" 2>"$TEST_TMP/pace-absent.err")"; EXIT=$?
assert_eq "0" "$EXIT" "hetero without --pace-role exits 0"
PACE_ABSENT_CHECK="$(node -e '
  const fs = require("fs");
  const mf = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(Object.prototype.hasOwnProperty.call(mf, "engine_choice") ? "present" : "absent");
' "$PACE_RUNS_DIR/pace-absent.manifest.json")"
assert_eq "absent" "$PACE_ABSENT_CHECK" "manifest omits engine_choice when --pace-role is absent"

# (3) Explicit --runner wins over --pace-role (selector not invoked, manifest omits engine_choice).
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$PACE_RUNS_DIR" \
  AUTOPILOT_PACE_FILE="$REPO_ROOT/scripts/fixtures/pace-select/all-unknown.json" \
  DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --pace-role implementer --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$STUB_GROK_ARGV" \
  --run-id pace-explicit-runner --branch feat/pace-explicit-runner --prompt-file "$PROMPT" 2>"$TEST_TMP/pace-explicit.err")"; EXIT=$?
assert_eq "0" "$EXIT" "hetero explicit --runner overrides --pace-role"
PACE_EXPLICIT_CHECK="$(node -e '
  const fs = require("fs");
  const mf = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(Object.prototype.hasOwnProperty.call(mf, "engine_choice") ? "present" : "absent");
' "$PACE_RUNS_DIR/pace-explicit-runner.manifest.json")"
assert_eq "absent" "$PACE_EXPLICIT_CHECK" "manifest omits engine_choice when explicit --runner overrides --pace-role"

# (4) --pace-role fails closed (exit 2, precondition_failed) on pace_unknown (exit 3) with no silent default.
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$PACE_RUNS_DIR" \
  AUTOPILOT_PACE_FILE="$REPO_ROOT/scripts/fixtures/pace-select/all-unknown.json" \
  AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json" \
  DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --pace-role implementer --agy-bin "$TEST_TMP/nonexistent-agy-bin" --grok-bin "$TEST_TMP/nonexistent-grok-bin" \
  --run-id pace-unknown-fail --branch feat/pace-unknown-fail --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero --pace-role with pace_unknown exits 2 (no silent default)"
# die_precondition prints SPACED JSON directly (scripts/dispatch-hetero.sh:4925) — it never
# goes through emit()'s node compaction, so this needle stays in the spaced form.
assert_contains "$OUT" '"status": "precondition_failed"' "hetero --pace-role pace_unknown emits precondition_failed"
assert_contains "$OUT" "pace_unknown" "hetero --pace-role failure message names pace_unknown"

# (5) --pace-role falls back to the existing dispatch default when pace is unknown and the local-busy grok seat is usable.
rm -f "$HETERO_GROK_ARGV"
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$PACE_RUNS_DIR" \
  AUTOPILOT_PACE_FILE="$REPO_ROOT/scripts/fixtures/pace-select/all-unknown.json" \
  AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json" \
  DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --pace-role implementer --agy-bin "$TEST_TMP/nonexistent-agy-bin" --grok-bin "$STUB_GROK_ARGV" \
  --run-id pace-unknown-keeps-role --branch feat/pace-unknown-keeps-role --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero --pace-role with usable grok falls back to the default and exits 0 on pace_unknown"
assert_contains "$OUT" "pace: pace_unknown; using existing dispatch default" "hetero --pace-role stays on the pace path on pace_unknown"
assert_not_contains "$OUT" "reason no_free_slot" "hetero --pace-role does not treat pace_unknown as local-busy rerouting"

# ─── Commit 2: parent Fleet-Task inheritance + fail-soft progress updates ───
HT_TASK_ID="01M7R609WK44HJP629E6C93Q9N"
HT_FLEET_LOG="$TEST_TMP/ht-fleet-argv.log"
HT_FLEET_STUB="$TEST_TMP/ht-fleet-stub"
cat > "$HT_FLEET_STUB" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$HT_FLEET_LOG"
if [ "\${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
fi
exit 0
EOF
HT_FLEET_EXIT3="$TEST_TMP/ht-fleet-exit3"
cat > "$HT_FLEET_EXIT3" <<'EOF'
#!/usr/bin/env bash
# whoami (ctl detection) answers a build-host courier so detection succeeds;
# every other fleet call (progress writes) fails with rc 3.
if [ "${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
exit 3
EOF
chmod +x "$HT_FLEET_STUB" "$HT_FLEET_EXIT3"

HT_ENV_LOG="$TEST_TMP/ht-child-env.txt"
HT_GROK_STUB="$TEST_TMP/ht-grok-stub"
cat > "$HT_GROK_STUB" <<EOF
#!/usr/bin/env bash
case " \$* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2
  exit 1 ;;
esac
printf '%s\n' "\${AUTOPILOT_FLEET_TASK:-}" > "$HT_ENV_LOG"
printf 'ht stub\n' > ht-stub.txt
echo "stub-done"
exit 0
EOF
chmod +x "$HT_GROK_STUB"

# (a) AUTOPILOT_FLEET_TASK writes the end progress line and exports to child env; never calls task done.
# The START note was removed (Fleet-Task 01MADH1YJND6JC30JQXR4DP99G; contract pinned by
# dispatch-hetero-fleet-start-note.test.sh): a committed run writes no `task comment` at all —
# the run is located from the dispatch-usage ledger (`dispatch-usage.js list --task <id>`) instead.
# AUTOPILOT_DISPATCH_USAGE=off suppresses dispatch-usage.js's unconditional `fleet whoami` probe.
rm -f "$HT_FLEET_LOG" "$HT_ENV_LOG"
OUT="$(cd "$SBX" && env -u AUTOPILOT_UPSTREAM_TASK_ID FLEET_BIN="$HT_FLEET_STUB" AUTOPILOT_FLEET_TASK="$HT_TASK_ID" \
  AUTOPILOT_DISPATCH_ROLE="worker-lane" AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$HT_GROK_STUB" \
  --run-id ht-prog-1 --branch feat/ht-prog-1 --prompt-file "$PROMPT" 2>"$TEST_TMP/ht-prog-1.err")"; EXIT=$?
assert_eq "0" "$EXIT" "hetero progress run exits 0"
HT_ARGV="$(cat "$HT_FLEET_LOG" 2>/dev/null || true)"
assert_not_contains "$HT_ARGV" "task comment" "hetero writes no start-note task comment (removed 01MADH1YJND6JC30JQXR4DP99G; usage ledger locates the run)"
assert_contains "$HT_ARGV" "task update $HT_TASK_ID [dispatch:worker-lane] ht-prog-1 committed sha=" "hetero writes end progress line"
assert_contains "$HT_ARGV" " log=" "hetero end progress line carries sha= and log="
assert_not_contains "$HT_ARGV" " sha=- " "hetero committed end progress line records real commit sha"
assert_not_contains "$HT_ARGV" "task done" "hetero never auto-marks done"
assert_not_contains "$HT_ARGV" "task result" "hetero never calls task result"
# The worker spawn is `env -i` over the centralized allowlist (worker_env_build; the allowlists
# are scripts/dispatch-hetero.sh:17714 WORKER_ENV_ALLOWLIST_BASE and :17831
# WORKER_ENV_ALLOWLIST_GROK, applied at the `env -i "${WORKER_ENV_ARGS[@]}"` spawn :18088/:18097);
# AUTOPILOT_FLEET_TASK is on neither, so the child no longer sees the task id. The parent keeps
# it: the progress notes above and the manifest carry the inheritance.
# Positive control first: the grok stub must have run and written its env probe, so an absent
# probe file cannot pass this case by accident (the stub writes it under the grok arm, whose
# deny prefix is `--bind / /`, so TEST_TMP stays writable there).
assert_file_exists "$HT_ENV_LOG" "hetero child env probe was written (the grok stub ran)"
assert_eq "" "$(cat "$HT_ENV_LOG" 2>/dev/null)" "hetero child env does not carry AUTOPILOT_FLEET_TASK (allowlist spawn)"

# (b) No task id writes no progress line
rm -f "$HT_FLEET_LOG"
OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_DISPATCH_ROLE=probe-fixture FLEET_BIN="$HT_FLEET_STUB" \
  AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$HT_GROK_STUB" \
  --run-id ht-prog-none --branch feat/ht-prog-none --prompt-file "$PROMPT" 2>"$TEST_TMP/ht-prog-none.err")"; EXIT=$?
assert_eq "0" "$EXIT" "hetero no-task run exits 0"
assert_not_contains "$(cat "$HT_FLEET_LOG" 2>/dev/null)" "task " "hetero no-task writes no progress line"

# (c) Fail-soft: fleet exists but progress writes fail (rc 3) — stdout JSON and exit code unchanged.
# The whoami answer names a build-host courier, so ctl detection succeeds and gates stay local;
# the no-fleet case is covered by dispatch-hetero-ctl-no-local-gate, not repeated here.
OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK FLEET_BIN="$HT_FLEET_EXIT3" AUTOPILOT_UPSTREAM_TASK_ID="$HT_TASK_ID" \
  AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$HT_GROK_STUB" \
  --run-id ht-prog-failsoft --branch feat/ht-prog-failsoft --prompt-file "$PROMPT" 2>"$TEST_TMP/ht-prog-fs.err")"; EXIT=$?
assert_eq "0" "$EXIT" "hetero fail-soft preserves exit 0 when fleet progress writes fail"
assert_contains "$OUT" '"run_id":"ht-prog-failsoft"' "hetero fail-soft preserves stdout JSON when fleet progress writes fail"
assert_real_strike_store_untouched
finalize_test
