#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LIVE = fs.mkdtempSync(path.join(os.tmpdir(), 'pmrb-'));
fs.chmodSync(LIVE, 0o700);
process.env.AUTOPILOT_LIVE_DIR = LIVE;
process.env.CLAUDE_CODE_SESSION_ID = 'sess-A';

const rb = require('./lib/pm-readback.js');
const { main } = require('./pm-task-readback.js');
const { decide } = require('../hooks/pm-terminal-call-guard.js');

const A = '01M8NBBPZ1E5H01C4AD0X41TD6';
const B = '01M8NB95C6YD00CKJR5AZ8T52T';
const env = { AUTOPILOT_PM_READBACK: '1', AUTOPILOT_LIVE_DIR: LIVE, AUTOPILOT_CONFIG_FILE: path.join(LIVE, 'none.json') };
const task = (id, over = {}) => ({
  task_id: id, state: 'waiting', title: 't', next_step: 'x', progress: 'p', waiting_on: null, next_evidence_due: null,
  done_when: { total: 1, checked: 0 }, done_when_items: [{ id: 'i1', text: '未勾項', checked: false }],
  comments: [{ id: 'c1', author: { member: 'pm--claude' }, text: '放行條件 canary' }, { id: 'c2', author: { member: 'courier' }, text: 'sys' }],
  ...over,
});
const live = { [A]: task(A), [B]: task(B) };
const showTask = (id) => (live[id] ? { ok: true, task: live[id] } : { ok: false, why: 'nope' });
const accept = (id, sid = 'sess-A') => ({ session_id: sid, tool_name: 'Bash', tool_input: { command: `fleet task accept ${id}` } });
const quiet = (fn) => { const w = process.stdout.write; process.stdout.write = () => true; try { return fn(); } finally { process.stdout.write = w; } };

test('summary shows unchecked items and the latest non-system comments, not system ones', () => {
  const s = rb.summarize(task(A));
  assert.match(s, /未勾項/);
  assert.match(s, /放行條件 canary/);
  assert.doesNotMatch(s, /sys/);
});

test('no read-back: a literal accept is refused with the read-back command', () => {
  rb.bumpEpoch('sess-A', env);
  const p = decide(accept(A), env, { showTask });
  assert.ok(p && p.join('').includes('pm-task-readback.js'), String(p));
});

test('disabled by default: same call passes when read-back is not required', () => {
  assert.equal(decide(accept(A), { ...env, AUTOPILOT_PM_READBACK: undefined }, { showTask }), null);
});

test('after a successful batch read-back the call passes; only the read ids pass', () => {
  rb.bumpEpoch('sess-A', env);
  assert.equal(quiet(() => main([A], { showTask })), 0);
  assert.equal(decide(accept(A), env, { showTask }), null);
  assert.ok(decide(accept(B), env, { showTask }), 'B was not read back');
});

test('the task changed after the read-back: refused until read again', () => {
  rb.bumpEpoch('sess-A', env);
  quiet(() => main([A], { showTask }));
  live[A] = task(A, { comments: [...live[A].comments, { id: 'c3', author: { member: 'pm--claude' }, text: '新條件' }] });
  assert.ok(decide(accept(A), env, { showTask }));
  quiet(() => main([A], { showTask }));
  assert.equal(decide(accept(A), env, { showTask }), null);
  live[A] = task(A);
});

test('a new compaction epoch voids earlier credentials', () => {
  rb.bumpEpoch('sess-A', env);
  quiet(() => main([A], { showTask }));
  assert.equal(decide(accept(A), env, { showTask }), null);
  rb.bumpEpoch('sess-A', env);
  assert.ok(decide(accept(A), env, { showTask }));
});

test('credentials are per session', () => {
  rb.bumpEpoch('sess-A', env);
  quiet(() => main([A], { showTask }));
  assert.ok(decide(accept(A, 'sess-B'), env, { showTask }));
});

test('a failed read-back records nothing and lists the id as 待補', () => {
  rb.bumpEpoch('sess-A', env);
  const missing = '01M8ZZZZZZZZZZZZZZZZZZZZZZ';
  let out = '';
  const w = process.stdout.write;
  process.stdout.write = (s) => { out += s; return true; };
  let code;
  try { code = main([A, missing], { showTask }); } finally { process.stdout.write = w; }
  assert.equal(code, 1);
  assert.match(out, /待補/);
  assert.equal(rb.hasCred('sess-A', missing, env), null);
});

test('batch limit and short ids are refused', () => {
  const ids = Array.from({ length: 9 }, (_, i) => `01M8NBBPZ1E5H01C4AD0X41TD${i}`.slice(0, 26));
  assert.equal(main(ids), 2);
  assert.equal(main(['01M895DH0Z']), 2);
});

test('MCP terminal tools need the credential as well', () => {
  rb.bumpEpoch('sess-A', env);
  const call = { session_id: 'sess-A', tool_name: 'mcp__fleet__task_accept', tool_input: { task_id: A } };
  assert.ok(decide(call, env, { showTask }));
  quiet(() => main([A], { showTask }));
  assert.equal(decide(call, env, { showTask }), null);
});

test('negative control: ignoring the epoch lets a voided credential through', () => {
  const src = fs.readFileSync(path.join(__dirname, 'lib', 'pm-readback.js'), 'utf8');
  const mutated = src
    .replace('c.epoch === (s.epoch || 0) ? c.version : null', 'c ? c.version : null')
    .replace('creds: {} }, env);', 'creds: s.creds }, env);');
  assert.notEqual(mutated, src);
  const file = path.join(__dirname, 'lib', `.mut-pm-readback-${process.pid}.js`);
  fs.writeFileSync(file, mutated);
  try {
    const mut = require(file);
    mut.bumpEpoch('sess-N', env);
    mut.recordCred('sess-N', A, rb.version(live[A]), env);
    mut.bumpEpoch('sess-N', env);
    // real lib says voided, mutant still holds the credential
    assert.equal(rb.hasCred('sess-N', A, env), null);
    assert.notEqual(mut.hasCred('sess-N', A, env), null);
  } finally { fs.rmSync(file, { force: true }); }
});

test('end to end: the id the script sees in its env is the id the hook gets in its input', () => {
  const sid = 'e2e-session-1';
  const { spawnSync } = require('node:child_process');
  rb.bumpEpoch(sid, env);
  const r = spawnSync(process.execPath, ['-e', `
    process.env.CLAUDE_CODE_SESSION_ID = ${JSON.stringify(sid)};
    const { main } = require(${JSON.stringify(path.join(__dirname, 'pm-task-readback.js'))});
    const t = ${JSON.stringify(task(A))};
    process.exit(main([${JSON.stringify(A)}], { showTask: () => ({ ok: true, task: t }) }));
  `], { env: { ...process.env, AUTOPILOT_LIVE_DIR: LIVE }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(decide(accept(A, sid), env, { showTask }), null);
  assert.ok(decide(accept(A, 'someone-else'), env, { showTask }));
});

test('no session id: the script refuses, and the hook does not guess', () => {
  const saved = process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  try { assert.equal(main([A], { showTask }), 2); } finally { process.env.CLAUDE_CODE_SESSION_ID = saved; }
  assert.equal(decide({ tool_name: 'Bash', tool_input: { command: `fleet task accept ${A}` } }, env, { showTask }), null);
});
