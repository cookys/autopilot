'use strict';
require('./lib/test-git-env');
// node --test scripts/efficiency-metrics.test.js
// Verify-first: this file was written against the contract BEFORE the implementation
// existed (red on MODULE_NOT_FOUND), then the implementation turned it green.
// Coverage: 全讀到 / 部分 unknown（stderr 印 missing <欄名>: <原因>）/ 同週覆寫 /
// 新週附加 / --dry-run 只印列不寫檔 / 表頭已存在時不重複 / 數值不留主機名或帳號名 /
// 讀取器可注入（測試用假的，不打真 fleet）/ fixture 端到端. Negative controls: a reader
// that throws or returns unparseable output must degrade to unknown, never estimate;
// unknown columns print the literal string "unknown" into the table.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'efficiency-metrics.js');
const MIRROR = path.join(__dirname, '..', 'platforms', 'codex', 'plugin', 'scripts', 'efficiency-metrics.js');

// Same EROFS guard as efficiency-items-verify.test.js: read-only /tmp hosts need TMPDIR repointed.
{
  let writable = false;
  try { fs.accessSync(os.tmpdir(), fs.constants.W_OK); writable = true; } catch { /* EROFS/EACCES */ }
  if (!writable) {
    const { bigTmpRoot } = require('./lib/big-tmp.js');
    let root = bigTmpRoot();
    if (root === os.tmpdir()) {
      root = fs.mkdtempSync(path.join(__dirname, '..', '.eff-metrics-scratch-'));
      process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
    }
    process.env.TMPDIR = root;
  }
}

const HEADER = ['week_of', 'train_switch_fail_rate', 'ctl_courier_restarts_per_day', 'pm_wakes_per_hour', 'unknown_state_blocks', 'verified_defects'];

// Injected fake readers. Each returns a number or { unknown: true, missing: "..." }.
function fakeReaders(overrides = {}) {
  const base = {
    train_switch_fail_rate: () => 0.25,
    ctl_courier_restarts_per_day: () => 1.5,
    pm_wakes_per_hour: () => 3.0,
    unknown_state_blocks: () => 7,
    verified_defects: () => 2,
  };
  return { ...base, ...overrides };
}

function tmpFile(name = 'metrics.tsv') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eff-metrics-'));
  return { dir, file: path.join(dir, name) };
}

// Injection path: call the exported main() in-process with fake readers.
// stdout+stderr are captured together; the table content is read back from the file.
function runInProcess(file, args, readers) {
  const mod = require(SCRIPT);
  const captured = [];
  const origErrWrite = process.stderr.write.bind(process.stderr);
  const origOutWrite = process.stdout.write.bind(process.stdout);
  process.stderr.write = (s) => { captured.push(String(s)); return true; };
  process.stdout.write = (s) => { captured.push(String(s)); return true; };
  let code;
  try {
    code = mod.main([file, ...args], { readers });
  } finally {
    process.stderr.write = origErrWrite;
    process.stdout.write = origOutWrite;
  }
  return { code, output: captured.join('') };
}

function readTable(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().length > 0);
}

// The metrics table shape is small; the sample lives inline (no separate fixture file
// is in scope for this script). De-identified: invented week dates, no host or account.
const SAMPLE_TABLE = [
  HEADER.join('\t'),
  ['2026-11-30', 'unknown', 'unknown', '2.5', 'unknown', 'unknown'].join('\t'),
  ['2026-12-07', '0.5', '1', 'unknown', 'unknown', '3'].join('\t'),
].join('\n') + '\n';

test('sample table: header matches the contract and every row has 6 TAB columns', () => {
  const lines = SAMPLE_TABLE.split('\n').filter((l) => l.trim().length > 0);
  assert.equal(lines[0], HEADER.join('\t'), 'first line is the contract header');
  for (const line of lines.slice(1)) {
    assert.equal(line.split('\t').length, HEADER.length, 'every row has 6 TAB columns');
  }
});

