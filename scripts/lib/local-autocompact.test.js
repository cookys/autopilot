'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('path');
const { resolve } = require('./local-autocompact');

const CLI = path.join(__dirname, 'local-autocompact.js');

test('qwen4_35b_local uses autocompact_tokens from the registry file', () => {
  const got = resolve('qwen4_35b_local', {});
  assert.equal(got.tokens, 200000);
  assert.equal(got.reason, null);
});

test('qwen_local uses autocompact_tokens from the registry file', () => {
  const got = resolve('qwen_local', {});
  assert.equal(got.tokens, 200000);
  assert.equal(got.reason, null);
});

test('glm_local has neither field so the flag is omitted', () => {
  const got = resolve('glm_local', {});
  assert.equal(got.tokens, null);
  assert.equal(got.reason, null);
});

test('context_cap alone is cap minus 34000', () => {
  const doc = { endpoints: { fake_cap: { context_cap: 254000 } } };
  const got = resolve('fake_cap', {}, doc);
  assert.equal(got.tokens, 220000);
  assert.equal(got.reason, null);
});

test('context_cap 120000 is 86000 and is not passed', () => {
  const doc = { endpoints: { small_cap: { context_cap: 120000 } } };
  const got = resolve('small_cap', {}, doc);
  assert.equal(got.tokens, null);
  assert.equal(got.reason, '86000 < 100000');
});

test('AUTOPILOT_LOCAL_AUTOCOMPACT_TOKENS overrides a valid integer', () => {
  const got = resolve('qwen4_35b_local', { AUTOPILOT_LOCAL_AUTOCOMPACT_TOKENS: '230000' });
  assert.equal(got.tokens, 230000);
  assert.equal(got.reason, null);
});

test('a non-integer env override is ignored', () => {
  const got = resolve('qwen4_35b_local', { AUTOPILOT_LOCAL_AUTOCOMPACT_TOKENS: 'abc' });
  assert.equal(got.tokens, 200000);
  assert.equal(got.reason, null);
});

test('CLI prints the integer or an empty stdout', () => {
  const qwen = spawnSync(process.execPath, [CLI, 'qwen4_35b_local'], { encoding: 'utf8' });
  assert.equal(qwen.status, 0);
  assert.equal(qwen.stdout, '200000');
  const glm = spawnSync(process.execPath, [CLI, 'glm_local'], { encoding: 'utf8' });
  assert.equal(glm.status, 0);
  assert.equal(glm.stdout, '');
  assert.equal(glm.stderr, '');
});
