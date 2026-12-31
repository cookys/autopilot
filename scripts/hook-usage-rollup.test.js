'use strict';
// Tests for scripts/hook-usage-rollup.js (單 01MAKQK7M6B8X0KF897WM3HM6Q). Every case runs in a sandbox
// XDG_STATE_HOME; raw rows are seeded by hand and the rollup is driven through the module API (with an
// injected clock where it matters) and the CLI (for exit codes). Each case names its counterexample
// (反例): the line to break that turns the case red.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isolateTmp } = require('./lib/test-tmp');
isolateTmp('hur-');

const rollup = require('./hook-usage-rollup.js');

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-usage-rollup-test-'));
  const auto = path.join(dir, 'xdg', 'autopilot');
  fs.mkdirSync(auto, { recursive: true });
  // Sanitized env: an outer AUTOPILOT_STATE_DIR / AUTOPILOT_GUARD_STATS / AUTOPILOT_GATE_EVENTS /
  // AUTOPILOT_TEST_RUN_GUARD must never redirect a test into the real state dir (反例: drop any of
  // these overrides and a host that exports the variable makes the suite red or, worse, green
  // against the host's real files).
  const env = { ...process.env, XDG_STATE_HOME: path.join(dir, 'xdg'), AUTOPILOT_STATE_DIR: '', AUTOPILOT_GUARD_STATS: '', AUTOPILOT_GATE_EVENTS: '', AUTOPILOT_TEST_RUN_GUARD: '' };
  return { dir, auto, env };
}

// Seed rows at `hoursAgo` hours before `now`, inside the current hour of that offset.
function isoAt(now, hoursAgo, minute = 30) {
  const d = new Date(now - hoursAgo * 3600000);
  d.setUTCMinutes(minute, 0, 0);
  return d.toISOString();
}

function writeRows(auto, name, rows) {
  fs.writeFileSync(path.join(auto, name), rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}

function readAllRows(auto) {
  const out = [];
  const dir = path.join(auto, 'hook-usage');
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const name of names.filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out.sort((a, b) => `${a.hour}\u0000${a.hook}\u0000${a.seat}`.localeCompare(`${b.hour}\u0000${b.hook}\u0000${b.seat}`));
}

function byKey(rows, hook, seat = rollup.UNKNOWN) {
  return rows.filter((r) => r.hook === hook && r.seat === seat);
}

const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/;

test('hourOf and bucketOf follow the decided formulas', () => {
  assert.equal(rollup.hourOf('2026-12-25T07:14:33.123Z'), '2026-12-25T07:00:00Z');
  assert.equal(rollup.hourOf('2026-12-25T07:00:00Z'), '2026-12-25T07:00:00Z');
  assert.equal(rollup.hourOf('not-a-date'), null);
  assert.equal(rollup.hourOf('2026-12-25T07:14:33'), null); // no timezone: not trusted
  assert.equal(rollup.bucketOf(1), 0);
  assert.equal(rollup.bucketOf(1000), 39); // floor(log2(1000)*4) = 39
  assert.equal(rollup.bucketOf(0), 0);
  // 反例: replacing bucketOf with floor(log2(ms))*4 (or ms/1000 buckets) turns the 39/43 assertions red.
});

test('rules a, b, c: counts, timeouts, fail_open, hist and the per-(hour,hook) decision', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'guard-a', result: 'block', seconds: 1, at, cpu_user_s: 0.2, cpu_sys_s: 0.1 },
    { hook: 'guard-a', result: 'error', seconds: 2, at, cpu_user_s: 0.3, cpu_sys_s: 0.0 },
    { hook: 'guard-a', result: 'allow', seconds: 4, at, cpu_user_s: 0.0, cpu_sys_s: 0.0 },
    // old-style rows: no seat at all
  ]);
  writeRows(auto, 'gate-events.jsonl', [
    { at, gate: 'guard-a', seat: 'other', result: 'deny', ms: 900 },          // blocked in GE: not added under rule a
    { at, gate: 'guard-a', seat: 'other', result: 'guard_incomplete', ms: 0 }, // timeouts under its own seat
    { at, gate: 'gate-b', seat: '', result: 'deny', ms: 500 },
    { at, gate: 'gate-b', seat: 'pm--x', result: 'allow', ms: 1500 },
  ]);
  rollup.roll(env, now);
  const rows = readAllRows(auto);

  // rule a: guard-stats counts only; GE adds timeouts/fail_open. 反例: adding GE's deny into `blocked`
  // (runs/blocked would become 4/2) turns this red.
  const a = byKey(rows, 'guard-a');
  assert.equal(a.length, 1);
  assert.equal(a[0].runs, 3);
  assert.equal(a[0].blocked, 1);
  assert.equal(a[0].warned, 0);
  assert.equal(a[0].fail_open, 1, 'guard-stats error is fail_open');
  // Same hook, no pid: the rows are one process's cumulative counter (0.3, then 0.3, then 0).
  // 反例: adding the snapshots yields 0.6.
  assert.equal(a[0].cpu_s, 0.3);
  assert.equal(a[0].timed_runs, 3);
  assert.deepEqual(a[0].hist, { '39': 1, '43': 1, '47': 1 });
  assert.equal(a[0].schema, 'hook_usage/1');
  assert.match(a[0].hour, HOUR_RE);

  // rule c: the GE seat row under a (hour, hook) that guard-stats covered: runs 0, own timeouts.
  // 反例: deciding rule a/b per (hour, seat, hook) instead of (hour, hook) makes this row take the
  // GE deny as runs=1 and the case goes red.
  const other = byKey(rows, 'guard-a', 'other');
  assert.equal(other.length, 1);
  assert.equal(other[0].runs, 0);
  assert.equal(other[0].timeouts, 1);
  assert.equal(other[0].blocked, 0);

  // rule b: no guard-stats row for gate-b — every field from gate-events, hist from ms>0 only.
  // 反例: dropping the rule-b branch (or counting the ms=0 skip placeholder rows) goes red here.
  const bx = byKey(rows, 'gate-b', rollup.UNKNOWN);
  assert.equal(bx.length, 1);
  assert.equal(bx[0].runs, 1);
  assert.equal(bx[0].blocked, 1);
  assert.equal(bx[0].cpu_s, 0);
  assert.equal(bx[0].timed_runs, 1);
  assert.deepEqual(bx[0].hist, { '35': 1 }); // floor(log2(500)*4)
  const bx2 = byKey(rows, 'gate-b', 'pm--x');
  assert.equal(bx2[0].runs, 1);
  assert.deepEqual(bx2[0].hist, { '42': 1 }); // floor(log2(1500)*4)
});

