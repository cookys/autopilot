#!/usr/bin/env node
'use strict';
// refill-start-supervise — runs one refill dispatch (ticket-run) under a fleet execution lease and
// watches that the engine really started (Fleet-Task 01MB4S1SCQBH3ESQ6JVSNDS98N).
//
//   enabled --repo-root <dir>                      exit 0 on / 1 off
//   run --task --seat --repo-root --branch --out --runs-dir [--fleet] [--rotation-fd n]
//       [--alt-runner --alt-model [--alt-endpoint]] [--evidence-secs 180] [--poll-secs 5]
//       [--heartbeat-secs 200] [--grace-secs 10] -- <cmd> [args...]
//
// Switch: AUTOPILOT_REFILL_START_LEASE=1 on, =0 off; unset is on only when the repo-root's origin
// repository is named `fleet`.
//
// Lease: acquire before the run, heartbeat from this process (no background loop to orphan),
// release on every exit. NO CONFIRMED LEASE, NO START: acquire counts as held only on exit 0 with
// an integer fencing_token — a denial OR an unreadable answer (timeout, spawn error, garbage) is
// not held, the command is never spawned and the run exits 75. The hand-over releases then
// re-acquires the same way and starts attempt 2 only when that acquire is confirmed; otherwise
// --out is left in place, no marker is written and the first attempt's code stands. A heartbeat
// that fails while the run is in flight never stops the run.
//
// Start evidence: a run manifest of this branch whose log carries engine output, read WHOLE and
// incrementally (a per-log read offset; the first 64 KiB is not the whole story). Past the window
// with none, ONLY the process group this script spawned is stopped (TERM, grace, KILL), and the
// grace period re-checks the logs so an engine that only writes once it is asked to stop still
// counts as evidence. UNREADABLE IS UNKNOWN, NEVER "NOT STARTED": a runs-dir that cannot be
// listed, a manifest of this attempt that cannot be read, a log that cannot be opened or read, and
// an --out that EXISTS but cannot be parsed all mean "cannot tell" — at the deadline that buys one
// more window instead of a stop, and after the exit it blocks the hand-over. Another engine takes
// over only when that group is empty, every manifest says its run is dead and nothing is unknown.
// Never stopped: a run that showed evidence, a run waiting for its lane, and a run whose engine
// writes its log only at the end (log_format plain) — silence proves nothing there.
//
// Ownership: no signal (TERM, escalation, the signal handler) is sent until the group is confirmed
// to be the one this script spawned — the leader's start time (/proc <pid> stat field 22) must
// still match, so a recycled pid is never signalled.

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const TTL_S = 600;
const EPOCH = 0;
const STREAMING = new Set(['codex-chrome', 'jsonl', 'jsonl-opencode', 'pi-rpc']);
const NOT_ENGINE = /^engine-preflight:|^gate-rules:|^autocompact:|worker not started/;
const LANE_WAIT = /lane busy|lane_busy/;
const BUSY = new Set(['endpoint_busy', 'overloaded', 'endpoint_unreachable']);
const BUSY_KEYS = new Set(['status', 'reason', 'impl_reason', 'impl_status', 'terminal', 'error_category']);
const SIGNAL_RC = { SIGHUP: 129, SIGINT: 130, SIGKILL: 137, SIGTERM: 143 };

const say = (msg) => { try { process.stderr.write(`refill-start: ${msg}\n`); } catch {} };
const usage = (msg) => { say(msg); process.exit(2); };

function repoName(root) {
  const r = spawnSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 10000 });
  if (r.error || r.status !== 0) return '';
  const url = String(r.stdout || '').trim().replace(/[/:]+$/, '');
  return (url.split(/[/:]/).filter(Boolean).pop() || '').replace(/\.git$/, '');
}

function parse(argv) {
  const flags = {
    fleet: 'fleet', 'evidence-secs': '180', 'poll-secs': '5', 'heartbeat-secs': '200', 'grace-secs': '10',
  };
  const known = new Set(['task', 'seat', 'repo-root', 'branch', 'out', 'runs-dir', 'fleet', 'rotation-fd',
    'alt-runner', 'alt-model', 'alt-endpoint', 'evidence-secs', 'poll-secs', 'heartbeat-secs', 'grace-secs']);
  let i = 0;
  for (; i < argv.length && argv[i] !== '--'; i += 2) {
    const name = argv[i].replace(/^--/, '');
    if (!known.has(name) || argv[i + 1] === undefined) usage(`bad argument: ${argv[i]}`);
    flags[name] = argv[i + 1];
  }
  return { flags, cmd: argv.slice(i + 1) };
}

