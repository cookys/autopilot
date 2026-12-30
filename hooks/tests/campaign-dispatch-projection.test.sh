#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
enable_legacy_scorecard_test_projection

REPO="$TEST_TMP/repo"
SCORES="$TEST_TMP/scores"
CAPS="$TEST_TMP/caps"
PROMPT="$TEST_TMP/prompt.txt"
CAMPAIGN="$TEST_TMP/campaign-v2.json"
CAMPAIGN_FALSE="$TEST_TMP/campaign-v2-false.json"
SEAL="$TEST_TMP/campaign-v2.seal.json"
SESSION_DIR="$TEST_TMP/session-empty"
mkdir -p "$REPO/docs/plans" "$REPO/.claude" "$SCORES" "$CAPS" "$SESSION_DIR"

git -C "$REPO" init -q -b main
git -C "$REPO" config user.email "<email>"
git -C "$REPO" config user.name "Campaign Projection Test"
printf '## Strict bridge\nFrozen authority.\n' > "$REPO/docs/plans/spec.md"
printf 'required\n' > "$REPO/required.txt"
printf '%s\n' \
  '- override: implementer | until 2099-01-01 | test fixture seat' \
  '- implementer_engine: gpt-5.3-codex-spark' \
  '- implementer_runner: codex' \
  '- implementer_effort: high' \
  '- override: reviewer | until 2099-01-01 | test fixture seat' \
  '- reviewer_engine: claude-opus' \
  '- reviewer_runner: claude-native' \
  '- reviewer_effort: high' > "$REPO/.claude/review-loop-config.md"
git -C "$REPO" add .
git -C "$REPO" commit -qm "base"
BASE="$(git -C "$REPO" rev-parse HEAD)"
COMMON_RAW="$(git -C "$REPO" rev-parse --git-common-dir)"
COMMON="$(realpath "$REPO/$COMMON_RAW")"
# Seal may retain a Mission-v2 provenance id; durable run/leaf identity is ICC v1.
MISSION_CAMPAIGN_ID="campaign-v2-$(printf 'a%.0s' {1..64})"
ROOT_RUN_ID="mission-root-projection"
printf 'Implement the strict bridge fixture.\n' > "$PROMPT"

CAMPAIGN_ID="$(node - "$REPO_ROOT" "$CAMPAIGN" "$CAMPAIGN_FALSE" "$SEAL" "$COMMON" "$BASE" \
  "$MISSION_CAMPAIGN_ID" "$ROOT_RUN_ID" <<'NODE'
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const [
  root,
  target,
  falseTarget,
  sealTarget,
  common,
  base,
  missionCampaignId,
  rootRunId,
] = process.argv.slice(2);
const { campaignIdFor } = require(path.join(root, 'src', 'engine', 'implementation-campaign'));
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const campaign = {
  schema_version: 2,
  ticket: 'strict-bridge',
  profile: 'poc',
  mission_grant_ref: '1'.repeat(64),
  repo_identity: `git-common-dir:${common}`,
  base_sha: base,
  branch: 'feat/strict-bridge',
  vertical_acceptance: ['strict projection is enforced'],
  allowed_path_prefixes: ['docs', 'required.txt', 'src'],
  max_changed_files: 2,
  baseline_churn: 10,
  max_growth_ratio: 1.5,
  max_extra_churn: 5,
  max_repair_generations: 2,
  max_wall_seconds: 120,
  verify_cmd: 'test -f src/out.txt',
  rubric_ids: ['R1'],
  mission_runtime: {
    schema_version: 1,
    root_run_id: rootRunId,
    mission_lineage_id: 'lineage-v1-strict-bridge',
    mission_policy_digest: '2'.repeat(64),
    mission_graph_digest: '3'.repeat(64),
    graph_node_id: 'strict-bridge-node',
    graph_node_digest: '4'.repeat(64),
  },
  strict_dispatch: {
    schema_version: 1,
    spec: { path: 'docs/plans/spec.md', section: 'Strict bridge' },
    required_paths: ['docs/plans/spec.md', 'required.txt'],
    output_paths: ['src/out.txt'],
    allowed_path_prefixes: ['docs', 'required.txt', 'src'],
    budget: {
      max_changed_files: 2,
      max_wall_seconds: 120,
      max_output_bytes: 4096,
      max_tool_calls: 10,
      max_engine_attempts: 2,
    },
    verification_commands: ['test -f src/out.txt'],
  },
};
const bytes = `${JSON.stringify(campaign, null, 2)}\n`;
fs.writeFileSync(target, bytes);
const falseCampaign = JSON.parse(JSON.stringify(campaign));
falseCampaign.strict_dispatch.verification_commands = ['false'];
falseCampaign.verify_cmd = 'false';
fs.writeFileSync(falseTarget, `${JSON.stringify(falseCampaign, null, 2)}\n`);
const contractSha = digest(bytes);
// Seal retains Mission-v2 provenance; ICC v1 is derived from raw contract bytes.
fs.writeFileSync(sealTarget, `${JSON.stringify({
  schema_version: 1,
  contract_sha256: contractSha,
  campaign_id: missionCampaignId,
})}\n`);
process.stdout.write(campaignIdFor(`git-common-dir:${common}`, 'strict-bridge', contractSha));
NODE
)"
assert_neq "$CAMPAIGN_ID" "" "projection fixture derives ICC campaign id"
assert_contains "$CAMPAIGN_ID" "campaign-v1-" "projection leaf identity is ICC v1"

