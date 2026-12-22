'use strict';
// pool-mech-route + launch-decision: an unregistered lane is private (data-class-policy), so Chinese-cloud
// models are refused there exactly as on a registered private lane; internal/infra lanes and an empty lane
// keep the old behaviour. Fake lane names only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const POOL_ROUTE_JS = require('path').join(__dirname, '..', 'lib', 'pool-mech-route.js');
const { laneIsPrivate } = require('../lib/data-class-policy');
const { decide } = require('../lib/launch-decision');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function privateModelOk(args, env = {}) {
  return spawnSync(process.execPath, [POOL_ROUTE_JS, 'private-model-ok', ...args],
    { env: { ...process.env, ...env }, encoding: 'utf8' }).status;
}

test('laneIsPrivate: unregistered is private, internal/infra/empty are not (case and whitespace normalised)', () => {
  // Reverting laneIsPrivate to a config-list lookup makes every unregistered case below false.
  assert.equal(laneIsPrivate('private-demo'), true);
  assert.equal(laneIsPrivate(' Private-Demo '), true);
  assert.equal(laneIsPrivate('autopilot'), false);
  assert.equal(laneIsPrivate('hangar'), false);
  assert.equal(laneIsPrivate(''), false);
  assert.equal(laneIsPrivate(undefined), false);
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

test('unreadable or corrupt lanes registry: a named lane is private, so Chinese-cloud models are refused and local ones pass', () => {
  // Negative control: laneIsPrivate returning false on a load failure makes the kimi/glm
  // cases below exit 0 in private-model-ok and code 0 in decide (verified by hand before this fix).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unregpriv-'));
  const prev = process.env.AUTOPILOT_DATA_CLASS_LANES_PATH;
  try {
    const missing = path.join(dir, 'no-such-lanes.json');
    const corrupt = path.join(dir, 'corrupt-lanes.json');
    fs.writeFileSync(corrupt, '{ not json');
    const badMap = path.join(dir, 'bad-map-lanes.json');
    fs.writeFileSync(badMap, JSON.stringify({ lanes: [] }));
    for (const badPath of [missing, corrupt, badMap]) {
      const env = { AUTOPILOT_DATA_CLASS_LANES_PATH: badPath };
      assert.equal(privateModelOk(['--model', 'kimi', '--lane', 'lane-a'], env), 1, `registry ${badPath}: kimi refused`);
      assert.equal(privateModelOk(['--model', 'glm-5.4', '--lane', 'lane-a'], env), 1, `registry ${badPath}: glm refused`);
      assert.equal(privateModelOk(['--model', 'codex', '--lane', 'lane-a'], env), 0, `registry ${badPath}: codex allowed`);
      assert.equal(privateModelOk(['--model', 'glm-5.3-flash', '--endpoint', 'glm_local', '--lane', 'lane-a'], env), 0, `registry ${badPath}: local glm allowed`);
      assert.equal(privateModelOk(['--model', 'kimi'], env), 0, `registry ${badPath}: no lane name still allows kimi`);
      const kimi = { engine: 'kimi', runner: 'kimi', model: 'kimi-k3', pool: 'kimi' };
      assert.equal(decide(kimi, {}, { ...env, AUTOPILOT_LANE: 'lane-a' }).code, 3, `registry ${badPath}: decide refuses kimi`);
      assert.equal(decide(kimi, {}, { ...env, AUTOPILOT_LANE: '' }).code, 0, `registry ${badPath}: decide with no lane name allows kimi`);
      // The bad registry path is set in `env` above, before any decide call: even a
      // normally-internal lane (autopilot) fails closed to private when the registry
      // cannot be read, so a cloud Chinese model is refused and a local one passes.
      const local = { engine: 'qwen4', runner: 'cc-shim', model: 'qwen4-a3b', endpoint: 'qwen4_35b_local', local: true };
      assert.equal(decide(kimi, {}, { ...env, AUTOPILOT_LANE: 'autopilot' }).code, 3, `registry ${badPath}: decide refuses kimi on autopilot`);
      assert.equal(decide(local, {}, { ...env, AUTOPILOT_LANE: 'autopilot' }).code, 0, `registry ${badPath}: decide allows a local model on autopilot`);
      // laneIsPrivate reads process.env at call time (loadLanes), so point the test process at the bad registry too.
      process.env.AUTOPILOT_DATA_CLASS_LANES_PATH = badPath;
      assert.equal(laneIsPrivate('lane-a'), true, `registry ${badPath}: laneIsPrivate fails closed`);
      assert.equal(laneIsPrivate(''), false, `registry ${badPath}: laneIsPrivate keeps the empty-lane behaviour`);
    }
  } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_DATA_CLASS_LANES_PATH;
    else process.env.AUTOPILOT_DATA_CLASS_LANES_PATH = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parity table: the six formerly private-listed lane names and a never-registered name behave identically for six models', () => {
  // The six lane names are the registry's former private-list entries, now unregistered; each
  // row uses a neutral alias (lane-a..lane-f) so no former name appears in this file.
  // Rows are read from the real registry for the internal (non-private) control column only.
  const lanes = require('../lib/data-class-policy').loadLanes();
  const privates = ['lane-a', 'lane-b', 'lane-c', 'lane-d', 'lane-e', 'lane-f', 'lane-g'];
  for (const alias of privates) assert.equal(lanes[alias], undefined, `${alias} must stay unregistered`);
  const control = 'lane-control';
  assert.equal(lanes[control], undefined, 'control alias must stay unregistered too');
  const models = ['claude', 'gpt-6.1-sol', 'gemini-4-carbon-high', 'grok-4.7', 'qwen4-a3b', 'kimi-k3', 'glm-5.4'];
  // Expected: every alias (unregistered -> private) refuses only the cloud Chinese models
  // (kimi/glm) and the bare local qwen4 model; qwen4 passes only via its local endpoint.
  // (privateNameOk judges the endpoint, so a local endpoint alone would also pass a cloud
  // model name — that pre-existing endpoint trust is not what this table pins.)
  for (const lane of privates) {
    assert.equal(laneIsPrivate(lane), true, `${lane} is private`);
    for (const model of models) {
      assert.equal(privateModelOk(['--model', model, '--lane', lane]),
        (model === 'kimi-k3' || model === 'glm-5.4' || model === 'qwen4-a3b') ? 1 : 0, `${lane} ${model}`);
    }
    assert.equal(privateModelOk(['--model', 'qwen4-a3b', '--endpoint', 'qwen4_35b_local', '--lane', lane]), 0, `${lane} qwen4-a3b via local endpoint`);
  }
  // decide() must give the same verdict for each alias and the never-registered control:
  // cloud Chinese runners refused, non-Chinese runners allowed.
  for (const lane of [...privates, 'lane-never-registered']) {
    assert.equal(laneIsPrivate(lane), true, `${lane} is private`);
    assert.equal(decide({ engine: 'kimi', runner: 'kimi', model: 'kimi-k3', pool: 'kimi' }, {}, { AUTOPILOT_LANE: lane }).code, 3);
    assert.equal(decide({ engine: 'glm', runner: 'cc-shim', model: 'glm-5.4', pool: 'glm' }, {}, { AUTOPILOT_LANE: lane }).code, 3);
    assert.equal(decide({ engine: 'codex', runner: 'codex', model: 'gpt-6.1-sol', pool: 'codex' }, {}, { AUTOPILOT_LANE: lane }).code, 0);
    assert.equal(decide({ engine: 'agy', runner: 'agy', model: 'gemini-4-carbon-high', pool: 'agy' }, {}, { AUTOPILOT_LANE: lane }).code, 0);
    assert.equal(decide({ engine: 'grok', runner: 'grok', model: 'grok-4.7', pool: 'grok' }, {}, { AUTOPILOT_LANE: lane }).code, 0);
    assert.equal(decide({ engine: 'claude', runner: 'claude', model: 'sonnet' }, {}, { AUTOPILOT_LANE: lane }).code, 0);
    assert.equal(decide({ engine: 'qwen4', runner: 'cc-shim', model: 'qwen4-a3b', endpoint: 'qwen4_35b_local', local: true }, {}, { AUTOPILOT_LANE: lane }).code, 0);
  }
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
