'use strict';

// One capacity round. The caller schedules the next round; this process does not
// sleep, loop, or daemonize. P1 writes an advice file and never calls a fleet
// write (reserve, reroute, admit).
//
// Contract: project/plans/2026-12-04-adaptive-capacity.md §2, §3 (P1).
//   node scripts/capacity-tick.js --once [--report <file>] [--pool <name>]
// Mode: AUTOPILOT_CAPACITY_MODE. Empty or absent is advise. Any other value is
// advise for this phase, and the report records mode_note. Exit 0. A failed
// read prints one stderr line `capacity: read_failed` and writes nothing.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { computeMetrics } = require('./lib/capacity-metrics');
const { seatPool } = require('./lib/pool-mech-route');

const INTERVAL_MS = 120000;
const READ_TIMEOUT_MS = 8000;
const SCHEMA = 'autopilot.capacity-advice/1';

function resolveMode(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '' || value === 'advise') return { mode: 'advise', mode_note: null };
  return { mode: 'advise', mode_note: `${value} treated as advise` };
}

function readJsonCommand(bin, args) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: READ_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return { ok: false };
  try {
    return { ok: true, json: JSON.parse(r.stdout) };
  } catch {
    return { ok: false };
  }
}

function defaultReaders() {
  const bin = 'fleet';
  return {
    readFloor: () => readJsonCommand(bin, ['patrol', 'floor', '--all', '--json']),
    // 容量建議只看計數，30 秒內的舊清單可接受。現檔是 tasks --json（盤點時寫的 --mine 已不在）。
    readTasks: () => readJsonCommand(bin, ['tasks', '--json', '--max-age', '30']),
    readQuota: () => readJsonCommand(bin, ['seats', '--quota', '--json']),
  };
}

function defaultReportPath() {
  const { resolveLiveDir } = require('./lib/live-state-dir');
  return path.join(resolveLiveDir(), 'capacity', 'advice.json');
}

function readPrevious(reportPath) {
  try {
    const text = fs.readFileSync(reportPath, 'utf8');
    const doc = JSON.parse(text);
    return doc && typeof doc === 'object' ? doc : null;
  } catch {
    return null;
  }
}

function runTick(opts) {
  const env = opts.env || process.env;
  const stderr = opts.stderr || ((line) => process.stderr.write(line));
  const mode = resolveMode(env.AUTOPILOT_CAPACITY_MODE);
  const reportPath = opts.reportPath || defaultReportPath();
  const now = Number.isInteger(opts.now) ? opts.now : Date.now();
  const previous = (opts.readPrevious || readPrevious)(reportPath);
  if (previous && Number.isInteger(previous.observed_at) && now - previous.observed_at < INTERVAL_MS && now >= previous.observed_at) {
    stderr('capacity: skip_interval\n');
    return { code: 0, action: 'skip_interval', wrote: false };
  }

  const readers = opts.readers || defaultReaders();
  const floor = readers.readFloor();
  const tasks = readers.readTasks();
  const quota = readers.readQuota();
  if (!floor || floor.ok !== true || !tasks || tasks.ok !== true || !quota || quota.ok !== true) {
    stderr('capacity: read_failed\n');
    return { code: 0, action: 'read_failed', wrote: false };
  }

  const metrics = computeMetrics({
    floor: floor.json,
    tasks: tasks.json,
    quota: quota.json,
    pool: opts.pool !== undefined ? opts.pool : seatPool(env),
    now,
  });
  if (!metrics.ok) {
    stderr('capacity: read_failed\n');
    return { code: 0, action: 'read_failed', wrote: false };
  }

  const doc = {
    schema: SCHEMA,
    mode: mode.mode,
    observed_at: now,
    seats: metrics.seats,
  };
  if (mode.mode_note) doc.mode_note = mode.mode_note;
  const write = opts.writeReport || writeReportFile;
  write(reportPath, doc);
  return { code: 0, action: 'advise', wrote: true, report: doc };
}

function writeReportFile(reportPath, doc) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true, mode: 0o700 });
  const tmp = `${reportPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, reportPath);
}

function parseArgs(argv) {
  const out = { once: false, report: null, pool: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--once') out.once = true;
    else if (a === '--report') out.report = argv[++i];
    else if (a === '--pool') out.pool = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else out.bad = a;
  }
  return out;
}

function main(argv, opts) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write('usage: node scripts/capacity-tick.js --once [--report <file>] [--pool <name>]\n');
    return 0;
  }
  if (args.bad) {
    process.stderr.write(`capacity: bad_arg ${args.bad}\n`);
    return 2;
  }
  const result = runTick(Object.assign({}, opts, {
    reportPath: args.report || (opts && opts.reportPath),
    pool: args.pool !== undefined ? args.pool : (opts && opts.pool),
  }));
  return result.code;
}

if (require.main === module) process.exit(main(process.argv.slice(2), {}));

module.exports = { runTick, resolveMode, main, INTERVAL_MS };
