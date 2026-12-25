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
const { spawnSync } = require('child_process');
const optIn = require('./_shared/opt-in.js');

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT
  || path.resolve(__dirname, '..');

// Closed table: event → ordered [{stem, matcher, args[]}]
// Matchers use the same strings as hooks.json. Keep membership in lockstep with
// hooks/opt-in-manifest.json except per-turn-gate, which stays a direct hooks.json
// command (this multiplexer does not forward a Stop decision). askpm-log's
// UserPromptSubmit half is hosted by advisory-relay.js (no extra process);
// its Stop half is this table. 13 unique stems here. askpm-log is `defaultOn` since G6 P3/P5 (explicit off still wins).
// context-budget, dispatch-model-guard and cost-tracker became default-on in
// v2.35.15 and are wired directly in hooks.json. An empty event list (the
// batch-E teardown emptied UserPromptSubmit) ends the run silently with no output.
const EVENT_TABLE = {
  UserPromptSubmit: [],
  PreToolUse: [
    { stem: 'branch-protection', matcher: 'Bash', args: [] },
    { stem: 'exec-boundary', matcher: 'Bash', args: [] },
    { stem: 'commit-secret-scan', matcher: 'Bash', args: [] },
  ],
  PostToolUse: [
    { stem: 'accumulator', matcher: 'Write|Edit', args: [] },
    { stem: 'test-runner', matcher: 'Write|Edit', args: [] },
    { stem: 'design-quality', matcher: 'Write|Edit', args: [] },
    { stem: 'plan-gap-hint', matcher: 'Bash', args: [] },
    // Payload gate (01MA6CR59EE13MR5XBR6A7CWF4): real work only happens for a `fleet task progress <id>`
    // payload or a due hub-recovery retry — the other Bash calls would exit having done nothing. The
    // predicate lives in the member and is required lazily, so a seat that has not enabled
    // work-order-adopt loads no module for this row.
    { stem: 'work-order-adopt', matcher: 'Bash|mcp__fleet__task_progress', args: [], timeoutMs: 5000,
      needsRun: (payload) => require('./work-order-adopt.js').needsRun(payload) },
    { stem: 'reload-watch', matcher: '.*', args: [], timeoutMs: 10000 },
  ],
  Stop: [
    { stem: 'session-summary', matcher: '', args: [] },
    { stem: 'check-console', matcher: '', args: [] },
    { stem: 'batch-format', matcher: '', args: [] },
    { stem: 'askpm-log', matcher: '', args: [], defaultOn: true },
  ],
};

function isEnabled(stem, userConfig, defaultOn) {
  if (defaultOn !== true) {
    return optIn.isEnabled(stem, { config: userConfig });
  }
  const envKey = `AUTOPILOT_HOOK_${stem.replace(/-/g, '_').toUpperCase()}`;
  const envVal = process.env[envKey];
  if (optIn.isAffirmative(envVal)) return true;
  if (/^(0|false|off|no)$/i.test(String(envVal || '').trim())) return false;
  const hooks = userConfig && userConfig.hooks;
  if (hooks && Object.prototype.hasOwnProperty.call(hooks, stem)) {
    return hooks[stem] !== false && !/^(false|0|off|no)$/i.test(String(hooks[stem]).trim());
  }
  return true;
}

function matcherHits(matcher, toolName) {
  if (!matcher || matcher === '' || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName || '');
  } catch (_e) {
    return false;
  }
}

// The per-registration "ask first" gate (01MA6CR59EE13MR5XBR6A7CWF4): only consulted after the stem
// is enabled and the matcher hit, so a seat without the stem loads nothing extra. The predicate is
// fail-open: any error in it (including the lazy require itself) keeps the old behaviour, run it.
function regNeedsRun(reg, payload) {
  try {
    return reg.needsRun(payload) !== false;
  } catch (_e) {
    return true;
  }
}

// post-tool-chain asks this first: with nothing enabled for this tool the multiplexer is not started at all.
// `payload` (the parsed hook payload) is optional: a gated registration only counts when it says it would
// run on this payload; a missing payload keeps the old answer (assume it runs).
function hasEnabled(eventName, toolName, payload) {
  const userConfig = optIn.readUserConfig();
  return (EVENT_TABLE[eventName] || []).some((reg) => {
    if (!isEnabled(reg.stem, userConfig, reg.defaultOn)) return false;
    if (!matcherHits(reg.matcher, toolName)) return false;
    if (payload && typeof reg.needsRun === 'function' && !regNeedsRun(reg, payload)) return false;
    return true;
  });
}

function main() {
  const eventName = process.argv[2];
  if (!eventName || !EVENT_TABLE[eventName]) {
    process.exit(0);
  }

  const userConfig = optIn.readUserConfig();

  const payloadBuf = fs.readFileSync(0);
  let toolName = '';
  let payloadObj = null;
  try {
    const parsed = JSON.parse(payloadBuf.toString('utf8') || '{}');
    if (parsed && typeof parsed === 'object') {
      payloadObj = parsed;
      toolName = parsed.tool_name || parsed.toolName || '';
    }
  } catch (_e) { /* unmatched matchers treated carefully below */ }

  const lookup = require('./_shared/gate-registry.js').registry(path.join(PLUGIN_ROOT, 'hooks'));
  const { recordGate, gateResult } = require('./_shared/hook-log.js');
  const ran = [];
  let exit2Child = null;
  let nonZeroExit = null;
  for (const reg of EVENT_TABLE[eventName]) {
    if (!isEnabled(reg.stem, userConfig, reg.defaultOn)) continue;
    if (!matcherHits(reg.matcher, toolName)) continue;
    // Payload gate: a "no" is a quiet skip — no spawn and no event row. No usable payload
    // (unparseable stdin) keeps the old behaviour: run it.
    if (payloadObj && typeof reg.needsRun === 'function' && !regNeedsRun(reg, payloadObj)) continue;
    const script = path.join(PLUGIN_ROOT, 'hooks', `${reg.stem}.js`);
    if (!fs.existsSync(script)) continue;
    const action = lookup(reg.stem);
    if (action.startsWith('skipped_')) {
      recordGate(reg.stem, action, 0, payloadBuf);
      continue;
    }
    const start = Date.now();
    const child = spawnSync(process.execPath, [script, ...reg.args], {
      input: payloadBuf,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT },
      maxBuffer: 16 * 1024 * 1024,
      ...(reg.timeoutMs ? { timeout: reg.timeoutMs } : {}),
    });
    if (action === 'run') recordGate(reg.stem, gateResult(child.status, child.stdout), Date.now() - start, payloadBuf);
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

module.exports = { hasEnabled, EVENT_TABLE };

if (require.main === module) {
  try {
    main();
  } catch (_e) {
    process.exit(0);
  }
}
