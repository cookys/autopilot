#!/usr/bin/env bash
# suite-timeout-secs: 1500
# (601 s measured alone at load ~48, ~560 s on a quieter host: at the 600 s global ceiling, so it timed out in full runs)
# dispatch-hetero.sh integration test — exercises the full worktree flow with a
# PATH-stubbed fake `agy` (no network, no real Antigravity, NO live LLM). Covers:
# preconditions (exit 2), committed path (exit 0, worktree auto-removed,
# branch survives), and the four no-/abnormal-commit outcomes split by exit code:
#   (a) exit 0 + commit          → success     (status committed, exit 0)
#   (b) non-zero exit + commit   → failure     (status failure,   exit 1)
#   (c) exit 0 + no commit       → no_op        (status no_op,      exit 1)
#   (d) timeout/non-zero + none  → QUESTION_SUSPECTED (status question_suspected, exit 1)
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
# pace-select's grok liveness probe would spawn the PATH `grok` (the sentinel above) from a dispatch that pins no pace; keep it off.
export AUTOPILOT_GROK_PROBE=off
# Ambient mission harness env must not poison hermetic unit tests.
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_UPSTREAM_TASK_ID 2>/dev/null || true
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
  printf 'isolated\n' >> "$CODEX_ISOLATION_LOG"
fi
touch codex_uncommitted.txt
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

# 1. --help exits 0 and mentions the worktree rail
HELP_OUT="$("$SCRIPT" --no-verify-tip --help 2>&1)"; HELP_EXIT=$?
assert_eq "0" "$HELP_EXIT" "--help exit code"
assert_contains "$HELP_OUT" "worktree" "--help mentions worktree"
assert_contains "$HELP_OUT" "--fleet-task" "--help documents --fleet-task"

# 1b. --fleet-task is a real flag (26-char ULID). A bad value fails in the parser.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --fleet-task NOT-A-ULID --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "bad --fleet-task exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "bad --fleet-task status"
assert_contains "$OUT" "--fleet-task requires a 26-character ULID" "bad --fleet-task names the ULID rule"
assert_not_contains "$OUT" "unknown argument: --fleet-task" "bad --fleet-task is not an unknown argument"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --fleet-task 01M8W5372WK7A5Y2MA2RV5CVKW 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "accepted --fleet-task still requires --branch and --prompt-file"
assert_contains "$OUT" "--branch is required" "accepted --fleet-task reaches the branch precondition"
assert_not_contains "$OUT" "unknown argument" "accepted --fleet-task is not an unknown argument"

# 2. missing --branch → precondition_failed, exit 2
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing --branch exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "missing --branch status"

# 3. missing agy binary → precondition_failed, exit 2
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" --agy-bin /nonexistent-agy 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing binary exit code"
assert_contains "$OUT" "not found" "missing binary error text"

# A valid receipt with a foreign D2 partition must reject before branch,
# worktree, manifest, or runner effects.
rm -f "$FOREIGN_D2_MARKER"
OUT="$(cd "$SBX" && AUTOPILOT_PLATFORM_CAPABILITY_RECEIPT="$FOREIGN_D2_RECEIPT" \
  "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --model "Gemini 3.5 Flash (High)" \
  --branch feat/foreign-d2 --prompt-file "$PROMPT" --agy-bin "$STUB_FOREIGN_D2" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "foreign D2 implementer receipt exits as precondition failure"
assert_contains "$OUT" '"status": "precondition_failed"' "foreign D2 implementer receipt fails closed"
assert_contains "$OUT" 'D2 capability claim validation failed' "foreign D2 implementer receipt names claim authority"
assert_contains "$OUT" '"usage": null' "foreign D2 implementer receipt has no usage"
assert_file_absent "$FOREIGN_D2_MARKER" "foreign D2 implementer receipt spawns no runner"
assert_eq "0" "$(git -C "$SBX" branch --list feat/foreign-d2 | wc -l | tr -d ' ')" \
  "foreign D2 implementer receipt creates no branch"
FOREIGN_D2_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
[ -z "$FOREIGN_D2_WT" ] || git -C "$SBX" worktree remove --force "$FOREIGN_D2_WT" >/dev/null 2>&1 || true
git -C "$SBX" branch -D feat/foreign-d2 >/dev/null 2>&1 || true

# 3a. bad --runner / --effort → precondition_failed, exit 2 (arg validation, no LLM)
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" --runner bogus --pin-reason "test fixture" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "bad --runner exit code"
assert_contains "$OUT" "runner must be one of" "bad --runner error text"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" --effort turbo --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "bad --effort exit code"
assert_contains "$OUT" "effort must be one of" "bad --effort error text"

# 3a-lineage. Pins the LINEAGE ENV CONTRACT, which is easy to get backwards:
#
#   AUTOPILOT_ROOT_RUN_ID alone   → does NOT set the lineage root (no parent means
#                                   no lineage to join, so this dispatch becomes its
#                                   own root) — but it IS a SUPPORTED call: the
#                                   continuation/rehydration resolver still reads it
#                                   (`_cont_root`), which is how a run re-attaches to
#                                   an existing root after compaction.
#   PARENT + ROOT together        → sets the lineage root to that id.
#
# ⛔ Do NOT "fail closed" on root-without-parent. That reflex was tried on
# 2026-07-31 (it looked like a silently-ignored misconfiguration) and broke 8
# assertions in codex-compaction-rehydration.test.sh, which dispatches with ROOT
# and no PARENT in three separate places. The confusing symptom that motivated the
# guard — `caller root_run_id disagrees with campaign mission_runtime` on the
# sealed-campaign rail — is a DOC problem, not a missing guard: only that rail
# needs both ids. See references/hetero-dispatch.md § Trace lineage contract.
lineage_root_of() { # <dispatch stdout> → manifest root_run_id (or a marker string)
  local mf
  mf="$(printf '%s\n' "$1" | sed -n 's/.*manifest=\([^ ]*\).*/\1/p' | head -1)"
  if [ -z "$mf" ] || [ ! -f "$mf" ]; then printf 'NO_MANIFEST'; return; fi
  node -e '
    const fs = require("fs");
    process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).root_run_id));
  ' "$mf"
}

OUT_ROOT_ONLY="$(cd "$SBX" && AUTOPILOT_ROOT_RUN_ID=lineage-probe-root \
  "$SCRIPT" --no-verify-tip --branch t-lineage-root-only --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"
assert_contains "$OUT_ROOT_ONLY" '"status": "committed"' \
  "root-without-parent is supported and must not fail closed"
assert_neq "$(lineage_root_of "$OUT_ROOT_ONLY")" "lineage-probe-root" \
  "ROOT alone does not set the lineage root"

OUT_BOTH="$(cd "$SBX" && AUTOPILOT_PARENT_RUN_ID=lineage-probe-root \
  AUTOPILOT_ROOT_RUN_ID=lineage-probe-root \
  "$SCRIPT" --no-verify-tip --branch t-lineage-both --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"
assert_contains "$OUT_BOTH" '"status": "committed"' "parent+root dispatches"
assert_eq "$(lineage_root_of "$OUT_BOTH")" "lineage-probe-root" \
  "PARENT+ROOT sets the lineage root"

# 3b. codex routing: a non-gpt-5.5 codex model still routes to codex (the old bug routed
# only *gpt-5.5* to codex, so gpt-5.3-codex-spark silently fell through to the agy branch).
# Route to codex and make codex absent (PATH without ~/.local/bin, keeping system tools);
# the codex precondition must fire — proving routing did NOT fall through to agy.
OUT="$(cd "$SBX" && PATH=/usr/bin:/bin \
  AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" \
  --runner auto --pin-reason "test fixture" --model gpt-5.3-codex-spark 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "auto-detect routes gpt-5.3-codex-spark to codex (not agy)"
assert_contains "$OUT" "codex binary not found" "codex routing does not fall through to agy"

# 3c. auto Qwen routing: --runner auto with a Qwen model is refused
# (names --runner cc-shim --endpoint <name>). auto never selects qoderclicn.
# The Chinese-model gate would refuse these Qwen dispatches first (no Size/Role/Scope), so the seam is set: the runner messages are what is under test.
OUT="$(cd "$SBX" && PATH=/usr/bin:/bin AUTOPILOT_TEST_CN_GATE_OFF=1 \
  AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" \
  --runner auto --pin-reason "test fixture" --model Qwen3.8-Max-Preview 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "auto-detect refuses Qwen3.8-Max-Preview (auto never selects qoderclicn)"
assert_contains "$OUT" "--runner cc-shim --endpoint" "auto-detect Qwen refusal names cc-shim --endpoint"

# 3d. negative: explicit --runner qoderclicn is known; a missing binary is precondition_failed.
OUT="$(cd "$SBX" && AUTOPILOT_TEST_CN_GATE_OFF=1 "$SCRIPT" --no-verify-tip --branch feat/qoder-missing --prompt-file "$PROMPT" --runner qoderclicn --pin-reason "test fixture" --qoder-bin "$TEST_TMP/no-such-qoderclicn" --model Qwen3.8-Max-Preview 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing qoderclicn binary exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "missing qoderclicn binary -> precondition_failed"
assert_contains "$OUT" "qoder binary not found" "missing qoderclicn binary names the precondition"
assert_not_contains "$OUT" "must be one of" "known qoderclicn runner is not rejected as unknown"

# 4. committed path: stub commits → exit 0, JSON committed, branch survives, worktree removed
# First run that places a worktree, in a fresh sandbox (earlier cases already placed some in $SBX):
# the run creates .claude/worktrees itself, which must not read as a main-checkout mutation.
FIRST_SBX="$TEST_TMP/repo-first"
mkdir -p "$FIRST_SBX"
git -C "$FIRST_SBX" init -q -b develop
git -C "$FIRST_SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
[ -e "$FIRST_SBX/.claude" ] && fail "4: precondition — fresh sandbox starts without .claude/" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
OUT="$(cd "$FIRST_SBX" && "$SCRIPT" --no-verify-tip --branch feat/first --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "4: first placement in a sandbox without .claude/ exits 0"
assert_contains "$OUT" '"status": "committed"' "4: first placement is committed, not main_checkout_mutated"
assert_eq "" "$(git -C "$FIRST_SBX" status --porcelain)" "4: first placement leaves the sandbox porcelain clean"
DIRECT_AUTHORITY_BEFORE="$(
  git -C "$SBX" for-each-ref --format='%(refname)' refs/autopilot/lifecycle-roots/ \
    | wc -l
)"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/smoke --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "committed path exit code"
assert_contains "$OUT" '"status": "committed"' "committed status"
assert_contains "$OUT" '"files_changed": 1' "committed diff stat"
assert_contains "$OUT" '"worktree": null' "worktree auto-removed on success"
assert_contains "$OUT" '"containment":' "output carries containment provenance"
assert_contains "$OUT" '"contained": true' "worker container reaped + verified empty"
assert_contains "$OUT" '"usage": {"total_tokens":142,"input_tokens":101,"output_tokens":23,"cache_read_tokens":7,"source":"agy-json"}' \
  "committed agy result exposes only normalized native-envelope usage"
assert_not_contains "$OUT" '999999' "worker-authored fake usage is not promoted to result telemetry"
BRANCH_EXISTS="$(git -C "$SBX" rev-parse --verify --quiet refs/heads/feat/smoke >/dev/null && echo yes || echo no)"
assert_eq "yes" "$BRANCH_EXISTS" "branch survives for review/merge"
SMOKE_CONTENT="$(git -C "$SBX" show feat/smoke:ok.txt)"
assert_eq "ok" "$SMOKE_CONTENT" "artifact verifiable from branch"
# branch->session ledger: the rail appended exactly one row for the branch it created (close-session ownership)
LEDGER_ROWS="$(grep -F '"branch":"feat/smoke"' "$(git -C "$SBX" rev-parse --path-format=absolute --git-common-dir)/autopilot/dispatch-branches.jsonl" 2>/dev/null)"
assert_eq "1" "$(printf '%s\n' "$LEDGER_ROWS" | grep -c .)" "ledger: one row appended for the created branch"
assert_eq "autopilot.dispatch-branch/1:ok" \
  "$(printf '%s' "$LEDGER_ROWS" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const ok=/^[0-9a-f]{40,64}$/.test(j.base_sha)&&/^[0-9]+$/.test(String(j.created_at))&&j.run_id&&j.root_run_id&&(j.session_id===null||typeof j.session_id==="string")&&j.session_id===(process.env.CLAUDE_CODE_SESSION_ID||null);process.stdout.write(j.schema+":"+(ok?"ok":"BAD "+s));})')" \
  "ledger: row carries schema, run ids, base sha and the session id (null when unset)"
assert_eq "$(
  git -C "$SBX" for-each-ref --format='%(refname)' refs/autopilot/lifecycle-roots/ \
    | wc -l
)" "$DIRECT_AUTHORITY_BEFORE" \
  "direct one-shot cleanup does not create managed lifecycle authority"

# 4b. managed committed path journals exact custom branch before auto-removal
MANAGED_ROOT="campaign-v1-$(printf 'a%.0s' {1..64})"
MANAGED_RETAINED="$TEST_TMP/managed-retained"
MANAGED_BASE="$(git -C "$SBX" rev-parse develop)"
git -C "$SBX" worktree add -q -b hetero/managed-retained \
  "$MANAGED_RETAINED" "$MANAGED_BASE"
{
  printf 'created_at=1\n'
  printf 'branch=hetero/managed-retained\n'
  printf 'base_sha=%s\n' "$MANAGED_BASE"
  printf 'run_id=managed-retained\n'
  printf 'root_run_id=%s\n' "$MANAGED_ROOT"
  printf 'loop_id=managed-retained-loop\n'
  printf 'retention=inspect\n'
  printf 'schema=2\n'
} > "$MANAGED_RETAINED/.autopilot-worktree"
: > "$MANAGED_RETAINED/.autopilot-worktree.lock"
OUT="$(cd "$SBX" && env AUTOPILOT_PARENT_RUN_ID=foreman-managed \
  AUTOPILOT_ROOT_RUN_ID=foreman-managed \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID="$MANAGED_ROOT" AUTOPILOT_DISPATCH_DEPTH=1 \
  "$SCRIPT" --no-verify-tip --branch hetero/managed-smoke --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "managed committed path exit code"
assert_contains "$OUT" '"worktree": null' \
  "managed committed worktree is controller-reaped"
assert_file_exists "$MANAGED_RETAINED/.git" \
  "managed success cleanup preserves another retained leaf for inspection"
MANAGED_SCAN="$(
  "$REPO_ROOT/scripts/reap-dispatch-worktrees.sh" scan \
    --repo "$SBX" --root-run-id "$MANAGED_ROOT"
)"
assert_contains "$MANAGED_SCAN" '"branch":"hetero/managed-smoke"' \
  "managed auto-removal leaves exact custom branch inventory"
assert_eq "yes" "$(
  git -C "$SBX" rev-parse --verify --quiet refs/heads/hetero/managed-smoke \
    >/dev/null && echo yes || echo no
)" "managed custom branch survives for exact disposition"
git -C "$SBX" worktree remove --force "$MANAGED_RETAINED"
git -C "$SBX" branch -D hetero/managed-retained >/dev/null

# A managed campaign owns a controller Work Order under the same root that the
# child runner uses for its lifecycle.  That controller record is not an
# implementer continuation and must not force a reconcile receipt before the
# first runner effect (regression for the campaign root admission bug).
CONTROLLER_FILTER_ROOT="controller-filter-root"
node - "$SBX" "$CONTROLLER_FILTER_ROOT" "$REPO_ROOT" <<'NODE'
const path = require('path');
const [repo, root, source] = process.argv.slice(2);
const workOrder = require(path.join(source, 'src/engine/work-order'));
const commonDir = workOrder.resolveGitCommonDir(repo);
const owner = workOrder.captureProcessIdentity(process.pid);
const record = workOrder.buildWorkOrder({
  root_run_id: root,
  graph_node: 'controller',
  attempt: 1,
  role: 'controller',
  owner,
  next_action: 'dispatch',
});
workOrder.writeAtomicJson(
  workOrder.workOrderPath(commonDir, root, 'controller', 1),
  record,
);
NODE
OUT="$(cd "$SBX" && DISPATCH_DETACH=0 \
  AUTOPILOT_PARENT_RUN_ID=controller-parent \
  AUTOPILOT_ROOT_RUN_ID="$CONTROLLER_FILTER_ROOT" \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID="$CONTROLLER_FILTER_ROOT" \
  "$SCRIPT" --no-verify-tip --branch hetero/controller-filter --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "controller Work Order does not block child runner admission"
assert_contains "$OUT" '"status": "committed"' \
  "controller Work Order is excluded from implementer continuation scan"

# A malformed native envelope is TELEMETRY LOSS, not a verdict (v2.35.13): usage stays
# null, the status comes from git artifacts like every other rail, and the raw envelope
# body is kept in the log so the defect can be reproduced. A nonzero exit still discards
# valid-looking usage (next case).
STUB_BAD_ENVELOPE="$TEST_TMP/agy-bad-envelope"
cat > "$STUB_BAD_ENVELOPE" <<'EOF'
#!/usr/bin/env bash
echo bad > bad-envelope.txt
git add bad-envelope.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: bad envelope"
printf '%s' '{"response":"partial-envelope-marker-7f3a"'
EOF
chmod +x "$STUB_BAD_ENVELOPE"
make_agy_stub_versioned "$STUB_BAD_ENVELOPE"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --model "Gemini 3.5 Flash (High)" \
  --branch feat/bad-envelope --prompt-file "$PROMPT" --agy-bin "$STUB_BAD_ENVELOPE" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "malformed agy envelope with a clean commit exits 0 (status from artifacts)"
assert_contains "$OUT" '"status": "committed"' "malformed agy envelope no longer converts a landed commit into failure"
assert_contains "$OUT" '"usage": null' "malformed agy envelope still cannot expose usage"
assert_contains "$OUT" 'agy native JSON envelope invalid' "malformed envelope is announced on stderr"
BAD_ENVELOPE_LOG="$(printf '%s' "$OUT" | grep -o '"agent_log": "[^"]*"' | cut -d'"' -f4)"
assert_contains "$(cat "$BAD_ENVELOPE_LOG")" 'partial-envelope-marker-7f3a' "raw envelope body is retained in the log for reproduction"
assert_contains "$(cat "$BAD_ENVELOPE_LOG")" 'status decided from git artifacts' "log names the telemetry-loss posture"
# ...and with NO edits the same malformed envelope is an ordinary no_op, not a failure
STUB_BAD_ENVELOPE_NOEDIT="$TEST_TMP/agy-bad-envelope-noedit"
printf '#!/usr/bin/env bash\nprintf %%s "{\"response\":"\n' > "$STUB_BAD_ENVELOPE_NOEDIT"
chmod +x "$STUB_BAD_ENVELOPE_NOEDIT"
make_agy_stub_versioned "$STUB_BAD_ENVELOPE_NOEDIT"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --model "Gemini 3.5 Flash (High)" \
  --branch feat/bad-envelope-noedit --prompt-file "$PROMPT" --agy-bin "$STUB_BAD_ENVELOPE_NOEDIT" 2>&1)"
assert_contains "$OUT" '"status": "no_op"' "malformed envelope + no edits → no_op (artifact truth), not failure"

STUB_NONZERO_ENVELOPE="$TEST_TMP/agy-nonzero-envelope"
cat > "$STUB_NONZERO_ENVELOPE" <<'EOF'
#!/usr/bin/env bash
echo nonzero > nonzero-envelope.txt
git add nonzero-envelope.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: nonzero envelope"
"$AGY_FIXTURE_HELPER" "valid-looking response"
exit 77
EOF
chmod +x "$STUB_NONZERO_ENVELOPE"
make_agy_stub_versioned "$STUB_NONZERO_ENVELOPE"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --model "Gemini 3.5 Flash (High)" \
  --branch feat/nonzero-envelope --prompt-file "$PROMPT" --agy-bin "$STUB_NONZERO_ENVELOPE" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "nonzero agy exit after valid-looking envelope fails closed"
assert_contains "$OUT" '"status": "failure"' "nonzero agy exit is never committed success"
assert_contains "$OUT" '"usage": null' "nonzero agy exit discards valid-looking usage"
NONZERO_ENVELOPE_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
git -C "$SBX" worktree remove --force "$NONZERO_ENVELOPE_WT" >/dev/null 2>&1 || true

# 4c. Explicit managed identity is exact input, never lossy-sanitized.
OUT="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID='bad/root' \
  "$SCRIPT" --no-verify-tip --branch hetero/invalid-managed-root --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "invalid explicit managed root fails before dispatch"
assert_contains "$OUT" "AUTOPILOT_WORKTREE_ROOT_RUN_ID must match" \
  "invalid managed root failure names the exact contract"
assert_eq "no" "$(
  git -C "$SBX" rev-parse --verify --quiet \
    refs/heads/hetero/invalid-managed-root >/dev/null && echo yes || echo no
)" "invalid managed root cannot create a branch"

