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
//   node scripts/residue-scan.js scan --repo <dir> [--skip-unreadable-foreign-procs-under <dir>]... (repeatable)
//   node scripts/residue-scan.js scan --root <dir> [--min-idle-min <n>] [--json]
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { foreignSkipEligible, containsPathFollowed, collectBorrowAndRefs } = require('./lib/residue-probe.js');

function git(repo, args, opts = {}) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-C', repo, ...args],
    { encoding: 'utf8', timeout: opts.timeout || 30000 });
  return { ok: r.status === 0, status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
// Kernel-fixed inode numbers of the initial pid / user namespaces
// (PROC_PID_INIT_INO, PROC_USER_INIT_INO). Sandboxes and containers get others.
const INIT_PID_NS = 'pid:[4026531836]';
const INIT_USER_NS = 'user:[4026531837]';

const PF_KTHREAD = 0x00200000;
const FOREIGN_MIN_IDLE_MIN = 24 * 60;

// True only when procRoot is read from the host's initial namespaces.
function isHostView(procRoot) {
  try {
    return fs.readlinkSync(path.join(procRoot, 'self', 'ns', 'pid')) === INIT_PID_NS
      && fs.readlinkSync(path.join(procRoot, 'self', 'ns', 'user')) === INIT_USER_NS;
  } catch { return false; }
}
function isSystemdComm(base) {
  try { return fs.readFileSync(path.join(base, 'comm'), 'utf8') === 'systemd\n'; } catch { return false; }
}
// Kernel flag, never the name or an empty cmdline.
function isKernelThread(base) {
  try {
    const stat = fs.readFileSync(path.join(base, 'stat'), 'utf8');
    const flags = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[6]);
    return Number.isInteger(flags) && (flags & PF_KTHREAD) !== 0;
  } catch { return false; }
}
// Another account only if none of real/effective/saved/fs uid is ours.
function isForeignProc(base) {
  try {
    const m = fs.readFileSync(path.join(base, 'status'), 'utf8').match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m);
    return Boolean(m) && !m.slice(1, 5).map(Number).includes(process.getuid());
  } catch { return false; }
}
// Own account only if all of real/effective/saved/fs uid are ours.
function isOwnProc(base) {
  try {
    const m = fs.readFileSync(path.join(base, 'status'), 'utf8').match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m);
    return Boolean(m) && m.slice(1, 5).map(Number).every((u) => u === process.getuid());
  } catch { return false; }
}
// A zombie holds nothing only when no thread of it is left: a group leader that
// exited while other threads run also shows Z.
function isDeadZombie(base, pid) {
  try {
    const stat = fs.readFileSync(path.join(base, 'stat'), 'utf8');
    if (stat[stat.lastIndexOf(')') + 2] !== 'Z') return false;
    const tasks = fs.readdirSync(path.join(base, 'task'));
    return tasks.length === 1 && tasks[0] === pid;
  } catch { return false; }
}
function argvOf(base) {
  return fs.readFileSync(path.join(base, 'cmdline'), 'utf8').replace(/\0+$/, '').split('\0');
}
function ppidOf(base) {
  const m = fs.readFileSync(path.join(base, 'status'), 'utf8').match(/^PPid:\s+(\d+)/m);
  return m ? m[1] : null;
}
const commIs = (base, name) => fs.readFileSync(path.join(base, 'comm'), 'utf8') === `${name}\n`;
// Our own `systemd --user`, a child of the host's systemd.
function isUserSystemd(procRoot, base) {
  try {
    const argv = argvOf(base);
    return isOwnProc(base) && commIs(base, 'systemd') && ppidOf(base) === '1' && isSystemdComm(path.join(procRoot, '1'))
      && argv.length === 2 && argv[0] === '/usr/lib/systemd/systemd' && argv[1] === '--user';
  } catch { return false; }
}
// The only own-account residents that may be ignored: full argv[0] plus parent.
function isOwnResident(procRoot, base) {
  if (isUserSystemd(procRoot, base)) return true;
  try {
    if (!isOwnProc(base)) return false;
    const argv = argvOf(base);
    const known = (commIs(base, '(sd-pam)') && argv.length === 1 && argv[0] === '(sd-pam)')
      || (commIs(base, 'ssh-agent') && argv[0] === '/usr/bin/ssh-agent');
    const parent = ppidOf(base);
    return known && parent !== null && isUserSystemd(procRoot, path.join(procRoot, parent));
  } catch { return false; }
}
// Everything still readable about another account's process. 'inuse' | 'unknown' | 'clear'.
function foreignProbe(base, targets, insideLink, collect = null) {
  const mentions = (text) => { if (collect) collect.push(text); return targets.some((t) => containsPathFollowed(text, t)); };
  const gone = (err) => err.code === 'ENOENT' || err.code === 'ESRCH';
  const skippable = (err) => gone(err) || err.code === 'EACCES';
  try { if (mentions(fs.readFileSync(path.join(base, 'cmdline'), 'utf8'))) return 'inuse'; }
  catch (err) { return gone(err) ? 'clear' : 'unknown'; }
  for (const name of ['cwd', 'root', 'exe']) {
    try { if (insideLink(fs.readlinkSync(path.join(base, name)))) return 'inuse'; }
    catch (err) { if (!skippable(err)) return 'unknown'; }
  }
  try {
    for (const fd of fs.readdirSync(path.join(base, 'fd'))) {
      try { if (insideLink(fs.readlinkSync(path.join(base, 'fd', fd)))) return 'inuse'; }
      catch (err) { if (!skippable(err)) return 'unknown'; }
    }
  } catch (err) { if (!skippable(err)) return 'unknown'; }
  try { if (mentions(fs.readFileSync(path.join(base, 'maps'), 'utf8'))) return 'inuse'; }
  catch (err) { if (!skippable(err)) return 'unknown'; }
  return 'clear';
}

