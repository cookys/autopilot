'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { isNeverAskSeat, memberOf } = require('../lib/ask-guard.js');

const DEFAULT_CAP_MS = 5000;

// ---- Observe-only mode for the foundation-seat guards inside the post-tool-chain ----
// In the chain a member's stdin is already consumed, so capSelf's capped child read an empty
// payload and the guard judged nothing. The chain now runs its members in-process (the
// member-cap marker below), so the guards judge again; until the 2026-12-26 readout they only
// RECORD what they would do (seat-cap-observe.jsonl). The constant is the switch: AUTOPILOT_
// SEAT_CAP_MODE=enforce switches to real blocking early, every other value keeps the constant.
const DEFAULT_SEAT_CAP_MODE = 'observe';
const MEMBER_CAP = Symbol.for('autopilot.post-tool-chain.member-cap');
const OBSERVE_HOOKS = new Set(['depth0-delegate-gate', 'decision-recall-guard']);
const OBSERVE_MAX_BYTES = 5 * 1024 * 1024;

function seatCapMode(env) {
  return String((env || process.env).AUTOPILOT_SEAT_CAP_MODE || '').trim() === 'enforce' ? 'enforce' : DEFAULT_SEAT_CAP_MODE;
}

// True while a post-tool-chain member runs on this thread (set by post-tool-chain-lib.js).
function inChain() {
  return typeof globalThis[MEMBER_CAP] === 'function';
}

// 基礎席 + in the chain + one of the two guards: judge as usual, but never block, print or
// log — the exit records one seat-cap-observe.jsonl row instead.
function observeOnly(hook, env) {
  if (seatCapMode(env) !== 'observe' || !OBSERVE_HOOKS.has(hook) || !inChain()) return false;
  return isNeverAskSeat(env || process.env);
}

// Chain-side form (post-tool-chain-lib.js settles a member after the marker is gone): the
// chain runs in the chain by definition, so only the mode, the hook and the seat are checked.
function observeIncomplete(hook, env) {
  const e = env || process.env;
  return seatCapMode(e) === 'observe' && OBSERVE_HOOKS.has(hook) && isNeverAskSeat(e);
}

// Default row destination, beside the other hook state files.
function observeFile(env) {
  const e = env || process.env;
  const state = e.XDG_STATE_HOME || path.join(e.HOME || os.homedir(), '.local', 'state');
  return path.join(state, 'autopilot', 'seat-cap-observe.jsonl');
}

// The seat's member part (pm--claude), from the env the fleet rails export; no whoami here.
function seatName(env) {
  const e = env || process.env;
  const raw = String(e.FLEET_ADDRESS || e.AUTOPILOT_FLEET_ADDRESS || '').replace(/@.*$/, '').trim();
  try { return memberOf(raw) || raw; } catch { return raw; }
}

// One observe row: {at, seat, hook, rule, would, sub} — never the command, paths, reason text
// or hashes. Best-effort: a failed write must never change the tool call. Rotated once past 5 MB.
function recordObserve(row, env) {
  try {
    const file = observeFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size > OBSERVE_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch { /* nothing to rotate */ }
    const line = JSON.stringify({
      at: new Date().toISOString(),
      seat: seatName(env),
      hook: row.hook,
      rule: row.rule,
      would: row.would,
      sub: !!row.sub,
    });
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
  } catch { /* observe must never change the tool call */ }
}

// A patrol row is best-effort: a broken notice path must not change the gate result.
function writePatrol(gate, reason) {
  try {
    const agg = require('../stop-aggregator-lib.js');
    agg.notifyPatrol(process.env, gate, reason);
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
// Not a foundation seat, already the capped child, or a post-tool-chain member (the chain
// caps its members itself and hands them the payload through fd 0): return immediately.
// The child inherits stdin. The parent never reads it, so the timeout covers a read
// on a pipe the caller writes and never closes. When this process handled the run it
// exits and does not return.
function capSelf(scriptPath) {
  // A chain member already runs capped in-process: spawn nothing, judge here. The child would
  // inherit a stdin the chain has already read and judge an empty payload.
  if (inChain()) return;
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

module.exports = { capSelf, observeOnly, observeIncomplete, recordObserve, observeFile, seatCapMode };
