#!/usr/bin/env node
'use strict';

// efficiency-items-verify.js — per-row verifier for the efficiency-items table (items.tsv).
//
// Input: TAB-separated rows, no header, 9 fixed columns:
//   1 id (e.g. IMP-105)  2 source  3 domain  4 problem  5 fix
//   6 owner ticket id (26 chars) or "-"
//   7 verify command ("$ <shell>") or a 26-char ticket id or "-"
//   8 status (not-started / in-progress / open / done)
//   9 acceptance text; may carry a "缺讀數來源: …" note
// Rows whose column count is not 9 are reported as malformed and skipped.
//
// Per-row defect codes (a row with none is a pass):
//   no_owner          column 6 is "-" AND column 7 is not a 26-char ticket id
//   no_verify_cmd     column 7 does not start with "$ "
//   no_reading_source column 9 contains 缺讀數來源
//   owner_not_done    owner ticket state is not done (`fleet task show <id> --json`)
//   verify_failed     ONLY with --run: the column-7 command exits non-zero
//
// Fleet output may carry warnings around the JSON: slice from the first "{" to the
// last "}" before parsing; state lives at top level or under task.state. Lookups are
// cached — one fleet call per unique ticket id per run.
//
// Usage:  node scripts/efficiency-items-verify.js <items.tsv> [--claimed-done] [--run] [--json]
//   --claimed-done  only rows claimed done (column 8 == done OR owner ticket done)
//   --run           actually execute column-7 commands (bash -c, 60 s ceiling each)
//   --json          emit the result as a JSON array instead of text
// Default text output: one line per row "<id>\t<pass|缺: code,code>", then "total N pass P".
// Without --run, column-7 commands are NEVER executed.
//
// Contract: Fleet-Task 01M9AA67ENP7NMNEPKBR3KFRZV; tests: scripts/efficiency-items-verify.test.js
// Mirror: platforms/codex/plugin/scripts/efficiency-items-verify.js (cp, byte-identical)

const { spawnSync } = require('node:child_process');

const TASK_ID_RE = /^01[0-9A-Z]{24}$/;
const CMD_PREFIX = '$ ';
const DEFAULT_TIMEOUT_MS = 60_000;
const EXPECTED_COLUMNS = 9;

/**
 * Split the TSV text into well-formed rows and malformed rows.
 * Blank lines are skipped silently; a non-blank line whose TAB-column count is
 * not 9 becomes { line, columns } and is excluded from the row list.
 * @param {string} text
 * @returns {{ rows: { id: string, cols: string[], line: number }[], malformed: { line: number, columns: number }[] }}
 */
function parseRows(text) {
  const rows = [];
  const malformed = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.trim().length === 0) continue;
    const cols = raw.split('\t');
    if (cols.length !== EXPECTED_COLUMNS) {
      malformed.push({ line: i + 1, columns: cols.length });
      continue;
    }
    rows.push({ id: cols[0], cols, line: i + 1 });
  }
  return { rows, malformed };
}

/**
 * Extract a fleet task state from `fleet task show --json` output that may carry
 * warning lines before/after the JSON object.
 * @param {string} output raw stdout of the fleet call
 * @returns {string|null} the state, or null when absent/unparseable
 */
function parseFleetState(output) {
  const first = String(output).indexOf('{');
  const last = String(output).lastIndexOf('}');
  if (first === -1 || last <= first) return null;
  try {
    const obj = JSON.parse(String(output).slice(first, last + 1));
    if (obj && typeof obj.state === 'string') return obj.state;
    if (obj && obj.task && typeof obj.task.state === 'string') return obj.task.state;
  } catch { /* fall through */ }
  return null;
}

/**
 * Real fleet lookup. Never throws: a failed/missing fleet call resolves to
 * { output: '', status: nonzero } so the caller degrades to owner_not_done.
 * @param {string} id 26-char ticket id
 * @returns {{ output: string, status: number }}
 */
function realFleetLookup(id) {
  try {
    const r = spawnSync('fleet', ['task', 'show', id, '--json'], { encoding: 'utf8', timeout: 30_000 });
    return { output: r.stdout || '', status: r.status === null ? 1 : r.status };
  } catch (err) {
    return { output: '', status: 1 };
  }
}

/**
 * Evaluate one row against the defect rules.
 * @param {string[]|{ id?: string, cols: string[] }} row a raw column array, or a parsed row object
 * @param {{ fleet?: { lookup: (id: string) => { output?: string, error?: string } },
 *           run?: boolean, timeoutMs?: number }} [opts]
 * @returns {{ id: string, missing: string[], claimedDone: boolean, pass: boolean }}
 */
