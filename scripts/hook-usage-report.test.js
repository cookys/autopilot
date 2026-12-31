'use strict';
// hook-usage-report.js: five hosts (one with two accounts), overlapping day packs deduped by larger runs (never added),
// median/p95 within one bucket of the raw-millisecond quantiles, host totals whose CPU skips in_chain:true rows, stale
// hosts flagged 資料過期 (data still reported, never zeroed), no data exits 2, bad lines skipped and counted, --by-seat
// adds the seat column, rows sort by host then CPU desc. Negative controls run the same assertions against deliberately
// broken copies: dedup removed, the in_chain CPU exclusion removed, and the stale flag removed — each must turn red.
// Sandbox HOME + AUTOPILOT_STATE_DIR; HOOK_USAGE_REPORT_NOW pins "now"; no network, no real files touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const CLI = path.join(__dirname, 'hook-usage-report.js');
const NOW = Date.UTC(2026, 11, 25, 9, 0, 0);
const mk = () => mkTestTmp('hook-usage-');
const row = (o) => JSON.stringify(Object.assign({ schema: 'hook_usage/1', host: 'h', os_user: 'u', seat: 's', hook: 'k', runs: 0, blocked: 0, warned: 0, timeouts: 0, fail_open: 0, cpu_s: 0, timed_runs: 0, hist: {}, in_chain: false }, o));

// Five hosts, host-a carrying two accounts; host-a/root's 20:00 hour appears in TWO packs (the next day's overlap:
// 10 runs in the first, 12 in the second) plus an in_chain twin; host-stale's newest data is 37 h old.
function fixture(dir) {
  fs.mkdirSync(path.join(dir, 'inbox', 'host-a'), { recursive: true });
  for (const h of ['host-b', 'host-c', 'host-d', 'host-stale']) fs.mkdirSync(path.join(dir, 'inbox', h));
  fs.writeFileSync(path.join(dir, 'inbox', 'host-a', 'hook-usage-2026-12-24-aaaa.jsonl'), `${row({ hour: '2026-12-24T20:00:00Z', host: 'host-a', os_user: 'root', seat: 'a-1', hook: 'prettier', runs: 10, blocked: 1, cpu_s: 2.0, timed_runs: 10, hist: { 39: 10 } })}\n`);
  fs.writeFileSync(path.join(dir, 'inbox', 'host-a', 'hook-usage-2026-12-25-bbbb.jsonl'), [
    row({ hour: '2026-12-24T20:00:00Z', host: 'host-a', os_user: 'root', seat: 'a-1', hook: 'prettier', runs: 12, blocked: 2, cpu_s: 2.4, timed_runs: 12, hist: { 39: 12 } }),
    row({ hour: '2026-12-24T20:00:00Z', host: 'host-a', os_user: 'root', seat: 'a-1', hook: 'prettier', runs: 12, blocked: 2, cpu_s: 1.8, timed_runs: 12, hist: { 39: 12 }, in_chain: true }),
    row({ hour: '2026-12-24T21:00:00Z', host: 'host-a', os_user: 'root', seat: 'a-1', hook: 'lint', runs: 7, timeouts: 1, fail_open: 1, cpu_s: 1.0, timed_runs: 7, hist: { 41: 7 } }),
    'garbage line',
    row({ schema: 'dispatch_usage/1', hour: '2026-12-24T21:00:00Z' }),
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'inbox', 'host-a', 'hook-usage-2026-12-24-cccc.jsonl'), `${row({ hour: '2026-12-24T20:00:00Z', host: 'host-a', os_user: 'svc', seat: 'a-2', hook: 'prettier', runs: 5, cpu_s: 1.1, timed_runs: 5, hist: { 40: 5 } })}\n`);
  fs.writeFileSync(path.join(dir, 'inbox', 'host-b', 'hook-usage-2026-12-24-dddd.jsonl'), `${row({ hour: '2026-12-24T20:00:00Z', host: 'host-b', os_user: 'deploy', hook: 'guard', runs: 2, blocked: 2, cpu_s: 0.2, hist: { 40: 2 } })}\n`);
  fs.writeFileSync(path.join(dir, 'inbox', 'host-c', 'hook-usage-2026-12-24-eeee.jsonl'), `${row({ hour: '2026-12-24T20:00:00Z', host: 'host-c', os_user: 'deploy', hook: 'fmt', runs: 8, cpu_s: 3.0, hist: { 39: 8 } })}\n`);
  fs.writeFileSync(path.join(dir, 'inbox', 'host-d', 'hook-usage-2026-12-24-ffff.jsonl'), `${row({ hour: '2026-12-24T21:00:00Z', host: 'host-d', os_user: 'ci', hook: 'scan', runs: 4, cpu_s: 0.4, hist: { 40: 4 } })}\n`);
  fs.writeFileSync(path.join(dir, 'inbox', 'host-stale', 'hook-usage-2026-12-23-gggg.jsonl'), `${row({ hour: '2026-12-23T20:00:00Z', host: 'host-stale', os_user: 'deploy', hook: 'guard', runs: 3, cpu_s: 0.3, hist: { 40: 3 } })}\n`);
}

