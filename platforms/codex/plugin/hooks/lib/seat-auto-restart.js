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
const { spawnSync, spawn } = require('child_process');

const COOLDOWN_MS = 10 * 60 * 1000;
const FAIL_BACKOFF_MS = 60 * 1000;
const TIMEOUT_MS = 4000;
// Handoff-clear watchdog: an accepted clear hands the pause to the new session's SessionStart
// (pm-resume seatControl('resume')). When no session ever starts the pause would hold the seat until
// its cap, so dispatch() spawns scripts/lib/handoff-clear-watchdog.js detached right after the accepted
// clear. AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S overrides the deadline: the string must match /^\d+$/ —
// "0" disables the spawn, 1..3600 is used as-is, anything else (exponent forms like "1e-400",
// fractions, signs, spaces, out-of-range) falls back to the default 180 with one
// watchdog_timeout_invalid row (32-bit ms ceiling: 2147484 s * 1000 overflows setTimeout, so the
// fallback is a spawn that still fires).
const WATCHDOG_DEFAULT_SECS = 180;
const WATCHDOG_MAX_SECS = 3600;

function watchdogSpawnSeconds(env, stateDir, member) {
  const raw = env && env.AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S;
  if (raw === undefined || String(raw).trim() === '') return WATCHDOG_DEFAULT_SECS;
  const s = String(raw).trim();
  // Digits only: Number("1e-400") is finite but 0, "45.5"/"-5"/" 45" are not integer strings —
  // the regex is the single gate, so every rejected form leaves exactly one telemetry row.
  if (!/^\d+$/.test(s)) {
    watchdogFallback(stateDir, member, 'not-digits-in-0..3600', s.slice(0, 60));
    return WATCHDOG_DEFAULT_SECS;
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > WATCHDOG_MAX_SECS) { // 2147484 overflows setTimeout's 32-bit ms ceiling
    watchdogFallback(stateDir, member, `outside-1..${WATCHDOG_MAX_SECS}`, s.slice(0, 60));
    return WATCHDOG_DEFAULT_SECS;
  }
  if (n === 0) return 0; // explicit opt-out: no spawn, no telemetry
  return n;
}

// One best-effort jsonl row explaining why the override was rejected (the seat's own key, like every
// other handoff-clear event). Without a stateDir/member there is nowhere to record it: skipped silently.
function watchdogFallback(stateDir, member, why, value) {
  try {
    if (!stateDir || !member) return;
    appendHandoffEvent(stateDir, seatArg(member), 'watchdog_timeout_invalid', undefined, `${value}:${why}`);
  } catch { /* best effort */ }
}

// Detached, stdio-ignored, unref'd: never blocks the hook, never inherits its pipes. A spawn failure is
// one telemetry row (watchdog_spawn_failed) and nothing else — the hook's return is untouched.
function spawnClearWatchdog({ stateDir, member, ts, timeoutSecs, env, sid, spawnImpl = spawn } = {}) {
  const fail = (e) => appendHandoffEvent(stateDir, seatArg(member), 'watchdog_spawn_failed', sid, String((e && e.message) || e).slice(0, 120));
  try {
    const watchdog = path.join(__dirname, '../../scripts/lib/handoff-clear-watchdog.js');
    const child = spawnImpl(process.execPath, [watchdog, stateDir, member, ts, String(timeoutSecs)],
      { detached: true, stdio: 'ignore', env });
    if (child && typeof child.unref === 'function') child.unref();
    // ENOENT and friends surface asynchronously: an 'error' listener keeps them to the same one row.
    if (child && typeof child.on === 'function') child.on('error', fail);
  } catch (e) {
    fail(e);
  }
}

function logDecision(stateDir, sid, outcome, reason) {
  try {
    const file = path.join(stateDir, `autorestart-log-${sid}.json`);
    let seen = {};
    try { seen = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first decision */ }
    const key = `${outcome}:${reason}`;
    if ((outcome === 'skipped' || outcome === 'skip-backoff') && seen[key]) return;
    if (outcome === 'requested' || outcome === 'gave-up') seen = {};
    seen[key] = true;
    fs.writeFileSync(file, JSON.stringify(seen));
    fs.appendFileSync(path.join(stateDir, 'auto-restart.log'), `${new Date().toISOString()} ${sid} ${outcome}: ${reason}\n`);
  } catch { /* diagnostics are best effort */ }
}

function fingerprintPath(stateDir, sid) {
  return path.join(stateDir, `fingerprint-${sid}.json`);
}

