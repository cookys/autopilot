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
 *
 * claude-home-read-guard is deliberately NOT here (PM 01MAMMZCG48GFQ4N274SKRSXD9): when it times out or crashes the
 * call is allowed and the chain leaves one timeout record for it (the ordinary non-must-finish row); it is not
 * remembered for the 120 s resend check. A block IT judged still stands.
 */
const fs = require('fs');

const INCOMPLETE_DENIES = new Set(['cn-cli-outbound-guard', 'depth0-delegate-gate']);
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
