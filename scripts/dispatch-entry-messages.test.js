'use strict';
// dispatch-entry-messages.test.js — the three entry messages: the --engine idle-switch
// reminder, the expired route-table note staying off both streams, and a chained review
// that stops at a terminal naming its recorded reason in the reason and in 停下原因.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');
process.env.TMPDIR = mkTestTmp('dispatch-entry-messages-tmp-');
const entry = path.join(__dirname, 'dispatch.js');
const id = '01MAZ2KH0M8PA7RWEECFH80R8E';
const NOW = Date.now();

function fixture(t) {
  const root = mkTestTmp('dispatch-entry-messages-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const p = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 't@e.test');
  fs.writeFileSync(path.join(root, 'file.txt'), 'test\n'); git('add', 'file.txt'); git('commit', '-qm', 'initial');
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, '修改 file.txt\n## Acceptance\n```bash\ntrue\n```\n');
  const rail = path.join(root, 'rail.sh');
  fs.writeFileSync(rail, '#!/bin/bash\nprintf \'{"status":"committed","error":"test reason","tip_verify":{"status":"pass"}}\\n\'\n');
  const review = path.join(root, 'review.sh');
  fs.writeFileSync(review, '#!/bin/bash\nexit 0\n');
  const cfgDir = path.join(root, '.autopilot', 'dispatch-config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'autopilot-test.json'), JSON.stringify({ items: { 'engine_by_size.S': { value: ['qwen4-a3b'], until: new Date(NOW + 3600e3).toISOString() } } }));
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), AUTOPILOT_FLEET_ADDRESS: 'autopilot-test', DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_REVIEW: review, DISPATCH_ENTRY_PROBE: 'off', DISPATCH_ENTRY_IDLE_MS: '900000', DISPATCH_ENTRY_POLL_MS: '50' };
  delete env.FLEET_TRAIN_BUILD_HOST;
  const run = (args = [], envExtra = {}) => spawnSync(process.execPath, [entry, id, brief, 'S', '--repo', root, '--base', 'HEAD', ...args], { cwd: root, env: { ...env, ...envExtra }, encoding: 'utf8', timeout: 60000 });
  const summary = r => { assert.equal(r.status, 0, `dispatch rc=${r.status}\n${r.stdout}\n${r.stderr}`); return JSON.parse(r.stdout.trim().split('\n').at(-1)); };
  const writeTable = obj => { const f = path.join(env.XDG_STATE_HOME, 'fleet', 'route-table.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(obj)); };
  return { root, env, run, summary, writeTable };
}

test('--engine prints the idle-switch reminder with the configured minutes', t => {
  const f = fixture(t);
  const r = f.run(['--engine', 'codex:gpt-5.2-codex'], { DISPATCH_ENTRY_IDLE_MS: '1200000' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.split('\n').includes('提醒：指定的引擎 codex:gpt-5.2-codex 若 20 分鐘沒有任何改動，會停掉它自動換下一個引擎'), r.stdout);
});

test('no --engine, no reminder', t => {
  const f = fixture(t);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!/提醒：指定的引擎/.test(r.stdout), r.stdout);
});

test('a forward target suppresses the --engine reminder', t => {
  const f = fixture(t);
  const r = f.run(['--engine', 'codex:gpt-5.2-codex'], { FLEET_TRAIN_BUILD_HOST: 'ns/build/seat' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /這次引擎在 ns\/build\/seat 跑/);
  assert.ok(!/提醒：指定的引擎/.test(r.stdout), r.stdout);
});

test('--help states the default 15-minute idle switch', () => {
  const r = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /給 --engine 時，指定的引擎若 15 分鐘沒有任何改動，會停掉它自動換下一個引擎/);
});

test('expired route-table override prints no route line on either stream', t => {
  const f = fixture(t);
  f.writeTable({ schema: 'route.v1', defaults: {}, overrides: [{ id: 'r1', role: 'impl-S', seats: ['*'], engines: [{ runner: 'codex', model: 'gpt-5.2-codex', class: 'cloud' }], reason: 'hub 要換', from: NOW - 7200e3, until: NOW - 3600e3, at: NOW - 7200e3 }] });
  const r = f.run();
  const s = f.summary(r);
  assert.equal(s.attempts[0].engine, 'qwen4-a3b');
  assert.equal('model_source' in s, false);
  assert.ok(!/已過期|模型來源/.test(r.stdout + r.stderr), r.stdout + r.stderr);
});

function reviewWithState(t, state, exit = 1) {
  const f = fixture(t);
  const stateFile = path.join(f.root, 'review-state.json');
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, `#!/bin/bash\ncat '${stateFile}'\nexit ${exit}\n`);
  return f;
}

test('chainReview names detail.impl_reason first and prints 停下原因 before 下一步', t => {
  const f = reviewWithState(t, { task: id, terminal: 'escalated', detail: { impl_reason: '實作停在邊界', reason: '其他原因' } });
  const r = f.run();
  const lines = r.stdout.trim().split('\n');
  const s = JSON.parse(lines.at(-1));
  assert.equal(s.review.terminal, 'escalated');
  assert.equal(s.review.reason, 'ticket-run 停在 escalated：實作停在邊界');
  const stopAt = lines.indexOf('停下原因：ticket-run 停在 escalated：實作停在邊界');
  const nextAt = lines.findIndex(l => l.startsWith('下一步：'));
  assert.ok(stopAt >= 0, r.stdout);
  assert.ok(nextAt > stopAt, r.stdout);
});

test('chainReview falls back to detail.reason, then to a string detail', t => {
  const a = reviewWithState(t, { task: id, terminal: 'no_verdict', detail: { reason: 'reviewer endpoint refused' } });
  assert.equal(a.summary(a.run()).review.reason, 'ticket-run 停在 no_verdict：reviewer endpoint refused');
  const b = reviewWithState(t, { task: id, terminal: 'hot_path', detail: '直接寫的原因' });
  assert.equal(b.summary(b.run()).review.reason, 'ticket-run 停在 hot_path：直接寫的原因');
});

test('chainReview with no recorded reason says 紀錄沒寫原因', t => {
  const f = reviewWithState(t, { task: id, terminal: 'red', detail: {} });
  const s = f.summary(f.run());
  assert.equal(s.review.reason, 'ticket-run 停在 red：紀錄沒寫原因');
  assert.ok(f.run().stdout.includes('停下原因：ticket-run 停在 red：紀錄沒寫原因'));
});