UNIT_OUT="$(node - "$REPO_ROOT" "$REPO" "$CAMPAIGN" "$SEAL" "$BASE" \
  "$CAMPAIGN_ID" "$ROOT_RUN_ID" <<'NODE'
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const [
  root,
  repo,
  campaignPath,
  sealPath,
  base,
  campaignId,
  rootRunId,
] = process.argv.slice(2);
const projection = require(path.join(root, 'src', 'engine', 'campaign-dispatch-projection'));
const {
  AutopilotEngine,
  bindCampaignScopeReceipt,
} = require(path.join(root, 'src', 'engine', 'autopilot-engine'));
const {
  createWriterFence,
} = require(path.join(root, 'src', 'engine', 'campaign-verification'));
const {
  canonicalDigest,
  normalizeCampaignArtifactReference,
} = require(path.join(root, 'src', 'engine', 'implementation-campaign'));
const bytes = fs.readFileSync(campaignPath);
const campaign = JSON.parse(bytes);
const campaignDigest = crypto.createHash('sha256').update(bytes).digest('hex');
const derive = (overrides = {}) => projection.deriveCampaignDispatchUnit({
  campaignContract: campaign,
  campaignContractSha256: campaignDigest,
  campaignId,
  branch: campaign.branch,
  base,
  runner: 'fixture',
  model: 'fixture-model',
  stage: 'campaign-implementation',
  rootRunId,
  ...overrides,
});
const initial = derive();
const repairBranch = `${campaign.branch}-repair-r2-${base.slice(0, 7)}`;
const repair = derive({
  branch: repairBranch,
  stage: 'campaign-implementation#r2',
});
const throws = (fn) => {
  try {
    fn();
    return false;
  } catch (_error) {
    return true;
  }
};
const checks = {
  initial_generation: initial.campaign_projection.generation === 0,
  repair_generation: repair.campaign_projection.generation === 1,
  exact_output: JSON.stringify(initial.output.paths) === JSON.stringify(['src/out.txt']),
  churn_bound: initial.scope.max_diff_lines === 15,
  attempt_bound: initial.budget.max_attempts === 2,
  verification_argv: JSON.stringify(initial.acceptance[0].argv)
    === JSON.stringify(['sh', '-lc', 'test -f src/out.txt']),
  wrong_branch_rejected: throws(() => derive({ branch: 'feat/wrong' })),
  wrong_base_rejected: throws(() => derive({ base: 'b'.repeat(40) })),
  wrong_repair_branch_rejected: throws(() => derive({
    branch: campaign.branch,
    stage: 'campaign-implementation#r2',
  })),
  wrong_root_rejected: throws(() => derive({ rootRunId: 'wrong-root' })),
};
const drifted = JSON.parse(JSON.stringify(initial));
drifted.output.paths = ['src/drift.txt'];
checks.unit_drift_rejected = throws(() => projection.verifyCampaignDispatchUnit({
  campaignContract: campaign,
  campaignContractSha256: campaignDigest,
  campaignId,
  branch: campaign.branch,
  base,
  runner: 'fixture',
  model: 'fixture-model',
  stage: 'campaign-implementation',
  rootRunId,
  unitContract: drifted,
}));
checks.digest_drift_rejected = throws(() => projection.verifyCampaignDispatchUnit({
  campaignContract: campaign,
  campaignContractSha256: 'f'.repeat(64),
  campaignId,
  branch: campaign.branch,
  base,
  runner: 'fixture',
  model: 'fixture-model',
  stage: 'campaign-implementation',
  rootRunId,
  unitContract: initial,
}));
checks.runner_model_drift_rejected = throws(() => projection.verifyCampaignDispatchUnit({
  campaignContract: campaign,
  campaignContractSha256: campaignDigest,
  campaignId,
  branch: campaign.branch,
  base,
  runner: 'other-runner',
  model: 'other-model',
  stage: 'campaign-implementation',
  rootRunId,
  unitContract: initial,
}));

