'use strict';
// quota-wait-check reads the top-level array format of `fleet seats --quota --json`
// as well as the old {harness:{...}} object. Fake data only.
const assert = require('assert');
const { test } = require('node:test');
const { checkEngineQuota } = require('./quota-wait-check.js');

const arr = [
  { kind: 'seat', harness: 'kimi', five_hour_pct: 99, seven_day_pct: 99, windows: [] },
  { kind: 'harness', harness: 'kimi', alias: 'k-old', five_hour_pct: null, seven_day_pct: null, windows: [], read_at_ms: 3000, stale: false },
  { kind: 'harness', harness: 'kimi', alias: 'k-new', five_hour_pct: 20, seven_day_pct: 35, windows: [], read_at_ms: 2000, stale: false },
  { kind: 'harness', harness: 'codex', five_hour_pct: 100, seven_day_pct: 10, windows: [], read_at_ms: 1000, stale: false },
  { kind: 'harness', harness: 'grok', five_hour_pct: null, seven_day_pct: null, windows: [], read_at_ms: 1000, stale: false },
  { kind: 'probe_health', name: 'x' },
];

test('top-level array: known quota is read from the harness-kind row', () => {
  const r = checkEngineQuota('kimi', { fleetData: arr });
  assert.strictEqual(r.verdict, 'has_quota');
  assert.strictEqual(r.pct_5h, 20);
  assert.strictEqual(r.pct_7d, 35);
});

test('top-level array: exhausted engine is exhausted', () => {
  assert.strictEqual(checkEngineQuota('codex', { fleetData: arr }).verdict, 'exhausted');
});

test('top-level array: harness row with no reading is unknown', () => {
  assert.strictEqual(checkEngineQuota('grok', { fleetData: arr }).verdict, 'unknown');
});

test('top-level array: engine absent (or only a seat row) is unknown, never has_quota', () => {
  assert.strictEqual(checkEngineQuota('agy', { fleetData: arr }).verdict, 'unknown');
  const onlySeat = [{ kind: 'seat', harness: 'kimi', five_hour_pct: 1, seven_day_pct: 1 }];
  assert.strictEqual(checkEngineQuota('kimi', { fleetData: onlySeat }).verdict, 'unknown');
});

test('old {harness:{}} object still works', () => {
  const r = checkEngineQuota('kimi', { fleetData: { harness: { kimi: { pct_5h: 10, pct_7d: 20 } } } });
  assert.strictEqual(r.verdict, 'has_quota');
  assert.strictEqual(r.pct_7d, 20);
});