function createLease(o) {
  let token = null;
  let warned = false;
  let lastCode = '';
  const call = (op, extra) => spawnSync(o.fleet, ['task', 'exec-lease', op, '--task', o.task, ...extra],
    { encoding: 'utf8', timeout: 15000 });
  const code = (r) => (String(r.stderr || '').match(/capacity:\s*(\S+)/) || [])[1]
    || (r.error ? r.error.code : `rc ${r.status}`);
  const warn = (what, r) => {
    if (!warned) say(`execution lease ${what} failed (${code(r)}); dispatch continues`);
    warned = true;
  };
  // Held ONLY on exit 0 with an integer fencing_token. A denial and an unreadable answer (timeout,
  // spawn error, garbage on stdout) both return false — the caller decides what a missing lease
  // means; this function never lets one through as if it were held.
  function acquire() {
    const r = call('acquire', ['--holder', o.seat, '--epoch', String(EPOCH), '--ttl-s', String(TTL_S)]);
    let got = null;
    try { got = JSON.parse(r.stdout).fencing_token; } catch {}
    lastCode = code(r);
    if (r.status === 0 && Number.isInteger(got)) { token = got; return true; }
    token = null;
    return false;
  }
  const held = () => ['--epoch', String(EPOCH), '--fencing-token', String(token)];
  return {
    acquire,
    get code() { return lastCode; },
    beat() {
      if (token === null) { acquire(); return; }
      const r = call('heartbeat', held());
      if (r.status === 0) return;
      if (String(r.stderr || '').includes('lease_expired')) { token = null; acquire(); } else warn('heartbeat', r);
    },
    release() {
      if (token === null) return;
      const r = call('release', held());
      token = null;
      if (r.status !== 0) say(`execution lease release failed (${code(r)}); it expires on its own`);
    },
  };
}

// ---- run manifests -----------------------------------------------------------------------------
// Which manifests of this attempt exist, AND whether any record we needed could not be read.
// `unknown` is the point-1 answer: a runs-dir that cannot be listed (any error, ENOENT/ENOTDIR
// included), and a manifest of THIS attempt that cannot be read or parsed. An unreadable manifest
// whose mtime is older than attempt start - 5 s is not this attempt's, so it is ignored, not
// unknown; one we cannot even stat is treated as this attempt's.
function scanRuns(dir, branch, since) {
  const res = { list: [], unknown: false };
  let names;
  try { names = fs.readdirSync(dir); } catch { res.unknown = true; return res; }
  for (const name of names) {
    if (!name.endsWith('.manifest.json')) continue;
    const file = path.join(dir, name);
    let raw = null;
    try { raw = fs.readFileSync(file, 'utf8'); } catch {}
    let m = null;
    if (raw !== null) { try { m = JSON.parse(raw); } catch {} }
    if (m === null) {
      let mt = null;
      try { mt = fs.statSync(file).mtimeMs / 1000; } catch {}
      if (mt === null || mt >= since - 5) res.unknown = true;
      continue;
    }
    if (m.branch === branch && Number(m.started_epoch) >= since - 5) res.list.push(m);
  }
  return res;
}

// The whole log of one manifest, read incrementally. true / false, plus `ok`: false when the log
// could not be opened or read at all (a missing log_path counts) — that is the unknown answer, and
// it is NOT the same as "no output yet".
//
// Reading: keep a per-log_path offset and read from it to EOF in 64 KiB chunks. The offset advances
// past COMPLETE lines only — an unfinished last line is evaluated here but re-read next time, and a
// full 64 KiB chunk that carries no newline at all is evaluated as one line and consumed. Once a log
// has shown output the answer is remembered. A file that shrank below the offset restarts from 0.
const CHUNK = 65536;
const logOffsets = new Map();

