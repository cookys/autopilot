#!/usr/bin/env node
'use strict';

// scripts/dispatch-board-publish.js — publish this host's local-dispatch board to fleet as `seat.local_dispatch`.
//
//   node scripts/dispatch-board-publish.js [--state-dir DIR]... [--file F]... [--date YYYY-MM-DD]
//                                          [--stale-mins N] [--refill-secs N] [--print] [--now <epoch s>]
//
// The board itself is NOT re-implemented here: planFiles/readRows/buildBoard/seatOf are imported from
// scripts/local-dispatch-board.js (the one definition of "local engine" and of the three columns lives there).
// What is published is THIS host's own row only:
//
//   fleet metrics put seat.local_dispatch running=<n> done_today=<n> refills_today=<n> --window-s 600
//
// `fleet metrics put` is signed by the calling seat (the courier attests it), so a row for any other seat would
// either be rejected or, worse, misattributed: only the row this host computed for its own seat is sent. Own seat
// detection: AUTOPILOT_REQUESTER_MEMBER, else FLEET_ADDRESS, else FLEET_SEAT (a real seat's hook env carries just
// that variable, e.g. autopilot--claude), else the session identity (lib/fleet-task.js ownerAddress); a ledger
// seat matching any of those names, or a ledger seat whose last `/` segment does, is the own row — running_local /
// handed_in_today / refills_today summed, because one host may dispatch under more than one seat name. When no seat
// identity is known, or no seat matches, nothing is sent (unknown, not 0).
//
// Numbers only: the metric carries three integers, never a seat name, a run id, a row body or a token.
// `throttled` (fleet drops a second put of the same name within 5 s) is not an error. An unknown subcommand is
// skipped quietly, once per process. This script always exits 0 and prints nothing but the one JSON line
// { seat, running, done_today, refills_today, sent } on stdout (with --print no put is made).
//
// Trigger: scripts/lib/dispatch-usage.js spawnBoardPublish, called from appendRow after every written ledger
// row (hooks that require that module — agent-usage-close, dispatch-model-guard — inherit the same trigger).
// There is no separate hook registration and no opt-in flag: the trigger is ON by default. Set
// AUTOPILOT_DISPATCH_BOARD_PUBLISH=off to disable it (tests and probes). The spawn is detached and never
// waited on; the 5 s per-seat throttle lives in the writer (a timestamp file in the state dir), so a burst
// of rows costs at most one put per 5 s. Failure is silent by contract: the ledger write is never affected.
// `fleet metrics fleet seat.local_dispatch --json` then answers {"name":"seat.local_dispatch","seats":[...]};
// an empty seats array means no seat's put is currently in the hub directory.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const { spawnSync } = require('child_process');
const board = require('./local-dispatch-board');
const { ownerAddress } = require('./lib/fleet-task');

const WINDOW_S = 600;

const str = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const DAY_SECS = 86400;

// ---- arguments ---------------------------------------------------------------------------------------------
function usage() {
  process.stderr.write(
    'usage: node scripts/dispatch-board-publish.js [--state-dir DIR]... [--file F]... [--date YYYY-MM-DD]\n' +
    '                                              [--stale-mins N] [--refill-secs N] [--print] [--now <epoch s>]\n');
}

function parseArgs(argv) {
  const o = { dirs: [], files: [], date: null, staleMins: board.DEFAULT_STALE_MINS ?? 30, refillSecs: board.DEFAULT_REFILL_SECS ?? 180, print: false, now: null };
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
    else if (a === '--print') o.print = true;
    else if (a === '--now') o.now = Number(next());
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
  if (o.now !== null && !Number.isFinite(o.now)) throw new RangeError('--now must be an epoch second');
  return o;
}

// ---- own seat (detection order: AUTOPILOT_REQUESTER_MEMBER > FLEET_ADDRESS > FLEET_SEAT > ownerAddress) --------
function ownSeatNames(env) {
  const names = [];
  const add = (a) => {
    const m = String(a || '').trim().replace(/@.*$/, '');
    if (m) { names.push(m); names.push(m.split('/').pop()); }
  };
  add(env.AUTOPILOT_REQUESTER_MEMBER);
  add(env.FLEET_ADDRESS);
  add(env.FLEET_SEAT);
  if (names.length === 0) {
    try { add(ownerAddress()); } catch (_) { /* no identity: no row is provably this host's */ }
  }
  return names;
}

