'use strict';
require('../../hooks/tests/isolate-self.js');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ID = '01M9TESTSHW0000000000000AA';
const OTHER = '01M9TESTSHW0000000000000BB';
const SYM = Symbol.for('autopilot.taskShowMemo');

function sandbox(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmp, AUTOPILOT_LIVE_DIR: tmp, AUTOPILOT_STATE_DIR: tmp, XDG_STATE_HOME: tmp, FLEET_ADDRESS: 'x/y/z' };
  delete env.AUTOPILOT_FLEET_READ_CACHE;
  delete globalThis[SYM];
  return env;
}
const ok = (id) => ({ status: 0, signal: null, stdout: JSON.stringify({ task_id: id, state: 'running' }), stderr: '' });
const counter = (make) => { const f = () => { f.n++; return make(); }; f.n = 0; return f; };
const mod = () => require('./task-show-cache.js');

test('second read inside 5 s is served from the memo; only an immutable-only reader uses the file entry of another process', (t) => {
  const env = sandbox(t);
  const spawn = counter(() => ok(ID));
  mod().readTaskShow(ID, { env, spawn });
  mod().readTaskShow(ID, { env, spawn });
  assert.strictEqual(spawn.n, 1);
  delete globalThis[SYM]; // another process: no memo, only the file entry
  // (2) a verdict reader never trusts another process's file entry; an immutable-only reader may
  assert.strictEqual(JSON.parse(mod().readTaskShow(ID, { env, spawn, immutableOnly: true }).stdout).task_id, ID);
  assert.strictEqual(spawn.n, 1);
  delete globalThis[SYM];
  mod().readTaskShow(ID, { env, spawn });
  assert.strictEqual(spawn.n, 2, 'verdict reader spawns despite a fresh file entry');
});

test('a write for the task drops the entry: forgetTask, an outbox enqueue and a PostToolUse fleet write tool', async (t) => {
  const env = sandbox(t);
  const spawn = counter(() => ok(ID));
  const prime = () => mod().readTaskShow(ID, { env, spawn });
  prime(); mod().forgetTask(ID, env); prime();
  assert.strictEqual(spawn.n, 2, 'forgetTask');
  Object.assign(process.env, env);
  t.after(() => { for (const k of ['AUTOPILOT_LIVE_DIR', 'AUTOPILOT_STATE_DIR', 'XDG_STATE_HOME', 'FLEET_ADDRESS']) delete process.env[k]; });
  require('./fleet-write-outbox.js').enqueue({ bin: 'true', argv: ['task', 'comment', ID, 'x'] }, { env: { ...env, AUTOPILOT_WRITE_OUTBOX: '0' } });
  prime();
  assert.strictEqual(spawn.n, 3, 'enqueue');
  const { runParallel } = require('../../hooks/post-tool-chain-lib.js');
  const payload = (tool, input) => JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input });
  await runParallel({ stdin: payload('mcp__fleet__task_accept', { task_id: ID }), members: [], event: 'PostToolUse' });
  prime();
  assert.strictEqual(spawn.n, 4, 'post chain, mcp write tool');
  await runParallel({ stdin: payload('Read', { file_path: ID }), members: [], event: 'PostToolUse' });
  prime();
  assert.strictEqual(spawn.n, 4, 'a non-fleet tool leaves the entry');
});

test('an entry for another task is not dropped, a failed read is not cached, 5 s TTL expires', (t) => {
  const env = sandbox(t);
  const a = counter(() => ok(ID)); const b = counter(() => ok(OTHER));
  mod().readTaskShow(ID, { env, spawn: a }); mod().readTaskShow(OTHER, { env, spawn: b });
  mod().forgetTask(OTHER, env);
  mod().readTaskShow(ID, { env, spawn: a });
  assert.strictEqual(a.n, 1);
  const bad = counter(() => ({ status: 3, stdout: '{"task_id":"x"}', stderr: '' }));
  const id3 = '01M9TESTSHW0000000000000CC';
  mod().readTaskShow(id3, { env, spawn: bad }); mod().readTaskShow(id3, { env, spawn: bad });
  assert.strictEqual(bad.n, 2);
  const real = Date.now; t.after(() => { Date.now = real; });
  Date.now = () => real() + 6000;
  mod().readTaskShow(ID, { env, spawn: a });
  assert.strictEqual(a.n, 2);
});

test('AUTOPILOT_FLEET_READ_CACHE=0 reads every time', (t) => {
  const env = { ...sandbox(t), AUTOPILOT_FLEET_READ_CACHE: '0' };
  const spawn = counter(() => ok(ID));
  mod().readTaskShow(ID, { env, spawn }); mod().readTaskShow(ID, { env, spawn });
  assert.strictEqual(spawn.n, 2);
});

