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
const os = require('os');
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

// The override is validated BEFORE any trim: a value with leading/trailing whitespace (" 45 ", "45\n")
// is invalid (one watchdog_timeout_invalid row) and falls back to the default, never silently honoured.
function watchdogSpawnSeconds(env, stateDir, member) {
  const raw = env && env.AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S;
  if (raw === undefined || String(raw) === '') return WATCHDOG_DEFAULT_SECS;
  const s = String(raw);
  // Digits only: Number("1e-400") is finite but 0, "45.5"/"-5"/" 45"/"45 " are not integer strings —
  // the regex is the single gate (a whitespace-padded value fails it and leaves exactly one row), so
  // every rejected form leaves exactly one telemetry row.
  if (!/^\d+$/.test(s)) {
    watchdogFallback(stateDir, member, 'not-digits-in-0..3600', s.slice(0, 60), env);
    return WATCHDOG_DEFAULT_SECS;
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > WATCHDOG_MAX_SECS) { // 2147484 overflows setTimeout's 32-bit ms ceiling
    watchdogFallback(stateDir, member, `outside-1..${WATCHDOG_MAX_SECS}`, s.slice(0, 60), env);
    return WATCHDOG_DEFAULT_SECS;
  }
  if (n === 0) return 0; // explicit opt-out: no spawn, no telemetry
  return n;
}

// One best-effort jsonl row explaining why the override was rejected (the seat's own key, like every
// other handoff-clear event). Without a stateDir/member there is nowhere to record it: skipped silently.
function watchdogFallback(stateDir, member, why, value, env) {
  try {
    if (!stateDir || !member) return;
    appendHandoffEvent(stateDir, seatArg(member), 'watchdog_timeout_invalid', undefined, `${value}:${why}`, undefined, undefined, env);
  } catch { /* best effort */ }
}

// Detached, stdio-ignored, unref'd: never blocks the hook, never inherits its pipes. A spawn failure is
// one telemetry row (watchdog_spawn_failed) and nothing else — the hook's return is untouched.
function spawnClearWatchdog({ stateDir, member, ts, timeoutSecs, env, sid, spawnImpl = spawn } = {}) {
  const fail = (e) => appendHandoffEvent(stateDir, seatArg(member), 'watchdog_spawn_failed', sid, String((e && e.message) || e).slice(0, 120), undefined, undefined, env);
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

// Clear records (auto-restart.log, handoff-clear.jsonl) live outside the state dir: the state
// dir is RAM-backed (/run/user) and vanishes on reboot, while the records are the durable audit
// trail. State, stamps, locks and autorestart-log-<sid>.json stay in the state dir.
// `env` omitted means this process's environment (read key by key).
function clearLogFile(name, env) {
  const get = (k) => (env ? env[k] : process.env[k]);
  const dir = get('AUTOPILOT_CLEAR_LOG_DIR')
    || path.join(get('XDG_STATE_HOME') || path.join(get('HOME') || os.homedir(), '.local', 'state'), 'autopilot', 'clear-log');
  return path.join(dir, name);
}

function ensureClearLogDir(name, env) {
  fs.mkdirSync(path.dirname(clearLogFile(name, env)), { recursive: true, mode: 0o700 });
}

// One-shot migration of a record file written to the state dir before the move. The rename to a
// per-pid .moving file is the claim: only the process that wins it moves the contents, appends
// them to the new file and deletes the claim file. A failed append puts the old file back.
function moveOldLog(stateDir, name, env) {
  try {
    if (!stateDir) return;
    const old = path.join(stateDir, name);
    const fresh = clearLogFile(name, env);
    if (old === fresh || !fs.existsSync(old)) return;
    const moving = `${old}.moving.${process.pid}`;
    try { fs.renameSync(old, moving); } catch { return; }
    try {
      ensureClearLogDir(name, env);
      fs.appendFileSync(fresh, fs.readFileSync(moving), { mode: 0o600 });
      fs.unlinkSync(moving);
    } catch {
      // Append back rather than rename: an older process may have recreated the old file meanwhile. The next write retries.
      fs.appendFileSync(old, fs.readFileSync(moving), { mode: 0o600 });
      fs.unlinkSync(moving);
    }
  } catch { /* migration is best effort */ }
}

function logDecision(stateDir, sid, outcome, reason, env) {
  try {
    const file = path.join(stateDir, `autorestart-log-${sid}.json`);
    let seen = {};
    try { seen = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first decision */ }
    const key = `${outcome}:${reason}`;
    if ((outcome === 'skipped' || outcome === 'skip-backoff') && seen[key]) return;
    if (outcome === 'requested' || outcome === 'gave-up') seen = {};
    seen[key] = true;
    fs.writeFileSync(file, JSON.stringify(seen));
    moveOldLog(stateDir, 'auto-restart.log', env);
    ensureClearLogDir('auto-restart.log', env);
    fs.appendFileSync(clearLogFile('auto-restart.log', env), `${new Date().toISOString()} ${sid} ${outcome}: ${reason}\n`, { mode: 0o600 });
  } catch { /* diagnostics are best effort */ }
}

// Which conversation the seat is on, written by SessionStart. A send that waited in the background compares it with
// the conversation that triggered the clear.
function currentSessionFile(stateDir, member) { return path.join(stateDir, `current-session-${member}.json`); }
function writeCurrentSession(stateDir, addr, sid) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(currentSessionFile(stateDir, normMember(addr)), JSON.stringify({ sid, at: Date.now() }));
  } catch { /* without a record the background path does not send */ }
}
function readCurrentSession(stateDir, member) {
  try { return JSON.parse(fs.readFileSync(currentSessionFile(stateDir, member), 'utf8')).sid || null; } catch { return null; }
}

