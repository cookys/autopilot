'use strict';
// Tests for scripts/usage-metrics-push.js. Every case runs in a sandbox state dir (XDG_STATE_HOME,
// HOME, AUTOPILOT_GUARD_STATS, AUTOPILOT_GATE_EVENTS, AUTOPILOT_GATE_DENY_LOG all pointed at a temp
// dir) against a fake fleet that records its argv, so the real fleet is never called. The clock is
// injected through the module API (main/collect take `now`), never read from the wall. Each case
// names its counterexample (反例): the line to break that turns the case red.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const JS = path.join(__dirname, 'usage-metrics-push.js');
const push = require(JS);

const HOUR_MS = 3600000;
// The hour key exactly as hook-usage-rollup.js writes it into its day files.
const hourKey = (h) => new Date(h * HOUR_MS).toISOString().replace('.000Z', 'Z');
// A real instant inside the hour named by `h` — the raw logs carry full timestamps, not hour keys.
const tsInHour = (h, minute) => new Date(h * HOUR_MS + minute * 60000).toISOString();
const dayOf = (h) => hourKey(h).slice(0, 10);
// A fixed instant: 2026-03-15T10:30:00Z, so the default 3-hour window covers hours 08, 09, 10.
const NOW = Date.parse('2026-03-15T10:30:00Z');
const LAST_HOUR = Math.floor(NOW / HOUR_MS);

function sandbox(t, fleetExit = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-metrics-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const xdg = path.join(dir, 'xdg');
  const auto = path.join(xdg, 'autopilot');
  fs.mkdirSync(auto, { recursive: true });
  const log = path.join(dir, 'calls');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nconst fs=require('fs');\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+'\\n');\nprocess.exit(${fleetExit});\n`, { mode: 0o755 });
  // Sanitized env: an outer AUTOPILOT_STATE_DIR must never redirect a test into the real state dir
  // (反例: drop the '' override and a host that exports it makes the suite read live files).
  const env = {
    ...process.env,
    XDG_STATE_HOME: xdg,
    HOME: dir,
    AUTOPILOT_STATE_DIR: '',
    AUTOPILOT_TEST_RUN_GUARD: '',
    AUTOPILOT_GUARD_STATS: path.join(dir, 'guard-stats.jsonl'),
    AUTOPILOT_GATE_EVENTS: path.join(dir, 'gate-events.jsonl'),
    AUTOPILOT_GATE_DENY_LOG: path.join(dir, 'gate-deny.jsonl'),
    FLEET_BIN: bin,
  };
  return { dir, auto, env, log, readCalls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []) };
}

// Run the CLI shape in-process with the injected clock; returns { code, out, err }.
function run(argv, env, now = NOW) {
  let out = '';
  let err = '';
  const code = push.main(argv, { env, now, write: (s) => { out += s; }, stderr: (s) => { err += s; } });
  return { code, out, err };
}

// The value of the `key=` argument, or undefined. The argv elements are `key=value`, so
// Array.indexOf('key=') never matches — it has to be a prefix search.
const argOf = (c, key) => {
  const el = c.find((x) => x.startsWith(key));
  return el === undefined ? undefined : el.slice(key.length);
};
const argList = (c, key) => c.filter((x) => x.startsWith(key)).map((x) => x.slice(key.length));

function seedHookUsage(auto, entries) {
  const byDay = new Map();
  for (const e of entries) {
    const day = dayOf(e.hour);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push({ schema: 'hook_usage/1', hour: hourKey(e.hour), seat: e.seat || 'seat--claude', hook: e.hook, runs: e.runs || 0, proc_runs: e.proc_runs || 0, blocked: e.blocked || 0 });
  }
  for (const [day, rows] of byDay) {
    const dir = path.join(auto, 'hook-usage');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${day}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
}

function seedDeny(env, entries) {
  if (!entries.length) return;
  fs.appendFileSync(env.AUTOPILOT_GATE_DENY_LOG, entries.map((e) => JSON.stringify({ ts: tsInHour(e.hour, 15), gate: e.gate, rule: e.rule, ...e.extra })).join('\n') + '\n');
}

function seedSkills(auto, entries) {
  const byMonth = new Map();
  for (const e of entries) {
    const ym = hourKey(e.hour).slice(0, 7);
    if (!byMonth.has(ym)) byMonth.set(ym, []);
    byMonth.get(ym).push({ schema: 'skill_usage/1', ts: tsInHour(e.hour, 20), skill: e.skill });
  }
  for (const [ym, rows] of byMonth) fs.appendFileSync(path.join(auto, `skill-usage-${ym}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

