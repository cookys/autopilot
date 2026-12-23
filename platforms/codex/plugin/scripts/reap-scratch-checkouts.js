#!/usr/bin/env node
// reap-scratch-checkouts.js - list (and with --apply remove) safe-deletable worktrees piled up in a scratch dir.
// Usage: reap-scratch-checkouts.js --root DIR --repo MAIN [--keep a,b] [--warn-gb N] [--apply] [--json]
// REAP = top-level entry of DIR that is a worktree of MAIN, not in --keep, and
// scripts/lib/safe-delete.js judges it merged to remote origin develop/main, clean,
// and unused. Everything else (dirty, ignored files outside build junk, unmerged,
// merge unknown, live/in-use, unreadable process, etc.) is reported with its reasons
// and never touched. --apply re-judges with safe-delete and runs `git worktree remove`
// (no --force) on REAP entries only; the branch ref stays.
// Test-only injection (proc root, between-classify-and-apply callback) goes through run(argv, inj); the CLI takes none.
// Clones and plain directories are reported, never deleted. Exit 0 except bad usage (2).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

function findLib(name) {
  for (const candidate of [
    path.join(__dirname, 'lib', name),
    path.resolve(process.cwd(), 'scripts', 'lib', name),
  ]) {
    try {
      if (fs.existsSync(candidate)) return require(candidate);
    } catch { /* keep looking */ }
  }
  return null;
}

const removalLog = findLib('worktree-removal-log.js');
const safeDelete = (() => {
  for (const candidate of [
    path.join(__dirname, 'lib', 'safe-delete.js'),
    path.resolve(process.cwd(), 'scripts', 'lib', 'safe-delete.js'),
  ]) {
    try {
      if (fs.existsSync(candidate)) return require(candidate);
    } catch { /* keep looking */ }
  }
  throw new Error('reap-scratch-checkouts: scripts/lib/safe-delete.js not found');
})();