test('timeouts / blocked / fail-open mapping: one case each', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g1', result: 'block', seconds: 1, at },
    { hook: 'g2', result: 'error', seconds: 1, at },
    { hook: 'g3', result: 'warn', seconds: 1, at },
    { hook: 'g4', result: 'allow', seconds: 1, at },
  ]);
  writeRows(auto, 'gate-events.jsonl', [
    { at, gate: 'g5', seat: '', result: 'deny', ms: 10 },
    { at, gate: 'g6', seat: '', result: 'inner_timeout', ms: 10 },
    { at, gate: 'g7', seat: '', result: 'chain_abort', ms: 10 },
    { at, gate: 'g8', seat: '', result: 'guard_incomplete', ms: 10 },
    { at, gate: 'g9', seat: '', result: 'skipped_unregistered', ms: 0 },
  ]);
  rollup.roll(env, now);
  const rows = readAllRows(auto);
  const runs = (h) => byKey(rows, h)[0];
  assert.equal(runs('g1').blocked, 1, 'guard-stats block is blocked');
  assert.equal(runs('g2').fail_open, 1, 'guard-stats error is fail_open');
  assert.equal(runs('g3').warned, 1);
  assert.equal(runs('g4').blocked + runs('g4').fail_open, 0);
  assert.equal(runs('g5').blocked, 1, 'gate-events deny is blocked');
  assert.equal(runs('g6').timeouts, 1, 'inner_timeout is a timeout');
  assert.equal(runs('g7').timeouts, 1, 'chain_abort is a timeout');
  assert.equal(runs('g8').timeouts, 1, 'guard_incomplete is a timeout');
  assert.equal(runs('g9').timeouts, 0, 'a skip is neither timeout nor fail_open');
  // 反例: mapping chain_abort to fail_open (or dropping inner_timeout from the timeouts set) turns
  // the g6/g7 assertions red.
});

test('chain row plus member rows: members marked in_chain, CPU not double counted', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1); // members run in one chain process: each row carries the whole process CPU
  const atAlone = isoAt(now, 3); // a standalone member run, no chain row in that hour
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'post-tool-chain', result: 'allow', seconds: 2, at, cpu_user_s: 1.5, cpu_sys_s: 0 },
    { hook: 'intent-capture', result: 'allow', seconds: 2, at, cpu_user_s: 1.5, cpu_sys_s: 0 },
    { hook: 'audit-log', result: 'allow', seconds: 2, at, cpu_user_s: 1.5, cpu_sys_s: 0 },
    { hook: 'intent-capture', result: 'allow', seconds: 2, at: atAlone, cpu_user_s: 0.2, cpu_sys_s: 0 },
  ]);
  rollup.roll(env, now);
  const rows = readAllRows(auto);
  const hour = rollup.hourOf(at);
  const hourAlone = rollup.hourOf(atAlone);
  const chain = rows.find((r) => r.hook === 'post-tool-chain');
  assert.equal(chain.in_chain, false, 'the chain row itself is never in_chain');
  const member = rows.find((r) => r.hook === 'intent-capture' && r.hour === hour);
  assert.equal(member.in_chain, true, 'members are flagged when the chain has a row in the hour');
  const standalone = rows.find((r) => r.hook === 'intent-capture' && r.hour === hourAlone);
  assert.equal(standalone.in_chain, false, 'a member alone keeps its CPU visible');
  const summed = rows.filter((r) => r.hour === hour).reduce((a, r) => a + (r.in_chain ? 0 : r.cpu_s), 0);
  assert.equal(summed, 1.5, 'summing cpu_s over in_chain:false rows counts the chain once');
  // 反例: marking members unconditionally hides the standalone row's CPU (the 3-hours-ago assertion
  // goes red); never marking them breaks the sum (3 × 1.5).
});

test('no content leaks: fake commands, paths, sessions and digests stay out of the output', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 1, at, session: 'sess-abc123', tool: 'Bash', digest: { sha16: '0123456789abcdef', len: 9 } },
    { hook: 'g', result: 'allow', seconds: 1, at, command: '/srv/fake/secret-project', path: '/etc/passwd' },
  ]);
  writeRows(auto, 'gate-events.jsonl', [
    { at, gate: 'g', seat: '', result: 'allow', ms: 10, tool: 'Bash', digest: 'deadbeefcafe' },
  ]);
  rollup.roll(env, now);
  const dir = path.join(auto, 'hook-usage');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(d, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
  const text = walk(dir).map((p) => fs.readFileSync(p, 'utf8')).join('');
  for (const needle of ['/srv/fake/secret-project', '/etc/passwd', 'sess-abc123', 'Bash', 'deadbeef', '0123456789abcdef']) {
    assert.equal(text.includes(needle), false, `output must not contain ${needle}`);
  }
  // 反例: forwarding the raw row's extra keys (a ...row spread instead of the fixed field list)
  // leaks `session`/`tool`/`command` and this test goes red.
});

test('bad lines are skipped and counted; no temp files are left behind', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  const good = JSON.stringify({ hook: 'g', result: 'allow', seconds: 1, at });
  fs.writeFileSync(path.join(auto, 'guard-stats.jsonl'), [
    'not-json at all', '{"hook":"g","at"', 'null', '[]', good, '',
  ].join('\n'));
  const r = rollup.roll(env, now);
  assert.equal(r.bad, 4, 'every unusable line is counted (two torn rows, null, array)');
  const rows = readAllRows(auto);
  assert.equal(rows.length, 1);
  assert.equal(r.rows, 1);
  // 反例: making the parser throw on a bad line (or silently ignoring without counting) turns the
  // r.bad assertion red.
  const dir = path.join(auto, 'hook-usage');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp')), [], 'atomic replace leaves no temp files');
  // 反例: writing the day file in place (no temp+rename) leaves a .tmp behind when the write fails;
  // the readdir assertion is the tripwire.
});

test('run twice: byte-identical day files', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 1, at, cpu_user_s: 0.1, cpu_sys_s: 0 },
    { hook: 'g', result: 'block', seconds: 3, at: isoAt(now, 2) },
  ]);
  writeRows(auto, 'gate-events.jsonl', [{ at, gate: 'g', seat: '', result: 'deny', ms: 100 }]);
  // Every file under hook-usage/ (hourly day files and the daily/ rows), not the directory entries.
  const snapshot = (root) => {
    const out = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const p = path.join(root, entry.name);
      if (entry.isDirectory()) out.push(...snapshot(p).map(([n, c]) => [`${entry.name}/${n}`, c]));
      else out.push([entry.name, fs.readFileSync(p, 'utf8')]);
    }
    return out;
  };
  rollup.roll(env, now);
  const before = snapshot(path.join(auto, 'hook-usage'));
  assert.ok(before.some(([n]) => n.startsWith('daily/')), 'the roll wrote daily rows too');
  rollup.roll(env, now);
  const after = snapshot(path.join(auto, 'hook-usage'));
  assert.deepEqual(after, before);
  // 反例: accumulating into the stored row (runs += instead of the per-row max merge) makes the
  // second run double every counter and the byte comparison red.
});

