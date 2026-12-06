'use strict';
// Hub-down circuit breaker shared by every hook process of one account.
// Why: after the hub stops answering, each hook whose cache entry expired used to spawn `fleet` and wait its
// full timeout; 60 s of outage = every read in every hook paying it. First hub timeout opens the breaker for
// ~10-15 s; while it is open hub-class reads return {ok:false, why:'hub_down'} without spawning (callers keep
// their own 狀態未知 / fail-open paths: an open breaker is NEVER an empty success). When the window ends exactly
// one process (cross-process lock) probes with a short timeout; success closes it, failure re-opens it.
// State: ${AUTOPILOT_LIVE_DIR || XDG_RUNTIME_DIR/autopilot}/fleet-hub-breaker/<sha(bin,uid)>.json, mode 0600.
// AUTOPILOT_HUB_BREAKER=0 disables it. Courier-local verbs (whoami, --help, hook) must not be put behind it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const OPEN_MS = 10000;
const JITTER_MS = 5000;
const PROBE_TIMEOUT_MS = 500;
const LOCK_STALE_MS = 12000; // the probe runs with the caller's timeout (hooks cap reads well under 10 s)

function stateBase(env) {
  const live = env.AUTOPILOT_LIVE_DIR;
  if (live) return live;
  if (env.XDG_RUNTIME_DIR) return path.join(env.XDG_RUNTIME_DIR, 'autopilot');
  // Shared tmpdir fallback: another uid could pre-create this name and plant entries (review 01M95135PP). Use it only
  // when it is a real directory owned by us with no group/other access; otherwise throw, and every caller falls back
  // to a plain uncached read.
  const dir = path.join(os.tmpdir(), `autopilot-${process.getuid ? process.getuid() : 'u'}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077)) throw new Error(`unsafe state dir ${dir}`);
  return dir;
}

function files(env, bin) {
  const dir = path.join(stateBase(env), 'fleet-hub-breaker');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = crypto.createHash('sha256').update(`${bin}\u0001${process.getuid ? process.getuid() : ''}`).digest('hex').slice(0, 32);
  const file = path.join(dir, `${key}.json`);
  return { file, lock: `${file}.probe` };
}

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (s && typeof s.down_until === 'number') return s;
  } catch { /* absent or torn */ }
  return null;
}

function unlink(f) { try { fs.unlinkSync(f); } catch { /* ignore */ } }

/**
 * begin(env, bin) -> {open:boolean, probe:boolean, probeTimeoutMs?}
 *   open:true            return hub_down immediately, do not spawn
 *   open:false, probe    you are the single probe: spawn with probeTimeoutMs, then report
 *   open:false, !probe   breaker closed: spawn normally, report failures
 * Never throws: a broken state dir means "closed".
 */
function begin(env, bin, opts = {}) {
  if (env.AUTOPILOT_HUB_BREAKER === '0') return { open: false, probe: false, off: true };
  try {
    const { file, lock } = files(env, bin);
    const s = readState(file);
    if (!s) return { open: false, probe: false };
    // Soft = a hook cut its own short cap; that is not proof the hub is down. Advisory readers short-circuit while it
    // lasts; verdict readers (opts.verdict) read live, bounded by VERDICT_SOFT_MS (also while its probe lock is held).
    const soft = s.level === 'soft';
    const shut = soft && opts.verdict ? { open: false, probe: false, soft: true } : { open: true, probe: false };
    if (Date.now() < s.down_until) return shut;
    for (let i = 0; i < 2; i++) {
      try {
        fs.closeSync(fs.openSync(lock, 'wx', 0o600));
        return { open: false, probe: true, probeTimeoutMs: PROBE_TIMEOUT_MS };
      } catch {
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { unlink(lock); continue; }
        } catch { continue; }
        return shut;
      }
    }
    return shut;
  } catch { return { open: false, probe: false }; }
}

function recordFailure(env, bin, level) {
  if (env.AUTOPILOT_HUB_BREAKER === '0') return;
  try {
    const { file, lock } = files(env, bin);
    const now = Date.now();
    const soft = level === 'soft';
    const cur = readState(file);
    if (soft && cur && cur.level !== 'soft' && now < cur.down_until) return; // never downgrade a live hard open
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ opened_at: now, down_until: now + OPEN_MS + Math.floor(Math.random() * JITTER_MS), ...(soft ? { level: 'soft' } : {}) }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    unlink(lock);
  } catch { /* breaker is best effort */ }
}

function recordSuccess(env, bin) {
  if (env.AUTOPILOT_HUB_BREAKER === '0') return;
  try {
    const { file, lock } = files(env, bin);
    unlink(file);
    unlink(lock);
  } catch { /* ignore */ }
}

// A hub-class failure = the hub did not answer (timeout / killed / unreachable). A non-zero rc is an answer.
function isHubFailure({ timedOut, error, why, signal, status } = {}) {
  if (timedOut) return true;
  const w = String(why || error || '');
  if (/^(timeout|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EPIPE)/.test(w) || /^signal /.test(w) || /timed out/.test(w)) return true;
  if (signal) return true;
  return status === 124;
}

/** Report a finished spawn. `failed` = hub did not answer. Closes the breaker when it answered after a probe. */
function report(env, bin, guard, failed, level) {
  if (failed) recordFailure(env, bin, level);
  else if (guard && (guard.probe || guard.soft)) recordSuccess(env, bin);
}

/** Give back a probe lock taken by begin() without recording an outcome (the caller chose not to probe). */
function release(env, bin, guard) {
  if (!guard || !guard.probe) return;
  try { unlink(files(env, bin).lock); } catch { /* ignore */ }
}

// Verdict readers read live under a soft open, but a hung hub must still cost them under the 2 s per-event bar.
const VERDICT_SOFT_MS = 1500;

module.exports = { VERDICT_SOFT_MS, begin, release, recordFailure, recordSuccess, report, isHubFailure, stateBase, OPEN_MS, JITTER_MS, PROBE_TIMEOUT_MS };