function readLog(logPath) {
  if (!logPath) return { output: false, ok: false };
  let st = logOffsets.get(logPath);
  if (!st) { st = { off: 0, seen: false }; logOffsets.set(logPath, st); }
  if (st.seen) return { output: true, ok: true };
  let fd;
  try { fd = fs.openSync(logPath, 'r'); } catch { return { output: false, ok: false }; }
  try {
    let size = 0;
    try { size = fs.fstatSync(fd).size; } catch { return { output: false, ok: false }; }
    if (size < st.off) st.off = 0;
    const buf = Buffer.alloc(CHUNK);
    let complete = '';
    let pending = '';
    let pos = st.off;
    for (;;) {
      let n;
      try { n = fs.readSync(fd, buf, 0, buf.length, pos); } catch { return { output: false, ok: false }; }
      if (n <= 0) break;
      let nl = -1;
      for (let i = n - 1; i >= 0; i -= 1) if (buf[i] === 0x0a) { nl = i; break; }
      if (nl >= 0) {
        complete += pending + buf.toString('utf8', 0, nl + 1);
        st.off = pos + nl + 1;
        pending = buf.toString('utf8', nl + 1, n);
      } else if (n === CHUNK) {
        complete += pending + buf.toString('utf8', 0, n);
        st.off = pos + n;
        pending = '';
      } else {
        pending += buf.toString('utf8', 0, n);
      }
      pos += n;
    }
    const output = `${complete}${pending}`.split('\n').some((l) => l.trim() && !NOT_ENGINE.test(l));
    if (output) st.seen = true;
    return { output, ok: true };
  } finally { try { fs.closeSync(fd); } catch {} }
}

// Evidence from one manifest's log: true / false / null, where null is "cannot tell".
function logEvidence(m) {
  const r = readLog(m.log_path);
  return r.ok ? r.output : null;
}

// true / false / null (cannot tell) — the same answer dispatch-status.js gives everyone else.
function aliveness(dir, m) {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'dispatch-status.js'), '--alive', String(m.run_id), '--dir', dir],
    { encoding: 'utf8', timeout: 10000 });
  try {
    const v = JSON.parse(String(r.stdout).trim().split('\n')[0]).alive;
    return typeof v === 'boolean' ? v : null;
  } catch { return null; }
}

// ---- --out reading -----------------------------------------------------------------------------
function some(node, test) {
  if (!node || typeof node !== 'object') return false;
  return Object.entries(node).some(([k, v]) => test(k, v) || some(v, test));
}
// An --out that is simply ABSENT keeps its usual meaning: no verdict yet (undefined). One that
// EXISTS but cannot be read or parsed is UNKNOWN, not "no verdict" — a symbol the callers below
// treat as neither busy nor failed, so nothing is concluded from it and the hand-over is blocked.
const OUT_UNKNOWN = Symbol('unreadable-out');
function readOut(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? undefined : OUT_UNKNOWN; }
  try { return JSON.parse(raw); } catch { return OUT_UNKNOWN; }
}
const isBusy = (doc) => some(doc, (k, v) => BUSY_KEYS.has(k) && typeof v === 'string'
  && (v.trim() === 'lane_busy' || v.trim().startsWith('lane_busy:') || BUSY.has(v.trim())));
const implFailed = (doc) => some(doc, (k, v) => k === 'terminal' && v === 'impl_failed');

// ---- one attempt -------------------------------------------------------------------------------
// A pid is a number that gets reused. Before ANY signal, confirm the group is still the one this
// script spawned: the leader's start time (/proc <pid> stat field 22, parsed after the last ')'
// because comm may contain spaces and parens) must still match.
function procStat(procRoot, pid) {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    const close = raw.lastIndexOf(')');
    if (close < 0) return null;
    // Fields after comm: state is 3, pgrp is 5, the start time is 22.
    const f = raw.slice(close + 1).trim().split(/\s+/);
    if (f.length < 20) return null;
    return { pgrp: Number(f[2]), start: f[19] };
  } catch { return null; }
}

function createOwner(child, procRoot = '/proc') {
  const lead = procStat(procRoot, child.pid);
  return { pid: child.pid, child, start: lead ? lead.start : null, members: new Map(), procRoot };
}

// Record every live process whose group is this one, so a leader that dies first does not lose it.
function refreshMembers(owner) {
  owner.members.clear();
  let names;
  try { names = fs.readdirSync(owner.procRoot); } catch { return; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const st = procStat(owner.procRoot, name);
    if (st && st.pgrp === owner.pid) owner.members.set(name, st.start);
  }
}

