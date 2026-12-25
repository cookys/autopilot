#!/usr/bin/env node
'use strict';
// Removes an opencode per-run data home (it holds a login copy) when its dispatcher cannot:
// killed, crashed or interrupted (Fleet-Task 01MABH0WT8971NYHZPV4TY36HK).
//   opencode-janitor.js <plan-dir> <dispatch-log>   (stdin = a pipe only the dispatcher writes)
// It sleeps until that pipe reaches EOF (no polling). A dispatcher that already removed the
// directory leaves nothing to do. Otherwise: stop the engine, keep its log tail, remove.
// "The engine" = processes whose environment carries THIS run's XDG_DATA_HOME, a path no other
// run has, so a recycled pid or group number can never be signalled.
//   opencode-janitor.js claim <plan-dir> <dispatch-log> <dispatcher-pid>
// Run synchronously before the login is staged: records the owner in <plan-dir>/owner, then
// sweeps sibling plan dirs whose recorded dispatcher is gone.
// Limits: Linux only (/proc). Killing the whole cgroup kills this process with the dispatcher,
// so the directory and its login copy stay until the next opencode dispatch with the same
// TMPDIR claims (the sweep above).
const fs = require('fs');
const path = require('path');
const { engineLogTail } = require('./opencode-containment');

const PLAN_NAME = /^dispatch-hetero-opencode-plan-[A-Za-z0-9]+$/;

function ownedPlanDir(dir) {
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() && st.uid === process.getuid() && PLAN_NAME.test(path.basename(dir));
  } catch { return false; }
}

function enginePids(dir) {
  const mark = `XDG_DATA_HOME=${path.join(dir, 'data')}`;
  let names = [];
  try { names = fs.readdirSync('/proc'); } catch { return []; }
  return names.filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid).filter((n) => {
    try { return fs.readFileSync(`/proc/${n}/environ`, 'utf8').split('\0').includes(mark); } catch { return false; }
  }).map(Number);
}

const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function sweep(dir, log) {
  if (!ownedPlanDir(dir)) return;
  for (let i = 0; i < 5; i += 1) {
    const pids = enginePids(dir);
    if (!pids.length) break;
    for (const pid of pids) { try { process.kill(pid, i === 0 ? 'SIGTERM' : 'SIGKILL'); } catch { /* gone */ } }
    nap(i === 0 ? 1000 : 200);
  }
  try {
    const text = engineLogTail(dir);
    if (text && log) fs.appendFileSync(log, `\n[dispatch: the opencode per-run data dir is removed; kept from it]\n${text}\n`);
  } catch { /* removal matters more than the record */ }
  if (ownedPlanDir(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

// null = no such process (or a zombie); undefined = cannot tell.
function startTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return rest[0] === 'Z' || rest[0] === 'X' ? null : rest[19];
  } catch (e) { return e.code === 'ENOENT' || e.code === 'ESRCH' ? null : undefined; }
}

const pidNs = () => { try { return fs.readlinkSync('/proc/self/ns/pid'); } catch { return ''; } };
const isFile = (file) => { try { return fs.lstatSync(file).isFile(); } catch { return false; } };

// Only a dir whose owner record proves the dispatcher dead: no record, another pid namespace or
// an unreadable /proc entry all leave it alone.
function staleOwner(dir) {
  const file = path.join(dir, 'owner');
  if (!ownedPlanDir(dir) || !isFile(file)) return null;
  let o;
  try { o = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!o || !Number.isInteger(o.pid) || !o.start || !o.ns || o.ns !== pidNs()) return null;
  const now = startTime(o.pid);
  return now === undefined || now === o.start ? null : o;
}

function claim(dir, log, pid) {
  if (!ownedPlanDir(dir)) return;
  fs.writeFileSync(path.join(dir, 'owner'), JSON.stringify({ pid, start: startTime(pid), ns: pidNs(), log }), { mode: 0o600 });
  const parent = path.dirname(dir);
  for (const name of fs.readdirSync(parent)) {
    const other = path.join(parent, name);
    if (!PLAN_NAME.test(name) || other === dir) continue;
    const o = staleOwner(other);
    if (o) { try { sweep(other, isFile(o.log) ? o.log : ''); } catch { /* next dispatch retries */ } }
  }
}

if (require.main === module && process.argv[2] === 'claim') {
  const [dir, log, pid] = process.argv.slice(3);
  claim(dir, log, Number(pid));
} else if (require.main === module) {
  const [dir, log] = process.argv.slice(2);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => {});
  const done = () => { sweep(dir, log); process.exit(0); };
  process.stdin.on('end', done);
  process.stdin.on('error', done);
  process.stdin.resume();
}

module.exports = { ownedPlanDir, enginePids, sweep, staleOwner, claim };
