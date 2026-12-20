// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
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
if [ "$m" = fail ]; then echo x >> "${root}/calls"; exit 1; fi
if [ "$m" = slow ]; then echo $PPID >> "${root}/ppids"; sleep 0.15; fi
echo "\${FLEET_FYI:-}" >> "${root}/env.log"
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

// Fake fleet bash above writes FLEET_FYI of the replayed spawn to env.log (escaped so bash, not JS, expands it).
test('row env reaches the replayed spawn (FLEET_FYI=1), negative control: a drainer without it loses it', () => {
  const run = (script) => {
    const b = box();
    const code = `require(${JSON.stringify(LIB)}).enqueue({bin:${JSON.stringify(b.fleet)},argv:['task','update','T1','one'],env:{FLEET_FYI:'1'}});`;
    spawnSync(process.execPath, ['-e', code], { env: b.env });
    drain(b, script);
    return fs.readFileSync(path.join(b.root, 'env.log'), 'utf8').trim();
  };
  assert.equal(run(DRAIN), '1');
  const src = fs.readFileSync(DRAIN, 'utf8').split("require('./lib/").join(`require('${path.join(__dirname)}/`);
  const needle = 'env: { ...env, ...(r.env || {}) }';
  assert.ok(src.includes(needle));
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wo-mut-')), 'drain-mutant.js');
  fs.writeFileSync(f, src.replace(needle, 'env: { ...env }'));
  assert.equal(run(f), '');
});

function waitFor(cond, ms) { const stop = Date.now() + ms; while (!cond() && Date.now() < stop) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); return cond(); }

test('outage with fast rc 1: nothing dead-lettered, all delivered after recovery; old rows still dead-letter', () => {
  const b = box();
  b.setMode('fail');
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two'], ['task', 'comment', 'T1', 'three']]);
  const d = spawn(process.execPath, [DRAIN], { env: b.env, stdio: 'ignore' });
  const calls = () => (fs.existsSync(path.join(b.root, 'calls')) ? fs.readFileSync(path.join(b.root, 'calls'), 'utf8').split('\n').filter(Boolean).length : 0);
  assert.ok(waitFor(() => calls() >= 40, 15000), 'many fast failures (>> 8 per row)');
  const dead = path.join(b.live, 'fleet-write-outbox', 'dead.jsonl');
  assert.ok(!fs.existsSync(dead) || fs.readFileSync(dead, 'utf8') === '');
  b.setMode('ok');
  assert.ok(waitFor(() => b.sent().length === 3, 10000));
  d.kill('SIGKILL');
  const sent = b.sent().map((l) => l.split('|')[0]);
  assert.ok(sent.indexOf('task update T1 one') < sent.indexOf('task comment T1 three'), 'per-task order kept');
  assert.deepEqual([...sent].sort(), ['task comment T1 three', 'task update T1 one', 'task update T2 two']);
  assert.ok(!fs.existsSync(dead) || fs.readFileSync(dead, 'utf8') === '');

  // a row older than 24 h that failed >= 8 times is dead-lettered
  const c = box();
  c.setMode('fail');
  c.env.AUTOPILOT_OUTBOX_DEAD_AGE_MS = '1000';
  enqueueIn(c, [['task', 'update', 'T9', 'old']]);
  const f = path.join(c.live, 'fleet-write-outbox', 'outbox.jsonl');
  const row = JSON.parse(fs.readFileSync(f, 'utf8')); row.ts -= 5000;
  fs.writeFileSync(f, `${JSON.stringify(row)}\n`);
  drain(c);
  assert.equal(require(LIB).readJsonl(path.join(c.live, 'fleet-write-outbox', 'dead.jsonl')).length, 1);
});

test('a row parked after 8 failures lets other tasks pass but not its own task', () => {
  const b = box();
  // T1 always fails; T2 and a later T1 row exist. Fake fleet fails only for "task update T1 one".
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
if [ "$*" = "task update T1 one" ]; then exit 1; fi
echo "$*|" >> "${path.join(b.root, 'sent.log')}"
`, { mode: 0o755 });
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two'], ['task', 'comment', 'T1', 'three']]);
  const d = spawn(process.execPath, [DRAIN], { env: b.env, stdio: 'ignore' });
  assert.ok(waitFor(() => b.sent().length >= 1, 10000));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  d.kill('SIGKILL');
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T2 two']);
});

test('a parked child start keeps child end of the same child behind it while another child passes', () => {
  const b = box();
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
if [ "$1" = "child" ] && [ "$2" = "start" ] && [[ " $* " == *" --child c1 "* ]]; then exit 1; fi
echo "$*|" >> "${path.join(b.root, 'sent.log')}"
`, { mode: 0o755 });
  enqueueIn(b, [
    ['child', 'start', '--seat', 'ns/c/s1', '--session', 'sess1', '--child', 'c1', '--task', 'T1'],
    ['child', 'start', '--seat', 'ns/c/s1', '--session', 'sess1', '--child', 'c2', '--task', 'T2'],
    ['child', 'end', '--seat', 'ns/c/s1', '--session', 'sess1', '--child', 'c1', '--status', 'ok'],
  ]);
  const d = spawn(process.execPath, [DRAIN], { env: b.env, stdio: 'ignore' });
  assert.ok(waitFor(() => b.sent().length >= 1, 10000));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  d.kill('SIGKILL');
  assert.deepEqual(
    b.sent().map((l) => l.split('|')[0]),
    ['child start --seat ns/c/s1 --session sess1 --child c2 --task T2'],
  );
});

