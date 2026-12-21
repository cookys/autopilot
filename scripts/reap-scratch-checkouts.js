#!/usr/bin/env node
// reap-scratch-checkouts.js - list (and with --apply remove) clean, merged worktrees piled up in a scratch dir.
// Usage: reap-scratch-checkouts.js --root DIR --repo MAIN [--keep a,b] [--warn-gb N] [--apply] [--json]
// REAP = top-level entry of DIR that is a worktree of MAIN, `git status --porcelain` empty (ignored files only),
// HEAD merged into MAIN's integration target (scripts/lib/merged-status.js), no process cwd inside, not in --keep.
// Everything else is reported with a reason
// and never touched. --apply runs `git worktree remove` (no --force) on REAP entries only; the branch ref stays.
// Test-only injection (proc reader, between-classify-and-apply callback) goes through run(argv, inj); the CLI takes none.
// Clones and plain directories are reported, never deleted. Exit 0 except bad usage (2) and a refused/stopped --apply (1: classifyProc unknown, or another uid's unreadable cwd with no 0700 ancestor).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

let removalLog = null;
for (const candidate of [
  path.join(__dirname, 'lib', 'worktree-removal-log.js'),
  path.resolve(process.cwd(), 'scripts', 'lib', 'worktree-removal-log.js'),
]) {
  try {
    if (fs.existsSync(candidate)) { removalLog = require(candidate); break; }
  } catch { /* standalone mutant copy outside repo */ }
}

// The merged/unmerged judgement. Same two-candidate lookup as above: this script is copied whole into
// scratch dirs by its own tests, and a copy outside the repo still finds the library by cwd.
const mergedStatus = (() => {
  for (const candidate of [
    path.join(__dirname, 'lib', 'merged-status.js'),
    path.resolve(process.cwd(), 'scripts', 'lib', 'merged-status.js'),
  ]) {
    try {
      if (fs.existsSync(candidate)) return require(candidate);
    } catch { /* keep looking */ }
  }
  throw new Error('reap-scratch-checkouts: scripts/lib/merged-status.js not found');
})();

