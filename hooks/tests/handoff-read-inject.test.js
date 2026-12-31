'use strict';
// P3 integration: SessionStart's resume block carries exactly one handoff block for the four sources and every seat,
// from the seat store; AUTOPILOT_HANDOFF_READER=legacy keeps the old clear+pm path. Sandbox HOME, handoff root and a fake fleet.
require('../../scripts/lib/test-tmp').isolateTmp('hri-');
require('../../scripts/lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildResumeBlock } = require('../lib/pm-resume.js');
const { write } = require('../../scripts/handoff-write.js');

const ID1 = '01M8Q7AVS0DF2PRNWNXBK7J5H8';
const ID2 = '01M8Q7AVS0DF2PRNWNXBK7J5H9';
const TAG = '<seat-handoff ';
const count = (s, needle) => s.split(needle).length - 1;

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-inject-'));
  fs.writeFileSync(path.join(d, 'resume.txt'), `RESUME pm--claude 角色 pm\nIN_FLIGHT (1)\n  ${ID1} working x\nUNLANDED (0)\nNEEDS_REPLY (0)\n`);
  const stub = path.join(d, 'fleet');
  fs.writeFileSync(stub, `#!/bin/sh
case "$*" in
  *--check*) echo '{"last_operator":"${process.env.TEST_OPERATOR || '先做讀端'}"}' ;;
  tasks*) echo '[]' ;;
  *) cat "${d}/resume.txt" ;;
esac
`, { mode: 0o755 });
  const repo = path.join(d, 'repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const legacy = path.join(d, 'legacy');
  fs.mkdirSync(legacy);
  const env = { PATH: process.env.PATH, HOME: d, XDG_RUNTIME_DIR: d, FLEET_BIN: stub, AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root'), AUTOPILOT_MODEL_HANDOFF_DIR: legacy };
  const seatNote = (role) => ({
    intent: '接續交接 P3，讀端合一之後做整合測試與換版',
    next_steps: role === 'pm' ? [{ kind: 'act', text: '寫整合測試', ref: ID1 }] : [{ kind: 'wait', text: '等 PM 的 go', who: 'pm' }],
    decisions: [], traps: ['TRAP-MARK'], open_questions: [],
  });
  const put = (seat, role) => {
    const r = write({ seat, role, trigger: 'manual', noteObj: seatNote(role), env, cwd: repo, timeoutMs: 5000 });
    assert.strictEqual(r.exit, 0, r.error);
  };
  return { d, env, put, legacy, stub, repo, run: (payload, extraEnv = {}, opts = {}) => buildResumeBlock(payload, { env: { ...env, ...extraEnv }, ...opts }) };
}

const SEATS = [['cookys/h/pm--claude', 'pm--claude', 'pm'], ['cookys/h/autopilot--claude', 'autopilot--claude', 'worker']];

test('four sources x pm and worker seats: exactly one handoff block, with the model section', () => {
  const sb = sandbox();
  for (const [, seat, role] of SEATS) sb.put(seat, role);
  for (const [addr, seat] of SEATS) {
    for (const source of ['startup', 'clear', 'compact', 'resume']) {
      const out = sb.run({ source, session_id: `s-${seat}-${source}` }, { FLEET_ADDRESS: addr });
      assert.strictEqual(count(out, TAG), 1, `${seat}/${source}: one block`);
      assert.strictEqual(count(out, `seat="${seat}"`) >= 1, true);
      assert.ok(out.includes('TRAP-MARK') && out.includes('接續交接 P3'), `${seat}/${source}: model section present`);
      assert.ok(out.indexOf('<fleet-pm-resume') < out.indexOf(TAG), 'live resume first, handoff after');
      assert.ok(!out.includes('<handoff path='), 'no old-style handoff tag');
    }
  }
});

test('skipHandoff (the compaction checkpoint already carries the block): the resume block adds none', () => {
  const sb = sandbox();
  sb.put('pm--claude', 'pm');
  const out = sb.run({ source: 'compact', session_id: 's1' }, { FLEET_ADDRESS: SEATS[0][0] }, { skipHandoff: true });
  assert.strictEqual(count(out, TAG), 0);
  assert.ok(out.includes('<fleet-pm-resume'));
});

test('legacy switch: clear on the pm seat reads the old newest file (<handoff> tag), other sources and the store are not read', () => {
  const sb = sandbox();
  sb.put('pm--claude', 'pm');
  fs.writeFileSync(path.join(sb.legacy, 'old.md'), '## 目標\nLEGACY-MARK\n');
  const env = { FLEET_ADDRESS: SEATS[0][0], AUTOPILOT_HANDOFF_READER: 'legacy' };
  process.env.AUTOPILOT_MODEL_HANDOFF_DIR = sb.legacy; // the old reader (modelNotePath) looks at process.env
  let clear;
  try { clear = sb.run({ source: 'clear', session_id: 's1' }, env); } finally { delete process.env.AUTOPILOT_MODEL_HANDOFF_DIR; }
  assert.match(clear, /<handoff path=/);
  assert.ok(clear.includes('LEGACY-MARK') && !clear.includes(TAG) && !clear.includes('TRAP-MARK'));
  for (const source of ['startup', 'resume', 'compact']) {
    const o = sb.run({ source, session_id: 's1' }, env);
    assert.ok(!o.includes(TAG) && !o.includes('LEGACY-MARK'), source);
  }
  const worker = sb.run({ source: 'clear', session_id: 's2' }, { ...env, FLEET_ADDRESS: SEATS[1][0] });
  assert.ok(!worker.includes(TAG) && !worker.includes('LEGACY-MARK'), 'legacy: worker seats get nothing');
});

test('store mode, no store file for the seat: falls back to the old file marked 舊格式, still one block', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.legacy, 'old.md'), '## 目標\nLEGACY-MARK\n');
  const out = sb.run({ source: 'startup', session_id: 's1' }, { FLEET_ADDRESS: SEATS[1][0] });
  assert.strictEqual(count(out, TAG), 1);
  assert.match(out, /舊格式/);
  assert.ok(out.includes('LEGACY-MARK'));
});

