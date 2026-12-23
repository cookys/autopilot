#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolveStateDir, status } = require('../scripts/native-msg-outbox');
const { mkdirp } = require('../scripts/lib/safe-mkdirp');

// The one reviewed whole-env use in this hook (no-env-serialisation whitelist); everything below reads
// named keys off this alias or passes it to the outbox, never the live `process` object.
const env = process.env;

function main() {
  // R8 S3: this seat sends its own identity-needing rows in-process (flushSeat, capped), then restart the
  // drainer for identity-free rows (no-op when it runs, none is pending, or it was kicked < 5 s ago).
  try {
    const wo = require('../scripts/lib/fleet-write-outbox.js');
    // The seat just wrote progress/result for one task through the tool that fired this hook: every queued
    // `task update` for THAT task is older than what the hub already has -> supersede it (not other tasks).
    let ev = {}; try { ev = JSON.parse(fs.readFileSync(0, 'utf8')) || {}; } catch { /* no payload */ }
    const wroteTask = /__task_(progress|result)$/.test(ev.tool_name || '') ? String((ev.tool_input || {}).task_id || '') : '';
    wo.flushSeat(env, { maxRows: 3, budgetMs: 2000, minGapMs: 0, wroteTask });
    // Kick the drainer only when an identity-free row is pending: it runs as nobody's ancestor, so a queue of
    // seat-only rows is useless to it (flushSeat above already sent those in-process).
    if (wo.pending(env).some((r) => !wo.needsSeat(r))) wo.kick(env);
  } catch { /* fail-open */ }
  try {
    const stateDir = resolveStateDir();
    const st = status(stateDir);
    if (!st || st.pending <= 0) return;

    mkdirp(stateDir);
    const stampPath = path.join(stateDir, 'native-msg-flush.stamp');
    try {
      const stat = fs.statSync(stampPath);
      if (Date.now() - stat.mtimeMs < 60000) {
        return;
      }
    } catch {
      // stamp does not exist yet
    }

    fs.writeFileSync(stampPath, String(Date.now()), 'utf8');

    const outboxScript = path.resolve(__dirname, '../scripts/native-msg-outbox.js');
    const child = spawn(process.execPath, [outboxScript, 'flush'], {
      detached: true,
      stdio: 'ignore',
      env,
    });
    child.unref();
  } catch {
    // fail-open
  }
}

main();
process.exit(0);