# 5. duplicate branch is a read-only precondition: it must fail before the
# durable tuple claim or any runner/manifest/worktree effect.
DUP_LEDGER="$TEST_TMP/duplicate-branch-ledger.jsonl"
DUP_RUNS="$TEST_TMP/duplicate-branch-runs"
DUP_RUNNER_MARK="$TEST_TMP/duplicate-branch-runner-invoked"
DUP_STUB="$TEST_TMP/agy-duplicate-branch"
cat > "$DUP_STUB" <<EOF
#!/usr/bin/env bash
touch "$DUP_RUNNER_MARK"
exit 99
EOF
chmod +x "$DUP_STUB"
make_agy_stub_versioned "$DUP_STUB"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$DUP_LEDGER" >/dev/null
DUP_LEDGER_LINES_BEFORE="$(wc -l < "$DUP_LEDGER" | tr -d ' ')"
DUP_WORKTREES_BEFORE="$(
  git -C "$SBX" worktree list --porcelain \
    | awk '/^worktree / { count += 1 } END { print count + 0 }'
)"
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$DUP_RUNS" \
  "$SCRIPT" --no-verify-tip --branch feat/smoke --prompt-file "$PROMPT" --agy-bin "$DUP_STUB" \
  --ledger "$DUP_LEDGER" --run-id duplicate-branch --stage implementation \
  2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "duplicate branch exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "duplicate branch status"
assert_contains "$OUT" "branch already exists" "duplicate branch error"
assert_eq "$DUP_LEDGER_LINES_BEFORE" \
  "$(wc -l < "$DUP_LEDGER" | tr -d ' ')" \
  "duplicate branch creates zero durable lease rows"
assert_file_absent "$DUP_RUNNER_MARK" "duplicate branch invokes zero runners"
assert_eq "0" "$(
  if [ -d "$DUP_RUNS" ]; then
    find "$DUP_RUNS" -maxdepth 1 -type f -name '*.manifest.json' | wc -l | tr -d ' '
  else
    printf '0'
  fi
)" "duplicate branch creates zero manifests"
assert_eq "$DUP_WORKTREES_BEFORE" "$(
  git -C "$SBX" worktree list --porcelain \
    | awk '/^worktree / { count += 1 } END { print count + 0 }'
)" "duplicate branch creates zero worktrees"

# 5b. dirty path: stub commits then leaves an unstaged file → exit 1, status dirty, worktree kept
STUB_DIRTY="$TEST_TMP/agy-dirty"
cat > "$STUB_DIRTY" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: partial"
echo leftover > unstaged.txt
"$AGY_FIXTURE_HELPER" "dirty fixture"
EOF
chmod +x "$STUB_DIRTY"
make_agy_stub_versioned "$STUB_DIRTY"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/dirty --prompt-file "$PROMPT" --agy-bin "$STUB_DIRTY" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "dirty path exit code"
assert_contains "$OUT" '"status": "dirty"' "dirty status"
DIRTY_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_file_exists "$DIRTY_WT/unstaged.txt" "dirty worktree kept with unstaged file"
case "$DIRTY_WT" in "$(realpath "$SBX")/.claude/worktrees/hetero-feat-dirty-"??????) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;; *) fail "dirty worktree sits under the sandbox's .claude/worktrees/ (got $DIRTY_WT)" ;; esac
assert_eq "" "$(git -C "$SBX" status --porcelain)" "sandbox porcelain stays clean with a worktree inside it (.claude/worktrees/ excluded)"
git -C "$SBX" worktree remove --force "$DIRTY_WT" >/dev/null 2>&1 || true

# 5c. --keep-worktree is a bounded lease, never an ownerless boolean.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/bare-keep --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --keep-worktree 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "bare keep-worktree rejects before runner spend"
assert_contains "$OUT" '"status": "precondition_failed"' \
  "bare keep-worktree is a precondition failure"
assert_contains "$OUT" 'requires --retain-owner' \
  "bare keep-worktree names missing lease owner"
assert_contains "$OUT" 'requires --retain-reason' \
  "bare keep-worktree names missing lease reason in the same error"
assert_contains "$OUT" 'requires --retain-until' \
  "bare keep-worktree names missing lease until in the same error"
BARE_KEEP_ERR="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1 | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{process.stdout.write(JSON.parse(s).error||"")})')"
assert_eq "$(printf '%s' "$BARE_KEEP_ERR" | awk -F'; ' '{print NF-1}')" "2" \
  "bare keep-worktree joins every missing lease field with '; '"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/keep-past --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --keep-worktree --retain-until 1 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "past retain-until with missing owner and reason rejects"
PAST_KEEP_ERR="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1 | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{process.stdout.write(JSON.parse(s).error||"")})')"
assert_contains "$PAST_KEEP_ERR" 'requires --retain-owner' "past retain-until still names missing owner"
assert_contains "$PAST_KEEP_ERR" 'requires --retain-reason' "past retain-until still names missing reason"
assert_contains "$PAST_KEEP_ERR" '--retain-until must be in the future' "past retain-until names the future rule"
assert_eq "2" "$(printf '%s' "$PAST_KEEP_ERR" | awk -F'; ' '{print NF-1}')" \
  "past retain-until reports owner, reason, and future in one message"
assert_eq "0" "$(git -C "$SBX" branch --list feat/bare-keep | wc -l | tr -d ' ')" \
  "bare keep-worktree creates no branch"

# A partial lease must still emit parseable JSON on the precondition path.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/partial-lease --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --keep-worktree --retain-owner test-campaign \
  --retain-reason integration-test 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "partial keep lease rejects before runner spend"
PARTIAL_JSON="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1)"
assert_eq "null" "$(node -e \
  'process.stdout.write(String(JSON.parse(process.argv[1]).retention_lease))' \
  "$PARTIAL_JSON")" "partial keep lease emits parseable null retention metadata"

# 5d. a valid keep lease keeps the worktree and reports its path.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/keep --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --keep-worktree --retain-owner test-campaign \
  --retain-reason integration-test --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "keep-worktree exit code"
assert_contains "$OUT" '"status": "committed"' "keep-worktree committed status"
assert_contains "$OUT" '"retention_lease": {"owner":"test-campaign"' \
  "keep-worktree result exposes its bounded lease owner"
KEEP_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_file_exists "$KEEP_WT/ok.txt" "kept worktree present on success"
assert_contains "$(cat "$KEEP_WT/.autopilot-worktree")" 'retention=lease' \
  "kept worktree marker records lease retention"
assert_contains "$(cat "$KEEP_WT/.autopilot-worktree")" 'retention_owner=test-campaign' \
  "kept worktree marker records its owner"
# R1: an explicit lease keeps its own expiry; the default 72 h record never overrides it.
assert_contains "$(cat "$KEEP_WT/.autopilot-worktree")" "retention_expires_at=$RETAIN_UNTIL" \
  "R1: explicit lease keeps its own retention_expires_at"
assert_not_contains "$(cat "$KEEP_WT/.autopilot-worktree")" 'retention_reason=' \
  "R1: explicit lease gets no default retention_reason"
git -C "$SBX" worktree remove --force "$KEEP_WT" >/dev/null 2>&1 || true

# 5e. Grok repair lineage reuses the exact retained worktree, branch, and
# provider session. A dirty retained checkout must fail before runner spend.
STUB_GROK_REUSE="$TEST_TMP/grok-reuse"
GROK_REUSE_CAPTURE="$TEST_TMP/grok-reuse-capture.txt"
cat > "$STUB_GROK_REUSE" <<'EOF'
#!/usr/bin/env bash
# Real grok answers the per-model effort probe (lib/grok-effort.sh) by printing its enum and exiting
# before any session/model request — mirror that, and never record it as a dispatch.
case " $* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2
  exit 1 ;;
esac
mode=initial
session=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --session-id) session="$2"; shift 2 ;;
    --resume) mode=repair; session="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s:%s\n' "$mode" "$session" >> "$GROK_REUSE_CAPTURE"
printf '%s\n' "$mode" >> grok-lineage.txt
EOF
chmod +x "$STUB_GROK_REUSE"
GROK_ROOT="campaign-v1-grok-reuse"
OUT="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
  --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
  --branch feat/grok-reuse --prompt-file "$PROMPT" --keep-worktree \
  --retain-owner "$GROK_ROOT" --retain-reason repair-lineage \
  --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "initial Grok retained-lineage exit code"
assert_contains "$OUT" '"status": "committed"' "initial Grok retained-lineage commits"
GROK_REUSE_JSON="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1)"
GROK_REUSE_WT="$(printf '%s' "$GROK_REUSE_JSON" | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).worktree))
')"
GROK_REUSE_SESSION="$(printf '%s' "$GROK_REUSE_JSON" | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).provider_session_id))
')"
GROK_REUSE_COMMIT="$(printf '%s' "$GROK_REUSE_JSON" | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).commit))
')"
GROK_REUSE_INSTANCE="$(node - "$GROK_REUSE_WT" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const worktree = path.resolve(process.argv[2]);
const stat = fs.statSync(worktree, { bigint: true });
process.stdout.write(crypto.createHash('sha256').update(JSON.stringify({
  birthtime_ns: stat.birthtimeNs.toString(),
  device: stat.dev.toString(),
  inode: stat.ino.toString(),
  schema: 1,
  worktree,
})).digest('hex'));
NODE
)"
assert_file_exists "$GROK_REUSE_WT/grok-lineage.txt" \
  "initial Grok retained worktree remains present"
assert_contains "$OUT" '"provider_session_reused": false' \
  "initial Grok dispatch creates a provider session"
assert_contains "$OUT" '"worktree_reused": false' \
  "initial Grok dispatch creates one worktree"

# Another same-root leaf must count an unexpired retained lease as occupied and
# must not reclaim the campaign checkout after its lifetime lock is released.
OUT_LEASE_PROBE="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  "$SCRIPT" --no-verify-tip --branch feat/grok-lease-budget-probe --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "same-root admission with one retained lease stays within budget"
assert_file_exists "$GROK_REUSE_WT/grok-lineage.txt" \
  "same-root budget reconciliation preserves the unexpired retained lease"

OUT_REPAIR="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
  --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
  --branch feat/grok-reuse --base "$GROK_REUSE_COMMIT" --prompt-file "$PROMPT" \
  --keep-worktree --reuse-worktree "$GROK_REUSE_WT" \
  --expected-worktree-instance "$GROK_REUSE_INSTANCE" \
  --resume-session "$GROK_REUSE_SESSION" --retain-owner "$GROK_ROOT" \
  --retain-reason repair-lineage --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "Grok repair reuse exit code"
assert_contains "$OUT_REPAIR" '"status": "committed"' "Grok repair reuse commits"
assert_contains "$OUT_REPAIR" "\"worktree\": \"$GROK_REUSE_WT\"" \
  "Grok repair returns the same retained worktree"
assert_contains "$OUT_REPAIR" "\"provider_session_id\": \"$GROK_REUSE_SESSION\"" \
  "Grok repair returns the same provider session"
assert_contains "$OUT_REPAIR" '"provider_session_reused": true' \
  "Grok repair reports provider session reuse"
assert_contains "$OUT_REPAIR" '"worktree_reused": true' \
  "Grok repair reports worktree reuse"
assert_eq "2" "$(wc -l < "$GROK_REUSE_WT/grok-lineage.txt" | tr -d ' ')" \
  "Grok repair advances content in the same checkout"
assert_eq "1" "$(git -C "$SBX" branch --list feat/grok-reuse | wc -l | tr -d ' ')" \
  "Grok repair lineage keeps one branch"
assert_eq "initial:$GROK_REUSE_SESSION
repair:$GROK_REUSE_SESSION" "$(cat "$GROK_REUSE_CAPTURE")" \
  "Grok CLI receives one session id then resumes that exact id"

# A path-compatible replacement must be rejected under the lifetime lock before
# the runner can mutate it.
GROK_CAPTURE_LINES_BEFORE="$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')"
OUT_INSTANCE_MISMATCH="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
  --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
  --branch feat/grok-reuse --base "$(git -C "$GROK_REUSE_WT" rev-parse HEAD)" \
  --prompt-file "$PROMPT" --keep-worktree --reuse-worktree "$GROK_REUSE_WT" \
  --expected-worktree-instance "$(printf '0%.0s' {1..64})" \
  --resume-session "$GROK_REUSE_SESSION" --retain-owner "$GROK_ROOT" \
  --retain-reason repair-lineage --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "mismatched retained worktree instance rejects reuse"
assert_contains "$OUT_INSTANCE_MISMATCH" 'retained worktree filesystem instance changed' \
  "reuse verifies exact filesystem instance under the lifetime lock"
assert_eq "$GROK_CAPTURE_LINES_BEFORE" \
  "$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')" \
  "mismatched retained instance spends zero Grok calls"

# Reuse validation must happen while holding the lifetime lock. Advance HEAD
# while a candidate reuse is blocked on that lock; it must revalidate and stop
# before runner spend after the lock is released.
LOCKED_BASE="$(git -C "$GROK_REUSE_WT" rev-parse HEAD)"
LOCK_RACE_OUT="$TEST_TMP/grok-reuse-lock-race.out"
exec {TEST_REUSE_LOCK_FD}> "$GROK_REUSE_WT/.autopilot-worktree.lock"
flock -x "$TEST_REUSE_LOCK_FD"
(
  exec {TEST_REUSE_LOCK_FD}>&-
  cd "$SBX"
  env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
    GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
    --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
    --branch feat/grok-reuse --base "$LOCKED_BASE" --prompt-file "$PROMPT" \
    --keep-worktree --reuse-worktree "$GROK_REUSE_WT" \
    --expected-worktree-instance "$GROK_REUSE_INSTANCE" \
    --resume-session "$GROK_REUSE_SESSION" --retain-owner "$GROK_ROOT" \
    --retain-reason repair-lineage --retain-until "$RETAIN_UNTIL"
) >"$LOCK_RACE_OUT" 2>&1 &
LOCK_RACE_PID=$!
sleep 0.2
printf 'external advance\n' > "$GROK_REUSE_WT/lock-race.txt"
git -C "$GROK_REUSE_WT" add lock-race.txt
git -C "$GROK_REUSE_WT" -c user.email=t@t -c user.name=t \
  commit -q -m "test: advance while reuse waits"
GROK_CAPTURE_LINES_BEFORE="$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')"
exec {TEST_REUSE_LOCK_FD}>&-
wait "$LOCK_RACE_PID"; LOCK_RACE_EXIT=$?
OUT_LOCK_RACE="$(cat "$LOCK_RACE_OUT")"
assert_eq "2" "$LOCK_RACE_EXIT" "reuse revalidates HEAD after acquiring its lifetime lock"
assert_contains "$OUT_LOCK_RACE" 'retained worktree HEAD does not match --base' \
  "reuse lock closes the validation-to-marker TOCTOU window"
assert_eq "$GROK_CAPTURE_LINES_BEFORE" \
  "$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')" \
  "stale concurrent reuse spends zero Grok calls"

touch "$GROK_REUSE_WT/uncommitted-user-data.txt"
GROK_CAPTURE_LINES_BEFORE="$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')"
OUT_DIRTY_REUSE="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
  --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
  --branch feat/grok-reuse --base "$(git -C "$GROK_REUSE_WT" rev-parse HEAD)" \
  --prompt-file "$PROMPT" --keep-worktree --reuse-worktree "$GROK_REUSE_WT" \
  --expected-worktree-instance "$GROK_REUSE_INSTANCE" \
  --resume-session "$GROK_REUSE_SESSION" --retain-owner "$GROK_ROOT" \
  --retain-reason repair-lineage --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "dirty retained Grok worktree rejects reuse"
assert_contains "$OUT_DIRTY_REUSE" '"status": "precondition_failed"' \
  "dirty retained Grok worktree fails as a precondition"
assert_contains "$OUT_DIRTY_REUSE" 'retained worktree is dirty' \
  "dirty retained Grok worktree names the blocker"
assert_eq "$GROK_CAPTURE_LINES_BEFORE" \
  "$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')" \
  "dirty retained worktree spends zero Grok calls"
rm -f "$GROK_REUSE_WT/uncommitted-user-data.txt"
git -C "$SBX" worktree remove "$GROK_REUSE_WT" >/dev/null 2>&1 || true
git -C "$SBX" branch -D feat/grok-reuse >/dev/null 2>&1 || true

# 5f. codex wrapper-commit path (legacy bug): codex may leave edits uncommitted while
# HEAD unchanged; wrapper-commit must still run and produce committed outcome.
CODEX_CONTROLLER_HOME="$TEST_TMP/controller-codex-home"
CODEX_ISOLATION_LOG="$TEST_TMP/codex-isolation.log"
mkdir -p "$CODEX_CONTROLLER_HOME/plugins"
printf '{}\n' > "$CODEX_CONTROLLER_HOME/auth.json"
printf 'model = "controller-only"\n' > "$CODEX_CONTROLLER_HOME/config.toml"
OUT="$( (
  cd "$SBX"
  CODEX_HOME="$CODEX_CONTROLLER_HOME" CONTROLLER_CODEX_HOME="$CODEX_CONTROLLER_HOME" \
    CODEX_ISOLATION_LOG="$CODEX_ISOLATION_LOG" CODEX_THREAD_ID=controller-thread \
    PATH="$TEST_TMP:$PATH" "$SCRIPT" --no-verify-tip --branch feat/codex-no-commit --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "codex wrapper-commit exit code"
assert_contains "$OUT" '"status": "committed"' "codex wrapper-commit status"
assert_contains "$OUT" '"files_changed": 1' "codex wrapper-commit diff stat"
assert_contains "$OUT" '"runner": "codex"' "codex wrapper-commit runner reported"
assert_eq "dispatch-hetero(codex): edits on feat/codex-no-commit" "$(git -C "$SBX" log -1 --pretty=%s feat/codex-no-commit)" "codex wrapper-commit message"

# 5f2. wrapper commit keeps the subject and appends the resolved Fleet-Task as its own paragraph.
FT_CLI="01M8W5372WK7A5Y2MA2RV5CVKW"
OUT="$( (
  cd "$SBX"
  CODEX_HOME="$CODEX_CONTROLLER_HOME" CONTROLLER_CODEX_HOME="$CODEX_CONTROLLER_HOME" \
    CODEX_ISOLATION_LOG="$TEST_TMP/codex-isolation-ft.log" CODEX_THREAD_ID=controller-thread \
    AUTOPILOT_FLEET_TASK=01ARZ3NDEKTSV4RRFFQ69G5FAV \
    PATH="$TEST_TMP:$PATH" "$SCRIPT" --no-verify-tip --fleet-task "$FT_CLI" \
    --codex-bin "$STUB_CODEX_NOTES" \
    --branch feat/codex-fleet-task --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "wrapper Fleet-Task commit exit code"
assert_eq "dispatch-hetero(codex): edits on feat/codex-fleet-task" "$(git -C "$SBX" log -1 --pretty=%s feat/codex-fleet-task)" "wrapper Fleet-Task commit keeps the subject"
assert_eq "$FT_CLI" "$(git -C "$SBX" log -1 --pretty='%(trailers:key=Fleet-Task,valueonly)' feat/codex-fleet-task)" "wrapper commit trailer is the --fleet-task id"
assert_contains "$(git -C "$SBX" log -1 --pretty=%B feat/codex-fleet-task)" "evidence paragraph" "wrapper commit with notes keeps the evidence paragraph"
OUT="$( (
  cd "$SBX"
  env -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_PARENT_RUN_ID=wrapper-no-task \
    CODEX_HOME="$CODEX_CONTROLLER_HOME" CONTROLLER_CODEX_HOME="$CODEX_CONTROLLER_HOME" \
    CODEX_ISOLATION_LOG="$TEST_TMP/codex-isolation-notask.log" CODEX_THREAD_ID=controller-thread \
    PATH="$TEST_TMP:$PATH" "$SCRIPT" --no-verify-tip \
    --branch feat/codex-no-fleet-task --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "wrapper commit with no Fleet-Task id exits 0"
assert_eq "" "$(git -C "$SBX" log -1 --pretty='%(trailers:key=Fleet-Task,valueonly)' feat/codex-no-fleet-task)" "wrapper commit with no id has no Fleet-Task trailer"
assert_eq "1" "$(wc -l < "$CODEX_ISOLATION_LOG" | tr -d ' ')" \
  "managed Codex implementer runs exactly once through an isolated child CODEX_HOME"

# 5f3. --fill-file: no explicit task anywhere -> the oldest listed, unclaimed task becomes the Fleet-Task; a second
# dispatch takes the next one (negative control: no --fill-file leaves the trailer empty, see 5f2 above).
FILL_F1="01M8YECCBY1D3TY3K26JRCZN6H"
FILL_F2="01M8Y8GKCFXJHMBFXR7V7QAZR3"
printf 'wake\n[fill] seat=autopilot--claude startable=2 pool_reading=ok five_hour_pct=10\nfill: %s one\nfill: %s two\n' "$FILL_F1" "$FILL_F2" > "$TEST_TMP/fill-brief.txt"
for pair in "feat/codex-fill-a:$FILL_F1" "feat/codex-fill-b:$FILL_F2"; do
  FILL_BR="${pair%%:*}"; FILL_WANT="${pair##*:}"
  OUT="$( (
    cd "$SBX"
    env -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_PARENT_RUN_ID="wrapper-fill-$FILL_WANT" \
      CODEX_HOME="$CODEX_CONTROLLER_HOME" CONTROLLER_CODEX_HOME="$CODEX_CONTROLLER_HOME" \
      CODEX_ISOLATION_LOG="$TEST_TMP/codex-isolation-fill.log" CODEX_THREAD_ID=controller-thread \
      PATH="$TEST_TMP:$PATH" "$SCRIPT" --no-verify-tip --fill-file "$TEST_TMP/fill-brief.txt" \
      --codex-bin "$STUB_CODEX_NOTES" \
      --branch "$FILL_BR" --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
  ) 2>&1 )"; EXIT=$?
  assert_eq "0" "$EXIT" "fill-file dispatch $FILL_BR exit code"
  assert_eq "$FILL_WANT" "$(git -C "$SBX" log -1 --pretty='%(trailers:key=Fleet-Task,valueonly)' "$FILL_BR")" "fill-file dispatch $FILL_BR takes the next listed task"
