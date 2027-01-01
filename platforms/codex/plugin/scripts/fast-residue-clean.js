'use strict';
// scripts/fast-residue-clean.js — fast, fail-closed cleanup of stale git clones/worktrees.
//
// Usage:
//   node scripts/fast-residue-clean.js --root <dir> [--borrow-root <dir>]...
//     [--delete] [--min-idle-min 120] [--audit <jsonl>] [--list-out <jsonl>]
//     [--test-temp-out <jsonl>] [--remote-dir <dir>]...
//     [--skip-unreadable-foreign-procs-under <dir>]...
//     [--since-stamp <file> [--max-depth <n>]]
//
// --since-stamp <file> (incremental, list-only): only candidates whose
// birthtime falls in (prev - 24h, now - 24h], where prev is the stamp file's
// contents (or now - 1h when missing/invalid). The borrower scan is skipped,
// so would-be `delete` verdicts are reported as keep/borrow-unchecked, and
// on success `now` is written back to the stamp atomically. --max-depth <n>
// (only with --since-stamp) caps discovery depth; FRC_NOW_MS overrides now
// in incremental mode only.
//
// --skip-unreadable-foreign-procs-under <dir> (PM ruling, 01MB2KGM): on a shared
// host a non-root run can never read the fd/maps of other users' processes, so by
// default nothing is ever eligible. For candidates under <dir> that nobody wrote
// for 24 hours, such a process is judged only by what is readable (command line,
// cwd, root, exe); any mention of the path still keeps the item. Everywhere else
// the default holds. The summary reports how many were skipped (foreignProcsSkipped).
//
// Default is list-only. Only --delete removes anything. Every check that
// errors, times out, is unreadable, or has an unexpected format keeps the
// item with reason `unknown:<check-name>`. Node built-ins only, no deps.
//
// Deletion is only allowed when ALL of: protected list, path safety,
// denylist, no nested repo, not locked, no in-progress state, no dangerous
// config, clean tree, no untracked credential-named files, all tips present
// on a live-checked remote, no process using the path, no external
// borrower/reference, and idle past --min-idle-min. See the checks in order
// in evaluate().
// A bare repo (test-local remote: HEAD + objects/ + refs/, no work tree)
// runs the same chain; one check has no referent for it (clean tree: no
// work tree or index — git status refuses to run) and its remote containment
// is the per-ref check (checkBareContainment): every ref, reflog tip, and
// FETCH_HEAD/ORIG_HEAD tip must be present on, and reachable from, its
// origin when that is a readable local main repo, else on the resolved
// remote — a bare whose ref points at a commit nowhere else is unpushed and
// is kept. A worktree
// registered in it (worktrees/), state files, dangerous config,
// credential-named files, a using process, a borrower/reference, or a young
// mtime still keep it.
//
// --remote-dir (tests only): an origin located under a --remote-dir is
// treated as the true remote directly (ls-remote against it), instead of
// following the local-path chain to a network URL.
//
// --test-temp-out <file> (reporting only): a list-only JSONL of test scratch
// directories that are NOT candidates (they are not git repos, so nothing in
// this tool ever deletes them): depth <= 2 under --root, name-matching
// (tmp./temp./bats-run-/safe-bats./mktemp/-test-*-<id>), not inside a
// candidate. Each line: path, mtimeMs, idleMin, bytes (fastBytes). The
// summary carries the count as testTemp (0 when the flag is absent).

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, spawn } = require('node:child_process');
const { loadProtectedList, protectedHit, containsProtected } = require('./lib/protected-paths');

const GIT_TIMEOUT = 20000;
const LS_REMOTE_TIMEOUT = 30000;
const CRED_RE = /^(\.env(\..*)?|.*\.(pem|key|p12)|id_(rsa|ed25519).*|.*(credential|secret|token).*\.(json|txt|ya?ml|env)|auth\.json|\.netrc)$/i;
const SKIP_DIRS = new Set(['node_modules', '.codex', '.gemini', '.ssh', '.git']);
const STATE_FILES = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock', 'shallow', 'info/grafts'];
const EXEMPT_COMMS = new Set(['sshd', 'sshd-session', 'ssh-agent', '(sd-pam)']);
const HEX40 = /^[0-9a-f]{40}$/;
const foreignProcs = { under: [], minIdleMin: 24 * 60, skipped: new Set() };
// PIDs of other cleaner processes (the parent when this process is a
// --jobs shard) whose own cwd/fds must not count as "in use" for a
// candidate — the single-process run skipped only its own pid.
const parentPids = new Set();

function usage() {
  process.stderr.write('Usage: node scripts/fast-residue-clean.js --root <dir> [--borrow-root <dir>]... [--delete] [--min-idle-min 120] [--audit <jsonl>] [--list-out <jsonl>] [--test-temp-out <jsonl>] [--only <file>] [--remote-dir <dir>]... [--skip-unreadable-foreign-procs-under <dir>]... [--since-stamp <file>] [--max-depth <n>]\n');
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { root: null, borrowRoots: [], remoteDirs: [], delete: false, minIdleMin: 120, audit: null, listOut: null, testTempOut: null, only: null, sinceStamp: null, maxDepth: null, jobs: Math.min(32, (os.availableParallelism ? os.availableParallelism() : 8)) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => { if (i + 1 >= argv.length) usage(); return argv[++i]; };
    // Internal shard mode: --evaluate-only <candidates.json> <borrow.json> <out.jsonl>
    if (a === '--evaluate-only') {
      return { evaluateOnly: [need(), need(), need()] };
    }
    if (a === '--root') opts.root = need();
    else if (a === '--borrow-root') opts.borrowRoots.push(need());
    else if (a === '--remote-dir') opts.remoteDirs.push(need());
    else if (a === '--jobs') { const n = Number(need()); if (!Number.isInteger(n) || n < 1) usage(); opts.jobs = n; }
    else if (a === '--delete') opts.delete = true;
    else if (a === '--since-stamp') opts.sinceStamp = need();
    else if (a === '--max-depth') { const n = Number(need()); if (!Number.isInteger(n) || n < 1) usage(); opts.maxDepth = n; }
    else if (a === '--skip-unreadable-foreign-procs-under') foreignProcs.under.push(path.resolve(need()));
    else if (a === '--min-idle-min') { const n = Number(need()); if (!Number.isFinite(n) || n < 0) usage(); opts.minIdleMin = n; }
    else if (a === '--audit') opts.audit = need();
    else if (a === '--only') opts.only = need();
    else if (a === '--list-out') opts.listOut = need();
    else if (a === '--test-temp-out') opts.testTempOut = need();
    else usage();
  }
  if (!opts.root || (opts.delete && !opts.audit)) usage();
  if (opts.sinceStamp && opts.delete) usage();
  if (opts.maxDepth !== null && (!opts.sinceStamp || opts.delete)) usage();
  opts.root = path.resolve(opts.root);
  if (opts.sinceStamp) opts.sinceStamp = path.resolve(opts.sinceStamp);
  opts.borrowRoots = opts.borrowRoots.map((d) => path.resolve(d));
  opts.remoteDirs = opts.remoteDirs.map((d) => path.resolve(d));
  return opts;
}

function gitEnv() {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[k];
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_NO_REPLACE_OBJECTS = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=15';
  return env;
}
const GIT_BASE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

function runGit(args, cwd, timeout = GIT_TIMEOUT, input) {
  try {
    const r = spawnSync('git', [...GIT_BASE, ...args], { cwd, env: gitEnv(), timeout, encoding: 'buffer', input: input ? Buffer.from(input) : undefined });
    if (r.error) return { ok: false, timedOut: Boolean(r.error.code === 'ETIMEDOUT'), stdout: '', stderr: String(r.error.message || r.error) };
    return { ok: r.status === 0, status: r.status, timedOut: false, stdout: r.stdout ? r.stdout.toString('utf8') : '', stderr: r.stderr ? r.stderr.toString('utf8') : '' };
  } catch (e) { return { ok: false, timedOut: false, stdout: '', stderr: String(e.message || e) }; }
}
function runCmd(cmd, args, timeout = 15000, input) {
  try {
    const r = spawnSync(cmd, args, { timeout, encoding: 'buffer', input: input ? Buffer.from(input) : undefined });
    if (r.error) return { ok: false, timedOut: Boolean(r.error.code === 'ETIMEDOUT'), errorCode: r.error.code || null, stdout: '', stderr: String(r.error.message || r.error) };
    return { ok: r.status === 0, status: r.status, timedOut: false, errorCode: null, stdout: r.stdout ? r.stdout.toString('utf8') : '', stderr: r.stderr ? r.stderr.toString('utf8') : '' };
  } catch (e) { return { ok: false, timedOut: false, errorCode: null, stdout: '', stderr: String(e.message || e) }; }
}

function lstatOrNull(p) { try { return fs.lstatSync(p); } catch { return null; } }
function isFile(p) { const s = lstatOrNull(p); return Boolean(s && s.isFile()); }
function isDir(p) { const s = lstatOrNull(p); return Boolean(s && s.isDirectory()); }
function readTextOrNull(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } }
// A bare repo is HEAD plus objects and refs. Each of the two may be a symlink
// (even a dangling one); missing that reads salvaged data as plain files.
function isBareRepo(dir) {
  const dirOrLink = (p) => { const s = lstatOrNull(p); return Boolean(s && (s.isDirectory() || s.isSymbolicLink())); };
  const head = lstatOrNull(path.join(dir, 'HEAD'));
  return Boolean(head && (head.isFile() || head.isSymbolicLink()))
    && dirOrLink(path.join(dir, 'objects')) && dirOrLink(path.join(dir, 'refs'));
}
function safeRealpath(p) { try { return fs.realpathSync(p); } catch { return null; } }
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
function pathFollowedBy(s, idx) {
  if (idx >= s.length) return true;
  return ['/', ' ', '\t', '"', "'", ':', '\0', '\n', '\r'].includes(s[idx]);
}
function containsPathFollowed(text, p) {
  let at = text.indexOf(p);
  while (at !== -1) { if (pathFollowedBy(text, at + p.length)) return true; at = text.indexOf(p, at + 1); }
  return false;
}
function duBytes(p) {
  const r = runCmd('du', ['-s', '-B1', p], 20000);
  if (!r.ok) return null;
  const n = Number(r.stdout.trim().split(/\s+/)[0]);
  return Number.isFinite(n) ? n : null;
}
// The per-candidate bytes report used to spawn `du -s -B1` per candidate
// (thousands of spawns, minutes of wall time). fastBytes does the same
// accounting in-process: sum st_blocks*512 over every inode under p (files,
// directories, symlinks — the same inodes du counts), never following
// symlinks. Any read error anywhere falls back to the old du spawn, so an
// unreadable tree reports exactly what du would (du's number, or null).
function fastBytes(p) {
  let root;
  try { root = fs.lstatSync(p); } catch { return duBytes(p); }
  if (!root.isDirectory()) return duBytes(p);
  let total = root.blocks * 512;
  const stack = [p];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return duBytes(p); }
    for (const ent of entries) {
      const st = lstatOrNull(path.join(dir, ent.name));
      if (!st) return duBytes(p);
      total += st.blocks * 512;
      if (st.isDirectory()) stack.push(path.join(dir, ent.name));
    }
  }
  return total;
}

