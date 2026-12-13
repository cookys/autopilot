#!/usr/bin/env node
'use strict';

// scripts/local-dispatch-board.js — one board over the dispatch usage ledger: per seat, the local-engine runs still
// going, the ones handed in today, and today's refill triggers.
//
//   node scripts/local-dispatch-board.js [--state-dir DIR]... [--file F]... [--date YYYY-MM-DD]
//                                        [--stale-mins N] [--refill-secs N] [--fleet] [--json]
//
// Source: the `dispatch_usage/1` ledger (writer scripts/lib/dispatch-usage.js, see references/hetero-dispatch.md §
// Dispatch usage ledger). --state-dir (repeatable) reads <DIR>/dispatch-usage-YYYYMM.jsonl — lib/state-dir.js resolves
// the default when the flag is absent; --file (repeatable) names a ledger file outright, which is how a bundle pulled
// back from another host is read. A --date (default: today, UTC) picks the day the two "today" columns count.
//
// Rows of one run_id collapse to the LAST row seen (the ledger appends a start row and a finished row; the writer's
// contract is last-row-wins), read in file order: --state-dir dirs in the order given, then each --file in order.
// A run is LOCAL when isLocalRow(row) says so — the runner is `local`, the endpoint name ends in `_local`, or the
// model starts with `qwen`. That one predicate is the only definition of "local engine" here; every column uses it.
//
// Columns, per seat, all local-only:
//   running_local    last row still `running`, started_at within --stale-mins (default 30) of now. A start row left
//                    `running` past that window is a crashed run, not a live one (same rule as scripts/seat-tps.js).
//   handed_in_today  last row `committed`, ended_at on --date.
//   refills_today    runs started on --date that began within --refill-secs (default 180) of the END of that seat's
//                    previous local run. The first local run of the day has no predecessor, so it never counts.
//                    A still-running previous run is skipped: it has no end, so it cannot be a predecessor.
// A final TOTAL row sums the three columns. Plain output is a fixed-width table; --json prints one JSON line
// { schema: "local-dispatch-board/1", date, generated_at, now, stale_mins, refill_secs, sources, seats[], total,
// skipped_lines, skipped_files[] } — names and counts only, never a token, a credential or a row body.
//
// Seats come from row.seat, else requester.member, else `host:<host>`, else `(unknown)`. Rows are grouped by seat
// BEFORE the local filter, so a seat's row count in `sources` is every row read for it.
// Unreadable files print one `local-dispatch-board: warn: ...` line on stderr and are skipped; an unparseable or
// field-less line is skipped silently and counted in skipped_lines. Read-only: no file is written, no network call.
// LOCAL_BOARD_NOW (epoch seconds) pins "now" and the default --date for tests. Exit 0; bad arguments exit 2.
//
// --fleet: after the local board, `fleet metrics current seat.local_dispatch --json` merges every seat that published
// (each courier publishes only its own seat's row; see scripts/dispatch-board-publish.js) with the local rows by
// seat name — a seat present in both keeps its local counts, remote-only seats join. Per-seat lines print
// running / done_today / refills_today; the LAST line is `本機路數 已用 X / 92`, X the sum of every seat's running
// (the fleet-wide local-engine lanes in use). The TOTAL row and the JSON total are re-summed over the MERGED
// seats, so they never disagree with the rows on screen (grok g2 fleet-total-stale). When the read fails because
// metrics are not configured on this host,
// the CLI's own `metrics not configured` line is relayed verbatim on stderr and the exit code is 3 — never a
// silently empty board. Any other fleet failure is one warn line and the local board prints as if --fleet were
// absent (exit stays 0). --json merges into seats[] with source "local"|"remote" and adds fleet_local_used.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { stateDir } = require('./lib/state-dir');

const SCHEMA = 'local-dispatch-board/1';
const LEDGER_SCHEMA = 'dispatch_usage/1';
const DAY_SECS = 86400;
const DEFAULT_STALE_MINS = 30;
const DEFAULT_REFILL_SECS = 180;
const FLEET_METRIC = 'seat.local_dispatch';
const FLEET_LANES_MAX = 92;
// The window the published numbers were measured over: the board counts a day, the put says 600 s (the task's
// contract with scripts/dispatch-board-publish.js); readers treat anything older than max(3*window, 90 s) as stale.

const str = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const epoch = (v) => (Number.isInteger(v) ? v : null);

