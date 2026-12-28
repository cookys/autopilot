#!/usr/bin/env node
/**
 * task-boundary-clear — PostToolUse mcp__fleet__task_result + Stop (default-on; inert unless context_budget.auto_restart is true).
 *
 * Natural breakpoint (context lifecycle slice 3), in two steps so a running piece of work is never cut:
 *  1. PostToolUse on task_result `done`: only MARK the session (`boundaryPending` in the context-budget state file). No clear.
 *     When the live context is already >= boundary_clear_min and the seat is on the auto_restart_include whitelist, the
 *     mark is accompanied by one `additionalContext` prompt telling the model to write the handoff note (scripts/handoff-note.js)
 *     before ending the turn — the clear only fires once that note exists (step 2), so the ask must come at the mark.
 *  2. Stop (the turn ended): if nothing is in flight (only `dispatch_running` and `background_commands` from
 *     scripts/lib/handoff-profiles/common.js inFlightSource count; schedules and typed waiting_on do NOT, a seat waiting after
 *     done must still clear) and the CURRENT context (transcript tail, not the stale `lastContext`) is
 *     >= context_budget.boundary_clear_min (default 100000; 0 disables) AND the seat is on the
 *     auto_restart_include whitelist — judged FIRST, right after the transcript is measured: not eligible
 *     drops the mark on the spot (only a mark written meanwhile survives), so a note written later for
 *     another reason can never cover a stale below-threshold mark and clear a conversation mid-task —
 *     AND the seat's store holds a qualified handoff (handoff-note-validate.js gateStatus) whose index-row ts is
 *     strictly AFTER the mark — never the land gate's noteCovers, whose reuse window would let a handoff written
 *     before the mark cover the clear (a session with no fleet seat has no store and never clears), AND the human has not typed recently
 *     (rolling-input deferDecision, the deferred-clear judgment; a check that throws keeps the mark), ask the
 *     courier for `fleet seat clear`.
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

function emitInjected(message) {
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: `${message}`,
    },
  })}\n`);
}

// POSIX single-quote a word for the shell (same one-liner as bash-workdir-prefix.js): the injected
// handoff ask names the script by absolute path, and a plugin install dir can contain spaces.
function shQuote(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

function mark(payload) {
  const input = payload.tool_input || {};
  if ((input.result || input.status) !== 'done') return;
  const { readContextBudget } = require('../scripts/lib/config-path.js');
  const cfg = readContextBudget();
  if (cfg.mode === 'off' || cfg.autoRestart !== true) return;
  const p = statePaths(payload);
  if (!fs.existsSync(p.file)) return;
  updateState(p.lib, p.file, (st) => { st.boundaryPending = { at: Date.now() }; });
  // Over the threshold and on the whitelist: ask the model to write the handoff NOW (same channel as
  // context-budget.js emitInjected). Silent below the threshold or off the whitelist.
  try {
    const { boundaryDecision, seatIncluded } = require('./lib/seat-auto-restart.js');
    const tokens = typeof payload.transcript_path === 'string' ? p.lib.readContextTokens(payload.transcript_path) : null;
    const member = p.lib.ownerMember();
    if (!boundaryDecision(cfg, tokens).clear || !seatIncluded(cfg, member)) return;
    const role = member === 'pm--claude' ? 'pm' : 'worker';
    const cmd = `node ${shQuote(path.join(__dirname, '../scripts/handoff-note.js'))} --seat ${member} --role ${role} --trigger stop --json-file <你的 JSON 檔>`;
    emitInjected(`已交件（fleet task_result done），context 約 ${Math.round(tokens / 1000)}k，已達邊界清除門檻。結束這一輪前先寫交接：用 \`${cmd}\` 交一份 JSON，next_steps 要列在途單。交接寫好的那次 Stop 才會送清除；沒有比交件新的合格交接就不清。`);
  } catch { /* the ask is best effort; the mark alone stands */ }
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
  // Eligibility BEFORE the busy return and the handoff gate: below the threshold (or off the
  // whitelist, or no address) this Stop would end in a skip-below-min / skip-not-included drop
  // anyway — drop the mark here, so a note written later for another reason can never "cover" a
  // stale mark and clear a conversation mid-task. Eligible (or unjudgeable) but busy keeps the mark.
  const tokens = typeof payload.transcript_path === 'string' ? p.lib.readContextTokens(payload.transcript_path) : null;
  let eligible;
  try {
    const { boundaryDecision, seatIncluded } = require('./lib/seat-auto-restart.js');
    eligible = boundaryDecision(cfg, tokens).clear && seatIncluded(cfg, p.lib.ownerMember());
  } catch { eligible = null; } // cannot judge: fall through, the gates below stay fail-closed as before
  if (eligible === false) {
    const readAt = st.boundaryPending.at; // only THIS mark: one written meanwhile survives
    updateState(p.lib, p.file, (cur) => { if (cur.boundaryPending && cur.boundaryPending.at === readAt) delete cur.boundaryPending; });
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
  // Handoff gate (never mtime): the store must hold a qualified model section (gateStatus) written
  // strictly AFTER the mark — deliberately NOT the land gate's noteCovers, whose reuse window (context
  // grown under AUTOPILOT_HANDOFF_REUSE_TOKENS since the session first saw the note) would let a handoff
  // written BEFORE the mark cover this clear, ending the work finished after it with no handoff. Same
  // instant, missing or unparseable times fail closed: keep the mark (the mark-time ask already told the
  // seat to write the handoff first) and the next Stop retries. A session with no fleet seat has no store
  // to judge and never clears. A gate read failure keeps the mark (fail-closed, like the probe above).
  try {
    const seat = p.lib.storeSeat();
    if (!seat) return;
    const gate = require('../scripts/lib/handoff-note-validate.js').gateStatus(seat);
    if (!gate || !gate.valid) return; // missing or invalid: the next Stop retries
    const ts = Date.parse(gate.ts);
    if (!Number.isFinite(st.boundaryPending.at) || !Number.isFinite(ts) || ts <= st.boundaryPending.at) return;
  } catch { return; }
  // The human typed recently: let the pause happen first (deferred-clear's judgment, defer_idle_s;
  // a check that throws fails closed, like the gates above).
  try {
    const R = require('./lib/rolling-input.js');
    const rc = R.readConfig();
    const d = R.deferDecision({
      now: Date.now(),
      lastPromptMs: R.lastPromptMs(R.rollingFile(R.seatKey())),
      since: null,
      idleS: rc.idleS,
      maxS: rc.maxS,
      ctx: tokens,
      hard: cfg.hardTrigger,
    });
    if (d.defer) return; // human present: keep the mark; the next Stop retries
  } catch { return; } // cannot tell whether the human is typing: keep the mark, retry at the next Stop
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