test('rotation: totals stay equal to the raw rows across one rename', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const h1 = isoAt(now, 3, 10);
  const h2 = isoAt(now, 1, 10);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 1, at: h1 },
    { hook: 'g', result: 'allow', seconds: 1, at: h1 },
    { hook: 'g', result: 'allow', seconds: 1, at: h2 },
    { hook: 'g', result: 'allow', seconds: 1, at: h2 },
    { hook: 'g', result: 'allow', seconds: 1, at: h2 },
  ]);
  rollup.roll(env, now);
  assert.equal(readAllRows(auto).reduce((a, r) => a + r.runs, 0), 5);
  // rotate: current → .1 (the rollup has already seen these rows); a fresh current file appears.
  fs.renameSync(path.join(auto, 'guard-stats.jsonl'), path.join(auto, 'guard-stats.jsonl.1'));
  const h3 = isoAt(now, 0, 10);
  writeRows(auto, 'guard-stats.jsonl', [{ hook: 'g', result: 'allow', seconds: 1, at: h3 }]);
  rollup.roll(env, now);
  const rows = readAllRows(auto);
  assert.equal(rows.reduce((a, r) => a + r.runs, 0), 6, '5 rotated rows + 1 new row, none lost or doubled');
  // 反例: reading only the current file (skipping the .1) loses the 5 rotated rows and the total drops.
});

test('a second rotation overwrites .1: already-aggregated hours do not shrink', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const h1 = isoAt(now, 3, 10);
  const h2 = isoAt(now, 1, 10);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 1, at: h1 },
    { hook: 'g', result: 'allow', seconds: 1, at: h1 },
  ]);
  rollup.roll(env, now);
  // First rotation: h1 rows move to .1, h2 rows appear in a fresh current file.
  fs.renameSync(path.join(auto, 'guard-stats.jsonl'), path.join(auto, 'guard-stats.jsonl.1'));
  writeRows(auto, 'guard-stats.jsonl', [{ hook: 'g', result: 'allow', seconds: 1, at: h2 }]);
  rollup.roll(env, now);
  assert.equal(readAllRows(auto).reduce((a, r) => a + r.runs, 0), 3);
  // Second rotation: the h1 rows' .1 is overwritten by the h2 rows; h1 exists only in the old day file.
  fs.renameSync(path.join(auto, 'guard-stats.jsonl'), path.join(auto, 'guard-stats.jsonl.1'));
  const h3 = isoAt(now, 0, 10);
  writeRows(auto, 'guard-stats.jsonl', [{ hook: 'g', result: 'allow', seconds: 1, at: h3 }]);
  rollup.roll(env, now);
  const rows = readAllRows(auto);
  const runsAt = (hour) => rows.filter((r) => r.hour === hour).reduce((a, r) => a + r.runs, 0);
  assert.equal(runsAt(rollup.hourOf(h1)), 2, 'hours the raw files no longer cover keep their stored row');
  assert.equal(runsAt(rollup.hourOf(h2)), 1);
  assert.equal(runsAt(rollup.hourOf(h3)), 1);
  // 反例: dropping the keep-the-larger-runs merge (writeDays) replaces the day file with the recompute
  // and the h1 hour shrinks to 0 — exactly what this case forbids.
});

test('export --hours N: rolls first, window is the last N hour buckets', () => {
  const { auto, env, dir } = sandbox();
  const now = Date.now();
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'in-window', result: 'allow', seconds: 1, at: isoAt(now, 1) },
    { hook: 'in-window-old', result: 'allow', seconds: 1, at: isoAt(now, 25) },
    { hook: 'out-of-window', result: 'allow', seconds: 1, at: isoAt(now, 30) },
  ]);
  const out = path.join(dir, 'export.jsonl');
  const r = spawnSync('node', [path.join(__dirname, 'hook-usage-rollup.js'), 'export', '--hours', '26', '--out', out], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const rows = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((x) => x.hook).sort(), ['in-window', 'in-window-old'], 'current hour + 25 back');
  assert.equal(fs.existsSync(path.join(auto, 'hook-usage')), true, 'export rolled first');
  for (const day of new Set(rows.map((x) => x.hour.slice(0, 10)))) {
    assert.equal(fs.existsSync(path.join(auto, 'hook-usage', `${day}.jsonl`)), true, `roll wrote ${day}.jsonl`);
  }
  // 反例: an off-by-one in the cutoff (count instead of count-1, or > instead of >=) drops
  // in-window-old and the deepEqual goes red. Removing the roll inside export leaves no day file.
});

test('export CLI argument errors exit 64 without writing', () => {
  const { dir, env } = sandbox();
  const out = path.join(dir, 'x.jsonl');
  const bad = spawnSync('node', [path.join(__dirname, 'hook-usage-rollup.js'), 'export', '--hours', '0', '--out', out], { env, encoding: 'utf8' });
  assert.equal(bad.status, 64);
  const noout = spawnSync('node', [path.join(__dirname, 'hook-usage-rollup.js'), 'export', '--hours', '5'], { env, encoding: 'utf8' });
  assert.equal(noout.status, 64);
  assert.equal(fs.existsSync(out), false);
  // 反例: accepting --hours 0 (or a missing --out) turns the status assertions red.
});

test('retention: own day files older than 14 days are deleted, others stay', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const dir = path.join(auto, 'hook-usage');
  fs.mkdirSync(dir, { recursive: true });
  const oldDay = new Date(now - 20 * 86400000).toISOString().slice(0, 10);
  const recentDay = new Date(now - 3 * 86400000).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(dir, `${oldDay}.jsonl`), JSON.stringify({ schema: rollup.SCHEMA, hour: `${oldDay}T00:00:00Z` }) + '\n');
  fs.writeFileSync(path.join(dir, `${recentDay}.jsonl`), JSON.stringify({ schema: rollup.SCHEMA, hour: `${recentDay}T00:00:00Z` }) + '\n');
  fs.writeFileSync(path.join(dir, `${oldDay}.notes.jsonl`), 'not ours\n');
  rollup.roll(env, now);
  assert.equal(fs.existsSync(path.join(dir, `${oldDay}.jsonl`)), false, 'own, older than 14 days: deleted');
  assert.equal(fs.existsSync(path.join(dir, `${recentDay}.jsonl`)), true, 'recent: kept');
  assert.equal(fs.existsSync(path.join(dir, `${oldDay}.notes.jsonl`)), true, 'not a day-file name: untouched');
  // 反例: pruning by name only (without the schema check) would delete a foreign file that happens to
  // sit in the directory — the notes file assertion goes red.
});

test('seat: (unknown) when the raw row carries none, own seat when it does', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 1, at },
    { hook: 'g', result: 'allow', seconds: 1, at, seat: 'pm--claude' },
  ]);
  rollup.roll(env, now);
  const rows = readAllRows(auto);
  assert.equal(byKey(rows, 'g', rollup.UNKNOWN)[0].seat, '(unknown)');
  assert.equal(byKey(rows, 'g', 'pm--claude')[0].seat, 'pm--claude');
  // 反例: defaulting a missing seat to '' (instead of the literal (unknown)) breaks the first assertion.
});