// ---- arguments ---------------------------------------------------------------------------------------------
function usage() {
  process.stderr.write(
    'usage: node scripts/local-dispatch-board.js [--state-dir DIR]... [--file F]... [--date YYYY-MM-DD]\n' +
    '                                              [--stale-mins N] [--refill-secs N] [--fleet] [--json]\n');
}

function parseArgs(argv) {
  const o = { dirs: [], files: [], date: null, staleMins: DEFAULT_STALE_MINS, refillSecs: DEFAULT_REFILL_SECS, json: false, fleet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new RangeError(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (a === '--state-dir') o.dirs.push(next());
    else if (a === '--file') o.files.push(next());
    else if (a === '--date') o.date = next();
    else if (a === '--stale-mins') o.staleMins = next();
    else if (a === '--refill-secs') o.refillSecs = next();
    else if (a === '--json') o.json = true;
    else if (a === '--fleet') o.fleet = true;
    else if (a === '--help' || a === '-h') { usage(); process.exit(0); }
    else throw new RangeError(`unknown argument ${a}`);
  }
  const nonNegInt = (v, name) => {
    if (!/^\d{1,6}$/.test(String(v))) throw new RangeError(`${name} must be an integer 0..999999`);
    return Number(v);
  };
  o.staleMins = nonNegInt(o.staleMins, '--stale-mins');
  o.refillSecs = nonNegInt(o.refillSecs, '--refill-secs');
  if (o.date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new RangeError('--date must be YYYY-MM-DD');
  return o;
}

// ---- the one local-engine predicate -----------------------------------------------------------------------
// A row is a local-engine run when the runner is `local`, the named endpoint ends in `_local`, or the model starts
// with `qwen`. This is the single definition; nothing else in this file decides what "local" means.
function isLocalRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (str(row.runner) === 'local') return true;
  const endpoint = str(row.endpoint);
  if (endpoint && endpoint.endsWith('_local')) return true;
  const model = str(row.model);
  return !!model && model.toLowerCase().startsWith('qwen');
}

// ---- reading ---------------------------------------------------------------------------------------------
function ledgerName(epochSecs) {
  const d = new Date(epochSecs * 1000);
  return `dispatch-usage-${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}.jsonl`;
}

// Files to read, in order: each --state-dir's ledger for --date's month first, then the dir's other month files (so a
// run that started before midnight still contributes its predecessor), then each --file. A dir that does not exist
// contributes nothing and says nothing; a dir that exists but cannot be listed is left to the read step to report.
function planFiles(o, dateStart) {
  const files = [];
  const dirs = o.dirs.length ? o.dirs : [stateDir(process.env)];
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n)).sort();
    } catch (e) {
      if (!e || e.code !== 'ENOENT') files.push(path.join(dir, ledgerName(dateStart)));
      continue;
    }
    const want = ledgerName(dateStart);
    for (const n of (names.includes(want) ? [want, ...names.filter((x) => x !== want)] : names)) files.push(path.join(dir, n));
  }
  for (const f of o.files) files.push(f);
  return files;
}

// Rows in read order. { rows, skippedLines, skippedFiles } — a file that cannot be read names itself on stderr once.
function readRows(files, warn) {
  const rows = [];
  let skippedLines = 0;
  const skippedFiles = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      skippedFiles.push(file);
      warn(`cannot read ${file}: ${(e && e.code) || (e && e.message) || e}`);
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch (_) { skippedLines += 1; continue; }
      if (!r || typeof r !== 'object' || Array.isArray(r) || r.schema !== LEDGER_SCHEMA || !str(r.run_id)) { skippedLines += 1; continue; }
      rows.push(r);
    }
  }
  return { rows, skippedLines, skippedFiles };
}

// ---- grouping --------------------------------------------------------------------------------------------
const seatOf = (r) => str(r.seat) || str(r.requester && r.requester.member) || (str(r.host) ? `host:${r.host}` : '(unknown)');

// Last row wins per run_id, in read order. Returns [row] sorted by started_at (null last), then run_id.
function lastWins(rows) {
  const byRun = new Map();
  for (const r of rows) {
    const prev = byRun.get(r.run_id);
    // A finished row (ended_at set) replaces a running start row; two finished rows keep the later one.
    if (!prev || epoch(r.ended_at) !== null || epoch(prev.ended_at) === null) byRun.set(r.run_id, r);
  }
  return [...byRun.values()].sort((a, b) => {
    const sa = epoch(a.started_at), sb = epoch(b.started_at);
    if (sa === null && sb === null) return cmpId(a, b);
    if (sa === null) return 1;
    if (sb === null) return -1;
    if (sa !== sb) return sa - sb;
    return cmpId(a, b);
  });
}

