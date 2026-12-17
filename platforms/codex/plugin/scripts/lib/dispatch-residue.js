#!/usr/bin/env node
'use strict';

// Per-run dispatch residue and closeout (plan 2026-12-09 dispatch-closeout P1).
// Records live at <git-common-dir>/autopilot/residue/<run-id>.json.
// A tip-sha index sits beside them. closeout never uses branch -D or
// worktree remove --force, never deletes a remote ref, and fail-opens.
//
// Ticket-aware reclaim (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ): the release condition for a
// kept worktree is "its fleet task already has a merge record AND no process uses the
// worktree" — judged by the `fleet_task` id on the record, never by commit containment or
// branch name (a continuation branch renamed fx-/cf-/-c<nonce> defeats both). `reclaim`
// below is the idempotent one-ticket path; `repo-residue-sweep.js reap --auto` owns the
// repo-wide sweep and the marker grammar. Plan (trio review): project/plans/2026-12-17-worktree-lifecycle.md.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { gitfileIntact, expectedGitdir } = require('./gitfile-intact');

const KEEP_OUTCOMES = new Set([
  'verify_failed',
  'verify_timeout',
  'question_suspected',
  'engine_unavailable',
  'failure',
  'failed',
  'boundary_rejected',
  'target_precommit_failed',
  'dirty',
  'secret_in_diff',
  'scope_violation',
  'detach_keep',
  'lease',
  'reuse',
  'resume',
  'interrupted',
]);

const REMOVE_OUTCOMES = new Set(['committed', 'no_op', 'sealed_no_op']);

// Keep-class outcomes with no commits of their own are removed at closeout.
// lease / reuse / resume / detach_keep / dirty / secret_in_diff / scope_violation stay kept.
// verify_timeout is deliberately absent: it is only ever set on a path that
// already has a commit, so it always keeps the worktree.
const NO_COMMIT_REMOVE_OUTCOMES = new Set([
  'verify_failed',
  'boundary_rejected',
  'failure',
  'failed',
  'question_suspected',
  'engine_unavailable',
  'interrupted',
  'target_precommit_failed',
]);

function gitEnv(base) {
  const env = { ...(base || process.env) };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    delete env[key];
  }
  return env;
}

function git(repo, args, opts = {}) {
  const timeout = opts.timeout || 20000;
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', repo, ...args], {
    env: gitEnv(opts.env),
    encoding: 'utf8',
    timeout,
  });
  return {
    status: result.status == null ? 1 : result.status,
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim(),
  };
}

function failOpen(message) {
  process.stderr.write(`dispatch-residue: ${message}\n`);
}

function withLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(dir, '.lock'), 'a', 0o600);
  try {
    const lock = spawnSync('flock', ['-x', '-w', '15', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    });
    if (lock.status !== 0) {
      failOpen('flock unavailable; continuing without the residue lock');
    }
    return fn();
  } finally {
    fs.closeSync(fd);
  }
}

function residueDir(repo) {
  const common = git(repo, ['rev-parse', '--git-common-dir']);
  if (common.status !== 0 || !common.stdout) return null;
  const abs = path.isAbsolute(common.stdout)
    ? common.stdout
    : path.resolve(repo, common.stdout);
  return path.join(abs, 'autopilot', 'residue');
}

function isSafeRunId(runId) {
  return typeof runId === 'string'
    && runId !== '.'
    && runId !== '..'
    && /^[A-Za-z0-9._-]+$/.test(runId);
}

function recordPath(dir, runId) {
  if (!isSafeRunId(runId)) return null;
  return path.join(dir, `${runId}.json`);
}

