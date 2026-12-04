#!/usr/bin/env node
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classify, tallyLineEvents, tallyRescues, countChildStarts } = require('./ls-observe-classify.js');

// Negative control: a stale flag that still has a newer in-ttl receipt.
// A classifier that trusts the flag returns real (the bug). The pure function must return false.
const falseStale = {
  family: 'stale',
  flagged_at_ms: 1_000,
  receipt_at_ms: 5_000,
  now_ms: 6_000,
  ttl_ms: 10_000,
};

test('negative control: stale flag with a newer in-ttl receipt is false, not real', () => {
  function trustsTheFlag() { return 'real'; }
  assert.equal(trustsTheFlag(falseStale), 'real');
  assert.equal(classify('stale', falseStale), 'false');
});

test('stale is real when the receipt is older than the flag', () => {
  assert.equal(classify('stale', { ...falseStale, receipt_at_ms: 500 }), 'real');
});

test('stale is real when the newer receipt is outside ttl', () => {
  assert.equal(classify('stale', { ...falseStale, ttl_ms: 100 }), 'real');
});

test('source_down is false when the courier timestamp is fresh', () => {
  assert.equal(classify('source_down', {
    now_ms: 10_000, fresh_ms: 5_000, courier_at_ms: 8_000, generator_at_ms: 1,
  }), 'false');
});

test('source_down is real when both stamps are old', () => {
  assert.equal(classify('source_down', {
    now_ms: 10_000, fresh_ms: 1_000, courier_at_ms: 1, generator_at_ms: 2,
  }), 'real');
});

test('rejected is false when last_reject is older than the last accepted payload', () => {
  assert.equal(classify('rejected', { last_reject_at_ms: 10, last_accepted_at_ms: 20 }), 'false');
});

test('rejected is real when the reject is newer', () => {
  assert.equal(classify('rejected', { last_reject_at_ms: 30, last_accepted_at_ms: 20 }), 'real');
});

test('receipt_mismatch is false when the re-derived value equals the row', () => {
  assert.equal(classify('receipt_mismatch', { derived: 'abc', row_value: 'abc' }), 'false');
});

test('receipt_mismatch is real when the values differ', () => {
  assert.equal(classify('receipt_mismatch', { derived: 'abc', row_value: 'xyz' }), 'real');
});

test('tally keeps another day out and splits real vs false', () => {
  const counts = tallyLineEvents([
    { family: 'stale', at: '2026-12-04T01:00:00Z', ...falseStale },
    { family: 'stale', at: '2026-12-03T01:00:00Z', flagged_at_ms: 9, receipt_at_ms: 1, now_ms: 9, ttl_ms: 1 },
    { family: 'rejected', at: '2026-12-04T02:00:00Z', last_reject_at_ms: 5, last_accepted_at_ms: 1 },
  ], '2026-12-04');
  assert.equal(counts.stale_false, 1);
  assert.equal(counts.stale_real, 0);
  assert.equal(counts.rejected_real, 1);
});

test('child-start count and rescue average', () => {
  assert.equal(countChildStarts([
    { at: '2026-12-04T00:00:00Z', kind: 'child-start' },
    { at: '2026-12-04T00:00:00Z', text: 'patrol floor-event child-start --seat pm' },
    { at: '2026-12-03T00:00:00Z', kind: 'child-start' },
  ], '2026-12-04'), 2);
  const r = tallyRescues([
    { tag: 'rescue', at: '2026-12-04T00:00:00Z', ok: true, seconds: 10 },
    { tags: ['rescue'], at: '2026-12-04T01:00:00Z', ok: false, seconds: 30 },
  ], '2026-12-04');
  assert.equal(r.count, 2);
  assert.equal(r.success_pct, 50);
  assert.equal(r.avg_seconds, 20);
});
