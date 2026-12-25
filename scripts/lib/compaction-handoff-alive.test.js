'use strict';
// The compaction handoff asks dispatch-status once whether its open runs are alive, and that question reads no log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { dispatchSection } = require('./compaction-handoff.js');

const STATUS = path.join(__dirname, '..', 'dispatch-status.js');
const DEAD_PID = spawnSync(process.execPath, ['-e', ''], { timeout: 10000 }).pid;

function runsDir(t, manifests) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-alive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  manifests.forEach((m, i) => fs.writeFileSync(path.join(dir, `${m.run_id}.manifest.json`), JSON.stringify({
    schema: 1, role: 'implementer', runner: 'codex', model: 'm', session_id: 's', started_at: `2026-01-01T00:00:0${i}Z`, ...m,
  })));
  return dir;
}
const ask = (dir, ids) => {
  const r = spawnSync(process.execPath, [STATUS, ...ids.flatMap((id) => ['--alive', id]), '--dir', dir], { encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 0, `--alive exit ${r.status} ${r.signal} ${r.stderr}`);
  return r.stdout.trim().split('\n').map((l) => JSON.parse(l));
};
const section = (dir, statusScript) => dispatchSection({ sessionId: 's', roots: new Set(), now: Date.now(), dirs: { dispatchRuns: dir }, statusScript, deadlineAt: Date.now() + 20000 });
const stub = (dir, body) => { const file = path.join(dir, 'status-stub.js'); fs.writeFileSync(file, body); return file; };

test('--alive gives the same answer as --run for every kind of signal', async (t) => {
  const locks = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-alive-lock-'));
  t.after(() => fs.rmSync(locks, { recursive: true, force: true }));
  const held = path.join(locks, 'held'), free = path.join(locks, 'free');
  fs.writeFileSync(held, ''); fs.writeFileSync(free, '');
  const holder = spawn('flock', ['-n', held, 'sh', '-c', 'echo locked; exec cat'], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => holder.stdin.end());
  await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('error', reject); });
  const want = { 'pid-alive': true, 'pid-dead': false, 'no-signal': null, 'lock-held': true, 'lock-free': false, ended: false, missing: null };
  const dir = runsDir(t, [
    { run_id: 'pid-alive', pid: process.pid }, { run_id: 'pid-dead', pid: DEAD_PID }, { run_id: 'no-signal' },
    { run_id: 'lock-held', pid: DEAD_PID, lock_path: held }, { run_id: 'lock-free', pid: process.pid, lock_path: free },
    { run_id: 'ended', pid: process.pid, ended_at: '2026-01-01T00:01:00Z' },
  ]);
  const ids = Object.keys(want);
  assert.deepEqual(ask(dir, ids), ids.map((id) => ({ run_id: id, alive: want[id] })));
  for (const id of ids) {
    const one = JSON.parse(spawnSync(process.execPath, [STATUS, '--run', id, '--dir', dir], { encoding: 'utf8', timeout: 10000 }).stdout);
    assert.equal(typeof one.alive === 'boolean' ? one.alive : null, want[id], `--run ${id}`);
  }
});

test('--alive never opens the log', (t) => {
  const dir = runsDir(t, [{ run_id: 'r', pid: process.pid, log_path: 'set below' }]);
  const fifo = path.join(dir, 'log'); // nothing writes to it: whoever opens it for reading hangs
  execFileSync('mkfifo', [fifo], { timeout: 10000 });
  const file = path.join(dir, 'r.manifest.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), log_path: fifo }));
  assert.deepEqual(ask(dir, ['r']), [{ run_id: 'r', alive: true }]);
});

test('five open runs cost one --list and one --alive call, and each state lands on its own run', (t) => {
  const dir = runsDir(t, [{ run_id: 'r0', pid: process.pid }, { run_id: 'r1', pid: DEAD_PID }, { run_id: 'r2' }, { run_id: 'r3', pid: process.pid }, { run_id: 'r4', pid: DEAD_PID }]);
  const calls = path.join(dir, 'calls');
  const out = section(dir, stub(dir, `const a = process.argv.slice(2); require('fs').appendFileSync(${JSON.stringify(calls)}, a[0] + '\\n');
    const r = require('child_process').spawnSync(process.execPath, [${JSON.stringify(STATUS)}, ...a], { stdio: 'inherit' }); process.exitCode = r.status;`));
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['--list', '--alive']);
  assert.match(out, /^dispatches: 5 without ended_at \(2 running, 1 state unknown, 2 process gone\), 0 most recent ended$/m);
  assert.deepEqual([...out.matchAll(/^ {2}- (\S+) (\S+)/gm)].map((m) => `${m[1]} ${m[2]}`), ['r3 RUNNING', 'r0 RUNNING']);
});

test('a probe that hangs loses only its own answer, and a line cut half-way is asked again', (t) => {
  const dir = runsDir(t, []);
  // Asked newest first: r3, slow, hangs, r0. `slow` is cut half-way through its line unless it is first in the call.
  const out = section(dir, stub(dir, `const fs = require('fs'); const a = process.argv.slice(2);
    if (a[0] === '--list') fs.writeSync(1, JSON.stringify(['r0', 'hangs', 'slow', 'r3'].map((run_id) => ({ run_id, session_id: 's' }))));
    else a.filter((x, i) => a[i - 1] === '--alive').forEach((id, i) => {
      if (id === 'hangs' || (id === 'slow' && i > 0)) { fs.writeSync(1, '{"run_id":"'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); }
      fs.writeSync(1, JSON.stringify({ run_id: id, alive: true }) + '\\n');
    });`));
  assert.match(out, /^dispatches: 4 without ended_at \(3 running, 1 state unknown, 0 process gone\)/m);
  assert.deepEqual([...out.matchAll(/^ {2}- (\S+) (\S+)/gm)].map((m) => `${m[1]} ${m[2]}`), ['r3 RUNNING', 'slow RUNNING', 'r0 RUNNING']);
});