function indexPath(dir) {
  return path.join(dir, 'index.json');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function rememberTip(dir, tip, runId) {
  if (!/^[0-9a-f]{7,64}$/i.test(tip || '')) return;
  const file = indexPath(dir);
  const index = readJson(file, {});
  const list = Array.isArray(index[tip]) ? index[tip] : [];
  if (!list.includes(runId)) list.push(runId);
  index[tip] = list;
  writeJson(file, index);
}

function runsForTip(dir, tip) {
  const index = readJson(indexPath(dir), {});
  return Array.isArray(index[tip]) ? index[tip] : [];
}

function branchShort(name) {
  return String(name || '').replace(/^refs\/heads\//, '');
}

function isProtected(branch, integrationRef, headBranch, originHead) {
  const name = branchShort(branch);
  if (!name) return true;
  if (name === 'develop' || name === 'main' || name === 'master') return true;
  if (name.startsWith('release/')) return true;
  if (headBranch && name === branchShort(headBranch)) return true;
  if (originHead && name === branchShort(originHead)) return true;
  if (integrationRef && name === branchShort(integrationRef)) return true;
  return false;
}

function livePids(worktree) {
  const root = path.resolve(worktree);
  const hits = [];
  let entries = [];
  try { entries = fs.readdirSync('/proc'); } catch { return hits; }
  const self = new Set([process.pid, process.ppid]);
  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    const pid = Number(ent);
    if (self.has(pid)) continue;
    try {
      const cwd = fs.readlinkSync(path.join('/proc', ent, 'cwd'));
      if (cwd === root || cwd.startsWith(`${root}/`)) hits.push(pid);
    } catch { /* gone or hidden */ }
  }
  return hits;
}

function worktreeBranch(repo, worktree) {
  const head = git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (head.status === 0 && head.stdout) return head.stdout;
  const listed = git(repo, ['worktree', 'list', '--porcelain']);
  if (listed.status !== 0) return '';
  const blocks = listed.stdout.split('\n\n');
  const want = path.resolve(worktree);
  for (const block of blocks) {
    const lines = block.split('\n');
    const wt = (lines.find((line) => line.startsWith('worktree ')) || '').slice(9);
    if (path.resolve(wt) !== want) continue;
    const br = lines.find((line) => line.startsWith('branch '));
    return br ? branchShort(br.slice(7)) : '';
  }
  return '';
}

function checkedOut(repo, branch) {
  const listed = git(repo, ['worktree', 'list', '--porcelain']);
  if (listed.status !== 0) return false;
  const needle = `refs/heads/${branchShort(branch)}`;
  return listed.stdout.split('\n').some((line) => line === `branch ${needle}`);
}

function upstreamOk(repo, branch, integrationRef) {
  const up = git(repo, ['rev-parse', '--abbrev-ref', `${branchShort(branch)}@{upstream}`]);
  if (up.status !== 0 || !up.stdout || up.stdout === '@{upstream}') {
    return { ok: true, upstream: '' };
  }
  const name = up.stdout.replace(/^origin\//, '');
  const integ = branchShort(integrationRef);
  if (name === integ || up.stdout === integ) return { ok: true, upstream: up.stdout };
  return { ok: false, upstream: up.stdout };
}

function isAncestor(repo, tip, integrationRef) {
  if (!tip || !integrationRef) return false;
  const check = git(repo, ['merge-base', '--is-ancestor', tip, integrationRef]);
  return check.status === 0;
}

function dirtyTree(worktree) {
  if (!worktree || !fs.existsSync(worktree)) return false;
  const status = git(worktree, ['status', '--porcelain', '--ignore-submodules=dirty']);
  return status.status === 0 && status.stdout.length > 0;
}

function loadRecord(dir, runId) {
  const file = recordPath(dir, runId);
  if (!file) return null;
  return readJson(file, null);
}

function truthy(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

// A rev has no commits of its own when it is base, or merge-base(rev, base) is rev.
// Any git resolution error fails closed (treat as new commits / do not remove).
function revHasNoNewCommits(repo, rev, resolvedBase) {
  const resolved = git(repo, ['rev-parse', '--verify', `${rev}^{commit}`]);
  if (resolved.status !== 0 || !resolved.stdout) return false;
  if (resolved.stdout === resolvedBase) return true;
  const mb = git(repo, ['merge-base', resolved.stdout, resolvedBase]);
  return mb.status === 0 && mb.stdout === resolved.stdout;
}

// Empty tip is "no new commits" only when baseSha resolves and no worktree is on disk.
// When a worktree exists, its HEAD^{commit} (and any non-empty tip) must match base.
// Missing or invalid base means the caller did not opt in; callers keep the worktree.
function noNewCommits(repo, tip, baseSha, worktree) {
  const base = String(baseSha || '').trim();
  if (!base) return false;
  const resolvedBase = git(repo, ['rev-parse', '--verify', `${base}^{commit}`]);
  if (resolvedBase.status !== 0 || !resolvedBase.stdout) return false;
  const t = String(tip || '').trim();
  const wt = String(worktree || '').trim();
  if (wt && fs.existsSync(wt)) {
    const head = git(wt, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (head.status !== 0 || !head.stdout) return false;
    if (!revHasNoNewCommits(wt, head.stdout, resolvedBase.stdout)) return false;
    if (!t) return true;
    return revHasNoNewCommits(repo, t, resolvedBase.stdout);
  }
  if (!t) return true;
  return revHasNoNewCommits(repo, t, resolvedBase.stdout);
}

function decide(input, existing) {
  const reasons = [];
  const outcome = input.outcome || existing?.outcome || 'interrupted';
  const keep = truthy(input.keep) || truthy(existing?.keep);
  const reuse = truthy(input.reuse) || truthy(existing?.reuse);
  const resume = truthy(input.resume) || truthy(existing?.resume);
  const detachKeep = truthy(input.detachKeep) || truthy(existing?.detach_keep);
  const leaseUntil = Number(input.leaseUntil || existing?.lease_until || 0);
  if (input.parentTransferred) {
    return {
      removeWt: false,
      deleteBranch: false,
      branchState: existing?.branch_state || 'kept',
      reasons: ['parent_transferred'],
      outcome,
      keep,
      reuse,
      resume,
      detachKeep,
      leaseUntil,
    };
  }
  let removeWt = REMOVE_OUTCOMES.has(outcome) && !KEEP_OUTCOMES.has(outcome);
  if (keep || reuse || outcome === 'reuse') {
    removeWt = false;
    reasons.push(reuse || outcome === 'reuse' ? 'reuse' : 'lease');
  }
  if (resume || outcome === 'resume') {
    removeWt = false;
    reasons.push('resume');
  }
  if (detachKeep || outcome === 'detach_keep') {
    removeWt = false;
    reasons.push('detach_keep');
  }
  if (leaseUntil > Math.floor(Date.now() / 1000) || outcome === 'lease') {
    removeWt = false;
    if (!reasons.includes('lease')) reasons.push('lease');
  }
  if (input.dirty || outcome === 'dirty') {
    removeWt = false;
    if (!reasons.includes('dirty')) reasons.push('dirty');
  }
  if (KEEP_OUTCOMES.has(outcome) && outcome !== 'lease' && outcome !== 'reuse' && outcome !== 'resume' && outcome !== 'detach_keep') {
    const leaseActive = leaseUntil > Math.floor(Date.now() / 1000);
    const dropEmpty = Boolean(input.baseSha)
      && NO_COMMIT_REMOVE_OUTCOMES.has(outcome)
      && input.noNewCommits
      && !input.dirty
      && !keep
      && !reuse
      && !resume
      && !detachKeep
      && !leaseActive;
    if (dropEmpty) {
      removeWt = true;
      if (!reasons.includes('no_commits')) reasons.push('no_commits');
    } else {
      removeWt = false;
      if (!reasons.includes(outcome)) reasons.push(outcome);
    }
  }
  return {
    removeWt,
    deleteBranch: false,
    branchState: 'kept',
    reasons,
    outcome,
    keep,
    reuse,
    resume,
    detachKeep,
    leaseUntil,
  };
}

// One implementation of the release condition (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ):
// "the fleet task already has a merge record AND no process uses the worktree". The task id
// comes from the record (or the closeout input), never from the branch name: a continuation
// branch renamed with fx-/cf-/-c<nonce>, or a seat rebuild that reuses a path under a new
// branch, carries no shape that commit or name judgement can read. Merge record = a commit
// whose full message carries a line that is exactly `Fleet-Task: <id>` (same trailer judgement
// as scripts/check-fleet-task-merged.js: --grep also matches an id in prose) that is reachable
// from a local branch OTHER than the worktree's own: develop/main/master/release/* merge to
// develop (an ancestor, reachable), and a squash or cherry re-land lands as a new commit on the
// integration branch (also reachable). A commit still only on the worktree's own branch — or on
// no branch at all — has no merge record. Reachability uses `git branch --contains`, never
// `--points-at`: a re-land commit is pointed at by the integration branch but is not the tip of
// every branch that contains it. `reclaim` below is the idempotent one-ticket path;
// `repo-residue-sweep.js reap --auto` owns the repo-wide sweep and the marker grammar. Plan
// (trio review): project/plans/2026-12-17-worktree-lifecycle.md.
const TASK_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function taskMergeRecorded(repo, task, excludeBranch) {
  if (!TASK_ID_RE.test(task || '')) return false;
  // git failed: no verdict, never a release.
  const r = git(repo, ['log', '--branches', '--format=%H%x00%B%x01', `--grep=${task}`]);
  if (r.status !== 0) return false;
  const exclude = branchShort(excludeBranch || '');
  for (const raw of String(r.stdout || '').split('\x01')) {
    // git appends a newline after each record's %x01 terminator: every record but the first starts with it.
    const record = raw.replace(/^\n/, '');
    if (!record) continue;
    const sep = record.indexOf('\x00');
    if (sep < 0) continue;
    const sha = record.slice(0, sep);
    const message = record.slice(sep + 1);
    if (!message.split('\n').includes(`Fleet-Task: ${task}`)) continue; // prose is not a trailer
    // The commit counts when some local branch OTHER than the worktree's own contains it: that
    // is "the ticket merged". `git branch --contains` answers reachability; a failed lookup
    // fails closed (no release).
    const branches = git(repo, ['branch', '--contains', sha]);
    if (branches.status !== 0) return false; // cannot judge: never a release
    const names = branches.stdout.split('\n')
      .map((line) => line.replace(/^[*+]\s*/, '').trim())
      .filter(Boolean);
    if (names.some((name) => name !== exclude)) return true;
  }
  return false;
}

// "No process uses the worktree": the lifetime lock is held, a process has its cwd inside, a
// process of the run's registered process group/session is still alive (PM ruling g2 (a): the
// registered parent may be dead while a child of the same PGID/SID is still alive), or the tree
// is dirty. Every unknowable answer fails closed (in use = true, kept).
function worktreeInUse(worktree, registered) {
  if (!worktree || !fs.existsSync(worktree)) return { inUse: false, why: '' };
  if (lockHeld(path.join(worktree, '.autopilot-worktree.lock'))) return { inUse: true, why: 'lock_held' };
  const pids = livePids(worktree);
  if (pids.length) return { inUse: true, why: 'live_pid', pids };
  const group = processGroupInUse(worktree, registered);
  if (group.inUse) return { inUse: true, why: 'live_process_group', pids: group.pids };
  if (dirtyTree(worktree)) return { inUse: true, why: 'dirty' };
  return { inUse: false, why: '' };
}

// A lock file is held when flock -n on it fails with conflict (1) — or succeeds, which
// means nobody holds it, so NOT held. Unmeasurable (no flock binary) = held (fail closed).
function lockHeld(lockPath) {
  if (!lockPath || !fs.existsSync(lockPath)) return false;
  const fd = fs.openSync(lockPath, 'a');
  try {
    const r = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (r.error) return true; // cannot measure: fail closed
    return r.status !== 0;
  } finally {
    try { fs.closeSync(fd); } catch { /* gone */ }
  }
}

// The process-group / session leg of "no process uses the worktree" (PM ruling g2 (a)).
// A rail child dispatched from the worktree shares its PGID (and usually its SID): when the rail
// parent dies but the child lives on inside that group, a pid-cwd-only judgement reads "idle" and
// would delete work under a running child. The group/session identity is the one closeout
// REGISTERED on the residue record (run_pgid / run_sid: closeout runs inside the run's own family,
// and its pgid survives the death of the run parent), so the check is against the recorded ids —
// never against this process's ancestry: reclaim may run from any family (the rail calls it
// detached, the test suite calls it from the runner), and an ancestor walk would make every
// reclaim judge "in use" inside whatever family invoked it. When no id was registered (a record
// written before this field existed), the leg falls back to the PGID/SID of the processes whose
// cwd stands inside the worktree — a narrow group, but it still catches a same-group child that
// outlives its parent while cwd remains. An unreadable /proc fails closed (in use); a pid that is
// simply gone is not.
function processGroupInUse(worktree, registered) {
  const root = path.resolve(worktree);
  let entries = [];
  let procReadable = true;
  try { entries = fs.readdirSync('/proc'); } catch { procReadable = false; }
  const self = new Set([process.pid, process.ppid]);
  const statOf = (pid) => {
    try {
      const statText = fs.readFileSync(path.join('/proc', String(pid), 'stat'), 'utf8');
      const close = statText.lastIndexOf(')');
      if (close < 0) return null;
      // After the comm field: state ppid pgrp session — fields[1] ppid, fields[2] pgid, fields[3] sid.
      const fields = statText.slice(close + 2).trim().split(/\s+/);
      const pgid = Number(fields[2]);
      const sid = Number(fields[3]);
      if (!Number.isSafeInteger(pgid) || pgid <= 0 || !Number.isSafeInteger(sid) || sid <= 0) return null;
      return { pgid, sid };
    } catch { return null; } // gone or unreadable: not a liveness signal
  };
  // 1. every live process standing inside the worktree (its cwd), minus this process family.
  const inside = [];
  if (procReadable) {
    for (const ent of entries) {
      if (!/^\d+$/.test(ent)) continue;
      const pid = Number(ent);
      if (self.has(pid)) continue;
      try {
        const cwd = fs.readlinkSync(path.join('/proc', ent, 'cwd'));
        if (cwd === root || cwd.startsWith(`${root}/`)) inside.push(pid);
      } catch { /* gone or hidden: not a liveness signal */ }
    }
  } else {
    const recIds = registered && registered.pgid && registered.sid;
    if (!recIds) return { inUse: true, why: 'proc_unreadable', pids: [] }; // cannot measure the group at all
  }
  // 2. the identities to guard: the recorded run family when the record carries them; otherwise
  //    the (narrow) group of the processes whose cwd is inside.
  const ids = new Set();
  const addId = (st) => { if (st) { ids.add(`pgid:${st.pgid}`); ids.add(`sid:${st.sid}`); } };
  if (registered && registered.pgid && registered.sid) {
    addId({ pgid: registered.pgid, sid: registered.sid });
  } else {
    for (const pid of inside) addId(statOf(pid));
    if (ids.size === 0) return { inUse: false, why: '' }; // nothing registered, nobody inside: no group signal
  }
  // 3. any live process carrying one of those identities means "in use" (a same-group child
  //    whose cwd is elsewhere still counts: PM ruling g2 (a)). Processes whose cwd stands
  //    inside the worktree are skipped: the cwd leg already judged them (live_pid), and the
  //    family that performs the judgement may itself stand inside the tree (a closeout run
  //    in-tree, a test runner whose worktrees live under its own temp root) — counting it
  //    would read every reclaim as "in use".
  const live = [];
  const insideSet = new Set(inside);
  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    const pid = Number(ent);
    if (self.has(pid) || insideSet.has(pid)) continue;
    const st = statOf(pid);
    if (!st) continue; // gone or unreadable: not evidence of liveness
    if (ids.has(`pgid:${st.pgid}`) || ids.has(`sid:${st.sid}`)) live.push(pid);
  }
  return { inUse: live.length > 0, why: live.length > 0 ? 'live_process_group' : '', pids: live.sort((a, b) => a - b) };
}

// The run family identity registered by closeout (processGroupInUse's source of truth). The
// pgid is the run rail's process-group leader; the pgid number survives the leader's death, so a
// same-group child that outlives its parent is still caught. Returns null when the record carries
// no usable id (a record written before run_pgid/run_sid existed, or a malformed one): the caller
// then falls back to the cwd-based group.
function recordRegisteredFamily(record) {
  const pgid = Number(record && record.run_pgid);
  const sid = Number(record && record.run_sid);
  if (!Number.isSafeInteger(pgid) || pgid <= 0 || !Number.isSafeInteger(sid) || sid <= 0) return null;
  return { pgid, sid };
}

// This process's process-group leader and session id, read from /proc/self/stat (after the comm
// field: state ppid pgrp session → fields[2] pgid, fields[3] sid). closeout registers them on the
// record; 0 when unreadable (the record then carries no registration and the reclaim falls back
// to the cwd-based group — a record without a registration is never judged by an ancestor walk).
function processGroupIds() {
  try {
    const statText = fs.readFileSync('/proc/self/stat', 'utf8');
    const close = statText.lastIndexOf(')');
    if (close < 0) return { pgid: 0, sid: 0 };
    const fields = statText.slice(close + 2).trim().split(/\s+/);
    const pgid = Number(fields[2]);
    const sid = Number(fields[3]);
    return {
      pgid: Number.isSafeInteger(pgid) && pgid > 0 ? pgid : 0,
      sid: Number.isSafeInteger(sid) && sid > 0 ? sid : 0,
    };
  } catch { return { pgid: 0, sid: 0 }; }
}
function processGroupLeaderId() { return processGroupIds().pgid; }
function processGroupSessionId() { return processGroupIds().sid; }

// Idempotent one-ticket reclaim (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ). For every residue record
// carrying the ticket, release its worktree when the release condition holds: the ticket has a
// merge record AND no process uses the worktree. Only `git worktree remove` without --force —
// dirty, locked, unregistered or path-reused trees are kept with a reason. Every decision is
// appended to the shared audit log (scripts/lib/worktree-removal-log.js). Never deletes a branch.
function reclaimTicket(repo, task) {
  if (!TASK_ID_RE.test(String(task || '').trim())) {
    return { ok: false, error: 'invalid fleet task id', task: String(task || '') };
  }
  const ticket = String(task).trim();
  const dir = residueDir(repo);
  if (!dir) {
    failOpen(`reclaim: no residue dir for ${repo}`);
    return { ok: false, fail_open: true, task: ticket };
  }
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json'); } catch { names = []; }
  const released = [];
  const kept = [];
  for (const file of names.sort()) {
    const runId = file.slice(0, -'.json'.length);
    if (!isSafeRunId(runId)) continue;
    const record = loadRecord(dir, runId);
    if (!record || String(record.fleet_task || '').trim() !== ticket) continue;
    const worktree = record.worktree || '';
    const branch = record.branch || '';
    const log = (outcome, reason, pids) => {
      try {
        const { logWorktreeRemoval } = require('./worktree-removal-log');
        logWorktreeRemoval({ remover: 'dispatch-residue.js', path: worktree, branch, reason, lock: 'unavailable', live_pids: pids || [], outcome });
      } catch { /* the audit log never fails the reclaim */ }
    };
    if (!worktree || !fs.existsSync(worktree)) {
      kept.push({ run_id: runId, branch, why: 'worktree_absent' });
      continue;
    }
    if (!taskMergeRecorded(repo, ticket, branch)) {
      kept.push({ run_id: runId, branch, worktree, why: 'ticket_not_merged' });
      log('skipped', 'ticket_not_merged');
      continue;
    }
    const use = worktreeInUse(worktree, recordRegisteredFamily(record));
    if (use.inUse) {
      kept.push({ run_id: runId, branch, worktree, why: use.why });
      log('skipped', use.why, use.pids);
      continue;
    }
    // The path must still be this worktree's registration, on the recorded branch (or no branch
    // at all): a seat rebuild that re-pointed the path under a new branch is not ours to remove.
    const onBranch = worktreeBranch(repo, worktree);
    if (onBranch && branch && onBranch !== branch) {
      kept.push({ run_id: runId, branch, worktree, why: 'path_reused' });
      log('skipped', 'path_reused');
      continue;
    }
    const removed = git(repo, ['worktree', 'remove', '--', worktree]);
    if (removed.status === 0 && !fs.existsSync(worktree)) {
      released.push({ run_id: runId, branch, worktree });
      log('removed', 'ticket_merged');
    } else {
      kept.push({ run_id: runId, branch, worktree, why: removed.stderr || 'worktree_remove_failed' });
      log('failed', removed.stderr || 'worktree_remove_failed');
    }
  }
  return { ok: true, task: ticket, released, kept };
}

function applyCloseout(repo, input) {
  const dir = residueDir(repo);
  if (!dir) {
    failOpen(`cannot resolve residue dir for ${repo}`);
    return { ok: false, fail_open: true };
  }
  if (!isSafeRunId(input.runId)) {
    failOpen(`invalid run id; refusing residue path`);
    return { ok: false, fail_open: true };
  }
  return withLock(dir, () => {
    const runId = input.runId;
    const existing = loadRecord(dir, runId) || {};
    const branch = branchShort(input.branch || existing.branch || '');
    const tip = (input.tip || existing.recorded_tip || '').trim();
    const worktree = input.worktree || existing.worktree || '';
    const gitdir = worktree && fs.existsSync(worktree) ? expectedGitdir(path.dirname(path.dirname(dir)), worktree) : null;
    const tampered = Boolean(worktree && fs.existsSync(worktree) && (!gitdir || !gitfileIntact(worktree, gitdir)));
    const integrationRef = branchShort(input.integrationRef || existing.integration_ref || 'develop');
    // The resolved fleet task id (rail passes --fleet-task; the record persists it). Only a
    // 26-char ULID is stored: prose or an unset value never becomes a release key.
    const fleetTask = TASK_ID_RE.test(String(input.fleetTask || '').trim())
      ? String(input.fleetTask).trim()
      : (TASK_ID_RE.test(String(existing.fleet_task || '').trim()) ? String(existing.fleet_task).trim() : null);
    const baseSha = String(input.baseSha || '').trim();
    input.baseSha = baseSha;
    input.noNewCommits = tampered ? false : noNewCommits(repo, tip, baseSha, worktree);
    const decision = decide(input, existing);
    const reasons = [...decision.reasons];
    if (tampered) reasons.push('tampered');
    let worktreeKept = true;
    let branchState = existing.branch_state || 'kept';

    if (decision.removeWt && worktree && fs.existsSync(worktree)) {
      const onBranch = tampered ? null : worktreeBranch(repo, worktree);
      if (!gitdir) {
        worktreeKept = true;
        reasons.push('unregistered_worktree');
      } else if (onBranch && branch && onBranch !== branch) {
        worktreeKept = true;
        reasons.push('path_reused');
      } else {
        const pids = livePids(worktree);
        if (pids.length) {
          worktreeKept = true;
          reasons.push('live_pid');
        } else if (tampered && gitdir) {
          fs.rmSync(worktree, { recursive: true, force: true });
          spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', `--git-dir=${path.dirname(path.dirname(dir))}`, 'worktree', 'prune'], { env: gitEnv(), encoding: 'utf8' });
          worktreeKept = fs.existsSync(worktree);
        } else if (dirtyTree(worktree)) {
          worktreeKept = true;
          reasons.push('dirty');
        } else {
          const removed = git(repo, ['worktree', 'remove', '--', worktree]);
          if (removed.status === 0 && !fs.existsSync(worktree)) {
            worktreeKept = false;
          } else {
            worktreeKept = fs.existsSync(worktree);
            reasons.push(removed.stderr || 'worktree_remove_failed');
          }
        }
      }
    } else if (decision.removeWt) {
      worktreeKept = Boolean(worktree && fs.existsSync(worktree));
    } else {
      worktreeKept = Boolean(worktree && fs.existsSync(worktree));
    }

    const head = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const originHead = git(repo, ['rev-parse', '--abbrev-ref', 'origin/HEAD']);
    const originBranch = originHead.status === 0
      ? originHead.stdout.replace(/^origin\//, '')
      : '';
    const current = branch ? git(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]) : { status: 1, stdout: '' };
    const haveBranch = current.status === 0 && current.stdout;
    const wantDelete = haveBranch && !decision.parentTransferred && !input.parentTransferred
      && (decision.removeWt || input.phase === 'post-merge' || existing.branch_state === 'awaiting_merge');

    if (!haveBranch && (existing.branch_state === 'deleted' || input.phase === 'post-merge')) {
      branchState = 'deleted';
    } else if (wantDelete) {
      if (isProtected(branch, integrationRef, head.stdout, originBranch)) {
        branchState = 'kept';
        reasons.push('protected');
      } else if (tip && current.stdout !== tip) {
        branchState = 'kept';
        reasons.push('tip_moved');
      } else if (!isAncestor(repo, current.stdout, integrationRef)) {
        if (input.phase === 'post-merge') {
          branchState = 'kept';
          reasons.push('not_ancestor');
        } else {
          branchState = !worktreeKept ? 'awaiting_merge' : (existing.branch_state || 'kept');
        }
      } else if (checkedOut(repo, branch)) {
        branchState = 'kept';
        reasons.push('checked_out');
      } else {
        const up = upstreamOk(repo, branch, integrationRef);
        if (!up.ok) {
          branchState = 'kept';
          reasons.push('upstream_other');
        } else {
          const deleted = git(repo, ['branch', '-d', branch]);
          if (deleted.status === 0) {
            branchState = 'deleted';
          } else {
            branchState = 'kept';
            reasons.push(deleted.stderr || 'branch_delete_refused');
          }
        }
      }
    } else if (!worktreeKept && haveBranch) {
      branchState = 'awaiting_merge';
    } else if (haveBranch) {
      branchState = existing.branch_state || 'kept';
    }

    const remote = git(repo, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`]);
    const remoteKept = remote.status === 0 ? remote.stdout : '';

    const uniqueReasons = [...new Set(reasons.filter(Boolean))];
    const zero = !worktreeKept && branchState === 'deleted' && !fs.existsSync(worktree || '/no/such');
    const record = {
      run_id: runId,
      branch,
      recorded_tip: tip,
      worktree,
      size: input.size || existing.size || null,
      integration_ref: integrationRef,
      fleet_task: fleetTask,
      // The run family identity (PM ruling g2 (a)): closeout runs inside the run's own process
      // group, so this is the group the reclaim's liveness judgement must guard. The pgid number
      // outlives the leader: a same-group child that survives a dead rail parent is still caught.
      // A second closeout of the same run keeps the FIRST registration (existing): the pgid the
      // record carries is the one the run's processes were dispatched under.
      run_pgid: (Number.isSafeInteger(Number(existing.run_pgid)) && Number(existing.run_pgid) > 0)
        ? Number(existing.run_pgid)
        : processGroupLeaderId(),
      run_sid: (Number.isSafeInteger(Number(existing.run_sid)) && Number(existing.run_sid) > 0)
        ? Number(existing.run_sid)
        : processGroupSessionId(),
      state: zero ? 'closed' : (branchState === 'awaiting_merge' ? 'awaiting_merge' : 'open'),
      reasons: uniqueReasons,
      zero_residue: zero,
      outcome: decision.outcome,
      keep: Boolean(decision.keep),
      lease_until: decision.leaseUntil > 0 ? decision.leaseUntil : null,
      reuse: Boolean(decision.reuse),
      resume: Boolean(decision.resume),
      detach_keep: Boolean(decision.detachKeep),
      worktree_kept: worktreeKept,
      branch_state: branchState,
      remote_tip: remoteKept || null,
      updated_at: new Date().toISOString(),
    };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJson(recordPath(dir, runId), record);
    if (tip) rememberTip(dir, tip, runId);
    if (uniqueReasons.length) {
      process.stderr.write(`dispatch-residue: kept=${uniqueReasons.length} run=${runId} reasons=${uniqueReasons.join(',')}\n`);
    }
    return {
      ok: true,
      worktree: { kept: worktreeKept, path: worktree },
      branch: { state: branchState, name: branch },
      zero_residue: zero,
      reasons: uniqueReasons,
      run_id: runId,
      record: recordPath(dir, runId),
    };
  });
}

function postMerge(repo) {
  const dir = residueDir(repo);
  if (!dir) {
    failOpen('post-merge: no residue dir');
    return [];
  }
  const orig = git(repo, ['rev-parse', 'ORIG_HEAD']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  if (orig.status !== 0 || head.status !== 0) {
    failOpen('post-merge: ORIG_HEAD or HEAD unreadable; skipping');
    return [];
  }
  const range = git(repo, ['rev-list', `${orig.stdout}..${head.stdout}`]);
  if (range.status !== 0) {
    failOpen(`post-merge: rev-list failed; skipping (${range.stderr})`);
    return [];
  }
  const shas = range.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const current = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const seen = new Set();
  const results = [];
  for (const sha of shas) {
    for (const runId of runsForTip(dir, sha)) {
      if (seen.has(runId)) continue;
      seen.add(runId);
      const existing = loadRecord(dir, runId);
      if (!existing) continue;
      if (current.stdout && branchShort(existing.integration_ref) !== branchShort(current.stdout)) {
        failOpen(`post-merge: skip ${runId}; integration_ref=${existing.integration_ref} head=${current.stdout}`);
        continue;
      }
      results.push(applyCloseout(repo, {
        runId,
        phase: 'post-merge',
        outcome: existing.outcome || 'committed',
        branch: existing.branch,
        tip: existing.recorded_tip,
        worktree: existing.worktree,
        integrationRef: existing.integration_ref,
        size: existing.size,
        dirty: false,
        keep: existing.keep,
        leaseUntil: existing.lease_until,
        reuse: existing.reuse,
        resume: existing.resume,
        detachKeep: existing.detach_keep,
      }));
    }
  }
  return results;
}

function arg(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return '';
  return argv[index + 1] || '';
}

function flag(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return false;
  const value = argv[index + 1];
  return value === '1' || value === 'true';
}

function main(argv) {
  const cmd = argv[2];
  const repo = path.resolve(arg(argv, '--repo') || process.cwd());
  try {
    if (cmd === 'closeout') {
      const summary = applyCloseout(repo, {
        runId: arg(argv, '--run'),
        branch: arg(argv, '--branch'),
        tip: arg(argv, '--tip'),
        worktree: arg(argv, '--worktree'),
        outcome: arg(argv, '--outcome') || 'interrupted',
        integrationRef: arg(argv, '--integration-ref') || 'develop',
        size: arg(argv, '--size') || null,
        phase: arg(argv, '--phase') || 'dispatch',
        leaseUntil: arg(argv, '--lease-until'),
        keep: flag(argv, '--keep'),
        reuse: flag(argv, '--reuse'),
        resume: flag(argv, '--resume'),
        detachKeep: flag(argv, '--detach-keep'),
        parentTransferred: flag(argv, '--parent-transferred'),
        dirty: flag(argv, '--dirty'),
        baseSha: arg(argv, '--base-sha'),
        fleetTask: arg(argv, '--fleet-task'),
      });
      process.stdout.write(`${JSON.stringify(summary)}\n`);
      return 0;
    }
    if (cmd === 'post-merge') {
      const summaries = postMerge(repo);
      process.stdout.write(`${JSON.stringify(summaries)}\n`);
      return 0;
    }
    if (cmd === 'reclaim') {
      const result = reclaimTicket(repo, arg(argv, '--fleet-task'));
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    failOpen('usage: dispatch-residue.js closeout|post-merge|reclaim --repo <dir> ...');
    return 0;
  } catch (error) {
    failOpen(`fail-open ${error && error.message ? error.message : error}`);
    process.stdout.write(`${JSON.stringify({ ok: false, fail_open: true })}\n`);
    return 0;
  }
}

if (require.main === module) {
  process.exit(main(process.argv));
}

module.exports = {
  applyCloseout,
  postMerge,
  reclaimTicket,
  taskMergeRecorded,
  worktreeInUse,
  isAncestor,
  isProtected,
  KEEP_OUTCOMES,
  REMOVE_OUTCOMES,
};
