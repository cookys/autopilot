#!/usr/bin/env node
/**
 * task-boundary-clear — PostToolUse mcp__fleet__task_result + Stop (default-on; inert unless context_budget.auto_restart is true).
 *
 * Natural breakpoint (context lifecycle slice 3), in two steps so a running piece of work is never cut:
 *  1. PostToolUse on task_result `done`: only MARK the session (`boundaryPending` in the context-budget state file). No clear.
 *  2. Stop (the turn ended): if nothing is in flight (only `dispatch_running` and `background_commands` from
 *     scripts/lib/handoff-profiles/common.js inFlightSource count; schedules and typed waiting_on do NOT, a seat waiting after
 *     done must still clear) and the CURRENT context (transcript tail, not the stale `lastContext`) is
 *     >= context_budget.boundary_clear_min (default 120000; 0 disables), ask the courier for `fleet seat clear`.
 *     Busy, or the in-flight probe throws / times out / returns a non-object / lacks an array (or the unconfigured-source 'unknown')
 *     in either key (fail-closed = busy): the mark stays and the next Stop retries. A `sentAt` flag is written under the lock before
 *     the courier call so one mark is sent at most once (a kill in between never re-sends). The mark is also kept on outcomes failed, error, skip-cooldown, skip-backoff, courier-skipped; every other outcome drops it
 *     (only if the mark's `at` is unchanged, so a mark written meanwhile survives).
 * The request goes through hooks/lib/seat-auto-restart.js (auto_restart switch, auto_restart_exclude, the positive whitelist
 * auto_restart_include for this early path, 10 min cooldown). Only `result: "done"` marks. Subagent payloads are skipped.
 * In-flight protection exists only for the sources a seat configures (AUTOPILOT_DISPATCH_RUNS_DIR, HANDOFF_BG_COMMANDS_FILE):
 * a seat with neither set has NO in-flight protection and clears at the first Stop past the threshold. A source that is
 * configured but unreadable (missing / corrupt / half-written file) counts as busy.
 * Fail-open: any error exits 0, never blocks.
 */
'use strict';

const fs = require('fs');
const path = require('path');

function statePaths(payload) {
  const lib = require('./context-budget-lib.js');
  const { resolveLiveDir } = require('../scripts/lib/live-state-dir.js');
  const stDir = lib.stateDirOf(resolveLiveDir().base);
  const sid = lib.sessionIdOf(payload);
  return { lib, stDir, sid, file: path.join(stDir, `${sid}.json`) };
}

function updateState(lib, file, fn) {
  const rel = lib.lockStateFile(file);
  try {
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    fn(st);
    fs.writeFileSync(file, JSON.stringify(st));
  } finally { if (rel) { try { rel(); } catch { /* ignore */ } } }
}

function mark(payload) {
  const input = payload.tool_input || {};
  if ((input.result || input.status) !== 'done') return;
  const { readContextBudget } = require('../scripts/lib/config-path.js');
  const cfg = readContextBudget();
  if (cfg.mode === 'off' || cfg.autoRestart !== true) return;
  const p = statePaths(payload);
  if (!fs.existsSync(p.file)) return;
  updateState(p.lib, p.file, (st) => { st.boundaryPending = { at: Date.now() }; });
}

function onStop(payload) {
  const { readContextBudget } = require('../scripts/lib/config-path.js');
  const cfg = readContextBudget();
  if (cfg.mode === 'off' || cfg.autoRestart !== true) return;
  const p = statePaths(payload);
  let st;
  try { st = JSON.parse(fs.readFileSync(p.file, 'utf8')); } catch { return; }
  if (!st || !st.boundaryPending) return;
  const { inFlightSource } = require('../scripts/lib/handoff-profiles/common.js');
  if (st.boundaryPending.sentAt === st.boundaryPending.at) {
    // a previous Stop already handed this mark's clear to the courier and died before recording the outcome:
    // one send per mark. Drop it (only if still the same mark).
    updateState(p.lib, p.file, (cur) => { if (cur.boundaryPending && cur.boundaryPending.at === st.boundaryPending.at) delete cur.boundaryPending; });
    return;
  }
  let busy = true; // fail-closed: any probe failure, or anything but two arrays that are both empty, keeps the mark
  try {
    const sec = inFlightSource({ timeoutMs: 1500, cwd: payload.cwd || process.cwd(), env: process.env, sessionId: p.sid });
    if (sec && typeof sec === 'object') {
      // Idle only when both keys say "nothing": an empty array, or the probe's literal 'unknown' for a source that is not
      // configured at all (no failure reason for it). Missing key, wrong type, non-empty array, failed source: busy.
      const why = String(sec.reason || '');
      const idle = (v, failRe) => (Array.isArray(v) ? v.length === 0 : v === 'unknown' && !failRe.test(why));
      busy = !(idle(sec.dispatch_running, /dispatch-status/) && idle(sec.background_commands, /background commands/));
    }
  } catch { busy = true; }
  if (busy) return; // keep the mark; the next Stop retries
  const tokens = typeof payload.transcript_path === 'string' ? p.lib.readContextTokens(payload.transcript_path) : null;
  const { requestAtBoundary } = require('./lib/seat-auto-restart.js');
  const readAt = st.boundaryPending.at;
  const before = JSON.stringify(st.autoRestart || {});
  // Record "clear sent" under the lock BEFORE the (out-of-lock) courier request, so a kill in between cannot re-send.
  let claimed = false;
  updateState(p.lib, p.file, (cur) => {
    if (cur.boundaryPending && cur.boundaryPending.at === readAt && cur.boundaryPending.sentAt !== readAt) { cur.boundaryPending.sentAt = readAt; claimed = true; }
  });
  if (!claimed) return;
  const out = requestAtBoundary({ sid: p.sid, state: st, stateDir: p.stDir, config: cfg, contextTokens: tokens, payload });
  const KEEP = ['failed', 'error', 'skip-cooldown', 'skip-backoff', 'deferred', 'courier-skipped'];
  const keep = !out || KEEP.includes(out.outcome);
  const beforeObj = JSON.parse(before);
  updateState(p.lib, p.file, (cur) => {
    if (cur.boundaryPending && cur.boundaryPending.at === readAt) {
      if (keep) delete cur.boundaryPending.sentAt; else delete cur.boundaryPending;
    }
    if (st.autoRestart) {
      // re-read under the lock: merge only the keys this request changed, never revert another writer's
      const next = Object.assign({}, cur.autoRestart);
      for (const k of Object.keys(st.autoRestart)) {
        if (JSON.stringify(st.autoRestart[k]) !== JSON.stringify(beforeObj[k])) next[k] = st.autoRestart[k];
      }
      cur.autoRestart = next;
    }
  });
  if (out && out.outcome === 'requested') process.stderr.write(`task-boundary-clear: turn ended at a task boundary with ${tokens} tokens, seat clear requested.\n`);
}

function main() {
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  if (!payload || payload.agent_id) return;
  const tool = String(payload.tool_name || '');
  if (/(^|__)task_result$/.test(tool)) mark(payload);
  else if (!tool && (payload.hook_event_name === 'Stop' || typeof payload.stop_hook_active === 'boolean')) onStop(payload);
}

try { main(); } catch { /* fail-open */ }
process.exit(0);