// Actual-use check: /proc cwd + fd targets inside `target`. Never trusts a
// recorded pid/marker, so pid reuse and reboot cannot fool it. Any incomplete
// scan (unreadable proc root, EACCES on cwd/fd, fd list over the 256 cap)
// returns value:null (unknown), never a false "unused"; only a vanished
// process (ENOENT) is skipped. Only five exceptions may excuse an EACCES,
// and only seen from the host's initial namespaces: (1) the host's own
// systemd (pid 1) cwd/fd, expected for a non-root reader; (2) kernel
// threads, by the PF_KTHREAD flag in stat (never the name or an empty
// cmdline); (3) another account's process, only when skipForeignUnder scopes
// the target worktree, nobody wrote it for 24h, and its cmdline plus every
// readable path/link (foreignProbe) mentions nothing of it; (4) our own
// account's zombie holding nothing — stat state Z and no other thread left
// under task/; (5) our own account's residents (systemd --user, (sd-pam),
// ssh-agent, each matched by full argv[0] plus parent) under the same scope
// rules as (3).
function liveProcessUse(target, procRoot = '/proc', { gitDir = null, skipForeignUnder = [] } = {}) {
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
  const realOr = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  let hostView = null, foreignOk = null; // both decided at most once, only when needed
  const isHost = () => (hostView === null ? (hostView = isHostView(procRoot)) : hostView);
  const foreignAllowed = () => (foreignOk !== null ? foreignOk : (foreignOk = Boolean(gitDir && skipForeignUnder.length)
    && foreignSkipEligible({ path: real, gitDir }, skipForeignUnder.map(realOr), FOREIGN_MIN_IDLE_MIN)));
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const base = path.join(procRoot, e);
    let foreign = null; // foreignProbe result for this pid
    // May an unreadable cwd/fd be ignored? pid 1 only as host systemd; kernel
    // threads by flag; other accounts only for an eligible worktree.
    const excused = (err) => {
      if (err.code !== 'EACCES' || !isHost()) return false;
      if (e === '1') return isSystemdComm(base);
      if (isKernelThread(base)) return true;
      if (isOwnProc(base) && isDeadZombie(base, e)) return true;
      if (!foreignAllowed() || !(isForeignProc(base) || isOwnResident(procRoot, base))) return false;
      foreign = foreign || foreignProbe(base, [real, path.resolve(target)], insideLink);
      return foreign !== 'unknown';
    };
    const mentioned = () => ({ value: true, evidence: `pid ${e} refers to the path`, pid: Number(e) });
    try { if (insideLink(fs.readlinkSync(path.join(base, 'cwd')))) return { value: true, evidence: `pid ${e} cwd inside`, pid: Number(e) }; }
    catch (err) { if (err && err.code !== 'ENOENT' && !excused(err)) { incomplete = incomplete || `pid ${e} cwd unreadable: ${err.code}`; continue; } }
    if (foreign === 'inuse') return mentioned();
    let fds;
    try { fds = fs.readdirSync(path.join(base, 'fd')); }
    catch (err) { if (err && err.code !== 'ENOENT' && !excused(err)) incomplete = incomplete || `pid ${e} fd unreadable: ${err.code}`; if (foreign === 'inuse') return mentioned(); continue; }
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

function scanWorktrees({ repo, integrationRef, procRoot = '/proc', fetch = true, now = Date.now(), skipForeignUnder = [] }) {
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
    const status = git(wt, ['--no-optional-locks', 'status', '--porcelain', '--ignored=matching', '--untracked-files=all']);
    let clean;
    if (!status.ok) clean = { value: null, evidence: `git status failed: ${status.stderr}`, error: true };
    else {
      // Any non-empty porcelain output is dirty: no path/suffix allowlist,
      // no trimming that would shift records.
      const bad = status.stdout.split('\n').filter(Boolean);
      clean = bad.length ? { value: false, evidence: `${bad.length} change(s): ${bad.slice(0, 5).join(', ')}` }
                         : { value: true, evidence: 'clean incl. ignored/untracked' };
    }
    const gd = git(wt, ['rev-parse', '--absolute-git-dir']);
    const live = liveProcessUse(wt, procRoot, { gitDir: gd.ok ? gd.stdout : null, skipForeignUnder });
    const liveReading = { value: live.value, evidence: live.evidence, ...(live.pid ? { pid: live.pid } : {}) };
    if (live.value === null) liveReading.error = true;
    const blockers = [];
    if (!fetchOk) blockers.push('fetch_failed');
    if (ancestor.value !== true) blockers.push('not_ancestor');
    if (clean.value !== true) blockers.push('not_clean');
    if (live.value !== false) blockers.push(live.value === true ? 'in_use' : 'use_unknown');
    let foreignScope;
    if (skipForeignUnder.length) {
      const wtReal = (() => { try { return fs.realpathSync(wt); } catch { return path.resolve(wt); } })();
      const inScope = skipForeignUnder.some((d) => {
        const dr = (() => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } })();
        const rel = path.relative(dr, wtReal);
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
      });
      foreignScope = inScope ? 'in_scope' : 'out_of_scope';
    }
    entries.push({
      path: wt, kind: 'worktree', head: headSha, branch: b.branch || null, ref,
      ...(foreignScope ? { foreign_skip_scope: foreignScope } : {}),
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

// ---------- list subcommand (read-only TSV, never deletes) ----------
// Every per-candidate question the list asks (used by a process? borrowed?
// holds another git dir?) is answered from an index built once: asking each by
// scanning /proc or every alternate is candidates x entries, hours on /fast.
function addWithAncestors(set, p) {
  for (let d = p; !set.has(d); d = path.dirname(d)) { set.add(d); if (d === path.dirname(d)) break; }
}
// Own-account processes whose cwd/fd we can never read and which do not work in
// any tree (PM ruling 2027-01-02, list only). Comm AND command line must match;
// a command line that mentions the candidate path still means in use.
const OWN_UNREADABLE_OK = [
  // Privilege-separated login session: root-started, so non-dumpable for life.
  { comm: 'sshd-session', argv: (a) => a.length === 1 && /^sshd-session: [a-z_][a-z0-9_-]*@(notty|pts\/\d+)$/.test(a[0]) },
  // The account's service manager: non-dumpable, sits in / or HOME.
  { comm: 'systemd', argv: (a) => a.length === 2 && a[0] === '/usr/lib/systemd/systemd' && a[1] === '--user' },
  // PAM helper of that manager: holds the session open, opens no files of ours.
  { comm: '(sd-pam)', argv: (a) => a.length === 1 && a[0] === '(sd-pam)' },
  // Key agent: non-dumpable on purpose.
  { comm: 'ssh-agent', argv: (a) => a[0] === '/usr/bin/ssh-agent' },
];
function ownUnreadableOk(base) {
  try {
    if (!isOwnProc(base)) return false;
    const argv = argvOf(base);
    return OWN_UNREADABLE_OK.some((r) => commIs(base, r.comm) && r.argv(argv));
  } catch { return false; }
}
function hasRootUid(base) {
  try {
    const m = fs.readFileSync(path.join(base, 'status'), 'utf8').match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m);
    return !m || m.slice(1, 5).map(Number).includes(0);
  } catch { return true; }
}
// A parent directory that is ours and mode 0700 shuts other (non-root) accounts out.
function underPrivateDir(real) {
  for (let d = path.dirname(real); d !== path.dirname(d); d = path.dirname(d)) {
    try { const st = fs.lstatSync(d); if (st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o777) === 0o700) return true; }
    catch { return false; }
  }
  return false;
}
function procLabel(base, pid) {
  try { return `${pid} ${fs.readFileSync(path.join(base, 'comm'), 'utf8').trim()}`; } catch { return `${pid} ?`; }
}
// Start time in clock ticks since boot (stat field 22); null when unreadable.
function procStart(base) {
  try {
    const stat = fs.readFileSync(path.join(base, 'stat'), 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
  } catch { return null; }
}
function procAge(procRoot, start) {
  try { return `${Math.round(parseFloat(fs.readFileSync(path.join(procRoot, 'uptime'), 'utf8')) - Number(start ?? NaN) / 100)}s`; }
  catch { return 'unknown'; }
}
// One /proc pass. Returns (target, gitDir) -> { value } like liveProcessUse,
// with .blocked (unreadable, so every candidate is unknown) and .rootProcs
// (unreadable root processes: excused only by the skipForeignUnder rule).
function buildLiveIndex(procRoot = '/proc', skipForeignUnder = [], { retryMs = 5000, retries = 18 } = {}) {
  const cache = new Map();
  const realOr = (v) => { let r = cache.get(v); if (r === undefined) { r = realOrResolve(v); cache.set(v, r); } return r; };
  const blocked = []; const rootProcs = [];
  let entries;
  try { entries = fs.readdirSync(procRoot); }
  catch {
    const none = { any: false, unknown: false, used: new Set(), text: '' };
    const data = { used: new Set(), ownText: '', rootSeen: none, otherSeen: none, blocked: [`${procRoot} unreadable`], under: [] };
    return Object.assign(liveQuery(data), { blocked: data.blocked, rootProcs, data });
  }
  const used = new Set(); const texts = [];
  // [root, other account]: paths they hold, and whether a probe came back unknown.
  const rootSeen = { any: false, unknown: false, used: new Set(), texts: [] };
  const otherSeen = { any: false, unknown: false, used: new Set(), texts: [] };
  const addLink = (set, link) => {
    const v = String(link);
    addWithAncestors(set, realOr(v));
    if (v.endsWith(' (deleted)')) addWithAncestors(set, realOr(v.slice(0, -' (deleted)'.length)));
  };
  let hostView = null;
  const isHost = () => (hostView === null ? (hostView = isHostView(procRoot)) : hostView);
  // One process. Returns false when it stays unreadable for a reason that a retry might clear.
  const readProc = (e) => {
    const base = path.join(procRoot, e);
    let done = false; let bad = false;
    const excused = (err) => {
      if (err.code !== 'EACCES' || !isHost()) return false;
      if (e === '1') return isSystemdComm(base);
      if (isKernelThread(base)) return true;
      if (isOwnProc(base) && isDeadZombie(base, e)) return true;
      if (ownUnreadableOk(base)) {
        if (!done) { done = true; try { texts.push(argvOf(base).join('\0')); } catch { return false; } }
        return true;
      }
      if (!isForeignProc(base)) return false;
      const root = hasRootUid(base);
      if (root && !skipForeignUnder.length) { if (!done) { done = true; rootSeen.any = true; rootSeen.unknown = true; rootProcs.push(procLabel(base, e)); } return true; }
      if (!done) {
        done = true;
        const seen = root ? rootSeen : otherSeen;
        seen.any = true;
        if (root) rootProcs.push(procLabel(base, e));
        // foreignProbe with no target collects everything readable.
        if (foreignProbe(base, [], (link) => { addLink(seen.used, link); return false; }, seen.texts) === 'unknown') seen.unknown = true;
      }
      return true;
    };
    const fail = (err) => { if (err && err.code !== 'ENOENT' && !excused(err)) bad = true; };
    try { addLink(used, fs.readlinkSync(path.join(base, 'cwd'))); } catch (err) { fail(err); }
    let fds = [];
    try { fds = fs.readdirSync(path.join(base, 'fd')); } catch (err) { fail(err); }
    if (fds.length > 256) bad = true;
    for (const fd of fds) {
      try { addLink(used, fs.readlinkSync(path.join(base, 'fd', fd))); }
      // systemd --user lists its fds but denies the links: same table, same mention check.
      catch (err) { if (err && err.code !== 'ENOENT' && !(ownUnreadableOk(base) && excused(err))) bad = true; }
    }
    return !bad;
  };
  // Read every process once; the ones still unreadable are looked at again
  // afterwards, every 5s for up to 90s (PM ruling 2027-01-02). Gone, or the pid
  // now belongs to a later process = it holds nothing.
  let pending = [];
  for (const e of entries) {
    if (/^\d+$/.test(e) && !readProc(e)) pending.push({ pid: e, start: procStart(path.join(procRoot, e)) });
  }
  const stillThere = ({ pid, start }) => {
    const base = path.join(procRoot, pid);
    try { fs.lstatSync(base); } catch (err) { if (err.code === 'ENOENT') return false; }
    const now = procStart(base);
    return start === null || now === null || now === start;
  };
  for (let i = 0; i < retries && pending.length; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryMs);
    pending = pending.filter((p) => stillThere(p) && !readProc(p.pid) && stillThere(p));
  }
  for (const p of pending) blocked.push(`${procLabel(path.join(procRoot, p.pid), p.pid)} alive ${procAge(procRoot, p.start)}`);
  for (const s of [rootSeen, otherSeen]) s.text = s.texts.join('\n');
  const ownText = texts.join('\n');
  const data = { used, ownText, rootSeen, otherSeen, blocked, under: skipForeignUnder.map(realOrResolve) };
  return Object.assign(liveQuery(data), { blocked, rootProcs, data });
}
// The question half of the live index. data is plain (cloneable) and complete,
// so a worker thread rebuilds the same query and does its own idle walk.
function liveQuery({ used, ownText, rootSeen, otherSeen, blocked, under }) {
  return (target, gitDir = null) => {
    const real = realOrResolve(target);
    const forms = [real, path.resolve(target)];
    const mentions = (text) => forms.some((t) => containsPathFollowed(text, t));
    if (used.has(real) || mentions(ownText)) return { value: true };
    for (const s of [rootSeen, otherSeen]) if (s.used.has(real) || mentions(s.text)) return { value: true };
    if (blocked.length) return { value: null };
    const needed = [];
    if (rootSeen.any) needed.push(rootSeen);
    if (otherSeen.any && !underPrivateDir(real)) needed.push(otherSeen);
    if (!needed.length) return { value: false };
    if (!gitDir || !foreignSkipEligible({ path: real, gitDir }, under, FOREIGN_MIN_IDLE_MIN)) return { value: null };
    return { value: needed.some((s) => s.unknown) ? null : false };
  };
}
// candidate path -> 'yes' | 'unknown' | 'no'
function borrowedIndex(candidates, probe) {
  const paths = new Set(candidates.map((c) => c.path));
  const yes = new Set(); const realCache = new Map();
  const realOr = (v) => { let r = realCache.get(v); if (r === undefined) { r = realOrResolve(v); realCache.set(v, r); } return r; };
  for (const a of probe.alternates || []) {
    const own = new Set(); addWithAncestors(own, realOr(a.borrower));
    for (let d = a.targetReal; ; d = path.dirname(d)) {
      if (paths.has(d) && !own.has(d)) yes.add(d);
      if (d === path.dirname(d)) break;
    }
  }
  const hasGlobal = (probe.scanErrors || []).some((e) => e.global);
  const affected = new Set();
  for (const e of probe.scanErrors || []) if (e.path) addWithAncestors(affected, realOr(e.path));
  return new Map(candidates.map((c) => [c.path, yes.has(c.path) ? 'yes' : (hasGlobal || affected.has(c.path)) ? 'unknown' : 'no']));
}
// One du pass for all roots. path -> KiB; a candidate that is missing or has an
// unreadable path below it is "du failed".
function sizeIndex(roots) {
  const kib = new Map(); const failed = new Set();
  for (const root of roots) {
    const real = realOrResolve(root);
    const r = spawnSync('du', ['-k', '-l', '-0', '--', real], { encoding: 'utf8', timeout: 600000, maxBuffer: GITNL_MAX_BUFFER, env: { ...process.env, LC_ALL: 'C' } });
    if (r.error || r.signal) continue;
    for (const rec of (r.stdout || '').split('\0')) {
      const tab = rec.indexOf('\t');
      if (tab > 0) kib.set(rec.slice(tab + 1), parseInt(rec.slice(0, tab), 10));
    }
    for (const line of (r.stderr || '').split('\n')) {
      if (!line) continue;
      const m = line.match(/'(\/.*)'/);
      addWithAncestors(failed, m ? m[1] : real);
    }
  }
  return (p) => (failed.has(p) || !Number.isInteger(kib.get(p)) ? null : kib.get(p));
}
// rev-list --objects of a big repo can exceed spawnSync's default 1MiB
// maxBuffer, which would fail-close every candidate in such a repo; give the
// list git calls a 1GiB ceiling and a 5-minute timeout.
const GITNL_MAX_BUFFER = 1024 * 1024 * 1024;
const GITNL_TIMEOUT_MS = 300000;
function gitNL(repo, args, opts = {}) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-C', repo, '--no-optional-locks', ...args],
    { encoding: 'utf8', timeout: GITNL_TIMEOUT_MS, maxBuffer: GITNL_MAX_BUFFER, ...(opts.input !== undefined ? { input: opts.input } : {}) });
  return { ok: r.status === 0, status: r.status, stdout: (r.stdout || ''), stderr: (r.stderr || '').trim() };
}
function gitNLTrim(repo, args) { const r = gitNL(repo, args); r.stdout = r.stdout.trim(); return r; }
const CODE_EXT_RE = /\.(rs|js|mjs|cjs|ts|tsx|sh|bash|py|toml|sql|bats|css|html|vue|c|cc|cpp|h|hpp|cs|go|gd|yml|yaml|patch|diff|bundle|md|service|timer)$/i;
const TICKET_RE = /01[0-9A-HJKMNP-TV-Z]{6,24}/;
const realOrResolve = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
function isInside(parent, child) { const rel = path.relative(parent, child); return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)); }