// ---------- lock ----------
function acquireLock(auditPath) {
  if (!auditPath) return () => {};
  const lockPath = auditPath + '.lock';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeFileSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      // Release only a lock that still carries our pid: if a competitor
      // took over (we crashed long enough for our pid to be reused, or the
      // file was rewritten), deleting it would drop their lock.
      return () => {
        try { if ((readTextOrNull(lockPath) || '').trim() === String(process.pid)) fs.unlinkSync(lockPath); }
        catch { /* ignore */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let fd;
      let opened;
      let pidText;
      try {
        fd = fs.openSync(lockPath, 'r');
        opened = fs.fstatSync(fd);
        pidText = fs.readFileSync(fd, 'utf8');
      } catch {
        if (fd !== undefined) fs.closeSync(fd);
        continue;
      }
      const pid = Number((pidText || '').trim());
      // A lock that exists but carries no parseable positive pid is a
      // competitor mid-write (open('wx') done, pid not yet written). It
      // must be treated as held: unlinking it would let two deleters run.
      if (!Number.isInteger(pid) || pid <= 0) {
        fs.closeSync(fd);
        process.stderr.write(`fast-residue-clean: lock held, pid not yet written (${lockPath})\n`);
        process.exit(1);
      }
      let dead = false;
      try { process.kill(pid, 0); } catch (err) { dead = err.code === 'ESRCH'; }
      if (!dead) { fs.closeSync(fd); process.stderr.write(`fast-residue-clean: lock held by pid ${pid} (${lockPath})\n`); process.exit(1); }
      try {
        const current = fs.statSync(lockPath);
        if (opened.dev === current.dev && opened.ino === current.ino) fs.unlinkSync(lockPath);
      } catch {
        // A missing or inaccessible lock is retried.
      } finally { fs.closeSync(fd); }
    }
  }
  process.stderr.write(`fast-residue-clean: could not acquire lock ${lockPath}\n`);
  process.exit(1);
}

// ---------- discovery ----------
function classifyGitFile(dir) {
  const txt = readTextOrNull(path.join(dir, '.git'));
  if (!txt) return null;
  const m = txt.trim().match(/^gitdir:\s*(\S+)\s*$/);
  if (!m) return null;
  const gitDir = path.resolve(dir, m[1]);
  const parts = gitDir.split(path.sep);
  if (!parts.includes('worktrees')) return null;
  const back = readTextOrNull(path.join(gitDir, 'gitdir'));
  if (!back || !(back.trim() === dir || back.trim() === path.join(dir, '.git'))) return null;
  return gitDir;
}

function discover(root, maxDepth = null) {
  const found = [];
  const scanErrors = [];
  const within = (depth) => maxDepth === null || depth <= maxDepth;
  // Stack of dirs to visit. `.claude` is entered only via its worktrees child.
  // Depth: root is 0, its direct children are 1; `.claude` and `worktrees`
  // each count as a layer.
  const visit = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { if (e.code !== 'ENOENT') scanErrors.push({ path: dir, error: e.code || String(e.message || e) }); return; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (!ent.isDirectory()) continue;
      if (ent.name === '.git' || SKIP_DIRS.has(ent.name) || ent.name.startsWith('.claude-')) continue;
      const childDepth = depth + 1;
      if (!within(childDepth)) continue;
      if (ent.name === '.claude') {
        const wt = path.join(p, 'worktrees');
        if (isDir(wt) && within(childDepth + 1)) visit(wt, childDepth + 1);
        continue;
      }
      // Classify this dir.
      const dotgit = lstatOrNull(path.join(p, '.git'));
      if (dotgit && dotgit.isFile()) {
        const gitDir = classifyGitFile(p);
        if (gitDir) {
          const commondir = readTextOrNull(path.join(gitDir, 'commondir'));
          let mainRepo = null; let commonDir = null;
          if (commondir && commondir.trim()) {
            commonDir = path.resolve(gitDir, commondir.trim());
            mainRepo = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
          }
          if (mainRepo && isDir(mainRepo)) found.push({ path: p, type: 'worktree', gitDir, commonDir, mainRepo });
          else found.push({ path: p, type: 'other', reason: 'unrecognized' });
        } else found.push({ path: p, type: 'other', reason: 'unrecognized' });
      } else if (dotgit && dotgit.isDirectory()) {
        found.push({ path: p, type: 'clone', gitDir: path.join(p, '.git'), commonDir: path.join(p, '.git'), mainRepo: null });
      } else if (isBareRepo(p)) {
        found.push({ path: p, type: 'bare', gitDir: p, commonDir: p, mainRepo: null });
      }
      if (within(childDepth + 1)) visit(p, childDepth);
    }
  };
  visit(root, 0);
  return { found, scanErrors };
}

// ---------- test-temp report (--test-temp-out, list-only) ----------
// Scratch dirs left behind by test runs (mktemp, bats, tmp.* templates) are
// NOT candidates — they are not git repos, so no gate in this tool ever
// deletes them. This collector only reports the ones shallow enough to be a
// per-run residue: depth <= 2 under root (root itself excluded), name
// matching, real directory (symlinks are never followed, like everywhere
// else in this tool), not a candidate, and not inside one. It is reporting
// only: no verdict, no fail-closed semantics, and without the flag it never
// runs. Unreadable dirs are skipped (the report must not gate the run).
const TEST_TEMP_RE = /(^tmp[.-]|^temp[.-]|bats-run-|safe-bats\.|mktemp|-test-.*-[A-Za-z0-9]{6,}$)/i;
function collectTestTemp(root, found, now) {
  const candPaths = new Set(found.map((c) => c.path));
  const out = [];
  const consider = (p, name) => {
    // Fixed preserve list (PM ruling): any path segment with one of these
    // prefixes is never reported as deletable test-temp residue.
    if (p.split(path.sep).some((seg) => seg.startsWith('residue-preserve-') || seg.startsWith('ap-lane') || seg.startsWith('lanewt'))) return;
    if (!TEST_TEMP_RE.test(name)) return;
    if (candPaths.has(p)) return;
    if (found.some((c) => c.path !== p && inside(c.path, p))) return;
    let st;
    try { st = fs.statSync(p); } catch { return; }
    if (!st.isDirectory()) return;
    out.push({ path: p, mtimeMs: st.mtimeMs, idleMin: (now - st.mtimeMs) / 60000, bytes: fastBytes(p) ?? 0 });
  };
  let top;
  try { top = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const ent of top) {
    if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
    const p = path.join(root, ent.name);
    consider(p, ent.name);
    let kids;
    try { kids = fs.readdirSync(p, { withFileTypes: true }); } catch { continue; }
    for (const k of kids) {
      if (k.isSymbolicLink() || !k.isDirectory()) continue;
      consider(path.join(p, k.name), k.name);
    }
  }
  return out;
}

// ---------- generic subtree walk (nested-repo detection / credential scan / idle) ----------
function walkTree(start, { skipNodeModules = false, onError = null } = {}) {
  const files = []; const dirs = []; const links = [];
  const rec = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { if (onError) onError(dir, e); return; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) { links.push(p); continue; }
      if (ent.isDirectory()) {
        if (ent.name === '.git') continue;
        if (skipNodeModules && ent.name === 'node_modules') continue;
        dirs.push(p); rec(p);
      } else if (ent.isFile()) files.push(p);
    }
  };
  rec(start);
  return { files, dirs, links };
}

function hasNestedRepo(candidate) {
  let nested = false;
  const rec = (dir) => {
    if (nested) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return; }
    for (const ent of entries) {
      if (nested) return;
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (!ent.isDirectory()) continue;
      if (ent.name === '.git') continue;
      const g = lstatOrNull(path.join(p, '.git'));
      if (g && (g.isFile() || g.isDirectory() || g.isSymbolicLink())) { nested = true; return; }
      if (isBareRepo(p)) { nested = true; return; }
      rec(p);
    }
  };
  rec(candidate.path);
  return nested;
}

