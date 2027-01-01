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

function git(repo, args, opts = {}) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-C', repo, ...args],
    { encoding: 'utf8', timeout: opts.timeout || 30000 });
  return { ok: r.status === 0, status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
// Kernel-fixed inode numbers of the initial pid / user namespaces
// (PROC_PID_INIT_INO, PROC_USER_INIT_INO). Sandboxes and containers get others.
const INIT_PID_NS = 'pid:[4026531836]';
const INIT_USER_NS = 'user:[4026531837]';

// True only when pid 1 under procRoot is the host's own systemd, seen from the
// host's initial namespaces. Any failed reading means false (stays unknown).
function isHostSystemdInit(procRoot) {
  try {
    return fs.readlinkSync(path.join(procRoot, 'self', 'ns', 'pid')) === INIT_PID_NS
      && fs.readlinkSync(path.join(procRoot, 'self', 'ns', 'user')) === INIT_USER_NS
      && fs.readFileSync(path.join(procRoot, '1', 'comm'), 'utf8') === 'systemd\n';
  } catch { return false; }
}

// Actual-use check: /proc cwd + fd targets inside `target`. Never trusts a
// recorded pid/marker, so pid reuse and reboot cannot fool it. Any incomplete
// scan (unreadable proc root, EACCES on cwd/fd, fd list over the 256 cap)
// returns value:null (unknown), never a false "unused"; only a vanished
// process (ENOENT) is skipped. The sole exception is EACCES on the host's own
// systemd (pid 1) cwd/fd, which is expected for a non-root reader.
function liveProcessUse(target, procRoot = '/proc') {
  const real = (() => { try { return fs.realpathSync(target); } catch { return path.resolve(target); } })();
  const insideLink = (link) => {
    const variants = String(link).endsWith(' (deleted)') ? [String(link), String(link).slice(0, -' (deleted)'.length)] : [String(link)];
    for (const v of variants) {
      try { const r = fs.realpathSync(v); if (r === real || r.startsWith(real + path.sep)) return true; }
      catch { const r = path.resolve(v); if (r === real || r.startsWith(real + path.sep)) return true; }
    }
    return false;
  };
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch { return { value: null, evidence: `proc root unreadable: ${procRoot}`, error: true }; }
  let incomplete = null;
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const base = path.join(procRoot, e);
    // Host systemd's cwd/fd are root-only, so EACCES on exactly those is expected.
    const hostInitDenied = (err) => e === '1' && err.code === 'EACCES' && isHostSystemdInit(procRoot);
    try { if (insideLink(fs.readlinkSync(path.join(base, 'cwd')))) return { value: true, evidence: `pid ${e} cwd inside`, pid: Number(e) }; }
    catch (err) { if (err && err.code !== 'ENOENT' && !hostInitDenied(err)) { incomplete = incomplete || `pid ${e} cwd unreadable: ${err.code}`; continue; } }
    let fds;
    try { fds = fs.readdirSync(path.join(base, 'fd')); }
    catch (err) { if (err && err.code !== 'ENOENT' && !hostInitDenied(err)) incomplete = incomplete || `pid ${e} fd unreadable: ${err.code}`; continue; }
    if (fds.length > 256) { incomplete = incomplete || `pid ${e} fd list over 256 cap (${fds.length})`; continue; }
    for (const fd of fds) {
      try { if (insideLink(fs.readlinkSync(path.join(base, 'fd', fd)))) return { value: true, evidence: `pid ${e} fd ${fd} inside`, pid: Number(e) }; }
      catch (err) { if (err && err.code !== 'ENOENT') incomplete = incomplete || `pid ${e} fd ${fd} unreadable: ${err.code}`; }
    }
  }
  if (incomplete) return { value: null, evidence: `proc scan incomplete: ${incomplete}`, error: true };
  return { value: false, evidence: 'no cwd/fd inside (proc scan)' };
}

