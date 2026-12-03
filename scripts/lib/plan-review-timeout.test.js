'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { effortSeatTimeoutSeconds, EFFORT_DEFAULT_SECONDS } = require(path.join(__dirname, 'plan-review-timeout.js'));

test('EFFORT_DEFAULT_SECONDS holds the frozen table values', () => {
  assert.deepStrictEqual(EFFORT_DEFAULT_SECONDS, { max: 1200, xhigh: 1200, high: 600, default: 1200 });
  assert.strictEqual(Object.isFrozen(EFFORT_DEFAULT_SECONDS), true);
});

test('explicit safe integer seconds win over effort and payload', () => {
  assert.strictEqual(effortSeatTimeoutSeconds('high', 42, 1000000), 42);
  assert.strictEqual(effortSeatTimeoutSeconds('unknown-effort', 7, 32768), 7);
});

test('explicit zero, negative, fractional, NaN, numeric string and null are ignored', () => {
  for (const bad of [0, -5, 1.5, NaN, '120', null]) {
    assert.strictEqual(effortSeatTimeoutSeconds('high', bad, 0), 600);
  }
});

test('unknown and undefined effort fall back to base 300', () => {
  assert.strictEqual(effortSeatTimeoutSeconds('nope', undefined, 0), 300);
  assert.strictEqual(effortSeatTimeoutSeconds(undefined, undefined, 0), 300);
});

test('payload scaling of the base timeout', () => {
  assert.strictEqual(effortSeatTimeoutSeconds('high', undefined, 0), 600);
  assert.strictEqual(effortSeatTimeoutSeconds('high', undefined, 32768), 1200);
  assert.strictEqual(effortSeatTimeoutSeconds('high', undefined, 16384), 900);
  assert.strictEqual(effortSeatTimeoutSeconds('high', undefined, -100), 600);
  assert.strictEqual(effortSeatTimeoutSeconds('high', undefined, NaN), 600);
  assert.strictEqual(effortSeatTimeoutSeconds('high', undefined, Infinity), 600);
});

test('rounding: high effort with a 100 byte payload', () => {
  const expected = Math.round(600 * (1 + 100 / 32768));
  assert.strictEqual(effortSeatTimeoutSeconds('high', undefined, 100), expected);
});
