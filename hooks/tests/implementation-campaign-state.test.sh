# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# RED at base 80377e7f: AssertionError actual 'invalid_mission_claim' expected
#   'final_panel_seat_unqualified' (unadmitted qc_panel_seats[1] reached claim).
# preservation guard (green at base): override_admitted_seats ['qc_panel[1]'] reaches a
#   claim adapter (spy count >= 1). Incomplete panel with an unadmitted seat is still
#   refused pre-claim (RED at base: same invalid_mission_claim).
. "$(dirname "$0")/lib.sh"
# Ambient mission harness env must not poison hermetic unit tests.
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true

PURE_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const path = require('path');
const root = process.argv[2];
const {
  CAMPAIGN_EVENTS: E,
  CAMPAIGN_STATES: S,
  CampaignStateError,
  campaignIdFor,
  canonicalDigest,
  createCampaignState,
  reduceCampaignState,
  validateInitialCampaignState,
} = require(path.join(root, 'src', 'engine'));

const D = 'a'.repeat(64);
const contract = {
  ticket: 'icc-p1',
  profile: 'poc',
  max_repair_generations: 2,
  max_wall_seconds: 120,
  max_changed_files: 4,
  baseline_churn: 10,
  max_extra_churn: 5,
};
const initial = () => createCampaignState({
  contract,
  contractDigest: D,
  repoIdentity: 'git-common-dir:/fixture',
  startedAt: '2026-07-26T00:00:00.000Z',
});
let sequence = 0;
function event(type, generation, payload = {}, overrides = {}) {
  sequence += 1;
  const elapsed = overrides.elapsed === undefined ? sequence : overrides.elapsed;
  return {
    schema_version: 1,
    event_type: type,
    campaign_id: campaignIdFor('git-common-dir:/fixture', 'icc-p1', D),
    contract_digest: D,
    generation,
    idempotency_key: overrides.key || `event-${sequence}`,
    input_artifact_digest: overrides.input || D,
    output_artifact_digest: overrides.output || D,
    timestamp: overrides.timestamp
      || `2026-07-26T00:00:${String(sequence).padStart(2, '0')}.000Z`,
    stage_identity: overrides.stage || `stage-${generation}`,
    usage: {
      repair_generations: generation,
      elapsed_wall_seconds: elapsed,
      changed_files: overrides.changed === undefined ? 0 : overrides.changed,
      churn: overrides.churn === undefined ? 0 : overrides.churn,
    },
    payload,
  };
}
function apply(state, type, generation, payload, overrides) {
  return reduceCampaignState(state, event(type, generation, payload, overrides));
}
function expectCode(code, fn) {
  try {
    fn();
  } catch (error) {
    assert(error instanceof CampaignStateError);
    assert.strictEqual(error.code, code);
    return;
  }
  assert.fail(`expected ${code}`);
}
function adjudicating(limits = contract) {
  sequence = 0;
  let state = createCampaignState({
    contract: limits,
    contractDigest: D,
    repoIdentity: 'git-common-dir:/fixture',
    startedAt: '2026-07-26T00:00:00.000Z',
  });
  state = apply(state, E.IMPLEMENTATION_STARTED, 0, { sealed_contract: true });
  state = apply(state, E.IMPLEMENTATION_COMPLETED, 0, {
    scope_check_passed: true,
    scope_check_digest: D,
  }, {
    changed: 1,
    churn: 2,
  });
  state = apply(state, E.VERTICAL_VERIFIED, 0, { passed: true, evidence_digest: D }, {
    changed: 1,
    churn: 2,
  });
  return apply(state, E.REVIEW_COMPLETED, 0, { review_digest: D }, {
    changed: 1,
    churn: 2,
  });
}

sequence = 0;
let state = initial();
state = apply(state, E.IMPLEMENTATION_STARTED, 0, { sealed_contract: true });
state = apply(state, E.IMPLEMENTATION_COMPLETED, 0, {
  scope_check_passed: true,
  scope_check_digest: D,
}, {
  changed: 1,
  churn: 2,
});
state = apply(state, E.VERTICAL_VERIFIED, 0, { passed: true, evidence_digest: D }, {
  changed: 1,
  churn: 2,
});
state = apply(state, E.REVIEW_COMPLETED, 0, { review_digest: D }, {
  changed: 1,
  churn: 2,
});
state = apply(state, E.REPAIR_AUTHORIZED, 1, {
  registry_complete: true,
  registry_digest: D,
  repair_gate_passed: true,
  repair_gate_digest: D,
}, { changed: 1, churn: 2 });
state = apply(state, E.REPAIR_STARTED, 1, { sealed_contract: true }, {
  changed: 1,
  churn: 2,
});
state = apply(state, E.REPAIR_COMPLETED, 1, {
  scope_check_passed: true,
  scope_check_digest: D,
}, {
  changed: 2,
  churn: 4,
});
state = apply(state, E.VERTICAL_VERIFIED, 1, { passed: true, evidence_digest: D }, {
  changed: 2,
  churn: 4,
});
state = apply(state, E.REVIEW_COMPLETED, 1, { review_digest: D }, {
  changed: 2,
  churn: 4,
});
expectCode('MISSING_FIELD', () => apply(state, E.TERMINAL_READY, 1, {
  reason: 'must not omit lifecycle provenance',
  registry_complete: true,
  registry_digest: D,
  convergence_digest: D,
}, {
  changed: 2,
  churn: 4,
}));
const terminalEvent = event(E.TERMINAL_READY, 1, {
  reason: 'acceptance verified',
  registry_complete: true,
  registry_digest: D,
  convergence_digest: D,
  lifecycle_receipt_ref: 'unknown',
}, {
  changed: 2,
  churn: 4,
});
state = reduceCampaignState(state, terminalEvent);
assert.strictEqual(state.phase, S.TERMINAL_READY);
assert.strictEqual(state.generation, 1);
assert.strictEqual(reduceCampaignState(state, terminalEvent), state);
assert.notStrictEqual(
  campaignIdFor('git-common-dir:/fixture', 'icc-p1', D),
  campaignIdFor('git-common-dir:/fixture', 'icc-p1', 'b'.repeat(64)),
);
assert.strictEqual(validateInitialCampaignState(initial()), true);
expectCode('INVALID_STATE_IDENTITY', () => validateInitialCampaignState({
  ...initial(),
  campaign_id: `campaign-v1-${'b'.repeat(64)}`,
}));

sequence = 0;
const resumed = apply(initial(), E.RESUMED, 0, {});
assert.strictEqual(resumed.phase, S.PREPARED);
assert.strictEqual(resumed.event_count, 1);
expectCode('RESUME_ARTIFACT_DRIFT', () => apply(
  initial(),
  E.RESUMED,
  0,
  {},
  { output: 'b'.repeat(64) },
));
expectCode('RESUME_GROWTH_DRIFT', () => apply(
  initial(),
  E.RESUMED,
  0,
  {},
  { changed: 1 },
));
expectCode('WALL_BUDGET_EXHAUSTED', () => apply(
  initial(),
  E.IMPLEMENTATION_STARTED,
  0,
  { sealed_contract: true },
  {
    elapsed: 120,
    timestamp: '2026-07-26T00:02:00.000Z',
  },
));

let followUp = adjudicating();
followUp = apply(
  followUp,
  E.TERMINAL_FOLLOW_UP,
  0,
  {
    reason: 'bounded follow-up required',
    registry_complete: true,
    registry_digest: D,
    convergence_digest: D,
    follow_up_digest: D,
    lifecycle_receipt_ref: 'unknown',
  },
  { changed: 1, churn: 2 },
);
assert.strictEqual(followUp.phase, S.TERMINAL_FOLLOW_UP);

sequence = 0;
const stopped = apply(
  initial(),
  E.TERMINAL_STOP,
  0,
  { reason: 'operator stop', stop_receipt_digest: D },
);
assert.strictEqual(stopped.phase, S.TERMINAL_STOP);

sequence = 0;
expectCode('INVALID_TRANSITION', () => apply(
  initial(),
  E.REVIEW_COMPLETED,
  0,
  { review_digest: D },
));

sequence = 0;
expectCode('UNSEALED_MUTATION', () => apply(
  initial(),
  E.IMPLEMENTATION_STARTED,
  0,
  { sealed_contract: false },
));

sequence = 0;
let leased = apply(initial(), E.IMPLEMENTATION_STARTED, 0, { sealed_contract: true });
expectCode('LIVE_LEASE_CONFLICT', () => apply(
  leased,
  E.RESUMED,
  0,
  {},
  { stage: 'other-stage' },
));
expectCode('LIVE_LEASE_CONFLICT', () => apply(
  leased,
  E.RESUMED,
  0,
  {},
  { stage: 'stage-0' },
));
expectCode('SCOPE_CHECK_REQUIRED', () => apply(
  leased,
  E.IMPLEMENTATION_COMPLETED,
  0,
  { scope_check_passed: false, scope_check_digest: D },
));

sequence = 0;
let vertical = apply(initial(), E.IMPLEMENTATION_STARTED, 0, { sealed_contract: true });
vertical = apply(vertical, E.IMPLEMENTATION_COMPLETED, 0, {
  scope_check_passed: true,
  scope_check_digest: D,
});
expectCode('VERTICAL_EVIDENCE_REQUIRED', () => apply(
  vertical,
  E.VERTICAL_VERIFIED,
  0,
  { passed: true, evidence_digest: 'bad' },
));

sequence = 0;
let verticalRepair = apply(initial(), E.IMPLEMENTATION_STARTED, 0, {
  sealed_contract: true,
});
verticalRepair = apply(verticalRepair, E.IMPLEMENTATION_COMPLETED, 0, {
  scope_check_passed: true,
  scope_check_digest: D,
});
verticalRepair = apply(verticalRepair, E.REPAIR_AUTHORIZED, 1, {
  registry_complete: true,
  registry_digest: D,
  repair_gate_passed: true,
  repair_gate_digest: D,
});
assert.strictEqual(verticalRepair.phase, S.REPAIRING);
assert.strictEqual(verticalRepair.generation, 1);

let adjudicated = adjudicating();
expectCode('REGISTRY_INCOMPLETE', () => apply(
  adjudicated,
  E.REPAIR_AUTHORIZED,
  1,
  {
    registry_complete: false,
    registry_digest: D,
    repair_gate_passed: true,
    repair_gate_digest: D,
  },
  { changed: 1, churn: 2 },
));
expectCode('REPAIR_GATE_REQUIRED', () => apply(
  adjudicated,
  E.REPAIR_AUTHORIZED,
  1,
  {
    registry_complete: true,
    registry_digest: D,
    repair_gate_passed: false,
    repair_gate_digest: D,
  },
  { changed: 1, churn: 2 },
));

const noRepairContract = { ...contract, max_repair_generations: 0 };
adjudicated = adjudicating(noRepairContract);
expectCode('REPAIR_BUDGET_EXCEEDED', () => apply(
  adjudicated,
  E.REPAIR_AUTHORIZED,
  1,
  {
    registry_complete: true,
    registry_digest: D,
    repair_gate_passed: true,
    repair_gate_digest: D,
  },
  { changed: 1, churn: 2 },
));

sequence = 0;
let progressed = apply(initial(), E.IMPLEMENTATION_STARTED, 0, { sealed_contract: true });
progressed = apply(progressed, E.IMPLEMENTATION_COMPLETED, 0, {
  scope_check_passed: true,
  scope_check_digest: D,
}, {
  changed: 1,
  churn: 2,
});
expectCode('BUDGET_RESET', () => apply(
  progressed,
  E.RESUMED,
  0,
  {},
  { changed: 0, churn: 2 },
));
expectCode('WALL_CLOCK_RESET', () => apply(
  progressed,
  E.RESUMED,
  0,
  {},
  { elapsed: 0, changed: 1, churn: 2 },
));

sequence = 0;
const first = event(E.IMPLEMENTATION_STARTED, 0, { sealed_contract: true }, { key: 'same' });
leased = reduceCampaignState(initial(), first);
const conflicting = {
  ...first,
  output_artifact_digest: 'b'.repeat(64),
};
expectCode('IDEMPOTENCY_CONFLICT', () => reduceCampaignState(leased, conflicting));
expectCode('UNKNOWN_FIELD', () => apply(
  initial(),
  E.IMPLEMENTATION_STARTED,
  0,
  { sealed_contract: true, unexpected: true },
));
expectCode('ARTIFACT_CHAIN_BROKEN', () => apply(
  initial(),
  E.IMPLEMENTATION_STARTED,
  0,
  { sealed_contract: true },
  { input: 'b'.repeat(64) },
));
adjudicated = adjudicating();
expectCode('REGISTRY_INCOMPLETE', () => apply(
  adjudicated,
  E.TERMINAL_READY,
  0,
  {
    reason: 'invalid incomplete registry',
    registry_complete: false,
    registry_digest: D,
    convergence_digest: D,
    lifecycle_receipt_ref: 'unknown',
  },
  { changed: 1, churn: 2 },
));

sequence = 0;
const mutationStart = event(
  E.IMPLEMENTATION_STARTED,
  0,
  { sealed_contract: true },
  { key: 'mutation-start', stage: 'owned-stage' },
);
const mutationLeased = reduceCampaignState(initial(), mutationStart);
const failureDigest = 'b'.repeat(64);
const mutationFailure = event(
  E.MUTATION_FAILED,
  0,
  {
    reason: 'runner exited after mutation may have started',
    failure_receipt_digest: failureDigest,
    possibly_effectful: true,
  },
  {
    key: 'mutation-failed',
    stage: 'owned-stage',
    output: canonicalDigest({ kind: 'campaign_terminal', digest: failureDigest }),
  },
);
const mutationStopped = reduceCampaignState(mutationLeased, mutationFailure);
assert.strictEqual(mutationStopped.phase, S.TERMINAL_STOP);
assert.strictEqual(mutationStopped.live_lease, null);
assert.strictEqual(
  mutationStopped.terminal_reason,
  'runner exited after mutation may have started',
);
assert.strictEqual(
  reduceCampaignState(mutationStopped, mutationFailure),
  mutationStopped,
);
expectCode('IDEMPOTENCY_CONFLICT', () => reduceCampaignState(mutationStopped, {
  ...mutationFailure,
  payload: {
    ...mutationFailure.payload,
    reason: 'changed replay must conflict',
  },
}));
expectCode('LEASE_FENCED', () => reduceCampaignState(mutationLeased, {
  ...mutationFailure,
  idempotency_key: 'wrong-owner-failure',
  stage_identity: 'other-stage',
}));
expectCode('MUTATION_FAILURE_EVIDENCE_REQUIRED', () => reduceCampaignState(
  mutationLeased,
  {
    ...mutationFailure,
    idempotency_key: 'no-effect-failure',
    payload: {
      ...mutationFailure.payload,
      possibly_effectful: false,
    },
  },
));

// RED at dec4a01b: controller MUTATION_FAILED wrapping campaign_terminal +
// repair_lineage digested the wrapper while the reducer recomputed {kind, digest}
// only → MUTATION_FAILURE_EVIDENCE_REQUIRED. Both sides now bind the same
// reference (kind + failure-receipt digest + repair_lineage when present);
// omitting lineage from the digest or naming the wrong receipt is still refused.
const repairLineageStub = {
  lineage_id: `campaign-v1-${'c'.repeat(64)}`,
  branch: 'owned-branch',
};
const lineageControllerDigest = canonicalDigest({
  kind: 'campaign_terminal',
  digest: failureDigest,
  repair_lineage: repairLineageStub,
});
expectCode('MUTATION_FAILURE_EVIDENCE_REQUIRED', () => reduceCampaignState(
  mutationLeased,
  {
    ...mutationFailure,
    idempotency_key: 'lineage-wrong-digest',
    output_artifact_digest: canonicalDigest({
      kind: 'campaign_terminal',
      digest: failureDigest,
    }),
    payload: {
      ...mutationFailure.payload,
      repair_lineage: repairLineageStub,
    },
  },
));
const lineageControllerBinding = reduceCampaignState(mutationLeased, {
  ...mutationFailure,
  idempotency_key: 'lineage-controller-binding',
  output_artifact_digest: lineageControllerDigest,
  payload: {
    ...mutationFailure.payload,
    repair_lineage: repairLineageStub,
  },
});
assert.strictEqual(lineageControllerBinding.phase, S.TERMINAL_STOP);
assert.strictEqual(lineageControllerBinding.live_lease, null);

console.log('valid_terminal=true');
console.log('contract_digest_namespaces_campaign=true');
console.log('valid_resume=true');
console.log('valid_follow_up=true');
console.log('valid_stop=true');
console.log('idempotent_terminal=true');
console.log('skipped_phase_rejected=true');
console.log('unsealed_mutation_rejected=true');
console.log('second_live_lease_rejected=true');
console.log('scope_gate_required=true');
console.log('vertical_evidence_required=true');
console.log('vertical_repair_authorized=true');
console.log('registry_completeness_required=true');
console.log('repair_gate_required=true');
console.log('repair_ceiling_enforced=true');
console.log('resume_budget_reset_rejected=true');
console.log('resume_clock_reset_rejected=true');
console.log('idempotency_conflict_rejected=true');
console.log('payload_unknown_field_rejected=true');
console.log('artifact_chain_break_rejected=true');
console.log('terminal_registry_required=true');
console.log('initial_identity_recomputed=true');
console.log('resume_authority_preserved=true');
console.log('mutation_requires_remaining_wall_budget=true');
console.log('mutation_failure_terminalizes_lease=true');
console.log('mutation_failure_replay_safe=true');
console.log('mutation_failure_owner_fenced=true');
console.log('mutation_failure_effect_state_required=true');
console.log('mutation_failure_lineage_digest_refused=true');
console.log('mutation_failure_controller_binding_accepted=true');
NODE
)"
PURE_EXIT=$?
assert_exit_code "$PURE_EXIT" "0" "pure campaign state-table process exits zero"
for key in valid_terminal contract_digest_namespaces_campaign valid_resume valid_follow_up valid_stop \
  idempotent_terminal skipped_phase_rejected \
  unsealed_mutation_rejected second_live_lease_rejected scope_gate_required \
  vertical_evidence_required vertical_repair_authorized registry_completeness_required repair_gate_required \
  repair_ceiling_enforced resume_budget_reset_rejected resume_clock_reset_rejected \
  idempotency_conflict_rejected payload_unknown_field_rejected \
  artifact_chain_break_rejected terminal_registry_required initial_identity_recomputed \
  resume_authority_preserved mutation_requires_remaining_wall_budget \
  mutation_failure_terminalizes_lease mutation_failure_replay_safe \
  mutation_failure_owner_fenced mutation_failure_effect_state_required \
  mutation_failure_lineage_digest_refused mutation_failure_controller_binding_accepted; do
  assert_contains "$PURE_OUT" "$key=true" "pure reducer proves $key"
done

SBX="$TEST_TMP/repo"
mkdir -p "$SBX/.claude"
git -C "$SBX" init -q
git -C "$SBX" config user.email "<email>"
git -C "$SBX" config user.name "Campaign State Test"
write_mission_governance "$SBX/.claude/owner-kernel-governance.json" shadow
printf 'fixture\n' > "$SBX/README.md"
# The suite parks ledgers under $SBX/.autopilot/; intake now re-derives the contract
# checker's clean-tree rule before the claim, so the sandbox ignores it like a real repo.
printf '.autopilot/\n' > "$SBX/.gitignore"
git -C "$SBX" add .
git -C "$SBX" commit -qm "fixture"
BASE_SHA="$(git -C "$SBX" rev-parse HEAD)"
COMMON_RAW="$(git -C "$SBX" rev-parse --git-common-dir)"
COMMON_DIR="$(realpath "$SBX/$COMMON_RAW")"
mkdir -p "$TEST_TMP/campaign" "$TEST_TMP/drift-campaign"
CONTRACT="$TEST_TMP/campaign/campaign.json"
SEAL="$TEST_TMP/campaign/campaign.seal.json"
PROMPT="$TEST_TMP/prompt.txt"
printf 'bounded implementation\n' > "$PROMPT"
node - "$CONTRACT" "$COMMON_DIR" "$BASE_SHA" <<'NODE'
const fs = require('fs');
const [target, commonDir, base] = process.argv.slice(2);
const contract = {
  schema_version: 1,
  ticket: 'icc-p1-intake',
  profile: 'poc',
  mission_grant_ref: null,
  repo_identity: `git-common-dir:${commonDir}`,
  base_sha: base,
  branch: 'impl/icc-p1-intake',
  vertical_acceptance: ['one vertical slice'],
  allowed_path_prefixes: ['src/'],
  max_changed_files: 4,
  baseline_churn: 10,
  max_growth_ratio: 1.5,
  max_extra_churn: 5,
  max_repair_generations: 2,
  max_wall_seconds: 120,
  verify_cmd: 'node fixture.js',
  rubric_ids: ['R1'],
};
fs.writeFileSync(target, `${JSON.stringify(contract, null, 2)}\n`);
NODE
node "$REPO_ROOT/scripts/implementation-campaign-check.js" seal \
  --contract "$CONTRACT" --repo "$SBX" --mission-mode shadow --out "$SEAL" >/dev/null
assert_exit_code "$?" "0" "state fixture campaign contract seals"

DRIFT_CONTRACT="$TEST_TMP/drift-campaign/campaign.json"
DRIFT_SEAL="$TEST_TMP/drift-campaign/campaign.seal.json"
cp "$CONTRACT" "$DRIFT_CONTRACT"
node "$REPO_ROOT/scripts/implementation-campaign-check.js" seal \
  --contract "$DRIFT_CONTRACT" --repo "$SBX" --mission-mode shadow \
  --out "$DRIFT_SEAL" >/dev/null
node - "$DRIFT_CONTRACT" <<'NODE'
const fs = require('fs');
const target = process.argv[2];
const value = JSON.parse(fs.readFileSync(target, 'utf8'));
value.max_changed_files = 3;
fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
NODE

INTAKE_OUT="$(node - "$REPO_ROOT" "$SBX" "$CONTRACT" "$SEAL" "$PROMPT" "$BASE_SHA" \
  "$DRIFT_CONTRACT" "$DRIFT_SEAL" <<'NODE'
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const [
  root,
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  driftContract,
  driftSeal,
] = process.argv.slice(2);
const {
  AutopilotEngine,
  campaignIdFor,
  normalizeCampaignArtifactReference,
  runCampaignIntake,
} = require(path.join(root, 'src', 'engine'));
const {
  createMissionState,
  reduceMissionState,
  sha256: missionSha256,
} = require(path.join(root, 'src', 'engine', 'mission-convergence'));
const {
  IDENTITY_SCHEME_V2,
  missionCampaignIdFor,
  missionSubjectDigest,
} = require(path.join(root, 'src', 'engine', 'mission-campaign-identity'));
const workOrder = require(path.join(root, 'src', 'engine', 'work-order'));
const { sealSessionMarker } = require(path.join(root, 'hooks', 'tests', 'lib', 'session-marker'));
const roster = {
  reviewer_engine: 'fixture-reviewer',
  reviewer_effort: 'high',
  reviewer_runner: 'fixture',
  reviewer_qualified: true,
  min_panel_size: 1,
  qc_panel_seats_complete: true,
  qc_panel_seats: [{
    role: 'qc',
    runner: 'cc-shim',
    model: 'fixture-reviewer',
    effort: 'high',
    endpoint: null,
    family: 'fixture',
  }],
  fallback_ladder: [
    { runner: 'cc-shim', model: 'fixture-reviewer', effort: 'high', family: 'fixture' },
  ],
  implementer_engine: 'fixture-implementer',
  implementer_effort: 'high',
  implementer_runner: 'fixture',
  loop_max_rounds: 5,
  loop_convergence_verdict: 'SHIP-AS-IS',
};
const order = [];
function resetControllerWorkOrderFixture(campaignId, graphNode, attempt = 1) {
  const commonDir = workOrder.resolveGitCommonDir(repo);
  const exactPath = workOrder.workOrderPath(commonDir, campaignId, graphNode, attempt);
  fs.rmSync(path.dirname(exactPath), { recursive: true, force: true });
}
const adapters = {
  now: () => '2026-07-26T00:00:00.000Z',
  missionClaim() {
    order.push('mission');
    return { owner: 'mission', status: 'claimed', claim_id: 'claim-1' };
  },
  releaseMission() {
    return { owner: 'mission_release', status: 'released' };
  },
  readiness() {
    order.push('provider_readiness');
    return { owner: 'provider_readiness', status: 'ready' };
  },
  contextGate() {
    order.push('context_window');
    return { owner: 'context_window', status: 'ready' };
  },
  occupancy() {
    order.push('worktree_lifecycle');
    return { owner: 'worktree_lifecycle', status: 'ready' };
  },
  claimGeneration() {
    order.push('campaign_generation');
    return {
      owner: 'campaign_generation',
      status: 'claimed',
      generation: 1,
      nonce: 'n',
      ledger: path.join(repo, '.autopilot', 'injected-ledger.jsonl'),
      stage_identity: 'run-ledger:1:n',
    };
  },
};
const admitted = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  roster,
}, adapters);
console.log(`ordered=${order.join(',')}`);
console.log(`admitted=${admitted.status}`);
console.log(`step_order=${admitted.steps.map((entry) => entry.owner).join(',')}`);
console.log(`full_enforcement=${admitted.full_enforcement}`);

let unpairedMissionCalls = 0;
const unpaired = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  roster,
}, {
  ...adapters,
  releaseMission: undefined,
  missionClaim() {
    unpairedMissionCalls += 1;
    return { owner: 'mission', status: 'claimed', claim_id: 'must-not-run' };
  },
});
console.log(`unpaired_code=${unpaired.rejection.code}`);
console.log(`unpaired_mission_calls=${unpairedMissionCalls}`);

let thrownMissionReleaseCalls = 0;
const thrownMission = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  roster,
}, {
  ...adapters,
  missionClaim() {
    throw new Error('claim adapter failed before returning authority');
  },
  releaseMission() {
    thrownMissionReleaseCalls += 1;
    return { owner: 'mission_release', status: 'released' };
  },
});
console.log(`thrown_mission_code=${thrownMission.rejection.code}`);
console.log(`thrown_mission_release_calls=${thrownMissionReleaseCalls}`);

let malformedMissionReleaseCalls = 0;
const malformedMission = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  roster,
}, {
  ...adapters,
  missionClaim() {
    return { owner: 'mission', status: 'claimed', claim_id: '' };
  },
  releaseMission() {
    malformedMissionReleaseCalls += 1;
    return { owner: 'mission_release', status: 'released' };
  },
});
console.log(`malformed_mission_code=${malformedMission.rejection.code}`);
console.log(`malformed_mission_release_calls=${malformedMissionReleaseCalls}`);

const shadowed = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  roster,
}, {
  ...adapters,
  readiness() {
    return {
      owner: 'provider_readiness',
      status: 'ready',
      enforcement: 'shadow',
    };
  },
});
console.log(`shadow_full_enforcement=${shadowed.full_enforcement}`);
console.log(`shadow_axes=${shadowed.shadow_axes.join(',')}`);

let releaseCalls = 0;
const rejected = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  roster,
}, {
  ...adapters,
  readiness() {
    return {
      owner: 'provider_readiness',
      status: 'rejected',
      code: 'provider_not_ready',
      reason: 'not ready',
    };
  },
  releaseMission() {
    releaseCalls += 1;
    return { owner: 'mission_release', status: 'released' };
  },
});
console.log(`rejected=${rejected.status}`);
console.log(`release_calls=${releaseCalls}`);
console.log(`no_effect_zero=${rejected.pre_spend_no_effect_receipt.actual_usage.model_attempts}`);

let thrownReleaseCalls = 0;
const thrown = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  roster,
}, {
  ...adapters,
  readiness() {
    throw new Error('adapter fault');
  },
  releaseMission() {
    thrownReleaseCalls += 1;
    return { owner: 'mission_release', status: 'released' };
  },
});
console.log(`adapter_fault=${thrown.rejection.code}`);
console.log(`adapter_fault_release_calls=${thrownReleaseCalls}`);

let invalidTimeReleaseCalls = 0;
const invalidTime = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  observedAt: 'not-a-timestamp',
  roster,
}, {
  ...adapters,
  releaseMission() {
    invalidTimeReleaseCalls += 1;
    return { owner: 'mission_release', status: 'released' };
  },
});
console.log(`invalid_time_status=${invalidTime.status}`);
console.log(`invalid_time_code=${invalidTime.rejection.code}`);
console.log(`invalid_time_release_calls=${invalidTimeReleaseCalls}`);