// What `fleet seat clear` said. skipped = nothing was sent; unknown = it may have been pressed. The result line decides:
// the courier answers a clear it did not send with ok=false, which the CLI prints as `refused:skipped:<why>`, exit 2.
// `refused:handoff_stale` (the seat's current conversation is newer than the note the clear would clear) is a refusal,
// not a failure: kind 'stale' (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6).
// An ETIMEDOUT kills the courier child mid-call — the press may or may not have landed — so the seat's current
// session is read back before judging: `readCurrent()` returns the recorded sid ONLY when it differs from the
// sid that triggered the clear (the seat moved on, so the clear took -> kind 'sent'); the same sid or no record
// returns null and the reply stays 'unknown' flagged unpressed: the caller treats it as NOT accepted (no
// clear_sent, no cooldown stamp) and the fire stays open for the next Stop.
function clearReply(r, readCurrent) {
  const result = (/\bresult=(\S+)/.exec(String(r.stdout || '')) || [])[1] || '';
  if (r.error) {
    if (r.error.code === 'ETIMEDOUT') {
      const moved = readCurrent ? readCurrent() : null;
      if (moved) return { result: result || `timeout:cleared:${moved}`, kind: 'sent' };
      return { result, kind: 'unknown', unpressed: true };
    }
    return { result, kind: 'failed' };
  }
  if (result === 'refused:handoff_stale') return { result, kind: 'stale' };
  const why = result.replace(/^refused:/, '');
  if (why.startsWith('skipped')) return { result, kind: 'skipped', busy: why === 'skipped:busy' };
  if (result.startsWith('failed') || result.includes('end_audit_failed')) return { result, kind: 'unknown' };
  if (result === 'ok' && r.status === 0) return { result, kind: 'sent' };
  if (result) return { result, kind: 'failed' };
  const unsure = r.status === 0 || r.status === null || /outcome unknown/.test(String(r.stderr || ''));
  return { result, kind: unsure ? 'unknown' : 'failed' };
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
// config.boundaryClearMin (default 100k; 0 disables). Pure decision, no IO.
function boundaryDecision(config, contextTokens) {
  const min = config && Number.isFinite(config.boundaryClearMin) ? config.boundaryClearMin : 100_000;
  if (!(min > 0)) return { clear: false, reason: 'disabled' };
  if (!Number.isFinite(contextTokens)) return { clear: false, reason: 'no-context' };
  return contextTokens >= min ? { clear: true, reason: 'at-boundary' } : { clear: false, reason: 'below-min' };
}

// Every running background_tasks row holds a clear or a restart (PM 01MB4NM45AWVPN13G6QWK2GS6P: wait for subagents and
// background work). These types end with a completion notice that wakes the seat, so a later Stop carries the fresh
// list: they hold until done, with no time limit. Any other or missing type is held only up to defer_max_s.
const BG_CLEAR_SURVIVES = new Set(['shell', 'bash', 'subagent']);
const BG_DONE = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'error']);
const rowType = (row) => String((row && row.type) || '').trim().toLowerCase();
function runningRows(payload) {
  return (Array.isArray(payload && payload.background_tasks) ? payload.background_tasks : [])
    .filter((row) => row && row.id && !BG_DONE.has(String(row.status || '').toLowerCase()));
}