test('kind=proc rows: CPU from cpu_s+child_cpu_s, never a run or verdict (單 01M9V94HT5PSXH5PH9X1P428SF)', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  writeRows(auto, 'guard-stats.jsonl', [
    { kind: 'proc', hook: 'post-tool-chain', event: 'PreToolUse', tool: 'Bash', pid: 7, at, ms: 50, cpu_s: 1.5, child_cpu_s: 0.5, max_rss_kb: 1, exit: 0, members: ['a', 'b'] },
    { kind: 'proc', hook: 'g2', event: null, tool: null, pid: 8, at, ms: 5, cpu_s: 0.25, child_cpu_s: null, max_rss_kb: 1, exit: 2, members: ['g2'] },
  ]);
  const r = rollup.roll(env, now);
  const rows = readAllRows(auto);
  const chain = byKey(rows, 'post-tool-chain');
  assert.equal(chain.length, 1);
  assert.equal(chain[0].runs, 0, 'a proc row is not a guard run'); // 反例: counting it as runs=1 turns this red
  assert.equal(chain[0].blocked, 0);
  assert.equal(chain[0].cpu_s, 2.0, 'cpu_s + child_cpu_s');
  assert.equal(chain[0].timed_runs, 0, 'no duration hist from proc rows');
  assert.equal(byKey(rows, 'g2')[0].cpu_s, 0.25, 'null child_cpu_s counts as 0');
  assert.equal(r.proc_hours, 1);
  assert.equal(r.hours, 1);
});

test('proc row with at:null takes the previous row hour in the same file', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'probe', result: 'allow', seconds: 0.05, at, cpu_user_s: 0.01, cpu_sys_s: 0.01 },
    { kind: 'proc', hook: 'fleet-send-work-order-guard', at: null, cpu_s: 0.4, child_cpu_s: 0, path: 'fast' },
    { kind: 'proc', hook: 'orphan', at: null, cpu_s: 9, child_cpu_s: 0 },
  ]);
  // The orphan is written first in a rotated file so it has no previous timestamp there.
  writeRows(auto, 'guard-stats.jsonl.1', [
    { kind: 'proc', hook: 'leading-null', at: null, cpu_s: 8, child_cpu_s: 0 },
  ]);
  const r = rollup.roll(env, now);
  const rows = readAllRows(auto);
  const fast = byKey(rows, 'fleet-send-work-order-guard');
  assert.equal(fast.length, 1);
  assert.equal(fast[0].hour, rollup.hourOf(at));
  assert.equal(fast[0].cpu_s, 0.4);
  assert.equal(fast[0].runs, 0);
  assert.equal(byKey(rows, 'leading-null').length, 0, 'null at with no earlier row in that file is dropped');
  // The third row of the current file follows the probe's hour too (previous timestamped row).
  assert.equal(byKey(rows, 'orphan')[0].hour, rollup.hourOf(at));
  assert.ok(r.bad >= 1);
});

test('hours with proc rows take CPU from them; legacy hours keep the guard-row sum', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const atProc = isoAt(now, 1);      // the current hour has a proc row
  const atLegacy = isoAt(now, 3);    // an earlier hour has only the legacy guard rows
  writeRows(auto, 'guard-stats.jsonl', [
    // proc hour: the chain members carry cumulative snapshots of one shared process — summing them
    // would multiply the CPU. 反例: adding them on top of the proc row yields 2.2 and turns this red.
    { kind: 'proc', hook: 'post-tool-chain', at: atProc, cpu_s: 1.0, child_cpu_s: 0.0 },
    { hook: 'member-a', result: 'allow', seconds: 0.1, at: atProc, cpu_user_s: 0.6, cpu_sys_s: 0.6 },
    { hook: 'member-b', result: 'allow', seconds: 0.1, at: atProc, cpu_user_s: 0.0, cpu_sys_s: 0.0 },
    // legacy hour: no proc rows — the old source (cpu_user_s+cpu_sys_s) applies unchanged
    { hook: 'standalone', result: 'allow', seconds: 1, at: atLegacy, cpu_user_s: 0.3, cpu_sys_s: 0.1 },
  ]);
  const r = rollup.roll(env, now);
  const rows = readAllRows(auto);
  assert.equal(byKey(rows, 'post-tool-chain')[0].cpu_s, 1.0);
  assert.equal(byKey(rows, 'member-a')[0].cpu_s, 0, 'proc hour: guard rows are not a CPU source');
  assert.equal(byKey(rows, 'member-b')[0].cpu_s, 0);
  assert.equal(byKey(rows, 'standalone')[0].cpu_s, 0.4, 'legacy hour: one row is its own increment');
  assert.equal(r.proc_hours, 1, 'one of the two seen hours has proc rows');
  assert.equal(r.hours, 2);
});

// A copy of the rollup with one line changed, in a temp dir; its relative requires point back here.
function mutantRollup(from, to) {
  const src = fs.readFileSync(path.join(__dirname, 'hook-usage-rollup.js'), 'utf8');
  assert.equal(src.split(from).length, 2, `anchor: ${from}`);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-usage-rollup-test-')), 'mutant.js');
  fs.writeFileSync(file, src.replace(from, to).replace(/require\('(\.[^']+)'\)/g, (m, p) => `require(${JSON.stringify(path.join(__dirname, p))})`));
  return require(file);
}

test('a hook with process rows only keeps its gate-events counts, and its process CPU', () => {
  const now = Date.now(); const at = isoAt(now, 1);
  const read = (lib) => {
    const { auto, env } = sandbox();
    writeRows(auto, 'guard-stats.jsonl', [{ kind: 'proc', hook: 'solo-gate', pid: 7, at, cpu_s: 0.4, child_cpu_s: 0.1 }]);
    writeRows(auto, 'gate-events.jsonl', [
      { gate: 'solo-gate', at, result: 'block', ms: 5 }, { gate: 'solo-gate', at, result: 'allow', ms: 5 }]);
    lib.roll(env, now);
    const [r, ...more] = byKey(readAllRows(auto), 'solo-gate');
    assert.equal(more.length, 0);
    return [r.runs, r.blocked, r.cpu_s];
  };
  assert.deepEqual(read(rollup), [2, 1, 0.5]);
  assert.deepEqual(read(mutantRollup('if (acc.runs > 0) gsHourHook', 'gsHourHook')), [0, 0, 0.5], 'negative control: a process row taken for a guard row zeroes the counts');
});

test('a member run as its own process is not in_chain; a member with only chain snapshots is', () => {
  const now = Date.now(); const at = isoAt(now, 1);
  const chainLib = require('../hooks/post-tool-chain-lib');
  const [alone, inside] = chainLib.PRE_MEMBERS;
  const read = (lib) => {
    const { auto, env } = sandbox();
    writeRows(auto, 'guard-stats.jsonl', [
      { kind: 'proc', hook: 'post-tool-chain', pid: 1, at, cpu_s: 1, child_cpu_s: 0 },
      { hook: inside, result: 'allow', seconds: 0.1, at, cpu_user_s: 1, cpu_sys_s: 0 },
      { kind: 'proc', hook: alone, pid: 2, at, cpu_s: 0.5, child_cpu_s: 0 }]);
    lib.roll(env, now);
    const rows = readAllRows(auto);
    return [byKey(rows, alone)[0].in_chain, byKey(rows, inside)[0].in_chain, rows.reduce((a, r) => a + (r.in_chain ? 0 : r.cpu_s), 0)];
  };
  assert.deepEqual(read(rollup), [false, true, 1.5]);
  assert.deepEqual(read(mutantRollup(' && !acc.proc_rows;', ';')), [true, true, 1], 'negative control: the standalone process drops out of the total');
});

test('legacy hour: cumulative CPU of one process is the increment, split by pid', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 2);
  writeRows(auto, 'guard-stats.jsonl', [
    // 反例: summing the snapshots yields 3 for pid 10 and merges pid 11 into that same 2.
    { hook: 'legacy-a', result: 'allow', seconds: 0.1, at, pid: 10, cpu_user_s: 1, cpu_sys_s: 0 },
    { hook: 'legacy-b', result: 'allow', seconds: 0.1, at, pid: 10, cpu_user_s: 2, cpu_sys_s: 0 },
    { hook: 'legacy-a', result: 'allow', seconds: 0.1, at, pid: 11, cpu_user_s: 2, cpu_sys_s: 0 },
  ]);
  rollup.roll(env, now);
  const rows = readAllRows(auto);
  const a = byKey(rows, 'legacy-a')[0];
  const b = byKey(rows, 'legacy-b')[0];
  assert.equal(a.cpu_s, 3, 'pid 10 contributes its first 1s to legacy-a; pid 11 contributes its own 2s');
  assert.equal(b.cpu_s, 1, 'pid 10 second snapshot adds only the 1s increment');
  assert.equal(Math.round((a.cpu_s + b.cpu_s) * 1000) / 1000, 4);
});