const originalContractBytes = fs.readFileSync(contractPath);
const originalSealBytes = fs.readFileSync(sealPath);
let raceReleaseCalls = 0;
let raced;
try {
  raced = runCampaignIntake({
    repo,
    contractPath,
    sealPath,
    promptFile,
    base,
    branch: 'impl/icc-p1-intake',
    roster,
  }, {
    ...adapters,
    missionClaim() {
      const changed = JSON.parse(originalContractBytes.toString('utf8'));
      changed.max_changed_files -= 1;
      fs.writeFileSync(contractPath, `${JSON.stringify(changed, null, 2)}\n`);
      fs.unlinkSync(sealPath);
      const sealed = spawnSync(process.execPath, [
        path.join(root, 'scripts', 'implementation-campaign-check.js'),
        'seal',
        '--contract', contractPath,
        '--repo', repo,
        '--mission-mode', 'shadow',
        '--out', sealPath,
      ], {
        cwd: repo,
        encoding: 'utf8',
      });
      if (sealed.status !== 0) throw new Error(sealed.stderr || 'race seal failed');
      return { owner: 'mission', status: 'claimed', claim_id: 'claim-race' };
    },
    releaseMission() {
      raceReleaseCalls += 1;
      return { owner: 'mission_release', status: 'released' };
    },
  });
} finally {
  fs.writeFileSync(contractPath, originalContractBytes);
  fs.writeFileSync(sealPath, originalSealBytes);
}
console.log(`race_code=${raced.rejection.code}`);
console.log(`race_release_calls=${raceReleaseCalls}`);

const markers = { runner: 0, worktree: 0 };
const engine = new AutopilotEngine({
  cwd: repo,
  implementationDispatcher() {
    markers.runner += 1;
    throw new Error('runner must not start');
  },
  gitWorktreeAdd() {
    markers.worktree += 1;
    throw new Error('worktree must not be created');
  },
});
const missing = engine.runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignContract: path.join(repo, 'missing-contract.json'),
});
const omitted = engine.runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
});
const drifted = engine.runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignManaged: true,
  campaignContract: driftContract,
  campaignSeal: driftSeal,
});
const priorLevel = process.env.AUTOPILOT_LEVEL;
process.env.AUTOPILOT_LEVEL = 'l6';
const prohibitedLegacy = new AutopilotEngine({
  cwd: repo,
  implementationDispatcher() {
    markers.runner += 1;
    throw new Error('L6 legacy runner must not start');
  },
}).runLegacyImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
});
const conflictingMode = engine.runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignContract: contractPath,
  legacyUnmanaged: true,
});
if (priorLevel === undefined) delete process.env.AUTOPILOT_LEVEL;
else process.env.AUTOPILOT_LEVEL = priorLevel;
let preflightIntakeCalls = 0;
const invalidMax = new AutopilotEngine({
  cwd: repo,
  campaignIntake() {
    preflightIntakeCalls += 1;
    throw new Error('campaign intake must not run after local preflight rejection');
  },
}).runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignContract: contractPath,
  maxRounds: 0,
});
console.log(`missing_phase=${missing.phase}`);
console.log(`missing_rounds=${missing.rounds}`);
console.log(`omitted_phase=${omitted.phase}`);
console.log(`omitted_rounds=${omitted.rounds}`);
console.log(`drift_phase=${drifted.phase}`);
console.log(`drift_code=${drifted.campaign_control.rejection.code}`);
console.log(`legacy_api_status=${prohibitedLegacy.status}`);
console.log(`legacy_api_code=${prohibitedLegacy.campaign_control.status}`);
console.log(`conflicting_mode_status=${conflictingMode.status}`);
console.log(`conflicting_mode_code=${conflictingMode.campaign_control.status}`);
console.log(`runner_calls=${markers.runner}`);
console.log(`worktree_calls=${markers.worktree}`);
console.log(`invalid_max_phase=${invalidMax.phase}`);
console.log(`invalid_max_intake_calls=${preflightIntakeCalls}`);

const campaignId = campaignIdFor(
  admitted.current_state.repo_identity,
  admitted.contract.ticket,
  'c'.repeat(64),
);
const campaignLedger = path.join(repo, '.autopilot', 'identity-ledger.jsonl');
function campaignControlFixture(nonce, initialState = admitted.current_state) {
  // Per-nonce ticket becomes the controller graph_node so sequential fixture
  // scenarios do not attach one shared active controller Work Order (which would
  // correctly preserve joint-budget usage across independent cases). Production
  // still attaches the exact active record when the same root/node is re-entered.
  const ticket = `t-${String(nonce).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48) || 'x'}`;
  return {
    status: 'admitted',
    campaign_id: campaignId,
    contract_digest: 'c'.repeat(64),
    contract: {
      ...admitted.contract,
      ticket,
      verify_cmd: 'fixture verify',
      max_repair_generations: 2,
    },
    contract_path: contractPath,
    seal_path: sealPath,
    current_state: initialState,
    generation_claim: {
      ledger: campaignLedger,
      generation: 1,
      nonce,
      stage_identity: `run-ledger:1:${nonce}`,
    },
    full_enforcement: false,
    shadow_axes: ['mission'],
    steps: [],
  };
}

const terminalOrder = [];
const terminalContractPath = path.join(repo, '..', 'mission-terminal-campaign.json');
const terminalContract = {
  ...admitted.contract,
  mission_grant_ref: 'd'.repeat(64),
  mission_runtime: {
    schema_version: 1,
    root_run_id: 'mission-runtime-engine-test',
    mission_lineage_id: `lineage-v1-${'a'.repeat(64)}`,
    mission_policy_digest: 'b'.repeat(64),
    mission_graph_digest: 'c'.repeat(64),
    graph_node_id: 'engine-terminal',
    // sha256(canonicalJson({ id: 'engine-terminal' }))
    graph_node_digest: 'a364b1f098ef0ad525ced4fe7bc980e285103e86f7717a0532a83fd09e03160f',
  },
};
const terminalContractBytes = `${JSON.stringify(terminalContract, null, 2)}\n`;
fs.writeFileSync(terminalContractPath, terminalContractBytes);
const terminalContractDigest = crypto.createHash('sha256')
  .update(terminalContractBytes)
  .digest('hex');
const terminalCampaignId = `campaign-v1-${'f'.repeat(64)}`;
const terminalClaimId = `claim-v1-${'1'.repeat(64)}`;
function durableFailureControl() {
  return {
    ...campaignControlFixture('durable-failure'),
    campaign_id: terminalCampaignId,
    contract_digest: terminalContractDigest,
    contract: terminalContract,
    contract_path: terminalContractPath,
    mission_claim: {
      claim_id: terminalClaimId,
      campaign_id: `campaign-v1-${'2'.repeat(64)}`,
    },
    current_state: {
      ...admitted.current_state,
      phase: 'IMPLEMENTING',
      generation: 0,
      event_count: 1,
      live_lease: {
        stage_identity: 'campaign-mutation:0',
        generation: 0,
        acquired_at: '2026-07-26T00:00:00.000Z',
      },
    },
    generation_claim: {
      ledger: campaignLedger,
      generation: 1,
      nonce: 'durable-failure',
      stage_identity: 'run-ledger:1:durable-failure',
      durable_journal: true,
    },
  };
}
let terminalEventInput = null;
let terminalMissionInput = null;
const terminalStore = {
  load() {
    return {
      mission_lineage_id: terminalContract.mission_runtime.mission_lineage_id,
      mission_policy_digest: terminalContract.mission_runtime.mission_policy_digest,
      mission_graph_digest: terminalContract.mission_runtime.mission_graph_digest,
      execution_graph: {
        graph_digest: terminalContract.mission_runtime.mission_graph_digest,
        nodes: [{ id: terminalContract.mission_runtime.graph_node_id }],
      },
      claims: {
        [terminalClaimId]: {
          claim_id: terminalClaimId,
          graph_node_id: terminalContract.mission_runtime.graph_node_id,
          // Mission campaign identity on the claim (not ICC campaign-v1-f…).
          campaign_id: `campaign-v1-${'2'.repeat(64)}`,
        },
      },
    };
  },
  save() { return true; },
  journalTerminal() { return { status: 'journaled' }; },
  markTerminalApplied() { return true; },
};
const durableTerminalEngine = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:05.000Z',
  missionCampaignStore: terminalStore,
  campaignEventAppender(input) {
    terminalOrder.push('icc');
    terminalEventInput = input;
    return {
      status: 'appended',
      event: {
        event_type: input.eventType,
        timestamp: input.observedAt,
      },
      state: {
        ...input.campaignControl.current_state,
        phase: 'TERMINAL_STOP',
        live_lease: null,
        event_count: input.campaignControl.current_state.event_count + 1,
      },
    };
  },
  missionTerminalReconciler(input) {
    terminalOrder.push('mission');
    terminalMissionInput = input;
    return { status: 'applied' };
  },
  campaignAdmissionCompleter() {
    terminalOrder.push('complete');
    return { status: 'completed' };
  },
});
const durableFailure = durableTerminalEngine.terminalizeManagedCampaignFailure({
  campaignControl: durableFailureControl(),
  reason: 'fixture mutation failed after dispatch',
  phase: 'implementation',
  cwd: repo,
});
console.log(`durable_failure_status=${durableFailure.status}`);
console.log(`durable_failure_order=${terminalOrder.join(',')}`);
console.log(`durable_failure_event=${terminalEventInput.eventType}`);
console.log(`durable_failure_effect=${terminalEventInput.payload.possibly_effectful}`);
console.log(`durable_failure_frozen_time=${
  terminalEventInput.observedAt === terminalMissionInput.observedAt
}`);
console.log(`durable_failure_icc_id=${terminalMissionInput.iccCampaignId === terminalCampaignId}`);
console.log(`durable_failure_mission_claim=${terminalMissionInput.claimId === terminalClaimId}`);

let rejectedCompletionCalls = 0;
const rejectedTerminalEngine = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:06.000Z',
  missionCampaignStore: terminalStore,
  campaignEventAppender: durableTerminalEngine.campaignEventAppender,
  missionTerminalReconciler() {
    return { status: 'rejected', reason: 'fixture Mission CAS rejection' };
  },
  campaignAdmissionCompleter() {
    rejectedCompletionCalls += 1;
    return { status: 'completed' };
  },
});
const rejectedTerminal = rejectedTerminalEngine.terminalizeManagedCampaignFailure({
  campaignControl: durableFailureControl(),
  reason: 'fixture rejected reconciliation',
  phase: 'implementation',
  cwd: repo,
});
console.log(`rejected_terminal_phase=${rejectedTerminal.phase}`);
console.log(`rejected_terminal_completion_calls=${rejectedCompletionCalls}`);

let phaseResumeImplementationCalls = 0;
let phaseResumeReleaseCalls = 0;
const resumedPastMutation = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:01.000Z',
  campaignIntake() {
    return campaignControlFixture('phase-resume', {
      ...admitted.current_state,
      phase: 'VERTICAL_VERIFICATION',
    });
  },
  campaignAdmissionReleaser() {
    phaseResumeReleaseCalls += 1;
    return { status: 'released' };
  },
  implementationDispatcher() {
    phaseResumeImplementationCalls += 1;
    throw new Error('non-PREPARED resume must not replay implementation');
  },
}).runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignContract: contractPath,
  resume: true,
});
console.log(`phase_resume_status=${resumedPastMutation.status}`);
console.log(`phase_resume_calls=${phaseResumeImplementationCalls}`);
console.log(`phase_resume_release_calls=${phaseResumeReleaseCalls}`);

let fileBudgetImplementationCalls = 0;
let fileBudgetReleaseCalls = 0;
const exhaustedFileState = JSON.parse(JSON.stringify(admitted.current_state));
exhaustedFileState.usage.changed_files = exhaustedFileState.limits.max_changed_files;
const exhaustedFileBudget = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:01.000Z',
  campaignIntake() {
    return campaignControlFixture('file-budget', exhaustedFileState);
  },
  campaignAdmissionReleaser() {
    fileBudgetReleaseCalls += 1;
    return { status: 'released' };
  },
  implementationDispatcher() {
    fileBudgetImplementationCalls += 1;
    throw new Error('file-exhausted campaign must not dispatch implementation');
  },
}).runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignContract: contractPath,
});
console.log(`file_budget_phase=${exhaustedFileBudget.phase}`);
console.log(`file_budget_calls=${fileBudgetImplementationCalls}`);
console.log(`file_budget_release_calls=${fileBudgetReleaseCalls}`);

let churnBudgetImplementationCalls = 0;
const exhaustedChurnState = JSON.parse(JSON.stringify(admitted.current_state));
exhaustedChurnState.usage.churn = exhaustedChurnState.limits.max_churn;
const exhaustedChurnBudget = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:01.000Z',
  campaignIntake() {
    return campaignControlFixture('churn-budget', exhaustedChurnState);
  },
  campaignAdmissionReleaser() {
    return { status: 'released' };
  },
  implementationDispatcher() {
    churnBudgetImplementationCalls += 1;
    throw new Error('churn-exhausted campaign must not dispatch implementation');
  },
}).runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignContract: contractPath,
});
console.log(`churn_budget_phase=${exhaustedChurnBudget.phase}`);
console.log(`churn_budget_calls=${churnBudgetImplementationCalls}`);

let resumeInspectCalls = 0;
let admissionReleaseCalls = 0;
const preconditionEngine = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:01.000Z',
  campaignIntake() {
    return campaignControlFixture('precondition');
  },
  campaignAdmissionReleaser() {
    admissionReleaseCalls += 1;
    return { status: 'released' };
  },
  implementationDispatcher() {
    return {
      error: null,
      status: 2,
      signal: null,
      stdout: '',
      stderr: '',
      parseError: null,
      result: {
        status: 'precondition_failed',
        runner: 'fixture',
        model: 'fixture-implementer',
        branch: 'impl/icc-p1-intake',
        base,
        commit: null,
        files_changed: 0,
        insertions: 0,
        deletions: 0,
        worktree: null,
        agent_log: null,
        dispatcher_called: false,
        model_calls: 0,
        mutation_attempts: 0,
        gate_attempts: 0,
        resources_created: 0,
        error: 'campaign contract digest changed after intake',
      },
    };
  },
});
const preconditionResult = preconditionEngine.runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignContract: contractPath,
});
console.log(`precondition_status=${preconditionResult.status}`);
console.log(`precondition_release_calls=${admissionReleaseCalls}`);
console.log(`precondition_release_status=${preconditionResult.campaign_control.admission_release.status}`);

const failedResourceResult = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:01.000Z',
  campaignIntake() {
    return campaignControlFixture('failed-resource-lineage');
  },
  implementationDispatcher(args) {
    return {
      error: null,
      status: 1,
      signal: null,
      stdout: '',
      stderr: '',
      parseError: null,
      result: {
        status: 'failure',
        runner: 'fixture',
        model: 'fixture-implementer',
        branch: args[args.indexOf('--branch') + 1],
        base: args[args.indexOf('--base') + 1],
        commit: null,
        files_changed: 0,
        insertions: 0,
        deletions: 0,
        worktree: repo,
        provider_session_id: null,
        provider_session_reused: false,
        worktree_reused: false,
        agent_log: null,
        error: 'fixture failed after retaining its checkout',
        containment: 'plain',
        contained: true,
      },
    };
  },
}).runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-failed-resource',
  base,
  roster,
  campaignManaged: true,
  campaignContract: contractPath,
  implementationOptions: {
    env: {
      AUTOPILOT_ROOT_RUN_ID: campaignId,
      AUTOPILOT_DISPATCH_DEPTH: '1',
    },
  },
});
console.log(`failed_resource_worktree=${failedResourceResult.repair_lineage.worktree}`);
console.log(`failed_resource_disposition=${
  failedResourceResult.repair_lineage.terminal_worktree_disposition
}`);

function zeroEffectLeafResult(overrides = {}) {
  return {
    error: null,
    status: 2,
    signal: null,
    stdout: '',
    stderr: '',
    parseError: null,
    result: {
      status: 'precondition_failed',
      runner: 'fixture',
      model: 'fixture-implementer',
      branch: 'impl/icc-p1-intake',
      base,
      commit: null,
      files_changed: 0,
      insertions: 0,
      deletions: 0,
      worktree: null,
      agent_log: null,
      dispatcher_called: false,
      model_calls: 0,
      mutation_attempts: 0,
      gate_attempts: 0,
      resources_created: 0,
      error: 'fixture zero-effect precondition',
      ...overrides,
    },
  };
}

function durableManagedControl(nonce) {
  // Reuse the already-valid admitted contract+seal from campaignControlFixture.
  // This unit path only needs durable_journal + resume fields; real Mission
  // release is covered by mission-runtime-v2.
  const control = campaignControlFixture(
    nonce,
    JSON.parse(JSON.stringify(admitted.current_state)),
  );
  return {
    ...control,
    generation_claim: {
      ...control.generation_claim,
      durable_journal: true,
      resume_candidate: null,
      resume_review_digest: null,
    },
  };
}

function runDurableLeafCase(label, leafOverrides = {}) {
  const events = [];
  let releaseRejection = null;
  let terminalCalls = 0;
  let mutationFailed = false;
  const engine = new AutopilotEngine({
    cwd: repo,
    clock: () => '2026-07-26T00:00:02.000Z',
    campaignIntake() {
      return durableManagedControl(`durable-${label}`);
    },
    campaignEventAppender(input) {
      events.push(input.eventType);
      if (input.eventType === 'mutation_failed' || input.eventType === 'terminal_stop') {
        mutationFailed = true;
      }
      const state = input.campaignControl.current_state;
      if (input.eventType === 'implementation_started') {
        return {
          status: 'appended',
          event: {
            event_type: input.eventType,
            timestamp: input.observedAt,
          },
          state: {
            ...state,
            phase: 'IMPLEMENTING',
            generation: 0,
            event_count: 1,
            live_lease: {
              stage_identity: input.stageIdentity,
              generation: 0,
              acquired_at: input.observedAt,
            },
          },
        };
      }
      return {
        status: 'appended',
        event: {
          event_type: input.eventType,
          timestamp: input.observedAt,
        },
        state: {
          ...state,
          phase: 'TERMINAL_STOP',
          live_lease: null,
          event_count: (state.event_count || 0) + 1,
        },
      };
    },
    campaignAdmissionReleaser(input) {
      releaseRejection = input.rejection || null;
      return { status: 'released', rejection: input.rejection };
    },
    missionTerminalReconciler() {
      terminalCalls += 1;
      return { status: 'applied' };
    },
    campaignAdmissionCompleter() {
      return { status: 'completed' };
    },
    implementationDispatcher() {
      return zeroEffectLeafResult(leafOverrides);
    },
  });
  const result = engine.runImplementationReviewLoop({
    promptFile,
    branch: 'impl/icc-p1-intake',
    base,
    roster,
    campaignContract: contractPath,
  });
  return {
    result,
    events,
    releaseRejection,
    terminalCalls,
    mutationFailed,
  };
}

const durableZero = runDurableLeafCase('zero-effect');
console.log(`durable_zero_status=${durableZero.result.status}`);
console.log(`durable_zero_events=${durableZero.events.join(',')}`);
console.log(`durable_zero_release_status=${
  durableZero.result.campaign_control
  && durableZero.result.campaign_control.admission_release
    ? durableZero.result.campaign_control.admission_release.status
    : null
}`);
console.log(`durable_zero_release_code=${
  durableZero.releaseRejection && durableZero.releaseRejection.code
}`);
console.log(`durable_zero_leaf_bound=${Boolean(
  durableZero.releaseRejection
  && durableZero.releaseRejection.zero_effect_leaf
  && durableZero.releaseRejection.zero_effect_leaf.status === 'precondition_failed'
  && durableZero.releaseRejection.zero_effect_leaf.commit === null
  && durableZero.releaseRejection.zero_effect_leaf.worktree === null
  && durableZero.releaseRejection.zero_effect_leaf.agent_log === null
  && durableZero.releaseRejection.zero_effect_leaf.files_changed === 0
  && durableZero.releaseRejection.zero_effect_leaf.insertions === 0
  && durableZero.releaseRejection.zero_effect_leaf.deletions === 0
)}`);
console.log(`durable_zero_terminal_calls=${durableZero.terminalCalls}`);
console.log(`durable_zero_mutation_failed=${durableZero.mutationFailed}`);
console.log(`durable_zero_no_terminal_failure=${
  !durableZero.result.campaign_control
  || !durableZero.result.campaign_control.terminal_failure
}`);

const durableAgentLog = runDurableLeafCase('agent-log', { agent_log: '/tmp/agent.log' });
console.log(`durable_agent_log_terminalizes=${Boolean(
  durableAgentLog.mutationFailed
  || (durableAgentLog.result.campaign_control
    && durableAgentLog.result.campaign_control.terminal_failure
    && durableAgentLog.result.campaign_control.terminal_failure.status === 'terminalized')
)}`);
console.log(`durable_agent_log_release_calls=${
  durableAgentLog.result.campaign_control
  && durableAgentLog.result.campaign_control.admission_release
    ? 1
    : 0
}`);

const durableWorktree = runDurableLeafCase('worktree', { worktree: '/tmp/wt' });
console.log(`durable_worktree_terminalizes=${Boolean(
  durableWorktree.mutationFailed
  || (durableWorktree.result.campaign_control
    && durableWorktree.result.campaign_control.terminal_failure
    && durableWorktree.result.campaign_control.terminal_failure.status === 'terminalized')
)}`);

const durableCommit = runDurableLeafCase('commit', {
  commit: '1111111111111111111111111111111111111111',
});
console.log(`durable_commit_terminalizes=${Boolean(
  durableCommit.mutationFailed
  || (durableCommit.result.campaign_control
    && durableCommit.result.campaign_control.terminal_failure
    && durableCommit.result.campaign_control.terminal_failure.status === 'terminalized')
)}`);

const durableChurn = runDurableLeafCase('churn', {
  files_changed: 1,
  insertions: 2,
  deletions: 0,
});
console.log(`durable_churn_terminalizes=${Boolean(
  durableChurn.mutationFailed
  || (durableChurn.result.campaign_control
    && durableChurn.result.campaign_control.terminal_failure
    && durableChurn.result.campaign_control.terminal_failure.status === 'terminalized')
)}`);

const durableReleaseFail = (() => {
  const events = [];
  let terminalCalls = 0;
  const engine = new AutopilotEngine({
    cwd: repo,
    clock: () => '2026-07-26T00:00:03.000Z',
    campaignIntake() {
      return durableManagedControl('durable-release-fail');
    },
    campaignEventAppender(input) {
      events.push(input.eventType);
      const state = input.campaignControl.current_state;
      if (input.eventType === 'implementation_started') {
        return {
          status: 'appended',
          event: { event_type: input.eventType, timestamp: input.observedAt },
          state: {
            ...state,
            phase: 'IMPLEMENTING',
            generation: 0,
            event_count: 1,
            live_lease: {
              stage_identity: input.stageIdentity,
              generation: 0,
              acquired_at: input.observedAt,
            },
          },
        };
      }
      return {
        status: 'appended',
        event: { event_type: input.eventType, timestamp: input.observedAt },
        state: {
          ...state,
          phase: 'TERMINAL_STOP',
          live_lease: null,
          event_count: (state.event_count || 0) + 1,
        },
      };
    },
    campaignAdmissionReleaser() {
      return { status: 'blocked', error: 'fixture_release_failed' };
    },
    missionTerminalReconciler() {
      terminalCalls += 1;
      return { status: 'applied' };
    },
    campaignAdmissionCompleter() {
      return { status: 'completed' };
    },
    implementationDispatcher() {
      return zeroEffectLeafResult();
    },
  });
  const result = engine.runImplementationReviewLoop({
    promptFile,
    branch: 'impl/icc-p1-intake',
    base,
    roster,
    campaignContract: contractPath,
  });
  return { result, events, terminalCalls };
})();
console.log(`durable_release_fail_phase=${durableReleaseFail.result.phase}`);
console.log(`durable_release_fail_events=${durableReleaseFail.events.join(',')}`);
console.log(`durable_release_fail_terminal_calls=${durableReleaseFail.terminalCalls}`);
console.log(`durable_release_fail_no_mutation=${
  !durableReleaseFail.events.includes('mutation_failed')
}`);

// Production-path sealed root-identity zero-effect: real managed-strict
// validation (no implementTask mock). Missing / malformed / mismatch each
// release ICC+Mission with zero dispatcher calls; non-identity prepare and
// ambiguous post-dispatch remain possibly effectful.
const sealedRootRunId = 'sealed-root-identity-v1';
const strictBranch = 'impl/icc-p1-intake';
const strictContractPath = path.join(repo, '..', 'strict-root-identity-campaign.json');
const strictSealPath = path.join(repo, '..', 'strict-root-identity-campaign.seal.json');
const strictMissionLineage = `lineage-v1-${missionSha256('strict-root-lineage')}`;
const strictMissionPolicyDigest = missionSha256('strict-root-policy');
const strictTaskAuthorityId = missionSha256('strict-root-task-authority');
const strictGraphNode = {
  id: 'root-identity-node',
  source_plan_ids: ['STRICT-ROOT'],
  source_rubric_ids: ['R1'],
  dependencies: [],
  acceptance_ids: ['root-identity-acceptance'],
  verification_commands: ['node fixture.js'],
  gate_attempt_budget: 3,
  reservation: {
    campaigns: 1,
    wall_seconds: 120,
    tool_calls: 10,
    engine_attempts: 2,
    external_wait_seconds: 0,
    canonical_changed_files: 4,
    output_bytes: 4096,
  },
  campaign: {
    profile: 'poc',
    allowed_path_prefixes: ['src/'],
    spec: { path: 'src/spec.md', section: 'Root identity' },
    required_paths: ['src/spec.md'],
    output_paths: ['src/out.txt'],
    max_changed_files: 4,
    baseline_churn: 10,
    max_growth_ratio: 1.5,
    max_extra_churn: 5,
    max_repair_generations: 2,
    max_wall_seconds: 120,
  },
};
const strictExecutionGraph = {
  schema_version: 1,
  artifact_type: 'mission_execution_graph',
  nodes: [strictGraphNode],
};
const strictMissionGraphDigest = missionSha256(strictExecutionGraph);
const strictContract = {
  schema_version: 1,
  ticket: 'icc-p1-intake',
  profile: 'poc',
  mission_grant_ref: 'a'.repeat(64),
  repo_identity: admitted.current_state.repo_identity,
  base_sha: base,
  branch: strictBranch,
  vertical_acceptance: ['root identity zero-effect'],
  allowed_path_prefixes: ['src/'],
  max_changed_files: 4,
  baseline_churn: 10,
  max_growth_ratio: 1.5,
  max_extra_churn: 5,
  max_repair_generations: 2,
  max_wall_seconds: 120,
  verify_cmd: 'node fixture.js',
  rubric_ids: ['R1'],
  mission_runtime: {
    schema_version: 1,
    root_run_id: sealedRootRunId,
    mission_lineage_id: strictMissionLineage,
    mission_policy_digest: strictMissionPolicyDigest,
    mission_graph_digest: strictMissionGraphDigest,
    graph_node_id: strictGraphNode.id,
    graph_node_digest: missionSha256(strictGraphNode),
  },
  strict_dispatch: {
    schema_version: 1,
    spec: { path: 'src/spec.md', section: 'Root identity' },
    required_paths: ['src/spec.md'],
    output_paths: ['src/out.txt'],
    allowed_path_prefixes: ['src/'],
    budget: {
      max_changed_files: 4,
      max_wall_seconds: 120,
      max_output_bytes: 4096,
      max_tool_calls: 10,
      max_engine_attempts: 2,
    },
    verification_commands: ['node fixture.js'],
  },
};
const strictMissionContract = {
  schema_version: 1,
  artifact_type: 'mission_convergence_contract',
  contract_id: `mission-v1-${missionSha256('strict-root-contract')}`,
  repo_identity: strictContract.repo_identity,
  mission_lineage_id: strictMissionLineage,
  task_authority_id: strictTaskAuthorityId,
  policy_hash: strictMissionPolicyDigest,
  mission_policy_digest: strictMissionPolicyDigest,
  mission_graph_digest: strictMissionGraphDigest,
  execution_graph: strictExecutionGraph,
  enforcement_mode: 'enforce',
  state: 'DRAFT',
  closure_ratio: 0.75,
  max_stagnant_campaigns: 2,
  axes: Object.fromEntries(
    Object.entries({
      campaigns: 4,
      wall_seconds: 1000,
      tool_calls: 20,
      engine_attempts: 8,
      external_wait_seconds: 100,
      canonical_changed_files: 10,
      output_bytes: 8192,
    }).map(([axis, authorized_ceiling]) => [axis, {
      authorized_ceiling,
      reserved_active: 0,
      durable_consumed: 0,
      known: true,
      enforced: true,
    }]),
  ),
  grant_contract: {
    idempotency_key_required: true,
    single_use: true,
    expiry_seconds: 3600,
    bindings: [
      'mission_lineage_id',
      'task_authority_id',
      'campaign_id',
      'campaign_contract_digest',
      'mission_subject_digest',
      'base_sha',
      'acceptance_ids',
    ],
  },
  control_contract: {
    actions: ['ceiling_adjust', 'scope_frozen', 'finish_requested', 'abort_requested'],
    allowed_authorities: [
      'authenticated_user',
      'authenticated_doa',
      'agent',
      'owner_kernel',
    ],
    ceiling_loosen_authority: 'authenticated_user',
  },
  lineage_binding: {
    task_authority_id: strictTaskAuthorityId,
    root_run_id: sealedRootRunId,
    policy_hash: strictMissionPolicyDigest,
    successor_inherits_durable_consumed: true,
  },
};
const strictMissionDraft = createMissionState(strictMissionContract);
const strictMissionSubject = missionSubjectDigest(strictContract);
const strictMissionCampaignId = missionCampaignIdFor(
  strictContract.repo_identity,
  strictContract.ticket,
  strictMissionSubject,
);
const strictMissionGrant = reduceMissionState(strictMissionDraft, {
  event_type: 'grant_claimed',
  sequence: 1,
  mission_lineage_id: strictMissionLineage,
  payload: {
    identity_scheme: IDENTITY_SCHEME_V2,
    idempotency_key: 'strict-root-grant',
    mission_lineage_id: strictMissionLineage,
    task_authority_id: strictTaskAuthorityId,
    campaign_id: strictMissionCampaignId,
    campaign_contract_digest: strictMissionSubject,
    mission_subject_digest: strictMissionSubject,
    base_sha: base,
    acceptance_ids: strictGraphNode.acceptance_ids,
    acceptance_hashes: [],
    graph_node_id: strictGraphNode.id,
    graph_attempt: 1,
    campaign_contract_draft: strictContract,
    reservation: {
      per_axis: Object.entries(strictMissionDraft.axes).map(([axis, value]) => ({
        axis,
        authorized_ceiling: value.authorized_ceiling,
        reserved_active: strictGraphNode.reservation[axis],
        durable_consumed: value.durable_consumed,
        known: value.known,
      })),
    },
    issued_at: '2026-07-26T00:00:00.000Z',
    expires_at: '2026-07-26T01:00:00.000Z',
  },
});
if (!strictMissionGrant.receipt
    || strictMissionGrant.receipt.artifact_type === 'mission_grant_rejected') {
  throw new Error(`strict Mission fixture grant rejected: ${
    strictMissionGrant.receipt && strictMissionGrant.receipt.reason
  }`);
}
const strictMissionState = strictMissionGrant.state;
const strictMissionClaim = Object.values(strictMissionState.claims)[0];
strictContract.mission_grant_ref = strictMissionClaim.binding_digest;
const strictContractBytes = `${JSON.stringify(strictContract, null, 2)}\n`;
fs.writeFileSync(strictContractPath, strictContractBytes);
const strictContractDigest = crypto.createHash('sha256')
  .update(strictContractBytes)
  .digest('hex');
