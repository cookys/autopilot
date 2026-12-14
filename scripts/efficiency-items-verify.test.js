'use strict';
require('./lib/test-git-env');
// node --test scripts/efficiency-items-verify.test.js
// Verify-first: this file was written against the contract BEFORE the implementation
// existed (red on MODULE_NOT_FOUND), then the implementation turned it green.
// Coverage: pass / no_owner / no_verify_cmd / no_reading_source / owner_not_done /
// verify_failed (--run only) / malformed rows / --claimed-done / --json / dedupe /
// mirror parity. Negative controls: with --run the failing command must be reported
// verify_failed (not silently pass); without --run the same row must NOT be evaluated.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'efficiency-items-verify.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'efficiency-items-sample.tsv');
const MIRROR = path.join(__dirname, '..', 'platforms', 'codex', 'plugin', 'scripts', 'efficiency-items-verify.js');

// Same EROFS guard as affected-suites-fast.test.js: read-only /tmp hosts need TMPDIR repointed.
{
  let writable = false;
  try { fs.accessSync(os.tmpdir(), fs.constants.W_OK); writable = true; } catch { /* EROFS/EACCES */ }
  if (!writable) {
    const { bigTmpRoot } = require('./lib/big-tmp.js');
    let root = bigTmpRoot();
    if (root === os.tmpdir()) {
      root = fs.mkdtempSync(path.join(__dirname, '..', '.eff-items-scratch-'));
      process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
    }
    process.env.TMPDIR = root;
  }
}

// Self-invented 26-char task ids (ULID-style alphabet; no real fleet ids anywhere).
const ID_DONE = '01AAAAAAAABBBBBBBBCCCCCCCC';
const ID_OPEN = '01DDDDDDDDEEEEEEFFFFFFFFFF';
const ID_LOOKUP_FAIL = '01GGGGGGGGHHHHHHHHIIIIIIII';

function fleetOutput(state) {
  // Real fleet output may carry warnings before/after the JSON object.
  return `warning: some fleet noise\n${JSON.stringify({ state })}\ntrailing noise\n`;
}

// Injected fake fleet lookup. Counts calls so the dedupe-by-id contract is observable.
function makeFakeFleet(states) {
  const calls = [];
  return {
    calls,
    lookup(id) {
      calls.push(id);
      if (id === ID_LOOKUP_FAIL) return { output: 'Error: task not found', status: 1 };
      if (!states[id]) throw new Error(`unmocked fleet id: ${id}`);
      return { output: fleetOutput(states[id]) };
    },
  };
}

function defaultFleet() {
  return makeFakeFleet({ [ID_DONE]: 'done', [ID_OPEN]: 'open' });
}

function tmpItems(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eff-items-'));
  const file = path.join(dir, 'items.tsv');
  const body = rows.map((cols) => cols.join('\t')).join('\n') + '\n';
  fs.writeFileSync(file, body, 'utf8');
  return { dir, file };
}

function runCli(file, args) {
  return spawnSync(process.execPath, [SCRIPT, file, ...args], { encoding: 'utf8', timeout: 60000 });
}

test('fixture: 6 rows; five well-formed 9-column rows plus one deliberately malformed row', () => {
  const text = fs.readFileSync(FIXTURE, 'utf8');
  const rows = text.split('\n').filter((l) => l.trim().length > 0);
  assert.equal(rows.length, 6);
  let wellFormed = 0;
  for (const row of rows) {
    const cols = row.split('\t');
    if (cols.length === 9) wellFormed += 1;
  }
  assert.equal(wellFormed, 5, 'five rows carry the full 9 columns');
  // No id outside the two invented ones may appear.
  const ids = text.match(/\b01[0-9A-Z]{24}\b/g) || [];
  for (const id of ids) assert.ok([ID_DONE, ID_OPEN].includes(id), `unexpected task id in fixture: ${id}`);
});

test('parseRows: 9-column rows parse; wrong column count -> malformed with line number', () => {
  const { parseRows } = require(SCRIPT);
  const text = [
    ['IMP-1', 's', 'd', 'p', 'f', '-', '$ true', 'not-started', 'ok'].join('\t'),
    ['IMP-2', 'too', 'few'].join('\t'),
    '   ', // blank-ish line: skipped, not malformed
    ['IMP-3', 'a', 'b', 'c', 'd', 'e', '$ true', 'done', 'f'].join('\t'),
  ].join('\n');
  const { rows, malformed } = parseRows(text);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, 'IMP-1');
  assert.equal(rows[0].line, 1);
  assert.equal(malformed.length, 1);
  assert.equal(malformed[0].line, 2);
  assert.equal(malformed[0].columns, 3);
});