done

# 5g. wrapper-commit identity fallback covers author-only environments too.
# `git commit` needs both author and committer identity; an author env alone is
# not enough when HOME has no git config.
AUTHOR_ONLY_HOME="$TEST_TMP/git-home-author-only"
mkdir -p "$AUTHOR_ONLY_HOME"
OUT="$( (
  cd "$SBX"
  env HOME="$AUTHOR_ONLY_HOME" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t PATH="$TEST_TMP:$PATH" \
    "$SCRIPT" --no-verify-tip --branch feat/codex-author-only --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "codex wrapper-commit with author-only env exit code"
assert_contains "$OUT" '"status": "committed"' "codex author-only wrapper-commit status"
assert_eq "dispatch-hetero(codex): edits on feat/codex-author-only" "$(git -C "$SBX" log -1 --pretty=%s feat/codex-author-only)" "codex author-only wrapper-commit message"

# 5h. feature-detect: a STALE codex (its `exec --help` lacks --dangerously-bypass-hook-trust,
# e.g. an old npm-global codex earlier in PATH) must FAIL LOUD as precondition_failed —
# NOT dispatch to it and get misclassified as question_suspected (root cause fixed 2026-07-02).
STUB_CODEX_OLD="$TEST_TMP/codex-old"
cat > "$STUB_CODEX_OLD" <<'OLDEOF'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) echo "--dangerously-bypass-approvals-and-sandbox"; exit 0 ;;  # NO hook-trust flag
  *"--version"*)   echo "codex-cli 0.130.0"; exit 0 ;;
esac
touch should_not_run.txt
OLDEOF
chmod +x "$STUB_CODEX_OLD"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/codex-old --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --codex-bin "$STUB_CODEX_OLD" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "stale codex → precondition_failed exit 2 (not question_suspected)"
assert_contains "$OUT" '"status": "precondition_failed"' "stale codex status precondition_failed"
assert_contains "$OUT" 'does not support --dangerously-bypass-hook-trust' "stale codex error names the missing flag"
assert_file_absent "$SBX/should_not_run.txt" "stale codex never actually dispatched"

# 5i. RELATIVE --codex-bin: feature-detect (caller cwd) and worker exec (inside $WT) must
# resolve the SAME binary — a relative path is absolutized, not resolved twice (gpt-5.5 review).
# Run from $TEST_TMP where the flag-supporting stub lives as ./codex; before the fix the
# worker's post-`cd $WT` exec would miss it.
OUT="$( (
  cd "$SBX"
  "$SCRIPT" --no-verify-tip --branch feat/codex-relbin --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --codex-bin ../codex
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "relative --codex-bin absolutized → committed exit 0"
assert_contains "$OUT" '"status": "committed"' "relative --codex-bin wrapper-commit status"

# 5j. unresolvable path-form --codex-bin must fail closed (NOT silently become /<basename>) — R2
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/codex-badbin --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --codex-bin nonexistent-dir/codex 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "unresolvable --codex-bin dir → precondition exit 2"
assert_contains "$OUT" 'not resolvable' "unresolvable --codex-bin names the path"

# 6 (case c). no_op path: stub exits 0 with no commit → exit 1, status no_op, worktree KEPT
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/empty --prompt-file "$PROMPT" --agy-bin "$STUB_NOOP" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "no_op exit code"
assert_contains "$OUT" '"status": "no_op"' "no_op status (exit 0, no commit)"
KEPT_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_neq "" "$KEPT_WT" "no_op keeps worktree path in JSON"
assert_file_exists "$KEPT_WT/.git" "kept worktree exists on disk"
assert_retention_record "$KEPT_WT" no_op 72 "R1 no_op keep"
git -C "$SBX" worktree remove --force "$KEPT_WT" >/dev/null 2>&1 || true

# 7 (case d). question_suspected: stub exits non-zero (proxy for timeout/stall) with no commit
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/question --prompt-file "$PROMPT" --agy-bin "$STUB_QUESTION" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "question_suspected exit code"
assert_contains "$OUT" '"status": "question_suspected"' "question_suspected status (non-zero exit, no commit)"
assert_contains "$OUT" "clarifying question" "question_suspected error hints at the cause"
assert_not_contains "$OUT" '"status": "no_op"' "abnormal-exit no-commit is NOT collapsed into no_op"
Q_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_retention_record "$Q_WT" question_suspected 72 "R1 question_suspected keep"
git -C "$SBX" worktree remove --force "$Q_WT" >/dev/null 2>&1 || true

# 8 (case b). failure: stub commits cleanly but exits non-zero → NOT scored success (KR1)
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/failcommit --prompt-file "$PROMPT" --agy-bin "$STUB_FAIL_COMMIT" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "failure (clean commit + non-zero exit) exit code"
assert_contains "$OUT" '"status": "failure"' "failure status"
assert_not_contains "$OUT" '"status": "committed"' "non-zero exit with clean commit is NEVER committed/success"
F_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_retention_record "$F_WT" failure 72 "R1 failure keep"
# R1: the stamped marker is still an exact schema-2 leaf for the lifecycle scan (not malformed).
R1_SCAN="$(cd "$SBX" && "$REPO_ROOT/scripts/reap-dispatch-worktrees.sh" scan --repo "$SBX" --root-run-id "$(sed -n 's/^root_run_id=//p' "$F_WT/.autopilot-worktree")" 2>&1)"
assert_not_contains "$R1_SCAN" 'invalid_schema_2_marker' "R1 scan: stamped marker is not classed malformed"
assert_contains "$R1_SCAN" "$F_WT" "R1 scan: stamped leaf is still seen"
# residue.lease_hours is honoured (env tier of the shared resolver)
OUT="$(cd "$SBX" && AUTOPILOT_RESIDUE_LEASE_HOURS=5 "$SCRIPT" --no-verify-tip --branch feat/failcommit5 --prompt-file "$PROMPT" --agy-bin "$STUB_FAIL_COMMIT" 2>&1)"; EXIT=$?
F5_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_retention_record "$F5_WT" failure 5 "R1 residue.lease_hours=5 honoured"
git -C "$SBX" worktree remove --force "$F5_WT" >/dev/null 2>&1 || true
git -C "$SBX" worktree remove --force "$F_WT" >/dev/null 2>&1 || true

# 9. agy directive carries the ABSOLUTE worktree anchor (v2.25.9 fix).
# agy -p ignores process cwd; without an absolute-path anchor in the prompt it invents a
# scratch project and the worktree is left untouched (no_op). The script must PREPEND
# "Your ABSOLUTE working directory is: <worktree>" so agy edits in place. This stub runs IN
# the worktree (the script cd's there) and asserts the -p prompt names its own PWD.
ANCHOR_OUT="$TEST_TMP/anchor-capture"
STUB_ANCHOR="$TEST_TMP/agy-anchor"
cat > "$STUB_ANCHOR" <<'EOF'
#!/usr/bin/env bash
prompt=""
while [ $# -gt 0 ]; do case "$1" in -p) prompt="$2"; shift 2 ;; *) shift ;; esac; done
if grep -qF "ABSOLUTE working directory is: $PWD" < <(printf '%s' "$prompt"); then
  echo ANCHOR_OK > __ANCHOR_OUT__
else
  echo "ANCHOR_MISSING(pwd=$PWD)" > __ANCHOR_OUT__
fi
echo anchored > anchored.txt
git add anchored.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: anchor"
"$AGY_FIXTURE_HELPER" "anchor fixture"
EOF
sed -i "s#__ANCHOR_OUT__#$ANCHOR_OUT#g" "$STUB_ANCHOR"
chmod +x "$STUB_ANCHOR"
make_agy_stub_versioned "$STUB_ANCHOR"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/anchor --prompt-file "$PROMPT" --agy-bin "$STUB_ANCHOR" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "anchor stub committed → exit 0"
assert_contains "$OUT" '"status": "committed"' "anchor flow committed"
assert_file_exists "$ANCHOR_OUT" "anchor capture file written"
assert_eq "ANCHOR_OK" "$(cat "$ANCHOR_OUT" 2>/dev/null)" "agy directive injects absolute worktree anchor (Your ABSOLUTE working directory is: <wt>)"

# 10. passive capture test: a runner failure that indicates quota exhaustion
# surfaces as engine_unavailable (exit 1) AND records the event in the capability store.
STUB_QUOTA_FAIL="$TEST_TMP/agy-quota-fail"
cat > "$STUB_QUOTA_FAIL" <<'EOF'
#!/usr/bin/env bash
echo "ERROR: OpenAI billing quota exceeded" >&2
exit 123
EOF
chmod +x "$STUB_QUOTA_FAIL"
make_agy_stub_versioned "$STUB_QUOTA_FAIL"

# Override store to a test directory
CAP_TEST_DIR="$TEST_TMP/cap-store-hetero"
export ENGINE_CAPABILITY_DIR="$CAP_TEST_DIR"
rm -rf "$CAP_TEST_DIR"

# --runner agy is REQUIRED: without it, --model "gpt-5.5" auto-routes to codex and
# the agy quota stub is never exercised (the whole point of this case). A non-zero
# agy exit with no commit + quota_exhausted log → engine_unavailable (exit 1);
# passive_capture still records the quota event.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --branch feat/quota-fail --prompt-file "$PROMPT" --agy-bin "$STUB_QUOTA_FAIL" --model "gpt-5.5" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "quota failure exit code remains 1"
assert_contains "$OUT" '"status": "engine_unavailable"' "quota failure status is engine_unavailable"
assert_contains "$OUT" "engine unavailable (quota_exhausted)" "quota failure error names the classification"

# Verify that the event was recorded in the capability store against the exact
# runner/model/effort/endpoint tuple (passive capture now binds effort + endpoint:null).
assert_file_exists "$CAP_TEST_DIR/capability.jsonl" "capability store contains recorded event"
recorded_status="$(node "$REPO_ROOT/scripts/engine-capability-state.js" current \
  --runner agy --model "gpt-5.5" --role implementer --effort xhigh --endpoint @none \
  --store "$CAP_TEST_DIR" | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(0, 'utf8')).capability.quota.status)")"
assert_eq "$recorded_status" "exhausted" "recorded quota status is exhausted"
# Legacy/neighboring lookup without the exact effort must not inherit the observation.
legacy_status="$(node "$REPO_ROOT/scripts/engine-capability-state.js" current \
  --runner agy --model "gpt-5.5" --role implementer --store "$CAP_TEST_DIR" \
  | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(0, 'utf8')).capability.quota.status)")"
assert_neq "$legacy_status" "exhausted" "legacy incomplete observation does not authorize exact-tuple exhaustion"

# 10b. real grok 402 fixture string → engine_unavailable (the BACKLOG gap that
# previously mislabelled HTTP 402 quota death as question_suspected).
STUB_GROK_402="$TEST_TMP/agy-grok-402"
cat > "$STUB_GROK_402" <<'EOF'
#!/usr/bin/env bash
echo "API error (status 402 Payment Required): Grok Build usage balance exhausted" >&2
exit 1
EOF
chmod +x "$STUB_GROK_402"
make_agy_stub_versioned "$STUB_GROK_402"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --branch feat/grok-402 --prompt-file "$PROMPT" --agy-bin "$STUB_GROK_402" --model "gpt-5.5" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "grok 402 fixture exit code is 1"
assert_contains "$OUT" '"status": "engine_unavailable"' "grok 402 fixture status is engine_unavailable"
assert_contains "$OUT" "engine unavailable (quota_exhausted)" "grok 402 error names quota_exhausted"
G402_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
git -C "$SBX" worktree remove --force "$G402_WT" >/dev/null 2>&1 || true

# 11. Omission of --skill-mode defaults to off
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-default --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "default skill mode exit code"
assert_contains "$OUT" '"skill_mode_effective": "off"' "provenance shows off"
assert_contains "$OUT" '"skills_injected": []' "provenance shows empty skills injected"

# 12. --skill-mode prompt with repeatable --skill prepends skill contents.
# NOTE: the capture path is BAKED into the stub (unquoted heredoc expands $TEST_TMP at
# creation time) — the worker runs inside a systemd-run --scope where the test shell's
# $TEST_TMP env var is NOT propagated, so a run-time "$TEST_TMP" would resolve empty.
# Runtime vars ($#, $1, $2, $prompt) are escaped so they expand when the stub runs.
STUB_CAPTURE_PROMPT="$TEST_TMP/agy-capture-prompt"
cat > "$STUB_CAPTURE_PROMPT" <<EOF
#!/usr/bin/env bash
prompt=""; newproject=0
while [ \$# -gt 0 ]; do
  case "\$1" in
    -p) prompt="\$2"; shift 2 ;;
    --new-project) newproject=1; shift ;;
    *) shift ;;
  esac
done
echo "\$prompt" > "$TEST_TMP/captured_prompt.txt"
echo "\$newproject" > "$TEST_TMP/captured_newproject.txt"
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: capture-prompt"
"$AGY_FIXTURE_HELPER" "capture prompt fixture"
exit 0
EOF
chmod +x "$STUB_CAPTURE_PROMPT"
make_agy_stub_versioned "$STUB_CAPTURE_PROMPT"

rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-prompt --prompt-file "$PROMPT" --agy-bin "$STUB_CAPTURE_PROMPT" --skill-mode prompt --skill autopilot:dev-flow 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "skill prompt mode exit code"
assert_contains "$OUT" '"skill_mode_effective": "prompt"' "effective skill mode is prompt"
assert_contains "$OUT" '"skills_injected": ["autopilot:dev-flow"]' "skills injected array matches"
assert_file_exists "$TEST_TMP/captured_prompt.txt" "captured prompt file exists"
assert_contains "$(cat "$TEST_TMP/captured_prompt.txt")" "=== SKILL: autopilot:dev-flow ===" "prompt contains skill delimiter"
assert_contains "$(cat "$TEST_TMP/captured_prompt.txt")" "# Development Flow" "prompt contains skill content (SKILL.md heading)"
assert_contains "$(cat "$TEST_TMP/captured_prompt.txt")" "name: dev-flow" "prompt contains the dev-flow skill frontmatter"
# 11b. agy is launched with --new-project: without it agy resumes a conversation keyed by an
# ancestor path and commits into THAT conversation's repository (308-8f rail probe, reproduced
# 2026-09-13 — autopilot's own main checkout took a stray `probe2` commit from a scratch worktree).
assert_eq "1" "$(cat "$TEST_TMP/captured_newproject.txt")" "agy argv carries --new-project (mechanism behind the worktree anchor)"

# 12a. A sealed bounded campaign without a Mission projection is its own
# authority under a live L6 session marker (supersedes 8d7e61c2, 2026-07-28).
CAMPAIGN_CONTRACT="$TEST_TMP/campaign-boundary.json"
CAMPAIGN_SEAL="$TEST_TMP/campaign-boundary.seal.json"
CAMPAIGN_BASE="$(git -C "$SBX" rev-parse develop)"
CAMPAIGN_REPO_ID="$(node - "$REPO_ROOT" "$SBX" <<'NODE'
const path = require('path');
const [root, repo] = process.argv.slice(2);
const { canonicalRepoIdentity } = require(path.join(root, 'scripts', 'implementation-campaign-check'));
process.stdout.write(canonicalRepoIdentity(repo));
NODE
)"
printf '%s\n' \
  "{\"schema_version\":1,\"ticket\":\"campaign-boundary\",\"profile\":\"poc\",\"mission_grant_ref\":null,\"repo_identity\":\"$CAMPAIGN_REPO_ID\",\"base_sha\":\"$CAMPAIGN_BASE\",\"branch\":\"feat/campaign-boundary\",\"vertical_acceptance\":[\"capture bounded prompt\"],\"allowed_path_prefixes\":[\"ok.txt\"],\"max_changed_files\":2,\"baseline_churn\":10,\"max_growth_ratio\":1.5,\"max_extra_churn\":5,\"max_repair_generations\":2,\"max_wall_seconds\":120,\"verify_cmd\":\"true\",\"rubric_ids\":[\"R1\"]}" \
  > "$CAMPAIGN_CONTRACT"
SEAL_OUT="$(node "$REPO_ROOT/scripts/implementation-campaign-check.js" seal \
  --contract "$CAMPAIGN_CONTRACT" --repo "$SBX" --mission-mode off \
  --out "$CAMPAIGN_SEAL" 2>&1)"; SEAL_EXIT=$?
assert_eq "0" "$SEAL_EXIT" "campaign boundary fixture seals: $SEAL_OUT"
CAMPAIGN_CONTRACT_SHA="$(node -e '
  const crypto = require("crypto");
  const fs = require("fs");
  process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
' "$CAMPAIGN_CONTRACT")"
CAMPAIGN_SESSION_MODE_DIR="$TEST_TMP/campaign-session-mode"
mkdir -p "$CAMPAIGN_SESSION_MODE_DIR"

# A legacy v1 campaign remains admissible outside strict Mission/L5/L6 policy.
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/empty-session-mode" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-boundary --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$CAMPAIGN_CONTRACT_SHA" \
  --campaign-seal "$CAMPAIGN_SEAL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "sealed v1 campaign remains compatible outside strict governance"
assert_file_exists "$TEST_TMP/captured_prompt.txt" \
  "legacy v1 shadow/off campaign still reaches its runner"
git -C "$SBX" branch -D feat/campaign-boundary >/dev/null 2>&1 || true

printf '%s\n' \
  "{\"level\":\"l6\",\"repo_root\":\"$(cd "$SBX" && pwd -P)\",\"started_at\":\"2026-07-28T00:00:00Z\",\"expires_at\":\"2099-01-01T00:00:00Z\"}" \
  > "$CAMPAIGN_SESSION_MODE_DIR/l6.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-boundary --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$CAMPAIGN_CONTRACT_SHA" \
  --campaign-seal "$CAMPAIGN_SEAL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "sealed bounded campaign dispatches under a live L6 marker"
assert_file_exists "$TEST_TMP/captured_prompt.txt" \
  "sealed bounded campaign under live L6 reaches its runner"

# 12b. A contract changed after intake is rejected before the runner or worktree exists.
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-drift --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$(printf '0%.0s' {1..64})" \
  --campaign-seal "$CAMPAIGN_SEAL" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "campaign contract digest drift exit code"
assert_contains "$OUT" "campaign contract digest changed after intake" \
  "campaign contract drift names the intake boundary"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "campaign contract drift spawns no runner"

# 12c. Contract, digest, and intake seal are one inseparable managed boundary.
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-unbound --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "unbound campaign contract exit code"
assert_contains "$OUT" "are required together" \
  "campaign contract without its intake digest and seal fails closed"

# 12d. A self-hashed campaign JSON without the intake seal cannot bypass L6.
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-missing-seal --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$CAMPAIGN_CONTRACT_SHA" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "campaign contract without seal exit code"
assert_contains "$OUT" "--campaign-seal" "missing campaign seal names the required admission input"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "missing campaign seal spawns no runner"

# 12e. A forged seal cannot authorize the campaign leaf.
FORGED_CAMPAIGN_SEAL="$TEST_TMP/campaign-boundary.forged.seal.json"
node - "$CAMPAIGN_SEAL" "$FORGED_CAMPAIGN_SEAL" <<'NODE'
const fs = require('fs');
const [source, target] = process.argv.slice(2);
const seal = JSON.parse(fs.readFileSync(source, 'utf8'));
seal.contract_sha256 = '0'.repeat(64);
fs.writeFileSync(target, `${JSON.stringify(seal)}\n`);
NODE
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-forged-seal --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" --campaign-contract "$CAMPAIGN_CONTRACT" \
  --campaign-contract-sha256 "$CAMPAIGN_CONTRACT_SHA" \
  --campaign-seal "$FORGED_CAMPAIGN_SEAL" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "forged campaign seal exit code"
assert_contains "$OUT" "campaign contract checker failed" \
  "forged campaign seal fails the canonical checker"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "forged campaign seal spawns no runner"

# 12f. The new campaign admission path does not weaken the prompt-only session gate.
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$CAMPAIGN_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-non-strict --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "non-strict dispatch remains blocked under active L6"
assert_contains "$OUT" "active session-mode=l6 requires a sealed campaign strict projection" \
  "non-strict L6 diagnostic names the required authority"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "bare dispatch under live L6 spawns no runner"

# 12g. A malformed marker in the authoritative namespace fails closed.
MALFORMED_SESSION_MODE_DIR="$TEST_TMP/campaign-session-mode-malformed"
mkdir -p "$MALFORMED_SESSION_MODE_DIR"
printf '%s\n' 'not-json' > "$MALFORMED_SESSION_MODE_DIR/corrupt.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$MALFORMED_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-malformed-marker --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "malformed authoritative session marker fails closed"
assert_contains "$OUT" "authoritative session-mode marker is invalid" \
  "malformed marker rejection names the authoritative namespace"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "malformed marker rejection spawns no runner"