const strictCampaignId = campaignIdFor(
  admitted.current_state.repo_identity,
  strictContract.ticket,
  strictContractDigest,
);
fs.writeFileSync(strictSealPath, `${JSON.stringify({
  schema_version: 1,
  contract_sha256: strictContractDigest,
  campaign_id: strictCampaignId,
}, null, 2)}\n`);

function durableStrictRootIdentityControl(nonce) {
  const control = durableManagedControl(nonce);
  return {
    ...control,
    campaign_id: strictCampaignId,
    contract_digest: strictContractDigest,
    contract: strictContract,
    contract_path: strictContractPath,
    seal_path: strictSealPath,
    mission_claim: {
      claim_id: strictMissionClaim.claim_id,
      campaign_id: strictMissionClaim.campaign_id,
    },
  };
}

function runDurableStrictIdentityCase(label, env, loopOverrides = {}) {
  const events = [];
  let dispatchCalls = 0;
  let releaseRejection = null;
  let terminalCalls = 0;
  let mutationFailed = false;
  const engine = new AutopilotEngine({
    cwd: repo,
    clock: () => '2026-07-26T00:00:04.000Z',
    // Mission-backed contracts require a real Mission store for frozen denominator.
    missionCampaignStore: {
      load() {
        return strictMissionState;
      },
      save() { return true; },
      journalTerminal() { return { status: 'journaled' }; },
      markTerminalApplied() { return true; },
    },
    campaignIntake() {
      return durableStrictRootIdentityControl(`durable-identity-${label}`);
    },
    campaignEventAppender(input) {
      events.push(input.eventType);
      if (input.eventType === 'mutation_failed' || input.eventType === 'terminal_stop') {
        mutationFailed = true;
      }
      const state = input.campaignControl.current_state;
      if (input.eventType === 'implementation_started') {
        return {
          status: 'appended',
          event: { event_type: input.eventType, timestamp: input.observedAt },
          state: {
            ...state,
            phase: 'IMPLEMENTING',
            generation: 0,
            event_count: 1,
            usage: state.usage || {
              repair_generations: 0,
              changed_files: 0,
              churn: 0,
              elapsed_wall_seconds: 0,
            },
            live_lease: {
              stage_identity: input.stageIdentity,
              generation: 0,
              acquired_at: input.observedAt,
            },
          },
        };
      }
      return {
        status: 'appended',
        event: { event_type: input.eventType, timestamp: input.observedAt },
        state: {
          ...state,
          phase: 'TERMINAL_STOP',
          live_lease: null,
          event_count: (state.event_count || 0) + 1,
        },
      };
    },
    campaignAdmissionReleaser(input) {
      releaseRejection = input.rejection || null;
      return { status: 'released', rejection: input.rejection };
    },
    missionTerminalReconciler() {
      terminalCalls += 1;
      return { status: 'applied' };
    },
    campaignAdmissionCompleter() {
      return { status: 'completed' };
    },
    implementationDispatcher() {
      dispatchCalls += 1;
      throw new Error(`strict identity ${label} must not call implementationDispatcher`);
    },
  });
  // Mission-backed, so managed dev-flow admission does apply here and wants an
  // admitted session before the strict root-identity check is even reached.
  delete process.env.AUTOPILOT_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = 'autopilot-test-session';
  process.env.CLAUDE_SESSION_ID = 'autopilot-test-session';
  sealSessionMarker({
    root,
    dir: path.join(repo, '.autopilot', 'session-mode'),
    repoRoot: repo,
    contract: strictContractPath,
  });
  const result = engine.runImplementationReviewLoop({
    promptFile,
    branch: strictBranch,
    base,
    roster,
    campaignContract: strictContractPath,
    implementationOptions: {
      env,
    },
    ...loopOverrides,
  });
  const leaf = result.implementation;
  const prepare = leaf || null;
  const fixtureResult = {
    result,
    events,
    releaseRejection,
    terminalCalls,
    mutationFailed,
    dispatchCalls,
    prepareCode: prepare && prepare.code,
    preparePhase: prepare && prepare.phase,
    dispatcherCalled: prepare && prepare.dispatcher_called,
  };
  resetControllerWorkOrderFixture(
    strictCampaignId,
    strictContract.mission_runtime.graph_node_id,
    strictMissionClaim.graph_attempt,
  );
  return fixtureResult;
}

function logDurableIdentityCase(prefix, caseResult, expectRelease) {
  const leafBound = Boolean(
    caseResult.releaseRejection
    && caseResult.releaseRejection.zero_effect_leaf
    && caseResult.releaseRejection.zero_effect_leaf.status === 'precondition_failed'
    && caseResult.releaseRejection.zero_effect_leaf.commit === null
    && caseResult.releaseRejection.zero_effect_leaf.worktree === null
    && caseResult.releaseRejection.zero_effect_leaf.agent_log === null
    && caseResult.releaseRejection.zero_effect_leaf.files_changed === 0
    && caseResult.releaseRejection.zero_effect_leaf.insertions === 0
    && caseResult.releaseRejection.zero_effect_leaf.deletions === 0
  );
  const releaseStatus = caseResult.result.campaign_control
    && caseResult.result.campaign_control.admission_release
    ? caseResult.result.campaign_control.admission_release.status
    : null;
  console.log(`${prefix}_status=${caseResult.result.status}`);
  console.log(`${prefix}_events=${caseResult.events.join(',')}`);
  console.log(`${prefix}_prepare_code=${caseResult.prepareCode}`);
  console.log(`${prefix}_prepare_phase=${caseResult.preparePhase}`);
  console.log(`${prefix}_dispatcher_called=${caseResult.dispatcherCalled}`);
  console.log(`${prefix}_release_status=${releaseStatus}`);
  console.log(`${prefix}_release_code=${
    caseResult.releaseRejection && caseResult.releaseRejection.code
  }`);
  console.log(`${prefix}_leaf_bound=${leafBound}`);
  console.log(`${prefix}_terminal_calls=${caseResult.terminalCalls}`);
  console.log(`${prefix}_mutation_failed=${caseResult.mutationFailed}`);
  console.log(`${prefix}_dispatch_calls=${caseResult.dispatchCalls}`);
  console.log(`${prefix}_no_terminal_failure=${
    !caseResult.result.campaign_control
    || !caseResult.result.campaign_control.terminal_failure
  }`);
  console.log(`${prefix}_zero_effect=${Boolean(
    expectRelease
    && caseResult.result.status === 'blocked'
    && caseResult.events.join(',') === 'implementation_started'
    && releaseStatus === 'released'
    && caseResult.releaseRejection
    && caseResult.releaseRejection.code === 'campaign_pre_effect_blocked'
    && leafBound
    && caseResult.terminalCalls === 0
    && caseResult.mutationFailed === false
    && caseResult.dispatchCalls === 0
    && caseResult.dispatcherCalled === false
    && (!caseResult.result.campaign_control
      || !caseResult.result.campaign_control.terminal_failure)
  )}`);
}

const durableIdentityMissing = runDurableStrictIdentityCase(
  'missing',
  // Explicit restricted env: omit AUTOPILOT_ROOT_RUN_ID entirely.
  { PATH: process.env.PATH || '' },
);
logDurableIdentityCase('durable_identity_missing', durableIdentityMissing, true);
console.log(`durable_identity_missing_code_ok=${
  durableIdentityMissing.prepareCode === 'managed_strict_root_identity_missing'
}`);

const durableIdentityMalformed = runDurableStrictIdentityCase(
  'malformed',
  {
    PATH: process.env.PATH || '',
    // Present but not a valid root-run-id token.
    AUTOPILOT_ROOT_RUN_ID: 'bad root id with spaces',
  },
);
logDurableIdentityCase('durable_identity_malformed', durableIdentityMalformed, true);
console.log(`durable_identity_malformed_code_ok=${
  durableIdentityMalformed.prepareCode === 'managed_strict_root_identity_malformed'
}`);

const durableIdentityMismatch = runDurableStrictIdentityCase(
  'mismatch',
  {
    PATH: process.env.PATH || '',
    AUTOPILOT_ROOT_RUN_ID: 'other-valid-root-id',
  },
);
logDurableIdentityCase('durable_identity_mismatch', durableIdentityMismatch, true);
console.log(`durable_identity_mismatch_code_ok=${
  durableIdentityMismatch.prepareCode === 'managed_strict_root_identity_mismatch'
}`);

// Same-shaped non-identity prepare_implementation: identity passes, then
// writeCampaignDispatchUnit rejects a stage branch mismatch. Null fields alone
// must not zero-effect-release — no identity code / dispatcher_called proof.
const durableNonIdentityPrepare = runDurableStrictIdentityCase(
  'non-identity-prepare',
  {
    PATH: process.env.PATH || '',
    AUTOPILOT_ROOT_RUN_ID: sealedRootRunId,
  },
  { branch: 'impl/wrong-stage-branch' },
);
logDurableIdentityCase('durable_non_identity_prepare', durableNonIdentityPrepare, false);
console.log(`durable_non_identity_prepare_effectful=${Boolean(
  durableNonIdentityPrepare.result.status === 'blocked'
  && durableNonIdentityPrepare.preparePhase === 'prepare_implementation'
  && durableNonIdentityPrepare.prepareCode == null
  && durableNonIdentityPrepare.dispatcherCalled !== false
  && durableNonIdentityPrepare.dispatchCalls === 0
  && !(
    durableNonIdentityPrepare.result.campaign_control
    && durableNonIdentityPrepare.result.campaign_control.admission_release
    && durableNonIdentityPrepare.result.campaign_control.admission_release.status
      === 'released'
  )
  && (
    durableNonIdentityPrepare.mutationFailed
    || (durableNonIdentityPrepare.result.campaign_control
      && durableNonIdentityPrepare.result.campaign_control.terminal_failure)
  )
)}`);

// Ambiguous post-dispatch failure (dispatcher returned a non-zero-effect shape)
// remains possibly effectful — terminalize, never zero-effect release.
const durableAmbiguousPostDispatch = runDurableLeafCase('ambiguous-post', {
  status: 'failed',
  agent_log: null,
  worktree: null,
  commit: null,
  files_changed: 0,
  insertions: 0,
  deletions: 0,
  error: 'ambiguous runner failure after dispatch',
});
console.log(`durable_ambiguous_terminalizes=${Boolean(
  durableAmbiguousPostDispatch.mutationFailed
  || (durableAmbiguousPostDispatch.result.campaign_control
    && durableAmbiguousPostDispatch.result.campaign_control.terminal_failure
    && durableAmbiguousPostDispatch.result.campaign_control.terminal_failure.status
      === 'terminalized')
)}`);
console.log(`durable_ambiguous_release_calls=${
  durableAmbiguousPostDispatch.result.campaign_control
  && durableAmbiguousPostDispatch.result.campaign_control.admission_release
    ? 1
    : 0
}`);

let expiredImplementationCalls = 0;
let expiredReleaseCalls = 0;
const expiredBeforeImplementation = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:02:00.000Z',
  campaignIntake() {
    return campaignControlFixture('wall-expired');
  },
  campaignAdmissionReleaser() {
    expiredReleaseCalls += 1;
    return { status: 'released' };
  },
  implementationDispatcher() {
    expiredImplementationCalls += 1;
    throw new Error('wall-exhausted campaign must not dispatch implementation');
  },
}).runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignContract: contractPath,
});
console.log(`expired_impl_phase=${expiredBeforeImplementation.phase}`);
console.log(`expired_impl_calls=${expiredImplementationCalls}`);
console.log(`expired_release_calls=${expiredReleaseCalls}`);

let reviewClock = '2026-07-26T00:00:01.000Z';
let expiredReviewCalls = 0;
const expiredBeforeReview = new AutopilotEngine({
  cwd: repo,
  clock: () => reviewClock,
  campaignIntake() {
    return campaignControlFixture('review-expired');
  },
  implementationDispatcher(args) {
    reviewClock = '2026-07-26T00:02:00.000Z';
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
        model: 'fixture-implementer',
        branch: args[args.indexOf('--branch') + 1],
        base,
        commit: base,
        files_changed: 0,
        insertions: 0,
        deletions: 0,
        worktree: repo,
        agent_log: null,
        error: null,
      },
    };
  },
  reviewDispatcher() {
    expiredReviewCalls += 1;
    throw new Error('wall-exhausted campaign must not dispatch review');
  },
  diffProvider() {
    return promptFile;
  },
  gitWorktreeAdd() {
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
      worktree: repo,
      parent: null,
      commit: base,
      observed_commit: base,
      observed_tree_sha: spawnSync(
        'git',
        ['rev-parse', `${base}^{tree}`],
        { cwd: repo, encoding: 'utf8' },
      ).stdout.trim(),
      detached: true,
    };
  },
  gitWorktreeRemove() {
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
    };
  },
  verifyCommandRunner({ verifyCmd }) {
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
      executed_argv: ['/bin/sh', '-c', verifyCmd],
    };
  },
}).runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignContract: contractPath,
});
console.log(`expired_review_phase=${expiredBeforeReview.phase}`);
console.log(`expired_review_calls=${expiredReviewCalls}`);

const implementationCalls = [];
const implementationEnvs = [];
const reviewCalls = [];
const verificationEnvs = [];
const verificationCommands = [];
const identityRetainedWorktreeRoot = path.join(path.dirname(repo), 'identity-retained-worktree');
const identityEngine = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:01.000Z',
  campaignIntake() {
    return campaignControlFixture('identity');
  },
  implementationDispatcher(args, options) {
    implementationCalls.push(args);
    implementationEnvs.push(options.env || {});
    const dispatchedBranch = args[args.indexOf('--branch') + 1];
    const dispatchedWorktree = `${identityRetainedWorktreeRoot}-${
      dispatchedBranch.replace(/[^A-Za-z0-9_.-]/g, '-')
    }`;
    fs.mkdirSync(dispatchedWorktree, { recursive: true });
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
        model: 'fixture-implementer',
        branch: dispatchedBranch,
        base,
        commit: base,
        files_changed: 0,
        insertions: 0,
        deletions: 0,
        worktree: dispatchedWorktree,
        agent_log: null,
        error: null,
        containment: 'plain',
        contained: true,
      },
    };
  },
  reviewDispatcher(args) {
    reviewCalls.push(args);
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
      parseError: null,
      result: {
        runner: 'fixture',
        model: 'fixture-reviewer',
        status: 'reviewed',
        verdict: 'SHIP-AS-IS',
        findings: '',
        raw_log: null,
        error: null,
      },
    };
  },
  diffProvider() {
    return promptFile;
  },
  gitWorktreeAdd() {
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
      worktree: repo,
      parent: null,
      commit: base,
      observed_commit: base,
      observed_tree_sha: spawnSync(
        'git',
        ['rev-parse', `${base}^{tree}`],
        { cwd: repo, encoding: 'utf8' },
      ).stdout.trim(),
      detached: true,
    };
  },
  gitWorktreeRemove({ worktree }) {
    if (worktree.startsWith(identityRetainedWorktreeRoot)) {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
    };
  },
  repairLineageCleanupTransaction({ record }) {
    if (record.worktree.startsWith(identityRetainedWorktreeRoot)) {
      fs.rmSync(record.worktree, { recursive: true, force: true });
    }
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
    };
  },
  verifyCommandRunner({ env, verifyCmd }) {
    verificationEnvs.push(env);
    verificationCommands.push(verifyCmd);
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
      executed_argv: ['/bin/sh', '-c', verifyCmd],
    };
  },
  gitResumeInspect() {
    resumeInspectCalls += 1;
    throw new Error('managed PREPARED resume must not use legacy branch precheck');
  },
});
process.env.AUTOPILOT_AMBIENT_SECRET = 'must-not-enter-restricted-env';
const identityResult = identityEngine.runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignManaged: true,
  campaignContract: contractPath,
  implementationOptions: {
    env: {
      AUTOPILOT_PARENT_RUN_ID: 'foreman-initial',
      AUTOPILOT_ROOT_RUN_ID: 'foreman-initial',
      AUTOPILOT_DISPATCH_DEPTH: '1',
    },
  },
  verificationEnv: {
    PATH: process.env.PATH || '',
    CI: 'identity-test',
  },
  verificationEnvAllowlist: ['CI'],
  // Must never replace the sealed campaign verify_cmd for authoritative suite.
  fullSuiteCommand: 'true',
});

const grokLineageCalls = [];
const grokRepairPrompts = [];
const grokSessionId = '123e4567-e89b-42d3-a456-426614174000';
const grokRoster = {
  ...roster,
  implementer_engine: 'grok-4.5',
  implementer_runner: 'grok',
};
const grokLineageEngine = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:01.000Z',
  campaignIntake() {
    return campaignControlFixture('grok-lineage');
  },
  campaignScopeChecker() {
    return {
      passed: true,
      verdict: 'PASS',
      changed_files: ['src/fixture.js'],
      total_churn: 0,
      receipt_digest: 'a'.repeat(64),
    };
  },
  campaignComposer(_input, adapters) {
    const initial = adapters.implement({
      kind: 'initial',
      repair_generation: 0,
      repair_finding_ids: [],
      repair_findings: [],
    });
    if (!initial.committed) return { status: 'blocked', ...initial };
    const initialScope = adapters.scopeCheck({
      checkpoint: 'after_initial_mutation',
      candidate: initial,
    });
    if (!initialScope.passed) return { status: 'blocked', ...initialScope };
    const firstRepair = adapters.implement({
      kind: 'review_repair',
      repair_generation: 1,
      repair_finding_ids: ['finding-stable'],
      repair_findings: [{
        id: 'finding-stable',
        claim: 'stable repair finding in src/fixture.js',
      }],
    });
    if (!firstRepair.committed) return { status: 'blocked', ...firstRepair };
    const secondRepair = adapters.implement({
      kind: 'review_repair',
      repair_generation: 2,
      repair_finding_ids: ['finding-stable'],
      repair_findings: [{
        id: 'finding-stable',
        claim: 'stable repair finding in src/fixture.js',
      }],
    });
    if (!secondRepair.committed) return { status: 'blocked', ...secondRepair };
    const recurringRepair = adapters.implement({
      kind: 'review_repair',
      repair_generation: 3,
      repair_finding_ids: ['finding-stable'],
      repair_findings: [{
        id: 'finding-stable',
        claim: 'stable repair finding in src/fixture.js',
      }],
    });
    return {
      status: recurringRepair.committed ? 'ready' : 'blocked',
      phase: recurringRepair.phase || null,
      reason: recurringRepair.reason || null,
      recurring_finding_ids: recurringRepair.recurring_finding_ids || [],
      repair_generations: 1,
    };
  },
  implementationDispatcher(args) {
    grokLineageCalls.push(args);
    return {
      error: null,
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
      parseError: null,
      result: {
        status: 'committed',
        runner: 'grok',
        model: 'grok-4.5',
        branch: args[args.indexOf('--branch') + 1],
        base: args[args.indexOf('--base') + 1],
        commit: base,
        files_changed: 0,
        insertions: 0,
        deletions: 0,
        worktree: repo,
        provider_session_id: grokSessionId,
        provider_session_reused: grokLineageCalls.length > 1,
        worktree_reused: grokLineageCalls.length > 1,
        agent_log: null,
        error: null,
        containment: 'plain',
        contained: true,
      },
    };
  },
  repairPromptWriter(input) {
    grokRepairPrompts.push(input);
    return promptFile;
  },
  campaignTreeResolver() {
    return spawnSync(
      'git',
      ['rev-parse', `${base}^{tree}`],
      { cwd: repo, encoding: 'utf8' },
    ).stdout.trim();
  },
}).runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-grok-lineage',
  base,
  roster: grokRoster,
  campaignManaged: true,
  campaignContract: contractPath,
  implementationOptions: {
    env: {
      AUTOPILOT_ROOT_RUN_ID: campaignId,
      AUTOPILOT_DISPATCH_DEPTH: '1',
    },
  },
});
const grokFirstBranch = grokLineageCalls[0][grokLineageCalls[0].indexOf('--branch') + 1];
const grokRepairBranch = grokLineageCalls[1][grokLineageCalls[1].indexOf('--branch') + 1];
console.log(`grok_lineage_phase=${grokLineageEngine.phase}`);
console.log(`grok_lineage_calls=${grokLineageCalls.length}`);
console.log(`grok_lineage_same_branch=${
  grokLineageCalls.every(
    (args) => args[args.indexOf('--branch') + 1] === grokFirstBranch,
  )
}`);
console.log(`grok_lineage_keep_count=${grokLineageCalls.filter(
  (args) => args.includes('--keep-worktree'),
).length}`);
console.log(`grok_lineage_reuse_worktree=${
  grokLineageCalls[1][grokLineageCalls[1].indexOf('--reuse-worktree') + 1] === repo
}`);
console.log(`grok_lineage_resume_session=${
  grokLineageCalls[1][grokLineageCalls[1].indexOf('--resume-session') + 1] === grokSessionId
}`);
console.log(`grok_lineage_prompt_count=${grokRepairPrompts.length}`);
console.log(`grok_lineage_prompt_mode=${grokRepairPrompts[0].reviewInputMode}`);
console.log(`grok_lineage_prompt_finding=${grokRepairPrompts[0].unresolvedFindingIds.join(',')}`);
console.log(`grok_lineage_recurring=${
  grokLineageEngine.campaign_receipt.recurring_finding_ids.join(',')
}`);

const boundedLineageCalls = [];
let boundedPathlessFallbackCommitted = false;
let boundedPathlessFallbackScope = null;
let boundedLastRepairScopeSeal = null;
const boundedLineageInput = {
  promptFile,
  branch: 'impl/icc-p1-bounded-lineage',
  base,
  roster,
  campaignManaged: true,
  campaignContract: contractPath,
  implementationOptions: {
    env: {
      AUTOPILOT_ROOT_RUN_ID: campaignId,
      AUTOPILOT_DISPATCH_DEPTH: '1',
    },
  },
};
const boundedLineageEngine = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:01.000Z',
  campaignIntake() {
    return campaignControlFixture('bounded-lineage');
  },
  campaignScopeChecker() {
    return {
      passed: true,
      verdict: 'PASS',
      changed_files: ['src/fixture.js'],
      total_churn: 0,
      receipt_digest: 'a'.repeat(64),
    };
  },
  campaignComposer(_input, adapters) {
    const attempts = [
      {
        kind: 'initial',
        repair_generation: 0,
        repair_finding_ids: [],
        repair_findings: [],
      },
      {
        kind: 'review_repair',
        repair_generation: 1,
        repair_finding_ids: ['finding-a'],
        repair_findings: [{
          id: 'finding-a',
          claim: 'first finding family in src/fixture.js',
        }],
      },
      {
        kind: 'review_repair',
        repair_generation: 2,
        repair_finding_ids: ['finding-b'],
        repair_findings: [{
          id: 'finding-b',
          claim: 'renamed finding family in src/fixture.js',
        }],
      },
      {
        kind: 'review_repair',
        repair_generation: 3,
        repair_finding_ids: ['finding-c'],
        repair_findings: [{
          id: 'finding-c',
          claim: 'renamed again in src/fixture.js',
        }],
      },
    ];
    let result = null;
    for (const attempt of attempts) {
      result = adapters.implement(attempt);
      if (!result.committed) break;
      if (attempt.kind === 'initial') {
        const initialScope = adapters.scopeCheck({
          checkpoint: 'after_initial_mutation',
          candidate: result,
        });
        if (!initialScope.passed) {
          result = { committed: false, ...initialScope };
          break;
        }
        const rejectedBeforeDispatch = adapters.implement({
          kind: 'review_repair',
          repair_generation: 1,
          repair_finding_ids: ['finding-a'],
          repair_findings: [{
            id: 'finding-a',
            claim: 'finding without an explicit repair path',
          }],
        });
        // 620ef6ed (BACKLOG "repair scope is derived from the reviewer's claim
        // text", backlog note managed-rail-repair-scope-pathless-finding, deleted 2026-10-18, see git history): a
        // path-less finding no longer terminalizes pre-dispatch; it falls back to
        // disposition.task_surface, then to the round's changed files, and only
        // PARKS when neither yields a path. Here the initial round changed
        // src/fixture.js, so the repair dispatches sealed to exactly that file.
        boundedPathlessFallbackCommitted = rejectedBeforeDispatch.committed === true;
        boundedPathlessFallbackScope = boundedLastRepairScopeSeal
          ? boundedLastRepairScopeSeal.allowed_paths.join(',')
          : null;
      }
    }
    return {
      status: result.committed ? 'ready' : 'blocked',
      phase: result.phase || null,
      reason: result.reason || null,
      non_reduction_rounds: result.non_reduction_rounds || 0,
      repair_generations: 2,
    };
  },
  implementationDispatcher(args) {
    boundedLineageCalls.push(args);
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
        model: 'fixture-implementer',
        branch: args[args.indexOf('--branch') + 1],
        base: args[args.indexOf('--base') + 1],
        commit: base,
        files_changed: 0,
        insertions: 0,
        deletions: 0,
        worktree: repo,
        provider_session_id: null,
        provider_session_reused: false,
        worktree_reused: boundedLineageCalls.length > 1,
        agent_log: null,
        error: null,
        containment: 'plain',
        contained: true,
      },
    };
  },
  repairPromptWriter(args) {
    boundedLastRepairScopeSeal = args && args.repairScopeSeal ? args.repairScopeSeal : null;
    return promptFile;
  },
  campaignTreeResolver() {
    return spawnSync(
      'git',
      ['rev-parse', `${base}^{tree}`],
      { cwd: repo, encoding: 'utf8' },
    ).stdout.trim();
  },
}).runImplementationReviewLoop(boundedLineageInput);
const boundedBranches = boundedLineageCalls.map(
  (args) => args[args.indexOf('--branch') + 1],
);
console.log(`bounded_lineage_phase=${boundedLineageEngine.phase}`);
console.log(`bounded_lineage_calls=${boundedLineageCalls.length}`);
console.log(`bounded_lineage_non_reduction=${
  boundedLineageEngine.campaign_receipt.non_reduction_rounds
}`);
console.log(`bounded_lineage_one_branch=${new Set(boundedBranches).size === 1}`);
console.log(`bounded_lineage_reuse_count=${boundedLineageCalls.filter(
  (args) => args.includes('--reuse-worktree'),
).length}`);
console.log(`bounded_lineage_non_reuse_reason=${
  boundedLineageEngine.repair_lineage.provider_session_non_reuse_reason
}`);
console.log(`bounded_pathless_fallback_committed=${boundedPathlessFallbackCommitted}`);
console.log(`bounded_pathless_fallback_scope=${boundedPathlessFallbackScope}`);
console.log(`bounded_finding_a_occurrences=${
  boundedLineageEngine.repair_lineage.finding_occurrences
    .find((item) => item.finding_id === 'finding-a').occurrences
}`);

