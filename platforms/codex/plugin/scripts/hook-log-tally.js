#!/usr/bin/env node
'use strict';
// hook-log-tally.js — 14-day outcome tally over hooks/_shared/hook-log.js decisions (hook-log.jsonl).
// Fleet-Task 01M9SR08N7NMYB1CH2H962ZBD8 (depth0-P): gives the PM the per-rule hit / warn / block /
// override / appeal counts behind a warn→block ruling, so a ruling reads measured rates, not vibes.
//
// Read-only: never writes the log, never runs a hook, no network. Node >= 20.10, built-ins only.
//
// Input: one JSONL row per guard decision (schema owned by hooks/_shared/hook-log.js):
//   {hook, rule, decision: allow|warn|block|would_block, intercepted, outcome?, ..., at}
//   outcome ∈ hit|warn|block|override|appeal is OPTIONAL (hooks/_shared/hook-log.js OUTCOMES): a row
//   without it counts under "none" — rows predating the field stay visible instead of silently
//   vanishing from the window. Rows that are not an object, or carry no hook/rule/at, are skipped
//   (a torn line must never fail the tally); blank lines are skipped silently.
//
// Window: the last 14 days ending at --now (ISO timestamp, default Date.now(); invalid value ⇒ exit 2).
// A row's `at` must be a parseable timestamp; unparseable timestamps are skipped with the bad-line
// count. Rows newer than --now (clock skew) are skipped like out-of-window rows.
//
// Usage: node scripts/hook-log-tally.js [--file <path>] [--days N] [--now <ISO>] [--json] [--hook <name>]
//   --file  read this JSONL file instead of the default log path (logPath(): AUTOPILOT_HOOK_LOG,
//           else ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/hook-log.jsonl; AUTOPILOT_HOOK_LOG=off
//           disables ⇒ the default is absent and an explicit --file is required, exit 2 otherwise).
//   --days  window length in days (positive integer; default 14 — the ticket's window).
//   --now   end of the window, ISO timestamp (default now; test hook).
//   --json  machine output {window_days, from, to, file, rows, skipped, counts:[{hook, rule, outcome, n}]}
//           instead of the text table; counts sorted hook, rule, outcome.
//   --hook  keep only rows of this hook id (repeatable).
// Leak-proof by construction (same rule as scripts/gate-block-stats.js): every emitted hook/rule/outcome
// label passes ^[A-Za-z0-9._:-]{1,64}$ (rule ids carry ":" and "-" from bash-launch-guard:<rule>);
// anything else becomes "unknown", and no reason text, session id, recipient or digest reaches
// stdout or stderr — stderr carries only counts.
//
// Exit: 0 ok (an empty window is a zero tally, not an error); 2 usage error (unknown flag, bad
//       --days/--now/--hook value, default log disabled and no --file, --file missing/unreadable).
// Tests: scripts/hook-log-tally.test.js
const fs = require('fs');
const path = require('path');
const { logPath } = require('../hooks/_shared/hook-log');

const DAY_MS = 86400000;
const DEFAULT_DAYS = 14;
const LABEL_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const OUTCOME_ORDER = ['hit', 'warn', 'block', 'override', 'appeal', 'none'];
const UNKNOWN = 'unknown';

function usage() {
  process.stderr.write('usage: node scripts/hook-log-tally.js [--file <path>] [--days N] [--now <ISO>] [--json] [--hook <name>]\n');
}

function parseArgs(argv) {
  const opts = { file: null, days: DEFAULT_DAYS, now: null, json: false, hooks: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--file') { opts.file = argv[++i]; if (!opts.file) throw new Error('--file needs a path'); }
    else if (a === '--days') { opts.days = Number(argv[++i]); }
    else if (a === '--now') { opts.now = argv[++i]; }
    else if (a === '--json') { opts.json = true; }
    else if (a === '--hook') { opts.hooks.push(argv[++i]); }
    else if (a === '-h' || a === '--help') { usage(); process.exit(0); }
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isSafeInteger(opts.days) || opts.days < 1) throw new Error('--days must be a positive integer');
  let now = Date.now();
  if (opts.now !== null) {
    now = Date.parse(opts.now);
    if (!Number.isFinite(now)) throw new Error('--now must be an ISO timestamp');
  }
  for (const h of opts.hooks) {
    if (!LABEL_RE.test(h)) throw new Error(`invalid --hook value: ${h}`);
  }
  return { ...opts, now };
}

