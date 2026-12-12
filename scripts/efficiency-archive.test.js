'use strict';
require('./lib/test-git-env');
// node --test scripts/efficiency-archive.test.js
// Verify-first: this file was written against the contract BEFORE the implementation
// existed (red on MODULE_NOT_FOUND), then the implementation turned it green.
// Coverage: 滿 14 天搬走 / 未滿不搬 / 無 verified 標記不搬 / 有 recurred 不搬 /
// --recur 搬回並記 #N / --recur 找不到 exit 2 / --dry-run 不寫 / malformed 保留 /
// 同日覆寫冪等 / fixture 端到端 / mirror parity. Negative controls: a recurred row
// must NOT be archived even when 14 days have passed; without --recur nothing is moved.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'efficiency-archive.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'efficiency-archive-sample.tsv');
const MIRROR = path.join(__dirname, '..', 'platforms', 'codex', 'plugin', 'scripts', 'efficiency-archive.js');
const MIRROR_FIXTURE = path.join(__dirname, '..', 'platforms', 'codex', 'plugin', 'scripts', 'fixtures', 'efficiency-archive-sample.tsv');

// Same EROFS guard as efficiency-items-verify.test.js: read-only /tmp hosts need TMPDIR repointed.
{
  let writable = false;
  try { fs.accessSync(os.tmpdir(), fs.constants.W_OK); writable = true; } catch { /* EROFS/EACCES */ }
  if (!writable) {
    const { bigTmpRoot } = require('./lib/big-tmp.js');
    let root = bigTmpRoot();
    if (root === os.tmpdir()) {
      root = fs.mkdtempSync(path.join(__dirname, '..', '.eff-archive-scratch-'));
      process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
    }
    process.env.TMPDIR = root;
  }
}

// Self-invented 26-char task ids (ULID-style alphabet; no real fleet ids anywhere).
const ID_DONE = '01AAAAAAAABBBBBBBBCCCCCCCC';
const ID_OPEN = '01DDDDDDDDEEEEEEFFFFFFFFFF';

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eff-archive-'));
  fs.mkdirSync(path.join(dir, 'archive'), { recursive: true });
  return dir;
}

function row(id, status, accept) {
  return [id, '來源盤點', '領域', '問題敘述', '修法敘述', '-', '$ true', status, accept];
}

function writeItems(dir, rows) {
  fs.writeFileSync(path.join(dir, 'items.tsv'), rows.map((c) => c.join('\t')).join('\n') + '\n', 'utf8');
}

function readItems(dir) {
  const p = path.join(dir, 'items.tsv');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter((l) => l.trim().length > 0);
}

function runCli(dir, args) {
  return spawnSync(process.execPath, [SCRIPT, dir, ...args], { encoding: 'utf8', timeout: 60000 });
}

function archiveFile(dir, month) {
  const p = path.join(dir, 'archive', `${month}.tsv`);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8');
}