let sealedScopeChecks = 0;
let sealedScopeDispatches = 0;
let sealedScopeReviewMode = null;
const sealedScopeEngine = new AutopilotEngine({
  cwd: repo,
  clock: () => '2026-07-26T00:00:01.000Z',
  campaignIntake() {
    return campaignControlFixture('sealed-repair-scope');
  },
  campaignScopeChecker() {
    sealedScopeChecks += 1;
    return {
      passed: true,
      verdict: 'PASS',
      changed_files: sealedScopeChecks === 1
        ? ['src/fixture.js']
        : ['docs/unrelated.md', 'src/fixture.js'],
      total_churn: 1,
      receipt_digest: 'a'.repeat(64),
    };
  },
  campaignRepairChangedPaths() {
    return {
      status: 'ok',
      reason: null,
      paths: ['docs/unrelated.md', 'src/fixture.js'],
    };
  },
  campaignComposer(_input, adapters) {
    const initial = adapters.implement({
      kind: 'initial',
      repair_generation: 0,
      repair_finding_ids: [],
      repair_findings: [],
    });
    if (!initial.committed) return { status: 'blocked', ...initial };
    const initialScope = adapters.scopeCheck({
      checkpoint: 'after_initial_mutation',
      candidate: initial,
    });
    if (!initialScope.passed) return { status: 'blocked', ...initialScope };
    const repair = adapters.implement({
      kind: 'review_repair',
      repair_generation: 1,
      repair_finding_ids: ['finding-scope'],
      repair_findings: [{
        id: 'finding-scope',
        claim: 'bounded repair in src/fixture.js',
      }],
      review_input_mode: 'focused_delta_round',
    });
    if (!repair.committed) return { status: 'blocked', ...repair };
    const repairScope = adapters.scopeCheck({
      checkpoint: 'after_repair_mutation',
      candidate: repair,
    });
    return {
      status: repairScope.passed ? 'ready' : 'blocked',
      phase: repairScope.phase || null,
      reason: repairScope.reason || null,
    };
  },
  implementationDispatcher(args) {
    sealedScopeDispatches += 1;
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
        model: 'fixture-implementer',
        branch: args[args.indexOf('--branch') + 1],
        base: args[args.indexOf('--base') + 1],
        commit: base,
        files_changed: 0,
        insertions: 0,
        deletions: 0,
        worktree: repo,
        provider_session_id: null,
        provider_session_reused: false,
        worktree_reused: sealedScopeDispatches > 1,
        agent_log: null,
        error: null,
        containment: 'plain',
        contained: true,
      },
    };
  },
  repairPromptWriter(input) {
    sealedScopeReviewMode = input.reviewInputMode;
    return promptFile;
  },
  campaignTreeResolver() {
    return spawnSync(
      'git',
      ['rev-parse', `${base}^{tree}`],
      { cwd: repo, encoding: 'utf8' },
    ).stdout.trim();
  },
}).runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-sealed-scope',
  base,
  roster,
  campaignManaged: true,
  campaignContract: contractPath,
  implementationOptions: {
    env: {
      AUTOPILOT_ROOT_RUN_ID: campaignId,
      AUTOPILOT_DISPATCH_DEPTH: '1',
    },
  },
});
console.log(`sealed_scope_dispatches=${sealedScopeDispatches}`);
console.log(`sealed_scope_reason=${sealedScopeEngine.reason}`);
console.log(`sealed_scope_review_mode=${sealedScopeReviewMode}`);

const roundTwoResult = identityEngine.implementTask({
  promptFile,
  branch: 'impl/icc-p1-intake-repair-r2',
  base,
  roster,
  runId: campaignId,
  ledger: campaignLedger,
  implementationRound: 2,
  implementationStage: 'campaign-implementation',
  campaignContractFile: contractPath,
  campaignContractDigest: 'c'.repeat(64),
  campaignSealFile: sealPath,
  implementationOptions: {
    env: {
      AUTOPILOT_PARENT_RUN_ID: 'foreman-round-two',
      AUTOPILOT_DISPATCH_DEPTH: '0',
    },
  },
});
for (const entry of fs.readdirSync(path.dirname(identityRetainedWorktreeRoot))) {
  if (entry.startsWith(path.basename(identityRetainedWorktreeRoot))) {
    fs.rmSync(path.join(path.dirname(identityRetainedWorktreeRoot), entry), {
      recursive: true,
      force: true,
    });
  }
}
const implementationCallsBeforeMismatch = implementationCalls.length;
const mismatchedRootResult = identityEngine.implementTask({
  promptFile,
  branch: 'impl/icc-p1-intake-mismatched-root',
  base,
  roster,
  runId: `campaign-v1-${'d'.repeat(64)}`,
  ledger: campaignLedger,
  implementationRound: 3,
  implementationStage: 'campaign-implementation',
  campaignContractFile: contractPath,
  campaignContractDigest: 'c'.repeat(64),
  campaignSealFile: sealPath,
  implementationOptions: { env: { PATH: process.env.PATH || '' } },
});
resetControllerWorkOrderFixture(campaignId, admitted.contract.ticket);
const managedResumeResult = identityEngine.runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignManaged: true,
  campaignContract: contractPath,
  resume: true,
  implementationOptions: {
    env: {
      AUTOPILOT_PARENT_RUN_ID: 'foreman-resume',
      AUTOPILOT_ROOT_RUN_ID: 'foreman-resume',
      AUTOPILOT_DISPATCH_DEPTH: '9'.repeat(100),
    },
  },
});
const zeroDispatchLineage = {
  ...identityResult.repair_lineage,
  worktree: null,
  worktree_instance_id: null,
  cleanup_epoch: 0,
  cleanup_receipt_id: null,
  terminal_worktree_disposition: 'not_created_failed_dispatch',
};
let zeroDispatchLineageAccepted = false;
try {
  normalizeCampaignArtifactReference({
    kind: 'campaign_terminal',
    digest: 'f'.repeat(64),
    repair_lineage: zeroDispatchLineage,
  });
  zeroDispatchLineageAccepted = true;
} catch (_error) {
  zeroDispatchLineageAccepted = false;
}
const implementationsBeforeNoSpec = implementationCalls.length;
const managedNoSpecResult = identityEngine.runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster,
  campaignManaged: true,
  campaignContract: contractPath,
  noReviewSpec: true,
});
console.log(`identity_status=${identityResult.status}`);
console.log(`identity_phase=${identityResult.phase}`);
console.log(`identity_reason=${identityResult.reason}`);
const argValue = (args, flag) => args ? args[args.indexOf(flag) + 1] : '<missing>';
const implementationArgs = implementationCalls[0];
const roundTwoArgs = implementationCalls[1];
const managedResumeArgs = implementationCalls[2];
console.log(`implementation_ledger=${argValue(implementationArgs, '--ledger')}`);
console.log(`implementation_run_id=${argValue(implementationArgs, '--run-id')}`);
console.log(`implementation_stage=${argValue(implementationArgs, '--stage')}`);
console.log(`implementation_contract=${argValue(implementationArgs, '--campaign-contract')}`);
console.log(`implementation_contract_sha=${argValue(implementationArgs, '--campaign-contract-sha256')}`);
console.log(`implementation_seal=${argValue(implementationArgs, '--campaign-seal')}`);
console.log(`review_ledger=${argValue(reviewCalls[0], '--ledger')}`);
console.log(`review_run_id=${argValue(reviewCalls[0], '--run-id')}`);
console.log(`review_stage=${argValue(reviewCalls[0], '--stage')}`);
console.log(`final_review_stage=${argValue(reviewCalls[1], '--stage')}`);
console.log(`round_two_status=${roundTwoResult.status}`);
console.log(`round_two_stage=${argValue(roundTwoArgs, '--stage')}`);
console.log(`managed_resume_status=${managedResumeResult.status}`);
console.log(`managed_resume_phase=${managedResumeResult.phase}`);
console.log(`managed_resume_reason=${managedResumeResult.reason}`);
console.log(`zero_dispatch_lineage_accepted=${zeroDispatchLineageAccepted}`);
console.log(`managed_resume_stage=${argValue(managedResumeArgs, '--stage')}`);
console.log(`implementation_root=${implementationEnvs[0].AUTOPILOT_ROOT_RUN_ID}`);
console.log(`round_two_root=${implementationEnvs[1].AUTOPILOT_ROOT_RUN_ID}`);
console.log(`managed_resume_root=${implementationEnvs[2]?.AUTOPILOT_ROOT_RUN_ID || '<missing>'}`);
console.log(`implementation_worktree_root=${implementationEnvs[0].AUTOPILOT_WORKTREE_ROOT_RUN_ID}`);
console.log(`round_two_worktree_root=${implementationEnvs[1].AUTOPILOT_WORKTREE_ROOT_RUN_ID}`);
console.log(`managed_resume_worktree_root=${
  implementationEnvs[2]?.AUTOPILOT_WORKTREE_ROOT_RUN_ID || '<missing>'
}`);
console.log(`worktree_roots_exact=${
  implementationEnvs.every((env) => env.AUTOPILOT_WORKTREE_ROOT_RUN_ID === campaignId)
}`);
console.log(`implementation_parent=${implementationEnvs[0].AUTOPILOT_PARENT_RUN_ID}`);
console.log(`implementation_depth=${implementationEnvs[0].AUTOPILOT_DISPATCH_DEPTH}`);
console.log(`round_two_depth=${implementationEnvs[1].AUTOPILOT_DISPATCH_DEPTH}`);
console.log(`managed_resume_depth=${implementationEnvs[2]?.AUTOPILOT_DISPATCH_DEPTH || '<missing>'}`);
console.log(`restricted_env_leak=${
  implementationEnvs.some((env) => Object.hasOwn(env, 'AUTOPILOT_AMBIENT_SECRET'))
}`);
console.log(`mismatched_root_phase=${mismatchedRootResult.phase}`);
console.log(`mismatched_root_reason=${mismatchedRootResult.reason}`);
console.log(`mismatched_root_dispatch_delta=${
  implementationCalls.length - implementationCallsBeforeMismatch - 1
}`);
console.log(`managed_resume_inspect_calls=${resumeInspectCalls}`);
console.log(`identity_verify_env=${verificationEnvs[0].CI}`);
console.log(`identity_verify_commands=${verificationCommands.join('|')}`);
console.log(
  `identity_tree_is_commit=${identityResult.campaign_receipt.candidate_tree_sha === base}`,
);
console.log(`managed_no_spec_phase=${managedNoSpecResult.phase}`);
console.log(`managed_no_spec_rounds=${managedNoSpecResult.rounds}`);
console.log(`managed_no_spec_impl_delta=${implementationCalls.length - implementationsBeforeNoSpec}`);
resetControllerWorkOrderFixture(campaignId, admitted.contract.ticket);
const missingGrokSessionResult = identityEngine.runImplementationReviewLoop({
  promptFile,
  branch: 'impl/icc-p1-intake',
  base,
  roster: grokRoster,
  campaignManaged: true,
  campaignContract: contractPath,
  implementationOptions: {
    env: {
      AUTOPILOT_ROOT_RUN_ID: campaignId,
      AUTOPILOT_DISPATCH_DEPTH: '1',
    },
  },
});
console.log(`missing_grok_session_phase=${missingGrokSessionResult.phase}`);
console.log(`missing_grok_session_disposition=${
  missingGrokSessionResult.repair_lineage?.terminal_worktree_disposition || '<missing>'
}`);
NODE
)"
INTAKE_EXIT=$?
assert_exit_code "$INTAKE_EXIT" "0" "ordered intake and marker process exits zero"
assert_contains "$INTAKE_OUT" \
  "ordered=mission,provider_readiness,context_window,worktree_lifecycle,campaign_generation" \
  "intake adapters execute in the frozen owner order"
assert_contains "$INTAKE_OUT" \
  "step_order=mission,qc_panel_snapshot,campaign_contract,provider_readiness,context_window,worktree_lifecycle,campaign_generation" \
  "contract validation occupies the third intake slot"
# RED at base df26dbe8: step_order=qc_panel_snapshot,mission,... (snapshot written before claim)
assert_contains "$INTAKE_OUT" "admitted=admitted" "valid ordered intake admits"
assert_contains "$INTAKE_OUT" "full_enforcement=true" "all-known injected axes advertise full enforcement"
assert_contains "$INTAKE_OUT" "unpaired_code=mission_adapter_pair_required" \
  "Mission claim cannot run without an installed release adapter"
assert_contains "$INTAKE_OUT" "unpaired_mission_calls=0" \
  "Mission adapter pairing fails before a claim side effect"
assert_contains "$INTAKE_OUT" "thrown_mission_code=mission_claim_adapter_failed" \
  "Mission adapter exceptions become an owned pre-spend rejection"
assert_contains "$INTAKE_OUT" "thrown_mission_release_calls=0" \
  "an adapter exception cannot fabricate a confirmed Mission claim to release"
assert_contains "$INTAKE_OUT" "malformed_mission_code=invalid_mission_claim" \
  "malformed claimed Mission metadata fails closed"
assert_contains "$INTAKE_OUT" "malformed_mission_release_calls=1" \
  "a returned malformed claim is compensated exactly once"
assert_contains "$INTAKE_OUT" "shadow_full_enforcement=false" \
  "an explicitly shadowed ready axis cannot advertise full enforcement"
assert_contains "$INTAKE_OUT" "shadow_axes=provider_readiness" \
  "full-enforcement projection names the explicitly shadowed owner"
assert_contains "$INTAKE_OUT" "rejected=blocked" "readiness rejection blocks intake"
assert_contains "$INTAKE_OUT" "release_calls=1" "post-claim rejection releases Mission exactly once"
assert_contains "$INTAKE_OUT" "no_effect_zero=0" "pre-spend receipt records zero model attempts"
assert_contains "$INTAKE_OUT" "adapter_fault=readiness_adapter_invalid" \
  "sibling adapter faults fail closed under their owning code"
assert_contains "$INTAKE_OUT" "adapter_fault_release_calls=1" \
  "adapter faults still release a claimed Mission exactly once"
assert_contains "$INTAKE_OUT" "invalid_time_status=blocked" \
  "invalid campaign clocks become an owned pre-spend rejection"
assert_contains "$INTAKE_OUT" "invalid_time_code=INVALID_TIMESTAMP" \
  "invalid campaign clocks preserve their reducer-owned error code"
assert_contains "$INTAKE_OUT" "invalid_time_release_calls=1" \
  "state-construction rejection releases a claimed Mission exactly once"
assert_contains "$INTAKE_OUT" "race_code=campaign_contract_changed" \
  "contract replacement between Mission claim and inspection fails closed"
assert_contains "$INTAKE_OUT" "race_release_calls=1" \
  "contract replacement releases the stale Mission claim exactly once"
assert_contains "$INTAKE_OUT" "missing_phase=campaign_intake" \
  "missing managed contract blocks at campaign intake"
assert_contains "$INTAKE_OUT" "missing_rounds=0" "missing contract blocks before round one"
assert_contains "$INTAKE_OUT" "omitted_phase=campaign_intake" \
  "direct engine API omission defaults to managed fail-closed intake"
assert_contains "$INTAKE_OUT" "omitted_rounds=0" \
  "direct engine API omission spawns no implementation round"
assert_contains "$INTAKE_OUT" "drift_phase=campaign_intake" \
  "invalid sealed contract blocks at campaign intake"
assert_contains "$INTAKE_OUT" "drift_code=campaign_contract_drift" \
  "invalid seal marker preserves the owning rejection code"
assert_contains "$INTAKE_OUT" "legacy_api_status=blocked" \
  "direct engine API blocks the L6 legacy compatibility rail"
assert_contains "$INTAKE_OUT" "legacy_api_code=legacy_unmanaged_rejected" \
  "direct engine API emits the machine-readable legacy rejection"
assert_contains "$INTAKE_OUT" "conflicting_mode_status=blocked" \
  "direct engine API rejects conflicting managed and legacy inputs"
assert_contains "$INTAKE_OUT" "conflicting_mode_code=campaign_mode_conflict" \
  "managed and legacy input conflict has a stable machine-readable code"
assert_contains "$INTAKE_OUT" "runner_calls=0" "missing contract spawns no runner"
assert_contains "$INTAKE_OUT" "worktree_calls=0" "invalid or missing contract creates no worktree"
assert_contains "$INTAKE_OUT" "invalid_max_phase=prepare_implementation_loop" \
  "invalid loop limits fail during effect-free local preflight"
assert_contains "$INTAKE_OUT" "invalid_max_intake_calls=0" \
  "invalid loop limits cannot acquire a campaign claim or lease"
assert_contains "$INTAKE_OUT" "durable_failure_status=terminalized" \
  "possibly-effectful managed failure reaches one durable terminal state"
assert_contains "$INTAKE_OUT" "durable_failure_order=icc,mission,complete" \
  "ICC terminal journal precedes Mission reconciliation and admission completion"
assert_contains "$INTAKE_OUT" "durable_failure_event=mutation_failed" \
  "live mutation lease closes through mutation_failed"
assert_contains "$INTAKE_OUT" "durable_failure_effect=true" \
  "mutation failure explicitly records the possibly-effectful state"
assert_contains "$INTAKE_OUT" "durable_failure_frozen_time=true" \
  "ICC and Mission terminal records share one frozen timestamp"
assert_contains "$INTAKE_OUT" "durable_failure_icc_id=true" \
  "Mission terminal reconciliation binds the ICC v1 campaign id"
assert_contains "$INTAKE_OUT" "durable_failure_mission_claim=true" \
  "Mission terminal reconciliation binds the Mission v2 claim id"
assert_contains "$INTAKE_OUT" "rejected_terminal_phase=mission_terminal_reconciliation" \
  "Mission reconciliation rejection remains a blocked engine phase"
assert_contains "$INTAKE_OUT" "rejected_terminal_completion_calls=1" \
  "ICC admission closes even when Mission reconciliation is recoverably blocked"
assert_contains "$INTAKE_OUT" "phase_resume_status=blocked" \
  "a non-PREPARED managed resume blocks until phase-aware dispatch exists"
assert_contains "$INTAKE_OUT" "phase_resume_calls=0" \
  "a completed mutation cannot be replayed by managed resume"
assert_contains "$INTAKE_OUT" "phase_resume_release_calls=0" \
  "projected post-mutation phase cannot take the no-effect admission release"
assert_contains "$INTAKE_OUT" "file_budget_phase=campaign_wall_budget" \
  "changed-file exhaustion blocks at the mutation budget gate"
assert_contains "$INTAKE_OUT" "file_budget_calls=0" \
  "changed-file exhaustion spawns no implementation model"
assert_contains "$INTAKE_OUT" "file_budget_release_calls=1" \
  "changed-file exhaustion releases its unused admission"
assert_contains "$INTAKE_OUT" "churn_budget_phase=campaign_wall_budget" \
  "churn exhaustion blocks at the mutation budget gate"
assert_contains "$INTAKE_OUT" "churn_budget_calls=0" \
  "churn exhaustion spawns no implementation model"
assert_contains "$INTAKE_OUT" "precondition_status=blocked" \
  "leaf precondition failure remains a blocked campaign result"
assert_contains "$INTAKE_OUT" "precondition_release_calls=1" \
  "zero-spend leaf precondition failure releases campaign admission once"
assert_contains "$INTAKE_OUT" "precondition_release_status=released" \
  "campaign control records the terminal admission release result"
assert_contains "$INTAKE_OUT" "failed_resource_worktree=$SBX" \
  "failed dispatch preserves its retained worktree identity"
assert_contains "$INTAKE_OUT" "failed_resource_disposition=retained_failed_dispatch" \
  "failed dispatch returns an explicit retained-resource disposition"
assert_contains "$INTAKE_OUT" "durable_zero_status=blocked" \
  "durable zero-effect leaf remains a blocked campaign result"
assert_contains "$INTAKE_OUT" "durable_zero_events=implementation_started" \
  "durable zero-effect leaf records only IMPLEMENTATION_STARTED intent"
assert_contains "$INTAKE_OUT" "durable_zero_release_status=released" \
  "durable zero-effect leaf releases campaign admission"
assert_contains "$INTAKE_OUT" "durable_zero_release_code=campaign_pre_effect_blocked" \
  "durable zero-effect leaf uses the pre-effect rejection code"
assert_contains "$INTAKE_OUT" "durable_zero_leaf_bound=true" \
  "durable rejection digest binds exact zero-effect leaf facts"
assert_contains "$INTAKE_OUT" "durable_zero_terminal_calls=0" \
  "durable zero-effect leaf never reconciles a Mission terminal receipt"
assert_contains "$INTAKE_OUT" "durable_zero_mutation_failed=false" \
  "durable zero-effect leaf never appends MUTATION_FAILED"
assert_contains "$INTAKE_OUT" "durable_zero_no_terminal_failure=true" \
  "durable zero-effect leaf never stores a campaign terminal failure"
assert_contains "$INTAKE_OUT" "durable_agent_log_terminalizes=true" \
  "non-null agent_log continues durable terminalization"
assert_contains "$INTAKE_OUT" "durable_worktree_terminalizes=true" \
  "non-null worktree continues durable terminalization"
assert_contains "$INTAKE_OUT" "durable_commit_terminalizes=true" \
  "non-null commit continues durable terminalization"
assert_contains "$INTAKE_OUT" "durable_churn_terminalizes=true" \
  "nonzero churn continues durable terminalization"
assert_contains "$INTAKE_OUT" "durable_release_fail_phase=campaign_admission_release" \
  "failed zero-effect release fails closed at admission release"
assert_contains "$INTAKE_OUT" "durable_release_fail_events=implementation_started" \
  "failed zero-effect release does not append terminal campaign events"
assert_contains "$INTAKE_OUT" "durable_release_fail_terminal_calls=0" \
  "failed zero-effect release does not claim Mission terminal success"
assert_contains "$INTAKE_OUT" "durable_release_fail_no_mutation=true" \
  "failed zero-effect release never writes MUTATION_FAILED"
assert_contains "$INTAKE_OUT" "durable_identity_missing_zero_effect=true" \
  "missing sealed root identity releases ICC+Mission zero-effect on production path"
assert_contains "$INTAKE_OUT" "durable_identity_missing_code_ok=true" \
  "missing sealed root identity emits managed_strict_root_identity_missing"
assert_contains "$INTAKE_OUT" "durable_identity_missing_dispatch_calls=0" \
  "missing sealed root identity never calls the implementation dispatcher"
assert_contains "$INTAKE_OUT" "durable_identity_malformed_zero_effect=true" \
  "malformed sealed root identity releases ICC+Mission zero-effect on production path"
assert_contains "$INTAKE_OUT" "durable_identity_malformed_code_ok=true" \
  "malformed sealed root identity emits managed_strict_root_identity_malformed"
assert_contains "$INTAKE_OUT" "durable_identity_malformed_dispatch_calls=0" \
  "malformed sealed root identity never calls the implementation dispatcher"
assert_contains "$INTAKE_OUT" "durable_identity_mismatch_zero_effect=true" \
  "mismatched sealed root identity releases ICC+Mission zero-effect on production path"
assert_contains "$INTAKE_OUT" "durable_identity_mismatch_code_ok=true" \
  "mismatched sealed root identity emits managed_strict_root_identity_mismatch"
assert_contains "$INTAKE_OUT" "durable_identity_mismatch_dispatch_calls=0" \
  "mismatched sealed root identity never calls the implementation dispatcher"
assert_contains "$INTAKE_OUT" "durable_non_identity_prepare_effectful=true" \
  "same-shaped non-identity prepare remains possibly effectful"
assert_contains "$INTAKE_OUT" "durable_ambiguous_terminalizes=true" \
  "ambiguous post-dispatch failure remains possibly effectful"
assert_contains "$INTAKE_OUT" "durable_ambiguous_release_calls=0" \
  "ambiguous post-dispatch failure does not take zero-effect admission release"
assert_contains "$INTAKE_OUT" "expired_impl_phase=campaign_wall_budget" \
  "zero remaining wall budget blocks before implementation dispatch"
assert_contains "$INTAKE_OUT" "expired_impl_calls=0" \
  "wall-budget exhaustion spawns no implementation model"
assert_contains "$INTAKE_OUT" "expired_release_calls=1" \
  "pre-implementation wall exhaustion releases the unused admission"
assert_contains "$INTAKE_OUT" "expired_review_phase=campaign_wall_budget" \
  "wall budget is rechecked after implementation and before review"
assert_contains "$INTAKE_OUT" "expired_review_calls=0" \
  "wall-budget exhaustion spawns no additional review model"
assert_contains "$INTAKE_OUT" "identity_status=converged" \
  "managed campaign completes through identity-capturing dispatchers"
assert_contains "$INTAKE_OUT" \
  "grok_lineage_phase=awaiting_convergence_adjudication" \
  "recurring reviewer finding stops before another repair dispatch"
assert_contains "$INTAKE_OUT" "grok_lineage_calls=3" \
  "Grok lineage permits initial implementation and two bounded repairs only"
assert_contains "$INTAKE_OUT" "grok_lineage_same_branch=true" \
  "Grok repair keeps one stable implementation branch"
assert_contains "$INTAKE_OUT" "grok_lineage_keep_count=3" \
  "Grok lineage retains its one worktree across all three dispatches"
assert_contains "$INTAKE_OUT" "grok_lineage_reuse_worktree=true" \
  "Grok repair receives the exact retained worktree"
assert_contains "$INTAKE_OUT" "grok_lineage_resume_session=true" \
  "Grok repair resumes the exact provider session"
assert_contains "$INTAKE_OUT" "grok_lineage_prompt_count=2" \
  "second recurrence is stopped before writing a third repair prompt"
assert_contains "$INTAKE_OUT" "grok_lineage_prompt_mode=full_diff_generation" \
  "repair prompt declares full generation diff review mode"
assert_contains "$INTAKE_OUT" "grok_lineage_prompt_finding=finding-stable" \
  "repair prompt carries the unresolved finding identity"
assert_contains "$INTAKE_OUT" "grok_lineage_recurring=finding-stable" \
  "convergence receipt names the recurring finding that exhausted its lineage"
assert_contains "$INTAKE_OUT" \
  "bounded_lineage_phase=awaiting_convergence_adjudication" \
  "renamed findings stop after two rounds without measurable reduction"
assert_contains "$INTAKE_OUT" "bounded_lineage_calls=3" \
  "non-reducing lineage permits initial plus two bounded repairs only"
assert_contains "$INTAKE_OUT" "bounded_lineage_non_reduction=2" \
  "convergence receipt exposes the non-reduction count"
assert_contains "$INTAKE_OUT" "bounded_lineage_one_branch=true" \
  "non-Grok repair lineage also keeps one stable branch"
assert_contains "$INTAKE_OUT" "bounded_lineage_reuse_count=2" \
  "non-Grok repair lineage reuses one retained worktree twice"
assert_contains "$INTAKE_OUT" \
  "bounded_lineage_non_reuse_reason=runner_resume_not_verified:fixture" \
  "runner without verified resume records an explicit non-reuse reason"
assert_contains "$INTAKE_OUT" "bounded_pathless_fallback_committed=true" \
  "finding repair without an explicit path falls back to the round's changed files (620ef6ed)"
assert_contains "$INTAKE_OUT" "bounded_pathless_fallback_scope=src/fixture.js" \
  "path-less fallback repair is sealed to exactly the round's changed files"
assert_contains "$INTAKE_OUT" "bounded_finding_a_occurrences=2" \
  "the dispatched path-less fallback repair consumes one finding recurrence occurrence"
assert_contains "$INTAKE_OUT" "sealed_scope_dispatches=2" \
  "finding-bound repair scope is checked after the repair dispatch"
assert_contains "$INTAKE_OUT" \
  "sealed_scope_reason=repair changed paths outside its finding-bound seal: docs/unrelated.md" \
  "repair scope rejects unrelated paths even inside the broader campaign"
assert_contains "$INTAKE_OUT" "sealed_scope_review_mode=focused_delta_round" \
  "authoritative focused-delta provenance reaches the repair prompt"
assert_contains "$INTAKE_OUT" \
  "implementation_ledger=$SBX/.autopilot/identity-ledger.jsonl" \
  "managed implementation receives the campaign ledger"
assert_contains "$INTAKE_OUT" \
  "implementation_run_id=campaign-v1-" \
  "managed implementation receives the campaign run identity"
assert_contains "$INTAKE_OUT" \
  "implementation_stage=campaign-implementation" \
  "managed implementation receives a campaign-owned stage identity"
assert_contains "$INTAKE_OUT" \
  "implementation_contract=$CONTRACT" \
  "managed implementation receives the sealed campaign boundary"
assert_contains "$INTAKE_OUT" \
  "implementation_contract_sha=$(printf 'c%.0s' {1..64})" \
  "managed implementation receives the intake-bound contract digest"
assert_contains "$INTAKE_OUT" \
  "implementation_seal=$SEAL" \
  "managed implementation receives the intake-validated campaign seal"