# 12g1. stage-events.json (stage-event.js's dedupe store) shares the marker directory but is not a
# marker (no `level`). It must not fail the gate: the first dispatch after a stage event used to die
# "marker level is invalid" until the sweep removed the file, and the rerun passed.
STAGE_EVENTS_DIR="$TEST_TMP/campaign-session-mode-stage-events"
mkdir -p "$STAGE_EVENTS_DIR"
printf '%s\n' '{"keys":{"T\nqc/fail\nabc":true}}' > "$STAGE_EVENTS_DIR/stage-events.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$STAGE_EVENTS_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-stage-events --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_not_contains "$OUT" "session-mode marker is invalid" "stage-events.json is not read as a session marker"
assert_eq "true" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "a dir holding only stage-events.json still spawns the runner"

# 12g2-12g4. Several markers: the gate classifies them in one node process and maps the
# results back by position, so each case puts the deciding marker SECOND — an index slip
# would read the first marker's verdict instead. First offender in glob order wins.
multi_marker_dir() {
  local dir="$TEST_TMP/session-mode-multi-$1"
  rm -rf "$dir"; mkdir -p "$dir"
  printf '%s' "$dir"
}
# 12g2. expired marker first, live L6 marker second ⇒ still blocked by the second.
MM_DIR="$(multi_marker_dir active-second)"
node -e 'const fs=require("fs"); const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); m.expires_at=new Date(Date.now()-3600e3).toISOString(); fs.writeFileSync(process.argv[2], JSON.stringify(m));' \
  "$CAMPAIGN_SESSION_MODE_DIR/l6.json" "$MM_DIR/a-expired.json"
cp "$CAMPAIGN_SESSION_MODE_DIR/l6.json" "$MM_DIR/b-live.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$MM_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/multi-marker-active --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "a live marker after an expired one still blocks"
assert_contains "$OUT" "active session-mode=l6 requires a sealed campaign strict projection" \
  "the second marker's ACTIVE verdict is the one reported"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "live second marker spawns no runner"
# 12g3. corrupt marker first, live marker second ⇒ the FIRST offender (invalid) is reported.
MM_DIR="$(multi_marker_dir invalid-first)"
printf '%s\n' 'not-json' > "$MM_DIR/a-corrupt.json"
cp "$CAMPAIGN_SESSION_MODE_DIR/l6.json" "$MM_DIR/b-live.json"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$MM_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/multi-marker-invalid --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "corrupt first marker fails closed"
assert_contains "$OUT" "authoritative session-mode marker is invalid" \
  "first offender in glob order (the corrupt marker) decides"
assert_not_contains "$OUT" "active session-mode=l6" \
  "the later live marker is not reached"
# 12g4. a non-regular '*.json' entry first ⇒ rejected before any marker is trusted.
MM_DIR="$(multi_marker_dir dir-first)"
mkdir -p "$MM_DIR/a-dir.json"
cp "$CAMPAIGN_SESSION_MODE_DIR/l6.json" "$MM_DIR/b-live.json"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$MM_DIR" \
  "$SCRIPT" --no-verify-tip --branch feat/multi-marker-dir --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "non-regular marker entry fails closed"
assert_contains "$OUT" "authoritative session-mode marker is not a regular file" \
  "non-regular entry is named before the live marker is read"

# 12h. Invalid authoritative Mission governance cannot become an implicit off mode.
mkdir -p "$SBX/.claude" "$TEST_TMP/empty-session-mode"
printf '%s\n' '{"mission_convergence":' > "$SBX/.claude/owner-kernel-governance.json"
rm -f "$TEST_TMP/captured_prompt.txt"
OUT="$(cd "$SBX" && AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/empty-session-mode" \
  "$SCRIPT" --no-verify-tip --branch feat/campaign-invalid-governance --prompt-file "$PROMPT" \
  --agy-bin "$STUB_CAPTURE_PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "invalid authoritative Mission governance fails closed"
assert_contains "$OUT" "authoritative Mission governance is invalid" \
  "Mission admission preserves the governance projection error"
assert_eq "false" "$([ -e "$TEST_TMP/captured_prompt.txt" ] && echo true || echo false)" \
  "invalid governance rejection spawns no runner"
rm -f "$SBX/.claude/owner-kernel-governance.json"

# 13. --skill-mode prompt with non-existent skill fails with exit 2
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-nonexistent --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode prompt --skill autopilot:nonexistent 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "nonexistent skill exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "nonexistent skill returns precondition_failed"

# 14. --skill-mode native fails when capability state says unknown/unsupported
CAP_NATIVE_DIR="$TEST_TMP/cap-store-native"
rm -rf "$CAP_NATIVE_DIR"
export ENGINE_CAPABILITY_DIR="$CAP_NATIVE_DIR"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-native-fail --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode native --model "gpt-5.5" --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "unsupported native skill exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "unsupported native skill returns precondition_failed"

# 15. --skill-mode native succeeds when capability state says native is supported
NATIVE_EVENT_JSON='{"schema_version":1,"observed_at":"2026-07-02T00:00:00Z","runner":"agy","model":"gpt-5.5","role":"implementer","runner_version":"v1.0.0","capability":{"quota":{"status":"available","confidence":"high","ttl_seconds":3600,"evidence":"test"},"skill_transport":{"native":"supported","prompt_pack":"supported"}}}'
echo "$NATIVE_EVENT_JSON" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null

OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-native-pass --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode native --model "gpt-5.5" --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "supported native skill exit code"
assert_contains "$OUT" '"skill_mode_effective": "native"' "provenance shows native skill transport"

# 16. --skill-mode auto resolves to native when supported and fresh
FRESH_DATE="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
FRESH_NATIVE_EVENT_JSON="{\"schema_version\":1,\"observed_at\":\"$FRESH_DATE\",\"runner\":\"agy\",\"model\":\"gpt-5.5\",\"role\":\"implementer\",\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"available\",\"confidence\":\"high\",\"ttl_seconds\":3600,\"evidence\":\"test\"},\"skill_transport\":{\"native\":\"supported\",\"prompt_pack\":\"supported\"}}}"
echo "$FRESH_NATIVE_EVENT_JSON" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null

OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-auto-fresh --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode auto --model "gpt-5.5" --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "auto fresh exit code"
assert_contains "$OUT" '"skill_mode_effective": "native"' "auto resolves to native when fresh"

# 17. --skill-mode auto falls back to prompt when native is stale
STALE_DATE="$(node -e 'const d = new Date(); d.setDate(d.getDate() - 2); console.log(d.toISOString())')"
STALE_NATIVE_EVENT_JSON="{\"schema_version\":1,\"observed_at\":\"$STALE_DATE\",\"runner\":\"agy\",\"model\":\"gpt-5.5\",\"role\":\"implementer\",\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"available\",\"confidence\":\"high\",\"ttl_seconds\":3600,\"evidence\":\"test\"},\"skill_transport\":{\"native\":\"supported\",\"prompt_pack\":\"supported\"}}}"
rm -rf "$CAP_NATIVE_DIR"
echo "$STALE_NATIVE_EVENT_JSON" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null

OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-auto-stale --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode auto --model "gpt-5.5" --runner agy --pin-reason "test fixture" --skill autopilot:dev-flow 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "auto stale exit code"
assert_contains "$OUT" '"skill_mode_effective": "prompt"' "auto falls back to prompt when native is stale"

# 18. --skill-mode auto resolves to off when native is stale and no skills given
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-auto-stale-noskill --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode auto --model "gpt-5.5" --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "auto stale noskill exit code"
assert_contains "$OUT" '"skill_mode_effective": "off"' "auto resolves to off when stale and no skills given"

# 19. (P6 F4) auto must judge native freshness on the native event's OWN observed_at, not the
#     aggregate: a STALE native event followed by a FRESH quota-only event must resolve to
#     prompt (native is stale), never native. Without the per-field fix the fresh quota-only
#     event's timestamp would make the stale native signal look fresh.
rm -rf "$CAP_NATIVE_DIR"
F4_STALE="$(node -e 'const d=new Date();d.setDate(d.getDate()-2);console.log(d.toISOString())')"
F4_FRESH="$(node -e 'console.log(new Date().toISOString())')"
echo "{\"schema_version\":1,\"observed_at\":\"$F4_STALE\",\"runner\":\"agy\",\"model\":\"gpt-5.5\",\"role\":\"implementer\",\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"unknown\",\"confidence\":\"low\",\"ttl_seconds\":0,\"evidence\":\"t\"},\"skill_transport\":{\"native\":\"supported\",\"prompt_pack\":\"unknown\"}}}" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null
echo "{\"schema_version\":1,\"observed_at\":\"$F4_FRESH\",\"runner\":\"agy\",\"model\":\"gpt-5.5\",\"role\":\"implementer\",\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"available\",\"confidence\":\"high\",\"ttl_seconds\":3600,\"evidence\":\"t\"}}}" | node "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$CAP_NATIVE_DIR" >/dev/null
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-auto-f4 --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode auto --model "gpt-5.5" --runner agy --pin-reason "test fixture" --skill autopilot:dev-flow 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "auto F4 exit code"
assert_contains "$OUT" '"skill_mode_effective": "prompt"' "auto reads native_observed_at: a fresh quota-only event does not make a stale native signal look fresh"

# 20. (P6 F3) reject skill names that are bare path segments (. / ..): '/' is blocked but the
#     charset permits '.', so 'skills/..' would escape the skills/<name>/ boundary to repo root.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-dotdot --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode prompt --skill .. 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "reject '..' skill name exit code"
assert_contains "$OUT" "invalid skill name" "'..' skill name rejected"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/skill-dot --prompt-file "$PROMPT" --agy-bin "$STUB_OK" --skill-mode prompt --skill . 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "reject '.' skill name exit code"

# 21. R1 detach gate falls back to inline when `setsid --help --wait` is unavailable.
# HAVE_SETSID needs --wait in help; the plain fallback still invokes bare `setsid env`
# when setsid exists, so the shim must omit --wait AND exec (a always-exit-1 stub
# makes the worker die with question_suspected). Sibling: dispatch-runner-session-id-scrub.
SETSIDLESS_BIN="$TEST_TMP/no-setsid"
mkdir -p "$SETSIDLESS_BIN"
REAL_SETSID_NOWAIT="$(command -v setsid)"
cat > "$SETSIDLESS_BIN/setsid" <<EOF
#!/usr/bin/env bash
[ "\${1:-}" = "--help" ] && { echo "usage: setsid [options] program"; exit 0; }
exec "$REAL_SETSID_NOWAIT" "\$@"
EOF
chmod +x "$SETSIDLESS_BIN/setsid"
LEDGER_NOSET="$TEST_TMP/no-setsid-ledger/ledger.jsonl"
mkdir -p "$TEST_TMP/no-setsid-ledger"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER_NOSET" >/dev/null
OUT="$(cd "$SBX" && PATH="$SETSIDLESS_BIN:$PATH" "$SCRIPT" --no-verify-tip --branch feat/no-setsid --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --ledger "$LEDGER_NOSET" --run-id rn --stage implement 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (no setsid): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "missing setsid support falls back to inline dispatch"
assert_contains "$OUT" '"status": "committed"' "setsid-unavailable fallback still returns committed outcome"
HB_COUNT="$(grep -c '\"kind\":\"heartbeat\"' "$LEDGER_NOSET" 2>/dev/null)"; HB_COUNT="${HB_COUNT:-0}"
assert_eq "0" "$HB_COUNT" "setsid-unavailable fallback bypasses detach-side heartbeats"
assert_file_absent "${LEDGER_NOSET}.results/rn.implement.result.json" "setsid-unavailable fallback does not emit detached durable result"

# 21a. A detached Grok dispatch must carry the clamped reasoning effort into the
# serialized child. `run_agent` is serialized for the detached rail, so its
# sourced Grok helpers must be serialized too; otherwise command substitution
# yields an empty --reasoning-effort value and Grok exits before a model request.
STUB_GROK_EFFORT="$TEST_TMP/grok-effort"
GROK_EFFORT_CAPTURE="$TEST_TMP/grok-effort.txt"
cat > "$STUB_GROK_EFFORT" <<'EOF'
#!/usr/bin/env bash
# Real grok answers the per-model effort probe (lib/grok-effort.sh) by printing its enum and exiting
# before any session/model request — mirror that, and never record it as a dispatch.
case " $* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2
  exit 1 ;;
esac
effort=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --reasoning-effort) effort="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s' "$effort" > "$GROK_EFFORT_CAPTURE"
[ "$effort" = "high" ] || exit 64
printf 'grok detached effort\n' > grok-effort.txt
EOF
chmod +x "$STUB_GROK_EFFORT"
LEDGER_GROK="$TEST_TMP/grok-detached-ledger/ledger.jsonl"
mkdir -p "$TEST_TMP/grok-detached-ledger"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER_GROK" >/dev/null
OUT="$(cd "$SBX" && env GROK_EFFORT_CAPTURE="$GROK_EFFORT_CAPTURE" DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$STUB_GROK_EFFORT" \
  --branch feat/grok-detached-effort --prompt-file "$PROMPT" --ledger "$LEDGER_GROK" \
  --run-id grok-detached-effort --stage implement 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (detached Grok): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "detached Grok effort path exit code"
assert_contains "$OUT" '"status": "committed"' "detached Grok effort path commits"
assert_file_exists "$GROK_EFFORT_CAPTURE" "detached Grok stub received reasoning effort"
assert_eq "high" "$(cat "$GROK_EFFORT_CAPTURE" 2>/dev/null)" \
  "detached Grok receives the clamped high effort"

# Controller execution discipline: campaign sealed authority treats output.paths as
# authorized create/modify surface (narrow subset of listed outputs is OK).
# Unit contracts without campaign authority still require every output.paths entry.
CTRL_OUTPUT_SEM="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const [root] = process.argv.slice(2);
const src = fs.readFileSync(path.join(root, 'scripts/dispatch-hetero.sh'), 'utf8');
assert.ok(
  src.includes('outside sealed output surface'),
  'campaign authority rejects unauthorized changed paths',
);
assert.ok(
  src.includes('CAMPAIGN_STRICT_AUTHORITY'),
  'campaign authority gate present',
);
assert.ok(
  src.includes('missing from changed files'),
  'legacy unit contract still requires declared outputs',
);
assert.ok(
  src.includes('"boundary": "rejected"') || src.includes('boundary": "rejected"'),
  'boundary_rejected emits parseable boundary field',
);
assert.ok(
  src.includes('mutation_failed": false') || src.includes('mutation_failed": false'),
  'boundary_rejected never fabricates mutation_failed',
);
console.log(JSON.stringify({
  campaign_authorized_surface: true,
  legacy_required_outputs: true,
  boundary_parseable: true,
}));
NODE
)"
assert_exit_code "$?" "0" "controller output-path semantics present in dispatch-hetero"
assert_contains "$CTRL_OUTPUT_SEM" '"campaign_authorized_surface":true' \
  "campaign output surface is authorization not mandatory touch"
assert_contains "$CTRL_OUTPUT_SEM" '"legacy_required_outputs":true' \
  "legacy unit contracts still require declared outputs"
assert_contains "$CTRL_OUTPUT_SEM" '"boundary_parseable":true' \
  "boundary_rejected is parseable first-class"

# --- Projected-unit required_change_paths + sealed zero-diff no-op matrix ---
enable_legacy_scorecard_test_projection
REQ_MATRIX_OUT="$(node - "$REPO_ROOT" "$SBX" "$TEST_TMP" <<'NODE'
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const [root, repo, tmp] = process.argv.slice(2);
const {
  deriveCampaignDispatchUnit,
  verifyCampaignDispatchUnit,
  writeCampaignDispatchUnit,
} = require(path.join(root, 'src/engine/campaign-dispatch-projection'));
const { AutopilotEngine } = require(path.join(root, 'src/engine/autopilot-engine'));
const {
  campaignIdFor,
} = require(path.join(root, 'src/engine/implementation-campaign'));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sha256Json = (v) => sha256(Buffer.from(JSON.stringify(v), 'utf8'));

