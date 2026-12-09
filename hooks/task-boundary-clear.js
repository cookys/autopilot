#!/usr/bin/env node
/**
 * task-boundary-clear — PostToolUse mcp__fleet__task_result (default-on; inert unless context_budget.auto_restart is true).
 *
 * Natural breakpoint (context lifecycle slice 3): when a seat reports a fleet task `done` and its measured context
 * (context-budget state `lastContext`) is >= context_budget.boundary_clear_min (default 120000; 0 disables), ask the
 * courier for `fleet seat clear` at the task boundary, so the next task does not inherit the old context.
 * Goes through hooks/lib/seat-auto-restart.js: the auto_restart switch, auto_restart_exclude, the positive
 * whitelist auto_restart_include (non-empty: seats outside it are never cleared) and the 10 min cooldown all apply.
 * Only `result: "done"` counts; accepted / in_progress / declined / failed never clear. Subagent payloads are skipped.
 * Fail-open: any error exits 0, never blocks.
 */
'use strict';

const fs = require('fs');
const path = require('path');

function main() {
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  if (!payload || payload.agent_id) return;
  const tool = String(payload.tool_name || '');
  if (!/(^|__)task_result$/.test(tool)) return;
  const input = payload.tool_input || {};
  if ((input.result || input.status) !== 'done') return;
  const { readContextBudget } = require('../scripts/lib/config-path.js');
  const cfg = readContextBudget();
  if (cfg.mode === 'off' || cfg.autoRestart !== true) return;
  const lib = require('./context-budget-lib.js');
  const { resolveLiveDir } = require('../scripts/lib/live-state-dir.js');
  const stDir = lib.stateDirOf(resolveLiveDir().base);
  const sid = lib.sessionIdOf(payload);
  let st = {};
  try { st = JSON.parse(fs.readFileSync(path.join(stDir, `${sid}.json`), 'utf8')); } catch { return; }
  const { requestAtBoundary } = require('./lib/seat-auto-restart.js');
  const out = requestAtBoundary({ sid, state: st, stateDir: stDir, config: cfg, contextTokens: st.lastContext });
  if (out && out.outcome === 'requested') {
    process.stderr.write(`task-boundary-clear: task done at ${st.lastContext} tokens, seat clear requested.\n`);
  }
}

try { main(); } catch { /* fail-open */ }
process.exit(0);
