#!/usr/bin/env node
'use strict';

/**
 * Per-event opt-in hook multiplexer (D6 A12).
 *
 * One registration per event replaces N opt-in spawns. On each event:
 *   1. Read hooks/opt-in-manifest.json + user config / AUTOPILOT_HOOK_* env
 *   2. Select enabled stems that match the event + tool matcher
 *   3. Spawn only those children, preserving payload and order
 * Disabled handlers start zero child processes.
 *
 * Usage: node hooks/opt-in-multiplexer.js <EventName>
 * stdin: original hook JSON payload
 * Exit: fail-open 0 on multiplexer errors; otherwise last non-zero child status.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { configPath } = require('../scripts/lib/config-path.js');
const { spawnSync } = require('child_process');

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT
  || path.resolve(__dirname, '..');

// Closed table: event → ordered [{stem, matcher, args[]}]
// Matchers use the same strings as hooks.json. Keep membership in lockstep with
// hooks/opt-in-manifest.json except per-turn-gate, which stays a direct hooks.json
// command (this multiplexer does not forward a Stop decision). askpm-log's
// UserPromptSubmit half is hosted by advisory-relay.js (no extra process);
// its Stop half is this table. 14 unique stems here; mcp-health on two events. askpm-log is `defaultOn` since G6 P3/P5 (explicit off still wins).
// context-budget, dispatch-model-guard and cost-tracker became default-on in
// v2.35.15 and are wired directly in hooks.json.
const EVENT_TABLE = {
  SubagentStart: [{ stem: 'subagent-refill', matcher: '', args: [] }],
  SubagentStop: [{ stem: 'subagent-refill', matcher: '', args: [] }],
  PreToolUse: [
    { stem: 'subagent-refill', matcher: 'Task|Agent|mcp__fleet__dispatch', args: [] },
    { stem: 'branch-protection', matcher: 'Bash', args: [] },
    { stem: 'exec-boundary', matcher: 'Bash', args: [] },
    { stem: 'commit-secret-scan', matcher: 'Bash', args: [] },
    { stem: 'large-file-warner', matcher: 'Read', args: [] },
    { stem: 'config-protection', matcher: 'Write|Edit', args: [] },
    { stem: 'mcp-health', matcher: 'mcp__.*', args: ['pre'] },
    { stem: 'orchestrator-edit-gate', matcher: 'Edit|Write|NotebookEdit', args: [] },
  ],
  PostToolUse: [
    { stem: 'accumulator', matcher: 'Write|Edit', args: [] },
    { stem: 'test-runner', matcher: 'Write|Edit', args: [] },
    { stem: 'design-quality', matcher: 'Write|Edit', args: [] },
    { stem: 'plan-gap-hint', matcher: 'Bash', args: [] },
  ],
  PostToolUseFailure: [
    { stem: 'mcp-health', matcher: 'mcp__.*', args: ['failure'] },
  ],
  Stop: [
    { stem: 'session-summary', matcher: '', args: [] },
    { stem: 'check-console', matcher: '', args: [] },
    { stem: 'batch-format', matcher: '', args: [] },
    { stem: 'askpm-log', matcher: '', args: [], defaultOn: true },
  ],
};

function isEnabled(stem, userConfig, defaultOn) {
  const envKey = `AUTOPILOT_HOOK_${stem.replace(/-/g, '_').toUpperCase()}`;
  const envVal = process.env[envKey];
  if (envVal === '1' || envVal === 'true') return true;
  if (envVal === '0' || envVal === 'false' || (defaultOn === true && /^(off|no)$/i.test(envVal || ''))) return false;
  const hooks = userConfig && userConfig.hooks;
  if (hooks && Object.prototype.hasOwnProperty.call(hooks, stem)) {
    return hooks[stem] === true || (defaultOn === true && hooks[stem] !== false && !/^(false|0|off|no)$/i.test(String(hooks[stem])));
  }
  return defaultOn === true;
}

function matcherHits(matcher, toolName) {
  if (!matcher || matcher === '' || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName || '');
  } catch (_e) {
    return false;
  }
}

// post-tool-chain asks this first: with nothing enabled for this tool the multiplexer is not started at all.
function hasEnabled(eventName, toolName) {
  let userConfig = {};
  try { userConfig = JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch (_e) { /* empty */ }
  return (EVENT_TABLE[eventName] || []).some((reg) => isEnabled(reg.stem, userConfig, reg.defaultOn)
    && matcherHits(reg.matcher, toolName));
}

