'use strict';
/**
 * lane-event.js — the lane run/event JSONL writer and watcher matcher (plan
 * 2026-12-18-lane-launch.md §機器可核對的 start/end 與 watch, Fleet-Task
 * 01MA41SAV97XMER5KTQ3ZQJZXB).
 *
 * One version-1 JSON Lines schema, one writer, one matcher:
 *   start    {"v":1,"event":"start","run_id","task","short","engine","at"}
 *   attempt  start fields + {"event":"attempt","impl_status","dispatch_rc"}
 *   end      start fields + {"event":"end","impl_status","dispatch_rc","terminal","closeout_rc"}
 *   rejected start fields + {"event":"rejected","reason","dispatch_rc"}
 * Every record is one locked append, newline-terminated. An admitted run has
 * exactly one start and one end; a lane_busy refusal writes `rejected` and
 * never fabricates start/end. Each attempt appends one `attempt` record after
 * its hook receipt is final (an attempt record is NOT a run end); the single
 * run `end` is written only after every fallback finished or stopped.
 *
 * CLI:
 *   lane-event.js append --file <jsonl> --event start|attempt|end|rejected <k=v ...>
 *   lane-event.js match  --run-id <id> --file <jsonl>
 *
 * match verdicts (stdout JSON): {matched, status, ...}
 *   matched=true  status "end" | "rejected" — the watcher decision may fire.
 *   matched=false status "unknown" — the run has a start but no end yet (a
 *     finished first attempt with fallback still running MUST NOT match);
 *     monitoring reports, never assumes completion.
 *   exit 2 + {matched:false,status:"error"} — a malformed line, a duplicate
 *     start/end for one run_id, or the run_id absent: an error, never a
 *     collected verdict (fail closed; the monitor alarms on unknown).
 *
 * Node >= 20.10, built-ins only. Exit: 0 ok, 2 usage/schema error.
 */
const fs = require('fs');
const path = require('path');

const V = 1;
const EVENTS = ['start', 'attempt', 'end', 'rejected'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const NONNEG_INT = /^(0|[1-9][0-9]*)$/;

const BASE_FIELDS = {
  run_id: ID_RE,
  task: ID_RE,
  short: ID_RE,
  engine: ID_RE,
  at: AT_RE,
};

function fail(msg) { throw new Error(msg); }

function requireStr(rec, key, re) {
  const v = rec[key];
  if (typeof v !== 'string' || !re.test(v)) fail(`field_${key}_invalid`);
  return v;
}

function requireInt(rec, key, min) {
  const v = rec[key];
  if (!Number.isSafeInteger(v) || v < (min === undefined ? 0 : min)) fail(`field_${key}_invalid`);
  return v;
}

// Validate one parsed record against the v1 schema. Throws on any violation.
function validateRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) fail('record_not_object');
  if (rec.v !== V) fail(`version_unsupported:${rec.v}`);
  if (!EVENTS.includes(rec.event)) fail(`event_unknown:${rec.event}`);
  for (const [key, re] of Object.entries(BASE_FIELDS)) requireStr(rec, key, re);
  if (rec.event === 'start') {
    for (const key of ['impl_status', 'dispatch_rc', 'terminal', 'closeout_rc', 'reason']) {
      if (key in rec) fail(`start_extra_field:${key}`);
    }
    return rec;
  }
  if (rec.event === 'attempt') {
    if (typeof rec.impl_status !== 'string' || !/^[a-z_]+$/.test(rec.impl_status)) fail('field_impl_status_invalid');
    requireInt(rec, 'dispatch_rc');
    for (const key of ['terminal', 'closeout_rc', 'reason']) {
      if (key in rec) fail(`attempt_extra_field:${key}`);
    }
    return rec;
  }
  if (rec.event === 'end') {
    if (typeof rec.impl_status !== 'string' || !/^[a-z_]+$/.test(rec.impl_status)) fail('field_impl_status_invalid');
    requireInt(rec, 'dispatch_rc');
    if (typeof rec.terminal !== 'string' || !/^[a-z_]+$/.test(rec.terminal)) fail('field_terminal_invalid');
    requireInt(rec, 'closeout_rc');
    for (const key of ['reason']) if (key in rec) fail(`end_extra_field:${key}`);
    return rec;
  }
  // rejected
  if (typeof rec.reason !== 'string' || !/^[a-z_]+$/.test(rec.reason)) fail('field_reason_invalid');
  requireInt(rec, 'dispatch_rc');
  for (const key of ['impl_status', 'terminal', 'closeout_rc']) {
    if (key in rec) fail(`rejected_extra_field:${key}`);
  }
  return rec;
}

// Parse one JSONL file into {rows, errors}. A malformed line or schema
// violation is recorded, never skipped silently.
function parseFile(file) {
  const rows = [];
  const errors = [];
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { rows, errors: ['file_missing'] };
    throw err;
  }
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  lines.forEach((line, i) => {
    if (!line.trim()) { errors.push(`line_${i + 1}_empty`); return; }
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      errors.push(`line_${i + 1}_malformed_json`);
      return;
    }
    try {
      rows.push(validateRecord(rec));
    } catch (err) {
      errors.push(`line_${i + 1}_${err.message}`);
    }
  });
  return { rows, errors };
}

