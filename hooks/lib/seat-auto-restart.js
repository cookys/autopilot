'use strict';
/**
 * seat-auto-restart — ask the seat's courier for a fresh restart once a handoff note has landed.
 * Called by context-land-gate only in the `landed` branch. Never `--wait` (the courier rejects wait_on_self;
 * the engine waits for idle itself). Fail-open: never throws, never blocks the stop.
 * Skips: auto_restart not true, no fleet address, member in auto_restart_exclude, stamp < 10 min old.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const COOLDOWN_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 4000;

function requestFreshRestart({ tier, state, stateDir, config, env = process.env } = {}) {
  try {
    if (!config || config.autoRestart !== true) return { outcome: 'disabled' };
    const ft = require('../../scripts/lib/fleet-task.js');
    const addr = ft.ownerAddress();
    if (!addr) return { outcome: 'skip-no-address' };
    const member = addr.slice(addr.lastIndexOf('/') + 1);
    const excl = Array.isArray(config.autoRestartExclude) ? config.autoRestartExclude : [];
    if (excl.includes(member)) return { outcome: 'skip-excluded' };
    const stamp = path.join(stateDir, `autorestart-${member}.stamp`);
    try {
      if (Date.now() - fs.statSync(stamp).mtimeMs < COOLDOWN_MS) return { outcome: 'skip-cooldown' };
    } catch { /* no stamp yet */ }
    const r = spawnSync(ft.bin(env), ['seat', 'restart', '--member', addr, '--mode', 'fresh', '--source', 'hook',
      '--reason', `autopilot context-land-gate ${tier}`], { encoding: 'utf8', timeout: TIMEOUT_MS, env });
    try { fs.writeFileSync(stamp, String(Date.now())); } catch { /* best effort */ }
    const rc = r.error ? `error:${r.error.code || r.error.message}` : r.status;
    const out = {
      outcome: !r.error && r.status === 0 ? 'requested' : 'failed', rc,
      stderr: String(r.stderr || '').split('\n')[0].slice(0, 200),
    };
    if (state && typeof state === 'object') state.autoRestart = { at: new Date().toISOString(), tier, ...out };
    return out;
  } catch (e) {
    return { outcome: 'error', rc: String(e && e.message || e).slice(0, 100) };
  }
}

module.exports = { requestFreshRestart, COOLDOWN_MS };