// The own row: the board's seat rows whose seat (or, for a namespaced address, its last `/` segment) matches one of
// ownSeatNames, summed. null when the host has no seat identity or none of the read seats is its own (unknown is
// never sent as 0).
function ownRow(seats, names) {
  if (!names.length || !seats.length) return null;
  const want = new Set(names);
  let row = null;
  for (const s of seats) {
    if (!want.has(s.seat) && !want.has(String(s.seat).split('/').pop())) continue;
    row = row || { running: 0, done_today: 0, refills_today: 0 };
    row.running += s.running_local;
    row.done_today += s.handed_in_today;
    row.refills_today += s.refills_today;
  }
  return row;
}

// ---- the put (format copied from scripts/seat-tps.js putArgs) -------------------------------------------------
function putArgs(v) {
  return ['metrics', 'put', board.FLEET_METRIC,
    `running=${v.running}`, `done_today=${v.done_today}`, `refills_today=${v.refills_today}`,
    '--window-s', String(WINDOW_S)];
}

let unknownSeen = false;
// Fleet binary resolution: AUTOPILOT_FLEET_BIN first (seat-tps.js convention), then FLEET_BIN (the fleet-task.js
// resolver), then `fleet` on PATH — the same order local-dispatch-board.js readFleet uses, so one env points the
// reader and this publisher at the same fleet binary. `put`'s default and `main` both resolve through it.
function fleetBin(env) {
  return (env && (env.AUTOPILOT_FLEET_BIN || env.FLEET_BIN)) || 'fleet';
}

// -> 'ok' | 'throttled' | 'unknown' | 'skipped' | 'error'
function put(v, { bin = fleetBin(process.env), run = spawnSync } = {}) {
  if (unknownSeen) return 'skipped';
  let r;
  try { r = run(bin, putArgs(v), { encoding: 'utf8', timeout: 4000 }); } catch (_) { return 'error'; }
  const out = `${(r && r.stdout) || ''}${(r && r.stderr) || ''}`;
  if (r && r.status === 0) return 'ok';
  if (/throttled/i.test(out)) return 'throttled';
  if (/unknown (sub)?command|unrecognized (sub)?command|no such (sub)?command/i.test(out)) { unknownSeen = true; return 'unknown'; }
  return 'error';
}

// ---- main ----------------------------------------------------------------------------------------------------
function main(argv, env) {
  let o;
  try { o = parseArgs(argv); } catch (e) { usage(); process.stderr.write(`dispatch-board-publish: ${e.message}\n`); return 0; }
  const now = Math.floor(o.now !== null ? o.now : Date.now() / 1000);
  const dayStart = o.date !== null
    ? Math.floor(Date.parse(`${o.date}T00:00:00Z`) / 1000)
    : Math.floor(now / DAY_SECS) * DAY_SECS;
  const warn = (msg) => { try { fs.writeSync(2, `dispatch-board-publish: warn: ${msg}\n`); } catch (_) { /* silent by contract */ } };
  const opts = { dirs: o.dirs, files: o.files };
  const { rows } = board.readRows(board.planFiles(opts, dayStart), warn);
  const { seats } = board.buildBoard({ staleMins: o.staleMins, refillSecs: o.refillSecs }, now, dayStart, rows);
  const row = ownRow(seats, ownSeatNames(env));
  const result = { seat: null, running: null, done_today: null, refills_today: null, sent: false };
  if (row) {
    result.seat = str(env.AUTOPILOT_REQUESTER_MEMBER) || str(env.FLEET_ADDRESS) || str(env.FLEET_SEAT) || null;
    result.running = row.running;
    result.done_today = row.done_today;
    result.refills_today = row.refills_today;
    if (!o.print) result.sent = put(row, { bin: fleetBin(env) }) !== 'error';
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

module.exports = { WINDOW_S, ownSeatNames, ownRow, putArgs, fleetBin, put, main };

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2), process.env); } catch (_) { process.exitCode = 0; }
}