// ---------- git helpers ----------
// Per-run caches: the same repo is asked the same questions many times
// (every keep-reason path re-reads head, the denylist and remote checks both
// ask for the origin). Keyed so one candidate's state never leaks into
// another's. clearLiveCaches() drops all of them right before a pre-delete
// re-check, exactly where the ls-remote cache was already cleared: that
// re-check must see live git state, and the cache must not hide a repo that
// changed between the first pass and the deletion.
const originUrlCache = new Map(); // cwd -> { ok, url? }
const headCache = new Map(); // cand.path -> sha|null
function headSha(cand) {
  if (headCache.has(cand.path)) return headCache.get(cand.path);
  const r = runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], cand.path);
  const sha = r.ok ? r.stdout.trim() : null;
  const out = sha && HEX40.test(sha) ? sha : null;
  headCache.set(cand.path, out);
  return out;
}
function getOriginUrl(cand) {
  const cwd = cand.type === 'worktree' && cand.mainRepo ? cand.mainRepo : cand.path;
  if (originUrlCache.has(cwd)) return originUrlCache.get(cwd);
  const r = runGit(['config', '--get', 'remote.origin.url'], cwd);
  const out = !r.ok ? { ok: false } : (r.stdout.trim() ? { ok: true, url: r.stdout.trim() } : { ok: false });
  originUrlCache.set(cwd, out);
  return out;
}
function isNetworkUrl(u) {
  if (/^https?:\/\//i.test(u) || /^ssh:\/\//i.test(u)) return true;
  // host:path (scp-like), excluding local ./ ../ and absolute paths
  if (u.startsWith('./') || u.startsWith('../') || u.startsWith('/') || u.startsWith('~')) return false;
  return /^[^\s\/:]+:[^\s]+$/.test(u);
}
function isLocalUrl(u) { return !isNetworkUrl(u); }
const resolveRemoteCache = new Map(); // (baseRepo, origin url, remoteDirs key) -> result
function resolveRemote(cand, remoteDirs) {
  const first = getOriginUrl(cand);
  if (!first.ok) return { kind: 'no-origin' };
  const baseRepo0 = cand.type === 'worktree' && cand.mainRepo ? cand.mainRepo : cand.path;
  const key = baseRepo0 + '\u0000' + first.url + '\u0000' + remoteDirs.join('\u0000');
  const hit = resolveRemoteCache.get(key);
  if (hit) return hit;
  let url = first.url;
  let baseRepo = baseRepo0;
  const compute = () => {
    for (let depth = 0; depth < 3; depth++) {
      if (isNetworkUrl(url)) return { kind: 'ok', url };
      const local = url.startsWith('file://') ? new URL(url).pathname : path.resolve(baseRepo, url);
      const realLocal = safeRealpath(local) || local;
      for (const rd of remoteDirs) {
        const realRd = safeRealpath(rd) || rd;
        if (inside(realRd, realLocal)) return { kind: 'ok', url: realLocal };
      }
      const r = runGit(['config', '--get', 'remote.origin.url'], realLocal);
      if (!r.ok) {
        // Distinguish a non-repo / unreadable repo from a repo without origin:
        // both fail closed; non-repo reads as an unknown resolution failure.
        const probe = runGit(['rev-parse', '--git-dir'], realLocal);
        if (!probe.ok) return { kind: 'unknown', check: 'remote-resolution' };
        return { kind: 'no-network-remote' };
      }
      const next = r.stdout.trim();
      if (!next) return { kind: 'no-network-remote' };
      url = next;
      baseRepo = realLocal;
    }
    return { kind: 'no-network-remote' };
  };
  const out = compute();
  resolveRemoteCache.set(key, out);
  return out;
}

const lsRemoteCache = new Map();
// Everything evaluate() may have memoized for the first pass. The pre-delete
// re-check must see live state (a remote that moved, a repo whose HEAD
// changed, an origin that was re-pointed), so every one of these is dropped
// right before it — the ls-remote cache alone was not enough once the other
// reads got cached.
function clearLiveCaches() {
  lsRemoteCache.clear();
  originUrlCache.clear();
  resolveRemoteCache.clear();
  headCache.clear();
  procCache.clear();
  crontabOnceVal = null;
  systemdOnceVal = null;
}
function lsRemote(url) {
  if (lsRemoteCache.has(url)) return lsRemoteCache.get(url);
  const r = runGit(['ls-remote', url], '/', LS_REMOTE_TIMEOUT);
  let res;
  if (!r.ok) res = { ok: false };
  else {
    const shas = new Set();
    for (const line of r.stdout.split('\n')) {
      const m = line.match(/^([0-9a-f]{40})\s+/);
      if (m) shas.add(m[1]);
    }
    res = { ok: true, shas };
  }
  lsRemoteCache.set(url, res);
  return res;
}
function localExistingShas(cand, shas) {
  if (!shas.size) return { ok: true, set: new Set() };
  const input = [...shas].join('\n') + '\n';
  const r = runGit(['cat-file', '--batch-check'], cand.path, GIT_TIMEOUT, input);
  if (!r.ok) return { ok: false };
  const set = new Set();
  for (const line of r.stdout.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] !== 'missing' && HEX40.test(parts[0])) set.add(parts[0]);
  }
  return { ok: true, set };
}
function revListCountZero(cand, tips, bases) {
  const input = [...tips, ...bases.map((s) => '^' + s)].join('\n') + '\n';
  const r = runGit(['rev-list', '--count', '--stdin'], cand.path, GIT_TIMEOUT, input);
  if (!r.ok) return { ok: false };
  const n = Number(r.stdout.trim());
  return { ok: true, zero: Number.isInteger(n) && n === 0 };
}
function forEachRef(cand, patterns) {
  const args = ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)'];
  for (const p of patterns) args.push(p);
  const r = runGit(args, cand.path);
  if (!r.ok) return null;
  const out = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [refname, objectname, type] = line.split('\0');
    if (refname && HEX40.test(objectname || '')) out.push({ refname, sha: objectname, type });
  }
  return out;
}
function collectLogShas(gitDir) {
  const logsRoot = path.join(gitDir, 'logs');
  const shas = [];
  let bad = false;
  const rec = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT') bad = true; return; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) rec(p);
      else if (ent.isFile()) {
        const txt = readTextOrNull(p);
        if (txt === null) { bad = true; continue; }
        for (const line of txt.split('\n')) {
          const fields = line.split(/\s+/);
          for (const f of fields.slice(0, 2)) if (HEX40.test(f) && f !== '0000000000000000000000000000000000000000') shas.push(f);
        }
      }
    }
  };
  rec(logsRoot);
  return bad ? null : shas;
}
function checkRemoteContainment(cand, remote) {
  // Returns { ok:true } | { ok:false, reason }
  const remoteInfo = lsRemote(remote);
  if (!remoteInfo.ok) return { ok: false, reason: 'unknown:ls-remote' };
  const existing = localExistingShas(cand, remoteInfo.shas);
  if (!existing.ok) return { ok: false, reason: 'unknown:object-existence' };
  const remoteExisting = existing.set;
  const head = headSha(cand);
  if (!head) return { ok: false, reason: 'unknown:head' };

  if (cand.type === 'clone') {
    const refs = forEachRef(cand, []);
    if (!refs) return { ok: false, reason: 'unknown:refs' };
    const tips = new Set([head]);
    for (const ref of refs) {
      // Remote-tracking refs are included: a tip the live remote no longer
      // has (branch deleted/reset) must keep the clone, not be skipped.
      if (ref.type !== 'commit' && !remoteInfo.shas.has(ref.sha)) return { ok: false, reason: 'unpushed' };
      tips.add(ref.sha);
    }
    const logShas = collectLogShas(cand.gitDir);
    if (logShas === null) return { ok: false, reason: 'unknown:reflog' };
    for (const s of logShas) tips.add(s);
    const check = revListCountZero(cand, [...tips], [...remoteExisting]);
    if (!check.ok) return { ok: false, reason: 'unknown:reachability' };
    return check.zero ? { ok: true } : { ok: false, reason: 'unpushed' };
  }
  // worktree
  const wtRefs = forEachRef(cand, ['refs/worktree/', 'refs/bisect/']);
  if (!wtRefs) return { ok: false, reason: 'unknown:refs' };
  const tips = new Set([head]);
  for (const ref of wtRefs) tips.add(ref.sha);
  const check = revListCountZero(cand, [...tips], [...remoteExisting]);
  if (!check.ok) return { ok: false, reason: 'unknown:reachability' };
  if (!check.zero) return { ok: false, reason: 'unpushed' };
  const ownLogs = collectLogShas(cand.gitDir);
  if (ownLogs === null) return { ok: false, reason: 'unknown:reflog' };
  const mainRefs = forEachRef({ path: cand.mainRepo }, ['refs/heads', 'refs/tags']);
  if (!mainRefs) return { ok: false, reason: 'unknown:main-refs' };
  const mainBases = new Set(mainRefs.map((r) => r.sha));
  const needing = [...new Set(ownLogs)].filter((s) => !remoteExisting.has(s));
  if (needing.length) {
    const check2 = revListCountZero(cand, needing, [...mainBases]);
    if (!check2.ok) return { ok: false, reason: 'unknown:reachability' };
    if (!check2.zero) return { ok: false, reason: 'unpushed' };
  }
  return { ok: true };
}

// ---------- bare-repo containment (01MB8ZEW) ----------
// A bare repo IS a remote, so the usual "my tips are on my origin" check has
// no referent. Instead every ref it carries is confirmed to exist elsewhere,
// one at a time, before it may be deleted: HEAD, every commit-valued ref,
// every reflog tip, and every FETCH_HEAD/ORIG_HEAD tip must be present in
// (and reachable from) a repository we can actually read, and every
// non-commit ref value (annotated tag objects, ...) must be a ref value of
// that repository. Any step that cannot be judged keeps the repo
// (unknown:<step>); a step that is judged and not covered keeps it as
// unpushed. The ok result carries the refs audit trail and where the
// commits were found.
function readHeadFileTips(gitDir, name) {
  // Leading 40-hex of each line (FETCH_HEAD / ORIG_HEAD format). Missing file
  // is skipped; any other read failure is an error for the caller to keep on.
  let txt;
  try { txt = fs.readFileSync(path.join(gitDir, name), 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, shas: [] };
    return { ok: false };
  }
  const shas = [];
  for (const line of txt.split('\n')) {
    const m = line.match(/^([0-9a-f]{40})/);
    if (m) shas.push(m[1]);
  }
  return { ok: true, shas };
}
function checkBareContainment(cand, remoteDirs) {
  // Returns { ok: true, remote, refs, foundIn } | { ok: false, reason }
  const head = headSha(cand);
  if (!head) return { ok: false, reason: 'unknown:head' };
  // All refs, same format as forEachRef — but a corrupt ref file can leave
  // the exit code 0 with a warning on stderr, so stderr is checked too.
  const r = runGit(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)'], cand.path);
  if (!r.ok || r.stderr.trim() !== '') return { ok: false, reason: 'unknown:refs' };
  const refs = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [refname, objectname, type] = line.split('\0');
    if (refname && HEX40.test(objectname || '')) refs.push({ refname, sha: objectname, type });
  }
  const refAudit = [{ ref: 'HEAD', sha: head }, ...refs.map((x) => ({ ref: x.refname, sha: x.sha }))];
  const tips = new Set([head]);
  const objects = new Set();
  for (const x of refs) {
    if (x.type === 'commit') tips.add(x.sha); else objects.add(x.sha);
  }
  const logShas = collectLogShas(cand.gitDir);
  if (logShas === null) return { ok: false, reason: 'unknown:reflog' };
  for (const s of logShas) tips.add(s);
  for (const name of ['FETCH_HEAD', 'ORIG_HEAD']) {
    const fh = readHeadFileTips(cand.gitDir, name);
    if (!fh.ok) return { ok: false, reason: 'unknown:refs' };
    for (const s of fh.shas) tips.add(s);
  }
  // A tip that names a tag object (FETCH_HEAD, ORIG_HEAD, a reflog) must be
  // found as that object: reachability alone peels it to its commit.
  const typed = runGit(['cat-file', '--batch-check'], cand.path, GIT_TIMEOUT, [...tips].join('\n') + '\n');
  if (!typed.ok) return { ok: false, reason: 'unknown:object-existence' };
  for (const line of typed.stdout.split('\n')) {
    const [sha, type] = line.trim().split(/\s+/);
    if (HEX40.test(sha || '') && type !== 'commit' && type !== 'missing') objects.add(sha);
  }
  const origin = getOriginUrl(cand);
  if (!origin.ok) return { ok: false, reason: 'no-origin' };
  // A local origin is the "main repo" to prove the bare's refs against, and
  // it is tried BEFORE resolveRemote (under --remote-dir the same path would
  // otherwise be taken as the live remote).
  let mainChecked = false;
  if (isLocalUrl(origin.url)) {
    let local;
    try { local = origin.url.startsWith('file://') ? new URL(origin.url).pathname : path.resolve(cand.path, origin.url); }
    catch { return { ok: false, reason: 'unknown:remote-resolution' }; }
    let mainReal;
    try { mainReal = fs.realpathSync(local); }
    catch { return { ok: false, reason: 'unknown:remote-resolution' }; }
    if (inside(cand.path, mainReal)) return { ok: false, reason: 'no-origin' };
    mainChecked = true;
    const mainRefs = forEachRef({ path: mainReal }, []);
    if (mainRefs === null) return { ok: false, reason: 'unknown:main-refs' };
    const mainShas = new Set(mainRefs.map((x) => x.sha));
    const existing = localExistingShas({ path: mainReal }, tips);
    if (!existing.ok) return { ok: false, reason: 'unknown:object-existence' };
    // A tip the main repo does not even have is a judged miss (fall through),
    // not an unknown: only run reachability over the tips it does have.
    const covered = [...tips].every((s) => existing.set.has(s))
      && [...objects].every((s) => mainShas.has(s));
    if (covered) {
      const check = revListCountZero({ path: mainReal }, [...tips], [...mainShas]);
      if (!check.ok) return { ok: false, reason: 'unknown:reachability' };
      if (check.zero) return { ok: true, remote: mainReal, refs: refAudit, foundIn: 'main:' + mainReal };
    }
  }
  const resolved = resolveRemote(cand, remoteDirs);
  if (resolved.kind !== 'ok') {
    if (mainChecked) return { ok: false, reason: 'unpushed' };
    if (resolved.kind === 'no-network-remote') return { ok: false, reason: 'no-network-remote' };
    if (resolved.kind === 'unknown') return { ok: false, reason: 'unknown:' + resolved.check };
    return { ok: false, reason: resolved.kind };
  }
  const remote = resolved.url;
  const remoteInfo = lsRemote(remote);
  if (!remoteInfo.ok) return { ok: false, reason: 'unknown:ls-remote' };
  const existing = localExistingShas(cand, remoteInfo.shas);
  if (!existing.ok) return { ok: false, reason: 'unknown:object-existence' };
  const check = revListCountZero(cand, [...tips], [...existing.set]);
  if (!check.ok) return { ok: false, reason: 'unknown:reachability' };
  if (!check.zero) return { ok: false, reason: 'unpushed' };
  for (const s of objects) if (!remoteInfo.shas.has(s)) return { ok: false, reason: 'unpushed' };
  return { ok: true, remote, refs: refAudit, foundIn: 'remote:' + remote };
}
// The refs audit trail for a deletion: every ref the repository carries.
function cloneRefAudit(cand, head) {
  const out = [{ ref: 'HEAD', sha: head }];
  const all = forEachRef(cand, []);
  if (all) for (const x of all) out.push({ ref: x.refname, sha: x.sha });
  return out;
}
function worktreeRefAudit(cand, head) {
  const out = [{ ref: 'HEAD', sha: head }];
  const r = runGit(['symbolic-ref', 'HEAD'], cand.path);
  if (r.ok && r.stdout.trim()) out.push({ ref: r.stdout.trim(), sha: head });
  return out;
}
// user:pass@ inside a remote url never reaches an audit file or list-out.
function stripCred(s) {
  return s ? String(s).replace(/(:\/\/)[^\/@\s]*@/, '$1') : s;
}