test('evaluate: no_owner only when owner is "-" AND the verify column is not a task id', () => {
  const { evaluate } = require(SCRIPT);
  const fleet = defaultFleet();
  const base = ['IMP-1', 's', 'd', 'p', 'f'];
  // owner "-", verify col "-" -> no_owner AND no_verify_cmd (col 7 is neither a
  // command nor a ticket id, so both defects fire).
  const a = evaluate([...base, '-', '-', 'not-started', 'ok'], { fleet });
  assert.deepEqual(a.missing, ['no_owner', 'no_verify_cmd']);
  // owner "-", verify col IS a 26-char task id -> no no_owner, no no_verify_cmd;
  // that ticket not done -> owner_not_done.
  const b = evaluate([...base, '-', ID_OPEN, 'not-started', 'ok'], { fleet });
  assert.deepEqual(b.missing, ['owner_not_done']);
  // owner is a task id -> never no_owner even if the ticket is not done
  const c = evaluate([...base, ID_OPEN, '$ true', 'not-started', 'ok'], { fleet });
  assert.deepEqual(c.missing, ['owner_not_done']);
  // owner "-" and verify col is a "$ " command -> clean owner story, no defects here
  const d = evaluate([...base, '-', '$ echo hi', 'not-started', 'ok'], { fleet });
  assert.deepEqual(d.missing, []);
});

test('evaluate: no_verify_cmd when the verify column does not start with "$ "', () => {
  const { evaluate } = require(SCRIPT);
  // Owner is a real ticket id (so no_owner cannot fire); col 7 is neither a
  // "$ " command nor a ticket id -> no_verify_cmd only.
  const fleet = makeFakeFleet({ [ID_DONE]: 'done' });
  const r = evaluate(['IMP-1', 's', 'd', 'p', 'f', ID_DONE, 'manual grep', 'not-started', 'ok'], { fleet });
  assert.deepEqual(r.missing, ['no_verify_cmd']);
});

test('evaluate: no_reading_source when column 9 mentions 缺讀數來源', () => {
  const { evaluate } = require(SCRIPT);
  const fleet = defaultFleet();
  const r = evaluate(['IMP-1', 's', 'd', 'p', 'f', '-', '$ true', 'not-started', '缺讀數來源: 沒有儀表板'], { fleet });
  assert.deepEqual(r.missing, ['no_reading_source']);
});

test('evaluate: owner_not_done from a non-done owner ticket; fleet JSON parsed around noise', () => {
  const { evaluate } = require(SCRIPT);
  const fleet = defaultFleet();
  // Owner ticket is "open" -> defect.
  const r = evaluate(['IMP-1', 's', 'd', 'p', 'f', ID_OPEN, '$ true', 'not-started', 'ok'], { fleet });
  assert.deepEqual(r.missing, ['owner_not_done']);
  assert.deepEqual(fleet.calls, [ID_OPEN]);
  // Fleet output wrapper with warnings around the JSON still yields state done.
  const noisy = { lookup: () => ({ output: `WARN x\n${JSON.stringify({ state: 'done' })}\nyarn\n` }) };
  const ok = evaluate(['IMP-1', 's', 'd', 'p', 'f', ID_OPEN, '$ true', 'not-started', 'ok'], { fleet: noisy });
  assert.deepEqual(ok.missing, []);
  // Nested state (task.state) also accepted.
  const nested = { lookup: () => ({ output: JSON.stringify({ task: { state: 'done' } }) }) };
  const ok2 = evaluate(['IMP-1', 's', 'd', 'p', 'f', ID_OPEN, '$ true', 'not-started', 'ok'], { fleet: nested });
  assert.deepEqual(ok2.missing, []);
});

