#!/usr/bin/env node
'use strict';
// hook-log-tally.test.js — synthetic hook-log.jsonl fixtures in a mkdtemp sandbox; the real log,
// HOME state dir and ~/.claude are never read (HOME/XDG_STATE_HOME point at the sandbox).
//   1 counts by hook × rule × outcome inside the 14-day window; rows outside it are skipped
//   2 a row without outcome counts under "none" (pre-field rows stay visible)
//   3 leak control: a free-text rule label never reaches output; it becomes "unknown"
//   4 torn/blank lines are skipped and counted, never fail the tally
//   5 --json shape and --hook filter; usage errors exit 2
//   6 negative control: a mutated copy with the window filter removed counts every fixture row
//     (the out-of-window row leaks in) — red before green
//   7 foreign outcome ("maybe") buckets as "unknown" and sorts last; missing/option-like
//     --hook values exit 2; non-ISO --now and an unrepresentable --days window exit 2
// The sandbox root walks up from the script location to the first writable ancestor because the
// verify command may run with a read-only /tmp (dispatch sandbox). TMPDIR is set inside it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'hook-log-tally.js');
const DAY_MS = 86400000;
const NOW = Date.parse('2026-12-14T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

function tmpRoot() {
  let dir = __dirname;
  for (;;) {
    try {
      const probe = fs.mkdtempSync(path.join(dir, 'hlt-probe-'));
      fs.rmSync(probe, { recursive: true, force: true });
      return dir;
    } catch { /* not writable here */ }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no writable root found above ' + __dirname);
    dir = parent;
  }
}
const sandbox = fs.mkdtempSync(path.join(tmpRoot(), 'hook-log-tally-'));
test.after(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });
process.env.TMPDIR = sandbox;

const FAKE_PATH = '/secret/path';
const row = (hook, rule, outcome, ageDays) => JSON.stringify({
  hook, rule, decision: 'warn', intercepted: false,
  ...(outcome ? { outcome } : {}),
  at: iso(NOW - ageDays * DAY_MS),
});
const fixture = [
  row('depth0-delegate-gate', 'bash-rewrite', 'override', 1),
  row('depth0-delegate-gate', 'bash-launch-guard:bare-ls', 'warn', 2),
  row('depth0-delegate-gate', 'read-counter', 'block', 3),
  row('depth0-delegate-gate', 'read-counter', null, 4), // no outcome field -> none
  row('depth0-delegate-gate', 'read-counter', 'block', 5), // duplicate tuple -> count 2 (constant-control)
  row('fleet-send-work-order-guard', 'send-work-order', 'block', 20), // outside the window
  row('no-op-rerun-guard', 'noop', 'hit', 1),
  JSON.stringify({ hook: 'depth0-delegate-gate', rule: `secret note ${FAKE_PATH}`, decision: 'block', intercepted: true, outcome: 'appeal', at: iso(NOW - DAY_MS) }),
  JSON.stringify({ hook: 'foreign-outcome-guard', rule: 'foreign', decision: 'warn', intercepted: false, outcome: 'maybe', at: iso(NOW - DAY_MS) }), // foreign outcome -> unknown
  '{torn line',
  '',
].join('\n') + '\n';
const logFile = path.join(sandbox, 'hook-log.jsonl');
fs.writeFileSync(logFile, fixture, { mode: 0o600 });

const run = (args, script = SCRIPT) => spawnSync('node', [script, ...args], {
  encoding: 'utf8',
  env: {
    PATH: process.env.PATH, HOME: sandbox, XDG_STATE_HOME: path.join(sandbox, 'xdg'),
    TMPDIR: sandbox, AUTOPILOT_HOOK_LOG: logFile,
  },
});
const json = (r) => JSON.parse(r.stdout);