function parseConfigZ(stdout) {
  const entries = [];
  for (const chunk of stdout.split('\0')) {
    if (!chunk) continue;
    const nl = chunk.indexOf('\n');
    if (nl === -1) entries.push({ key: chunk.toLowerCase(), value: '' });
    else entries.push({ key: chunk.slice(0, nl).toLowerCase(), value: chunk.slice(nl + 1) });
  }
  return entries;
}
function checkConfig(cand) {
  const files = [];
  const r = runGit(['config', '--local', '--list', '-z'], cand.path);
  if (!r.ok) return { ok: false, reason: 'unknown:config' };
  files.push(r.stdout);
  const wtConfig = path.join(cand.gitDir, 'config.worktree');
  if (isFile(wtConfig)) {
    const r2 = runGit(['config', '--local', '--file', wtConfig, '--list', '-z'], cand.path);
    if (!r2.ok) return { ok: false, reason: 'unknown:config' };
    files.push(r2.stdout);
  }
  for (const text of files) {
    for (const { key, value } of parseConfigZ(text)) {
      if (key.startsWith('filter.') || key.startsWith('include') || key.startsWith('url.') ||
          key === 'core.sshcommand' || key === 'core.worktree') return { ok: false, reason: 'dangerous-config' };
      if (key === 'core.fsmonitor' && value.trim().toLowerCase() !== 'false') return { ok: false, reason: 'dangerous-config' };
    }
  }
  return { ok: true };
}

function checkClean(cand) {
  // A bare repo has no work tree and no index: nothing can be dirty or
  // untracked, and git status refuses to run outside a work tree (rc 128).
  if (cand.type === 'bare') return { ok: true };
  // Two passes: pass 1 omits --ignored and collapses untracked directories
  // (-uall would expand every untracked file, and --ignored=matching walks
  // every ignored file — together minutes on million-file trees, for a
  // verdict that pass 1 alone already decides whenever anything is dirty).
  // Pass 2 runs only when pass 1 is clean, with the original flags, so the
  // ignored-files verdict is unchanged.
  const r = runGit(['status', '--porcelain=v1', '-z', '--ignore-submodules=none'], cand.path);
  if (!r.ok) return { ok: false, reason: 'unknown:status' };
  if (r.stdout) return { ok: false, reason: 'dirty' };
  const ignored = runGit(['status', '--porcelain=v1', '-z', '-uall', '--ignored=matching', '--ignore-submodules=none'], cand.path);
  if (!ignored.ok) return { ok: false, reason: 'unknown:status' };
  const parts = ignored.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const p = entry.slice(3);
    if (/[RC]/.test(xy)) i++; // rename/copy: next segment is the source path
    if (xy === '!!') {
      const comps = p.split('/');
      if (!comps.includes('node_modules') && !comps.includes('target') && !comps.includes('__pycache__')) {
        return { ok: false, reason: 'ignored-files' };
      }
    } else {
      return { ok: false, reason: 'dirty' };
    }
  }
  const lf = runGit(['ls-files', '-v'], cand.path);
  if (!lf.ok) return { ok: false, reason: 'unknown:ls-files' };
  for (const line of lf.stdout.split('\n')) {
    if (!line) continue;
    const flag = line[0];
    if (flag === 'S' || /[a-z]/.test(flag)) return { ok: false, reason: 'index-flag' };
  }
  return { ok: true };
}

function trackedSet(cand) {
  const r = runGit(['ls-files', '-z'], cand.path);
  if (!r.ok) return null;
  return new Set(r.stdout.split('\0').filter(Boolean));
}
function checkCredentials(cand) {
  const tracked = trackedSet(cand);
  if (!tracked) return { ok: false, reason: 'unknown:ls-files' };
  let badScan = false;
  const { files, links } = walkTree(cand.path, { onError: () => { badScan = true; } });
  if (badScan) return { ok: false, reason: 'unknown:credential-scan' };
  for (const f of [...files, ...links]) {
    const base = path.basename(f);
    if (!CRED_RE.test(base)) continue;
    const rel = path.relative(cand.path, f).split(path.sep).join('/');
    if (!tracked.has(rel)) return { ok: false, reason: `credential:${rel}` };
  }
  return { ok: true };
}

function checkStateFiles(cand) {
  const dirs = cand.type === 'worktree' && cand.commonDir && cand.commonDir !== cand.gitDir ? [cand.gitDir, cand.commonDir] : [cand.gitDir];
  for (const d of dirs) for (const name of STATE_FILES) {
    if (lstatOrNull(path.join(d, name))) return { ok: false, reason: 'in-progress' };
  }
  return { ok: true };
}
function checkLocked(cand) {
  if (cand.type === 'worktree') {
    if (lstatOrNull(path.join(cand.gitDir, 'locked'))) return { ok: false, reason: 'locked' };
    return { ok: true };
  }
  const wtDir = path.join(cand.gitDir, 'worktrees');
  if (isDir(wtDir)) {
    try { if (fs.readdirSync(wtDir).length > 0) return { ok: false, reason: 'has-worktrees' }; }
    catch (e) { if (e.code !== 'ENOENT') return { ok: false, reason: 'unknown:worktrees' }; }
  }
  return { ok: true };
}

function checkPathSafety(cand) {
  let real;
  try { real = fs.realpathSync(cand.path); } catch { return { ok: false, reason: 'unknown:path' }; }
  if (real !== cand.path) return { ok: false, reason: 'symlink-path' };
  let st;
  try { st = fs.statSync(cand.path); } catch { return { ok: false, reason: 'unknown:path' }; }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { ok: false, reason: 'not-owner' };
  const parent = path.dirname(cand.path);
  try {
    const pst = fs.statSync(parent);
    if (pst.dev !== st.dev) return { ok: false, reason: 'mount-point' };
  } catch { return { ok: false, reason: 'unknown:path' }; }
  return { ok: true };
}
function checkDenylist(cand, list) {
  const nameHit = (s) => list.names.some((re) => re.test(s));
  if (nameHit(cand.path) || path.basename(cand.path) === 'fleet-co') return { ok: false, reason: 'denylist' };
  if (cand.mainRepo && nameHit(cand.mainRepo)) return { ok: false, reason: 'denylist' };
  const origin = getOriginUrl(cand);
  if (origin.ok && nameHit(origin.url)) return { ok: false, reason: 'denylist' };
  return { ok: true };
}

// ---------- proc readers (FRC_PROC_ROOT / FRC_PROC_UIDS are test seams) ----------
// Tests point FRC_PROC_ROOT at a fixture dir of fake <pid> entries and
// FRC_PROC_UIDS (JSON: pid-string -> uid) to mark fixture pids as another
// user (the fixture dirs' real statSync uid is the test user). With neither
// set the behavior is exactly the original: /proc and statSync().uid.
function procRoot() { return process.env.FRC_PROC_ROOT || '/proc'; }
// Can the pid list be trusted as complete? On a real /proc, pid 1 always
// exists; if it is missing, hidepid=2/invisible is hiding other users' pids
// and "no process matched" would be a guess, not an observation. Fixture
// roots (FRC_PROC_ROOT) are built by tests without a pid 1 and are exempt.
function isProcVisibilityOk(pids, isRealProc) {
  if (!isRealProc) return true;
  return pids.includes(1);
}
function procVisibilityRestricted(mountinfo, pids) {
  if (!pids.includes(1) || typeof mountinfo !== 'string') return true;
  const mounts = mountinfo.split('\n').map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[4] === '/proc' && fields.includes('-'));
  if (!mounts.length) return true;
  return mounts.some((fields) => {
    const separator = fields.indexOf('-');
    const options = [fields[5], fields[separator + 3]].filter(Boolean).join(',').split(',');
    return options.includes('hidepid=2') || options.includes('hidepid=invisible');
  });
}
function procPid(pid) { return path.join(procRoot(), String(pid)); }
function procFile(pid, name) { return path.join(procPid(pid), name); }
function uidOf(pid, st) {
  if (process.env.FRC_PROC_UIDS) {
    try { const m = JSON.parse(process.env.FRC_PROC_UIDS); const v = m[String(pid)]; if (v !== undefined && v !== null) return Number(v); }
    catch { /* malformed seam value: fall back to statSync */ }
  }
  return st ? st.uid : null;
}