test('lock: a fresh empty lock is held, a reused pid with another start time is stale, two drainers run once', async () => {
  const o = require(LIB);
  const dirp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-lk-'));
  const lock = path.join(dirp, 'drain.lock');
  fs.writeFileSync(lock, '');
  assert.equal(o.lockHeld(lock), true);
  fs.utimesSync(lock, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  assert.equal(o.lockHeld(lock), false);
  if (o.procStart(process.pid)) {
    fs.writeFileSync(lock, `${process.pid}:1`);
    assert.equal(o.lockHeld(lock), false, 'live pid, different start time = reused pid');
    fs.writeFileSync(lock, `${process.pid}:${o.procStart(process.pid)}`);
    assert.equal(o.lockHeld(lock), true);
  }
  const b = box();
  b.setMode('slow');
  enqueueIn(b, [['task', 'update', 'A', '1'], ['task', 'update', 'B', '2'], ['task', 'update', 'C', '3'], ['task', 'update', 'D', '4']]);
  const [x, y] = [DRAIN, DRAIN].map((s) => spawn(process.execPath, [s], { env: b.env, stdio: 'ignore' }));
  await Promise.all([x, y].map((c) => new Promise((res) => c.on('exit', res))));
  assert.equal(b.sent().length, 4);
  const ppids = new Set(fs.readFileSync(path.join(b.root, 'ppids'), 'utf8').split('\n').filter(Boolean));
  assert.equal(ppids.size, 1, 'exactly one drainer sent');
});

test('compaction races: 4 producers x 300 rows while compact loops: none lost, per-producer order kept', async () => {
  const b = box();
  const prod = (k) => `const o=require(${JSON.stringify(LIB)});for(let i=0;i<300;i++){const r=o.enqueue({bin:'x',argv:['task','update','P${k}',String(i)]});if(!r.ok)process.exit(3);}`;
  const comp = `const d=require(${JSON.stringify(DRAIN)});const t=Date.now();while(Date.now()-t<3000)d.compact(process.env);`;
  const run = (code) => new Promise((res) => { const c = spawn(process.execPath, ['-e', code], { env: b.env, stdio: 'ignore' }); c.on('exit', (rc) => res(rc)); });
  const rcs = await Promise.all([0, 1, 2, 3].map((k) => run(prod(k))).concat([run(comp)]));
  assert.deepEqual(rcs, [0, 0, 0, 0, 0]);
  const rows = require(LIB).readJsonl(path.join(b.live, 'fleet-write-outbox', 'outbox.jsonl'));
  assert.equal(rows.length, 1200);
  for (let k = 0; k < 4; k++) assert.deepEqual(rows.filter((r) => r.argv[2] === `P${k}`).map((r) => Number(r.argv[3])), Array.from({ length: 300 }, (_, i) => i));
});

// F7 (r8 loop g1): a droppable advisory row refused with why:'full' is dropped, never sent through a synchronous spawn on the dead hub.
test('full outbox: agent-event-emit and card-notice drop instead of a synchronous spawn', () => {
  const b = box();
  const dir = path.join(b.live, 'fleet-write-outbox');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'outbox.jsonl'), Buffer.alloc(require(LIB).MAX_BYTES + 10, 0x0a));
  const calls = path.join(b.root, 'direct.calls');
  const direct = path.join(b.root, 'direct-fleet');
  fs.writeFileSync(direct, `#!/usr/bin/env bash\necho "$*" >> "${calls}"\n`, { mode: 0o755 });
  const env = { ...b.env, AUTOPILOT_FLEET_BIN: direct, AUTOPILOT_FLEET_ADDRESS: 'ns/c/m', AUTOPILOT_CARD_NOTIFY_TO: 'ns/c/pm', AUTOPILOT_CARD_NOTIFY: 'on' };
  const code = `
    const e = require(${JSON.stringify(path.join(__dirname, 'agent-event-emit.js'))}).createEmitter({ env: process.env, queue: true, runId: 'r1' });
    e.accepted();
    const r = require(${JSON.stringify(path.join(__dirname, 'card-notice.js'))}).notify('opened', { id: 'd-1', title: 't' }, { queue: true });
    process.stdout.write(JSON.stringify(r));`;
  const r = spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8' });
  assert.equal(fs.existsSync(calls), false, `fleet was spawned synchronously: ${fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : ''} ${r.stderr}`);
  assert.match(r.stderr, /outbox full/);
});