assert_contains "$INTAKE_OUT" \
  "review_ledger=$SBX/.autopilot/identity-ledger.jsonl" \
  "managed review receives the campaign ledger"
assert_contains "$INTAKE_OUT" \
  "review_run_id=campaign-v1-" \
  "managed review receives the campaign run identity"
assert_contains "$INTAKE_OUT" \
  "review_stage=campaign-review#r1" \
  "managed review receives a round-specific campaign stage identity"
assert_contains "$INTAKE_OUT" \
  "final_review_stage=campaign-final-review" \
  "managed campaign performs one separately identified final panel"
assert_contains "$INTAKE_OUT" "round_two_status=committed" \
  "managed round-two implementation dispatches successfully"
assert_contains "$INTAKE_OUT" "round_two_stage=campaign-implementation#r2" \
  "managed repair rounds receive distinct implementation stage identities"
assert_contains "$INTAKE_OUT" "managed_resume_status=converged" \
  "managed PREPARED resume continues through campaign implementation"
assert_contains "$INTAKE_OUT" "zero_dispatch_lineage_accepted=true" \
  "terminal failure before the first dispatch persists a coherent zero-epoch lineage"
assert_contains "$INTAKE_OUT" "managed_resume_stage=campaign-implementation" \
  "managed PREPARED resume dispatches the first campaign implementation round"
assert_contains "$INTAKE_OUT" "implementation_root=foreman-initial" \
  "managed implementation preserves the watcher lineage root"
assert_contains "$INTAKE_OUT" "round_two_root=foreman-round-two" \
  "managed repair preserves its current foreman watcher lineage"
assert_contains "$INTAKE_OUT" "managed_resume_root=foreman-resume" \
  "managed resume remains visible to the replacement foreman watcher"
assert_contains "$INTAKE_OUT" "implementation_worktree_root=campaign-v1-" \
  "managed implementation derives resource root from sealed campaign identity"
assert_contains "$INTAKE_OUT" "round_two_worktree_root=campaign-v1-" \
  "managed repair preserves the campaign resource root"
assert_contains "$INTAKE_OUT" "managed_resume_worktree_root=campaign-v1-" \
  "managed resume preserves the original campaign resource root"
assert_contains "$INTAKE_OUT" "worktree_roots_exact=true" \
  "initial, repair, and resume roots equal the sealed campaign identity"
assert_contains "$INTAKE_OUT" "implementation_parent=foreman-initial" \
  "managed implementation starts observable lineage under its foreman"
assert_contains "$INTAKE_OUT" "implementation_depth=1" \
  "managed implementation injects explicit first-leaf depth"
assert_contains "$INTAKE_OUT" "round_two_depth=1" \
  "managed implementation cannot disable budgeting with zero depth"
assert_contains "$INTAKE_OUT" "managed_resume_depth=1" \
  "managed resume repairs malformed inherited depth before dispatch"
assert_contains "$INTAKE_OUT" "restricted_env_leak=false" \
  "managed lineage injection preserves an explicitly restricted dispatcher env"
assert_contains "$INTAKE_OUT" "mismatched_root_phase=prepare_implementation" \
  "well-formed mismatched campaign root blocks before dispatch"
assert_contains "$INTAKE_OUT" \
  "mismatched_root_reason=managed campaign run id does not match the sealed contract identity" \
  "mismatched campaign root rejection names the sealed-identity mismatch"
assert_contains "$INTAKE_OUT" "mismatched_root_dispatch_delta=0" \
  "mismatched campaign root spends no implementation call"
assert_contains "$INTAKE_OUT" "managed_resume_inspect_calls=0" \
  "managed campaign replay does not require the legacy ahead-branch precheck"
assert_contains "$INTAKE_OUT" "identity_verify_env=identity-test" \
  "verification executes with the environment used by its fingerprint"
assert_contains "$INTAKE_OUT" "identity_verify_commands=fixture verify|fixture verify" \
  "focused verification and authoritative full suite both execute sealed verify_cmd, never caller fullSuiteCommand"
assert_contains "$INTAKE_OUT" "identity_tree_is_commit=false" \
  "verification identity binds the Git tree object rather than the commit"
assert_contains "$INTAKE_OUT" "managed_no_spec_phase=campaign_review_spec" \
  "managed campaign cannot omit the frozen review specification"
assert_contains "$INTAKE_OUT" "managed_no_spec_rounds=0" \
  "missing managed review specification blocks before round one"
assert_contains "$INTAKE_OUT" "managed_no_spec_impl_delta=0" \
  "missing managed review specification blocks before model spend"
assert_contains "$INTAKE_OUT" "missing_grok_session_phase=campaign_repair_lineage" \
  "missing resumable provider session fails at retained lineage validation"
assert_contains "$INTAKE_OUT" "missing_grok_session_disposition=retained_failed_dispatch" \
  "post-dispatch lineage rejection records an explicit retained failure disposition"

CAMPAIGN_LEDGER="$COMMON_DIR/autopilot/implementation-campaign.jsonl"
DEFAULT_INTAKE_OUT="$(node - "$REPO_ROOT" "$SBX" "$CONTRACT" "$SEAL" "$PROMPT" \
  "$BASE_SHA" "$CAMPAIGN_LEDGER" <<'NODE'
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const [root, repo, contractPath, sealPath, promptFile, base, ledgerPath] = process.argv.slice(2);
const {
  campaignIdFor,
  releaseCampaignAdmission,
  runCampaignIntake,
} = require(path.join(root, 'src', 'engine'));
const commonInput = {
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  roster: { implementer_engine: 'fixture-implementer' },
};
const adapters = {
  now: () => '2026-07-26T00:00:00.000Z',
  readiness: () => ({ owner: 'provider_readiness', status: 'ready' }),
  contextGate: () => ({ owner: 'context_window', status: 'ready' }),
  occupancy: () => ({ owner: 'worktree_lifecycle', status: 'ready' }),
};
const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
const contractDigest = crypto.createHash('sha256')
  .update(fs.readFileSync(contractPath))
  .digest('hex');
const commonRaw = spawnSync(
  'git',
  ['-C', repo, 'rev-parse', '--git-common-dir'],
  { encoding: 'utf8' },
).stdout.trim();
const commonDir = fs.realpathSync(
  path.isAbsolute(commonRaw) ? commonRaw : path.resolve(repo, commonRaw),
);
const campaignId = campaignIdFor(
  `git-common-dir:${commonDir}`,
  contract.ticket,
  contractDigest,
);
const ledgerScript = path.join(root, 'scripts', 'run-ledger.sh');
function runLedger(args) {
  const result = spawnSync('bash', [ledgerScript, ...args], {
    cwd: repo,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || `run-ledger exited ${result.status}`);
  }
  return JSON.parse(result.stdout);
}
runLedger(['init', '--ledger', ledgerPath]);
const abandoned = runLedger([
  'stage-acquire',
  '--ledger', ledgerPath,
  '--run-id', campaignId,
  '--stage', 'campaign',
  '--pid', String(process.pid),
  '--resources', `campaign:${campaignId}`,
  '--exclusive-live',
]);
runLedger([
  'stage-transition',
  '--ledger', ledgerPath,
  '--run-id', campaignId,
  '--stage', 'campaign',
  '--generation', String(abandoned.generation),
  '--nonce', abandoned.nonce,
  '--to-state', 'dead',
  '--idempotency-key', 'fixture-journal-abandon',
]);
const alternatePath = path.join(repo, '..', 'alternate-campaign.jsonl');
const alternate = runCampaignIntake({
  ...commonInput,
  ledgerPath: alternatePath,
}, adapters);
// A non-canonical --campaign-ledger is argv validation: it must be refused
// BEFORE the Mission claim adapter runs, so the refusal cannot consume a grant
// attempt (2026-09-14 dogfood: attempt 1 was claimed then released with a
// no-effect receipt, and `mission grant` minted attempt 2).
let ledgerFlagClaimCalls = 0;
let ledgerFlagReleaseCalls = 0;
const ledgerFlagRejection = runCampaignIntake({
  ...commonInput,
  ledgerPath: alternatePath,
}, {
  ...adapters,
  missionClaim: () => {
    ledgerFlagClaimCalls += 1;
    return { owner: 'mission', status: 'claimed', claim_id: 'claim-ledger-flag' };
  },
  releaseMission: () => {
    ledgerFlagReleaseCalls += 1;
    return { owner: 'mission_release', status: 'released' };
  },
});
console.log(`ledger_flag_rejected_before_claim=${
  ledgerFlagRejection.status === 'blocked'
  && ledgerFlagRejection.rejection.code === 'campaign_ledger_path_mismatch'
  && ledgerFlagClaimCalls === 0
  && ledgerFlagReleaseCalls === 0
  && ledgerFlagRejection.steps.length === 1
  && ledgerFlagRejection.pre_spend_no_effect_receipt === null
}`);
console.log(`ledger_flag_claim_calls=${ledgerFlagClaimCalls}`);
const result = runCampaignIntake({
  ...commonInput,
  ledgerPath,
}, adapters);
let durableMissionReleaseCalls = 0;
const claimedControl = {
  ...result,
  steps: result.steps.map((entry) => entry.owner === 'mission'
    ? { owner: 'mission', status: 'claimed', claim_id: 'claim-durable-release' }
    : entry),
};
const releaseAdapters = {
  ...adapters,
  releaseMission() {
    durableMissionReleaseCalls += 1;
    return { owner: 'mission_release', status: 'released' };
  },
};
const admissionRelease = releaseCampaignAdmission({
  repo,
  campaignControl: claimedControl,
  rejection: {
    owner: 'implementation_dispatch',
    status: 'rejected',
    code: 'fixture_pre_spend_rejection',
    reason: 'fixture leaf precondition failed',
  },
  observedAt: '2026-07-26T00:00:00.500Z',
}, releaseAdapters);
const replayedAdmissionRelease = releaseCampaignAdmission({
  repo,
  campaignControl: claimedControl,
  rejection: {
    owner: 'implementation_dispatch',
    status: 'rejected',
    code: 'fixture_pre_spend_rejection',
    reason: 'fixture leaf precondition failed',
  },
  observedAt: '2026-07-26T00:00:01.500Z',
}, releaseAdapters);
console.log(`durable_mission_release_calls=${durableMissionReleaseCalls}`);
console.log(`replayed_release_status=${replayedAdmissionRelease.status}`);
console.log(`replayed_release_receipt_match=${
  replayedAdmissionRelease.pre_spend_no_effect_receipt.receipt_digest
    === admissionRelease.pre_spend_no_effect_receipt.receipt_digest
}`);
const releasedLease = fs.readFileSync(ledgerPath, 'utf8')
  .trim()
  .split('\n')
  .map(JSON.parse)
  .filter((row) => row.run_id === campaignId
    && row.kind === 'stage'
    && row.stage === 'campaign')
  .at(-1);
console.log(`replayed_release_lease_state=${releasedLease.state}`);

const crashContractPath = path.join(path.dirname(contractPath), 'crash-campaign.json');
const crashSealPath = path.join(path.dirname(sealPath), 'crash-campaign.seal.json');
const crashContract = {
  ...contract,
  ticket: 'icc-p1-crash',
  branch: 'impl/icc-p1-crash',
};
fs.writeFileSync(crashContractPath, `${JSON.stringify(crashContract, null, 2)}\n`);
const crashSeal = spawnSync(process.execPath, [
  path.join(root, 'scripts', 'implementation-campaign-check.js'),
  'seal',
  '--contract', crashContractPath,
  '--repo', repo,
  '--mission-mode', 'shadow',
  '--out', crashSealPath,
], {
  cwd: repo,
  encoding: 'utf8',
});
if (crashSeal.status !== 0) throw new Error(crashSeal.stderr || 'crash campaign seal failed');
const crashDigest = crypto.createHash('sha256')
  .update(fs.readFileSync(crashContractPath))
  .digest('hex');
const crashCampaignId = campaignIdFor(
  `git-common-dir:${commonDir}`,
  crashContract.ticket,
  crashDigest,
);
const exitedProcess = spawnSync(process.execPath, ['-e', '']);
runLedger([
  'stage-acquire',
  '--ledger', ledgerPath,
  '--run-id', crashCampaignId,
  '--stage', 'campaign',
  '--pid', String(exitedProcess.pid),
  '--resources', `campaign:${crashCampaignId}`,
  '--exclusive-live',
]);
const crashResult = runCampaignIntake({
  ...commonInput,
  contractPath: crashContractPath,
  sealPath: crashSealPath,
  branch: crashContract.branch,
  ledgerPath,
}, adapters);
console.log(`alternate_code=${alternate.rejection.code}`);
console.log(`alternate_exists=${fs.existsSync(alternatePath)}`);
console.log(`recovered_generation=${result.generation_claim.generation}`);
console.log(`admission_release_status=${admissionRelease.status}`);
console.log(`crash_recovered_generation=${crashResult.generation_claim.generation}`);
console.log(JSON.stringify(result));
NODE
)"
DEFAULT_INTAKE_EXIT=$?
assert_exit_code "$DEFAULT_INTAKE_EXIT" "0" "default generation claim writes a durable ledger"
assert_contains "$DEFAULT_INTAKE_OUT" "ledger_flag_rejected_before_claim=true" \
  "non-canonical --campaign-ledger is refused before the Mission claim adapter runs"
assert_contains "$DEFAULT_INTAKE_OUT" "ledger_flag_claim_calls=0" \
  "non-canonical --campaign-ledger never reaches the Mission claim adapter"
assert_contains "$DEFAULT_INTAKE_OUT" "alternate_code=campaign_ledger_path_mismatch" \
  "alternate ledger paths cannot create an independent campaign authority"
assert_contains "$DEFAULT_INTAKE_OUT" "alternate_exists=false" \
  "alternate ledger rejection occurs before any ledger mutation"
assert_contains "$DEFAULT_INTAKE_OUT" "recovered_generation=2" \
  "a dead pre-journal claim reopens without stranding campaign identity"
assert_contains "$DEFAULT_INTAKE_OUT" "admission_release_status=released" \
  "post-admission zero-spend cleanup durably releases the campaign lease"
assert_contains "$DEFAULT_INTAKE_OUT" "durable_mission_release_calls=1" \
  "replaying a completed release does not call the Mission adapter twice"
assert_contains "$DEFAULT_INTAKE_OUT" "replayed_release_status=released" \
  "a completed admission release replays idempotently"
assert_contains "$DEFAULT_INTAKE_OUT" "replayed_release_receipt_match=true" \
  "release replay returns the originally journaled no-effect receipt"
assert_contains "$DEFAULT_INTAKE_OUT" "replayed_release_lease_state=dead" \
  "release completion and lease transition remain distinct durable operations"
assert_contains "$DEFAULT_INTAKE_OUT" "crash_recovered_generation=2" \
  "a leased intake claim owned by a dead process recovers after the crash window"
CAMPAIGN_ID="$(node -e \
  'const lines=process.argv[1].trim().split("\n"); const v=JSON.parse(lines.at(-1)); process.stdout.write(v.campaign_id || "")' \
  "$DEFAULT_INTAKE_OUT")"
assert_neq "$CAMPAIGN_ID" "" "default intake returns a campaign id"

INSPECT_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" --ledger "$CAMPAIGN_LEDGER" 2>&1)"
assert_exit_code "$?" "0" "campaign inspect reads the durable intake"
assert_contains "$INSPECT_OUT" '"status":"found"' "campaign inspect returns found"
assert_contains "$INSPECT_OUT" '"phase":"PREPARED"' "campaign inspect projects the initial state"

DEFAULT_PATH_INSPECT_OUT="$(cd "$SBX" && node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" 2>&1)"
assert_exit_code "$?" "0" "campaign inspect derives the canonical ledger by default"
assert_contains "$DEFAULT_PATH_INSPECT_OUT" '"status":"found"' \
  "default campaign CLI path matches intake's Git-common-dir ledger"

RESUME_OUT="$(node - "$REPO_ROOT" "$SBX" "$CAMPAIGN_ID" "$CAMPAIGN_LEDGER" <<'NODE'
const path = require('path');
const [root, repo, campaignId, ledger] = process.argv.slice(2);
const { runCampaignCli } = require(path.join(root, 'src', 'campaign', 'cli'));
process.exitCode = runCampaignCli([
  'resume',
  '--campaign-id', campaignId,
  '--ledger', ledger,
], {
  cwd: repo,
  now: () => '2026-07-26T00:00:01.000Z',
});
NODE
)"
assert_exit_code "$?" "0" "campaign resume accepts a dead prior process lease"
assert_contains "$RESUME_OUT" '"status":"resumable"' "campaign resume is machine-readable"
assert_contains "$RESUME_OUT" '"resume_required":true' "campaign resume preserves generation state"

RESUME_INTAKE_OUT="$(node - "$REPO_ROOT" "$SBX" "$CONTRACT" "$SEAL" "$PROMPT" \
  "$BASE_SHA" "$CAMPAIGN_LEDGER" <<'NODE'
const path = require('path');
const [root, repo, contractPath, sealPath, promptFile, base, ledgerPath] = process.argv.slice(2);
const { runCampaignIntake } = require(path.join(root, 'src', 'engine'));
const adapters = {
  readiness: () => ({ owner: 'provider_readiness', status: 'ready' }),
  contextGate: () => ({ owner: 'context_window', status: 'ready' }),
  occupancy: () => ({ owner: 'worktree_lifecycle', status: 'ready' }),
};
const input = {
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  ledgerPath,
  roster: { implementer_engine: 'fixture-implementer' },
};
const implicit = runCampaignIntake({
  ...input,
  observedAt: '2026-07-26T00:00:01.000Z',
}, adapters);
const resumed = runCampaignIntake({
  ...input,
  resume: true,
  observedAt: '2026-07-26T00:00:02.000Z',
}, adapters);
console.log(`implicit_code=${implicit.rejection.code}`);
console.log(`resumed_status=${resumed.status}`);
console.log(`resumed_events=${resumed.current_state.event_count}`);
console.log(`resumed_elapsed=${resumed.current_state.usage.elapsed_wall_seconds}`);
NODE
)"
assert_exit_code "$?" "0" "durable resume intake process exits zero"
assert_contains "$RESUME_INTAKE_OUT" "implicit_code=campaign_resume_required" \
  "existing campaign cannot reset through an implicit fresh intake"
assert_contains "$RESUME_INTAKE_OUT" "resumed_status=admitted" \
  "explicit resume reacquires the durable campaign"
assert_contains "$RESUME_INTAKE_OUT" "resumed_events=1" \
  "explicit resume appends a reducer-validated durable event"
assert_contains "$RESUME_INTAKE_OUT" "resumed_elapsed=2" \
  "explicit resume preserves the campaign clock"

MISSING_STAGE_LEDGER="$TEST_TMP/missing-stage-campaign-ledger.jsonl"
node - "$CAMPAIGN_LEDGER" "$MISSING_STAGE_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const [source, target, campaignId] = process.argv.slice(2);
const rows = fs.readFileSync(source, 'utf8').trim().split('\n').map(JSON.parse);
const retained = rows.filter(
  (row) => !(row.run_id === campaignId && row.kind === 'stage' && row.stage === 'campaign'),
);
fs.writeFileSync(target, `${retained.map(JSON.stringify).join('\n')}\n`);
NODE
MISSING_STAGE_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" --ledger "$MISSING_STAGE_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign inspect rejects an intake with deleted stage history"
assert_contains "$MISSING_STAGE_OUT" "no stage history" \
  "durable campaign root requires its generation lease evidence"

MALFORMED_LEASE_LEDGER="$TEST_TMP/malformed-lease-campaign-ledger.jsonl"
node - "$CAMPAIGN_LEDGER" "$MALFORMED_LEASE_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const [source, target, campaignId] = process.argv.slice(2);
const rows = fs.readFileSync(source, 'utf8').trim().split('\n').map(JSON.parse);
const indexes = rows
  .map((row, index) => ({ row, index }))
  .filter(({ row }) => row.run_id === campaignId
    && row.kind === 'stage'
    && row.stage === 'campaign');
delete rows[indexes.at(-1).index].pid;
fs.writeFileSync(target, `${rows.map(JSON.stringify).join('\n')}\n`);
NODE
MALFORMED_LEASE_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" --ledger "$MALFORMED_LEASE_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign inspect rejects a leased stage without process identity"
assert_contains "$MALFORMED_LEASE_OUT" "live lease identity is malformed" \
  "malformed liveness evidence cannot become a dead lease"

UNKNOWN_STAGE_LEDGER="$TEST_TMP/unknown-stage-campaign-ledger.jsonl"
node - "$CAMPAIGN_LEDGER" "$UNKNOWN_STAGE_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const [source, target, campaignId] = process.argv.slice(2);
const rows = fs.readFileSync(source, 'utf8').trim().split('\n').map(JSON.parse);
const indexes = rows
  .map((row, index) => ({ row, index }))
  .filter(({ row }) => row.run_id === campaignId
    && row.kind === 'stage'
    && row.stage === 'campaign');
rows[indexes.at(-1).index].state = 'mystery';
fs.writeFileSync(target, `${rows.map(JSON.stringify).join('\n')}\n`);
NODE
UNKNOWN_STAGE_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign resume \
  --campaign-id "$CAMPAIGN_ID" --ledger "$UNKNOWN_STAGE_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign resume rejects an unknown latest stage state"
assert_contains "$UNKNOWN_STAGE_OUT" "latest stage evidence is malformed" \
  "unknown stage state cannot project as a dead resumable lease"

LEASE_ROWS_BEFORE="$(jq -s --arg id "$CAMPAIGN_ID" \
  '[.[] | select(.kind == "stage" and .run_id == $id and .stage == "campaign")] | length' \
  "$CAMPAIGN_LEDGER")"
EXACT_BUDGET_OUT="$(node - "$REPO_ROOT" "$SBX" "$CONTRACT" "$SEAL" "$PROMPT" \
  "$BASE_SHA" "$CAMPAIGN_LEDGER" <<'NODE'
const path = require('path');
const [root, repo, contractPath, sealPath, promptFile, base, ledgerPath] = process.argv.slice(2);
const { runCampaignIntake } = require(path.join(root, 'src', 'engine'));
const result = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  ledgerPath,
  resume: true,
  observedAt: '2026-07-26T00:02:00.000Z',
  roster: { implementer_engine: 'fixture-implementer' },
}, {
  readiness: () => ({ owner: 'provider_readiness', status: 'ready' }),
  contextGate: () => ({ owner: 'context_window', status: 'ready' }),
  occupancy: () => ({ owner: 'worktree_lifecycle', status: 'ready' }),
});
console.log(`status=${result.status}`);
console.log(`code=${result.rejection.code}`);
NODE
)"
assert_exit_code "$?" "0" "exact-budget resume intake process exits zero"
assert_contains "$EXACT_BUDGET_OUT" "status=blocked" \
  "resume at the exact wall-clock ceiling is rejected"
assert_contains "$EXACT_BUDGET_OUT" "code=campaign_wall_budget_exhausted" \
  "exact wall-clock exhaustion has a stable campaign-owned rejection code"

OVER_BUDGET_OUT="$(node - "$REPO_ROOT" "$SBX" "$CONTRACT" "$SEAL" "$PROMPT" \
  "$BASE_SHA" "$CAMPAIGN_LEDGER" <<'NODE'
const path = require('path');
const [root, repo, contractPath, sealPath, promptFile, base, ledgerPath] = process.argv.slice(2);
const { runCampaignIntake } = require(path.join(root, 'src', 'engine'));
const result = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  ledgerPath,
  resume: true,
  observedAt: '2026-07-26T00:03:00.000Z',
  roster: { implementer_engine: 'fixture-implementer' },
}, {
  readiness: () => ({ owner: 'provider_readiness', status: 'ready' }),
  contextGate: () => ({ owner: 'context_window', status: 'ready' }),
  occupancy: () => ({ owner: 'worktree_lifecycle', status: 'ready' }),
});
console.log(`status=${result.status}`);
console.log(`code=${result.rejection.code}`);
NODE
)"
assert_exit_code "$?" "0" "over-budget resume intake process exits zero"
LEASE_ROWS_AFTER="$(jq -s --arg id "$CAMPAIGN_ID" \
  '[.[] | select(.kind == "stage" and .run_id == $id and .stage == "campaign")] | length' \
  "$CAMPAIGN_LEDGER")"
assert_contains "$OVER_BUDGET_OUT" "status=blocked" \
  "over-budget resume is rejected"
assert_contains "$OVER_BUDGET_OUT" "code=WALL_BUDGET_EXCEEDED" \
  "resume preflight preserves the reducer budget verdict"
assert_eq "$LEASE_ROWS_AFTER" "$LEASE_ROWS_BEFORE" \
  "rejected resume preflight does not acquire a durable lease"

SEMANTIC_CORRUPT_LEDGER="$TEST_TMP/semantic-corrupt-campaign-ledger.jsonl"
cp "$CAMPAIGN_LEDGER" "$SEMANTIC_CORRUPT_LEDGER"
node - "$REPO_ROOT" "$SEMANTIC_CORRUPT_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const path = require('path');
const [root, ledger, campaignId] = process.argv.slice(2);
const { canonicalDigest } = require(path.join(root, 'src', 'engine'));
const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
const intake = rows.find((row) => row.run_id === campaignId && row.op === 'campaign_intake');
const payload = JSON.parse(intake.payload);
payload.initial_state.usage.changed_files = 1;
payload.initial_state_digest = canonicalDigest(payload.initial_state);
intake.payload = JSON.stringify(payload);
fs.writeFileSync(ledger, `${rows.map(JSON.stringify).join('\n')}\n`);
NODE
SEMANTIC_CORRUPT_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" --ledger "$SEMANTIC_CORRUPT_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign inspect rejects a digest-valid forged initial state"
assert_contains "$SEMANTIC_CORRUPT_OUT" "initial campaign usage must start at zero" \
  "campaign projection validates initial-state semantics after digest binding"

WRAPPER_DRIFT_LEDGER="$TEST_TMP/wrapper-drift-campaign-ledger.jsonl"
cp "$CAMPAIGN_LEDGER" "$WRAPPER_DRIFT_LEDGER"
node - "$WRAPPER_DRIFT_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const [ledger, campaignId] = process.argv.slice(2);
const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
const intake = rows.find((row) => row.run_id === campaignId && row.op === 'campaign_intake');
const payload = JSON.parse(intake.payload);
payload.campaign_id = `campaign-v1-${'b'.repeat(64)}`;
intake.payload = JSON.stringify(payload);
fs.writeFileSync(ledger, `${rows.map(JSON.stringify).join('\n')}\n`);
NODE
WRAPPER_DRIFT_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" --ledger "$WRAPPER_DRIFT_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign inspect rejects an intake wrapper identity mismatch"
assert_contains "$WRAPPER_DRIFT_OUT" "invalid intake state binding" \
  "intake wrapper identity is bound to the requested campaign"

DUPLICATE_ROOT_LEDGER="$TEST_TMP/duplicate-root-campaign-ledger.jsonl"
cp "$CAMPAIGN_LEDGER" "$DUPLICATE_ROOT_LEDGER"
node - "$DUPLICATE_ROOT_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const [ledger, campaignId] = process.argv.slice(2);
const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
const intake = rows.find((row) => row.run_id === campaignId && row.op === 'campaign_intake');
fs.appendFileSync(ledger, `${JSON.stringify(intake)}\n`);
NODE
DUPLICATE_ROOT_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" --ledger "$DUPLICATE_ROOT_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign inspect rejects duplicate intake roots"
assert_contains "$DUPLICATE_ROOT_OUT" "exactly one intake root" \
  "campaign projection has one unambiguous durable root"

EVENT_WRAPPER_LEDGER="$TEST_TMP/event-wrapper-campaign-ledger.jsonl"
cp "$CAMPAIGN_LEDGER" "$EVENT_WRAPPER_LEDGER"
node - "$EVENT_WRAPPER_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const [ledger, campaignId] = process.argv.slice(2);
const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
const event = rows.find((row) => row.run_id === campaignId && row.op === 'campaign_event');
const payload = JSON.parse(event.payload);
payload.contract_digest = 'b'.repeat(64);
event.payload = JSON.stringify(payload);
fs.writeFileSync(ledger, `${rows.map(JSON.stringify).join('\n')}\n`);
NODE
EVENT_WRAPPER_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" --ledger "$EVENT_WRAPPER_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign inspect rejects event wrapper identity drift"
assert_contains "$EVENT_WRAPPER_OUT" "invalid event wrapper binding" \
  "event wrappers stay bound to the durable campaign root"

EVENT_LEASE_LEDGER="$TEST_TMP/event-lease-campaign-ledger.jsonl"
cp "$CAMPAIGN_LEDGER" "$EVENT_LEASE_LEDGER"
node - "$EVENT_LEASE_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const [ledger, campaignId] = process.argv.slice(2);
const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
const event = rows.find((row) => row.run_id === campaignId && row.op === 'campaign_event');
event.generation += 1;
fs.writeFileSync(ledger, `${rows.map(JSON.stringify).join('\n')}\n`);
NODE
EVENT_LEASE_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" --ledger "$EVENT_LEASE_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign inspect rejects an event from an unowned generation"
assert_contains "$EVENT_LEASE_OUT" "journal is not bound to the active generation lease" \
  "campaign events bind to their exact ledger generation and nonce"

