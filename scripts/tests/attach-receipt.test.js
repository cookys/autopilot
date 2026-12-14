'use strict';
// Tests for scripts/attach-receipt.js + scripts/lib/delivery-receipt.js — the delivery receipt
// attach (Fleet-Task 01M9SR02W3XQEVVMX4FYV5PS7E).
// Run: timeout 120 node scripts/tests/attach-receipt.test.js
// Every case runs against a fake fleet ($FLEET_BIN seam): the fake logs its argv and answers
// `task show --json` from a fixture file. No real fleet, no real task is ever contacted.
// Negative controls (ATTACH_MUTANT=1): each mode mutates ONE guard out of attach-receipt.js
// (the has-ref skip, the done-when attach call, the unsuccessful-delivery skip, the --commit
// hex validation) and then runs that guard's UNCHANGED positive acceptance assertions against
// the mutant — a control passes only when the mutant breaks them, so removing the fix from
// the real script makes the positive case RED for the intended reason.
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
// <manifest> is the delivery document the mutant reads; <extraArgs> are the CLI args.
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
    // The done-when attach call is removed: bare items are seen but never attached. The
    // mutated result mimics a SUCCESSFUL run (ok, status 0) so the only thing that can
    // expose the missing call is the fleet log itself — exactly the astra finding's shape
    // (an assertion on the defective behavior alone stays green).
    mutated = src.replace(
      'const r = run([\'task\', \'done-when\', task, \'attach\', String(n), commit]);',
      'const r = { ok: true, status: 0 }; // MUTANT: no attach call'
    );
  } else if (mutation === 'no-unsuccessful-skip') {
    // The unsuccessful-delivery skip is removed: a boundary_rejected manifest with a commit
    // attaches its refs like any successful delivery.
    mutated = src.replace(
      'if (UNSUCCESSFUL_STATUSES.has(String(receipt.final_status || \'\'))) {',
      'if (false) { // MUTANT: unsuccessful-delivery skip removed'
    );
  } else if (mutation === 'no-commit-validation') {
    // The --commit hex validation is removed: an arbitrary override string rides through.
    mutated = src.replace(
      'if (args.commit && !COMMIT_RE.test(args.commit)) {',
      'if (false) { // MUTANT: --commit validation removed'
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
  return spawnWith(file, dir, manifest, extraArgs);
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

// The unchanged positive acceptances, shared by the positive cases and every negative control
// (the ATTACH_MUTANT branches below run these same functions against a mutated script).
function assertPositiveAttach(res) {
  assert.strictEqual(res.rc, 0, `rc=${res.rc} stderr=${res.stderr}`);
  assert.strictEqual(res.json.ok, true);
  assert.deepStrictEqual(res.json.attached, [{ n: 1, text: 'bare item' }]);
  assert.deepStrictEqual(res.json.skipped, [{ n: 2, text: 'has ref', reason: 'already_has_ref' }]);
  // Exactly one attach, on item 1, with the receipt's commit.
  assert.match(res.fleetLog, new RegExp(`task done-when ${TASK} attach 1 ${COMMIT}`));
  assert.ok(!res.fleetLog.includes('attach 2'), 'must not attach an item that already has a ref');
}

// An explicitly unsuccessful delivery with a VALID commit attaches nothing, writes no fleet ref.
function assertRejectedManifestSkips(res) {
  assert.strictEqual(res.rc, 0, `rc=${res.rc} stderr=${res.stderr}`);
  assert.strictEqual(res.json.ok, true);
  assert.deepStrictEqual(res.json.attached, []);
  assert.ok(!res.fleetLog.includes('done-when'), 'an unsuccessful delivery never attaches a ref');
}

// An arbitrary --commit string is refused (exit 2) before any fleet write.
function assertInvalidOverrideRefused(res) {
  assert.strictEqual(res.rc, 2, `rc=${res.rc}`);
  assert.strictEqual(res.json && res.json.ok, false);
  assert.match((res.json && res.json.error) || '', /hex sha/, 'the refusal states the receipt SHA rule');
  assert.ok(!res.fleetLog.includes('done-when'), 'an arbitrary string never reaches fleet');
}

test('attach: a bare done_when item gets the attach call; an item with a ref is skipped', () => {
  const dir = sandbox();
  const m = path.join(dir, 'm.json');
  fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT, tip_verify: 'pass', final_status: 'done' }));
  const res = runAttach(dir, m);
  assertPositiveAttach(res);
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

test('attach: an explicitly unsuccessful delivery attaches nothing even with a valid commit', () => {
  const dir = sandbox();
  const m = path.join(dir, 'm.json');
  // The astra finding's exact shape: boundary_rejected, a VALID commit, an item without a ref.
  // A ref attached here would block the next successful delivery's attach (refs are never
  // replaced), so the skip must fire before any fleet write.
  fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT, final_status: 'boundary_rejected' }));
  const res = runAttach(dir, m);
  assertRejectedManifestSkips(res);
  assert.match(res.stderr, /boundary_rejected/, 'the skip is one stderr line, the record stays the manifest');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('attach: an empty --commit= override is refused (exit 2), never a silent manifest fallback', () => {
  const dir = sandbox();
  const m = path.join(dir, 'm.json');
  // The manifest carries a valid commit; the equals-form override is empty. Before the fix
  // `out.commit = ''` fell through to `args.commit || receipt.commit` and attached the
  // manifest's commit — the override looked accepted and did nothing. The refusal is the
  // usage path (stderr + usage line, exit 2, no stdout JSON line).
  fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT }));
  const res = runAttach(dir, m, ['--commit=']);
  assert.strictEqual(res.rc, 2, `rc=${res.rc}`);
  assert.match(res.stderr, /--commit= requires a value/, 'the refusal names the flag');
  assert.ok(!res.fleetLog.includes('done-when'), 'a refused override never reaches fleet');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('attach: an arbitrary --commit string is refused before any fleet write (exit 2)', () => {
  const dir = sandbox();
  const m = path.join(dir, 'm.json');
  fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: null }));
  const res = runAttach(dir, m, ['--commit', 'not-a-sha; rm -rf /']);
  assert.strictEqual(res.rc, 2, `rc=${res.rc}`);
  assert.strictEqual(res.json.ok, false);
  assert.match(res.json.error, /hex sha/, 'the refusal states the receipt SHA rule');
  assert.ok(!res.fleetLog.includes('done-when'), 'an arbitrary string never reaches fleet');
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
// Each mode removes ONE guard from attach-receipt.js, then runs that guard's UNCHANGED
// positive acceptance against the mutant. A control test PASSES only when the mutant breaks
// the acceptance (the expected failure is caught and re-asserted). If the fix is removed
// from the real script, the mutant run IS the unfixed script: the acceptance fails, the catch
// never fires, and the control test goes RED — the genuine red result this contract requires.
// Asserting the defective behavior directly (the old shape) stayed green under the mutation
// and proved nothing.
//
// The three acceptances below are the SAME functions the positive cases run (defined above
// the positive cases, hoisted here for the controls): unchanged, per the finding.

