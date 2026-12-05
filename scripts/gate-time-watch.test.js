'use strict';
// node --test scripts/gate-time-watch.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const JS = path.join(__dirname, 'gate-time-watch.js');
const DAY = 86400000;

function setup({ runs, durations = [], reds = [], list = '[]', listFails = false }) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-'));
  const iso = new Date().toISOString();
  fs.writeFileSync(path.join(d, 'gate-runs.tsv'), runs.map((s) => `${iso}\t${s}\tfast\t-\n`).join(''));
  fs.writeFileSync(path.join(d, 'test-durations.tsv'), durations.map(([p, s]) => `${p}\t${s}\n`).join(''));
  fs.writeFileSync(path.join(d, 'test-reds.tsv'), reds.map(([p, days]) => `${new Date(Date.now() - days * DAY).toISOString()}\t${p}\tfail\t-\n`).join(''));
  fs.writeFileSync(path.join(d, 'list.json'), list);
  const log = path.join(d, 'open.log');
  const env = {
    ...process.env,
    AUTOPILOT_TEST_DURATIONS_FILE: path.join(d, 'test-durations.tsv'),
    AUTOPILOT_GATE_WATCH_OPEN_CMD: `{ echo "$1"; cat; } >> ${JSON.stringify(log)}`,
    AUTOPILOT_GATE_WATCH_LIST_CMD: listFails ? 'exit 1' : `cat ${JSON.stringify(path.join(d, 'list.json'))}`,
  };
  const r = spawnSync(process.execPath, [JS], { env, encoding: 'utf8' });
  return { r, opened: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

test('p50 over 300s triggers and opens one task with slowest and candidates', () => {
  const { r, opened } = setup({ runs: [310, 320, 330, 340, 350], durations: [['a.test.js', 50], ['b.test.js', 5]] });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(opened, /^gate 超時：砍測試\n/);
  assert.match(opened, /a\.test\.js 50s/);
});

test('negative control: normal runs do not trigger and print nothing', () => {
  const { r, opened } = setup({ runs: [100, 120, 90, 110, 130], durations: [['a.test.js', 50]] });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(opened, '');
  assert.strictEqual(r.stdout + r.stderr, '');
});

test('a single run over 600s triggers even when p50 is low', () => {
  const { opened } = setup({ runs: [100, 100, 100, 700], durations: [['a.test.js', 20]] });
  assert.ok(opened.includes('gate 超時：砍測試'));
});

test('14-day boundary: failed 13 days ago is not a candidate, 15 days ago is', () => {
  const { opened } = setup({
    runs: [400, 400, 400],
    durations: [['recent.test.js', 30], ['old.test.js', 30], ['never.test.js', 30], ['fast.test.js', 3]],
    reds: [['recent.test.js', 13], ['old.test.js', 15]],
  });
  const cand = opened.split('刪除候選')[1];
  assert.ok(!cand.includes('recent.test.js'));
  assert.ok(cand.includes('old.test.js'));
  assert.ok(cand.includes('never.test.js'));
  assert.ok(!cand.includes('fast.test.js'));
});

test('idempotent: an open task with the same title is not reopened; a done one is', () => {
  const open = setup({ runs: [400, 400, 400], list: JSON.stringify([{ title: 'gate 超時：砍測試', state: 'running' }]) });
  assert.strictEqual(open.r.status, 0);
  assert.strictEqual(open.opened, '');
  const done = setup({ runs: [400, 400, 400], list: JSON.stringify([{ title: 'gate 超時：砍測試', state: 'done' }]) });
  assert.ok(done.opened.includes('gate 超時'));
});

test('listing failure is unknown state: exit 3, nothing opened', () => {
  const { r, opened } = setup({ runs: [400, 400, 400], listFails: true });
  assert.strictEqual(r.status, 3);
  assert.match(r.stderr, /state unknown/);
  assert.strictEqual(opened, '');
});
