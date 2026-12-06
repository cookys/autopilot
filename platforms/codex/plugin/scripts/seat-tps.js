#!/usr/bin/env node
'use strict';

// scripts/seat-tps.js — publish this seat's 60 s output-token throughput to fleet as metric `seat.tps`.
//
//   node scripts/seat-tps.js --file <mod-file> [--print] [--window-s 60] [--now <epoch s>]
//
// Inputs
//   mod file   {at_ms, main, sub} written by mods/live (the only place that sees per-request output tokens);
//              older than 30 s (or unreadable) => main and sub are null.
//   ledger     <state dir>/dispatch-usage-YYYYMM.jsonl (schema dispatch_usage/1, scripts/lib/dispatch-usage.js),
//              last row per run_id wins; only runs of this seat: requester.session_id = --session-id (else $CLAUDE_CODE_SESSION_ID)
//              when the row has one, else requester.member.
// Dispatch rate (PM ruling A): an ended run with usage contributes output_tokens / wall_secs for each second of
//   [started_at, ended_at] that falls in the last 60 s; dispatch = that sum / 60. A run still running, or ended
//   without output_tokens, adds to dispatch_uncounted and is never estimated. No counted run in the window and
//   dispatch_uncounted > 0 => dispatch null; nothing overlapping at all => 0. A running row older than 2 h is a
//   crashed run and is ignored.
// total = sum of the non-null parts; partial = 1 when any of main/sub/dispatch is null.
//
// Write: `fleet metrics put seat.tps main=.. sub=.. dispatch=.. dispatch_uncounted=.. total=.. partial=.. --window-s 60`
//   with a 1 s timeout. `throttled` (a write within 5 s of the last) is dropped, no retry. An unknown subcommand is
//   skipped quietly, once per process. Always exits 0. Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { stateDir } = require('./lib/state-dir.js');

const WINDOW_S = 60;
const MOD_STALE_MS = 30_000;
const RUNNING_MAX_AGE_S = 2 * 3600;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const round = (v) => (v === null ? null : Math.round(v * 100) / 100);

// {at_ms, main, sub} -> {main, sub}; stale or malformed => both null.
function modRates(doc, nowMs) {
  if (!doc || typeof doc !== 'object') return { main: null, sub: null };
  const at = num(doc.at_ms);
  if (at === null || nowMs - at > MOD_STALE_MS || at - nowMs > MOD_STALE_MS) return { main: null, sub: null };
  return { main: num(doc.main), sub: num(doc.sub) };
}

// rows: parsed ledger rows (any order). me: member names that count as this seat. nowS: epoch seconds.
function dispatchRate(rows, me, nowS, windowS = WINDOW_S, sessionId = null) {
  const byRun = new Map();
  rows.forEach((r, i) => {
    if (!r || r.schema !== 'dispatch_usage/1') return;
    const key = r.run_id || `row-${i}`;
    byRun.set(key, r);
  });
  const from = nowS - windowS;
  let sum = 0;
  let counted = 0;
  let uncounted = 0;
  let overlapped = false;
  for (const r of byRun.values()) {
    const req = r.requester || {};
    // a row that carries its requester session id is matched on it (members of different namespaces can share a name); only a row without one falls back to the member
    if (req.session_id) { if (!sessionId || req.session_id !== sessionId) continue; }
    else if (!req.member || !me.includes(req.member)) continue;
    const start = num(r.started_at);
    if (start === null || start > nowS) continue;
    const ended = num(r.ended_at);
    const tokens = r.usage ? num(r.usage.output_tokens) : null;
    if (ended === null) {
      if (nowS - start <= RUNNING_MAX_AGE_S) uncounted += 1;
      continue;
    }
    const lo = Math.max(start, from);
    const hi = Math.min(ended, nowS);
    if (hi <= lo) continue;
    overlapped = true;
    const wall = num(r.wall_secs) || ended - start;
    if (tokens === null || wall <= 0) { uncounted += 1; continue; }
    counted += 1;
    sum += (tokens / wall) * (hi - lo);
  }
  const dispatch = counted === 0 && uncounted > 0 ? null : sum / windowS;
  return { dispatch, dispatch_uncounted: uncounted, overlapped };
}

