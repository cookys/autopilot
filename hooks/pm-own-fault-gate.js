#!/usr/bin/env node
'use strict';
require('./_shared/hook-log.js').armStats('pm-own-fault-gate', module);
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parse, splitTurns, judge } = require('./lib/pm-own-fault-judge.js');
const { gateHint } = require('./lib/gate-hint.js');
function main(raw, env = process.env) {
  const mode = String(env.AUTOPILOT_PM_OWN_FAULT_GATE || 'log').trim().toLowerCase();
  if (mode === 'off') return null;
  const addr = String(env.AUTOPILOT_FLEET_ADDRESS || env.FLEET_ADDRESS || '').trim().replace(/@.*$/, '').split('/').pop();
  if (addr !== 'pm--claude') return null;
  let payload; try { payload = JSON.parse(raw || '{}'); } catch { return null; }
  let turns; try { turns = splitTurns(parse(fs.readFileSync(payload.transcript_path, 'utf8'))); } catch { return null; }
  if (!turns.length) return null;
  const result = judge(turns[turns.length - 1]);
  if (!result.phrase) return null;
  if (mode !== 'block') {
    try {
      const base = env.AUTOPILOT_STATE_DIR || path.join(env.HOME || os.homedir(), '.autopilot');
      const dir = path.join(base, 'state'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(path.join(dir, 'pm-own-fault-gate.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...result }) + '\n', { mode: 0o600 });
    } catch { /* fail open */ }
    return null;
  }
  if (result.has_mechanism) return null;
  return { decision: 'block', reason: '認錯後請補一張機制單、規則提交或計畫步驟。' + gateHint('建立機制單、提交規則或寫入計畫步驟', 'hooks/README.md') };
}
if (require.main === module) {
  try { const out = main(fs.readFileSync(0, 'utf8')); if (out) process.stdout.write(JSON.stringify(out) + '\n'); } catch { /* fail open */ }
}
module.exports = { main };