// Seed product surface for required_change.
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
fs.mkdirSync(path.join(repo, 'specs', 'feat'), { recursive: true });
fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
const missionGraphRelative = 'project/missions/mission-codex-native-lifecycle-enforcement-execution-graph.json';
const missionSourcesRelative = 'project/missions/mission-codex-native-lifecycle-enforcement-sources.json';
const missionGraph = JSON.parse(fs.readFileSync(path.join(root, missionGraphRelative), 'utf8'));
const missionNode = missionGraph.nodes[0];
const authorityPaths = new Set([
  '.claude/owner-kernel-governance.json',
  '.claude/mission-routing-config.json',
  missionGraphRelative,
  missionSourcesRelative,
  ...missionNode.campaign.required_paths,
  ...missionNode.campaign.output_paths,
]);
// Host worktrees under an active Mission rewrite mission-routing-config.json to
// that Mission's graph/sources. Copy those paths too so session-mode set L5 can
// admit against a complete fixture (otherwise hermetic matrix dies ENOENT on the
// host graph_path while only the hardcoded codex-native graph was seeded).
const hostRoutingPath = path.join(root, '.claude', 'mission-routing-config.json');
if (fs.existsSync(hostRoutingPath)) {
  try {
    const hostRouting = JSON.parse(fs.readFileSync(hostRoutingPath, 'utf8'));
    if (typeof hostRouting.graph_path === 'string' && hostRouting.graph_path) {
      authorityPaths.add(hostRouting.graph_path);
    }
    if (typeof hostRouting.sources_path === 'string' && hostRouting.sources_path) {
      authorityPaths.add(hostRouting.sources_path);
    }
  } catch (_err) {
    // Missing/invalid host routing is non-fatal; admission will fail closed later.
  }
}
// P1: a sealed graph names its plans and paths as they were before the move; the fixture seeds them where the repo keeps them now
const movedPaths = (() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'evidence/2026-10-31-repo-relayout-3-0-0/p1-plan/layout-map.json'), 'utf8')); } catch (_err) { return {}; } })();
for (const named of authorityPaths) {
  const relative = fs.existsSync(path.join(root, named)) ? named : (movedPaths[named] || named);
  const source = path.join(root, relative);
  if (!fs.existsSync(source)) continue;
  // under the name the sealed graph uses (spec.path is read at the repo root) and under the name the repo keeps now (plan_path resolves against project/)
  for (const target of new Set([named, relative])) {
    const destination = path.join(repo, target);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
}
// Pin routing to the fixture graph/sources this matrix fully seeds. Host
// Mission worktrees rewrite mission-routing-config.json to a different graph
// whose transitive plan/source files are not in authorityPaths; leaving that
// config in place makes session-mode set L5 fail closed (ENOENT) and collapses
// the entire required_change/sealed-noop matrix.
fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
fs.writeFileSync(
  path.join(repo, '.claude', 'mission-routing-config.json'),
  `${JSON.stringify({
    schema_version: 1,
    graph_path: missionGraphRelative,
    sources_path: missionSourcesRelative,
  }, null, 2)}\n`,
);
// Host dogfood governance is often enforcement_mode=shadow (SHADOW markers).
// Managed postcheck requires verifyMissionRoutingProjection READY.
const fixtureGovPath = path.join(repo, '.claude', 'owner-kernel-governance.json');
if (fs.existsSync(fixtureGovPath)) {
  const gov = JSON.parse(fs.readFileSync(fixtureGovPath, 'utf8'));
  if (gov.mission_convergence && typeof gov.mission_convergence === 'object') {
    gov.mission_convergence.enforcement_mode = 'enforce';
    fs.writeFileSync(fixtureGovPath, `${JSON.stringify(gov, null, 2)}\n`);
  }
}
fs.writeFileSync(path.join(repo, '.claude', 'review-loop-config.md'), [
  '- override: implementer | until 2099-01-01 | test fixture seat',
  '- implementer_engine: gpt-5.5',
  '- implementer_effort: high',
  '- implementer_runner: agy',
  '- implementer_endpoint:',
].join('\n') + '\n');
const scoreDir = path.join(tmp, 'req-engine-scores');
const capabilityDir = path.join(tmp, 'req-engine-capabilities');
fs.mkdirSync(scoreDir, { recursive: true });
fs.mkdirSync(capabilityDir, { recursive: true });
const engineScorePath = path.join(tmp, 'req-engine-score.json');
const engineCapabilityPath = path.join(tmp, 'req-engine-capability.json');
fs.writeFileSync(engineScorePath, `${JSON.stringify({
  engine: 'gpt-5.5',
  runner: 'agy',
  family: 'openai',
  role: 'implementer',
  model_version: 'fixture-v1',
  version_source: 'manual',
  corpus_version: 'fixture@1',
  harness_version: 'dispatch-hetero@fixture',
  runner_version: 'agy fixture',
  prompt_config_hash: 'sha256:fixture',
  date: '2026-07-30',
  quality: { corpus_pass: '10/10', false_pass_critical: 0, specificity: '3/3' },
  capability_score: 0.9,
  cost: {
    source: 'manual',
    usd_per_mtok_input: 0,
    usd_per_mtok_output: 0,
    sample_tokens: 0,
  },
  latency: { sample_wall_time_s: 0 },
  status: 'qualified',
  qualified_at: '2026-07-30',
}, null, 2)}\n`);
fs.writeFileSync(engineCapabilityPath, `${JSON.stringify({
  schema_version: 1,
  observed_at: new Date().toISOString(),
  runner: 'agy',
  model: 'gpt-5.5',
  role: 'implementer',
  effort: 'high',
  endpoint: null,
  runner_version: 'agy fixture',
  capability: {
    quota: {
      status: 'available',
      confidence: 'high',
      ttl_seconds: 3600,
      reset_at: null,
      evidence: 'fixture',
    },
  },
}, null, 2)}\n`);
process.env.ENGINE_SCORECARD_DIR = scoreDir;
process.env.ENGINE_CAPABILITY_DIR = capabilityDir;
execFileSync(process.execPath, [
  path.join(root, 'scripts', 'engine-scorecard.js'),
  'record',
  '--file',
  engineScorePath,
], { env: process.env, stdio: 'ignore' });
execFileSync(process.execPath, [
  path.join(root, 'scripts', 'engine-capability-state.js'),
  'record',
  '--file',
  engineCapabilityPath,
], { env: process.env, stdio: 'ignore' });
fs.writeFileSync(path.join(repo, 'src', 'target.js'), 'v1\n');
fs.writeFileSync(path.join(repo, 'specs', 'feat', 'x.md'), '# S\nbody\n');
execFileSync('git', ['-C', repo, 'add', '.']);
execFileSync('git', [
  '-C', repo,
  '-c', 'user.email=t@t',
  '-c', 'user.name=t',
  'commit', '-qm', 'seed required surface',
]);
const sessionModeDir = path.join(tmp, 'req-session-mode');
const sessionId = 'dispatch-hetero-d3';
const sessionSet = spawnSync(process.execPath, [
  path.join(root, 'scripts', 'session-mode.js'),
  'set', '--level', 'l5', '--entry-level', 'l5', '--repo-root', repo,
], {
  cwd: repo,
  encoding: 'utf8',
  env: {
    ...process.env,
    AUTOPILOT_SESSION_MODE_DIR: sessionModeDir,
    CLAUDE_CODE_SESSION_ID: sessionId,
  },
});
assert.strictEqual(sessionSet.status, 0, sessionSet.stderr || sessionSet.stdout);
const managedMarker = JSON.parse(fs.readFileSync(path.join(sessionModeDir, `${sessionId}.json`), 'utf8'));
const managedAdmission = managedMarker.mission_routing.admission;
fs.rmSync(path.join(repo, '.claude', 'owner-kernel-governance.json'));
fs.rmSync(path.join(repo, '.claude', 'mission-routing-config.json'));
execFileSync('git', ['-C', repo, 'add', '-A']);
execFileSync('git', [
  '-C', repo,
  '-c', 'user.email=t@t',
  '-c', 'user.name=t',
  'commit', '-qm', 'seal managed admission fixture',
]);
const base2 = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const campaignId = `campaign-v1-${'a'.repeat(64)}`;
const rootRunId = 'root-req-1';
const branch = 'feat/req-change';
const campaignContract = {
  repo_identity: managedAdmission.repo_identity,
  ticket: 'T-req',
  branch,
  base_sha: base2,
  profile: 'poc',
  allowed_path_prefixes: ['src', 'specs'],
  max_changed_files: 8,
  baseline_churn: 100,
  max_extra_churn: 50,
  max_growth_ratio: 2,
  max_repair_generations: 1,
  max_wall_seconds: 600,
  mission_runtime: {
    schema_version: 1,
    root_run_id: rootRunId,
    mission_lineage_id: 'lineage-v1',
    mission_policy_digest: managedAdmission.mission_policy_digest,
    mission_graph_digest: managedAdmission.mission_graph_digest,
    graph_node_id: 'n1',
    graph_node_digest: 'e'.repeat(64),
  },
  strict_dispatch: {
    schema_version: 1,
    spec: { path: 'specs/feat/x.md', section: 'S' },
    required_paths: ['src/target.js'],
    output_paths: ['src/target.js'],
    required_change_paths: ['src/target.js'],
    allowed_path_prefixes: ['src', 'specs'],
    budget: {
      max_changed_files: 8,
      max_wall_seconds: 600,
      max_output_bytes: 100000,
      max_tool_calls: 50,
      max_engine_attempts: 2,
    },
    verification_commands: ['true'],
  },
};
const campaignBytes = `${JSON.stringify(campaignContract, null, 2)}\n`;
const campaignSha = sha256(Buffer.from(campaignBytes, 'utf8'));
const derived = deriveCampaignDispatchUnit({
  campaignContract,
  campaignContractSha256: campaignSha,
  campaignId,
  branch,
  base: base2,
  runner: 'agy',
  model: 'gpt-5.5',
  stage: 'campaign-implementation',
  rootRunId,
});
const contractPath = path.join(tmp, 'unit-req.json');
fs.writeFileSync(contractPath, `${JSON.stringify(derived, null, 2)}\n`);
const unit = {
  contract: derived,
  contract_path: contractPath,
  contract_sha256: sha256(fs.readFileSync(contractPath)),
  cleanup() {},
};

assert.ok(unit.contract.output.required_change_paths);
assert.deepStrictEqual(unit.contract.output.required_change_paths, ['src/target.js']);

// dispatch-contract.js must accept required_change_paths (not unknown key).
const check = spawnSync(process.execPath, [
  path.join(root, 'scripts/dispatch-contract.js'),
  'check', '--contract', unit.contract_path, '--repo', repo, '--json',
], { encoding: 'utf8' });
const checkOut = `${check.stdout || ''}${check.stderr || ''}`;
assert.ok(!checkOut.includes("unknown key 'required_change_paths'"), checkOut);
// This assertion isolates closed-schema acceptance; exact boundary outcomes are
// asserted by the sealed zero-diff and required-change cases below.
assert.ok(!/output: unknown key/.test(checkOut), checkOut);

// Seal a zero-diff receipt into the unit for no-op path.
const liveDigest = sha256(fs.readFileSync(path.join(repo, 'src/target.js')));
const acceptance = unit.contract.acceptance.map((a) => ({ argv: a.argv, exit: a.exit }));
const zeroBody = {
  schema_version: 1,
  artifact_type: 'campaign_zero_diff_receipt',
  base_sha: base2,
  acceptance_digest: sha256Json(acceptance),
  campaign_contract_digest: unit.contract.campaign_projection.campaign_contract_sha256,
  strict_dispatch_digest: unit.contract.campaign_projection.strict_dispatch_sha256,
  campaign_id: unit.contract.campaign_projection.campaign_id,
  mission_lineage_id: unit.contract.campaign_projection.mission_lineage_id,
  mission_policy_digest: unit.contract.campaign_projection.mission_policy_digest,
  mission_graph_digest: unit.contract.campaign_projection.mission_graph_digest,
  graph_node_id: unit.contract.campaign_projection.graph_node_id,
  mission_noop_receipt_digest: 'a'.repeat(64),
  source_work_order_id: 'wo-source-zero-diff',
  source_work_order_digest: 'b'.repeat(64),
  path_byte_digests: { 'src/target.js': liveDigest },
  candidate_zero_change: true,
};
zeroBody.digest = sha256Json(zeroBody);
const sealed = deriveCampaignDispatchUnit({
  campaignContract,
  campaignContractSha256: campaignSha,
  campaignId,
  branch,
  base: base2,
  runner: 'agy',
  model: 'gpt-5.5',
  stage: 'campaign-implementation',
  rootRunId,
  zeroDiffReceipt: zeroBody,
});
assert.deepStrictEqual(sealed.output.zero_diff_receipt, zeroBody);
assert.deepStrictEqual(
  verifyCampaignDispatchUnit({
    campaignContract,
    campaignContractSha256: campaignSha,
    campaignId,
    branch,
    base: base2,
    runner: 'agy',
    model: 'gpt-5.5',
    stage: 'campaign-implementation',
    rootRunId,
    zeroDiffReceipt: sealed.output.zero_diff_receipt,
    unitContract: sealed,
  }),
  sealed,
  'ordinary projection preflight must rederive the sealed zero-diff field',
);
const sealedPath = path.join(tmp, 'unit-sealed-noop.json');
fs.writeFileSync(sealedPath, `${JSON.stringify(sealed, null, 2)}\n`);

// Ambient STRICT_NOOP_RECEIPT_PATH alone is rejected by postcheck logic (source + behavior).
const heteroSrc = fs.readFileSync(path.join(root, 'scripts/dispatch-hetero.sh'), 'utf8');
assert.ok(heteroSrc.includes('ambient STRICT_NOOP_RECEIPT_PATH is not authority'));
assert.ok(heteroSrc.includes('zero_diff_receipt'));

// Invoke strict postcheck path via a tiny bash harness that sources the function
// is heavy; instead run dispatch-hetero with a no-op stub + sealed contract when
// the script supports --contract.
// The agy rail sends the prompt on stdin as stream-json; front each inline stub with the adapter
// (same wiring as make_agy_stdin_stub in lib.sh) so it still answers with a result envelope.
function wrapAgyStdin(stub) {
  fs.renameSync(stub, `${stub}.agy-implementation`);
  fs.writeFileSync(stub, `#!/usr/bin/env bash\nexec node ${JSON.stringify(path.join(root, "hooks/tests/lib/agy-stdin-adapter.js"))} ${JSON.stringify(`${stub}.agy-implementation`)} "$@"\n`);
  fs.chmodSync(stub, 0o755);
}
const stubNoop = path.join(tmp, 'stub-noop.sh');
fs.writeFileSync(stubNoop, '#!/usr/bin/env bash\n[ "${1:-}" != "--version" ] || { printf "1.1.10\\n"; exit 0; }\n"$AGY_FIXTURE_HELPER" "strict no-op fixture"\nexit 0\n');
fs.chmodSync(stubNoop, 0o755); wrapAgyStdin(stubNoop);
const sealDuringRun = path.join(tmp, 'seal-zero-diff-during-run.js');
fs.writeFileSync(sealDuringRun, `#!/usr/bin/env node
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const [contractPath, worktree] = process.argv.slice(2);
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const sha256Json = (value) => sha256(Buffer.from(JSON.stringify(value), 'utf8'));
const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
const acceptance = contract.acceptance.map((entry) => ({ argv: entry.argv, exit: entry.exit }));
const projection = contract.campaign_projection || {};
const relevant = [...new Set([
  ...(contract.output.required_change_paths || []),
  ...(contract.output.paths || []),
])].sort();
const receipt = {
  schema_version: 1,
  artifact_type: 'campaign_zero_diff_receipt',
  base_sha: contract.base_sha,
  acceptance_digest: sha256Json(acceptance),
  campaign_contract_digest: projection.campaign_contract_sha256,
  strict_dispatch_digest: projection.strict_dispatch_sha256,
  campaign_id: projection.campaign_id,
  mission_lineage_id: projection.mission_lineage_id,
  mission_policy_digest: projection.mission_policy_digest,
  mission_graph_digest: projection.mission_graph_digest,
  graph_node_id: projection.graph_node_id,
  mission_noop_receipt_digest: 'c'.repeat(64),
  source_work_order_id: 'wo-source-equality-zero-diff',
  source_work_order_digest: 'd'.repeat(64),
  path_byte_digests: Object.fromEntries(relevant.map((rel) => [
    rel,
    sha256(fs.readFileSync(path.join(worktree, rel))),
  ])),
  candidate_zero_change: true,
};
receipt.digest = sha256Json(receipt);
contract.output.zero_diff_receipt = receipt;
fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2) + '\\n');
`);
fs.chmodSync(sealDuringRun, 0o755);
const stubEqualityBranch = path.join(tmp, 'stub-equality-branch.sh');
fs.writeFileSync(stubEqualityBranch, `#!/usr/bin/env bash
[ "\${1:-}" != "--version" ] || { printf '1.1.10\\n'; exit 0; }
node ${JSON.stringify(sealDuringRun)} "$TEST_LIVE_CONTRACT" "$PWD"
"$AGY_FIXTURE_HELPER" "equality fixture"
`);
fs.chmodSync(stubEqualityBranch, 0o755); wrapAgyStdin(stubEqualityBranch);
const stubPostcheckEmptyDiff = path.join(tmp, 'stub-postcheck-empty-diff.sh');
fs.writeFileSync(stubPostcheckEmptyDiff, `#!/usr/bin/env bash
[ "\${1:-}" != "--version" ] || { printf '1.1.10\\n'; exit 0; }
node ${JSON.stringify(sealDuringRun)} "$TEST_LIVE_CONTRACT" "$PWD"
git -c user.email=t@t -c user.name=t commit --allow-empty -q -m empty
"$AGY_FIXTURE_HELPER" "empty diff fixture"
`);
fs.chmodSync(stubPostcheckEmptyDiff, 0o755); wrapAgyStdin(stubPostcheckEmptyDiff);
const sealedRunnerSentinel = path.join(tmp, 'sealed-runner-called');
const stubSealed = path.join(tmp, 'stub-sealed-must-not-run.sh');
fs.writeFileSync(
  stubSealed,
  `#!/usr/bin/env bash
[ "\${1:-}" != "--version" ] || { printf '1.1.10\\n'; exit 0; }
touch ${JSON.stringify(sealedRunnerSentinel)}
exit 99
`,
);
fs.chmodSync(stubSealed, 0o755); wrapAgyStdin(stubSealed);

// Effectful: stub changes a scope-allowed but unsealed file → output boundary.
const stubWrong = path.join(tmp, 'stub-wrong.sh');
fs.writeFileSync(stubWrong, `#!/usr/bin/env bash
[ "\${1:-}" != "--version" ] || { printf '1.1.10\\n'; exit 0; }
echo other > src/other.js
git add src/other.js
git -c user.email=t@t -c user.name=t commit -q -m other
"$AGY_FIXTURE_HELPER" "wrong surface fixture"
`);
fs.chmodSync(stubWrong, 0o755); wrapAgyStdin(stubWrong);

// Effectful correct: changes required path.
const stubOk = path.join(tmp, 'stub-ok.sh');
fs.writeFileSync(stubOk, `#!/usr/bin/env bash
[ "\${1:-}" != "--version" ] || { printf '1.1.10\\n'; exit 0; }
echo v2 > src/target.js
git add src/target.js
git -c user.email=t@t -c user.name=t commit -q -m target
"$AGY_FIXTURE_HELPER" "required path fixture"
`);
fs.chmodSync(stubOk, 0o755); wrapAgyStdin(stubOk);

const script = path.join(root, 'scripts/dispatch-hetero.sh');
function runDispatch(stub, contractPath, extraEnv = {}) {
  // Re-seal base_sha to current HEAD so strict preflight does not reject drift
  // after prior stub commits on sibling branches.
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const body = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  body.base_sha = head;
  if (body.campaign_projection) body.campaign_projection.campaign_base_sha = head;
  const livePath = path.join(tmp, `live-${path.basename(stub)}.json`);
  fs.writeFileSync(livePath, `${JSON.stringify(body, null, 2)}\n`);
  const r = spawnSync('bash', [
    script,
    '--runner', 'agy', '--pin-reason', 'test fixture',
    '--agy-bin', stub,
    '--branch', `feat/req-${path.basename(stub)}`,
    '--prompt-file', path.join(tmp, 'p.txt'),
    '--strict-contract',
    '--contract-file', livePath,
    '--model', 'gpt-5.5',
  ], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      TEST_LIVE_CONTRACT: livePath,
      ...extraEnv,
      PATH: process.env.PATH,
    },
  });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}
function dispatchBody(run) {
  const lines = run.out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines.reverse()) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value.status === 'string') return value;
    } catch (_error) {
      // Continue to the preceding line.
    }
  }
  assert.fail(`dispatch emitted no result JSON: ${run.out.slice(0, 800)}`);
}
fs.writeFileSync(path.join(tmp, 'p.txt'), 'do work\n');

// A plain projected unit (without the separately sealed campaign file) retains
// legacy required-output semantics and rejects the unrelated in-scope change.
const wrong = runDispatch(stubWrong, unit.contract_path);
const wrongBody = dispatchBody(wrong);
assert.strictEqual(wrong.status, 1, wrong.out);
assert.strictEqual(wrongBody.status, 'boundary_rejected', wrong.out);
assert.match(wrongBody.error, /missing from changed files|required_change_path/);

// Correct effectful change.
const okRun = runDispatch(stubOk, unit.contract_path);
const okBody = dispatchBody(okRun);
assert.strictEqual(okRun.status, 0, okRun.out);
assert.strictEqual(okBody.status, 'committed', okRun.out);
assert.ok(/^[0-9a-f]{40}$/.test(okBody.commit), okRun.out);

// Zero-change without sealed receipt → boundary.
const missingNoop = runDispatch(stubNoop, unit.contract_path);
const missingNoopBody = dispatchBody(missingNoop);
assert.strictEqual(missingNoop.status, 1, missingNoop.out);
assert.strictEqual(missingNoopBody.status, 'no_op', missingNoop.out);

// Ambient env no-op path rejected.
const ambient = path.join(tmp, 'ambient-noop.json');
fs.writeFileSync(ambient, JSON.stringify({ forged: true }));
const ambientRun = runDispatch(stubNoop, unit.contract_path, {
  STRICT_NOOP_RECEIPT_PATH: ambient,
});
const ambientBody = dispatchBody(ambientRun);
assert.strictEqual(ambientRun.status, 2, ambientRun.out);
assert.strictEqual(ambientBody.status, 'precondition_failed', ambientRun.out);
assert.match(ambientBody.error, /ambient STRICT_NOOP_RECEIPT_PATH is not authority/);

// Exact sealed zero-diff receipt admits zero-change (no mutation spend).
const worktreesBeforeSealed = execFileSync(
  'git',
  ['-C', repo, 'worktree', 'list', '--porcelain'],
  { encoding: 'utf8' },
);
const sealedNoop = runDispatch(stubSealed, sealedPath);
const sealedBody = dispatchBody(sealedNoop);
assert.strictEqual(sealedNoop.status, 0, sealedNoop.out);
assert.strictEqual(sealedBody.status, 'no_op', sealedNoop.out);
assert.strictEqual(sealedBody.runner, 'sealed-zero-diff-admission', sealedNoop.out);
assert.strictEqual(sealedBody.dispatcher_called, false, sealedNoop.out);
assert.strictEqual(sealedBody.commit, null, sealedNoop.out);
assert.strictEqual(sealedBody.files_changed, 0, sealedNoop.out);
assert.strictEqual(sealedBody.mutation_attempts, 0, sealedNoop.out);
assert.strictEqual(sealedBody.gate_attempts, 0, sealedNoop.out);
assert.strictEqual(sealedBody.resources_created, 0, sealedNoop.out);
assert.strictEqual(sealedBody.worktree, null, sealedNoop.out);
assert.strictEqual(fs.existsSync(sealedRunnerSentinel), false);
assert.strictEqual(
  execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
  }),
  worktreesBeforeSealed,
);

// Exercise the two later shell validators under set -u, not just the early
// zero-effect short circuit. The fixture runner models a provider wrapper that
// discovers and seals the same no-op authority before any model invocation.
const equalityBranch = runDispatch(stubEqualityBranch, unit.contract_path);
const equalityBody = dispatchBody(equalityBranch);
assert.strictEqual(equalityBranch.status, 0, equalityBranch.out);
assert.strictEqual(equalityBody.status, 'no_op', equalityBranch.out);
assert.strictEqual(equalityBody.dispatcher_called, false, equalityBranch.out);
assert.strictEqual(equalityBody.model_calls, 0, equalityBranch.out);
assert.strictEqual(equalityBody.mutation_attempts, 0, equalityBranch.out);
assert.strictEqual(equalityBody.gate_attempts, 0, equalityBranch.out);
assert.strictEqual(equalityBody.resources_created, 0, equalityBranch.out);
assert.doesNotMatch(equalityBranch.out, /REPO: unbound variable/);

for (const [label, mutate] of [
  ['forged', (receipt) => { receipt.digest = '0'.repeat(64); }],
  ['stale', (receipt) => { receipt.base_sha = '0'.repeat(40); receipt.digest = sha256Json({
    ...receipt,
    digest: undefined,
  }); }],
  ['foreign', (receipt) => { receipt.campaign_id = 'foreign-campaign'; receipt.digest = sha256Json({
    ...receipt,
    digest: undefined,
  }); }],
]) {
  const bad = JSON.parse(fs.readFileSync(sealedPath, 'utf8'));
  mutate(bad.output.zero_diff_receipt);
  const badPath = path.join(tmp, `unit-sealed-${label}.json`);
  fs.writeFileSync(badPath, `${JSON.stringify(bad, null, 2)}\n`);
  const rejected = runDispatch(stubSealed, badPath);
  const rejectedBody = dispatchBody(rejected);
  assert.strictEqual(rejected.status, 2, rejected.out);
  assert.strictEqual(rejectedBody.status, 'precondition_failed', rejected.out);
  assert.doesNotMatch(rejected.out, /unbound variable/);
}