function commOf(pid) {
  const txt = readTextOrNull(procFile(pid, 'comm'));
  const comm = txt ? txt.trim() : null;
  // The user's service manager is non-dumpable (cwd is /); exempt only that one.
  if (comm === 'systemd' && /\0--user\0/.test(readTextOrNull(procFile(pid, 'cmdline')) || '')) return '(sd-pam)';
  return comm;
}

// Per-run /proc read cache. One run evaluates dozens of candidates, and every
// candidate used to re-read every process's cmdline, stat, cwd/root/exe, fd
// table and maps — the dominant cost of the in-use check. Each entry is
// keyed by pid and re-validated by the inode of /proc/<pid> before any cached
// read is trusted: a dead pid's number gets reused, and a reused pid must
// re-read (消失即失效). A pid whose dir cannot even be stat()d is never
// cached (valid: false) — its reads are the fresh ENOENT/ESRCH skips.
// Cached error outcomes matter as much as cached content: a cached EACCES
// fails closed exactly like a fresh one would.
// Every hit re-verifies (dev, ino) with statSync: a vanished or recycled
// pid must never be judged from its predecessor's cached reads. (An earlier
// 30 s blind-trust TTL was tried and reverted — it was not the bottleneck
// and it weakened the fail-closed in-use check.)
const procCache = new Map(); // pid -> { valid, dev, ino, r: {} }
function procEntry(pid) {
  let e = procCache.get(pid);
  if (e && e.valid) {
    try {
      const st = fs.statSync(procPid(pid));
      if (st.dev === e.dev && st.ino === e.ino) return e;
    } catch { /* pid gone (or unreadable): fall through and re-read */ }
    procCache.delete(pid);
  }
  e = { valid: false, dev: 0, ino: 0, r: {} };
  try {
    const st = fs.statSync(procPid(pid));
    e.valid = true; e.dev = st.dev; e.ino = st.ino;
    // Same call the main flow needs for the uid check: seed it so a fresh
    // entry does not stat the pid dir twice.
    e.r.pidstat = { st };
  } catch { /* unreadable pid dir: reads happen fresh every time */ }
  procCache.set(pid, e);
  return e;
}
// Single-read result shapes (the cached value IS the outcome):
//   read    -> { ok: <value> } | { err: <errno> }
//   link    -> { target: <string> } | { err: <errno> }
//   fdlist  -> { names: <string[]> } | { err: <errno> }
// The errno is what the original inline try/catch branched on, so every
// ENOENT/ESRCH skip, EACCES/EPERM fail-closed and other-code skip behaves
// identically to an uncached read.
function cachedRead(e, key, fn) {
  if (key in e.r) return e.r[key];
  e.r[key] = fn();
  return e.r[key];
}
// Does an unreadable own process count? Not if it has exited meanwhile.
function blocks(pid, e) {
  const stat = cachedRead(e, 'stat', () => readTextOrNull(procFile(pid, 'stat')));
  if (stat === null) return fs.existsSync(procPid(pid));
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  // f[0] = state, f[6] = task flags; PF_EXITING (0x4) means it is tearing down.
  if ('ZX'.includes(f[0]) || (Number(f[6]) & 4)) return false;
  const comm = cachedRead(e, 'comm', () => commOf(pid));
  if (comm && EXEMPT_COMMS.has(comm)) return false;
  if (process.env.FRC_DEBUG) {
    const cmdline = e.r.cmdline && e.r.cmdline.ok ? e.r.cmdline.ok.toString('utf8') : readTextOrNull(procFile(pid, 'cmdline'));
    process.stderr.write(`blocked-by pid=${pid} stat=${stat.slice(0, 80)} cmd=${cmdline}\n`);
  }
  return true;
}

// One crontab listing and one systemd user-unit snapshot per run (per HOME):
// their contents only ever decide whether they mention a given candidate, and
// spawning `crontab -l` plus re-reading every unit file per candidate was pure
// overhead. clearLiveCaches() drops both before a pre-delete re-check so the
// deletion still sees the current state.
let crontabOnceVal = null;
function crontabOnce() {
  if (crontabOnceVal === null) crontabOnceVal = runCmd('crontab', ['-l'], 5000);
  return crontabOnceVal;
}
let systemdOnceVal = null; // { home, units: string[], fail }
function systemdOnce(home) {
  if (systemdOnceVal && systemdOnceVal.home === home) return systemdOnceVal;
  // Ordered entries: { txt } for a readable unit, { fail: true } for an
  // unreadable one, in readdir order. checkInUse walks them in order, so a
  // readable unit mentioning the candidate still wins over a later
  // unreadable unit (the pre-snapshot behaviour).
  const units = [];
  const sysDir = path.join(home, '.config', 'systemd', 'user');
  if (isDir(sysDir)) {
    let entries;
    try { entries = fs.readdirSync(sysDir, { withFileTypes: true }); }
    catch (e) { if (e.code !== 'ENOENT') units.push({ fail: true }); entries = []; }
    for (const ent of entries) {
      if (!ent.isFile() && !ent.isSymbolicLink()) continue;
      let txt;
      if (ent.isSymbolicLink()) {
        let target;
        try { target = fs.readlinkSync(path.join(sysDir, ent.name)); }
        catch (e) { if (e.code === 'ENOENT') continue; units.push({ fail: true }); continue; }
        // A symlinked unit still references the path via its target file;
        // an unreadable/missing target fails closed.
        const targetPath = path.isAbsolute(target) ? target : path.resolve(sysDir, target);
        txt = readTextOrNull(targetPath);
        if (txt === null) { units.push({ fail: true }); continue; }
      } else {
        txt = readTextOrNull(path.join(sysDir, ent.name));
        if (txt === null) { units.push({ fail: true }); continue; }
      }
      units.push({ txt });
    }
  }
  systemdOnceVal = { home, units };
  return systemdOnceVal;
}

