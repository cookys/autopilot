'use strict';
// Short-TTL, single-flight cache for read-only `fleet` list calls made by hooks.
// Why: every Stop / UserPromptSubmit / PreToolUse hook used to spawn its own `fleet tasks --all` etc.,
// which pegged the hub's main thread. Same account + same argv inside the TTL = one spawn.
// Rules: only successful reads are cached. An expired entry is NEVER returned as a success: a failed
// refresh returns {ok:false}, so callers keep their own "狀態未知" paths (unreadable != none).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const breaker = require('./fleet-hub-breaker.js');

const TTL_DEFAULT_MS = 20000;
const TTL_MIN_MS = 15000;
const TTL_MAX_MS = 30000;
const POLL_MS = 25;

function clampTtl(ttlMs) {
  const n = Number(ttlMs);
  if (!Number.isFinite(n) || n <= 0) return TTL_DEFAULT_MS;
  return Math.min(TTL_MAX_MS, Math.max(TTL_MIN_MS, n));
}

function cacheDir(env) {
  return path.join(breaker.stateBase(env), 'fleet-read-cache');
}

// Caller-dependent reads: `--mine` is the seat this shell runs under, `pm ...` and `console --seat-view` answer for the calling seat.
// Seats of one account share a uid and the hook env usually has no FLEET_ADDRESS, so these are cached only
// under an explicit caller scope (the hook's session id); without one they are plain reads.
function callerDependent(argv) { return argv.includes('--mine') || argv.includes('--seat-view') || argv[0] === 'pm'; }

function keyOf(argv, bin, env, scope) {
  const ident = [bin, String(env.FLEET_ADDRESS || ''), String(process.getuid ? process.getuid() : ''), String(scope || ''), argv.join('\u0000')].join('\u0001');
  return crypto.createHash('sha256').update(ident).digest('hex');
}

function sleep(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* busy fallthrough */ }
}

function holderGone(lock) {
  const pid = Number(fs.readFileSync(lock, 'utf8'));
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}

function readEntry(file) {
  try {
    const e = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (e && typeof e.at === 'number' && typeof e.stdout === 'string' && Number.isInteger(e.status)) return e;
  } catch { /* absent or torn */ }
  return null;
}

function writeEntry(file, entry) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

function isJsonArgv(argv) { return argv.includes('--json'); }

function spawnOnce(bin, argv, timeoutMs, maxBuffer, env, okStatuses) {
  const r = spawnSync(bin, argv, { encoding: 'utf8', timeout: timeoutMs, maxBuffer, env, stdio: ['ignore', 'pipe', 'pipe'], killSignal: 'SIGKILL' });
  const stderr = String(r.stderr || '');
  if (r.error) return { ok: false, stdout: String(r.stdout || ''), stderr, status: r.status, why: r.error.code === 'ETIMEDOUT' ? 'timeout' : (r.error.code || 'error') };
  if (r.status === null) return { ok: false, stdout: String(r.stdout || ''), stderr, status: null, why: r.signal ? `signal ${r.signal}` : 'timeout' };
  if (!okStatuses.includes(r.status)) return { ok: false, stdout: String(r.stdout || ''), stderr, status: r.status, why: `rc ${r.status}` };
  const stdout = String(r.stdout || '');
  if (isJsonArgv(argv) && r.status === 0) {
    try { JSON.parse(stdout); } catch { return { ok: false, stdout, stderr, status: r.status, why: 'unparseable' }; }
  }
  return { ok: true, stdout, stderr, status: r.status, why: '' };
}

// Hub-class read behind the hub-down breaker: open -> {ok:false, why:'hub_down'} with no spawn (never an empty
// success); the single probe after the window gets a short timeout; a hub timeout / kill opens it again.
// R8 two-level breaker. A read cut at a hook's own short cap (opts.cut: the timeout is a cap, not a verdict) or a probe
// bounded by opts.probeCapMs that fails records a SOFT open: advisory readers short-circuit for one window, verdict
// readers still read live. A failure at the caller's full timeout records a HARD open. A slow but alive hub (300-900 ms)
// therefore never hard-opens through the caps, and its next uncut read closes the breaker.
function guardedSpawn(bin, argv, timeoutMs, maxBuffer, env, okStatuses, probeCapMs, cut) {
  const g = breaker.begin(env, bin);
  if (g.open) return { ok: false, stdout: '', stderr: '', status: null, why: 'hub_down' };
  const capped = Boolean(cut) || Boolean(g.probe && probeCapMs > 0);
  // The probe gets probeCapMs even when it is longer than the caller's per-read cap (review round 2: a probe cut at
  // 200/500 ms can never close the breaker on a 600 ms hub). The caller bounds probeCapMs by its own budget.
  const r = spawnOnce(bin, argv, g.probe && probeCapMs > 0 ? probeCapMs : timeoutMs, maxBuffer, env, okStatuses);
  breaker.report(env, bin, g, !r.ok && breaker.isHubFailure({ why: r.why, status: r.status }), capped ? 'soft' : 'hard');
  return r;
}

/**
 * cachedFleetRead(argv, {ttlMs, timeoutMs, env, bin, maxBuffer, okStatuses}) ->
 *   {ok, stdout, stderr, status, fromCache, ageMs, why}
 * okStatuses: exit codes treated as a readable result (default [0]); a caller that reads rc 3
 * ("incomplete but readable") passes [0, 3].
 * force: skip a fresh entry and read live, still under the per-key lock, then store the result. A fill
 * already in flight finishes first, so the forced (newer) read is the one left in the cache.
 */