test('store mode, nothing anywhere: one 無交接 line, no block, no throw', () => {
  const sb = sandbox();
  const out = sb.run({ source: 'startup', session_id: 's1' }, { FLEET_ADDRESS: SEATS[1][0] });
  assert.strictEqual(count(out, TAG), 0);
  assert.match(out, /無交接/);
});

test('pm seat: operator words that differ from the stored ones are shown before intent; a worker never asks for them', () => {
  const sb = sandbox();
  sb.put('pm--claude', 'pm'); // stored last_operator = 先做讀端 (stub default)
  process.env.TEST_OPERATOR = '改成先做 P4';
  const sb2 = sandbox(); // stub script reads TEST_OPERATOR at creation
  delete process.env.TEST_OPERATOR;
  fs.cpSync(path.join(sb.d, 'root'), path.join(sb2.d, 'root'), { recursive: true });
  const out = sb2.run({ source: 'clear', session_id: 's1' }, { FLEET_ADDRESS: SEATS[0][0] });
  const op = out.indexOf('操作員在交接之後說的話（優先於 intent）：改成先做 P4');
  assert.ok(op > 0 && op < out.indexOf('intent: 接續交接 P3'));
  const same = sb.run({ source: 'clear', session_id: 's1' }, { FLEET_ADDRESS: SEATS[0][0] });
  assert.ok(!same.includes('優先於 intent'));
});

test('fleet down: the failure line stays and the handoff block is still injected', () => {
  const sb = sandbox();
  sb.put('pm--claude', 'pm');
  const out = sb.run({ source: 'startup', session_id: 's1' }, { FLEET_ADDRESS: SEATS[0][0], FLEET_BIN: '/nonexistent/fleet' });
  assert.match(out, /狀態未知/);
  assert.strictEqual(count(out, TAG), 1);
});

test('compaction checkpoint (modelNoteSection / buildHandoff): store seat gets one block within the compact cap, no seat keeps the session file', () => {
  const sb = sandbox();
  sb.put('pm--claude', 'pm');
  const ch = require('../../scripts/lib/compaction-handoff.js');
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { FLEET_ADDRESS: SEATS[0][0], AUTOPILOT_HANDOFF_ROOT: sb.env.AUTOPILOT_HANDOFF_ROOT, AUTOPILOT_MODEL_HANDOFF_DIR: sb.legacy, FLEET_BIN: sb.stub });
    delete process.env.AUTOPILOT_HANDOFF_READER;
    const sink = {};
    const sec = ch.modelNoteSection({ sessionId: 's1', now: Date.now(), dirs: { handoff: sb.legacy }, cap: 6000, sink });
    assert.strictEqual(count(sec, TAG), 1);
    assert.ok(sec.includes('TRAP-MARK') && Buffer.byteLength(sec) <= 6000 && sink.store === true);
    // no fleet seat in store mode: unavailable, the session file is NOT read (single reader; PM 01M8QFYGTR (1))
    delete process.env.FLEET_ADDRESS; delete process.env.AUTOPILOT_FLEET_ADDRESS;
    fs.writeFileSync(path.join(sb.legacy, 's1.md'), '## 目標\nSESSION-FILE-MARK\n');
    const old = ch.modelNoteSection({ sessionId: 's1', now: Date.now() + 60000, dirs: { handoff: sb.legacy }, sleepMs: 1 });
    assert.ok(!old.includes('SESSION-FILE-MARK') && !old.includes(TAG) && /unresolved/.test(old));
    // legacy switch with a seat: the session file again
    process.env.FLEET_ADDRESS = SEATS[0][0]; process.env.AUTOPILOT_HANDOFF_READER = 'legacy';
    const lg = ch.modelNoteSection({ sessionId: 's1', now: Date.now() + 60000, dirs: { handoff: sb.legacy }, sleepMs: 1 });
    assert.ok(lg.includes('SESSION-FILE-MARK') && !lg.includes(TAG));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
