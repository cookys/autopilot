#!/usr/bin/env node
'use strict';

// Batch entry for dispatch-hetero / reap_worktree_minimal.
// Judgment is scripts/lib/safe-delete.js only — this file does not invent a
// second cleanliness, merge, or in-use rule.
//
//   reconcile: deleteWorktree (remote develop/main, clean, unused).
//   fresh-base: a worktree this dispatch just created. Remove only when HEAD
//     is still --base (not required to be on the remote), checkClean is empty,
//     and no process uses the directory. Merge reasons are not a keep.
//
// stdin: one JSON object per line {path, branch, site, lock}
// stdout: one record per input, fields separated by US (\\x1f), then `MS<US><milliseconds>`
//   REMOVED<US><path><US><reasons><US><pids><US><site><US><branch><US><lock>
// US, not tab: bash read collapses empty tab fields, which shifts branch/lock.
//   KEPT\t<path>\t<reasons>\t<pids>
//   FAILED\t<path>\t<reasons>\t<pids>

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const SD = require('./safe-delete.js');

const MERGE_ONLY = new Set(['not_merged', 'merge_unknown']);

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  if (i < 0 || i + 1 >= argv.length) return '';
  return argv[i + 1];
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function reasonsOf(result) {
  const list = Array.isArray(result && result.reasons) ? result.reasons : [];
  const uniq = [];
  for (const r of list) {
    if (typeof r === 'string' && r && !uniq.includes(r)) uniq.push(r);
  }
  return uniq;
}

function pidsOf(result) {
  const blockers = Array.isArray(result && result.blockers) ? result.blockers : [];
  const pids = [];
  for (const b of blockers) {
    const n = b && Number(b.pid);
    if (Number.isSafeInteger(n) && n > 0 && !pids.includes(n)) pids.push(n);
  }
  return pids;
}

function field(s) {
  return String(s == null ? '' : s).replace(/[\t\r\n]/g, ' ');
}

function emit(kind, item, reasons, pids) {
  const row = item && typeof item === 'object' ? item : { path: item || '' };
  process.stdout.write([
    kind,
    field(row.path),
    field((reasons || []).join(',')),
    field((pids || []).join(',')),
    field(row.site || ''),
    field(row.branch || ''),
    field(row.lock || ''),
  ].join('\x1f') + '\n');
}

