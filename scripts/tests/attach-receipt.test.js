'use strict';
// Tests for scripts/attach-receipt.js + scripts/lib/delivery-receipt.js — the delivery receipt
// attach (Fleet-Task 01M9SR02W3XQEVVMX4FYV5PS7E).
// Run: timeout 120 node scripts/tests/attach-receipt.test.js
// Every case runs against a fake fleet ($FLEET_BIN seam): the fake logs its argv and answers
// `task show --json` from a fixture file. No real fleet, no real task is ever contacted.
// Negative controls (ATTACH_MUTANT=1): (a) the has-ref skip is removed — the "already has a ref"
// case must go RED; (b) the bare-item attach call is removed — the attach case must go RED.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'attach-receipt.js');
const RECEIPT_LIB = path.join(__dirname, '..', 'lib', 'delivery-receipt.js');
const MUTANT = process.env.ATTACH_MUTANT || '';

const TASK = '01M9SR02W3XQEVVMX4FYV5PS7E';
const COMMIT = 'a'.repeat(40);
const TIP = 'b'.repeat(40);

function sandbox() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'attach-receipt-'));
}

function fakeFleet(dir, showFixture) {
  const log = path.join(dir, 'fleet.log');
  const bin = path.join(dir, 'fake-fleet.sh');
  fs.writeFileSync(showFixture, JSON.stringify({
    task_id: TASK, state: 'running',
    done_when: { total: 2, checked: 0 },
    done_when_items: [
      { text: 'bare item' },
      { text: 'has ref', evidence: COMMIT, evidence_by_assignee: true },
    ],
  }));
  fs.writeFileSync(bin, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then cat "$FAKE_SHOW_JSON"; fi
exit 0
`);
  fs.chmodSync(bin, 0o755);
  return { bin, log };
}

function runAttach(dir, manifest, extraArgs = [], fleetBin = null, showFixture = null) {
  const { bin, log } = fakeFleet(dir, showFixture || path.join(dir, 'show.json'));
  const r = spawnSync(process.execPath, [SCRIPT, manifest, ...extraArgs], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      FLEET_BIN: fleetBin || bin,
      FAKE_FLEET_LOG: log,
      FAKE_SHOW_JSON: showFixture || path.join(dir, 'show.json'),
    },
  });
  const fleetLog = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '', fleetLog, json: safeJson(r.stdout) };
}

function safeJson(s) { try { return JSON.parse((s || '').trim().split('\n').pop()); } catch { return null; } }

// A mutant copy of attach-receipt.js with one guard removed, run the same way the real script is.
function mutantRun(dir, manifest, mutation, extraArgs = [], showFixture = null) {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  let mutated = src;
  if (mutation === 'no-skip') {
    // The has-ref item is no longer recognized: every item is treated as bare.
    mutated = src.replace(
      'if (g6.hasRef(item)) { skipped.push({ n, text, reason: \'already_has_ref\' }); return; }',
      '// MUTANT: has-ref skip removed'
    );
  } else if (mutation === 'no-attach') {
    // The done-when attach call is removed: bare items are seen but never attached.
    mutated = src.replace(
      'const r = run([\'task\', \'done-when\', task, \'attach\', String(n), commit]);',
      'const r = { ok: true }; // MUTANT: no attach call'
    );
  } else {
    throw new Error('unknown mutation ' + mutation);
  }
  assert.notStrictEqual(mutated, src, `mutant injection point missing (${mutation})`);
  const mdir = path.join(dir, `mutant-${mutation}`);
  fs.mkdirSync(mdir, { recursive: true });
  const file = path.join(mdir, 'attach-receipt.js');
  fs.writeFileSync(file, mutated);
  // The mutant lives elsewhere but requires ../lib/*: give it the same layout via a lib symlink.
  fs.symlinkSync(path.join(__dirname, '..', 'lib'), path.join(mdir, 'lib'), 'dir');
  return spawnWith(file, dir, null, []);
}

// Spawn <file> against the fake fleet; <showItems> overrides the done_when fixture items
// (null = the default two-item fixture: one bare, one with a ref).
function spawnWith(file, dir, manifest, extraArgs, showItems = null) {
  const log = path.join(dir, 'fleet.log');
  const show = path.join(dir, 'show.json');
  const items = showItems || [
    { text: 'bare item' },
    { text: 'has ref', evidence: COMMIT, evidence_by_assignee: true },
  ];
  fs.writeFileSync(show, JSON.stringify({
    task_id: TASK, state: 'running',
    done_when: { total: items.length, checked: 0 },
    done_when_items: items,
  }));
  const bin = path.join(dir, 'fake-fleet.sh');
  fs.writeFileSync(bin, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then cat "$FAKE_SHOW_JSON"; fi
exit 0
`);
  fs.chmodSync(bin, 0o755);
  const r = spawnSync(process.execPath, [file, manifest || path.join(dir, 'm.json'), ...extraArgs], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, FLEET_BIN: bin, FAKE_FLEET_LOG: log, FAKE_SHOW_JSON: show },
  });
  const fleetLog = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '', fleetLog, json: safeJson(r.stdout) };
}