test('evaluate: --run runs the cmd; $ true passes, $ false -> verify_failed; no --run never runs it', () => {
  const { evaluate } = require(SCRIPT);
  const fleet = defaultFleet();
  const rowOk = ['IMP-1', 's', 'd', 'p', 'f', '-', '$ true', 'not-started', 'ok'];
  const rowBad = ['IMP-2', 's', 'd', 'p', 'f', '-', '$ false', 'not-started', 'ok'];
  // Without --run: neither command may run; no defect raised for $ false.
  const a = evaluate(rowBad, { fleet });
  assert.deepEqual(a.missing, []);
  // With --run: $ true passes, $ false fails.
  const b = evaluate(rowOk, { fleet, run: true });
  assert.deepEqual(b.missing, []);
  const c = evaluate(rowBad, { fleet, run: true });
  assert.deepEqual(c.missing, ['verify_failed']);
  // Negative control: a timeout-able command (sleep 5 with a 1s ceiling) must be
  // treated as failure, not hang the evaluator. The ceiling is injectable for tests.
  const t0 = Date.now();
  const d = evaluate(['IMP-3', 's', 'd', 'p', 'f', '-', '$ sleep 5', 'not-started', 'ok'], { fleet, run: true, timeoutMs: 1000 });
  assert.deepEqual(d.missing, ['verify_failed']);
  assert.ok(Date.now() - t0 < 4000, 'timeout ceiling must kill the child, not wait it out');
});

test('verifyItems: per-row verdicts, dedupe of fleet lookups, claimed-done set, malformed kept separate', () => {
  const { verifyItems } = require(SCRIPT);
  const fleet = defaultFleet();
  const rows = [
    ['IMP-1', 's', 'd', 'p', 'f', ID_DONE, '$ true', 'not-started', 'ok'],        // pass
    ['IMP-2', 's', 'd', 'p', 'f', ID_DONE, '$ true', 'in-progress', 'ok'],       // owner done -> claimed done
    ['IMP-3', 's', 'd', 'p', 'f', ID_OPEN, '$ true', 'done', 'ok'],              // row done -> claimed done, owner open but not looked up
    ['IMP-4', 's', 'd', 'p', 'f', '-', '$ true', 'done', 'ok'],                  // row done -> claimed done
    ['IMP-5', 's', 'd', 'p', 'f', '-', 'grep x', 'not-started', '缺讀數來源: 無'], // two defects
    ['IMP-6', 's', 'd', 'p', 'f', ID_DONE, '$ true', 'not-started', 'ok'],       // second lookup of ID_DONE
    ['IMP-BAD', 'only', 'three'],                                                // malformed
  ].map((cols, i) => ({ id: cols[0], cols, line: i + 1 }));
  // verifyItems receives only the well-formed rows; malformed was already split off by parseRows.
  const res = verifyItems(rows.slice(0, 6), { fleet, malformed: [{ line: 7, columns: 3 }] });
  assert.equal(res.total, 6);
  assert.equal(res.malformed.length, 1);
  const byId = Object.fromEntries(res.rows.map((r) => [r.id, r]));
  assert.equal(byId['IMP-1'].pass, true);
  assert.equal(byId['IMP-2'].claimedDone, true);
  assert.equal(byId['IMP-3'].missing.length, 0, 'row status done short-circuits the owner lookup');
  assert.equal(byId['IMP-3'].claimedDone, true);
  assert.equal(byId['IMP-4'].claimedDone, true);
  assert.deepEqual(byId['IMP-5'].missing, ['no_owner', 'no_verify_cmd', 'no_reading_source']);
  // ID_DONE appears on 3 rows but must be looked up exactly once (cache across rows).
  assert.equal(fleet.calls.filter((c) => c === ID_DONE).length, 1);
  // IMP-3 has row status done -> claimed-done short-circuit: no owner lookup needed.
  assert.equal(fleet.calls.filter((c) => c === ID_OPEN).length, 0);
});