const roster = {
  reviewer_engine: 'fixture-reviewer',
  reviewer_effort: 'high',
  reviewer_runner: 'fixture',
  reviewer_qualified: true,
  implementer_engine: 'fixture-model',
  implementer_effort: 'high',
  implementer_runner: 'fixture',
  loop_max_rounds: 3,
  loop_convergence_verdict: 'SHIP-AS-IS',
};
const calls = [];
let badResult = false;
let badModel = false;
const engine = new AutopilotEngine({
  cwd: repo,
  implementationDispatcher(args, options) {
    const contractPath = args[args.indexOf('--contract-file') + 1];
    const unitBytes = fs.readFileSync(contractPath);
    const unit = JSON.parse(unitBytes);
    const unitDigest = crypto.createHash('sha256').update(unitBytes).digest('hex');
    calls.push({ args: [...args], env: { ...options.env }, unit, contractPath });
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
      parseError: null,
      result: {
        status: 'committed',
        runner: 'fixture',
        model: badModel ? 'wrong-model' : 'fixture-model',
        branch: args[args.indexOf('--branch') + 1],
        base: args[args.indexOf('--base') + 1],
        commit: base,
        files_changed: 1,
        insertions: 1,
        deletions: 0,
        worktree: repo,
        agent_log: null,
        error: null,
        run_id: campaignId,
        unit_id: unit.unit_id,
        go: 'GO',
        boundary: 'ok',
        acceptance: 'ok',
        campaign_contract_sha256: campaignDigest,
        contract_sha256: badResult ? '0'.repeat(64) : unitDigest,
        unit_contract_sha256: unitDigest,
      },
    };
  },
});
const invoke = (round, branch, env = {
  AUTOPILOT_PARENT_RUN_ID: 'foreman',
  AUTOPILOT_ROOT_RUN_ID: rootRunId,
  AUTOPILOT_DISPATCH_DEPTH: '1',
}) => engine.implementTask({
  promptFile: path.join(repo, '..', 'prompt.txt'),
  branch,
  base,
  roster,
  runId: campaignId,
  ledger: path.join(repo, '.autopilot', 'projection-ledger.jsonl'),
  implementationRound: round,
  implementationStage: 'campaign-implementation',
  campaignContractFile: campaignPath,
  campaignContractDigest: campaignDigest,
  campaignSealFile: sealPath,
  implementationOptions: { env },
});
const first = invoke(1, campaign.branch);
const second = invoke(2, repairBranch);
const resumed = invoke(1, campaign.branch);
const beforeRejects = calls.length;
const wrongBranch = invoke(1, 'feat/wrong');
const wrongBase = engine.implementTask({
  promptFile: path.join(repo, '..', 'prompt.txt'),
  branch: campaign.branch,
  base: 'b'.repeat(40),
  roster,
  runId: campaignId,
  ledger: path.join(repo, '.autopilot', 'projection-ledger.jsonl'),
  implementationRound: 1,
  implementationStage: 'campaign-implementation',
  campaignContractFile: campaignPath,
  campaignContractDigest: campaignDigest,
  campaignSealFile: sealPath,
  implementationOptions: {
    env: {
      AUTOPILOT_PARENT_RUN_ID: 'foreman',
      AUTOPILOT_ROOT_RUN_ID: rootRunId,
    },
  },
});
const missingRoot = invoke(1, campaign.branch, {});
const wrongRoot = invoke(1, campaign.branch, {
  AUTOPILOT_PARENT_RUN_ID: 'foreman',
  AUTOPILOT_ROOT_RUN_ID: 'wrong-root',
});
const wrongCampaignDigest = engine.implementTask({
  promptFile: path.join(repo, '..', 'prompt.txt'),
  branch: campaign.branch,
  base,
  roster,
  runId: campaignId,
  ledger: path.join(repo, '.autopilot', 'projection-ledger.jsonl'),
  implementationRound: 1,
  implementationStage: 'campaign-implementation',
  campaignContractFile: campaignPath,
  campaignContractDigest: 'e'.repeat(64),
  campaignSealFile: sealPath,
  implementationOptions: {
    env: {
      AUTOPILOT_PARENT_RUN_ID: 'foreman',
      AUTOPILOT_ROOT_RUN_ID: rootRunId,
    },
  },
});
const strictArgsOverride = engine.implementTask({
  promptFile: path.join(repo, '..', 'prompt.txt'),
  branch: campaign.branch,
  base,
  roster,
  runId: campaignId,
  ledger: path.join(repo, '.autopilot', 'projection-ledger.jsonl'),
  implementationRound: 1,
  implementationStage: 'campaign-implementation',
  campaignContractFile: campaignPath,
  campaignContractDigest: campaignDigest,
  campaignSealFile: sealPath,
  extraImplementationArgs: ['--contract-file', '/tmp/caller-unit.json'],
  implementationOptions: {
    env: {
      AUTOPILOT_PARENT_RUN_ID: 'foreman',
      AUTOPILOT_ROOT_RUN_ID: rootRunId,
    },
  },
});
checks.initial_call_strict = first.status === 'committed'
  && calls[0].args.includes('--strict-contract');
checks.repair_call_strict = second.status === 'committed'
  && calls[1].unit.campaign_projection.generation === 1;
checks.resume_call_strict = resumed.status === 'committed'
  && calls[2].unit.campaign_projection.generation === 0;