function remember(state, tier, action, out, extra) {
  if (state && typeof state === 'object') {
    state.autoRestart = { at: new Date().toISOString(), tier, action, ...extra, ...out };
  }
  return out;
}

// Positive whitelist (context_budget.auto_restart_include) for the NEW early-clear paths only (fresh-grace release and
// the task-boundary clear). T2/T3 full-context clears never consult it: a full context is always cleared.
// Non-empty list: only the named seats; empty or absent: NO seat (fail closed, early paths default off). Both sides are normalised (strip `@suffix`, take
// the last `/` segment), so a bare member name and a full fleet address both match.
function normMember(x) { return String(x || '').trim().replace(/@.*$/, '').split('/').pop(); }
function seatIncluded(config, member) {
  const inc = config && Array.isArray(config.autoRestartInclude) ? config.autoRestartInclude : [];
  if (inc.length === 0) return false;
  const m = normMember(member);
  return !!m && inc.some((x) => normMember(x) === m);
}

// The courier requires the full namespace/courier/member address: a `@<session>` suffix is refused
// (member_not_full_address, exit 2). normMember keeps only the member segment, so the argv address is
// the full address with the suffix stripped, never normMember's output.
function fullMemberAddress(x) { return String(x || '').trim().replace(/@.*$/, ''); }

function memberOf(addr) { return normMember(addr); }

// Natural breakpoint (task boundary): a seat closed a fleet task as done and its context is at least
// config.boundaryClearMin (default 120k; 0 disables). Pure decision, no IO.
function boundaryDecision(config, contextTokens) {
  const min = config && Number.isFinite(config.boundaryClearMin) ? config.boundaryClearMin : 120_000;
  if (!(min > 0)) return { clear: false, reason: 'disabled' };
  if (!Number.isFinite(contextTokens)) return { clear: false, reason: 'no-context' };
  return contextTokens >= min ? { clear: true, reason: 'at-boundary' } : { clear: false, reason: 'below-min' };
}

// Work that is genuinely bound to this session and would be lost by a handoff: an in-session subagent
// (background_tasks row of an agent kind, or a session agent stamp without ended_at). A background shell
// or monitor is NOT bound — the dispatch rail is its own process and the result lands on the ticket and
// in the work dir — so it never defers the handoff. An unrecognised row type counts as bound (conservative).
// PM 01M9SM119P: empty until a clear/restart readback shows background shells survive a handoff;
// until then every running row stays bound.
const BG_DETACHED_TYPES = new Set([]);
function isBoundBackgroundRow(row) {
  if (!row || !row.id) return false;
  const type = String(row.type || '').trim().toLowerCase();
  if (!type) return true; // no type: cannot tell, stay conservative
  return !BG_DETACHED_TYPES.has(type);
}

// Count the distinct bound works from the Stop payload and the session's agent stamps.
function hasRunningBackgroundWork(payload, sid, env = process.env) {
  const ids = new Set();
  const done = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'error']);
  for (const row of (Array.isArray(payload && payload.background_tasks) ? payload.background_tasks : [])) {
    if (row && row.id && isBoundBackgroundRow(row) && !done.has(String(row.status || '').toLowerCase())) ids.add(String(row.id));
  }
  if (sid) {
    try {
      const { resolveLiveDir, sanitizeSessionId } = require('../../scripts/lib/live-state-dir.js');
      const base = env.AUTOPILOT_LIVE_DIR || resolveLiveDir().base;
      const dir = path.join(base, 'agents', sanitizeSessionId(sid));
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const row = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
          if (row.session_id === sid && row.agent_id) {
            if (row.ended_at) ids.delete(String(row.agent_id));
            else ids.add(String(row.agent_id));
          }
        } catch { /* ignore unreadable stamp */ }
      }
    } catch { /* no session stamps */ }
  }
  return ids.size;
}

function courier(args, env, timeout = TIMEOUT_MS) {
  const ft = require('../../scripts/lib/fleet-task.js');
  try {
    return spawnSync(ft.bin(env), args, { encoding: 'utf8', timeout, env });
  } catch (error) { return { error }; }
}

const SEAT_CONTROL_TIMEOUT_MS = 5000;

