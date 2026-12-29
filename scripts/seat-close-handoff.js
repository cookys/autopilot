#!/usr/bin/env node
'use strict';
/**
 * seat-close-handoff: conditional seat-close hook interface (plan docs/plans/2026-12-01-seat-handoff-files.md, P4).
 *   node scripts/seat-close-handoff.js --seat S --role R [--seat-lease-id L] [--note-file F] [--note-wait-sec 60]
 * Best-effort waits up to --note-wait-sec (default 60) for --note-file JSON; on timeout or reject, writes
 * mechanical section (carrying previous model section if present). Re-computes work_cursor after write;
 * outputs one JSON line: { close: "ok"|"cancel", reason, file, work_cursor }. Does NOT call seatctl.
 */
const fs = require('fs');
const { write } = require('./handoff-write.js');

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function parseArgs(argv) {
  const o = {};
  const map = {
    '--seat': 'seat', '--role': 'role', '--seat-lease-id': 'seat_lease_id',
    '--note-file': 'noteFile', '--note-wait-sec': 'noteWaitSec',
    '--session-id': 'session_id', '--cwd': 'cwd', '--source-timeout-ms': 'timeoutMs', '--transcript-path': 'transcriptPath',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = map[argv[i]];
    if (!k) return { error: `unknown argument ${argv[i]}` };
    o[k] = argv[++i];
  }
  return o;
}

function waitForNote(noteFile, waitSec) {
  if (!noteFile) return null;
  const deadline = Date.now() + Math.max(0, Number(waitSec)) * 1000;
  for (;;) {
    try {
      const raw = fs.readFileSync(noteFile, 'utf8').trim();
      if (raw) return JSON.parse(raw);
    } catch { /* not ready yet */ }
    if (Date.now() >= deadline) return null;
    sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
}

function run(opts) {
  const env = opts.env || process.env;
  const { seat, role } = opts;
  if (!seat || !role) return { exit: 3, error: 'usage: --seat and --role required' };
  if (!['pm', 'worker'].includes(role)) return { exit: 3, error: '--role must be pm or worker' };

  const waitSec = opts.noteWaitSec !== undefined ? Number(opts.noteWaitSec) : 60;
  const timeoutMs = Number(opts.timeoutMs || env.AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS || 3000);
  const cwd = opts.cwd || process.cwd();
  const noteObj = waitForNote(opts.noteFile, waitSec);

  const baseOpts = {
    seat, role, trigger: 'seat-close', seat_lease_id: opts.seat_lease_id || null,
    session_id: opts.session_id, transcriptPath: opts.transcriptPath, cwd, timeoutMs, env,
  };
  let res = write(noteObj ? { ...baseOpts, noteObj } : baseOpts);
  if (res.exit === 2 && noteObj) res = write(baseOpts);
  if (res.exit !== 0) return { exit: res.exit, error: res.error || 'handoff_write_failed' };

  const writtenCursor = res.result.work_cursor || '';
  const profile = require(`./lib/handoff-profiles/${role}.js`).collect({ seat, timeoutMs, resumeTimeoutMs: Number(opts.timeoutMs || env.AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS || 15000), cwd, env, sessionId: opts.session_id, transcriptPath: opts.transcriptPath });
  const currentCursor = profile.work_cursor || '';
  if (role === 'pm' && ['cached', 'unavailable'].includes(profile.sources.fleet_resume.status)) {
    return { exit: 0, output: { close: 'cancel', reason: 'fleet_resume_unavailable', file: res.result.file, work_cursor: currentCursor } };
  }
  if (currentCursor !== writtenCursor) {
    return {
      exit: 0,
      output: { close: 'cancel', reason: 'work_cursor_changed', file: res.result.file, work_cursor: currentCursor },
    };
  }
  return {
    exit: 0,
    output: { close: 'ok', reason: 'ok', file: res.result.file, work_cursor: writtenCursor },
  };
}

module.exports = { run, parseArgs, waitForNote };

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  if (a.error || !a.seat || !a.role) {
    process.stderr.write(`${a.error || 'usage: --seat --role required'}\n`);
    process.exit(3);
  }
  const r = run(a);
  if (r.error) process.stderr.write(`${r.error}\n`);
  if (r.output) process.stdout.write(`${JSON.stringify(r.output)}\n`);
  process.exit(r.exit);
}