FORGED_TRANSITION_LEDGER="$TEST_TMP/forged-transition-campaign-ledger.jsonl"
cp "$CAMPAIGN_LEDGER" "$FORGED_TRANSITION_LEDGER"
node - "$FORGED_TRANSITION_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const [ledger, campaignId] = process.argv.slice(2);
const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
const latest = rows
  .filter((row) => row.run_id === campaignId
    && row.kind === 'stage'
    && row.stage === 'campaign')
  .at(-1);
rows.push({
  ...latest,
  state: 'dead',
  generation: latest.generation + 7,
  reason: 'transition',
  transition_from: 'leased',
});
fs.writeFileSync(ledger, `${rows.map(JSON.stringify).join('\n')}\n`);
NODE
FORGED_TRANSITION_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign resume \
  --campaign-id "$CAMPAIGN_ID" --ledger "$FORGED_TRANSITION_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign resume rejects a transition without its generation lease"
assert_contains "$FORGED_TRANSITION_OUT" "stage transition chain is invalid" \
  "a forged terminal row cannot supersede the authoritative lease chain"

ROOT_DRIFT_BACKUP="$TEST_TMP/campaign-root-backup.jsonl"
cp "$CAMPAIGN_LEDGER" "$ROOT_DRIFT_BACKUP"
node - "$REPO_ROOT" "$CAMPAIGN_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const path = require('path');
const [root, ledger, campaignId] = process.argv.slice(2);
const { canonicalDigest } = require(path.join(root, 'src', 'engine'));
const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
const intake = rows.find((row) => row.run_id === campaignId && row.op === 'campaign_intake');
const payload = JSON.parse(intake.payload);
payload.initial_state.limits.max_wall_seconds += 1;
payload.initial_state_digest = canonicalDigest(payload.initial_state);
intake.payload = JSON.stringify(payload);
fs.writeFileSync(ledger, `${rows.map(JSON.stringify).join('\n')}\n`);
NODE
ROOT_DRIFT_OUT="$(node - "$REPO_ROOT" "$SBX" "$CONTRACT" "$SEAL" "$PROMPT" \
  "$BASE_SHA" "$CAMPAIGN_LEDGER" <<'NODE'
const path = require('path');
const [root, repo, contractPath, sealPath, promptFile, base, ledgerPath] = process.argv.slice(2);
const { runCampaignIntake } = require(path.join(root, 'src', 'engine'));
const result = runCampaignIntake({
  repo,
  contractPath,
  sealPath,
  promptFile,
  base,
  branch: 'impl/icc-p1-intake',
  ledgerPath,
  resume: true,
  observedAt: '2026-07-26T00:00:03.000Z',
  roster: { implementer_engine: 'fixture-implementer' },
}, {
  readiness: () => ({ owner: 'provider_readiness', status: 'ready' }),
  contextGate: () => ({ owner: 'context_window', status: 'ready' }),
  occupancy: () => ({ owner: 'worktree_lifecycle', status: 'ready' }),
});
console.log(`status=${result.status}`);
console.log(`code=${result.rejection.code}`);
NODE
)"
ROOT_DRIFT_EXIT=$?
cp "$ROOT_DRIFT_BACKUP" "$CAMPAIGN_LEDGER"
assert_exit_code "$ROOT_DRIFT_EXIT" "0" "campaign root-drift resume process exits zero"
assert_contains "$ROOT_DRIFT_OUT" "status=blocked" \
  "resume rejects a ledger root that differs from the sealed contract"
assert_contains "$ROOT_DRIFT_OUT" "code=campaign_state_contract_mismatch" \
  "campaign root drift preserves a machine-readable rejection code"

CORRUPT_LEDGER="$TEST_TMP/corrupt-campaign-ledger.jsonl"
cp "$CAMPAIGN_LEDGER" "$CORRUPT_LEDGER"
node - "$CORRUPT_LEDGER" "$CAMPAIGN_ID" <<'NODE'
const fs = require('fs');
const [ledger, campaignId] = process.argv.slice(2);
fs.appendFileSync(ledger, `${JSON.stringify({
  kind: 'journal',
  run_id: campaignId,
  stage: 'campaign',
  op: 'campaign_event',
  payload: '{not-json',
})}\n`);
NODE
CORRUPT_OUT="$(node "$REPO_ROOT/bin/autopilot.js" campaign inspect \
  --campaign-id "$CAMPAIGN_ID" --ledger "$CORRUPT_LEDGER" 2>&1)"
assert_exit_code "$?" "1" "campaign inspect fails closed on a corrupt event payload"
assert_contains "$CORRUPT_OUT" "invalid JSON payload" \
  "campaign projection names corrupt payload evidence"

LIVENESS_OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { processLiveness } = require(path.join(root, 'src', 'campaign', 'cli'));
console.log(processLiveness({
  state: 'leased',
  pid: process.pid,
  start_time: 0,
}));
console.log(processLiveness({
  state: 'leased',
}));
console.log(processLiveness({
  state: 'mystery',
}));
NODE
)"
assert_exit_code "$?" "0" "portable liveness projection process exits zero"
assert_eq "$(printf '%s\n' "$LIVENESS_OUT" | sed -n '1p')" "unknown" \
  "unverifiable live process identity fails closed as unknown"
assert_eq "$(printf '%s\n' "$LIVENESS_OUT" | sed -n '2p')" "unknown" \
  "missing leased process identity fails closed as unknown"
assert_eq "$(printf '%s\n' "$LIVENESS_OUT" | sed -n '3p')" "unknown" \
  "unknown ledger state fails closed as unknown"

ELIGIBILITY_OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const {
  campaignResumeEligibility,
} = require(path.join(root, 'src', 'campaign', 'cli'));
const state = {
  phase: 'PREPARED',
  live_lease: null,
  started_at: '2026-07-26T00:00:00.000Z',
  usage: { changed_files: 0, churn: 0 },
  limits: { max_changed_files: 4, max_churn: 8, max_wall_seconds: 120 },
};
const projection = {
  state,
  latest_lease: { state: 'dead' },
};
const code = (candidate, now = '2026-07-26T00:00:01.000Z') =>
  campaignResumeEligibility(candidate, now).reason_code || 'resumable';
console.log(code(projection));
console.log(code({ ...projection, state: { ...state, live_lease: { generation: 0 } } }));
console.log(code({ ...projection, state: { ...state, phase: 'REVIEWING' } }));
console.log(code({
  ...projection,
  state: { ...state, usage: { ...state.usage, changed_files: 4 } },
}));
console.log(code({
  ...projection,
  state: { ...state, usage: { ...state.usage, churn: 8 } },
}));
console.log(code(projection, '2026-07-26T00:02:00.000Z'));
NODE
)"
assert_exit_code "$?" "0" "campaign resume eligibility table process exits zero"
assert_eq "$(printf '%s\n' "$ELIGIBILITY_OUT" | sed -n '1p')" "resumable" \
  "eligible PREPARED campaign remains resumable"
assert_eq "$(printf '%s\n' "$ELIGIBILITY_OUT" | sed -n '2p')" \
  "campaign_state_lease_open" "open reducer mutation lease blocks resume projection"
assert_eq "$(printf '%s\n' "$ELIGIBILITY_OUT" | sed -n '3p')" \
  "campaign_resume_phase_unsupported" "unsupported reducer phase blocks resume projection"
assert_eq "$(printf '%s\n' "$ELIGIBILITY_OUT" | sed -n '4p')" \
  "campaign_file_budget_exhausted" "file cap blocks resume projection"
assert_eq "$(printf '%s\n' "$ELIGIBILITY_OUT" | sed -n '5p')" \
  "campaign_churn_budget_exhausted" "churn cap blocks resume projection"
assert_eq "$(printf '%s\n' "$ELIGIBILITY_OUT" | sed -n '6p')" \
  "campaign_wall_budget_exhausted" "wall cap blocks resume projection"

SPACE_LEDGER="$TEST_TMP/space-name-ledger.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$SPACE_LEDGER" >/dev/null
node -e "process.title = 'campaign worker'; setTimeout(() => {}, 30000)" &
SPACE_PID=$!
sleep 0.1
SPACE_LEASE="$(bash "$REPO_ROOT/scripts/run-ledger.sh" stage-acquire \
  --ledger "$SPACE_LEDGER" --run-id campaign-space --stage campaign \
  --pid "$SPACE_PID" --resources campaign:space --exclusive-live)"
assert_exit_code "$?" "0" "lease records a process whose kernel name contains spaces"
SPACE_LIVENESS="$(node - "$REPO_ROOT" "$SPACE_LEASE" <<'NODE'
const path = require('path');
const [root, raw] = process.argv.slice(2);
const { processLiveness } = require(path.join(root, 'src', 'campaign', 'cli'));
console.log(processLiveness(JSON.parse(raw)));
NODE
)"
assert_exit_code "$?" "0" "space-name liveness comparison process exits zero"
assert_eq "$SPACE_LIVENESS" "alive" \
  "shell and Node derive the same start time for a process name containing spaces"
kill "$SPACE_PID" 2>/dev/null || true
wait "$SPACE_PID" 2>/dev/null || true

LEDGER="$TEST_TMP/exclusive-ledger.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER" >/dev/null
FIRST_LEASE="$(bash "$REPO_ROOT/scripts/run-ledger.sh" stage-acquire \
  --ledger "$LEDGER" --run-id campaign-exclusive --stage campaign \
  --pid "$$" --resources campaign:exclusive --exclusive-live 2>&1)"
assert_exit_code "$?" "0" "exclusive campaign lease acquires once"
SECOND_LEASE="$(bash "$REPO_ROOT/scripts/run-ledger.sh" stage-acquire \
  --ledger "$LEDGER" --run-id campaign-exclusive --stage campaign \
  --pid "$$" --resources campaign:exclusive --exclusive-live 2>&1)"
assert_exit_code "$?" "1" "second live campaign lease is rejected"
assert_contains "$SECOND_LEASE" "already has a live lease" \
  "exclusive ledger rejection names the live lease"

# --- Controller execution discipline (frozen denominator / full-diff / budget / boundary) ---
CTRL_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const path = require('path');
const [root] = process.argv.slice(2);
const ctrl = require(path.join(root, 'src/engine/controller-execution'));
const {
  CAMPAIGN_EVENTS,
  CAMPAIGN_STATES,
  createCampaignState,
  reduceCampaignState,
  canonicalDigest,
} = require(path.join(root, 'src/engine/implementation-campaign'));
const { runCampaignComposition } = require(path.join(root, 'src/engine/campaign-composition'));

// R1 frozen denominator stable across findings/retries.
const frozen = ctrl.buildFrozenDenominator({
  projectId: 'controller-discipline',
  graphDigest: 'a'.repeat(64),
  deliverableIds: ['n1', 'n2'],
  nodeId: 'n1',
});
assert.strictEqual(frozen.deliverable_count, 2);
assert.throws(() => ctrl.assertFrozenDenominatorStable(frozen, ['n1', 'n2', 'finding-phase']),
  (e) => e.code === 'DENOMINATOR_MUTATION');
const progress = ctrl.buildProgressReceipt({
  projectId: 'controller-discipline',
  deliverableId: 'n1',
  generation: 1,
  activeProcess: { pid: process.pid },
  frozenDenominator: frozen,
  completedDeliverables: ['n1'],
  blockedReason: null,
  gateState: { full_diff_review: 'passed' },
  resourceDebtState: { blocks_dispatch: false },
});
assert.strictEqual(progress.remaining_deliverables.join(','), 'n2');
assert.match(progress.digest, /^[0-9a-f]{64}$/);

// R4 gate journal reuse + explicit invalidation.
let journal = ctrl.emptyGateJournal();
const first = ctrl.recordGateEntry(journal, {
  kind: 'full_diff_review',
  owner: 'depth-0',
  input: { base: 'b'.repeat(40), head: 'c'.repeat(40) },
  result: { success: true, verdict: 'REWORK' },
  startedAt: '2026-07-30T00:00:00.000Z',
  finishedAt: '2026-07-30T00:01:00.000Z',
});
journal = first.journal;
const reused = ctrl.recordGateEntry(journal, {
  kind: 'full_diff_review',
  owner: 'depth-0',
  input: { base: 'b'.repeat(40), head: 'c'.repeat(40) },
  result: { success: true, verdict: 'REWORK' },
  startedAt: '2026-07-30T00:02:00.000Z',
  finishedAt: '2026-07-30T00:03:00.000Z',
});
assert.strictEqual(reused.reused, true);
// Changed input without invalidateReason fails closed.
assert.throws(() => ctrl.recordGateEntry(reused.journal, {
  kind: 'full_diff_review',
  owner: 'depth-0',
  input: { base: 'b'.repeat(40), head: 'd'.repeat(40) },
  result: { success: true, verdict: 'SHIP' },
  startedAt: '2026-07-30T00:03:30.000Z',
  finishedAt: '2026-07-30T00:03:45.000Z',
}), (e) => e.code === 'GATE_INVALIDATION_REQUIRED');
const invalidated = ctrl.recordGateEntry(reused.journal, {
  kind: 'full_diff_review',
  owner: 'depth-0',
  input: { base: 'b'.repeat(40), head: 'd'.repeat(40) },
  result: { success: true, verdict: 'SHIP' },
  startedAt: '2026-07-30T00:04:00.000Z',
  finishedAt: '2026-07-30T00:05:00.000Z',
  invalidateReason: 'candidate tree changed',
});
assert.strictEqual(invalidated.reused, false);
assert.strictEqual(invalidated.journal.entries[0].invalidated, true);

// R5 joint repair budget axes independently trip awaiting_convergence.
for (const axis of ctrl.REPAIR_BUDGET_AXES) {
  if (axis === 'fresh_input_tokens') {
    const unobs = ctrl.checkJointRepairBudget(
      { ...ctrl.emptyBudgetUsage(), fresh_input_tokens: null },
      { fresh_input_tokens: 1 },
      { projectedDelta: {} },
    );
    assert.strictEqual(unobs.ok, true, 'unobserved tokens must not zero-fill');
    const obs = ctrl.checkJointRepairBudget(
      ctrl.applyBudgetUsage(ctrl.emptyBudgetUsage(), { fresh_input_tokens: 10 }),
      { fresh_input_tokens: 5 },
      { projectedDelta: {} },
    );
    assert.strictEqual(obs.status, ctrl.AWAITING_CONVERGENCE);
    assert.strictEqual(obs.allow_spend, false);
    continue;
  }
  const usage = ctrl.applyBudgetUsage(ctrl.emptyBudgetUsage(), { [axis]: 100 });
  const limits = ctrl.defaultBudgetLimits({ [axis]: 10 });
  const check = ctrl.checkJointRepairBudget(usage, limits, { projectedDelta: {} });
  assert.strictEqual(check.status, ctrl.AWAITING_CONVERGENCE, axis);
  assert.strictEqual(check.allow_spend, false, axis);
  assert.ok(check.exceeded.includes(axis), axis);
}

// R3 full-diff before repair (vertical fail still requires barrier).
// Preservation guards (green at base d14bfb68): ordered subsequence, vertical_failed
// flags, mutation kinds initial then vertical_repair, T7 gen-0 gate journal.
let fullDiffCalls = 0;
let repairCalls = 0;
const verticalReviewInputs = [];
const verticalMutationKinds = [];
let verticalController = null;
const vertical = runCampaignComposition({ maxRepairGenerations: 1, minPanelSize: 1, promptBytes: 0 }, {
  preflight: () => ({ passed: true }),
  preEffectAdmit: () => ({ ok: true }), // BL-0077: explicit
  implement: ({ kind }) => {
    verticalMutationKinds.push(kind);
    if (kind !== 'initial') repairCalls += 1;
    return {
      committed: true,
      commit: 'a'.repeat(40),
      tree_sha: kind === 'initial' ? 'b'.repeat(40) : '1'.repeat(40),
    };
  },
  scopeCheck: () => ({ passed: true }),
  verify: ({ repair_generation: gen }) => ({
    passed: gen > 0,
    receipt_digest: 'c'.repeat(64),
    reason: gen === 0 ? 'vertical fail' : null,
  }),
  review: ({ scope, vertical_failed: vf, repair_generation: gen }) => {
    if (scope === 'full_diff' || scope === undefined) {
      fullDiffCalls += 1;
      verticalReviewInputs.push({
        generation: gen,
        vertical_failed: vf === true,
      });
    }
    return {
      reviewed: true,
      review_input_mode: 'full_diff_generation',
      review_digest: gen === 0 ? 'd'.repeat(64) : 'e'.repeat(64),
      findings: '[]',
      verdict: gen === 0 ? 'REWORK' : 'SHIP-AS-IS',
    };
  },
  onControllerUpdate: (controller) => {
    verticalController = JSON.parse(JSON.stringify(controller));
  },
  adjudicate: () => ({
    registry_complete: true,
    repair_gate_passed: true,
    registry_digest: 'e'.repeat(64),
    must_fix_now: [],
    follow_up: [],
    rejected: [],
  }),
  convergence: () => ({ passed: true }),
  finalPanel: () => ({
    reviewed: true,
    verdict: 'SHIP-AS-IS',
    findings: '[]',
    review_digest: 'f'.repeat(64),
    sealed_min_panel_size: 1,
    final_panel_count: 1,
    final_panel_seat_receipts: [{
      schema_version: 1,
      artifact_type: 'implementation_campaign_final_panel_seat',
      seat_index: 1,
      runner: 'f',
      model: 'm',
      effort: 'high',
      endpoint: null,
      family: 'f',
      status: 'reviewed',
      verdict: 'SHIP-AS-IS',
      review_digest: 'f'.repeat(64),
      reason: null,
      receipt_digest: require('crypto').createHash('sha256').update('seat').digest('hex'),
    }],
  }),
});
assert.ok(fullDiffCalls >= 1, 'full-diff runs before repair on vertical fail');
assert.ok(repairCalls >= 1, 'repair still happens after full-diff');
assert.ok(vertical.trace.includes('full_diff_review'), 'trace records full_diff_review');
const subseq = ['verify', 'full_diff_review', 'scope_before_repair', 'convergence'];
let subseqFrom = 0;
for (const step of subseq) {
  const idx = vertical.trace.indexOf(step, subseqFrom);
  assert.ok(idx >= 0, `missing ${step} after ${subseqFrom} in ${vertical.trace.join(',')}`);
  subseqFrom = idx + 1;
}
const repairIdx = vertical.trace.findIndex((step, i) => i >= subseqFrom
  && (step === 'repair' || step === 'mutate' || step === 'implement'));
assert.ok(
  vertical.trace.indexOf('convergence') < (repairIdx >= 0 ? repairIdx : vertical.trace.length),
  `repair mutation must follow convergence: ${vertical.trace.join(',')}`,
);
assert.deepStrictEqual(verticalMutationKinds.slice(0, 2), ['initial', 'vertical_repair']);
const gen0Reviews = verticalReviewInputs.filter((row) => row.generation === 0);
assert.strictEqual(gen0Reviews.length, 1, JSON.stringify(verticalReviewInputs));
assert.strictEqual(gen0Reviews[0].vertical_failed, true);
const gen1Reviews = verticalReviewInputs.filter((row) => row.generation === 1);
if (gen1Reviews.length > 0) {
  assert.ok(gen1Reviews.every((row) => row.vertical_failed === false),
    JSON.stringify(gen1Reviews));
}
const t7Ctrl = vertical.controller || verticalController;
assert.ok(t7Ctrl && t7Ctrl.gate_journal, 'T7 composition controller gate_journal missing');
const t7Full = (t7Ctrl.gate_journal.entries || []).filter((entry) => entry.kind === 'full_diff_review');
assert.ok(t7Full.length >= 1);
assert.strictEqual(t7Full[0].result.success, true);
assert.strictEqual(t7Full[0].result.review_digest, 'd'.repeat(64));
assert.strictEqual(gen0Reviews[0].vertical_failed, true);

// Focused-only cannot authorize repair.
const focusedOnly = ctrl.requireFullDiffBeforeRepair({
  generation: 0,
  fullDiffBarriers: {},
  focusedOnly: true,
});
assert.strictEqual(focusedOnly.allow_repair, false);

// R7 boundary_rejected first-class + awaiting_disposition.
const boundary = ctrl.classifyBoundaryRejected({
  status: 'boundary_rejected',
  commit: '1'.repeat(40),
  error: 'boundary_rejected: changed path violates scope',
});
assert.strictEqual(boundary.status, 'boundary_rejected');
assert.strictEqual(boundary.mutation_failed, false);
assert.strictEqual(boundary.unknown_status, false);
assert.strictEqual(boundary.candidate_ref, '1'.repeat(40));

const missingDisp = ctrl.classifyMissingDisposition({
  findings: [{ id: 'F1' }],
  dispositionAuthority: null,
  findingsIdentityOk: true,
});
assert.strictEqual(missingDisp.status, ctrl.AWAITING_DISPOSITION);
assert.strictEqual(missingDisp.resumable, true);
const badFinding = ctrl.classifyMissingDisposition({
  findings: [{ id: 'F1' }],
  dispositionAuthority: null,
  findingsIdentityOk: false,
});
assert.strictEqual(badFinding.status, 'hard_fail');

// Campaign reducer: boundary_rejected preserves candidate, awaiting_disposition resumes.
const contract = {
  ticket: 'ctrl-boundary',
  profile: 'production',
  max_repair_generations: 2,
  max_wall_seconds: 3600,
  max_changed_files: 32,
  baseline_churn: 100,
  max_extra_churn: 50,
};
const digest = canonicalDigest(contract);
let state = createCampaignState({
  contract,
  contractDigest: digest,
  repoIdentity: 'git-common-dir:/tmp/ctrl',
  startedAt: '2026-07-30T00:00:00.000Z',
});
const mkEvent = (type, gen, payload, second, input, output) => ({
  schema_version: 1,
  event_type: type,
  campaign_id: state.campaign_id,
  contract_digest: digest,
  generation: gen,
  idempotency_key: `${type}-${second}`,
  input_artifact_digest: input || state.last_output_artifact_digest,
  output_artifact_digest: output || canonicalDigest({ t: type, s: second }),
  timestamp: `2026-07-30T00:00:${String(second).padStart(2, '0')}.000Z`,
  stage_identity: 'ctrl-stage',
  usage: {
    repair_generations: gen,
    elapsed_wall_seconds: second,
    changed_files: 1,
    churn: 1,
  },
  payload,
});
state = reduceCampaignState(state, mkEvent(
  CAMPAIGN_EVENTS.IMPLEMENTATION_STARTED,
  0,
  { sealed_contract: true },
  1,
  digest,
  canonicalDigest({ k: 'started' }),
));
const brDigest = '9'.repeat(64);
state = reduceCampaignState(state, mkEvent(
  CAMPAIGN_EVENTS.BOUNDARY_REJECTED,
  0,
  {
    reason: 'scope boundary',
    boundary_reason: 'changed path violates scope',
    candidate_ref: '2'.repeat(40),
    boundary_receipt_digest: brDigest,
  },
  2,
  state.last_output_artifact_digest,
  canonicalDigest({ kind: 'campaign_boundary_rejected', digest: brDigest }),
));
assert.strictEqual(state.phase, CAMPAIGN_STATES.BOUNDARY_REJECTED);
assert.strictEqual(state.boundary_rejected.candidate_ref, '2'.repeat(40));

// awaiting_disposition durable wait + resume on same work order identity.
let state2 = createCampaignState({
  contract: { ...contract, ticket: 'ctrl-disp' },
  contractDigest: canonicalDigest({ ...contract, ticket: 'ctrl-disp' }),
  repoIdentity: 'git-common-dir:/tmp/ctrl',
  startedAt: '2026-07-30T00:00:00.000Z',
});
const d2 = state2.contract_digest;
const step = (type, gen, payload, second, out) => {
  state2 = reduceCampaignState(state2, {
    schema_version: 1,
    event_type: type,
    campaign_id: state2.campaign_id,
    contract_digest: d2,
    generation: gen,
    idempotency_key: `${type}-${second}`,
    input_artifact_digest: state2.last_output_artifact_digest,
    output_artifact_digest: out,
    timestamp: `2026-07-30T00:00:${String(second).padStart(2, '0')}.000Z`,
    stage_identity: 'ctrl-stage',
    usage: {
      repair_generations: gen,
      elapsed_wall_seconds: second,
      changed_files: 0,
      churn: 0,
    },
    payload,
  });
};
step(CAMPAIGN_EVENTS.IMPLEMENTATION_STARTED, 0, { sealed_contract: true }, 1, canonicalDigest('s'));
step(CAMPAIGN_EVENTS.IMPLEMENTATION_COMPLETED, 0, {
  scope_check_passed: true,
  scope_check_digest: 'a'.repeat(64),
}, 2, canonicalDigest('c'));
step(CAMPAIGN_EVENTS.VERTICAL_VERIFIED, 0, {
  passed: true,
  evidence_digest: 'b'.repeat(64),
}, 3, canonicalDigest('v'));
step(CAMPAIGN_EVENTS.REVIEW_COMPLETED, 0, { review_digest: 'c'.repeat(64) }, 4, canonicalDigest('r'));
step(CAMPAIGN_EVENTS.AWAITING_DISPOSITION, 0, {
  reason: 'missing disposition authority',
  findings_digest: 'd'.repeat(64),
  candidate_ref: '3'.repeat(40),
}, 5, canonicalDigest('w'));
assert.strictEqual(state2.phase, CAMPAIGN_STATES.AWAITING_DISPOSITION);

// Wall-clock pause while parked: (a) a RESUMED replay observed far past the
// contract's max_wall_seconds (3600) must be accepted with the FROZEN park
// value (5), not the raw wall delta, and started_at shifts forward by the
// parked interval so accrual resumes from the frozen value once un-parked.
const preParkStartedAt = state2.started_at;
const preParkLastEventAt = state2.last_event_at;
state2 = reduceCampaignState(state2, {
  schema_version: 1,
  event_type: CAMPAIGN_EVENTS.RESUMED,
  campaign_id: state2.campaign_id,
  contract_digest: d2,
  generation: state2.generation,
  idempotency_key: 'resumed-far-past-wall',
  input_artifact_digest: state2.last_output_artifact_digest,
  output_artifact_digest: state2.last_output_artifact_digest,
  timestamp: '2026-07-30T03:00:00.000Z',
  stage_identity: 'ctrl-stage',
  usage: {
    repair_generations: state2.generation,
    elapsed_wall_seconds: 5,
    changed_files: state2.usage.changed_files,
    churn: state2.usage.churn,
  },
  payload: {},
});
assert.strictEqual(state2.phase, CAMPAIGN_STATES.AWAITING_DISPOSITION);
assert.strictEqual(state2.usage.elapsed_wall_seconds, 5);
const expectedShiftedStartedAt = new Date(
  Date.parse(preParkStartedAt)
    + (Date.parse('2026-07-30T03:00:00.000Z') - Date.parse(preParkLastEventAt)),
).toISOString();
assert.strictEqual(state2.started_at, expectedShiftedStartedAt);
assert.notStrictEqual(state2.started_at, preParkStartedAt);

// (d) negative: un-parking with the raw (unfrozen) wall value throws WALL_CLOCK_RESET.
assert.throws(() => reduceCampaignState(state2, {
  schema_version: 1,
  event_type: CAMPAIGN_EVENTS.DISPOSITION_RESUMED,
  campaign_id: state2.campaign_id,
  contract_digest: d2,
  generation: state2.generation,
  idempotency_key: 'disposition-resumed-bad',
  input_artifact_digest: state2.last_output_artifact_digest,
  output_artifact_digest: canonicalDigest('x'),
  timestamp: '2026-07-30T03:00:01.000Z',
  stage_identity: 'ctrl-stage',
  usage: {
    repair_generations: state2.generation,
    elapsed_wall_seconds: 6,
    changed_files: state2.usage.changed_files,
    churn: state2.usage.churn,
  },
  payload: {
    registry_complete: true,
    registry_digest: 'e'.repeat(64),
  },
}), (e) => e.code === 'WALL_CLOCK_RESET');

// (b) DISPOSITION_RESUMED un-parks with the frozen value (5) → ADJUDICATING.
state2 = reduceCampaignState(state2, {
  schema_version: 1,
  event_type: CAMPAIGN_EVENTS.DISPOSITION_RESUMED,
  campaign_id: state2.campaign_id,
  contract_digest: d2,
  generation: state2.generation,
  idempotency_key: 'disposition-resumed-ok',
  input_artifact_digest: state2.last_output_artifact_digest,
  output_artifact_digest: canonicalDigest('x'),
  timestamp: '2026-07-30T03:00:01.000Z',
  stage_identity: 'ctrl-stage',
  usage: {
    repair_generations: state2.generation,
    elapsed_wall_seconds: 5,
    changed_files: state2.usage.changed_files,
    churn: state2.usage.churn,
  },
  payload: {
    registry_complete: true,
    registry_digest: 'e'.repeat(64),
  },
});
assert.strictEqual(state2.phase, CAMPAIGN_STATES.ADJUDICATING);
assert.strictEqual(state2.usage.elapsed_wall_seconds, 5);