test('rule a on one seat: the errors of guard-stats stay in fail_open when gate-events has the key too', () => {
  const now = Date.now(); const at = isoAt(now, 1);
  const read = (lib) => {
    const { auto, env } = sandbox();
    writeRows(auto, 'guard-stats.jsonl', [
      { hook: 'g', seat: 's1', result: 'error', seconds: 1, at }, { hook: 'g', seat: 's1', result: 'allow', seconds: 1, at }]);
    writeRows(auto, 'gate-events.jsonl', [{ gate: 'g', seat: 's1', at, result: 'inner_timeout', ms: 5 }]);
    lib.roll(env, now);
    const r = byKey(readAllRows(auto), 'g', 's1')[0];
    return [r.runs, r.timeouts, r.fail_open];
  };
  assert.deepEqual(read(rollup), [2, 1, 1]);
  assert.deepEqual(read(mutantRollup('fail_open: g.fail_open + e.fail_open', 'fail_open: e.fail_open')), [2, 1, 0], 'negative control: gate-events overwrites it');
});

test('rotation never shrinks a stored row: process rows only (runs 0), and more runs with less CPU', () => {
  const now = Date.now(); const at = isoAt(now, 2);
  const proc = (hook, cpu) => ({ kind: 'proc', hook, pid: 1, at, cpu_s: cpu, child_cpu_s: 0 });
  const gate = { gate: 'mixed', at, result: 'allow', ms: 5 };
  const read = (lib) => {
    const { auto, env } = sandbox();
    writeRows(auto, 'guard-stats.jsonl', [proc('only-proc', 10), proc('mixed', 10)]);
    writeRows(auto, 'gate-events.jsonl', [gate]);
    lib.roll(env, now);
    // guard-stats rotated twice, only the last rows are left; gate-events did not rotate and grew
    writeRows(auto, 'guard-stats.jsonl', [proc('only-proc', 1), proc('mixed', 1)]);
    writeRows(auto, 'gate-events.jsonl', [gate, gate]);
    lib.roll(env, now);
    const rows = readAllRows(auto);
    const mixed = byKey(rows, 'mixed')[0];
    return [byKey(rows, 'only-proc')[0].cpu_s, mixed.cpu_s, mixed.runs];
  };
  assert.deepEqual(read(rollup), [10, 10, 2]);
  assert.deepEqual(read(mutantRollup('now ? mergeRow(old, now) : old', '!now || old.runs > now.runs ? old : now')), [1, 1, 2], 'negative control: choosing the row by runs loses the CPU');
});

test('legacy rows without a pid: members of one chain process are one counter, other hooks and later runs are not', () => {
  const now = Date.now(); const base = Date.parse(isoAt(now, 2));
  const chainLib = require('../hooks/post-tool-chain-lib');
  const [m1, m2] = chainLib.PRE_MEMBERS;
  const total = (lib, h1, h2, gapMs) => {
    const { auto, env } = sandbox();
    const row = (hook, cpu, ms) => ({ hook, result: 'allow', seconds: 0.1, at: new Date(base + ms).toISOString(), cpu_user_s: cpu, cpu_sys_s: 0 });
    writeRows(auto, 'guard-stats.jsonl', [row(h1, 1, 0), row(h2, 2, gapMs)]);
    lib.roll(env, now);
    return readAllRows(auto).reduce((a, r) => a + r.cpu_s, 0);
  };
  assert.equal(total(rollup, m1, m2, 500), 2, 'one chain process: 1 s then 2 s is 2 s');
  assert.equal(total(rollup, m1, m2, 60000), 3, 'a minute apart: two chain processes');
  assert.equal(total(rollup, 'solo-a', 'solo-b', 500), 3, 'not chain members: two processes');
  assert.equal(total(mutantRollup(': legacyGroup(hook);', ': `h:${hook}`;'), m1, m2, 500), 3, 'negative control: grouping by hook adds the snapshots');
});

// ---- daily rows (單 01MA6CR59EE13MR5XBR6A7CWF4) ----------------------------------------------------------------------

function readDailyRows(auto) {
  const dir = path.join(auto, 'hook-usage', 'daily');
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const name of names.filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out.sort((a, b) => `${a.day}\u0000${a.hook}\u0000${a.seat}`.localeCompare(`${b.day}\u0000${b.hook}\u0000${b.seat}`));
}

test('daily rows: one per day × hook × seat, numbers and names only, hourly rows keep their shape', () => {
  const { auto, env } = sandbox();
  const now = Date.UTC(2026, 11, 25, 12, 0, 0); // 23:30 UTC on the 24th and 00:30 UTC on the 25th: two day files
  const late = new Date(now - 13 * 3600000); late.setUTCMinutes(30, 0, 0);
  const early = new Date(now - 12 * 3600000); early.setUTCMinutes(30, 0, 0);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'block', seconds: 2, at: late.toISOString(), seat: 's1' },
    { hook: 'g', result: 'allow', seconds: 1, at: early.toISOString(), seat: 's1' },
  ]);
  rollup.roll(env, now);
  const daily = readDailyRows(auto);
  assert.deepEqual([...new Set(daily.map((r) => r.day))].sort(), ['2026-12-24', '2026-12-25'], 'the UTC day boundary splits the rows');
  const day24 = daily.find((r) => r.day === '2026-12-24');
  assert.equal(day24.runs, 1);
  assert.equal(day24.blocked, 1);
  assert.equal(day24.schema, 'hook_daily/1');
  assert.equal(day24.seat, 's1');
  assert.match(day24.day, /^\d{4}-\d{2}-\d{2}$/);
  const text = JSON.stringify(daily);
  assert.equal(/T\d{2}:/.test(text), false, 'daily rows carry the date only, no hour/minute fields');
  // The hourly rows still carry their own shape (schema hook_usage/1, hour field).
  const hourly = readAllRows(auto);
  assert.equal(hourly.filter((r) => r.schema === 'hook_usage/1').length, 2);
  assert.equal(hourly.reduce((a, r) => a + r.runs, 0), 2);
  // 反例: bucketing by local time (or by the raw row's hour only) puts both rows in one day file.
});

