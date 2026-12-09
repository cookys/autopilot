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

function setup({ runs, kind = 'fast', durations = [], reds = [], list = '[]', listFails = false, extraEnv = {}, dirOverride }) {
  const d = dirOverride || fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-'));
  const iso = new Date().toISOString();
  fs.writeFileSync(path.join(d, 'gate-runs.tsv'), runs.map((s) => `${iso}\t${s}\t${kind}\t-\n`).join(''));
  fs.writeFileSync(path.join(d, 'test-durations.tsv'), durations.map(([p, s]) => `${p}\t${s}\n`).join(''));
  fs.writeFileSync(path.join(d, 'test-reds.tsv'), reds.map(([p, days]) => `${new Date(Date.now() - days * DAY).toISOString()}\t${p}\tfail\t-\n`).join(''));
  fs.writeFileSync(path.join(d, 'list.json'), list);
  const log = path.join(d, 'open.log');
  const env = {
    ...process.env,
    ...extraEnv,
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

test('post-merge full/selective runs never count: one 2993s full row in a sandbox HOME does not open the task', () => {
  for (const kind of ['full', 'selective']) {
    const { r, opened } = setup({ runs: [2993], kind, durations: [['a.test.js', 50]] });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(opened, '');
  }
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

// Real-fleet path with a fake `fleet` on PATH (no *_CMD overrides).
function fakeFleet({ extraEnv = {}, runsSec = [400, 400, 400], openOut = 'OPENID00000000000000000001 open', commentRc = 0, listJson = '[]', showJson = '{"comments":[]}' }) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-fleet-'));
  const bin = path.join(d, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(d, 'calls.log');
  fs.writeFileSync(path.join(d, 'list.json'), listJson);
  fs.writeFileSync(path.join(d, 'show.json'), showJson);
  fs.writeFileSync(path.join(bin, 'fleet'), `#!/bin/sh
echo "$1 $2" >> ${JSON.stringify(log)}
case "$1 $2" in
  "tasks --mine") cat ${JSON.stringify(path.join(d, 'list.json'))} ;;
  "task open") echo ${JSON.stringify(openOut)} ;;
  "task comment") exit ${commentRc} ;;
  "task show") cat ${JSON.stringify(path.join(d, 'show.json'))} ;;
esac
`, { mode: 0o755 });
  const runs = path.join(d, 'gate-runs.tsv');
  const iso = new Date().toISOString();
  fs.writeFileSync(runs, runsSec.map((s) => `${iso}\t${s}\tfast\t-\n`).join(''));
  fs.writeFileSync(path.join(d, 'test-durations.tsv'), 'a.test.js\t50\n');
  fs.writeFileSync(path.join(d, 'test-reds.tsv'), '');
  const env = { ...process.env, ...extraEnv, PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_TEST_DURATIONS_FILE: path.join(d, 'test-durations.tsv') };
  delete env.AUTOPILOT_GATE_WATCH_OPEN_CMD;
  delete env.AUTOPILOT_GATE_WATCH_LIST_CMD;
  const r = spawnSync(process.execPath, [JS], { env, encoding: 'utf8' });
  return { r, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

test('open succeeds but no task id in output: exit 3, no comment', () => {
  const { r, calls } = fakeFleet({ openOut: 'opened (no id)' });
  assert.strictEqual(r.status, 3);
  assert.ok(!calls.includes('task comment'));
});

test('open succeeds but comment fails: exit 3 (body missing is not success)', () => {
  const { r } = fakeFleet({ commentRc: 1 });
  assert.strictEqual(r.status, 3);
  assert.match(r.stderr, /opening the task failed/);
});

test('happy path: open then comment, exit 0 and one line on stdout', () => {
  const { r, calls } = fakeFleet({});
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(calls, /task open[\s\S]*task comment/);
  assert.match(r.stdout, /opened/);
});

test('existing title-only task without body gets the body attached; with body it is left alone', () => {
  const list = JSON.stringify([{ task_id: 'EXIST00000000000000000001', title: 'gate 超時：砍測試', state: 'running' }]);
  const bare = fakeFleet({ listJson: list });
  assert.strictEqual(bare.r.status, 0, bare.r.stderr);
  assert.match(bare.calls, /task comment/);
  assert.ok(!bare.calls.includes('task open'));
  const full = fakeFleet({ listJson: list, showJson: JSON.stringify({ comments: [{ text: '最慢 10 項：\nx' }] }) });
  assert.strictEqual(full.r.status, 0);
  assert.ok(!full.calls.includes('task comment'));
});

test('14-day review: silent before the date; after it opens once, split by red record, marker blocks a second', () => {
  const durations = [['never.test.js', 30], ['red.test.js', 40], ['fast.test.js', 3]];
  const reds = [['red.test.js', 2]];
  const before = setup({ runs: [100], durations, reds, extraEnv: { AUTOPILOT_GATE_REVIEW_AT: '2999-01-01T00:00:00Z' } });
  assert.strictEqual(before.opened, '');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-rv-'));
  const env = { AUTOPILOT_GATE_REVIEW_AT: '2000-01-01T00:00:00Z' };
  const first = setup({ runs: [100], durations, reds, extraEnv: env, dirOverride: d });
  assert.strictEqual(first.r.status, 0, first.r.stderr);
  assert.match(first.opened, /^移出 gate 的測試：14 天判定\n/);
  const [delPart, backPart] = first.opened.split('放回 gate');
  assert.ok(delPart.includes('never.test.js 30s') && !delPart.includes('red.test.js') && !delPart.includes('fast.test.js'));
  assert.ok(backPart.includes('red.test.js 40s') && !backPart.includes('never.test.js'));
  fs.rmSync(path.join(d, 'open.log'));
  const second = setup({ runs: [100], durations, reds, extraEnv: env, dirOverride: d });
  assert.strictEqual(second.opened, '');
});

test('review task: an existing one (any state) is reused, never duplicated; marker is written', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-rv2-'));
  const list = JSON.stringify([{ title: '移出 gate 的測試：14 天判定', state: 'done' }]);
  const r = setup({ runs: [100], durations: [['n.test.js', 30]], list, extraEnv: { AUTOPILOT_GATE_REVIEW_AT: '2000-01-01T00:00:00Z' }, dirOverride: d });
  assert.strictEqual(r.r.status, 0, r.r.stderr);
  assert.strictEqual(r.opened, '');
  assert.ok(fs.existsSync(path.join(d, 'gate-14d-review-opened')));
});

test('review task: unreadable task list is exit 3 and nothing is opened', () => {
  const r = setup({ runs: [100], durations: [['n.test.js', 30]], listFails: true, extraEnv: { AUTOPILOT_GATE_REVIEW_AT: '2000-01-01T00:00:00Z' } });
  assert.strictEqual(r.r.status, 3);
  assert.strictEqual(r.opened, '');
});

test('review task: a title-only task from a failed comment gets its body, then the marker', () => {
  const list = JSON.stringify([{ task_id: 'REVIEW0000000000000000001A', title: '移出 gate 的測試：14 天判定', state: 'running' }]);
  const f = fakeFleet({ listJson: list, runsSec: [100], extraEnv: { AUTOPILOT_GATE_REVIEW_AT: '2000-01-01T00:00:00Z' } });
  assert.strictEqual(f.r.status, 0, f.r.stderr);
  assert.match(f.calls, /task comment/);
  assert.ok(!f.calls.includes('task open'));
});

test('--review-list prints the complete lists past the 3500-byte task cap and has no side effects', () => {
  const durations = Array.from({ length: 150 }, (_, i) => [`suites/long-name-padding-padding-${i}.test.js`, 20 + i]);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-rl-'));
  fs.writeFileSync(path.join(d, 'test-durations.tsv'), durations.map(([p, s]) => `${p}\t${s}\n`).join(''));
  const r = spawnSync(process.execPath, [JS, '--review-list'], { env: { ...process.env, AUTOPILOT_TEST_DURATIONS_FILE: path.join(d, 'test-durations.tsv') }, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(Buffer.byteLength(r.stdout) > 3500);
  assert.ok(r.stdout.includes('long-name-padding-padding-0.test.js') && r.stdout.includes('long-name-padding-padding-149.test.js'));
  assert.ok(!r.stdout.includes('截斷'));
  assert.strictEqual(fs.existsSync(path.join(d, 'gate-14d-review-opened')), false);
});