// Is the group still the one this script spawned? Leader stat readable and its start matches ->
// refresh the members and yes. Readable with a different start -> no, the number is someone else's.
// Leader gone -> yes only if a recorded member still carries that start AND pgrp == pid (then
// refresh). No start at all (no /proc) -> only a child that has not been reaped can still be ours.
function ownsGroup(owner) {
  if (owner.start === null) {
    return owner.child.exitCode === null && owner.child.signalCode === null;
  }
  const lead = procStat(owner.procRoot, owner.pid);
  if (lead) {
    if (lead.start !== owner.start) return false;
    refreshMembers(owner);
    return true;
  }
  for (const [mpid, mstart] of owner.members) {
    const st = procStat(owner.procRoot, mpid);
    if (st && st.start === mstart && st.pgrp === owner.pid) { refreshMembers(owner); return true; }
  }
  return false;
}

// True only when the signal was allowed out: ownership confirmed. Ownership unconfirmed means the
// signal was NOT sent, and the caller says so.
function signalGroup(owner, sig) {
  if (!ownsGroup(owner)) return false;
  try { process.kill(-owner.pid, sig); } catch {}
  return true;
}

// ESRCH means the group is empty. So does a leader stat that is readable but carries a different
// start: the number belongs to someone else now. Anything else means "not gone".
function groupGone(owner) {
  try { process.kill(-owner.pid, 0); } catch (e) { if (e.code === 'ESRCH') return true; }
  const lead = procStat(owner.procRoot, owner.pid);
  return !!(lead && owner.start !== null && lead.start !== owner.start);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// TERM, wait up to the grace period, KILL. `check` — only the start-evidence stop passes one — is
// consulted inside the grace loop and once more right before the KILL: when it reports that
// evidence appeared or the state went unknown and the group is still alive, the KILL is withheld and
// the run is treated as evidenced instead of stopped. Returns { gone, rescued }.
async function stopGroup(owner, graceMs, check) {
  if (!signalGroup(owner, 'SIGTERM')) {
    say(`not stopping: process group ${owner.pid} ownership cannot be confirmed`);
    return { gone: groupGone(owner), rescued: false };
  }
  for (let t = 0; t < graceMs && !groupGone(owner); t += 100) {
    await sleep(100);
    if (groupGone(owner)) break;
    if (check && check()) return { gone: false, rescued: true };
  }
  if (!groupGone(owner)) {
    if (check && check()) return { gone: false, rescued: true };
    if (!signalGroup(owner, 'SIGKILL')) {
      say(`not escalating: process group ${owner.pid} ownership cannot be confirmed`);
    }
  }
  for (let t = 0; t < 5000 && !groupGone(owner); t += 100) await sleep(100);
  return { gone: groupGone(owner), rescued: false };
}

const state = { child: null, owner: null, signal: null, halting: null };

function attempt(o, branch, cmd) {
  const since = Math.floor(Date.now() / 1000);
  const stdio = ['inherit', 'inherit', 'pipe'];
  const rot = Number(o['rotation-fd']);
  if (Number.isInteger(rot) && rot > 2) {
    while (stdio.length < rot) stdio.push('ignore');
    stdio[rot] = rot;
  }
  const child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio });
  state.child = child;
  const owner = createOwner(child);
  state.owner = owner;
  const windowMs = Number(o['evidence-secs']) * 1000;
  let deadline = Date.now() + windowMs;
  let evidence = false;
  let decided = false;
  let saidUnknown = false;
  let stopping = null;

  child.stderr.on('data', (chunk) => {
    process.stderr.write(chunk);
    // Waiting for the ticket lane is not a dead engine: the window starts over.
    if (LANE_WAIT.test(String(chunk))) deadline = Date.now() + windowMs;
  });

  // The grace-period re-check: every log read again from its offset, plus the unknown state. true
  // means "evidence appeared or the state went unknowable — do not KILL this group".
  const recheck = () => {
    const s = scanRuns(o['runs-dir'], branch, since);
    if (s.unknown) return true;
    if (s.list.some((m) => logEvidence(m) !== false)) return true;
    return readOut(o.out) === OUT_UNKNOWN;
  };

  const poll = setInterval(() => {
    // Record the group's members while the leader is still alive — including once evidence is in,
    // so a later hand-over check has the list it needs.
    ownsGroup(owner);
    if (evidence || stopping || state.signal) return;
    const s = scanRuns(o['runs-dir'], branch, since);
    const found = s.list;
    const logs = found.map((m) => logEvidence(m));
    const doc = readOut(o.out);
    const unknown = s.unknown || logs.some((e) => e === null) || doc === OUT_UNKNOWN;
    if (found.some((m, i) => logs[i] === true && aliveness(o['runs-dir'], m) === true)) { evidence = true; return; }
    if (decided || Date.now() < deadline) return;
    if (logs.some((e) => e === true)) { evidence = true; return; }
    if (isBusy(doc)) { deadline = Date.now() + windowMs; return; }
    if (unknown) {
      // Nothing shows evidence but something cannot be read. Stopping on an unreadable record would
      // be guessing, so buy one more window; a later fully readable "no output" may still stop it.
      if (!saidUnknown) { saidUnknown = true; say('run records unreadable; not stopping this run'); }
      deadline = Date.now() + windowMs;
      return;
    }
    decided = true;
    if (found.some((m) => !STREAMING.has(m.log_format))) {
      say(`no start evidence after ${o['evidence-secs']}s, but this engine writes its log only at the end; not stopping it`);
      return;
    }
    say(`no start evidence after ${o['evidence-secs']}s; stopping this run's own process group ${child.pid}`);
    stopping = stopGroup(owner, Number(o['grace-secs']) * 1000, recheck);
  }, Number(o['poll-secs']) * 1000);

  return new Promise((resolve) => {
    let done = false;
    const finish = async (rc, signal) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      const st = stopping ? await stopping : null;
      // A late rescue is evidence: no 143 override, the child's own exit code is the result.
      const rescued = !!(st && st.rescued);
      const stopped = st ? (rescued ? null : st.gone) : null;
      const s = scanRuns(o['runs-dir'], branch, since);
      const logs = s.list.map((m) => logEvidence(m));
      const unknown = s.unknown || logs.some((e) => e === null) || readOut(o.out) === OUT_UNKNOWN;
      resolve({ rc, signal, evidence: evidence || rescued || logs.some((e) => e === true), stopped, unknown, since, branch, pid: child.pid, owner });
    };
    child.on('error', (e) => { say(`cannot run ${cmd[0]}: ${e.code}`); finish(127, null); });
    child.on('exit', (code, signal) => finish(signal ? (SIGNAL_RC[signal] || 128) : code, signal));
  });
}