function classifyGitDir(dir) {
  let st = null; try { st = fs.lstatSync(path.join(dir, '.git')); } catch (e) { if (e.code !== 'ENOENT') return null; }
  if (st && st.isDirectory()) return 'clone';
  if (st && st.isFile()) {
    let txt = null; try { txt = fs.readFileSync(path.join(dir, '.git'), 'utf8'); } catch { return 'clone'; }
    const m = txt.trim().match(/^gitdir:\s*(\S+)\s*$/);
    if (m && /(?:^|\/)worktrees\/[^\/]+$/.test(m[1])) return 'worktree';
    return 'clone';
  }
  // bare repo: HEAD + objects + refs
  const headOk = (() => { try { const s = fs.lstatSync(path.join(dir, 'HEAD')); return s.isFile() || s.isSymbolicLink(); } catch { return false; } })();
  const dirOk = (p) => { try { const s = fs.lstatSync(path.join(dir, p)); return s.isDirectory() || s.isSymbolicLink(); } catch { return false; } };
  return (headOk && dirOk('objects') && dirOk('refs')) ? 'clone' : null;
}

function discoverList(roots) {
  const gitCands = []; const dirCands = []; const seen = new Set();
  const addGit = (p, kind) => { const real = realOrResolve(p); if (!seen.has(real)) { seen.add(real); gitCands.push({ path: real, kind }); } };
  const walk = (dir, depth, insideGit) => {
    // returns true if a git dir exists in this subtree (including dir itself)
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    const kind = classifyGitDir(dir);
    if (kind) { addGit(dir, kind); insideGit = true; }
    let hasGit = Boolean(kind);
    for (const ent of entries) {
      if (depth + 1 > 6) continue;
      if (ent.isSymbolicLink()) continue;
      if (!ent.isDirectory()) continue;
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const child = path.join(dir, ent.name);
      const childHas = walk(child, depth + 1, insideGit);
      if (childHas) hasGit = true;
      if (!insideGit && !childHas && (depth + 1 === 1 || depth + 1 === 2)) {
        // child has no git anywhere below; but child itself could be git (then childHas true)
        const real = realOrResolve(child);
        if (!seen.has(real)) { seen.add(real); dirCands.push({ path: real, kind: 'dir' }); }
      }
    }
    return hasGit;
  };
  for (const r of roots) { try { if (fs.lstatSync(r).isDirectory()) walk(r, 0, false); } catch {} }
  return [...gitCands, ...dirCands].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// The set of object shas reachable from the mainline. Cached by mainline sha:
// a commit reaches the same objects in every full clone that holds it, so the
// many full clones of one repo share one rev-list --objects.
function reachableObjects(ctx, repo, ref) {
  const shaR = gitNLTrim(repo, ['rev-parse', '--verify', '--quiet', ref]);
  if (!shaR.ok || !/^[0-9a-f]{40}$/.test(shaR.stdout)) return null;
  // A shallow clone reaches less than a full one at the same sha: it gets its
  // own entry, so a verdict never depends on which clone filled the cache.
  const shallow = gitNLTrim(repo, ['rev-parse', '--is-shallow-repository']);
  const cacheId = shallow.ok && shallow.stdout === 'false' ? shaR.stdout : `${shaR.stdout}\n${repo}`;
  const hit = ctx.reachableCache.get(cacheId);
  if (hit) return hit;
  const r = gitNLTrim(repo, ['rev-list', '--objects', ref]);
  if (!r.ok) return null;
  const set = new Set();
  for (const line of r.stdout.split('\n')) { if (!line.trim()) continue; set.add(line.split(' ')[0]); }
  ctx.reachableCache.set(cacheId, set);
  return set;
}
// Count commits in ref..tip whose changed blobs are not reachable from ref.
function uniqueCommitCount(repo, ref, tip, reachable) {
  const anc = gitNLTrim(repo, ['merge-base', '--is-ancestor', tip, ref]);
  if (!anc.ok && anc.status !== 1) return { error: true };
  if (anc.ok) return { count: 0 };
  const log = gitNL(repo, ['log', '-m', '--raw', '--no-abbrev', '--no-renames', '--format=%H', `${ref}..${tip}`]);
  if (!log.ok) return { error: true };
  // -m repeats a merge once per parent: count each commit once.
  const unique = new Set(); let commit = null;
  for (const line of log.stdout.split('\n')) {
    if (/^[0-9a-f]{40}$/.test(line)) { commit = line; continue; }
    const m = line.match(/^:\d+\s+\d+\s+[0-9a-f]+\s+([0-9a-f]+)\s+[A-Z]\t/);
    if (commit && m && m[1] !== '0000000000000000000000000000000000000000' && !reachable.has(m[1])) unique.add(commit);
  }
  return { count: unique.size };
}

// Batch `git hash-object --stdin-paths`: one spawn per file list, newline
// joined paths in, one sha per line out, in input order. Paths containing
// newlines cannot ride the newline-delimited batch and are hashed
// individually. Objects are never written (no -w).
function hashObjects(repo, files) {
  const plain = files.filter((f) => !f.abs.includes('\n'));
  const special = files.filter((f) => f.abs.includes('\n'));
  const map = new Map();
  if (plain.length) {
    const r = gitNL(repo, ['hash-object', '--stdin-paths'], { input: plain.map((f) => `${f.abs}\n`).join('') });
    if (!r.ok) return { error: true };
    const shas = r.stdout.split('\n').filter(Boolean);
    if (shas.length !== plain.length || !shas.every((s) => /^[0-9a-f]{40}$/.test(s))) return { error: true };
    plain.forEach((f, i) => map.set(f.abs, shas[i]));
  }
  for (const f of special) {
    const h = gitNLTrim(repo, ['hash-object', '--', f.abs]);
    if (!h.ok || !/^[0-9a-f]{40}$/.test(h.stdout)) return { error: true };
    map.set(f.abs, h.stdout);
  }
  return { map };
}

function evaluateGitCandidate(cand, ctx) {
  // returns {verdict, reason, head, ticket, gitDir, error}
  const gd = gitNLTrim(cand.path, ['rev-parse', '--absolute-git-dir']);
  if (!gd.ok || !gd.stdout) return { verdict: 'keep', reason: 'git dir unreadable', head: '-', ticket: '-', gitDir: null, error: true };
  const gitDir = gd.stdout;
  const headR = gitNLTrim(cand.path, ['rev-parse', 'HEAD']);
  const head = headR.ok && /^[0-9a-f]{40}$/.test(headR.stdout) ? headR.stdout : '-';
  const branchR = gitNLTrim(cand.path, ['symbolic-ref', '--short', 'HEAD']);
  const branch = branchR.ok ? branchR.stdout : '';
  const ticketM = (cand.path.match(TICKET_RE) || (branch ? branch.match(TICKET_RE) : null));
  const ticket = ticketM ? ticketM[0] : '-';
  const live = ctx.live(cand.path, gitDir);
  if (live.value === true) return { verdict: 'keep', reason: 'in use by live process', head, ticket, gitDir };
  if (live.value === null) return { verdict: 'keep', reason: 'use unknown', head, ticket, gitDir, error: true };
  // main checkout: registered worktrees or nested git inside
  const nestedCand = ctx.holdsCand.has(cand.path);
  if (cand.kind === 'clone') {
    let hasWt = nestedCand;
    const wl = gitNLTrim(cand.path, ['worktree', 'list', '--porcelain']);
    if (wl.ok) { const blocks = wl.stdout.split(/\n\n+/).filter(Boolean); hasWt = hasWt || blocks.length > 1; }
    else hasWt = true; // fail closed
    if (!hasWt) {
      const wtDir = path.join(gitDir, 'worktrees');
      try { hasWt = fs.readdirSync(wtDir).length > 0; } catch {}
    }
    if (hasWt) return { verdict: 'keep', reason: 'main checkout with registered worktrees', head, ticket, gitDir };
  }
  if (cand.kind === 'worktree' && nestedCand) return { verdict: 'keep', reason: 'contains another git directory', head, ticket, gitDir };
  // An initialized submodule has its own refs, no status entry when clean, and
  // may sit below the discovery depth.
  const index = gitNL(cand.path, ['ls-files', '-s', '-z']);
  if (!index.ok) return { verdict: 'keep', reason: 'index unreadable', head, ticket, gitDir, error: true };
  for (const rec of index.stdout.split('\0')) {
    if (!rec.startsWith('160000 ')) continue;
    const dotGit = path.join(cand.path, rec.slice(rec.indexOf('\t') + 1), '.git');
    try { fs.lstatSync(dotGit); } catch (e) { if (e.code === 'ENOENT') continue; }
    return { verdict: 'keep', reason: 'contains another git directory', head, ticket, gitDir };
  }
  const borrowed = ctx.borrowed.get(cand.path);
  if (borrowed === 'yes') return { verdict: 'keep', reason: 'borrowed objects from outside', head, ticket, gitDir };
  if (borrowed === 'unknown') return { verdict: 'keep', reason: 'borrow status unknown', head, ticket, gitDir, error: true };
  const ref = (() => { for (const r of ['origin/develop', 'origin/main', 'origin/master']) { if (gitNLTrim(cand.path, ['rev-parse', '--verify', '--quiet', r]).ok) return r; } return null; })();
  if (!ref) return { verdict: 'ask', reason: 'no integration ref', head, ticket, gitDir };
  const reachable = reachableObjects(ctx, cand.path, ref);
  if (!reachable) return { verdict: 'keep', reason: 'reachable objects unreadable', head, ticket, gitDir, error: true };
  // commits
  let uniqueCommits = 0;
  const tips = [];
  if (head !== '-') tips.push(head);
  if (cand.kind === 'clone') {
    // Every local ref, not only branches: tags, refs/archive and other custom
    // refs die with the clone too. Remote-tracking refs are copies of a remote.
    const br = gitNLTrim(cand.path, ['for-each-ref', '--no-merged', ref, '--format=%(refname) %(objectname)']);
    if (!br.ok) return { verdict: 'keep', reason: 'local branches unreadable', head, ticket, gitDir, error: true };
    for (const line of br.stdout.split('\n').filter(Boolean)) {
      const [name, t] = line.split(' ');
      if (name.startsWith('refs/remotes/') || name === 'refs/stash') continue;
      if (!tips.includes(t)) tips.push(t);
    }
    // Every stash in the reflog (not just the tip), plus each stash's index
    // commit (^2) and untracked-files commit (^3, when it exists).
    const st = gitNLTrim(cand.path, ['rev-parse', '--verify', '--quiet', 'refs/stash']);
    if (st.ok) {
      const sl = gitNLTrim(cand.path, ['reflog', 'show', '--format=%H', 'refs/stash']);
      if (!sl.ok) return { verdict: 'keep', reason: 'stash unreadable', head, ticket, gitDir, error: true };
      for (const s of sl.stdout.split('\n').filter((x) => /^[0-9a-f]{40}$/.test(x))) {
        if (!tips.includes(s)) tips.push(s);
        for (const parent of ['^2', '^3']) {
          const pp = gitNLTrim(cand.path, ['rev-parse', '--verify', '--quiet', `${s}${parent}`]);
          if (pp.status === 1) continue; // parent absent (e.g. no untracked commit)
          if (!pp.ok) return { verdict: 'keep', reason: 'stash unreadable', head, ticket, gitDir, error: true };
          if (!tips.includes(pp.stdout)) tips.push(pp.stdout);
        }
      }
    } else if (st.status !== 1) return { verdict: 'keep', reason: 'stash unreadable', head, ticket, gitDir, error: true };
  }
  for (const tip of tips) {
    const u = uniqueCommitCount(cand.path, ref, tip, reachable);
    if (u.error) return { verdict: 'keep', reason: 'commit history unreadable', head, ticket, gitDir, error: true };
    uniqueCommits += u.count;
  }
  // uncommitted files
  const status = gitNL(cand.path, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching']);
  if (!status.ok) return { verdict: 'keep', reason: 'git status failed', head, ticket, gitDir, error: true };
  const records = status.stdout.split('\0');
  let uniqueCode = 0; let recordOnly = 0; let errBox = false; let nestedGit = false;
  const toHash = []; // { abs, size }
  // A directory record ('?? dir/' / '!! dir/') is expanded: every file under
  // it is compared. node_modules is skipped as the item itself and below it;
  // a .git entry at any depth (a nested repo) keeps the whole row.
  const expand = (d) => {
    if (nestedGit || errBox) return;
    if (classifyGitDir(d)) { nestedGit = true; return; } // includes bare repos
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); }
    catch { errBox = true; return; }
    for (const ent of ents) {
      if (ent.name === '.git') { nestedGit = true; return; }
      const p = path.join(d, ent.name);
      if (ent.isSymbolicLink()) { uniqueCode++; continue; }
      if (ent.isDirectory()) { if (ent.name !== 'node_modules') expand(p); continue; }
      if (!ent.isFile()) continue;
      let fst;
      try { fst = fs.lstatSync(p); }
      catch (e) { if (e && e.code === 'ENOENT') continue; errBox = true; return; }
      toHash.push({ abs: p, size: fst.size });
    }
  };
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.length <= 3) continue;
    const code = rec.slice(0, 2); const filePath = rec.slice(3);
    if ((code.includes('R') || code.includes('C'))) i++; // skip source path of rename/copy
    if (!filePath) continue;
    if (filePath.endsWith('/')) {
      if (filePath.slice(0, -1).split('/').pop() === 'node_modules') continue; // item itself
      const d = path.isAbsolute(filePath) ? filePath.slice(0, -1) : path.join(cand.path, filePath.slice(0, -1));
      expand(d);
      continue;
    }
    const abs = path.isAbsolute(filePath) ? filePath : path.join(cand.path, filePath);
    if (path.basename(abs) === 'HEAD' && classifyGitDir(path.dirname(abs))) { nestedGit = true; break; }
    let stt;
    try { stt = fs.lstatSync(abs); }
    catch (e) { if (e && e.code === 'ENOENT') continue; errBox = true; break; } // gone: skip; unreadable: keep
    if (stt.isSymbolicLink()) { uniqueCode++; continue; }
    if (stt.isDirectory()) { expand(abs); continue; }
    if (stt.isFile()) toHash.push({ abs, size: stt.size });
  }
  // assume-unchanged (lower-case tag) and skip-worktree (S) entries are
  // invisible to status: compare whatever is on disk for them.
  const flagged = gitNL(cand.path, ['ls-files', '-v', '-z']);
  if (!flagged.ok) return { verdict: 'keep', reason: 'index flags unreadable', head, ticket, gitDir, error: true };
  for (const rec of flagged.stdout.split('\0')) {
    if (!/^(?:[a-z]|S) /.test(rec)) continue;
    const abs = path.join(cand.path, rec.slice(2));
    let stt;
    try { stt = fs.lstatSync(abs); }
    catch (e) { if (e && e.code === 'ENOENT') continue; errBox = true; break; }
    if (stt.isFile()) toHash.push({ abs, size: stt.size });
    else if (stt.isSymbolicLink()) uniqueCode++;
  }
  if (nestedGit) return { verdict: 'keep', reason: 'nested git repo under uncommitted files', head, ticket, gitDir };
  if (errBox) return { verdict: 'keep', reason: 'uncommitted files unreadable', head, ticket, gitDir, error: true };
  const hb = hashObjects(cand.path, toHash);
  if (hb.error) return { verdict: 'keep', reason: 'uncommitted files unreadable', head, ticket, gitDir, error: true };
  for (const f of toHash) {
    const h = hb.map.get(f.abs);
    if (!h) { errBox = true; break; }
    if (reachable.has(h)) continue;
    if (CODE_EXT_RE.test(f.abs) || f.size > 8 * 1024 * 1024) uniqueCode++; else recordOnly++;
  }
  if (errBox) return { verdict: 'keep', reason: 'uncommitted files unreadable', head, ticket, gitDir, error: true };
  // index-only content: blobs staged against HEAD (git add then deleted or
  // reverted in the worktree) are invisible to the worktree reads above.
  const cached = gitNL(cand.path, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z', 'HEAD']);
  if (!cached.ok) return { verdict: 'keep', reason: 'staged diff unreadable', head, ticket, gitDir, error: true };
  // -z: ':meta NUL path NUL'; without it non-ASCII paths are C-quoted and the
  // extension test misses them.
  const staged = cached.stdout.split('\0');
  for (let i = 0; i + 1 < staged.length; i += 2) {
    const m = staged[i].match(/^:(\d+) (\d+) ([0-9a-f]{40}) ([0-9a-f]{40}) (\S+)$/);
    if (!m) return { verdict: 'keep', reason: 'staged diff unreadable', head, ticket, gitDir, error: true };
    if (m[5] === 'U') return { verdict: 'keep', reason: 'unmerged index', head, ticket, gitDir };
    if (m[4] === '0'.repeat(40)) continue; // deletion: no index blob
    if (reachable.has(m[4])) continue; // index blob already in the mainline
    if (m[2] === '160000' || CODE_EXT_RE.test(staged[i + 1])) uniqueCode++; else recordOnly++;
  }
  if (uniqueCommits > 0 || uniqueCode > 0) return { verdict: 'ask', reason: `${uniqueCommits} unique commits, ${uniqueCode} unique code files`, head, ticket, gitDir };
  return { verdict: 'delete', reason: recordOnly > 0 ? `only records remain (${recordOnly} files)` : 'contents already in integration ref', head, ticket, gitDir };
}

