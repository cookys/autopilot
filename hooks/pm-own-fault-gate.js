#!/usr/bin/env node
'use strict';
require('./_shared/hook-log.js').armStats('pm-own-fault-gate', module);
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parse, splitTurns, judge, readTail } = require('./lib/pm-own-fault-judge.js');
const { gateHint } = require('./lib/gate-hint.js');
function record(env, result, blocked) {
  try {
    const base = env.AUTOPILOT_STATE_DIR || path.join(env.HOME || os.homedir(), '.autopilot');
    const dir = path.join(base, 'state'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'pm-own-fault-gate.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...result, ...(blocked ? { blocked: true } : {}) }) + '\n', { mode: 0o600 });
  } catch { /* fail open */ }
}
function main(raw, env = process.env) {
  const mode = String(env.AUTOPILOT_PM_OWN_FAULT_GATE || 'block').trim().toLowerCase();
  if (mode === 'off') return null;
  const addr = String(env.AUTOPILOT_FLEET_ADDRESS || env.FLEET_ADDRESS || '').trim().replace(/@.*$/, '').split('/').pop();
  if (addr !== 'pm--claude') return null;
  let payload; try { payload = JSON.parse(raw || '{}'); } catch { return null; }
  let turns; try { turns = splitTurns(parse(readTail(payload.transcript_path))); } catch { return null; }
  if (!turns.length) return null;
  const result = judge(turns[turns.length - 1]);
  if (!result.phrase) return null;
  if (mode !== 'block') {
    record(env, result, false);
    return null;
  }
  if (result.has_mechanism) return null;
  record(env, result, true);
  return { decision: 'block', reason: '認錯後請補一張機制單、規則提交或計畫步驟。可通過的做法（任一）：用 fleet MCP 的 dispatch 工具開機制單（例：dispatch to=<負責席> size=S parent=<原單> task="<要加的腳本、hook 或規則>"）；或 git commit 一份規則檔改動；或寫入 knowledge/plans/ 的計畫步驟。' + gateHint('建立機制單、提交規則或寫入計畫步驟', 'hooks/README.md') };
}
if (require.main === module) {
  try { const out = main(fs.readFileSync(0, 'utf8')); if (out) process.stdout.write(JSON.stringify(out) + '\n'); } catch { /* fail open */ }
}
module.exports = { main };
