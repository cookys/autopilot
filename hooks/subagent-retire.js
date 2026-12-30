#!/usr/bin/env node
/**
 * subagent-retire — SubagentStop, advisory only, fail-open.
 * Retire a subagent that has compacted >= 2 times or whose context reached
 * >= 250000 tokens, and replace it with a fresh dispatch. Never denies:
 * output is additionalContext/stderr only, exit 0 on every path.
 * Fleet-Task: 01MAWK09CCK6Q6D5X9TJ4MPBHS
 */
'use strict';

if (String(process.env.AUTOPILOT_SUBAGENT_RETIRE_MODE || '').trim().toLowerCase() === 'off') process.exit(0);

try {
  let raw;
  try { raw = fs_read0(); } catch { raw = ''; }
  let input = {};
  try { input = JSON.parse(raw || '{}'); } catch { process.exit(0); }
  const { ownTranscriptPath, analyzeTranscriptFile, retireAdvice } = require('./lib/subagent-retire.js');
  const tp = ownTranscriptPath(input);
  if (!tp) process.exit(0);
  const stats = analyzeTranscriptFile(tp);
  if (stats.unreadable) process.exit(0);
  const advice = retireAdvice(stats);
  if (!advice) process.exit(0);
  process.stderr.write(advice + '\n');
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SubagentStop', additionalContext: advice },
  }) + '\n');
  process.exit(0);
} catch (e) {
  // Fail-open: advisory only, never block a subagent stop.
  process.stderr.write(`subagent-retire: ${e && e.message ? e.message : e} — allowing (fail-open)\n`);
  process.exit(0);
}

function fs_read0() {
  const fs = require('fs');
  try { return fs.readFileSync(0, 'utf8'); } catch { return fs.readFileSync('/dev/stdin', 'utf8'); }
}