test('fixture: rows carry the archive markers the contract describes', () => {
  const text = fs.readFileSync(FIXTURE, 'utf8');
  assert.match(text, /\[verified:\d{4}-\d{2}-\d{2}\]/);
  assert.match(text, /\[recurred:\d{4}-\d{2}-\d{2}#\d+\]/);
  // De-identified: only the two invented task ids may appear.
  const ids = text.match(/\b01[0-9A-Z]{24}\b/g) || [];
  for (const id of ids) assert.ok([ID_DONE, ID_OPEN].includes(id), `unexpected task id in fixture: ${id}`);
  // 9 TAB columns on every non-empty line except the deliberately malformed IMP-BAD row.
  for (const line of text.split('\n').filter((l) => l.trim().length > 0)) {
    if (line.startsWith('IMP-BAD\t')) continue;
    assert.equal(line.split('\t').length, 9);
  }
});

test('archive: done + verified 滿 14 天 moves to archive/<YYYY-MM>.tsv and leaves items.tsv', () => {
  const dir = tmpDir();
  try {
    // verified 2026-11-01, now 2026-11-15 -> exactly 14 days -> move.
    writeItems(dir, [row('IMP-201', 'done', '讀數來源: 沙箱量測 [verified:2026-11-01]')]);
    const r = runCli(dir, ['--now', '2026-11-15T00:00:00Z']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readItems(dir).length, 0, 'the row is removed from items.tsv');
    const arch = archiveFile(dir, '2026-11');
    assert.ok(arch, 'archive/2026-11.tsv exists (month of the verified date)');
    assert.match(arch, /^IMP-201\t/, 'the row lands verbatim');
    assert.match(arch, /\[verified:2026-11-01\]/);
    // One action line in the output.
    const actionLines = r.stdout.trim().split('\n').filter((l) => l.includes('IMP-201'));
    assert.equal(actionLines.length, 1, 'one line per action');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: verified 未滿 14 天 does NOT move (negative control)', () => {
  const dir = tmpDir();
  try {
    // verified 2026-11-02, now 2026-11-15 -> 13 days -> stay.
    writeItems(dir, [row('IMP-202', 'done', '讀數來源: 沙箱量測 [verified:2026-11-02]')]);
    const r = runCli(dir, ['--now', '2026-11-15T00:00:00Z']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readItems(dir).length, 1, 'the row stays in items.tsv');
    assert.equal(archiveFile(dir, '2026-11'), null, 'no archive file was written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: no verified marker -> never moves, even when done and old', () => {
  const dir = tmpDir();
  try {
    writeItems(dir, [row('IMP-203', 'done', '讀數來源: 沙箱量測')]);
    const r = runCli(dir, ['--now', '2026-12-01T00:00:00Z']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readItems(dir).length, 1, 'the row stays');
    assert.equal(archiveFile(dir, '2026-11'), null);
    assert.equal(archiveFile(dir, '2026-12'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: recurred after verified -> does NOT move even past 14 days (negative control)', () => {
  const dir = tmpDir();
  try {
    // verified 2026-11-01, recurred 2026-11-10 -> now 2026-11-20: 19 days since
    // verified, but the recurrence resets the clock.
    writeItems(dir, [row('IMP-204', 'done', '讀數來源: 沙箱量測 [verified:2026-11-01] [recurred:2026-11-10#1]')]);
    const r = runCli(dir, ['--now', '2026-11-20T00:00:00Z']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readItems(dir).length, 1, 'the row stays because it recurred');
    assert.equal(archiveFile(dir, '2026-11'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: non-done rows with verified markers stay', () => {
  const dir = tmpDir();
  try {
    writeItems(dir, [
      row('IMP-205', 'in-progress', '讀數來源: 沙箱量測 [verified:2026-10-01]'),
      row('IMP-206', 'not-started', '讀數來源: 沙箱量測 [verified:2026-10-01]'),
    ]);
    const r = runCli(dir, ['--now', '2026-11-15T00:00:00Z']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readItems(dir).length, 2, 'only done rows are eligible');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: --recur moves the row back from archive, sets in-progress, appends [recurred:date#N]', () => {
  const dir = tmpDir();
  try {
    // First archive a row via the normal path, then recur it.
    writeItems(dir, [row('IMP-207', 'done', '讀數來源: 沙箱量測 [verified:2026-11-01]')]);
    let r = runCli(dir, ['--now', '2026-11-20T00:00:00Z']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readItems(dir).length, 0);
    assert.ok(archiveFile(dir, '2026-11'));

    // Second recurrence of the same row: N must be existing count + 1 = 2.
    r = runCli(dir, ['--recur', 'IMP-207', '--date', '2026-12-01']);
    assert.equal(r.status, 0, r.stderr);
    const items = readItems(dir);
    assert.equal(items.length, 1, 'the row is back in items.tsv');
    const cols = items[0].split('\t');
    assert.equal(cols[0], 'IMP-207');
    assert.equal(cols[7], 'in-progress', 'status flipped to in-progress');
    assert.match(cols[8], /\[recurred:2026-12-01#1\]$/, 'first recurrence marker appended');
    assert.ok(cols[8].includes('[verified:2026-11-01]'), 'the verified marker is kept');
    // The row is gone from the archive file.
    const arch = archiveFile(dir, '2026-11');
    assert.ok(arch !== null && !arch.includes('IMP-207'), 'the row is removed from the archive file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: --recur N counts existing recurrence markers and appends the next one', () => {
  const dir = tmpDir();
  try {
    // A row already carrying #1 and #2 goes back through --recur: the new marker is #3.
    fs.writeFileSync(path.join(dir, 'archive', '2026-11.tsv'),
      [row('IMP-213', 'done', '讀數來源: 沙箱量測 [verified:2026-11-01] [recurred:2026-11-20#1] [recurred:2026-12-01#2]')]
        .map((c) => c.join('\t')).join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'items.tsv'), '', 'utf8');
    const r = runCli(dir, ['--recur', 'IMP-213', '--date', '2026-12-10']);
    assert.equal(r.status, 0, r.stderr);
    const items = readItems(dir);
    assert.equal(items.length, 1, 'the row is back in items.tsv');
    const cols = items[0].split('\t');
    assert.equal(cols[7], 'in-progress');
    assert.match(cols[8], /\[recurred:2026-12-10#3\]$/, 'N = existing max + 1');
    assert.equal(archiveFile(dir, '2026-11'), '', 'the archive file is left empty after the only row leaves');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: --recur on an unknown id exits 2 and writes nothing', () => {
  const dir = tmpDir();
  try {
    writeItems(dir, [row('IMP-208', 'done', '讀數來源: 沙箱量測 [verified:2026-11-01]')]);
    const before = readItems(dir);
    const r = runCli(dir, ['--recur', 'IMP-999', '--date', '2026-12-01']);
    assert.equal(r.status, 2, `exit 2 expected, got ${r.status}`);
    assert.match(r.stderr, /IMP-999/);
    assert.deepEqual(readItems(dir), before, 'items.tsv untouched');
    assert.equal(archiveFile(dir, '2026-11'), null, 'no archive written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: --dry-run prints the actions but writes nothing', () => {
  const dir = tmpDir();
  try {
    writeItems(dir, [
      row('IMP-209', 'done', '讀數來源: 沙箱量測 [verified:2026-11-01]'),
      row('IMP-210', 'done', '讀數來源: 沙箱量測 [verified:2026-11-02]'),
    ]);
    const r = runCli(dir, ['--now', '2026-11-15T00:00:00Z', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /IMP-209/, 'dry-run names the row it would move');
    assert.doesNotMatch(r.stdout, /IMP-210/, 'the not-yet-eligible row is not named');
    assert.equal(readItems(dir).length, 2, 'items.tsv untouched');
    assert.equal(archiveFile(dir, '2026-11'), null, 'no archive file written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: malformed rows are kept in items.tsv, never archived', () => {
  const dir = tmpDir();
  try {
    writeItems(dir, [
      row('IMP-211', 'done', '讀數來源: 沙箱量測 [verified:2026-11-01]'),
      ['IMP-BAD', 'only', 'three'],
    ]);
    const r = runCli(dir, ['--now', '2026-11-15T00:00:00Z']);
    assert.equal(r.status, 0, r.stderr);
    const items = readItems(dir);
    assert.equal(items.length, 1, 'only the malformed row remains');
    assert.match(items[0], /^IMP-BAD\t/);
    const arch = archiveFile(dir, '2026-11');
    assert.ok(arch && !arch.includes('IMP-BAD'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: repeated run on the same day is idempotent (archive append, no duplicates)', () => {
  const dir = tmpDir();
  try {
    writeItems(dir, [row('IMP-212', 'done', '讀數來源: 沙箱量測 [verified:2026-11-01]')]);
    const r1 = runCli(dir, ['--now', '2026-11-15T00:00:00Z']);
    assert.equal(r1.status, 0, r1.stderr);
    const r2 = runCli(dir, ['--now', '2026-11-15T00:00:00Z']);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(readItems(dir).length, 0, 'second run finds nothing to move');
    const arch = archiveFile(dir, '2026-11');
    assert.equal(arch.split('\n').filter((l) => l.includes('IMP-212')).length, 1, 'the row is archived exactly once');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive: fixture runs end-to-end; only eligible rows move', () => {
  const dir = tmpDir();
  try {
    // Copy the fixture in so the run never touches the repo.
    fs.copyFileSync(FIXTURE, path.join(dir, 'items.tsv'));
    const r = runCli(dir, ['--now', '2026-12-12T00:00:00Z']);
    assert.equal(r.status, 0, r.stderr);
    // Fixture facts (see the file): IMP-301 verified 2026-11-01 (41 days, no recur) ->
    // moves; IMP-302 verified 2026-11-28 (14 days) -> moves; IMP-303 verified 2026-11-01
    // but recurred 2026-12-01 -> stays; IMP-304 not done -> stays; IMP-305 no verified
    // marker -> stays; IMP-BAD malformed -> stays.
    const items = readItems(dir).map((l) => l.split('\t')[0]);
    assert.ok(!items.includes('IMP-301'), 'IMP-301 moved');
    assert.ok(!items.includes('IMP-302'), 'IMP-302 moved');
    assert.ok(items.includes('IMP-303'), 'IMP-303 stayed (recurred)');
    assert.ok(items.includes('IMP-304'), 'IMP-304 stayed (not done)');
    assert.ok(items.includes('IMP-305'), 'IMP-305 stayed (no verified marker)');
    assert.ok(items.includes('IMP-BAD'), 'malformed row stayed');
    const arch = archiveFile(dir, '2026-11');
    assert.ok(arch, 'archive/2026-11.tsv written');
    assert.ok(arch.includes('IMP-301') && arch.includes('IMP-302'));
    assert.ok(!arch.includes('IMP-303'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mirror: platforms/codex/plugin copies of script and fixture are byte-identical', () => {
  const src = fs.readFileSync(SCRIPT);
  const mir = fs.readFileSync(MIRROR);
  assert.ok(src.equals(mir), 'mirror must be an exact copy of scripts/efficiency-archive.js');
  const srcF = fs.readFileSync(FIXTURE);
  const mirF = fs.readFileSync(MIRROR_FIXTURE);
  assert.ok(srcF.equals(mirF), 'mirror fixture must be an exact copy of scripts/fixtures/efficiency-archive-sample.tsv');
});
test('--recur from a month file that keeps other rows rewrites the leftovers (grok g1 #1)', () => {
  const dir = tmpDir();
  try {
    writeItems(dir, []);
    const a = row(ID_DONE, 'done', '通過 [verified:2026-11-01]');
    const b = row(ID_OPEN, 'done', '通過 [verified:2026-11-02]');
    fs.writeFileSync(path.join(dir, 'archive', '2026-11.tsv'), [a, b].map((c) => c.join('\t')).join('\n') + '\n', 'utf8');
    const r = runCli(dir, ['--recur', ID_DONE, '--date', '2026-12-12']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(archiveFile(dir, '2026-11'), b.join('\t') + '\n');
    const items = readItems(dir);
    assert.equal(items.length, 1);
    assert.match(items[0], /\[recurred:2026-12-12#1\]/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('--recur / --date without a value is a usage error and moves nothing (grok g1 #2)', () => {
  const dir = tmpDir();
  try {
    const aged = row(ID_DONE, 'done', '通過 [verified:2026-11-01]');
    writeItems(dir, [aged]);
    for (const args of [['--recur'], ['--recur', ID_DONE, '--date'], ['--date', '--now', '2026-12-12T00:00:00Z']]) {
      const r = runCli(dir, [...args]);
      assert.notEqual(r.status, 0, `args ${args.join(' ')} must fail`);
      assert.equal(readItems(dir).length, 1, `args ${args.join(' ')} must not sweep`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