// One locked append: open the sidecar lock file, have flock(1) lock THAT SAME
// descriptor (stdio[3]), and write the JSON line + '\n' through the very same
// descriptor while the lock is still held (fsync + close before the lock fd
// closes). The previous shape released the lock before appending: the line
// landed unlocked and a torn line fail-closes match. The single-record append
// bounds torn writes; the lock serializes concurrent writers (the run
// supervisor and any observer append tool). Lock-acquisition failure fails
// closed: no unlocked append.
function appendRecord(file, rec) {
  validateRecord(rec);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const lfd = fs.openSync(`${file}.lock`, 'w', 0o600);
  try {
    const r = require('child_process').spawnSync('flock', ['-x', '-w', '10', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', lfd],
    });
    if (r.status !== 0) fail('lock_acquisition_failed');
    // The lock is held on lfd: write and fsync through a data descriptor opened
    // on the SAME path while the lock is still held (the lock fd itself is the
    // sidecar's; O_APPEND keeps concurrent writers atomic).
    const outFd = fs.openSync(file, 'a');
    try {
      const line = JSON.stringify(rec) + '\n';
      fs.writeSync(outFd, line);
      fs.fsyncSync(outFd);
    } finally {
      fs.closeSync(outFd);
    }
  } finally {
    fs.closeSync(lfd);
  }
  return rec;
}

function nowAt() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Watcher decision for one run_id. Throws-free: errors are the verdict.
function matchRun(file, runId) {
  if (typeof runId !== 'string' || !ID_RE.test(runId)) {
    return { matched: false, status: 'error', error: 'run_id_invalid' };
  }
  const { rows, errors } = parseFile(file);
  if (errors.length) {
    return { matched: false, status: 'error', error: 'schema_violation', errors };
  }
  const mine = rows.filter((r) => r.run_id === runId);
  if (!mine.length) {
    return { matched: false, status: 'error', error: 'run_id_not_found' };
  }
  const byEvent = { start: [], attempt: [], end: [], rejected: [] };
  for (const r of mine) byEvent[r.event].push(r);
  if (byEvent.start.length > 1) return { matched: false, status: 'error', error: 'duplicate_start', run_id: runId };
  if (byEvent.end.length > 1) return { matched: false, status: 'error', error: 'duplicate_end', run_id: runId };
  if (byEvent.rejected.length > 1) return { matched: false, status: 'error', error: 'duplicate_rejected', run_id: runId };
  if (byEvent.start.length && byEvent.rejected.length) {
    return { matched: false, status: 'error', error: 'start_and_rejected', run_id: runId };
  }
  if (byEvent.end.length && !byEvent.start.length) {
    return { matched: false, status: 'error', error: 'end_without_start', run_id: runId };
  }
  if (byEvent.rejected.length) {
    const r = byEvent.rejected[0];
    return { matched: true, status: 'rejected', run_id: runId, reason: r.reason, dispatch_rc: r.dispatch_rc };
  }
  if (byEvent.end.length) {
    const e = byEvent.end[0];
    return {
      matched: true,
      status: 'end',
      run_id: runId,
      impl_status: e.impl_status,
      dispatch_rc: e.dispatch_rc,
      terminal: e.terminal,
      closeout_rc: e.closeout_rc,
      attempts: byEvent.attempt.length,
    };
  }
  // start, no end: unknown until the single run end lands. Never completed.
  return { matched: false, status: 'unknown', run_id: runId, attempts_done: byEvent.attempt.length };
}

function usage() {
  process.stderr.write('usage: lane-event.js append --file <jsonl> --event <start|attempt|end|rejected> <k=v ...>\n'
    + '       lane-event.js match --run-id <id> --file <jsonl>\n');
  process.exit(2);
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'append') {
    let file = '';
    let event = '';
    const rec = { v: V };
    while (rest.length) {
      const a = rest.shift();
      if (a === '--file') { file = rest.shift() || ''; continue; }
      if (a === '--event') { event = rest.shift() || ''; continue; }
      const eq = a.indexOf('=');
      if (eq <= 0) fail(`append_arg_invalid:${a}`);
      rec[a.slice(0, eq)] = a.slice(eq + 1);
    }
    if (!file || !EVENTS.includes(event)) usage();
    rec.event = event;
    // Coerce the integer fields the CLI carries as strings.
    for (const key of ['dispatch_rc', 'closeout_rc']) {
      if (key in rec) {
        if (!NONNEG_INT.test(String(rec[key]))) fail(`field_${key}_invalid`);
        rec[key] = Number(rec[key]);
      }
    }
    if (!('at' in rec)) rec.at = nowAt();
    appendRecord(file, rec);
    process.stdout.write(JSON.stringify(rec) + '\n');
    return 0;
  }
  if (cmd === 'match') {
    let file = '';
    let runId = '';
    while (rest.length) {
      const a = rest.shift();
      if (a === '--file') { file = rest.shift() || ''; continue; }
      if (a === '--run-id') { runId = rest.shift() || ''; continue; }
      usage();
    }
    if (!file || !runId) usage();
    const verdict = matchRun(file, runId);
    process.stdout.write(JSON.stringify(verdict) + '\n');
    return verdict.status === 'error' ? 2 : 0;
  }
  usage();
}

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`lane-event: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(2);
  }
}

module.exports = { V, EVENTS, validateRecord, parseFile, appendRecord, matchRun, nowAt };