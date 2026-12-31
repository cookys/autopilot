// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../../hooks/tests/isolate-self.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

const DRAIN = path.join(__dirname, '..', 'fleet-outbox-drain.js');
const LIB = path.join(__dirname, 'fleet-write-outbox.js');
const SUB = path.join(__dirname, '..', '..', 'hooks', 'subagent-fleet-task.js');
const FLUSH_HOOK = path.join(__dirname, '..', '..', 'hooks', 'native-msg-flush.js');

// A sandbox: HOME/XDG/AUTOPILOT_STATE_DIR inside tmp (the outbox lives under the state dir, one dir per seat),
// a fake fleet that logs `argv|stdin` to sent.log.
// mode file: ok | hang (exec sleep) | die-once (kills its parent flushSeat wrapper once, before logging).
function box() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-'));
  const live = path.join(root, 'live');
  const state = path.join(root, 'state');
  const fleet = path.join(root, 'fleet');
  const mode = path.join(root, 'mode');
  const log = path.join(root, 'sent.log');
  fs.writeFileSync(mode, 'ok');
  fs.writeFileSync(fleet, `#!/usr/bin/env bash
m=$(cat "${mode}")
in=""; [ "$1" = event ] && in=$(cat)
if [ "$m" = hang ]; then echo $$ >> "${root}/hang.pids"; exec sleep 3600; fi
if [ "$m" = die-once ] && [ "$*" = "task update T2 two" ] && [ ! -e "${root}/died" ]; then touch "${root}/died"; [ "$(cat /proc/$PPID/comm)" != systemd ] || exit 9; kill -9 $PPID; exit 0; fi
if [ "$m" = fail ]; then echo x >> "${root}/calls"; exit 1; fi
if [ "$m" = slow ]; then echo $PPID >> "${root}/ppids"; sleep 0.15; fi
echo "\${FLEET_FYI:-}" >> "${root}/env.log"
echo "$*|$in" >> "${log}"
`, { mode: 0o755 });
  const env = {
    PATH: process.env.PATH, HOME: root, XDG_RUNTIME_DIR: path.join(root, 'xdg'), AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_STATE_DIR: state, FLEET_SEAT: 'test-seat',
    AUTOPILOT_WRITE_OUTBOX_KICK: '0', AUTOPILOT_OUTBOX_BACKOFF_MIN_MS: '20', AUTOPILOT_OUTBOX_BACKOFF_MAX_MS: '80',
    AUTOPILOT_OUTBOX_SEND_TIMEOUT_MS: '300', AUTOPILOT_OUTBOX_IDLE_EXIT_MS: '15000', AUTOPILOT_HUB_BREAKER: '0',
  };
  const setMode = (m) => fs.writeFileSync(mode, m);
  const sent = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  const obDir = () => path.join(state, 'fleet-write-outbox', 'test-seat');
  const obFile = (name) => path.join(obDir(), name);
  return { root, live, state, fleet, env, setMode, sent, obDir, obFile };
}
function enqueueIn(b, rows) {
  const code = `const o=require(${JSON.stringify(LIB)});for(const r of ${JSON.stringify(rows)})o.enqueue({bin:${JSON.stringify(b.fleet)},argv:r});`;
  return spawnSync(process.execPath, ['-e', code], { env: b.env, encoding: 'utf8' });
}
const drain = (b, script = DRAIN, timeout = 20000) => spawnSync(process.execPath, [script], { env: b.env, encoding: 'utf8', timeout });
// flushSeat runs in a fresh node process (as a hook would), so a fake fleet killing its parent kills the wrapper.
function flushRun(b, opts = { maxRows: 10, budgetMs: 5000 }, lib = LIB) {
  const code = `require(${JSON.stringify(lib)}).flushSeat(process.env, ${JSON.stringify(opts)});`;
  return spawnSync(process.execPath, ['-e', code], { env: b.env, encoding: 'utf8', timeout: 20000 });
}
const flushIn = (b, opts = { maxRows: 10, budgetMs: 5000 }) => require(LIB).flushSeat(b.env, opts);
// Rewrite every queued row's ts to `hours` ago, keeping the rows' relative order (ts grows with the row index):
// flushIn runs flushSeat in this process, which started AFTER the rows were enqueued — the supersede guard only
// drops rows older than the process start (performance.timeOrigin), as in a hook process that inherits rows.
function backdateOutbox(b, hours) {
  const f = b.obFile('outbox.jsonl');
  const rows = require(LIB).readJsonl(f);
  rows.forEach((r, i) => { r.ts = Date.now() - hours * 60 * 60 * 1000 + i; });
  fs.writeFileSync(f, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
}
function killHangPids(b) {
  try { for (const p of fs.readFileSync(path.join(b.root, 'hang.pids'), 'utf8').split('\n').filter(Boolean)) { try { process.kill(Number(p), 'SIGKILL'); } catch { /* gone */ } } } catch { /* none */ }
}

test('enqueue then flushSeat delivers in order and compacts', () => {
  const b = box();
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two'], ['task', 'comment', 'T3', 'three']]);
  flushRun(b);
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T1 one', 'task update T2 two', 'task comment T3 three']);
  assert.equal(fs.existsSync(b.obFile('outbox.jsonl')) ? fs.readFileSync(b.obFile('outbox.jsonl'), 'utf8') : '', '');
  assert.equal(fs.statSync(b.obDir()).mode & 0o777, 0o700);
});

// The crash test is shared with the negative control: the fake fleet SIGKILLs the flushSeat wrapper in the
// middle of row 2, between the send and the done mark.
function crashRun(lib) {
  const b = box();
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two'], ['task', 'update', 'T3', 'three']]);
  b.setMode('die-once');
  flushRun(b, { maxRows: 10, budgetMs: 5000 }, lib); // killed mid row 2
  const first = b.sent().map((l) => l.split('|')[0]);
  b.setMode('ok');
  flushRun(b, { maxRows: 10, budgetMs: 5000 }, lib); // restart
  return { first, all: b.sent().map((l) => l.split('|')[0]) };
}

test('crash mid-flush: nothing lost, row 2 resent after restart (at-least-once)', () => {
  const r = crashRun(LIB);
  assert.deepEqual(r.first, ['task update T1 one']);
  assert.deepEqual(r.all, ['task update T1 one', 'task update T2 two', 'task update T3 three']);
});

test('negative control: a mutant that marks the row done before the send loses it (red)', () => {
  const src = fs.readFileSync(LIB, 'utf8').replace(/require\('\.\//g, `require('${path.join(__dirname)}/`);
  const needle = 'const res = spawnSync(r.bin';
  assert.ok(src.includes(needle));
  const mutant = src.replace(needle, `appendLocked(p, p.done, { id: r.id, h: r.h, ts: Date.now() });\n        ${needle}`);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wo-mut-')), 'outbox-mutant.js');
  fs.writeFileSync(f, mutant);
  const r = crashRun(f);
  assert.ok(!r.all.includes('task update T2 two'), 'mutant lost row 2, which proves the crash test can fail');
});

test('hub down then up: all delivered in order, none dropped', () => {
  const b = box();
  b.setMode('hang');
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two']]);
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  assert.deepEqual(b.sent(), []);
  b.setMode('ok');
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  killHangPids(b);
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T1 one', 'task update T2 two']);
});

test('duplicate replay: the same row appended twice, and the same content again, is sent once', () => {
  const b = box();
  enqueueIn(b, [['task', 'update', 'T1', 'one']]);
  const f = b.obFile('outbox.jsonl');
  const line = fs.readFileSync(f, 'utf8');
  fs.appendFileSync(f, line); // same id twice
  enqueueIn(b, [['task', 'update', 'T1', 'one']]); // same content, new id
  flushRun(b);
  assert.equal(b.sent().length, 1);
});

// Point-1 regression: a dup done record must not carry the content hash `h` — only an rc 0 send seeds the
// dedupe. Otherwise the never-sent first row is erased as a dup of the second one and the write is lost.
test('flushSeat: same content twice, first send refused -> exactly one send once fleet recovers', () => {
  const b = box();
  b.setMode('fail');
  enqueueIn(b, [['task', 'comment', 'T1', 'same'], ['task', 'comment', 'T1', 'same']]);
  flushIn(b, { maxRows: 10, budgetMs: 5000 }); // row 1 refused, row 2 marked dup-done (no h)
  assert.equal(b.sent().length, 0);
  const done = require(LIB).readJsonl(b.obFile('done.jsonl'));
  assert.ok(done.some((r) => r.dup && !r.h), 'dup done record carries no content hash');
  b.setMode('ok');
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  assert.equal(b.sent().length, 1, 'the never-sent row is delivered exactly once');
});

test('detached drainer: same content twice, first send refused -> exactly one send once fleet recovers', async () => {
  const b = box();
  b.setMode('fail');
  enqueueIn(b, [['event', 'emit', 'same'], ['event', 'emit', 'same']]);
  const d = spawn(process.execPath, [DRAIN], { env: b.env, stdio: 'ignore' });
  assert.ok(waitFor(() => {
    const done = require(LIB).readJsonl(b.obFile('done.jsonl'));
    return fs.existsSync(path.join(b.root, 'calls')) && done.some((r) => r.dup && !r.h);
  }, 10000), 'first row attempted and refused, second row dup-marked');
  d.kill('SIGKILL');
  await new Promise((res) => d.on('exit', res)); // reap: a zombie pid would keep the drain lock held
  assert.equal(b.sent().length, 0);
  b.setMode('ok');
  drain(b); // runs to completion: queue empties
  assert.equal(b.sent().length, 1, 'exactly one send in the end');
});

test('flushSeat A,B,A task updates: supersede runs first, the last A is sent (not dropped as a dup)', () => {
  const b = box();
  enqueueIn(b, [
    ['task', 'update', 'T1', 'one'], // A
    ['task', 'update', 'T1', 'two'], // B
    ['task', 'update', 'T1', 'one'], // A again: same content as the first A
  ]);
  backdateOutbox(b, 1); // flushIn runs in this process: the rows must predate it for the supersede guard to apply
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T1 one']);
  assert.equal(require(LIB).pending(b.env).length, 0);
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
  const f = b.obFile('outbox.jsonl');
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
  const rows = require(LIB).readJsonl(b.obFile('outbox.jsonl'));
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
test('row env reaches the replayed spawn (FLEET_FYI=1), negative control: a flushSeat without it loses it', () => {
  const run = (lib) => {
    const b = box();
    const code = `require(${JSON.stringify(lib)}).enqueue({bin:${JSON.stringify(b.fleet)},argv:['task','update','T1','one'],env:{FLEET_FYI:'1'}});`;
    spawnSync(process.execPath, ['-e', code], { env: b.env });
    flushRun(b, { maxRows: 10, budgetMs: 5000 }, lib);
    return fs.readFileSync(path.join(b.root, 'env.log'), 'utf8').trim();
  };
  assert.equal(run(LIB), '1');
  const src = fs.readFileSync(LIB, 'utf8').replace(/require\('\.\//g, `require('${path.join(__dirname)}/`);
  const needle = 'env: { ...env, ...(r.env || {}) }';
  assert.ok(src.includes(needle));
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wo-mut-')), 'outbox-mutant.js');
  fs.writeFileSync(f, src.replace(needle, 'env: { ...env }'));
  assert.equal(run(f), '');
});

function waitFor(cond, ms) { const stop = Date.now() + ms; while (!cond() && Date.now() < stop) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); return cond(); }
// Identity-free rows still waiting (the drainer's share of the queue): a background drainer is settled only
// when this is at its expected size, so a sent line is not mistaken for a recorded done mark.
const freePending = (b) => require(LIB).pending(b.env).filter((r) => !require(LIB).needsSeat(r));

test('outage with fast rc 1: nothing dead-lettered, all delivered after recovery; old rows still dead-letter', () => {
  const b = box();
  b.setMode('fail');
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two'], ['task', 'comment', 'T1', 'three']]);
  const calls = () => (fs.existsSync(path.join(b.root, 'calls')) ? fs.readFileSync(path.join(b.root, 'calls'), 'utf8').split('\n').filter(Boolean).length : 0);
  for (let i = 0; i < 20; i++) flushIn(b, { maxRows: 10, budgetMs: 5000 });
  assert.ok(calls() >= 40, `many fast failures (>> 8 per row), got ${calls()}`);
  const dead = b.obFile('dead.jsonl');
  assert.ok(!fs.existsSync(dead) || fs.readFileSync(dead, 'utf8') === '');
  b.setMode('ok');
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  assert.equal(b.sent().length, 3);
  const sent = b.sent().map((l) => l.split('|')[0]);
  assert.ok(sent.indexOf('task update T1 one') < sent.indexOf('task comment T1 three'), 'per-task order kept');
  assert.deepEqual([...sent].sort(), ['task comment T1 three', 'task update T1 one', 'task update T2 two']);
  assert.ok(!fs.existsSync(dead) || fs.readFileSync(dead, 'utf8') === '');

  // a row older than 24 h that failed >= 8 times is dead-lettered
  const c = box();
  c.setMode('fail');
  enqueueIn(c, [['task', 'update', 'T9', 'old']]);
  const f = c.obFile('outbox.jsonl');
  const row = JSON.parse(fs.readFileSync(f, 'utf8')); row.ts -= 25 * 60 * 60 * 1000;
  fs.writeFileSync(f, `${JSON.stringify(row)}\n`);
  for (let i = 0; i < 8; i++) flushIn(c, { maxRows: 10, budgetMs: 5000 });
  assert.equal(require(LIB).readJsonl(c.obFile('dead.jsonl')).length, 1);
});

test('a failing row is skipped, other rows flow, and the failing row stays pending', () => {
  const b = box();
  // T1 always fails; T2 and a later T1 row exist. Fake fleet fails only for "task update T1 one".
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
if [ "$*" = "task update T1 one" ]; then exit 1; fi
echo "$*|" >> "${path.join(b.root, 'sent.log')}"
`, { mode: 0o755 });
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two'], ['task', 'comment', 'T1', 'three']]);
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T2 two', 'task comment T1 three']);
  const pend = require(LIB).pending(b.env);
  assert.equal(pend.length, 1);
  assert.deepEqual(pend[0].argv, ['task', 'update', 'T1', 'one']);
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
  // Wait for the done marks, not just the sent lines: the fake fleet logs before it exits, so a sent line can
  // precede the drainer's done record, and killing in between would leave the row pending. Settled state:
  // c1 start refused (pending) + c1 end parked behind it (pending) = 2 identity-free rows left.
  assert.ok(waitFor(() => b.sent().length >= 1 && freePending(b).length === 2, 10000));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  d.kill('SIGKILL');
  assert.deepEqual(
    b.sent().map((l) => l.split('|')[0]),
    ['child start --seat ns/c/s1 --session sess1 --child c2 --task T2'],
  );
});

test('rejected head does not block 20 other rows: drainer sends child rows, flushSeat sends task rows', () => {
  const b = box();
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
if [ "$*" = "task update T1 head" ]; then echo "refused: progress not accepted" >&2; exit 1; fi
echo "$*|" >> "${path.join(b.root, 'sent.log')}"
`, { mode: 0o755 });
  const tasks = [];
  for (let i = 0; i < 10; i++) tasks.push(['task', 'update', `T${i + 2}`, `row${i}`]);
  const children = [];
  for (let i = 0; i < 10; i++) children.push(['child', 'start', '--seat', 'ns/c/s1', '--session', 'sess1', '--child', `c${i}`, '--task', `T${100 + i}`]);
  enqueueIn(b, [['task', 'update', 'T1', 'head'], ...tasks, ...children]);
  spawn(process.execPath, [DRAIN], { env: b.env, stdio: 'ignore' });
  // 'pending is 0 (identity-free)' belongs in the waitFor: a sent line precedes the done record, and the
  // pending assertions after the kill are only stable once the drainer recorded every child row as done.
  assert.ok(waitFor(() => b.sent().length >= 10 && freePending(b).length === 0, 10000), 'all 10 identity-free child rows sent by the drainer');
  // No kill: the drainer exits by itself once no identity-free row is left — wait for the lock to vanish,
  // else a SIGKILL between the send and the done mark (or mid-compact) leaves the queue torn (flaky red).
  assert.ok(waitFor(() => !fs.existsSync(b.obFile('drain.lock')), 10000), 'drainer exited on its own (drain.lock gone)');
  flushIn(b, { maxRows: 20, budgetMs: 5000 });
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]).slice(10), tasks.map((a) => a.join(' ')));
  const pend = require(LIB).pending(b.env);
  assert.equal(pend.length, 1);
  assert.deepEqual(pend[0].argv, ['task', 'update', 'T1', 'head']);
  const dead = b.obFile('dead.jsonl');
  assert.ok(!fs.existsSync(dead) || fs.readFileSync(dead, 'utf8') === '', 'fresh rejected head is not dead-lettered');
});

