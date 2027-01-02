'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so a fixture cannot touch the launching repo
// node --test scripts/run-report.test.js
//
// Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E: the auto-review notification used to say one thing
// about two halves — 「結論 red／看審查檔，決定重派或改任務書」 — so a branch that had already
// SHIPped, whose gate simply selected ZERO suites (no TICKET_RUN_TEST_GATE_CMD for the repo),
// read like a review failure and got re-dispatched for nothing. run-report.js splits the two.
//
// These tests pin the SPLIT, not the judgement: terminal, exit code, review_passed and the
// gate rules are untouched by this change, so nothing here asserts a verdict the run did not
// reach. Each case is one situation, one test.
//
// Negative controls (run by mutating the implementation, then reverting):
//   - making reviewOf() read the state's `terminal` instead of the review file's content turns
//     (b) red: a `red` terminal with a SHIP-AS-IS receipt would be reported 審查沒過 — exactly
//     the conflation this ticket removes.
//   - dropping the no_test_gate branch in gateOf() turns (c) red: 「測試沒跑」 becomes 關卡紅
//     and next() says 看關卡紀錄 instead of 先跑受影響測試，綠了再合併.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { mkTestTmp } = require('./lib/test-tmp');

const { report, testCounts } = require('./lib/run-report.js');

const SHIP = 'SHIP-AS-IS';
const FIX = 'FIX-THEN-SHIP';

// A world per test: one scratch root, removed on exit by mkTestTmp's registry.
function world() {
  const root = mkTestTmp('run-report-');
  const write = (name, text) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, text);
    return file;
  };
  return { root, write };
}

// dispatch-review's output as it really lands on disk: a receipt line, the JSON object, and
// whatever else the runner printed around it (`sh: 0: getcwd() failed` is the common one).
function receipt(verdict, { status = 'reviewed', noise = true } = {}) {
  const obj = JSON.stringify({ runner: 'stub', model: 'stub-model', status, verdict, head_sha: 'a'.repeat(40), findings: '' });
  return `${noise ? 'sh: 0: getcwd() failed\n' : ''}${obj}${noise ? '\nsh: 0: getcwd() failed\n' : '\n'}`;
}

// (a) 審查沒過: the receipt says FIX-THEN-SHIP, so the review half is a fail and next() points
// at the receipt — never at a re-dispatch of the gate.
test('(a) review fail: 審查沒過 names the verdict and the receipt', () => {
  const w = world();
  const file = w.write('review.txt', receipt(FIX));
  const r = report({
    terminal: 'needs_fix',
    steps: [{ step: 'review', status: 'needs_fix', log: file }, { step: 'tests', status: 'ok', log: '' }],
    writeback: { review: `${file}:${FIX}` },
  });
  assert.equal(r.review.status, 'fail');
  assert.equal(r.review.verdict, FIX);
  assert.equal(r.review.file, file);
  assert.equal(r.review.reason, '', 'a fail carries no reason: the verdict IS the reason');
  assert.equal(r.gate.status, 'pass');
  assert.equal(r.summary, `審查沒過（${FIX}）；關卡過`);
  assert.equal(r.next, `審查沒過，看審查檔 ${file}`);
});

// (b) 審查過 + 關卡紅, with the receipt's tail carrying two `getcwd` lines: the verdict is read
// from the FILE, not from the terminal. The run's terminal is `red` and the gate really is red,
// but the review half must still say 審查過 — that is the whole point of the split.
test('(b) review pass + gate red: the receipt beats the terminal, the gate is named', () => {
  const w = world();
  const file = w.write('review.txt', receipt(SHIP));
  const log = w.write('tests.log', [
    'running 3 suites',
    'FAIL scripts/alpha.test.js',
    'rc=1 scripts/alpha.test.js',
    '',
  ].join('\n'));
  const r = report({
    terminal: 'red',
    steps: [
      { step: 'review', status: 'ok', log: file },
      { step: 'tests', status: 'rc=1', log },
    ],
    detail: { tests_rc: 1, tests_log: log },
    writeback: { review: `${file}:${SHIP}` },
  });
  assert.equal(r.review.status, 'pass', 'the terminal is red but the receipt SHIPped');
  assert.equal(r.review.verdict, SHIP);
  assert.equal(r.gate.status, 'red');
  assert.equal(r.gate.item, 'scripts/alpha.test.js', 'the first rc=<n> <path> line names the red');
  assert.equal(r.gate.first_error, 'FAIL scripts/alpha.test.js');
  assert.equal(r.gate.log, log);
  assert.equal(r.summary, `審查過（${SHIP}）；關卡紅：scripts/alpha.test.js，第一行錯誤：FAIL scripts/alpha.test.js`);
  assert.equal(r.next, `審查已過，看關卡紀錄 ${log}；不用重派`);
  assert.doesNotMatch(r.next, /重派或改任務書/, 'the old conflation is gone');
});

