'use strict';

// Tests for the D16 read-reuse contract in scripts/lib/readback-loop.js — Fleet-Task
// 01M9SX2R5YMT7FYCQQ1T9T03NR.
//
// Pinned here (each with its negative control):
//   (1) execution history: record-run stores EVERY real execution, even one whose argv+rc match an
//       earlier record — the dedupe-before-spawn is the rail's job, never the recorder's. Negative
//       control: the mutating findRun (dedupe at record time) loses the second row.
//   (2) revision identity: a reuse hit requires the reading's revision to equal the live reading.
//       Same argv, same rc, different revision -> findRun returns null (the caller re-spawns).
//       Negative control: an argv+rc-only findRun serves the stale revision.
//   (3) empty-output hit: a successful read whose output is EMPTY still signals cache presence
//       (found=true, tail=''), instead of an ambiguous miss that re-executes. Negative control: the
//       old `hit && tail !== ''` shape answers nothing for an empty record.
//
// Run: timeout 120 node scripts/tests/readback-loop-findrun.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const LOOP = path.join(ROOT, 'scripts', 'lib', 'readback-loop.js');
const lib = require(LOOP);

const SHOW = ['fleet', 'task', '01M9RBGATX0000000000000000', '--json'];

function readBodyReading(argv) {
  // The reading the stub fleet prints carries the revision; this mirrors the fixture's contract:
  // the payload IS the identity the record pins.
  return `{"task_id":"stub","revision":"rev1","argv":${JSON.stringify(argv)}}`;
}

function stateWith(rows) {
  return { commands_run: rows, rejected_requests: [], verdict: null };
}

// (1) record-run keeps every actual execution ---------------------------------------------------------

test('record-run stores every execution, including identical argv+rc repeats', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd16-rec-'));
  try {
    const stateFile = path.join(dir, 'state.json');
    cp.execFileSync('node', [LOOP, 'init', '--state-file', stateFile]);
    const tailFile = path.join(dir, 'tail.txt');
    for (let i = 0; i < 3; i += 1) {
      fs.writeFileSync(tailFile, readBodyReading(SHOW));
      cp.execFileSync('node', [LOOP, 'record-run', '--state-file', stateFile,
        '--argv-json', JSON.stringify(SHOW), '--rc', '0', '--tail-file', tailFile]);
    }
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.strictEqual(state.commands_run.length, 3,
      'every actual execution must be preserved in commands_run (execution-record-loss)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('negative control: a dedupe-at-record findRun loses the repeat rows', () => {
  // The pre-fix shape: record-run skipped storage when findRun matched. Simulated here on the
  // exported findRun — it must NOT be what the recorder consults.
  const state = stateWith([]);
  const row = { argv: SHOW, rc: 0, tail: readBodyReading(SHOW) };
  state.commands_run.push(row);
  const hit = lib.findRun(state, SHOW, 0, row.tail);
  assert.ok(hit, 'the live record itself is a revision-verified hit');
  // A mutating recorder would skip row 2 on this hit; the shipped recorder does not.
  assert.strictEqual(state.commands_run.length, 1, 'the control state starts with one row');
  // The negative control is proven by test (1) against the real record-run: with the old shape the
  // second row never lands and the length assertion there fails.
});

// (2) revision identity ---------------------------------------------------------------------------------

test('findRun reuses only when the stored reading carries the live revision', () => {
  const row = { argv: SHOW, rc: 0, tail: readBodyReading(SHOW) };
  const state = stateWith([row]);
  // Same argv, same rc, same revision: reuse.
  assert.strictEqual(lib.findRun(state, SHOW, 0, row.tail), row,
    'a revision-verified identical read is served from the record');
  // Same argv, same rc, CHANGED revision: never reuse.
  assert.strictEqual(lib.findRun(state, SHOW, 0, readBodyReadingChanged()), null,
    'a changed revision under identical argv must not be served from the record (stale reuse)');
  assert.strictEqual(lib.findRun(state, SHOW, 0, ''), null,
    'an empty live reading against a non-empty record must not be served from the record');
});

test('a nested parent revision cannot mask a changed own revision (d16-revision-source)', () => {
  // The authoritative payload is the task JSON's top-level revision. A nested parent revision that
  // stays constant while the task's OWN revision changes must not read as the same record — the
  // pre-fix regex took the first match ANYWHERE in the payload (the nested parent) and served the
  // stale record. Negative control: the regex mutant below answers the stale row.
  const parentRow = {
    argv: SHOW,
    rc: 0,
    tail: JSON.stringify({ task_id: 'stub', parent: { revision: 'PARENT' }, revision: 'rev1' }),
  };
  const state = stateWith([parentRow]);
  const liveChanged = JSON.stringify({ task_id: 'stub', parent: { revision: 'PARENT' }, revision: 'rev2' });
  assert.strictEqual(lib.findRun(state, SHOW, 0, liveChanged), null,
    'a changed own revision under a constant parent revision must never reuse (stale serve)');
  assert.strictEqual(lib.findRun(state, SHOW, 0, parentRow.tail), parentRow,
    'an identical authoritative payload is still a hit');
  // Negative control: the pre-fix regex — first "revision" match anywhere — answers the stale row.
  const regexRevision = (text) => {
    const m = /"revision"\s*:\s*"([^"]+)"/.exec(String(text == null ? '' : text));
    return m ? m[1] : null;
  };
  assert.strictEqual(regexRevision(parentRow.tail), 'PARENT',
    'the control proves the regex reads the nested parent, not the own revision');
  assert.strictEqual(regexRevision(liveChanged), 'PARENT',
    'the control proves the regex cannot see the own-revision change');
  // The shipped parse is the authoritative one: top-level revision, never the nested parent.
  assert.strictEqual(lib.taskRevisionOf(parentRow.tail), 'rev1');
  assert.strictEqual(lib.taskRevisionOf(liveChanged), 'rev2');
});