// Point-1 regression: an emptied queue makes the drainer exit CLEAN (kick stamp deleted, lock released), so a
// row enqueued seconds later is kicked and sent instead of sitting behind the 5 s kick throttle until 10 min pass.
test('identity-free rows 0.7 s apart, each kicked, are all sent: the drained drainer exits clean', () => {
  const b = box();
  const env = { ...b.env };
  delete env.AUTOPILOT_WRITE_OUTBOX_KICK; // kick allowed: each enqueue starts the detached drainer
  for (let i = 0; i < 4; i++) {
    assert.ok(require(LIB).enqueue({ bin: b.fleet, argv: ['event', 'emit', `row-${i}`] }, { env }).ok, `enqueue ${i}`);
    require(LIB).kick(env);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700); // the next row lands 0.7 s later
  }
  assert.ok(waitFor(() => b.sent().length >= 4 && freePending(b).length === 0, 15000), 'all four rows sent, queue empty');
});

// Point-3 regression: the hook knows the task its tool just wrote (stdin payload); a queued `task update` for
// THAT task is older progress and is superseded, not sent after it. Rows for other tasks are unaffected.
test('hook stdin task_result for T1: the queued T1 update is superseded, the T2 row is still sent', () => {
  const b = box();
  enqueueIn(b, [['task', 'update', 'T1', 'stale'], ['task', 'update', 'T2', 'fresh']]);
  const payload = { hook_event_name: 'PostToolUse', tool_name: 'mcp__fleet__task_result', tool_input: { task_id: 'T1' } };
  const r = spawnSync(process.execPath, [FLUSH_HOOK], { input: JSON.stringify(payload), env: b.env, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T2 fresh'], 'the T1 row is not sent, the T2 row is');
  assert.equal(require(LIB).pending(b.env).length, 0, 'the stale T1 update is not pending either: superseded, kept neither in the queue nor for a retry');
});

test('hook without a usable stdin payload behaves as before: both task rows are sent', () => {
  const b = box();
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two']]);
  const r = spawnSync(process.execPath, [FLUSH_HOOK], { input: 'not json', env: b.env, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T1 one', 'task update T2 two']);
});

// Point-2 regression: rows refused by fleet back off per row (in memory, min -> doubling -> max), and a pass
// with successes still waits for the nearest next-eligible time instead of hot-looping the refused ones.
test('30 refused rows are retried at most 150 times while a success event flows in every 300 ms', () => {
  const b = box();
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
if [[ "$3" == refuse-* ]]; then echo x >> "${path.join(b.root, 'calls')}"; exit 1; fi
echo "$*|" >> "${path.join(b.root, 'sent.log')}"
`, { mode: 0o755 });
  const refused = [];
  for (let i = 0; i < 30; i++) refused.push(['event', 'emit', `refuse-${i}`]);
  enqueueIn(b, refused);
  const env = { ...b.env, AUTOPILOT_OUTBOX_BACKOFF_MIN_MS: '200', AUTOPILOT_OUTBOX_BACKOFF_MAX_MS: '10000' };
  const eq = spawn(process.execPath, ['-e', `const o=require(${JSON.stringify(LIB)});let i=0;const t=setInterval(()=>{o.enqueue({bin:${JSON.stringify(b.fleet)},argv:['event','emit','tick-'+i]});i++;if(i>=10)clearInterval(t);},300);`], { env: b.env, stdio: 'ignore' });
  const d = spawn(process.execPath, [DRAIN], { env, stdio: 'ignore' });
  assert.ok(waitFor(() => b.sent().filter((l) => l.includes('tick-')).length >= 10, 15000), 'all 10 success events sent');
  d.kill('SIGKILL');
  eq.kill('SIGKILL');
  const calls = fs.existsSync(path.join(b.root, 'calls')) ? fs.readFileSync(path.join(b.root, 'calls'), 'utf8').split('\n').filter(Boolean).length : 0;
  assert.ok(calls <= 30 * 5, `refused rows retried ${calls} times, expected <= ${30 * 5}`);
});

test('first row of a task rejected: the newer task update supersedes it, the other task still flows', () => {
  const b = box();
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
if [ "$*" = "task update T1 one" ]; then exit 1; fi
echo "$*|" >> "${path.join(b.root, 'sent.log')}"
`, { mode: 0o755 });
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T1', 'two'], ['task', 'update', 'T2', 'three']]);
  backdateOutbox(b, 1); // flushIn runs in this process: the rows must predate it for the supersede guard to apply
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T1 two', 'task update T2 three']);
  assert.equal(require(LIB).pending(b.env).length, 0, 'the older task update is superseded, not left pending');
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  assert.equal(b.sent().length, 2, 'superseded row is not resent');
});

test('task_terminal dead-letters at once with reason, same-task rows follow the same rule', () => {
  const b = box();
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
if [[ " $* " == *" T1 "* ]]; then echo -n "refused: task_terminal: task T1 already finished " >&2; head -c 400 /dev/zero | tr '\\0' 'x' >&2; echo >&2; exit 1; fi
echo "$*|" >> "${path.join(b.root, 'sent.log')}"
`, { mode: 0o755 });
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'comment', 'T1', 'two'], ['task', 'update', 'T2', 'three']]);
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  const dead = require(LIB).readJsonl(b.obFile('dead.jsonl'));
  assert.equal(dead.length, 2);
  for (const rec of dead) {
    assert.ok(rec.reason.includes('task_terminal'), 'dead record carries the rejection reason');
    assert.ok(rec.reason.length <= 300, `reason truncated to 300 chars (got ${rec.reason.length})`);
  }
  assert.deepEqual(b.sent().map((l) => l.split('|')[0]), ['task update T2 three']);
  assert.equal(require(LIB).pending(b.env).length, 0);
});

test('other refusals under 24 h are not dead-lettered', () => {
  const b = box();
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
echo "refused: try again" >&2; exit 1
`, { mode: 0o755 });
  enqueueIn(b, [['task', 'update', 'T1', 'one']]);
  for (let i = 0; i < 3; i++) flushIn(b, { maxRows: 10, budgetMs: 5000 });
  const dead = b.obFile('dead.jsonl');
  assert.ok(!fs.existsSync(dead) || fs.readFileSync(dead, 'utf8') === '');
  assert.equal(require(LIB).pending(b.env).length, 1);
});

test('drainer: progress text mentioning task_terminal is not a terminal refusal (row stays pending)', () => {
  const b = box();
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
if [[ " \$* " == *"tick-"* ]]; then echo "\$*|" >> "${path.join(b.root, 'sent.log')}"; exit 0; fi
echo "refused: progress: task_terminal mentioned in the body" >&2; exit 1
`, { mode: 0o755 });
  enqueueIn(b, [['event', 'emit', 'aa'], ['event', 'emit', 'tick-1']]);
  const d = spawn(process.execPath, [DRAIN], { env: b.env, stdio: 'ignore' });
  assert.ok(waitFor(() => b.sent().length >= 1 && freePending(b).length === 1, 10000), 'tick sent, refused row kept pending');
  d.kill('SIGKILL');
  const dead = b.obFile('dead.jsonl');
  assert.ok(!fs.existsSync(dead) || fs.readFileSync(dead, 'utf8') === '', 'nothing dead-lettered: the reason field is "progress", not task_terminal');
  assert.equal(freePending(b).length, 1, 'the refused row stays pending');
});

test('hub timeout stops the whole queue: later rows are not sent', () => {
  const b = box();
  b.setMode('hang');
  enqueueIn(b, [['task', 'update', 'T1', 'one'], ['task', 'update', 'T2', 'two']]);
  flushIn(b, { maxRows: 10, budgetMs: 5000 });
  assert.deepEqual(b.sent(), []);
  assert.equal(require(LIB).pending(b.env).length, 2);
  killHangPids(b);
});

test('negative control: parking replaced by break blocks the queue behind the rejected head (red)', () => {
  const src = fs.readFileSync(DRAIN, 'utf8').split("require('./lib/").join(`require('${path.join(__dirname)}/`);
  const needle = 'parked.add(taskKey(r));';
  // the per-row due gate also skips a refused row without parking: the mutant must remove it too, or the
  // mutant drainer would flow other rows past the refused head on the very next pass
  const dueGate = 'if (st && Date.now() < st.due) { parked.add(key); nearestDue = Math.min(nearestDue, st.due); continue; }';
  assert.ok(src.includes(needle), 'refusal-path park present');
  assert.ok(src.includes(dueGate), 'due gate present');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wo-mut-')), 'drain-mutant.js');
  fs.writeFileSync(f, src.replace(needle, 'break;').replace(dueGate, ''));
  const b = box();
  fs.writeFileSync(b.fleet, `#!/usr/bin/env bash
if [ "$1" = "child" ] && [[ " $* " == *" --child c0 "* ]]; then exit 1; fi
echo "$*|" >> "${path.join(b.root, 'sent.log')}"
`, { mode: 0o755 });
  const others = [];
  for (let i = 1; i < 21; i++) others.push(['child', 'start', '--seat', 'ns/c/s1', '--session', 'sess1', '--child', `c${i}`, '--task', `T${i}`]);
  enqueueIn(b, [['child', 'start', '--seat', 'ns/c/s1', '--session', 'sess1', '--child', 'c0', '--task', 'T0'], ...others]);
  const d = spawn(process.execPath, [f], { env: b.env, stdio: 'ignore' });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
  d.kill('SIGKILL');
  assert.equal(b.sent().length, 0, 'mutant never lets the 20 rows past the rejected head');
});

test('lock: a fresh empty lock is held, a reused pid with another start time is stale, two flushSeat wrappers run once', async () => {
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
  const [x, y] = [0, 1].map(() => spawn(process.execPath, ['-e', `require(${JSON.stringify(LIB)}).flushSeat(process.env, { maxRows: 10, budgetMs: 5000 });`], { env: b.env, stdio: 'ignore' }));
  await Promise.all([x, y].map((c) => new Promise((res) => c.on('exit', res))));
  assert.equal(b.sent().length, 4);
  const ppids = new Set(fs.readFileSync(path.join(b.root, 'ppids'), 'utf8').split('\n').filter(Boolean));
  assert.equal(ppids.size, 1, 'exactly one flushSeat sent');
});

// Point-6 regression: between our link() and the lock read the owner may release the lock (the file vanishes).
// That reads as null -> retry the acquire; it must never rename a (possibly new owner's) lock away.
test('lock vanishing at read time: lockHeld says null, takeLock retries and takes it, no stale residue', () => {
  const o = require(LIB);
  const dirp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-lk-'));
  const lock = path.join(dirp, 'drain.lock');
  assert.equal(o.lockHeld(path.join(dirp, 'absent.lock'), true), null, 'an absent lock reads as null with goneAsNull');
  assert.equal(o.lockHeld(path.join(dirp, 'absent.lock', 'x')), false, 'without goneAsNull the contract stays boolean');
  fs.writeFileSync(lock, '999999:1'); // a stale lock sits on disk when the acquire starts
  const origRead = fs.readFileSync;
  let injected = false;
  fs.readFileSync = function (p, ...rest) { // the owner releases right after our link() hits EEXIST
    if (!injected && p === lock) {
      injected = true;
      try { fs.unlinkSync(p); } catch { /* gone */ }
      const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
    }
    return origRead.call(this, p, ...rest);
  };
  try {
    assert.equal(o.takeLock(lock), true, 'the vanished lock is retried and taken');
  } finally { fs.readFileSync = origRead; }
  assert.equal(fs.readFileSync(lock, 'utf8').trim(), `${process.pid}:${o.procStart(process.pid)}`, 'the lock is ours');
  assert.deepEqual(fs.readdirSync(dirp).filter((f) => f.includes('.stale')), [], 'no lock was renamed away');
});

test('compaction races: 4 producers x 300 rows while compact loops: none lost, per-producer order kept', async () => {
  const b = box();
  const prod = (k) => `const o=require(${JSON.stringify(LIB)});for(let i=0;i<300;i++){const r=o.enqueue({bin:'x',argv:['task','update','P${k}',String(i)]});if(!r.ok)process.exit(3);}`;
  const comp = `const d=require(${JSON.stringify(DRAIN)});const t=Date.now();while(Date.now()-t<3000)d.compact(process.env);`;
  const run = (code) => new Promise((res) => { const c = spawn(process.execPath, ['-e', code], { env: b.env, stdio: 'ignore' }); c.on('exit', (rc) => res(rc)); });
  const rcs = await Promise.all([0, 1, 2, 3].map((k) => run(prod(k))).concat([run(comp)]));
  assert.deepEqual(rcs, [0, 0, 0, 0, 0]);
  const rows = require(LIB).readJsonl(b.obFile('outbox.jsonl'));
  assert.equal(rows.length, 1200);
  for (let k = 0; k < 4; k++) assert.deepEqual(rows.filter((r) => r.argv[2] === `P${k}`).map((r) => Number(r.argv[3])), Array.from({ length: 300 }, (_, i) => i));
});

// F7 (r8 loop g1): a droppable advisory row refused with why:'full' is dropped, never sent through a synchronous spawn on the dead hub.
test('full outbox: agent-event-emit and card-notice drop instead of a synchronous spawn', () => {
  const b = box();
  const dir = b.obDir();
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

// obswait-1224: afterStateOf judged a compacted-away predecessor directly, with NAMED
// assertions. Before this case existed, a regression here surfaced only as a flush that
// waited forever (a timeout), never as a failing assert that names the rule.
test('after_state_post_compaction: a delivered+compacted predecessor reads ok, a dead one gone', () => {
  const o = require(LIB);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-afterstate-'));
  // A paths()-shaped view over journals we control: done compacted away (empty), so the
  // predecessor's state is decided by what remains in the other journals.
  const p = {
    outbox: path.join(dir, 'outbox.jsonl'),
    done: path.join(dir, 'done.jsonl'),
    dead: path.join(dir, 'dead.jsonl'),
  };
  try {
    // Done journal compacted away, predecessor in neither remaining journal: it was
    // delivered before the compact — ok, never a forever-pending.
    assert.strictEqual(o.afterStateOf(p, 'row-1'), 'ok');
    // Same compacted state, but the predecessor is traced in the dead journal (its done
    // record wiped with the rest): gone — a dependent row must be blocked, not sent.
    fs.writeFileSync(p.dead, `${JSON.stringify({ id: 'row-1', dead: true, reason: 'task_terminal' })}\n`, { mode: 0o600 });
    assert.strictEqual(o.afterStateOf(p, 'row-1'), 'gone');
    // A blocked trace reads gone the same way.
    fs.writeFileSync(p.dead, `${JSON.stringify({ id: 'row-1', blocked: true })}\n`, { mode: 0o600 });
    assert.strictEqual(o.afterStateOf(p, 'row-1'), 'gone');
    // A healthy done record (no dead/blocked flag): ok even when the row is named there.
    fs.writeFileSync(p.dead, '', { mode: 0o600 });
    fs.writeFileSync(p.done, `${JSON.stringify({ id: 'row-1', ts: Date.now() })}\n`, { mode: 0o600 });
    assert.strictEqual(o.afterStateOf(p, 'row-1'), 'ok');
    // No done record, but the row is still queued in the outbox: pending.
    fs.writeFileSync(p.done, '', { mode: 0o600 });
    fs.writeFileSync(p.outbox, `${JSON.stringify({ id: 'row-1', argv: ['event', 'emit', 'one'] })}\n`, { mode: 0o600 });
    assert.strictEqual(o.afterStateOf(p, 'row-1'), 'pending');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
