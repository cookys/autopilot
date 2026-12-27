#!/usr/bin/env node
'use strict';

// acquire --config FILE --name POOL -- COMMAND... selects a locked clone;
// stats --config FILE --name POOL --hours N reports usage and allocated bytes.
// Reuse: the slot's previous job must be over — its process group and session
// (recorded in .git/autopilot-clone-pool-job before the command starts, the
// command gated behind fd 3 until the record is on disk) must have no live
// non-zombie member. Processes whose usage position cannot be seen (the
// needs_root_query leg: root or own-uid processes this account cannot read)
// only count — recorded as unseen_processes in clone-pool.log, they do not
// block reuse. A failed process table scan is a different reason code
// (use_unknown) and still blocks. Reuse is also not deletion for mount
// namespaces: a foreign sandbox whose mounts only cover ANCESTORS of the
// slot (it never touches the slot itself) does not block either — counted
// as ancestor_mounts in clone-pool.log.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const safeDelete = require('./lib/safe-delete.js');

const gitVariables = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CEILING_DIRECTORIES'];
function cleanEnv(keys) {
  const env = { ...process.env };
  for (const key of keys) delete env[key];
  return env;
}

function git(dir, args) {
  return spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], { encoding: 'utf8', env: { ...cleanEnv(gitVariables), GIT_TERMINAL_PROMPT: '0' } });
}

function resolveTrunk(dir, pool) {
  const shallow = git(dir, ['rev-parse', '--is-shallow-repository']);
  const origin = git(dir, ['remote', 'get-url', 'origin']);
  const remoteRef = git(dir, ['rev-parse', '--symbolic-full-name', '--verify', pool.trunk]);
  const trunk = git(dir, ['rev-parse', '--verify', `${pool.trunk}^{commit}`]);
  if (shallow.status !== 0 || shallow.stdout.trim() !== 'false' || origin.status !== 0 || !origin.stdout.trim() || trunk.status !== 0 || remoteRef.status !== 0 || !remoteRef.stdout.startsWith('refs/remotes/origin/')) return null;
  const branch = remoteRef.stdout.trim().slice('refs/remotes/origin/'.length);
  const remote = git(dir, ['ls-remote', '--exit-code', 'origin', `refs/heads/${branch}`]);
  if (remote.status !== 0 || remote.stdout.trim() !== `${trunk.stdout.trim()}\trefs/heads/${branch}`) return null;
  return trunk.stdout.trim();
}