test('counts by hook x rule x outcome inside the window; out-of-window rows are skipped', () => {
  const r = run(['--file', logFile, '--now', iso(NOW), '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const { rows, skipped, counts } = json(r);
  assert.strictEqual(rows, 8, 'the 20-day-old fleet row is outside the window');
  assert.strictEqual(skipped, 2, 'torn line + out-of-window row');
  const find = (hook, rule, outcome) => counts.find((c) => c.hook === hook && c.rule === rule && c.outcome === outcome);
  assert.strictEqual(find('depth0-delegate-gate', 'bash-rewrite', 'override').n, 1);
  assert.strictEqual(find('depth0-delegate-gate', 'bash-launch-guard:bare-ls', 'warn').n, 1);
  // Constant-count control: the duplicate read-counter/block tuple must count 2 while
  // bash-rewrite/override stays a singleton — an accumulator hardwired to 1 goes red here.
  assert.strictEqual(find('depth0-delegate-gate', 'read-counter', 'block').n, 2, 'duplicate tuple counts 2');
  assert.strictEqual(find('no-op-rerun-guard', 'noop', 'hit').n, 1);
  assert.strictEqual(counts.some((c) => c.hook === 'fleet-send-work-order-guard'), false);
  // The text table renders the same window header.
  const t = run(['--file', logFile, '--now', iso(NOW)]);
  assert.strictEqual(t.status, 0, t.stderr);
  assert.match(t.stdout, /^# hook-log tally 2026-11-30T00:00:00\.000Z \.\. 2026-12-14T00:00:00\.000Z \(14d, 8 rows, 2 skipped\)$/m);
});

test('a row without outcome counts under "none", vocabulary order is stable', () => {
  const r = run(['--file', logFile, '--now', iso(NOW), '--json']);
  const { counts } = json(r);
  const none = counts.filter((c) => c.outcome === 'none');
  assert.strictEqual(none.length, 1);
  assert.strictEqual(none[0].rule, 'read-counter');
  assert.strictEqual(none[0].hook, 'depth0-delegate-gate');
  // Sort order within one rule: read-counter has block+none -> block precedes none.
  const rc = counts.filter((c) => c.hook === 'depth0-delegate-gate' && c.rule === 'read-counter');
  assert.deepStrictEqual(rc.map((c) => c.outcome), ['block', 'none']);
  const vocab = ['hit', 'warn', 'block', 'override', 'appeal', 'none'];
  const d0 = counts.filter((c) => c.hook === 'depth0-delegate-gate');
  for (let i = 1; i < d0.length; i += 1) {
    const a = d0[i - 1];
    const b = d0[i];
    if (a.hook !== b.hook || a.rule !== b.rule) continue; // rule order is lexicographic, not vocabulary
    assert.ok(vocab.indexOf(a.outcome) < vocab.indexOf(b.outcome), `outcome order within ${a.rule}: ${d0.map((c) => c.outcome).join(',')}`);
  }
});

test('leak control: a free-text rule label becomes "unknown", never output text', () => {
  const r = run(['--file', logFile, '--now', iso(NOW)]);
  assert.strictEqual(r.status, 0);
  assert.ok(!r.stdout.includes(FAKE_PATH), 'planted path must never reach stdout');
  assert.ok(!r.stderr.includes(FAKE_PATH), 'planted path must never reach stderr');
  const { counts } = json(run(['--file', logFile, '--now', iso(NOW), '--json']));
  const appeal = counts.find((c) => c.outcome === 'appeal');
  assert.strictEqual(appeal.rule, 'unknown');
});

test('foreign outcome becomes "unknown" (never verbatim), sorts after none; missing/option-like --hook exits 2', () => {
  // Green half: the foreign outcome "maybe" never appears in the tally — it is bucketed as
  // "unknown", and unknown sorts last (after "none") within its hook×rule.
  const r = run(['--file', logFile, '--now', iso(NOW), '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('maybe'), 'a foreign outcome must never appear verbatim');
  const { counts } = json(r);
  const foreign = counts.find((c) => c.hook === 'foreign-outcome-guard');
  assert.ok(foreign, 'the foreign row stays visible');
  assert.strictEqual(foreign.outcome, 'unknown');
  // Within one hook×rule with none + unknown: none precedes unknown.
  const f = path.join(sandbox, 'ordering.jsonl');
  fs.writeFileSync(f, [
    row('ord-guard', 'r1', null, 1),
    row('ord-guard', 'r1', 'maybe', 1),
    row('ord-guard', 'r1', 'hit', 1),
  ].join('\n') + '\n');
  const ord = json(run(['--file', f, '--now', iso(NOW), '--json']));
  assert.deepStrictEqual(ord.counts.map((c) => c.outcome), ['hit', 'none', 'unknown']);
  // Negative-control cases on the real script: a trailing --hook (value undefined) and an
  // option-like --hook value are usage errors, not a misleading successful zero tally.
  assert.strictEqual(run(['--file', logFile, '--now', iso(NOW), '--json', '--hook']).status, 2, '--hook with no value exits 2');
  assert.strictEqual(run(['--file', logFile, '--now', iso(NOW), '--json', '--hook', '--json']).status, 2, '--hook --json exits 2 (option-like value refused)');
});

test('invalid window inputs exit 2: non-ISO --now, overflowing --days', () => {
  assert.strictEqual(run(['--file', logFile, '--now', 'December 14, 2026', '--json']).status, 2, 'Date.parse-friendly but non-ISO --now is refused');
  assert.strictEqual(run(['--file', logFile, '--now', 'garbage']).status, 2);
  // --days 200000000 passes the integer check but the computed start date overflows: toISOString
  // would throw downstream — the argument parser refuses it with exit 2 instead.
  assert.strictEqual(run(['--file', logFile, '--now', iso(NOW), '--days', '200000000', '--json']).status, 2, 'overflowing --days exits 2');
  assert.strictEqual(run(['--file', logFile, '--now', iso(NOW), '--days', '10000000', '--json']).status, 0, 'a large-but-finite window still works');
});

test('torn and blank lines are skipped, never fail the tally', () => {
  const f = path.join(sandbox, 'torn.jsonl');
  fs.writeFileSync(f, '{"hook":"h","rule":"r","decision":"warn","intercepted":false,"at":"' + iso(NOW) + '"}\n\nnot json\n{"hook":"h"}\n');
  const r = run(['--file', f, '--now', iso(NOW), '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const { rows, skipped } = json(r);
  assert.strictEqual(rows, 1);
  assert.strictEqual(skipped, 2, 'torn line + row without rule/at');
});

test('--hook filters; --days and usage errors behave', () => {
  const r = run(['--file', logFile, '--now', iso(NOW), '--json', '--hook', 'no-op-rerun-guard']);
  assert.strictEqual(r.status, 0);
  const { counts } = json(r);
  assert.strictEqual(counts.length, 1);
  assert.strictEqual(counts[0].hook, 'no-op-rerun-guard');
  assert.strictEqual(run(['--file', logFile, '--days', '0']).status, 2);
  assert.strictEqual(run(['--file', logFile, '--now', 'garbage']).status, 2);
  assert.strictEqual(run(['--bogus']).status, 2);
  assert.strictEqual(run(['--file', path.join(sandbox, 'missing.jsonl')]).status, 2);
  // default path via AUTOPILOT_HOOK_LOG (set in env) and =off disables it -> exit 2 without --file
  const off = spawnSync('node', [SCRIPT], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: sandbox, AUTOPILOT_HOOK_LOG: 'off' } });
  assert.strictEqual(off.status, 2);
  assert.match(off.stderr, /AUTOPILOT_HOOK_LOG=off/);
});

test('negative control: without the window filter the out-of-window row leaks in (red before green)', () => {
  // Mutated copy: the `at < from || at > now` skip is removed, so the 20-day-old fleet row counts.
  // The copy sits in a sibling mkdtemp (outside scripts/), so its ../hooks require is rewritten
  // to the repo path; the mutation itself is only the window-filter removal.
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const mutated = src
    .replace('if (at < from || at > now) { skipped += 1; continue; }', '')
    .replace("require('../hooks/_shared/hook-log')", `require(${JSON.stringify(path.join(__dirname, '..', 'hooks', '_shared', 'hook-log'))})`);
  assert.notStrictEqual(mutated, src, 'mutation pattern must exist in the script');
  const mutDir = fs.mkdtempSync(path.join(tmpRoot(), 'hook-log-tally-mut-'));
  test.after(() => { fs.rmSync(mutDir, { recursive: true, force: true }); });
  const bad = path.join(mutDir, 'hook-log-tally-mutated.js');
  fs.writeFileSync(bad, mutated);
  const r = run(['--file', logFile, '--now', iso(NOW), '--json', '--hook', 'fleet-send-work-order-guard'], bad);
  assert.strictEqual(r.status, 0, r.stderr);
  const { counts } = json(r);
  assert.strictEqual(counts.length, 1, 'mutated copy counts the out-of-window row');
  assert.strictEqual(counts[0].hook, 'fleet-send-work-order-guard');
  // The real script on the same fixture must NOT count it (green half of the control).
  const real = json(run(['--file', logFile, '--now', iso(NOW), '--json', '--hook', 'fleet-send-work-order-guard']));
  assert.strictEqual(real.counts.length, 0);
});

test('empty window is a zero tally, exit 0', () => {
  const f = path.join(sandbox, 'empty.jsonl');
  fs.writeFileSync(f, '');
  const r = run(['--file', f, '--now', iso(NOW), '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const { counts, rows } = json(r);
  assert.strictEqual(rows, 0);
  assert.deepStrictEqual(counts, []);
});