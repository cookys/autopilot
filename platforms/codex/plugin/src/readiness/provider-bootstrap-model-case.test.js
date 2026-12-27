'use strict';
// BL-0446: model names are compared case-insensitively at the provider-bootstrap
// policy-match entry (noncq-pools.json spells glm-5.3, the frozen policy spells
// GLM-5.3). Display / engine-facing tuple.model keeps the caller's spelling;
// genuinely different models stay uncertified.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  STRICT_L5_PROVIDER_POLICY,
  deriveStrictL5InvocationPolicy,
} = require('./provider-bootstrap');

const tupleOf = (role) => STRICT_L5_PROVIDER_POLICY
  .find((entry) => entry.tuple.role === role && entry.tuple.runner === 'cc-shim'
    && entry.tuple.model.toLowerCase() === 'glm-5.3')?.tuple
  || STRICT_L5_PROVIDER_POLICY.find((entry) => entry.tuple.role === role)?.tuple;

function canonicalRoster() {
  const glm = STRICT_L5_PROVIDER_POLICY[0].tuple; // verification_author GLM-5.3
  const qcGlm = STRICT_L5_PROVIDER_POLICY[1].tuple; // qc GLM-5.3
  return {
    implementer_runner: 'grok',
    implementer_engine: 'grok-4.7',
    implementer_effort: 'high',
    implementer_endpoint: null,
    implementer_family: 'xai',
    reviewer_runner: 'cc-shim',
    reviewer_engine: 'MiniMax-M3',
    reviewer_effort: 'high',
    reviewer_endpoint: 'minimax',
    reviewer_family: 'minimax',
    verification_author_present: true,
    verification_author_runner: glm.runner,
    verification_author_engine: glm.model,
    verification_author_effort: glm.effort,
    verification_author_endpoint: glm.endpoint,
    verification_author_family: glm.family,
    qc_panel_seats_complete: true,
    qc_panel_seats: [
      { ...qcGlm },
      { ...STRICT_L5_PROVIDER_POLICY[2].tuple },
      { ...STRICT_L5_PROVIDER_POLICY[4].tuple },
    ],
  };
}

test('lowercase glm-5.3 from the pool matches the GLM-5.3 policy, spelling preserved', () => {
  const roster = canonicalRoster();
  roster.verification_author_engine = 'glm-5.3';
  roster.qc_panel_seats[0] = { ...roster.qc_panel_seats[0], model: 'glm-5.3' };
  const derived = deriveStrictL5InvocationPolicy(roster);
  assert.strictEqual(derived.policy_override, null);
  assert.strictEqual(derived.invocation_policy.length, 6);
  assert.ok(derived.invocation_policy.every((entry) => entry.claim_id !== null));
  const va = derived.invocation_policy.find((e) => e.tuple.role === 'verification_author');
  const qc = derived.invocation_policy.find((e) => e.tuple.role === 'qc' && e.tuple.endpoint === 'glm');
  assert.strictEqual(va.tuple.model, 'glm-5.3');
  assert.strictEqual(qc.tuple.model, 'glm-5.3');
});

test('a genuinely different model (glm-5.4) stays uncertified', () => {
  const roster = canonicalRoster();
  roster.verification_author_engine = 'glm-5.4';
  const derived = deriveStrictL5InvocationPolicy(roster);
  const va = derived.invocation_policy.find((e) => e.tuple.role === 'verification_author');
  assert.strictEqual(va.claim_id, null);
  assert.notStrictEqual(derived.policy_override, null);
});

test('canonical GLM-5.3 spelling still certifies (unchanged behaviour)', () => {
  const derived = deriveStrictL5InvocationPolicy(canonicalRoster());
  assert.strictEqual(derived.policy_override, null);
  assert.ok(derived.invocation_policy.every((entry) => entry.claim_id !== null));
});