class UsageError extends Error {}
function run(argv, inj) {
  inj = inj || {};
  function usage() {
    process.stderr.write('usage: reap-scratch-checkouts.js --root DIR --repo MAIN [--keep a,b] [--warn-gb N] [--apply] [--json]\n');
    throw new UsageError();
  }
  const opt = { keep: new Set(), warnGb: 20, apply: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) usage(); return argv[++i]; };
    if (a === '--root') opt.root = val();
    else if (a === '--repo') opt.repo = val();
    else if (a === '--keep') val().split(',').filter(Boolean).forEach((k) => opt.keep.add(k));
    else if (a === '--warn-gb') { opt.warnGb = Number(val()); if (!Number.isFinite(opt.warnGb)) usage(); }
    else if (a === '--apply') opt.apply = true;
    else if (a === '--json') opt.json = true;
    else usage();
  }
  if (!opt.root || !opt.repo) usage();
  const root = fs.realpathSync(opt.root);
  const main = fs.realpathSync(opt.repo);

  function git(cwd, ...args) {
    try {
      return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 }).trim();
    } catch { return null; }
  }
  function reachable(sha) {
    if (!sha || git(main, 'cat-file', '-e', sha + '^{commit}') === null) return false;
    // Merged-ness is scripts/lib/merged-status.js's judgement: the tip is in the integration target
    // (ancestor, or every commit patch-equivalent there). This reaper used to ask a broader question —
    // `--contains` over every local branch, remote and tag — which also reaped a tip that had merely been
    // pushed to some unrelated ref or tagged. The target is the branch this repo integrates into.
    const target = mergedStatus.integrationTarget(main);
    if (!target) return false;
    return mergedStatus.isMerged(main, sha, target).merged;
  }
  function sizeKb(p) {
    try { return Number(execFileSync('du', ['-sk', p], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\t')[0]) || 0; } catch { return 0; }
  }
  // Read every process cwd. A vanished process (ENOENT/ESRCH) is ignored; any other read failure (EACCES, EPERM, ...)
  // is an inspection failure: we cannot tell whether that process sits inside root.
  // Test seam: REAP_SCRATCH_PROC=DIR reads DIR/<pid>/cwd (symlink) and DIR/<pid>/cwd.err (error code) instead of /proc.
  const procDir = inj.procDir || '/proc';
  const rawRoot = path.resolve(opt.root).replace(/\/+$/, '');
  function matchScratchEntry(cwdRaw) {
    const c = String(cwdRaw || '').replace(/ \(deleted\)$/, '').replace(/\/+$/, '');
    if (c.startsWith(root + '/')) return c.slice(root.length + 1).split('/')[0];
    if (rawRoot && rawRoot !== root && c.startsWith(rawRoot + '/')) return c.slice(rawRoot.length + 1).split('/')[0];
    return null;
  }
  function readLive() {
    const names = new Set();
    const pidsByName = new Map();
    const failures = [];
    const addPid = (entryName, pidNum) => {
      if (!entryName) return;
      names.add(entryName);
      if (Number.isSafeInteger(pidNum) && pidNum > 0) {
        if (!pidsByName.has(entryName)) pidsByName.set(entryName, []);
        const arr = pidsByName.get(entryName);
        if (!arr.includes(pidNum)) arr.push(pidNum);
      }
    };
    const sharedCwds = removalLog ? removalLog.readProcCwds(procDir) : null;
    if (sharedCwds) {
      for (const [pidNum, cwdRaw] of sharedCwds.entries()) {
        if (pidNum === process.pid) continue;
        addPid(matchScratchEntry(cwdRaw), pidNum);
      }
    }
    for (const p of fs.readdirSync(procDir)) {
      if (!/^\d+$/.test(p)) continue;
      const pidNum = Number(p);
      if (pidNum === process.pid) continue;
      try {
        const errf = path.join(procDir, p, 'cwd.err');
        if (inj.procDir && fs.existsSync(errf)) {
          const e = new Error('fake'); e.code = fs.readFileSync(errf, 'utf8').trim(); throw e;
        }
        const c = fs.readlinkSync(path.join(procDir, p, 'cwd'));
        if (!sharedCwds) addPid(matchScratchEntry(c), pidNum);
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ESRCH') failures.push({ pid: p, code: e.code || 'UNKNOWN' });
      }
    }
    for (const arr of pidsByName.values()) arr.sort((a, b) => a - b);
    const classified = removalLog ? removalLog.classifyProc(procDir) : null;
    return {
      names,
      pidsByName,
      failures,
      unknown: !!(classified && classified.meta.unknown),
      proc_error: classified ? classified.meta.proc_error : null,
    };
  }
  function worktreeLockState(dir) {
    return removalLog ? removalLog.probeWorktreeLock(dir) : 'free';
  }
  function hasUnexpiredLease(dir) {
    const markerPath = path.join(dir, '.autopilot-worktree');
    try {
      const st = fs.lstatSync(markerPath);
      if (!st.isFile() || st.isSymbolicLink()) return false;
      const kv = {};
      for (const line of fs.readFileSync(markerPath, 'utf8').split('\n')) {
        const eq = line.indexOf('=');
        if (eq > 0) kv[line.slice(0, eq)] = line.slice(eq + 1).trim();
      }
      return kv.schema === '2' && kv.retention === 'lease' && Number(kv.retention_expires_at) > Date.now() / 1000;
    } catch { return false; }
  }
  function emitAudit(entry) {
    if (removalLog) removalLog.logWorktreeRemoval({ remover: 'reap-scratch-checkouts.js', ...entry });
  }
  // An ancestor of root (root included) that is mode 0700 and owned by the caller keeps every other non-root user out.
  function privateAncestor() {
    if (inj.assumeNoPrivateAncestor) return null; // only ever stricter
    for (let d = root; ; d = path.dirname(d)) {
      try {
        const st = fs.statSync(d);
        if ((st.mode & 0o777) === 0o700 && st.uid === process.getuid()) return d;
      } catch { /* unreadable ancestor: not private */ }
      if (d === path.dirname(d)) return null;
    }
  }
  const snap = readLive();
  const live = snap.names;

  const rows = [];
  const branchByName = new Map();
  const skipAuditByName = new Map();
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const name = ent.name;
    const dir = path.join(root, name);
    const row = { name, kind: 'plain', cls: 'SKIP', reason: 'plain directory: not a git checkout', kb: sizeKb(dir) };
    const dotgit = path.join(dir, '.git');
    if (fs.existsSync(dotgit)) {
      row.kind = fs.statSync(dotgit).isFile() ? 'worktree' : 'clone';
      if (row.kind === 'clone') {
        row.reason = 'clone: reported, never deleted';
      } else {
        const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
        const st = git(dir, 'status', '--porcelain', '--ignore-submodules');
        const head = git(dir, 'rev-parse', 'HEAD');
        const branch = git(dir, 'symbolic-ref', '--quiet', '--short', 'HEAD');
        branchByName.set(name, branch);
        row.cls = 'KEEP';
        if (common === null || fs.realpathSync(common) !== path.join(main, '.git')) row.reason = 'worktree of another repo';
        else if (opt.keep.has(name)) row.reason = 'in --keep';
        else if (live.has(name)) {
          row.reason = 'live process cwd inside';
          skipAuditByName.set(name, {
            path: dir,
            branch,
            reason: row.reason,
            lock: worktreeLockState(dir),
            live_pids: snap.pidsByName.get(name) || [],
            outcome: 'skipped',
          });
        } else if (worktreeLockState(dir) === 'unavailable') {
          row.reason = 'worktree lock held';
          skipAuditByName.set(name, {
            path: dir,
            branch,
            reason: row.reason,
            lock: 'unavailable',
            live_pids: [],
            outcome: 'skipped',
          });
        } else if (hasUnexpiredLease(dir)) {
          row.reason = 'unexpired retention lease';
          skipAuditByName.set(name, {
            path: dir,
            branch,
            reason: row.reason,
            lock: worktreeLockState(dir),
            live_pids: [],
            outcome: 'skipped',
          });
        }
        else if (st === null) row.reason = 'git status failed';
        else if (st !== '') row.reason = 'dirty: uncommitted or untracked files';
        else if (!reachable(head)) row.reason = 'unreachable commit: HEAD is in no ref of the main repo';
        else { row.cls = 'REAP'; row.reason = 'clean, HEAD reachable'; }
      }
    } else if (opt.keep.has(name)) row.reason = 'in --keep';
    else if (live.has(name)) row.reason = 'live process cwd inside';
    rows.push(row);
  }

  const priv = privateAncestor();
  let ruleNote = '';
  if (snap.unknown) {
    const codeName = (snap.proc_error && snap.proc_error.code) || 'UNKNOWN';
    ruleNote = 'rule: process table unknown (' + codeName + '); a same-uid cwd could not be read, so deletion is unsafe';
  } else if (snap.failures.length) {
    ruleNote = priv
      ? 'rule: ' + snap.failures.length + ' unreadable process cwd(s) (' + snap.failures[0].code + '); ' + priv + ' is mode 0700 owned by the caller, so no other non-root user can be inside root'
      : 'rule: ' + snap.failures.length + ' unreadable process cwd(s) (' + snap.failures[0].code + ') and no ancestor of root is mode 0700 owned by the caller; deletion is unsafe';
  }
  let code = 0;
  if (opt.apply) {
    if (snap.unknown || (snap.failures.length && !priv)) {
      process.stderr.write('reap-scratch: refusing --apply, nothing removed. ' + ruleNote + '\n');
      return 1;
    }
    for (const skipEntry of skipAuditByName.values()) emitAudit(skipEntry);
    if (inj.afterClassify) inj.afterClassify();
    for (const r of rows) {
      if (r.cls !== 'REAP') continue;
      const target = path.join(root, r.name);
      const branch = branchByName.get(r.name) || null;
      const now = readLive(); // live cwds right before this removal, not the classification snapshot
      if (now.unknown || (now.failures.length && !priv)) {
        if (now.unknown) {
          const codeName = (now.proc_error && now.proc_error.code) || 'UNKNOWN';
          ruleNote = 'rule: process table unknown (' + codeName + '); a same-uid cwd could not be read, so deletion is unsafe';
        }
        process.stderr.write('reap-scratch: stopping, unreadable process cwd appeared. ' + ruleNote + '\n');
        code = 1;
        break;
      }
      if (now.names.has(r.name)) {
        r.cls = 'KEEP';
        r.reason = 'live process cwd inside (appeared after classification)';
        emitAudit({
          path: target,
          branch,
          reason: r.reason,
          lock: worktreeLockState(target),
          live_pids: (now.pidsByName && now.pidsByName.get(r.name)) || [],
          outcome: 'skipped',
        });
        continue;
      }
      const lockFile = path.join(target, '.autopilot-worktree.lock');
      let lockState = 'free';
      if (fs.existsSync(lockFile)) {
        const fr = spawnSync('flock', ['-n', '-E', '75', lockFile, 'git', '-C', main, 'worktree', 'remove', target], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (fr.status === 75) {
          r.cls = 'KEEP';
          r.reason = 'worktree lock held (appeared after classification)';
          emitAudit({ path: target, branch, reason: r.reason, lock: 'unavailable', live_pids: [], outcome: 'skipped' });
          continue;
        }
        lockState = fr.error ? 'unavailable' : 'held_by_us';
      } else {
        git(main, 'worktree', 'remove', target);
      }
      r.removed = !fs.existsSync(target);
      if (!r.removed) r.reason = 'git worktree remove refused';
      emitAudit({
        path: target,
        branch,
        reason: r.removed ? 'clean, HEAD reachable' : r.reason,
        lock: lockState,
        live_pids: [],
        outcome: r.removed ? 'removed' : 'failed',
      });
    }
  }
  const gb = (kb) => kb / 1048576;
  const reapRows = rows.filter((r) => r.cls === 'REAP');
  const totalKb = rows.reduce((s, r) => s + r.kb, 0);
  const summary = {
    root,
    reapable: reapRows.length,
    reapable_gb: Number(gb(reapRows.reduce((s, r) => s + r.kb, 0)).toFixed(2)),
    total_gb: Number(gb(totalKb).toFixed(2)),
    warn_gb: opt.warnGb,
    over_cap: gb(totalKb) > opt.warnGb,
    applied: opt.apply,
    removed: rows.filter((r) => r.removed).length,
    inspection_failures: snap.failures.length,
    rule: ruleNote,
    apply_command: 'node scripts/reap-scratch-checkouts.js --root ' + root + ' --repo ' + main + ' --apply',
  };
  if (opt.json) {
    process.stdout.write(JSON.stringify({ summary, entries: rows }, null, 2) + '\n');
  } else {
    for (const r of rows) {
      process.stdout.write([r.removed ? 'REMOVED' : r.cls, gb(r.kb).toFixed(2) + 'GB', r.kind, r.name, r.reason].join('\t') + '\n');
    }
    process.stdout.write('reap-scratch: ' + summary.reapable + ' reapable (' + summary.reapable_gb + ' GB) of ' + summary.total_gb + ' GB in ' + root + '\n');
    if (ruleNote) process.stdout.write('reap-scratch: ' + ruleNote + '\n');
    if (summary.over_cap) process.stdout.write('WARNING: scratch dir ' + summary.total_gb + ' GB exceeds cap ' + opt.warnGb + ' GB\n');
  }
  return code;
}
module.exports = { run };
if (require.main === module) {
  try { process.exitCode = run(process.argv.slice(2)); } catch (e) { if (e instanceof UsageError) process.exit(2); throw e; }
}