const cmpId = (a, b) => (String(a.run_id) < String(b.run_id) ? -1 : String(a.run_id) > String(b.run_id) ? 1 : 0);

const onDate = (epochSecs, dateStart) => epochSecs !== null && epochSecs >= dateStart && epochSecs < dateStart + DAY_SECS;

// ---- the board --------------------------------------------------------------------------------------------
function buildBoard(o, now, dateStart, rows) {
  const staleCutoff = now - o.staleMins * 60;
  const bySeat = new Map();
  for (const r of lastWins(rows)) {
    const seat = seatOf(r);
    if (!bySeat.has(seat)) bySeat.set(seat, []);
    bySeat.get(seat).push(r);
  }
  const seats = [];
  for (const seat of [...bySeat.keys()].sort()) {
    const all = bySeat.get(seat);
    const local = all.filter(isLocalRow);
    let runningLocal = 0;
    let handedInToday = 0;
    let refillsToday = 0;
    let prevEnd = null; // end of this seat's previous local run, for the refill gap
    for (const r of local) {
      const started = epoch(r.started_at);
      const ended = epoch(r.ended_at);
      const stillRunning = ended === null && str(r.status) === 'running';
      // Refill is judged on the start, so a run still in flight counts too (grok g1 refill-skips-open-run).
      if (started !== null && onDate(started, dateStart) && prevEnd !== null) {
        // A negative gap means the run started before its predecessor ended, i.e. it overlapped that run rather
        // than refilling it, so it does not count. `started - prevEnd <= refillSecs` alone would count it.
        const gap = started - prevEnd;
        if (gap >= 0 && gap <= o.refillSecs) refillsToday += 1;
      }
      if (stillRunning) {
        // A live run has no end, so it is not a predecessor for a later refill.
        if (started !== null && started >= staleCutoff && started <= now) runningLocal += 1;
        continue;
      }
      if (onDate(ended, dateStart) && str(r.status) === 'committed') handedInToday += 1;
      if (ended !== null && (prevEnd === null || ended > prevEnd)) prevEnd = ended;
    }
    seats.push({ seat, running_local: runningLocal, handed_in_today: handedInToday, refills_today: refillsToday });
  }
  const total = {
    seat: 'TOTAL',
    running_local: seats.reduce((n, s) => n + s.running_local, 0),
    handed_in_today: seats.reduce((n, s) => n + s.handed_in_today, 0),
    refills_today: seats.reduce((n, s) => n + s.refills_today, 0),
  };
  return { seats, total };
}

// ---- the fleet read (--fleet) ------------------------------------------------------------------------------
// One row per seat that published seat.local_dispatch (scripts/dispatch-board-publish.js, once per ledger write,
// 5 s throttled per seat). The reader side is `fleet metrics current seat.local_dispatch --json`: the CLI prints
// the reply's rows array, or fails with exit 1 and an error line on stderr. Row shapes seen in the fleet repo,
// parsed leniently (numbers only, never a row body):
//   {"seat": <addr>, "values": {running, done_today, refills_today}}   (seat-metric row, the publisher's shape)
//   {"labels": {seat, ...}, "value": n} / {"labels": {...}, "values": {...}} / {"seat", "value"} / bare number
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
const METRIC_KEYS = ['running', 'done_today', 'refills_today'];

// One decoded row -> { seat, running, done_today, refills_today } with nulls for anything absent, or null.
function decodeFleetRow(r) {
  if (r === null || r === undefined) return null;
  if (typeof r === 'number' || typeof r === 'string') {
    const n = num(typeof r === 'string' ? Number(r) : r);
    return n === null ? null : { seat: '(unknown)', running: n, done_today: null, refills_today: null };
  }
  if (typeof r !== 'object' || Array.isArray(r)) return null;
  const seat = str(r.seat) || (r.labels && typeof r.labels === 'object' ? str(r.labels.seat) : null) || '(unknown)';
  const out = { seat, running: null, done_today: null, refills_today: null };
  const pick = (v, key) => {
    const n = num(v);
    if (n !== null && out[key] === null) out[key] = n;
  };
  if (r.values && typeof r.values === 'object') for (const k of METRIC_KEYS) pick(r.values[k], k);
  if (r.labels && typeof r.labels === 'object' && typeof r.labels.values === 'object') {
    for (const k of METRIC_KEYS) pick(r.labels.values[k], k);
  }
  pick(r.value, 'running');
  for (const k of METRIC_KEYS) if (r[k] !== undefined) pick(r[k], k);
  return out;
}

