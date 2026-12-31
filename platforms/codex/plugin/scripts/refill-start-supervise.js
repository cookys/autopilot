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
// release on every exit. Not granted -> one warning, the run goes ahead.
//
// Start evidence: a run manifest of this branch whose log carries engine output. Past the window
// with none, ONLY the process group this script spawned is stopped (TERM, grace, KILL); another
// engine takes over only when that group is empty and every manifest says its run is dead. Never
// stopped: a run that showed evidence, a run waiting for its lane, and a run whose engine writes
// its log only at the end (log_format plain) — silence proves nothing there.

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
  const call = (op, extra) => spawnSync(o.fleet, ['task', 'exec-lease', op, '--task', o.task, ...extra],
    { encoding: 'utf8', timeout: 15000 });
  const code = (r) => (String(r.stderr || '').match(/capacity:\s*(\S+)/) || [])[1]
    || (r.error ? r.error.code : `rc ${r.status}`);
  const warn = (what, r) => {
    if (!warned) say(`execution lease ${what} failed (${code(r)}); dispatch continues`);
    warned = true;
  };
  function acquire() {
    const r = call('acquire', ['--holder', o.seat, '--epoch', String(EPOCH), '--ttl-s', String(TTL_S)]);
    let got = null;
    try { got = JSON.parse(r.stdout).fencing_token; } catch {}
    if (r.status === 0 && Number.isInteger(got)) token = got;
    else warn('acquire', r);
  }
  const held = () => ['--epoch', String(EPOCH), '--fencing-token', String(token)];
  return {
    acquire,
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
function manifests(dir, branch, since) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const found = [];
  for (const name of names) {
    if (!name.endsWith('.manifest.json')) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (m.branch === branch && Number(m.started_epoch) >= since - 5) found.push(m);
    } catch {}
  }
  return found;
}

function hasOutput(m) {
  let fd;
  try {
    fd = fs.openSync(m.log_path, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, n).split('\n').some((l) => l.trim() && !NOT_ENGINE.test(l));
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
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
const readOut = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };
const isBusy = (doc) => some(doc, (k, v) => BUSY_KEYS.has(k) && typeof v === 'string'
  && (v.trim() === 'lane_busy' || v.trim().startsWith('lane_busy:') || BUSY.has(v.trim())));
const implFailed = (doc) => some(doc, (k, v) => k === 'terminal' && v === 'impl_failed');

// ---- one attempt -------------------------------------------------------------------------------
function groupGone(pid) {
  try { process.kill(-pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}
const killGroup = (pid, sig) => { try { process.kill(-pid, sig); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// TERM, wait up to the grace period, KILL. True only when the group is confirmed empty.
async function stopGroup(pid, graceMs) {
  killGroup(pid, 'SIGTERM');
  for (let t = 0; t < graceMs && !groupGone(pid); t += 100) await sleep(100);
  if (!groupGone(pid)) killGroup(pid, 'SIGKILL');
  for (let t = 0; t < 5000 && !groupGone(pid); t += 100) await sleep(100);
  return groupGone(pid);
}

const state = { child: null, signal: null };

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
  const windowMs = Number(o['evidence-secs']) * 1000;
  let deadline = Date.now() + windowMs;
  let evidence = false;
  let decided = false;
  let stopping = null;

  child.stderr.on('data', (chunk) => {
    process.stderr.write(chunk);
    // Waiting for the ticket lane is not a dead engine: the window starts over.
    if (LANE_WAIT.test(String(chunk))) deadline = Date.now() + windowMs;
  });

  const poll = setInterval(() => {
    if (evidence || stopping || state.signal) return;
    const found = manifests(o['runs-dir'], branch, since);
    if (found.some((m) => hasOutput(m) && aliveness(o['runs-dir'], m) === true)) { evidence = true; return; }
    if (decided || Date.now() < deadline) return;
    if (found.some(hasOutput)) { evidence = true; return; }
    if (isBusy(readOut(o.out))) { deadline = Date.now() + windowMs; return; }
    decided = true;
    if (found.some((m) => !STREAMING.has(m.log_format))) {
      say(`no start evidence after ${o['evidence-secs']}s, but this engine writes its log only at the end; not stopping it`);
      return;
    }
    say(`no start evidence after ${o['evidence-secs']}s; stopping this run's own process group ${child.pid}`);
    stopping = stopGroup(child.pid, Number(o['grace-secs']) * 1000);
  }, Number(o['poll-secs']) * 1000);

  return new Promise((resolve) => {
    let done = false;
    const finish = async (rc, signal) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      const stopped = stopping ? await stopping : null;
      if (!evidence) evidence = manifests(o['runs-dir'], branch, since).some(hasOutput);
      resolve({ rc, signal, evidence, stopped, since, pid: child.pid });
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

// Why the finished attempt is NOT handed over: '' = hand over, null = not a candidate at all.
function refusal(o, branch, r) {
  if (state.signal || r.evidence || !o['alt-runner'] || !o['alt-model']) return null;
  const doc = readOut(o.out);
  if (r.stopped === null) {
    if (r.rc === 0 || r.rc === 75) return null;
    if (!(doc === undefined ? r.signal !== null : implFailed(doc))) return null;
  }
  if (isBusy(doc)) return null;
  if (!groupGone(r.pid)) return 'its process group is not empty';
  if (manifests(o['runs-dir'], branch, r.since).some((m) => aliveness(o['runs-dir'], m) !== false)) {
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
      if (state.child) stopGroup(state.child.pid, Number(o['grace-secs']) * 1000);
    });
  }
  lease.acquire();
  const beat = setInterval(() => lease.beat(), Number(o['heartbeat-secs']) * 1000);

  let result = await attempt(o, o.branch, cmd);
  const why = refusal(o, o.branch, result);
  if (why) say(`not handing over: ${why}`);
  if (why === '') {
    const branch = freeBranch(o['repo-root'], o.branch);
    if (!branch) say('not handing over: no free branch name');
    else {
      lease.release();
      fs.rmSync(o.out, { force: true });
      fs.writeFileSync(`${o.out}.takeover`, `${JSON.stringify({ from_branch: o.branch, runner: o['alt-runner'], model: o['alt-model'] })}\n`);
      say(`engine never started; handing over to ${o['alt-runner']}/${o['alt-model']} on ${branch}`);
      lease.acquire();
      // lease.acquire is synchronous: a signal that arrived meanwhile is delivered after this tick.
      await sleep(0);
      if (!state.signal) result = await attempt(o, branch, handOverCmd(cmd, o, branch));
    }
  }

  clearInterval(beat);
  // A group that survived TERM and KILL still runs: keep the lease until it expires by itself.
  if (result.stopped === false) say(`process group ${result.pid} is still not empty; execution lease not released`);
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

main(process.argv.slice(2));
