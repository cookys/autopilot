#!/usr/bin/env node
'use strict';
// hook-usage-report.js — read-only report over the pulled hook_usage/1 packs (Node built-ins only, no network, no writes).
//
//   node scripts/hook-usage-report.js [--hours 24] [--dir <dir>] [--by-seat] [--json]
//   node scripts/hook-usage-report.js --daily [--days 30] [--dir <dir>] [--json]
//
// Reads every hook-usage-*.jsonl in --dir and (one level down) in its subdirectories; with no --dir, the usage-inbox-pull.js
// inbox (<state dir>/usage-inbox, one subdirectory per host). One line = one hour x one seat x one hook
// (schema hook_usage/1; pulled from `hook-usage <host> <YYYY-MM-DD> ref=<sha256>` messages). One report row per
// (host, account=os_user, hook[, seat when --by-seat]): runs, blocked, timeouts, fail_open (沒判完放行), CPU seconds,
// median ms, p95 ms; --by-seat inserts the seat column after the account. Rows sort by host, then CPU seconds descending.
//
// --daily reads the local daily rows instead (schema hook_daily/1, <UTC-date>.jsonl written by hook-usage-rollup.js; with
// no --dir, <state dir>/hook-usage/daily): one line per hook over the last --days N days — runs, blocked, warned, median ms,
// max ms and the number of days that actually have a row for the hook (fewer than N print as-is). A blocked/warned the
// process rows cannot show stays null and prints 量不到; median/max without duration data are null too (never 0). The
// median is the median of the days' grouped-approximation medians — itself an ESTIMATE (估計值), see below.
//
// Overlapping day packs: the same (host, account, seat, hook, hour, in_chain) appears in several pulled packs; the row with
// the LARGER runs wins — rows are never added across packs. Rows for different hours or in_chain values do add up.
// median/p95 come from the hours' merged `hist` (bucket b = floor(log2(max(ms,1))*4) covers
// [2^(b/4), 2^((b+1)/4)) ms): the nearest-rank quantile's bucket is reported as the geometric midpoint of its bounds,
// 2^((2b+1)/8) — an ESTIMATE (估計值), the raw milliseconds are not in the packs.
// Each host ends with a 合計 line: run/block/timeout/fail_open sums over its rows, but CPU (and the total's median/p95)
// counts only in_chain:false rows — in_chain rows duplicate the chain's CPU and would double it.
// Header: the data's covered time span, the hosts with data, and each (host, account)'s newest hour; a pair with no new
// data for over 26 h is marked 資料過期 (its numbers are still reported — stale data is never written as 0).
// Unparseable or incomplete lines are skipped and their count is printed (stderr in text mode, bad_lines in --json).
// HOOK_USAGE_REPORT_NOW (epoch ms) pins "now" for tests. Exit 0 with data; 2 no data at all (text prints 無資料) or bad
// arguments. Reads only; writes nothing.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { stateDir } = require('./lib/state-dir');

const STALE_MS = 26 * 3600000;
const NO_DATA = '無資料';

function parseArgs(argv) {
  const o = { hours: 24, dir: null, bySeat: false, json: false, daily: false, days: 30 };
  let hoursGiven = false;
  let daysGiven = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) throw new RangeError(`${a} needs a value`); i += 1; return v; };
    if (a === '--hours') {
      const v = next();
      if (!/^\d+$/.test(v)) throw new RangeError('--hours must be a non-negative integer');
      o.hours = Number(v);
      hoursGiven = true;
    } else if (a === '--dir') o.dir = next();
    else if (a === '--by-seat') o.bySeat = true;
    else if (a === '--json') o.json = true;
    else if (a === '--daily') o.daily = true;
    else if (a === '--days') {
      const v = next();
      if (!/^\d+$/.test(v) || Number(v) < 1) throw new RangeError('--days must be a positive integer');
      o.days = Number(v);
      daysGiven = true;
    } else throw new RangeError(`unknown argument ${a}`);
  }
  if (o.daily && hoursGiven) throw new RangeError('use --hours or --daily, not both');
  if (daysGiven && !o.daily) throw new RangeError('--days needs --daily');
  if (o.daily && o.bySeat) throw new RangeError('--daily reports per hook; --by-seat does not apply');
  return o;
}