function evaluateDirCandidate(cand, ctx) {
  const live = ctx.live(cand.path);
  if (live.value === true) return { verdict: 'keep', reason: 'in use by live process', head: '-', ticket: cand.path.match(TICKET_RE)?.[0] || '-' };
  if (live.value === null) return { verdict: 'keep', reason: 'use unknown', head: '-', ticket: cand.path.match(TICKET_RE)?.[0] || '-', error: true };
  const borrowed = ctx.borrowed.get(cand.path);
  if (borrowed === 'yes') return { verdict: 'keep', reason: 'borrowed objects from outside', head: '-', ticket: cand.path.match(TICKET_RE)?.[0] || '-' };
  if (borrowed === 'unknown') return { verdict: 'keep', reason: 'borrow status unknown', head: '-', ticket: cand.path.match(TICKET_RE)?.[0] || '-', error: true };
  let maxMtime = 0; let bad = false; let codeCount = 0; let nestedGit = false;
  const walk = (dir) => {
    if (classifyGitDir(dir)) { nestedGit = true; return; } // includes bare repos
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { bad = true; return; }
    for (const ent of entries) {
      if (ent.name === '.git') { nestedGit = true; return; } // nested repo at any depth
      const p = path.join(dir, ent.name);
      let st; try { st = fs.lstatSync(p); if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs; } catch { bad = true; continue; }
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) { if (ent.name !== '.git') walk(p); }
      else if (ent.isFile()) { if (CODE_EXT_RE.test(ent.name) || st.size > 8 * 1024 * 1024) codeCount++; }
    }
  };
  try { const st = fs.lstatSync(cand.path); if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs; } catch { bad = true; }
  walk(cand.path);
  if (bad) return { verdict: 'keep', reason: 'directory unreadable', head: '-', ticket: cand.path.match(TICKET_RE)?.[0] || '-', error: true };
  if (nestedGit) return { verdict: 'keep', reason: 'contains nested git repo', head: '-', ticket: cand.path.match(TICKET_RE)?.[0] || '-' };
  if (Date.now() - maxMtime < 24 * 60 * 60 * 1000) return { verdict: 'keep', reason: 'written within 24h', head: '-', ticket: cand.path.match(TICKET_RE)?.[0] || '-' };
  if (codeCount > 0) return { verdict: 'ask', reason: `idle but contains ${codeCount} code/large files`, head: '-', ticket: cand.path.match(TICKET_RE)?.[0] || '-' };
  return { verdict: 'delete', reason: 'idle over 24h with no code files', head: '-', ticket: cand.path.match(TICKET_RE)?.[0] || '-' };
}