// PM 01MB6PF5 (Fleet-Task 01M9G8VWFXS9HMZE51VMNN6F2W): for the seats on context_budget.clear_with_background_include,
// the clear after a handoff the model wrote no longer waits for shells and subagents (they survive `seat clear`). A
// restart ends the process and keeps waiting; so does a machine handoff (config.machineHandoff: the model wrote none)
// and, as before, the boundary clear (no handoff: its caller never asks).
function clearsPastBackground(config, address) {
  if (!config || config.autoRestart !== true || config.autoAction === 'restart' || config.machineHandoff) return false;
  const inc = config.clearWithBackgroundInclude;
  if (!Array.isArray(inc) || inc.length === 0) return false;
  return seatIncluded({ autoRestartInclude: inc }, address || require('../../scripts/lib/fleet-task.js').ownerAddress());
}

// Before such a clear, note on each surviving row what the new conversation needs: the ticket it works on and what it
// is waiting for. The fields travel with the rows (the deferral carries them to the worker's clear).
function annotateBackground(payload) {
  for (const row of runningRows(payload)) {
    const type = rowType(row);
    if (!BG_CLEAR_SURVIVES.has(type)) continue;
    let task = null;
    if (type === 'subagent') {
      try { task = require('../subagent-fleet-task.js').readTaskIdFromSubagent(payload, String(row.id)); } catch { /* unmarked */ }
    }
    if (!task) task = (/\b01[0-9A-HJKMNP-TV-Z]{6,24}\b/.exec(`${row.description || ''} ${row.command || ''}`) || [])[0];
    row.ap_task = task || '未標';
    row.ap_waiting = '完成通知（結果隨通知帶回）';
    if (type === 'subagent') continue;
    row.ap_waiting = '完成通知';
    try {
      const file = path.join(process.env.CLAUDE_CODE_TMPDIR || '/tmp', `claude-${process.getuid()}`,
        path.basename(path.dirname(payload.transcript_path)), payload.session_id, 'tasks', `${path.basename(String(row.id))}.output`);
      if (fs.existsSync(file)) row.ap_waiting = `完成通知；輸出檔 ${file}`;
    } catch { /* no transcript path: the completion notice names the file */ }
  }
}

const annotations = (row) => (row.ap_task ? { task_id: row.ap_task, waiting_for: String(row.ap_waiting || '').slice(0, 600) } : {});

// The running work the new conversation has to pick up again: id, type, description.
function backgroundList(payload) {
  const scrub = require('../../scripts/lib/handoff-scrub.js');
  const one = (v, max) => String(v || '').replace(/[\s<>]+/g, ' ').trim().slice(0, max);
  return runningRows(payload).map((row) => {
    let description = one(row.description, 100);
    if (scrub.scan(description, 'background').length) description = '（說明含主機或路徑，略）';
    return { id: one(row.id, 64), type: one(rowType(row), 32), description, ...annotations(row) };
  });
}

function backgroundJsonItems(payload) {
  if (!payload || (!Object.hasOwn(payload, 'background_tasks') && !Object.hasOwn(payload, 'session_crons'))) return null;
  const clean = (v, max) => String(v || '').replace(/[\s<>]+/g, ' ').trim().slice(0, max);
  const items = runningRows(payload).filter((r) => BG_CLEAR_SURVIVES.has(rowType(r))).map((r) => ({
    kind: rowType(r) === 'bash' ? 'shell' : rowType(r), id: clean(r.id, 64), summary: clean(r.description, 200), survives_clear: true, ...annotations(r),
  }));
  for (const r of (Array.isArray(payload.session_crons) ? payload.session_crons : [])) {
    if (r) items.push({ kind: 'cron', id: clean(r.id, 64), summary: clean(r.prompt || r.summary || r.description || r.command, 200), survives_clear: false });
  }
  return items;
}

// Work the background timeout must never force past (none for a clear that does not wait for it).
function holdsUntilDone(payload, { pastBackground = false } = {}) { return !pastBackground && runningRows(payload).some((r) => BG_CLEAR_SURVIVES.has(rowType(r))); }