// (c') negative: after un-parking, the raw wall value measured from the ORIGINAL
// started_at (not the shifted origin) is refused — the shifted origin is the clock.
const postParkEvent = (elapsed, key) => ({
  schema_version: 1,
  event_type: CAMPAIGN_EVENTS.REPAIR_AUTHORIZED,
  campaign_id: state2.campaign_id,
  contract_digest: d2,
  generation: state2.generation + 1,
  idempotency_key: key,
  input_artifact_digest: state2.last_output_artifact_digest,
  output_artifact_digest: canonicalDigest('repair-post-park'),
  timestamp: '2026-07-30T03:00:11.000Z',
  stage_identity: 'ctrl-stage',
  usage: {
    repair_generations: state2.generation + 1,
    elapsed_wall_seconds: elapsed,
    changed_files: state2.usage.changed_files,
    churn: state2.usage.churn,
  },
  payload: {
    registry_complete: true,
    registry_digest: 'f'.repeat(64),
    repair_gate_passed: true,
    repair_gate_digest: 'a'.repeat(64),
  },
});
const rawWall = Math.floor(
  (Date.parse('2026-07-30T03:00:11.000Z') - Date.parse(preParkStartedAt)) / 1000,
);
assert.notStrictEqual(rawWall, 15);
assert.throws(() => reduceCampaignState(state2, postParkEvent(rawWall, 'repair-authorized-raw-wall')),
  (e) => e.code === 'WALL_CLOCK_RESET');

// (c) once un-parked, accrual continues from the frozen value: +10s later
// carries 5 + 10 = 15.
state2 = reduceCampaignState(state2, {
  schema_version: 1,
  event_type: CAMPAIGN_EVENTS.REPAIR_AUTHORIZED,
  campaign_id: state2.campaign_id,
  contract_digest: d2,
  generation: state2.generation + 1,
  idempotency_key: 'repair-authorized-post-park',
  input_artifact_digest: state2.last_output_artifact_digest,
  output_artifact_digest: canonicalDigest('repair-post-park'),
  timestamp: '2026-07-30T03:00:11.000Z',
  stage_identity: 'ctrl-stage',
  usage: {
    repair_generations: state2.generation + 1,
    elapsed_wall_seconds: 15,
    changed_files: state2.usage.changed_files,
    churn: state2.usage.churn,
  },
  payload: {
    registry_complete: true,
    registry_digest: 'f'.repeat(64),
    repair_gate_passed: true,
    repair_gate_digest: 'a'.repeat(64),
  },
});
assert.strictEqual(state2.phase, CAMPAIGN_STATES.REPAIRING);
assert.strictEqual(state2.usage.elapsed_wall_seconds, 15);

// Repair tickets append without successor identity.
let woCtrl = ctrl.emptyControllerState({
  frozen_denominator: frozen,
  original_dispatch_run: 'run-1',
});
woCtrl = ctrl.appendRepairTicket(woCtrl, {
  ticket_id: 'rt-1',
  generation: 1,
  finding_ids: ['F1'],
  reuse_lineage: true,
});
assert.strictEqual(woCtrl.repair_tickets.length, 1);
assert.throws(() => ctrl.appendRepairTicket(woCtrl, {
  ticket_id: 'rt-2',
  generation: 2,
  successor_work_order_id: 'wo-other',
}), (e) => e.code === 'SUCCESSOR_IDENTITY_FORBIDDEN');

// Artifact normalizer accepts reducer + controller kinds (intake/CLI projection).
const {
  normalizeCampaignArtifactReference,
  NON_SUCCESS_DURABLE_STATES,
} = require(path.join(root, 'src/engine/implementation-campaign'));
const boundaryArt = normalizeCampaignArtifactReference({
  kind: 'campaign_boundary_rejected',
  digest: brDigest,
});
assert.strictEqual(boundaryArt.kind, 'campaign_boundary_rejected');
assert.strictEqual(
  normalizeCampaignArtifactReference({
    kind: 'controller_progress_receipt',
    digest: 'a'.repeat(64),
  }).kind,
  'controller_progress_receipt',
);
assert.ok(NON_SUCCESS_DURABLE_STATES.has(CAMPAIGN_STATES.BOUNDARY_REJECTED));

// Exact RESUMED replay of boundary_rejected preserves evidence and spends no growth.
const beforeResume = { ...state };
state = reduceCampaignState(state, mkEvent(
  CAMPAIGN_EVENTS.RESUMED,
  0,
  {},
  3,
  state.last_output_artifact_digest,
  state.last_output_artifact_digest,
));
assert.strictEqual(state.phase, CAMPAIGN_STATES.BOUNDARY_REJECTED);
assert.strictEqual(state.boundary_rejected.candidate_ref, '2'.repeat(40));
assert.strictEqual(state.usage.changed_files, beforeResume.usage.changed_files);
assert.strictEqual(state.usage.churn, beforeResume.usage.churn);

// CLI resume eligibility treats durable waits as resumable with zero attempt spend.
const { campaignResumeEligibility } = require(path.join(root, 'src/campaign/cli'));
const eligibility = campaignResumeEligibility({
  state,
  latest_lease: { state: 'dead', pid: 1, start_time: 1 },
  candidate_reference: null,
  last_artifact_reference: null,
}, '2026-07-30T00:01:00.000Z');
assert.strictEqual(eligibility.status, 'resumable');

console.log(JSON.stringify({
  frozen_denominator_stable: true,
  progress_digest_valid: true,
  gate_journal_reuse: true,
  joint_budget_axes: true,
  full_diff_before_repair: true,
  boundary_rejected_first_class: true,
  awaiting_disposition_resumable: true,
  repair_ticket_append: true,
  artifact_kinds_accepted: true,
  boundary_resume_exact_replay: true,
  durable_wait_resume_eligible: true,
}));
NODE
)"
assert_exit_code "$?" "0" "controller execution discipline unit matrix exits zero"
assert_contains "$CTRL_OUT" '"frozen_denominator_stable":true' "frozen denominator stable"
assert_contains "$CTRL_OUT" '"progress_digest_valid":true' "progress receipt digest-valid"
assert_contains "$CTRL_OUT" '"gate_journal_reuse":true' "gate journal reuse/invalidation"
assert_contains "$CTRL_OUT" '"joint_budget_axes":true' "joint repair budget axes"
assert_contains "$CTRL_OUT" '"full_diff_before_repair":true' "full-diff before repair"
assert_contains "$CTRL_OUT" '"boundary_rejected_first_class":true' "boundary_rejected first-class"
assert_contains "$CTRL_OUT" '"awaiting_disposition_resumable":true' "awaiting_disposition resumable"
assert_contains "$CTRL_OUT" '"repair_ticket_append":true' "repair tickets append"
assert_contains "$CTRL_OUT" '"artifact_kinds_accepted":true' "controller artifact kinds accepted"
assert_contains "$CTRL_OUT" '"boundary_resume_exact_replay":true' "boundary_rejected exact resume"
assert_contains "$CTRL_OUT" '"durable_wait_resume_eligible":true' "durable wait resume eligible"

# Composition: identity-invalid findings hard-fail (never free-text wait).
ID_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const path = require('path');
const [root] = process.argv.slice(2);
const { runCampaignComposition } = require(path.join(root, 'src/engine/campaign-composition'));
const seat = () => {
  const { canonicalDigest } = require(path.join(root, 'src/engine/campaign-verification'));
  const s = {
    schema_version: 1,
    artifact_type: 'implementation_campaign_final_panel_seat',
    seat_index: 1,
    runner: 'f', model: 'm', effort: 'high', endpoint: null, family: 'f',
    status: 'reviewed', verdict: 'SHIP-AS-IS',
    review_digest: 'f'.repeat(64), reason: null,
  };
  s.receipt_digest = canonicalDigest(s);
  return s;
};
const result = runCampaignComposition({ maxRepairGenerations: 1, minPanelSize: 1, promptBytes: 0 }, {
  preflight: () => ({ passed: true }),
  preEffectAdmit: () => ({ ok: true }), // BL-0077: explicit
  implement: () => ({ committed: true, commit: 'a'.repeat(40), tree_sha: 'b'.repeat(40) }),
  scopeCheck: () => ({ passed: true }),
  verify: () => ({ passed: true, receipt_digest: 'c'.repeat(64) }),
  review: () => ({
    reviewed: true,
    review_input_mode: 'full_diff_generation',
    review_digest: 'd'.repeat(64),
    findings: JSON.stringify([{ finding_id: 'F1', claim: 'x', severity: '🟠', source: 't' }]),
    verdict: 'REWORK',
  }),
  adjudicate: () => ({
    registry_complete: false,
    repair_gate_passed: false,
    reason: 'disposition authority identity mismatch',
    error_code: 'INVALID_FINDING_IDENTITY',
    must_fix_now: [],
    follow_up: [],
    rejected: [],
  }),
  convergence: () => ({ passed: true }),
  finalPanel: () => ({
    reviewed: true,
    verdict: 'SHIP-AS-IS',
    findings: '[]',
    review_digest: 'f'.repeat(64),
    sealed_min_panel_size: 1,
    final_panel_count: 1,
    final_panel_seat_receipts: [seat()],
  }),
});
assert.strictEqual(result.status, 'blocked');
assert.notStrictEqual(result.status, 'awaiting_disposition');
assert.strictEqual(result.resumable, false);
assert.strictEqual(result.code, 'INVALID_FINDING_IDENTITY');
console.log(JSON.stringify({ identity_invalid_hard_fail: true }));
NODE
)"
assert_exit_code "$?" "0" "identity-invalid composition hard-fail exits zero"
assert_contains "$ID_OUT" '"identity_invalid_hard_fail":true' "identity-invalid findings hard-fail"

# Work Order controller digest binding + over-budget composition zero implement calls.
BUDGET_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const [root] = process.argv.slice(2);
const wo = require(path.join(root, 'src/engine/work-order'));
const ctrl = require(path.join(root, 'src/engine/controller-execution'));
const { runCampaignComposition } = require(path.join(root, 'src/engine/campaign-composition'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-ctrl-'));
execFileSync('git', ['-C', dir, 'init', '-q']);
const common = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();

const legacy = wo.buildWorkOrder({
  root_run_id: 'root-legacy',
  graph_node: 'n1',
  attempt: 1,
  next_action: 'dispatch',
  owner: wo.captureProcessIdentity(process.pid),
});
assert.ok(legacy.digest);
assert.strictEqual(legacy.controller, undefined);

const frozen = ctrl.buildFrozenDenominator({
  projectId: 'p',
  graphDigest: 'a'.repeat(64),
  deliverableIds: ['n1'],
});
const controller = ctrl.emptyControllerState({
  frozen_denominator: frozen,
  repair_budget_limits: ctrl.defaultBudgetLimits({ model_calls: 0 }),
  repair_budget_usage: ctrl.emptyBudgetUsage(),
});
const written = wo.createOrUpdateWorkOrder(common, {
  root_run_id: 'root-ctrl',
  graph_node: 'n1',
  attempt: 1,
  next_action: 'dispatch',
  controller,
}, { bindArtifacts: false, updateLifecycle: false });
assert.strictEqual(written.status, 'written');
const live = JSON.parse(fs.readFileSync(written.path, 'utf8'));
assert.ok(live.controller);
assert.ok(live.controller.controller_digest);
live.controller.repair_budget_usage.model_calls = 99;
fs.writeFileSync(written.path, `${JSON.stringify(live, null, 2)}\n`);
const listed = wo.listWorkOrders(common, 'root-ctrl');
assert.ok(listed.some((e) => e.error && (
  e.error.reason_code === 'controller_digest_mismatch'
  || e.error.reason_code === 'work_order_digest_mismatch'
)));

let implementCalls = 0;
const over = runCampaignComposition({
  promptBytes: 0,
  maxRepairGenerations: 2,
  minPanelSize: 1,
  controller: ctrl.emptyControllerState({
    frozen_denominator: frozen,
    repair_budget_limits: ctrl.defaultBudgetLimits({ model_calls: 0 }),
    repair_budget_usage: { ...ctrl.emptyBudgetUsage(), model_calls: 1 },
  }),
  includeControllerMeta: true,
}, {
  preflight: () => ({ passed: true }),
  preEffectAdmit: () => ({ ok: true }), // BL-0077: explicit
  implement: () => {
    implementCalls += 1;
    return { committed: true, commit: 'a'.repeat(40), tree_sha: 'b'.repeat(40) };
  },
  scopeCheck: () => ({ passed: true }),
  verify: () => ({ passed: true, receipt_digest: 'c'.repeat(64) }),
  review: () => ({
    reviewed: true, review_input_mode: 'full_diff_generation',
    review_digest: 'd'.repeat(64), findings: '[]', verdict: 'SHIP-AS-IS',
  }),
  adjudicate: () => ({
    registry_complete: true, repair_gate_passed: true, registry_digest: 'e'.repeat(64),
    must_fix_now: [], follow_up: [], rejected: [],
  }),
  convergence: () => ({ passed: true }),
  finalPanel: () => {
    const { canonicalDigest } = require(path.join(root, 'src/engine/campaign-verification'));
    const s = {
      schema_version: 1, artifact_type: 'implementation_campaign_final_panel_seat',
      seat_index: 1, runner: 'f', model: 'm', effort: 'high', endpoint: null, family: 'f',
      status: 'reviewed', verdict: 'SHIP-AS-IS', review_digest: 'f'.repeat(64), reason: null,
    };
    s.receipt_digest = canonicalDigest(s);
    return {
      reviewed: true, verdict: 'SHIP-AS-IS', findings: '[]',
      review_digest: 'f'.repeat(64), sealed_min_panel_size: 1, final_panel_count: 1,
      final_panel_seat_receipts: [s],
    };
  },
});
assert.strictEqual(implementCalls, 0);
assert.strictEqual(over.status, 'awaiting_convergence_adjudication');
assert.strictEqual(over.awaiting_convergence_adjudication, true);
assert.ok(over.controller);
console.log(JSON.stringify({
  wo_controller_digest_bound: true,
  over_budget_zero_implement: true,
}));
NODE
)"
assert_exit_code "$?" "0" "controller WO digest + over-budget zero implement exits zero"
assert_contains "$BUDGET_OUT" '"wo_controller_digest_bound":true' "WO controller digest bound"
assert_contains "$BUDGET_OUT" '"over_budget_zero_implement":true' "over-budget zero implement"

# Awaiting-disposition resume: only adjudication; zero implement/verify/review.
DISP_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const path = require('path');
const [root] = process.argv.slice(2);
const { runCampaignComposition } = require(path.join(root, 'src/engine/campaign-composition'));
const ctrl = require(path.join(root, 'src/engine/controller-execution'));
const { canonicalDigest } = require(path.join(root, 'src/engine/campaign-verification'));
const frozen = ctrl.buildFrozenDenominator({
  projectId: 'disp',
  graphDigest: 'a'.repeat(64),
  deliverableIds: ['n1', 'n2'],
});
const candidate = {
  committed: true,
  commit: 'b'.repeat(40),
  tree_sha: 'c'.repeat(40),
};
const review = {
  reviewed: true,
  review_input_mode: 'full_diff_generation',
  review_digest: 'd'.repeat(64),
  findings: JSON.stringify([{ finding_id: 'F1', claim: 'x', severity: '🟠', source: 't' }]),
  verdict: 'REWORK',
};
const verification = { passed: true, receipt_digest: 'e'.repeat(64) };
const rejectedFinding = {
  id: 'F1',
  claim: 'x',
  severity: '🟠',
  source: 't',
  evidence: {
    digest: '2'.repeat(64),
    classification: 'refuted',
  },
  adjudication_authority: {
    authority: 'depth-0',
    actor_id: 'fixture-depth-0',
    review_digest: review.review_digest,
  },
};
let implementCalls = 0;
let verifyCalls = 0;
let reviewCalls = 0;
let adjudicateCalls = 0;
const events = [];
const seat = () => {
  const s = {
    schema_version: 1,
    artifact_type: 'implementation_campaign_final_panel_seat',
    seat_index: 1,
    runner: 'f', model: 'm', effort: 'high', endpoint: null, family: 'f',
    status: 'reviewed', verdict: 'SHIP-AS-IS', review_digest: 'f'.repeat(64), reason: null,
  };
  s.receipt_digest = canonicalDigest(s);
  return s;
};
const result = runCampaignComposition({
  maxRepairGenerations: 1,
  minPanelSize: 1,
  promptBytes: 0,
  controller: ctrl.emptyControllerState({ frozen_denominator: frozen }),
  frozenDenominator: frozen,
  includeControllerMeta: true,
  resume: {
    phase: 'awaiting_disposition',
    repair_generation: 0,
    candidate,
    verification,
    review,
    findings: [rejectedFinding],
    full_diff_barriers: {
      0: { success: true, review_digest: 'd'.repeat(64), candidate_ref: candidate.commit },
    },
  },
}, {
  onCampaignEvent: (e) => { events.push(e.event_type); },
  preflight: () => ({ passed: true }),
  preEffectAdmit: () => ({ ok: true }), // BL-0077: explicit
  implement: () => {
    implementCalls += 1;
    return { committed: true, commit: candidate.commit, tree_sha: candidate.tree_sha };
  },
  scopeCheck: () => ({ passed: true }),
  verify: () => {
    verifyCalls += 1;
    return verification;
  },
  review: () => {
    reviewCalls += 1;
    return review;
  },
  adjudicate: () => {
    adjudicateCalls += 1;
    return {
      registry_complete: true,
      repair_gate_passed: true,
      registry_digest: '1'.repeat(64),
      must_fix_now: [],
      follow_up: [],
      rejected: [rejectedFinding],
    };
  },
  convergence: () => ({ passed: true }),
  finalPanel: () => ({
    reviewed: true,
    verdict: 'SHIP-AS-IS',
    findings: '[]',
    review_digest: 'f'.repeat(64),
    sealed_min_panel_size: 1,
    final_panel_count: 1,
    final_panel_seat_receipts: [seat()],
  }),
});
assert.strictEqual(implementCalls, 0, 'disposition resume must not re-implement');
assert.strictEqual(verifyCalls, 0, 'disposition resume must not re-verify');
assert.strictEqual(reviewCalls, 0, 'disposition resume must not re-review');
assert.ok(adjudicateCalls >= 1, 'disposition resume must adjudicate');
assert.ok(events.includes('DISPOSITION_RESUMED'), `events=${events.join(',')}`);
assert.strictEqual(result.status, 'ready', JSON.stringify(result));
assert.ok(result.trace && result.trace.includes('resume_disposition_only'));
console.log(JSON.stringify({
  disposition_resume_zero_impl: true,
  disposition_resume_zero_verify: true,
  disposition_resume_zero_review: true,
  disposition_event_emitted: true,
}));
NODE
)"
assert_exit_code "$?" "0" "disposition-only resume matrix exits zero"
assert_contains "$DISP_OUT" '"disposition_resume_zero_impl":true' "disposition resume zero implement"
assert_contains "$DISP_OUT" '"disposition_resume_zero_verify":true' "disposition resume zero verify"
assert_contains "$DISP_OUT" '"disposition_resume_zero_review":true' "disposition resume zero review"
assert_contains "$DISP_OUT" '"disposition_event_emitted":true' "DISPOSITION_RESUMED emitted"


# --- Lease-fenced bridge events must carry the live lease identity ------------
# Regression: the composition-event bridge (autopilot-engine.js onCampaignEvent)
# synthesized `controller-<event>:<gen>` stage identities for EVERY event, so a
# real boundary rejection during IMPLEMENTING was rejected LEASE_FENCED and the
# journal stranded at IMPLEMENTING with the mutation lease held.
LEASE_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const path = require('path');
const root = process.argv[2];
const {
  CAMPAIGN_EVENTS: E,
  CAMPAIGN_STATES: S,
  CampaignStateError,
  campaignIdFor,
  canonicalDigest,
  createCampaignState,
  reduceCampaignState,
  replayCampaignEvents,
  resolveCampaignEventLeaseIdentity,
} = require(path.join(root, 'src', 'engine'));

const D = 'a'.repeat(64);
const REPO = 'git-common-dir:/fixture';
const STARTED = '2026-08-30T00:00:00.000Z';
const contract = {
  ticket: 'lease-fence',
  profile: 'poc',
  max_repair_generations: 2,
  max_wall_seconds: 120,
  max_changed_files: 4,
  baseline_churn: 10,
  max_extra_churn: 5,
};
const campaignId = campaignIdFor(REPO, contract.ticket, D);
const prepared = () => createCampaignState({
  contract,
  contractDigest: D,
  repoIdentity: REPO,
  startedAt: STARTED,
});
function mkEvent(o) {
  return {
    schema_version: 1,
    event_type: o.type,
    campaign_id: campaignId,
    contract_digest: D,
    generation: o.generation,
    idempotency_key: o.key,
    input_artifact_digest: o.input,
    output_artifact_digest: o.output,
    timestamp: new Date(Date.parse(STARTED) + o.seconds * 1000).toISOString(),
    stage_identity: o.stage,
    usage: {
      repair_generations: o.generation,
      elapsed_wall_seconds: o.seconds,
      changed_files: 0,
      churn: 0,
    },
    payload: o.payload,
  };
}
function expectCode(code, fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof CampaignStateError, String(error));
    assert.strictEqual(error.code, code, `expected ${code}, got ${error.code}`);
    return;
  }
  assert.fail(`expected ${code}`);
}

// Producer shape: autopilot-engine.js records mutation start as
// `campaign-mutation:${repairGeneration}` — this is the real journal's first row.
const IMPL_STARTED = mkEvent({
  type: E.IMPLEMENTATION_STARTED,
  generation: 0,
  stage: 'campaign-mutation:0',
  key: 'impl-started-0',
  input: D,
  output: 'b'.repeat(64),
  seconds: 1,
  payload: { sealed_contract: true },
});
const implementing = reduceCampaignState(prepared(), IMPL_STARTED);
assert.strictEqual(implementing.phase, S.IMPLEMENTING);
assert.strictEqual(implementing.live_lease.stage_identity, 'campaign-mutation:0');

// The bridge's pre-fix fallback identity, kept verbatim as the reverse pin.
const synthesized = (type) => `controller-${String(type).toLowerCase()}:0`;

// (a) IMPLEMENTING + boundary rejection.
const boundaryReceipt = 'c'.repeat(64);
const boundaryPayload = {
  reason: 'implementer commit touched an unauthorized output path',
  boundary_reason: 'unauthorized output path',
  candidate_ref: 'd'.repeat(40),
  boundary_receipt_digest: boundaryReceipt,
};
const boundaryOutput = canonicalDigest({
  kind: 'campaign_boundary_rejected',
  digest: boundaryReceipt,
});
const boundaryIdentity = resolveCampaignEventLeaseIdentity(
  implementing,
  E.BOUNDARY_REJECTED,
  { generation: 0, stageIdentity: synthesized(E.BOUNDARY_REJECTED) },
);
assert.strictEqual(boundaryIdentity.lease_bound, true);
assert.strictEqual(boundaryIdentity.stage_identity, 'campaign-mutation:0');
assert.strictEqual(boundaryIdentity.generation, 0);
const BOUNDARY = mkEvent({
  type: E.BOUNDARY_REJECTED,
  generation: boundaryIdentity.generation,
  stage: boundaryIdentity.stage_identity,
  key: 'boundary-0',
  input: implementing.last_output_artifact_digest,
  output: boundaryOutput,
  seconds: 2,
  payload: boundaryPayload,
});
const rejectedState = reduceCampaignState(implementing, BOUNDARY);
assert.strictEqual(rejectedState.phase, S.BOUNDARY_REJECTED);
assert.strictEqual(rejectedState.live_lease, null);
assert.strictEqual(rejectedState.boundary_rejected.candidate_ref, boundaryPayload.candidate_ref);

// Reverse pin: the synthesized controller identity is still fenced — the fence
// was not weakened, the emitter was corrected.
expectCode('LEASE_FENCED', () => reduceCampaignState(implementing, mkEvent({
  type: E.BOUNDARY_REJECTED,
  generation: 0,
  stage: synthesized(E.BOUNDARY_REJECTED),
  key: 'boundary-synth',
  input: implementing.last_output_artifact_digest,
  output: boundaryOutput,
  seconds: 2,
  payload: boundaryPayload,
})));

// (b) Same for AWAITING_CONVERGENCE declared while the mutation lease is live.
const convergencePayload = {
  reason: 'joint repair budget exhausted mid-mutation',
  exceeded_axes: ['model_calls'],
  budget_receipt_digest: 'e'.repeat(64),
};
const convergenceIdentity = resolveCampaignEventLeaseIdentity(
  implementing,
  E.AWAITING_CONVERGENCE,
  { generation: 0, stageIdentity: synthesized(E.AWAITING_CONVERGENCE) },
);
assert.strictEqual(convergenceIdentity.lease_bound, true);
assert.strictEqual(convergenceIdentity.stage_identity, 'campaign-mutation:0');
const convergedState = reduceCampaignState(implementing, mkEvent({
  type: E.AWAITING_CONVERGENCE,
  generation: convergenceIdentity.generation,
  stage: convergenceIdentity.stage_identity,
  key: 'converge-0',
  input: implementing.last_output_artifact_digest,
  output: 'f'.repeat(64),
  seconds: 3,
  payload: convergencePayload,
}));
assert.strictEqual(convergedState.phase, S.AWAITING_CONVERGENCE_ADJUDICATION);
assert.strictEqual(convergedState.live_lease, null);
expectCode('LEASE_FENCED', () => reduceCampaignState(implementing, mkEvent({
  type: E.AWAITING_CONVERGENCE,
  generation: 0,
  stage: synthesized(E.AWAITING_CONVERGENCE),
  key: 'converge-synth',
  input: implementing.last_output_artifact_digest,
  output: 'f'.repeat(64),
  seconds: 3,
  payload: convergencePayload,
})));

// Unchanged: with no live lease the wait keeps its own (non-lease) identity.
const leaseless = resolveCampaignEventLeaseIdentity(
  prepared(),
  E.AWAITING_CONVERGENCE,
  { generation: 0, stageIdentity: synthesized(E.AWAITING_CONVERGENCE) },
);
assert.strictEqual(leaseless.lease_bound, false);
assert.strictEqual(leaseless.stage_identity, synthesized(E.AWAITING_CONVERGENCE));
const leaselessState = reduceCampaignState(prepared(), mkEvent({
  type: E.AWAITING_CONVERGENCE,
  generation: 0,
  stage: leaseless.stage_identity,
  key: 'converge-leaseless',
  input: D,
  output: 'f'.repeat(64),
  seconds: 4,
  payload: convergencePayload,
}));
assert.strictEqual(leaselessState.phase, S.AWAITING_CONVERGENCE_ADJUDICATION);
assert.strictEqual(leaselessState.live_lease, null);

// Non-lease-bound events are never re-stamped with the lease identity.
const dispositionIdentity = resolveCampaignEventLeaseIdentity(
  implementing,
  E.AWAITING_DISPOSITION,
  { generation: 0, stageIdentity: synthesized(E.AWAITING_DISPOSITION) },
);
assert.strictEqual(dispositionIdentity.lease_bound, false);
assert.strictEqual(dispositionIdentity.stage_identity, synthesized(E.AWAITING_DISPOSITION));

// (c) Replay of the exact real journal shape: one implementation_started at
// generation 0 / stage campaign-mutation:0, then the boundary rejection.
const replayed = replayCampaignEvents(prepared(), [IMPL_STARTED, BOUNDARY]);
assert.strictEqual(replayed.phase, S.BOUNDARY_REJECTED);
assert.strictEqual(replayed.live_lease, null);
assert.strictEqual(replayed.event_count, 2);
assert.strictEqual(BOUNDARY.stage_identity, IMPL_STARTED.stage_identity);

console.log(JSON.stringify({
  boundary_reduces_from_implementing: true,
  boundary_releases_lease: true,
  boundary_synthesized_identity_still_fenced: true,
  convergence_reduces_with_live_lease: true,
  convergence_releases_lease: true,
  convergence_synthesized_identity_still_fenced: true,
  leaseless_convergence_unchanged: true,
  non_lease_event_identity_unchanged: true,
  real_journal_replay_boundary_rejected: true,
}));
NODE
)"
assert_exit_code "$?" "0" "lease-bound campaign event identity suite exits zero"
assert_contains "$LEASE_OUT" '"boundary_reduces_from_implementing":true' "IMPLEMENTING boundary reduces"
assert_contains "$LEASE_OUT" '"boundary_releases_lease":true' "boundary releases the mutation lease"
assert_contains "$LEASE_OUT" '"boundary_synthesized_identity_still_fenced":true' "requireLease not weakened"
assert_contains "$LEASE_OUT" '"convergence_reduces_with_live_lease":true' "convergence wait under live lease"
assert_contains "$LEASE_OUT" '"convergence_releases_lease":true' "convergence releases the lease"
assert_contains "$LEASE_OUT" '"convergence_synthesized_identity_still_fenced":true' "convergence fence intact"
assert_contains "$LEASE_OUT" '"leaseless_convergence_unchanged":true' "leaseless convergence unchanged"
assert_contains "$LEASE_OUT" '"non_lease_event_identity_unchanged":true' "non-lease events keep identity"
assert_contains "$LEASE_OUT" '"real_journal_replay_boundary_rejected":true' "real journal replay lands BOUNDARY_REJECTED"