checks.root_bound = calls.slice(0, 3).every(
  (call) => call.env.AUTOPILOT_ROOT_RUN_ID === rootRunId,
);
checks.unit_files_reaped = calls.slice(0, 3).every(
  (call) => !fs.existsSync(call.contractPath),
);
checks.wrong_callers_pre_spend = [
  wrongBranch,
  wrongBase,
  missingRoot,
  wrongRoot,
  wrongCampaignDigest,
  strictArgsOverride,
].every((result) => result.status === 'blocked') && calls.length === beforeRejects;

const candidateTree = require('child_process').execFileSync(
  'git',
  ['-C', repo, 'rev-parse', `${base}^{tree}`],
  { encoding: 'utf8' },
).trim();
const writerFence = createWriterFence({
  campaignId,
  stageIdentity: 'campaign-implementation',
  candidateCommit: base,
  candidateTreeSha: candidateTree,
  implementationResult: first,
});
const candidate = normalizeCampaignArtifactReference({
  kind: 'git_candidate',
  commit: base,
  tree_sha: candidateTree,
  branch: campaign.branch,
  base,
  writer_fence: writerFence,
  repair_lineage: {
    lineage_id: campaignId,
    branch: campaign.branch,
    worktree: repo,
    provider_session_id: null,
    provider_session_reused: false,
    provider_session_non_reuse_reason: 'runner_resume_not_verified:fixture',
    worktree_reused: false,
    worktree_instance_id: 'b'.repeat(64),
    cleanup_epoch: 1,
    cleanup_receipt_id: null,
    generation: 0,
    inherited_churn: 0,
    delta_churn: 1,
    retention_owner: campaignId,
    retention_reason: 'implementation-campaign-repair-lineage',
    retention_expires_at: 2000000000,
    terminal_worktree_disposition: 'active',
    transcript_reused: false,
    transcript_source_digest: 'a'.repeat(64),
    review_input_mode: 'full_diff_generation',
    new_input_bytes: 0,
    new_input_tokens: null,
    input_token_measurement: 'unavailable',
    finding_occurrences: [],
    accepted_invariant_ids: [],
    accepted_invariants: [],
    accepted_invariants_source_commit: null,
    accepted_invariants_digest: null,
    prior_review_finding_ids: [],
    previous_repair_finding_count: null,
    non_reduction_rounds: 0,
    repair_scope_paths: ['src/example.js'],
    repair_scope_seal: null,
  },
  campaign_contract_sha256: campaignDigest,
  unit_contract_sha256: first.implementation.unit_contract_sha256,
});
const scopeReceipt = bindCampaignScopeReceipt({
  receipt: {
    passed: true,
    changed_files: ['src/out.txt'],
    total_churn: 1,
    receipt_digest: 'd'.repeat(64),
  },
  candidate,
  campaignContractSha256: campaignDigest,
});
const { receipt_digest: scopeReceiptDigest, ...scopeReceiptBody } = scopeReceipt;
checks.digest_chain_bound = writerFence.campaign_contract_sha256 === campaignDigest
  && writerFence.unit_contract_sha256 === first.implementation.unit_contract_sha256
  && candidate.campaign_contract_sha256 === writerFence.campaign_contract_sha256
  && candidate.unit_contract_sha256 === writerFence.unit_contract_sha256
  && scopeReceipt.campaign_contract_sha256 === candidate.campaign_contract_sha256
  && scopeReceipt.unit_contract_sha256 === candidate.unit_contract_sha256
  && scopeReceiptDigest === canonicalDigest(scopeReceiptBody);
checks.candidate_digest_drift_rejected = throws(() => normalizeCampaignArtifactReference({
  ...candidate,
  unit_contract_sha256: '0'.repeat(64),
}));
checks.scope_digest_drift_rejected = throws(() => bindCampaignScopeReceipt({
  receipt: scopeReceipt,
  candidate: {
    ...candidate,
    campaign_contract_sha256: '0'.repeat(64),
  },
  campaignContractSha256: campaignDigest,
}));
checks.writer_fence_partial_chain_rejected = throws(() => createWriterFence({
  campaignId,
  stageIdentity: 'campaign-implementation',
  candidateCommit: base,
  candidateTreeSha: candidateTree,
  implementationResult: {
    ...first,
    implementation: {
      ...first.implementation,
      unit_contract_sha256: undefined,
    },
  },
}));
badResult = true;
const digestMismatch = invoke(1, campaign.branch);
checks.committed_digest_mismatch_blocked = digestMismatch.status === 'blocked';
badResult = false;
badModel = true;
const modelMismatch = invoke(1, campaign.branch);
checks.committed_model_mismatch_blocked = modelMismatch.status === 'blocked';
for (const [name, passed] of Object.entries(checks)) {
  process.stdout.write(`${name}=${passed}\n`);
}
NODE
)"
UNIT_EXIT=$?
assert_exit_code "$UNIT_EXIT" "0" "projection unit and engine oracle exits zero"
for key in \
  initial_generation repair_generation exact_output churn_bound attempt_bound verification_argv \
  wrong_branch_rejected wrong_base_rejected wrong_repair_branch_rejected \
  wrong_root_rejected unit_drift_rejected digest_drift_rejected \
  runner_model_drift_rejected \
  initial_call_strict repair_call_strict resume_call_strict root_bound \
  unit_files_reaped wrong_callers_pre_spend digest_chain_bound \
  candidate_digest_drift_rejected scope_digest_drift_rejected \
  writer_fence_partial_chain_rejected committed_digest_mismatch_blocked \
  committed_model_mismatch_blocked; do
  assert_contains "$UNIT_OUT" "$key=true" "projection proves $key"
