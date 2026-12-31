#!/usr/bin/env node
'use strict';
/**
 * deferred-clear — the timer behind a deferred clear (context-land-gate, in-presence deferral).
 *
 * context-land-gate, with a landed handoff and the human speaking right now, writes `clearDefer` {since, fireAt, tier,
 * pid, hbFile} into the session state and starts this worker detached. The worker polls (AUTOPILOT_DEFER_POLL_MS,
 * default 5 s), touches the heartbeat file each round, and asks the courier for the clear as soon as the human has been
 * quiet for `defer_idle_s`, the deferral is older than `defer_max_s`, or context reached the hard trigger.
 *
 * It never gives the clear up: a read error, a torn state file, a failed lock or an exception is retried next round.
 * It exits only when it has read the state successfully and found the deferral closed (a Stop took the clear and removed
 * clearDefer, or the fire is done), or after it requested the clear itself. If it dies anyway, the next Stop sees the
 * dead pid / stale heartbeat (rolling-input workerAlive) and starts a new worker or clears directly.
 * The clear owner is decided under the state lock: the worker re-reads inside the lock and does nothing when clearDefer
 * is gone; context-land-gate removes clearDefer inside the same lock before it requests.
 *
 * usage: node deferred-clear.js <state-file> <session-id> <tier> <state-dir>
 */
const fs = require('fs');
const path = require('path');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } // null = unreadable: retry, never "closed"
}

function openFires(st) {
  const f = st && st.landFire && typeof st.landFire === 'object' ? st.landFire : {};
  return Object.keys(f).filter((t) => f[t] && f[t].done !== true);
}

// A state file that does not exist (pruned, bad path) is not a torn read: it never comes back by retrying.
function stateMissing(file) {
  if (!file) return true;
  try { return !fs.statSync(file).isFile(); } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR'; }
}

// Heartbeat. Skipped when the state file is gone, so the worker does not recreate files for a dead session.
function beat(stateFile) {
  if (stateMissing(stateFile)) return;
  try { fs.writeFileSync(`${stateFile}.defer-hb`, String(Date.now())); } catch { /* heartbeat is best effort */ }
}

// Waits before each try after a Stop whose clear found the pane busy: unbounded retries, the
// last interval repeats. The overall cap is afterStopMaxMs (default rc.maxS).
function afterStopDelays() {
  const env = String(process.env.AUTOPILOT_AFTER_STOP_DELAYS_MS || '').split(',').map(Number).filter((n) => n > 0);
  return env.length ? env : [5000, 15000, 40000];
}

function afterStopMaxMs(rc) {
  const raw = process.env.AUTOPILOT_AFTER_STOP_MAX_MS;
  if (typeof raw === 'string' && /^\d+$/.test(raw) && Number(raw) > 0) return Number(raw);
  return rc.maxS * 1000;
}

function afterStopDueAt(after, delays) {
  let sum = 0;
  for (let i = 0; i <= (after.tries || 0); i += 1) sum += delays[Math.min(i, delays.length - 1)];
  return after.at + sum;
}