test('sample table: a mixed known/unknown table round-trips through writeRow unchanged', () => {
  const { dir, file } = tmpFile();
  try {
    fs.writeFileSync(file, SAMPLE_TABLE, 'utf8');
    // Overwrite one existing week with fresh readings; the other week and the header survive.
    const res = runInProcess(file, ['--week-of', '2026-11-30'], fakeReaders({
      train_switch_fail_rate: () => 0.125,
      pm_wakes_per_hour: () => ({ unknown: true, missing: 'courier ledger empty' }),
    }));
    assert.equal(res.code, 0, res.output);
    const lines = readTable(file);
    assert.equal(lines.length, 3, 'header + two weeks');
    assert.equal(lines[0], HEADER.join('\t'), 'header kept exactly once');
    assert.equal(lines[1], ['2026-11-30', '0.125', '1.5', 'unknown', '7', '2'].join('\t'));
    assert.equal(lines[2], ['2026-12-07', '0.5', '1', 'unknown', 'unknown', '3'].join('\t'), 'other week untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: all five readers readable -> one row of numbers, header written when file is new', () => {
  const { dir, file } = tmpFile();
  try {
    const readers = fakeReaders();
    const res = runInProcess(file, ['--week-of', '2026-12-07'], readers);
    assert.equal(res.code, 0, res.output);
    const lines = readTable(file);
    assert.equal(lines[0], HEADER.join('\t'));
    assert.equal(lines[1], ['2026-12-07', '0.25', '1.5', '3', '7', '2'].join('\t'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: one unreadable reader -> unknown in the cell and "missing <col>: <reason>" on stderr', () => {
  const { dir, file } = tmpFile();
  try {
    const readers = fakeReaders({
      pm_wakes_per_hour: () => ({ unknown: true, missing: 'fleet pm wakes unreadable (courier socket not found)' }),
    });
    const res = runInProcess(file, ['--week-of', '2026-12-07'], readers);
    assert.equal(res.code, 0, res.output);
    const lines = readTable(file);
    const cols = lines[1].split('\t');
    assert.equal(cols[3], 'unknown', 'the unreadable column reads "unknown", never a guess');
    assert.match(res.output, /missing pm_wakes_per_hour: fleet pm wakes unreadable/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: a reader that throws degrades to unknown, does not crash the run', () => {
  const { dir, file } = tmpFile();
  try {
    const readers = fakeReaders({
      verified_defects: () => { throw new Error('boom'); },
    });
    const res = runInProcess(file, ['--week-of', '2026-12-07'], readers);
    assert.equal(res.code, 0, res.output);
    const cols = readTable(file)[1].split('\t');
    assert.equal(cols[5], 'unknown');
    assert.match(res.output, /missing verified_defects: boom/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: same week_of twice overwrites the row; a new week appends', () => {
  const { dir, file } = tmpFile();
  try {
    const readers = fakeReaders();
    let res = runInProcess(file, ['--week-of', '2026-12-07'], readers);
    assert.equal(res.code, 0, res.output);
    res = runInProcess(file, ['--week-of', '2026-12-07'], fakeReaders({ unknown_state_blocks: () => 9 }));
    assert.equal(res.code, 0, res.output);
    let lines = readTable(file);
    assert.equal(lines.length, 2, 'overwrite keeps one row for the week (plus header)');
    assert.equal(lines[1].split('\t')[4], '9', 'the row was overwritten with the new reading');
    res = runInProcess(file, ['--week-of', '2026-12-14'], readers);
    assert.equal(res.code, 0, res.output);
    lines = readTable(file);
    assert.equal(lines.length, 3, 'a new week appends');
    assert.equal(lines[2].split('\t')[0], '2026-12-14');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: --dry-run prints the row and writes nothing', () => {
  const { dir, file } = tmpFile();
  try {
    const readers = fakeReaders();
    const res = runInProcess(file, ['--week-of', '2026-12-07', '--dry-run'], readers);
    assert.equal(res.code, 0, res.output);
    assert.match(res.output, /2026-12-07\t0\.25/);
    assert.equal(fs.existsSync(file), false, 'no file written in dry-run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: existing file with a header does not get a second header', () => {
  const { dir, file } = tmpFile();
  try {
    fs.writeFileSync(file, HEADER.join('\t') + '\n2026-11-30\t1\t2\t3\t4\t5\n', 'utf8');
    const res = runInProcess(file, ['--week-of', '2026-12-07'], fakeReaders());
    assert.equal(res.code, 0, res.output);
    const lines = readTable(file);
    assert.equal(lines.length, 3, 'old row kept, new row appended, one header');
    assert.equal(lines.filter((l) => l.startsWith('week_of')).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: --week-of must be a Monday UTC date; anything else is a usage error', () => {
  const { dir, file } = tmpFile();
  try {
    const res = runInProcess(file, ['--week-of', '2026-12-08'], fakeReaders()); // Tuesday
    assert.equal(res.code, 2);
    const res2 = runInProcess(file, ['--week-of', 'not-a-date'], fakeReaders());
    assert.equal(res2.code, 2);
    const res3 = runInProcess(file, [], fakeReaders());
    assert.equal(res3.code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: no hostname, address or account name ever lands in the table', () => {
  const { dir, file } = tmpFile();
  try {
    // Readers that would leak if the script echoed raw source output into the table.
    const readers = fakeReaders({
      ctl_courier_restarts_per_day: () => ({ unknown: true, missing: 'courier log has host cookys-ctl and account seats-twgame in it' }),
    });
    const res = runInProcess(file, ['--week-of', '2026-12-07'], readers);
    assert.equal(res.code, 0, res.output);
    const table = readTable(file).join('\n');
    assert.doesNotMatch(table, /cookys-ctl|seats-twgame|\/run\/user|@/);
    // The missing reason on stderr may name the source, but the table may not.
    assert.match(res.output, /missing ctl_courier_restarts_per_day/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: CLI without injection runs the real readers and degrades honestly in a sandbox', () => {
  // No fleet in the sandbox PATH -> every real reader must report unknown, never crash.
  const { dir, file } = tmpFile();
  try {
    const r = spawnSync(process.execPath, [SCRIPT, file, '--week-of', '2026-12-07'], {
      encoding: 'utf8', timeout: 120000,
      env: { PATH: '/nonexistent', HOME: dir },
    });
    assert.equal(r.status, 0, r.stderr);
    const lines = readTable(file);
    assert.equal(lines.length, 2, 'header + one row even when everything is unknown');
    const cols = lines[1].split('\t');
    assert.equal(cols[0], '2026-12-07');
    for (const cell of cols.slice(1)) {
      assert.ok(cell === 'unknown' || /^\d+(\.\d+)?$/.test(cell), `cell must be a number or unknown, got: ${cell}`);
    }
    assert.match(r.stderr, /missing /);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mirror: platforms/codex/plugin copy of the script is byte-identical', () => {
  const src = fs.readFileSync(SCRIPT);
  const mir = fs.readFileSync(MIRROR);
  assert.ok(src.equals(mir), 'mirror must be an exact copy of scripts/efficiency-metrics.js');
});
test('pmWakesFromJson: an empty ledger (not the PM courier) is unknown, never 0', () => {
  const { pmWakesFromJson } = require('./efficiency-metrics.js');
  const empty = pmWakesFromJson({ schema: 'fleet.pm-wakes/1', hours: 168, woken: 0, held: 0, unbound: 0 });
  assert.equal(empty.unknown, true);
  assert.match(empty.missing, /ledger is empty/);
  assert.equal(pmWakesFromJson({ hours: 168, woken: 336, held: 10, unbound: 2 }), 2);
  assert.equal(pmWakesFromJson({ hours: 168, woken: 0, held: 5, unbound: 0 }), 0);
  assert.equal(pmWakesFromJson(null).unknown, true);
});

test('sources per efficiency-status.sh L59-89: train, courier, unknown_stop parsers', () => {
  const m = require('./efficiency-metrics.js');
  assert.equal(m.WINDOW_DAYS, 7);
  const tj = ['x shipped: done', 'x shipped: done', 'x shipped: done', 'y stop: rollback_ok', 'z stop: rollback_failed', 'w stop: rollback_skipped'].join('\n');
  assert.equal(m.trainFailFromJournal(tj), 2 / 5);
  assert.equal(m.trainFailFromJournal('').unknown, true);
  assert.equal(m.trainFailFromJournal('-- No entries --').unknown, true);
  const cj = ['Dec 10 systemd[1]: Started fleet-courier.service - fleet', 'Dec 11 systemd[1]: Stopped fleet-courier.service', 'Dec 12 systemd[1]: Started fleet-courier.service'].join('\n');
  assert.equal(m.courierRestartsFromJournal(cj, true), 2 / 7);
  assert.equal(m.courierRestartsFromJournal(cj, false).unknown, true);
  const now = Date.parse('2026-12-12T12:00:00Z');
  const jl = [
    JSON.stringify({ event: 'unknown_stop', ts: '2026-12-11T00:00:00+00:00' }),
    JSON.stringify({ event: 'unknown_stop', ts: '2026-12-01T00:00:00+00:00' }),
    JSON.stringify({ event: 'other', ts: '2026-12-11T00:00:00+00:00' }),
    'not json',
    JSON.stringify({ event: 'unknown_stop', ts: '2026-12-05T12:00:00+00:00' }),
  ].join('\n');
  assert.equal(m.unknownStopsFromJsonl(jl, now), 2);
});

test('--pm-root: unknown_state_blocks reads <root>/log/unknown-stop.jsonl; missing file is unknown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eff-pmroot-'));
  try {
    const metrics = path.join(root, 'metrics.tsv');
    fs.writeFileSync(metrics, HEADER.join('\t') + '\n');
    let r = spawnSync(process.execPath, [SCRIPT, metrics, '--week-of', '2026-12-07', '--pm-root', root, '--dry-run'], { encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /missing unknown_state_blocks: log\/unknown-stop\.jsonl/);
    fs.mkdirSync(path.join(root, 'log'));
    fs.writeFileSync(path.join(root, 'log', 'unknown-stop.jsonl'), JSON.stringify({ event: 'unknown_stop', ts: new Date().toISOString() }) + '\n');
    r = spawnSync(process.execPath, [SCRIPT, metrics, '--week-of', '2026-12-07', '--pm-root', root, '--dry-run'], { encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /missing unknown_state_blocks/);
    assert.equal(r.stdout.trim().split('\t')[4], '1');
    r = spawnSync(process.execPath, [SCRIPT, metrics, '--week-of', '2026-12-07', '--pm-root'], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runReadonly keeps output larger than 1 MB (a week of journal; PM side-by-side 12-12)', () => {
  const { runReadonly } = require('./efficiency-metrics.js');
  const line = 'Dec 12 host systemd[1]: Started fleet-courier.service - fleet courier\n';
  const n = Math.ceil((5 * 1024 * 1024) / line.length);
  const r = runReadonly(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(line)}.repeat(${n}))`]);
  assert.equal(r.status, 0, r.stderr);
  const { courierRestartsFromJournal } = require('./efficiency-metrics.js');
  assert.equal(courierRestartsFromJournal(r.stdout, true) * 7, n);
});

test('runReadonly: a spawn error is a failed read, never empty success', () => {
  const { runReadonly } = require('./efficiency-metrics.js');
  const r = runReadonly('/nonexistent-binary-for-efficiency-metrics', []);
  assert.notEqual(r.status, 0);
});