done

ENGINE_ROW='{"engine":"gpt-5.3-codex-spark","runner":"codex","family":"openai","role":"implementer","model_version":"v1","version_source":"manual","corpus_version":"c@1","harness_version":"h@1","runner_version":"rv1","prompt_config_hash":"sha256:x","date":"2026-06-30","quality":{"corpus_pass":"10/10","false_pass_critical":0,"specificity":"3/3"},"capability_score":0.9,"cost":{"source":"manual","usd_per_mtok_input":0,"usd_per_mtok_output":0,"sample_tokens":0},"latency":{"sample_wall_time_s":0},"status":"qualified","qualified_at":"2026-06-30"}'
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# Exact resolver tuple: implementer_effort defaults to high; endpoint "" → null/@none.
ENGINE_EVENT="{\"schema_version\":1,\"observed_at\":\"$NOW\",\"runner\":\"codex\",\"model\":\"gpt-5.3-codex-spark\",\"role\":\"implementer\",\"effort\":\"high\",\"endpoint\":null,\"runner_version\":\"v1\",\"capability\":{\"quota\":{\"status\":\"available\",\"confidence\":\"high\",\"ttl_seconds\":3600,\"reset_at\":null,\"evidence\":\"test\"}}}"
printf '%s\n' "$ENGINE_ROW" > "$TEST_TMP/engine-row.json"
printf '%s\n' "$ENGINE_EVENT" > "$TEST_TMP/engine-event.json"
ENGINE_SCORECARD_DIR="$SCORES" node "$REPO_ROOT/scripts/engine-scorecard.js" record \
  --file "$TEST_TMP/engine-row.json" >/dev/null
assert_exit_code "$?" "0" "projection scorecard seed succeeds"
ENGINE_CAPABILITY_DIR="$CAPS" node "$REPO_ROOT/scripts/engine-capability-state.js" record \
  --file "$TEST_TMP/engine-event.json" >/dev/null
assert_exit_code "$?" "0" "projection capability seed succeeds"

STUB="$TEST_TMP/codex"
# The action reaches the stub through an absolute path baked into the stub itself, not through
# an inherited variable: run_worker spawns every worker via `env -i` plus the centralised
# allowlist (2ae7b161ff), so PROJECTION_ACTION exported by run_strict_case never reaches the
# stub and each case silently ran the default arm.
PROJECTION_ACTION_FILE="$TEST_TMP/projection-action"
cat > "$STUB" <<STUB
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo "codex-cli projection-test"; exit 0 ;;
esac
mkdir -p src
ACTION="\$(cat '$PROJECTION_ACTION_FILE' 2>/dev/null || printf ok)"
case "\$ACTION" in
  outside)
    printf 'ok\n' > src/out.txt
    printf 'outside\n' > outside.txt
    ;;
  churn)
    for i in \$(seq 1 30); do printf 'line %s\n' "\$i"; done > src/out.txt
    ;;
  *) printf 'ok\n' > src/out.txt ;;
esac
git add -A
git -c user.email=t@t -c user.name=Projection \\
  commit -qm projection
STUB
chmod +x "$STUB"

write_unit() {
  local campaign="$1"
  local target="$2"
  local branch="$3"
  node - "$REPO_ROOT" "$campaign" "$target" "$BASE" "$CAMPAIGN_ID" \
    "$ROOT_RUN_ID" "$branch" <<'NODE'
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const [root, campaignPath, target, base, campaignId, rootRunId, branch] = process.argv.slice(2);
const bytes = fs.readFileSync(campaignPath);
const campaign = JSON.parse(bytes);
campaign.branch = branch;
const contract = require(path.join(root, 'src', 'engine', 'campaign-dispatch-projection'))
  .deriveCampaignDispatchUnit({
    campaignContract: campaign,
    campaignContractSha256: crypto.createHash('sha256').update(
      `${JSON.stringify(campaign, null, 2)}\n`,
    ).digest('hex'),
    campaignId,
    branch,
    base,
    runner: 'codex',
    model: 'gpt-5.3-codex-spark',
    stage: 'campaign-implementation',
    rootRunId,
  });
fs.writeFileSync(target, `${JSON.stringify(contract, null, 2)}\n`);
NODE
}

