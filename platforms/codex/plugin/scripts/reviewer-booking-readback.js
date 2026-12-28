#!/usr/bin/env node
'use strict';

/**
 * reviewer-booking-readback.js — read the reviewer-seat booking rate back from the
 * dispatch records (fleet task 01MASSMWFWAHW21FTJZ7X6772T).
 *
 * Reads the run manifests under the dispatch runs dir (scripts/lib/runtime-paths.js
 * runsDir — $AUTOPILOT_DISPATCH_RUNS_DIR wins), takes the most recent N (default 20)
 * records whose role is implementer and that carry a commit, and prints ONE line:
 *
 *   讀回1 件數=<n> 開工前訂好=<n> 不同家=<n> 提交=<head 12 of the current repo HEAD>
 *
 *   - 開工前訂好: reviewer_booked.engine is set AND booked_at is not later than the
 *     implementer's first launch (manifest worker_started_at, falling back to started_at).
 *   - 不同家: the booked family and the implementer family are both known and differ;
 *     records with an unknown side do not count.
 *
 *   --json        also print a JSON object listing every examined record with its
 *                 run_id and the reasons it failed to qualify (no_booking,
 *                 booked_after_start, family_unknown, family_same).
 *   --since <ISO> only examine records whose started_at is at or after <ISO>.
 *   --limit <n>   examine at most <n> records (default 20, minimum 1).
 *   --runs-dir <p> override the dispatch runs dir (else AUTOPILOT_DISPATCH_RUNS_DIR).
 *
 * Read-only: it never writes, never calls a model, never reads a process environ.
 * Node >= 20.10, built-ins only. Exit 0 when the records were read (a missing runs dir
 * reads as zero records), 2 on usage errors.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { runsDir } = require('./lib/runtime-paths');

const DEFAULT_LIMIT = 20;
const HEAD_SHA_RE = /^[0-9a-f]{7,64}$/;

function parseArgs(argv) {
  const out = { limit: DEFAULT_LIMIT, since: null, json: false, runsDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') { out.json = true; continue; }
    if (a === '--since') { out.since = argv[++i] ?? ''; continue; }
    if (a === '--limit') { out.limit = argv[++i] ?? ''; continue; }
    if (a === '--runs-dir') { out.runsDir = argv[++i] ?? ''; continue; }
    if (a === '-h' || a === '--help') { out.help = true; continue; }
    throw new Error(`unknown argument: ${a}`);
  }
  const limit = Number.parseInt(String(out.limit), 10);
  if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit must be an integer >= 1');
  out.limit = limit;
  if (out.since !== null && out.since !== undefined) {
    const sinceMs = Date.parse(String(out.since));
    if (!Number.isFinite(sinceMs)) throw new Error(`--since must be an ISO timestamp (got: ${out.since})`);
    out.sinceMs = sinceMs;
  } else {
    out.sinceMs = null;
  }
  return out;
}

function readJsonSafe(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch {
    return null;
  }
}

function epochMsOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function headSha12(cwd) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return HEAD_SHA_RE.test(sha) ? sha.slice(0, 12) : 'unknown';
  } catch {
    return 'unknown';
  }
}

function examine(doc, sinceMs) {
  const startedMs = epochMsOf(doc.started_at);
  if (sinceMs !== null && (startedMs === null || startedMs < sinceMs)) return null;
  const rec = { run_id: typeof doc.run_id === 'string' ? doc.run_id : null, reasons: [] };
  const booking = doc.reviewer_booked && typeof doc.reviewer_booked === 'object' ? doc.reviewer_booked : null;
  const booked = Boolean(booking && booking.engine);
  if (!booked) rec.reasons.push('no_booking');
  const workerMs = epochMsOf(doc.worker_started_at) ?? epochMsOf(doc.started_at);
  const bookedMs = booked ? epochMsOf(booking.booked_at) : null;
  const beforeStart = booked && workerMs !== null && bookedMs !== null && bookedMs <= workerMs; // both stamps are whole seconds; the dispatch books before it stamps the launch
  if (booked && !beforeStart) rec.reasons.push('booked_after_start');
  const bookedFam = booked && typeof booking.family === 'string' && booking.family !== '' && booking.family !== 'unknown' ? booking.family.toLowerCase() : '';
  const implFam = typeof doc.reviewer_booked?.implementer_family === 'string'
    && doc.reviewer_booked.implementer_family !== ''
    && doc.reviewer_booked.implementer_family !== 'unknown'
    ? doc.reviewer_booked.implementer_family.toLowerCase() : '';
  let crossFamily = false;
  if (!bookedFam || !implFam) {
    if (booked) rec.reasons.push('family_unknown');
  } else if (bookedFam !== implFam) {
    crossFamily = true;
  } else {
    rec.reasons.push('family_same');
  }
  return {
    ok: booked && beforeStart,
    beforeStart,
    crossFamily,
    record: rec,
  };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`reviewer-booking-readback.js: ${err.message}\n`);
    process.stderr.write('usage: reviewer-booking-readback.js [--json] [--since <ISO>] [--limit <n>] [--runs-dir <path>]\n');
    return 2;
  }
  if (opts.help) {
    process.stdout.write('usage: reviewer-booking-readback.js [--json] [--since <ISO>] [--limit <n>] [--runs-dir <path>]\n');
    return 0;
  }
  const dir = opts.runsDir || runsDir(process.env);
  const rows = [];
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.manifest.json')).sort().reverse();
    for (const file of files) {
      const doc = readJsonSafe(path.join(dir, file));
      if (!doc) continue;
      if (doc.role !== 'implementer') continue;
      const commit = typeof doc.commit === 'string' ? doc.commit : '';
      if (!HEAD_SHA_RE.test(commit)) continue; // 有提交的派工 only
      rows.push(doc);
    }
  } catch {
    // missing/unreadable runs dir: zero records, never an error
  }
  // Most recent N: started_epoch desc, manifest rows without one keep the filename order.
  rows.sort((a, b) => (Number(b.started_epoch) || 0) - (Number(a.started_epoch) || 0));
  const examined = [];
  for (const doc of rows) {
    if (examined.length >= opts.limit) break;
    const verdict = examine(doc, opts.sinceMs);
    if (verdict === null) continue;
    examined.push({ doc, ...verdict });
  }
  const beforeStartCount = examined.filter((x) => x.beforeStart).length;
  const crossFamilyCount = examined.filter((x) => x.crossFamily).length;
  const head = headSha12(process.cwd());
  process.stdout.write(`讀回1 件數=${examined.length} 開工前訂好=${beforeStartCount} 不同家=${crossFamilyCount} 提交=${head}\n`);
  if (opts.json) {
    process.stdout.write(JSON.stringify({
      count: examined.length,
      booked_before_start: beforeStartCount,
      cross_family: crossFamilyCount,
      head,
      records: examined.map((x) => ({ run_id: x.record.run_id, ok: x.ok, reasons: x.record.reasons })),
    }) + '\n');
  }
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { main, examine, parseArgs, DEFAULT_LIMIT };
