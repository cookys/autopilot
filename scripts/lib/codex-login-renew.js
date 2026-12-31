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
// prints can reach a log. One renewal per login at a time: a kernel flock on
// a file under the passwd home (not os.tmpdir(), $HOME or XDG_STATE_HOME, which
// can differ per seat), named from a hash of the login's real path so symlinks share it. The
// codex child inherits it, so it lasts until both the holder and codex are gone
// and there is no stale lock to evict.
// The locked file records the last attempt {expiresAtMs, atMs, ok}; the same
// expiry is not attempted again within ATTEMPT_COOLDOWN_MS.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RENEW_LEAD_MS = 4 * 60 * 1000; // renewable 4 minutes before expiry
const LOG_INTERVAL_MS = 5 * 60 * 1000;
const LOCK_POLL_MS = 2 * 1000;
const LOCK_MAX_WAIT_MS = 200 * 1000;
const ATTEMPT_COOLDOWN_MS = 10 * 60 * 1000;
const RUN_TIMEOUT_MS = 180 * 1000;

function realSrc(src) {
  try { return fs.realpathSync(String(src)); } catch { return path.resolve(String(src)); }
}

function lockPathFor(src) {
  const dir = process.env.AUTOPILOT_CODEX_RENEW_STATE_DIR
    || path.join(os.userInfo().homedir, '.local', 'state', 'autopilot', 'codex-renew');
  const hash = crypto.createHash('sha256').update(realSrc(src)).digest('hex').slice(0, 16);
  return path.join(dir, `${hash}.lock`);
}

// The lock belongs to the open file description, so it outlives the flock
// child and is held until this process closes fd (or dies).
// true = locked, false = held by someone else, null = cannot lock at all.
function tryLock(fd) {
  const r = spawnSync('flock', ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 10000 });
  if (r.status === 0) return true;
  return r.status === 75 ? false : null;
}

function readAttempt(fd) {
  try {
    const buf = Buffer.alloc(512);
    return JSON.parse(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)));
  } catch { return null; }
}

function writeAttempt(fd, attempt) {
  // One fixed-length overwrite: a kill at any point leaves a whole record.
  fs.writeSync(fd, JSON.stringify(attempt).padEnd(128), 0);
}

function defaultRunFn(src, lockFd) {
  // Codex only opens $CODEX_HOME/auth.json; under any other name it would act on a different login.
  if (path.basename(realSrc(src)) !== 'auth.json') return false;
  return spawnSync('codex', ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', 'Reply with OK.'], {
    cwd: os.tmpdir(),
    env: { ...process.env, CODEX_HOME: path.dirname(realSrc(src)) },
    stdio: ['ignore', 'ignore', 'ignore', ...(typeof lockFd === 'number' ? [lockFd] : [])],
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
  // (<= RUN_TIMEOUT_MS), so waiters never give up (LOCK_MAX_WAIT_MS) on a
  // holder that is merely sleeping toward the renewal moment.
  const msg = `codex 登入 ${new Date(expiresAtMs).toISOString()} 到期，等到 ${new Date(dueAtMs).toISOString()} 續期`;
  let nextLogAt = nowFn() + LOG_INTERVAL_MS;
  while (nowFn() < dueAtMs) {
    await sleep(Math.min(dueAtMs - nowFn(), LOG_INTERVAL_MS));
    if (nowFn() >= nextLogAt) {
      logger(msg);
      while (nextLogAt <= nowFn()) nextLogAt += LOG_INTERVAL_MS;
    }
  }

  let fd;
  try {
    const lockFile = lockPathFor(src);
    fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
    fd = fs.openSync(lockFile, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
  } catch {
    return { renewed: false, reason: 'renew_failed' };
  }
  try {
    const lockStartedMs = nowFn();
    for (;;) {
      const got = tryLock(fd);
      if (got) break;
      if (got === null || nowFn() - lockStartedMs >= LOCK_MAX_WAIT_MS) {
        return { renewed: false, reason: 'renew_failed' };
      }
      await sleep(LOCK_POLL_MS);
    }

    if (typeof stillDueFn === 'function') {
      let due = true;
      try { due = stillDueFn() !== false; } catch { due = true; }
      if (!due) return { renewed: true, reason: 'renewed_by_other' };
    }
    const last = readAttempt(fd);
    if (last && last.expiresAtMs === expiresAtMs && Math.abs(nowFn() - last.atMs) < ATTEMPT_COOLDOWN_MS) {
      return last.ok ? { renewed: true, reason: 'renewed_by_other' } : { renewed: false, reason: 'renew_failed' };
    }
    try {
      // Recorded before the run, so a holder killed mid-run still counts.
      writeAttempt(fd, { expiresAtMs, atMs: nowFn(), ok: false });
      if (!runResultOk(await runFn(src, fd))) return { renewed: false, reason: 'renew_failed' };
      writeAttempt(fd, { expiresAtMs, atMs: nowFn(), ok: true });
      return { renewed: true, reason: 'ran' };
    } catch {
      return { renewed: false, reason: 'renew_failed' };
    }
  } finally {
    try { fs.closeSync(fd); } catch { /* best effort */ }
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
  ATTEMPT_COOLDOWN_MS,
  RUN_TIMEOUT_MS,
};
