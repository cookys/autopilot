'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

const DRAIN = path.join(__dirname, '..', 'fleet-outbox-drain.js');
const LIB = path.join(__dirname, 'fleet-write-outbox.js');
const SUB = path.join(__dirname, '..', '..', 'hooks', 'subagent-fleet-task.js');

// A sandbox: HOME/XDG/AUTOPILOT_LIVE_DIR inside tmp, a fake fleet that logs `argv|stdin` to sent.log.
// mode file: ok | hang (exec sleep) | die-once (kills its parent drainer once, before logging).
function box() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-'));
  const live = path.join(root, 'live');
  const fleet = path.join(root, 'fleet');
  const mode = path.join(root, 'mode');
  const log = path.join(root, 'sent.log');
  fs.writeFileSync(mode, 'ok');
  fs.writeFileSync(fleet, `#!/usr/bin/env bash
m=$(cat "${mode}")
in=""; [ "$1" = event ] && in=$(cat)
if [ "$m" = hang ]; then echo $$ >> "${root}/hang.pids"; exec sleep 3600; fi
if [ "$m" = die-once ] && [ "$*" = "task update T2 two" ] && [ ! -e "${root}/died" ]; then touch "${root}/died"; kill -9 $PPID; exit 0; fi
echo "$*|$in" >> "${log}"
`, { mode: 0o755 });
  const env = {
    PATH: process.env.PATH, HOME: root, XDG_RUNTIME_DIR: path.join(root, 'xdg'), AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_WRITE_OUTBOX_KICK: '0', AUTOPILOT_OUTBOX_BACKOFF_MIN_MS: '20', AUTOPILOT_OUTBOX_BACKOFF_MAX_MS: '80',
    AUTOPILOT_OUTBOX_SEND_TIMEOUT_MS: '300', AUTOPILOT_OUTBOX_IDLE_EXIT_MS: '15000', AUTOPILOT_HUB_BREAKER: '0',
  };
  const setMode = (m) => fs.writeFileSync(mode, m);
  const sent = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return { root, live, fleet, env, setMode, sent };
}
function enqueueIn(b, rows) {
  const code = `const o=require(${JSON.stringify(LIB)});for(const r of ${JSON.stringify(rows)})o.enqueue({bin:${JSON.stringify(b.fleet)},argv:r});`;
  return spawnSync(process.execPath, ['-e', code], { env: b.env, encoding: 'utf8' });
}
const drain = (b, script = DRAIN, timeout = 20000) => spawnSync(process.execPath, [script], { env: b.env, encoding: 'utf8', timeout });

test('enqueue then drain delivers in order and compacts', () => {
  const b = box();
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two'], ['task', 'comment', 'T3', 'three']]);
  drain(b);
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T1 one', 'task update T2 two', 'task comment T3 three']);
  const f = path.join(b.live, 'fleet-write-outbox', 'outbox.jsonl');
  assert.equal(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '', '');
  assert.equal(fs.statSync(path.join(b.live, 'fleet-write-outbox')).mode & 0o777, 0o700);
});

// The crash test is shared with the negative control: the fake fleet SIGKILLs the drainer in the middle of row 2.
function crashRun(script) {
  const b = box();
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two'], ['task', 'update', 'T3', 'three']]);
  b.setMode('die-once');
  drain(b, script); // killed mid row 2
  const first = b.sent().map((l) => l.split('|')[0]);
  b.setMode('ok');
  drain(b, script); // restart
  return { first, all: b.sent().map((l) => l.split('|')[0]) };
}

test('crash mid-drain: nothing lost, row 2 resent after restart (at-least-once)', () => {
  const r = crashRun(DRAIN);
  assert.deepEqual(r.first, ['task update T1 one']);
  assert.deepEqual(r.all, ['task update T1 one', 'task update T2 two', 'task update T3 three']);
});

test('negative control: a mutant that marks the row done before the send loses it (red)', () => {
  const src = fs.readFileSync(DRAIN, 'utf8').replace("require('./lib/", `require('${path.join(__dirname)}/`);
  const needle = 'const res = spawnSync(r.bin';
  assert.ok(src.includes(needle));
  const mutant = src.replace(needle, `append(p.done, { id: r.id, h: r.h, ts: Date.now() });\n        ${needle}`);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wo-mut-')), 'drain-mutant.js');
  fs.writeFileSync(f, mutant);
  const r = crashRun(f);
  assert.ok(!r.all.includes('task update T2 two'), 'mutant lost row 2, which proves the crash test can fail');
});