// ---- hand-over ---------------------------------------------------------------------------------
function freeBranch(root, base) {
  for (let n = 1; n <= 5; n += 1) {
    const name = `${base}-t${n}`;
    const r = spawnSync('git', ['-C', root, 'for-each-ref', '--count=1', `refs/heads/${name}`], { encoding: 'utf8', timeout: 10000 });
    if (r.status === 0 && !String(r.stdout).trim()) return name;
  }
  return null;
}

function handOverCmd(cmd, o, branch) {
  const next = cmd.slice();
  const set = (flag, value) => {
    const i = next.indexOf(flag);
    if (i >= 0 && value) next[i + 1] = value;
    else if (i >= 0) next.splice(i, 2);
    else if (value) next.push(flag, value);
  };
  set('--branch', branch);
  set('--impl-runner', o['alt-runner']);
  set('--impl-model', o['alt-model']);
  set('--impl-endpoint', o['alt-endpoint']);
  return next;
}

function mayStillRun(o, r) {
  if (!r.pid) return false; // the command never started
  const s = scanRuns(o['runs-dir'], r.branch, r.since);
  return s.unknown || !groupGone(r.owner) || s.list.some((m) => aliveness(o['runs-dir'], m) !== false);
}

// Why the finished attempt is NOT handed over: '' = hand over, null = not a candidate at all.
function refusal(o, branch, r) {
  if (state.signal || r.evidence || !o['alt-runner'] || !o['alt-model']) return null;
  const doc = readOut(o.out);
  if (r.stopped === null) {
    if (r.rc === 0 || r.rc === 75) return null;
    if (!(doc === undefined ? r.signal !== null : implFailed(doc))) return null;
  }
  if (isBusy(doc)) return null;
  // Any unreadable record blocks the hand-over: taking over on a guess is worse than not taking over.
  if (r.unknown) return 'its run records are unreadable';
  if (!groupGone(r.owner)) return 'its process group is not empty';
  if (scanRuns(o['runs-dir'], branch, r.since).list.some((m) => aliveness(o['runs-dir'], m) !== false)) {
    return 'an engine run of it is alive or cannot be checked';
  }
  return '';
}