// The verdict of one candidate (the slow part: git and content comparison).
// Runs in the main thread or in a worker; everything it reads is in ctx.
function evaluateCandidate(cand, ctx) {
  return cand.kind === 'dir' ? evaluateDirCandidate(cand, ctx) : evaluateGitCandidate(cand, ctx);
}

// Evaluate candidates on `jobs` worker threads; results come back by index, so
// row order never depends on which worker finished first. Each worker keeps its
// own reachable-object cache and asks its own copy of the live-process index
// (the idle walk behind that answer is a large part of the run). A worker that
// fails rejects the whole run, so no partial list is ever written.
function evaluateParallel(items, { live, borrowed, holdsCand }, jobs, onResult) {
  return new Promise((resolve, reject) => {
    const results = new Array(items.length);
    const workers = []; let next = 0; let done = 0; let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      Promise.all(workers.map((w) => w.terminate())).then(() => (err ? reject(err) : resolve(results)));
    };
    const feed = (w) => {
      if (next >= items.length) return;
      const idx = next++;
      w.postMessage({ idx, cand: items[idx].cand });
    };
    if (!items.length) { resolve(results); return; }
    for (let i = 0; i < Math.min(jobs, items.length); i++) {
      let w;
      try { w = new Worker(__filename, { workerData: { residueListWorker: true, liveData: live.data, borrowed, holdsCand } }); }
      catch (e) { finish(e); break; }
      workers.push(w);
      w.on('error', finish);
      w.on('exit', (code) => { if (!settled) finish(new Error(`list worker exited early (${code})`)); });
      w.on('message', ({ idx, ev }) => {
        if (settled) return;
        results[idx] = ev; done++;
        onResult(done, items[idx].cand);
        if (done === items.length) { finish(); return; }
        try { feed(w); } catch (e) { finish(e); }
      });
      try { feed(w); } catch (e) { finish(e); break; }
    }
  });
}

