#!/usr/bin/env node
// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, 'native-msg-outbox.js');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'native-msg-outbox-test-'));
}

function makeStubFleet(dir) {
  const logFile = path.join(dir, 'fleet-stub.log');
  const binPath = path.join(dir, 'fleet-stub.sh');
  fs.writeFileSync(
    binPath,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${logFile}"
exit "\${STUB_FLEET_EXIT:-0}"
`,
    { mode: 0o755 }
  );
  return { binPath, logFile };
}

function runOutbox(args, env) {
  const out = execFileSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 10000,
  });
  return JSON.parse(out.trim());
}

// 1. record -> status pending 1
const tmp = makeTmpDir();
const stateDir = path.join(tmp, 'state');
const { binPath, logFile } = makeStubFleet(tmp);

try {
  runOutbox(
    ['record', '--from', 'ns/c/me', '--to', 'ns/c/peer', '--summary', 'hello peer', '--ts', '2026-11-22T00:00:00Z'],
    { AUTOPILOT_STATE_DIR: stateDir }
  );
  let st = runOutbox(['status'], { AUTOPILOT_STATE_DIR: stateDir });
  assert.deepEqual(st, { pending: 1, replayed: 0, unreplayable: 0 });

  // 2. flush with stub exit 1 -> still pending
  runOutbox(['flush', '--fleet-bin', binPath], {
    AUTOPILOT_STATE_DIR: stateDir,
    STUB_FLEET_EXIT: '1',
  });
  st = runOutbox(['status'], { AUTOPILOT_STATE_DIR: stateDir });
  assert.deepEqual(st, { pending: 1, replayed: 0, unreplayable: 0 });

  // 3. flush with stub exit 0 -> replayed, stub log has "[native 補送]" with from/to/summary
  runOutbox(['flush', '--fleet-bin', binPath], {
    AUTOPILOT_STATE_DIR: stateDir,
    STUB_FLEET_EXIT: '0',
  });
  st = runOutbox(['status'], { AUTOPILOT_STATE_DIR: stateDir });
  assert.deepEqual(st, { pending: 0, replayed: 1, unreplayable: 0 });

  const logContent = fs.readFileSync(logFile, 'utf8');
  assert.match(logContent, /\[native 補送\]/);
  assert.match(logContent, /ns\/c\/me/);
  assert.match(logContent, /ns\/c\/peer/);
  assert.match(logContent, /hello peer/);

  // 4. second flush sends nothing
  const beforeLines = logContent.trim().split('\n').length;
  runOutbox(['flush', '--fleet-bin', binPath], {
    AUTOPILOT_STATE_DIR: stateDir,
    STUB_FLEET_EXIT: '0',
  });
  const afterLines = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
  assert.equal(afterLines, beforeLines);

  // 5. non-fleet `to` -> unreplayable, never sent
  runOutbox(
    ['record', '--from', 'ns/c/me', '--to', 'session-xyz', '--summary', 'non-fleet'],
    { AUTOPILOT_STATE_DIR: stateDir }
  );
  runOutbox(['flush', '--fleet-bin', binPath], {
    AUTOPILOT_STATE_DIR: stateDir,
    STUB_FLEET_EXIT: '0',
  });
  st = runOutbox(['status'], { AUTOPILOT_STATE_DIR: stateDir });
  assert.deepEqual(st, { pending: 0, replayed: 1, unreplayable: 1 });
  const finalLines = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
  assert.equal(finalLines, beforeLines);

  // 7. a stale lock (dead holder) must not stall record(): the hook has a 5 s timeout.
  {
    const staleDir = path.join(tmp, 'stale');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'native-msg-outbox.lock'), '2147483646\n');
    const t0 = Date.now();
    const { record } = require('./native-msg-outbox.js');
    const entry = record({ from: 'a/b/c', to: 'd/e/f', summary: 'x' }, staleDir);
    assert.ok(entry, 'record returned an entry');
    assert.ok(Date.now() - t0 < 1000, `stale lock stolen in <1s, took ${Date.now() - t0}ms`);
    assert.equal(fs.existsSync(path.join(staleDir, 'native-msg-outbox.lock')), false, 'lock released');
  }

  const lib = require('./native-msg-outbox.js');
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitExit = (child) => new Promise((r) => child.on('close', r));

  (async () => {
    // 8. a live holder is never robbed, however old the lock file: record() does not steal; the row is spilled, not lost.
    {
      const d = path.join(tmp, 'live');
      fs.mkdirSync(d, { recursive: true });
      const lock = path.join(d, 'native-msg-outbox.lock');
      fs.writeFileSync(lock, `${process.pid}:tok\n`);
      const old = new Date(Date.now() - 10000);
      fs.utimesSync(lock, old, old);
      const e8 = lib.record({ from: 'a/b/c', to: 'd/e/f', summary: 'x' }, d);
      assert.ok(e8, 'record returns its entry even when the lock cannot be had');
      assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}:tok\n`, 'live holder lock untouched');
      assert.equal(lib.status(d).pending, 1, 'spilled row counts as pending');
      assert.equal(fs.readFileSync(lib.spillPath(d), 'utf8').trim().split('\n').length, 1, 'row is in the spill file');
      // dedupe sees the spill
      const dup = lib.recordMany([{ from: 'a/b/c', to: 'd/e/f', summary: 'k', dedupeKey: 'k1' }, { from: 'a/b/c', to: 'd/e/f', summary: 'k', dedupeKey: 'k1' }], d);
      assert.ok(dup[0] && dup[1] === null, 'in-batch duplicate dropped');
      assert.equal(lib.recordMany([{ from: 'a/b/c', to: 'd/e/f', summary: 'k', dedupeKey: 'k1' }], d)[0], null, 'duplicate of a spilled row dropped');
      // once the lock frees, flush merges the spill into the outbox and replays it
      fs.unlinkSync(lock);
      const st = makeStubFleet(tmp);
      const res8 = lib.flush({ fleetBin: st.binPath }, d);
      assert.equal(res8.sent, 2, 'spilled rows replayed by flush');
      assert.equal(fs.existsSync(lib.spillPath(d)), false, 'spill drained');
    }

    // 9. a record() made while flush is mid-send keeps its row (flush merges, never overwrites with a snapshot).
    {
      const d = path.join(tmp, 'concurrent');
      lib.record({ from: 'a/b/c', to: 'd/e/f', summary: 'first' }, d);
      const slow = path.join(tmp, 'fleet-slow.sh');
      fs.writeFileSync(slow, '#!/usr/bin/env bash\nsleep 4\n', { mode: 0o755 });
      const child = spawn(process.execPath, [SCRIPT, 'flush', '--fleet-bin', slow], {
        env: { ...process.env, AUTOPILOT_STATE_DIR: d }, stdio: 'ignore',
      });
      await sleepMs(3800);
      lib.record({ from: 'a/b/c', to: 'd/e/f', summary: 'during-flush' }, d);
      await waitExit(child);
      const rows = lib.readRows(lib.outboxPath(d));
      assert.deepEqual(rows.map((r) => [r.summary, r.replayed]), [['first', true], ['during-flush', false]]);
    }

    // 11. release only removes a lock that is still its own: a lock rewritten by another holder survives.
    {
      const d = path.join(tmp, 'release-guard');
      fs.mkdirSync(d, { recursive: true });
      const lock = path.join(d, 'native-msg-outbox.lock');
      const release = lib.acquireLock(lock, 1000);
      fs.writeFileSync(lock, `${process.pid}:someone-else\n`);
      release();
      assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}:someone-else\n`, 'foreign lock kept');
    }

    // 10. several processes racing to take over one dead-holder lock: never two holders at once.
    for (let round = 0; round < 15; round++) {
      const d = path.join(tmp, `race${round}`);
      fs.mkdirSync(d, { recursive: true });
      const lock = path.join(d, 'native-msg-outbox.lock');
      const marker = path.join(d, 'held');
      const log = path.join(d, 'double.log');
      fs.writeFileSync(lock, '2147483646\n');
      const code = `
        const fs = require('fs');
        const rel = require(${JSON.stringify(SCRIPT)}).acquireLock(${JSON.stringify(lock)}, 8000);
        try { fs.writeFileSync(${JSON.stringify(marker)}, '1', { flag: 'wx' }); }
        catch { fs.appendFileSync(${JSON.stringify(log)}, 'DOUBLE\\n'); }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
        try { fs.unlinkSync(${JSON.stringify(marker)}); } catch {}
        rel();`;
      const kids = Array.from({ length: 32 }, () => spawn(process.execPath, ['-e', code], { stdio: 'ignore' }));
      const codes = await Promise.all(kids.map(waitExit));
      assert.deepEqual(codes, new Array(32).fill(0));
      assert.equal(fs.existsSync(log), false, 'two processes held the lock at once');
    }

    // 12. regression 2026-12-04: a Stop hook records every peer message of the transcript in one run. One lock plus one
    // full outbox read per message was O(N^2) (3 s at 3000 rows, 39 s at 10000, past the 5 s member timeout). A batch is
    // one lock and one read: 3000 rows, then a re-run that is all duplicates, must each finish well under 2 s.
    {
      const d = path.join(tmp, 'batch');
      const items = Array.from({ length: 3000 }, (_, i) => ({ from: 'a/b/c', to: 'd/e/f', summary: `m${i} ${'y'.repeat(300)}`, dedupeKey: `id:m${i}` }));
      let t0 = Date.now();
      const first = lib.recordMany(items, d);
      const t1 = Date.now() - t0;
      t0 = Date.now();
      const again = lib.recordMany(items, d);
      const t2 = Date.now() - t0;
      assert.equal(first.filter(Boolean).length, 3000);
      assert.equal(again.filter(Boolean).length, 0, 'all duplicates');
      assert.ok(t1 < 2000 && t2 < 2000, `batch record 3000 rows: first ${t1}ms, rerun ${t2}ms (must be < 2000ms)`);
      assert.equal(lib.status(d).pending, 3000);
    }

    console.log('native-msg-outbox.test.js: PASS');
  })().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
} catch (e) {
  fs.rmSync(tmp, { recursive: true, force: true });
  throw e;
}