// Fleet binary resolution, one order for reader and publisher so a single env points both at the same fleet:
// AUTOPILOT_FLEET_BIN first (seat-tps.js convention), then FLEET_BIN (the fleet-task.js resolver), then `fleet`
// on PATH. scripts/dispatch-board-publish.js carries its own copy of this order — the two are separate entry
// points shipped as bit-identical codex mirrors — and hooks/tests/dispatch-board-fleet.test.sh (a1) pins that
// reader and publisher resolve identically.
function fleetBin(env) {
  return (env && (env.AUTOPILOT_FLEET_BIN || env.FLEET_BIN)) || 'fleet';
}

// `fleet metrics current seat.local_dispatch --json` -> { ok: true, rows } | { ok: false, notConfigured, message }.
// notConfigured: the CLI's own `metrics not configured` line is relayed verbatim (caller exits 3 with it).
function readFleet(env) {
  const bin = fleetBin(env);
  let r;
  try {
    r = spawnSync(bin, ['metrics', 'current', FLEET_METRIC, '--json'],
      { encoding: 'utf8', timeout: 20_000, env: env || process.env });
  } catch (e) {
    return { ok: false, notConfigured: false, message: `fleet metrics current failed to start: ${e && e.message ? e.message : e}` };
  }
  const errText = String((r && r.stderr) || '').trim();
  const notCfg = /metrics not configured/i;
  if (r && r.status !== 0) {
    const line = errText.split('\n').pop() || `fleet metrics current exited ${r.status}`;
    return { ok: false, notConfigured: notCfg.test(line) || notCfg.test(String((r && r.stdout) || '')), message: line };
  }
  const text = String((r && r.stdout) || '').trim();
  if (!text) return { ok: true, rows: [] };
  let doc;
  try { doc = JSON.parse(text); } catch (_) { return { ok: false, notConfigured: false, message: 'fleet metrics current did not answer JSON' }; }
  if (Array.isArray(doc)) return { ok: true, rows: doc };
  if (doc && typeof doc === 'object' && Array.isArray(doc.rows)) return { ok: true, rows: doc.rows };
  if (doc && typeof doc === 'object' && doc.seat !== undefined) return { ok: true, rows: [doc] };
  return { ok: false, notConfigured: false, message: 'fleet metrics current answered an unexpected JSON shape' };
}

// Local rows win on a seat present in both (this host just counted them); remote-only seats join, sorted after.
// Returns { seats, total, fleetUsed }: seats carry source "local"|"remote", total re-sums the MERGED rows (the
// pre-merge total would disagree with the table — grok g2 fleet-total-stale), fleetUsed is the running sum.
function mergeFleet(localSeats, fleetRows) {
  const bySeat = new Map();
  for (const s of localSeats) bySeat.set(s.seat, { ...s, source: 'local' });
  for (const row of fleetRows) {
    if (!row || !row.seat) continue;
    const prev = bySeat.get(row.seat);
    const merged = {
      seat: row.seat,
      running_local: prev ? prev.running_local : (row.running !== null ? row.running : 0),
      handed_in_today: prev ? prev.handed_in_today : (row.done_today !== null ? row.done_today : 0),
      refills_today: prev ? prev.refills_today : (row.refills_today !== null ? row.refills_today : 0),
      source: prev ? 'local' : 'remote',
    };
    bySeat.set(row.seat, merged);
  }
  const seats = [...bySeat.values()].sort((a, b) => (a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0));
  const total = {
    seat: 'TOTAL',
    running_local: seats.reduce((n, s) => n + s.running_local, 0),
    handed_in_today: seats.reduce((n, s) => n + s.handed_in_today, 0),
    refills_today: seats.reduce((n, s) => n + s.refills_today, 0),
  };
  return { seats, total, fleetUsed: seats.reduce((n, s) => n + (s.running_local || 0), 0) };
}

const usedLine = (used) => `本機路數 已用 ${used} / ${FLEET_LANES_MAX}`;