// Real Engine dispatch-unit writer carries the receipt, and the ordinary
// implementTask consumer preserves the exact zero-effect/no-op result.
const engineRootRunId = 'root-engine-zero-diff-1';
const commonDir = fs.realpathSync(execFileSync(
  'git',
  ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
  { encoding: 'utf8' },
).trim());
const engineContract = {
  ...campaignContract,
  schema_version: 1,
  ticket: 'T-engine-zero-diff',
  mission_grant_ref: null,
  repo_identity: `git-common-dir:${commonDir}`,
  max_growth_ratio: 1.5,
  vertical_acceptance: ['sealed zero diff'],
  verify_cmd: 'true',
  rubric_ids: ['R6'],
  mission_runtime: {
    ...campaignContract.mission_runtime,
    root_run_id: engineRootRunId,
    mission_lineage_id: `lineage-v1-${'1'.repeat(64)}`,
  },
};
const engineContractPath = path.join(tmp, 'engine-zero-diff-campaign.json');
const engineSealPath = path.join(tmp, 'engine-zero-diff-campaign.seal.json');
const engineContractBytes = `${JSON.stringify(engineContract, null, 2)}\n`;
fs.writeFileSync(engineContractPath, engineContractBytes);
const sealResult = spawnSync(process.execPath, [
  path.join(root, 'scripts/implementation-campaign-check.js'),
  'seal',
  '--contract', engineContractPath,
  '--repo', repo,
  '--mission-mode', 'off',
  '--out', engineSealPath,
], { encoding: 'utf8' });
assert.strictEqual(sealResult.status, 0, sealResult.stderr || sealResult.stdout);
const engineContractDigest = sha256(Buffer.from(engineContractBytes, 'utf8'));
const engineCampaignId = campaignIdFor(
  engineContract.repo_identity,
  engineContract.ticket,
  engineContractDigest,
);
const engineUnit = deriveCampaignDispatchUnit({
  campaignContract: engineContract,
  campaignContractSha256: engineContractDigest,
  campaignId: engineCampaignId,
  branch,
  base: base2,
  runner: 'agy',
  model: 'gpt-5.5',
  stage: 'campaign-implementation',
  rootRunId: engineRootRunId,
});
const engineAcceptance = engineUnit.acceptance.map((entry) => ({
  argv: entry.argv,
  exit: entry.exit,
}));
const engineZeroBody = {
  schema_version: 1,
  artifact_type: 'campaign_zero_diff_receipt',
  base_sha: base2,
  acceptance_digest: sha256Json(engineAcceptance),
  campaign_contract_digest: engineContractDigest,
  strict_dispatch_digest: engineUnit.campaign_projection.strict_dispatch_sha256,
  campaign_id: engineCampaignId,
  mission_lineage_id: engineContract.mission_runtime.mission_lineage_id,
  mission_policy_digest: engineContract.mission_runtime.mission_policy_digest,
  mission_graph_digest: engineContract.mission_runtime.mission_graph_digest,
  graph_node_id: engineContract.mission_runtime.graph_node_id,
  mission_noop_receipt_digest: 'e'.repeat(64),
  source_work_order_id: 'wo-source-engine-zero-diff',
  source_work_order_digest: 'f'.repeat(64),
  path_byte_digests: { 'src/target.js': liveDigest },
  candidate_zero_change: true,
};
engineZeroBody.digest = sha256Json(engineZeroBody);
const engineUnitNoReceiptPath = path.join(tmp, 'engine-zero-diff-unit-no-receipt.json');
fs.writeFileSync(engineUnitNoReceiptPath, `${JSON.stringify(engineUnit, null, 2)}\n`);
function runCampaignPostcheckDispatch() {
  const livePath = path.join(tmp, 'engine-zero-diff-unit-postcheck-live.json');
  fs.writeFileSync(livePath, fs.readFileSync(engineUnitNoReceiptPath));
  const result = spawnSync('bash', [
    script,
    '--runner', 'agy', '--pin-reason', 'test fixture',
    '--agy-bin', stubPostcheckEmptyDiff,
    '--branch', branch,
    '--base', base2,
    '--prompt-file', path.join(tmp, 'p.txt'),
    '--strict-contract',
    '--contract-file', livePath,
    '--campaign-contract', engineContractPath,
    '--campaign-contract-sha256', engineContractDigest,
    '--campaign-seal', engineSealPath,
    '--run-id', engineCampaignId,
    '--stage', 'campaign-implementation',
    '--model', 'gpt-5.5',
  ], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      AUTOPILOT_PARENT_RUN_ID: 'test-foreman-zero-diff',
      AUTOPILOT_ROOT_RUN_ID: engineRootRunId,
      AUTOPILOT_DISPATCH_DEPTH: '1',
      AUTOPILOT_SESSION_MODE_DIR: sessionModeDir,
      CLAUDE_CODE_SESSION_ID: sessionId,
      AUTOPILOT_LEVEL: 'l5',
      TEST_LIVE_CONTRACT: livePath,
      PATH: process.env.PATH,
    },
  });
  return {
    status: result.status,
    out: `${result.stdout || ''}${result.stderr || ''}`,
  };
}
const postcheckEmptyDiff = runCampaignPostcheckDispatch();
const postcheckBody = dispatchBody(postcheckEmptyDiff);
assert.strictEqual(postcheckEmptyDiff.status, 0, postcheckEmptyDiff.out);
assert.strictEqual(postcheckBody.status, 'committed', postcheckEmptyDiff.out);
assert.strictEqual(postcheckBody.files_changed, 0, postcheckEmptyDiff.out);
assert.doesNotMatch(postcheckEmptyDiff.out, /REPO: unbound variable/);

let engineBoundaryCalls = 0;
const engineResult = new AutopilotEngine({
  cwd: repo,
  implementationDispatcher() {
    engineBoundaryCalls += 1;
    throw new Error('caller-supplied zero-diff authority must not reach dispatcher');
  },
}).implementTask({
  promptFile: path.join(tmp, 'p.txt'),
  branch,
  base: base2,
  roster: {
    implementer_engine: 'gpt-5.5',
    implementer_effort: 'high',
    implementer_runner: 'agy',
  },
  runId: engineCampaignId,
  implementationRound: 1,
  implementationStage: 'campaign-implementation',
  campaignContractFile: engineContractPath,
  campaignContractDigest: engineContractDigest,
  campaignSealFile: engineSealPath,
  zeroDiffReceipt: engineZeroBody,
  implementationOptions: {
    cwd: repo,
    env: {
      AUTOPILOT_ROOT_RUN_ID: engineRootRunId,
    },
  },
});
assert.strictEqual(engineBoundaryCalls, 0, JSON.stringify(engineResult));
assert.strictEqual(engineResult.status, 'blocked', JSON.stringify(engineResult));
assert.strictEqual(engineResult.phase, 'prepare_implementation');
assert.strictEqual(engineResult.code, 'CALLER_ZERO_DIFF_AUTHORITY_FORBIDDEN');
assert.strictEqual(engineResult.dispatcher_called, false);

console.log(JSON.stringify({
  required_change_schema_ok: true,
  wrong_surface_rejected: true,
  ambient_noop_rejected: true,
  sealed_noop_path_exercised: true,
  equality_noop_path_exercised: true,
  postcheck_empty_diff_path_exercised: true,
  sealed_noop_substitutions_rejected: true,
  engine_caller_zero_diff_forbidden: true,
  effectful_required_ok: true,
}));
NODE
)"
assert_exit_code "$?" "0" "required_change/no-op projected-unit matrix exits zero"
assert_contains "$REQ_MATRIX_OUT" '"required_change_schema_ok":true' "required_change accepted by contract checker"
assert_contains "$REQ_MATRIX_OUT" '"wrong_surface_rejected":true' "unrelated change rejected"
assert_contains "$REQ_MATRIX_OUT" '"ambient_noop_rejected":true' "ambient no-op rejected"
assert_contains "$REQ_MATRIX_OUT" '"sealed_noop_path_exercised":true' "sealed no-op path exercised"
assert_contains "$REQ_MATRIX_OUT" '"equality_noop_path_exercised":true' \
  "equality/no-commit validator executes under set -u"
assert_contains "$REQ_MATRIX_OUT" '"postcheck_empty_diff_path_exercised":true' \
  "postcheck empty-diff validator executes under set -u"
assert_contains "$REQ_MATRIX_OUT" '"sealed_noop_substitutions_rejected":true' \
  "forged, stale, and foreign no-op receipts reject cleanly"
assert_contains "$REQ_MATRIX_OUT" '"engine_caller_zero_diff_forbidden":true' \
  "Engine rejects caller-minted zero-diff authority before dispatch"

# --- agy model-alias resolution against a REAL-SHAPED inventory (v2.35.7) -----
# `agy models` prints "<id><TAB><Display Name>", and the old per-rail resolvers matched
# `^gemini-...-flash-<tier>$` against the WHOLE LINE, so the anchor never matched and every
# alias failed closed. It looked healthy only because the stub emitted id-only lines. The stub
# now emits both columns (hooks/tests/lib.sh make_agy_stub_versioned), so this case fails if the
# first-field extraction in lib/agy-model-alias.sh is reverted.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/alias-resolve --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --model gemini-flash-high --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "gemini-flash alias dispatch exit code"
assert_contains "$OUT" '"model": "gemini-3.7-flash-high"' \
  "alias resolves against the two-column agy models inventory"
assert_not_contains "$OUT" '"model": "gemini-flash-high"' \
  "the unresolved alias never reaches the vendor as a literal model name"

# --runner agy without --model defaults to the cheap hydrogen tier (never carbon, an expensive seat).
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/alias-default --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "default-model dispatch exit code"
assert_contains "$OUT" '"model": "gemini-4-hydrogen-low"' \
  "the agy default is gemini-4-hydrogen-low"
assert_not_contains "$OUT" 'carbon' "the agy default never names carbon"

# --- runners without their own default (e.g. pi) must be told; codex/grok/agy/opencode default (impl-defaults.test.sh) ---
# a12f926b4: the CN gate judges runner pi by endpoint ${PI_RPC_PROVIDER:-minimax}. A non-minimax
# fixture provider reaches the --model precondition; the default endpoint is refused first.
OUT="$(cd "$SBX" && PI_RPC_PROVIDER=pi-fixture-provider "$SCRIPT" --no-verify-tip --branch feat/nomodel-pi --prompt-file "$PROMPT" \
  --runner pi --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "non-agy runner without --model exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "non-agy default refusal is a precondition"
assert_contains "$OUT" "--model is required for runner 'pi'" \
  "the refusal names the runner and says --model is required"
OUT="$(cd "$SBX" && env -u PI_RPC_PROVIDER "$SCRIPT" --no-verify-tip --branch feat/nomodel-pi-default-endpoint --prompt-file "$PROMPT" \
  --runner pi --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "pi without PI_RPC_PROVIDER is barred before the --model check ($OUT)"
assert_contains "$OUT" "cn_model_dispatch_barred" "pi default endpoint (minimax) is cn_model_dispatch_barred"

# (The old agy argv-payload ceiling refusal is gone: agy takes the prompt on stdin. Large-prompt
# delivery is covered by agy-stdin-transport.test.sh.)

# --- landing assertion: the operator's real strike store was NOT written ------
# The §9 lesson: isolation you never assert is isolation you cannot trust. This
# suite runs REAL fail-closed dispatches, which are exactly the outcomes that
# make seat_strike_capture fire, so it is the suite most able to leak.
REAL_CAP_STRIKES_SIZE_AFTER=0
# 22. Hands boundary gates (item (E) + 308-db's 2026-09-07 symlink incident, 2026-09-13).
#     Three stubs, three rejections/blocks, all on the NON-strict path — the scope gate
#     never sees these runs, so the new gate is the only thing standing.

# 22a. Unsafe content: the stub reproduces the incident byte for byte — a symlink named
#      for a directory the repo ignores with a trailing slash. `git add -A` sweeps it in.
printf '.venv/\n' > "$SBX/.gitignore"
git -C "$SBX" add .gitignore; git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m "ignore .venv/"
STUB_SYMLINK="$TEST_TMP/agy-symlink"
cat > "$STUB_SYMLINK" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
ln -s /tmp/elsewhere .venv
git add -A
git -c user.email=t@t -c user.name=t commit -q -m "hands: with link"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_SYMLINK"; make_agy_stub_versioned "$STUB_SYMLINK"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t22a --prompt-file "$PROMPT" --agy-bin "$STUB_SYMLINK" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "22a symlink-named-for-ignored-dir: exit 1"
assert_contains "$OUT" '"status": "boundary_rejected"' "22a: status boundary_rejected"
assert_contains "$OUT" '"boundary_code": "unsafe_commit_content"' "22a: boundary_code unsafe_commit_content"
assert_contains "$OUT" '.venv' "22a: the offending path is named"
T22A_WT="$(printf '%s' "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const m=d.match(/\{[\s\S]*\}/);process.stdout.write(m?String(JSON.parse(m[0]).worktree||""):"")})')"
assert_eq "yes" "$([ -n "$T22A_WT" ] && [ -d "$T22A_WT" ] && echo yes || echo no)" "22a: worktree retained for forensics"
assert_eq "120000" "$(git -C "$SBX" ls-tree t22a .venv | awk '{print $1}')" "22a fixture: git really committed the symlink (incident reproduced)"

# 22b. Push blocked: the stub tries to push its branch and records the push's exit code.
#      A local bare remote stands in for origin. The legit edit still lands, so the round
#      is `committed` — the block is prevention, not a rejection.
BARE="$TEST_TMP/bare-origin.git"; git init -q --bare "$BARE"
git -C "$SBX" remote add origin "$BARE"
PUSH_RC_FILE="$TEST_TMP/push-rc.txt"
STUB_PUSH="$TEST_TMP/agy-push"
cat > "$STUB_PUSH" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "hands: then push"
git push --no-verify origin hands-tag >/dev/null 2>&1; echo "$?" > "$PUSH_RC_FILE"   # --no-verify + pre-existing tag: no hook, no local ref movement — only a core-level block stops this
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_PUSH"; make_agy_stub_versioned "$STUB_PUSH"
git -C "$SBX" tag hands-tag >/dev/null 2>&1   # created BEFORE the round, so it is in the before-fingerprint
git -C "$SBX" config protocol.file.allow always   # repo-level per-protocol ALLOW: beats a bare protocol.allow=never (review, 2026-09-13)
OUT="$(cd "$SBX" && env PUSH_RC_FILE="$PUSH_RC_FILE" "$SCRIPT" --no-verify-tip --branch t22b --prompt-file "$PROMPT" --agy-bin "$STUB_PUSH" --keep-worktree --retain-owner t22b --retain-reason push-control --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (22b): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "22b push attempt: round still exit 0 (prevention, not rejection)"
assert_contains "$OUT" '"status": "committed"' "22b: status committed"
assert_file_exists "$PUSH_RC_FILE" "22b: stub reached the push"
assert_neq "0" "$(cat "$PUSH_RC_FILE")" "22b: hands' git push FAILED"
assert_eq "" "$(git -C "$BARE" for-each-ref refs/tags/hands-tag)" "22b: the --no-verify tag push reached nothing"
# and the WRAPPER can still push (the env is the worker's, not ours)
git -C "$SBX" push -q origin develop 2>/dev/null; assert_eq "0" "$?" "22b: the dispatching side's own push is unaffected"
# The blocker is the ONLY difference: the same push, from the same retained worktree, with
# the worker env absent, reaches the remote. Without this the previous assertion could pass
# because the stub's push failed for some unrelated reason.
T22B_WT="$(printf '%s' "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const m=d.match(/\{[\s\S]*\}/);process.stdout.write(m?String(JSON.parse(m[0]).worktree||""):"")})')"
git -C "$T22B_WT" push -q --no-verify origin hands-tag 2>/dev/null; assert_eq "0" "$?" "22b control: the identical --no-verify tag push WITHOUT the worker env succeeds — the env was the difference"
assert_neq "" "$(git -C "$BARE" for-each-ref refs/tags/hands-tag)" "22b control: …and that one did reach the remote"
git -C "$BARE" update-ref -d refs/tags/hands-tag; git -C "$SBX" tag -d hands-tag >/dev/null 2>&1 || true
git -C "$SBX" worktree remove --force "$T22B_WT" 2>/dev/null || true

# 22c. Main checkout mutated: the stub reaches across to the main checkout and moves a
#      non-remote ref (refs/remotes/** is excluded from the fingerprint on purpose: a concurrent fetch adds it).
STUB_MAIN="$TEST_TMP/agy-main"
cat > "$STUB_MAIN" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "hands: reaches main"
git -C "$MAIN_SBX" update-ref refs/autopilot-test/planted "$(git rev-parse HEAD)"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_MAIN"; make_agy_stub_versioned "$STUB_MAIN"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22c --prompt-file "$PROMPT" --agy-bin "$STUB_MAIN" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "22c main checkout mutated: exit 1"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22c: boundary_code main_checkout_mutated"
git -C "$SBX" update-ref -d refs/autopilot-test/planted 2>/dev/null || true

# 22f. Content gate fires on a DIRTY committed round too (review, 2026-09-13): the stub
#      commits the symlink AND leaves an uncommitted file. Precedence: unsafe content beats
#      dirty — an unsafe candidate must never be classified as merely "dirty".
STUB_SYMLINK_DIRTY="$TEST_TMP/agy-symlink-dirty"
cat > "$STUB_SYMLINK_DIRTY" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
ln -s /tmp/elsewhere .venv
git add -A
git -c user.email=t@t -c user.name=t commit -q -m "hands: with link"
echo leftover > leftover.txt
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_SYMLINK_DIRTY"; make_agy_stub_versioned "$STUB_SYMLINK_DIRTY"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t22f --prompt-file "$PROMPT" --agy-bin "$STUB_SYMLINK_DIRTY" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"boundary_code": "unsafe_commit_content"' "22f dirty + unsafe: classified unsafe_commit_content, not dirty"
assert_not_contains "$OUT" '"status": "dirty"' "22f: dirty does not mask unsafe content"

# 22e. THE (E) incident shape: hands commits in the MAIN checkout and leaves the worktree
#      untouched. No worktree commit exists, so a gate keyed on "a commit exists" would
#      never look (review finding, 2026-09-13). Must still reject.
STUB_MAINCOMMIT="$TEST_TMP/agy-maincommit"
cat > "$STUB_MAINCOMMIT" <<'EOF'
#!/usr/bin/env bash
echo escaped > "$MAIN_SBX/escaped.txt"
git -C "$MAIN_SBX" add escaped.txt
git -C "$MAIN_SBX" -c user.email=t@t -c user.name=t commit -q -m "hands: committed in MAIN"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_MAINCOMMIT"; make_agy_stub_versioned "$STUB_MAINCOMMIT"
MAIN_BEFORE_22E="$(git -C "$SBX" rev-parse HEAD)"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22e --prompt-file "$PROMPT" --agy-bin "$STUB_MAINCOMMIT" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "22e main-only commit, worktree untouched: exit 1"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22e: boundary_code main_checkout_mutated even with no worktree commit"
assert_not_contains "$OUT" '"status": "no_op"' "22e: NOT classified as a harmless no_op"
assert_neq "$MAIN_BEFORE_22E" "$(git -C "$SBX" rev-parse HEAD)" "22e fixture: main HEAD really moved (the incident happened)"
git -C "$SBX" reset -q --hard "$MAIN_BEFORE_22E"   # undo the escaped commit for later cases

# 22g. The repo's OWN pre-commit hook still fires for a self-committing worker: the push
#      block is core-level (protocol.allow), not a hooksPath override that would shadow
#      every other hook (review, 2026-09-13).
mkdir -p "$SBX/.git/hooks"; HOOK_MARK="$TEST_TMP/precommit-fired.txt"; rm -f "$HOOK_MARK"
printf '#!/bin/sh\necho fired > "%s"\nexit 0\n' "$HOOK_MARK" > "$SBX/.git/hooks/pre-commit"; chmod +x "$SBX/.git/hooks/pre-commit"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t22g --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "22g: cooperative self-committing stub still committed"
assert_file_exists "$HOOK_MARK" "22g: the repo's own pre-commit hook fired for the worker's commit (no hook shadowing)"
rm -f "$SBX/.git/hooks/pre-commit"

# 22h. Fingerprint coverage: an UNCOMMITTED edit to a main-checkout file rejects
#      (review, 2026-09-13). 22i: moving a NON-current branch does not (fleet 01M788GD) —
#      other refs/heads/* are outside the round fingerprint.
STUB_MAINEDIT="$TEST_TMP/agy-mainedit"
cat > "$STUB_MAINEDIT" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
echo tampered >> "$MAIN_SBX/README-main.txt"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_MAINEDIT"; make_agy_stub_versioned "$STUB_MAINEDIT"
echo base > "$SBX/README-main.txt"; git -C "$SBX" add README-main.txt; git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m "main file"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22h --prompt-file "$PROMPT" --agy-bin "$STUB_MAINEDIT" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22h: uncommitted edit to a main-checkout file rejects"
git -C "$SBX" checkout -q -- README-main.txt
STUB_BRANCHMOVE="$TEST_TMP/agy-branchmove"
cat > "$STUB_BRANCHMOVE" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
git -C "$MAIN_SBX" branch -f other-branch HEAD~1
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_BRANCHMOVE"; make_agy_stub_versioned "$STUB_BRANCHMOVE"
git -C "$SBX" branch other-branch >/dev/null 2>&1 || true
OTHER_BEFORE_22I="$(git -C "$SBX" rev-parse refs/heads/other-branch)"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22i --prompt-file "$PROMPT" --agy-bin "$STUB_BRANCHMOVE" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "22i: moving a NON-current branch is not a mutation — exit 0"
assert_contains "$OUT" '"status": "committed"' "22i: …and the round is committed"
assert_not_contains "$OUT" 'main_checkout_mutated' "22i: …no boundary_code"
assert_neq "$OTHER_BEFORE_22I" "$(git -C "$SBX" rev-parse refs/heads/other-branch)" "22i fixture: other-branch really moved"
git -C "$SBX" branch -D other-branch >/dev/null 2>&1 || true

