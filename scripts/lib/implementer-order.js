#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const routing = require('./routing-table');
const quota = require('./quota-table');
const exclude = require('./engine-exclude');

function readOrder() { return routing.load().implementer_order?.tiers || []; }
function availableBinary(seat) {
  const vars = { agy: 'AGY_BIN', codex: 'CODEX_BIN', grok: 'GROK_BIN', kimi: 'KIMI_BIN', claude: 'CLAUDE_BIN' };
  if (!vars[seat.key]) return true;
  const bin = process.env[vars[seat.key]] || seat.key;
  return spawnSync('which', [bin], { stdio: 'ignore' }).status === 0;
}
function orderedSeats() {
  let rows = null;
  if (process.env.AUTOPILOT_FLEET_QUOTA_JSON_FILE) {
    try { rows = JSON.parse(fs.readFileSync(process.env.AUTOPILOT_FLEET_QUOTA_JSON_FILE, 'utf8')); } catch { rows = []; }
  }
  const pace = quota.paceFromQuota({ rows }).pace.rows;
  const used = key => pace.find(r => r.pool === key)?.used_pct ?? Infinity;
  return readOrder().flatMap(tier => {
    const seats = [...(tier.seats || [])];
    if (tier.pick === 'most_remaining') seats.sort((a, b) => used(a.key) - used(b.key));
    return seats;
  });
}
function isCodeBrief(text) { return /^任務類型：\s*純程式碼/m.test(String(text || '')); }
function cnLimitReason(seat, { cwd, code } = {}) {
  const s = seat || {};
  if (!/minimax|kimi|moonshot/i.test([s.runner, s.model, s.endpoint].join(' '))) return '';
  if (!require('./cn-model-dispatch-gate').CN_REPO_ALLOWLIST.includes(require('./game-repo-gate').repoSlugOf(cwd))) return 'MiniMax、Kimi 只限 fleet、autopilot';
  if (!code) return 'MiniMax、Kimi 只限純程式碼任務（任務書寫「任務類型：純程式碼」）';
  return '';
}
function chooseCloud() {
  const skip = new Set((process.env.AUTOPILOT_IMPLEMENTER_SKIP || '').split(',').map(x => x.trim()));
  const exclusions = exclude.loadExclusions();
  for (const seat of orderedSeats()) {
      if (skip.has(seat.key) || !availableBinary(seat) || exclusions.some(x => exclude.matches(x.toLowerCase(), seat)) || cnLimitReason(seat, { cwd: process.cwd(), code: process.env.AUTOPILOT_TASK_KIND === 'code' })) continue;
      const run = (file, args) => spawnSync(process.execPath, [path.join(__dirname, file), ...args], { stdio: 'ignore' }).status;
      if (run('quota-skip.js', ['check', '--runner', seat.runner, '--model', seat.model]) === 0) continue;
      if (run('pool-mech-route.js', ['private-model-ok', '--model', seat.model, ...(seat.endpoint ? ['--endpoint', seat.endpoint] : [])]) !== 0) continue;
      // A published role pool that does not list the model would make resolve-dispatch exit 3:
      // pass over the seat instead. The roster gate itself is unchanged.
      if (run('../model-pool.js', ['consult', '--role', 'implementer', '--model', seat.model, '--runner', seat.runner]) !== 0) continue;
      const { key, ...entry } = seat;
      return { ...entry, mode: 'default', agent: '', source: 'implementer-order' };
  }
  return null;
}
if (require.main === module) {
  if (process.argv[2] !== 'resolve') process.exitCode = 2;
  else { const seat = chooseCloud(); if (seat) console.log(JSON.stringify(seat)); else process.exitCode = 1; }
}
module.exports = { readOrder, orderedSeats, chooseCloud, isCodeBrief, cnLimitReason };