// ---- output ----------------------------------------------------------------------------------------------
const COLS = [
  ['seat', (s) => s.seat],
  ['running_local', (s) => String(s.running_local)],
  ['handed_in_today', (s) => String(s.handed_in_today)],
  ['refills_today', (s) => String(s.refills_today)],
];

// A fixed-width table: the seat column left-aligned, the three counts right-aligned, the fleet-used line as the
// LAST line when --fleet is on (otherwise TOTAL is the last row). The read-summary footnote goes above the table
// so the last line stays the last line.
function renderTable(board, head, used) {
  const widths = COLS.map(([name], i) => Math.max(name.length, ...[...board.seats, board.total].map((s) => String(COLS[i][1](s)).length)));
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ').trimEnd();
  const rows = [line(COLS.map(([n]) => n)), line(widths.map((w) => '-'.repeat(w))),
    ...board.seats.map((s) => line(COLS.map(([, f]) => f(s)))), line(COLS.map(([, f]) => f(board.total)))];
  return (head ? [head, ''] : []).concat(rows).concat(used !== undefined ? [usedLine(used)] : []).join('\n') + '\n';
}

function main(argv, env) {
  let o;
  try { o = parseArgs(argv); } catch (e) { usage(); process.stderr.write(`local-dispatch-board: ${e.message}\n`); return 2; }
  const pinned = env.LOCAL_BOARD_NOW !== undefined && /^\d+$/.test(String(env.LOCAL_BOARD_NOW)) ? Number(env.LOCAL_BOARD_NOW) : null;
  const now = pinned !== null ? pinned : Math.floor(Date.now() / 1000);
  const dateStart = o.date !== null
    ? Math.floor(Date.parse(`${o.date}T00:00:00Z`) / 1000)
    : Math.floor(now / DAY_SECS) * DAY_SECS;
  if (!Number.isFinite(dateStart)) { usage(); process.stderr.write('local-dispatch-board: --date is not a real date\n'); return 2; }
  const warn = (msg) => { try { fs.writeSync(2, `local-dispatch-board: warn: ${msg}\n`); } catch (_) { /* nothing left */ } };
  const { rows, skippedLines, skippedFiles } = readRows(planFiles(o, dateStart), warn);
  const { seats, total } = buildBoard(o, now, dateStart, rows);
  const date = o.date !== null ? o.date : new Date(dateStart * 1000).toISOString().slice(0, 10);
  let merged = null;
  if (o.fleet) {
    const read = readFleet(env);
    if (!read.ok && read.notConfigured) {
      // Never a silently empty board: relay the CLI's own line and exit 3.
      try { fs.writeSync(2, `${read.message}\n`); } catch (_) { /* nothing left */ }
      return 3;
    }
    if (!read.ok) warn(read.message);
    else merged = mergeFleet(seats, read.rows.map(decodeFleetRow).filter((r) => r !== null));
  }
  if (o.json) {
    const outSeats = merged ? merged.seats : seats;
    // --fleet prints the merged rows, so the TOTAL row and the JSON total must be the merged sums too
    // (grok g2 fleet-total-stale: the pre-merge total disagreed with the rows on screen).
    const outTotal = merged ? merged.total : total;
    process.stdout.write(`${JSON.stringify({
      schema: SCHEMA, date, generated_at: new Date(now * 1000).toISOString(), now,
      stale_mins: o.staleMins, refill_secs: o.refillSecs, sources: rows.length, seats: outSeats, total: outTotal,
      skipped_lines: skippedLines, skipped_files: skippedFiles,
      ...(merged ? { fleet_local_used: merged.fleetUsed, fleet_lanes_max: FLEET_LANES_MAX } : {}),
    })}\n`);
    return 0;
  }
  process.stdout.write(renderTable({ seats: merged ? merged.seats : seats, total: merged ? merged.total : total },
    `# ${seats.length} seat(s); ${rows.length} row(s) read; ${skippedLines} line(s) skipped`,
    merged ? merged.fleetUsed : undefined));
  return 0;
}

module.exports = {
  SCHEMA, isLocalRow, lastWins, buildBoard, seatOf, ledgerName, main, planFiles, readRows, decodeFleetRow, mergeFleet,
  usedLine, readFleet, fleetBin, FLEET_METRIC, FLEET_LANES_MAX, DEFAULT_STALE_MINS, DEFAULT_REFILL_SECS,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2), process.env);