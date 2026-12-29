#!/usr/bin/env node
'use strict';

// waitinturn-1224: the trial foreman doc (references/foreman-wait-in-turn.md) must
// hand the seat exactly one runnable wait-segment, and that segment must honor the
// PID / DEADLINE / SEG contract (exit 0 done, 10 still running, 20 deadline).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DOC = path.join(__dirname, '..', '..', 'references', 'foreman-wait-in-turn.md');

function extractBashBlocks(text) {
  const blocks = [];
  for (const m of text.matchAll(/```bash\n([\s\S]*?)```/g)) blocks.push(m[1].trim());
  return blocks;
}

// Run the wait-segment as a bash child; resolves with its exit code and wall time.
function runSegment(script, env) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn('bash', ['-c', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, ms: Date.now() - t0, out }));
  });
}

// Dummy processes are started and reaped by this test itself — no orphans left.
function spawnProcess(argv) {
  const child = spawn(argv[0], argv.slice(1), { stdio: 'ignore' });
  child.unref();
  return child;
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', () => { clearTimeout(t); resolve(); });
  });
}

test('trial_doc_waits_in_turn', async () => {
  const text = fs.readFileSync(DOC, 'utf8');

  // Exactly one bash block, and it is the wait-segment.
  const blocks = extractBashBlocks(text);
  assert.equal(blocks.length, 1, 'doc must contain exactly one bash block');
  const script = blocks[0];

  // The doc says: stay in the same turn and wait in segments; it does not tell
  // the seat to end the turn after dispatching to the background.
  assert.match(text, /留在同一回合/);
  assert.match(text, /分段等/);
  assert.ok(!/丟(到)?背景[^\n。]*結束回合/.test(text), 'must not say "dispatch to background, end the turn"');
  assert.ok(!/派出(去)?[^\n。]*後[^\n。]*結束回合/.test(text), 'must not say "after dispatching, end the turn"');

  const now = Math.floor(Date.now() / 1000);
  const live = spawnProcess(['sleep', '30']);
  try {
    // (a) live process, SEG=1, DEADLINE now+60 -> 10 (segment waited out, still running)
    const r1 = await runSegment(script, {
      PID: String(live.pid), DEADLINE: String(now + 60), SEG: '1',
    });
    assert.equal(r1.code, 10, `live in-segment should exit 10, got ${r1.code} (out: ${r1.out})`);
    assert.ok(r1.ms >= 900, `should wait out the 1s segment, took ${r1.ms}ms`);

    // (b) already-finished process -> 0
    const done = spawnProcess(['true']);
    await waitForExit(done, 3000);
    const r2 = await runSegment(script, {
      PID: String(done.pid), DEADLINE: String(now + 60), SEG: '1',
    });
    assert.equal(r2.code, 0, `finished process should exit 0, got ${r2.code} (out: ${r2.out})`);

    // (c) process dies mid-wait -> 0, and back before the full 3s segment
    const dying = spawnProcess(['sleep', '0.5']);
    await new Promise(r => setTimeout(r, 100));
    const t0 = Date.now();
    const r3 = await runSegment(script, {
      PID: String(dying.pid), DEADLINE: String(now + 60), SEG: '3',
    });
    const elapsed = Date.now() - t0;
    assert.equal(r3.code, 0, `dies mid-wait should exit 0, got ${r3.code} (out: ${r3.out})`);
    assert.ok(elapsed < 2000, `should return early, before the 3s segment, took ${elapsed}ms`);
    await waitForExit(dying, 3000);
  } finally {
    live.kill('SIGKILL');
    await waitForExit(live, 3000);
  }
});