// (c) 審查過 + 測試沒跑 (zero suites selected): the repo sets no TICKET_RUN_TEST_GATE_CMD, so
// ticket-run ends red on an EMPTY selection. The gate half must say 沒跑 with its own reason —
// not 關卡紅 — and next() must say 不用重派.
test('(c) review pass + gate not run: zero suites is 沒跑, with the reason and 不用重派', () => {
  const w = world();
  const file = w.write('review.txt', receipt(SHIP));
  const log = w.write('tests.log', 'empty suites is not a pass\n');
  const hint = 'no test gate configured: set TICKET_RUN_TEST_GATE_CMD (e.g. bash deploy/gate-select.sh) for this repo; empty selection is not a pass';
  const r = report({
    terminal: 'red',
    steps: [
      { step: 'review', status: 'ok', log: file },
      { step: 'tests', status: 'rc=1', log },
    ],
    detail: { tests_rc: 1, tests_log: log, no_test_gate: hint },
    writeback: { review: `${file}:${SHIP}` },
  });
  assert.equal(r.review.status, 'pass');
  assert.equal(r.gate.status, 'not_run');
  assert.equal(r.gate.item, '', 'nothing ran, so nothing is red');
  assert.equal(r.gate.reason, '這個庫沒設測試關卡（TICKET_RUN_TEST_GATE_CMD），選到 0 支測試');
  assert.equal(r.gate.log, log, 'a gate that never ran still carries its log');
  assert.equal(r.summary, `審查過（${SHIP}）；測試沒跑（這個庫沒設測試關卡（TICKET_RUN_TEST_GATE_CMD），選到 0 支測試）`);
  assert.equal(r.next, `審查已過、測試沒跑：這個庫沒設測試關卡（TICKET_RUN_TEST_GATE_CMD），選到 0 支測試；先跑受影響測試，綠了再合併`);
  assert.doesNotMatch(r.next, /看關卡紀錄/, 'a gate that never ran has no red record to read');
});

// (c2) the two other causes that mean the gate never ran, not that it ran red.
test('(c2) a gate cause that stopped the run before it starts is 沒跑, not 關卡紅', () => {
  const w = world();
  const file = w.write('review.txt', receipt(SHIP));
  for (const [reason, logText] of [['test_gate_cmd_not_found', 'gate cmd not found\n'], ['run worktree unavailable', 'worktree add failed\n']]) {
    const log = w.write(`tests-${reason}.log`, logText);
    const r = report({
      terminal: 'red',
      steps: [{ step: 'review', status: 'ok', log: file }, { step: 'tests', status: 'failed', log }],
      detail: { reason },
      writeback: { review: `${file}:${SHIP}` },
    });
    assert.equal(r.gate.status, 'not_run', `${reason} is a gate that never ran`);
    assert.equal(r.gate.reason, reason, `${reason} is its own reason`);
    assert.equal(r.review.status, 'pass', 'the review half is unaffected by the gate cause');
  }
});

// (d) 審查檔讀不到 = 沒審成: no receipt to read, so the review half reports why — the terminal
// detail's reason when there is one, else the terminal itself.
test('(d) unreadable receipt: 沒審成 names the cause, next says 重送審查', () => {
  const w = world();
  const missing = path.join(w.root, 'no-such-receipt.txt');
  const base = {
    terminal: 'review_failed',
    steps: [{ step: 'review', status: 'rc=2', log: missing }],
  };
  const withDetail = report({ ...base, detail: { reason: 'review seat refused' } });
  assert.equal(withDetail.review.status, 'none');
  assert.equal(withDetail.review.verdict, '');
  assert.equal(withDetail.review.reason, '審查檔讀不到：review seat refused');
  assert.equal(withDetail.summary, `沒審成（審查檔讀不到：review seat refused）；測試沒跑（流程沒走到關卡）`);
  assert.equal(withDetail.next, '沒審成，重送審查');
  // With no detail reason the terminal itself is the cause.
  const bare = report(base);
  assert.equal(bare.review.reason, '審查檔讀不到：review_failed');
  // A receipt that exists but holds no JSON is also 沒審成.
  const junk = w.write('junk.txt', 'sh: 0: getcwd() failed\nnot json at all\n');
  const noJson = report({ terminal: 'red', steps: [{ step: 'review', status: 'ok', log: junk }] });
  assert.equal(noJson.review.status, 'none');
  assert.equal(noJson.review.reason, '審查檔裡沒有判定 JSON');
});

// (e) 都過: both halves green, and next() follows the terminal — merged, hot_path, or a merge
// step that stopped somewhere else.
test('(e) both pass: next follows the terminal', () => {
  const w = world();
  const file = w.write('review.txt', receipt(SHIP));
  const state = (terminal) => ({
    terminal,
    steps: [{ step: 'review', status: 'ok', log: file }, { step: 'tests', status: 'ok', log: '' }],
    writeback: { review: `${file}:${SHIP}` },
  });
  const merged = report(state('merged'));
  assert.equal(merged.review.status, 'pass');
  assert.equal(merged.gate.status, 'pass');
  assert.equal(merged.summary, `審查過（${SHIP}）；關卡過`);
  assert.equal(merged.next, '已併入，做讀回驗收');
  assert.equal(report(state('hot_path')).next, '已審過，排班車併');
  const stopped = report(state('branch_delivered'));
  assert.equal(stopped.summary, `審查過（${SHIP}）；關卡過`);
  assert.equal(stopped.next, `審查和關卡都過，可以合併（合併步驟停在 branch_delivered，先看原因）`);
});

