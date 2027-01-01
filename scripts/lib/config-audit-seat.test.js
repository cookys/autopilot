'use strict';
// t2_gap_over_window under the window-derived T2 (PM ruling 2026-11-29): the formula T2 is never flagged; only an env t2 is.
require('./test-tmp').isolateTmp('cas-');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { audit } = require('./config-audit');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-seat-'));
const file = path.join(dir, 'config.json');
fs.writeFileSync(file, JSON.stringify({ context_budget: { t2_pct_by_seat: { pm: 25 } } }));
function check(seat, env = {}) {
  return audit({ configFile: file, home: dir, env, seat, contextWindow: 1000000, resolve: () => ({ configured: 320000 }) }).findings.find(f => f.rule === 't2_gap_over_window');
}
assert.equal(check('pm'), undefined); // audit only flags an env t2; the window-derived formula T2 (per-seat pct, else t2_ratio) is never flagged
assert.equal(check(undefined), undefined);
assert.match(check('pm', { AUTOPILOT_CONTEXT_BUDGET_T2: '300000' }).detail, /t2 300000 \(env AUTOPILOT_CONTEXT_BUDGET_T2\)/); // negative control: env t2 past the point
assert.equal(check('pm', { AUTOPILOT_CONTEXT_BUDGET_T2: '150000' }), undefined);
console.log('PASS config-audit seat: 4 cases');