test('daily rows for the process-row-only hooks: runs from the member names, verdicts and durations null (never 0)', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  // The ten hooks the guard/gate rows do not record: state-checkpoint runs standalone (its own
  // process row names itself), the chain process names the members that ran.
  writeRows(auto, 'guard-stats.jsonl', [
    { kind: 'proc', hook: 'state-checkpoint', at, pid: 1, cpu_s: 0.1, child_cpu_s: 0, members: ['state-checkpoint'] },
    { kind: 'proc', hook: 'post-tool-chain', at, pid: 2, cpu_s: 1, child_cpu_s: 0, members: ['intent-capture', 'log-error', 'audit-log', 'context-budget', 'lease-progress-emit', 'opt-in-multiplexer', 'failure-escalation', 'suggest-compact', 'cost-tracker'] },
  ]);
  rollup.roll(env, now);
  const daily = readDailyRows(auto);
  const runsOf = (hook) => daily.find((r) => r.hook === hook).runs;
  for (const hook of ['state-checkpoint', 'intent-capture', 'log-error', 'audit-log', 'context-budget', 'lease-progress-emit', 'opt-in-multiplexer', 'failure-escalation', 'suggest-compact', 'cost-tracker']) {
    assert.equal(runsOf(hook), 1, `${hook} ran once and its daily row says so`);
  }
  const procOnly = daily.find((r) => r.hook === 'intent-capture');
  assert.equal(procOnly.blocked, null, 'process rows carry no verdict: null');
  assert.equal(procOnly.warned, null, 'process rows carry no verdict: null');
  assert.equal(procOnly.median_ms, null, 'no duration data: null, not 0');
  assert.equal(procOnly.max_ms, null, 'no duration data: null, not 0');
  // The fast path's rows carry members: [] and count nothing; a hook skipped without loading has no
  // runs (a process row without a members field counts none either — no default to [hook]).
  // 反例: defaulting a proc row's members to [hook] (or counting the empty array) turns this red.
  const again = (() => {
    const { auto: a2, env: e2 } = sandbox();
    writeRows(a2, 'guard-stats.jsonl', [{ kind: 'proc', hook: 'fleet-send-work-order-guard', at, pid: 9, cpu_s: 0.1, child_cpu_s: 0 }]);
    rollup.roll(e2, now);
    return readDailyRows(a2).find((r) => r.hook === 'fleet-send-work-order-guard');
  })();
  assert.equal(again.runs, 0, 'a process row without member names counts no run');
  // 反例: reading blocked off the proc row's exit code (or writing 0 instead of null) breaks the null assertions.
});

test('daily runs: guard rows and process rows together count once (negative control: always adding the members doubles)', () => {
  const now = Date.now(); const at = isoAt(now, 1);
  const proc = (hook, members) => ({ kind: 'proc', hook, at, pid: 1, cpu_s: 0.1, child_cpu_s: 0, members });
  const read = (lib) => {
    const { auto, env } = sandbox();
    // secret-output-redact writes its own guard rows AND is named in the chain's proc row.
    writeRows(auto, 'guard-stats.jsonl', [
      proc('post-tool-chain', ['secret-output-redact', 'intent-capture']),
      { hook: 'secret-output-redact', result: 'allow', seconds: 0.1, at },
      { hook: 'secret-output-redact', result: 'block', seconds: 0.1, at },
    ]);
    lib.roll(env, now);
    const daily = readDailyRows(auto);
    return [daily.find((r) => r.hook === 'secret-output-redact').runs, daily.find((r) => r.hook === 'intent-capture').runs];
  };
  assert.deepEqual(read(rollup), [2, 1], 'the guard rows already cover the executions: the member name adds nothing');
  assert.deepEqual(read(mutantRollup('? row.runs : procN;', '? row.runs + procN : procN;')), [3, 1], 'negative control: adding member names on top of guard runs double counts');
});

test('daily rows across rotation and reruns: counts never shrink, reruns are byte-identical', () => {
  const { auto, env } = sandbox();
  const now = Date.UTC(2026, 11, 25, 23, 0, 0); // both hours land on 2026-12-25 UTC
  const h1 = isoAt(now, 20, 10);
  const h2 = isoAt(now, 5, 10);
  const proc = (hook, members, at) => JSON.stringify({ kind: 'proc', hook, at, pid: 1, cpu_s: 0.1, child_cpu_s: 0, members });
  // intent-capture ran twice at h1 (the chain named it), once at h2 — one day, three runs.
  fs.writeFileSync(path.join(auto, 'guard-stats.jsonl'), [
    proc('post-tool-chain', ['intent-capture', 'audit-log'], h1),
    proc('post-tool-chain', ['intent-capture', 'audit-log'], h1),
    proc('post-tool-chain', ['intent-capture'], h2),
  ].join('\n') + '\n');
  rollup.roll(env, now);
  const day = readDailyRows(auto).find((r) => r.hook === 'intent-capture');
  assert.equal(day.runs, 3);
  // Both raw files rotate away (the rows exist only in the stored day/daily files now).
  fs.renameSync(path.join(auto, 'guard-stats.jsonl'), path.join(auto, 'guard-stats.jsonl.1'));
  fs.renameSync(path.join(auto, 'guard-stats.jsonl.1'), path.join(auto, 'guard-stats.jsonl.1.bak'));
  rollup.roll(env, now);
  const kept = readDailyRows(auto).find((r) => r.hook === 'intent-capture');
  assert.equal(kept.runs, 3, 'the stored daily row survives the rotation untouched');
  // A rerun on unchanged input stays byte-identical (the merge keeps the stored row).
  const file = path.join(auto, 'hook-usage', 'daily', '2026-12-25.jsonl');
  const before = fs.readFileSync(file, 'utf8');
  rollup.roll(env, now);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  // 反例: rebuilding the daily file from the empty recompute (no max-merge against the stored rows)
  // drops the day to runs 0 — exactly what the rotation forbids.
});

