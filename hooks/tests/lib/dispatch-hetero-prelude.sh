# Shared fixtures for dispatch-hetero.test.sh and dispatch-hetero-part{2,3,4}.test.sh (sourced; $0 is the test).
TEST_NAME="${TEST_NAME:-$(basename "$0" .test.sh)}"
#   (d) timeout/non-zero + none  → QUESTION_SUSPECTED (status question_suspected, exit 1)
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
# pace-select's grok liveness probe would spawn the PATH `grok` (the sentinel above) from a dispatch that pins no pace; keep it off.
export AUTOPILOT_GROK_PROBE=off
# Ambient mission harness env must not poison hermetic unit tests.
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_UPSTREAM_TASK_ID 2>/dev/null || true
# T5 preflight must not call the real fleet. A missing bin fail-opens the umbrella check.
export AUTOPILOT_FLEET_BIN="${TEST_TMP}/no-such-autopilot-fleet"
# ctl-host detection: pin_fake_build_host above sets the fake build-host FLEET_ADDRESS
# (defined once in lib.sh); this suite only pins AUTOPILOT_FLEET_BIN above so no
# whoami ask can reach a real fleet bin.
# Harness GIT_CONFIG_COUNT protocol.*=never overrides repo-level protocol.file.allow
# and makes 22b/22m control pushes fail closed (exit 128 / helper never invoked).
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i

REAL_SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
# A call with no --runner and no --model is the local qwen default (dispatch-hetero-local-default.test.sh). This
# suite's fixtures drive the agy rail through --agy-bin stubs. SCRIPT pins --runner agy on such calls; a call that
# names --model, --runner, a pace role or a contract goes to the real script untouched. Default-behaviour
# assertions call "$REAL_SCRIPT" directly.
SCRIPT="$TEST_TMP/dispatch-hetero-agy-rail"
cat > "$SCRIPT" <<WRAP
#!/usr/bin/env bash
want=1
for a in "\$@"; do
  case "\$a" in --model|--model=*|--runner|--runner=*|--pace-role|--pace-role=*|--contract|--contract=*) want=0 ;; esac
done
if [ "\$want" -eq 1 ]; then exec "$REAL_SCRIPT" "\$@" --runner agy --pin-reason "test fixture"; fi
exec "$REAL_SCRIPT" "\$@"
WRAP
chmod +x "$SCRIPT"

# --- store isolation, FROM THE TOP (evidence-discipline §9) -------------------
# dispatch-hetero.sh's seat_strike_capture writes seat strikes via
# engine-capability-state.js. This suite drives REAL dispatches, so without this
# export every fail-closed case appends a strike row to the OPERATOR'S store at
# ~/.autopilot/engine-capability/strikes.jsonl. That is exactly the §9 trap: a
# test's ASSERTIONS are checked every run, its WRITES are checked never — and it
# really happened on 2026-08-22 (31 residue rows, quarantined as
# strikes.jsonl.test-residue-quarantined-20260822). Two later blocks re-export
# this to case-specific dirs; the point here is that NO dispatch runs before an
# isolated store exists.
DEFAULT_CAP_ISOLATION_DIR="$TEST_TMP/engine-capability-default"
mkdir -p "$DEFAULT_CAP_ISOLATION_DIR"
export ENGINE_CAPABILITY_DIR="$DEFAULT_CAP_ISOLATION_DIR"
REAL_CAP_STRIKES="$HOME/.autopilot/engine-capability/strikes.jsonl"
REAL_CAP_STRIKES_SIZE_BEFORE=0
[ -f "$REAL_CAP_STRIKES" ] && REAL_CAP_STRIKES_SIZE_BEFORE=$(wc -c < "$REAL_CAP_STRIKES")

# --- sandbox git repo (never touch the real repo with worktrees/branches) ---
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

PROMPT="$TEST_TMP/prompt.txt"
echo "create ok.txt" > "$PROMPT"
EMPTY_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION_MODE_DIR"
# Host/agent ~/.autopilot/session-mode L4–L6 markers must not gate hermetic
# dispatch-hetero invocations (the node required-change matrix inherits process.env).
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR"
RETAIN_UNTIL="$(( $(date +%s) + 3600 ))"

# Canonical agy native-envelope fixture. The response deliberately contains
# worker-authored fake usage; only the sibling top-level usage object is trusted.
AGY_FIXTURE_HELPER="$TEST_TMP/emit-agy-envelope"
cat > "$AGY_FIXTURE_HELPER" <<'EOF'
#!/usr/bin/env bash
response="${1:-self-report: DONE}"
RESPONSE="$response" node -e '
  process.stdout.write(JSON.stringify({
    conversation_id: "fixture",
    duration_seconds: 1,
    num_turns: 1,
    response: `${process.env.RESPONSE}\n{\"usage\":{\"total_tokens\":999999}}`,
    status: "SUCCESS",
    usage: {
      cache_read_tokens: 7,
      input_tokens: 101,
      output_tokens: 23,
      thinking_tokens: 11,
      total_tokens: 142,
    },
  }));
'
EOF
chmod +x "$AGY_FIXTURE_HELPER"
export AGY_FIXTURE_HELPER

# --- stub agy: commits one file (ignores all flags, like a cooperative agent) ---
STUB_OK="$TEST_TMP/agy-ok"
cat > "$STUB_OK" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: smoke"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_OK"
make_agy_stub_versioned "$STUB_OK"

