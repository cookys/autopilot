#!/usr/bin/env node
'use strict';
/**
 * deferred-clear — the timer behind a deferred clear (context-land-gate, in-presence deferral).
 *
 * context-land-gate, with a landed handoff and the human speaking right now, writes `clearDefer` into the session
 * state and starts this worker detached. The worker polls (AUTOPILOT_DEFER_POLL_MS, default 5 s) and asks the courier
 * for the clear as soon as the human has been quiet for `defer_idle_s`, the deferral is older than `defer_max_s`, or
 * context reached the hard trigger. It always ends in the request (or finds the fire already closed): it never gives
 * the clear up. Fail-open: any error exits 0.
 *
 * usage: node deferred-clear.js <state-file> <session-id> <tier> <state-dir>
 */
const fs = require('fs');
const path = require('path');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function run(stateFile, sid, tier, stateDir) {
  const R = require('./rolling-input.js');
  const { readContextBudget } = require('../../scripts/lib/config-path.js');
  const { lockStateFile } = require('../context-budget-lib.js');
  const { requestAfterHandoff } = require('./seat-auto-restart.js');
  const poll = Math.max(50, Number(process.env.AUTOPILOT_DEFER_POLL_MS) || 5000);
  const rollFile = R.rollingFile(R.seatKey(sid));
  for (;;) {
    const st = readState(stateFile);
    const fires = st && st.landFire && typeof st.landFire === 'object' ? st.landFire : {};
    const open = Object.keys(fires).filter((t) => fires[t] && fires[t].done !== true);
    if (!st || !st.clearDefer || open.length === 0) return; // closed elsewhere (a Stop did the request, or a restart reset it)
    const rc = R.readConfig();
    const cfg = readContextBudget();
    const d = R.deferDecision({
      now: Date.now(), lastPromptMs: R.lastPromptMs(rollFile), since: st.clearDefer.since,
      idleS: rc.idleS, maxS: rc.maxS, ctx: st.lastContext, hard: cfg.hardTrigger,
    });
    if (!d.defer) {
      const release = lockStateFile(stateFile);
      try {
        const cur = readState(stateFile);
        if (!cur || !cur.clearDefer) return;
        const f = cur.landFire || {};
        const pending = Object.keys(f).filter((t) => f[t] && f[t].done !== true);
        if (pending.length === 0) return;
        const ar = requestAfterHandoff({ tier: pending[0] || tier, sid, state: cur, stateDir, config: cfg });
        const retry = ar && (ar.outcome === 'failed' || ar.outcome === 'error' || ar.outcome === 'skip-backoff');
        cur.clearDefer.forcedBy = d.reason;
        cur.clearDefer.forcedAt = Date.now();
        if (!retry) {
          for (const t of pending) f[t].done = true;
          cur.clearDeferLast = { ...cur.clearDefer };
          delete cur.clearDefer;
        }
        fs.writeFileSync(stateFile, JSON.stringify(cur));
        if (!retry) return;
      } finally { if (release) { try { release(); } catch { /* ignore */ } } }
    }
    await sleep(poll);
  }
}

if (require.main === module) {
  const [stateFile, sid, tier, stateDir] = process.argv.slice(2);
  run(path.resolve(stateFile || ''), sid, tier, stateDir).then(() => process.exit(0), () => process.exit(0));
}

module.exports = { run };
