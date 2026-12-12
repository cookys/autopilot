'use strict';
// scripts/local-dispatch-board.test.js — the local dispatch board over fake dispatch_usage/1 ledgers. Tempdirs only:
// every run points --state-dir / --file at a throwaway dir, so the real ledger is never read or written.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'local-dispatch-board.js');
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ldb-'));

// Pinned clock: 2026-12-12T03:00:00Z, so "today" is 2026-12-12 UTC and anything up to 3 h ago is still today.
const NOW = Date.UTC(2026, 11, 12, 3, 0, 0) / 1000;
// "secs ago" -> epoch. A LARGER argument is EARLIER, so a run's started_at is always less than its predecessor's.
const T = (secsAgo) => NOW - secsAgo;

const row = (runId, seat, extra) => Object.assign({
  schema: 'dispatch_usage/1', run_id: runId, seat, host: 'h', requester: { member: null },
  role: 'implementer', runner: 'cc-shim', model: 'qwen-local', status: 'committed',
  started_at: T(600), ended_at: T(500), usage: null,
}, extra || {});

// seatA: a strictly sequential local chain, each run starting after the previous one ended, plus the negative cases.
//   a-stale     still running, started 90 min ago  -> past --stale-mins 30, so NOT running_local
//   a-live      still running, started 10 min ago  -> running_local
//   a-cloud     grok, committed today              -> not local, counted nowhere
//   a-yest      committed, ended 2026-12-11T22:59Z -> not handed_in_today, and far from today's chain
//   a-1..a-5    local, committed today; gaps to the previous end are 300 / 80 / 600 / 60 s, so a-3 and a-5 refill
// seatB: one committed today; its first local run of the day has no predecessor, so no refill.
const FIXTURE = [
  row('a-stale', 'seatA', { status: 'running', started_at: T(90 * 60), ended_at: null }),
  row('a-live', 'seatA', { status: 'running', started_at: T(600), ended_at: null }),
  row('a-cloud', 'seatA', { runner: 'grok', model: 'grok-4.7', status: 'committed', started_at: T(3000), ended_at: T(2900) }),
  row('a-yest', 'seatA', { status: 'committed', started_at: T(4 * 3600), ended_at: T(4 * 3600) - 60 }),
  row('a-1', 'seatA', { status: 'committed', started_at: T(2400), ended_at: T(2300) }),
  row('a-2', 'seatA', { status: 'committed', started_at: T(2000), ended_at: T(1900) }),
  row('a-3', 'seatA', { status: 'committed', started_at: T(1820), ended_at: T(1700) }),
  row('a-4', 'seatA', { status: 'committed', started_at: T(1100), ended_at: T(1000) }),
  row('a-5', 'seatA', { status: 'committed', started_at: T(940), ended_at: T(900) }),
  row('b-done', 'seatB', { status: 'committed', started_at: T(2000), ended_at: T(1900) }),
];

function write(dir, name, lines) {
  fs.writeFileSync(path.join(dir, name), lines.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

// A throwaway state dir holding the fixture as the ledger file for 2026-12.
function seed(lines) {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', lines || FIXTURE);
  return dir;
}

function run(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 30_000,
    env: Object.assign({}, process.env, { LOCAL_BOARD_NOW: String(NOW) }, env || {}),
  });
}

