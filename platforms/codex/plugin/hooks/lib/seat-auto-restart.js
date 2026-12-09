'use strict';
/**
 * seat-auto-restart — ask the seat's courier once a handoff note has landed.
 * Called by context-land-gate only in the `landed` branch. Never `--wait` (the courier rejects wait_on_self;
 * the engine waits for idle itself). Fail-open: never throws, never blocks the stop.
 * Skips: auto_restart not true, no fleet address, member in auto_restart_exclude, stamp < 10 min old.
 * requestAfterHandoff sends `seat clear` unless context_budget.auto_action is restart.
 * requestFreshRestart stays and always sends the fresh restart command.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const COOLDOWN_MS = 10 * 60 * 1000;
const FAIL_BACKOFF_MS = 60 * 1000;
const TIMEOUT_MS = 4000;

function fingerprintPath(stateDir, sid) {
  return path.join(stateDir, `fingerprint-${sid}.json`);
}

function remember(state, tier, action, out, extra) {
  if (state && typeof state === 'object') {
    state.autoRestart = { at: new Date().toISOString(), tier, action, ...extra, ...out };
  }
  return out;
}

function dispatch({ tier, state, stateDir, config, env = process.env, sid, action } = {}) {
  try {
    if (!config || config.autoRestart !== true) return remember(state, tier, action, { outcome: 'disabled' });
    const ft = require('../../scripts/lib/fleet-task.js');
    const addr = ft.ownerAddress();
    if (!addr) return remember(state, tier, action, { outcome: 'skip-no-address' });
    const member = addr.slice(addr.lastIndexOf('/') + 1);
    const excl = Array.isArray(config.autoRestartExclude) ? config.autoRestartExclude : [];
    if (excl.includes(member)) return remember(state, tier, action, { outcome: 'skip-excluded' });
    const stamp = path.join(stateDir, `autorestart-${member}.stamp`);
    try {
      if (Date.now() - fs.statSync(stamp).mtimeMs < COOLDOWN_MS) return remember(state, tier, action, { outcome: 'skip-cooldown' });
    } catch { /* no stamp yet */ }
    const failStamp = path.join(stateDir, `autorestart-${member}.fail`);
    try {
      if (Date.now() - fs.statSync(failStamp).mtimeMs < FAIL_BACKOFF_MS) return remember(state, tier, action, { outcome: 'skip-backoff' });
    } catch { /* no recent failure */ }
    const fp = fingerprintPath(stateDir, sid);
    const args = action === 'restart'
      ? ['seat', 'restart', '--member', addr, '--mode', 'fresh', '--source', 'hook', '--reason', `autopilot context-land-gate ${tier}`]
      : ['seat', 'clear', addr, '--reason', `autopilot handoff-landed ${tier} fp=${fp}`];
    const r = spawnSync(ft.bin(env), args, { encoding: 'utf8', timeout: TIMEOUT_MS, env });
    const rc = r.error ? `error:${r.error.code || r.error.message}` : r.status;
    const out = {
      outcome: !r.error && r.status === 0 ? 'requested' : 'failed', rc,
      stderr: String(r.stderr || '').split('\n')[0].slice(0, 200),
    };
    // Cooldown starts only after the courier accepted the request. A failure is retried on the next Stop.
    // A failure writes a short backoff stamp so a down courier costs one spawn a minute, not one per Stop.
    if (out.outcome === 'requested') {
      try { fs.writeFileSync(stamp, String(Date.now())); } catch { /* best effort */ }
      try { fs.rmSync(failStamp, { force: true }); } catch { /* best effort */ }
    } else {
      try { fs.writeFileSync(failStamp, String(Date.now())); } catch { /* best effort */ }
    }
    return remember(state, tier, action, out, { fp });
  } catch (e) {
    return remember(state, tier, action, { outcome: 'error', rc: String(e && e.message || e).slice(0, 100) });
  }
}

function requestFreshRestart(opts = {}) {
  return dispatch({ ...opts, action: 'restart' });
}

function requestAfterHandoff(opts = {}) {
  const action = opts.config && opts.config.autoAction === 'restart' ? 'restart' : 'clear';
  return dispatch({ ...opts, action });
}

module.exports = { requestFreshRestart, requestAfterHandoff, COOLDOWN_MS };