// bucket b covers [2^(b/4), 2^((b+1)/4)) ms; its geometric midpoint is 2^((2b+1)/8).
const bucketMid = (b) => Math.pow(2, (2 * b + 1) / 8);

// Nearest-rank quantile q of a merged histogram: the bucket holding rank ceil(q*n), valued at its geometric midpoint.
function quantile(hist, q) {
  const buckets = [...hist.keys()].sort((a, b) => a - b);
  let n = 0;
  for (const b of buckets) n += hist.get(b);
  if (n <= 0) return null;
  const rank = Math.max(1, Math.ceil(q * n));
  let acc = 0;
  for (const b of buckets) {
    acc += hist.get(b);
    if (acc >= rank) return bucketMid(b);
  }
  return null;
}

const r2 = (v) => Math.round(v * 100) / 100;
const r1 = (v) => Math.round(v * 10) / 10;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// Collect hook-usage-*.jsonl: directly in dir and one level down (the inbox's per-host subdirectories).
function packFiles(dir) {
  const out = [];
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return out; }
  for (const n of names.sort()) {
    const p = path.join(dir, n);
    let st;
    try { st = fs.statSync(p); } catch (_) { continue; }
    if (st.isDirectory()) {
      let inner;
      try { inner = fs.readdirSync(p); } catch (_) { continue; }
      for (const m of inner.sort()) if (/^hook-usage-.*\.jsonl$/.test(m)) out.push(path.join(p, m));
    } else if (/^hook-usage-.*\.jsonl$/.test(n)) out.push(p);
  }
  return out;
}

// Parse one JSONL line into a canonical row, or null when the line is bad (unparseable or missing a required field).
function parseRow(line) {
  if (!line.trim()) return null;
  let r;
  try { r = JSON.parse(line); } catch (_) { return null; }
  if (!r || typeof r !== 'object' || r.schema !== 'hook_usage/1') return null;
  const hour = typeof r.hour === 'string' ? Date.parse(r.hour) : NaN;
  if (!Number.isFinite(hour)) return null;
  if (typeof r.host !== 'string' || !r.host || typeof r.hook !== 'string' || !r.hook) return null;
  if (typeof r.os_user !== 'string' || !r.os_user) return null;
  const hist = new Map();
  if (r.hist && typeof r.hist === 'object') {
    for (const k of Object.keys(r.hist)) {
      const v = Number(r.hist[k]);
      if (Number.isFinite(v) && v > 0) hist.set(Number(k), (hist.get(Number(k)) || 0) + v);
    }
  }
  return {
    host: r.host, os_user: r.os_user, hook: r.hook, seat: typeof r.seat === 'string' && r.seat ? r.seat : '(unknown)',
    hour, hourText: r.hour, runs: num(r.runs), blocked: num(r.blocked), timeouts: num(r.timeouts),
    fail_open: num(r.fail_open), cpu_s: num(r.cpu_s), hist, in_chain: r.in_chain === true,
  };
}

function readPacks(dir) {
  const rows = [];
  let bad = 0;
  for (const file of packFiles(dir)) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const row = parseRow(line);
      if (row) rows.push(row); else bad += 1;
    }
  }
  return { rows, bad };
}

// Overlapping packs repeat rows: one (host, account, seat, hook, hour, in_chain) keeps its larger-runs row (on a tie the larger cpu_s:
// a hook with process rows only has runs 0), never a sum.
function dedupe(rows) {
  const byKey = new Map();
  for (const row of rows) {
    const key = [row.host, row.os_user, row.seat, row.hook, row.hourText, row.in_chain ? 1 : 0].join('\u0001');
    const prev = byKey.get(key);
    if (prev === undefined || row.runs > prev.runs || (row.runs === prev.runs && row.cpu_s > prev.cpu_s)) byKey.set(key, row);
  }
  return [...byKey.values()];
}

function mergeHist(target, hist) {
  for (const [b, n] of hist) target.set(b, (target.get(b) || 0) + n);
}