// (e2) the receipt path falls back to the last non-skipped review step's log when the state
// carries no writeback (a run that never reached writeback_result).
test('(e2) no writeback: the last non-skipped review step names the receipt', () => {
  const w = world();
  const good = w.write('review.txt', receipt(SHIP));
  const skipped = w.write('skipped.txt', '');
  const r = report({
    terminal: 'branch_delivered',
    steps: [
      { step: 'review', status: 'skipped', log: skipped },
      { step: 'review_r2', status: 'ok', log: good },
    ],
  });
  assert.equal(r.review.file, good, 'the skipped step is not the receipt');
  assert.equal(r.review.status, 'pass');
});

// (f) testCounts: every supported runner's shape, and null when none is reported.
test('(f) testCounts: node --test, cargo, pytest and a plain N passed', () => {
  // node --test's spec reporter.
  assert.deepEqual(testCounts('ℹ tests 12\nℹ suites 0\nℹ pass 11\nℹ fail 1\n'), { passed: 11, failed: 1 });
  // node --test's TAP-ish summary.
  assert.deepEqual(testCounts('# pass 7\n# fail 0\n'), { passed: 7, failed: 0 });
  // cargo: one `test result:` line per binary, summed.
  assert.deepEqual(
    testCounts('running 5 tests\ntest result: ok. 4 passed; 0 failed; 0 ignored;\ntest result: FAILED. 1 passed; 2 failed;\n'),
    { passed: 5, failed: 2 },
  );
  // pytest, and a bare `N passed` with no failed word (failed counts as 0).
  assert.deepEqual(testCounts('===== 3 passed in 0.42s ====='), { passed: 3, failed: 0 });
  assert.deepEqual(testCounts('18 passed, 2 failed in 9.1s'), { passed: 18, failed: 2 });
  // Nothing reported: null, so the caller says 題數讀不到 rather than inventing a zero.
  assert.equal(testCounts('no counts here\n'), null);
  assert.equal(testCounts(''), null);
  assert.equal(testCounts(null), null);
});

// (g) report() never throws: a state that is not an object, and one whose log path is a
// directory, both read as 沒審成 / 沒跑 instead of raising on the caller's stack.
test('(g) report never throws on a state it cannot read', () => {
  for (const bad of [undefined, null, 'a string', 42, []]) {
    const r = report(bad);
    assert.equal(r.review.status, 'none', `${JSON.stringify(bad)} is not a readable state`);
    assert.equal(r.gate.status, 'not_run');
    assert.equal(typeof r.summary, 'string');
    assert.equal(typeof r.next, 'string');
    assert.ok(r.summary.length > 0 && r.next.length > 0);
  }
  // A log path that is a directory: readText fails, the report still comes back.
  const w = world();
  const dir = path.join(w.root, 'a-directory');
  fs.mkdirSync(dir);
  const r = report({
    terminal: 'red',
    steps: [{ step: 'tests', status: 'rc=1', log: dir }],
    detail: { tests_log: dir },
  });
  assert.equal(r.gate.status, 'red');
  assert.equal(r.gate.first_error, '', 'an unreadable log has no first error line');
});
// Whether anything ran is read from the contract lines, not from a phrase in the output.
test('(h) a red suite that quotes the empty-selection sentence stays red; 0 run with rc 0 is not a pass', () => {
  const dir = mkTestTmp('run-report-h-');
  try {
    const log = path.join(dir, 'tests.log');
    fs.writeFileSync(log, 'empty suites is not a pass: quoted by an assertion\nrc=1 scripts/x.test.js\nsummary: 1 run, 1 failed\n');
    const red = report({ steps: [{ step: 'tests', status: 'rc=1', log }], detail: { tests_log: log, no_test_gate: 'x' } });
    assert.equal(red.gate.status, 'red');
    assert.equal(red.gate.item, 'scripts/x.test.js');
    fs.writeFileSync(log, 'summary: 0 run, 0 failed\n');
    assert.equal(report({ steps: [{ step: 'tests', status: 'ok', log }] }).gate.status, 'not_run');
    // A custom gate that runs node --test itself has no contract line, only the runner's own counts.
    fs.writeFileSync(log, '# tests 0\n# pass 0\n# fail 0\n');
    assert.equal(report({ steps: [{ step: 'tests', status: 'ok', log }] }).gate.status, 'not_run');
    fs.writeFileSync(log, '# tests 3\n# pass 3\n# fail 0\n');
    assert.equal(report({ steps: [{ step: 'tests', status: 'ok', log }] }).gate.status, 'pass');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
