#!/usr/bin/env node
'use strict';

// efficiency-metrics.js — weekly five-number row for the efficiency metrics table (metrics.tsv).
//
// Input: a metrics.tsv whose header already exists (created elsewhere; this script never
// rewrites the header when it is present):
//   week_of\ttrain_switch_fail_rate\tctl_courier_restarts_per_day\tpm_wakes_per_hour\tunknown_state_blocks\tverified_defects
// week_of is a Monday UTC date (YYYY-MM-DD); one row per week. A run with the same
// week_of overwrites that row; a different week_of appends. --dry-run prints the row
// and writes nothing. Numbers only (or the literal "unknown") ever reach the table:
// host names, addresses and account names are never written.
//
// Five readers, one function each, each a single hard-coded read-only spawnSync command
// (60 s timeout). A reader returns a number, or { unknown: true, missing: "<what is
// missing>" }; anything unreadable degrades to unknown and prints
// "missing <column>: <reason>" on stderr. No estimation, no interpolation.
// Readers are injectable via main(argv, { readers }) for tests; the default set runs
// the real fleet commands below. Which commands were tried is recorded per reader.
//
// Usage:  node scripts/efficiency-metrics.js <metrics.tsv> --week-of <YYYY-MM-DD Monday UTC> [--pm-root <dir>] [--dry-run]
// Exit:   0 ok (unknowns are not failures), 2 usage error.
//
// Contract: Fleet-Task 01M9AA67ENP7NMNEPKBR3KFRZV; tests: scripts/efficiency-metrics.test.js
// Mirror: platforms/codex/plugin/scripts/efficiency-metrics.js (cp, byte-identical)

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const COLUMNS = ['week_of', 'train_switch_fail_rate', 'ctl_courier_restarts_per_day', 'pm_wakes_per_hour', 'unknown_state_blocks', 'verified_defects'];
const READER_COLUMNS = COLUMNS.slice(1);
const TIMEOUT_MS = 60_000;
// A week of user journal is tens of MB (25 MB for fleet-courier on one host, 2026-12-12);
// spawnSync's 1 MB default kills the child with ENOBUFS and the count silently drops.
const MAX_BUFFER = 1024 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONDAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Run one read-only command. Never throws; returns { stdout, stderr, status }. */
function runReadonly(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER });
    if (r.error) return { stdout: '', stderr: `${cmd}: ${r.error.code || r.error.message}`, status: 1 };
    return { stdout: r.stdout || '', stderr: r.stderr || '', status: r.status === null ? 1 : r.status };
  } catch (err) {
    return { stdout: '', stderr: String(err && err.message ? err.message : err), status: 1 };
  }
}

/** Slice the JSON object out of output that may carry warnings before/after it. */
function sliceJson(text) {
  const first = String(text).indexOf('{');
  const last = String(text).lastIndexOf('}');
  if (first === -1 || last <= first) return null;
  try { return JSON.parse(String(text).slice(first, last + 1)); } catch { return null; }
}

/** Round to at most 4 decimals and drop trailing zeros; never emits exponent form. */
function formatNumber(n) {
  if (!Number.isFinite(n)) return 'unknown';
  const s = Number(n.toFixed(4)).toString();
  return s.includes('e') ? String(Number(n.toFixed(4))) : s;
}

// ---- readers ---------------------------------------------------------------
// Each reader: () => number | { unknown: true, missing: string }.
// Commands explored (fleet --help and subcommand --help, 2026-12-12) are named in the
// comment so a later round knows what was tried before declaring a column unknown.

// Window and algorithms follow pm repo scripts/efficiency-status.sh (commit 2dcd99e7)
// lines 59-89 verbatim: the last WINDOW_DAYS days counted back from now. The journal
// and the jsonl live only on the control host; elsewhere a source reads empty or fails
// and the column is unknown with the missing source printed.
const WINDOW_DAYS = 7;

/** efficiency-status.sh L63-64: fail = rollback_ok + rollback_failed, ok = "shipped: done". */
function trainFailFromJournal(text) {
  if (!String(text).trim()) return { unknown: true, missing: '讀不到 fleet-rollout-train 的 user journal' };
  const lines = String(text).split('\n');
  const ok = lines.filter((l) => l.includes('shipped: done')).length;
  const bad = lines.filter((l) => /stop: rollback_(ok|failed)/.test(l)).length;
  if (ok + bad === 0) return { unknown: true, missing: `fleet-rollout-train journal has no shipped/rollback in ${WINDOW_DAYS}d` };
  return bad / (ok + bad);
}

/**
 * train_switch_fail_rate — rollback / (shipped + rollback) over the window.
 * Source: journalctl --user -u fleet-rollout-train --since "7 days ago" --no-pager.
 */