// pause/resume are always scoped to the seat member (full address, @suffix stripped — the courier refuses a
// member containing @). A bare `seat resume` is only authorised when the caller's process ancestry is inside a
// registered session of the same seat (fleet courierd seat_pause_wiring.rs seat_pause_target); a `fleet` child
// spawned by a NEW session may observe no registered seat, so both verbs name the member explicitly.
function seatArg(addr) { return fullMemberAddress(addr).split('/').pop(); }

// Every pause/resume outcome is appended to handoff-clear.jsonl (pause_ok/pause_failed/resume_ok/resume_failed,
// with rc) whether it succeeded or not. Telemetry never interrupts delivery: all IO is best effort.
function seatControl(action, env, stateDir, addr, sid) {
  const args = action === 'pause'
    ? ['seat', 'pause', seatArg(addr), '--reason', 'handoff-clear', '--max-min', '10']
    : ['seat', 'resume', seatArg(addr)];
  const attempt = () => {
    const r = courier(args, env, SEAT_CONTROL_TIMEOUT_MS);
    if (r.error) return { rc: `error:${r.error.code || r.error.message}` };
    return { rc: r.status, stderr: String(r.stderr || '').split('\n')[0].slice(0, 200) };
  };
  let res = attempt();
  if (action === 'resume' && res.rc !== 0) res = attempt(); // one retry: a missed resume holds the seat until its cap
  const ok = res.rc === 0;
  if (!ok) console.error(`handoff-clear ${action} failed (${res.rc}${res.stderr ? ` ${res.stderr}` : ''})`);
  appendHandoffEvent(stateDir, seatArg(addr), `${action}_${ok ? 'ok' : 'failed'}`, sid, res.rc);
  return ok;
}

// handoff-clear.lock serialises the handoff-clear critical sections: the dispatch side writes
// pause_ok + clear_sent under it, and the watchdog re-reads the journal and sends its resume under
// the SAME lock, so an older watchdog can never lift a pause a newer clear created between its read
// and its resume. OS flock on a descriptor opened with fs.openSync and kept until the section ends
// (the account-observation pattern; Node has no flockSync of its own). flock(1) takes the lock on
// the inherited fd; perl (Fcntl) is the fallback where flock(1) is absent (stock macOS). Every step
// is best effort: a missing tool, an unopenable file or a holder that outlasts the wait runs the
// section unlocked rather than throwing — a lost lock weakens the guard, it never blocks delivery.
const LOCK_WAIT_MS = 5000;
const LOCK_TOOL_TIMEOUT_MS = 2000;
const LOCK_POLL_MS = 20;
const PERL_FLOCK = 'use Fcntl qw(:flock); open(my $f, ">&=", 3) or exit 2; if (flock($f, LOCK_EX|LOCK_NB)) { exit 0 } exit($!{EWOULDBLOCK} ? 75 : 2);';

function findTool(name) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue; // an empty or relative entry means "the current directory": never run a tool from there
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch (_) { /* next */ }
  }
  return null;
}

// One non-blocking attempt: { fd } when held, null when busy, false when no lock tool exists.
function tryHandoffLock(lockPath) {
  let fd;
  try { fd = fs.openSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600); } catch (_) { return false; }
  try { if (!fs.fstatSync(fd).isFile()) throw new Error('ENOTREG'); } catch (_) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } return false; }
  const runs = [];
  const flock = findTool('flock');
  if (flock) runs.push({ cmd: flock, args: ['-E', '75', '-n', '3'] });
  const perl = findTool('perl');
  if (perl) runs.push({ cmd: perl, args: ['-e', PERL_FLOCK] });
  for (const r of runs) {
    let res;
    try { res = spawnSync(r.cmd, r.args, { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: LOCK_TOOL_TIMEOUT_MS, killSignal: 'SIGKILL' }); } catch (_) { continue; }
    if (res.status === 0) { return { fd, lockPath }; }
    if (res.status === 75) break; // busy
  }
  try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  return null;
}

// Runs fn under an exclusive flock on <stateDir>/handoff-clear.lock, polling until LOCK_WAIT_MS.
// Returns fn's value. When the lock cannot be taken (busy past the wait), the lock file is
// unusable, or no flock tool exists, fn still runs unlocked: the guard is best-effort by
// contract, never a new failure mode on the hook path.
function withHandoffLock(stateDir, fn) {
  let lockPath;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    lockPath = path.join(stateDir, 'handoff-clear.lock');
  } catch (_) { return fn(); } // the state dir cannot even be created: nothing to lock against
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const held = tryHandoffLock(lockPath);
    if (held) {
      try { return fn(); } finally { try { fs.closeSync(held.fd); } catch (_) { /* closing the descriptor frees the lock */ } }
    }
    if (held === false || Date.now() >= deadline) return fn(); // no tool, or busy past the wait: run unlocked
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
  }
}

