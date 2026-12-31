#!/usr/bin/env node
'use strict';
// slim-first-round-compare.test.js — fake ledger / first-round fixtures only.
// Sandbox HOME + mkdtemp fixtures; never touches a real state dir or transcript.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'slim-first-round-compare.js');
const { parseArgs, buildComparison, DEFAULT_EXCLUDES } = require(CLI);
const { mkTestTmp } = require('./lib/test-tmp');

const mk = () => mkTestTmp('slimfirst-');
const write = (dir, name, rows) => { const p = path.join(dir, name); fs.writeFileSync(p, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'); return p; };
const run = (args, opts) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: (opts && opts.cwd) || process.cwd(), env: Object.assign({}, process.env, { HOME: mk() }) });
const CUT = '2026-12-30T17:38:00Z';
const CUT_SEC = Math.floor(Date.parse(CUT) / 1000);

const ledgerRow = (runId, seat, runner, startedAt, prt, extra) => Object.assign({
  schema: 'dispatch_usage/1', run_id: runId, role: 'implementer', runner, model: 'm',
  started_at: startedAt, ended_at: startedAt + 5, status: 'committed', seat,
  requester: { member: null }, per_request_tokens: prt,
}, extra || {});

test('ledger: claude family input+cached, other runner input only, last row wins', () => {
  const d = mk();
  const f = write(d, 'dispatch-usage-202612.jsonl', [
    ledgerRow('r1', 'ns/c/a', 'claude-native', CUT_SEC - 100, [{ input_tokens: 100, cached_input_tokens: 50, output_tokens: 5 }]),
    // same run_id, later row replaces the earlier one entirely
    ledgerRow('r1', 'ns/c/a', 'claude-native', CUT_SEC - 90, [{ input_tokens: 200, cached_input_tokens: 60, output_tokens: 5 }]),
    ledgerRow('r2', 'ns/c/a', 'grok', CUT_SEC + 100, [{ input_tokens: 300, cached_input_tokens: 999, output_tokens: 5 }]),
    ledgerRow('r3', 'ns/c/a', 'grok', CUT_SEC - 50, [{ input_tokens: null, cached_input_tokens: 42, output_tokens: 5 }]),
    ledgerRow('r4', 'ns/c/b', 'grok', CUT_SEC - 50, [{ input_tokens: null, cached_input_tokens: null, output_tokens: 5 }]), // no usable first request
    ledgerRow('r5', 'ns/c/b', 'grok', CUT_SEC - 50, [], {}), // empty receipt
    Object.assign(ledgerRow('r6', 'ns/c/b', 'grok', CUT_SEC - 50, [{ input_tokens: 1, cached_input_tokens: 1, output_tokens: 1 }]), { role: 'reviewer' }),
  ]);
  const r = run(['--cutoff', CUT, '--ledger', f]);
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  // earliest before sample for ns/c/a is r3 (CUT-50, cached fallback 42) — wait: r1 last row is CUT-90 (260),
  // r3 is CUT-50 (42). Earliest is CUT-90 -> 260. after: r2 -> 300 (input only, cached ignored).
  assert.match(lines[1], /^ns\/c\/a\timplementer\t260\t300\t2\t1$/);
  assert.match(lines[2], /^# seats=1 both=1 before_only=0 after_only=0 excluded=0 skipped=3$/);
});

test('first-round: main before/after sums three fields; bad lines skipped', () => {
  const d = mk();
  const f = write(d, 'samples.jsonl', [
    { seat: 'ns/c/main1', role: 'main', ts: CUT_SEC - 10, input_tokens: 100, cached_input_tokens: 20, cache_creation_input_tokens: 5 },
    { seat: 'ns/c/main1', role: 'main', ts: CUT_SEC + 10, input_tokens: 80, cached_input_tokens: 10, cache_creation_input_tokens: 0 },
    { seat: 'ns/c/main1', role: 'reviewer', ts: CUT_SEC - 1, input_tokens: 999 }, // bad role
    { role: 'main', ts: CUT_SEC - 1, input_tokens: 999 }, // missing seat
    { seat: 'ns/c/x', role: 'main', ts: 'not-a-time', input_tokens: 999 }, // bad time
    { seat: 'ns/c/x', role: 'main', ts: CUT_SEC - 1, input_tokens: null, cached_input_tokens: null, cache_creation_input_tokens: null }, // all null
    '{bad json',
    { seat: 'ns/c/x', role: 'main', started_at: CUT_SEC - 5, input_tokens: 7, extra_field: 'must-not-leak' },
  ]);
  const r = run(['--cutoff', CUT, '--first-round', f]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('must-not-leak'));
  const lines = r.stdout.trim().split('\n');
  assert.match(lines[1], /^ns\/c\/main1\tmain\t125\t90\t1\t1$/);
  assert.match(lines[2], /^ns\/c\/x\tmain\t7\t缺\t1\t0$/);
  assert.match(lines[3], /^# seats=2 both=1 before_only=1 after_only=0 excluded=0 skipped=5$/);
});

test('negative control: excluded seats never appear in table or JSON', () => {
  const d = mk();
  const ledger = write(d, 'dispatch-usage-202612.jsonl', [
    ledgerRow('e1', 'cookys/cookys-ctl/mnemos--claude', 'grok', CUT_SEC - 10, [{ input_tokens: 111, cached_input_tokens: 1, output_tokens: 1 }]),
    ledgerRow('e2', 'cookys/aimax395-team/revival.3d--claude', 'grok', CUT_SEC + 10, [{ input_tokens: 222, cached_input_tokens: 1, output_tokens: 1 }]),
    ledgerRow('ok1', 'ns/c/keep', 'grok', CUT_SEC - 10, [{ input_tokens: 33, cached_input_tokens: 1, output_tokens: 1 }]),
  ]);
  const samples = write(d, 'samples.jsonl', [
    { seat: 'cookys/twgameproject--claude', role: 'main', ts: CUT_SEC - 10, input_tokens: 444 },
    { seat: 'cookys/phone-lab--claude', role: 'main', ts: CUT_SEC + 10, input_tokens: 555 },
    { seat: 'cookys/openclaw-ops--claude', role: 'implementer', ts: CUT_SEC - 10, input_tokens: 666 },
    { seat: 'cookys/alfred--claude', role: 'implementer', ts: CUT_SEC + 10, input_tokens: 777 },
    { seat: 'ns/c/keep', role: 'main', ts: CUT_SEC + 10, input_tokens: 44 },
  ]);
  for (const banned of ['mnemos', 'revival.3d', 'twgameproject', 'phone-lab', 'openclaw-ops', 'alfred']) {
    assert.ok(DEFAULT_EXCLUDES.includes(banned));
  }
  const table = run(['--cutoff', CUT, '--ledger', ledger, '--first-round', samples]);
  assert.strictEqual(table.status, 0, table.stderr);
  for (const banned of ['mnemos', 'revival.3d', 'twgameproject', 'phone-lab', 'openclaw-ops', 'alfred']) {
    assert.ok(!table.stdout.includes(banned), `table leaked ${banned}`);
  }
  assert.match(table.stdout, /^# seats=2 both=0 before_only=1 after_only=1 excluded=6 skipped=0$/m);
  const jsonRun = run(['--cutoff', CUT, '--ledger', ledger, '--first-round', samples, '--json']);
  assert.strictEqual(jsonRun.status, 0, jsonRun.stderr);
  assert.ok(!jsonRun.stdout.includes('mnemos') && !jsonRun.stdout.includes('revival'));
  const doc = JSON.parse(jsonRun.stdout);
  assert.strictEqual(doc.summary.excluded, 6);
  assert.strictEqual(doc.rows.length, 2);
});

test('one side missing: 缺 in table, null in JSON, counts right', () => {
  const d = mk();
  const f = write(d, 'samples.jsonl', [
    { seat: 'ns/c/only-before', role: 'implementer', ts: CUT_SEC - 1, input_tokens: 10 },
    { seat: 'ns/c/only-after', role: 'implementer', ts: CUT_SEC + 1, input_tokens: 20 },
  ]);
  const table = run(['--cutoff', CUT, '--first-round', f]);
  assert.strictEqual(table.status, 0, table.stderr);
  assert.match(table.stdout, /^ns\/c\/only-after\timplementer\t缺\t20\t0\t1$/m);
  assert.match(table.stdout, /^ns\/c\/only-before\timplementer\t10\t缺\t1\t0$/m);
  const doc = JSON.parse(run(['--cutoff', CUT, '--first-round', f, '--json']).stdout);
  assert.strictEqual(doc.rows.find((r) => r.seat === 'ns/c/only-after').before, null);
  assert.strictEqual(doc.summary.before_only, 1);
  assert.strictEqual(doc.summary.after_only, 1);
});

test('earliest sample per group wins; counts include every sample', () => {
  const out = buildComparison([
    { seat: 'ns/c/a', role: 'implementer', ts: CUT_SEC - 10, tokens: 100 },
    { seat: 'ns/c/a', role: 'implementer', ts: CUT_SEC - 20, tokens: 50 },
    { seat: 'ns/c/a', role: 'implementer', ts: CUT_SEC - 20, tokens: 999 }, // tie: first read wins
    { seat: 'ns/c/a', role: 'implementer', ts: CUT_SEC + 5, tokens: 60 },
  ], CUT_SEC, DEFAULT_EXCLUDES);
  assert.deepStrictEqual(out.rows, [{ seat: 'ns/c/a', role: 'implementer', before: 50, after: 60, before_n: 3, after_n: 1 }]);
});

test('sort: main before implementer, then seat; epoch cutoff accepted', () => {
  const out = buildComparison([
    { seat: 'ns/c/z', role: 'implementer', ts: 10, tokens: 1 },
    { seat: 'ns/c/b', role: 'main', ts: 10, tokens: 2 },
    { seat: 'ns/c/a', role: 'main', ts: 10, tokens: 3 },
  ], 100, DEFAULT_EXCLUDES);
  assert.deepStrictEqual(out.rows.map((r) => r.seat), ['ns/c/a', 'ns/c/b', 'ns/c/z']);
  assert.strictEqual(parseArgs(['--cutoff', String(CUT_SEC)]).cutoffSec, CUT_SEC);
  assert.strictEqual(parseArgs(['--cutoff', CUT]).cutoff, CUT);
});

test('json shape: schema, cutoff ISO, rows, summary', () => {
  const d = mk();
  const f = write(d, 'samples.jsonl', [{ seat: 'ns/c/a', role: 'main', ts: CUT_SEC - 1, input_tokens: 5 }]);
  const doc = JSON.parse(run(['--cutoff', CUT, '--first-round', f, '--json']).stdout);
  assert.strictEqual(doc.schema, 'slim-first-round-compare/1');
  assert.strictEqual(doc.cutoff, CUT);
  assert.deepStrictEqual(doc.rows, [{ seat: 'ns/c/a', role: 'main', before: 5, after: null, before_n: 1, after_n: 0 }]);
  assert.deepStrictEqual(doc.summary, { seats: 1, both: 0, before_only: 1, after_only: 0, excluded: 0, skipped: 0 });
});

test('bad arguments exit 2 without crashing', () => {
  for (const args of [[], ['--cutoff', 'nope'], ['--cutoff', CUT, '--bogus'], ['--ledger'], ['--cutoff', CUT, '--ledger', '/no/such/file.jsonl']]) {
    const r = run(args);
    assert.strictEqual(r.status, 2, `${JSON.stringify(args)} -> ${r.status}: ${r.stdout}`);
    assert.ok(r.stderr.includes('slim-first-round-compare:'));
  }
});

test('--out writes the table to the named file, stdout stays empty', () => {
  const d = mk();
  const f = write(d, 'samples.jsonl', [{ seat: 'ns/c/a', role: 'main', ts: CUT_SEC - 1, input_tokens: 5 }]);
  const outPath = path.join(d, 'report.txt');
  const r = run(['--cutoff', CUT, '--first-round', f, '--out', outPath]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.match(fs.readFileSync(outPath, 'utf8'), /^ns\/c\/a\tmain\t5\t缺\t1\t0$/m);
});

test('cross-ledger dedup: same run_id and ts in two ledgers counts once, later file wins', () => {
  const d = mk();
  const a = write(d, 'dispatch-usage-202611.jsonl', [
    ledgerRow('dup1', 'ns/c/a', 'grok', CUT_SEC - 10, [{ input_tokens: 100, cached_input_tokens: 1, output_tokens: 1 }]),
  ]);
  const b = write(d, 'dispatch-usage-202612.jsonl', [
    ledgerRow('dup1', 'ns/c/a', 'grok', CUT_SEC - 10, [{ input_tokens: 200, cached_input_tokens: 1, output_tokens: 1 }]),
  ]);
  const r = run(['--cutoff', CUT, '--ledger', a, '--ledger', b]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ns\/c\/a\timplementer\t200\t缺\t1\t0$/m);
  assert.match(r.stdout, /^# seats=1 both=0 before_only=1 after_only=0 excluded=0 skipped=0$/m);
  // reversed order: the file read last still wins
  const r2 = run(['--cutoff', CUT, '--ledger', b, '--ledger', a]);
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /^ns\/c\/a\timplementer\t100\t缺\t1\t0$/m);
});

test('--out naming an input file exits non-zero and leaves the input untouched', () => {
  const d = mk();
  const f = write(d, 'dispatch-usage-202612.jsonl', [
    ledgerRow('o1', 'ns/c/a', 'grok', CUT_SEC - 10, [{ input_tokens: 10, cached_input_tokens: 1, output_tokens: 1 }]),
  ]);
  const before = fs.readFileSync(f, 'utf8');
  const r = run(['--cutoff', CUT, '--ledger', f, '--out', f]);
  assert.notStrictEqual(r.status, 0);
  assert.ok(r.stderr.includes('--out'));
  assert.strictEqual(fs.readFileSync(f, 'utf8'), before);
  // relative-path spelling of the same file is refused too
  const rel = run(['--cutoff', CUT, '--ledger', path.basename(f), '--out', path.basename(f)], { cwd: d });
  assert.notStrictEqual(rel.status, 0);
  assert.ok(rel.stderr.includes('--out'));
  assert.strictEqual(fs.readFileSync(f, 'utf8'), before);
});

test('--out naming a symlink to an input file is refused, target untouched', () => {
  const d = mk();
  const f = write(d, 'samples.jsonl', [{ seat: 'ns/c/a', role: 'main', ts: CUT_SEC - 1, input_tokens: 5 }]);
  const before = fs.readFileSync(f, 'utf8');
  const link = path.join(d, 'alias.jsonl');
  fs.symlinkSync(f, link);
  const r = run(['--cutoff', CUT, '--first-round', f, '--out', link]);
  assert.notStrictEqual(r.status, 0);
  assert.ok(r.stderr.includes('--out'));
  assert.strictEqual(fs.readFileSync(f, 'utf8'), before);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('--out naming a hard link to an input file is refused, ledger untouched', () => {
  const d = mk();
  const f = write(d, 'dispatch-usage-202612.jsonl', [
    ledgerRow('h1', 'ns/c/a', 'grok', CUT_SEC - 10, [{ input_tokens: 10, cached_input_tokens: 1, output_tokens: 1 }]),
  ]);
  const before = fs.readFileSync(f, 'utf8');
  const link = path.join(d, 'hardlink.jsonl');
  fs.linkSync(f, link);
  assert.strictEqual(fs.statSync(link).ino, fs.statSync(f).ino);
  const r = run(['--cutoff', CUT, '--ledger', f, '--out', link]);
  assert.notStrictEqual(r.status, 0);
  assert.ok(r.stderr.includes('--out'));
  assert.strictEqual(fs.readFileSync(f, 'utf8'), before);
  assert.strictEqual(fs.readFileSync(link, 'utf8'), before);
});

test('exports: parseArgs and buildComparison are pure', () => {
  const a = parseArgs(['--cutoff', CUT, '--ledger', 'x.jsonl', '--exclude', 'extra-seat']);
  assert.deepStrictEqual(a.ledgers, ['x.jsonl']);
  assert.ok(a.excludes.includes('extra-seat') && a.excludes.includes('mnemos'));
  const { rows, summary } = buildComparison([{ seat: 'ns/c/a', role: 'main', ts: 1, tokens: 9 }], 2, a.excludes);
  assert.strictEqual(rows[0].before, 9);
  assert.strictEqual(summary.seats, 1);
});