// ---- delivery-receipt.js: the normalized receipt fields ----

test('delivery-receipt: reads the dispatch-hetero manifest shape', () => {
  const dir = sandbox();
  const f = path.join(dir, 'm.json');
  fs.writeFileSync(f, JSON.stringify({
    schema: 1, run_id: 'r', fleet_task: TASK, commit: COMMIT, tip_verify: 'pass',
    tip_verify_source: 'flag', final_status: 'boundary_rejected',
  }));
  const { readReceiptFile } = require(RECEIPT_LIB);
  const res = readReceiptFile(f);
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.receipt, {
    task: TASK, commit: COMMIT, files: null, tip_verify: 'pass', evidence_ref: null,
    final_status: 'boundary_rejected',
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('delivery-receipt: reads the ticket-run state shape (task/terminal/merge_sha/steps)', () => {
  const dir = sandbox();
  const f = path.join(dir, 's.json');
  fs.writeFileSync(f, JSON.stringify({
    task: TASK, branch: 'feat/x',
    steps: [
      { step: 'impl', status: 'ok', sha: COMMIT },
      { step: 'merge', status: 'ok', sha: TIP, log: '/tmp/review.log' },
    ],
    terminal: 'merged', merge_sha: TIP,
  }));
  const { readReceiptFile } = require(RECEIPT_LIB);
  const res = readReceiptFile(f);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.receipt.task, TASK);
  assert.strictEqual(res.receipt.commit, TIP); // merge_sha wins over the steps' tips
  assert.strictEqual(res.receipt.final_status, 'merged'); // terminal maps to final_status
  fs.rmSync(dir, { recursive: true, force: true });
});

test('delivery-receipt: a non-object document is an error, never a null receipt', () => {
  const dir = sandbox();
  const f = path.join(dir, 'bad.json');
  fs.writeFileSync(f, '[]');
  const { readReceiptFile } = require(RECEIPT_LIB);
  assert.strictEqual(readReceiptFile(f).ok, false);
  fs.writeFileSync(f, '{not json');
  assert.strictEqual(readReceiptFile(f).ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- attach-receipt.js: the fleet writes ----

test('attach: a bare done_when item gets the attach call; an item with a ref is skipped', () => {
  const dir = sandbox();
  const m = path.join(dir, 'm.json');
  fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT, tip_verify: 'pass', final_status: 'done' }));
  const res = runAttach(dir, m);
  assert.strictEqual(res.rc, 0, `rc=${res.rc} stderr=${res.stderr}`);
  assert.strictEqual(res.json.ok, true);
  assert.deepStrictEqual(res.json.attached, [{ n: 1, text: 'bare item' }]);
  assert.deepStrictEqual(res.json.skipped, [{ n: 2, text: 'has ref', reason: 'already_has_ref' }]);
  // Exactly one attach, on item 1, with the receipt's commit.
  assert.match(res.fleetLog, new RegExp(`task done-when ${TASK} attach 1 ${COMMIT}`));
  assert.ok(!res.fleetLog.includes('attach 2'), 'must not attach an item that already has a ref');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('attach: no commit in the receipt attaches nothing (exit 0, state file stays the record)', () => {
  const dir = sandbox();
  const m = path.join(dir, 'm.json');
  fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: null, final_status: 'boundary_rejected' }));
  const res = runAttach(dir, m);
  assert.strictEqual(res.rc, 0);
  assert.strictEqual(res.json.ok, true);
  assert.strictEqual(res.json.attached.length, 0);
  assert.ok(!res.fleetLog.includes('done-when'), 'no attach without a commit');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('attach: --commit overrides the receipt commit', () => {
  const dir = sandbox();
  const m = path.join(dir, 'm.json');
  fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: null }));
  const res = runAttach(dir, m, ['--commit', TIP]);
  assert.strictEqual(res.rc, 0);
  assert.match(res.fleetLog, new RegExp(`attach 1 ${TIP}`));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('attach: a short or missing task id is refused (exit 2, no fleet writes)', () => {
  const dir = sandbox();
  const m = path.join(dir, 'm.json');
  fs.writeFileSync(m, JSON.stringify({ fleet_task: '01M9SR0', commit: COMMIT }));
  const res = runAttach(dir, m);
  assert.strictEqual(res.rc, 2);
  assert.strictEqual(res.json.ok, false);
  assert.ok(!res.fleetLog.includes('done-when'), 'refused ids never reach fleet');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('attach: an unreadable manifest is exit 2', () => {
  const dir = sandbox();
  const res = runAttach(dir, path.join(dir, 'absent.json'));
  assert.strictEqual(res.rc, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('attach: an empty done_when attaches nothing', () => {
  const dir = sandbox();
  const m = path.join(dir, 'm.json');
  fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT }));
  const res = spawnWith(SCRIPT, dir, m, [], []);
  assert.strictEqual(res.rc, 0);
  assert.strictEqual(res.json.attached.length, 0);
  assert.ok(!res.fleetLog.includes('done-when'));
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- negative controls (ATTACH_MUTANT) ----

if (MUTANT === 'no-skip') {
  test('NEGATIVE no-skip: without the has-ref guard, item 2 is attached too (the case goes RED)', () => {
    const dir = sandbox();
    const m = path.join(dir, 'm.json');
    fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT }));
    const res = mutantRun(dir, m, 'no-skip');
    // The mutant attaches item 2 as well: the real script's guarantee (an item with a ref is
    // left alone) is broken — this is the red the control must show.
    assert.match(res.fleetLog, new RegExp(`attach 2 ${COMMIT}`),
      'negative control failed: the mutant still skipped the ref-carrying item');
    fs.rmSync(dir, { recursive: true, force: true });
  });
} else if (MUTANT === 'no-attach') {
  test('NEGATIVE no-attach: without the attach call, nothing is attached (the case goes RED)', () => {
    const dir = sandbox();
    const m = path.join(dir, 'm.json');
    fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT }));
    const res = mutantRun(dir, m, 'no-attach');
    assert.ok(!res.fleetLog.includes('done-when'),
      'negative control failed: the mutant still called done-when attach');
    fs.rmSync(dir, { recursive: true, force: true });
  });
} else {
  test('negative controls are run via ATTACH_MUTANT=no-skip|no-attach (never in this pass)', () => {
    // Presence check only: both mutant injection points exist in the real script, so the
    // controls cannot silently rot into no-ops.
    const src = fs.readFileSync(SCRIPT, 'utf8');
    assert.ok(src.includes("if (g6.hasRef(item)) { skipped.push({ n, text, reason: 'already_has_ref' }); return; }"),
      'no-skip injection point missing');
    assert.ok(src.includes("const r = run(['task', 'done-when', task, 'attach', String(n), commit]);"),
      'no-attach injection point missing');
  });
}