// 1. The argv the fake fleet receives is byte-for-byte the documented wire format.
test('1: fleet argv matches the wire format exactly', (t) => {
  const s = sandbox(t);
  seedHookUsage(s.auto, [{ hour: LAST_HOUR, hook: 'probe-guard', runs: 2 }]);
  seedDeny(s.env, [{ hour: LAST_HOUR, gate: 'probe-guard', rule: 'home-read' }]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  const h = Math.floor(LAST_HOUR);
  assert.deepEqual(s.readCalls(), [
    ['metrics', 'put', 'guard_denies', `hour=${h}`, 'guard=probe-guard', 'rule=total', 'runs=2', 'denies=0'],
    ['metrics', 'put', 'guard_denies', `hour=${h}`, 'guard=probe-guard', 'rule=home-read', 'runs=0', 'denies=1'],
  ]);
  // 反例: reordering fleetArgs (e.g. puts rule= before guard=) or writing hour=<ISO> instead of the
  // epoch hour turns this deepEqual red.
});

// 2. One hour with two rules: a total row plus one row per rule; the runs and denies totals add up.
test('2: two rules in one hour send a total row and one row per rule, and the sums add up', (t) => {
  const s = sandbox(t);
  seedHookUsage(s.auto, [{ hour: LAST_HOUR, hook: 'probe-guard', runs: 4 }]);
  seedDeny(s.env, [
    { hour: LAST_HOUR, gate: 'probe-guard', rule: 'rule-a' },
    { hour: LAST_HOUR, gate: 'probe-guard', rule: 'rule-a' },
    { hour: LAST_HOUR, gate: 'probe-guard', rule: 'rule-b' },
  ]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  const calls = s.readCalls();
  assert.equal(calls.length, 3);
  const runsTotal = calls.reduce((a, c) => a + Number(argOf(c, 'runs=')), 0);
  const deniesTotal = calls.reduce((a, c) => a + Number(argOf(c, 'denies=')), 0);
  assert.equal(runsTotal, 4, 'runs summed over every row is the hour\'s run count');
  assert.equal(deniesTotal, 3, 'denies summed over every row is the deny log\'s row count');
  assert.deepEqual(calls.map((c) => argOf(c, 'rule=')), ['total', 'rule-a', 'rule-b']);
  // 反例: emitting a rule row per deny log row instead of per distinct rule (4 rows), or putting the
  // run count on every row, breaks the sums or the row list.
});

// 3. When both sources report denies, the deny log wins — the two are never added.
test('3: gate-deny and hook-usage blocked are not double counted', (t) => {
  const s = sandbox(t);
  seedHookUsage(s.auto, [{ hour: LAST_HOUR, hook: 'probe-guard', runs: 1, blocked: 2 }]);
  seedDeny(s.env, [
    { hour: LAST_HOUR, gate: 'probe-guard', rule: 'rule-a' },
    { hour: LAST_HOUR, gate: 'probe-guard', rule: 'rule-a' },
  ]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  const calls = s.readCalls();
  const deniesTotal = calls.reduce((a, c) => a + Number(argOf(c, 'denies=')), 0);
  assert.equal(deniesTotal, 2, 'denies is 2 (the deny log), not 4');
  assert.deepEqual(calls.filter((c) => c.includes('rule=unspecified')).map((c) => argOf(c, 'denies=')), ['0'], 'a fallback count sent earlier for this hour is taken back');
  // 反例: adding the blocked count on top of the deny-log rows (the `else if` becoming a second if)
  // makes deniesTotal 4 and this red.
});

// 4. Denies that only hook-usage reports travel as rule=unspecified.
test('4: blocked without a deny log row sends rule=unspecified', (t) => {
  const s = sandbox(t);
  seedHookUsage(s.auto, [{ hour: LAST_HOUR, hook: 'probe-guard', runs: 3, blocked: 3 }]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  const calls = s.readCalls();
  assert.deepEqual(calls.map((c) => argOf(c, 'rule=')), ['total', 'unspecified']);
  assert.equal(calls[1][calls[1].length - 1], 'denies=3');
  // 反例: dropping the `else if (blocked > 0)` branch sends only the total row and loses the denies.
});

// 5. A hook that never blocked is not a guard and is never sent.
test('5: a hook that never blocked is not sent', (t) => {
  const s = sandbox(t);
  seedHookUsage(s.auto, [
    { hour: LAST_HOUR, hook: 'plain-hook', runs: 7 },
    { hour: LAST_HOUR - 1, hook: 'plain-hook', runs: 7 },
  ]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  assert.equal(s.readCalls().length, 0, 'no fleet call at all');
  assert.equal(r.out, 'usage-metrics-push: sent=0 failed=0 skipped=0\n');
  // 反例: sending every hook-usage hook (dropping the roster filter) makes plain-hook appear.
});

// 6. A guard on the roster that ran without blocking still sends its total row.
test('6: a roster guard that ran 5 times and blocked 0 still sends total with runs=5', (t) => {
  const s = sandbox(t);
  // On the roster through a deny outside the window; inside the window it only ran.
  seedDeny(s.env, [{ hour: LAST_HOUR - 5, gate: 'probe-guard', rule: 'home-read' }]);
  seedHookUsage(s.auto, [{ hour: LAST_HOUR, hook: 'probe-guard', runs: 5 }]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  const calls = s.readCalls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['metrics', 'put', 'guard_denies', `hour=${LAST_HOUR}`, 'guard=probe-guard', 'rule=total', 'runs=5', 'denies=0']);
  // 反例: requiring a deny inside the window before the total row is sent loses this row entirely.
});

// 7. Two runs over the same data send the same rows in the same order, guards in sorted order.
test('7: running twice sends identical rows', (t) => {
  const s = sandbox(t);
  seedHookUsage(s.auto, [
    { hour: LAST_HOUR, hook: 'zeta-guard', runs: 2 },
    { hour: LAST_HOUR - 1, hook: 'alpha-guard', runs: 1, blocked: 1 },
  ]);
  // Seeded in reverse-alphabetical order on purpose: insertion order is not sorted order, so a run
  // that iterates the roster without sorting emits a different sequence.
  seedDeny(s.env, [
    { hour: LAST_HOUR, gate: 'zeta-guard', rule: 'rule-a' },
    { hour: LAST_HOUR, gate: 'mid-guard', rule: 'rule-a' },
    { hour: LAST_HOUR, gate: 'alpha-guard', rule: 'rule-a' },
  ]);
  seedSkills(s.auto, [
    { hour: LAST_HOUR, skill: 'zeta-skill' },
    { hour: LAST_HOUR, skill: 'alpha-skill' },
  ]);
  const first = run([], s.env);
  const firstCalls = s.readCalls();
  const firstOut = first.out;
  assert.ok(firstCalls.length >= 6, `expected a multi-row window, got ${firstCalls.length}`);
  const guards = firstCalls.map((c) => argOf(c, 'guard='));
  assert.deepEqual(guards, [...guards].sort(), 'guards travel in sorted order, not insertion order');
  const skills = firstCalls.map((c) => argOf(c, 'skill=')).filter((v) => v !== undefined);
  assert.deepEqual(skills, [...skills].sort(), 'skills travel in sorted order, not insertion order');
  fs.writeFileSync(s.log, '');
  const second = run([], s.env);
  assert.equal(second.code, 0, second.out);
  assert.deepEqual(s.readCalls(), firstCalls, 'the same rows, in the same order');
  assert.equal(second.out, firstOut);
  // 反例: dropping the `.sort()` on the roster, or on the per-hour skill keys, emits zeta before
  // alpha and one of the two order assertions goes red.
});

// 8. Names travel as written: an uppercase rule and a colon-bearing skill are not rewritten.
test('8: an uppercase rule name and a colon-bearing skill name are sent as written', (t) => {
  const s = sandbox(t);
  seedDeny(s.env, [{ hour: LAST_HOUR, gate: 'probe-guard', rule: 'bashDecision' }]);
  seedSkills(s.auto, [{ hour: LAST_HOUR, skill: 'autopilot:handoff' }]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  const calls = s.readCalls();
  assert.ok(calls.some((c) => c.includes('rule=bashDecision')), 'rule keeps its case');
  assert.ok(calls.some((c) => c.includes('skill=autopilot:handoff')), 'skill keeps its prefix');
  // 反例: lowercasing a name, or stripping everything before the colon, breaks either assertion.
});

// 9. A name that fails the shape check is not sent, counts as skipped, and is never printed.
test('9: invalid names are skipped, counted, and never printed', (t) => {
  const s = sandbox(t);
  const spaced = 'bad name';
  const slashed = 'bad/name';
  const tooLong = 'x'.repeat(65);
  seedDeny(s.env, [
    { hour: LAST_HOUR, gate: spaced, rule: 'rule-a' },
    { hour: LAST_HOUR, gate: 'probe-guard', rule: slashed },
    { hour: LAST_HOUR, gate: 'probe-guard', rule: tooLong },
  ]);
  seedSkills(s.auto, [{ hour: LAST_HOUR, skill: tooLong }]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  const joined = `${r.out}${s.readCalls().map((c) => c.join(' ')).join('\n')}`;
  assert.equal(joined.includes(spaced), false, 'the spaced name is nowhere');
  assert.equal(joined.includes(slashed), false, 'the slashed name is nowhere');
  assert.equal(joined.includes(tooLong), false, 'the over-long name is nowhere');
  const m = /skipped=(\d+)/.exec(r.out);
  assert.ok(m && Number(m[1]) >= 4, `expected at least 4 skipped rows, got ${r.out.trim()}`);
  // 反例: sending the row anyway (dropping the namesOk filter) puts the name in the argv and red.
});

// 10a. Hours outside the window are not sent.
test('10a: hours outside the window are not sent', (t) => {
  const s = sandbox(t);
  seedDeny(s.env, [
    { hour: LAST_HOUR - 3, gate: 'probe-guard', rule: 'rule-a' },
    { hour: LAST_HOUR, gate: 'probe-guard', rule: 'rule-a' },
  ]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  const hours = s.readCalls().map((c) => Number(argOf(c, 'hour=')));
  assert.deepEqual([...new Set(hours)].sort((a, b) => a - b), [LAST_HOUR], 'only the in-window hour travels');
  // 反例: widening the window (e.g. hours+1 in the firstHour arithmetic) pulls hour-3 in.
});

// 10b. A window that crosses the UTC day boundary reads both day files.
test('10b: a window crossing the UTC day boundary sends both days', (t) => {
  const s = sandbox(t);
  const now = Date.parse('2026-03-15T00:30:00Z');
  const last = Math.floor(now / HOUR_MS);
  // Runs live in the per-day hook-usage files, so this is what actually exercises the day boundary;
  // the deny log is a single file and would pass no matter which day files were read.
  seedHookUsage(s.auto, [
    { hour: last - 2, hook: 'yesterday-guard', runs: 3, blocked: 1 },
    { hour: last, hook: 'today-guard', runs: 4, blocked: 1 },
  ]);
  const r = run([], s.env, now);
  assert.equal(r.code, 0, r.out);
  const calls = s.readCalls();
  assert.deepEqual([...new Set(calls.map((c) => argOf(c, 'guard=')))].sort(), ['today-guard', 'yesterday-guard']);
  const runsOf = (guard) => calls.filter((c) => argOf(c, 'guard=') === guard && argOf(c, 'rule=') === 'total').map((c) => Number(argOf(c, 'runs=')));
  assert.deepEqual(runsOf('yesterday-guard'), [3], 'the older day file was read');
  assert.deepEqual(runsOf('today-guard'), [4], 'the newer day file was read');
  assert.equal(dayOf(last), '2026-03-15');
  assert.equal(dayOf(last - 2), '2026-03-14', 'the window really does cross the UTC day boundary');
  // 反例: reading only the day file of `now` loses yesterday-guard entirely — both the guard list
  // and the runs assertions go red.
});

// 10c. A window that crosses a month boundary reads both skill ledgers.
test('10c: a window crossing the month boundary sends both months of skills', (t) => {
  const s = sandbox(t);
  const now = Date.parse('2026-04-01T00:30:00Z');
  const last = Math.floor(now / HOUR_MS);
  seedSkills(s.auto, [
    { hour: last - 2, skill: 'march-skill' },
    { hour: last, skill: 'april-skill' },
  ]);
  const r = run([], s.env, now);
  assert.equal(r.code, 0, r.out);
  const skills = s.readCalls().map((c) => argOf(c, 'skill='));
  assert.deepEqual([...new Set(skills)].sort(), ['april-skill', 'march-skill']);
  // 反例: deriving the month from `now` alone reads only 2026-04 and loses march-skill.
});

// 11. A fleet that always fails stops after three calls and exits 1.
test('11: an always-failing fleet is called exactly three times and exits 1', (t) => {
  const s = sandbox(t, 1);
  // Four guards, each with one deny in the window: a total row plus a rule row apiece = 8 rows.
  for (const guard of ['g-one', 'g-two', 'g-three', 'g-four']) {
    seedDeny(s.env, [{ hour: LAST_HOUR, gate: guard, rule: 'rule-a' }]);
  }
  const r = run([], s.env);
  assert.equal(r.code, 1, r.out);
  assert.equal(s.readCalls().length, 3, 'stopped after three consecutive failures');
  assert.match(r.out, /^usage-metrics-push: sent=0 failed=8 skipped=0\n$/, 'the rows left over count as failed');
  // 反例: never breaking on the streak sends all eight rows; counting only the three calls made
  // leaves failed=3 and the same assertion goes red.
});

// 12. --dry-run makes no fleet call; bad --hours values exit 2.
test('12: --dry-run calls no fleet and bad --hours exits 2', (t) => {
  const s = sandbox(t);
  seedDeny(s.env, [{ hour: LAST_HOUR, gate: 'probe-guard', rule: 'rule-a' }]);
  const dry = run(['--dry-run'], s.env);
  assert.equal(dry.code, 0, dry.out);
  assert.equal(s.readCalls().length, 0, 'no fleet invocation at all');
  const rows = dry.out.trim().split('\n').map(JSON.parse);
  assert.deepEqual(Object.keys(rows[0]), ['name', 'hour', 'guard', 'rule', 'runs', 'denies']);
  assert.equal(rows[0].name, 'guard_denies');
  assert.equal(rows[0].hour, LAST_HOUR);

  for (const bad of ['0', '27', 'abc']) {
    const res = spawnSync(process.execPath, [JS, '--hours', bad], { env: s.env, encoding: 'utf8' });
    assert.equal(res.status, 2, `--hours ${bad} must exit 2, got ${res.status}`);
    assert.match(res.stderr, /usage: usage-metrics-push\.js/);
  }
  // 反例: accepting 0 or 27 (a looser range check) makes the spawn exit 0 instead of 2.
});

// 13. With no data at all the run is a quiet success.
test('13: no data files at all sends nothing and exits 0', (t) => {
  const s = sandbox(t);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, 'usage-metrics-push: sent=0 failed=0 skipped=0\n');
  assert.equal(s.readCalls().length, 0);
  // 反例: throwing on a missing file (instead of treating it as no data) turns this into a crash.
});

// 14. A deny row carrying extra fields never leaks them.
test('14: extra fields on a deny row are never read, sent or printed', (t) => {
  const s = sandbox(t);
  const secret = 'rm -rf /absolute/secret/path';
  seedDeny(s.env, [{ hour: LAST_HOUR, gate: 'probe-guard', rule: 'rule-a', extra: { cmd: secret, seat: 'pm--claude', session_id: 'sess-123' } }]);
  const r = run([], s.env);
  assert.equal(r.code, 0, r.out);
  // The in-process run only sees the injected sinks, so also run the real CLI as a subprocess and
  // capture its actual stdout and stderr — a leak to the process streams would otherwise be missed.
  const sub = spawnSync(process.execPath, [JS], { env: s.env, encoding: 'utf8' });
  assert.equal(sub.status, 0, sub.stderr);
  const joined = [
    r.out, r.err, sub.stdout, sub.stderr,
    s.readCalls().map((c) => c.join(' ')).join('\n'),
  ].join('\n');
  assert.equal(joined.includes(secret), false, 'the cmd content is nowhere');
  assert.equal(joined.includes('pm--claude'), false, 'no seat');
  assert.equal(joined.includes('sess-123'), false, 'no session');
  assert.equal(joined.includes(path.basename(s.dir)), false, 'no path');
  // 反例: spreading the whole deny row into the fleet args (the seeder writes those extra fields),
  // or writing a raw deny line to stderr, puts the cmd text on the wire or on a stream and turns
  // this red.
});
// 15. A read failure prints a fixed line with the error code, never a path.
test('15: an unreadable deny log fails without printing its path', (t) => {
  const s = sandbox(t);
  fs.mkdirSync(s.env.AUTOPILOT_GATE_DENY_LOG);
  const sub = spawnSync(process.execPath, [JS], { env: s.env, encoding: 'utf8' });
  assert.equal(sub.status, 1);
  assert.equal(sub.stderr, 'usage-metrics-push: cannot read local usage data (EISDIR)\n');
  assert.equal(sub.stdout, '');
  // 反例: dropping the try/catch around collect prints Node's uncaught error with the local path.
});

// 16. An empty name fails the name check like any other bad name.
test('16: an empty skill name counts as skipped', (t) => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.auto, `skill-usage-${dayOf(LAST_HOUR).slice(0, 7)}.jsonl`), `${JSON.stringify({ ts: tsInHour(LAST_HOUR, 5), skill: '' })}\n`);
  assert.equal(run([], s.env).out, 'usage-metrics-push: sent=0 failed=0 skipped=1\n');
  // 反例: `if (!skill) continue` in readSkillUsage makes this skipped=0.
});

// 17. Day files older than the roster window are not opened.
test('17: hook-usage day files before the roster window are not read', (t) => {
  const s = sandbox(t);
  fs.mkdirSync(path.join(s.auto, 'hook-usage'), { recursive: true });
  fs.writeFileSync(path.join(s.auto, 'hook-usage', '2025-01-01.jsonl'), `${JSON.stringify({ hour: hourKey(LAST_HOUR), hook: 'old-file-guard', runs: 1, blocked: 1 })}\n`);
  const r = run(['--dry-run'], s.env);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '');
  // 反例: without the cutoffDay test the old file is read and old-file-guard is sent.
});

// 18. A deny-log rule named like the aggregate row shares its key, so both travel in one row.
test('18: a rule named total does not overwrite the run count', (t) => {
  const s = sandbox(t);
  seedHookUsage(s.auto, [{ hour: LAST_HOUR, hook: 'probe-guard', runs: 4 }]);
  seedDeny(s.env, [
    { hour: LAST_HOUR, gate: 'probe-guard', rule: 'total' },
    { hour: LAST_HOUR, gate: 'probe-guard', rule: 'rule-a' },
  ]);
  assert.equal(run([], s.env).code, 0);
  assert.deepEqual(s.readCalls().map((c) => [argOf(c, 'rule='), argOf(c, 'runs='), argOf(c, 'denies=')]), [['total', '4', '1'], ['rule-a', '0', '1']]);
  // 反例: pushing every rule as its own row sends rule=total twice and the second one erases runs=4.
});