function isRemoteTrackingRef(repo, ref) {
  if (!ref) return false;
  // Resolve the way git itself resolves the ref: `origin`, `remotes/origin/develop`,
  // `corp/origin/develop` (remote names with slashes) and orphaned refs/remotes/*
  // all resolve under refs/remotes/, while HEAD and local branches never do.
  const r = git(repo, ['rev-parse', '--symbolic-full-name', ref]);
  if (r.ok && r.stdout) return r.stdout.startsWith('refs/remotes/');
  // Unresolvable here: rev-expressions (`origin/develop~1`, `@{0}`) return empty
  // with rc 0, and unfetched `<remote>/*` refs fail rc 128. Strip the suffix and
  // fall back to textual remote matching so --no-fetch still fails closed.
  const base = ref.split(/[@~^:]/)[0];
  if (base.startsWith('refs/remotes/') || base.startsWith('remotes/')) return true;
  const remotes = git(repo, ['remote']).stdout.split('\n').filter(Boolean);
  return remotes.some((rm) => base === rm || base.startsWith(`${rm}/`));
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
    if (idx === 0) { entries.push({ path: wt, kind: 'main_checkout', verdict: 'kept', blockers: ['main_checkout'], readings: {}, route_to: null }); return; }
    const head = git(wt, ['rev-parse', 'HEAD']);
    const headSha = head.ok ? head.stdout : null;
    const staleNoFetch = !fetch && ref && isRemoteTrackingRef(repo, ref);
    const ancestor = ref && headSha && fetchOk && !staleNoFetch
      ? (() => { const r = git(repo, ['merge-base', '--is-ancestor', headSha, ref]); return r.ok ? { value: true, evidence: `${headSha} is ancestor of ${ref}` } : { value: false, evidence: `${headSha} not ancestor of ${ref}` }; })()
      : staleNoFetch
        ? { value: null, evidence: `fetch skipped (--no-fetch); remote-tracking ref ${ref} may be stale`, error: true }
        : { value: null, evidence: !fetchOk ? fetchEvidence : (ref ? 'no HEAD' : 'no integration ref'), error: true };
    const status = git(wt, ['status', '--porcelain', '--ignored=matching', '--untracked-files=all']);
    let clean;
    if (!status.ok) clean = { value: null, evidence: `git status failed: ${status.stderr}`, error: true };
    else {
      // Any non-empty porcelain output is dirty: no path/suffix allowlist,
      // no trimming that would shift records.
      const bad = status.stdout.split('\n').filter(Boolean);
      clean = bad.length ? { value: false, evidence: `${bad.length} change(s): ${bad.slice(0, 5).join(', ')}` }
                         : { value: true, evidence: 'clean incl. ignored/untracked' };
    }
    const live = liveProcessUse(wt, procRoot);
    const liveReading = { value: live.value, evidence: live.evidence, ...(live.pid ? { pid: live.pid } : {}) };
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

function scanTmpRoot({ root, minIdleMin = 1440, now = Date.now(), procRoot = '/proc' }) {
  let names;
  try { names = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return { root, scanned_at: new Date(now).toISOString(), entries: [], error: String(e.message || e) }; }
  const latestDescendantMtime = (dir, latest, err) => {
    let kids;
    try { kids = fs.readdirSync(dir, { withFileTypes: true, encoding: 'buffer' }); }
    catch (e) { if (e && e.code !== 'ENOENT') err.value = err.value || `descendant scan unreadable: ${dir}: ${e.code}`; return latest; }
    for (const k of kids) {
      const nameBuf = Buffer.isBuffer(k.name) ? k.name : Buffer.from(String(k.name));
      if (!Buffer.from(nameBuf.toString('utf8'), 'utf8').equals(nameBuf)) { err.value = err.value || `descendant name not UTF-8 round-trippable: ${dir}`; continue; }
      const p = Buffer.concat([Buffer.from(dir), Buffer.from(path.sep), nameBuf]);
      try { const st = fs.lstatSync(p); if (st.mtimeMs > latest) latest = st.mtimeMs; }
      catch (e) { if (e && e.code !== 'ENOENT') err.value = err.value || `descendant stat unreadable: ${p}: ${e.code}`; continue; }
      if (k.isDirectory()) latest = latestDescendantMtime(p, latest, err);
    }
    return latest;
  };
  const entries = names.filter((d) => d.isDirectory()).map((d) => {
    const p = path.join(root, d.name); let st;
    try { st = fs.lstatSync(p); } catch { return null; }
    const scanErr = { value: null };
    const latest = latestDescendantMtime(p, st.mtimeMs, scanErr);
    const ageMin = Math.floor((now - latest) / 60000);
    const hasGit = fs.existsSync(path.join(p, '.git'));
    const live = liveProcessUse(p, procRoot);
    const idle = !scanErr.value && ageMin >= minIdleMin;
    const verdict = (!hasGit && idle && !st.isSymbolicLink() && live.value === false) ? 'stale_candidate' : 'kept';
    const blockers = [];
    if (hasGit) blockers.push('contains_git');
    if (scanErr.value) blockers.push('age_unknown');
    else if (!idle) blockers.push('not_idle');
    if (st.isSymbolicLink()) blockers.push('symlink');
    if (live.value === true) blockers.push('in_use');
    else if (live.value === null) blockers.push('use_unknown');
    return { path: p, kind: 'tmp_root', is_symlink: st.isSymbolicLink(), has_git: hasGit,
      readings: { age: { value: scanErr.value ? null : idle, evidence: scanErr.value || `${ageMin} min idle incl. descendants (min ${minIdleMin})`, ...(scanErr.value ? { error: true } : {}) },
                  symlink: { value: !st.isSymbolicLink(), evidence: st.isSymbolicLink() ? 'symlink' : 'real dir' },
                  contains_git: { value: !hasGit, evidence: hasGit ? 'contains .git; use --repo scan' : 'no .git' },
                  live: { value: live.value, evidence: live.evidence, ...(live.pid ? { pid: live.pid } : {}), ...(live.error ? { error: true } : {}) } },
      verdict, blockers, route_to: 'pm' };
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
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { process.stderr.write(`residue-scan: ${e.message}\n`); process.exitCode = 2; return; }
  if (o.cmd !== 'scan' || (!o.repo && !o.root)) { process.stderr.write('Usage: node scripts/residue-scan.js scan --repo <dir> [--json] | scan --root <dir> [--json]\n'); process.exitCode = 2; return; }
  const report = o.repo ? scanWorktrees(o) : scanTmpRoot(o);
  if (o.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else for (const e of report.entries) process.stdout.write(`${e.verdict}\t${e.path}\t${(e.blockers || []).join(',')}\n`);
  process.exitCode = report.error ? 3 : 0;
}
module.exports = { scanWorktrees, scanTmpRoot, liveProcessUse, parseArgs };