// Count the distinct bound works from the Stop payload and the session's agent stamps. Under survivesClear the stamps
// (subagents only) are skipped, but only when the payload carries background_tasks to judge and list them from.
function hasRunningBackgroundWork(payload, sid, env = process.env, { survivesClear = false, pastBackground = false } = {}) {
  const ids = new Set();
  for (const row of runningRows(payload)) {
    if (!(survivesClear && pastBackground && BG_CLEAR_SURVIVES.has(rowType(row)))) ids.add(String(row.id));
  }
  if (survivesClear && Array.isArray(payload && payload.background_tasks)) return ids.size;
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

// The owner key BOTH verbs name (fleet: a resume lifts only the pause of the SAME owner; a bare
// resume resolves one from the caller's own ancestry). Never --force: it would lift pauses owned
// by others. A pause and its resume that disagree on the key leak until --max-min.
const SEAT_OWNER = 'handoff-clear';

// pause/resume are always scoped to the seat member (full address, @suffix stripped — the courier refuses a
// member containing @). A bare `seat resume` is only authorised when the caller's process ancestry is inside a
// registered session of the same seat (fleet courierd seat_pause_wiring.rs seat_pause_target); a `fleet` child
// spawned by a NEW session may observe no registered seat, so both verbs name the member explicitly.
function seatArg(addr) { return fullMemberAddress(addr).split('/').pop(); }

// Every pause/resume outcome is appended to handoff-clear.jsonl (pause_ok/pause_failed/resume_ok/resume_failed,
// with rc, and the first stderr line on a failure) whether it succeeded or not. Telemetry never
// interrupts delivery: all IO is best effort.
function seatControl(action, env, stateDir, addr, sid) {
  const args = action === 'pause'
    ? ['seat', 'pause', seatArg(addr), '--reason', 'handoff-clear', '--max-min', '10', '--owner', SEAT_OWNER]
    : ['seat', 'resume', seatArg(addr), '--owner', SEAT_OWNER];
  const attempt = () => {
    const r = courier(args, env, SEAT_CONTROL_TIMEOUT_MS);
    if (r.error) return { rc: `error:${r.error.code || r.error.message}` };
    return { rc: r.status, stderr: String(r.stderr || '').split('\n')[0].slice(0, 200) };
  };
  let res = attempt();
  if (action === 'resume' && res.rc !== 0) res = attempt(); // one retry: a missed resume holds the seat until its cap
  const ok = res.rc === 0;
  if (!ok) console.error(`handoff-clear ${action} failed (${res.rc}${res.stderr ? ` ${res.stderr}` : ''})`);
  appendHandoffEvent(stateDir, seatArg(addr), `${action}_${ok ? 'ok' : 'failed'}`, sid, res.rc, undefined, ok ? undefined : res.stderr, env);
  return ok;
}

// handoff-clear.lock serialises the handoff-clear critical sections: the dispatch side writes
// pause_ok + clear_sent under it, and the watchdog re-reads the journal and sends its resume under
// the SAME lock, so an older watchdog can never lift a pause a newer clear created between its read
// and its resume. OS flock on a descriptor opened with fs.openSync and kept until the section ends
// (the account-observation pattern; Node has no flockSync of its own). flock(1) takes the lock on
// the inherited fd; perl (Fcntl) is the fallback where flock(1) is absent (stock macOS).
// Two outcomes are told apart deliberately (CLEARWD3 finding lock-contention-expiry):
// - CONTENTION (busy past the wait): another process demonstrably holds the lock, so the lock IS
//   working. withHandoffLock returns 'lock-contention' and fn does NOT run: a decision made without
//   the lock could be wrong (the watchdog defers and retries on its own clock; see
//   scripts/lib/handoff-clear-watchdog.js).
// - UNAVAILABLE (no lock tool, unopenable file, a non-regular file such as a FIFO): the lock cannot
//   guard anything, so fn runs unlocked rather than throwing — a lost lock weakens the guard, it
//   never blocks delivery — and fn's own value is returned.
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

// One non-blocking attempt. Results: { fd } held; null busy (contention — the flock tools report it);
// false unavailable (no lock tool, unopenable file, or a non-regular file such as a FIFO).
// O_NONBLOCK on the open: a FIFO with no reader would block open() forever (before the isFile() check
// below could reject it), hanging dispatch or the watchdog despite the bounded lock wait; with it the
// open fails at once (ENXIO) and the fd path never runs (CLEARWD3 finding blocking-lock-open).
function tryHandoffLock(lockPath) {
  let fd;
  try { fd = fs.openSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600); } catch (_) { return false; }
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

// Runs fn under an exclusive flock on <stateDir>/handoff-clear.lock, polling until lockWaitMs
// (default LOCK_WAIT_MS). Returns fn's value when the section ran under the lock. When the lock is
// BUSY past the wait, fn does NOT run: the return value is the string 'lock-contention' — another
// process demonstrably holds the lock, so a decision made without it could be wrong (the watchdog
// defers on this; CLEARWD3 finding lock-contention-expiry). The lock being UNAVAILABLE (no tool,
// unopenable file, a FIFO or other non-regular file) is the fail-open case: fn still runs unlocked
// — the guard is best-effort by contract, never a new failure mode on the hook path — and fn's own
// value comes back. An optional `lockWaitMs` overrides the per-attempt wait (the watchdog's
// deferred retries use it).
function withHandoffLock(stateDir, fn, { lockWaitMs = LOCK_WAIT_MS } = {}) {
  let lockPath;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    lockPath = path.join(stateDir, 'handoff-clear.lock');
  } catch (_) { return fn(); } // the state dir cannot even be created: nothing to lock against
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    const held = tryHandoffLock(lockPath);
    if (held) {
      try { return fn(); } finally { try { fs.closeSync(held.fd); } catch (_) { /* closing the descriptor frees the lock */ } }
    }
    if (held === false) return fn(); // no tool / FIFO / unopenable: run unlocked (fail-open)
    if (Date.now() >= deadline) return 'lock-contention'; // busy past the wait: the caller decides, never resume unlocked
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
  }
}