function runListWorker({ liveData, borrowed, holdsCand }) {
  const ctx = { live: liveQuery(liveData), borrowed, holdsCand, reachableCache: new Map() };
  parentPort.on('message', ({ idx, cand }) => {
    parentPort.postMessage({ idx, ev: evaluateCandidate(cand, ctx) });
  });
}

const DEFAULT_LIST_JOBS = 4;

async function runList({ roots, out, procRoot = '/proc', borrowRoots = [], skipForeignUnder = [], now = Date.now(), jobs = DEFAULT_LIST_JOBS }) {
  const allRoots = [...(roots || []), ...borrowRoots];
  const started = Date.now(); let lastLine = started;
  // Forced lines mark phases; the others print at most every 30s.
  const progress = (msg, force = true) => {
    if (!force && Date.now() - lastLine < 30000) return;
    lastLine = Date.now();
    process.stderr.write(`residue-list +${Math.round((lastLine - started) / 1000)}s ${msg}\n`);
  };
  const candidates = discoverList(roots || []);
  progress(`discovered ${candidates.length} candidates`);
  // gitDir for borrow probe
  const probeCands = candidates.map((c) => {
    if (c.kind === 'dir') return { ...c, gitDir: null };
    const gd = gitNLTrim(c.path, ['rev-parse', '--absolute-git-dir']);
    return { ...c, gitDir: gd.ok ? gd.stdout : null };
  });
  let probe = { alternates: [], refs: [], scanErrors: [] };
  try { probe = collectBorrowAndRefs(allRoots, probeCands); } catch { probe = { alternates: [], refs: [], scanErrors: [{ path: '', error: 'probe failed', global: true }] }; }
  progress(`borrow scan done: ${(probe.alternates || []).length} alternates`);
  const borrowed = borrowedIndex(candidates, probe);
  const holdsCand = new Set();
  for (const c of candidates) addWithAncestors(holdsCand, path.dirname(c.path));
  const live = buildLiveIndex(procRoot, skipForeignUnder);
  const sizeOf = sizeIndex(roots || []);
  progress('indexes built');
  if (live.blocked.length) progress(`unreadable after retries, every row stays unknown: ${live.blocked.join(', ')}`);
  if (live.rootProcs.length) progress(`${live.rootProcs.length} unreadable root processes: ${[...new Set(live.rootProcs.map((p) => p.replace(/^\d+ /, '')))].join(', ')}`);
  const rows = []; let skipped = 0;
  const items = [];
  candidates.forEach((c) => {
    if (/[\t\n]/.test(c.path)) { skipped++; return; }
    items.push({ cand: c });
  });
  const onResult = (done, cand) => progress(`${done}/${items.length} ${cand.path}`, false);
  let results;
  if (jobs > 1) results = await evaluateParallel(items, { live, borrowed, holdsCand }, jobs, onResult);
  else {
    const ctx = { live, holdsCand, borrowed, reachableCache: new Map() };
    results = items.map(({ cand }, i) => { const ev = evaluateCandidate(cand, ctx); onResult(i + 1, cand); return ev; });
  }
  items.forEach(({ cand }, i) => {
    const ev = results[i];
    const kib = sizeOf(cand.path); const duFailed = kib === null;
    let verdict = ev.verdict; let reason = ev.reason;
    if (duFailed && verdict === 'delete') { verdict = 'keep'; reason = 'size unreadable (du failed)'; }
    reason = String(reason).replace(/[\t\r\n]+/g, ' ');
    const sizeMb = duFailed ? 0 : Math.ceil(kib / 1024);
    rows.push([cand.path, cand.kind, verdict, reason, ev.head || '-', ev.ticket || '-', String(sizeMb)].join('\t'));
  });
  const content = rows.map((r) => r + '\n').join('') + `#end ${rows.length} ${new Date(now).toISOString()}\n`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = `${out}.tmp-${process.pid}`;
  try { fs.writeFileSync(tmp, content); fs.renameSync(tmp, out); }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
  if (skipped) process.stderr.write(`skipped_unprintable_paths=${skipped}\n`);
  return { rows: rows.length, skipped, out };
}

