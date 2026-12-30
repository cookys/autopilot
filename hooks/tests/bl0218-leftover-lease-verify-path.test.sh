#!/usr/bin/env bash
# BL-0218: (a) a zero-effect precondition refusal after IMPLEMENTATION_STARTED
# must clear the durable reducer lease so a reported release is truthful and the
# next intake is not blocked by campaign_state_lease_open; (b) a verify_cmd
# that exits 127 with "command not found" is a precondition miss, not a RED
# verification of the tree.
. "$(dirname "$0")/lib.sh"

OUT="$(node - "$REPO_ROOT" <<'NODE'
'use strict';
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const root = process.argv[2];
const {
  CAMPAIGN_EVENTS: E,
  CAMPAIGN_STATES: S,
  campaignIdFor,
  createCampaignState,
  reduceCampaignState,
} = require(path.join(root, 'src', 'engine'));
const engineModule = require(path.join(root, 'src', 'engine', 'autopilot-engine'));

const D = 'a'.repeat(64);
const contract = {
  ticket: 'bl0218', profile: 'poc', max_repair_generations: 2,
  max_wall_seconds: 120, max_changed_files: 4, baseline_churn: 10, max_extra_churn: 5,
};
let sequence = 0;
function event(type, generation, payload, overrides = {}) {
  sequence += 1;
  return {
    schema_version: 1, event_type: type,
    campaign_id: campaignIdFor('git-common-dir:/fixture', 'bl0218', D),
    contract_digest: D, generation,
    idempotency_key: overrides.key || `event-${sequence}`,
    input_artifact_digest: D, output_artifact_digest: D,
    timestamp: `2026-07-26T00:00:${String(sequence).padStart(2, '0')}.000Z`,
    stage_identity: overrides.stage || `campaign-mutation:${generation}`,
    usage: { repair_generations: generation, elapsed_wall_seconds: sequence, changed_files: 0, churn: 0 },
    payload,
  };
}

// (a) Reducer: lease-release event clears live_lease and returns to PREPARED.
sequence = 0;
let state = createCampaignState({
  contract, contractDigest: D, repoIdentity: 'git-common-dir:/fixture',
  startedAt: '2026-07-26T00:00:00.000Z',
});
state = reduceCampaignState(state, event(E.IMPLEMENTATION_STARTED, 0, { sealed_contract: true }));
assert.strictEqual(state.phase, S.IMPLEMENTING, 'setup: IMPLEMENTING');
assert(state.live_lease, 'setup: live lease held');
const released = reduceCampaignState(state, event(
  E.LEASE_RELEASED, 0, { zero_effect: true, reason: 'precondition_failed' },
  { stage: state.live_lease.stage_identity },
));
assert.strictEqual(released.live_lease, null, 'lease-release clears durable live_lease');
assert.strictEqual(released.phase, S.PREPARED, 'lease-release returns to resumable PREPARED');

// A lease-release claiming effect is refused: it must not launder a real mutation.
assert.throws(
  () => reduceCampaignState(state, event(
    E.LEASE_RELEASED, 0, { zero_effect: false, reason: 'precondition_failed' },
    { stage: state.live_lease.stage_identity },
  )),
  (error) => error.code === 'ZERO_EFFECT_LEASE_RELEASE_REQUIRED',
);

// (b) 127 + "not found" is a precondition miss; other 127s stay verification failures.
assert.strictEqual(typeof engineModule.verifyCommandNotFoundReason, 'function',
  'engine exports verifyCommandNotFoundReason');
const missing = engineModule.verifyCommandNotFoundReason({
  status: 127, stdout: '', stderr: 'sh: 1: bats: not found\n',
});
assert(missing && /precondition|not found|PATH/i.test(missing),
  'command-not-found verify is classified as precondition');
assert.strictEqual(engineModule.verifyCommandNotFoundReason({
  status: 127, stdout: '', stderr: 'exit 127 from test harness\n',
}), null, 'bare 127 without not-found stays a verification failure');
assert.strictEqual(engineModule.verifyCommandNotFoundReason({
  status: 1, stdout: '', stderr: 'sh: 1: bats: not found\n',
}), null, 'non-127 not-found text stays a verification failure');

// End-to-end: real /bin/sh with an empty PATH cannot find the tool.
const emptyBin = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'bl0218-'));
const child = spawnSync('/bin/sh', ['-c', 'definitely-missing-bl0218-tool'], {
  env: { PATH: emptyBin }, encoding: 'utf8',
});
assert.strictEqual(child.status, 127, 'missing tool exits 127 under empty PATH');
assert(engineModule.verifyCommandNotFoundReason(child),
  'real missing-tool run is a precondition miss');
console.log('bl0218-oracle PASS');
NODE
)"
assert_exit_code "$?" "0" "BL-0218 oracle executes"
assert_contains "$OUT" "bl0218-oracle PASS" "BL-0218 lease-release and verify-PATH classification"
finalize_test