test('hub down then up: all delivered in order, none dropped', () => {
  const b = box();
  b.setMode('hang');
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two']]);
  const d = spawn(process.execPath, [DRAIN], { env: b.env, stdio: 'ignore' });
  const until = Date.now() + 700; while (Date.now() < until) { /* hub down for 0.7 s */ }
  assert.deepEqual(b.sent(), []);
  b.setMode('ok');
  const stop = Date.now() + 8000;
  while (b.sent().length < 2 && Date.now() < stop) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  d.kill('SIGKILL');
  try { for (const p of fs.readFileSync(path.join(b.root, 'hang.pids'), 'utf8').split('\n').filter(Boolean)) { try { process.kill(Number(p), 'SIGKILL'); } catch { /* gone */ } } } catch { /* none */ }
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T1 one', 'task update T2 two']);
});

test('duplicate replay: the same row appended twice, and the same content again, is sent once', () => {
  const b = box();
  enqueueIn(b, [['task', 'update', 'T1', 'one']]);
  const f = path.join(b.live, 'fleet-write-outbox', 'outbox.jsonl');
  const line = fs.readFileSync(f, 'utf8');
  fs.appendFileSync(f, line); // same id twice
  enqueueIn(b, [['task', 'update', 'T1', 'one']]); // same content, new id
  drain(b);
  assert.equal(b.sent().length, 1);
});

test('enqueue: 10k rows average under 2 ms', () => {
  const b = box();
  const o = require(LIB);
  const env = { ...b.env };
  const n = 10000;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) assert.ok(o.enqueue({ bin: b.fleet, argv: ['task', 'update', 'T1', `row ${i}`] }, { env }).ok);
  const avgMs = Number(process.hrtime.bigint() - t0) / 1e6 / n;
  assert.ok(avgMs < 2, `avg ${avgMs} ms`);
  const f = path.join(b.live, 'fleet-write-outbox', 'outbox.jsonl');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length, n);
});

test('hook returns under 50 ms of fleet time with a hung fleet, and the row is queued', () => {
  const b = box();
  b.setMode('hang');
  const transcriptDir = path.join(b.root, 'tr');
  const sid = 'sess-wo-1';
  fs.mkdirSync(path.join(transcriptDir, sid, 'subagents'), { recursive: true });
  const T = '01M950229DH5GA5E02NDRJ44C9';
  fs.writeFileSync(path.join(transcriptDir, sid, 'subagents', 'agent-ax1.jsonl'), `${JSON.stringify({ type: 'user', message: { content: `Fleet-Task: ${T}\nwork` } })}\n`);
  const payload = { hook_event_name: 'SubagentStop', agent_id: 'ax1', session_id: sid, transcript_path: path.join(transcriptDir, `${sid}.jsonl`) };
  fs.writeFileSync(payload.transcript_path, '');
  const env = { ...b.env, FLEET_BIN: b.fleet };
  spawnSync(process.execPath, ['-e', '0']); // warm
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [SUB], { input: JSON.stringify(payload), env, encoding: 'utf8', timeout: 5000 });
  const wall = Date.now() - t0;
  assert.equal(r.status, 0);
  assert.ok(wall < 1000, `hook wall ${wall} ms (node boot included, no 3 s fleet wait)`);
  const rows = require(LIB).readJsonl(path.join(b.live, 'fleet-write-outbox', 'outbox.jsonl'));
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].argv.slice(0, 3), ['task', 'update', T]);
  // enqueue itself: well under 50 ms
  const o = require(LIB);
  const t1 = process.hrtime.bigint();
  o.enqueue({ bin: b.fleet, argv: ['task', 'update', T, 'x'] }, { env: b.env });
  assert.ok(Number(process.hrtime.bigint() - t1) / 1e6 < 50);
});

test('AUTOPILOT_WRITE_OUTBOX=0 refuses so callers send synchronously', () => {
  const b = box();
  const r = require(LIB).enqueue({ bin: 'x', argv: ['a'] }, { env: { ...b.env, AUTOPILOT_WRITE_OUTBOX: '0' } });
  assert.equal(r.ok, false);
});