# Claude-home deny stays at its fail-closed default: the knob must not be exported
# here. With it off, a dispatch that dies at the bwrap precondition (exit 2) continues,
# and a green projection would not prove the gate fired. The deny gate has its own
# suites (nonclaude-home-deny*.test.sh), which probe a working bwrap or skip.
# Negative control (red on the revert, on any host): re-adding the export below trips
# the source-level anchor, even on a bwrap-blocked host where the strict cases never run.
if grep -Eq '^export[[:space:]]+AUTOPILOT_NONCLAUDE_HOME_DENY=0[[:space:]]*$' "$0"; then
  fail "AUTOPILOT_NONCLAUDE_HOME_DENY=0 export is back in this suite: it forces the bwrap Claude-home deny off for every strict case, so a dispatch that fail-closes with exit 2 would continue instead of dying at the precondition"
  finalize_test
fi
# On a host where bwrap cannot start, every strict dispatch below fail-closes before the
# projected unit runs (exit 2 at the deny precondition): the suite SKIPs instead of
# passing vacuously or going red on a host restriction, matching nonclaude-home-deny.test.sh.
if ! command -v bwrap >/dev/null 2>&1 || ! bwrap --bind / / --dev-bind /dev /dev --proc /proc true >/dev/null 2>&1; then
  echo "SKIP [campaign-dispatch-projection] bwrap cannot create a namespace on this host"
  finalize_test
  exit 1  # whole-suite skip: not a pass
fi

run_strict_case() {
  local name="$1"
  local action="$2"
  local campaign="$3"
  local unit="$TEST_TMP/$name.unit.json"
  local branch="feat/$name"
  write_unit "$campaign" "$unit" "$branch"
  printf '%s\n' "$action" > "$PROJECTION_ACTION_FILE"
  (
    cd "$REPO" || exit 9
    ENGINE_SCORECARD_DIR="$SCORES" ENGINE_CAPABILITY_DIR="$CAPS" \
    AUTOPILOT_SESSION_MODE_DIR="$SESSION_DIR" AUTOPILOT_DISPATCH_MANIFEST=0 \
    DISPATCH_QUIET=1 TMPDIR="$TEST_TMP/$name" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" \
      --branch "$branch" --base "$BASE" --prompt-file "$PROMPT" \
      --runner codex --model gpt-5.3-codex-spark --codex-bin "$STUB" \
      --strict-contract --contract-file "$unit" 2>&1
  )
}

mkdir -p "$TEST_TMP/strict-ok" "$TEST_TMP/strict-outside" \
  "$TEST_TMP/strict-churn" "$TEST_TMP/strict-false"
STRICT_OK="$(run_strict_case strict-ok ok "$CAMPAIGN")"; STRICT_OK_RC=$?
assert_eq "0" "$STRICT_OK_RC" "projected strict unit succeeds"
assert_contains "$STRICT_OK" '"boundary": "ok"' "projected strict unit runs boundary postcheck"
assert_contains "$STRICT_OK" '"acceptance": "ok"' "projected strict unit runs acceptance"

STRICT_OUTSIDE="$(run_strict_case strict-outside outside "$CAMPAIGN")"; STRICT_OUTSIDE_RC=$?
assert_eq "1" "$STRICT_OUTSIDE_RC" "projected strict unit rejects outside path"
assert_contains "$STRICT_OUTSIDE" '"status": "boundary_rejected"' \
  "outside path is rejected by strict boundary"

STRICT_CHURN="$(run_strict_case strict-churn churn "$CAMPAIGN")"; STRICT_CHURN_RC=$?
assert_eq "1" "$STRICT_CHURN_RC" "projected strict unit rejects churn"
assert_contains "$STRICT_CHURN" "budget exceeded" "churn failure names strict budget"

STRICT_FALSE="$(run_strict_case strict-false ok "$CAMPAIGN_FALSE")"; STRICT_FALSE_RC=$?
assert_eq "1" "$STRICT_FALSE_RC" "projected strict unit rejects false verification"
assert_contains "$STRICT_FALSE" '"status": "acceptance_failed"' \
  "false verification fails strict acceptance"