function appendHandoffEvent(stateDir, seat, event, session, rc, ts, stderr, env) {
  try {
    moveOldLog(stateDir, 'handoff-clear.jsonl', env);
    ensureClearLogDir('handoff-clear.jsonl', env);
    const row = { seat, event, ts: ts || new Date().toISOString(), session };
    if (rc !== undefined) row.rc = rc;
    if (stderr) row.stderr = String(stderr).slice(0, 200); // first stderr line of the failed courier call
    fs.appendFileSync(clearLogFile('handoff-clear.jsonl', env), JSON.stringify(row) + '\n', { mode: 0o600 });
  } catch { /* telemetry must never interrupt delivery */ }
}

function dispatch({ tier, state, stateDir, config, env = process.env, sid, action, memberGate, payload, forceBackground = false, handoffAt = 0, waited = false, retryBusy = false, spawnImpl = spawn } = {}) {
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
    const handoff = tier !== 'boundary';
    const survivesClear = handoff && action === 'clear';
    const count = hasRunningBackgroundWork(payload, sid, env, { survivesClear, pastBackground: survivesClear && clearsPastBackground(config, addr) });
    if (count && !forceBackground) return remember(state, tier, action, { outcome: 'deferred', deferred: true, reason: 'background-work', count });
    // A reply that may have been a press is resent only for the same trigger, and only while still over its threshold.
    const fire = (state && state.landFire && state.landFire[tier]) || {};
    const unsure = state && state.clearUnknown && state.clearUnknown.fireAt === (fire.at || 0) ? state.clearUnknown : null;
    if (unsure && Number.isFinite(fire.thr) && Number(state.lastContext) < fire.thr) return remember(state, tier, action, { outcome: 'skip-below-threshold' });
    const fp = fingerprintPath(stateDir, sid);
    const target = fullMemberAddress(addr);
    const args = action === 'restart'
      ? ['seat', 'restart', '--member', target, '--mode', 'fresh', '--source', 'hook', '--reason', `autopilot context-land-gate ${tier}`]
      : ['seat', 'clear', target, '--reason', `autopilot handoff-landed ${tier} fp=${fp}`];
    if (action === 'clear') {
      try { require('../../scripts/lib/handoff-store.js').writeBackgroundJson(member, addr, { sessionId: sid, items: backgroundJsonItems(payload) }, env); } catch { /* best effort */ }
    }
    if (survivesClear) {
      // The handoff the new session reads must name what is still running. Best effort: never holds the clear.
      try { require('../../scripts/lib/handoff-store.js').writeBackground(member, addr, backgroundList(payload), sid, env); } catch { /* list only */ }
    }
    // Pause before the clear, then the courier request. The section below ALWAYS lifts the pause in the
    // SAME trip — the handoff-level finally guarantees a resume whatever the outcome (accepted clear,
    // rejected clear, exception, or a pause whose outcome is unknown): a pause on a seat about to be
    // cleared must never survive the trip, and a resume on a seat that was never paused is harmless.
    // (PM 缺陷 01M9W0JH0N / msg 01M9W0KJVH: the old contract handed the pause to the new session's
    // SessionStart and resumed only on courier rejection — the updater's two stalls (10 and 20 min)
    // were that handoff never landing.)
    // Pause + clear + clear_sent + the watchdog spawn decision share ONE handoff-clear.lock
    // critical section (seatControl('pause') records pause_ok, the accepted branch records clear_sent and
    // decides the spawn), and the watchdog's journal re-read + resume travel under the SAME lock: a newer
    // cycle's rows can never land between an older watchdog's read and its resume (supersession race).
    // The finally resume stays OUTSIDE the lock section: it is a fail-open lift, never a decision.
    let accepted = false;
    const pauseThenClear = () => {
      if (handoff) seatControl('pause', env, stateDir, addr, sid); // records pause_ok INSIDE the lock
      try {
        // Last look before the send: the clear is for the conversation that triggered it, no other.
        const current = readCurrentSession(stateDir, member);
        if (current && current !== sid) return { outcome: 'skip-other-session' };
        if (!current && waited) return { outcome: 'skip-session-unknown' };
        // A clear the background timer waited for may take longer than the Stop-path budget; a 5 s
        // courier that succeeds must not be recorded as unknown.
        let timeout = TIMEOUT_MS;
        if (action === 'clear' && waited) {
          const raw = env && env.AUTOPILOT_CLEAR_TIMEOUT_MS;
          timeout = typeof raw === 'string' && /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : 20000;
        }
        const r = courier(args, env, timeout);
        const rc = r.error ? `error:${r.error.code || r.error.message}` : r.status;
        const reply = action === 'clear' ? clearReply(r, () => {
          const current = readCurrentSession(stateDir, member);
          return current && current !== sid ? current : null; // a moved session is the readback proof the clear took
        }) : { result: '', kind: !r.error && r.status === 0 ? 'sent' : 'failed' };
        accepted = reply.kind === 'sent' || (reply.kind === 'unknown' && !reply.unpressed);
        const out = {
          outcome: { sent: 'requested', unknown: 'unknown', skipped: 'courier-skipped', failed: 'failed', stale: 'handoff-stale' }[reply.kind], rc,
          stderr: (String(r.stderr || '').split('\n')[0] || reply.result).slice(0, 200),
          ...(reply.result ? { courier: reply.result } : {}),
          ...(reply.kind === 'stale' ? { stale: true } : {}),
        };
        // Nothing was sent: wait one cooldown and try again on a later Stop. Not a failure. A busy pane with a caller
        // that still has a try coming (retryBusy) starts no cooldown: that try must not be held back by it.
        if (reply.kind === 'skipped') {
          if (reply.busy) out.busy = true;
          if (!(reply.busy && retryBusy)) { try { fs.writeFileSync(stamp, String(Date.now())); } catch { /* best effort */ } }
          return out;
        }
        // The seat refused the clear as handoff_stale: the note it would clear is older than the seat's current
        // conversation. Nothing was sent and it is NOT a failure: no cooldown stamp, no backoff stamp, no failure
        // count, no gave-up. The fire stays open — the gate prompts the seat (once per session) to rewrite the
        // handoff and the next Stop re-sends (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6). Bounded like the unknown
        // resend: at most one resend per fire, then final — an unrewritten note must not cost a pause/clear/resume
        // trip on every Stop for the life of the session.
        if (reply.kind === 'stale') {
          if (state && typeof state === 'object') {
            const prev = state.handoffStale && state.handoffStale.fireAt === (fire.at || 0) ? state.handoffStale : null;
            state.handoffStale = { at: Date.now(), fireAt: fire.at || 0, count: (prev ? prev.count : 0) + 1 };
            if (state.handoffStale.count >= 2) out.final = true;
          }
          return out;
        }
        if (state && typeof state === 'object') {
          if (reply.kind === 'unknown') {
            state.clearUnknown = { at: Date.now(), fireAt: fire.at || 0, count: (unsure ? unsure.count : 0) + 1 };
            if (state.clearUnknown.count >= 2) out.final = true;
          } else delete state.clearUnknown;
        }
        // Cooldown starts after a request that was, or may have been, pressed. A failure is retried on the next Stop.
        // A failure writes a short backoff stamp so a down courier costs one spawn a minute, not one per Stop.
        if (accepted) {
          if (handoff) {
            const ts = new Date().toISOString();
            // pause_ok (above) and clear_sent travel inside this one section: an older watchdog taking the
            // lock either sees both rows of this cycle or neither, never a half-written one.
            appendHandoffEvent(stateDir, member, 'clear_sent', sid, undefined, ts, undefined, env);
            // Accepted clear: the same-trip finally resume is the guarantee; this watchdog is the backstop
            // for the case where no session ever starts (the 06:03 updater leak): it resumes the seat
            // after the deadline unless a resume_ok at or after this clear lifted the pause. Read-only
            // telemetry (session_read) is never a lift (P0-08: only the pause's owner's explicit resume
            // stands the watchdog down).
            // 0 disables it; invalid overrides fall back to the default with one telemetry row.
            const watchdogSecs = watchdogSpawnSeconds(env, stateDir, addr);
            if (watchdogSecs > 0) spawnClearWatchdog({ stateDir, member, ts, timeoutSecs: watchdogSecs, env, sid, spawnImpl });
          }
          try { fs.writeFileSync(stamp, String(Date.now())); } catch { /* best effort */ }
          try { fs.rmSync(failStamp, { force: true }); } catch { /* best effort */ }
          try { fs.rmSync(sessionFail, { force: true }); } catch { /* best effort */ }
        } else if (reply.kind === 'failed') {
          // Only a definite refusal counts as a failure: an unpressed ETIMEDOUT unknown (accepted false, above)
          // skips both branches — no clear_sent, no cooldown, no failure count — and retries on the next Stop.
          failures = { sid, count: (failures.count || 0) + 1 };
          if (failures.count >= 3) failures.gaveUp = Date.now();
          try { fs.writeFileSync(failStamp, JSON.stringify(failures)); } catch { /* best effort */ }
          try { fs.writeFileSync(sessionFail, JSON.stringify(failures)); } catch { /* best effort */ }
          if (failures.gaveUp) out.gaveUp = true;
        }
        return out;
      } finally {
        // The handoff-level finally ALWAYS resumes (accepted or not, failure / exception / timeout): the
        // pause must not outlive the trip, and a pause whose outcome is unknown must not stop the resume.
        // seatControl never throws (courier errors are captured), so the resume cannot be skipped by a
        // throwing pause; if it ever did, dispatch's outer catch keeps the no-throw contract.
        if (handoff) seatControl('resume', env, stateDir, addr, sid);
      }
    };
    // The section travels inside ONE lock acquisition (pause -> courier clear -> clear_sent + spawn decision),
    // so pause_ok and clear_sent always land atomically from a watchdog's point of view. The finally resume
    // stays OUTSIDE the lock section: it is a fail-open lift, never a decision, and must never be gated by
    // the lock wait or a contended holder — the pause it lifts was created by THIS trip under this lock, so
    // lifting it after the section ends cannot race a newer cycle (a newer pause can only appear after this
    // section completes, and the resume names the pause's own owner key). withHandoffLock is best effort
    // and never throws; the dispatch outer catch keeps the no-throw contract. Under contention (a
    // demonstrable holder) withHandoffLock returns the string 'lock-contention' and the section did NOT run:
    // that is a retryable state (the next Stop re-attempts), reported as outcome 'deferred' — never a blind
    // pause/clear without the lock, which is exactly the supersession race the lock exists to close
    // (CLEARWD3 lock-contention-expiry).
    let result;
    if (handoff) {
      const sectioned = withHandoffLock(stateDir, pauseThenClear);
      result = sectioned === 'lock-contention'
        ? { outcome: 'deferred', deferred: true, reason: 'lock-contention' }
        : sectioned;
    } else {
      result = pauseThenClear();
    }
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

module.exports = { backgroundJsonItems, writeCurrentSession, readCurrentSession, appendHandoffEvent, seatControl, hasRunningBackgroundWork, holdsUntilDone, clearsPastBackground, annotateBackground, requestFreshRestart, requestAfterHandoff, requestAtBoundary, boundaryDecision, seatIncluded, memberOf, logDecision, clearLogFile, moveOldLog, COOLDOWN_MS, watchdogSpawnSeconds, spawnClearWatchdog, withHandoffLock };