function create(dir, pool, held) {
  if (git(dir, ['init']).status !== 0) return 'git init failed';
  if (pool.reference) {
    const ref = git(pool.reference, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (ref.status !== 0) return 'invalid reference';
    fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${path.join(ref.stdout.trim(), 'objects')}\n`);
  }
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '\n/.autopilot-worktree.lock\n');
  if (git(dir, ['remote', 'add', 'origin', pool.source]).status !== 0) return 'remote add failed';
  if (git(dir, ['fetch', 'origin']).status !== 0) return 'fetch failed';
  const trunk = resolveTrunk(dir, pool);
  if (!trunk) return 'refs unknown';
  if (!sameIdentity(dir, held)) return 'identity changed';
  if (git(dir, ['checkout', '--detach', trunk]).status !== 0) return 'checkout failed';
  fs.writeFileSync(path.join(dir, '.git', 'autopilot-clone-pool-ready'), '1\n', { flag: 'wx' });
  return null;
}

function lock(dir) {
  let fd;
  try {
    const ds = fs.lstatSync(dir);
    if (!ds.isDirectory() || ds.isSymbolicLink()) return null;
    fd = fs.openSync(path.join(dir, '.autopilot-worktree.lock'), fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
    const st = fs.fstatSync(fd);
    const ls = fs.lstatSync(path.join(dir, '.autopilot-worktree.lock'));
    if (!st.isFile() || st.ino !== ls.ino || st.dev !== ls.dev || ls.isSymbolicLink()) { fs.closeSync(fd); return null; }
    const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (result.status !== 0) { fs.closeSync(fd); return null; }
    return { fd, ds, st };
  } catch { if (fd !== undefined) fs.closeSync(fd); return null; }
}

function sameIdentity(dir, held) {
  try {
    const ds = fs.lstatSync(dir);
    const ls = fs.lstatSync(path.join(dir, '.autopilot-worktree.lock'));
    return ds.isDirectory() && !ds.isSymbolicLink() && ds.ino === held.ds.ino && ds.dev === held.ds.dev && ls.isFile() && !ls.isSymbolicLink() && ls.ino === held.st.ino && ls.dev === held.st.dev;
  } catch { return false; }
}

// Processes of this slot whose usage position could not be seen, from the
// last reusable() judgment. Logged as unseen_processes on the acquire row.
let unseenProcesses = 0;

// Mounts that an unrelated namespace holds on ANCESTORS of the slot —
// reclassified away from in_use by the reuse-level recheck in reusable()
// (reuse is not deletion). Logged as ancestor_mounts on the acquire row.
let ancestorMountCount = 0;

// pgrp (field 5), session (field 6) and start time (field 22) of a live pid,
// or null when the process is gone or its stat cannot be parsed.
function procStatFields(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = text.lastIndexOf(')');
    if (close < 0) return null;
    const fields = text.slice(close + 2).trim().split(/\s+/);
    if (fields.length < 20) return null;
    const pgrp = Number(fields[2]);
    const session = Number(fields[3]);
    const start = Number(fields[19]);
    if (!Number.isSafeInteger(pgrp) || !Number.isSafeInteger(session) || !Number.isSafeInteger(start)) return null;
    return { pgrp, session, start };
  } catch { return null; }
}

// Returns the reason the slot's previous job must be treated as still
// running, or null when the job is over. The job record (written by runJob
// before the command starts) carries the process group, the session and the
// leader's start time; any live non-zombie process in that group or session
// keeps the slot. A record that cannot be read or parsed — including a
// missing record (a copy hand-placed without a job record) — is never
// treated as "no previous job". A stat that cannot be read is "cannot tell"
// and counts as alive — only a vanished process (ENOENT/ESRCH) is skipped.
function previousJobAlive(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, '.git', 'autopilot-clone-pool-job'), 'utf8'); } catch {
    return 'job record unknown';
  }
  let job;
  try { job = JSON.parse(text); } catch { return 'job record unknown'; }
  const pgid = Number(job && job.pgid);
  const sid = Number(job && job.session);
  const start = Number(job && job.start);
  if (!Number.isSafeInteger(pgid) || pgid < 1 || !Number.isSafeInteger(sid) || sid < 1 || !Number.isSafeInteger(start) || start < 0) return 'job record unknown';
  let names;
  try { names = fs.readdirSync('/proc'); } catch { return 'previous job alive'; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let fields;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close < 0) return 'previous job alive';
      fields = stat.slice(close + 2).trim().split(/\s+/);
      if (fields.length < 20) return 'previous job alive';
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
      return 'previous job alive';
    }
    if (fields[0] === 'Z' || fields[0] === 'X' || fields[0] === 'x') continue;
    if (Number(fields[2]) !== pgid && Number(fields[3]) !== sid) continue;
    // The pid the group was named after may have been recycled; its start
    // time is the recorded leader's only when the group really is ours.
    if (name === String(pgid) && Number(fields[19]) !== start) continue;
    return 'previous job alive';
  }
  return null;
}

// The whole process table could not be read (a /proc scan failure reports
// use_unknown for the scan itself, not for individual unseen processes).
function scanFailed(ctx) {
  return !ctx.procSnapshot || ctx.procSnapshot.unknown === true;
}

// --- reuse-level namespace recheck ------------------------------------------
// Reuse is not deletion. safe-delete's namespace rule reports a process in
// another mount namespace as a blocker when one of its mounts covers the
// target — right for deletion, where the target would take the mount with
// it. But an unrelated sandbox whose only contact with the clone is a mount
// of one of its ANCESTORS (the pool root's parent, say) holds the ancestor,
// not the clone: its cwd, exe and open files are all elsewhere. The recheck
// below re-derives the in_use verdict from the SAME process snapshot
// safe-delete judged, using safe-delete's exported judges, and reclasses
// each blocker's mount rows with the conversion safe-delete's
// namespaceBlocks uses: mountinfo field 4 is a path inside the filesystem,
// not a host path, so the clone is first mapped onto the device (field 3) of
// the own mountinfo row that covers it, and only then compared with field 4.

// mountinfo rows for one /proc entry, parsed per proc(5) to
// { dev, root, mountPoint }. Returns { rows }, or { error } carrying the
// read's errno or 'PARSE' for an unparsable line — mirroring safe-delete's
// readMountinfo, where one bad line makes the whole file unusable.
function mountinfoRows(procRoot, name) {
  const unescape = (value) => String(value || '').replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(Number.parseInt(oct, 8)));
  let text;
  try {
    text = fs.readFileSync(path.join(procRoot, name, 'mountinfo'), 'utf8');
  } catch (error) {
    return { error: error.code || 'UNKNOWN' };
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const sep = line.indexOf(' - ');
    if (sep < 0) return { error: 'PARSE' };
    const head = line.slice(0, sep).trim().split(/\s+/);
    const tail = line.slice(sep + 3).trim().split(/\s+/);
    if (head.length < 6 || tail.length < 2 || !/^\d+:\d+$/.test(head[2])) return { error: 'PARSE' };
    // A namespace pseudo-file row describes no bind of a directory.
    if (/^[a-z_]+:\[\d+\]$/.test(head[3])) continue;
    if (!head[3].startsWith('/') || !head[4].startsWith('/')) return { error: 'PARSE' };
    rows.push({ dev: head[2], root: unescape(head[3]), mountPoint: unescape(head[4]) });
  }
  return { rows };
}

// The clone mapped onto the filesystem that holds it, the way safe-delete's
// targetFilesystemRoot maps it: the own mountinfo row with the longest mount
// point covering the clone decides the device, and the clone becomes a path
// inside that filesystem. Returns { dev, root, ownMounts, resolvedTarget },
// or null when the own mountinfo is unreadable or no row covers the clone —
// unknown, and the in_use stays.
function cloneFilesystemRoot(procRoot, dir) {
  const own = mountinfoRows(procRoot, 'self');
  if (own.error || own.rows.length === 0) return null;
  let resolvedTarget;
  try { resolvedTarget = fs.realpathSync(path.resolve(dir)); } catch { return null; }
  let best = null;
  for (const m of own.rows) {
    const mp = m.mountPoint.replace(/\/+$/, '') || '/';
    if (mp === '/' || resolvedTarget === mp || resolvedTarget.startsWith(`${mp}/`)) {
      if (!best || mp.length >= best.mountPoint.length) best = m;
    }
  }
  if (!best) return null;
  const suffix = best.mountPoint === '/' ? resolvedTarget : resolvedTarget.slice(best.mountPoint.length);
  return {
    dev: best.dev,
    root: path.posix.join(best.root, suffix === '' ? '' : suffix.replace(/^\//, '')),
    ownMounts: own.rows,
    resolvedTarget,
  };
}

function underOrEqual(p, prefix) {
  if (prefix === '/') return typeof p === 'string' && p.startsWith('/');
  return p === prefix || p.startsWith(`${prefix}/`);
}

// Recounts the in_use blockers for reuse. Returns the number of ancestor-only
// mounts when nothing holds the clone anymore (the in_use can be dropped),
// or null when a blocker remains or any leg stays unknown. The lock leg
// cannot fire here — reusable() passes its own lock identity as ctx.ownLock,
// so checkUse's lock leg is free by construction — and the own-namespace leg
// is re-derived first: a mount at or inside the clone in THIS namespace
// keeps the in_use.
function reuseAncestorOnly(dir, ctx) {
  const snapshot = ctx && ctx.procSnapshot;
  if (!snapshot || snapshot.unknown === true) return null;
  const procRoot = ctx.procRoot || '/proc';
  if (safeDelete.ownMountInsideTarget(procRoot, dir) !== false) return null;
  const target = cloneFilesystemRoot(procRoot, dir);
  if (!target) return null;
  const prefixes = safeDelete.targetPrefixes(dir);
  const localCtx = { ...ctx, procRoot, privateAncestorCache: ctx.privateAncestorCache || new Map() };
  let ancestors = 0;
  for (const proc of snapshot.processes || []) {
    const verdict = safeDelete.classifyProcess(proc, localCtx, prefixes, procRoot, dir);
    if (verdict.state !== 'blocks') continue;
    // A path of the process sits inside the clone (readable), or the root
    // query reported users: the clone is held, whatever its mounts say.
    if (verdict.category !== 'namespace' || verdict.alsoUnknown) return null;
    const read = mountinfoRows(procRoot, String(proc.pid));
    if (read.error) {
      // A process that exited while being judged counts neither way; any
      // other unreadable leg stays unknown, and unknown blocks.
      const gone = (read.error === 'ENOENT' || read.error === 'ESRCH') && !fs.existsSync(path.join(procRoot, String(proc.pid)));
      if (!gone) return null;
      continue;
    }
    for (const row of read.rows) {
      // A row copied verbatim from our own mountinfo is our own view, not a
      // bind (safe-delete's mountRowBlocks skips it the same way).
      if (target.ownMounts.some((o) => o.dev === row.dev && o.root === row.root && o.mountPoint === row.mountPoint)) continue;
      // A mount point at or inside the clone holds it.
      if (row.mountPoint === target.resolvedTarget || row.mountPoint.startsWith(`${target.resolvedTarget}/`)) return null;
      if (row.dev !== target.dev) continue;
      // The mount's source is the clone itself or inside it: held.
      if (underOrEqual(row.root, target.root)) return null;
      // The source is an ancestor of the clone on the same device:
      // counted, not held.
      if (underOrEqual(target.root, row.root)) ancestors++;
    }
  }
  return ancestors;
}

// Branch endpoints origin lists right now (git ls-remote --heads origin)
// whose object this clone also has. Local refs/remotes/origin/* are not
// evidence: a narrowed fetch refspec leaves stale ones --prune cannot clear.
// Returns null when ls-remote fails (refs unknown).
function remoteHeadTargets(dir) {
  const listed = git(dir, ['ls-remote', '--heads', 'origin']);
  if (listed.status !== 0) return null;
  const targets = [];
  for (const line of listed.stdout.trim().split('\n').filter(Boolean)) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!sha || !ref || !ref.startsWith('refs/heads/')) continue;
    if (git(dir, ['cat-file', '-e', `${sha}^{commit}`]).status === 0 && !targets.includes(sha)) targets.push(sha);
  }
  return targets;
}

function reusable(dir, pool, held) {
  unseenProcesses = 0;
  ancestorMountCount = 0;
  if (!sameIdentity(dir, held)) return 'identity changed';
  if (!fs.existsSync(path.join(dir, '.git', 'autopilot-clone-pool-ready'))) return 'incomplete';
  if (git(dir, ['fetch', '--prune', 'origin']).status !== 0) return 'fetch failed';
  if (!sameIdentity(dir, held)) return 'identity changed';
  const trunk = resolveTrunk(dir, pool);
  if (!trunk) return 'refs unknown';
  const remoteTargets = remoteHeadTargets(dir);
  if (!remoteTargets || !remoteTargets.length) return 'refs unknown';
  const ctx = safeDelete.createContext();
  ctx.remoteCache.set(path.resolve(dir), { ok: true, targets: remoteTargets, partialUnknown: false, reason: null });
  ctx.ownLock = { path: path.join(dir, '.autopilot-worktree.lock'), ino: held.st.ino, dev: held.st.dev };
  const savedEnv = Object.fromEntries(gitVariables.filter((key) => Object.hasOwn(process.env, key)).map((key) => [key, process.env[key]]));
  let judgment;
  try {
    for (const key of gitVariables) delete process.env[key];
    judgment = safeDelete.judgeWorktree({ path: dir, repo: dir, ctx });
  } finally { Object.assign(process.env, savedEnv); }
  // Reuse is not deletion: processes whose usage position cannot be seen
  // only count, they do not block. safe-delete reports them as use_unknown
  // (its needs_root_query reason is collapsed into use_unknown whenever
  // main_worktree is present — always, here). The two uses of the code are
  // told apart by the process table on the context: when the scan itself
  // failed (procSnapshot.unknown, e.g. /proc unreadable or empty) the
  // use_unknown is the scan-failure code and still blocks; when the scan
  // succeeded and blockers were reported, the use_unknown is unseen
  // processes and is dropped after counting them.
  let reasons = judgment.reasons.filter((reason) => reason !== 'main_worktree');
  if (!scanFailed(ctx) && reasons.includes('use_unknown') && (judgment.blocker_total || 0) > 0) {
    unseenProcesses = judgment.blocker_total;
    console.error(`使用位置看不到的行程 ${unseenProcesses} 個，不擋重用`);
    reasons = reasons.filter((reason) => reason !== 'use_unknown');
  }
  if (reasons.includes('in_use')) {
    const recount = reuseAncestorOnly(dir, ctx);
    // Only when the lock does not block, this namespace has no mount inside
    // the clone, and every blocking process merely mounts one of the clone's
    // ancestors, is the in_use dropped — with the mounts counted.
    if (recount !== null) {
      ancestorMountCount = recount;
      reasons = reasons.filter((reason) => reason !== 'in_use');
      console.error(`只掛到副本上層目錄的掛載 ${recount} 個，不擋重用`);
    }
  }
  const previous = previousJobAlive(dir);
  if (previous) reasons.push(previous);
  if (reasons.length) return reasons.join(',');
  const stash = git(dir, ['stash', 'list', '--format=%H']);
  if (stash.status !== 0 || stash.stdout.trim()) return 'stash';
  const refs = git(dir, ['for-each-ref', '--format=%(objectname)', 'refs/heads']);
  if (refs.status !== 0) return 'refs unknown';
  for (const tip of [judgment.head, ...refs.stdout.trim().split('\n').filter(Boolean)]) {
    if (!tip || !remoteTargets.some((target) => git(dir, ['merge-base', '--is-ancestor', tip, target]).status === 0)) return 'unmerged';
  }
  if (!sameIdentity(dir, held)) return 'identity changed';
  const exclude = path.join(dir, '.git', 'info', 'exclude');
  const contents = fs.readFileSync(exclude, 'utf8');
  if (!contents.split('\n').includes('/.autopilot-worktree.lock')) fs.appendFileSync(exclude, '\n/.autopilot-worktree.lock\n');
  if (!sameIdentity(dir, held)) return 'identity changed';
  if (git(dir, ['checkout', '--detach', trunk]).status !== 0) return 'checkout failed';
  return null;
}

// Runs the work command as its own process group (detached: the gate shell
// becomes session and group leader), gated behind fd 3: the shell reads one
// line from fd 3 before exec'ing the command, so the job record — the group
// id, the session id and the leader's start time, written atomically via a
// temp file — is fully on disk before the command starts. The exec is gated
// on the read succeeding (`&&`): a gate closed before the line arrives — the
// writer crashed, say — leaves the command unexecuted. A record that
// cannot be written means the job never starts: the gate is killed and the
// error returned. SIGTERM/SIGINT go to the whole process group.
function runJob(dir, command) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', 'read -r _ <&3 && exec "$@" 3<&-', 'sh', ...command], { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], detached: true, env: { ...cleanEnv(gitVariables.slice(0, 3)), CLONE: dir } });
    const pid = child.pid;
    const groupKill = (sig) => {
      try { process.kill(-pid, sig); } catch { try { child.kill(sig); } catch { /* already gone */ } }
    };
    const onTerm = () => groupKill('SIGTERM');
    const onInt = () => groupKill('SIGINT');
    process.on('SIGTERM', onTerm);
    process.on('SIGINT', onInt);
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGTERM', onTerm);
      process.removeListener('SIGINT', onInt);
      fn(value);
    };
    const done = (status) => finish(resolve, status);
    const fail = (error) => {
      if (settled) return;
      groupKill('SIGKILL');
      finish(reject, error);
    };
    child.once('error', () => done(1));
    child.once('exit', (status, signal) => { try { child.stdio[3]?.destroy(); } catch { /* already gone */ } done(status === null ? (signal === 'SIGTERM' ? 143 : signal === 'SIGINT' ? 130 : 1) : status); });
    const stat = procStatFields(pid);
    if (!stat) { fail(new Error(`clone-pool job record: /proc/${pid}/stat unreadable`)); return; }
    if (settled) return;
    try {
      const tmp = path.join(dir, '.git', `autopilot-clone-pool-job.${process.pid}.tmp`);
      fs.writeFileSync(tmp, `${JSON.stringify({ pgid: stat.pgrp, session: stat.session, start: stat.start })}\n`);
      fs.renameSync(tmp, path.join(dir, '.git', 'autopilot-clone-pool-job'));
    } catch (error) { fail(error); return; }
    if (settled) return;
    const gate = child.stdio[3];
    gate.on('error', () => { /* the command may be gone before the write lands */ });
    gate.write('go\n');
    gate.end();
  });
}

function configFor(file, name) {
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { throw new Error(`config: ${error.message}`); }
  const pool = config?.pools?.[name];
  if (!pool || typeof pool !== 'object') throw new Error(`missing pool ${name}`);
  for (const key of ['root', 'size', 'source', 'trunk']) {
    if (pool[key] === undefined || pool[key] === null || pool[key] === '') throw new Error(`missing ${key}`);
  }
  if (!path.isAbsolute(pool.root)) throw new Error('root must be absolute');
  if (!Number.isSafeInteger(pool.size) || pool.size < 1) throw new Error('size must be a positive integer');
  return pool;
}

async function main(argv) {
  const [command, ...args] = argv;
  const separator = args.indexOf('--');
  const options = separator < 0 ? args : args.slice(0, separator);
  const values = {};
  for (let i = 0; i < options.length; i += 2) {
    if (!['--config', '--name', '--hours'].includes(options[i]) || options[i + 1] === undefined) throw new Error('invalid arguments');
    values[options[i]] = options[i + 1];
  }
  if (!['acquire', 'stats'].includes(command)) throw new Error('invalid command');
  for (const key of ['--config', '--name']) if (!values[key]) throw new Error(`missing ${key}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(values['--name'])) throw new Error('invalid name');
  const pool = configFor(values['--config'], values['--name']);
  if (command === 'stats') {
    const hours = Number(values['--hours']);
    if (!Number.isFinite(hours) || hours <= 0) throw new Error('missing or invalid --hours');
    const counts = { reused: 0, created: 0, overflow: 0 };
    let log = '';
    try { log = fs.readFileSync(path.join(pool.root, 'clone-pool.log'), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const line of log.split('\n')) {
      try {
        const row = JSON.parse(line);
        if (row.pool === values['--name'] && Object.hasOwn(counts, row.action) && Date.parse(row.time) >= Date.now() - hours * 3600000) counts[row.action]++;
      } catch { /* ignore incomplete log lines */ }
    }
    console.log(`reused=${counts.reused} created=${counts.created} overflow=${counts.overflow}`);
    let total = 0;
    for (let i = 1; i <= pool.size; i++) {
      const dir = path.join(pool.root, `${values['--name']}-${i}`);
      if (!fs.existsSync(dir)) continue;
      const result = spawnSync('du', ['-s', '-B1', '--', dir], { encoding: 'utf8' });
      if (result.status !== 0) throw new Error(`du failed: ${dir}`);
      const bytes = Number(result.stdout.split(/\s/)[0]);
      if (!Number.isSafeInteger(bytes)) throw new Error(`du invalid: ${dir}`);
      total += bytes;
      console.log(`${i} ${bytes}`);
    }
    console.log(`total ${total}`);
    return 0;
  }
  const job = separator < 0 ? [] : args.slice(separator + 1);
  fs.mkdirSync(pool.root, { recursive: true });
  const skipped = [];
  let action = 'overflow';
  let sequence = null;
  let failure = null;
  try {
  if (!job.length) throw new Error('missing command');
  for (let i = 1; i <= pool.size; i++) {
    const dir = path.join(pool.root, `${values['--name']}-${i}`);
    let fresh = false;
    try { fs.mkdirSync(dir); fresh = true; } catch (error) {
      if (error.code !== 'EEXIST') { const reason = `mkdir failed: ${error.code || error.message}`; skipped.push({ sequence: i, reason }); console.error(`跳過 ${i}：${reason}`); continue; }
    }
    const held = lock(dir);
    if (!held) { skipped.push({ sequence: i, reason: 'lock unavailable' }); console.error(`跳過 ${i}：lock unavailable`); continue; }
    try {
      let reason;
      try { reason = fresh ? create(dir, pool, held) : reusable(dir, pool, held); }
      catch (error) { reason = `inspection failed: ${error.code || error.message}`; }
      if (reason || !sameIdentity(dir, held)) { skipped.push({ sequence: i, reason: reason || 'identity changed' }); console.error(`跳過 ${i}：${reason || 'identity changed'}`); continue; }
      action = fresh ? 'created' : 'reused';
      sequence = i;
      const result = await runJob(dir, job);
      return result;
    } finally { fs.closeSync(held.fd); }
  }
  let stamp = Date.now();
  let dir;
  while (true) {
    dir = path.join(pool.root, `${values['--name']}-x-${stamp++}-${process.pid}`);
    try { fs.mkdirSync(dir); break; } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const held = lock(dir);
  if (!held) throw new Error('overflow lock unavailable');
  try {
    const reason = create(dir, pool, held);
    if (reason || !sameIdentity(dir, held)) throw new Error(reason || 'identity changed');
    const result = await runJob(dir, job);
    return result;
  } finally { fs.closeSync(held.fd); }
  } catch (error) {
    failure = error.message;
    throw error;
  } finally {
    try { fs.appendFileSync(path.join(pool.root, 'clone-pool.log'), `${JSON.stringify({ time: new Date().toISOString(), pool: values['--name'], action, sequence, skipped, ...(unseenProcesses > 0 ? { unseen_processes: unseenProcesses } : {}), ...(ancestorMountCount > 0 ? { ancestor_mounts: ancestorMountCount } : {}), ...(failure ? { error: failure } : {}) })}\n`); }
    catch (error) { console.error(`clone-pool log: ${error.message}`); }
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(error.message); process.exitCode = 2; });
}