// Aggregate the deduped rows into report groups: (host, account, hook) — or (host, account, seat, hook) with bySeat.
function aggregate(deduped, bySeat) {
  const groups = new Map();
  for (const row of deduped) {
    const key = bySeat ? [row.host, row.os_user, row.seat, row.hook].join('\u0001') : [row.host, row.os_user, row.hook].join('\u0001');
    let g = groups.get(key);
    if (!g) {
      g = { host: row.host, os_user: row.os_user, seat: bySeat ? row.seat : null, hook: row.hook, runs: 0, blocked: 0, timeouts: 0, fail_open: 0, cpu_s: 0, hist: new Map() };
      groups.set(key, g);
    }
    g.runs += row.runs; g.blocked += row.blocked; g.timeouts += row.timeouts; g.fail_open += row.fail_open; g.cpu_s += row.cpu_s;
    mergeHist(g.hist, row.hist);
  }
  return [...groups.values()];
}

function build(dir, hours, bySeat, now) {
  const { rows, bad } = readPacks(dir);
  if (rows.length === 0) return { no_data: true, bad_lines: bad };
  const deduped = dedupe(rows);
  // Freshness and coverage see ALL data; the window only shapes the table.
  const lastSeen = new Map();
  let minHour = Infinity; let maxHour = -Infinity;
  for (const row of deduped) {
    if (row.hour < minHour) minHour = row.hour;
    if (row.hour > maxHour) maxHour = row.hour;
    const key = `${row.host}\u0001${row.os_user}`;
    const prev = lastSeen.get(key);
    if (prev === undefined || row.hour > prev) lastSeen.set(key, row.hour);
  }
  const horizon = Math.max(now, maxHour);
  const from = hours > 0 ? horizon - hours * 3600000 : -Infinity;
  const inWindow = deduped.filter((row) => row.hour >= from);
  const groups = aggregate(inWindow, bySeat);
  groups.sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : b.cpu_s - a.cpu_s
    || (a.os_user < b.os_user ? -1 : a.os_user > b.os_user ? 1 : a.hook < b.hook ? -1 : a.hook > b.hook ? 1 : (a.seat || '') < (b.seat || '') ? -1 : 1)));
  const hosts = new Map();
  for (const g of groups) {
    let h = hosts.get(g.host);
    if (!h) { h = { host: g.host, rows: [], runs: 0, blocked: 0, timeouts: 0, fail_open: 0 }; hosts.set(g.host, h); }
    h.rows.push(g);
    h.runs += g.runs; h.blocked += g.blocked; h.timeouts += g.timeouts; h.fail_open += g.fail_open;
  }
  // 合計的 CPU（與中位/p95）只由 in_chain:false 的列組成：鏈內列與鏈本身重複計入。
  for (const h of hosts.values()) {
    h.cpu_s = 0;
    const hist = new Map();
    for (const row of deduped) {
      if (row.host !== h.host || row.hour < from || row.in_chain) continue;
      h.cpu_s += row.cpu_s;
      mergeHist(hist, row.hist);
    }
    h.median_ms = quantile(hist, 0.5);
    h.p95_ms = quantile(hist, 0.95);
    for (const g of h.rows) { g.median_ms = quantile(g.hist, 0.5); g.p95_ms = quantile(g.hist, 0.95); delete g.hist; }
  }
  return {
    no_data: false, bad_lines: bad, hours, stale_after_hours: STALE_MS / 3600000,
    generated_at: new Date(now).toISOString(),
    coverage: { from: new Date(minHour).toISOString(), to: new Date(maxHour).toISOString() },
    last_seen: [...lastSeen.entries()]
      .map(([k, hour]) => { const [host, os_user] = k.split('\u0001'); return { host, os_user, last: new Date(hour).toISOString(), stale: now - hour > STALE_MS }; })
      .sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : a.os_user < b.os_user ? -1 : 1)),
    hosts: [...hosts.values()].map((h) => ({ host: h.host, runs: h.runs, blocked: h.blocked, timeouts: h.timeouts, fail_open: h.fail_open, cpu_s: r2(h.cpu_s), median_ms: h.median_ms === null ? null : r1(h.median_ms), p95_ms: h.p95_ms === null ? null : r1(h.p95_ms), rows: h.rows.map((g) => ({ host: g.host, os_user: g.os_user, seat: g.seat, hook: g.hook, runs: g.runs, blocked: g.blocked, timeouts: g.timeouts, fail_open: g.fail_open, cpu_s: r2(g.cpu_s), median_ms: g.median_ms === null ? null : r1(g.median_ms), p95_ms: g.p95_ms === null ? null : r1(g.p95_ms) })) })),
  };
}