const board = (args, env) => {
  const r = run([...args, '--json'], env);
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

const cell = (out, seat) => out.seats.find((s) => s.seat === seat);

test('two seats: running_local / handed_in_today / refills_today, and the TOTAL row', () => {
  const out = board(['--state-dir', seed()]);
  assert.strictEqual(out.schema, 'local-dispatch-board/1');
  assert.strictEqual(out.date, '2026-12-12', 'the default date is today in UTC');
  assert.deepStrictEqual(out.seats.map((s) => s.seat), ['seatA', 'seatB'], 'one row per seat, sorted');

  assert.strictEqual(cell(out, 'seatA').running_local, 1, 'a-live is inside --stale-mins; a-stale (90 min) is not');
  assert.strictEqual(cell(out, 'seatA').handed_in_today, 5, 'a-1..a-5; a-yest is yesterday and a-cloud is not local');
  assert.strictEqual(cell(out, 'seatA').refills_today, 2, 'gaps 300/80/600/60 -> only the 80 s and 60 s gaps refill');
  assert.deepStrictEqual(
    { running_local: cell(out, 'seatB').running_local, handed_in_today: cell(out, 'seatB').handed_in_today, refills_today: cell(out, 'seatB').refills_today },
    { running_local: 0, handed_in_today: 1, refills_today: 0 },
    'seatB: one committed today, no predecessor so no refill',
  );
  assert.deepStrictEqual(
    { seat: out.total.seat, running_local: out.total.running_local, handed_in_today: out.total.handed_in_today, refills_today: out.total.refills_today },
    { seat: 'TOTAL', running_local: 1, handed_in_today: 6, refills_today: 2 },
    'TOTAL sums the seat rows',
  );
});

test('refill: a 60 s gap counts and a 600 s gap does not, and --refill-secs is the flag not a constant', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('p1-in', 's', { status: 'committed', started_at: T(1500), ended_at: T(1400) }),
    row('p1-out', 's', { status: 'committed', started_at: T(1340), ended_at: T(1300) }), // gap 60 -> refill
    row('p2-in', 's', { status: 'committed', started_at: T(900), ended_at: T(800) }),
    row('p2-out', 's', { status: 'committed', started_at: T(200), ended_at: T(100) }), // gap 600 -> not a refill
  ]);
  const tight = board(['--state-dir', dir]);
  assert.strictEqual(cell(tight, 's').refills_today, 1, 'only the 60 s gap is a refill trigger');
  assert.strictEqual(cell(tight, 's').handed_in_today, 4, 'all four are committed today');
  const wide = board(['--state-dir', dir, '--refill-secs', '600']);
  // At 600 s the 60 s, 400 s and 600 s gaps all qualify; only the first run of the day has no predecessor.
  assert.strictEqual(cell(wide, 's').refills_today, 3, '--refill-secs 600 admits the 400 s and 600 s gaps too');
});

test('negative control: an overlapping run does not count as a refill', () => {
  const dir = mk();
  // The predecessor ends at T(1400); the next run STARTS at T(1600), i.e. BEFORE that end. The naive
  // `started - prevEnd <= refillSecs` test passes on a negative gap, which would call an overlap a refill.
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('o-1', 's', { status: 'committed', started_at: T(2000), ended_at: T(1400) }),
    row('o-2', 's', { status: 'committed', started_at: T(1600), ended_at: T(1000) }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 's').refills_today, 0, 'a run overlapping its predecessor is not a refill');
  // The same pair with --refill-secs 0 must also be 0, and a strictly sequential 0 s gap must be 1.
  assert.strictEqual(cell(board(['--state-dir', dir, '--refill-secs', '0']), 's').refills_today, 0);
  const dir2 = mk();
  write(dir2, 'dispatch-usage-202612.jsonl', [
    row('z-1', 's', { status: 'committed', started_at: T(1000), ended_at: T(900) }),
    row('z-2', 's', { status: 'committed', started_at: T(900), ended_at: T(800) }),
  ]);
  assert.strictEqual(cell(board(['--state-dir', dir2, '--refill-secs', '0']), 's').refills_today, 1, 'a 0 s gap is within 0 s');
});

test('a still-running predecessor is not a refill source: it has no end', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('n-live', 's', { status: 'running', started_at: T(1200), ended_at: null }),
    row('n-after', 's', { status: 'committed', started_at: T(300), ended_at: T(200) }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 's').refills_today, 0, 'the live run cannot end, so the later run has no predecessor');
  assert.strictEqual(cell(out, 's').running_local, 1);
});

test('last row wins per run_id: a finished row replaces its start row', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('r1', 's', { status: 'running', started_at: T(120), ended_at: null }),
    row('r1', 's', { status: 'committed', started_at: T(120), ended_at: T(60) }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 's').running_local, 0, 'the finished row replaced the start row');
  assert.strictEqual(cell(out, 's').handed_in_today, 1);
});

