'use strict';

// node --require: decide before loading the hook, including scripts that never arm stats.
const fs = require('node:fs');
const path = require('node:path');
const { registry } = require('./gate-registry.js');
const { recordGate, gateResult, tapStdinOnce, observeOutput } = require('./hook-log.js');
const gate = path.basename(process.argv[1], '.js');
// One {"kind":"proc"} row per process at exit (單 01M9V94HT5PSXH5PH9X1P428SF); arming here covers
// every guard that hooks.json or fleet-hook-run.sh starts with this preload. Idempotent per process.
require('./proc-row.js').arm(gate);
const action = registry(path.dirname(process.argv[1]))(gate);

function stdin() {
  try { if (!process.stdin.isTTY) return fs.readFileSync(0); } catch { /* unavailable */ }
}

if (action.startsWith('skipped_')) {
  if (process.env.AUTOPILOT_GATE_EVENTS !== 'off') recordGate(gate, action, 0, stdin());
  process.exit(0);
}
if (action === 'run' && process.env.AUTOPILOT_GATE_EVENTS !== 'off') {
  let input;
  tapStdinOnce(raw => { input = raw; });
  observeOutput((code, out) => {
    recordGate(gate, gateResult(code, out), process.uptime() * 1000, input ?? stdin());
  });
}
