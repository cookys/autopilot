#!/usr/bin/env node
'use strict';
/**
 * stop-aggregator — Stop (M0, plan pm:knowledge/plans/2026-12-02-mechanize-backlog-gates.md#M0). Default-on.
 *
 * One registration for every blocking Stop hook. Optional argv: member stems to run instead of all of
 * hooks/stop-aggregator-lib.js MEMBERS (hooks.json names them, in MEMBERS order). See the lib for the rules:
 * one charge per actual block, at most 2 blocks per turn, fail-open with a patrol notice, one audit row per decision.
 */
const fs = require('fs');
const { run } = require('./stop-aggregator-lib.js');
// One {"kind":"proc"} row for this process at exit (hooks/_shared/proc-row.js, 單 01M9V94HT5PSXH5PH9X1P428SF);
// the lib notes each member that ran.
require('./_shared/proc-row.js').arm('stop-aggregator');

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

run(readStdin(), { members: process.argv.slice(2) }).then((r) => {
  if (r.stdout) fs.writeSync(1, r.stdout);
  process.exitCode = r.exit;
});