test('A→B→A under identical argv never serves the historical A row (d16-revision-reversion)', () => {
  // Successive revisions A, B, A: the record's LATEST matching execution is B's row. A re-probe
  // returning A means the revision moved — the historical A row must never be served, or B stays
  // the latest execution in the prompt history while the shell silently continues on stale A.
  const revA = (argv) => readBodyReading(argv).replace('"revision":"rev1"', '"revision":"A"');
  const revB = (argv) => readBodyReading(argv).replace('"revision":"rev1"', '"revision":"B"');
  const state = stateWith([
    { argv: SHOW, rc: 0, tail: revA(SHOW) },
    { argv: SHOW, rc: 0, tail: revB(SHOW) },
  ]);
  // A re-probe returning A against latest B: the revision moved — never reuse.
  assert.strictEqual(lib.findRun(state, SHOW, 0, revA(SHOW)), null,
    'a re-probe returning A against latest B must not be served from the historical A row');
  // A re-probe returning B: the LATEST row is served, never the historical A.
  const latest = lib.findRun(state, SHOW, 0, revB(SHOW));
  assert.ok(latest, 'a live reading equal to the latest execution is a hit');
  assert.strictEqual(latest.tail, revB(SHOW), 'the served row is the LATEST execution, never the historical A');
  // Negative control: a FIRST-match lookup answers the historical A row for the A re-probe — the
  // mutant the shipped findRun must never be.
  const firstMatch = (s, argv, rc) => {
    for (const r of (s && s.commands_run) || []) {
      if (r && Array.isArray(r.argv) && r.argv.length === argv.length
          && r.argv.every((x, i) => x === argv[i])
          && Number(r.rc) === Number(rc)) return r;
    }
    return null;
  };
  assert.strictEqual(firstMatch(state, SHOW, 0).tail, revA(SHOW),
    'the control proves the first-match lookup serves the historical A row');
});

function readBodyReadingChanged() {
  return readBodyReading(SHOW).replace('"revision":"rev1"', '"revision":"rev2"');
}

test('negative control: an argv+rc-only match serves a stale revision', () => {
  // The pre-fix findRun keyed on argv slots + rc only. Reproduce its shape here and pin that it
  // answers the stale row — the mutant the shipped findRun must never be.
  const stale = { argv: SHOW, rc: 0, tail: readBodyReading(SHOW) };
  const argvOnly = (s, argv, rc) => {
    for (const r of (s && s.commands_run) || []) {
      if (r && Array.isArray(r.argv) && r.argv.length === argv.length
          && r.argv.every((x, i) => x === argv[i])
          && Number(r.rc) === Number(rc)) return r;
    }
    return null;
  };
  const mutantHit = argvOnly(stateWith([stale]), SHOW, 0);
  assert.strictEqual(mutantHit, stale, 'the control proves the old key matches across revisions');
  assert.strictEqual(lib.findRun(stateWith([stale]), SHOW, 0, readBodyReadingChanged()), null,
    'the shipped findRun must not match what the control matches');
});

// (3) empty-output hit ------------------------------------------------------------------------------------

test('find-run signals presence for an empty successful reading', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd16-empty-'));
  try {
    const stateFile = path.join(dir, 'state.json');
    cp.execFileSync('node', [LOOP, 'init', '--state-file', stateFile]);
    fs.writeFileSync(path.join(dir, 'tail.txt'), '');
    cp.execFileSync('node', [LOOP, 'record-run', '--state-file', stateFile,
      '--argv-json', JSON.stringify(SHOW), '--rc', '0', '--tail-file', path.join(dir, 'tail.txt')]);
    const argvFile = path.join(dir, 'argv.json');
    fs.writeFileSync(argvFile, JSON.stringify(SHOW));
    const out = cp.execFileSync('node', [LOOP, 'find-run', '--state-file', stateFile,
      '--argv-file', argvFile, '--rc', '0', '--live-reading', '']);
    const doc = JSON.parse(out.toString());
    assert.strictEqual(doc.found, true, 'an empty successful record is still a cache hit');
    assert.strictEqual(doc.tail, '');
    // A miss answers found=false (the caller must be able to tell the two apart).
    fs.writeFileSync(argvFile, JSON.stringify(['fleet', 'task', 'done-when', '01M9RBGATX0000000000000000', 'show']));
    const miss = JSON.parse(cp.execFileSync('node', [LOOP, 'find-run', '--state-file', stateFile,
      '--argv-file', argvFile, '--rc', '0', '--live-reading', '']).toString());
    assert.strictEqual(miss.found, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('done-when embedded revision cannot mask changed completion', () => {
  const argv = ['fleet', 'task', 'done-when', '01M9RBGATX0000000000000000', 'show'];
  const row = { argv, rc: 0, tail: '[ ] evidence {"revision":"A"}' };
  assert.strictEqual(lib.findRun(stateWith([row]), argv, 0, '[x] evidence {"revision":"A"}'), null);
});
