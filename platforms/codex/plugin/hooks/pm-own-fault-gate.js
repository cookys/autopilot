#!/usr/bin/env node
'use strict';
require('./_shared/hook-log.js').armStats('pm-own-fault-gate', module);
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parse, splitTurns, judge, readTail } = require('./lib/pm-own-fault-judge.js');
const { gateHint } = require('./lib/gate-hint.js');
const { thisSeat } = require('./lib/pm-seat.js');
function record(env, result, blocked, mode) {
  try {
    const base = env.AUTOPILOT_STATE_DIR || path.join(env.HOME || os.homedir(), '.autopilot');
    const dir = path.join(base, 'state'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'pm-own-fault-gate.jsonl'), JSON.stringify({ at: new Date().toISOString(), evaluated: true, hit: !!result.phrase, mode, ...(result.phrase ? result : {}), ...(blocked ? { blocked: true } : {}) }) + '\n', { mode: 0o600 });
  } catch (err) {
    try {
      require('./_shared/hook-log.js').logDecision({ hook: 'stop-aggregator', rule: 'pm-own-fault-gate:state-write', decision: 'warn', intercepted: false, reason: `state write failed: ${err.code || 'unknown'}` }, { env });
    } catch { /* fail open even if hook-log is unavailable */ }
  }
}
function main(raw, env = process.env) {
  const mode = String(env.AUTOPILOT_PM_OWN_FAULT_GATE || 'block').trim().toLowerCase();
  if (mode === 'off') return null;
  // Seat via the shared resolver: a DEFINED FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS env is
  // authoritative (malformed = unresolvable, never repaired); when NEITHER is defined the
  // resolver falls back to `fleet whoami --session` (seat sessions set only FLEET_SEAT, so the
  // old env-only read returned '' here and the gate never evaluated on the PM seat).
  const seat = thisSeat(env);
  const addr = seat ? seat.split('/').pop() : '';
  if (addr !== 'pm--claude') return null;
  let payload; try { payload = JSON.parse(raw || '{}'); } catch { return null; }
  let turns; try { turns = splitTurns(parse(readTail(payload.transcript_path))); } catch { return null; }
  if (!turns.length) return null;
  const result = judge(turns[turns.length - 1]);
  const blocked = !!result.phrase && mode === 'block' && !result.has_mechanism;
  record(env, result, blocked, mode === 'block' ? 'block' : 'log-only');
  if (!result.phrase) return null;
  if (mode !== 'block') {
    return null;
  }
  if (result.has_mechanism) return null;
  return { decision: 'block', reason: '認錯後請補一張機制單、規則提交或計畫步驟。可通過的做法（任一）：用 fleet MCP 的 dispatch 工具開機制單（例：dispatch to=<負責席> size=S parent=<原單> task="<要加的腳本、hook 或規則>"）；或 git commit 一份規則檔改動；或寫入 knowledge/plans/ 的計畫步驟。' + gateHint('建立機制單、提交規則或寫入計畫步驟', 'hooks/README.md') };
}
if (require.main === module) {
  try { const out = main(fs.readFileSync(0, 'utf8')); if (out) process.stdout.write(JSON.stringify(out) + '\n'); } catch { /* fail open */ }
}
module.exports = { main };
