#!/usr/bin/env node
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
    // 8. a live holder is never robbed, however old the lock file: record() times out instead of stealing.
    {
      const d = path.join(tmp, 'live');
      fs.mkdirSync(d, { recursive: true });
      const lock = path.join(d, 'native-msg-outbox.lock');
      fs.writeFileSync(lock, `${process.pid}:tok\n`);
      const old = new Date(Date.now() - 10000);
      fs.utimesSync(lock, old, old);
      assert.throws(() => lib.record({ from: 'a/b/c', to: 'd/e/f', summary: 'x' }, d), /Timed out/);
      assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}:tok\n`, 'live holder lock untouched');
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

    console.log('native-msg-outbox.test.js: PASS');
  })().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
} catch (e) {
  fs.rmSync(tmp, { recursive: true, force: true });
  throw e;
}