test('showTask with the real spawn: two guards in one event make one spawn; a bad id still classifies unknown', (t) => {
  const env = sandbox(t);
  const bin = path.join(env.HOME, 'bin'); fs.mkdirSync(bin);
  const log = path.join(env.HOME, 'calls');
  fs.writeFileSync(path.join(bin, 'fleet'), `#!/bin/bash\necho "$@" >> ${log}\nprintf '{"task_id":"%s","state":"running"}' "$3"\n`, { mode: 0o755 });
  Object.assign(process.env, env, { PATH: `${bin}:${process.env.PATH}` });
  t.after(() => { for (const k of ['AUTOPILOT_LIVE_DIR', 'AUTOPILOT_STATE_DIR', 'XDG_STATE_HOME', 'FLEET_ADDRESS', 'HOME']) delete process.env[k]; process.env.PATH = process.env.PATH.replace(`${bin}:`, ''); });
  const { showTask } = require('./pm-readback.js');
  assert.strictEqual(showTask(ID, { env: process.env }).ok, true);
  assert.strictEqual(showTask(ID, { env: process.env }).ok, true);
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

test('accept cycle: Pre show, the accept write, Post plan-receipt on a plan-less task = 1 show spawn; a plan task re-reads fresh', async (t) => {
  const env = sandbox(t);
  const bin = path.join(env.HOME, 'bin'); fs.mkdirSync(bin);
  const log = path.join(env.HOME, 'calls');
  fs.writeFileSync(path.join(bin, 'fleet'), `#!/bin/bash\necho "$@" >> ${log}\nprintf '{"task_id":"%s","state":"running","title":"%s","comments":[]}' "$3" "$TITLE"\n`, { mode: 0o755 });
  Object.assign(process.env, env, { PATH: `${bin}:${process.env.PATH}`, TITLE: 'plain' });
  t.after(() => { for (const k of ['AUTOPILOT_LIVE_DIR', 'AUTOPILOT_STATE_DIR', 'XDG_STATE_HOME', 'FLEET_ADDRESS', 'HOME', 'TITLE']) delete process.env[k]; process.env.PATH = process.env.PATH.replace(`${bin}:`, ''); });
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').length;
  const { showTask } = require('./pm-readback.js');
  const { runParallel } = require('../../hooks/post-tool-chain-lib.js');
  const receipt = require('../../hooks/plan-receipt.js');
  showTask(ID, { env: process.env }); // Pre guard
  await runParallel({ stdin: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'mcp__fleet__task_accept', tool_input: { task_id: ID, accept: true } }), members: [], event: 'PostToolUse' });
  delete globalThis[SYM]; // Post is another process
  assert.strictEqual(receipt.writeReceipt(ID, env.HOME), '');
  assert.strictEqual(calls(), 1);
  // a state reader after the write must still spawn (the snapshot is for immutable fields only)
  assert.strictEqual(showTask(ID, { env: process.env }).ok, true);
  assert.strictEqual(calls(), 2);
});

test('(1) a Bash command without the word fleet still drops the entry for an id it names', async (t) => {
  const env = sandbox(t);
  Object.assign(process.env, env);
  t.after(() => { for (const k of ['AUTOPILOT_LIVE_DIR', 'AUTOPILOT_STATE_DIR', 'XDG_STATE_HOME', 'FLEET_ADDRESS']) delete process.env[k]; });
  const spawn = counter(() => ok(ID));
  mod().readTaskShow(ID, { env, spawn });
  const { runParallel } = require('../../hooks/post-tool-chain-lib.js');
  await runParallel({ stdin: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: `$F task accept ${ID}` } }), members: [], event: 'PostToolUse' });
  mod().readTaskShow(ID, { env, spawn });
  assert.strictEqual(spawn.n, 2);
});

test('(3) a read in flight while a write lands is returned but not stored', (t) => {
  const env = sandbox(t);
  const racing = counter(() => { mod().forgetTask(ID, env); return ok(ID); });
  mod().readTaskShow(ID, { env, spawn: racing });
  const after = counter(() => ok(ID));
  mod().readTaskShow(ID, { env, spawn: after });
  assert.strictEqual(after.n, 1, 'pre-write data was not stored');
  delete globalThis[SYM];
  const imm = counter(() => ok(ID));
  mod().readTaskShow(ID, { env, spawn: imm, immutableOnly: true });
  assert.strictEqual(imm.n, 0, 'the later (post-write) read is stored');
});

test('(4) an entry read through one fleet bin is not served to another', (t) => {
  const env = sandbox(t);
  const spawn = counter(() => ok(ID));
  mod().readTaskShow(ID, { env, spawn, bin: '/a/fleet' });
  delete globalThis[SYM];
  mod().readTaskShow(ID, { env, spawn, bin: '/b/fleet', immutableOnly: true });
  assert.strictEqual(spawn.n, 2);
  delete globalThis[SYM];
  mod().readTaskShow(ID, { env, spawn, bin: '/b/fleet', immutableOnly: true });
  assert.strictEqual(spawn.n, 2);
});