RESERVE_OUT="$(node - "$REPO_ROOT" "$CAMPAIGN" "$CAMPAIGN_ID" "$ROOT_RUN_ID" "$BASE" <<'NODE'
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const [root, campaignPath, campaignId, rootRunId, base] = process.argv.slice(2);
const projection = require(path.join(root, 'src', 'engine', 'campaign-dispatch-projection'));
const graph = require(path.join(root, 'src', 'engine', 'mission-execution-graph'));
const bytes = fs.readFileSync(campaignPath);
const campaign = JSON.parse(bytes);
const campaignDigest = crypto.createHash('sha256').update(bytes).digest('hex');
const derive = (contract) => projection.deriveCampaignDispatchUnit({
  campaignContract: contract,
  campaignContractSha256: campaignDigest,
  campaignId,
  branch: campaign.branch,
  base,
  runner: 'fixture',
  model: 'fixture-model',
  stage: 'campaign-implementation',
  rootRunId,
});
const absent = derive(campaign);
console.log(`absent_ok=${absent.budget.wall_seconds === 120}`);
campaign.final_panel_reserve_seconds = 0;
console.log(`zero_ok=${derive(campaign).budget.wall_seconds === 120}`);
campaign.final_panel_reserve_seconds = 900;
console.log(`nine_ok=${derive(campaign).budget.wall_seconds === 120}`);
campaign.final_panel_reserve_seconds = 1801;
let refused = false;
try { derive(campaign); } catch (_err) { refused = true; }
console.log(`over_refused=${refused}`);
campaign.final_panel_reserve_seconds = 0;
delete campaign.full_suite_reuse;
console.log(`reuse_default_ok=${derive(JSON.parse(bytes)).budget.wall_seconds === 120}`);
// cap14400: the campaign contract schema caps max_wall_seconds at 7200; the projection must not admit more.
const wallCase = (n) => { const c = JSON.parse(bytes); c.max_wall_seconds = n; c.strict_dispatch.budget.max_wall_seconds = n; return c; };
let wall7200 = false; try { wall7200 = derive(wallCase(7200)).budget.wall_seconds === 7200; } catch (_err) { wall7200 = false; }
console.log(`wall7200_ok=${wall7200}`);
let wall7201 = false; try { derive(wallCase(7201)); } catch (_err) { wall7201 = true; }
console.log(`wall7201_refused=${wall7201}`);
NODE
)"
assert_contains "$RESERVE_OUT" "absent_ok=true" "absent reserve defaults to 0"
assert_contains "$RESERVE_OUT" "reuse_default_ok=true" "absent full_suite_reuse defaults to true"
assert_contains "$RESERVE_OUT" "zero_ok=true" "reserve 0 is admitted"
assert_contains "$RESERVE_OUT" "nine_ok=true" "reserve 900 is admitted"
assert_contains "$RESERVE_OUT" "over_refused=true" "reserve 1801 is refused"
# RED at d46a3e5a4: wall7201_refused=false (14400 ceiling admitted 7201 seconds)
assert_contains "$RESERVE_OUT" "wall7200_ok=true" "cap14400: 7200 wall seconds is admitted"
assert_contains "$RESERVE_OUT" "wall7201_refused=true" "cap14400: 7201 wall seconds is refused"

# BL-0223 (RED at 801ab74e2: 7 of 7 new asserts failed, redVerificationDetail undefined): a RED campaign_verification must keep the failing command and its output.
# RED at 801ab74e2: redVerificationDetail was not exported (TypeError) and the engine ledger
# entry carried no verify_argv / verify_exit_status.
RED_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const fs = require('fs');
const path = require('path');
const root = process.argv[2];
const cv = require(path.join(root, 'src', 'engine', 'campaign-verification'));
const verifyCmd = 'echo boom >&2; exit 3';
const argv = cv.verificationArgv(verifyCmd);
const tree = 'a'.repeat(40);
const request = cv.createVerificationRequest({ treeSha: tree, verifyCmd, env: { PATH: '/usr/bin:/bin' } });
const fence = { schema_version: 1, artifact_type: 'implementation_campaign_writer_fence',
  campaign_id: 'c1', status: 'closed', candidate_tree_sha: tree, candidate_commit: 'b'.repeat(40) };
fence.receipt_digest = cv.canonicalDigest({ ...fence });
const co = { schema_version: 1, artifact_type: 'implementation_campaign_checkout_attestation',
  candidate_commit: 'b'.repeat(40), candidate_tree_sha: tree, mode: 'detached',
  worktree_path_digest: 'c'.repeat(64) };
co.receipt_digest = cv.canonicalDigest({ ...co });
const mk = (status, stdout, stderr) => cv.createVerificationReceipt({
  campaignId: 'c1', request, exitStatus: status,
  startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:01Z',
  writerFence: fence, checkoutAttestation: co, executedArgv: argv, stdout, stderr });
const red = mk(3, 'OUT_MARK', 'boom');
const d = cv.redVerificationDetail({ receipt: red, executedArgv: argv });
console.log(`argv_kept=${JSON.stringify(d.verify_argv) === JSON.stringify(argv)}`);
console.log(`exit_kept=${d.verify_exit_status === 3}`);
console.log(`green_empty=${Object.keys(cv.redVerificationDetail({ receipt: mk(0, '', ''), executedArgv: argv })).length === 0}`);
console.log(`digest_unchanged=${!('verify_argv' in red) && !('verify_exit_status' in red)}`);
const eng = fs.readFileSync(path.join(root, 'src', 'engine', 'autopilot-engine.js'), 'utf8');
console.log(`engine_wired=${/\.\.\.redVerificationDetail\(/.test(eng)}`);
NODE
)"
for k in argv_kept exit_kept green_empty digest_unchanged engine_wired; do
  assert_contains "$RED_OUT" "$k=true" "BL-0223 red verification detail: $k"
done

