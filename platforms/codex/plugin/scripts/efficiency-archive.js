#!/usr/bin/env node
'use strict';

// efficiency-archive.js — 14-day aging mover for the efficiency-items table (items.tsv).
//
// Input: an efficiency directory holding items.tsv and archive/. items.tsv is the same
// 9-column TAB table efficiency-items-verify.js parses (no header; column 1 id, column 8
// status, column 9 acceptance text). Parsing is reused by require(), never copied.
//
// Column 9 carries two machine markers, written by hand or by --recur:
//   [verified:YYYY-MM-DD]   the date this item's fix was verified live
//   [recurred:YYYY-MM-DD#N] the item broke again on that date (N = which recurrence)
//
// Forward move (default run): a row is moved when ALL of
//   - column 8 status is exactly "done",
//   - the row carries a [verified:YYYY-MM-DD] marker (no marker -> never moves),
//   - now - verified >= 14 days, and
//   - no [recurred:...] marker is dated after the verified date.
// The row is appended verbatim to archive/<verified month YYYY-MM>.tsv (creating the
// file and the archive dir when missing) and deleted from items.tsv. Malformed rows
// (column count != 9) are kept in items.tsv and reported, never moved.
//
// Reverse move (--recur <id> --date <YYYY-MM-DD>): the row with that id is searched
// ONLY in archive/*.tsv; when found it is removed from that file, appended to items.tsv
// with column 8 set to "in-progress" and column 9 ending with [recurred:<date>#N] where
// N = the row's existing recurrence count + 1 (no new row is created). Unknown id ->
// exit 2 with the id on stderr.
//
// --dry-run prints one line per action that would happen and writes nothing.
// --now <ISO> overrides "now" (tests and back-filling); default Date.now().
//
// Usage:  node scripts/efficiency-archive.js <efficiency-dir> [--now <ISO>] [--dry-run]
//         node scripts/efficiency-archive.js <efficiency-dir> --recur <id> --date <YYYY-MM-DD> [--dry-run]
// Exit:   0 ok, 2 usage error or --recur id not found.
//
// Contract: Fleet-Task 01M9AA67ENP7NMNEPKBR3KFRZV; tests: scripts/efficiency-archive.test.js
// Mirror: platforms/codex/plugin/scripts/efficiency-archive.js (cp, byte-identical)

const fs = require('node:fs');
const path = require('node:path');
const { parseRows } = require('./efficiency-items-verify.js');

const AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const VERIFIED_RE = /\[verified:(\d{4}-\d{2}-\d{2})\]/g;
const RECURRED_RE = /\[recurred:(\d{4}-\d{2}-\d{2})#(\d+)\]/g;

/** Parse a YYYY-MM-DD date string to UTC midnight ms, or null when malformed. */
function parseDateMs(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return null;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Extract the markers of one acceptance column.
 * @param {string} text column 9
 * @returns {{ verified: string|null, recurred: { date: string, n: number }[] }}
 */
function readMarkers(text) {
  const t = String(text);
  let verified = null;
  VERIFIED_RE.lastIndex = 0;
  let m;
  while ((m = VERIFIED_RE.exec(t)) !== null) verified = m[1];
  const recurred = [];
  RECURRED_RE.lastIndex = 0;
  while ((m = RECURRED_RE.exec(t)) !== null) recurred.push({ date: m[1], n: Number(m[2]) });
  return { verified, recurred };
}

/**
 * Is this row eligible for the 14-day archive move?
 * @param {string[]} cols the 9 columns
 * @param {number} nowMs epoch ms of "now"
 * @returns {{ eligible: boolean, why?: string }} why names the blocking reason when not eligible
 */
function eligibility(cols, nowMs) {
  if (cols[7] !== 'done') return { eligible: false, why: 'status-not-done' };
  const { verified, recurred } = readMarkers(cols[8]);
  if (!verified) return { eligible: false, why: 'no-verified-marker' };
  const vMs = parseDateMs(verified);
  if (vMs === null) return { eligible: false, why: 'bad-verified-date' };
  if (nowMs - vMs < AGE_DAYS * DAY_MS) return { eligible: false, why: 'younger-than-14-days' };
  for (const r of recurred) {
    const rMs = parseDateMs(r.date);
    if (rMs !== null && rMs > vMs) return { eligible: false, why: 'recurred-after-verified' };
  }
  return { eligible: true };
}

function parseArgs(argv) {
  const opts = { dir: null, now: null, dryRun: false, recur: null, recurDate: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--now') opts.now = argv[++i];
    else if (a === '--recur' || a === '--date') {
      const v = argv[++i];
      if (v === undefined || v === '' || v.startsWith('-')) throw new Error(`${a} needs a value`);
      if (a === '--recur') opts.recur = v; else opts.recurDate = v;
    }
    else if (a.startsWith('-')) throw new Error(`unknown flag: ${a}`);
    else if (!opts.dir) opts.dir = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (opts.recur || opts.recurDate) {
    if (!opts.recur || !opts.recurDate) throw new Error('--recur needs both --recur <id> and --date <YYYY-MM-DD>');
    if (parseDateMs(opts.recurDate) === null) throw new Error(`--date must be YYYY-MM-DD, got: ${opts.recurDate}`);
  } else if (opts.recurDate) {
    throw new Error('--date only makes sense with --recur');
  }
  if (opts.now !== null && !Number.isFinite(Date.parse(opts.now))) {
    throw new Error(`--now must be a parseable ISO timestamp, got: ${opts.now}`);
  }
  if (!opts.dir) throw new Error('usage: node scripts/efficiency-archive.js <efficiency-dir> [--now <ISO>] [--dry-run] | --recur <id> --date <YYYY-MM-DD>');
  return opts;
}

function joinLines(lines) {
  return lines.map((l) => l.join('\t')).join('\n') + '\n';
}

/**
 * Forward pass: move eligible rows from items.tsv into archive/<YYYY-MM>.tsv.
 * @param {string} dir efficiency dir (holds items.tsv and archive/)
 * @param {{ nowMs?: number, dryRun?: boolean }} opts
 * @returns {{ moved: number, actions: string[] }} actions: one line per row moved/would move
 */
function archiveSweep(dir, opts = {}) {
  const itemsFile = path.join(dir, 'items.tsv');
  const archiveDir = path.join(dir, 'archive');
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const dryRun = opts.dryRun === true;
  if (!fs.existsSync(itemsFile)) throw new Error(`items.tsv not found in ${dir}`);
  const text = fs.readFileSync(itemsFile, 'utf8');
  const { rows, malformed } = parseRows(text);
  const actions = [];
  // Keep list as raw lines so malformed rows survive the rewrite verbatim.
  const rawLines = text.split('\n');
  const keepLines = [];
  const byMonth = new Map(); // YYYY-MM -> rows to append
  for (const row of rows) {
    const el = eligibility(row.cols, nowMs);
    if (el.eligible) {
      const { verified } = readMarkers(row.cols[8]);
      const month = verified.slice(0, 7);
      if (!byMonth.has(month)) byMonth.set(month, []);
      byMonth.get(month).push(row.cols);
      actions.push(`archive ${row.id} -> archive/${month}.tsv (verified ${verified}, >= ${AGE_DAYS} days)`);
    } else {
      keepLines.push(rawLines[row.line - 1]);
    }
  }
  // Malformed lines stay where they were: re-append them (order after kept rows does not matter).
  for (const m of malformed) {
    keepLines.push(rawLines[m.line - 1]);
    actions.push(`keep malformed line ${m.line} (${m.columns} columns)`);
  }
  if (!dryRun && byMonth.size > 0) {
    fs.mkdirSync(archiveDir, { recursive: true });
    for (const [month, cols] of byMonth) {
      const file = path.join(archiveDir, `${month}.tsv`);
      const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      const body = cols.map((c) => c.join('\t')).join('\n') + '\n';
      fs.writeFileSync(file, existing + sep + body, 'utf8');
    }
    fs.writeFileSync(itemsFile, keepLines.filter((l) => l.trim().length > 0).join('\n') + (keepLines.length > 0 ? '\n' : ''), 'utf8');
  }
  return { moved: byMonth.size ? [...byMonth.values()].reduce((n, a) => n + a.length, 0) : 0, actions };
}

/**
 * Reverse pass: find <id> in archive/*.tsv, move it back into items.tsv as in-progress
 * with a new [recurred:<date>#N] marker.
 * @param {string} dir efficiency dir
 * @param {{ id: string, date: string, dryRun?: boolean }} opts
 * @returns {{ actions: string[] }}
 */
function recurBack(dir, opts) {
  const itemsFile = path.join(dir, 'items.tsv');
  const archiveDir = path.join(dir, 'archive');
  const dryRun = opts.dryRun === true;
  if (!fs.existsSync(itemsFile)) throw new Error(`items.tsv not found in ${dir}`);
  if (!fs.existsSync(archiveDir)) throw new Error(`recur: ${opts.id} not found in ${archiveDir} (no archive dir)`);
  const archiveFiles = fs.readdirSync(archiveDir).filter((f) => f.endsWith('.tsv')).sort();
  let found = null; // { file, lines: string[][], index }
  for (const f of archiveFiles) {
    const file = path.join(archiveDir, f);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().length > 0);
    const index = lines.findIndex((l) => l.split('\t')[0] === opts.id);
    if (index !== -1) { found = { file, lines, index }; break; }
  }
  if (!found) {
    process.stderr.write(`recur: id ${opts.id} not found in any archive/*.tsv\n`);
    return { exitCode: 2, actions: [] };
  }
  const cols = found.lines[found.index].split('\t');
  const existing = readMarkers(cols[8]).recurred;
  const n = existing.reduce((max, r) => Math.max(max, r.n), 0) + 1;
  cols[7] = 'in-progress';
  cols[8] = `${cols[8]} [recurred:${opts.date}#${n}]`;
  const actions = [`recur ${opts.id} <- ${path.relative(dir, found.file)} -> items.tsv (in-progress, [recurred:${opts.date}#${n}])`];
  if (!dryRun) {
    found.lines.splice(found.index, 1);
    const body = found.lines.length > 0 ? found.lines.join('\n') + '\n' : '';
    fs.writeFileSync(found.file, body, 'utf8');
    // Append safely even when items.tsv lacks a trailing newline.
    const existingItems = fs.readFileSync(itemsFile, 'utf8');
    const sep = existingItems.length > 0 && !existingItems.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(itemsFile, sep + joinLines([cols]), 'utf8');
  }
  return { exitCode: 0, actions };
}

function main(argv) {
  const opts = parseArgs(argv);
  const nowMs = opts.now !== null ? Date.parse(opts.now) : Date.now();
  if (opts.recur) {
    const res = recurBack(opts.dir, { id: opts.recur, date: opts.recurDate, dryRun: opts.dryRun });
    for (const a of res.actions) process.stdout.write(a + '\n');
    return res.exitCode;
  }
  const res = archiveSweep(opts.dir, { nowMs, dryRun: opts.dryRun });
  for (const a of res.actions) process.stdout.write(a + '\n');
  process.stdout.write(`moved ${res.moved}\n`);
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

module.exports = { parseArgs, readMarkers, eligibility, archiveSweep, recurBack, AGE_DAYS };