function main() {
  const eventName = process.argv[2];
  if (!eventName || !EVENT_TABLE[eventName]) {
    process.exit(0);
  }

  let userConfig = {};
  try {
    userConfig = JSON.parse(
      fs.readFileSync(configPath(), 'utf8'),
    );
  } catch (_e) { /* empty */ }

  const payloadBuf = fs.readFileSync(0);
  let toolName = '';
  try {
    const payload = JSON.parse(payloadBuf.toString('utf8') || '{}');
    toolName = payload.tool_name || payload.toolName || '';
  } catch (_e) { /* unmatched matchers treated carefully below */ }

  const ran = [];
  let exit2Child = null;
  let nonZeroExit = null;
  for (const reg of EVENT_TABLE[eventName]) {
    if (!isEnabled(reg.stem, userConfig, reg.defaultOn)) continue;
    if (!matcherHits(reg.matcher, toolName)) continue;
    const script = path.join(PLUGIN_ROOT, 'hooks', `${reg.stem}.js`);
    if (!fs.existsSync(script)) continue;
    const child = spawnSync(process.execPath, [script, ...reg.args], {
      input: payloadBuf,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT },
      maxBuffer: 16 * 1024 * 1024,
    });
    ran.push(child);
    if (child.stderr && child.stderr.length) process.stderr.write(child.stderr);
    if (typeof child.status === 'number') {
      if (child.status === 2) {
        exit2Child = child;
      } else if (child.status !== 0) {
        nonZeroExit = child.status;
      }
    }
  }

  if (exit2Child) {
    if (exit2Child.stdout && exit2Child.stdout.length) {
      process.stdout.write(exit2Child.stdout);
    }
    process.exit(2);
  }

  if (typeof nonZeroExit === 'number') {
    process.exit(nonZeroExit);
  }

  const contexts = [];
  let mergedDecision = null;
  let mergedReason;
  for (const child of ran) {
    if (!child.stdout || !child.stdout.length) continue;
    let obj;
    try {
      obj = JSON.parse(child.stdout.toString('utf8'));
    } catch (_e) {
      continue;
    }
    const hso = obj && obj.hookSpecificOutput;
    if (!hso || typeof hso !== 'object') continue;
    if (typeof hso.additionalContext === 'string') {
      contexts.push(hso.additionalContext);
    }
    const decision = hso.permissionDecision;
    if (decision === 'deny') {
      mergedDecision = 'deny';
      if (typeof hso.permissionDecisionReason === 'string') {
        mergedReason = hso.permissionDecisionReason;
      } else {
        mergedReason = undefined;
      }
    } else if (decision === 'ask' && mergedDecision !== 'deny') {
      mergedDecision = 'ask';
      if (typeof hso.permissionDecisionReason === 'string') {
        mergedReason = hso.permissionDecisionReason;
      } else {
        mergedReason = undefined;
      }
    }
  }
  if (contexts.length || mergedDecision) {
    const hookSpecificOutput = {
      hookEventName: eventName,
    };
    if (contexts.length) {
      hookSpecificOutput.additionalContext = contexts.join('\n');
    }
    if (mergedDecision) {
      hookSpecificOutput.permissionDecision = mergedDecision;
      if (typeof mergedReason === 'string') {
        hookSpecificOutput.permissionDecisionReason = mergedReason;
      }
    }
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput })}\n`);
  }
  process.exit(0);
}

module.exports = { hasEnabled };

if (require.main === module) {
  try {
    main();
  } catch (_e) {
    process.exit(0);
  }
}
