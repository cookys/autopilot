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
//   8 an object without a string hook is counted as skipped even under --hook (negative control
//     below drops the count and goes red); a non-ISO --now such as "2026-12-14 00:00:00 PST"
//     exits 2 with real ISO zones still accepted
//   9 a date followed directly by a zone ("2026-12-14Z") exits 2 — the zone only rides inside
//     the time group (negative control below puts it back outside and goes red)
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

test('invalid-window-date: a non-calendar date exits 2, valid calendar variants still work', () => {
  // Date.parse normalizes 2026-02-30 to Mar 2 — the window would shift silently. The validator
  // checks calendar components (month/day bounds, leap year, hour/min/sec) before parse.
  // Negative control (mutated copy without the calendar block): these three normalize instead of
  // being refused — mutated exits 0 (red), the real script exits 2 (green).
  assert.strictEqual(run(['--file', logFile, '--now', '2026-02-30T00:00:00Z', '--json']).status, 2, 'Feb 30 is not a calendar date');
  assert.strictEqual(run(['--file', logFile, '--now', '2026-04-31T00:00:00Z', '--json']).status, 2, 'Apr 31 is not a calendar date');
  assert.strictEqual(run(['--file', logFile, '--now', '2026-02-29T00:00:00Z', '--json']).status, 2, 'non-leap Feb 29 refused');
  assert.strictEqual(run(['--file', logFile, '--now', '2026-13-01T00:00:00Z', '--json']).status, 2, 'month 13 is refused');
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14T25:00:00Z', '--json']).status, 2, 'hour 25 is refused');
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14T12:61:00Z', '--json']).status, 2, 'minute 61 is refused');
  // Leap-year boundary: Feb 29 exists in 2024 (leap) but not 2026.
  assert.strictEqual(run(['--file', logFile, '--now', '2024-02-29T12:30:45Z', '--json']).status, 0, 'leap day accepted');
  // Valid variants must keep working: tz offset, date-only, no-zone.
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14T00:00:00+08:00', '--json']).status, 0);
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14', '--json']).status, 0);
  // A zone is only valid after a time: a date followed directly by a zone is a usage error, not a
  // silently accepted window. Negative control (old grammar, zone as a top-level alternative):
  // "2026-12-14Z" parses as midnight UTC and exits 0 (red); the real script exits 2 (green). The
  // control is asserted inside this test, so selecting it alone stays red without any sibling test
  // (the lone-T / lone-space refusals are covered by the calendar block upstream of NOW_RE).
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14Z', '--json']).status, 2, 'date + Z is refused');
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14z', '--json']).status, 2, 'date + z is refused');
  {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const mutated = src
      .replace(/const NOW_RE = \/[^\n]*\//, String.raw`const NOW_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt](?:\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?|[Tt])|(?: \d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?))?(?:[Zz]|[+-]\d{2}:\d{2})?$/;`)
      .replace("require('../hooks/_shared/hook-log')", `require(${JSON.stringify(path.join(__dirname, '..', 'hooks', '_shared', 'hook-log'))})`);
    assert.notStrictEqual(mutated, src, 'mutation pattern must exist in the script');
    const mutDir = fs.mkdtempSync(path.join(tmpRoot(), 'hook-log-tally-zone-mut-'));
    test.after(() => { fs.rmSync(mutDir, { recursive: true, force: true }); });
    const bad = path.join(mutDir, 'hook-log-tally-zone-mutated.js');
    fs.writeFileSync(bad, mutated);
    assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14Z', '--json'], bad).status, 0,
      'mutated copy silently accepts a date followed by a zone');
  }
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

test('filtered-torn-count: --hook keeps the torn-line skipped count (the main fixture)', () => {
  // The shared fixture carries one torn line ('{torn line'). Unfiltered it is skipped=1; with
  // --hook the prefilter used to drop the null before tally() could count it, losing the count.
  // Malformed rows are counted BEFORE the hook filter (filtered-torn-count).
  const unfiltered = json(run(['--file', logFile, '--now', iso(NOW), '--json']));
  assert.strictEqual(unfiltered.skipped, 2, 'torn line + out-of-window row');
  const filtered = json(run(['--file', logFile, '--now', iso(NOW), '--json', '--hook', 'no-op-rerun-guard']));
  assert.strictEqual(filtered.rows, 1, 'the hook row is kept');
  assert.strictEqual(filtered.skipped, 1, 'the torn line is still counted with --hook');
  // A filter that matches nothing keeps the torn count too.
  const none = json(run(['--file', logFile, '--now', iso(NOW), '--json', '--hook', 'no-such-hook']));
  assert.strictEqual(none.rows, 0);
  assert.strictEqual(none.skipped, 1);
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

test('empty-file-fallback: an explicit empty --file is a usage error, never the default log', () => {
  // A readable default log exists (AUTOPILOT_HOOK_LOG points at the fixture above, with rows).
  // `--file ""` must exit 2 with a usage error — NOT silently tally the default log's data.
  // Negative control (mutated copy with `opts.file || logPath()` fallback): the empty --file
  // reads the default fixture log and exits 0 (red); the real script exits 2 (green).
  const empty = run(['--file', '', '--now', iso(NOW), '--json']);
  assert.strictEqual(empty.status, 2, `empty --file must exit 2, got ${empty.status}: ${empty.stderr}`);
  assert.match(empty.stderr, /--file/);
  const blank = run(['--file', '   ', '--now', iso(NOW), '--json']);
  assert.strictEqual(blank.status, 2, 'whitespace-only --file must exit 2');
  // The default log itself is still readable without --file (the fallback only applies when
  // --file is absent, never when it was given an empty value).
  const dflt = run(['--now', iso(NOW), '--json']);
  assert.strictEqual(dflt.status, 0, dflt.stderr);
  assert.strictEqual(json(dflt).rows, 8, 'the default fixture log still tallies 8 rows');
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

test('negative control: without the torn-count the --hook filter loses the torn line (red before green)', () => {
  // Mutated copy: the torn-count block is removed (old behaviour), so with --hook the null torn
  // line is dropped before tally() and skipped goes to 0. Same sibling-mkdtemp pattern as the
  // window-filter control above.
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const start = src.indexOf('  // Unassignable rows are counted before the --hook filter');
  const end = src.indexOf('  const result = tally(rows, opts);');
  assert.ok(start >= 0 && end > start, 'mutation anchors must exist in the script');
  const oldBlock = src.slice(start, end);
  const plainFilter = "  if (opts.hooks.length) {\n    const keep = new Set(opts.hooks);\n    rows = rows.filter((r) => r && typeof r === 'object' && keep.has(r.hook));\n  }\n";
  const mutated = (src.slice(0, start) + plainFilter + src.slice(end))
    .replace('  result.skipped += malformedBeforeFilter;\n', '')
    .replace("require('../hooks/_shared/hook-log')", `require(${JSON.stringify(path.join(__dirname, '..', 'hooks', '_shared', 'hook-log'))})`);
  assert.notStrictEqual(mutated, src, 'mutation pattern must exist in the script');
  assert.ok(!mutated.includes('malformedBeforeFilter'), 'mutated copy must not carry the malformed count');
  const mutDir = fs.mkdtempSync(path.join(tmpRoot(), 'hook-log-tally-torn-mut-'));
  test.after(() => { fs.rmSync(mutDir, { recursive: true, force: true }); });
  const bad = path.join(mutDir, 'hook-log-tally-torn-mutated.js');
  fs.writeFileSync(bad, mutated);
  const m = json(run(['--file', logFile, '--now', iso(NOW), '--json', '--hook', 'no-op-rerun-guard'], bad));
  assert.strictEqual(m.skipped, 0, 'mutated copy loses the torn-line count under --hook');
  // The real script on the same fixture keeps it (green half of the control).
  const real = json(run(['--file', logFile, '--now', iso(NOW), '--json', '--hook', 'no-op-rerun-guard']));
  assert.strictEqual(real.skipped, 1, 'real script counts the torn line under --hook');
});

test('filtered-malformed-count: an object without a string hook is counted before the filter', () => {
  // `{}` parses to an object, so the torn-line guard (null/non-object/array) lets it through, but
  // `keep.has(undefined)` is false for every --hook value — the row vanished before tally() could
  // count it and skipped dropped to 0 while an unfiltered run reported 1.
  const f = path.join(sandbox, 'malformed-hook.jsonl');
  fs.writeFileSync(f, [
    row('h', 'r', 'warn', 1),
    '{}', // object with no hook field
    '{"hook":42,"rule":"r","at":"' + iso(NOW) + '"}', // non-string hook
    '[1,2]', // array, not a row object
  ].join('\n') + '\n');
  const unfiltered = json(run(['--file', f, '--now', iso(NOW), '--json']));
  assert.strictEqual(unfiltered.rows, 1);
  assert.strictEqual(unfiltered.skipped, 3, 'baseline: {} + non-string hook + array');
  const filtered = json(run(['--file', f, '--now', iso(NOW), '--json', '--hook', 'h']));
  assert.strictEqual(filtered.rows, 1, 'the assignable row is kept');
  assert.strictEqual(filtered.skipped, 3, 'the unassignable rows are counted with --hook');
  // A filter matching nothing keeps all three too.
  const none = json(run(['--file', f, '--now', iso(NOW), '--json', '--hook', 'no-such-hook']));
  assert.strictEqual(none.rows, 0);
  assert.strictEqual(none.skipped, 3);
  // A row with a valid hook but a bad rule/at stays assignable: --hook h keeps it and tally()
  // counts the skip there, so the prefilter must NOT double-count it.
  const f2 = path.join(sandbox, 'bad-rule.jsonl');
  fs.writeFileSync(f2, row('h', 'r', 'warn', 1) + '\n{"hook":"h","rule":7,"at":"' + iso(NOW) + '"}\n');
  const kept = json(run(['--file', f2, '--now', iso(NOW), '--json', '--hook', 'h']));
  assert.strictEqual(kept.skipped, 1, 'string-hook row skipped once, not twice');
});

test('negative control: without the malformed count the {} row escapes --hook (red before green)', () => {
  // Mutated copy: the prefilter counts only torn lines (old behaviour), so `{}` is dropped by the
  // filter before tally() sees it and skipped falls to 0. Sibling-mkdtemp pattern as above.
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const mutated = src
    .replace("if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.hook !== 'string') malformedBeforeFilter += 1;",
      "if (!r || typeof r !== 'object' || Array.isArray(r)) malformedBeforeFilter += 1;")
    .replace("require('../hooks/_shared/hook-log')", `require(${JSON.stringify(path.join(__dirname, '..', 'hooks', '_shared', 'hook-log'))})`);
  assert.notStrictEqual(mutated, src, 'mutation pattern must exist in the script');
  const mutDir = fs.mkdtempSync(path.join(tmpRoot(), 'hook-log-tally-malformed-mut-'));
  test.after(() => { fs.rmSync(mutDir, { recursive: true, force: true }); });
  const bad = path.join(mutDir, 'hook-log-tally-malformed-mutated.js');
  fs.writeFileSync(bad, mutated);
  const f = path.join(sandbox, 'malformed-hook.jsonl');
  const m = json(run(['--file', f, '--now', iso(NOW), '--json', '--hook', 'h'], bad));
  assert.strictEqual(m.skipped, 1, 'mutated copy counts only the array, losing {} and hook:42');
  // The real script on the same fixture keeps all three (green half of the control).
  const real = json(run(['--file', f, '--now', iso(NOW), '--json', '--hook', 'h']));
  assert.strictEqual(real.skipped, 3, 'real script counts every unassignable row under --hook');
});

test('non-iso-window: a trailing timezone name is refused, real ISO zones still work', () => {
  // "2026-12-14 00:00:00 PST" starts with a valid ISO prefix but Node parses the free-form string
  // as local time, shifting the window by hours while the contract is exit 2. The grammar is
  // anchored end to end; only Z / ±HH:MM offsets are zones.
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14 00:00:00 PST', '--json']).status, 2, 'space-separated zone name is refused');
  // The separator is the literal [Tt ] set and nothing else: a tab (or any other \s) between date
  // and time is a usage error even though Node parses it as local time. Negative control (mutated
  // copy with a \s separator): the tab-separated input exits 0 (red); the real script exits 2.
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14\t00:00:00', '--json']).status, 2, 'tab-separated --now is refused');
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14T00:00:00Z junk', '--json']).status, 2, 'trailing junk after a valid timestamp is refused');
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14T00:00:00.1234567890Z', '--json']).status, 2, 'over-long fraction is refused');
  // Negative control (mutated copy with the unanchored prefix regex): these exit 0 (red).
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const mutated = src
    .replace(/const NOW_RE = \/[^\n]*\//, 'const NOW_RE = /^\\d{4}-\\d{2}-\\d{2}(?:[Tt ].*)?$/')
    .replace("require('../hooks/_shared/hook-log')", `require(${JSON.stringify(path.join(__dirname, '..', 'hooks', '_shared', 'hook-log'))})`);
  assert.notStrictEqual(mutated, src, 'mutation pattern must exist in the script');
  const mutDir = fs.mkdtempSync(path.join(tmpRoot(), 'hook-log-tally-now-mut-'));
  test.after(() => { fs.rmSync(mutDir, { recursive: true, force: true }); });
  const bad = path.join(mutDir, 'hook-log-tally-now-mutated.js');
  fs.writeFileSync(bad, mutated);
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14 00:00:00 PST', '--json'], bad).status, 0,
    'mutated copy silently accepts the non-ISO window');
  // Negative control for the separator set (mutated copy back to \s): the tab-separated input
  // exits 0 (red) because Node parses it as local time; the real script exits 2 (green).
  const mutSep = src
    .replace(/const NOW_RE = \/[^\n]*\//, String.raw`const NOW_RE = /^\d{4}-\d{2}-\d{2}(?:(?:[Tt]|\s)\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/`)
    .replace("require('../hooks/_shared/hook-log')", `require(${JSON.stringify(path.join(__dirname, '..', 'hooks', '_shared', 'hook-log'))})`);
  assert.notStrictEqual(mutSep, src, 'separator mutation pattern must exist in the script');
  const sepDir = fs.mkdtempSync(path.join(tmpRoot(), 'hook-log-tally-sep-mut-'));
  test.after(() => { fs.rmSync(sepDir, { recursive: true, force: true }); });
  const badSep = path.join(sepDir, 'hook-log-tally-sep-mutated.js');
  fs.writeFileSync(badSep, mutSep);
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14\t00:00:00', '--json'], badSep).status, 0,
    'mutated \\s copy silently accepts a tab-separated --now');
  // Valid zones and forms keep working: Z, ±HH:MM offset, date-only, no seconds, fraction.
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14T00:00:00Z', '--json']).status, 0);
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14T00:00:00-08:00', '--json']).status, 0);
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14T00:00:00.500Z', '--json']).status, 0);
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14T12:30', '--json']).status, 0);
  assert.strictEqual(run(['--file', logFile, '--now', '2026-12-14 12:30:45', '--json']).status, 0, 'space separator with no zone is still ISO-shaped');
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