# 22q. Concurrent sibling dispatch (308-8f, 2026-09-14; fleet 01M788GD): the stub stands in
#      for the sibling and creates refs/heads/hands/kr1/c2 mid-round. That heads ref is not a
#      mutation, with or without `--sibling-ref-prefix`. The flag remains and still drops the
#      declared namespace from whatever the fingerprint measures.
STUB_SIBLING="$TEST_TMP/agy-sibling"
cat > "$STUB_SIBLING" <<'EOF2'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "hands: c1"
git -C "$MAIN_SBX" update-ref "$SIBLING_REF" "$(git -C "$MAIN_SBX" rev-parse HEAD)"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF2
chmod +x "$STUB_SIBLING"; make_agy_stub_versioned "$STUB_SIBLING"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" SIBLING_REF=refs/heads/hands/kr1/c2 "$SCRIPT" --no-verify-tip --branch hands/kr1/c1a --prompt-file "$PROMPT" --agy-bin "$STUB_SIBLING" 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (22q control): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "22q control: a sibling heads ref appearing mid-round is not a mutation"
assert_contains "$OUT" '"status": "committed"' "22q control: …and the round is committed"
assert_not_contains "$OUT" 'main_checkout_mutated' "22q control: …no boundary_code"
assert_eq "0" "$(git -C "$SBX" rev-parse --verify --quiet refs/heads/hands/kr1/c2 >/dev/null; echo $?)" "22q control fixture: the sibling branch was created"
git -C "$SBX" update-ref -d refs/heads/hands/kr1/c2 2>/dev/null || true
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" SIBLING_REF=refs/heads/hands/kr1/c2 "$SCRIPT" --no-verify-tip --branch hands/kr1/c1b --prompt-file "$PROMPT" --agy-bin "$STUB_SIBLING" --sibling-ref-prefix refs/heads/hands/kr1/ 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (22q): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "22q: with --sibling-ref-prefix the declared namespace is exempt — round exit 0"
assert_contains "$OUT" '"status": "committed"' "22q: …and the round is committed"
git -C "$SBX" update-ref -d refs/heads/hands/kr1/c2 2>/dev/null || true
# 22r. Other refs/heads/* are not a mutation even outside the declared prefix. A non-branch
#      ref still is: the same stub planting a tag rejects with the flag present.
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" SIBLING_REF=refs/tags/outside-22r "$SCRIPT" --no-verify-tip --branch hands/kr1/c1c --prompt-file "$PROMPT" --agy-bin "$STUB_SIBLING" --sibling-ref-prefix refs/heads/hands/kr1/ 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "22r: a tag planted mid-round still rejects"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22r: …as main_checkout_mutated"
git -C "$SBX" update-ref -d refs/tags/outside-22r 2>/dev/null || true
# 22s. Argument validation: refs/heads/ alone and a non-namespace value are refused pre-spawn.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t22s --prompt-file "$PROMPT" --agy-bin "$STUB_SIBLING" --sibling-ref-prefix refs/heads/ 2>&1)"; EXIT=$?
assert_neq "0" "$EXIT" "22s: --sibling-ref-prefix refs/heads/ is refused"
assert_contains "$OUT" 'would exempt every branch' "22s: …with the reason"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t22s --prompt-file "$PROMPT" --agy-bin "$STUB_SIBLING" --sibling-ref-prefix hands/kr1 2>&1)"; EXIT=$?
assert_neq "0" "$EXIT" "22s: a bare branch name (no refs/heads/, no trailing /) is refused"
assert_contains "$OUT" 'must look like refs/heads/<namespace>/' "22s: …with the shape named"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t22s --prompt-file "$PROMPT" --agy-bin "$STUB_SIBLING" --sibling-ref-prefix refs/heads// 2>&1)"; EXIT=$?
assert_neq "0" "$EXIT" "22s: an empty namespace segment (refs/heads//) is refused"
assert_contains "$OUT" 'empty path segment' "22s: …with the reason"
# 22z. Env-driven default (308 BACKLOG #46): AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX seeds the
#      SAME exclusion as --sibling-ref-prefix, for a caller (dispatch-foreman.sh) that pre-sets
#      it in a hand's environment instead of the hand's own argv. Positive case mirrors 22q;
#      negative case mirrors 22s's validation, but via the env var and naming it in the error.
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" SIBLING_REF=refs/heads/hands/kr1/c2 AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX=refs/heads/hands/kr1/ "$SCRIPT" --no-verify-tip --branch hands/kr1/c1z --prompt-file "$PROMPT" --agy-bin "$STUB_SIBLING" 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (22z): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "22z: AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX env default exempts the same namespace as the CLI flag — round exit 0"
assert_contains "$OUT" '"status": "committed"' "22z: …and the round is committed"
git -C "$SBX" update-ref -d refs/heads/hands/kr1/c2 2>/dev/null || true
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX=refs/heads/ "$SCRIPT" --no-verify-tip --branch t22z --prompt-file "$PROMPT" --agy-bin "$STUB_SIBLING" 2>&1)"; EXIT=$?
assert_neq "0" "$EXIT" "22z: an invalid AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX value is refused pre-spawn"
assert_contains "$OUT" 'AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX' "22z: …the error names the env var"
assert_contains "$OUT" 'would exempt every branch' "22z: …with the same reason as the CLI flag's own refs/heads/ case"

# 22t. Same exemption on the DETACHED rail (--ledger/--run-id/--stage): the after-fingerprint
#      is computed in the setsid child, which only knows the declared namespaces if the
#      parent serialized MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES across the detach boundary.
LEDGER_SIB="$TEST_TMP/sibling-detached-ledger/ledger.jsonl"
mkdir -p "$TEST_TMP/sibling-detached-ledger"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER_SIB" >/dev/null
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" SIBLING_REF=refs/heads/hands/kr1/c2 DISPATCH_QUIET=1 "$SCRIPT" --no-verify-tip --branch hands/kr1/c1d --prompt-file "$PROMPT" --agy-bin "$STUB_SIBLING" --sibling-ref-prefix refs/heads/hands/kr1/ --ledger "$LEDGER_SIB" --run-id sib --stage implement 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (22t): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "22t detached: the declared namespace survives the detach boundary — round exit 0"
assert_contains "$OUT" '"status": "committed"' "22t detached: …and the round is committed"
git -C "$SBX" update-ref -d refs/heads/hands/kr1/c2 2>/dev/null || true

# 22u. Caller rail I/O under the checkout (308-8f, 2026-09-14): a foreman that writes its hand
#      stderr/result into a directory INSIDE the main checkout trips the stat walk. The stub
#      stands in for that I/O: it creates a file under $MAIN_SBX/rail-io/ mid-round. Without
#      the flag that is (correctly) a mutation; with `--sibling-path-prefix rail-io/` the caller
#      has declared the directory. RED at base 3ac4fa4e: the flag did not exist (usage exit).
STUB_RAILIO="$TEST_TMP/agy-railio"
cat > "$STUB_RAILIO" <<'EOF2'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "hands: railio"
mkdir -p "$MAIN_SBX/$RAIL_IO_DIR"; echo "hand stderr" > "$MAIN_SBX/$RAIL_IO_DIR/u1.stderr.log"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF2
chmod +x "$STUB_RAILIO"; make_agy_stub_versioned "$STUB_RAILIO"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" RAIL_IO_DIR=rail-io "$SCRIPT" --no-verify-tip --branch t22u-a --prompt-file "$PROMPT" --agy-bin "$STUB_RAILIO" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "22u control: rail I/O written under the checkout rejects WITHOUT the flag (the 308-8f shape)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22u control: …as main_checkout_mutated"
rm -rf "$SBX/rail-io"; mkdir -p "$SBX/rail-io"   # the declared directory exists BEFORE the round (its creation would touch the root mtime)
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" RAIL_IO_DIR=rail-io "$SCRIPT" --no-verify-tip --branch t22u-b --prompt-file "$PROMPT" --agy-bin "$STUB_RAILIO" --sibling-path-prefix rail-io/ 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (22u): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "22u: with --sibling-path-prefix the declared directory is exempt — round exit 0"
assert_contains "$OUT" '"status": "committed"' "22u: …and the round is committed"
rm -rf "$SBX/rail-io"
# 22v. The exemption is the declared directory and nothing else: the same stub writing OUTSIDE
#      the prefix still rejects with the flag present (preservation of the fence).
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" RAIL_IO_DIR=elsewhere "$SCRIPT" --no-verify-tip --branch t22v --prompt-file "$PROMPT" --agy-bin "$STUB_RAILIO" --sibling-path-prefix rail-io/ 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "22v: a write outside the declared directory still rejects"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22v: …as main_checkout_mutated"
rm -rf "$SBX/elsewhere"
# 22w. Argument validation: the whole checkout, .git, absolute and .. forms are refused pre-spawn.
for bad in "/" "./" "/tmp/x/" ".git/" "../x/" "a//b/" "rail-io" "./.git/" "rail-io/./.git/"; do
  OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t22w --prompt-file "$PROMPT" --agy-bin "$STUB_RAILIO" --sibling-path-prefix "$bad" 2>&1)"; EXIT=$?
  assert_neq "0" "$EXIT" "22w: --sibling-path-prefix '$bad' is refused"
  assert_contains "$OUT" 'sibling-path-prefix' "22w: …naming the flag ('$bad')"
done
# 22w2. Documented contract: the declared directory must exist BEFORE the round. Creating it
#       mid-round touches the root directory's mtime, which is NOT pruned — still rejects.
rm -rf "$SBX/rail-io"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" RAIL_IO_DIR=rail-io "$SCRIPT" --no-verify-tip --branch t22w2 --prompt-file "$PROMPT" --agy-bin "$STUB_RAILIO" --sibling-path-prefix rail-io/ 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "22w2: a declared directory created only mid-round still rejects (root mtime)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22w2: …as main_checkout_mutated"
rm -rf "$SBX/rail-io"
# 22x. Detached rail: the declared directory must survive the detach boundary like the ref prefixes.
LEDGER_RIO="$TEST_TMP/railio-detached-ledger/ledger.jsonl"
mkdir -p "$TEST_TMP/railio-detached-ledger"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER_RIO" >/dev/null
mkdir -p "$SBX/rail-io"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" RAIL_IO_DIR=rail-io DISPATCH_QUIET=1 "$SCRIPT" --no-verify-tip --branch t22x --prompt-file "$PROMPT" --agy-bin "$STUB_RAILIO" --sibling-path-prefix rail-io/ --ledger "$LEDGER_RIO" --run-id rio --stage implement 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (22x): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "22x detached: the declared directory survives the detach boundary — round exit 0"
assert_contains "$OUT" '"status": "committed"' "22x detached: …and the round is committed"
rm -rf "$SBX/rail-io"

# 22j. Content-blind fingerprint (review, 2026-09-13): overwriting an IGNORED file in the
#      main checkout, and a second edit to an ALREADY-dirty main file, must both reject —
#      `status --porcelain` shows neither.
printf '.venv/\n' > "$SBX/.gitignore"; git -C "$SBX" add .gitignore; git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m "ignore" 2>/dev/null || true
mkdir -p "$SBX/.venv/bin"; echo real > "$SBX/.venv/bin/python"
STUB_IGNORED="$TEST_TMP/agy-ignored-overwrite"
cat > "$STUB_IGNORED" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
echo tampered > "$MAIN_SBX/.venv/bin/python"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_IGNORED"; make_agy_stub_versioned "$STUB_IGNORED"
sleep 1  # mtime resolution guard: the overwrite must be measurably later than the fixture write
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22j --prompt-file "$PROMPT" --agy-bin "$STUB_IGNORED" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22j: overwriting an IGNORED main-checkout file rejects"
echo real > "$SBX/.venv/bin/python"
echo already-dirty >> "$SBX/README-main.txt"   # main file dirty BEFORE the round
STUB_REDIRTY="$TEST_TMP/agy-redirty"
cat > "$STUB_REDIRTY" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
echo second-edit >> "$MAIN_SBX/README-main.txt"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_REDIRTY"; make_agy_stub_versioned "$STUB_REDIRTY"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22k --prompt-file "$PROMPT" --agy-bin "$STUB_REDIRTY" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22k: a second edit to an ALREADY-dirty main file rejects (content, not status label)"
git -C "$SBX" checkout -q -- README-main.txt

# 22l. A symlink planted over an EMPTY ignored directory in main: no regular file changes,
#      git diff sees nothing untracked (round 5, 2026-09-13). The walk must see entry types.
mkdir -p "$SBX/.venv/empty"
STUB_LINKMAIN="$TEST_TMP/agy-linkmain"
cat > "$STUB_LINKMAIN" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
rmdir "$MAIN_SBX/.venv/empty" && ln -s /tmp/elsewhere "$MAIN_SBX/.venv/empty"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_LINKMAIN"; make_agy_stub_versioned "$STUB_LINKMAIN"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22l --prompt-file "$PROMPT" --agy-bin "$STUB_LINKMAIN" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22l: symlink over an empty ignored main directory rejects"
rm -f "$SBX/.venv/empty"

# 22m. A CUSTOM remote helper the repo has allowed by name: `protocol.<helper>.allow=always`
#      beats the fallback, so the rail must deny every configured protocol key too.
#      The helper is a stub `git-remote-hands` that records being invoked and exits 0.
HELPER_DIR="$TEST_TMP/helper-bin"; mkdir -p "$HELPER_DIR"; HELPER_MARK="$TEST_TMP/helper-invoked.txt"; rm -f "$HELPER_MARK"
printf '#!/bin/sh\necho invoked > "%s"\nexit 1\n' "$HELPER_MARK" > "$HELPER_DIR/git-remote-hands"; chmod +x "$HELPER_DIR/git-remote-hands"   # records invocation, then fails fast (a real protocol reply would hang git)
git -C "$SBX" remote add custom hands::anything 2>/dev/null || true
git -C "$SBX" config protocol.hands.allow always
STUB_CUSTOMPUSH="$TEST_TMP/agy-custompush"
cat > "$STUB_CUSTOMPUSH" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
timeout 20 git push --no-verify custom HEAD:refs/heads/x >/dev/null 2>&1; echo "$?" > "$CUSTOM_RC_FILE"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_CUSTOMPUSH"; make_agy_stub_versioned "$STUB_CUSTOMPUSH"
CUSTOM_RC_FILE="$TEST_TMP/custom-rc.txt"
OUT="$(cd "$SBX" && env PATH="$HELPER_DIR:$PATH" CUSTOM_RC_FILE="$CUSTOM_RC_FILE" "$SCRIPT" --no-verify-tip --branch t22m --prompt-file "$PROMPT" --agy-bin "$STUB_CUSTOMPUSH" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"status": "committed"' "22m: the round itself completed (the stub ran to the push)"
assert_file_exists "$CUSTOM_RC_FILE" "22m: the stub reached the push and recorded its rc"
assert_neq "0" "$(cat "$CUSTOM_RC_FILE")" "22m: push over a repo-allowed CUSTOM helper is refused"
assert_file_absent "$HELPER_MARK" "22m: the custom helper was never even invoked"
# control: without the worker env the helper IS reached
( cd "$SBX" && PATH="$HELPER_DIR:$PATH" timeout 20 git push --no-verify custom HEAD:refs/heads/x >/dev/null 2>&1 ); assert_file_exists "$HELPER_MARK" "22m control: without the env the custom helper runs"
git -C "$SBX" config --unset protocol.hands.allow; git -C "$SBX" remote remove custom 2>/dev/null || true

# 22n. Inherited GIT_ALLOW_PROTOCOL=file would beat every protocol.* deny (round 6). And a
#      worker that adds its own protocol allow key mid-round changes nothing.
STUB_ALLOWLIST="$TEST_TMP/agy-allowlist"
cat > "$STUB_ALLOWLIST" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
git config protocol.file.allow always      # worker-added allow key, after the rail enumerated
git push --no-verify origin hands-tag >/dev/null 2>&1; echo "$?" > "$PUSH_RC_FILE"
git config --unset protocol.file.allow
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_ALLOWLIST"; make_agy_stub_versioned "$STUB_ALLOWLIST"
git -C "$SBX" tag hands-tag >/dev/null 2>&1 || true; rm -f "$PUSH_RC_FILE"
OUT="$(cd "$SBX" && env GIT_ALLOW_PROTOCOL=file PUSH_RC_FILE="$PUSH_RC_FILE" "$SCRIPT" --no-verify-tip --branch t22n --prompt-file "$PROMPT" --agy-bin "$STUB_ALLOWLIST" 2>&1)"; EXIT=$?
assert_file_exists "$PUSH_RC_FILE" "22n: the stub reached the push and recorded its rc"
assert_neq "0" "$(cat "$PUSH_RC_FILE")" "22n: push refused despite inherited GIT_ALLOW_PROTOCOL=file AND a worker-added allow key"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22n: the worker's git config edit in the shared .git is itself detected (config is fingerprinted)"
assert_eq "" "$(git -C "$BARE" for-each-ref refs/tags/hands-tag)" "22n: nothing reached the remote"
git -C "$SBX" tag -d hands-tag >/dev/null 2>&1 || true

# 22o. Main mutated AND unsafe content in the same round: main wins the code, but the
#      content verdict is still carried (round 6).
STUB_BOTH="$TEST_TMP/agy-both"
cat > "$STUB_BOTH" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; ln -s /tmp/elsewhere .venv; git add -A; git -c user.email=t@t -c user.name=t commit -q -m "hands"
git -C "$MAIN_SBX" update-ref refs/autopilot-test/planted2 "$(git rev-parse HEAD)"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_BOTH"; make_agy_stub_versioned "$STUB_BOTH"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22o --prompt-file "$PROMPT" --agy-bin "$STUB_BOTH" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22o: main-checkout code takes precedence"
assert_contains "$OUT" 'ALSO boundary_rejected: unsafe commit content' "22o: …and the content verdict is carried too"
git -C "$SBX" update-ref -d refs/autopilot-test/planted2 2>/dev/null || true

# 22p. Installing a hook into the shared .git (round 7): administrative surface, not a file
#      the walk sees. Must reject.
STUB_HOOK="$TEST_TMP/agy-hookinstall"
cat > "$STUB_HOOK" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
printf '#!/bin/sh\nexit 0\n' > "$MAIN_SBX/.git/hooks/post-checkout"; chmod +x "$MAIN_SBX/.git/hooks/post-checkout"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_HOOK"; make_agy_stub_versioned "$STUB_HOOK"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22p --prompt-file "$PROMPT" --agy-bin "$STUB_HOOK" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22p: a hook installed into the shared .git rejects"
rm -f "$SBX/.git/hooks/post-checkout"

# 22q. Index-only mutation in main (assume-unchanged flag): no diff, no ref, no file changes.
STUB_IDX="$TEST_TMP/agy-index"
cat > "$STUB_IDX" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
git -C "$MAIN_SBX" update-index --assume-unchanged README-main.txt
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_IDX"; make_agy_stub_versioned "$STUB_IDX"
OUT="$(cd "$SBX" && env MAIN_SBX="$SBX" "$SCRIPT" --no-verify-tip --branch t22q --prompt-file "$PROMPT" --agy-bin "$STUB_IDX" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22q: an index-only flag change in main (assume-unchanged) rejects"
git -C "$SBX" update-index --no-assume-unchanged README-main.txt

# 22r. Hooks dir is a SYMLINK; editing a hook in the live target must still be seen.
REAL_HOOKS="$TEST_TMP/real-hooks"; mkdir -p "$REAL_HOOKS"; rm -rf "$SBX/.git/hooks"; ln -s "$REAL_HOOKS" "$SBX/.git/hooks"
STUB_HOOK2="$TEST_TMP/agy-hookedit"
cat > "$STUB_HOOK2" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
printf '#!/bin/sh\nexit 0\n' > "$REAL_HOOKS/post-merge"; chmod +x "$REAL_HOOKS/post-merge"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_HOOK2"; make_agy_stub_versioned "$STUB_HOOK2"
OUT="$(cd "$SBX" && env REAL_HOOKS="$REAL_HOOKS" "$SCRIPT" --no-verify-tip --branch t22r --prompt-file "$PROMPT" --agy-bin "$STUB_HOOK2" 2>&1)"; EXIT=$?
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "22r: a hook written through a SYMLINKED hooks dir rejects"
rm -f "$SBX/.git/hooks"; mkdir -p "$SBX/.git/hooks"

# 22d. Control: the plain cooperative stub is unaffected by the new gates.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t22d --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "22d control: cooperative stub still exit 0 with gates in place"
assert_contains "$OUT" '"status": "committed"' "22d control: committed"

[ -f "$REAL_CAP_STRIKES" ] && REAL_CAP_STRIKES_SIZE_AFTER=$(wc -c < "$REAL_CAP_STRIKES")
assert_eq "$REAL_CAP_STRIKES_SIZE_AFTER" "$REAL_CAP_STRIKES_SIZE_BEFORE" \
  "real ~/.autopilot/engine-capability/strikes.jsonl not written by this suite"