function label(v) {
  return typeof v === 'string' && LABEL_RE.test(v) ? v : UNKNOWN;
}

// outcome: vocabulary first (even out of order), then "none" for rows predating the field,
// then anything unrecognised as "unknown" (a label, so a foreign value stays visible but never
// launders free text).
function outcomeOf(v) {
  if (v === undefined || v === null || v === '') return 'none';
  if (OUTCOME_ORDER.includes(v)) return v;
  return label(v);
}

function tally(rows, { days, now }) {
  const from = now - days * DAY_MS;
  const counts = new Map(); // "hook\u0000rule\u0000outcome" -> n
  let skipped = 0;
  let kept = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) { skipped += 1; continue; }
    if (typeof row.hook !== 'string' || typeof row.rule !== 'string' || typeof row.at !== 'string') { skipped += 1; continue; }
    const at = Date.parse(row.at);
    if (!Number.isFinite(at)) { skipped += 1; continue; }
    if (at < from || at > now) { skipped += 1; continue; } // outside the window (incl. clock skew ahead of now)
    const key = `${label(row.hook)}\u0000${label(row.rule)}\u0000${outcomeOf(row.outcome)}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    kept += 1;
  }
  const list = [...counts.entries()].map(([key, n]) => {
    const [hook, rule, outcome] = key.split('\u0000');
    return { hook, rule, outcome, n };
  });
  list.sort((a, b) => a.hook.localeCompare(b.hook) || a.rule.localeCompare(b.rule)
    || OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome)
    || a.outcome.localeCompare(b.outcome));
  return { from, kept, skipped, counts: list };
}

function readRows(file) {
  const text = fs.readFileSync(file, 'utf8');
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { rows.push(null); } // null = torn line, counted by tally()
  }
  return rows;
}

function renderText(result, opts) {
  const iso = (ms) => new Date(ms).toISOString();
  const lines = [
    `# hook-log tally ${iso(result.from)} .. ${iso(opts.now)} (${opts.days}d, ${result.kept} rows, ${result.skipped} skipped)`,
    '',
    '| hook | rule | outcome | n |',
    '|---|---|---|---|',
  ];
  for (const c of result.counts) lines.push(`| ${c.hook} | ${c.rule} | ${c.outcome} | ${c.n} |`);
  if (!result.counts.length) lines.push('| - | - | - | 0 |');
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { usage(); process.stderr.write(`${err.message}\n`); return 2; }
  const file = opts.file || logPath();
  if (!file) { usage(); process.stderr.write('hook-log-tally: the default log is disabled (AUTOPILOT_HOOK_LOG=off); pass --file <path>\n'); return 2; }
  let rows;
  try { rows = readRows(file); } catch { process.stderr.write(`hook-log-tally: cannot read ${'the log file'}\n`); return 2; }
  if (opts.hooks.length) {
    const keep = new Set(opts.hooks);
    rows = rows.filter((r) => r && typeof r === 'object' && keep.has(r.hook));
  }
  const result = tally(rows, opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({
      window_days: opts.days,
      from: new Date(result.from).toISOString(),
      to: new Date(opts.now).toISOString(),
      file,
      rows: result.kept,
      skipped: result.skipped,
      counts: result.counts,
    }, null, 2)}\n`);
  } else {
    process.stdout.write(renderText(result, opts));
  }
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { tally, label, outcomeOf, parseArgs, DEFAULT_DAYS, OUTCOME_ORDER };