# Wiring: the production bridge must consume the resolver (a resolver whose only
# caller is this test would prove nothing — references/evidence-discipline.md §1).
BRIDGE_SRC="$(sed -n '/onCampaignEvent: ({/,/^      preEffectAdmit/p' \
  "$REPO_ROOT/src/engine/autopilot-engine.js")"
assert_contains "$BRIDGE_SRC" "resolveCampaignEventLeaseIdentity(" "bridge calls the lease resolver"
assert_contains "$BRIDGE_SRC" "stageIdentity: identity.stage_identity" "bridge emits the resolved identity"

# Controller durable phase must never advance past a reducer the journal rejected.
ORDER_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const path = require('path');
const root = process.argv[2];
const { runCampaignComposition } = require(path.join(root, 'src/engine/campaign-composition'));
const ctrl = require(path.join(root, 'src/engine/controller-execution'));

// A frozen denominator is required for appendRoundProgress to actually persist a
// progress receipt — without it the phase write is a no-op and the ordering
// defect is invisible (references/evidence-discipline.md §13, production shape).
const frozenDenominator = ctrl.buildFrozenDenominator({
  projectId: 'lease-fence',
  graphDigest: 'a'.repeat(64),
  deliverableIds: ['n1'],
});

function run(onCampaignEvent, order) {
  return runCampaignComposition({
    maxRepairGenerations: 1,
    minPanelSize: 1,
    promptBytes: 0,
    frozenDenominator,
  }, {
    preflight: () => ({ passed: true }),
    preEffectAdmit: () => ({ ok: true }), // BL-0077: explicit
    implement: () => ({
      status: 'boundary_rejected',
      commit: 'a'.repeat(40),
      error: 'unauthorized output path',
    }),
    scopeCheck: () => ({ passed: true }),
    verify: () => ({ passed: true, receipt_digest: 'c'.repeat(64) }),
    review: () => ({
      reviewed: true,
      review_input_mode: 'full_diff_generation',
      review_digest: 'd'.repeat(64),
      findings: '[]',
      verdict: 'SHIP-AS-IS',
    }),
    adjudicate: () => ({
      registry_complete: true,
      repair_gate_passed: true,
      registry_digest: '1'.repeat(64),
      must_fix_now: [],
      follow_up: [],
      rejected: [],
    }),
    convergence: () => ({ passed: true }),
    finalPanel: () => ({ reviewed: true, verdict: 'SHIP-AS-IS', findings: '[]' }),
    onControllerUpdate: (c) => order.push(`controller:${c.phase}`),
    onCampaignEvent,
  });
}

// Reducer rejects the boundary event: nothing downstream may advance.
const rejectedOrder = [];
let rejectedThrew = false;
try {
  run(() => {
    rejectedOrder.push('event:BOUNDARY_REJECTED');
    const err = new Error('mutation writer does not own the durable campaign lease');
    err.code = 'LEASE_FENCED';
    throw err;
  }, rejectedOrder);
} catch (error) {
  rejectedThrew = true;
}
assert.ok(rejectedOrder.includes('event:BOUNDARY_REJECTED'), rejectedOrder.join(','));
assert.ok(
  !rejectedOrder.includes('controller:boundary_rejected'),
  `controller advanced past a rejected reducer event: ${rejectedOrder.join(',')}`,
);

// Accepted: the journal event is emitted BEFORE the controller phase advances.
const acceptedOrder = [];
run(() => { acceptedOrder.push('event:BOUNDARY_REJECTED'); }, acceptedOrder);
const eventAt = acceptedOrder.indexOf('event:BOUNDARY_REJECTED');
const controllerAt = acceptedOrder.indexOf('controller:boundary_rejected');
assert.ok(eventAt >= 0 && controllerAt >= 0, acceptedOrder.join(','));
assert.ok(eventAt < controllerAt, `order=${acceptedOrder.join(',')}`);

console.log(JSON.stringify({
  boundary_reject_stops_controller_advance: true,
  boundary_reject_threw: rejectedThrew,
  boundary_journal_precedes_controller: true,
}));
NODE
)"
assert_exit_code "$?" "0" "controller/journal ordering suite exits zero"
assert_contains "$ORDER_OUT" '"boundary_reject_stops_controller_advance":true' "rejected event does not advance controller"
assert_contains "$ORDER_OUT" '"boundary_journal_precedes_controller":true' "journal event precedes controller phase"

# Repository facts are re-derived BEFORE the Mission claim (RED at base 9d957fd2: both
# rejections below reached the claim adapter — dirty tree and a required path absent at base
# used to be found only by dispatch-hetero's contract checker, after the grant was consumed).
REPO_FACTS_OUT="$(node - "$REPO_ROOT" "$TEST_TMP" <<'NODE'
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const root = process.argv[2];
const tmp = fs.mkdtempSync(path.join(process.argv[3], 'repo-facts-'));
const { runCampaignIntake } = require(path.join(root, 'src', 'engine'));

const git = (args) => execFileSync('git', ['-C', tmp, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
git(['init', '-q']);
git(['config', 'user.email', 't@t']);
git(['config', 'user.name', 't']);
fs.writeFileSync(path.join(tmp, 'present.txt'), 'x\n');
git(['add', 'present.txt']);
git(['commit', '-q', '-m', 'base']);
const base = git(['rev-parse', 'HEAD']);

function contract(requiredPaths) {
  const file = path.join(tmp, `..`, `campaign-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify({
    schema_version: 1, base_sha: base, strict_dispatch: { required_paths: requiredPaths },
  }));
  return file;
}
function spies() {
  const counts = { missionClaim: 0, claimGeneration: 0 };
  return {
    counts,
    adapters: {
      now: () => '2026-07-26T00:00:00.000Z',
      missionClaim() { counts.missionClaim += 1; return { owner: 'mission', status: 'claimed', claim_id: 'must-not-run' }; },
      releaseMission() { return { owner: 'mission_release', status: 'released' }; },
      claimGeneration() { counts.claimGeneration += 1; return { owner: 'campaign_generation', status: 'claimed', generation: 1, nonce: 'n' }; },
    },
  };
}
const roster = {
  reviewer_engine: 'fixture-reviewer', reviewer_effort: 'high', reviewer_runner: 'fixture',
  implementer_engine: 'fixture-implementer', implementer_effort: 'high', implementer_runner: 'fixture',
};

// (1) required path absent at base → refused before any claim.
const missing = spies();
const missingResult = runCampaignIntake({ repo: tmp, roster, contractPath: contract(['present.txt', 'not-yet.js']) }, missing.adapters);
assert.strictEqual(missingResult.status, 'blocked');
assert.strictEqual(missingResult.rejection.code, 'campaign_repo_precondition_failed');
assert.match(missingResult.rejection.reason, /required path not-yet\.js not present at base/);
assert.strictEqual(missingResult.pre_spend_no_effect_receipt, null);
assert.deepStrictEqual(missingResult.steps, [missingResult.rejection]);
assert.strictEqual(missing.counts.missionClaim, 0);
assert.strictEqual(missing.counts.claimGeneration, 0);

// (2) dirty tree → refused before any claim.
fs.writeFileSync(path.join(tmp, 'scratch.txt'), 'dirty\n');
const dirty = spies();
const dirtyResult = runCampaignIntake({ repo: tmp, roster, contractPath: contract(['present.txt']) }, dirty.adapters);
assert.strictEqual(dirtyResult.status, 'blocked');
assert.strictEqual(dirtyResult.rejection.code, 'campaign_repo_precondition_failed'); // (preservation, green at base)
// RED at base fe225ff5: dirty: repository has uncommitted changes
assert.match(dirtyResult.rejection.reason, /dirty: repository has uncommitted changes \(commit them, or pass a clean checkout\/worktree as --cwd\)$/);
assert.strictEqual(dirty.counts.missionClaim, 0);
assert.strictEqual(dirty.counts.claimGeneration, 0);
fs.unlinkSync(path.join(tmp, 'scratch.txt'));

// (3) preservation guard (green at base): clean tree, paths present → the claim adapter is reached.
const clean = spies();
runCampaignIntake({ repo: tmp, roster, contractPath: contract(['present.txt']) }, clean.adapters);
assert.ok((clean.counts.missionClaim + clean.counts.claimGeneration) >= 1);

console.log('repo-facts-intake assertions passed');
NODE
)"
assert_contains "$REPO_FACTS_OUT" "repo-facts-intake assertions passed" \
  "campaign intake refuses dirty tree / missing required path before claim"

PANEL_INTAKE_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const path = require('path');
const root = process.argv[2];
const { runCampaignIntake } = require(path.join(root, 'src', 'engine'));

const unadmittedSeat = {
  role: 'qc',
  runner: 'cc-shim',
  model: 'glm-unadmitted',
  effort: 'high',
  endpoint: null,
  family: 'other',
};
const admittedIncumbent = {
  role: 'qc',
  runner: 'cc-shim',
  model: 'fixture-reviewer',
  effort: 'high',
  endpoint: null,
  family: 'fixture',
};
const roster = {
  reviewer_engine: 'fixture-reviewer',
  reviewer_effort: 'high',
  reviewer_runner: 'cc-shim',
  reviewer_qualified: true,
  min_panel_size: 1,
  qc_panel_seats_complete: true,
  qc_panel_seats: [admittedIncumbent, unadmittedSeat],
  implementer_engine: 'fixture-implementer',
  implementer_effort: 'high',
  implementer_runner: 'fixture',
};

function spies() {
  const counts = { missionClaim: 0, claimGeneration: 0 };
  return {
    counts,
    adapters: {
      now: () => '2026-07-26T00:00:00.000Z',
      missionClaim() {
        counts.missionClaim += 1;
        return { owner: 'mission', status: 'claimed', claim_id: 'must-not-run' };
      },
      releaseMission() {
        return { owner: 'mission_release', status: 'released' };
      },
      claimGeneration() {
        counts.claimGeneration += 1;
        return { owner: 'campaign_generation', status: 'claimed', generation: 1, nonce: 'n' };
      },
    },
  };
}

const blocked = spies();
const result = runCampaignIntake({ repo: process.cwd(), roster }, blocked.adapters);
assert.strictEqual(result.status, 'blocked');
assert.strictEqual(result.rejection.code, 'final_panel_seat_unqualified');
assert.strictEqual(result.pre_spend_no_effect_receipt, null);
assert.deepStrictEqual(result.steps, [result.rejection]);
assert.match(result.rejection.reason, /qc_panel\[1\]/);
assert.match(result.rejection.reason, /pin-seat --role qc_panel/);
assert.strictEqual(blocked.counts.missionClaim, 0);
assert.strictEqual(blocked.counts.claimGeneration, 0);

const happy = spies();
const admitted = runCampaignIntake({
  repo: process.cwd(),
  roster: { ...roster, override_admitted_seats: ['qc_panel[1]'] },
}, happy.adapters);
assert.ok((happy.counts.missionClaim + happy.counts.claimGeneration) >= 1);

const incomplete = spies();
const incompleteResult = runCampaignIntake({
  repo: process.cwd(),
  roster: { ...roster, qc_panel_seats_complete: false },
}, incomplete.adapters);
assert.strictEqual(incompleteResult.status, 'blocked');
assert.strictEqual(incompleteResult.rejection.code, 'final_panel_seat_unqualified');
assert.strictEqual(incomplete.counts.missionClaim, 0);
assert.strictEqual(incomplete.counts.claimGeneration, 0);

console.log('final-panel-intake assertions passed');
NODE
)"
assert_contains "$PANEL_INTAKE_OUT" "final-panel-intake assertions passed" \
  "campaign intake refuses unadmitted qc seats before claim"

# RED at base 9b049c00: qualified gpt-5.6-sol/codex admitted past qc; spies
#   {"status":"blocked","code":"invalid_mission_claim","missionClaim":1,"claimGeneration":0}
# RED at base 9b049c00: unqualified codex → final_panel_seat_unqualified
#   "qc_panel[0] gpt-5.6-sol/codex@@none; record a standing pin: ..."
# RED at base 9b049c00: override_admitted / standing-pin (override_admitted_seats, no
#   ladder) still admitted past qc (missionClaim 1).
# preservation (green at base): GLM-5.2/cc-shim and claude-native admitted past qc.
BLIND_INTAKE_OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = process.argv[2];
const { runCampaignIntake } = require(path.join(root, 'src', 'engine'));

function spies() {
  const counts = { missionClaim: 0, claimGeneration: 0 };
  return {
    counts,
    adapters: {
      now: () => '2026-07-26T00:00:00.000Z',
      missionClaim() {
        counts.missionClaim += 1;
        return { owner: 'mission', status: 'claimed', claim_id: 'must-not-run' };
      },
      releaseMission() {
        return { owner: 'mission_release', status: 'released' };
      },
      claimGeneration() {
        counts.claimGeneration += 1;
        return { owner: 'campaign_generation', status: 'claimed', generation: 1, nonce: 'n' };
      },
    },
  };
}

function baseRoster(seats, extra) {
  return {
    reviewer_engine: 'fixture-reviewer',
    reviewer_effort: 'high',
    reviewer_runner: 'cc-shim',
    reviewer_qualified: true,
    min_panel_size: 1,
    qc_panel_seats_complete: true,
    qc_panel_seats: seats,
    implementer_engine: 'fixture-implementer',
    implementer_effort: 'high',
    implementer_runner: 'fixture',
    ...extra,
  };
}

const grokNone = {
  role: 'qc', runner: 'grok', model: 'grok-4.5', effort: 'high', endpoint: null, family: 'xai',
};
const grokEp = {
  role: 'qc', runner: 'grok', model: 'grok-4.5', effort: 'high', endpoint: 'xai', family: 'xai',
};
const ccSeat = {
  role: 'qc', runner: 'cc-shim', model: 'GLM-5.2', effort: 'high', endpoint: null, family: 'other',
};
const cursorSeat = {
  role: 'qc', runner: 'cursor', model: 'cursor-grok-4.6-low', effort: 'high', endpoint: null, family: 'cursor',
};
const nativeSeat = {
  role: 'qc', runner: 'claude-native', model: 'claude-opus', effort: 'high', endpoint: null, family: 'anthropic',
};
// Phase 4 (final-panel isolation): kimi is cleanroom tier (covered by final-panel-kimi-agy-intake.test.sh)
// and opencode joined the packet tier in d78630000 (BL-0204), so the still-`none` runner here is copilot.
const kimiSeat = {
  role: 'qc', runner: 'copilot', model: 'copilot/fixture', effort: 'high', endpoint: null, family: 'copilot',
};
const opencodeSeat = {
  role: 'qc', runner: 'opencode', model: 'opencode/fixture', effort: 'high', endpoint: null, family: 'opencode',
};
const codexSeat = {
  role: 'qc', runner: 'codex', model: 'gpt-5.6-sol', effort: 'high', endpoint: null, family: 'openai',
};

function assertBlindBlock(result, spiesObj) {
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.rejection.code, 'final_panel_seat_blind_incompatible');
  assert.strictEqual(result.pre_spend_no_effect_receipt, null);
  assert.deepStrictEqual(result.steps, [result.rejection]);
  assert.match(result.rejection.reason, /pins and overrides do not bypass containment/);
  assert.strictEqual(spiesObj.counts.missionClaim, 0);
  assert.strictEqual(spiesObj.counts.claimGeneration, 0);
}

const ladderGrok = [{ runner: 'grok', model: 'grok-4.5', effort: 'high', family: 'xai' }];
const s1 = spies();
const r1 = runCampaignIntake({
  repo: process.cwd(),
  roster: baseRoster([grokNone], { fallback_ladder: ladderGrok }),
}, s1.adapters);
assertBlindBlock(r1, s1);
assert.match(r1.rejection.reason, /qc_panel\[0\] grok-4\.5\/grok@@none/);
assert.strictEqual(r1.rejection.reason.split('\n').length, 1);

const sEp = spies();
const rEp = runCampaignIntake({
  repo: process.cwd(),
  roster: baseRoster([grokEp], { fallback_ladder: [{ runner: 'grok', model: 'grok-4.5', effort: 'high', endpoint: 'xai', family: 'xai' }] }),
}, sEp.adapters);
assertBlindBlock(rEp, sEp);
assert.match(rEp.rejection.reason, /qc_panel\[0\] grok-4\.5\/grok@xai/);

const twoSeats = [grokNone, ccSeat, cursorSeat];
const twoLadder = [
  ...ladderGrok,
  { runner: 'cc-shim', model: 'GLM-5.2', effort: 'high', family: 'other' },
  { runner: 'cursor', model: 'cursor-grok-4.6-low', effort: 'high', family: 'cursor' },
];
const s2 = spies();
const r2 = runCampaignIntake({
  repo: process.cwd(),
  roster: baseRoster(twoSeats, { fallback_ladder: twoLadder }),
}, s2.adapters);
assertBlindBlock(r2, s2);
const lines = r2.rejection.reason.split('\n');
assert.strictEqual(lines.length, 2);
assert.match(lines[0], /^qc_panel\[0\] grok-4\.5\/grok@@none /);
assert.match(lines[1], /^qc_panel\[2\] cursor-grok-4\.6-low\/cursor@@none /);

const sOvr = spies();
const rOvr = runCampaignIntake({
  repo: process.cwd(),
  roster: baseRoster([grokNone], { fallback_ladder: ladderGrok, override_admitted_seats: ['qc_panel[0]'] }),
}, sOvr.adapters);
assertBlindBlock(rOvr, sOvr);

// Standing pin at the INTAKE layer: resolve-review-loop turns a pin-store admission into
// roster.override_admitted_seats (resolve-review-loop-standing-pin.test.sh pins that step);
// intake never reads the pin store itself, so "pinned" == override_admitted_seats here with
// NO ladder entry (the seat is admitted by the pin alone). Codex r1 asked for a
// pin-store-backed fixture: not addressable at this layer — refuted with this rationale.
const sPin = spies();
const rPin = runCampaignIntake({
  repo: process.cwd(),
  roster: baseRoster([grokNone], { override_admitted_seats: ['qc_panel[0]'] }),
}, sPin.adapters);
assertBlindBlock(rPin, sPin);

const sPrec = spies();
const rPrec = runCampaignIntake({
  repo: process.cwd(),
  roster: baseRoster([grokNone], { fallback_ladder: [] }),
}, sPrec.adapters);
assertBlindBlock(rPrec, sPrec);
assert.notStrictEqual(rPrec.rejection.code, 'final_panel_seat_unqualified');

for (const bad of [kimiSeat, cursorSeat]) {
  const sb = spies();
  const rb = runCampaignIntake({
    repo: process.cwd(),
    roster: baseRoster([bad], {
      fallback_ladder: [{ runner: bad.runner, model: bad.model, effort: 'high', family: bad.family }],
    }),
  }, sb.adapters);
  assertBlindBlock(rb, sb);
}

function assertAdmitted(seat) {
  const s = spies();
  const result = runCampaignIntake({
    repo: process.cwd(),
    roster: baseRoster([seat], {
      fallback_ladder: [{ runner: seat.runner, model: seat.model, effort: seat.effort, family: seat.family }],
    }),
  }, s.adapters);
  // Control (codex r1): the blind gate did NOT fire and the Mission claim was reached (spent
  // exactly once). Full `admitted` needs a sealed contract + real claim adapters; that
  // engine-level control is the routing suite's red-path / proof blocks, whose qc seats are
  // cc-shim and which run to completion at head.
  assert.ok(!result.rejection || result.rejection.code !== 'final_panel_seat_blind_incompatible', `${seat.runner}: ${JSON.stringify(result.rejection)}`);
  assert.strictEqual(s.counts.missionClaim, 1, `${seat.runner}: missionClaim calls (gate passed, claim reached)`);
}

assertAdmitted(ccSeat);
assertAdmitted(nativeSeat);
assertAdmitted(opencodeSeat);

const sProbe = spies();
sProbe.adapters.cleanroomProbe = () => ({
  owner: 'cleanroom_probe',
  status: 'ready',
  runner: 'codex',
  exit_status: 0,
  launcher: '/tmp/stub-launcher',
  deny_paths: [process.cwd()],
  launcher_json: { artifact_type: 'cleanroom_launch', profile: 'preflight' },
});
const rProbe = runCampaignIntake({
  repo: process.cwd(),
  roster: baseRoster([codexSeat], {
    fallback_ladder: [{ runner: 'codex', model: 'gpt-5.6-sol', effort: 'high', family: 'openai' }],
  }),
}, sProbe.adapters);
assert.ok(!rProbe.rejection || rProbe.rejection.code !== 'final_panel_seat_blind_incompatible',
  JSON.stringify(rProbe.rejection));
assert.strictEqual(sProbe.counts.missionClaim, 1);
const probeStep = (rProbe.steps || []).find((s) => s && s.owner === 'cleanroom_probe');
assert.ok(probeStep, JSON.stringify(rProbe.steps));
assert.strictEqual(probeStep.status, 'ready');
assert.strictEqual(probeStep.runner, 'codex');
assert.strictEqual(probeStep.exit_status, 0);
assert.ok(probeStep.launcher);
assert.ok(Array.isArray(probeStep.deny_paths));
assert.strictEqual(probeStep.launcher_json.profile, 'preflight');

const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-snap-'));
const snapContract = path.join(snapDir, 'campaign.json');
fs.writeFileSync(snapContract, `${JSON.stringify({
  schema_version: 1,
  ticket: 'qc-snap-state',
  profile: 'poc',
})}\n`);
const snapSpies = spies();
const snapResult = runCampaignIntake({
  repo: process.cwd(),
  contractPath: snapContract,
  roster: baseRoster([ccSeat], {
    fallback_ladder: [{ runner: ccSeat.runner, model: ccSeat.model, effort: ccSeat.effort, family: ccSeat.family }],
    min_panel_size: 1,
    implementer_engine: 'fixture-implementer',
    in_rail_review: 'panel',
  }),
}, snapSpies.adapters);
const snapFile = path.join(snapDir, 'qc_panel_snapshot.json');
assert.ok(fs.existsSync(snapFile), 'intake writes qc_panel_snapshot.json beside the contract');
const snapStep = (snapResult.steps || []).find((s) => s && s.owner === 'qc_panel_snapshot');
assert.ok(snapStep, JSON.stringify(snapResult.steps));
assert.strictEqual(snapStep.status, 'ready');
assert.ok(typeof snapStep.digest === 'string' && /^[0-9a-f]{64}$/.test(snapStep.digest));
assert.strictEqual(snapStep.seat_count, 1);
assert.ok(typeof snapStep.path === 'string' && snapStep.path.length > 0);
assert.ok(!Object.prototype.hasOwnProperty.call(snapStep, 'live_drift'));
const parsedSnap = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
assert.strictEqual(parsedSnap.schema_version, 1);
assert.strictEqual(parsedSnap.seats_complete, true);
assert.strictEqual(parsedSnap.review_station, 'panel');
assert.strictEqual(snapStep.review_station, 'panel');

const fixtureSnapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-snap-2b-'));
const fixtureContract = path.join(fixtureSnapDir, 'campaign.json');
fs.writeFileSync(fixtureContract, `${JSON.stringify({
  schema_version: 1,
  ticket: 'qc-snap-2b-legacy',
  profile: 'poc',
})}\n`);
const { canonicalDigest } = require(path.join(root, 'src', 'engine', 'campaign-verification'));
const { campaignIdFor } = require(path.join(root, 'src', 'engine', 'implementation-campaign'));
const { canonicalRepoIdentity } = require(path.join(root, 'scripts', 'implementation-campaign-check'));
const crypto = require('crypto');
const fixtureDigest = crypto.createHash('sha256').update(fs.readFileSync(fixtureContract)).digest('hex');
const fixtureId = campaignIdFor(canonicalRepoIdentity(process.cwd()), 'qc-snap-2b-legacy', fixtureDigest);
const legacyBody = {
  schema_version: 1,
  campaign_id: fixtureId,
  contract_digest: fixtureDigest,
  seats: [ {
    role: ccSeat.role, runner: ccSeat.runner, model: ccSeat.model,
    effort: ccSeat.effort, endpoint: ccSeat.endpoint === undefined ? null : ccSeat.endpoint,
    family: ccSeat.family,
  } ],
  seats_complete: true,
  min_panel_size: 1,
  required_review_families: 1,
  implementer_family: 'unknown',
};
const legacySnap = { ...legacyBody, digest: canonicalDigest(legacyBody) };
assert.ok(!Object.prototype.hasOwnProperty.call(legacySnap, 'review_station'));
fs.writeFileSync(path.join(fixtureSnapDir, 'qc_panel_snapshot.json'), `${JSON.stringify(legacySnap)}\n`, { flag: 'wx' });
const fixtureSpies = spies();
const fixtureResult = runCampaignIntake({
  repo: process.cwd(),
  contractPath: fixtureContract,
  roster: baseRoster([ccSeat], {
    fallback_ladder: [{ runner: ccSeat.runner, model: ccSeat.model, effort: ccSeat.effort, family: ccSeat.family }],
    min_panel_size: 1,
    implementer_engine: 'fixture-implementer',
    in_rail_review: 'panel',
  }),
}, fixtureSpies.adapters);
const fixtureStep = (fixtureResult.steps || []).find((s) => s && s.owner === 'qc_panel_snapshot');
assert.ok(fixtureStep, JSON.stringify(fixtureResult));
assert.strictEqual(fixtureStep.status, 'ready');
assert.strictEqual(fixtureStep.review_station, 'single');
assert.ok(!Object.prototype.hasOwnProperty.call(fixtureStep, 'live_drift'), JSON.stringify(fixtureStep));
const fixtureOnDisk = JSON.parse(fs.readFileSync(path.join(fixtureSnapDir, 'qc_panel_snapshot.json'), 'utf8'));
assert.strictEqual(fixtureOnDisk.digest, legacySnap.digest);
assert.ok(!Object.prototype.hasOwnProperty.call(fixtureOnDisk, 'review_station'));

const driftSpies = spies();
const driftResult = runCampaignIntake({
  repo: process.cwd(),
  contractPath: snapContract,
  roster: baseRoster([ccSeat], {
    fallback_ladder: [{ runner: ccSeat.runner, model: ccSeat.model, effort: ccSeat.effort, family: ccSeat.family }],
    min_panel_size: 1,
    implementer_engine: 'fixture-implementer',
    in_rail_review: 'single',
  }),
}, driftSpies.adapters);
const driftStep = (driftResult.steps || []).find((s) => s && s.owner === 'qc_panel_snapshot');
assert.ok(driftStep.live_drift, JSON.stringify(driftStep));
console.log('review_station_snapshot=true');

// RED at 3641cbef: an incomplete roster (base engine refuses such a panel) must never get a
// snapshot written with a hard-coded seats_complete: true.
const incompleteSnapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-snap-incomplete-'));
const incompleteSnapContract = path.join(incompleteSnapDir, 'campaign.json');
fs.writeFileSync(incompleteSnapContract, `${JSON.stringify({
  schema_version: 1,
  ticket: 'qc-snap-incomplete-state',
  profile: 'poc',
})}\n`);
const incompleteSnapSpies = spies();
const incompleteSnapResult = runCampaignIntake({
  repo: process.cwd(),
  contractPath: incompleteSnapContract,
  roster: baseRoster([ccSeat], {
    fallback_ladder: [{ runner: ccSeat.runner, model: ccSeat.model, effort: ccSeat.effort, family: ccSeat.family }],
    min_panel_size: 1,
    implementer_engine: 'fixture-implementer',
    qc_panel_seats_complete: false,
  }),
}, incompleteSnapSpies.adapters);
const incompleteSnapFile = path.join(incompleteSnapDir, 'qc_panel_snapshot.json');
assert.ok(!fs.existsSync(incompleteSnapFile),
  'incomplete roster must not get a qc_panel_snapshot.json');
assert.ok(!(incompleteSnapResult.steps || []).some((s) => s && s.owner === 'qc_panel_snapshot'),
  JSON.stringify(incompleteSnapResult.steps));
console.log('incomplete_roster_no_snapshot=true');

console.log('final-panel-blind-intake assertions passed');
NODE
)"
assert_contains "$BLIND_INTAKE_OUT" "final-panel-blind-intake assertions passed" \
  "campaign intake refuses blind-incompatible qc seats before claim"
assert_contains "$BLIND_INTAKE_OUT" "review_station_snapshot=true" \
  "snapshot carries review_station; 2-B fixture without the key is single; live flip is drift"
assert_contains "$BLIND_INTAKE_OUT" "incomplete_roster_no_snapshot=true" \
  "an incomplete roster never gets a snapshot written with a hard-coded seats_complete: true"

finalize_test
