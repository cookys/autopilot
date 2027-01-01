'use strict';
// Cloud stop (Fleet-Task 01MB8TSM4677F8WTG6DE4C4APH): destination-based, one
// judgment in route-table.js shared by all dispatch rails.
const test = require('node:test');
const assert = require('node:assert/strict');
const { cloudStopReason, engineScope, localAlternatives } = require('./route-table');

const ENV = { HOME: '/nonexistent-home', XDG_STATE_HOME: '/nonexistent-xdg' };

test('five cloud vendors refused by destination, not model name', () => {
  for (const [runner, model] of [['kimi', 'k2'], ['opencode', 'opencode-go/beam-free'], ['qoderclicn', 'qoder-max'], ['cc-shim', 'MiniMax-M2.7'], ['cc-shim', 'glm-5.1']]) {
    const why = cloudStopReason({ runner, model, endpoint: runner === 'cc-shim' ? 'minimax' : '' }, ENV);
    assert.match(why, /雲端停派/);
    assert.match(why, /改用本機引擎：local:/);
  }
  assert.match(cloudStopReason({ runner: 'cc-shim', model: 'glm-5.1', endpoint: 'glm' }, ENV), /GLM（雲端）/);
});

test('local GLM over the own gateway passes; non-cloud runners pass', () => {
  assert.equal(cloudStopReason({ runner: 'cc-shim', model: 'glm-5.1', endpoint: 'glm_local' }, ENV), '');
  assert.equal(cloudStopReason({ runner: 'local', model: 'qwen4-a3b', endpoint: 'qwen_local' }, ENV), '');
  assert.equal(cloudStopReason({ runner: 'codex', model: 'gpt-5' }, ENV), '');
});

test('engineScope distinguishes cloud from local', () => {
  assert.equal(engineScope({ runner: 'kimi', model: 'k2' }, ENV), 'cloud');
  assert.equal(engineScope({ runner: 'cc-shim', model: 'glm-5.1', endpoint: 'glm_local' }, ENV), 'local');
  assert.equal(engineScope({ runner: 'codex', model: 'gpt-5' }, ENV), null);
});

test('refusal lists local alternatives', () => {
  assert.ok(localAlternatives(ENV).length >= 1);
  assert.ok(localAlternatives(ENV).every((a) => a.startsWith('local:')));
});

test('empty model never opens the gate; vendor endpoint names never prove local', () => {
  assert.match(cloudStopReason({ runner: 'kimi', model: '', endpoint: '' }, ENV), /雲端停派/);
  assert.match(cloudStopReason({ runner: 'kimi', model: 'k2', endpoint: 'glm_local' }, ENV), /雲端停派/);
  assert.match(cloudStopReason({ runner: 'opencode', model: 'beam', endpoint: 'qwen_local' }, ENV), /雲端停派/);
});

test('cc-shim own-gateway URL passes, public URL is stopped', () => {
  assert.equal(cloudStopReason({ runner: 'cc-shim', model: 'glm-5.1', endpoint: 'http://127.0.0.1:8080/v1' }, ENV), '');
  assert.match(cloudStopReason({ runner: 'cc-shim', model: 'glm-5.1', endpoint: 'https://api.z.ai/v1' }, ENV), /雲端停派/);
});

test('engineScope records an explicit remote destination as cloud for any runner', () => {
  assert.equal(engineScope({ runner: 'codex', model: 'gpt-5', endpoint: 'https://api.openai.com/v1' }, ENV), 'cloud');
  assert.equal(engineScope({ runner: 'codex', model: 'gpt-5', endpoint: 'http://127.0.0.1:8080/v1' }, ENV), 'local');
});

test('cc-shim without endpoint judges ANTHROPIC_BASE_URL centrally', () => {
  const localEnv = { ...ENV, ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080/v1' };
  const cloudEnv = { ...ENV, ANTHROPIC_BASE_URL: 'https://api.z.ai/v1' };
  assert.equal(cloudStopReason({ runner: 'cc-shim', model: 'glm-5.1', endpoint: '' }, localEnv), '');
  assert.equal(engineScope({ runner: 'cc-shim', model: 'glm-5.1', endpoint: '' }, localEnv), 'local');
  assert.match(cloudStopReason({ runner: 'cc-shim', model: 'glm-5.1', endpoint: '' }, cloudEnv), /雲端停派/);
  assert.equal(engineScope({ runner: 'cc-shim', model: 'glm-5.1', endpoint: '' }, cloudEnv), 'cloud');
});

test('public host override fails closed over a local endpoint name', () => {
  const overrideEnv = { ...ENV, AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: 'https://api.z.ai/v1' };
  assert.match(cloudStopReason({ runner: 'cc-shim', model: 'glm-5.1', endpoint: 'glm_local' }, overrideEnv), /雲端停派/);
  assert.equal(engineScope({ runner: 'cc-shim', model: 'glm-5.1', endpoint: 'glm_local' }, overrideEnv), 'cloud');
});