function cachedFleetRead(argv, opts = {}) {
  const env = opts.env || process.env;
  const bin = opts.bin || env.FLEET_BIN || 'fleet';
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 5000;
  // shortTtlMs: explicit per-caller TTL below the 15 s clamp (task show); every other caller keeps the clamp.
  const ttl = Number(opts.shortTtlMs) > 0 ? Number(opts.shortTtlMs) : clampTtl(opts.ttlMs);
  const maxBuffer = opts.maxBuffer || 64 * 1024 * 1024;
  const okStatuses = opts.okStatuses || [0];
  const fail = (why, extra = {}) => ({ ok: false, stdout: '', stderr: '', status: null, fromCache: false, ageMs: null, why, ...extra });
  // AUTOPILOT_FLEET_READ_CACHE=0: plain read every time (rollback switch; also what test fixtures that
  // rewrite their fake fleet between runs use).
  if (env.AUTOPILOT_FLEET_READ_CACHE === '0' || (callerDependent(argv) && !opts.scope)) {
    const r = guardedSpawn(bin, argv, timeoutMs, maxBuffer, env, okStatuses, opts.probeCapMs, opts.cut);
    return { ...r, fromCache: false, ageMs: 0 };
  }
  let dir; let file; let lock;
  try {
    dir = cacheDir(env);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = keyOf(argv, bin, env, opts.scope);
    file = path.join(dir, `${key}.json`);
    lock = `${file}.lock`;
  } catch {
    // Cache dir unusable: behave as a plain read, never as a failure.
    const r = guardedSpawn(bin, argv, timeoutMs, maxBuffer, env, okStatuses, opts.probeCapMs, opts.cut);
    return { ...r, fromCache: false, ageMs: null };
  }
  const fresh = () => {
    const e = readEntry(file);
    const age = e ? Date.now() - e.at : null;
    return e && age >= 0 && age <= ttl ? { e, age } : null;
  };
  const hit = (f) => ({ ok: true, stdout: f.e.stdout, stderr: '', status: f.e.status, fromCache: true, ageMs: f.age, why: '' });

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const f = opts.force ? null : fresh();
    if (f) return hit(f);
    let held = false;
    try { const fd = fs.openSync(lock, 'wx', 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); held = true; } catch { /* someone holds it */ }
    if (held) {
      try {
        const left = Math.max(1, deadline - Date.now());
        const r = guardedSpawn(bin, argv, left, maxBuffer, env, okStatuses, opts.probeCapMs, opts.cut);
        if (r.ok) writeEntry(file, { at: Date.now(), argv, status: r.status, stdout: r.stdout });
        return { ...r, fromCache: false, ageMs: 0 };
      } finally { try { fs.unlinkSync(lock); } catch { /* ignore */ } }
    }
    // Break a lock whose holder must already have timed out.
    try {
      const st = fs.statSync(lock);
      // A holder killed by its hook timeout leaves the lock: break it at once when its pid is gone, else after timeout+2s.
      if (Date.now() - st.mtimeMs > timeoutMs + 2000 || holderGone(lock)) { fs.unlinkSync(lock); continue; }
    } catch { continue; }
    if (Date.now() >= deadline) return fail('timeout');
    sleep(POLL_MS);
  }
}

// Spawn-less access for a caller that runs its own (verdict-class) spawn: peek a fresh entry, store a successful read,
// forget an entry after a write. Same dir, key and entry format as cachedFleetRead.
function entryFile(argv, opts) {
  const env = opts.env || process.env;
  const dir = cacheDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${keyOf(argv, opts.bin || 'fleet', env, opts.scope)}.json`);
}
function peekEntry(argv, opts) {
  try {
    const e = readEntry(`${entryFile(argv, opts)}${opts.stale ? '.stale' : ''}`);
    const age = e ? Date.now() - e.at : null;
    return e && age >= 0 && age <= opts.ttlMs && (opts.binPath === undefined || e.bin === opts.binPath) ? { stdout: e.stdout, status: e.status, ageMs: age } : null;
  } catch { return null; }
}
function storeEntry(argv, opts, r) {
  try { writeEntry(entryFile(argv, opts), { at: Date.now(), argv, status: r.status, stdout: r.stdout, bin: opts.binPath }); } catch { /* cache is optional */ }
}
// forgetEntry keeps the dropped entry as `.stale` (the pre-write snapshot): only a reader of fields a write cannot
// change (opts.stale) may use it, within the same TTL.
// A forget also bumps a generation file: a reader that began its spawn before the write compares generations and skips its store.
let genSeq = 0;
function genOf(argv, opts) {
  try { return fs.readFileSync(`${entryFile(argv, opts)}.gen`, 'utf8'); } catch { return ''; }
}
function forgetEntry(argv, opts) {
  try {
    const f = entryFile(argv, opts);
    try { fs.writeFileSync(`${f}.gen`, `${Date.now()}-${process.pid}-${++genSeq}`, { mode: 0o600 }); } catch { /* ignore */ }
    fs.renameSync(f, `${f}.stale`);
  } catch { /* absent */ }
}

module.exports = { genOf, peekEntry, storeEntry, forgetEntry, VERDICT_SOFT_MS: breaker.VERDICT_SOFT_MS, cachedFleetRead, callerDependent, clampTtl, cacheDir, TTL_DEFAULT_MS, TTL_MIN_MS, TTL_MAX_MS };