function checkInUse(cand) {
  let lenient = null; // decided once per call, only when a foreign process is unreadable
  let pids = [];
  try { pids = fs.readdirSync(procRoot()).filter((n) => /^\d+$/.test(n)).map(Number); }
  catch { return { ok: false, reason: 'unknown:proc' }; }
  // hidepid: a real /proc listing without pid 1 cannot be trusted (see
  // isProcVisibilityOk). Fail closed rather than delete on a partial list.
  // The listing itself is always fresh (a new process must be seen); only the
  // per-pid reads below are cached.
  if (!isProcVisibilityOk(pids, procRoot() === '/proc')) return { ok: false, reason: 'unknown:proc' };
  if (procRoot() === '/proc' && procVisibilityRestricted(readTextOrNull('/proc/self/mountinfo'), pids)) return { ok: false, reason: 'unknown:proc' };
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  // Sibling --jobs shards (and the git subprocesses they spawn inside
  // candidates) must not count as "in use" for each other: a shard's own
  // git status inside candidate A would otherwise keep A forever. Collect
  // shard pids first from their cmdlines, then skip them and their children.
  const shardPids = new Set();
  if (parentPids.size) {
    // Verified children only: a pid whose parent is this run's parent
    // process and whose cmdline is this script's shard mode. An arbitrary
    // process that merely mentions --evaluate-only is never exempted.
    for (const pid of pids) {
      if (pid === process.pid || parentPids.has(pid)) continue;
      const e0 = procEntry(pid);
      const stat0 = cachedRead(e0, 'stat', () => readTextOrNull(procFile(pid, 'stat')));
      const ppid0 = stat0 ? Number(stat0.slice(stat0.lastIndexOf(')') + 2).split(' ')[1]) : null;
      if (ppid0 === null || !parentPids.has(ppid0)) continue;
      const cmd0 = cachedRead(e0, 'cmdline', () => {
        try { return { ok: fs.readFileSync(procFile(pid, 'cmdline')) }; }
        catch (err) { return { err: err.code }; }
      });
      if (!cmd0.err && cmd0.ok.toString('utf8').includes('--evaluate-only')) shardPids.add(pid);
    }
  }
  for (const pid of pids) {
    if (pid === process.pid || parentPids.has(pid) || shardPids.has(pid)) continue;
    const e = procEntry(pid);
    // cmdline check (any user)
    const cmd = cachedRead(e, 'cmdline', () => {
      try { return { ok: fs.readFileSync(procFile(pid, 'cmdline')) }; }
      catch (err) { return { err: err.code }; }
    });
    if (cmd.err) {
      if (cmd.err === 'ENOENT' || cmd.err === 'ESRCH') continue;
      if (cmd.err === 'EACCES' || cmd.err === 'EPERM') return { ok: false, reason: 'unknown:in-use-proc' };
      continue;
    }
    const cmdBytes = cmd.ok;
    // A zombie holds no cwd, fd or mapping (its fd dir reads as EACCES).
    const stat = cachedRead(e, 'stat', () => readTextOrNull(procFile(pid, 'stat')));
    if (stat && stat.slice(stat.lastIndexOf(')') + 2)[0] === 'Z') continue;
    if (shardPids.size) {
      const ppid = stat ? Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) : null;
      if (ppid !== null && shardPids.has(ppid)) continue;
    }
    const cmdText = cmdBytes.toString('utf8');
    if (containsPathFollowed(cmdText, cand.path)) return { ok: false, reason: 'in-use' };
    if (uid === null) continue;
    const stRes = cachedRead(e, 'pidstat', () => {
      try { return { st: fs.statSync(procPid(pid)) }; }
      catch (err) { return { err: err.code }; }
    });
    let st = stRes.st || null;
    if (stRes.err) { if (stRes.err === 'ENOENT' || stRes.err === 'ESRCH') continue; if (stRes.err === 'EACCES' || stRes.err === 'EPERM') { /* fall through to comm check */ } else continue; }
    const unreadable = (code) => code === 'EACCES' || code === 'EPERM';
    // 'inuse' | 'unreadable' | null — the same classification the original
    // inline probeLink produced, now from cached readlink outcomes.
    const probeLink = (name) => {
      const r = cachedRead(e, 'link:' + name, () => {
        try { return { target: fs.readlinkSync(procFile(pid, name)) }; }
        catch (err) { return { err: err.code }; }
      });
      if (r.err) {
        if (r.err === 'ENOENT' || r.err === 'ESRCH') return null;
        if (unreadable(r.err)) return 'unreadable';
        return null;
      }
      return inside(cand.path, r.target) ? 'inuse' : null;
    };
    if (st && uidOf(pid, st) !== uid) {
      // null = carry on (--skip-unreadable-foreign-procs-under), otherwise fail closed.
      const unknownForeign = () => {
        if (lenient === null) lenient = foreignSkipEligible(cand, foreignProcs.under, foreignProcs.minIdleMin);
        if (!lenient) return { ok: false, reason: 'unknown:in-use-proc' };
        foreignProcs.skipped.add(pid);
        return null;
      };
      // Other user's process: its cwd, root, exe, open fds and mappings can
      // all sit inside the candidate, so probe all of them. Exempt only init
      // itself (pid 1) and kernel threads (ppid 2 with no userspace cmdline,
      // which cannot hold userspace paths). A ppid-1 (init-supervised)
      // process is probed like any other. A readable probe inside the
      // candidate is in-use; any unreadable probe (EACCES/EPERM) fails the
      // whole run closed — an other-user process we cannot inspect may be
      // holding the path, and guessing "fine" is what loses data.
      const ppid = stat ? Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) : null;
      if (pid === 1 || (ppid === 2 && cmdBytes.length === 0)) continue;
      for (const name of ['cwd', 'root', 'exe']) {
        const res = probeLink(name);
        if (res === 'inuse') return { ok: false, reason: 'in-use' };
        if (res === 'unreadable') { const u = unknownForeign(); if (u) return u; }
      }
      // fd/*
      const fdRes = cachedRead(e, 'fdlist', () => {
        try { return { names: fs.readdirSync(path.join(procPid(pid), 'fd')) }; }
        catch (err) { return { err: err.code }; }
      });
      let fdEntries = null;
      if (fdRes.err) {
        if (fdRes.err === 'ENOENT' || fdRes.err === 'ESRCH') { /* no fd dir */ }
        else if (unreadable(fdRes.err)) { const u = unknownForeign(); if (u) return u; }
        else continue;
      } else fdEntries = fdRes.names;
      if (fdEntries) {
        for (const fd of fdEntries) {
          const tr = cachedRead(e, 'fd:' + fd, () => {
            try { return { target: fs.readlinkSync(path.join(procPid(pid), 'fd', fd)) }; }
            catch (err) { return { err: err.code }; }
          });
          if (tr.err) {
            if (tr.err === 'ENOENT' || tr.err === 'ESRCH') continue;
            if (unreadable(tr.err)) { const u = unknownForeign(); if (u) return u; }
          } else if (inside(cand.path, tr.target)) return { ok: false, reason: 'in-use' };
        }
      }
      // maps
      const mapsRes = cachedRead(e, 'maps', () => {
        try { return { text: fs.readFileSync(path.join(procPid(pid), 'maps'), 'utf8') }; }
        catch (err) { return { err: err.code }; }
      });
      if (mapsRes.err) {
        if (mapsRes.err === 'ENOENT' || mapsRes.err === 'ESRCH') { /* no maps */ }
        else if (unreadable(mapsRes.err)) { const u = unknownForeign(); if (u) return u; }
      } else if (containsPathFollowed(mapsRes.text, cand.path)) return { ok: false, reason: 'in-use' };
      continue;
    }
    for (const name of ['cwd', 'root', 'exe']) {
      const res = probeLink(name);
      if (res === 'inuse') return { ok: false, reason: 'in-use' };
      if (res === 'unreadable') {
        if (blocks(pid, e)) return { ok: false, reason: 'unknown:in-use-proc' };
      }
    }
    // fd/*
    const fdRes2 = cachedRead(e, 'fdlist', () => {
      try { return { names: fs.readdirSync(path.join(procPid(pid), 'fd')) }; }
      catch (err) { return { err: err.code }; }
    });
    let fdEntries2 = null;
    if (fdRes2.err) {
      if (fdRes2.err === 'ENOENT' || fdRes2.err === 'ESRCH') continue;
      if (unreadable(fdRes2.err)) { if (blocks(pid, e)) return { ok: false, reason: 'unknown:in-use-proc' }; }
    } else fdEntries2 = fdRes2.names;
    if (fdEntries2) {
      for (const fd of fdEntries2) {
        const tr = cachedRead(e, 'fd:' + fd, () => {
          try { return { target: fs.readlinkSync(path.join(procPid(pid), 'fd', fd)) }; }
          catch (err) { return { err: err.code }; }
        });
        if (tr.err) {
          if (tr.err === 'ENOENT' || tr.err === 'ESRCH') continue;
          if (unreadable(tr.err)) { if (blocks(pid, e)) return { ok: false, reason: 'unknown:in-use-proc' }; }
        } else if (inside(cand.path, tr.target)) return { ok: false, reason: 'in-use' };
      }
    }
    // maps
    const mapsRes2 = cachedRead(e, 'maps', () => {
      try { return { text: fs.readFileSync(path.join(procPid(pid), 'maps'), 'utf8') }; }
      catch (err) { return { err: err.code }; }
    });
    if (mapsRes2.err) {
      if (mapsRes2.err === 'ENOENT' || mapsRes2.err === 'ESRCH') continue;
      if (unreadable(mapsRes2.err)) { if (blocks(pid, e)) return { ok: false, reason: 'unknown:in-use-proc' }; }
    } else if (containsPathFollowed(mapsRes2.text, cand.path)) return { ok: false, reason: 'in-use' };
  }
  // crontab (one listing per run)
  const ct = crontabOnce();
  if (ct.ok) {
    if (containsPathFollowed(ct.stdout, cand.path)) return { ok: false, reason: 'in-use' };
  } else if (ct.errorCode === 'ENOENT' || /no crontab|no such file or directory/i.test(ct.stderr || '') || /no crontab|no such file or directory/i.test(ct.stdout || '')) {
    // No crontab binary, no crontab for this user, or no cron spool at all:
    // in every case there is no crontab entry that could reference the path.
  } else if (!/no crontab/i.test(ct.stderr || '') && !/no crontab/i.test(ct.stdout || '')) {
    return { ok: false, reason: 'unknown:crontab' };
  }
  // systemd user units (one snapshot per run, per HOME)
  if (process.env.HOME) {
    const snap = systemdOnce(process.env.HOME);
    for (const unit of snap.units) {
      if (unit.fail) return { ok: false, reason: 'unknown:systemd' };
      if (containsPathFollowed(unit.txt, cand.path)) return { ok: false, reason: 'in-use' };
    }
  }
  return { ok: true };
}

function checkIdle(cand, minIdleMin) {
  let maxMtime = 0; let bad = false;
  const touch = (p) => {
    try { const st = fs.statSync(p); if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs; }
    catch (e) { if (e.code !== 'ENOENT') bad = true; }
  };
  const { files, dirs } = walkTree(cand.path, { skipNodeModules: true, onError: () => { bad = true; } });
  for (const d of [cand.path, ...dirs]) touch(d);
  for (const f of files) touch(f);
  touch(path.join(cand.gitDir, 'HEAD'));
  touch(path.join(cand.gitDir, 'index'));
  touch(path.join(cand.gitDir, 'logs', 'HEAD'));
  touch(path.join(cand.gitDir, 'FETCH_HEAD'));
  touch(cand.gitDir);
  if (bad) return { ok: false, reason: 'unknown:idle' };
  if (Date.now() - maxMtime < minIdleMin * 60000) return { ok: false, reason: 'not-idle' };
  return { ok: true };
}

// The 01MB2KGM scope rule, shared with residue-scan.js: the candidate sits
// strictly under one of the dirs and nobody wrote it for minIdleMin.
function foreignSkipEligible(cand, under, minIdleMin) {
  return under.some((d) => d !== cand.path && inside(d, cand.path)) && checkIdle(cand, minIdleMin).ok;
}

// ---------- borrow / referenced scan (global, one pass over roots) ----------
const BORROW_RESCAN_MS = 10 * 60 * 1000;
function collectBorrowAndRefs(roots, candidates) {
  const startedAt = Date.now();
  const scanErrors = [];
  const alternates = []; // {borrower, targetReal}
  const refs = []; // {source, target}
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) {
      // A root we cannot list hides everything under it, even if it vanished mid-run.
      const isRoot = roots.includes(dir);
      if (isRoot || e.code !== 'ENOENT') scanErrors.push({ path: dir, error: e.code || String(e.message || e), ...(isRoot ? { global: true } : {}) });
      return;
    }
    // alternates for this dir (bare: objects/, clone: .git/objects/).
    // Probing is gated on the entries we already read: a dir that has no
    // `objects` and no `.git` entry (as a dir or symlink) cannot hold an
    // alternates file, so the lstat+read happen only where one is possible.
    // Everything else about the probe is unchanged: symlinks are read through,
    // a present-but-unreadable file fails the run closed, and missing is the
    // only silent skip.
    let hasObjects = false; let hasGit = false;
    for (const ent of entries) {
      if (ent.name === 'objects' && (ent.isDirectory() || ent.isSymbolicLink())) hasObjects = true;
      else if (ent.name === '.git' && (ent.isDirectory() || ent.isSymbolicLink())) hasGit = true;
      if (hasObjects && hasGit) break;
    }
    const altLocations = [];
    if (hasObjects) altLocations.push({ file: path.join(dir, 'objects', 'info', 'alternates'), base: path.join(dir, 'objects') });
    if (hasGit) altLocations.push({ file: path.join(dir, '.git', 'objects', 'info', 'alternates'), base: path.join(dir, '.git', 'objects') });
    for (const { file: altFile, base: objectsDir } of altLocations) {
      // An alternates file may be a symlink, which lstat().isFile() reports
      // false for — never gate on the entry type. Gate only on existence
      // (lstat null = truly missing, the only skip); otherwise read through
      // the link. Any read failure (missing target, EACCES, EISDIR, ...)
      // fails the run closed.
      if (lstatOrNull(altFile) === null) continue;
      const txt = readTextOrNull(altFile);
      if (txt === null) { scanErrors.push({ path: altFile, error: 'unreadable', global: true }); continue; }
      for (const line of txt.split('\n')) {
        const t = line.trim(); if (!t) continue;
        const resolved = path.resolve(objectsDir, t);
        let real = resolved;
        try { real = fs.realpathSync(resolved); }
        catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') { scanErrors.push({ path: altFile, error: 'alternate-unresolvable', global: true }); continue; } }
        alternates.push({ borrower: dir, targetReal: real });
      }
    }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        let target;
        try { target = fs.readlinkSync(p); }
        catch (e) { if (e.code !== 'ENOENT') scanErrors.push({ path: p, error: e.code }); continue; }
        refs.push({ source: p, target: path.isAbsolute(target) ? target : path.resolve(dir, target) });
        continue;
      }
      if (!ent.isDirectory()) {
        if (ent.name === '.git') {
          const txt = readTextOrNull(p);
          const m = txt ? txt.trim().match(/^gitdir:\s*(\S+)\s*$/) : null;
          if (m) refs.push({ source: p, target: path.resolve(dir, m[1]) });
        }
        continue;
      }
      // Borrower scan must see every directory, including ones discovery
      // skips (node_modules, .codex, ...): a repo hiding there can still
      // borrow objects from a candidate. Symlinks are recorded, never followed.
      if (ent.name === '.git') continue;
      visit(p);
    }
  };
  for (const r of roots) {
    if (!isDir(r)) { scanErrors.push({ path: r, error: 'ENOENT', global: true }); continue; }
    visit(r);
  }
  // commondir references from discovered candidates' gitDirs
  for (const cand of candidates) {
    if (!cand.gitDir) continue;
    const cd = readTextOrNull(path.join(cand.gitDir, 'commondir'));
    if (cd && cd.trim()) refs.push({ source: path.join(cand.gitDir, 'commondir'), target: path.resolve(cand.gitDir, cd.trim()) });
  }
  return { alternates, refs, scanErrors, durationMs: Date.now() - startedAt };
}
// A directory that cannot be read keeps only the candidates it overlaps (it is
// inside the candidate, or the candidate is inside it); everything else is still
// judged. Errors marked `global` keep the whole run: an alternates file we cannot
// read names an unknown victim, and a missing or unreadable root hides all of it.
function scanErrorFor(cand, scanErrors) {
  return scanErrors.find((e) => e.global || inside(cand.path, e.path) || inside(e.path, cand.path)) || null;
}
function checkBorrowed(cand, borrowScan) {
  for (const a of borrowScan.alternates) {
    if (inside(cand.path, a.targetReal) && !inside(cand.path, a.borrower)) return { ok: false, reason: 'borrowed' };
  }
  for (const ref of borrowScan.refs) {
    if (!inside(cand.path, ref.source) && inside(cand.path, ref.target)) return { ok: false, reason: 'referenced' };
  }
  return { ok: true };
}