async function run(argv) {
  const { flags: o, cmd } = parse(argv);
  for (const need of ['task', 'seat', 'repo-root', 'branch', 'out', 'runs-dir']) {
    if (!o[need]) usage(`missing --${need}`);
  }
  if (!cmd.length) usage('missing command after --');

  const lease = createLease(o);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      if (state.signal) return;
      state.signal = sig;
      if (state.owner) state.halting = stopGroup(state.owner, Number(o['grace-secs']) * 1000);
    });
  }
  // No confirmed lease, no start. Nothing is spawned and the run ends 75 (temporarily unavailable).
  if (!lease.acquire()) {
    say(`execution lease not held (${lease.code}); not starting`);
    process.exit(75);
  }
  const beat = setInterval(() => lease.beat(), Number(o['heartbeat-secs']) * 1000);

  let result = await attempt(o, o.branch, cmd);
  const why = refusal(o, o.branch, result);
  if (why) say(`not handing over: ${why}`);
  if (why === '') {
    const branch = freeBranch(o['repo-root'], o.branch);
    if (!branch) say('not handing over: no free branch name');
    else {
      lease.release();
      // The hand-over needs its own confirmed lease. Without one there is no second attempt: --out
      // stays where it is, no marker is written, and the first attempt's code stands.
      if (!lease.acquire()) {
        say(`not handing over: execution lease not held (${lease.code})`);
      } else {
        fs.rmSync(o.out, { force: true });
        fs.writeFileSync(`${o.out}.takeover`, `${JSON.stringify({ from_branch: o.branch, runner: o['alt-runner'], model: o['alt-model'] })}\n`);
        say(`engine never started; handing over to ${o['alt-runner']}/${o['alt-model']} on ${branch}`);
        // lease.acquire is synchronous: a signal that arrived meanwhile is delivered after this tick.
        await sleep(0);
        if (!state.signal) result = await attempt(o, branch, handOverCmd(cmd, o, branch));
      }
    }
  }

  // The leader may exit on TERM while a grandchild ignores it: finish TERM -> KILL before letting go.
  const halted = state.halting ? await state.halting : null;
  clearInterval(beat);
  // A group that survived TERM and KILL still runs: keep the lease until it expires by itself.
  if (result.stopped === false || (halted && !halted.gone)) say(`process group ${result.pid} is still not empty; execution lease not released`);
  // An engine in its own session outlives the group. Alive or cannot tell: keep the lease, it expires.
  else if (mayStillRun(o, result)) say('work on this ticket may still be running; execution lease not released');
  else lease.release();
  // A run this script stopped is never a success, whatever its own TERM trap answered.
  const rc = result.stopped !== null && result.rc === 0 ? SIGNAL_RC.SIGTERM : result.rc;
  process.exitCode = state.signal ? SIGNAL_RC[state.signal] : rc;
  // An escaped grandchild may hold the stderr pipe open; do not wait for it.
  setTimeout(() => process.exit(), 100).unref();
  if (state.child && state.child.stderr) state.child.stderr.unref();
}

function main(argv) {
  const [mode, ...rest] = argv;
  if (mode === 'enabled') {
    const i = rest.indexOf('--repo-root');
    if (i < 0 || !rest[i + 1]) usage('missing --repo-root');
    const sw = process.env.AUTOPILOT_REFILL_START_LEASE;
    const on = sw === '1' || (sw !== '0' && repoName(rest[i + 1]) === 'fleet');
    process.exit(on ? 0 : 1);
  }
  if (mode === 'run') return run(rest);
  return usage('usage: enabled|run');
}

// Exported so the ownership rules can be tested on a real process without running a dispatch.
module.exports = { createOwner, ownsGroup, signalGroup, groupGone, logEvidence };

if (require.main === module) main(process.argv.slice(2));
