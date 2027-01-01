#!/usr/bin/env node
'use strict';
// residue-scan.js — unified LIST-ONLY residue scanner (W5, 01MAEJYZDRT45WT106MRXJZZ9K).
// One entry for both missed worktrees (--repo) and stale tmp roots (--root).
// Never deletes anything. A worktree is a `deletable_candidate` only when ALL
// readings pass; any unknown / error is fail-closed (kept). Deletion, if ever
// approved, must re-check all readings under the shared dispatch lock first.
// Node built-ins only.
//
//   node scripts/residue-scan.js scan --repo <dir> [--integration-ref <ref>] [--json] [--proc-root <dir>] [--no-fetch]
//   node scripts/residue-scan.js scan --root <dir> [--min-idle-min <n>] [--json]
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const BUILD_PATH = /(^|\/)(node_modules|dist|build|target|\.cache|coverage|\.next|__pycache__|\.pytest_cache|vendor)(\/|$)/;
const BUILD_FILE = /\.(log|pyc|pyo|tmp|bak)$/i;

function git(repo, args, opts = {}) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-C', repo, ...args],
    { encoding: 'utf8', timeout: opts.timeout || 30000 });
  return { ok: r.status === 0, status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
function isAllowlisted(p) { return BUILD_PATH.test(p) || BUILD_FILE.test(path.basename(p)); }

// Actual-use check: /proc cwd + fd targets inside `target`. Never trusts a
// recorded pid/marker, so pid reuse and reboot cannot fool it.
function liveProcessUse(target, procRoot = '/proc') {
  const real = (() => { try { return fs.realpathSync(target); } catch { return path.resolve(target); } })();
  const inside = (p) => { try { const r = fs.realpathSync(p); return r === real || r.startsWith(real + path.sep); } catch { return false; } };
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch { return { value: null, evidence: `proc root unreadable: ${procRoot}`, error: true }; }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const base = path.join(procRoot, e);
    try { if (inside(fs.readlinkSync(path.join(base, 'cwd')))) return { value: true, evidence: `pid ${e} cwd inside`, pid: Number(e) }; } catch { /* gone / no perm */ }
    let fds = [];
    try { fds = fs.readdirSync(path.join(base, 'fd')); } catch { continue; }
    for (const fd of fds.slice(0, 256)) {
      try { if (inside(fs.readlinkSync(path.join(base, 'fd', fd)))) return { value: true, evidence: `pid ${e} fd ${fd} inside`, pid: Number(e) }; } catch { /* gone */ }
    }
  }
  return { value: false, evidence: 'no cwd/fd inside (proc scan)' };
}

function resolveIntegrationRef(repo, explicit) {
  if (explicit) return explicit;
  for (const ref of ['origin/develop', 'origin/main', 'origin/master']) {
    if (git(repo, ['rev-parse', '--verify', '--quiet', ref]).ok) return ref;
  }
  return null;
}

function scanWorktrees({ repo, integrationRef, procRoot = '/proc', fetch = true, now = Date.now() }) {
  const list = git(repo, ['worktree', 'list', '--porcelain']);
  if (!list.ok) return { repo, scanned_at: new Date(now).toISOString(), entries: [], error: `git worktree list failed: ${list.stderr}` };
  const blocks = list.stdout.split(/\n\n+/).filter(Boolean).map((b) => {
    const o = {};
    for (const line of b.split('\n')) { const i = line.indexOf(' '); if (i > 0) o[line.slice(0, i)] = line.slice(i + 1); else o[line] = true; }
    return o;
  });
  let fetchOk = true, fetchEvidence = 'no fetch (opt-out)';
  if (fetch) {
    const r = git(repo, ['fetch', '--quiet', '--no-tags', 'origin']);
    fetchOk = r.ok; fetchEvidence = r.ok ? 'origin fetched' : `fetch failed: ${r.stderr || r.status}`;
  }
  const ref = resolveIntegrationRef(repo, integrationRef);
  const entries = [];
  blocks.forEach((b, idx) => {
    const wt = b.worktree;
    if (idx === 0) { entries.push({ path: wt, kind: 'main_checkout', verdict: 'kept', blockers: ['main_checkout'], readings: {} }); return; }
    const head = git(wt, ['rev-parse', 'HEAD']);
    const headSha = head.ok ? head.stdout : null;
    const ancestor = ref && headSha && fetchOk
      ? (() => { const r = git(repo, ['merge-base', '--is-ancestor', headSha, ref]); return r.ok ? { value: true, evidence: `${headSha} is ancestor of ${ref}` } : { value: false, evidence: `${headSha} not ancestor of ${ref}` }; })()
      : { value: null, evidence: !fetchOk ? fetchEvidence : (ref ? 'no HEAD' : 'no integration ref'), error: true };
    const status = git(wt, ['status', '--porcelain', '--ignored=matching', '--untracked-files=all']);
    let clean;
    if (!status.ok) clean = { value: null, evidence: `git status failed: ${status.stderr}`, error: true };
    else {
      const bad = status.stdout.split('\n').filter(Boolean).map((l) => l.slice(3)).filter((p) => !isAllowlisted(p));
      clean = bad.length ? { value: false, evidence: `${bad.length} non-allowlisted change(s): ${bad.slice(0, 5).join(', ')}` }
                         : { value: true, evidence: 'clean incl. ignored/untracked, build paths exempted' };
    }
    const live = liveProcessUse(wt, procRoot);
    const liveReading = { value: live.value === true, evidence: live.evidence, ...(live.pid ? { pid: live.pid } : {}) };
    if (live.value === null) liveReading.error = true;
    const blockers = [];
    if (!fetchOk) blockers.push('fetch_failed');
    if (ancestor.value !== true) blockers.push('not_ancestor');
    if (clean.value !== true) blockers.push('not_clean');
    if (live.value !== false) blockers.push(live.value === true ? 'in_use' : 'use_unknown');
    entries.push({
      path: wt, kind: 'worktree', head: headSha, branch: b.branch || null, ref,
      readings: { ancestor, clean, live: liveReading },
      verdict: blockers.length ? 'kept' : 'deletable_candidate',
      blockers, route_to: blockers.length ? 'origin_seat_or_pm' : null,
    });
  });
  return { repo, scanned_at: new Date(now).toISOString(), integration_ref: ref, fetch: { ok: fetchOk, evidence: fetchEvidence }, entries };
}