function envFor(dir) {
  return Object.assign({}, process.env, {
    HOME: path.join(dir, 'home'),
    AUTOPILOT_STATE_DIR: path.join(dir, 'state'),
    HOOK_USAGE_REPORT_NOW: String(NOW),
  });
}

const run = (args, env) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });

test('five hosts (host-a with two accounts) all report; overlapping packs take the larger runs, never the sum', () => {
  const dir = mk();
  fixture(dir);
  const r = run(['--dir', path.join(dir, 'inbox'), '--json'], envFor(dir));
  assert.strictEqual(r.status, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.deepStrictEqual(rep.hosts.map((h) => h.host), ['host-a', 'host-b', 'host-c', 'host-d'], 'in-window hosts in the table, sorted');
  assert.deepStrictEqual([...new Set(rep.last_seen.map((s) => s.host))].sort(), ['host-a', 'host-b', 'host-c', 'host-d', 'host-stale'], 'the header covers all five hosts with data');
  assert.strictEqual(rep.last_seen.filter((s) => s.host === 'host-a').length, 2, 'last_seen is per (host, account): two accounts, two entries');
  assert.deepStrictEqual(rep.last_seen.filter((s) => s.host === 'host-a').map((s) => s.os_user).sort(), ['root', 'svc']);
  // 20:00 appears in both packs (10 and 12 runs): the larger row wins -> prettier root = 12 + 12(in_chain twin) = 24, not 32 or 34.
  const root = rep.hosts[0].rows.find((g) => g.os_user === 'root' && g.hook === 'prettier');
  assert.strictEqual(root.runs, 24);
  assert.strictEqual(root.blocked, 4);
  assert.strictEqual(root.cpu_s, 4.2, 'cpu 2.4 + 1.8 (in_chain twin), the 10-run row from the older pack is dropped');
  // host-a total: runs 24 + 7 + 5 = 36; cpu excludes the in_chain twin: 2.4 + 1.0 + 1.1 = 4.5.
  assert.strictEqual(rep.hosts[0].runs, 36);
  assert.strictEqual(rep.hosts[0].cpu_s, 4.5);
  assert.strictEqual(rep.bad_lines, 2, 'garbage line + foreign schema skipped and counted');
});

test('median/p95 stay within one bucket of the raw-millisecond quantiles', () => {
  const dir = mk();
  const samples = [];
  let s = 42;
  for (let i = 0; i < 2000; i += 1) {
    s = (s * 1103515245 + 12345) % 2147483648;
    samples.push(1 + (s % 8000));
  }
  const hist = {};
  for (const ms of samples) {
    const b = Math.floor(Math.log2(Math.max(ms, 1)) * 4);
    hist[b] = (hist[b] || 0) + 1;
  }
  fs.mkdirSync(path.join(dir, 'inbox'));
  fs.writeFileSync(path.join(dir, 'inbox', 'hook-usage-2026-12-24-x.jsonl'), `${row({ hour: '2026-12-24T20:00:00Z', hook: 'bulk', runs: samples.length, timed_runs: samples.length, cpu_s: 9, hist })}\n`);
  const r = run(['--dir', path.join(dir, 'inbox'), '--json'], envFor(dir));
  assert.strictEqual(r.status, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  const sorted = [...samples].sort((a, b) => a - b);
  const width = (b) => 2 ** (b / 4) * (2 ** (1 / 4) - 1); // hi - lo of bucket b
  for (const [q, name] of [[0.5, 'median_ms'], [0.95, 'p95_ms']]) {
    const raw = sorted[Math.ceil(q * samples.length) - 1];
    const got = rep.hosts[0].rows[0][name];
    const bound = width(Math.floor(Math.log2(Math.max(raw, 1)) * 4));
    assert.ok(Math.abs(got - raw) <= bound, `${name}: estimate ${got} vs raw ${raw} must sit within one bucket (${bound.toFixed(1)} ms)`);
  }
});

test('the host total counts every row but its CPU (and median/p95) skip in_chain rows', () => {
  const dir = mk();
  fixture(dir);
  const r = run(['--dir', path.join(dir, 'inbox'), '--json'], envFor(dir));
  const rep = JSON.parse(r.stdout);
  assert.strictEqual(rep.hosts[0].cpu_s, 4.5, 'in_chain:true rows (cpu 1.8) are not summed into the total');
  assert.strictEqual(rep.hosts[0].runs, 36, 'runs DO include the in_chain rows — only CPU is exclusive');
});

test('stale hosts are marked 資料過期 and their numbers are still reported, never zeroed', () => {
  const dir = mk();
  fixture(dir);
  const env = envFor(dir);
  const r = run(['--dir', path.join(dir, 'inbox'), '--json'], env);
  const rep = JSON.parse(r.stdout);
  const stale = rep.last_seen.find((s) => s.host === 'host-stale');
  assert.strictEqual(stale.stale, true, '37 h since the newest row: over the 26 h line');
  assert.strictEqual(rep.last_seen.find((s) => s.host === 'host-a').stale, false);
  // Default 24 h window: the stale hour sits outside the table, but a wider window still reports its real numbers.
  const wide = JSON.parse(run(['--dir', path.join(dir, 'inbox'), '--hours', '48', '--json'], env).stdout);
  assert.strictEqual(wide.hosts.find((h) => h.host === 'host-stale').runs, 3, 'the stale host keeps its real numbers');
  const text = run(['--dir', path.join(dir, 'inbox')], env).stdout;
  assert.ok(text.includes('資料過期'), 'text report flags the stale host');
  assert.ok(text.includes('資料涵蓋: 2026-12-23T20:00:00'), 'header prints the covered time span');
  assert.ok(text.includes('host-a, host-b, host-c, host-d, host-stale'), 'header lists every host with data');
});

test('rows sort by host then CPU seconds descending; --by-seat adds the seat column', () => {
  const dir = mk();
  fixture(dir);
  const r = run(['--dir', path.join(dir, 'inbox'), '--json'], envFor(dir));
  const rep = JSON.parse(r.stdout);
  assert.deepStrictEqual(rep.hosts[0].rows.map((g) => [g.os_user, g.hook, g.cpu_s]),
    [['root', 'prettier', 4.2], ['svc', 'prettier', 1.1], ['root', 'lint', 1.0]]);
  const bySeat = run(['--dir', path.join(dir, 'inbox'), '--by-seat', '--json'], envFor(dir));
  const seatRows = JSON.parse(bySeat.stdout).hosts[0].rows;
  assert.deepStrictEqual(seatRows.filter((g) => g.os_user === 'root').map((g) => g.seat), ['a-1', 'a-1'], 'seat kept per row');
  const text = run(['--dir', path.join(dir, 'inbox'), '--by-seat'], envFor(dir)).stdout;
  assert.ok(text.includes('帳號\t席\thook\t'), 'the seat column header appears');
});

test('no data prints 無資料 and exits 2 (the populated control exits 0)', () => {
  const dir = mk();
  const env = envFor(dir);
  fs.mkdirSync(path.join(dir, 'empty'), { recursive: true });
  const empty = run(['--dir', path.join(dir, 'empty')], env);
  assert.strictEqual(empty.status, 2);
  assert.strictEqual(empty.stdout.trim(), '無資料');
  const emptyJson = run(['--dir', path.join(dir, 'empty'), '--json'], env);
  assert.strictEqual(JSON.parse(emptyJson.stdout).no_data, true);
  assert.strictEqual(emptyJson.status, 2);
  // Control: the same command over the populated fixture is green — the exit 2 above is the empty inbox, not the command.
  fixture(dir);
  assert.strictEqual(run(['--dir', path.join(dir, 'inbox')], env).status, 0);
  assert.strictEqual(run(['--hours', 'x'], env).status, 2, 'bad arguments exit 2');
});

// ---- negative controls: each core rule, deliberately broken, must turn the matching assertion red -------------------

function mutant(name, from, to) {
  const src = fs.readFileSync(CLI, 'utf8');
  assert.ok(src.includes(from), `negative control anchor missing: ${name}`);
  // The copy runs outside scripts/, so pin the lib require to this file's directory first.
  return src.replace("require('./lib/state-dir')", `require(${JSON.stringify(path.join(__dirname, 'lib', 'state-dir'))})`).replace(from, to);
}

test('negative control: dropping the dedup rule (keep every row) sums the overlapped hour', () => {
  const dir = mk();
  fixture(dir);
  const env = envFor(dir);
  const mutantSrc = mutant('dedup', 'const deduped = dedupe(rows);', 'const deduped = rows;');
  const mutantPath = path.join(dir, 'mutant-no-dedupe.js');
  fs.writeFileSync(mutantPath, mutantSrc);
  const r = spawnSync(process.execPath, [mutantPath, '--dir', path.join(dir, 'inbox'), '--json'], { encoding: 'utf8', env });
  const rep = JSON.parse(r.stdout);
  assert.strictEqual(rep.hosts[0].runs, 46, 'mutant adds the 10-run and 12-run copies of the same hour: the red the dedup rule prevents');
  assert.strictEqual(rep.hosts[0].cpu_s, 6.5, 'in_chain exclusion still holds in the mutant (1.8 not summed); dedup alone is what turned red');
});

test('negative control: counting in_chain rows in the total CPU inflates it', () => {
  const dir = mk();
  fixture(dir);
  const env = envFor(dir);
  const mutantSrc = mutant('in_chain', 'if (row.host !== h.host || row.hour < from || row.in_chain) continue;', 'if (row.host !== h.host || row.hour < from) continue;');
  const mutantPath = path.join(dir, 'mutant-chain-cpu.js');
  fs.writeFileSync(mutantPath, mutantSrc);
  const r = spawnSync(process.execPath, [mutantPath, '--dir', path.join(dir, 'inbox'), '--json'], { encoding: 'utf8', env });
  const rep = JSON.parse(r.stdout);
  assert.strictEqual(rep.hosts[0].cpu_s, 6.3, 'mutant adds the in_chain twin (1.8): the red the exclusion prevents');
});

test('negative control: removing the stale flag hides the overdue host', () => {
  const dir = mk();
  fixture(dir);
  const env = envFor(dir);
  const mutantSrc = mutant('stale', 'stale: now - hour > STALE_MS', 'stale: false');
  const mutantPath = path.join(dir, 'mutant-no-stale.js');
  fs.writeFileSync(mutantPath, mutantSrc);
  const r = spawnSync(process.execPath, [mutantPath, '--dir', path.join(dir, 'inbox'), '--json'], { encoding: 'utf8', env });
  const rep = JSON.parse(r.stdout);
  assert.strictEqual(rep.last_seen.find((s) => s.host === 'host-stale').stale, false, 'mutant never flags: the red the flag prevents');
});

test('overlapping packs with equal runs keep the larger cpu_s (a hook with process rows only has runs 0)', () => {
  const dir = mk();
  fs.mkdirSync(path.join(dir, 'inbox', 'host-a'), { recursive: true });
  const put = (name, cpu) => fs.writeFileSync(path.join(dir, 'inbox', 'host-a', name), `${row({ hour: '2026-12-25T07:00:00Z', host: 'host-a', hook: 'solo', cpu_s: cpu })}\n`);
  put('hook-usage-2026-12-24-aaaa.jsonl', 1);
  put('hook-usage-2026-12-25-bbbb.jsonl', 10);
  const r = run(['--dir', path.join(dir, 'inbox'), '--json'], envFor(dir));
  assert.strictEqual(r.status, 0, r.stderr);
  // 反例: comparing runs only keeps the first pack read, 1 s.
  assert.strictEqual(JSON.parse(r.stdout).hosts[0].cpu_s, 10);
});

test('text total row has as many cells as the header, with runs and CPU seconds under their columns', () => {
  const dir = mk();
  fixture(dir);
  for (const flags of [[], ['--by-seat']]) {
    const r = run(['--dir', path.join(dir, 'inbox'), ...flags], envFor(dir));
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n');
    const start = lines.indexOf('== host-a ==');
    const header = lines[start + 1].split('\t');
    const total = lines.slice(start).find((l) => l.startsWith('合計\t')).split('\t');
    assert.strictEqual(total.length, header.length, `${flags}: ${JSON.stringify(total)}`);
    assert.strictEqual(total[header.indexOf('hook')], '', `${flags}: hook cell is blank`);
    assert.strictEqual(total[header.indexOf('次數')], '36', `${flags}: runs`);
    assert.strictEqual(total[header.indexOf('CPU 秒')], '4.5', `${flags}: CPU seconds`);
  }
});

// ---- --daily: per-hook totals over the local hook_daily/1 day files -------------------------------------------------

const dailyRow = (o) => JSON.stringify(Object.assign({ schema: 'hook_daily/1', day: '2026-12-25', host: 'h', os_user: 'u', seat: 's', hook: 'k', runs: 0, blocked: null, warned: null, median_ms: null, max_ms: null }, o));

function dailyFixture(dir) {
  const daily = path.join(dir, 'daily');
  fs.mkdirSync(daily, { recursive: true });
  // intent-capture: process-row-only hook — runs but no verdict/duration data, three days of rows.
  fs.writeFileSync(path.join(daily, '2026-12-25.jsonl'), [
    dailyRow({ day: '2026-12-25', hook: 'intent-capture', runs: 4 }),
    dailyRow({ day: '2026-12-25', hook: 'guard-a', runs: 6, blocked: 1, warned: 2, median_ms: 100, max_ms: 1500 }),
    dailyRow({ day: '2026-12-25', hook: 'guard-a', runs: 1, blocked: 0, warned: 0, median_ms: 40, max_ms: 60, seat: 's2' }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(daily, '2026-12-24.jsonl'), [
    dailyRow({ day: '2026-12-24', hook: 'intent-capture', runs: 2 }),
    dailyRow({ day: '2026-12-24', hook: 'guard-a', runs: 3, blocked: 0, warned: 0, median_ms: 90, max_ms: 2000 }),
  ].join('\n') + '\n');
  // Outside a 2-day window ending 2026-12-25.
  fs.writeFileSync(path.join(daily, '2026-12-20.jsonl'), `${dailyRow({ day: '2026-12-20', hook: 'old-hook', runs: 99 })}\n`);
  return daily;
}

test('--daily: per-hook sums over the window, actual covered days, null prints 量不到', () => {
  const dir = mk();
  dailyFixture(dir);
  const r = run(['--daily', '--days', '2', '--dir', path.join(dir, 'daily'), '--json'], envFor(dir));
  assert.strictEqual(r.status, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.strictEqual(rep.no_data, false);
  assert.deepStrictEqual(rep.window, { from: '2026-12-24', to: '2026-12-25' });
  const guard = rep.hooks.find((g) => g.hook === 'guard-a');
  assert.strictEqual(guard.runs, 10, 'sums both seats and both days');
  assert.strictEqual(guard.blocked, 1);
  assert.strictEqual(guard.warned, 2);
  assert.strictEqual(guard.days, 2, 'two days of rows');
  assert.strictEqual(guard.max_ms, 2000, 'the largest daily max');
  assert.ok(guard.median_ms === 90, `median of the daily medians (40, 90, 100): got ${guard.median_ms}`);
  const ic = rep.hooks.find((g) => g.hook === 'intent-capture');
  assert.strictEqual(ic.runs, 6);
  assert.strictEqual(ic.blocked, null, 'every day null: stays null');
  assert.strictEqual(ic.median_ms, null);
  assert.strictEqual(ic.days, 2);
  assert.strictEqual(rep.hooks.some((g) => g.hook === 'old-hook'), false, 'the day outside the window is not reported');
  assert.deepStrictEqual(rep.hooks.map((g) => g.hook), ['guard-a', 'intent-capture'], 'sorted by runs descending');
  const text = run(['--daily', '--days', '2', '--dir', path.join(dir, 'daily')], envFor(dir)).stdout;
  assert.ok(text.includes('intent-capture\t6\t量不到\t量不到\t量不到\t量不到\t2'), 'null prints 量不到, never 0');
  assert.ok(text.includes('實際 2 天'), 'the header names the actual covered days');
  // 反例: summing null blocked as 0 (or printing 0 for a null median) breaks the 量不到 lines.
});

test('--daily: fewer days of data print as-is, no data exits 2, bad argument pairs exit 2', () => {
  const dir = mk();
  const daily = dailyFixture(dir);
  const rep = JSON.parse(run(['--daily', '--days', '30', '--dir', daily, '--json'], envFor(dir)).stdout);
  assert.strictEqual(rep.covered_days, 3, 'the 30-day window covers all three fixture days (12-20, 12-24, 12-25)');
  assert.strictEqual(rep.days, 30);
  assert.strictEqual(run(['--daily', '--dir', path.join(dir, 'empty-but-there')], envFor(dir)).status, 2, 'no data at all');
  assert.strictEqual(run(['--daily', '--hours', '3', '--dir', daily], envFor(dir)).status, 2, '--hours and --daily are mutually exclusive');
  assert.strictEqual(run(['--days', '3', '--dir', daily], envFor(dir)).status, 2, '--days needs --daily');
  assert.strictEqual(run(['--daily', '--by-seat', '--dir', daily], envFor(dir)).status, 2, '--by-seat does not apply');
  assert.strictEqual(run(['--daily', '--days', '0', '--dir', daily], envFor(dir)).status, 2, '--days 0 is not a window');
  // The populated control: the same fixture reports fine.
  assert.strictEqual(run(['--daily', '--dir', daily], envFor(dir)).status, 0);
  // 反例: accepting any of the bad pairs above turns the status assertions red.
});