test('daily retention: own daily files older than 30 days are deleted, foreign files and the hourly files stay', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const hourlyDir = path.join(auto, 'hook-usage');
  const dailyDir = path.join(hourlyDir, 'daily');
  fs.mkdirSync(dailyDir, { recursive: true });
  const oldDay = new Date(now - 40 * 86400000).toISOString().slice(0, 10);
  const recentDay = new Date(now - 3 * 86400000).toISOString().slice(0, 10);
  const dailyRow = (day) => JSON.stringify({ schema: 'hook_daily/1', day, host: 'h', os_user: 'u', seat: 's', hook: 'g', runs: 1, blocked: null, warned: null, median_ms: null, max_ms: null }) + '\n';
  fs.writeFileSync(path.join(dailyDir, `${oldDay}.jsonl`), dailyRow(oldDay));
  fs.writeFileSync(path.join(dailyDir, `${recentDay}.jsonl`), dailyRow(recentDay));
  fs.writeFileSync(path.join(dailyDir, `${oldDay}.notes.jsonl`), 'not ours\n');
  fs.writeFileSync(path.join(dailyDir, `${oldDay}-foreign.jsonl`), 'not ours\n');
  // An hourly file at the same old date: the 14-day hourly rule deletes it — the daily prune must
  // not keep it alive and the hourly prune must not touch the daily directory.
  fs.writeFileSync(path.join(hourlyDir, `${oldDay}.jsonl`), JSON.stringify({ schema: 'hook_usage/1', hour: `${oldDay}T00:00:00Z` }) + '\n');
  rollup.roll(env, now);
  assert.equal(fs.existsSync(path.join(dailyDir, `${oldDay}.jsonl`)), false, 'own daily file, 40 days old: deleted at 30');
  assert.equal(fs.existsSync(path.join(dailyDir, `${recentDay}.jsonl`)), true, 'recent: kept');
  assert.equal(fs.existsSync(path.join(dailyDir, `${oldDay}.notes.jsonl`)), true, 'not a day-file name: untouched');
  assert.equal(fs.existsSync(path.join(dailyDir, `${oldDay}-foreign.jsonl`)), true, 'not a day-file name: untouched');
  assert.equal(fs.existsSync(path.join(hourlyDir, `${oldDay}.jsonl`)), false, 'the hourly file is 40 days old: the 14-day hourly prune deletes it');
  // 反例: pruning the daily directory by name only (no schema check) would delete a foreign file.
});

test('hourly max_ms and the daily maximum: measured values only, old rows without the field stay null', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at1 = isoAt(now, 1); // hour H: guard rows 100 ms and 1500 ms, gate row 800 ms (dropped under rule a)
  const at2 = isoAt(now, 2); // hour H-1: gate row 500 ms under another hook
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 0.1, at: at1 },
    { hook: 'g', result: 'allow', seconds: 1.5, at: at1 },
    { hook: 'g2', result: 'allow', seconds: 0.2, at: at1 },
  ]);
  writeRows(auto, 'gate-events.jsonl', [
    { at: at1, gate: 'g', seat: '', result: 'deny', ms: 800 },
    { at: at2, gate: 'g3', seat: '', result: 'allow', ms: 500 },
  ]);
  rollup.roll(env, now);
  const hourly = readAllRows(auto);
  const g = hourly.find((r) => r.hook === 'g');
  assert.equal(g.max_ms, 1500, 'the hourly max is the measured maximum (rule a: only the guard rows count)');
  const g3 = hourly.find((r) => r.hook === 'g3');
  assert.equal(g3.max_ms, 500);
  const daily = readDailyRows(auto);
  assert.equal(daily.find((r) => r.hook === 'g').max_ms, 1500, 'the daily max is the day\'s largest hourly max');
  assert.equal(daily.find((r) => r.hook === 'g3').max_ms, 500);
  assert.equal(daily.find((r) => r.hook === 'g').median_ms, 98.70149282610821, 'median from the merged hist (buckets 26 and 42), geometric bucket midpoint');
  // A stored hourly row and a stored daily row without max_ms (written by the previous version):
  // the merge keeps them null when no measurement exists, and the measured value when it does.
  const { auto: a2, env: e2 } = sandbox();
  const now2 = Date.UTC(2026, 11, 25, 12, 0, 0);
  const hour2 = rollup.hourOf(isoAt(now2, 1));
  const day2 = new Date(now2).toISOString().slice(0, 10);
  fs.mkdirSync(path.join(a2, 'hook-usage'), { recursive: true });
  fs.writeFileSync(path.join(a2, 'hook-usage', `${day2}.jsonl`), `${JSON.stringify({ schema: 'hook_usage/1', hour: hour2, host: 'h', os_user: 'u', seat: '(unknown)', hook: 'old-row', runs: 1, blocked: 0, warned: 0, timeouts: 0, fail_open: 0, cpu_s: 0, timed_runs: 0, hist: {}, in_chain: false })}\n`);
  fs.mkdirSync(path.join(a2, 'hook-usage', 'daily'), { recursive: true });
  fs.writeFileSync(path.join(a2, 'hook-usage', 'daily', `${day2}.jsonl`), `${JSON.stringify({ schema: 'hook_daily/1', day: day2, host: 'h', os_user: 'u', seat: '(unknown)', hook: 'old-row', runs: 1, blocked: 0, warned: 0, median_ms: null, max_ms: null })}\n`);
  // A recompute row for the same key without any duration: nothing may turn into 0.
  writeRows(a2, 'guard-stats.jsonl', [{ hook: 'old-row', result: 'allow', at: isoAt(now2, 1) }]);
  rollup.roll(e2, now2);
  const mergedHourly = readAllRows(a2).find((r) => r.hook === 'old-row');
  assert.equal(mergedHourly.max_ms, null, 'no measurement anywhere: the hourly row stays null (no guessing)');
  const mergedDaily = readDailyRows(a2).find((r) => r.hook === 'old-row');
  assert.equal(mergedDaily.max_ms, null, 'no measurement anywhere: the daily row stays null');
  assert.equal(mergedDaily.runs, 1, 'its counts survive');
  // 反例: treating a missing max_ms as 0 (or deriving the max from the hist buckets) breaks the null.
});

// ---- round 2 (same 單 01MA6CR59EE13MR5XBR6A7CWF4): daily rows sum the merged hourly rows ----------

test('daily totals across two raw rotations: the day row sums every segment, max_ms is the day maximum', () => {
  const { auto, env } = sandbox();
  const now = Date.UTC(2026, 11, 25, 23, 0, 0); // every segment lands on 2026-12-25 UTC
  const rotate = () => {
    fs.renameSync(path.join(auto, 'guard-stats.jsonl'), path.join(auto, 'guard-stats.jsonl.1'));
    fs.renameSync(path.join(auto, 'guard-stats.jsonl.1'), path.join(auto, 'guard-stats.jsonl.1.bak'));
  };
  // Segment 1 (hours 01:00/02:00): 3 allow + 1 block, the day's slowest run among them.
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 0.5, at: isoAt(now, 22, 10) },
    { hook: 'g', result: 'allow', seconds: 0.5, at: isoAt(now, 22, 20) },
    { hook: 'g', result: 'allow', seconds: 4, at: isoAt(now, 21, 10) },
    { hook: 'g', result: 'block', seconds: 0.5, at: isoAt(now, 21, 20) },
  ]);
  rollup.roll(env, now);
  rotate();
  // Segment 2 (hours 10:00/11:00): 2 allow + 1 block — segment 1 now lives only in the stored day file.
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 0.5, at: isoAt(now, 13, 10) },
    { hook: 'g', result: 'allow', seconds: 0.5, at: isoAt(now, 13, 20) },
    { hook: 'g', result: 'block', seconds: 0.5, at: isoAt(now, 12, 10) },
  ]);
  rollup.roll(env, now);
  rotate();
  // Segment 3 (hour 22:00): no roll ever sees segments 1+2 in the raw files again.
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 0.5, at: isoAt(now, 1, 10) },
    { hook: 'g', result: 'allow', seconds: 0.5, at: isoAt(now, 1, 20) },
  ]);
  rollup.roll(env, now);
  const day = readDailyRows(auto).find((r) => r.hook === 'g');
  assert.equal(day.runs, 9, '4 + 3 + 2 executions: the whole day, not the one segment a recompute saw');
  assert.equal(day.blocked, 2, 'the blocks of every segment sum');
  assert.equal(day.max_ms, 4000, 'the day maximum survives in the merged hourly rows');
  // 反例: the previous daily row took the max over per-roll partial sums (4, then 3, then 2) —
  // no single roll saw the whole day, so runs/blocked ended below the day total.
  const dailyFile = path.join(auto, 'hook-usage', 'daily', '2026-12-25.jsonl');
  const before = fs.readFileSync(dailyFile, 'utf8');
  rollup.roll(env, now);
  assert.equal(fs.readFileSync(dailyFile, 'utf8'), before, 'a rerun on unchanged input is byte-identical');
});

