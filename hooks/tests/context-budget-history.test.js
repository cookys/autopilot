'use strict';
// Fleet-Task 01MAYTB7W5ZSGPVS2T8K2JFXVD: the postCompact measurement history is append-only (never
// overwritten) and the handoff call-count delta. Run: TMPDIR=/tmp node --test hooks/tests/context-budget-history.test.js
// Style: handoff-read-inject.test.js — fs.mkdtempSync + os.tmpdir() sandbox; never the real HOME or live dir.
//
// st.calls source (shared with hooks/context-budget.js main and the shell suite): the context-budget
// state's st.calls is incremented by 1 on EVERY context-budget hook call (`st.calls += 1` there);
// recordHandoffCallCount takes the delta when a handoff note appears. The tests below set st.calls
// directly to stand in for hook calls. The trackNote→record wiring is exercised against a fixture
// pointer file (read-only use of handoff-store's resolveDir/readPointer); the full store write path
// stays covered by the shell suites (context-land-gate.test.sh).
require('../../scripts/lib/test-tmp').isolateTmp('cbh-');
require('../../scripts/lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  postCompactHistoryFile, appendPostCompactHistory, recordHandoffCallCount, trackNote,
} = require('../context-budget-lib.js');

const sandbox = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('postCompactHistoryFile: the history path sits beside the state file in stateDir', () => {
  const dir = sandbox('cb-history-path-');
  const stateDir = path.join(dir, 'context-budget');
  assert.strictEqual(
    postCompactHistoryFile(stateDir, 'sid-x'),
    path.join(stateDir, 'sid-x.history.jsonl'),
  );
});

test('appendPostCompactHistory: two measurements append two rows in order; the second never overwrites the first', () => {
  const dir = sandbox('cb-history-append-');
  const stateDir = path.join(dir, 'context-budget'); // does not exist yet: the helper must mkdir -p
  const sid = '01MAYTB7W5ZSGPVS2T8K2JFXVD';
  const ok1 = appendPostCompactHistory(stateDir, sid, { ts: '2026-12-30T00:00:00.000Z', gen: 1, tokens: 120000 });
  const ok2 = appendPostCompactHistory(stateDir, sid, { ts: '2026-12-30T00:00:01.000Z', gen: 2, tokens: 118500 });
  assert.strictEqual(ok1, true);
  assert.strictEqual(ok2, true);
  const rows = fs.readFileSync(postCompactHistoryFile(stateDir, sid), 'utf8')
    .split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  // An overwrite-style write (writeFileSync) would leave ONE row here; a dedupe would merge rows.
  assert.strictEqual(rows.length, 2, 'two appends leave two rows');
  assert.deepStrictEqual(rows[0], { ts: '2026-12-30T00:00:00.000Z', gen: 1, tokens: 120000 });
  assert.deepStrictEqual(rows[1], { ts: '2026-12-30T00:00:01.000Z', gen: 2, tokens: 118500 });
});

test('appendPostCompactHistory: an unwritable stateDir returns false and does not throw', () => {
  const dir = sandbox('cb-history-fail-');
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'a file where a directory must be');
  assert.strictEqual(appendPostCompactHistory(blocker, 'sid', { ts: 'x', gen: 1, tokens: 1 }), false);
});

test('recordHandoffCallCount: first sighting is the baseline; later sightings record the delta', () => {
  // st.calls stands in for the per-hook-call increment (hooks/context-budget.js main).
  const st = { calls: 5 };
  assert.strictEqual(recordHandoffCallCount(st), null, 'first sighting records nothing');
  assert.strictEqual(st.handoffCallBase, 5);
  assert.strictEqual(st.handoffCallHistory, undefined, 'the baseline creates no history');

  st.calls = 12;
  const row = recordHandoffCallCount(st);
  assert.strictEqual(row.calls, 7);
  assert.strictEqual(row.totalCalls, 12);
  assert.ok(typeof row.ts === 'string' && Number.isFinite(Date.parse(row.ts)), 'row carries an ISO ts');
  assert.strictEqual(st.handoffCallHistory.length, 1);
  assert.strictEqual(st.lastHandoffCalls, 7);
  assert.strictEqual(st.handoffCallBase, 12);

  st.calls = 20;
  const row2 = recordHandoffCallCount(st);
  assert.strictEqual(row2.calls, 8);
  assert.strictEqual(st.handoffCallHistory.length, 2);
  assert.strictEqual(st.lastHandoffCalls, 8);
});

test('recordHandoffCallCount: now overrides the row ts; a calls regression clamps the delta to 0', () => {
  const st = { calls: 10 };
  recordHandoffCallCount(st); // baseline at 10
  st.calls = 30;
  const row = recordHandoffCallCount(st, 1735570000000);
  assert.strictEqual(row.ts, new Date(1735570000000).toISOString());
  const st2 = { calls: 4, handoffCallBase: 10 }; // state rebuilt with a lower counter
  const row2 = recordHandoffCallCount(st2);
  assert.strictEqual(row2.calls, 0);
  assert.strictEqual(row2.totalCalls, 4);
  assert.strictEqual(st2.handoffCallBase, 4);
});

test('trackNote: a NEW note records the call delta; the baseline and a same-name note do not', () => {
  // Fixture pointer file only (read-only handoff-store use); the store write path is shell-covered.
  const root = sandbox('cb-note-');
  const seat = 'hist--claude';
  const seatDir = path.join(root, seat);
  fs.mkdirSync(seatDir);
  const env = { AUTOPILOT_HANDOFF_ROOT: root };
  const put = (name) => fs.writeFileSync(path.join(seatDir, 'LATEST_WITH_NOTE'), `${name}\n`);

  const st = { calls: 3, lastContext: 0 };
  put('000001-20261230T000000Z-manual.md');
  trackNote(st, seat, env); // baseline noteSeen: no record, no call-count base
  assert.ok(st.noteSeen && st.noteSeen.file);
  assert.strictEqual(st.handoffCallBase, undefined, 'the noteSeen baseline is not a call-count baseline');

  st.calls = 4;
  trackNote(st, seat, env); // same name: nothing recorded
  assert.strictEqual(st.handoffCallBase, undefined);

  put('000002-20261230T000100Z-manual.md');
  st.calls = 8;
  trackNote(st, seat, env); // first sighting of a NEW note: call-count baseline only
  assert.strictEqual(st.handoffCallBase, 8);
  assert.strictEqual(st.handoffCallHistory, undefined);

  st.calls = 13;
  put('000003-20261230T000200Z-manual.md');
  trackNote(st, seat, env); // second sighting: delta recorded
  assert.strictEqual(st.handoffCallHistory.length, 1);
  assert.strictEqual(st.lastHandoffCalls, 5);
  assert.strictEqual(st.handoffCallHistory[0].totalCalls, 13);
});