// ---------- evaluate one candidate ----------
// The protected-list judgement (01MB8ZEW), as one gate: path-entry hits on the
// candidate or its main repo, then a protected directory inside the candidate.
// Name hits are not here — they stay denylist keeps (checkDenylist).
function protectedKeep(cand, list) {
  const hit = protectedHit(cand.path, list);
  if (hit !== null && hit !== 'name') return { verdict: 'keep', reason: 'protected:' + hit, head: null, remote: null };
  if (cand.mainRepo) {
    const mhit = protectedHit(cand.mainRepo, list);
    if (mhit !== null && mhit !== 'name') return { verdict: 'keep', reason: 'protected:' + mhit, head: null, remote: null };
  }
  const insideProt = containsProtected(cand.path, list);
  if (insideProt !== null) return { verdict: 'keep', reason: 'protected-inside:' + insideProt, head: null, remote: null };
  return null;
}

function evaluate(cand, ctx) {
  const keep = (reason) => ({ verdict: 'keep', reason });
  if (cand.type === 'other') return { ...keep(cand.reason || 'unrecognized'), head: null, remote: null };
  // Judged BEFORE path safety, so a symlinked root that resolves into a
  // protected directory is still blocked (path safety would call it a
  // symlink-path) and a protected-looking link name is blocked too.
  const prot = protectedKeep(cand, ctx.list);
  if (prot) return prot;
  // A bare repo nested inside another candidate is kept: the outer candidate
  // is what is being judged and the inner bare is part of it (salvaged data),
  // so it must not be removed while the outer stays.
  if (cand.type === 'bare') {
    const parent = (ctx.candidates || []).find((o) => o !== cand && o.path !== cand.path && inside(o.path, cand.path));
    if (parent) return { ...keep('nested-inside'), head: null, remote: null };
  }
  let r;
  r = checkPathSafety(cand); if (!r.ok) return { ...keep(r.reason), head: null, remote: null };
  r = checkDenylist(cand, ctx.list); if (!r.ok) return { ...keep(r.reason), head: null, remote: null };
  try { if (hasNestedRepo(cand)) return { ...keep('nested-repo'), head: null, remote: null }; }
  catch (e) { return { ...keep('unknown:nested-scan'), head: null, remote: null }; }
  r = checkLocked(cand); if (!r.ok) return { ...keep(r.reason), head: null, remote: null };
  r = checkStateFiles(cand); if (!r.ok) return { ...keep(r.reason), head: null, remote: null };
  r = checkConfig(cand); if (!r.ok) return { ...keep(r.reason), head: null, remote: null };
  r = checkClean(cand); if (!r.ok) return { ...keep(r.reason), head: null, remote: null };
  r = checkCredentials(cand); if (!r.ok) return { ...keep(r.reason), head: null, remote: null };
  // remote (9): a bare repo proves its refs individually (checkBareContainment)
  // — it is a remote itself, but the commits it holds must still be shown to
  // exist elsewhere before it may be deleted.
  let remote = null;
  let refs = null;
  let foundIn = null;
  if (cand.type !== 'bare') {
    const resolved = resolveRemote(cand, ctx.remoteDirs);
    if (resolved.kind === 'no-origin') return { ...keep('no-origin'), head: headSha(cand), remote: null };
    if (resolved.kind === 'no-network-remote') return { ...keep('no-network-remote'), head: headSha(cand), remote: null };
    if (resolved.kind === 'unknown') return { ...keep('unknown:' + resolved.check), head: headSha(cand), remote: null };
    r = checkRemoteContainment(cand, resolved.url);
    if (!r.ok) return { ...keep(r.reason), head: headSha(cand), remote: resolved.url };
    remote = resolved.url;
    refs = cand.type === 'clone' ? cloneRefAudit(cand, headSha(cand)) : worktreeRefAudit(cand, headSha(cand));
    foundIn = 'remote:' + remote;
  } else {
    const bare = checkBareContainment(cand, ctx.remoteDirs);
    if (!bare.ok) return { ...keep(bare.reason), head: headSha(cand), remote: null };
    remote = bare.remote;
    refs = bare.refs;
    foundIn = bare.foundIn;
  }
  r = checkInUse(cand); if (!r.ok) return { ...keep(r.reason), head: headSha(cand), remote };
  r = checkBorrowed(cand, ctx.borrowScan); if (!r.ok) return { ...keep(r.reason), head: headSha(cand), remote };
  r = checkIdle(cand, ctx.minIdleMin); if (!r.ok) return { ...keep(r.reason), head: headSha(cand), remote };
  return {
    verdict: 'delete', reason: 'eligible', head: headSha(cand), remote, refs, foundIn,
    why: `all ${refs.length} ref(s) reachable from ${stripCred(foundIn)}; no protected path, no process, no borrower, idle >= ${ctx.minIdleMin} min`,
  };
}

