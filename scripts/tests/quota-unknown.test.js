'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { paceFromQuota } = require('../lib/quota-table');
const { selectEngine, loadPools, loadRoles } = require('../pace-select');
const now = new Date('2026-12-27T10:00:00Z');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-unknown-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const env = { HOME: home, AUTOPILOT_LIVE_DIR: home, AUTOPILOT_DISPATCH_RUNS_DIR: home, AUTOPILOT_TEST_CN_GATE_OFF: '1' };
const row = (harness, pct, extra = {}) => ({ kind: 'harness', harness, alias: harness, seven_day_pct: pct, last_read_ms: now.getTime(), windows: [{ kind: 'seven_day', used_pct: pct, resets_at_ms: now.getTime() + 86400000 }], ...extra });
const select = (rows, keys) => {
  const pace = paceFromQuota({ rows, now, env }).pace;
  const roles = { ...loadRoles(), implementer: keys, priority: { implementer: keys }, PACE_CEILING_PCT: 100 };
  return { pace, result: selectEngine({ pace, pools: loadPools(), roles, role: 'implementer', now, env, checkEndpoint: () => true, cwd: home }) };
};
test('stale codex is eligible as unknown, behind a current reading', () => {
  const stale = row('codex', 80, { stale: true });
  const alone = select([stale], ['codex']);
  assert.deepEqual(alone.pace.unknown, ['codex']);
  assert.equal(alone.result.engine, 'codex');
  assert.equal(alone.result.quota, 'unknown');
  assert.equal(alone.result.used_pct, null);
  const both = select([stale, row('agy', 4, { pool: 'gemini' })], ['codex', 'agy']);
  assert.equal(both.result.engine, 'agy');
  assert.equal(both.result.runner_up, 'codex');
});
test('agy pools are independent, and 96 remains usable while 100 is full', () => {
  const { pace, result } = select([row('agy', 4, { pool: 'gemini' }), row('agy', 100, { pool: 'claude_gpt' })], ['agy', 'agyclaude']);
  assert.equal(result.engine, 'agy');
  assert.equal(pace.weekly_full.agyclaude.used_pct, 100);
  assert.equal(result.candidates.find(c => c.engine === 'agyclaude').reason, 'over_ceiling');
  assert.equal(select([row('codex', 96)], ['codex']).result.engine, 'codex');
  assert.notEqual(select([row('codex', 100)], ['codex']).result.engine, 'codex');
});

test('a stale 100% reading with the reset ahead stays full', () => {
  assert.notEqual(select([row('codex', 100, { stale: true })], ['codex']).result.engine, 'codex');
});
