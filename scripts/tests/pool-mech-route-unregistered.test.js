'use strict';
// pool-mech-route + launch-decision: an unregistered lane is private (data-class-policy), so Chinese-cloud
// models are refused there exactly as on a registered private lane; internal/infra lanes and an empty lane
// keep the old behaviour. Fake lane names only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const POOL_ROUTE_JS = require('path').join(__dirname, '..', 'lib', 'pool-mech-route.js');
const { isPrivateLane } = require('../lib/pool-mech-route');
const { decide } = require('../lib/launch-decision');

function privateModelOk(args, env = {}) {
  return spawnSync(process.execPath, [POOL_ROUTE_JS, 'private-model-ok', ...args],
    { env: { ...process.env, ...env }, encoding: 'utf8' }).status;
}

test('isPrivateLane: unregistered is private, internal/infra/empty are not (case and whitespace normalised)', () => {
  // Reverting isPrivateLane to a config private_lanes lookup makes every unregistered case below false.
  assert.equal(isPrivateLane({}, 'private-demo'), true);
  assert.equal(isPrivateLane({}, ' Private-Demo '), true);
  assert.equal(isPrivateLane({}, 'autopilot'), false);
  assert.equal(isPrivateLane({}, 'hangar'), false);
  assert.equal(isPrivateLane({}, ''), false);
  assert.equal(isPrivateLane({}, undefined), false);
});

test('private-model-ok: unregistered lane refuses Chinese-cloud models, internal/infra/empty do not', () => {
  assert.equal(privateModelOk(['--model', 'kimi', '--lane', 'private-demo']), 1);
  assert.equal(privateModelOk(['--model', 'glm-5.4', '--lane', 'private-demo']), 1);
  assert.equal(privateModelOk(['--model', 'codex', '--lane', 'private-demo']), 0);
  assert.equal(privateModelOk(['--model', 'kimi', '--lane', 'autopilot']), 0);
  assert.equal(privateModelOk(['--model', 'kimi', '--lane', 'hangar']), 0);
  assert.equal(privateModelOk(['--model', 'kimi']), 0);
  assert.equal(privateModelOk(['--model', 'kimi'], { AUTOPILOT_LANE: '' }), 0);
  // A local GLM endpoint stays allowed on an unregistered lane (privateNameOk), as before.
  assert.equal(privateModelOk(['--model', 'glm-5.3-flash', '--endpoint', 'glm_local', '--lane', 'private-demo']), 0);
});

test('launch-decision: unregistered lane refuses a Chinese-model runner, internal/infra/empty do not', () => {
  const kimi = { engine: 'kimi', runner: 'kimi', model: 'kimi-k3', pool: 'kimi' };
  assert.equal(decide(kimi, {}, { AUTOPILOT_LANE: 'private-demo' }).code, 3);
  assert.equal(decide(kimi, {}, { AUTOPILOT_LANE: ' Private-Demo ' }).code, 3);
  assert.equal(decide(kimi, {}, { AUTOPILOT_LANE: 'autopilot' }).code, 0);
  assert.equal(decide(kimi, {}, { AUTOPILOT_LANE: 'hangar' }).code, 0);
  assert.equal(decide(kimi, {}, { AUTOPILOT_LANE: '' }).code, 0);
  // Negative control: a local GLM model on an unregistered lane is not barred by the pattern check.
  const local = decide({ engine: 'qwen4', runner: 'cc-shim', model: 'qwen4-a3b', endpoint: 'qwen4_35b_local', local: true },
    {}, { AUTOPILOT_LANE: 'private-demo' });
  assert.equal(local.code, 0);
});
