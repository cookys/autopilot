#!/usr/bin/env node
'use strict';
// pm-address.js — the PM seat's fleet address, read from this host's settings (never a built-in name).
//   pmAddress(env) -> "namespace/courier/member" (or the bare value of the env override), or null when nothing is set.
// Order: AUTOPILOT_PM_SEAT, else `decision_pm_seat` in the fleet decisions.toml (hooks/lib/pm-seat.js pmCurrentSeat).
// decision_pm_legacy_seats is never a send target: with only that key set the result is null.
// CLI: prints the address, or MISSING on stderr and exit 1.
const MISSING = '沒有設定 PM 席位：請在 ~/.config/fleet/decisions.toml 設 decision_pm_seat，或設環境變數 AUTOPILOT_PM_SEAT';

function pmAddress(env = process.env) {
  const own = String(env.AUTOPILOT_PM_SEAT || '').trim();
  if (own) return own;
  return require('../../hooks/lib/pm-seat.js').pmCurrentSeat(env);
}

module.exports = { pmAddress, MISSING };

if (require.main === module) {
  const address = pmAddress();
  if (address) process.stdout.write(`${address}\n`);
  else { process.stderr.write(`${MISSING}\n`); process.exitCode = 1; }
}