function parseListArgs(argv) {
  const roots = []; const borrowRoots = []; const skipForeignUnder = [];
  let out = null; let procRoot = '/proc'; let jobs = DEFAULT_LIST_JOBS;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--root') roots.push(argv[++i]);
    else if (argv[i] === '--out') out = argv[++i];
    else if (argv[i] === '--proc-root') procRoot = argv[++i];
    else if (argv[i] === '--borrow-root') borrowRoots.push(argv[++i]);
    else if (argv[i] === '--jobs') {
      jobs = Number(argv[++i]);
      if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) throw new Error('--jobs needs an integer from 1 to 32');
    }
    else if (argv[i] === '--skip-unreadable-foreign-procs-under') skipForeignUnder.push(path.resolve(argv[++i]));
    else throw new Error(`unknown arg ${argv[i]}`);
  }
  const user = os.userInfo().username;
  if (!roots.length) roots.push(`/fast/${user}`);
  if (!out) out = `/fast/${user}/residue-scan/latest.tsv`;
  return { roots, out, procRoot, borrowRoots, skipForeignUnder, jobs };
}

function parseArgs(argv) {
  const o = { cmd: argv[0], repo: null, root: null, integrationRef: null, json: false, procRoot: '/proc', fetch: true, minIdleMin: 1440, skipForeignUnder: [] };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--repo') o.repo = argv[++i];
    else if (argv[i] === '--root') o.root = argv[++i];
    else if (argv[i] === '--integration-ref') o.integrationRef = argv[++i];
    else if (argv[i] === '--json') o.json = true;
    else if (argv[i] === '--proc-root') o.procRoot = argv[++i];
    else if (argv[i] === '--no-fetch') o.fetch = false;
    else if (argv[i] === '--min-idle-min') o.minIdleMin = Number(argv[++i]);
    else if (argv[i] === '--skip-unreadable-foreign-procs-under') o.skipForeignUnder.push(path.resolve(argv[++i]));
    else throw new Error(`unknown arg ${argv[i]}`);
  }
  return o;
}