test('CLI default: one line per row + malformed report + "total N pass P" summary', () => {
  const { dir, file } = tmpItems([
    ['IMP-1', 's', 'd', 'p', 'f', '-', '$ true', 'not-started', 'ok'],
    ['IMP-2', 's', 'd', 'p', 'f', '-', 'grep', 'not-started', '缺讀數來源: 無'],
    ['IMP-BAD', 'x', 'y'],
  ]);
  try {
    // No fleet ids involved -> no fleet lookup at all; must not touch real fleet.
    const r = runCli(file, []);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.match(lines[0], /^IMP-1\tpass$/);
    assert.match(lines[1], /^IMP-2\t缺: no_owner,no_verify_cmd,no_reading_source$/);
    assert.match(lines[2], /^malformed\t3\t9$/, 'malformed line reports got/wanted column counts');
    assert.match(lines[3], /^total 2 pass 1$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --json: array-shaped payload with rows, malformed, totals', () => {
  const { dir, file } = tmpItems([
    ['IMP-1', 's', 'd', 'p', 'f', '-', '$ true', 'not-started', 'ok'],
    ['IMP-2', 's', 'd', 'p', 'f', '-', 'grep', 'not-started', 'ok'],
  ]);
  try {
    const r = runCli(file, ['--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(Array.isArray(out.rows), 'json output has a rows array');
    assert.equal(out.total, 2);
    assert.equal(out.pass, 1);
    // IMP-2: owner "-" and col 7 "grep" is neither a command nor a ticket id.
    assert.deepEqual(out.rows[1].missing, ['no_owner', 'no_verify_cmd']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --claimed-done: keeps only rows claimed done (status done OR owner ticket done)', () => {
  const { dir, file } = tmpItems([
    ['IMP-1', 's', 'd', 'p', 'f', '-', '$ true', 'not-started', 'ok'],
    ['IMP-2', 's', 'd', 'p', 'f', ID_DONE, '$ true', 'done', 'ok'],
    ['IMP-3', 's', 'd', 'p', 'f', '-', '$ true', 'in-progress', 'ok'],
  ]);
  try {
    const r = runCli(file, ['--claimed-done']);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 2, 'only the claimed-done row plus summary');
    // IMP-2 is claimed done via its row status; owner ticket ID_DONE is done too,
    // but the lookup is cached so it is made exactly once across the whole run.
    assert.match(lines[0], /^IMP-2\tpass$/);
    assert.match(lines[1], /^total 1 pass 1$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --run: "$ true" passes and "$ false" is flagged verify_failed', () => {
  const { dir, file } = tmpItems([
    ['IMP-1', 's', 'd', 'p', 'f', '-', '$ true', 'not-started', 'ok'],
    ['IMP-2', 's', 'd', 'p', 'f', '-', '$ false', 'not-started', 'ok'],
  ]);
  try {
    const r = runCli(file, ['--run']);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.match(lines[0], /^IMP-1\tpass$/);
    assert.match(lines[1], /^IMP-2\t缺: verify_failed$/);
    assert.match(lines[2], /^total 2 pass 1$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: fixture file runs end-to-end without touching real fleet', () => {
  // Fixture rows reference invented 26-char ids; with no fleet binary in the sandbox
  // the lookup fails soft -> owner_not_done, never a crash, exit stays 0.
  const r = runCli(FIXTURE, []);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  // 5 well-formed rows + 1 malformed report line + summary.
  assert.equal(lines.length, 7, `expected 5 item lines + malformed + summary, got ${lines.length}`);
  assert.match(lines[lines.length - 1], /^total 5 pass \d$/);
  assert.match(lines[5], /^malformed\t6\t9$/);
});

test('CLI: a 26-char owner id goes through real `fleet task show` and tolerates broken output', () => {
  // HOME is a throwaway dir; fleet almost certainly fails here -> owner_not_done,
  // exit still 0, and nothing crashes on empty/unparseable fleet output.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'eff-items-home-'));
  const { dir, file } = tmpItems([
    ['IMP-1', 's', 'd', 'p', 'f', ID_OPEN, '$ true', 'not-started', 'ok'],
  ]);
  try {
    const r = spawnSync(process.execPath, [SCRIPT, file], {
      encoding: 'utf8', timeout: 60000,
      env: { ...process.env, HOME: home, PATH: process.env.PATH },
    });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    // fleet missing/broken in sandbox -> state unknown -> owner_not_done (never crash).
    assert.match(lines[0], /^IMP-1\t(pass|缺: owner_not_done)$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('mirror: platforms/codex/plugin/scripts copy is byte-identical to the source', () => {
  const src = fs.readFileSync(SCRIPT);
  const mir = fs.readFileSync(MIRROR);
  assert.ok(src.equals(mir), 'mirror must be an exact copy of scripts/efficiency-items-verify.js');
});