class UsageError extends Error {}
function run(argv, inj) {
  inj = inj || {};
  function usage() {
    process.stderr.write('usage: reap-scratch-checkouts.js --root DIR --repo MAIN [--keep a,b] [--warn-gb N] [--apply] [--json]\n');
    throw new UsageError();
  }
  const opt = { keep: new Set(), warnGb: 20, apply: false, json: false, testProcRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) usage(); return argv[++i]; };
    if (a === '--root') opt.root = val();
    else if (a === '--repo') opt.repo = val();
    else if (a === '--keep') val().split(',').filter(Boolean).forEach((k) => opt.keep.add(k));
    else if (a === '--warn-gb') { opt.warnGb = Number(val()); if (!Number.isFinite(opt.warnGb)) usage(); }
    else if (a === '--apply') opt.apply = true;
    else if (a === '--json') opt.json = true;
    else if (a === '--test-proc-root') opt.testProcRoot = val();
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
  function sizeKb(p) {
    try { return Number(execFileSync('du', ['-sk', p], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\t')[0]) || 0; } catch { return 0; }
  }
  function makeCtx() {
    const procRoot = inj.procDir || opt.testProcRoot || '/proc';
    const ctx = safeDelete.createContext({ procRoot });
    // Test-only injection seams. A per-directory verdict map wins;
    // inj.rootQueryPids clears those pids for every directory. Never
    // read from env; the CLI takes no such flag.
    if (inj.rootQueryVerdicts instanceof Map) {
      ctx.rootQueryResults = inj.rootQueryVerdicts;
    }
    if (inj.rootQueryPids instanceof Set) ctx.rootQueryPids = inj.rootQueryPids;
    return ctx;
  }
  function emitAudit(entry) {
    if (removalLog) removalLog.logWorktreeRemoval({ remover: 'reap-scratch-checkouts.js', ...entry });
  }
  const ctx = makeCtx();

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
        const branch = git(dir, 'symbolic-ref', '--quiet', '--short', 'HEAD');
        branchByName.set(name, branch);
        row.cls = 'KEEP';
        if (common === null || fs.realpathSync(common) !== path.join(main, '.git')) {
          row.reason = 'worktree of another repo';
        } else if (opt.keep.has(name)) {
          row.reason = 'in --keep';
        } else {
          const judgment = safeDelete.judgeWorktree({ path: dir, repo: main, ctx });
          branchByName.set(name, judgment.branch || branch);
          row.reasons = judgment.reasons;
          if (judgment.unmerged && judgment.unmerged.total > 0) row.unmerged = judgment.unmerged;
          if (judgment.deletable) {
            row.cls = 'REAP';
            row.reason = 'merged, clean, unused';
          } else {
            row.reason = judgment.reasons.join(',') || 'not deletable';
            if (judgment.reasons.includes('in_use') || judgment.reasons.includes('use_unknown')
              || judgment.reasons.includes('needs_root_query')) {
              // Name the keeping processes (pid, uid, category) instead of
              // a bare "unknown": the judgment already carries at most
              // BLOCKER_LIMIT entries plus the total. Never print cmdlines
              // or environments.
              row.blockers = judgment.blockers || [];
              row.blocker_total = judgment.blocker_total || row.blockers.length;
              row.reason = row.reason
                + (row.blockers.length
                  ? ` (${row.blockers.map((b) => `${b.pid}:${b.uid == null ? '?' : b.uid}:${b.category}`).join(', ')}${row.blocker_total > row.blockers.length ? `, +${row.blocker_total - row.blockers.length} more` : ''})`
                  : '');
              const snapshot = safeDelete.ensureProcSnapshot(ctx);
              const usage = safeDelete.processUsesDir(dir, snapshot, ctx);
              skipAuditByName.set(name, {
                path: dir,
                branch: judgment.branch || branch,
                reason: row.reason,
                lock: 'free',
                live_pids: usage.pids || [],
                outcome: 'skipped',
              });
              if (judgment.needs_root_query) {
                row.needs_root_query = judgment.needs_root_query;
                skipAuditByName.get(name).needs_root_query = judgment.needs_root_query;
              }
            }
          }
        }
      }
    } else if (opt.keep.has(name)) row.reason = 'in --keep';
    rows.push(row);
  }

  let code = 0;
  if (opt.apply) {
    for (const skipEntry of skipAuditByName.values()) emitAudit(skipEntry);
    if (inj.afterClassify) inj.afterClassify();
    const applyCtx = makeCtx();
    for (const r of rows) {
      if (r.cls !== 'REAP') continue;
      const target = path.join(root, r.name);
      const branch = branchByName.get(r.name) || null;
      const result = safeDelete.deleteWorktree({ path: target, repo: main, ctx: applyCtx });
      // partial_removal first: git already started deleting (tracked files
      // gone, registration dropped) and the directory remains — record it
      // as a failure with the path and the underlying error, never as a
      // plain skip of an untouched directory.
      const partial = Array.isArray(result.reasons) && result.reasons.includes('partial_removal');
      if (partial) {
        r.cls = 'KEEP';
        r.reason = `git worktree remove partial: ${result.error || 'partial_removal'}${result.partialPath ? ` (directory remains: ${result.partialPath})` : ''}`;
        r.partial = true;
        if (result.partialPath) r.partial_path = result.partialPath;
        emitAudit({
          path: target,
          branch: result.branch || branch,
          reason: r.reason,
          lock: 'free',
          live_pids: [],
          outcome: 'failed',
        });
        continue;
      }
      if (!result.deletable) {
        r.cls = 'KEEP';
        r.reason = result.reasons.join(',') || 'not deletable';
        r.reasons = result.reasons;
        r.blockers = result.blockers || [];
        r.blocker_total = result.blocker_total || r.blockers.length;
        if (result.unmerged && result.unmerged.total > 0) r.unmerged = result.unmerged;
        emitAudit({
          path: target,
          branch: result.branch || branch,
          reason: r.reason,
          lock: 'free',
          live_pids: [],
          outcome: 'skipped',
        });
        continue;
      }
      if (!result.removed) {
        r.cls = 'KEEP';
        r.reason = `git worktree remove refused: ${result.error || 'remove_failed'}`;
        emitAudit({
          path: target,
          branch: result.branch || branch,
          reason: r.reason,
          lock: 'free',
          live_pids: [],
          outcome: 'failed',
        });
        continue;
      }
      r.removed = true;
      emitAudit({
        path: target,
        branch: result.branch || branch,
        reason: 'merged, clean, unused',
        lock: 'free',
        live_pids: [],
        outcome: 'removed',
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
    blocked_only_by_unreadable: rows.filter((r) => !r.removed && Array.isArray(r.reasons)
      && r.reasons.length > 0
      && r.reasons.every((reason) => reason === 'use_unknown')).length,
    warn_gb: opt.warnGb,
    over_cap: gb(totalKb) > opt.warnGb,
    applied: opt.apply,
    removed: rows.filter((r) => r.removed).length,
    inspection_failures: 0,
    rule: '',
    apply_command: 'node scripts/reap-scratch-checkouts.js --root ' + root + ' --repo ' + main + ' --apply',
  };
  if (opt.json) {
    process.stdout.write(JSON.stringify({
      summary,
      entries: rows,
      blocked_only_by_unreadable: summary.blocked_only_by_unreadable,
    }, null, 2) + '\n');
  } else {
    for (const r of rows) {
      process.stdout.write([r.removed ? 'REMOVED' : r.cls, gb(r.kb).toFixed(2) + 'GB', r.kind, r.name, r.reason].join('\t') + '\n');
    }
    process.stdout.write('reap-scratch: ' + summary.reapable + ' reapable (' + summary.reapable_gb + ' GB) of ' + summary.total_gb + ' GB in ' + root + '\n');
    if (summary.over_cap) process.stdout.write('WARNING: scratch dir ' + summary.total_gb + ' GB exceeds cap ' + opt.warnGb + ' GB\n');
  }
  return code;
}
module.exports = { run };
if (require.main === module) {
  try { process.exitCode = run(process.argv.slice(2)); } catch (e) { if (e instanceof UsageError) process.exit(2); throw e; }
}