function appendJsonl(file, obj) {
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

// ---------- parallel evaluation (--jobs) ----------
// Discovery and the borrow scan run once in the parent; only evaluate()
// is sharded across child processes of this same script. Each shard
// re-reads the same candidate/borrow JSON and writes one results JSONL
// (plus a trailing summary record). Fail-closed semantics are per
// candidate, so sharding cannot change a verdict; a shard that exits
// non-zero or writes no output fails the whole run before anything is
// deleted (the delete phase re-evaluates sequentially anyway).
function evaluateOnly(candFile, borrowFile, outFile) {
  // A shard is still a deleter's mouth: without the list it must fail the
  // whole run, not evaluate unprotected.
  const protList = loadProtectedList();
  if (!protList.ok) {
    process.stderr.write('fast-residue-clean: protected list unreadable, nothing deleted: ' + protList.error + '\n');
    process.exit(1);
  }
  const cands = JSON.parse(fs.readFileSync(candFile, 'utf8'));
  const borrowScan = JSON.parse(fs.readFileSync(borrowFile, 'utf8'));
  const ctx = { remoteDirs: [], minIdleMin: 120, borrowScan, list: protList };
  // minIdleMin/remoteDirs travel inside the candidate file's envelope.
  if (cands.envelope) { ctx.minIdleMin = cands.envelope.minIdleMin; ctx.remoteDirs = cands.envelope.remoteDirs; if (Array.isArray(cands.envelope.skipUnder)) foreignProcs.under = cands.envelope.skipUnder; if (Number.isInteger(cands.envelope.parentPid)) parentPids.add(cands.envelope.parentPid); }
  const list = cands.list || cands;
  const lines = [];
  for (const cand of list) {
    const ev = evaluate(cand, ctx);
    lines.push(JSON.stringify({ ...cand, ...ev }));
  }
  lines.push(JSON.stringify({ __summary: true, skippedPids: [...foreignProcs.skipped] }));
  fs.writeFileSync(outFile, lines.join('\n') + '\n');
}
function runShards(cands, ctx, jobs) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-shards-'));
    try {
      const borrowFile = path.join(dir, 'borrow.json');
      fs.writeFileSync(borrowFile, JSON.stringify(ctx.borrowScan));
      const n = Math.min(jobs, cands.length);
      const chunks = Array.from({ length: n }, () => []);
      cands.forEach((c, i) => chunks[i % n].push(c));
      const procs = chunks.map((chunk, i) => {
        const candFile = path.join(dir, `cands-${i}.json`);
        const outFile = path.join(dir, `out-${i}.jsonl`);
        fs.writeFileSync(candFile, JSON.stringify({ envelope: { minIdleMin: ctx.minIdleMin, remoteDirs: ctx.remoteDirs, skipUnder: foreignProcs.under, parentPid: process.pid }, list: chunk }));
        const child = spawn(process.execPath, [__filename, '--evaluate-only', candFile, borrowFile, outFile], { stdio: ['ignore', 'inherit', 'inherit'] });
        return { child, outFile, i };
      });
      let settled = 0; const failed = []; let finished = false;
      const finish = () => {
        if (finished) return; finished = true;
        if (failed.length) {
          try { if (!process.env.FRC_KEEP_SHARDS) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
          return reject(new Error(failed.join('; ')));
        }
        const out = [];
        try {
          for (const { outFile } of procs) {
            for (const line of fs.readFileSync(outFile, 'utf8').split('\n')) {
              if (!line) continue;
              const rec = JSON.parse(line);
              if (rec.__summary) { for (const pid of rec.skippedPids || []) foreignProcs.skipped.add(pid); }
              else out.push(rec);
            }
          }
        } catch (e) { return reject(e); }
        try { if (!process.env.FRC_KEEP_SHARDS) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        resolve(out);
      };
      for (const { child, outFile, i } of procs) {
        let shardDone = false;
        const settle = (errMsg) => {
          if (shardDone) return; shardDone = true;
          if (errMsg) {
            failed.push(errMsg);
            for (const p of procs) { try { p.child.kill(); } catch { /* ignore */ } }
          }
          if (++settled === procs.length) finish();
        };
        child.on('error', (e) => settle(`shard ${i}: spawn error ${e.message}`));
        child.on('close', (code) => {
          if (code !== 0) settle(`shard ${i}: exit ${code}`);
          else if (!fs.existsSync(outFile)) settle(`shard ${i}: no output`);
          else settle(null);
        });
      }
    } catch (e) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } reject(e); }
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.evaluateOnly) { evaluateOnly(...opts.evaluateOnly); return; }
  // Fail closed before anything else: without the do-not-touch list nothing
  // may be judged deletable, so this precedes the lock and the scan.
  const protList = loadProtectedList();
  if (!protList.ok) {
    process.stderr.write('fast-residue-clean: protected list unreadable, nothing deleted: ' + protList.error + '\n');
    process.exit(1);
  }
  let releaseLock = () => {};
  try { releaseLock = acquireLock(opts.audit); }
  catch (e) { process.stderr.write(`fast-residue-clean: cannot acquire lock: ${e.message}\n`); process.exit(1); }

  // --only <file>: with --delete, remove nothing outside this reviewed list of paths.
  const only = opts.only ? new Set(fs.readFileSync(opts.only, 'utf8').split('\n').filter(Boolean)) : null;
  const scanErrors = [];
  let rootOk = true;
  try {
    const st = fs.statSync(opts.root);
    if (!st.isDirectory()) rootOk = false;
  } catch { rootOk = false; }
  if (!rootOk) { process.stderr.write(`fast-residue-clean: --root is not a directory: ${opts.root}\n`); releaseLock(); process.exit(1); }

  // Taken before discovery: the stamp must not move past anything this walk could have missed.
  const realStartedAt = Date.now();
  const { found, scanErrors: discoveryErrors } = discover(opts.root, opts.maxDepth);
  scanErrors.push(...discoveryErrors);

  const incremental = opts.sinceStamp !== null;
  let now = realStartedAt;
  if (incremental && process.env.FRC_NOW_MS !== undefined) {
    const parsed = Number(process.env.FRC_NOW_MS);
    if (Number.isFinite(parsed)) now = parsed;
  }
  let prev = now - 3600000;
  if (incremental) {
    const txt = readTextOrNull(opts.sinceStamp);
    if (txt !== null) {
      const n = Number(txt.trim());
      if (Number.isInteger(n) && n > 0) prev = n;
    }
  }
  const DAY_MS = 24 * 3600000;
  const inWindow = (p) => {
    let st;
    try { st = fs.statSync(p); } catch { return false; }
    let born = st.birthtimeMs;
    if (!Number.isFinite(born) || born === 0) born = st.ctimeMs;
    if (!Number.isFinite(born) || born === 0) return false;
    return born > prev - DAY_MS && born <= now - DAY_MS;
  };
  const candidates = incremental ? found.filter((c) => inWindow(c.path)) : found;

  const ctx = { remoteDirs: opts.remoteDirs, minIdleMin: opts.minIdleMin, borrowScan: null, candidates: found, list: protList };
  let borrowScan;
  if (incremental) {
    // Borrower scan is minutes long; incremental mode never runs it.
    borrowScan = { alternates: [], refs: [], scanErrors: [], durationMs: 0 };
  } else {
    borrowScan = collectBorrowAndRefs([opts.root, ...opts.borrowRoots], found);
    scanErrors.push(...borrowScan.scanErrors);
  }
  ctx.borrowScan = borrowScan;

  const results = [];
  const toEvaluate = [];
  const preKept = new Map();
  for (const cand of candidates) {
    // The protected gate outranks scan degradation: a protected path is never
    // deleted, even when the scan could not fully see the tree (for example a
    // symlinked root, which the borrow scan records as a global error).
    if (cand.type !== 'other') {
      const prot = protectedKeep(cand, ctx.list);
      // An unreadable subtree is left to scan-error (it names the blocker);
      // evaluate() still keeps it if the scan did not see it.
      if (prot && prot.reason !== 'protected-inside:unreadable') { preKept.set(cand.path, prot); continue; }
    }
    const err = cand.type !== 'other' ? scanErrorFor(cand, scanErrors) : null;
    if (err) preKept.set(cand.path, { verdict: 'keep', reason: 'scan-error', blockedBy: err.path, head: null, remote: null });
    else toEvaluate.push(cand);
  }
  const evaluated = new Map();
  if (opts.jobs > 1 && toEvaluate.length > 20) {
    let shardResults;
    try {
      shardResults = await runShards(toEvaluate, ctx, opts.jobs);
    } catch (e) {
      process.stderr.write(`fast-residue-clean: parallel evaluation failed: ${e.message}\n`);
      releaseLock(); process.exit(1);
    }
    for (const rec of shardResults) {
      const { path: p, type, verdict, reason, head, remote, blockedBy, ...rest } = rec;
      evaluated.set(p, { verdict, reason, head: head ?? null, remote: remote ?? null, ...(blockedBy ? { blockedBy } : {}) });
      void rest; void type;
    }
  }
  for (const cand of toEvaluate) {
    if (evaluated.has(cand.path)) continue;
    evaluated.set(cand.path, evaluate(cand, ctx));
  }
  for (const cand of candidates) {
    let ev = preKept.get(cand.path) || evaluated.get(cand.path);
    if (incremental && ev.verdict === 'delete') ev = { ...ev, verdict: 'keep', reason: 'borrow-unchecked' };
    results.push({ ...cand, ...ev });
  }

  // bytes for every item (in-process walk; falls back to du on read errors)
  for (const res of results) res.bytes = fastBytes(res.path) ?? 0;

  // Test scratch dir report (list-only; nothing in this run deletes these).
  let testTemp = [];
  if (opts.testTempOut) {
    testTemp = collectTestTemp(opts.root, found, realStartedAt);
    try {
      const lines = testTemp.map((r) => JSON.stringify(r));
      fs.writeFileSync(opts.testTempOut, lines.length ? lines.join('\n') + '\n' : '');
    } catch (e) { process.stderr.write(`fast-residue-clean: cannot write --test-temp-out: ${e.message}\n`); releaseLock(); process.exit(1); }
  }

  if (opts.listOut) {
    try {
      const lines = results.map((r) => JSON.stringify({
        path: r.path, type: r.type, verdict: r.verdict, reason: r.reason,
        head: r.head ?? null, remote: stripCred(r.remote ?? null), bytes: r.bytes,
        ...(r.blockedBy ? { blockedBy: r.blockedBy } : {}),
      }));
      fs.writeFileSync(opts.listOut, lines.length ? lines.join('\n') + '\n' : '');
    } catch (e) { process.stderr.write(`fast-residue-clean: cannot write --list-out: ${e.message}\n`); releaseLock(); process.exit(1); }
  }

  if (incremental) {
    // Success (list-out written, or none requested): advance the stamp
    // atomically via a temp file in the same directory.
    try {
      const tmp = opts.sinceStamp + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, String(now));
      fs.renameSync(tmp, opts.sinceStamp);
    } catch (e) {
      try { fs.unlinkSync(opts.sinceStamp + '.tmp-' + process.pid); } catch { /* ignore */ }
      process.stderr.write(`fast-residue-clean: cannot write --since-stamp: ${e.message}\n`); releaseLock(); process.exit(1);
    }
  }

  const eligible = results.filter((r) => r.verdict === 'delete');
  let deleted = 0; let failed = 0; let freedBytes = 0;

  let auditBlocked = false;
  if (opts.delete && opts.audit) {
    try { const fd = fs.openSync(opts.audit, 'a'); fs.closeSync(fd); }
    catch { auditBlocked = true; }
  }

  // One borrower scan of the real disk takes about 8 minutes; one per item never finishes.
  let fresh = null; let freshAt = 0; let borrowRescans = 0;
  if (opts.delete) {
    for (const res of eligible) {
      if (auditBlocked) break;
      if (only && !only.has(res.path)) continue;
      // Re-scan borrower/reference state before the first deletion, and again
      // whenever the last scan ended over BORROW_RESCAN_MS ago: a new borrower
      // (alternates, symlink, .git, commondir) may appear after the first pass.
      // A scan error keeps the rest of the batch.
      if (!fresh || Date.now() - freshAt > BORROW_RESCAN_MS) {
        fresh = collectBorrowAndRefs([opts.root, ...opts.borrowRoots], found);
        freshAt = Date.now(); borrowRescans++;
        const known = new Set(scanErrors.map((e) => e.path));
        scanErrors.push(...fresh.scanErrors.filter((e) => !known.has(e.path)));
        ctx.borrowScan = fresh;
      }
      if (fresh.scanErrors.some((e) => e.global)) break;
      if (scanErrorFor(res, fresh.scanErrors)) { failed++; continue; }
      // Every gate runs again right before this item is removed. The
      // remote check must be live: drop the first-pass caches (ls-remote
      // and the origin/resolve/head memo) so a remote that moved since the
      // scan is seen fresh.
      clearLiveCaches();
      const again = evaluate(res, ctx);
      if (again.verdict !== 'delete' || again.head !== res.head) { failed++; continue; }
      const bytes = duBytes(res.path);
      if (bytes === null) { failed++; continue; }
      // Audit first: the per-item record must actually be appended before
      // anything is removed. A failed append keeps the item untouched.
      // refs/found_in/why come from THIS re-judgement (again): the audit row
      // must describe the state the deletion actually passed.
      if (opts.audit) {
        try {
          appendJsonl(opts.audit, { ts: new Date().toISOString(), path: res.path, type: res.type, head: res.head, remote: stripCred(res.remote), bytes, why: again.why ?? null, refs: again.refs ?? null, found_in: stripCred(again.foundIn ?? null) });
        } catch { auditBlocked = true; failed++; break; }
      }
      try {
        if (res.type === 'worktree') {
          const r = runGit(['worktree', 'remove', '--', res.path], res.mainRepo, 300000);
          if (!r.ok) throw new Error(r.stderr || `worktree remove exited ${r.status}`);
        } else {
          fs.rmSync(res.path, { recursive: true, force: false });
        }
      } catch { failed++; continue; }
      deleted++; freedBytes += bytes;
    }
  }

  const kept = {};
  for (const r of results) if (r.verdict !== 'delete') kept[r.reason] = (kept[r.reason] || 0) + 1;

  const summary = {
    scanned: results.length,
    eligible: eligible.length,
    deleted,
    failed,
    freedBytes,
    kept,
    scanErrorCount: scanErrors.length,
    scanErrors: scanErrors.slice(0, 50),
    borrowScanMs: borrowScan.durationMs,
    borrowRescans,
    foreignProcsSkipped: foreignProcs.skipped.size,
    testTemp: testTemp.length,
    ...(incremental ? { incremental: true, elapsedMs: Date.now() - realStartedAt } : {}),
  };
  if (opts.delete && opts.audit && !auditBlocked) {
    try { appendJsonl(opts.audit, summary); } catch (e) { process.stderr.write(`fast-residue-clean: audit summary write failed: ${e.message}\n`); }
  }
  process.stdout.write(JSON.stringify(summary) + '\n');
  releaseLock();
  process.exit(0);
}

// Running the script directly is unchanged: main() runs. Requiring it as a
// module (node --test) exposes the helpers below without starting a run.
if (require.main === module) main().catch((e) => { process.stderr.write(`fast-residue-clean: ${e && e.message ? e.message : e}\n`); process.exit(1); });
module.exports = { acquireLock, checkInUse, isProcVisibilityOk, procVisibilityRestricted, fastBytes, procEntry, procCache, clearLiveCaches, foreignSkipEligible, containsPathFollowed };