function scanTmpRoot({ root, minIdleMin = 1440, now = Date.now() }) {
  let names;
  try { names = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return { root, scanned_at: new Date(now).toISOString(), entries: [], error: String(e.message || e) }; }
  const entries = names.filter((d) => d.isDirectory()).map((d) => {
    const p = path.join(root, d.name); let st;
    try { st = fs.lstatSync(p); } catch { return null; }
    const ageMin = Math.floor((now - st.mtimeMs) / 60000);
    const hasGit = fs.existsSync(path.join(p, '.git'));
    return { path: p, kind: 'tmp_root', is_symlink: st.isSymbolicLink(), has_git: hasGit,
      readings: { age: { value: ageMin >= minIdleMin, evidence: `${ageMin} min idle (min ${minIdleMin})` },
                  symlink: { value: !st.isSymbolicLink(), evidence: st.isSymbolicLink() ? 'symlink' : 'real dir' },
                  contains_git: { value: !hasGit, evidence: hasGit ? 'contains .git; use --repo scan' : 'no .git' } },
      verdict: (!hasGit && ageMin >= minIdleMin && !st.isSymbolicLink()) ? 'stale_candidate' : 'kept',
      blockers: hasGit ? ['contains_git'] : (ageMin < minIdleMin ? ['not_idle'] : (st.isSymbolicLink() ? ['symlink'] : [])), route_to: 'pm' };
  }).filter(Boolean);
  return { root, scanned_at: new Date(now).toISOString(), entries };
}

function parseArgs(argv) {
  const o = { cmd: argv[0], repo: null, root: null, integrationRef: null, json: false, procRoot: '/proc', fetch: true, minIdleMin: 1440 };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--repo') o.repo = argv[++i];
    else if (argv[i] === '--root') o.root = argv[++i];
    else if (argv[i] === '--integration-ref') o.integrationRef = argv[++i];
    else if (argv[i] === '--json') o.json = true;
    else if (argv[i] === '--proc-root') o.procRoot = argv[++i];
    else if (argv[i] === '--no-fetch') o.fetch = false;
    else if (argv[i] === '--min-idle-min') o.minIdleMin = Number(argv[++i]);
    else throw new Error(`unknown arg ${argv[i]}`);
  }
  return o;
}

if (require.main === module) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { process.stderr.write(`residue-scan: ${e.message}\n`); process.exit(2); }
  if (o.cmd !== 'scan' || (!o.repo && !o.root)) { process.stderr.write('Usage: node scripts/residue-scan.js scan --repo <dir> [--json] | scan --root <dir> [--json]\n'); process.exit(2); }
  const report = o.repo ? scanWorktrees(o) : scanTmpRoot(o);
  if (o.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else for (const e of report.entries) process.stdout.write(`${e.verdict}\t${e.path}\t${(e.blockers || []).join(',')}\n`);
  process.exit(report.error ? 3 : 0);
}
module.exports = { scanWorktrees, scanTmpRoot, liveProcessUse, isAllowlisted, parseArgs };