function build(mod, disp) {
  const parts = [mod.main, mod.sub, disp.dispatch];
  const total = parts.reduce((a, v) => a + (v === null ? 0 : v), 0);
  return {
    main: round(mod.main), sub: round(mod.sub), dispatch: round(disp.dispatch),
    dispatch_uncounted: disp.dispatch_uncounted, total: round(total), partial: parts.some((v) => v === null) ? 1 : 0,
  };
}

function ledgerFiles(dir, nowS) {
  const ym = (s) => { const d = new Date(s * 1000); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };
  // Oldest month first: dispatchRate keeps the last row per run, so a finished row in the new month must come after its start row in the old one.
  const names = new Set([ym(nowS - RUNNING_MAX_AGE_S), ym(nowS)]);
  return [...names].sort().map((n) => path.join(dir, `dispatch-usage-${n}.jsonl`));
}

function readRows(files) {
  const rows = [];
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { rows.push(JSON.parse(line)); } catch { /* a torn line is skipped */ }
    }
  }
  return rows;
}

function seatNames(env) {
  const names = [];
  const add = (a) => { const m = String(a || '').trim().replace(/@.*$/, ''); if (m) { names.push(m); names.push(m.split('/').pop()); } };
  add(env.AUTOPILOT_REQUESTER_MEMBER);
  add(env.FLEET_ADDRESS);
  if (names.length === 0) {
    try { add(require('./lib/fleet-task.js').ownerAddress()); } catch { /* no identity: no dispatch rows are this seat's */ }
  }
  return names;
}

function putArgs(v) {
  const f = (x) => (x === null ? 'null' : String(x));
  return ['metrics', 'put', 'seat.tps', `main=${f(v.main)}`, `sub=${f(v.sub)}`, `dispatch=${f(v.dispatch)}`,
    `dispatch_uncounted=${v.dispatch_uncounted}`, `total=${v.total}`, `partial=${v.partial}`, '--window-s', String(WINDOW_S)];
}

let unknownSeen = false;
// -> 'ok' | 'throttled' | 'unknown' | 'skipped' | 'error'
function put(v, { bin = process.env.AUTOPILOT_FLEET_BIN || 'fleet', run = spawnSync } = {}) {
  if (unknownSeen) return 'skipped';
  const r = run(bin, putArgs(v), { encoding: 'utf8', timeout: 1000 });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (r.status === 0) return 'ok';
  if (/throttled/i.test(out)) return 'throttled';
  if (/unknown (sub)?command|unrecognized (sub)?command|no such (sub)?command/i.test(out)) { unknownSeen = true; return 'unknown'; }
  return 'error';
}

function main(argv, env) {
  const a = { file: null, print: false, now: null, sid: env.CLAUDE_CODE_SESSION_ID || null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--file') a.file = argv[++i];
    else if (argv[i] === '--print') a.print = true;
    else if (argv[i] === '--session-id') a.sid = argv[++i];
    else if (argv[i] === '--now') a.now = Number(argv[++i]);
  }
  const nowS = a.now !== null && Number.isFinite(a.now) ? a.now : Math.floor(Date.now() / 1000);
  let doc = null;
  try { doc = JSON.parse(fs.readFileSync(a.file, 'utf8')); } catch { /* absent or torn: stale */ }
  const dir = !env.AUTOPILOT_STATE_DIR && env.AUTOPILOT_LIVE_DIR ? env.AUTOPILOT_LIVE_DIR : stateDir(env);
  const disp = dispatchRate(readRows(ledgerFiles(dir, nowS)), seatNames(env), nowS, WINDOW_S, a.sid);
  const values = build(modRates(doc, nowS * 1000), disp);
  if (a.print) { process.stdout.write(`${JSON.stringify(values)}\n`); return 0; }
  put(values);
  process.stdout.write(`${JSON.stringify(values)}\n`); // the mod reads dispatch from this line to skip idle publishes
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2), process.env); } catch { process.exitCode = 0; }
}

module.exports = { modRates, dispatchRate, build, putArgs, put, main, ledgerFiles, MOD_STALE_MS };
