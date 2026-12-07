'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { measure, parseArgs } = require('./wake-turns-report.js');

const NOW = '2026-12-07T00:00:00Z';
const IN = '2026-12-05T00:00:00Z';
const OUT = '2026-11-01T00:00:00Z';

function stateDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-report-'));
  for (const [name, rows] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
  }
  return dir;
}

test('counts stop blocks and notices inside the window only, skips torn lines, lists missing logs', async () => {
  const dir = stateDir({
    'stop-aggregator-audit.jsonl': [{ verdict: 'block', at: IN }, { verdict: 'allow', at: IN }, { verdict: 'block', at: OUT }, '{torn'],
    'guard-stats.jsonl': [
      { hook: 'decision-unbound-stop', result: 'block', at: IN },
      { hook: 'advisory-relay', result: 'warn', at: IN },
      { hook: 'cost-tracker', result: 'block', at: IN },
    ],
    'patrol-notices.jsonl': [{ ts: IN, seat: 'me', kind: 'unknown_stop' }, { ts: IN, seat: 'other' }],
  });
  const r = await measure({ seat: 'me', windowDays: 7, stateDir: dir, now: NOW });
  assert.equal(r.stop_hook_turns, 2);
  assert.equal(r.notice_turns, 2);
  assert.deepEqual(r.missing, ['wake-log.jsonl']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('wake-log rows add emitted turns and digested savings', async () => {
  const dir = stateDir({
    'wake-log.jsonl': [
      { at: IN, kind: 'stop_block' }, { at: IN, kind: 'digested_stop' }, { at: IN, kind: 'digested_stop' },
      { at: IN, kind: 'notice' }, { at: IN, kind: 'digested_notice' },
    ],
  });
  const r = await measure({ seat: 'me', windowDays: 7, stateDir: dir, now: NOW });
  assert.equal(r.stop_hook_turns, 1);
  assert.equal(r.notice_turns, 1);
  assert.equal(r.digested_stop, 2);
  assert.equal(r.digested_notice, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('parseArgs rejects bad input and the CLI prints one JSON object', () => {
  assert.throws(() => parseArgs(['--window', '0'], {}), /positive/);
  assert.throws(() => parseArgs(['--nope'], {}), /unknown/);
  const dir = stateDir({ 'wake-log.jsonl': [{ at: IN, kind: 'stop_block' }] });
  const res = spawnSync(process.execPath, [path.join(__dirname, 'wake-turns-report.js'), '--state-dir', dir, '--now', NOW, '--seat', 'me'], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.equal(JSON.parse(res.stdout).stop_hook_turns, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
