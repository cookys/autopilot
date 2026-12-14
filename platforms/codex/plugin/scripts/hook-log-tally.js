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
//   --now   end of the window, ISO timestamp (default now; test hook). Anchored ISO 8601: date,
//           or date + time ([Tt ]HH:MM[:SS[.fraction]]) with an optional Z or ±HH:MM zone nested
//           inside the time. A bare date with a zone ("2026-12-14Z"), a zone NAME or any
//           other trailing text ("2026-12-14 00:00:00 PST") is a usage error (exit 2), never a
//           silently reinterpreted local-time window.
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
const { logPath, OUTCOMES } = require('../hooks/_shared/hook-log');

const DAY_MS = 86400000;
const DEFAULT_DAYS = 14;
const LABEL_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const UNKNOWN = 'unknown';
// Complete ISO 8601 grammar for --now: date, then EITHER no time at all OR [Tt ]HH:MM[:SS[.fraction]]
// with an optional zone nested inside that time group. The separator is the literal [Tt ] character
// set only — a tab or newline is NOT a separator even though Node parses them (exit 2 instead). The
// zone is NOT a top-level alternative: a bare date followed by a zone ("2026-12-14Z") is a usage
// error (exit 2), and the separator demands HH:MM after it, never a lone [Tt]. Anchored end to end
// so nothing can trail the timestamp — Node parses free-form input like "2026-12-14 00:00:00 PST"
// and would silently shift the window, while the documented contract is exit 2 on an invalid
// timestamp. A fraction is accepted only with seconds (Node's "HH:MM:SS.fff" needs them).
const NOW_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/;
// Single vocabulary (hooks/_shared/hook-log.js OUTCOMES) decides what is a known outcome; "none"
// (absent value) sorts last, "unknown" (foreign value) after it.
const OUTCOME_ORDER = [...OUTCOMES, 'none', UNKNOWN];

function usage() {
  process.stderr.write('usage: node scripts/hook-log-tally.js [--file <path>] [--days N] [--now <ISO>] [--json] [--hook <name>]\n');
}

function parseArgs(argv) {
  const opts = { file: null, days: DEFAULT_DAYS, now: null, json: false, hooks: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    // value() advances the shared index; it must be called exactly once per flag.
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('-')) throw new Error(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (a === '--file') {
      // An explicit but empty/whitespace --file is a usage error (exit 2), NOT a silent fallback
      // to the default log: reporting unrelated data instead of the asked-for file is worse.
      const v = value();
      if (!v.trim()) throw new Error('--file needs a path');
      opts.file = v;
    }
    else if (a === '--days') { opts.days = Number(value()); }
    else if (a === '--now') { opts.now = value(); }
    else if (a === '--json') { opts.json = true; }
    else if (a === '--hook') { opts.hooks.push(value()); }
    else if (a === '-h' || a === '--help') { usage(); process.exit(0); }
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isSafeInteger(opts.days) || opts.days < 1) throw new Error('--days must be a positive integer');
  let now = Date.now();
  if (opts.now !== null) {
    // The whole string must match the ISO grammar (NOW_RE, anchored): a bare prefix match lets
    // "2026-12-14 00:00:00 PST" through, and Node parses it as local time — a silently shifted
    // window instead of the documented exit 2.
    if (!NOW_RE.test(opts.now)) throw new Error('--now must be an ISO timestamp');
    // Calendar validation BEFORE Date.parse: parse normalizes 2026-02-30 to Mar 2, silently
    // shifting the window although the documented contract is exit 2 on an invalid timestamp.
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(opts.now);
    if (!m) throw new Error('--now must be an ISO timestamp');
    const [, y, mo, d, h = '0', mi = '0', s = '0'] = m;
    const daysInMonth = [31, ((Number(y) % 4 === 0 && Number(y) % 100 !== 0) || Number(y) % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(mo) - 1];
    if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || d === undefined || daysInMonth === undefined || Number(d) > daysInMonth
      || Number(h) > 24 || Number(mi) > 59 || Number(s) > 60) {
      throw new Error('--now must be an ISO timestamp');
    }
    now = Date.parse(opts.now);
    if (!Number.isFinite(now)) throw new Error('--now must be an ISO timestamp');
  }
  for (const h of opts.hooks) {
    if (!LABEL_RE.test(h)) throw new Error(`invalid --hook value: ${h}`);
  }
  // Validate the computed window: --days 200000000 passes the integer check but the start date
  // falls outside the Date range (toISOString throws "Invalid time value" downstream) — refuse an
  // unrepresentable window here, with the rest of the argument errors (exit 2).
  if (!Number.isFinite(now - opts.days * DAY_MS) || !Number.isFinite(new Date(now - opts.days * DAY_MS).getTime())) {
    throw new Error('--days is too large for the window');
  }
  return { ...opts, now };
}

function label(v) {
  return typeof v === 'string' && LABEL_RE.test(v) ? v : UNKNOWN;
}

// outcome: "none" only for absent values (undefined/null/''), the shared OUTCOMES set decides
// vocabulary, anything else becomes "unknown" — a foreign value that happens to be label-safe
// (e.g. "maybe") must not pass through verbatim, contradicting the documented unknown bucket.
function outcomeOf(v) {
  if (v === undefined || v === null || v === '') return 'none';
  if (OUTCOMES.has(v)) return v;
  return UNKNOWN;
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
  // Unassignable rows are counted before the --hook filter can drop them: the skipped count must
  // not depend on whether --hook was passed. That covers torn lines (readRows pushes null) AND
  // objects without a string hook — `keep.has(r.hook)` is false for every filter value, so such a
  // row disappears before tally() could count it (filtered-malformed-count). Rows with a string
  // hook but bad rule/at stay assignable: the filter keeps them when the hook matches and
  // tally() counts the skip there.
  let malformedBeforeFilter = 0;
  if (opts.hooks.length) {
    const keep = new Set(opts.hooks);
    for (const r of rows) {
      if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.hook !== 'string') malformedBeforeFilter += 1;
    }
    rows = rows.filter((r) => r && typeof r === 'object' && keep.has(r.hook));
  }
  const result = tally(rows, opts);
  result.skipped += malformedBeforeFilter;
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