# BL-0223 follow-up (rawlog): a RED verification writes its complete output beside the ledger.
# RED at 3d09a7d61: 54 passed, 7 failed (file_exists, has_head_beyond_tail, relative_path, size_sha, write_failure_fail_open, truncated_flagged, engine_wired); redVerificationDetail ignored stdout/stderr/rawLogRoot.
RAWLOG_TMP="$(mktemp -d)"
RAWLOG_OUT="$(node - "$REPO_ROOT" "$RAWLOG_TMP" <<'NODE'
'use strict';
const fs = require('fs');
const path = require('path');
const root = process.argv[2];
const tmp = process.argv[3];
const cv = require(path.join(root, 'src', 'engine', 'campaign-verification'));
const verifyCmd = 'echo boom >&2; exit 3';
const argv = cv.verificationArgv(verifyCmd);
const tree = 'a'.repeat(40);
const request = cv.createVerificationRequest({ treeSha: tree, verifyCmd, env: { PATH: '/usr/bin:/bin' } });
const fence = { schema_version: 1, artifact_type: 'implementation_campaign_writer_fence',
  campaign_id: 'c1', status: 'closed', candidate_tree_sha: tree, candidate_commit: 'b'.repeat(40) };
fence.receipt_digest = cv.canonicalDigest({ ...fence });
const co = { schema_version: 1, artifact_type: 'implementation_campaign_checkout_attestation',
  candidate_commit: 'b'.repeat(40), candidate_tree_sha: tree, mode: 'detached',
  worktree_path_digest: 'c'.repeat(64) };
co.receipt_digest = cv.canonicalDigest({ ...co });
const mk = (status, stdout, stderr) => cv.createVerificationReceipt({
  campaignId: 'c1', request, exitStatus: status,
  startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:01Z',
  writerFence: fence, checkoutAttestation: co, executedArgv: argv, stdout, stderr });
const bigOut = `HEAD_RAW\n${'x'.repeat(10000)}\nTAIL_RAW`;
const bigErr = `ERR_HEAD\n${'e'.repeat(6000)}\nERR_TAIL`;
const red = mk(3, bigOut, bigErr);
const digestBefore = red.receipt_digest;
const logRoot = path.join(tmp, 'autopilot', 'campaign-verify-logs', 'c1');
const d = cv.redVerificationDetail({ receipt: red, executedArgv: argv, stdout: bigOut, stderr: bigErr,
  rawLogRoot: logRoot, relativeTo: path.join(tmp, 'autopilot') });
const rl = d.verify_raw_log || {};
const file = rl.path ? path.join(tmp, 'autopilot', rl.path) : '';
const text = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
console.log(`file_exists=${Boolean(text)}`);
console.log(`has_head_beyond_tail=${text.includes('HEAD_RAW') && text.includes('ERR_HEAD') && text.length > 4096}`);
console.log(`relative_path=${rl.path && !path.isAbsolute(rl.path)}`);
console.log(`size_sha=${rl.bytes === Buffer.byteLength(text) && rl.sha256 === require('crypto').createHash('sha256').update(text).digest('hex')}`);
console.log(`ledger_small=${JSON.stringify(d).length < 2000 && !JSON.stringify(d).includes('HEAD_RAW')}`);
console.log(`digest_unchanged=${red.receipt_digest === digestBefore && !('verify_raw_log' in red)}`);
const g = cv.redVerificationDetail({ receipt: mk(0, 'ok', ''), executedArgv: argv, stdout: 'ok', stderr: '',
  rawLogRoot: path.join(tmp, 'green-logs'), relativeTo: tmp });
console.log(`green_no_file=${Object.keys(g).length === 0 && !fs.existsSync(path.join(tmp, 'green-logs'))}`);
const blocker = path.join(tmp, 'blocker');
fs.writeFileSync(blocker, 'file');
let failOpen = false;
try {
  const f = cv.redVerificationDetail({ receipt: red, executedArgv: argv, stdout: bigOut, stderr: bigErr,
    rawLogRoot: path.join(blocker, 'sub'), relativeTo: tmp });
  failOpen = typeof f.verify_raw_log_warning === 'string' && !f.verify_raw_log && f.verify_exit_status === 3;
} catch (_err) { failOpen = false; }
console.log(`write_failure_fail_open=${failOpen}`);
const big = cv.redVerificationDetail({ receipt: red, executedArgv: argv, stdout: 'y'.repeat(1024 * 1024 + 50) + 'END', stderr: '',
  rawLogRoot: path.join(tmp, 'cap'), relativeTo: tmp });
console.log(`truncated_flagged=${Boolean(big.verify_raw_log) && big.verify_raw_log.truncated === true && big.verify_raw_log.bytes < 1024 * 1024 + 500}`);
const eng = fs.readFileSync(path.join(root, 'src', 'engine', 'autopilot-engine.js'), 'utf8');
console.log(`engine_wired=${/rawLogRoot|campaignRawLogLocation/.test(eng)}`);
NODE
)"
rm -rf "$RAWLOG_TMP"
for k in file_exists has_head_beyond_tail relative_path size_sha ledger_small digest_unchanged green_no_file write_failure_fail_open truncated_flagged engine_wired; do
  assert_contains "$RAWLOG_OUT" "$k=true" "rawlog: $k"
done

finalize_test