test('isLocalRow: runner local, endpoint ending _local, model starting qwen; cloud is not', () => {
  const { isLocalRow } = require('./local-dispatch-board');
  assert.strictEqual(isLocalRow({ runner: 'local' }), true, 'runner local');
  assert.strictEqual(isLocalRow({ runner: 'cc-shim', endpoint: 'qwen4_35b_local' }), true, 'endpoint _local suffix');
  assert.strictEqual(isLocalRow({ runner: 'cc-shim', model: 'Qwen4-35B-A3B' }), true, 'model qwen prefix, any case');
  assert.strictEqual(isLocalRow({ runner: 'grok', model: 'grok-4.7', endpoint: 'glm' }), false, 'a cloud runner is not local');
  assert.strictEqual(isLocalRow({ runner: 'cc-shim', endpoint: 'locally' }), false, '_local is a suffix, not a substring');
  assert.strictEqual(isLocalRow(null), false, 'a null row is not local');
});

test('--state-dir and --file are both repeatable; the same run_id read twice is one run', () => {
  const a = mk(); const b = mk();
  write(a, 'dispatch-usage-202612.jsonl', [row('r1', 'ns/a', { status: 'committed', started_at: T(300), ended_at: T(200) })]);
  write(b, 'host2-bundle.jsonl', [row('r2', 'ns/b', { status: 'committed', started_at: T(250), ended_at: T(150) })]);
  const out = board(['--state-dir', a, '--state-dir', b, '--file', path.join(b, 'host2-bundle.jsonl')]);
  assert.deepStrictEqual(out.seats.map((s) => [s.seat, s.handed_in_today]), [['ns/a', 1], ['ns/b', 1]],
    'the bundle is read as a dir and as a --file, but r2 collapses to one run');
  assert.strictEqual(out.total.handed_in_today, 2);
});

test('--date picks the day: a yesterday commit does not count for today', () => {
  const dir = seed();
  assert.strictEqual(cell(board(['--state-dir', dir]), 'seatA').handed_in_today, 5);
  const yesterday = board(['--state-dir', dir, '--date', '2026-12-11']);
  assert.strictEqual(cell(yesterday, 'seatA').handed_in_today, 1, 'only a-yest ended on 2026-12-11');
});

test('a refill may cross midnight: the predecessor is any earlier local run of that seat', () => {
  const dir = mk();
  // Predecessor ends 2026-12-11T23:59:00Z; the next local run starts 60 s later, on 2026-12-12.
  const crossEnd = Date.UTC(2026, 11, 11, 23, 59, 0) / 1000;
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('x-prev', 's', { status: 'committed', started_at: crossEnd - 300, ended_at: crossEnd }),
    row('x-next', 's', { status: 'committed', started_at: crossEnd + 60, ended_at: crossEnd + 120 }),
  ]);
  const out = board(['--state-dir', dir, '--date', '2026-12-12']);
  assert.strictEqual(cell(out, 's').handed_in_today, 1, 'only x-next started and ended on 2026-12-12');
  assert.strictEqual(cell(out, 's').refills_today, 1, 'x-next refills the run that ended the day before');
});

test('--stale-mins is the flag, not a constant: 120 min makes the 90-min run live again', () => {
  const out = board(['--state-dir', seed(), '--stale-mins', '120']);
  assert.strictEqual(cell(out, 'seatA').running_local, 2, 'a-stale is inside a 120-minute window');
});

test('a run started in the future is not live; one started exactly now is', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('fut', 's', { status: 'running', started_at: NOW + 3600, ended_at: null }),
    row('atnow', 's', { status: 'running', started_at: NOW, ended_at: null }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 's').running_local, 1, 'only the run started at `now` counts');
});

