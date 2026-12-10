'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { preOpenOverreach } = require('./lib/card-overreach.js');

const TIER_REFUSAL = 'tier 1（可回復，lane 自己處理）';
const env = { AUTOPILOT_CARD_PREGATE: '1' };

function gate(ex, notAuthorized) {
  return preOpenOverreach({ kind: 'decide', 'not-authorized': notAuthorized }, ex, env);
}

test('public-release + scope external + tier 1 is not a tier refusal', () => {
  const r = gate({
    category: 'public-release', scope: 'external', tier: '1',
    'hangar-path': 'lane 可自己發', signals: 'publish',
  }, 'irreversible');
  const message = r ? r.message : '';
  assert.ok(!message.includes(TIER_REFUSAL), message);
});

test('money + scope fleet-internal + tier 1 is not a tier refusal', () => {
  const r = gate({
    category: 'money', scope: 'fleet-internal', tier: '1',
    'hangar-path': 'lane 可自己付', signals: 'spend',
  }, 'irreversible');
  assert.ok(r, 'later fleet-internal rules may still refuse');
  assert.equal(r.code, 7);
  assert.ok(!r.message.includes(TIER_REFUSAL), r.message);
});

test('unbackable-loss + fleet-internal + tier 1 with a hangar path is still a tier refusal', () => {
  const r = gate({
    category: 'unbackable-loss', scope: 'fleet-internal', tier: '1',
    'hangar-path': 'lane 可自己刪', signals: 'destroy',
  }, 'irreversible');
  assert.ok(r);
  assert.equal(r.code, 7);
  assert.ok(r.message.includes(TIER_REFUSAL), r.message);
  assert.ok(r.message.includes('這樣寫就會過'), r.message);
});

test('goal without goal-change + fleet-internal + tier 1 is still refused', () => {
  const r = gate({
    category: 'goal', scope: 'fleet-internal', tier: '1',
    'hangar-path': 'read-only compare', signals: 'read',
  }, 'irreversible');
  assert.ok(r);
  assert.equal(r.code, 7);
  assert.ok(r.message.includes(TIER_REFUSAL), r.message);
});