test('deadline_returns_failure', async () => {
  const text = fs.readFileSync(DOC, 'utf8');
  const script = extractBashBlocks(text)[0];
  // (a) live process, DEADLINE one second away, SEG=5 -> waits, then exit 20.
  // Start just after a second boundary, so the epoch-second arithmetic in the segment is stable.
  const live = spawnProcess(['sleep', '30']);
  try {
    await new Promise(r => setTimeout(r, 1000 - (Date.now() % 1000) + 20));
    const t0 = Date.now();
    const r1 = await runSegment(script, {
      PID: String(live.pid), DEADLINE: String(Math.floor(t0 / 1000) + 1), SEG: '5',
    });
    const ms1 = Date.now() - t0;
    assert.equal(r1.code, 20, `deadline reached should exit 20, got ${r1.code} (out: ${r1.out})`);
    assert.ok(ms1 >= 500, `should wait for the deadline, took only ${ms1}ms`);
    assert.ok(ms1 < 2000, `should stop at the deadline, not the full SEG=5 segment, took ${ms1}ms`);

    // SEG is capped by REM (not by SEG): SEG=900 falls back to 570, but
    // DEADLINE=now+2 makes WAIT=2, so a live process exits 20 after ~2s.
    // Start just after a second boundary so the epoch-second arithmetic is stable.
    await new Promise(r => setTimeout(r, 1000 - (Date.now() % 1000) + 20));
    const t0b = Date.now();
    const rSeg900 = await runSegment(script, {
      PID: String(live.pid), DEADLINE: String(Math.floor(t0b / 1000) + 2), SEG: '900',
    });
    const msSeg900 = Date.now() - t0b;
    assert.equal(rSeg900.code, 20, `SEG=900 capped by REM should exit 20, got ${rSeg900.code} (out: ${rSeg900.out})`);
    assert.ok(msSeg900 >= 1500 && msSeg900 < 3500, `SEG=900 should wait ~2s (REM), took ${msSeg900}ms`);

    // Invalid SEG='x' also falls back to 570 and is likewise capped by REM=2.
    await new Promise(r => setTimeout(r, 1000 - (Date.now() % 1000) + 20));
    const t0c = Date.now();
    const rSegX = await runSegment(script, {
      PID: String(live.pid), DEADLINE: String(Math.floor(t0c / 1000) + 2), SEG: 'x',
    });
    const msSegX = Date.now() - t0c;
    assert.equal(rSegX.code, 20, `SEG='x' capped by REM should exit 20, got ${rSegX.code} (out: ${rSegX.out})`);
    assert.ok(msSegX >= 1500 && msSegX < 3500, `SEG='x' should wait ~2s (REM), took ${msSegX}ms`);

    // (b) DEADLINE already past -> 20 immediately
    const past = Math.floor(Date.now() / 1000) - 10;
    const t1 = Date.now();
    const r2 = await runSegment(script, {
      PID: String(live.pid), DEADLINE: String(past), SEG: '5',
    });
    assert.equal(r2.code, 20, `past deadline should exit 20, got ${r2.code} (out: ${r2.out})`);
    assert.ok(Date.now() - t1 < 1200, `past deadline should return immediately, took ${Date.now() - t1}ms`);
  } finally {
    live.kill('SIGKILL');
    await waitForExit(live, 3000);
  }

  // (c) the doc says 20 goes back to the upper layer as a failure
  assert.match(text, /20/);
  assert.match(text, /以失敗交回上層/);

  // (d) negative control: remove the DEADLINE judgement lines (the only two that
  // can exit 20) so a past deadline can no longer produce 20 — proving the
  // deadline judgement is what produces the failure. The REM computation is
  // pointed at a far-future constant so the segment itself stays well-formed.
  const neutered = script
    .split('\n')
    .map(l => {
      if (l.includes('exit 20')) return ' :';
      if (l.includes('DEADLINE')) return l.replace('DEADLINE', '9999999999');
      return l;
    })
    .join('\n');
  assert.notEqual(neutered, script);
  assert.ok(!neutered.includes('exit 20') && !neutered.includes('DEADLINE'), 'neutered script must not judge the deadline anymore');
  const live2 = spawnProcess(['sleep', '30']);
  try {
    const past = Math.floor(Date.now() / 1000) - 10;
    const r3 = await runSegment(neutered, {
      PID: String(live2.pid), DEADLINE: String(past), SEG: '1',
    });
    assert.notEqual(r3.code, 20, `neutered script must not return 20, got ${r3.code} (out: ${r3.out})`);
    assert.equal(r3.code, 10, `neutered script should wait out its segment and exit 10, got ${r3.code}`);
  } finally {
    live2.kill('SIGKILL');
    await waitForExit(live2, 3000);
  }
});