function appendHandoffEvent(stateDir, seat, event, session, rc, ts) {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const row = { seat, event, ts: ts || new Date().toISOString(), session };
    if (rc !== undefined) row.rc = rc;
    fs.appendFileSync(path.join(stateDir, 'handoff-clear.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
  } catch { /* telemetry must never interrupt delivery */ }
}

function dispatch({ tier, state, stateDir, config, env = process.env, sid, action, memberGate, payload, forceBackground = false, handoffAt = 0, spawnImpl = spawn } = {}) {
  try {
    if (!config || config.autoRestart !== true) return remember(state, tier, action, { outcome: 'disabled' });
    const ft = require('../../scripts/lib/fleet-task.js');
    const addr = ft.ownerAddress();
    if (!addr) return remember(state, tier, action, { outcome: 'skip-no-address' });
    const member = normMember(addr);
    const excl = Array.isArray(config.autoRestartExclude) ? config.autoRestartExclude : [];
    if (excl.some((x) => normMember(x) === member)) return remember(state, tier, action, { outcome: 'skip-excluded' });
    if (typeof memberGate === 'function') { const g = memberGate(member); if (g) return remember(state, tier, action, { outcome: g }); }
    const stamp = path.join(stateDir, `autorestart-${member}.stamp`);
    // Pre-upgrade stamps were keyed by the raw last address segment (with any `@suffix`): honour both keys, newer wins.
    const legacy = addr.slice(addr.lastIndexOf('/') + 1);
    const stampAge = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
    const lastStamp = Math.max(stampAge(stamp), legacy !== member ? stampAge(path.join(stateDir, `autorestart-${legacy}.stamp`)) : 0);
    try {
      if (lastStamp && Date.now() - lastStamp < COOLDOWN_MS) return remember(state, tier, action, { outcome: 'skip-cooldown' });
    } catch { /* no stamp yet */ }
    const failAge = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
    const failStamp = path.join(stateDir, `autorestart-${member}.fail`);
    const sessionFail = path.join(stateDir, `autorestart-failure-${sid}.json`);
    let failures = {};
    try { failures = JSON.parse(fs.readFileSync(sessionFail, 'utf8')); } catch { /* first failure */ }
    if (failures.sid !== sid || (failures.gaveUp && handoffAt > failures.gaveUp)) failures = {};
    if (failures.gaveUp) return remember(state, tier, action, { outcome: 'gave-up' });
    try {
      // honour the pre-upgrade raw-segment key too, same as the cooldown stamp
      const lastFail = Math.max(failAge(failStamp), legacy !== member ? failAge(path.join(stateDir, `autorestart-${legacy}.fail`)) : 0);
      if (lastFail && Date.now() - lastFail < Math.min(30 * 60 * 1000, FAIL_BACKOFF_MS * 2 ** Math.max(0, (failures.count || 1) - 1))) return remember(state, tier, action, { outcome: 'skip-backoff' });
    } catch { /* no recent failure */ }
    const count = hasRunningBackgroundWork(payload, sid, env);
    if (count && !forceBackground) return remember(state, tier, action, { outcome: 'deferred', deferred: true, reason: 'background-work', count });
    const fp = fingerprintPath(stateDir, sid);
    const target = fullMemberAddress(addr);
    const args = action === 'restart'
      ? ['seat', 'restart', '--member', target, '--mode', 'fresh', '--source', 'hook', '--reason', `autopilot context-land-gate ${tier}`]
      : ['seat', 'clear', target, '--reason', `autopilot handoff-landed ${tier} fp=${fp}`];
    const handoff = tier !== 'boundary';
    // Pause before the clear, then the courier request. The section below lifts the pause in the SAME trip
    // unless the clear was accepted: an accepted clear hands the pause over to the new session's SessionStart
    // (pm-resume seatControl('resume')) — resuming here would let the old session receive messages before the
    // handoff reader runs. When the clear was NOT accepted (failure, timeout, exception) the handoff-level
    // finally ALWAYS resumes, whatever the pause returned: a resume on a seat that was never paused is
    // harmless, and a pause whose outcome is unknown must never leak until its cap.
    // Pause + accepted clear + clear_sent + the watchdog spawn decision share ONE handoff-clear.lock
    // critical section (seatControl('pause') records pause_ok, the accepted branch records clear_sent and
    // decides the spawn), and the watchdog's journal re-read + resume travel under the SAME lock: a newer
    // cycle's rows can never land between an older watchdog's read and its resume (supersession race).
    // The not-accepted finally resume stays OUTSIDE the lock: it is a fail-open lift, never a decision.
    let accepted = false;
    let result;
    const pauseThenClear = () => {
      if (handoff) seatControl('pause', env, stateDir, addr, sid); // records pause_ok INSIDE the lock
      try {
        const r = courier(args, env);
        const rc = r.error ? `error:${r.error.code || r.error.message}` : r.status;
        accepted = !r.error && r.status === 0;
        const out = {
          outcome: accepted ? 'requested' : 'failed', rc,
          stderr: String(r.stderr || '').split('\n')[0].slice(0, 200),
        };
        // Cooldown starts only after the courier accepted the request. A failure is retried on the next Stop.
        // A failure writes a short backoff stamp so a down courier costs one spawn a minute, not one per Stop.
        if (accepted) {
          if (handoff) {
            const ts = new Date().toISOString();
            // pause_ok (above) and clear_sent travel inside this one section: an older watchdog taking the
            // lock either sees both rows of this cycle or neither, never a half-written one.
            appendHandoffEvent(stateDir, member, 'clear_sent', sid, undefined, ts);
            // Accepted clear: the pause goes over to the new session's SessionStart. Backstop for the case
            // where no session ever starts (the 06:03 updater leak): a detached watchdog resumes the seat
            // after the deadline unless session_read / resume_ok at or after this clear lifted the pause.
            // 0 disables it; invalid overrides fall back to the default with one telemetry row.
            const watchdogSecs = watchdogSpawnSeconds(env, stateDir, addr);
            if (watchdogSecs > 0) spawnClearWatchdog({ stateDir, member, ts, timeoutSecs: watchdogSecs, env, sid, spawnImpl });
          }
          try { fs.writeFileSync(stamp, String(Date.now())); } catch { /* best effort */ }
          try { fs.rmSync(failStamp, { force: true }); } catch { /* best effort */ }
          try { fs.rmSync(sessionFail, { force: true }); } catch { /* best effort */ }
        } else {
          failures = { sid, count: (failures.count || 0) + 1 };
          if (failures.count >= 3) failures.gaveUp = Date.now();
          try { fs.writeFileSync(failStamp, JSON.stringify(failures)); } catch { /* best effort */ }
          try { fs.writeFileSync(sessionFail, JSON.stringify(failures)); } catch { /* best effort */ }
          if (failures.gaveUp) out.gaveUp = true;
        }
        return out;
      } finally {
        // Resume in the same trip whenever the clear was NOT accepted (failed / exception / timeout) and this is
        // the handoff tier: the pause would otherwise leak until its cap, and a pause whose outcome is unknown
        // must not stop the resume. An accepted clear leaves it for the new session's SessionStart.
        if (handoff && !accepted) seatControl('resume', env, stateDir, addr, sid);
      }
    };
    // The section travels inside ONE lock acquisition (pause -> courier clear -> clear_sent + spawn decision),
    // so pause_ok and clear_sent always land atomically from a watchdog's point of view. The not-accepted
    // finally resume stays OUTSIDE the lock: it is a fail-open lift, never a decision, and must never be
    // gated by the lock wait. withHandoffLock is best effort and never throws; the dispatch outer catch
    // keeps the no-throw contract.
    result = handoff ? withHandoffLock(stateDir, pauseThenClear) : pauseThenClear();
    return remember(state, tier, action, result, { fp });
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

// Task-boundary clear: same courier path, same cooldown, include / exclude lists and auto_restart switch.
function requestAtBoundary(opts = {}) {
  const d = boundaryDecision(opts.config, opts.contextTokens);
  if (!d.clear) return { outcome: `skip-${d.reason}` };
  return dispatch({ ...opts, tier: 'boundary', action: 'clear', memberGate: (m) => (seatIncluded(opts.config, m) ? null : 'skip-not-included') });
}

module.exports = { appendHandoffEvent, seatControl, hasRunningBackgroundWork, requestFreshRestart, requestAfterHandoff, requestAtBoundary, boundaryDecision, seatIncluded, memberOf, logDecision, COOLDOWN_MS, watchdogSpawnSeconds, spawnClearWatchdog, withHandoffLock };