// Run <acceptance> against the mutant's result. Returns the caught failure message, or null
// when the acceptance PASSED — a pass means the mutation did not break the guarantee.
function mutantBreaksAcceptance(acceptance, res) {
  try {
    acceptance(res);
    return null;
  } catch (err) {
    return String((err && err.message) || err);
  }
}

if (MUTANT === 'no-skip') {
  test('NEGATIVE no-skip: without the has-ref guard the positive attach acceptance goes RED', () => {
    const dir = sandbox();
    const m = path.join(dir, 'm.json');
    fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT }));
    const res = mutantRun(dir, m, 'no-skip');
    // The mutation fired only if the unchanged acceptance FAILS on the mutant: item 2 (which
    // already carries a ref) is attached too, so the skipped deepStrictEqual and the
    // "attach 2" guard both break.
    const broke = mutantBreaksAcceptance(assertPositiveAttach, res);
    assert.ok(broke !== null,
      'negative control failed: the mutant still honored the has-ref skip (acceptance did not go red)');
    assert.match(broke, /already_has_ref|attach 2|deepStrictEqual|Expected/,
      `negative control failed for the wrong reason: ${broke}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });
} else if (MUTANT === 'no-attach') {
  test('NEGATIVE no-attach: without the attach call the positive attach acceptance goes RED', () => {
    const dir = sandbox();
    const m = path.join(dir, 'm.json');
    fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT }));
    const res = mutantRun(dir, m, 'no-attach');
    // The mutation fired only if the unchanged acceptance FAILS. The mutant's fake success
    // keeps every JSON assertion green (the old control's blind spot): what must break is
    // the fleet log — the attach call the acceptance requires is absent.
    const broke = mutantBreaksAcceptance(assertPositiveAttach, res);
    assert.ok(broke !== null,
      'negative control failed: the mutant still called done-when attach (acceptance did not go red)');
    assert.match(broke, /attach|done-when|Expected|match/,
      `negative control failed for the wrong reason: ${broke}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });
} else if (MUTANT === 'no-unsuccessful-skip') {
  test('NEGATIVE no-unsuccessful-skip: without the skip the rejected-manifest acceptance goes RED', () => {
    const dir = sandbox();
    const m = path.join(dir, 'm.json');
    fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: COMMIT, final_status: 'boundary_rejected' }));
    const res = mutantRun(dir, m, 'no-unsuccessful-skip');
    // The mutation fired only if the unchanged rejection acceptance FAILS: the mutant
    // attaches the boundary_rejected round's commit — exactly the astra finding.
    const broke = mutantBreaksAcceptance(assertRejectedManifestSkips, res);
    assert.ok(broke !== null,
      'negative control failed: the mutant still skipped the rejected delivery (acceptance did not go red)');
    assert.match(broke, /done-when|attached|deepStrictEqual|Expected|rc=/,
      `negative control failed for the wrong reason: ${broke}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });
} else if (MUTANT === 'no-commit-validation') {
  test('NEGATIVE no-commit-validation: without the hex check the override acceptance goes RED', () => {
    const dir = sandbox();
    const m = path.join(dir, 'm.json');
    fs.writeFileSync(m, JSON.stringify({ fleet_task: TASK, commit: null }));
    const res = mutantRun(dir, m, 'no-commit-validation', ['--commit', 'not-a-sha; rm -rf /']);
    // The mutation fired only if the unchanged refusal acceptance FAILS: the mutant lets the
    // arbitrary string ride to fleet as evidence, so rc is 0 and a done-when write happened.
    const broke = mutantBreaksAcceptance(assertInvalidOverrideRefused, res);
    assert.ok(broke !== null,
      'negative control failed: the mutant still refused the invalid override (acceptance did not go red)');
    assert.match(broke, /rc=|hex sha|never reaches fleet|Expected/,
      `negative control failed for the wrong reason: ${broke}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });
} else {
  test('negative controls are run via ATTACH_MUTANT=no-skip|no-attach|no-unsuccessful-skip|no-commit-validation (never in this pass)', () => {
    // Presence check only: every mutant injection point exists in the real script, so the
    // controls cannot silently rot into no-ops.
    const src = fs.readFileSync(SCRIPT, 'utf8');
    assert.ok(src.includes("if (g6.hasRef(item)) { skipped.push({ n, text, reason: 'already_has_ref' }); return; }"),
      'no-skip injection point missing');
    assert.ok(src.includes("const r = run(['task', 'done-when', task, 'attach', String(n), commit]);"),
      'no-attach injection point missing');
    assert.ok(src.includes("if (UNSUCCESSFUL_STATUSES.has(String(receipt.final_status || ''))) {"),
      'no-unsuccessful-skip injection point missing');
    assert.ok(src.includes('if (args.commit && !COMMIT_RE.test(args.commit)) {'),
      'no-commit-validation injection point missing');
  });
}