const fmtMs = (v) => (v === null ? NO_DATA : String(r1(v)));
const fmtCpu = (v) => String(r2(v));

// ---- --daily: per-hook totals over the local hook_daily/1 day files ----------------------------------------

// Parse one hook_daily/1 line, or null when bad (unparseable / wrong schema / missing fields).
function parseDailyRow(line) {
  if (!line.trim()) return null;
  let r;
  try { r = JSON.parse(line); } catch (_) { return null; }
  if (!r || typeof r !== 'object' || r.schema !== 'hook_daily/1') return null;
  if (typeof r.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.day) || Number.isNaN(Date.parse(`${r.day}T00:00:00Z`))) return null;
  if (typeof r.hook !== 'string' || !r.hook || typeof r.host !== 'string' || !r.host || typeof r.os_user !== 'string' || !r.os_user) return null;
  const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    day: r.day, host: r.host, os_user: r.os_user, hook: r.hook,
    seat: typeof r.seat === 'string' && r.seat ? r.seat : '(unknown)',
    runs: numOrNull(r.runs) || 0, blocked: numOrNull(r.blocked), warned: numOrNull(r.warned),
    median_ms: numOrNull(r.median_ms), max_ms: numOrNull(r.max_ms),
  };
}

function readDaily(dir) {
  const rows = [];
  let bad = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return { rows, bad }; }
  for (const name of names.sort()) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
    let text;
    try { text = fs.readFileSync(path.join(dir, name), 'utf8'); } catch (_) { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const row = parseDailyRow(line);
      if (row) rows.push(row); else bad += 1;
    }
  }
  return { rows, bad };
}

// Median (nearest-rank) of plain numbers, or null without any.
function medianOf(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(1, Math.ceil(0.5 * s.length)) - 1];
}

