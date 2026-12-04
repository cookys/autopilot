'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { isNeverAskSeat } = require('../lib/ask-guard.js');

const DEFAULT_CAP_MS = 5000;

// A patrol row is best-effort: a broken notice path must not change the gate result.
function writePatrol(gate, reason) {
  try {
    const agg = require('../stop-aggregator-lib.js');
    const file = agg.patrolPath(process.env);
    if (!file) return;
    agg.appendRow(file, {
      ts: new Date().toISOString(),
      gate,
      seat: agg.seatOf(process.env),
      task_id: null,
      reason,
      kind: 'fail_open',
    });
  } catch { /* notice must never throw */ }
}

// AUTOPILOT_SEAT_CAP_MS may only lower the default, and only as an integer in 100..5000.
function resolveCapMs() {
  const raw = process.env.AUTOPILOT_SEAT_CAP_MS;
  if (raw == null || String(raw).trim() === '') return DEFAULT_CAP_MS;
  if (!/^[0-9]+$/.test(String(raw).trim())) return DEFAULT_CAP_MS;
  const n = Number(String(raw).trim());
  if (n >= 100 && n < DEFAULT_CAP_MS) return n;
  return DEFAULT_CAP_MS;
}

// deny/ask only. allow and additionalContext-only are not refusals.
function permissionDecision(text) {
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const decision = obj.hookSpecificOutput && obj.hookSpecificOutput.permissionDecision;
    return decision === 'deny' || decision === 'ask' ? decision : null;
  } catch {
    return null;
  }
}

// Whole stdout, or any single line, is one complete object. A trailing newline may be absent.
function stdoutIsRefusal(stdout) {
  if (!stdout || !stdout.length) return false;
  const text = stdout.toString('utf8');
  if (permissionDecision(text)) return true;
  for (const line of text.split('\n')) {
    if (permissionDecision(line)) return true;
  }
  return false;
}

function writeCaptured(child) {
  if (child.stdout && child.stdout.length) fs.writeSync(1, child.stdout);
  if (child.stderr && child.stderr.length) fs.writeSync(2, child.stderr);
}

// decision-recall-guard refuses with a finished BLOCKED line on stderr, then exit 2.
function decisionRecallBlocked(stderr) {
  if (!stderr || !stderr.length) return false;
  return /^BLOCKED: .*\n/m.test(stderr.toString('utf8'));
}

// Re-exec this hook under a wall clock so a foundation seat cannot hold the turn open.
// Not a foundation seat, or already the capped child: return immediately.
// The child inherits stdin. The parent never reads it, so the timeout covers a read
// on a pipe the caller writes and never closes. When this process handled the run it
// exits and does not return.
function capSelf(scriptPath) {
  if (!isNeverAskSeat(process.env)) return;
  if (process.env.AUTOPILOT_SEAT_CAP_CHILD === '1') return;
  const child = spawnSync(process.execPath, [scriptPath, ...process.argv.slice(2)], {
    stdio: ['inherit', 'pipe', 'pipe'],
    timeout: resolveCapMs(),
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, AUTOPILOT_SEAT_CAP_CHILD: '1' },
  });
  if (child.error && child.error.code === 'ETIMEDOUT') {
    const gate = path.basename(String(scriptPath), '.js');
    // Exited 2, but a grandchild still holds the pipes, so spawnSync reports ETIMEDOUT.
    if (child.status === 2) {
      writeCaptured(child);
      process.exit(2);
    }
    if (gate === 'decision-recall-guard' && decisionRecallBlocked(child.stderr)) {
      if (child.stderr && child.stderr.length) fs.writeSync(2, child.stderr);
      process.exit(2);
    }
    if (stdoutIsRefusal(child.stdout)) {
      writeCaptured(child);
      process.exit(0);
    }
    const reason = '基礎席這次工具呼叫超過時間上限，已放行（fail-open）並記入 patrol。';
    writePatrol(gate, reason);
    process.stderr.write(`seat-cap: fail-open: ${reason}\n`);
    process.exit(0);
  }
  if (child.stdout && child.stdout.length) fs.writeSync(1, child.stdout);
  if (child.stderr && child.stderr.length) fs.writeSync(2, child.stderr);
  if (child.status === null) process.exit(1);
  process.exit(child.status);
}

module.exports = { capSelf };