function ownerOf(wt, fallback) {
  const common = spawnSync('git', ['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  if (common.status !== 0 || !String(common.stdout || '').trim()) return fallback;
  const list = spawnSync('git', ['--git-dir', String(common.stdout).trim(), 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  const line = String(list.stdout || '').split('\n').find((l) => l.startsWith('worktree '));
  return line ? line.slice('worktree '.length) : fallback;
}

function gitRemove(repo, wt) {
  const bin = process.env.WT_RM || 'git';
  const owner = ownerOf(wt, repo);
  const args = process.env.WT_RM
    ? ['worktree', 'remove', '--force', wt]
    : ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', owner, 'worktree', 'remove', wt];
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 60000 });
  if (r.status === 0) return { ok: true };
  return { ok: false, error: (r.stderr || r.stdout || (r.error && r.error.message) || 'worktree_remove_failed').trim() };
}

function headOf(wt) {
  const r = spawnSync('git', ['-C', wt, 'rev-parse', '--verify', '--quiet', 'HEAD'], { encoding: 'utf8' });
  if (r.status !== 0) return '';
  return String(r.stdout || '').trim();
}

function branchOf(wt) {
  const r = spawnSync('git', ['-C', wt, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8' });
  if (r.status !== 0) return '';
  return String(r.stdout || '').trim().replace(/^refs\/heads\//, '');
}

// Test seam only: a hook the suite runs between the first judgment and the
// delete, in a fixed order, with no sleep. Unset in production.
function runBeforeDelete(item) {
  const hook = process.env.WT_SAFE_BEFORE_DELETE || '';
  if (!hook || !item || !item.path) return;
  spawnSync(hook, [item.path], { encoding: 'utf8' });
}

function expectOf(item) {
  const e = item && item.expect;
  if (!e || typeof e !== 'object' || Array.isArray(e)) return undefined;
  const out = {};
  if (typeof e.head === 'string' && e.head) out.head = e.head;
  if (typeof e.branch === 'string' && e.branch) out.branch = e.branch;
  if (typeof e.markerSha256 === 'string' && /^[0-9a-f]{64}$/i.test(e.markerSha256)) {
    out.markerSha256 = e.markerSha256.toLowerCase();
  }
  return Object.keys(out).length ? out : undefined;
}

// Existence is lstat, not a read. Only lstat ENOENT is "no marker". Once the
// name exists, every readFileSync error (including ENOENT on a dangling
// symlink) is "could not read": the caller keeps the tree.
function markerProbe(wt) {
  const file = path.join(wt, '.autopilot-worktree');
  try {
    fs.lstatSync(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable' };
  }
  try {
    return { state: 'present', raw: fs.readFileSync(file) };
  } catch (_e) {
    return { state: 'unreadable' };
  }
}

// Same expect object deleteWorktree receives (head, branch, markerSha256).
// Named here so a drift is owner_changed or head_changed, and so a not_merged
// keep is not reported when the identity we queued is already gone. The
// library still applies that expect on the delete itself.
function driftReason(item) {
  const exp = expectOf(item);
  if (exp) {
    if (exp.head) {
      const head = headOf(item.path);
      if (!head || head !== exp.head) return 'head_changed';
    }
    if (exp.branch && branchOf(item.path) !== exp.branch) return 'head_changed';
    if (exp.markerSha256) {
      const probed = markerProbe(item.path);
      if (probed.state !== 'present') return 'owner_changed';
      const sha = crypto.createHash('sha256').update(probed.raw).digest('hex');
      if (sha !== exp.markerSha256) return 'owner_changed';
    }
  }
  if (item && item.markerAbsent) {
    const probed = markerProbe(item.path);
    // Absent continues into the creation-record compare. Present or unreadable
    // is a different owner than the record we queued.
    if (probed.state !== 'absent') return 'owner_changed';
    if (!creationRecordMatches(item.recordPath, item.record)) return 'owner_changed';
    return '';
  }
  const rec = item && item.record;
  if (rec && typeof rec === 'object') {
    const probed = markerProbe(item.path);
    if (probed.state !== 'present') return 'owner_changed';
    const text = probed.raw.toString('utf8');
    const get = (k) => {
      const m = text.match(new RegExp('^' + k + '=(.*)$', 'm'));
      return m ? m[1].trim() : '';
    };
    if (get('root_run_id') !== String(rec.root || '')
      || get('run_id') !== String(rec.run || '')
      || get('loop_id') !== String(rec.loop || '')
      || get('branch') !== String(rec.branch || '')
      || get('base_sha') !== String(rec.base || '')) return 'owner_changed';
  }
  return '';
}

// Re-read the creation record that was queued with a markerAbsent candidate.
// Missing, unreadable, or any of root/run/loop/branch/base differing keeps it.
function creationRecordMatches(recordPath, rec) {
  if (!recordPath || typeof recordPath !== 'string') return false;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  let text;
  try { text = fs.readFileSync(recordPath, 'utf8'); }
  catch { return false; }
  let v;
  try { v = JSON.parse(text); }
  catch { return false; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const same = (got, expect) => typeof got === 'string' && got === String(expect == null ? '' : expect);
  return same(v.root_run_id, rec.root)
    && same(v.run_id, rec.run)
    && same(v.loop_id, rec.loop)
    && same(v.branch, rec.branch)
    && same(v.base_sha, rec.base);
}

function removalAttempted(result) {
  const reasons = reasonsOf(result);
  if (reasons.includes('partial_removal')) return true;
  const err = String((result && result.error) || '');
  if (!err) return false;
  if (/^(lock_unavailable:|lock_held$|identity_changed$|exclude_unavailable$|archive_pin_failed:)/.test(err)) {
    return false;
  }
  return true;
}

function freshBase(item, repo, base, ctx) {
  const wt = item.path;
  repo = ownerOf(wt, repo);
  const head = headOf(wt);
  if (!base || !head || head !== base) {
    return { action: 'kept', reasons: ['head_not_base'], pids: [] };
  }
  const judgment = SD.judgeWorktree({ path: wt, repo, ctx });
  const reasons = reasonsOf(judgment);
  const blocking = reasons.filter((r) => !MERGE_ONLY.has(r));
  if (blocking.length > 0) {
    return { action: 'kept', reasons: blocking, pids: pidsOf(judgment) };
  }
  // HEAD is still the creation base. not_merged / merge_unknown do not keep it.
  // Last step before remove: read HEAD again. A move, or a read that fails,
  // leaves the tree.
  runBeforeDelete(item);
  const again = headOf(wt);
  if (!again || again !== head) {
    return { action: 'kept', reasons: ['head_changed'], pids: [] };
  }
  const removed = gitRemove(repo, wt);
  if (!removed.ok) {
    let still = false;
    try { still = fs.statSync(wt).isDirectory(); } catch { still = false; }
    if (!still) return { action: 'removed', reasons: [], pids: [] };
    return { action: 'failed', reasons: ['remove_failed'], pids: [] };
  }
  return { action: 'removed', reasons: [], pids: [] };
}

function reconcileOne(item, repo, ctx) {
  repo = ownerOf(item.path, repo);
  let drift = driftReason(item);
  if (drift) return { action: 'kept', reasons: [drift], pids: [] };
  const judgment = SD.judgeWorktree({ path: item.path, repo, ctx });
  if (!judgment.deletable) {
    const reasons = reasonsOf(judgment);
    // A keep that does not occupy (not_merged) must not hide a drift that
    // happened during the judgment. Re-read identity before returning it.
    const driftNow = driftReason(item);
    if (driftNow) return { action: 'kept', reasons: [driftNow], pids: [] };
    return { action: 'kept', reasons: reasons.length ? reasons : ['use_unknown'], pids: pidsOf(judgment) };
  }
  // After the first judgment, before deleteWorktree's own re-judgment.
  runBeforeDelete(item);
  drift = driftReason(item);
  if (drift) return { action: 'kept', reasons: [drift], pids: [] };
  const result = SD.deleteWorktree({ path: item.path, repo, expect: expectOf(item) });
  if (result && result.removed) return { action: 'removed', reasons: [], pids: [] };
  const reasons = reasonsOf(result);
  // The second judgment refused. That is a keep. Only a removal that
  // actually started is FAILED.
  if (result && (result.error === 'identity_changed' || reasons.includes('head_changed'))) {
    return { action: 'kept', reasons: [driftReason(item) || identityFallback(item, reasons)], pids: pidsOf(result) };
  }
  if (removalAttempted(result)) {
    return { action: 'failed', reasons: reasons.length ? reasons : ['remove_failed'], pids: pidsOf(result) };
  }
  return { action: 'kept', reasons: reasons.length ? reasons : ['use_unknown'], pids: pidsOf(result) };
}

function identityFallback(item, reasons) {
  if (reasons.includes('head_changed')) return 'head_changed';
  const named = driftReason(item);
  return named || 'owner_changed';
}

function main(argv) {
  const repo = argValue(argv, '--repo');
  const mode = argValue(argv, '--mode') || 'reconcile';
  const base = argValue(argv, '--base');
  if (!repo) {
    process.stderr.write('dispatch-wt-safe-remove: --repo is required\n');
    return 2;
  }
  const started = Date.now();
  const raw = readStdin();
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    process.stdout.write('MS\x1f0\n');
    return 0;
  }
  // One process table for the whole batch (the first scan). deleteWorktree
  // scans again before it actually removes; each tree that is really deleted
  // is scanned again, and a tree the first judgment keeps never is. The
  // rescan before removal is the library's own safety check.
  const ctx = SD.createContext();
  SD.ensureProcSnapshot(ctx);
  for (const line of lines) {
    let item;
    try { item = JSON.parse(line); } catch {
      emit('FAILED', '', ['bad_candidate'], []);
      continue;
    }
    if (!item || typeof item.path !== 'string' || !item.path) {
      emit('FAILED', { path: '' }, ['bad_candidate'], []);
      continue;
    }
    let out;
    try {
      out = mode === 'fresh-base' ? freshBase(item, repo, base, ctx) : reconcileOne(item, repo, ctx);
    } catch (err) {
      out = { action: 'kept', reasons: ['use_unknown'], pids: [] };
      void err;
    }
    if (out.action === 'removed') emit('REMOVED', item, [], []);
    else if (out.action === 'failed') emit('FAILED', item, out.reasons, out.pids);
    else emit('KEPT', item, out.reasons, out.pids);
  }
  process.stdout.write(`MS\x1f${Date.now() - started}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