if (!isMainThread && workerData && workerData.residueListWorker) {
  runListWorker(workerData);
} else if (require.main === module) {
  if (process.argv[2] === 'list') {
    const fail = (e) => { process.stderr.write(`residue-scan: ${e.message}\n`); process.exitCode = 2; };
    try {
      const o = parseListArgs(process.argv.slice(2));
      // The list is background work: run it (and the git children) at low priority.
      try { os.setPriority(0, Math.max(os.getPriority(), 10)); } catch { /* keep the current priority */ }
      runList(o).catch(fail);
    } catch (e) { fail(e); }
    return;
  }
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { process.stderr.write(`residue-scan: ${e.message}\n`); process.exitCode = 2; return; }
  if (o.cmd !== 'scan' || (!o.repo && !o.root)) { process.stderr.write('Usage: node scripts/residue-scan.js scan --repo <dir> [--json] | scan --root <dir> [--json]\n'); process.exitCode = 2; return; }
  const report = o.repo ? scanWorktrees(o) : scanTmpRoot(o);
  if (o.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else for (const e of report.entries) process.stdout.write(`${e.verdict}\t${e.path}\t${(e.blockers || []).join(',')}\n`);
  process.exitCode = report.error ? 3 : 0;
}
module.exports = { buildLiveIndex, scanWorktrees, scanTmpRoot, liveProcessUse, parseArgs, runList, parseListArgs, discoverList, evaluateGitCandidate, evaluateDirCandidate };