// One row per hook over the last `days` day buckets (the newest day in the data, or today, ends the
// window). blocked/warned stay null when every day's row is null (the process rows carry no
// verdict); median/max over the days' non-null values, null without any.
function buildDaily(dir, days, now) {
  const { rows, bad } = readDaily(dir);
  if (rows.length === 0) return { no_data: true, bad_lines: bad };
  const horizon = rows.reduce((m, r) => (r.day > m ? r.day : m), new Date(now).toISOString().slice(0, 10));
  const from = new Date(`${horizon}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - (days - 1));
  const fromDay = from.toISOString().slice(0, 10);
  const inWindow = rows.filter((r) => r.day >= fromDay && r.day <= horizon);
  if (inWindow.length === 0) return { no_data: true, bad_lines: bad };
  const groups = new Map();
  for (const r of inWindow) {
    let g = groups.get(r.hook);
    if (!g) { g = { hook: r.hook, runs: 0, blocked: null, warned: null, medians: [], max: null, days: new Set() }; groups.set(r.hook, g); }
    g.runs += r.runs;
    if (r.blocked !== null) g.blocked = (g.blocked || 0) + r.blocked;
    if (r.warned !== null) g.warned = (g.warned || 0) + r.warned;
    if (r.median_ms !== null) g.medians.push(r.median_ms);
    if (r.max_ms !== null && (g.max === null || r.max_ms > g.max)) g.max = r.max_ms;
    g.days.add(r.day);
  }
  const hooks = [...groups.values()].map((g) => {
    const median = medianOf(g.medians);
    return {
      hook: g.hook, runs: g.runs, blocked: g.blocked, warned: g.warned,
      median_ms: median === null ? null : r1(median), max_ms: g.max === null ? null : r1(g.max),
      days: g.days.size,
    };
  });
  hooks.sort((a, b) => b.runs - a.runs || (a.hook < b.hook ? -1 : a.hook > b.hook ? 1 : 0));
  return {
    no_data: false, bad_lines: bad, days,
    window: { from: fromDay, to: horizon },
    covered_days: Math.min(days, [...new Set(inWindow.map((r) => r.day))].length),
    hooks,
  };
}

function renderDaily(rep) {
  if (rep.no_data) return `${NO_DATA}\n`;
  const L = [];
  L.push(`hook 每日用量報告（近 ${rep.days} 天：${rep.window.from} ～ ${rep.window.to} UTC，實際 ${rep.covered_days} 天有資料；中位為每日分組近似值的中位）`);
  L.push('hook\t次數\t擋下\t警告\t中位ms\t最久ms\t天數');
  for (const g of rep.hooks) {
    L.push([g.hook, g.runs, g.blocked === null ? '量不到' : g.blocked, g.warned === null ? '量不到' : g.warned,
      g.median_ms === null ? '量不到' : g.median_ms, g.max_ms === null ? '量不到' : g.max_ms, g.days].join('\t'));
  }
  return `${L.join('\n')}\n`;
}

function renderText(rep, bySeat) {
  if (rep.no_data) return `${NO_DATA}\n`;
  const L = [];
  L.push(`hook 用量報告（近 ${rep.hours === 0 ? '全部資料' : `${rep.hours} 小時`}；中位/p95 為估計值：直方圖桶幾何中點）`);
  L.push(`資料涵蓋: ${rep.coverage.from} ～ ${rep.coverage.to} (UTC)`);
  L.push(`有資料的主機: ${rep.last_seen.map((s) => s.host).filter((h, i, a) => a.indexOf(h) === i).join(', ')}`);
  L.push('最後一筆 (主機/帳號):');
  for (const s of rep.last_seen) L.push(`  ${s.host}/${s.os_user}\t${s.last}${s.stale ? '\t資料過期' : ''}`);
  L.push('（合計行的 CPU 不含 in_chain:true 的列，避免與鏈內列重複）');
  for (const h of rep.hosts) {
    L.push('', `== ${h.host} ==`);
    L.push(bySeat ? '帳號\t席\thook\t次數\t擋下\t逾時\t沒判完放行\tCPU 秒\t中位ms\tp95ms' : '帳號\thook\t次數\t擋下\t逾時\t沒判完放行\tCPU 秒\t中位ms\tp95ms');
    for (const g of h.rows) {
      const cells = bySeat ? [g.os_user, g.seat, g.hook, g.runs, g.blocked, g.timeouts, g.fail_open, fmtCpu(g.cpu_s), fmtMs(g.median_ms), fmtMs(g.p95_ms)]
        : [g.os_user, g.hook, g.runs, g.blocked, g.timeouts, g.fail_open, fmtCpu(g.cpu_s), fmtMs(g.median_ms), fmtMs(g.p95_ms)];
      L.push(cells.join('\t'));
    }
    const total = bySeat ? ['合計', '', '', h.runs, h.blocked, h.timeouts, h.fail_open, fmtCpu(h.cpu_s), fmtMs(h.median_ms), fmtMs(h.p95_ms)]
      : ['合計', '', h.runs, h.blocked, h.timeouts, h.fail_open, fmtCpu(h.cpu_s), fmtMs(h.median_ms), fmtMs(h.p95_ms)];
    L.push(total.join('\t'));
  }
  return `${L.join('\n')}\n`;
}

function main(argv, env) {
  let o;
  try { o = parseArgs(argv); } catch (e) { process.stderr.write(`hook-usage-report: ${e.message}\n`); return 2; }
  const now = /^\d+$/.test(String(env.HOOK_USAGE_REPORT_NOW || '')) ? Number(env.HOOK_USAGE_REPORT_NOW) : Date.now();
  let rep;
  if (o.daily) {
    const dir = o.dir || path.join(stateDir(env), 'hook-usage', 'daily');
    rep = buildDaily(dir, o.days, now);
    if (o.json) process.stdout.write(`${JSON.stringify(rep)}\n`);
    else {
      process.stdout.write(renderDaily(rep));
      if (rep.bad_lines > 0) process.stderr.write(`hook-usage-report: 略過壞列 ${rep.bad_lines} 行\n`);
    }
    return rep.no_data ? 2 : 0;
  }
  const dir = o.dir || path.join(stateDir(env), 'usage-inbox');
  rep = build(dir, o.hours, o.bySeat, now);
  if (o.json) process.stdout.write(`${JSON.stringify(rep)}\n`);
  else {
    process.stdout.write(renderText(rep, o.bySeat));
    if (rep.bad_lines > 0) process.stderr.write(`hook-usage-report: 略過壞列 ${rep.bad_lines} 行\n`);
  }
  return rep.no_data ? 2 : 0;
}

module.exports = { main, build, buildDaily, quantile, parseRow, parseDailyRow };

if (require.main === module) process.exitCode = main(process.argv.slice(2), process.env);
