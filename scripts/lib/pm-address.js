#!/usr/bin/env node
'use strict';
// pm-address.js — the PM seat's fleet address, read from this host's settings (never a built-in name).
//   pmAddress(env) -> "namespace/courier/member" (or the bare value of the env override), or null when nothing is set.
// Order: AUTOPILOT_PM_SEAT, else `pm_seat` in ~/.autopilot/config.json (scripts/lib/config-path.js),
// else `decision_pm_seat` in the fleet decisions.toml (hooks/lib/pm-seat.js pmCurrentSeat).
// decision_pm_legacy_seats is never a send target: with only that key set the result is null.
// CLI: prints the address, or MISSING on stderr and exit 1.
const MISSING = '沒有設定 PM 席位：請在 ~/.autopilot/config.json 設 pm_seat、設環境變數 AUTOPILOT_PM_SEAT，或在 ~/.config/fleet/decisions.toml 設 decision_pm_seat';

// The pm_seat value from this host's config.json, or null when the file is absent,
// unreadable, not JSON, or pm_seat is not a non-empty string. Never guessed.
function readConfigPmSeat(env = process.env) {
  try {
    const { configPath } = require('./config-path.js');
    const cfg = JSON.parse(require('fs').readFileSync(configPath({ env }), 'utf8'));
    return typeof cfg.pm_seat === 'string' && cfg.pm_seat.trim() ? cfg.pm_seat.trim() : null;
  } catch (_error) {
    return null;
  }
}

function pmAddress(env = process.env) {
  const own = String(env.AUTOPILOT_PM_SEAT || '').trim();
  if (own) return own;
  const fromConfig = readConfigPmSeat(env);
  if (fromConfig) return fromConfig;
  return require('../../hooks/lib/pm-seat.js').pmCurrentSeat(env);
}

module.exports = { pmAddress, readConfigPmSeat, MISSING };

if (require.main === module) {
  const address = pmAddress();
  if (address) process.stdout.write(`${address}\n`);
  else { process.stderr.write(`${MISSING}\n`); process.exitCode = 1; }
}