function round(ctx) {
  const { R, readContextBudget, lockStateFile, requestAfterHandoff, stateFile, sid, tier, stateDir, rollFile } = ctx;
  if (stateMissing(stateFile)) {
    // Absent past a bounded grace window: nothing left to clear, exit. A torn file (exists) keeps retrying.
    if (!ctx.missingSince) ctx.missingSince = Date.now();
    return Date.now() - ctx.missingSince >= R.staleMs();
  }
  ctx.missingSince = null;
  beat(stateFile);
  const st = readState(stateFile);
  if (!st) return false;
  if (!st.clearDefer) return true;
  // No open fire left: the deferral is over, remove it (under the lock) so a later Stop does not respawn a worker for it.
  if (openFires(st).length === 0) {
    const rel = lockStateFile(stateFile);
    if (!rel) return false;
    try {
      const cur = readState(stateFile);
      if (!cur) return false;
      if (cur.clearDefer && openFires(cur).length === 0) { delete cur.clearDefer; fs.writeFileSync(stateFile, JSON.stringify(cur)); }
      return !!cur && (!cur.clearDefer || openFires(cur).length === 0);
    } finally { try { rel(); } catch { /* ignore */ } }
  }
  // Single worker + pid backfill: another live pid recorded means we are the extra one and leave; otherwise record our
  // own pid (the gate may not have written it yet, or failed to).
  if (st.clearDefer.pid !== process.pid) {
    const other = st.clearDefer.pid;
    if (Number.isInteger(other) && other > 0 && other !== process.pid && R.pidExists(other)) return true;
    const rel = lockStateFile(stateFile);
    if (!rel) return false;
    try {
      const cur = readState(stateFile);
      if (!cur) return false;
      if (!cur.clearDefer) return true;
      const o = cur.clearDefer.pid;
      if (Number.isInteger(o) && o > 0 && o !== process.pid && R.pidExists(o)) return true;
      cur.clearDefer.pid = process.pid;
      fs.writeFileSync(stateFile, JSON.stringify(cur));
      st.clearDefer.pid = process.pid;
    } finally { try { rel(); } catch { /* ignore */ } }
  }
  const rc = R.readConfig();
  const cfg = readContextBudget();
  if (st.clearDefer.machineHandoff) cfg.machineHandoff = true;
  const pastBackground = require('./seat-auto-restart.js').clearsPastBackground(cfg);
  const background = Number.isFinite(st.clearDefer.backgroundSince);
  const expired = background && Date.now() - st.clearDefer.backgroundSince >= rc.maxS * 1000
    && !require('./seat-auto-restart.js').holdsUntilDone(st.clearDefer.backgroundPayload, { pastBackground });
  const busy = background && require('./seat-auto-restart.js').hasRunningBackgroundWork(st.clearDefer.backgroundPayload, sid, process.env, { survivesClear: cfg.autoAction !== 'restart', pastBackground });
  const after = st.clearDefer.afterStop;
  const delays = afterStopDelays();
  if (after) {
    // Overall deadline: give up waiting rather than deferring forever.
    if (Date.now() - (after.first || after.at) > afterStopMaxMs(rc)) {
      const rel = lockStateFile(stateFile);
      if (!rel) return false;
      try {
        const cur = readState(stateFile);
        if (!cur) return false;
        if (!cur.clearDefer) return true;
        delete cur.clearDefer;
        fs.writeFileSync(stateFile, JSON.stringify(cur));
        require('./seat-auto-restart.js').logDecision(stateDir, sid, 'left-pending', 'gave-up-waiting');
        return true;
      } finally { try { rel(); } catch { /* ignore */ } }
    }
    // A tool call or a new prompt since that Stop: the seat is working again. Do not drop the
    // deferral — restart the first quiet interval from now (first/waits keep the deadline and
    // the revalidation trigger) and keep waiting.
    if ((st.calls || 0) !== after.calls || (R.lastPromptMs(rollFile) || 0) > after.at) {
      const rel = lockStateFile(stateFile);
      if (!rel) return false;
      try {
        const cur = readState(stateFile);
        if (!cur) return false;
        if (!cur.clearDefer) return true;
        cur.clearDefer.afterStop = { ...after, at: Date.now(), calls: st.calls || 0, tries: 0, first: after.first || after.at, waits: (after.waits || 0) + 1 };
        fs.writeFileSync(stateFile, JSON.stringify(cur));
        require('./seat-auto-restart.js').logDecision(stateDir, sid, 'skipped', 'seat-working-again');
        return false;
      } finally { try { rel(); } catch { /* ignore */ } }
    }
    if (Date.now() < afterStopDueAt(after, delays)) return false;
    // It went back to work after the Stop, so that Stop's human-idle check no longer holds: ask again.
    if ((after.waits || 0) > 0 && R.deferDecision({
      now: Date.now(), lastPromptMs: R.lastPromptMs(rollFile), since: st.clearDefer.since,
      idleS: rc.idleS, maxS: rc.maxS, ctx: st.lastContext, hard: cfg.hardTrigger,
    }).defer) return false;
  }
  const d = after ? { defer: false, reason: 'after-stop' } : busy && !expired ? { defer: true, reason: 'background-work' } : expired ? { defer: false, reason: 'background-timeout' } : R.deferDecision({
    now: Date.now(), lastPromptMs: R.lastPromptMs(rollFile), since: st.clearDefer.since,
    idleS: rc.idleS, maxS: rc.maxS, ctx: st.lastContext, hard: cfg.hardTrigger,
  });
  if (d.defer) {
    require('./seat-auto-restart.js').logDecision(stateDir, sid, 'skipped', d.reason);
    return false;
  }
  const release = lockStateFile(stateFile);
  if (!release) return false; // no lock: retry, do not act unlocked
  try {
    const cur = readState(stateFile);
    if (!cur) return false;
    if (!cur.clearDefer) return true; // a Stop took the clear
    const pending = openFires(cur);
    if (pending.length === 0) { delete cur.clearDefer; fs.writeFileSync(stateFile, JSON.stringify(cur)); return true; }
    beat(stateFile);
    // The seat went back to work at least once (waits>0): the handoff this deferral was built on
    // may be stale by now — revalidate before sending, never clear on a dead note.
    const curAfter = cur.clearDefer.afterStop || after;
    if (curAfter && (curAfter.waits || 0) > 0) {
      try {
        const { storeSeat, noteCovers } = require('../context-budget-lib.js');
        const seat = storeSeat();
        if (seat) {
          const gate = require('../../scripts/lib/handoff-note-validate.js').gateStatus(seat);
          // Same judgement as the Stop gate: valid, and newer than the fire or still within the reuse window.
          if (!noteCovers(cur, gate, Math.max(...pending.map((t) => cur.landFire[t].at)))) {
            delete cur.clearDefer;
            fs.writeFileSync(stateFile, JSON.stringify(cur));
            try { require('./seat-auto-restart.js').logDecision(stateDir, sid, 'left-pending', 'note-invalid'); } catch { /* best effort */ }
            return true;
          }
        }
      } catch { /* revalidation error: do not drop the deferral on a guess */ }
    }
    const ar = requestAfterHandoff({ tier: pending[0] || tier, sid, state: cur, stateDir, config: cfg, payload: cur.clearDefer.backgroundPayload || cur.clearDefer.carry, forceBackground: expired, waited: true, handoffAt: cur.clearDefer.handoffAt || 0, retryBusy: !!after });
    beat(stateFile);
    if (after && ar && ar.outcome === 'courier-skipped' && ar.busy) {
      cur.clearDefer.afterStop = { ...after, tries: (after.tries || 0) + 1 };
      fs.writeFileSync(stateFile, JSON.stringify(cur));
      return false;
    }
    const retry = ar && !ar.gaveUp && (ar.outcome === 'failed' || ar.outcome === 'error' || ar.outcome === 'skip-backoff');
    // Cooldown too: the worker ends here, so it can never fire later at a conversation cleared meanwhile.
    const leave = ['deferred', 'skip-cooldown', 'courier-skipped', 'skip-other-session', 'skip-session-unknown'];
    if (ar && (leave.includes(ar.outcome) || (ar.outcome === 'unknown' && !ar.final))) {
      delete cur.clearDefer;
      fs.writeFileSync(stateFile, JSON.stringify(cur));
      try { require('./seat-auto-restart.js').logDecision(stateDir, sid, 'left-pending', `${ar.outcome} ${ar.stderr || ''}`.trim()); } catch { /* best effort */ }
      return true; // leave the fire open for the next Stop
    }
    cur.clearDefer.forcedBy = d.reason;
    cur.clearDefer.forcedAt = Date.now();
    if (!retry) {
      for (const t of pending) cur.landFire[t].done = true;
      cur.clearDeferLast = { ...cur.clearDefer };
      delete cur.clearDefer;
    }
    fs.writeFileSync(stateFile, JSON.stringify(cur));
    try {
      fs.writeFileSync(`${stateFile}.fires`, JSON.stringify({ landFire: cur.landFire || {}, lastContext: cur.lastContext }));
      const { logDecision } = require('./seat-auto-restart.js');
      logDecision(stateDir, sid, ar.outcome === 'disabled' || ar.outcome.startsWith('skip-') && ar.outcome !== 'skip-backoff' ? 'skipped' : ar.outcome, ar.outcome === 'failed' ? `${d.reason} rc=${ar.rc} ${ar.stderr}` : ar.outcome === 'disabled' || ar.outcome.startsWith('skip-') && ar.outcome !== 'skip-backoff' ? ar.outcome.replace(/^skip-/, '') : d.reason);
      if (ar.gaveUp) logDecision(stateDir, sid, 'gave-up', d.reason);
    } catch { /* best effort */ }
    return !retry;
  } finally { try { release(); } catch { /* ignore */ } }
}

async function run(stateFile, sid, tier, stateDir) {
  let ctx;
  const poll = Math.max(50, Number(process.env.AUTOPILOT_DEFER_POLL_MS) || 5000);
  for (;;) {
    try {
      if (!ctx) {
        const R = require('./rolling-input.js');
        ctx = {
          R, readContextBudget: require('../../scripts/lib/config-path.js').readContextBudget,
          lockStateFile: require('../context-budget-lib.js').lockStateFile,
          requestAfterHandoff: require('./seat-auto-restart.js').requestAfterHandoff,
          stateFile, sid, tier, stateDir, rollFile: R.rollingFile(R.seatKey()),
        };
      }
      if (round(ctx)) return;
    } catch { /* transient: retry next round */ }
    beat(stateFile);
    await sleep(poll);
  }
}

if (require.main === module) {
  const [stateFile, sid, tier, stateDir] = process.argv.slice(2);
  run(path.resolve(stateFile || ''), sid, tier, stateDir).then(() => process.exit(0), () => process.exit(1));
}

module.exports = { run };