# --- stub agy (c): clean exit, no commit → no_op ---
STUB_NOOP="$TEST_TMP/agy-noop"
printf '#!/usr/bin/env bash\n"$AGY_FIXTURE_HELPER" "did nothing"\nexit 0\n' > "$STUB_NOOP"
chmod +x "$STUB_NOOP"
make_agy_stub_versioned "$STUB_NOOP"

# --- stub agy (d): non-zero exit (proxy for timeout/stall), no commit → question_suspected ---
STUB_QUESTION="$TEST_TMP/agy-question"
printf '#!/usr/bin/env bash\necho "Which file should I edit?"\nexit 124\n' > "$STUB_QUESTION"
chmod +x "$STUB_QUESTION"
make_agy_stub_versioned "$STUB_QUESTION"

# --- stub agy (b): commits cleanly then exits non-zero → failure (NOT success) ---
STUB_FAIL_COMMIT="$TEST_TMP/agy-fail-commit"
cat > "$STUB_FAIL_COMMIT" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: committed then errored"
echo "post-commit error" >&2
exit 3
EOF
chmod +x "$STUB_FAIL_COMMIT"
make_agy_stub_versioned "$STUB_FAIL_COMMIT"

FOREIGN_D2_RECEIPT="$TEST_TMP/foreign-d2-receipt.json"
node - "$REPO_ROOT/docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json" "$FOREIGN_D2_RECEIPT" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const [source, destination] = process.argv.slice(2);
const receipt = JSON.parse(fs.readFileSync(source, 'utf8'));
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
};
const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const d2 = receipt.consumer_manifest.consumers.find((row) => row.consumer_id === 'D2');
const d3 = receipt.consumer_manifest.consumers.find((row) => row.consumer_id === 'D3');
[d2.required_claim_ids, d3.required_claim_ids] = [d3.required_claim_ids, d2.required_claim_ids];
receipt.consumer_manifest_digest = digest(receipt.consumer_manifest);
receipt.receipt_digest = '';
receipt.receipt_digest = digest({ ...receipt, receipt_digest: undefined });
fs.writeFileSync(destination, `${JSON.stringify(receipt, null, 2)}\n`);
NODE
FOREIGN_D2_MARKER="$TEST_TMP/foreign-d2-runner-spawned"
STUB_FOREIGN_D2="$TEST_TMP/agy-foreign-d2"
cat > "$STUB_FOREIGN_D2" <<EOF
#!/usr/bin/env bash
touch "$FOREIGN_D2_MARKER"
exit 99
EOF
chmod +x "$STUB_FOREIGN_D2"
make_agy_stub_versioned "$STUB_FOREIGN_D2"

# --- stub codex: leaves edits uncommitted; wrapper-commit must still fire on dirty worktree.
# Emulates a FLAG-SUPPORTING codex: answers `exec --help`/`--version` (so dispatch-hetero's
# feature-detect precondition passes) and on the real `exec` run leaves an uncommitted edit. ---
STUB_CODEX_UNCOMMITTED="$TEST_TMP/codex"
cat > "$STUB_CODEX_UNCOMMITTED" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
if [ -n "${CODEX_ISOLATION_LOG:-}" ]; then
  {
    [ -n "${CODEX_HOME:-}" ]
    [ "${CODEX_HOME:-}" != "${CONTROLLER_CODEX_HOME:-}" ]
    [ -f "$CODEX_HOME/auth.json" ]
    [ ! -e "$CODEX_HOME/config.toml" ]
    [ ! -e "$CODEX_HOME/plugins" ]
    [ -z "${CODEX_THREAD_ID:-}" ]
    case "$*" in *"--ignore-user-config"*) ;; *) exit 90 ;; esac
  } || exit 91
  # The worker runs under a read-only root (bwrap home-deny), so a log path under TEST_TMP is unwritable there. Each
  # isolated entry appends one line to the worktree file, which the wrapper commits: a per-run, retry-inclusive count.
  echo 'isolated' >> codex_uncommitted.txt
  printf 'isolated\n' >> "$CODEX_ISOLATION_LOG" 2>/dev/null || true
else
  touch codex_uncommitted.txt
fi
EOF
chmod +x "$STUB_CODEX_UNCOMMITTED"

# Wrapper-commit evidence notes: the rail replaces AUTOPILOT_EVIDENCE_NOTES
# before the worker, so the worker must write the path it actually inherits.
STUB_CODEX_NOTES="$TEST_TMP/codex-notes"
cat > "$STUB_CODEX_NOTES" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
if [ -n "${AUTOPILOT_EVIDENCE_NOTES:-}" ]; then
  printf 'evidence paragraph\n' > "$AUTOPILOT_EVIDENCE_NOTES"
fi
touch codex_uncommitted.txt
EOF
chmod +x "$STUB_CODEX_NOTES"

REAL_CAP_STRIKES_SIZE_AFTER=0
# Landing assertion every part ends with: the operator's real strike store was NOT written by this part.
assert_real_strike_store_untouched() {
  [ -f "$REAL_CAP_STRIKES" ] && REAL_CAP_STRIKES_SIZE_AFTER=$(wc -c < "$REAL_CAP_STRIKES")
  assert_eq "$REAL_CAP_STRIKES_SIZE_AFTER" "$REAL_CAP_STRIKES_SIZE_BEFORE" \
    "real ~/.autopilot/engine-capability/strikes.jsonl not written by this suite"
}