function readTrainSwitchFailRate() {
  const r = runReadonly('journalctl', ['--user', '-u', 'fleet-rollout-train', '--since', `${WINDOW_DAYS} days ago`, '--no-pager']);
  return trainFailFromJournal(r.status === 0 ? r.stdout : '');
}

/** efficiency-status.sh L68-70: count of "systemd…: Started fleet-courier.service" lines / days. */
function courierRestartsFromJournal(text, readable) {
  if (!readable) return { unknown: true, missing: '讀不到 fleet-courier 的 user journal' };
  const starts = String(text).split('\n').filter((l) => /systemd.*: Started fleet-courier\.service/.test(l)).length;
  return starts / WINDOW_DAYS;
}

/**
 * ctl_courier_restarts_per_day — courier unit start events per day over the window.
 * Source: journalctl --user -u fleet-courier --since "7 days ago" --no-pager; the unit
 * counts as readable when journalctl --user -u fleet-courier -n1 exits 0 (as L69).
 */
function readCtlCourierRestartsPerDay() {
  const probe = runReadonly('journalctl', ['--user', '-u', 'fleet-courier', '-n1', '--no-pager']);
  const r = runReadonly('journalctl', ['--user', '-u', 'fleet-courier', '--since', `${WINDOW_DAYS} days ago`, '--no-pager']);
  return courierRestartsFromJournal(r.stdout, probe.status === 0 && r.status === 0);
}

/**
 * pm_wakes_per_hour — PM seat wakes per hour over the last week.
 * Source: `fleet pm wakes --hours 168 --json` (read-only, no hub; the courier's inbox
 * ledger). woken / hours. Only the courier that hosts the PM seat has its ledger: on
 * any other courier every counter is 0, which is "not readable here", never 0 wakes.
 */
function pmWakesFromJson(obj) {
  if (!obj || typeof obj.woken !== 'number' || typeof obj.hours !== 'number' || obj.hours <= 0) {
    return { unknown: true, missing: 'fleet pm wakes JSON lacks woken/hours' };
  }
  const seen = obj.woken + (Number(obj.held) || 0) + (Number(obj.unbound) || 0);
  if (seen === 0) return { unknown: true, missing: 'fleet pm wakes ledger is empty (run on the courier that hosts the PM seat)' };
  return obj.woken / obj.hours;
}

function readPmWakesPerHour() {
  const r = runReadonly('fleet', ['pm', 'wakes', '--hours', '168', '--json']);
  if (r.status !== 0) return { unknown: true, missing: `fleet pm wakes exited ${r.status}: ${r.stderr.trim().split('\n')[0] || 'no output'}` };
  return pmWakesFromJson(sliceJson(r.stdout));
}

/** efficiency-status.sh L77-84: event=unknown_stop rows whose ts is inside the window. */
function unknownStopsFromJsonl(text, nowMs) {
  const cutMs = nowMs - WINDOW_DAYS * DAY_MS;
  let n = 0;
  for (const line of String(text).split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e && e.event === 'unknown_stop' && Date.parse(e.ts) >= cutMs) n += 1;
  }
  return n;
}

/**
 * unknown_state_blocks — unknown_stop gate events over the window.
 * Source: <pm-root>/log/unknown-stop.jsonl (pm-root: --pm-root, default cwd).
 */
let PM_ROOT = process.cwd();
function readUnknownStateBlocks() {
  const p = require('node:path').join(PM_ROOT, 'log', 'unknown-stop.jsonl');
  let text;
  try { text = fs.readFileSync(p, 'utf8'); } catch { return { unknown: true, missing: 'log/unknown-stop.jsonl 讀不到（--pm-root 指 pm repo，只在控制主機）' }; }
  return unknownStopsFromJsonl(text, Date.now());
}

/** verified_defects — efficiency-status.sh L89: no machine source exists. */
function readVerifiedDefects() {
  return { unknown: true, missing: '機隊沒有「驗證屬實的缺陷」的紀錄檔或指令' };
}

const DEFAULT_READERS = {
  train_switch_fail_rate: readTrainSwitchFailRate,
  ctl_courier_restarts_per_day: readCtlCourierRestartsPerDay,
  pm_wakes_per_hour: readPmWakesPerHour,
  unknown_state_blocks: readUnknownStateBlocks,
  verified_defects: readVerifiedDefects,
};

// ---- table handling ---------------------------------------------------------

/** Validate the week_of argument: must be a real YYYY-MM-DD that is a Monday (UTC). */
function validateWeekOf(s) {
  if (!MONDAY_RE.test(String(s))) return `week_of must be YYYY-MM-DD, got: ${s}`;
  const ms = Date.parse(`${s}T00:00:00Z`);
  if (!Number.isFinite(ms)) return `week_of is not a real date: ${s}`;
  if (new Date(ms).getUTCDay() !== 1) return `week_of must be a Monday UTC date, ${s} is a ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(ms).getUTCDay()]}`;
  return null;
}

