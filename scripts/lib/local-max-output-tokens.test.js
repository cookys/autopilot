'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('path');
const { resolve } = require('./local-max-output-tokens');

const CLI = path.join(__dirname, 'local-max-output-tokens.js');

test('qwen-local gets max_output_tokens from the registry file', () => {
  const got = resolve('qwen-local', 'qwen_local', {});
  assert.equal(got.tokens, 50000);
});

test('Qwen3.8-27B-QUASAR-NVFP4 gets max_output_tokens from the registry file', () => {
  const got = resolve('Qwen3.8-27B-QUASAR-NVFP4', 'qwen_local', {});
  assert.equal(got.tokens, 50000);
});

test('model match alone (no endpoint) still resolves the 27B cap', () => {
  assert.equal(resolve('qwen-local', '', {}).tokens, 50000);
});

test('named model not in the table does not fall back to the qwen_local endpoint cap', () => {
  assert.equal(resolve('acme-unknown-9', 'qwen_local', {}).tokens, null);
});

test('no named model falls back to the qwen_local endpoint cap', () => {
  assert.equal(resolve('', 'qwen_local', {}).tokens, 50000);
});

test('both named 27B target models get the cap via qwen_local', () => {
  assert.equal(resolve('qwen-local', 'qwen_local', {}).tokens, 50000);
  assert.equal(resolve('Qwen3.8-27B-QUASAR-NVFP4', 'qwen_local', {}).tokens, 50000);
});

test('other models are untouched (no cap)', () => {
  assert.equal(resolve('qwen4-a3b', 'qwen4_35b_local', {}).tokens, null);
  assert.equal(resolve('GLM-5.3-Flash', 'glm_local', {}).tokens, null);
  assert.equal(resolve('grok-4.7', '', {}).tokens, null);
});

test('caller-set CLAUDE_CODE_MAX_OUTPUT_TOKENS below the cap is respected', () => {
  const got = resolve('qwen-local', 'qwen_local', { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '12000' });
  assert.equal(got.tokens, 12000);
});

test('caller-set CLAUDE_CODE_MAX_OUTPUT_TOKENS above the cap is clamped to the cap', () => {
  const got = resolve('qwen-local', 'qwen_local', { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '200000' });
  assert.equal(got.tokens, 50000);
});

test('caller-set value for a non-target model is ignored (other models untouched)', () => {
  assert.equal(resolve('qwen4-a3b', 'qwen4_35b_local', { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '12000' }).tokens, null);
});

test('a non-integer caller value falls back to the cap', () => {
  assert.equal(resolve('qwen-local', 'qwen_local', { CLAUDE_CODE_MAX_OUTPUT_TOKENS: 'abc' }).tokens, 50000);
});

test('CLI prints the integer or an empty stdout', () => {
  const qwen = spawnSync(process.execPath, [CLI, 'qwen-local', 'qwen_local'], { encoding: 'utf8' });
  assert.equal(qwen.status, 0);
  assert.equal(qwen.stdout, '50000');
  const other = spawnSync(process.execPath, [CLI, 'qwen4-a3b', 'qwen4_35b_local'], { encoding: 'utf8' });
  assert.equal(other.status, 0);
  assert.equal(other.stdout, '');
});
