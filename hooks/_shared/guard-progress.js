'use strict';
/**
 * guard-progress — what a guard that must not fail open tells the hook chain while it judges
 * (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q).
 *
 * The chain blocks the call when one of INCOMPLETE_DENIES timed out or crashed, and replaces the tool's output when
 * INCOMPLETE_COVERS did. A guard that also carries rules which
 * may fail open reports { settled: true } once the part that must finish is judged. Inside the chain the report goes to
 * a function the chain put on globalThis; a guard started as its own process writes one JSON line to the descriptor
 * named by `--progress-fd=<n>`. Without either, nothing happens.
 */
const fs = require('fs');

const INCOMPLETE_DENIES = new Set(['cn-cli-outbound-guard', 'depth0-delegate-gate', 'claude-home-read-guard']);
const INCOMPLETE_COVERS = 'secret-output-redact';
const INCOMPLETE_REASON = '檢查逾時，請把命令拆短或寫明確路徑再跑';
const REPORTER = Symbol.for('autopilot.guard-progress');

function denyText(reason = INCOMPLETE_REASON) {
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })}\n`;
}

function report(state) {
  try {
    if (typeof globalThis[REPORTER] === 'function') { globalThis[REPORTER](state); return; }
    const arg = process.argv.find((a) => /^--progress-fd=\d{1,3}$/.test(a));
    if (arg) fs.writeSync(Number(arg.slice(14)), `${JSON.stringify(state)}\n`);
  } catch { /* the chain then treats the guard as not finished */ }
}

module.exports = { INCOMPLETE_DENIES, INCOMPLETE_COVERS, INCOMPLETE_REASON, REPORTER, denyText, report };