test('an unreadable file prints one stderr line and is skipped; bad lines are counted, not fatal', () => {
  const dir = seed();
  fs.appendFileSync(path.join(dir, 'dispatch-usage-202612.jsonl'), 'not json at all\n{"schema":"skill_usage/1"}\n[1,2]\n');
  const r = run(['--state-dir', dir, '--file', path.join(mk(), 'no-such-file.jsonl'), '--json']);
  assert.strictEqual(r.status, 0, 'a missing file is a warning, not a failure');
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.skipped_lines, 3, 'three unparseable or foreign lines');
  assert.strictEqual(out.skipped_files.length, 1, 'the missing file is named');
  assert.strictEqual(r.stderr.trim().split('\n').length, 1, 'exactly one stderr line');
  assert.match(r.stderr, /local-dispatch-board: warn:/);
  assert.strictEqual(out.total.handed_in_today, 6, 'the good rows still counted');
});

test('read-only: the state dir and its ledger are byte-identical after a run', () => {
  const dir = seed();
  const before = fs.readFileSync(path.join(dir, 'dispatch-usage-202612.jsonl'), 'utf8');
  const namesBefore = fs.readdirSync(dir).sort();
  run(['--state-dir', dir, '--json']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'dispatch-usage-202612.jsonl'), 'utf8'), before, 'ledger unchanged');
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), namesBefore, 'no file created');
});

test('plain output is a table ending in TOTAL; --json prints exactly one parseable line', () => {
  const dir = seed();
  const plain = run(['--state-dir', dir]);
  assert.strictEqual(plain.status, 0, plain.stderr);
  const lines = plain.stdout.trimEnd().split('\n');
  assert.match(lines[0], /^# \d+ seat\(s\); \d+ row\(s\) read; \d+ line\(s\) skipped$/, 'the read summary is the first line');
  assert.strictEqual(lines[1], '', 'a blank line separates the summary from the table');
  assert.strictEqual(lines[2], 'seat   running_local  handed_in_today  refills_today', 'header row, seat column left-aligned');
  assert.match(lines[3], /^-{5}  -+  -+  -+$/, 'rule row, one dash run per column width');
  assert.strictEqual(lines.length, 7, 'summary + blank + header + rule + 2 seats + TOTAL');
  assert.strictEqual(lines[lines.length - 1], 'TOTAL              1                6              2', 'the last row is TOTAL');
  const json = run(['--state-dir', dir, '--json']);
  assert.strictEqual(json.stdout.trim().split('\n').length, 1, '--json prints exactly one line');
  assert.strictEqual(JSON.parse(json.stdout).seats.length, 2);
});

test('bad arguments exit 2 and name the flag', () => {
  for (const [args, needle] of [
    [['--bogus'], 'unknown argument'],
    [['--date', '2026-13-45'], 'not a real date'],
    [['--date', 'tomorrow'], 'YYYY-MM-DD'],
    [['--stale-mins', 'soon'], '--stale-mins'],
    [['--file'], 'needs a value'],
  ]) {
    const r = run(args);
    assert.strictEqual(r.status, 2, `${args.join(' ')} exits 2`);
    assert.ok(r.stderr.includes(needle), `${args.join(' ')} names ${needle}`);
  }
});

test('seat fallbacks: seat, else requester.member, else host:<host>, else (unknown)', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('f1', 'ns/a', { status: 'committed', started_at: T(300), ended_at: T(200) }),
    row('f2', null, { requester: { member: 'ns/b' }, status: 'committed', started_at: T(300), ended_at: T(200) }),
    row('f3', null, { host: 'box9', requester: { member: null }, status: 'committed', started_at: T(300), ended_at: T(200) }),
    row('f4', null, { host: null, requester: { member: null }, status: 'committed', started_at: T(300), ended_at: T(200) }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.deepStrictEqual(out.seats.map((s) => s.seat), ['(unknown)', 'host:box9', 'ns/a', 'ns/b']);
  assert.strictEqual(out.total.handed_in_today, 4);
});
test('a run still in flight that started within --refill-secs of the previous end counts as a refill', () => {
  const dir = seed([
    row('c-done', 'seatC', { status: 'committed', started_at: T(600), ended_at: T(500) }),
    row('c-live', 'seatC', { status: 'running', started_at: T(470), ended_at: null }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 'seatC').running_local, 1);
  assert.strictEqual(cell(out, 'seatC').refills_today, 1, '30 s after the previous end, still running -> refill');
});
