#!/usr/bin/env node
'use strict';
process.env.AUTOPILOT_FLEET_READ_CACHE = '0'; // these fixtures rewrite their fake fleet between reads of one task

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
  done_when: { total: 1, checked: 0 }, done_when_items: [{ id: 'i1', text: '未勾項', checked: false, evidence: 'sha:abc1234' }],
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

test('summary keeps every [extend:ask] and [extend:scope-add] comment in full, including ones older than the last three', () => {
  const old = '[extend:scope-add] 較早的範圍追加，不在最近三則裡';
  const multiline = '[extend:ask] 第一行\n第二行仍要全文';
  const long = '[extend:ask]' + '延'.repeat(4000);
  const s = rb.summarize(task(A, {
    comments: [
      { id: 'old', author: { member: 'courier' }, text: old },
      { id: 'h1', author: { member: 'pm--claude' }, text: '一' },
      { id: 'h2', author: { member: 'pm--claude' }, text: '二' },
      { id: 'h3', author: { member: 'pm--claude' }, text: '三' },
      { id: 'h4', author: { member: 'pm--claude' }, text: '四' },
      { id: 'ml', author: { member: 'pm--claude' }, text: multiline },
      { id: 'long', author: { member: 'courier' }, text: long },
      { id: 'nope', author: { member: 'pm--claude' }, text: '普通留言 [extend:ask] 不是開頭' },
    ],
  }));
  assert.ok(s.includes(old), 'older extend comment missing');
  assert.ok(s.includes(multiline), 'newline inside an extend comment was flattened');
  assert.ok(s.includes(long), 'long extend comment was truncated');
  assert.equal(s.split('普通留言 [extend:ask] 不是開頭').length - 1, 1);
});

test('showTask passes timeout through and defaults to 20s', () => {
  const seen = [];
  const run = (bin, args, opts) => { seen.push(opts.timeout); return { status: 1, stdout: '', stderr: 'no' }; };
  rb.showTask(A, { run, timeout: 3500 });
  rb.showTask(A, { run });
  assert.deepEqual(seen, [3500, 20000]);
});