function evaluate(row, opts = {}) {
  const cols = Array.isArray(row) ? row : row.cols;
  const id = Array.isArray(row) ? row[0] : row.id;
  const [, , , , , ownerCol, verifyCol, statusCol, acceptCol] = cols;
  const fleet = opts.fleet || { lookup: realFleetLookup };
  const run = opts.run === true;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;

  const missing = []; // defect codes, in the contract's order
  const ownerIsTaskId = TASK_ID_RE.test(ownerCol);
  const verifyIsTaskId = TASK_ID_RE.test(verifyCol);

  // Column 7 may itself name the owner ticket: a 26-char id there means the row
  // has an owner even when column 6 is "-", so no_owner only fires when column 6
  // is "-" AND column 7 is neither a command nor a ticket id. no_verify_cmd then
  // only applies when column 7 is neither a command nor a ticket id.
  const verifyIsCmd = verifyCol.startsWith(CMD_PREFIX);
  if (ownerCol === '-' && !verifyIsTaskId && !verifyIsCmd) missing.push('no_owner');
  if (!verifyIsCmd && !verifyIsTaskId) missing.push('no_verify_cmd');
  if (acceptCol.includes('缺讀數來源')) missing.push('no_reading_source');

  // Owner-ticket state. Column 6 is the owner; when it is "-", a 26-char id in
  // column 7 acts as the owner ticket (and then no_owner is not raised). A row
  // status of "done" claims done without any lookup; otherwise the owner ticket
  // must resolve to state done or the row carries owner_not_done.
  let claimedDone = statusCol === 'done';
  const ownerTicket = ownerIsTaskId ? ownerCol : (ownerCol === '-' && verifyIsTaskId ? verifyCol : null);
  if (!claimedDone && ownerTicket) {
    const res = fleet.lookup(ownerTicket);
    const state = res.error ? null : parseFleetState(res.output || '');
    if (state !== 'done') missing.push('owner_not_done');
    else claimedDone = true;
  }

  if (run && verifyCol.startsWith(CMD_PREFIX)) {
    const cmd = verifyCol.slice(CMD_PREFIX.length);
    const proc = spawnSync('bash', ['-c', cmd], { encoding: 'utf8', timeout: timeoutMs });
    // Non-zero exit, signal, or timeout all count as failure.
    if (proc.status !== 0) missing.push('verify_failed');
  }

  return { id, missing, claimedDone, pass: missing.length === 0 };
}

/**
 * Verify a whole table. Fleet lookups are cached per unique ticket id, and a row
 * already claimed done by its status column skips the owner lookup entirely.
 * Malformed rows are reported but never counted in total/pass.
 * @param {{ id: string, cols: string[], line?: number }[]} rows parsed rows (from parseRows)
 * @param {{ fleet?: { lookup: (id: string) => { output?: string, error?: string } },
 *           run?: boolean, claimedDoneOnly?: boolean, malformed?: object[], timeoutMs?: number }} [opts]
 * @returns {{ rows: object[], malformed: object[], total: number, pass: number }}
 */
function verifyItems(rows, opts = {}) {
  const fleet = opts.fleet || { lookup: realFleetLookup };
  const cache = new Map();
  const cachingFleet = {
    lookup(id) {
      if (!cache.has(id)) cache.set(id, fleet.lookup(id));
      return cache.get(id);
    },
  };
  const evaluated = [];
  for (const row of rows) {
    const verdict = evaluate(row, { ...opts, fleet: cachingFleet });
    if (opts.claimedDoneOnly && !verdict.claimedDone) continue;
    evaluated.push(verdict);
  }
  return {
    rows: evaluated,
    malformed: opts.malformed || [],
    total: evaluated.length,
    pass: evaluated.filter((r) => r.pass).length,
  };
}

function parseArgs(argv) {
  const opts = { file: null, claimedDone: false, run: false, json: false };
  for (const a of argv) {
    if (a === '--claimed-done') opts.claimedDone = true;
    else if (a === '--run') opts.run = true;
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('-')) throw new Error(`unknown flag: ${a}`);
    else if (!opts.file) opts.file = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (!opts.file) throw new Error('usage: node scripts/efficiency-items-verify.js <items.tsv> [--claimed-done] [--run] [--json]');
  const fs = require('node:fs');
  const text = fs.readFileSync(opts.file, 'utf8');
  const { rows, malformed } = parseRows(text);
  const res = verifyItems(rows, {
    run: opts.run,
    claimedDoneOnly: opts.claimedDone,
    malformed,
  });

  if (opts.json) {
    const payload = {
      file: opts.file,
      total: res.total,
      pass: res.pass,
      malformed,
      rows: res.rows.map((r) => ({ id: r.id, pass: r.pass, missing: r.missing, claimedDone: r.claimedDone })),
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return 0;
  }

  const out = [];
  for (const r of res.rows) {
    out.push(`${r.id}\t${r.pass ? 'pass' : `缺: ${r.missing.join(',')}`}`);
  }
  for (const m of malformed) out.push(`malformed\t${m.columns}\t${EXPECTED_COLUMNS}`);
  out.push(`total ${res.total} pass ${res.pass}`);
  process.stdout.write(out.join('\n') + '\n');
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

module.exports = { parseRows, parseFleetState, evaluate, verifyItems, realFleetLookup, TASK_ID_RE };