/**
 * Build one row: run every reader, format, and report missing reasons on stderr.
 * @param {{ [col: string]: () => (number | { unknown: true, missing: string }) }} readers
 * @param {string} weekOf
 * @param {(line: string) => void} [report] stderr sink (default process.stderr.write)
 * @returns {string[]} the six cell values
 */
function buildRow(readers, weekOf, report = (s) => process.stderr.write(s)) {
  const cells = [weekOf];
  for (const col of READER_COLUMNS) {
    let value;
    try {
      value = readers[col]();
    } catch (err) {
      value = { unknown: true, missing: String(err && err.message ? err.message : err) };
    }
    if (value && typeof value === 'object' && value.unknown === true) {
      cells.push('unknown');
      report(`missing ${col}: ${value.missing || 'unreadable'}\n`);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      cells.push(formatNumber(value));
    } else {
      cells.push('unknown');
      report(`missing ${col}: reader returned neither a number nor an unknown marker\n`);
    }
  }
  return cells;
}

/**
 * Write (or overwrite) the row for weekOf in metrics.tsv. Header is written only when
 * the file is new or lacks it; an existing row with the same week_of is replaced.
 * @returns {{ row: string[], action: string }} action: "overwrite" | "append"
 */
function writeRow(file, row, dryRun) {
  const line = row.join('\t');
  if (dryRun) return { row, action: 'dry-run' };
  let text = '';
  if (fs.existsSync(file)) text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  const hadHeader = lines.length > 0 && lines[0] === COLUMNS.join('\t');
  const body = hadHeader ? lines.slice(1) : lines.slice();
  const idx = body.findIndex((l) => l.split('\t')[0] === row[0]);
  let action;
  if (idx !== -1) { body[idx] = line; action = 'overwrite'; }
  else { body.push(line); action = 'append'; }
  const header = hadHeader ? lines[0] : COLUMNS.join('\t');
  fs.writeFileSync(file, [header, ...body].join('\n') + '\n', 'utf8');
  return { row, action };
}

function parseArgs(argv) {
  const opts = { file: null, weekOf: null, dryRun: false, pmRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--week-of') opts.weekOf = argv[++i];
    else if (a === '--pm-root') {
      const v = argv[++i];
      if (v === undefined || v === '' || v.startsWith('-')) throw new Error('--pm-root needs a value');
      opts.pmRoot = v;
    }
    else if (a.startsWith('-')) throw new Error(`unknown flag: ${a}`);
    else if (!opts.file) opts.file = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!opts.file) throw new Error('usage: node scripts/efficiency-metrics.js <metrics.tsv> --week-of <YYYY-MM-DD Monday UTC> [--pm-root <dir>] [--dry-run]');
  if (!opts.weekOf) throw new Error('--week-of <YYYY-MM-DD Monday UTC> is required');
  return opts;
}

/**
 * CLI entry. `opts.readers` injects fake readers (tests); default is the real fleet set.
 * Usage errors (bad flags, non-Monday week_of) return 2 with the message on stderr,
 * matching the script's require.main wrapper, so in-process callers see the same code.
 * @param {string[]} argv arguments after the node script path
 * @param {{ readers?: object }} [opts]
 * @returns {number} exit code
 */
function main(argv, opts = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
    const weekError = validateWeekOf(parsed.weekOf);
    if (weekError) throw new Error(weekError);
  } catch (err) {
    console.error(err.message || String(err));
    return 2;
  }
  if (parsed.pmRoot) PM_ROOT = parsed.pmRoot;
  const readers = opts.readers && typeof opts.readers === 'object' ? opts.readers : DEFAULT_READERS;
  for (const col of READER_COLUMNS) {
    if (typeof readers[col] !== 'function') throw new Error(`missing reader for column: ${col}`);
  }
  const row = buildRow(readers, parsed.weekOf);
  const res = writeRow(parsed.file, row, parsed.dryRun);
  process.stdout.write(`${res.row.join('\t')}\n`);
  if (!parsed.dryRun) process.stdout.write(`${res.action} ${parsed.file} week_of=${parsed.weekOf}\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message || String(err));
    process.exitCode = 2;
  }
}

module.exports = { runReadonly, trainFailFromJournal, courierRestartsFromJournal, unknownStopsFromJsonl, WINDOW_DAYS, pmWakesFromJson, main, parseArgs, validateWeekOf, buildRow, writeRow, formatNumber, DEFAULT_READERS, COLUMNS, READER_COLUMNS };