test('showTask passes maxBuffer 16 MiB: a large show is read, a 1 MiB buffer is refused', () => {
  const big = task(A, { progress: 'p'.repeat(2 * 1024 * 1024) });
  const payload = JSON.stringify(big);
  const run = (bin, args, opts) => {
    if (!(opts.maxBuffer >= payload.length)) return { status: null, stdout: '', stderr: 'stdout maxBuffer exceeded' };
    return { status: 0, stdout: payload, stderr: '' };
  };
  const good = rb.showTask(A, { run });
  assert.equal(good.ok, true);
  assert.equal(good.task.progress.length, 2 * 1024 * 1024);
  const bad = run('fleet', ['task', 'show', A, '--json'], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  assert.equal(bad.status, null);
  assert.match(bad.stderr, /maxBuffer/);
});

test('a non-null degraded_reason is unread: listed under 待補, no credential, and it voids an older credential', () => {
  rb.bumpEpoch('sess-A', env);
  assert.equal(quiet(() => main([A], { showTask })), 0);
  assert.equal(decide(accept(A), env, { showTask }), null);
  live[A] = task(A, { degraded_reason: 'courier 落後' });
  let out = '';
  const w = process.stdout.write;
  process.stdout.write = (s) => { out += s; return true; };
  let code;
  try { code = main([A], { showTask }); } finally { process.stdout.write = w; }
  assert.equal(code, 1);
  assert.match(out, /待補/);
  assert.match(out, /降級未讀：courier 落後/);
  assert.doesNotMatch(out, /## /);
  assert.ok(decide(accept(A), env, { showTask }), 'degraded task must not keep the earlier credential');
  live[A] = task(A, { degraded_reason: null });
  assert.equal(quiet(() => main([A], { showTask })), 0);
  assert.equal(decide(accept(A), env, { showTask }), null);
  live[A] = task(A);
});

test('negative control: dropping the degraded check records a credential', () => {
  const src = fs.readFileSync(path.join(__dirname, 'pm-task-readback.js'), 'utf8');
  const from = 'if (degraded) { failed.push(`${id}（${degraded}）`); continue; }';
  assert.ok(src.includes(from));
  const file = path.join(__dirname, `.mut-degraded-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, 'if (false) { failed.push(`${id}（${degraded}）`); continue; }'));
  const saved = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = 'sess-D';
  try {
    const mut = require(file);
    rb.bumpEpoch('sess-D', env);
    live[A] = task(A, { degraded_reason: '仍被當已讀' });
    assert.equal(quiet(() => main([A], { showTask })), 1);
    assert.equal(rb.hasCred('sess-D', A, env), null);
    assert.equal(quiet(() => mut.main([A], { showTask })), 0);
    assert.notEqual(rb.hasCred('sess-D', A, env), null);
  } finally {
    process.env.CLAUDE_CODE_SESSION_ID = saved;
    fs.rmSync(file, { force: true });
    live[A] = task(A);
  }
});

test('negative control: dropping the extend filter hides an older extend comment', () => {
  const src = fs.readFileSync(path.join(__dirname, 'lib', 'pm-readback.js'), 'utf8');
  const from = "/^\\[extend:(?:ask|scope-add)\\]/";
  assert.ok(src.includes(from));
  const file = path.join(__dirname, 'lib', `.mut-extend-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, '/^a string that matches nothing/'));
  try {
    const mut = require(file);
    const body = task(A, { comments: [{ id: 'old', author: { member: 'courier' }, text: '[extend:ask] 必須印出' }] });
    assert.match(rb.summarize(body), /\[extend:ask\] 必須印出/);
    assert.doesNotMatch(mut.summarize(body), /\[extend:ask\] 必須印出/);
  } finally { fs.rmSync(file, { force: true }); }
});

test('real script: extend comments are printed and a degraded task is left under 待補', () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmrb-spawn-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const taskFile = path.join(dir, 'task.json');
  const long = '[extend:scope-add] ' + '範圍'.repeat(1500);
  fs.writeFileSync(taskFile, JSON.stringify(task(A, {
    comments: [
      { id: 'old', author: { member: 'courier' }, text: '[extend:ask] 舊請求' },
      { id: 'h1', author: { member: 'pm--claude' }, text: '一' },
      { id: 'h2', author: { member: 'pm--claude' }, text: '二' },
      { id: 'h3', author: { member: 'pm--claude' }, text: '三' },
      { id: 'h4', author: { member: 'pm--claude' }, text: long },
    ],
  })));
  fs.writeFileSync(path.join(bin, 'fleet'), '#!/bin/sh\ncat "$FLEET_TASK_JSON"\nexit 0\n', { mode: 0o755 });
  const baseEnv = {
    ...process.env, CLAUDE_CODE_SESSION_ID: 'spawn-ok', AUTOPILOT_LIVE_DIR: dir,
    PATH: `${bin}:${process.env.PATH}`, FLEET_TASK_JSON: taskFile,
  };
  const ok = spawnSync(process.execPath, [path.join(__dirname, 'pm-task-readback.js'), A], { env: baseEnv, encoding: 'utf8', timeout: 10000 });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /\[extend:ask\] 舊請求/);
  assert.ok(ok.stdout.includes(long));
  assert.notEqual(rb.hasCred('spawn-ok', A, { AUTOPILOT_LIVE_DIR: dir }), null);
  fs.writeFileSync(taskFile, JSON.stringify(task(A, { degraded_reason: '展示失敗' })));
  const badEnv = { ...baseEnv, CLAUDE_CODE_SESSION_ID: 'spawn-bad' };
  const bad = spawnSync(process.execPath, [path.join(__dirname, 'pm-task-readback.js'), A], { env: badEnv, encoding: 'utf8', timeout: 10000 });
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /待補/);
  assert.match(bad.stdout, /降級未讀：展示失敗/);
  assert.equal(rb.hasCred('spawn-bad', A, { AUTOPILOT_LIVE_DIR: dir }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
