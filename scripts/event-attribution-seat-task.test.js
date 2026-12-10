'use strict';
// seatTaskFor: a task closed inside the turn still owns the turn's spend (PM 01M9FATVER, ledger gap 01M94GAGT4).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { seatTaskFor } = require('./lib/event-attribution.js');

const ME = 'ns/courier/seat--claude';
const T1 = '01M9AAAAAAAAAAAAAAAAAAAAAA';
const row = (id) => ({ task_id: id, state: 'running', assignee_addr: ME, last_progress_at: '2026-12-10T00:00:00Z' });
function withCache(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-seat-task-'));
  try { return fn(path.join(dir, 'c.json')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('a task seen open earlier and closed within 30 min still attributes the turn', () => withCache((cacheFile) => {
  const t0 = 1_000_000_000;
  assert.equal(seatTaskFor({ member: ME, sessionId: 's', cacheFile, list: () => [row(T1)], now: t0 }), T1);
  assert.equal(seatTaskFor({ member: ME, sessionId: 's', cacheFile, list: () => [], now: t0 + 10 * 60 * 1000 }), T1);
}));

test('negative: past 30 min with no open task gives null', () => withCache((cacheFile) => {
  const t0 = 1_000_000_000;
  seatTaskFor({ member: ME, sessionId: 's', cacheFile, list: () => [row(T1)], now: t0 });
  assert.equal(seatTaskFor({ member: ME, sessionId: 's', cacheFile, list: () => [], now: t0 + 31 * 60 * 1000 }), null);
}));

test('the grace does not chain: it keeps the original sighting time', () => withCache((cacheFile) => {
  const t0 = 1_000_000_000;
  seatTaskFor({ member: ME, sessionId: 's', cacheFile, list: () => [row(T1)], now: t0 });
  assert.equal(seatTaskFor({ member: ME, sessionId: 's', cacheFile, list: () => [], now: t0 + 20 * 60 * 1000 }), T1);
  assert.equal(seatTaskFor({ member: ME, sessionId: 's', cacheFile, list: () => [], now: t0 + 35 * 60 * 1000 }), null);
}));

test('a newly open task wins over the remembered one', () => withCache((cacheFile) => {
  const T2 = '01M9BBBBBBBBBBBBBBBBBBBBBB';
  const t0 = 1_000_000_000;
  seatTaskFor({ member: ME, sessionId: 's', cacheFile, list: () => [row(T1)], now: t0 });
  assert.equal(seatTaskFor({ member: ME, sessionId: 's', cacheFile, list: () => [row(T2)], now: t0 + 5 * 60 * 1000 }), T2);
}));
