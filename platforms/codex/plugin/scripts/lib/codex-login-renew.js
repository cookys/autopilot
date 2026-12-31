'use strict';
// codex-login-renew.js — wait until a codex login is close enough to expiry
// that a normal codex run renews it itself, then run one such command.
//
// Codex only refreshes the access token when it expires in under 5 minutes
// (or is already expired). A login-copy gate that needs more remaining
// lifetime than that therefore leaves a window where no dispatch can start.
// renewWhenDue closes that window: it waits until 4 minutes before expiry
// (inside the self-renewal window, with a minute of slack), runs one trivial
// read-only codex command against the ORIGINAL login's CODEX_HOME so codex
// renews it, and reports whether it ran. It never reads, prints, or writes
// the login file — the expiry is supplied by the caller.
//
//   renewWhenDue({ src, expiresAtMs, maxWaitMs, nowFn, sleepFn, runFn, stillDueFn, log })
//     -> Promise<{ renewed: boolean, reason: string }>
//   stillDueFn (optional): asked once under the lock; false means a peer
//   already renewed this expiry while we were waiting, so nothing is run.
//   reasons: 'ran' | 'renewed_by_other' | 'wait_too_long' | 'renew_failed'
//
// The command's output is discarded entirely (stdio 'ignore'); nothing it
// prints can reach a log. One renewal per src at a time: a lock directory
// under os.tmpdir() named from the uid and a hash of the src path.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RENEW_LEAD_MS = 4 * 60 * 1000; // renewable 4 minutes before expiry
const LOG_INTERVAL_MS = 5 * 60 * 1000;
const LOCK_POLL_MS = 2 * 1000;
const LOCK_MAX_WAIT_MS = 200 * 1000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const RUN_TIMEOUT_MS = 180 * 1000;

function lockPathFor(src) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const hash = crypto.createHash('sha256').update(String(src)).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `autopilot-codex-renew-${uid}-${hash}.lock`);
}

function defaultRunFn(src) {
  return spawnSync('codex', ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', 'Reply with OK.'], {
    cwd: os.tmpdir(),
    env: { ...process.env, CODEX_HOME: path.dirname(String(src)) },
    stdio: 'ignore',
    timeout: RUN_TIMEOUT_MS,
    shell: false,
  });
}

function runResultOk(res) {
  if (res === undefined || res === null || res === true) return true;
  if (res === false) return false;
  if (typeof res === 'object') {
    if (res.error) return false;
    if (res.ok === false) return false;
    if (typeof res.status === 'number') return res.status === 0;
    if (res.signal) return false;
    if (res.ok === true) return true;
    return true;
  }
  return Boolean(res);
}

async function renewWhenDue({ src, expiresAtMs, maxWaitMs = 0, nowFn = Date.now, sleepFn, runFn = defaultRunFn, stillDueFn, log } = {}) {
  const sleep = typeof sleepFn === 'function'
    ? sleepFn
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const logger = typeof log === 'function' ? log : () => {};
  const maxWait = typeof maxWaitMs === 'number' && Number.isFinite(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : 0;
  const dueAtMs = expiresAtMs - RENEW_LEAD_MS;
  const startMs = nowFn();
  if (startMs < dueAtMs && dueAtMs - startMs > maxWait) {
    return { renewed: false, reason: 'wait_too_long' };
  }

  // Wait BEFORE taking the lock: the lock guards only the bounded runFn call
  // (<= RUN_TIMEOUT_MS), so it never outlives LOCK_STALE_MS / LOCK_MAX_WAIT_MS
  // while a holder is merely sleeping toward the renewal moment.
  const msg = `codex 登入 ${new Date(expiresAtMs).toISOString()} 到期，等到 ${new Date(dueAtMs).toISOString()} 續期`;
  let nextLogAt = nowFn() + LOG_INTERVAL_MS;
  while (nowFn() < dueAtMs) {
    await sleep(Math.min(dueAtMs - nowFn(), LOG_INTERVAL_MS));
    if (nowFn() >= nextLogAt) {
      logger(msg);
      while (nextLogAt <= nowFn()) nextLogAt += LOG_INTERVAL_MS;
    }
  }

  const lockDir = lockPathFor(src);
  const lockStartedMs = nowFn();
  let acquired = false;
  let heldByOther = false;
  for (;;) {
    try {
      fs.mkdirSync(lockDir); // atomic: only one creator wins
      acquired = true;
      break;
    } catch (e) {
      if (e && e.code !== 'EEXIST') return { renewed: false, reason: 'renew_failed' };
      let stale = false;
      try {
        stale = nowFn() - fs.statSync(lockDir).mtimeMs > LOCK_STALE_MS;
      } catch {
        // Lock vanished between mkdir and stat: someone released it.
        heldByOther = true;
        break;
      }
      if (stale) {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch (rmErr) {
          // Cannot evict (e.g. EPERM on another uid's dir in sticky /tmp):
          // give up instead of spinning on mkdir/stat/rm without sleeping.
          if (!rmErr || rmErr.code !== 'ENOENT') return { renewed: false, reason: 'renew_failed' };
        }
        continue;
      }
      if (nowFn() - lockStartedMs >= LOCK_MAX_WAIT_MS) {
        return { renewed: false, reason: 'renew_failed' };
      }
      await sleep(LOCK_POLL_MS);
      if (!fs.existsSync(lockDir)) { heldByOther = true; break; }
    }
  }
  if (heldByOther) return { renewed: true, reason: 'renewed_by_other' };
  if (!acquired) return { renewed: false, reason: 'renew_failed' };

  try {
    if (typeof stillDueFn === 'function') {
      let due = true;
      try { due = stillDueFn() !== false; } catch { due = true; }
      if (!due) return { renewed: true, reason: 'renewed_by_other' };
    }
    let res;
    try {
      res = await runFn(src);
    } catch {
      return { renewed: false, reason: 'renew_failed' };
    }
    return runResultOk(res)
      ? { renewed: true, reason: 'ran' }
      : { renewed: false, reason: 'renew_failed' };
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

module.exports = {
  renewWhenDue,
  defaultRunFn,
  lockPathFor,
  RENEW_LEAD_MS,
  LOG_INTERVAL_MS,
  LOCK_POLL_MS,
  LOCK_MAX_WAIT_MS,
  LOCK_STALE_MS,
  RUN_TIMEOUT_MS,
};