test('seatless guard row and seated process row, same hour and hook: the execution counts once', () => {
  const now = Date.now();
  const at = isoAt(now, 1);
  const read = (lib) => {
    const { auto, env } = sandbox();
    // The gate row carries no seat (stored as (unknown)); the chain's process row names the same
    // hook under its own seat s1.
    writeRows(auto, 'gate-events.jsonl', [{ at, gate: 'g', seat: '', result: 'allow', ms: 5 }]);
    writeRows(auto, 'guard-stats.jsonl', [
      { kind: 'proc', hook: 'post-tool-chain', seat: 's1', at, pid: 1, cpu_s: 0.1, child_cpu_s: 0, members: ['g'] },
    ]);
    lib.roll(env, now);
    const rows = readDailyRows(auto).filter((r) => r.hook === 'g');
    return rows.reduce((a, r) => a + r.runs, 0);
  };
  assert.equal(read(rollup), 1, 'one execution, however the seat names disagree');
  // 反例: deciding per (hour, seat, hook) — the old rule — counts the gate run under (unknown) and
  // the process name under s1 as two.
  assert.equal(read(mutantRollup('? row.runs : procN;', '? row.runs + procN : procN;')), 2, 'negative control: per-key adoption double counts');
});

test('proc-only hourly rows: runs 0 with proc_runs, the daily row counts them, the usage-report totals do not move', () => {
  const { auto, env } = sandbox();
  const now = Date.now();
  const at = isoAt(now, 1);
  writeRows(auto, 'guard-stats.jsonl', [
    { kind: 'proc', hook: 'post-tool-chain', at, pid: 1, cpu_s: 1.5, child_cpu_s: 0, members: ['intent-capture', 'audit-log'] },
    { hook: 'guard-a', result: 'allow', seconds: 0.1, at },
  ]);
  rollup.roll(env, now);
  const hourly = readAllRows(auto);
  const ic = byKey(hourly, 'intent-capture')[0];
  assert.equal(ic.runs, 0, 'no guard/gate row: runs 0');
  assert.equal(ic.proc_runs, 1, 'the member count travels in proc_runs');
  assert.equal(ic.cpu_s, 0, 'the CPU stays on the chain row');
  assert.equal(ic.blocked, 0);
  // 反例: the previous rollup wrote no hourly row for a member the guard/gate rows never recorded.
  const daily = readDailyRows(auto);
  const icDay = daily.find((r) => r.hook === 'intent-capture');
  assert.equal(icDay.runs, 1);
  assert.equal(icDay.blocked, null, 'no verdict data: null, never 0');
  assert.equal(icDay.warned, null);
  // The usage-report totals (合計): adding the proc-only rows changes no sum — their numbers are 0.
  const report = require('./hook-usage-report');
  const totals = (rows) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-usage-report-'));
    fs.writeFileSync(path.join(dir, 'hook-usage-pack.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const h = report.build(dir, 24, false, Date.now()).hosts[0];
    return [h.runs, h.blocked, h.timeouts, h.fail_open, h.cpu_s];
  };
  const procOnly = hourly.filter((r) => r.runs === 0 && r.proc_runs > 0);
  assert.equal(procOnly.length, 2, 'one synthetic row per member the guard/gate rows never recorded');
  assert.deepEqual(totals(hourly.filter((r) => !(r.runs === 0 && r.proc_runs > 0))), totals(hourly), 'the proc-only rows add nothing to the report totals');
  // An old hourly row without proc_runs (previous version) merges as 0, never NaN.
  const { auto: a2, env: e2 } = sandbox();
  const now2 = Date.UTC(2026, 11, 25, 12, 0, 0);
  const day2 = new Date(now2).toISOString().slice(0, 10);
  fs.mkdirSync(path.join(a2, 'hook-usage'), { recursive: true });
  fs.writeFileSync(path.join(a2, 'hook-usage', `${day2}.jsonl`), `${JSON.stringify({ schema: 'hook_usage/1', hour: rollup.hourOf(isoAt(now2, 1)), host: 'h', os_user: 'u', seat: '(unknown)', hook: 'old-row', runs: 2, blocked: 0, warned: 0, timeouts: 0, fail_open: 0, cpu_s: 0, timed_runs: 0, hist: {}, in_chain: false })}\n`);
  writeRows(a2, 'guard-stats.jsonl', [{ hook: 'old-row', result: 'allow', seconds: 0.1, at: isoAt(now2, 1) }]);
  rollup.roll(e2, now2);
  const merged = readAllRows(a2).find((r) => r.hook === 'old-row');
  assert.equal(merged.runs, 2, 'the stored runs survive the merge');
  assert.equal(merged.proc_runs, 0, 'a row without the field counts as 0');
  assert.equal(readDailyRows(a2).find((r) => r.hook === 'old-row').runs, 2, 'the daily sum reads the merged hourly rows');
});

test('a day whose hourly file is purged keeps its stored daily rows untouched', () => {
  const { auto, env } = sandbox();
  const now = Date.UTC(2026, 11, 25, 23, 0, 0);
  writeRows(auto, 'guard-stats.jsonl', [
    { hook: 'g', result: 'allow', seconds: 1, at: isoAt(now, 5, 10) },
    { hook: 'g', result: 'block', seconds: 2, at: isoAt(now, 4, 10) },
  ]);
  rollup.roll(env, now);
  const file = path.join(auto, 'hook-usage', 'daily', '2026-12-25.jsonl');
  const before = fs.readFileSync(file, 'utf8');
  // The day file is deleted (as the 14-day prune does) and the raw rows rotate away: nothing left
  // to recompute from — the stored daily rows must not be rewritten from nothing.
  fs.unlinkSync(path.join(auto, 'hook-usage', '2026-12-25.jsonl'));
  fs.renameSync(path.join(auto, 'guard-stats.jsonl'), path.join(auto, 'guard-stats.jsonl.1'));
  fs.renameSync(path.join(auto, 'guard-stats.jsonl.1'), path.join(auto, 'guard-stats.jsonl.1.bak'));
  rollup.roll(env, now);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'no hourly file: the daily file is not touched');
  // 反例: rebuilding the daily file from an empty recompute would zero the day.
});