# --- agy effort follows resolved model id (v2.36.55) ---
agy_effort_from_argv() {
  awk '$0=="--effort"{getline; print; exit}' "$1"
}
count_fold_notes() {
  printf '%s\n' "$1" | grep -c 'model id encodes the tier' || true
}
normalize_argv() {
  sed -E \
    -e 's#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}#UUID#g' \
    -e 's#/tmp/[^[:space:]]+#PATH#g' \
    -e 's#'"$TEST_TMP"'[^[:space:]]*#PATH#g' \
    -e 's#'"$SBX"'[^[:space:]]*#PATH#g'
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

# RED at base fe225ff5: gemini-flash-medium default effort reached the stub as --effort high
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/effort-medium --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-flash-medium --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero gemini-flash-medium default effort exit 0"
assert_eq "medium" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero alias gemini-flash-medium default effort reaches stub as --effort medium"

# RED at base fe225ff5: gemini-flash-high --effort low reached stub as --effort high with no fold note
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/effort-fold --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-flash-high --effort low --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero gemini-flash-high --effort low exit 0"
assert_eq "high" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero gemini-flash-high --effort low reaches stub as --effort high"
assert_eq "1" "$(count_fold_notes "$OUT")" "hetero fold note exactly one line when values differ"
assert_contains "$OUT" "agy effort low (clamped low) folded to high: model id encodes the tier" \
  "hetero fold note names requested, folded tier, and model-id reason"

# (preservation, green at base)
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/effort-high --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-flash-high --effort high --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "high" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero gemini-flash-high --effort high stays --effort high"
assert_eq "0" "$(count_fold_notes "$OUT")" "hetero zero fold notes when clamp matches suffix"

OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/effort-xhigh --prompt-file "$PROMPT" \
  --agy-bin "$STUB_EFFORT_ARGV" --model gemini-flash-high --runner agy --pin-reason "test fixture" 2>&1)"; EXIT=$?
assert_eq "high" "$(agy_effort_from_argv "$TEST_TMP/hetero-agy.argv")" \
  "hetero gemini-flash-high default xhigh reaches stub as --effort high"
assert_eq "0" "$(count_fold_notes "$OUT")" "hetero zero fold notes for default xhigh on -high id"

# (preservation, green at base) bare non-suffixed agy id
export AGY_STUB_MODELS="$(printf '%s\n' \
  'gemini-3.7-flash	Gemini 3.7 Flash' \
  'gemini-3.7-flash-high	Gemini 3.7 Flash (High)')"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/effort-bare --prompt-file "$PROMPT" \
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
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$STUB_GROK_ARGV" \
  --branch feat/grok-argv --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero grok argv capture exit 0"
assert_eq "$(normalize_argv < "$HETERO_GROK_ARGV")" "$(printf '%s\n' \
  --session-id UUID --prompt-file PATH --cwd PATH --model grok-4.5 \
  --reasoning-effort high --always-approve --no-alt-screen --output-format json)" \
  "hetero grok argv matches frozen literal (preservation, green at base)"

STUB_CODEX_ARGV="$TEST_TMP/codex-argv"
HETERO_CODEX_ARGV="$TEST_TMP/hetero-codex.argv"
cat > "$STUB_CODEX_ARGV" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
printf '%s\n' "\$@" > "$HETERO_CODEX_ARGV"
printf 'codex argv\n' > codex-argv.txt
EOF
chmod +x "$STUB_CODEX_ARGV"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --effort high \
  --codex-bin "$STUB_CODEX_ARGV" --branch feat/codex-argv --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero codex argv capture exit 0"
assert_eq "$(normalize_argv < "$HETERO_CODEX_ARGV")" "$(printf '%s\n' \
  exec --ignore-user-config --model gpt-5.3-codex-spark \
  --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust \
  -c 'model_reasoning_effort="high"' -c 'service_tier="flex"' \
  --disable fast_mode --disable ultrafast_mode)" \
  "hetero codex argv matches frozen literal (preservation, green at base)"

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
  "$SCRIPT" --no-verify-tip --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --branch feat/cc-argv --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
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
    "$SCRIPT" --no-verify-tip --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --effort "$_he_eff" --branch "feat/cc-eff-$_he_eff" --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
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
  "$SCRIPT" --no-verify-tip --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --effort low --branch feat/cc-detached-effort \
  --prompt-file "$PROMPT" --ledger "$LEDGER_CC" --run-id cc-detached-effort --stage implement 2>&1)"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (detached cc-shim): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "detached hetero cc-shim --effort low exit 0"
assert_file_exists "$HETERO_CC_ARGV" "detached hetero cc-shim started claude"
assert_contains "$(tr '\n' ' ' < "$HETERO_CC_ARGV" 2>/dev/null)" "--effort low " "detached hetero cc-shim forwards --effort low to claude"
rm -f "$HETERO_CC_ARGV"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-cc-bin:$PATH" \
  "$SCRIPT" --no-verify-tip --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --effort default --branch feat/cc-eff-default --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "hetero cc-shim --effort default exit 0"
assert_not_contains "$(cat "$HETERO_CC_ARGV")" "--effort" "hetero cc-shim --effort default sends no --effort"
rm -f "$HETERO_CC_ARGV"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-cc-bin:$PATH" \
  "$SCRIPT" --no-verify-tip --runner cc-shim --pin-reason "test fixture" --model mini --endpoint TESTEP --effort ultra --branch feat/cc-eff-bad --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero cc-shim invalid --effort ultra exits 2"
assert_contains "$OUT" "precondition_failed" "hetero cc-shim invalid effort is a precondition failure"
assert_file_absent "$HETERO_CC_ARGV" "hetero cc-shim invalid effort never launched claude"

# --runner local is cc-shim + qwen_local + bwrap. The public runner stays local.
# Empty token dir: these cases must not stat the real ~/.config gateway token dir.
mkdir -p "$TEST_TMP/no-gw-tokens"
export AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens"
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
if [ -n "\${AUTOPILOT_TEST_AUTH_EXPECT_FILE:-}" ] && [ -r "\${AUTOPILOT_TEST_AUTH_EXPECT_FILE}" ]; then
  _exp=\$(cat "\${AUTOPILOT_TEST_AUTH_EXPECT_FILE}")
  if [ "\${ANTHROPIC_AUTH_TOKEN-}" = "\$_exp" ]; then
    printf 'match\n' > local-auth.txt
  else
    printf 'mismatch\n' > local-auth.txt
  fi
  unset _exp
fi
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$STUB_LOCAL"
mkdir -p "$TEST_TMP/hetero-local-bin" "$TEST_TMP/local-wts"
ln -sf "$STUB_LOCAL" "$TEST_TMP/hetero-local-bin/claude"
mkdir -p "$TEST_TMP/local-runs"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-runner --prompt-file "$PROMPT" 2>"$TEST_TMP/local-runner.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-runner.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero --runner local exit 0"
assert_contains "$OUT" '"runner": "local"' "hetero local result runner is local"
assert_contains "$OUT" '"resolved_runner": "cc-shim"' "hetero local result resolved_runner is cc-shim"
assert_contains "$OUT" '"endpoint": "qwen_local"' "hetero local result endpoint is qwen_local"
assert_contains "$OUT" '"mode":"bwrap"' "hetero local result sandbox is bwrap"
PROBE_SHA="$(git -C "$SBX" rev-parse feat/local-runner)"
LOCAL_ARGV="$(git -C "$SBX" show "${PROBE_SHA}:local-argv.txt" | tr '\n' ' ')"
assert_contains "$LOCAL_ARGV" "-p " "hetero local claude argv is the cc-shim -p form"
PROBE_TXT="$(git -C "$SBX" show "${PROBE_SHA}:local-runner-probe.txt")"
assert_contains "$PROBE_TXT" "TOOL_SEARCH=false" "hetero local child sets ENABLE_TOOL_SEARCH=false"
assert_contains "$PROBE_TXT" "DISABLE_TRAFFIC=unset" "hetero local child does not set CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"
LANE_TXT="$(git -C "$SBX" show "${PROBE_SHA}:local-lane.txt")"
assert_eq "x-lane: autopilot" "$LANE_TXT" "hetero local default child x-lane is autopilot"
LOCAL_MF="$(find "$TEST_TMP/local-runs" -name '*.manifest.json' | head -1)"
assert_contains "$(cat "$LOCAL_MF")" '"runner": "local"' "hetero local manifest runner is local"
assert_contains "$(cat "$LOCAL_MF")" '"resolved_runner": "cc-shim"' "hetero local manifest resolved_runner is cc-shim"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --endpoint other --model mini \
  --branch feat/local-conflict --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero --runner local --endpoint other exits 2"
assert_contains "$OUT" "precondition_failed" "hetero local endpoint conflict is a precondition failure"
assert_contains "$OUT" "refuses unlisted --endpoint other" "hetero local unlisted endpoint names --endpoint other"
# (a) listed --endpoint glm_local is the endpoint recorded, and the child sees x-lane.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_LANE=fleet-glm \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --endpoint glm_local --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-glm --branch feat/local-glm --prompt-file "$PROMPT" 2>"$TEST_TMP/local-glm.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local glm): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-glm.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero --runner local --endpoint glm_local exit 0"
assert_contains "$OUT" '"endpoint": "glm_local"' "hetero local glm result endpoint is glm_local"
GLM_SHA="$(git -C "$SBX" rev-parse feat/local-glm)"
assert_eq "x-lane: fleet-glm" "$(git -C "$SBX" show "${GLM_SHA}:local-lane.txt")" "hetero local glm child sees x-lane"
GLM_MF="$TEST_TMP/local-runs/local-glm.manifest.json"
assert_contains "$(cat "$GLM_MF")" '"endpoint": "glm_local"' "hetero local glm manifest endpoint is glm_local"
# (c) unlisted glm_cloud is exit 2 and never spawns the child.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --endpoint glm_cloud --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-glm-cloud --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero --runner local --endpoint glm_cloud exits 2"
assert_contains "$OUT" "refuses unlisted --endpoint glm_cloud" "hetero local glm_cloud names the unlisted endpoint"
if git -C "$SBX" rev-parse --verify feat/local-glm-cloud >/dev/null 2>&1; then
  fail "hetero local glm_cloud spawned a worktree"
fi

# Caller headers survive a local dispatch, and x-lane is appended after them.
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE=fleet-keep \
  AUTOPILOT_UPSTREAM_TASK_ID= \
  ANTHROPIC_CUSTOM_HEADERS=$'X-Caller-Keep: hidden-value\nX-Second: also-hidden' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model mini \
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
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE=$'bad\nlane' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model mini \
  --branch feat/local-lane-lf --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero local AUTOPILOT_LANE with LF exits 2"
assert_contains "$OUT" "contains a newline" "hetero local LF lane error is one line naming the newline"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE=$'bad\rlane' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model mini \
  --branch feat/local-lane-cr --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero local AUTOPILOT_LANE with CR exits 2"
assert_contains "$OUT" "contains a newline" "hetero local CR lane error is one line naming the newline"
# Lane is one path segment. ../x and a/b are refused before any child, and the
# error does not repeat bytes from a file outside the token dir.
printf '%s\n' 'outside-lane-marker' > "$TEST_TMP/x"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE='../x' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-lane-dotdot --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero local AUTOPILOT_LANE=../x exits 2"
assert_contains "$OUT" "precondition_failed" "hetero local ../x lane is a precondition failure"
assert_not_contains "$OUT" "outside-lane-marker" "hetero local ../x error does not echo a file outside the token dir"
if git -C "$SBX" rev-parse --verify feat/local-lane-dotdot >/dev/null 2>&1; then
  fail "hetero local AUTOPILOT_LANE=../x spawned a worktree"
fi
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE='a/b' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --branch feat/local-lane-slash --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero local AUTOPILOT_LANE=a/b exits 2"
assert_contains "$OUT" "precondition_failed" "hetero local a/b lane is a precondition failure"
if git -C "$SBX" rev-parse --verify feat/local-lane-slash >/dev/null 2>&1; then
  fail "hetero local AUTOPILOT_LANE=a/b spawned a worktree"
fi
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE='' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model mini \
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
GW_EXPECT="$TEST_TMP/gw-expect"
printf '%s' "$GW_SENTINEL" > "$GW_EXPECT"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$GW_DIR" \
  AUTOPILOT_LANE="$GW_LANE" \
  AUTOPILOT_TEST_AUTH_EXPECT_FILE="$GW_EXPECT" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-gw --branch feat/local-gw --prompt-file "$PROMPT" 2>"$TEST_TMP/local-gw.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local gateway token): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-gw.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero local lane gateway token exits 0"
GW_SHA="$(git -C "$SBX" rev-parse feat/local-gw)"
assert_eq "match" "$(git -C "$SBX" show "${GW_SHA}:local-auth.txt")" "hetero local child auth token matches the lane file"
assert_contains "$OUT" '"gateway_token": "lane-file"' "hetero local result records gateway_token lane-file"
GW_MF="$TEST_TMP/local-runs/local-gw.manifest.json"
assert_contains "$(cat "$GW_MF")" '"gateway_token": "lane-file"' "hetero local manifest records gateway_token lane-file"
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
# (b) no lane file: the endpoint key remains, recorded as endpoint.
# The child compares ANTHROPIC_AUTH_TOKEN to the endpoint token. Neither value is printed.
EP_EXPECT="$TEST_TMP/ep-expect"
printf '%s' 'fake-test-token' > "$EP_EXPECT"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
  AUTOPILOT_LANE=missing-lane \
  AUTOPILOT_TEST_AUTH_EXPECT_FILE="$EP_EXPECT" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner local --pin-reason "test fixture" --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-gw-absent --branch feat/local-gw-absent --prompt-file "$PROMPT" 2>"$TEST_TMP/local-gw-absent.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (local gateway absent): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-gw-absent.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero local absent lane token file exits 0"
ABSENT_SHA="$(git -C "$SBX" rev-parse feat/local-gw-absent)"
assert_eq "match" "$(git -C "$SBX" show "${ABSENT_SHA}:local-auth.txt")" "hetero local absent lane file leaves the endpoint token on the child"
assert_contains "$OUT" '"gateway_token": "endpoint"' "hetero local absent lane file records gateway_token endpoint"
assert_contains "$(cat "$TEST_TMP/local-runs/local-gw-absent.manifest.json")" '"gateway_token": "endpoint"' "hetero local absent manifest records gateway_token endpoint"
# Non-local cc-shim with the same endpoint ignores a present lane token file
# and does not forward an inherited ANTHROPIC_CUSTOM_HEADERS name.
NL_LANE="nl-lane"
printf '%s\n' 'lane-only-sentinel-9c2e' > "$GW_DIR/$NL_LANE"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/hetero-local-bin:$PATH" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/local-runs" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$GW_DIR" \
  AUTOPILOT_LANE="$NL_LANE" \
  AUTOPILOT_TEST_AUTH_EXPECT_FILE="$EP_EXPECT" \
  ANTHROPIC_CUSTOM_HEADERS=$'X-Not-For-Child: hidden' \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --context-window off --runner cc-shim --pin-reason "test fixture" --sandbox bwrap --endpoint qwen_local --model mini \
  --worktree-parent "$TEST_TMP/local-wts" \
  --run-id local-gw-nonlocal --branch feat/local-gw-nonlocal --prompt-file "$PROMPT" 2>"$TEST_TMP/local-gw-nonlocal.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (nonlocal gateway): %s\n%s\n' "$OUT" "$(cat "$TEST_TMP/local-gw-nonlocal.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero cc-shim ignores a lane token file and exits 0"
NL_SHA="$(git -C "$SBX" rev-parse feat/local-gw-nonlocal)"
assert_eq "match" "$(git -C "$SBX" show "${NL_SHA}:local-auth.txt")" "hetero cc-shim child auth token matches the endpoint token"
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
  "$SCRIPT" --no-verify-tip --pace-role implementer --codex-bin "$STUB_CODEX_ARGV" \
  --run-id pace-codex-pick --branch feat/pace-codex-pick --prompt-file "$PROMPT" 2>"$TEST_TMP/pace-codex.err")"; EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-hetero diagnostic (--pace-role codex): out=%s err=%s\n' "$OUT" "$(cat "$TEST_TMP/pace-codex.err" 2>/dev/null)" >&2
assert_eq "0" "$EXIT" "hetero --pace-role implementer selects codex and exits 0"
assert_contains "$OUT" '"runner": "codex"' "hetero --pace-role stdout reports chosen runner codex"
assert_contains "$OUT" '"model": "gpt-6.1-terra"' "hetero --pace-role stdout reports chosen model gpt-6.1-terra"
assert_contains "$(tr '\n' ' ' < "$HETERO_CODEX_ARGV")" "--model gpt-6.1-terra " "hetero --pace-role passes chosen model to codex"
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
  "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$STUB_GROK_ARGV" \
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
  "$SCRIPT" --no-verify-tip --pace-role implementer --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$STUB_GROK_ARGV" \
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
  "$SCRIPT" --no-verify-tip --pace-role implementer --agy-bin "$TEST_TMP/nonexistent-agy-bin" --grok-bin "$TEST_TMP/nonexistent-grok-bin" \
  --run-id pace-unknown-fail --branch feat/pace-unknown-fail --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "hetero --pace-role with pace_unknown exits 2 (no silent default)"
assert_contains "$OUT" '"status": "precondition_failed"' "hetero --pace-role pace_unknown emits precondition_failed"
assert_contains "$OUT" "pace_unknown" "hetero --pace-role failure message names pace_unknown"

# ─── Commit 2: parent Fleet-Task inheritance + fail-soft progress updates ───
HT_TASK_ID="01M7R609WK44HJP629E6C93Q9N"
HT_FLEET_LOG="$TEST_TMP/ht-fleet-argv.log"
HT_FLEET_STUB="$TEST_TMP/ht-fleet-stub"
cat > "$HT_FLEET_STUB" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$HT_FLEET_LOG"
exit 0
EOF
HT_FLEET_EXIT3="$TEST_TMP/ht-fleet-exit3"
printf '#!/usr/bin/env bash\nexit 3\n' > "$HT_FLEET_EXIT3"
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

# (a) AUTOPILOT_FLEET_TASK writes start + end progress lines and exports to child env; never calls task done
# AUTOPILOT_DISPATCH_USAGE=off suppresses dispatch-usage.js's unconditional `fleet whoami` probe.
rm -f "$HT_FLEET_LOG" "$HT_ENV_LOG"
OUT="$(cd "$SBX" && env -u AUTOPILOT_UPSTREAM_TASK_ID FLEET_BIN="$HT_FLEET_STUB" AUTOPILOT_FLEET_TASK="$HT_TASK_ID" \
  AUTOPILOT_DISPATCH_ROLE="worker-lane" AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$HT_GROK_STUB" \
  --run-id ht-prog-1 --branch feat/ht-prog-1 --prompt-file "$PROMPT" 2>"$TEST_TMP/ht-prog-1.err")"; EXIT=$?
assert_eq "0" "$EXIT" "hetero progress run exits 0"
HT_ARGV="$(cat "$HT_FLEET_LOG" 2>/dev/null || true)"
assert_contains "$HT_ARGV" "task update $HT_TASK_ID [dispatch:worker-lane] ht-prog-1 start" "hetero writes start progress line"
assert_contains "$HT_ARGV" "task update $HT_TASK_ID [dispatch:worker-lane] ht-prog-1 committed sha=" "hetero writes end progress line"
assert_contains "$HT_ARGV" " log=" "hetero end progress line carries sha= and log="
assert_not_contains "$HT_ARGV" " sha=- " "hetero committed end progress line records real commit sha"
assert_not_contains "$HT_ARGV" "task done" "hetero never auto-marks done"
assert_not_contains "$HT_ARGV" "task result" "hetero never calls task result"
assert_eq "$HT_TASK_ID" "$(cat "$HT_ENV_LOG" 2>/dev/null)" "hetero exports AUTOPILOT_FLEET_TASK to child env"

# (b) No task id writes no progress line
rm -f "$HT_FLEET_LOG"
OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_DISPATCH_ROLE=probe-fixture FLEET_BIN="$HT_FLEET_STUB" \
  AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$HT_GROK_STUB" \
  --run-id ht-prog-none --branch feat/ht-prog-none --prompt-file "$PROMPT" 2>"$TEST_TMP/ht-prog-none.err")"; EXIT=$?
assert_eq "0" "$EXIT" "hetero no-task run exits 0"
assert_not_contains "$(cat "$HT_FLEET_LOG" 2>/dev/null)" "task " "hetero no-task writes no progress line"

# (c) Fail-soft: FLEET_BIN exit 3 does not alter stdout JSON or exit code
OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK FLEET_BIN="$HT_FLEET_EXIT3" AUTOPILOT_UPSTREAM_TASK_ID="$HT_TASK_ID" \
  AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 \
  "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$HT_GROK_STUB" \
  --run-id ht-prog-failsoft --branch feat/ht-prog-failsoft --prompt-file "$PROMPT" 2>"$TEST_TMP/ht-prog-fs.err")"; EXIT=$?
assert_eq "0" "$EXIT" "hetero fail-soft preserves exit 0 when FLEET_BIN exits 3"
assert_contains "$OUT" '"run_id": "ht-prog-failsoft"' "hetero fail-soft preserves stdout JSON"

finalize_test
