#!/usr/bin/env node
'use strict';

/**
 * hooks/bg-quiet-sweep.js — Sweep bg-quiet receipts on Stop and UserPromptSubmit.
 *
 * - For each <id>.ok: cancel its fleet watch (FLEET_BIN honoured, 500ms total budget for all cancels (R8),
 *   failures ignored) and rename to <id>.ok.swept.
 * - For each <id>.fail: rename to <id>.fail.swept (never cancel).
 * - On UserPromptSubmit only: emit additionalContext listing swept receipts.
 * - On Stop: emit nothing.
 * - Fail-open on any error; fast exit 0 when queue dir does not exist.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const raw = readStdin();
  let payload = {};
  if (raw && raw.trim()) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = {};
    }
  }

  const eventName = payload.hook_event_name || payload.event || '';
  const sessionId =
    process.env.CLAUDE_CODE_SESSION_ID || payload.session_id || 'default';
  const runtimeDir = process.env.XDG_RUNTIME_DIR || '/dev/shm';
  const queueDir = path.join(runtimeDir, 'autopilot', 'bg-quiet', sessionId);

  if (!fs.existsSync(queueDir)) {
    return;
  }

  // Quiet-wait (hooks/quiet-wait-wake.js, same _shared/quiet-wait.js decision): if this
  // UserPromptSubmit is a subagent that only waits on its own background work, that hook
  // blocks the prompt and the sweep's additionalContext would be thrown away with it — while
  // the .ok/.fail renames had already happened. Never consume the queue for a blocked event.
  try { if (eventName === 'UserPromptSubmit' && require('./_shared/quiet-wait.js').willHold(payload)) process.exit(0); } catch {}

  let entries;
  try {
    entries = fs.readdirSync(queueDir);
  } catch {
    return;
  }

  const fleetBin = process.env.FLEET_BIN || 'fleet';
  const sweptLines = [];
  const cancelEnd = Date.now() + 500;

  for (const name of entries.sort()) {
    if (name.endsWith('.tmp')) continue;
    const isOk = name.endsWith('.ok');
    const isFail = name.endsWith('.fail');
    if (!isOk && !isFail) continue;

    const id = name.slice(0, isOk ? -3 : -5);
    const fullPath = path.join(queueDir, name);
    const sweptPath = `${fullPath}.swept`;
    const metaPath = path.join(queueDir, `${id}.json`);

    let receipt = {};
    try {
      receipt = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    } catch {}

    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch {}

    const cancelLeft = cancelEnd - Date.now(); // read once: a second read can reach 0, and timeout 0 means no timer
    if (isOk && meta.watch_id && cancelLeft > 0) {
      try {
        execFileSync(fleetBin, ['watch', '--cancel', String(meta.watch_id)], {
          timeout: Math.max(1, cancelLeft),
          killSignal: 'SIGKILL',
          stdio: 'ignore',
        });
      } catch {
        // Fail-open: ignore cancel errors
      }
    }

    try {
      fs.renameSync(fullPath, sweptPath);
    } catch {
      continue;
    }

    const label = receipt.label || meta.label || id;
    const status = isOk ? 'ok' : 'fail';
    const rc = receipt.rc !== undefined ? receipt.rc : isOk ? 0 : 1;
    const logPath = meta.log || path.join(queueDir, `${id}.log`);
    sweptLines.push(`${label} ${status} rc=${rc} log=${logPath}`);
  }

  if (eventName === 'UserPromptSubmit' && sweptLines.length > 0) {
    const out = {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: `bg-quiet receipts:\n${sweptLines.join('\n')}`,
      },
    };
    process.stdout.write(JSON.stringify(out) + '\n');
  }
}

try {
  main();
} catch {
  // Fail-open
}
process.exit(0);
