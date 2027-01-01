#!/usr/bin/env node
'use strict';

// scripts/lib/runtime-paths.js -- the ONE place that knows where autopilot's runtime directories live and
// how to make them exist safely (BL-0336). Node >= 20.10, built-ins only.
//
//   runsDir(env)            where dispatch run manifests live: $AUTOPILOT_DISPATCH_RUNS_DIR, else a private
//                           $TMPDIR/<name> (not the shared /tmp root), else the RAM-backed chain
//                           $XDG_RUNTIME_DIR/autopilot/<name> → existing /run/user/<uid>/autopilot/<name>
//                           → /dev/shm/autopilot-<uid>/<name> → /tmp/autopilot-<uid>/<name>
//                           (same order as the live dir in hooks/README.md; userRuntimeBase is unchanged).
//                           lstat only, to see whether /run/user/<uid> and /dev/shm already exist.
//   railRunsDir(env,deps)   the runs dir the DISPATCH RAILS actually write to (dispatch-hetero.sh sources
//                           lib/fast-tmp.sh before resolving): $AUTOPILOT_DISPATCH_RUNS_DIR wins; else the
//                           SAME candidate question ensureRailRunsDir asks (_fastCandidateRefusal): no fast
//                           root, or a TMPDIR the user chose — equal to <root>/tmp but without the
//                           AUTOPILOT_FAST_TMPDIR rail marker — answers the plain runsDir and is never
//                           moved; otherwise the fast-disk root (AUTOPILOT_FAST_ROOT, else the first line
//                           of ~/.config/autopilot/fast-root, else /fast/<user>; "off" disables) candidate
//                           <root>/tmp — mkdir -p'd exactly like autopilot_fast_tmp_default — is put
//                           through the SAME private-directory verdict the writer applies to the RESOLVED
//                           RUNS DIRECTORY (ensureRunsDir's target): a refusal of the runs leaf or of the
//                           fast tmp under it degrades the same way the writer degrades, so readers never
//                           point where the writer refuses.
//   ensureRailRunsDir(env)  ensureRunsDir over the rail chain: when the fast candidate is refused,
//                           falls back to a private home location (<home>/.autopilot/dispatch-runs,
//                           then <home>/.autopilot/tmp for TMPDIR) and only then to the plain chain
//                           (fast-root=off's answer), reporting fallback: { from, why }. The
//                           home fallback is judged by ONE usable-directory judgment shared with the
//                           reader (homeCandidateUsable: the private verdict AND whether the directory
//                           can be created at all) — the ownership rules are never loosened; only
//                           worktrees and the sandbox stay on the fast root. ensureRailTmpdir is the
//                           TMPDIR twin.
//                           A TMPDIR the user chose is moved in ONE case only: a parent of it belongs
//                           to another user (the same home-private candidate; runsDir answers the same
//                           for readers). The shell side prints the one fallback line; the JS
//                           functions only carry the facts.
//                           The fast candidate is only fallen back from when the RAIL assigned it:
//                           TMPDIR unset or /tmp, or AUTOPILOT_FAST_TMPDIR — set by fast-tmp.sh and the
//                           broken-TMPDIR pick at assignment time — still names the current TMPDIR.
//                           Equality with <root>/tmp alone does not establish origin.
//   evaluateRunsDir(env)    PURE verdict for that directory (never mkdir, never chmod): { decision, path,
//   evaluateTmpdir(env)     reason, would_create, would_tighten }. decision is 'ok' | 'create' | 'tighten' | 'refuse'.
//   evaluatePrivateDir(p)   the same verdict for any private directory (live dir, ~/.autopilot/**).
//   ensureRunsDir(env)      evaluate, then create / tighten what the verdict asked for, then re-verify.
//   ensureTmpdir(env)       -> { ok, path, reason }. ok:false means the caller must not read or write `path`.
//   ensurePrivateDir(p)
//
// Shell callers use the CLI:  node scripts/lib/runtime-paths.js runs-dir --ensure
//   success: the path on stdout, exit 0.  failure: the reason on stderr, exit 1.
//   Also `tmpdir --ensure`, `rail-runs-dir` (print only; see railRunsDir above), and `runs-dir` / `tmpdir`
//   without --ensure (print the path only).
//
// Trust rules for a PRIVATE directory (a runs dir, a TMPDIR the user chose but did not create yet, anything
// under ~/.autopilot):
//   * Walk from `/` down, lstat every layer. Every existing ancestor must belong to this uid or to root.
//   * An ancestor that someone else can write to (o+w, or g+w with a group that is not our own) is accepted only
//     when root owns it AND it has the sticky bit (/tmp, /dev/shm). A shared system root like that is taken as
//     found and NEVER chmod'ed; only a private subdirectory is made under it.
//   * An ancestor owned by another user is refused even when it is not writable, with owner and path in the reason.
//   * Symlinks: a root-owned link is a system layout (/var -> private/var) and is followed. A link we own is
//     followed only below $HOME and only when its target directory is ours too (nobody else can make a link in
//     our home, and this keeps a user's `~/.autopilot -> /data/autopilot` working). Any other link is refused,
//     and a link as the LEAF is always refused.
//   * Missing layers are made one at a time with mode 0700 and re-checked after creation.
//   * The leaf must be ours. A leaf that is group/other readable but not writable (an old shell `mkdir -p` 0755)
//     is tightened to 0700. A leaf that others could write to is refused and NOT chmod'ed: files may already be in it.
//   * An already-existing TMPDIR is checked, not modified: ours, or root-owned with the sticky bit.
//
// Race: Node has no openat(), so a check and the following mkdir cannot be bound to one directory handle. The
// rules above make that bounded: every ancestor is owned by us or root (or is a root-owned sticky root), so no
// other user can rename or replace a layer between our lstat and our mkdir. The only party who could is root or
// ourselves. Creation re-checks the new layer with lstat and refuses a mismatch.
//
// Tests inject `deps` ({ fs, uid, gid, home }) to simulate other owners without changing uid; the production
// path uses the real fs.

const realFs = require('fs');
const os = require('os');
const path = require('path');

const RUNS_DIR_NAME = 'autopilot-dispatch-runs';
const MAX_LINK_DEPTH = 8;

function defaults(deps) {
  const d = deps || {};
  const getuid = () => (typeof process.getuid === 'function' ? process.getuid() : 0);
  const getgid = () => (typeof process.getgid === 'function' ? process.getgid() : 0);
  return {
    fs: d.fs || realFs,
    path: d.path || path, // tests inject path.win32 to exercise drive-letter roots on any host
    uid: typeof d.uid === 'number' ? d.uid : getuid(),
    gid: typeof d.gid === 'number' ? d.gid : getgid(),
    home: d.home || os.homedir(),
    username: d.username || (() => { try { return os.userInfo().username; } catch (_e) { return ''; } })(),
    // text of /etc/group and /etc/passwd; null = unreadable (tests inject strings or null)
    group: d.etc && 'group' in d.etc ? d.etc.group : readText('/etc/group'),
    passwd: d.etc && 'passwd' in d.etc ? d.etc.passwd : readText('/etc/passwd'),
  };
}

function readText(file) {
  try { return realFs.readFileSync(file, 'utf8'); } catch (_error) { return null; }
}

// Is our primary group a user-private group? Only then does g+w mean "still only us". Private when the group is named after
// the user, or when nobody but the user is listed in it in /etc/group AND no other account has it as its primary group in
// /etc/passwd. Either file unreadable, or no entry for the gid: shared (conservative).
function groupIsPrivate(ctx) {
  if (typeof ctx.group !== 'string' || typeof ctx.passwd !== 'string') return false;
  const line = ctx.group.split('\n').map((l) => l.split(':')).find((f) => f.length >= 3 && Number(f[2]) === ctx.gid);
  if (!line) return false;
  const members = (line[3] || '').split(',').map((m) => m.trim()).filter(Boolean);
  if (members.some((m) => m !== ctx.username)) return false;
  const others = ctx.passwd.split('\n').map((l) => l.split(':')).filter((f) => f.length >= 4 && Number(f[3]) === ctx.gid && f[0] !== ctx.username);
  return others.length === 0;
}

// Per-user base for runtime dirs: $XDG_RUNTIME_DIR/autopilot when set and writable, else /tmp/autopilot-<uid>.
// Never the shared /tmp root itself: the first account to create a fixed /tmp name owns it and locks the others out.
function userRuntimeBase(env = process.env, deps) {
  const ctx = defaults(deps);
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg && ctx.path.isAbsolute(xdg)) {
    try { ctx.fs.accessSync(xdg, realFs.constants.W_OK); return ctx.path.join(xdg, 'autopilot'); } catch (_e) { /* fall through */ }
  }
  return ctx.path.join('/tmp', `autopilot-${ctx.uid}`);
}

function isExistingDir(ctx, target) {
  try { return ctx.fs.lstatSync(target).isDirectory(); } catch (_error) { return false; }
}

// $AUTOPILOT_DISPATCH_RUNS_DIR; else a TMPDIR the user set to something private (not the shared /tmp root);
// else the RAM-backed chain (XDG, existing /run/user/<uid>, existing /dev/shm, then /tmp/autopilot-<uid>).
// Does not call userRuntimeBase: that helper stays "writable XDG else /tmp" for its other callers.
// lstat of the two optional parents only for those; nothing is created on that path.
function _namedRunsDir(env, deps) {
  if (env.AUTOPILOT_DISPATCH_RUNS_DIR) return env.AUTOPILOT_DISPATCH_RUNS_DIR;
  const t = env.TMPDIR;
  if (t && t.replace(/\/+$/, '') !== '/tmp') return path.join(t, RUNS_DIR_NAME);
  const ctx = defaults(deps);
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg && ctx.path.isAbsolute(xdg)) return ctx.path.join(xdg, 'autopilot', RUNS_DIR_NAME);
  const runUser = ctx.path.join('/run/user', String(ctx.uid));
  if (isExistingDir(ctx, runUser)) return ctx.path.join(runUser, 'autopilot', RUNS_DIR_NAME);
  if (isExistingDir(ctx, '/dev/shm')) return ctx.path.join('/dev/shm', `autopilot-${ctx.uid}`, RUNS_DIR_NAME);
  return ctx.path.join('/tmp', `autopilot-${ctx.uid}`, RUNS_DIR_NAME);
}

// Why the user's TMPDIR is refused, ONLY when the refusal is that one of its parents belongs to
// another user (a data disk such as /data owned by a different account); else null. Every other
// refusal (a link, others-writable, a leaf that is not ours) stays a refusal.
function _foreignParentWhy(env, deps) {
  const t = env.TMPDIR || '';
  if (!t || t.replace(/\/+$/, '') === '/tmp') return null;
  const v = evaluateTmpdir(env, deps);
  return v.decision === 'refuse' && v.kind === 'foreign-parent' ? v.reason : null;
}

// The runs dir when TMPDIR cannot carry it: home-private, else the plain chain. Home is taken only
// when BOTH its directories are usable: with an unusable home tmp the shell exports /tmp, and a
// child of that export resolves the plain chain, so this caller must resolve it too.
function _homeOrPlainRunsDir(env, deps) {
  const p = homePrivateRunsDir(env, deps);
  if (homeCandidateUsable(p, deps) && homeCandidateUsable(homePrivateTmpdir(env, deps), deps)) return p;
  const { TMPDIR: _drop, ...plainEnv } = env;
  return _namedRunsDir(plainEnv, deps);
}

// The ONE resolution every reader and writer uses. A TMPDIR under a parent owned by another user
// is not used (Fleet-Task 01MAXC1BQV50RAR62NZK2FKSQ0). A TMPDIR equal to the home-private tmp is
// what that fallback exports to child processes, so it names the same home-private runs dir as
// the caller that still holds the original TMPDIR.
function runsDir(env = process.env, deps) {
  if (env.AUTOPILOT_DISPATCH_RUNS_DIR) return env.AUTOPILOT_DISPATCH_RUNS_DIR;
  const t = env.TMPDIR;
  if (t && t.replace(/\/+$/, '') !== '/tmp') {
    const homeTmp = homePrivateTmpdir(env, deps);
    if ((homeTmp && path.resolve(t) === path.resolve(homeTmp)) || _foreignParentWhy(env, deps) !== null) return _homeOrPlainRunsDir(env, deps);
  }
  return _namedRunsDir(env, deps);
}

function tmpdirOf(env = process.env) {
  return env.TMPDIR || '/tmp';
}

// The fast-disk root as named, in the same order as autopilot_fast_root() in lib/fast-tmp.sh:
//   1. AUTOPILOT_FAST_ROOT (env; the value "off" disables the default);
//   2. the first line of ~/.config/autopilot/fast-root (host config);
//   3. /fast/<user> when it is a writable directory.
// Same JS precedent as fastWorktreeRoot() in scripts/resolve-repo-placement.js: real fs, os.homedir().
// Returns null when there is no root: the caller degrades, never blocks. This is the RAW candidate;
// the parent-ownership rule is applied by the private-directory verdict (evaluatePrivateDir walks
// every ancestor of the runs directory), which both the ensure functions and railRunsDir run before
// using the candidate — a root under a foreign parent is refused there, on the reader and the writer alike.
function fastRootRaw(env = process.env) {
  let root = env.AUTOPILOT_FAST_ROOT || '';
  if (!root) {
    // ${HOME:-} in the shell version: the env being examined, else the real home directory.
    try { root = realFs.readFileSync(path.join(env.HOME || os.homedir(), '.config', 'autopilot', 'fast-root'), 'utf8').split('\n')[0]; } catch (_e) { root = ''; }
  }
  if (root === 'off') return null;
  if (!root) root = path.join('/fast', String(defaults().username || ''));
  try {
    realFs.accessSync(root, realFs.constants.W_OK);
    if (!realFs.statSync(root).isDirectory()) return null;
  } catch (_e) { return null; }
  return root.replace(/\/+$/, '');
}

// The runs dir the dispatch rails resolve. dispatch-hetero.sh sources lib/fast-tmp.sh first: with TMPDIR unset
// or plain /tmp it points TMPDIR at <fast root>/tmp (mkdir -p, then export), and only THEN asks runs-dir.
// This function does the same in JS so a reader (disk-refused-dispatches.js, wait-dispatch-results.js) lands
// on the directory the rails actually wrote to. Reader and writer answer the SAME question the SAME way:
// the same candidate decision (_fastCandidateRefusal — no fast root, or a TMPDIR the user chose, is never
// a fast candidate and is never moved) and the same private-directory verdict on the same target (the
// resolved runs directory), with the same fallback (TMPDIR dropped, plain chain) on a refusal.
// Home-private fallback for the RECORDS and TMPDIR only (Fleet-Task 01MAXC1BQV50RAR62NZK2FKSQ0):
// when the fast-root candidate is refused by the private-directory verdict (e.g. fast-root sits
// under a parent owned by another user, /data/worktrees), the manifest and temp files go under
// this account's own home instead of vanishing. Manifests are tiny, so the home disk costs
// nothing; worktrees and the sandbox still use the fast root (fastRootRaw / fastWorktreeRoot).
// The fallback is judged by the same evaluatePrivateDir verdict — a foreign-owned home chain
// still refuses and the caller falls through to the plain chain. Never loosened.
function homeBase(env = process.env, deps) {
  if (env.HOME && path.isAbsolute(env.HOME)) return env.HOME;
  return defaults(deps).home;
}
function homePrivateRunsDir(env = process.env, deps) {
  const home = homeBase(env, deps);
  return home ? path.join(home, '.autopilot', 'dispatch-runs') : null;
}
function homePrivateTmpdir(env = process.env, deps) {
  const home = homeBase(env, deps);
  return home ? path.join(home, '.autopilot', 'tmp') : null;
}
// ONE usable-directory judgment for the home fallback, shared by the reader and the writer
// (fallback-reader-mismatch, Fleet-Task 01MAXC1BQV50RAR62NZK2FKSQ0). The private verdict alone
// answers 'create' for a location that does not exist yet and says NOTHING about whether it can
// be created: a read-only home, a full disk or an immutable parent makes the writer's mkdir
// fail, and the writer then falls to the plain chain. A reader that judged by the verdict alone
// would keep naming the home path the writer never wrote to, so every manifest would be
// invisible to the reader that resolved it. Both sides therefore ask the writer's own question
// through the writer's own function: usable <=> ensurePrivateDir(p).ok. The reader may in turn
// create the directory it reports — the same directory, the same mode, the same rules — which is
// the point: neither side can name a directory the other refuses. Never loosened.
function homeCandidateUsable(p, deps) {
  if (!p) return false;
  try { return ensurePrivateDir(p, deps).ok; } catch (_e) { return false; }
}

function railRunsDir(env = process.env, deps) {
  if (env.AUTOPILOT_DISPATCH_RUNS_DIR) return runsDir(env, deps);
  const cand = _fastCandidateRefusal(env, deps);
  if (cand === null) return runsDir(env, deps); // no fast root, or a TMPDIR the user chose: never touched
  const { fastTmp } = cand;
  const f = (deps && deps.fs) || realFs;
  const fastRuns = _namedRunsDir({ ...env, TMPDIR: fastTmp }, deps);
  // The writer's fallback drops TMPDIR (the refused fast candidate must not be inherited), so
  // the reader's fallback drops it too and lands on the same plain chain.
  const plain = () => { const { TMPDIR: _drop, ...plainEnv } = env; return runsDir(plainEnv, deps); };
  const homeFallback = () => {
    const p = homePrivateRunsDir(env, deps);
    return homeCandidateUsable(p, deps) ? p : plain();
  };
  // Same private-directory verdict the writer (ensureRailRunsDir) applies to this candidate before
  // writing: mkdir -p + accessSync follow a symlink and accept a foreign-owned or others-writable
  // candidate, so without this check readers would point at <root>/tmp while the writer refuses it
  // and writes to the plain chain instead. The verdict judges the RESOLVED RUNS DIRECTORY — the
  // writer's ensureRunsDir target — so a refused runs leaf (a symbolic link, a foreign owner) or a
  // refused fast tmp under it degrades here too. Evaluate first so a refused candidate is never
  // mkdir'ed under.
  let verdict;
  try { verdict = evaluatePrivateDir(fastRuns, deps); } catch (_e) { return homeFallback(); }
  if (verdict.decision === 'refuse') return homeFallback();
  try {
    f.mkdirSync(fastTmp, { recursive: true }); // same mkdir -p as autopilot_fast_tmp_default
    f.accessSync(fastTmp, realFs.constants.W_OK);
  } catch (_e) { return homeFallback(); } // no fast tmp: degrade home-private, then plain chain, never block
  try { verdict = evaluatePrivateDir(fastRuns, deps); } catch (_e) { return homeFallback(); }
  if (verdict.decision === 'refuse') return homeFallback();
  return fastRuns;
}

const refuse = (p, reason) => ({ decision: 'refuse', path: p, reason, would_create: [], would_tighten: false });

function isUnder(child, parent) {
  if (!parent) return false;
  const base = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child === parent || child.startsWith(base);
}

// Someone other than us can write to this directory. g+w is harmless only when the group is our own primary group AND that
// group is user-private (umask 002 on user-private-group systems makes every home directory g+w for a group of one). On a
// machine whose primary group is shared (users, staff), g+w lets the other members write: unsafe.
function othersCanWrite(st, ctx) {
  const mode = st.mode & 0o7777;
  if (mode & 0o002) return true;
  if (!(mode & 0o020)) return false;
  if (st.gid !== ctx.gid) return true;
  if (ctx.groupPrivate === undefined) ctx.groupPrivate = groupIsPrivate(ctx);
  return !ctx.groupPrivate;
}

function errText(error) {
  return (error && (error.code || error.message)) || String(error);
}

function ownerText(st) {
  return `uid ${st.uid}`;
}

// Walk `target` from the root. -> { decision, ... } without touching anything.
function evaluatePrivateDir(target, deps, linkDepth = 0) {
  const ctx = defaults(deps);
  const f = ctx.fs;
  if (typeof target !== 'string' || target === '') return refuse(String(target), 'empty path');
  const P = ctx.path;
  const abs = P.resolve(target);
  if (linkDepth > MAX_LINK_DEPTH) return refuse(abs, `too many symlinks while resolving ${abs}`);
  // Start from the real root ('/' or 'C:\\'): splitting on the separator and re-rooting at it turned 'C:\\x' into '\\C:'.
  const root = P.parse(abs).root;
  const parts = abs.slice(root.length).split(P.sep).filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length; i += 1) {
    const next = P.join(cur, parts[i]);
    const isLeaf = i === parts.length - 1;
    let st;
    try {
      st = f.lstatSync(next);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        // This layer and everything below it is missing; cur (the parent) was validated on the way down.
        const would = [];
        let p = cur;
        for (let j = i; j < parts.length; j += 1) { p = P.join(p, parts[j]); would.push(p); }
        return { decision: 'create', path: abs, reason: null, would_create: would, would_tighten: false };
      }
      return refuse(abs, `cannot inspect ${next}: ${errText(error)}`);
    }
    if (st.isSymbolicLink()) {
      if (isLeaf) return refuse(abs, `${next} is a symbolic link; a runtime directory must be a real directory`);
      let follow = false;
      if (st.uid === 0) follow = true;
      else if (st.uid === ctx.uid && isUnder(next, ctx.home)) follow = true;
      if (!follow) return refuse(abs, `${next} is a symbolic link owned by ${ownerText(st)} outside the home directory; refusing to follow it`);
      let real;
      try {
        real = f.realpathSync(next);
      } catch (error) {
        return refuse(abs, `cannot resolve the symbolic link ${next}: ${errText(error)}`);
      }
      if (st.uid !== 0) {
        let tst;
        try { tst = f.statSync(real); } catch (error) { return refuse(abs, `cannot inspect the target ${real} of ${next}: ${errText(error)}`); }
        if (!tst.isDirectory() || tst.uid !== ctx.uid) return refuse(abs, `the target ${real} of the symbolic link ${next} is not a directory owned by this user (${ownerText(tst)})`);
      }
      return evaluatePrivateDir(P.join(real, ...parts.slice(i + 1)), deps, linkDepth + 1);
    }
    if (!st.isDirectory()) return refuse(abs, `${next} exists and is not a directory`);
    if (!isLeaf) {
      if (st.uid !== ctx.uid && st.uid !== 0) return { ...refuse(abs, `${next} is owned by ${ownerText(st)}; every parent of a private directory must belong to this user or root`), kind: 'foreign-parent' };
      if (othersCanWrite(st, ctx)) {
        const sticky = (st.mode & 0o1000) !== 0;
        if (!(st.uid === 0 && sticky)) return refuse(abs, `${next} is writable by other users${st.uid === 0 ? ' and has no sticky bit' : ''} (mode ${(st.mode & 0o7777).toString(8)}); refusing to place a private directory below it`);
      }
    } else {
      if (st.uid !== ctx.uid) return refuse(abs, `${next} is owned by ${ownerText(st)}, not this user`);
      if (othersCanWrite(st, ctx)) return refuse(abs, `${next} is writable by other users (mode ${(st.mode & 0o7777).toString(8)}) and may already hold files from them; remove or recreate it as mode 0700`);
      if ((st.mode & 0o077) !== 0) return { decision: 'tighten', path: abs, reason: null, would_create: [], would_tighten: true };
    }
    cur = next;
  }
  return { decision: 'ok', path: abs, reason: null, would_create: [], would_tighten: false };
}

// Create / tighten what evaluatePrivateDir asked for, then verify the result with a fresh evaluation.
function ensurePrivateDir(target, deps) {
  const ctx = defaults(deps);
  const f = ctx.fs;
  const result = (r) => (r.decision === 'refuse'
    ? { ok: false, path: r.path, reason: r.reason }
    : { ok: true, path: r.path, reason: null });
  let verdict = evaluatePrivateDir(target, deps);
  for (let round = 0; round < MAX_LINK_DEPTH && verdict.decision === 'create'; round += 1) {
    for (const layer of verdict.would_create) {
      try {
        f.mkdirSync(layer, { mode: 0o700 });
      } catch (error) {
        if (!error || error.code !== 'EEXIST') return { ok: false, path: verdict.path, reason: `cannot create ${layer}: ${errText(error)}` };
      }
      let st;
      try { st = f.lstatSync(layer); } catch (error) { return { ok: false, path: verdict.path, reason: `cannot inspect ${layer} after creating it: ${errText(error)}` }; }
      if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== ctx.uid || othersCanWrite(st, ctx)) {
        return { ok: false, path: verdict.path, reason: `${layer} is not a private directory of this user right after creation (${ownerText(st)}, mode ${(st.mode & 0o7777).toString(8)})` };
      }
    }
    verdict = evaluatePrivateDir(target, deps);
  }
  if (verdict.decision === 'tighten') {
    try {
      f.chmodSync(verdict.path, 0o700);
    } catch (error) {
      return { ok: false, path: verdict.path, reason: `cannot tighten ${verdict.path} to 0700: ${errText(error)}` };
    }
    verdict = evaluatePrivateDir(target, deps);
  }
  if (verdict.decision === 'create' || verdict.decision === 'tighten') {
    return { ok: false, path: verdict.path, reason: `${verdict.path} still needs ${verdict.decision} after the attempt` };
  }
  return result(verdict);
}

function evaluateRunsDir(env = process.env, deps) {
  return evaluatePrivateDir(runsDir(env, deps), deps);
}

function ensureRunsDir(env = process.env, deps) {
  return ensurePrivateDir(runsDir(env, deps), deps);
}

// TMPDIR: unset -> /tmp, which is a shared system root and is only checked. Set and present -> checked, never
// modified. Set and absent -> the user chose that place, so it is a private directory we may create.
function evaluateTmpdir(env = process.env, deps, linkDepth = 0) {
  const ctx = defaults(deps);
  const f = ctx.fs;
  const dir = path.resolve(tmpdirOf(env));
  let ls;
  try {
    ls = f.lstatSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      if (!env.TMPDIR) return refuse(dir, `${dir} does not exist`);
      return evaluatePrivateDir(dir, deps);
    }
    return refuse(dir, `cannot inspect ${dir}: ${errText(error)}`);
  }
  // A root-owned link is a system layout (/tmp -> private/tmp): judge what it points at. Any other link is refused below.
  if (ls.isSymbolicLink() && ls.uid === 0 && linkDepth < MAX_LINK_DEPTH) {
    let real;
    try { real = f.realpathSync(dir); } catch (error) { return refuse(dir, `cannot resolve the symbolic link ${dir}: ${errText(error)}`); }
    return evaluateTmpdir({ ...env, TMPDIR: real }, deps, linkDepth + 1);
  }
  // A shared system root (root-owned, sticky, a real directory) is taken as found: never modified, nothing placed in its way.
  if (!ls.isSymbolicLink() && ls.isDirectory() && ls.uid === 0 && (ls.mode & 0o1000) !== 0) {
    try { f.accessSync(dir, realFs.constants.W_OK); } catch (error) { return refuse(dir, `TMPDIR ${dir} is not writable by this user (${errText(error)})`); }
    return { decision: 'ok', path: dir, reason: null, would_create: [], would_tighten: false };
  }
  // Anything else is the user's own choice: it gets the private-directory walk (ancestors ours or root, no unsafe writable
  // parent, no link as the leaf, a leaf that others could write to refused). It is only CHECKED: a looser mode that could be
  // tightened is accepted as is, never chmod-ed.
  const v = evaluatePrivateDir(dir, deps);
  if (v.decision === 'refuse') return { ...v, reason: `TMPDIR: ${v.reason}` };
  if (v.decision === 'tighten') return { decision: 'ok', path: dir, reason: null, would_create: [], would_tighten: false };
  if (v.decision === 'ok') {
    try { f.accessSync(dir, realFs.constants.W_OK); } catch (error) { return refuse(dir, `TMPDIR ${dir} is not writable by this user (${errText(error)})`); }
  }
  return v;
}

function ensureTmpdir(env = process.env, deps) {
  const v = evaluateTmpdir(env, deps);
  if (v.decision === 'refuse') return { ok: false, path: v.path, reason: v.reason };
  if (v.decision === 'ok') return { ok: true, path: v.path, reason: null };
  return ensurePrivateDir(v.path, deps);
}

// The RAIL fallbacks (the fast-root candidate, not a TMPDIR the user chose): when the fast root's
// parent is owned by another user, the private-directory walk refuses <root>/tmp — degrade to the
// next candidate instead of failing the run. The next candidate is the home-private location
// (<home>/.autopilot/dispatch-runs, <home>/.autopilot/tmp), judged by homeCandidateUsable — the
// same usable-directory judgment railRunsDir applies, verdict AND creatability; only when home is
// not usable does the fast-root=off plain chain answer (runsDir's chain for runs, /tmp for
// a temp dir). Worktrees and the sandbox stay on the fast root. A fallback is only ever taken for the fast candidate (TMPDIR unset, /tmp,
// or a rail-assigned <root>/tmp — see AUTOPILOT_FAST_TMPDIR above); any other TMPDIR is the user's
// own choice and is checked, never moved — except for a foreign-owned parent (_foreignParentWhy). Every return carries `fallback: { from, why }` when the
// fast candidate was refused, so the caller can print one line naming what was used and why.
// The fast candidate is only ever fallen back from when the RAIL assigned it: TMPDIR
// unset or /tmp (the rail's own default case), or AUTOPILOT_FAST_TMPDIR — set by
// fast-tmp.sh / the broken-TMPDIR pick at the moment they assign TMPDIR — still names
// the current TMPDIR. Equality with <root>/tmp alone does not establish origin: a user
// who explicitly chose that path keeps the refusal, exactly like any other choice.
// This is the ONE candidate decision for reader and writer: railRunsDir asks the same
// question, so neither side falls back where the other does not.
function _fastCandidateRefusal(env, deps) {
  const t = env.TMPDIR || '';
  const root = fastRootRaw(env);
  if (root === null) return null;
  const fastTmp = path.join(root, 'tmp');
  if (t && t.replace(/\/+$/, '') !== '/tmp') {
    const norm = (p) => p.replace(/\/+$/, '');
    const railAssigned = norm(env.AUTOPILOT_FAST_TMPDIR || '') === norm(t) && norm(t) === norm(fastTmp);
    return railAssigned ? { fastTmp, root } : null;
  }
  return { fastTmp, root };
}

function ensureRailRunsDir(env = process.env, deps) {
  // An explicit AUTOPILOT_DISPATCH_RUNS_DIR wins over everything: no fast-candidate question.
  if (env.AUTOPILOT_DISPATCH_RUNS_DIR) return ensureRunsDir(env, deps);
  const cand = _fastCandidateRefusal(env, deps);
  if (cand === null) {
    const why = _foreignParentWhy(env, deps);
    const r = ensureRunsDir(env, deps); // runsDir has already moved off a foreign-parent TMPDIR
    return why === null ? r : { ...r, fallback: { from: env.TMPDIR, why, what: 'TMPDIR' } };
  }
  const attempt = ensurePrivateDir(_namedRunsDir({ ...env, TMPDIR: cand.fastTmp }, deps), deps);
  if (attempt.ok) return { ...attempt, fallback: undefined };
  // Home-private first (the ONE shared judgment, homeCandidateUsable: ensurePrivateDir(p).ok —
  // verdict AND whether the directory can be created; never loosened): the manifest is small, so
  // a foreign-owned fast root must not cost the run its record. Only when home is not usable
  // does the fast-root=off plain chain answer — and railRunsDir degrades the same way, so the
  // reader never names a home directory this writer could not create.
  const home = homePrivateRunsDir(env, deps);
  if (home) {
    const homeAttempt = ensurePrivateDir(home, deps);
    if (homeAttempt.ok) return { ok: true, path: homeAttempt.path, reason: null, fallback: { from: cand.fastTmp, why: attempt.reason } };
  }
  // The fast-root=off answer: TMPDIR back to unset so runsDir lands on the plain chain
  // (the fast candidate's tmp dir is refused, so it must not be inherited as TMPDIR).
  const { TMPDIR: _drop, ...plainEnv } = env;
  const plain = ensureRunsDir(plainEnv, deps);
  if (!plain.ok) return { ok: false, path: plain.path, reason: plain.reason, fallback: { from: cand.fastTmp, why: attempt.reason } };
  return { ok: true, path: plain.path, reason: null, fallback: { from: cand.fastTmp, why: attempt.reason } };
}

// Home-private tmp (the same shared judgment as the runs dir), then /tmp.
function _tmpdirAfterRefusal(env, deps, fallback) {
  const home = homePrivateTmpdir(env, deps);
  if (home) {
    const homeAttempt = ensurePrivateDir(home, deps);
    if (homeAttempt.ok) return { ok: true, path: homeAttempt.path, reason: null, fallback };
  }
  const last = ensureTmpdir({ ...env, TMPDIR: '/tmp' }, deps);
  if (!last.ok) return { ok: false, path: last.path, reason: last.reason, fallback };
  return { ok: true, path: last.path, reason: null, fallback };
}

function ensureRailTmpdir(env = process.env, deps) {
  const cand = _fastCandidateRefusal(env, deps);
  if (cand === null) {
    const why = _foreignParentWhy(env, deps);
    if (why === null) return ensureTmpdir(env, deps);
    return _tmpdirAfterRefusal(env, deps, { from: env.TMPDIR, why, what: 'TMPDIR' });
  }
  const attempt = ensureTmpdir({ ...env, TMPDIR: cand.fastTmp }, deps);
  if (attempt.ok) return { ok: true, path: attempt.path, reason: null, fallback: undefined };
  return _tmpdirAfterRefusal(env, deps, { from: cand.fastTmp, why: attempt.reason });
}

// Stale sandbox scratch left under a shared root (e.g. /tmp) when TMPDIR later fell back
// home-private: the mktemp -t names dispatch-hetero.sh makes for the bwrap/ocseal/examseal
// arms. The decision is taken PER DIRECTORY and fails CLOSED (active-sandbox-reaped,
// Fleet-Task 01MAXC1BQV50RAR62NZK2FKSQ0):
//   * ownership (unchanged, never loosened): a real directory of this uid, never a symbolic
//     link, matching the mktemp pattern. Foreign-owned, symlinked and non-matching entries
//     are left alone and named in `skipped`.
//   * liveness: /proc is asked for EVERY reference a process can hold on the directory, not
//     only its cwd. A sandboxed arm binds files under its own scratch while its cwd is the
//     worktree, so a cwd-only scan reaped a live dispatch's directory from under it. Read per
//     pid: cwd, every open file descriptor (a unix-socket descriptor carries only the inode and
//     is resolved to the bound path in the pid's net/unix table, with the system-wide table as
//     fallback), the bind mounts the process's own namespace carries (mountinfo fields 4 mount
//     root and 5 mount point, plus the same-device filesystem-relative mount root the reaper's
//     own mount table resolves for the candidate), its root, and the directory spelled in its
//     cmdline and environ.
//     Both sides of the prefix test are canonicalised, and a hit is reported with the pid and
//     the reference that caused it.
//   * unknown is kept: when /proc cannot be read at all — no /proc, a masked or empty one, or
//     no process at all could be inspected — liveness is NOT "nobody is using it". The
//     directory stays and the reason is recorded. An EACCES/EPERM on a pid's cwd or fd is a
//     policy hiding its references, not a vanished process (ENOENT/ESRCH are): when the pid is
//     a same-uid peer the scan fails closed, because the reaper's own pid is always readable
//     and only "zero inspectable pids" would never have caught it. A pid that vanishes
//     mid-scan is normal and rules nothing by itself; a root or foreign daemon that is not
//     ours to read is ignored; zero inspectable pids rules nothing at all.
// Returns { removed, skipped }: `skipped` names every kept candidate and why, so a sweep that
// kept everything is explainable instead of silent. deps.procDir points the probe at a fake
// /proc tree in tests; production reads the real /proc.
const STALE_SANDBOX_RE = /^dispatch-hetero-(?:sandbox|ocseal|examseal)-[A-Za-z0-9_.-]+$/;

// One pass over /proc for every candidate at once: -> { unknown, byPath }.
// `unknown` is a reason when NO liveness fact could be read (the caller must keep everything);
// `byPath` maps a candidate to the first { pid, why } that references it.
function _procReferences(candidates, ctx, deps) {
  const f = ctx.fs;
  const P = ctx.path;
  const procDir = (deps && deps.procDir) || '/proc';
  const byPath = new Map();
  // BOTH sides of the prefix test are canonical before comparison, the rule processGroupBusy in
  // scripts/repo-residue-sweep.js already applies: /proc/<pid>/cwd and an fd target are
  // kernel symlink-resolved, while the candidate is spelled the way the caller passed root. On a
  // host where the temp root is a symlink the raw strings differ and a live process standing in
  // the directory would read as idle. " (deleted)" is stripped; a target that cannot be resolved
  // is compared as written.
  const canonCache = new Map(); // the same target recurs across pids and descriptors: one realpath each
  const canonical = (p) => {
    const cached = canonCache.get(p);
    if (cached !== undefined) return cached;
    const clean = String(p || '').replace(/ \(deleted\)$/, '');
    let value = clean;
    if (clean) { try { value = f.realpathSync(clean); } catch (_e) { value = clean; } }
    canonCache.set(p, value);
    return value;
  };
  const real = new Map(candidates.map((p) => [p, canonical(p)]));
  let names;
  try { names = f.readdirSync(procDir); } catch (error) {
    return { unknown: `${procDir} cannot be read (${errText(error)}), so no process can be ruled out`, byPath };
  }
  const pids = names.filter((n) => /^\d+$/.test(n));
  if (pids.length === 0) return { unknown: `${procDir} lists no process, so liveness is unknown`, byPath };
  const note = (target, pid, why) => {
    const t = canonical(target);
    if (!t) return false;
    let any = false;
    for (const p of candidates) {
      const r = real.get(p);
      if ((t === r || t.startsWith(r + P.sep)) && !byPath.has(p)) { byPath.set(p, { pid, why }); any = true; }
    }
    return any;
  };
  // A text field (cmdline, environ) can only be compared by spelling — whatever the process
  // wrote, raw or canonical, without resolution. EVERY candidate the text names is returned
  // (at most one entry each; the raw spelling is preferred when both are spelled): one field
  // can name more than one live sandbox, and a missed second name would reap it.
  const named = (text) => {
    const t = String(text || '');
    if (!t) return [];
    const hits = [];
    for (const p of candidates) {
      if (byPath.has(p)) continue;
      for (const spell of [p, real.get(p)]) {
        if (spell && t.includes(spell)) { hits.push({ p, spell }); break; }
      }
    }
    return hits;
  };
  const readField = (file) => { try { return f.readFileSync(file, 'utf8'); } catch (_e) { return null; } };
  // The kernel escapes four characters in mountinfo's two path fields (the mount root and the
  // mount point): \040 space, \011 tab, \012 newline, \134 backslash. A path only compares
  // equal after the escape is undone.
  const decodeMountPath = (s) => String(s || '').replace(/\\([0-9]{3})/g, (m, oct) => {
    switch (Number(oct, 8)) {
      case 0x20: return ' ';
      case 0x09: return '\t';
      case 0x0a: return '\n';
      case 0x5c: return '\\';
      default: return m;
    }
  });
  // One mountinfo line: "ID PARENT MAJOR:MINOR MOUNT_ROOT MOUNT_POINT OPTIONS - FS SRC SUPER".
  // Fields 1..5 end at the ` - ` separator; the mount root (4) is an address inside the
  // mount's device, the mount point (5) the path visible in that namespace — each ONE field.
  const mountLine = (line) => {
    const dash = line.indexOf(' - ');
    if (dash < 0) return null;
    const head = line.slice(0, dash).trim().split(/\s+/);
    if (head.length < 5) return null;
    return { device: head[2], root: decodeMountPath(head[3]), point: decodeMountPath(head[4]) };
  };
  const atOrUnder = (p, base) => p === base || (base === '/' ? p.startsWith('/') : p.startsWith(base + '/'));
  // The host side of a bind mount. The reaper's own mount table (its namespace is the
  // host's) says which device (MAJOR:MINOR) holds each candidate and where the candidate's
  // directory sits INSIDE that filesystem: the covering host mount's root, plus the
  // candidate's offset below the covering mount point. A peer namespace references the
  // candidate when one of its mounts carries the same device and a mount root at or inside
  // that address — even through a mount point the host never uses (host: the device at
  // /fast, the candidate at /fast/seat/dispatch-hetero-sandbox-ARM1; peer: the same
  // directory's mount root /seat/dispatch-hetero-sandbox-ARM1 at /scratch — a raw mount
  // root is not a host path and never matched the candidate). Without the host table there
  // are no keys and only the raw-string comparisons can answer.
  const hostKeys = new Map();
  const hostTable = readField(P.join(procDir, 'self', 'mountinfo'));
  if (hostTable !== null) {
    const mounts = [];
    for (const line of hostTable.split('\n')) {
      const m = mountLine(line);
      if (m) mounts.push(m);
    }
    for (const p of candidates) {
      const c = real.get(p);
      const keys = [];
      for (const m of mounts) {
        const mp = m.point === '/' ? '/' : m.point.replace(/\/+$/, '');
        let rel = null;
        if (c === mp) rel = '';
        else if (mp === '/') rel = c;
        else if (c.startsWith(mp + '/')) rel = c.slice(mp.length);
        if (rel === null) continue;
        const base = m.root === '/' ? '/' : m.root.replace(/\/+$/, '');
        keys.push({ device: m.device, root: rel === '' ? base : (base === '/' ? '' : base) + rel });
      }
      if (keys.length > 0) hostKeys.set(p, keys);
    }
  }
  // An fd that is a unix socket carries only the inode (socket:[N]): the bound path lives in
  // the process's unix table (its network namespace), falling back to the system-wide one.
  const unixSocketPath = (pid, inode) => {
    for (const table of [P.join(procDir, pid, 'net', 'unix'), P.join(procDir, 'net', 'unix')]) {
      const text = readField(table);
      if (text === null) continue;
      for (const line of text.split('\n')) {
        // "Num RefCount Protocol Flags Type St Inode Path": Num is the only field that always
        // carries the colon (older kernels also put one on RefCount); five fields stand
        // between it and the Inode, and the Path is optional (unnamed sockets).
        const m = line.match(/^\S+:\s+(?:\S+\s){4}\S+\s+(\d+)(?:\s+(.*))?$/);
        if (m && m[1] === inode) return m[2] || null;
      }
    }
    return null;
  };
  // EACCES/EPERM on a pid's cwd or fd is a policy hiding its references, not a vanished
  // process (ENOENT/ESRCH are). When the pid is a same-uid peer, its references are exactly
  // what a wrong "nobody is using it" would destroy: fail closed. A root or foreign daemon
  // we cannot read is ignored — its uid is not ours.
  const denied = (error) => !!error && (error.code === 'EACCES' || error.code === 'EPERM');
  const sameUidPeer = (base) => {
    let st;
    try { st = f.lstatSync(base); } catch (_e) { return false; }
    return st.uid === ctx.uid;
  };
  let inspected = 0;
  for (const pid of pids) {
    const base = P.join(procDir, pid);
    let answered = false;
    try {
      const cwd = f.readlinkSync(P.join(base, 'cwd'));
      answered = true;
      note(cwd, pid, `its cwd ${cwd}`);
    } catch (error) {
      if (denied(error) && sameUidPeer(base)) {
        return { unknown: `pid ${pid} is owned by our uid ${ctx.uid} but its cwd cannot be read (${errText(error)}), so liveness is unknown`, byPath };
      }
      // gone, or a daemon not ours to read
    }
    // The bind mounts of the process's own namespace: a bwrap arm binds its scratch while its
    // cwd is the worktree, so neither cwd nor a regular descriptor names the directory.
    // The mount root (field 4) is an address inside the mount's device and the mount point
    // (field 5) the path visible in the peer's namespace: each is ONE decoded field, and
    // each is a hit when anchored at or inside a candidate. The same-device filesystem-
    // relative reference (hostKeys above) answers when the peer spells the candidate
    // through a mount point the host never uses. Fields 1..3 and the optional fields 6..
    // are bounded by the ` - ` separator.
    const mountinfo = readField(P.join(base, 'mountinfo'));
    if (mountinfo !== null) {
      answered = true;
      for (const line of mountinfo.split('\n')) {
        const m = mountLine(line);
        if (!m) continue;
        note(m.root, pid, `its bind mount root ${m.root}`);
        note(m.point, pid, `its mount point ${m.point}`);
        for (const p of candidates) {
          if (byPath.has(p)) continue;
          const key = (hostKeys.get(p) || []).find((k) => k.device === m.device && atOrUnder(m.root, k.root));
          if (key) { byPath.set(p, { pid, why: `its bind mount root ${m.root} on device ${key.device}` }); }
        }
      }
    }
    // The process's root (a chroot) references a candidate the way a mount does — anchored at
    // or inside it; a plain '/' matches nothing.
    try {
      const rootlink = f.readlinkSync(P.join(base, 'root'));
      answered = true;
      note(rootlink, pid, `its root ${rootlink}`);
    } catch (_e) { /* gone, or not ours to read */ }
    // cmdline and environ reference the directory by spelling: the arm's own command line
    // names the bind source, its environment names the scratch TMPDIR.
    const cmd = readField(P.join(base, 'cmdline'));
    if (cmd !== null) { answered = true; for (const hit of named(cmd)) byPath.set(hit.p, { pid, why: `its command line names ${hit.spell}` }); }
    const env = readField(P.join(base, 'environ'));
    if (env !== null) { answered = true; for (const hit of named(env)) byPath.set(hit.p, { pid, why: `its environment names ${hit.spell}` }); }
    try {
      for (const fd of f.readdirSync(P.join(base, 'fd'))) {
        let target;
        try {
          target = f.readlinkSync(P.join(base, 'fd', fd));
        } catch (error) {
          if (denied(error) && sameUidPeer(base)) {
            return { unknown: `pid ${pid} is owned by our uid ${ctx.uid} but its file descriptor ${fd} cannot be read (${errText(error)}), so liveness is unknown`, byPath };
          }
          continue;
        }
        answered = true;
        note(target, pid, `open file descriptor ${fd} -> ${target}`);
        const sock = target.match(/^socket:\[(\d+)\]$/);
        if (sock) {
          const sockPath = unixSocketPath(pid, sock[1]);
          if (sockPath) note(sockPath, pid, `its bound unix socket ${sockPath} (descriptor ${fd})`);
        }
      }
    } catch (error) {
      if (denied(error) && sameUidPeer(base)) {
        return { unknown: `pid ${pid} is owned by our uid ${ctx.uid} but its file descriptors cannot be read (${errText(error)}), so liveness is unknown`, byPath };
      }
      // no descriptor directory to read
    }
    if (answered) inspected += 1;
  }
  if (inspected === 0) return { unknown: `${procDir} was read but no process in it could be inspected, so liveness is unknown`, byPath };
  return { unknown: null, byPath };
}

// A directory made a moment ago is not stale: a dispatch creates its scratch first and opens its
// proxy socket and bwrap later, so for some seconds nothing in /proc names it. On a loaded host one
// /proc pass is slower than that gap, and 22 live runs lost their socket dir on 2026-12-31
// (Fleet-Task 01MB4S1SCQBH3ESQ6JVSNDS98N).
const STALE_SANDBOX_MIN_AGE_MS = 60 * 60 * 1000;

function reapStaleSandboxTmpdirs(root = '/tmp', deps) {
  const ctx = defaults(deps);
  const minAgeMs = deps && deps.minAgeMs !== undefined ? deps.minAgeMs : STALE_SANDBOX_MIN_AGE_MS;
  const f = ctx.fs;
  const kept = { removed: [], skipped: [] };
  let entries;
  try { entries = f.readdirSync(root, { withFileTypes: true }); } catch (_e) { return kept; }
  const candidates = [];
  for (const e of entries) {
    if (!STALE_SANDBOX_RE.test(e.name)) continue;
    const p = path.join(root, e.name);
    let st;
    try { st = f.lstatSync(p); } catch (_e) { continue; }
    if (st.isSymbolicLink()) { kept.skipped.push({ path: p, reason: `${p} is a symbolic link; never removed` }); continue; }
    if (!st.isDirectory()) { kept.skipped.push({ path: p, reason: `${p} is not a directory` }); continue; }
    if (st.uid !== ctx.uid) { kept.skipped.push({ path: p, reason: `${p} is owned by ${ownerText(st)}, not this user` }); continue; }
    if (minAgeMs > 0 && Date.now() - Math.max(st.mtimeMs, st.ctimeMs) < minAgeMs) { kept.skipped.push({ path: p, reason: `${p} changed less than ${Math.round(minAgeMs / 60000)} min ago; a starting dispatch may own it` }); continue; }
    candidates.push(p);
  }
  if (candidates.length === 0) return kept;
  const scan = _procReferences(candidates, ctx, deps);
  for (const p of candidates) {
    if (scan.unknown) { kept.skipped.push({ path: p, reason: scan.unknown }); continue; }
    const hit = scan.byPath.get(p);
    if (hit) { kept.skipped.push({ path: p, reason: `pid ${hit.pid} holds ${hit.why} inside ${p}` }); continue; }
    try { f.rmSync(p, { recursive: true, force: true }); kept.removed.push(p); } catch (error) {
      kept.skipped.push({ path: p, reason: `cannot remove ${p}: ${errText(error)}` }); // left for the next sweep
    }
  }
  return kept;
}

module.exports = {
  RUNS_DIR_NAME, runsDir, railRunsDir, userRuntimeBase, tmpdirOf, fastRootRaw, evaluatePrivateDir, ensurePrivateDir, evaluateRunsDir, ensureRunsDir, evaluateTmpdir, ensureTmpdir,
  ensureRailRunsDir, ensureRailTmpdir, homePrivateRunsDir, homePrivateTmpdir, reapStaleSandboxTmpdirs,
};

if (require.main === module) {
  const [what, ...flags] = process.argv.slice(2);
  const ensure = flags.includes('--ensure');
  const check = flags.includes('--check');
  if ((what !== 'runs-dir' && what !== 'tmpdir' && what !== 'rail-runs-dir' && what !== 'reap-stale-sandbox-tmpdirs') || (check && what !== 'tmpdir')) {
    process.stderr.write('usage: runtime-paths.js runs-dir|tmpdir [--ensure] [--check] | rail-runs-dir | reap-stale-sandbox-tmpdirs [root]\n');
    process.exit(2);
  }
  if (what === 'reap-stale-sandbox-tmpdirs') {
    const swept = reapStaleSandboxTmpdirs(flags.find((a) => !a.startsWith('--')) || '/tmp');
    for (const p of swept.removed) process.stdout.write(`${p}\n`);
    // A fail-closed keep is reported, never silent. The sweep stays best-effort: exit 0 either way.
    for (const s of swept.skipped) process.stderr.write(`reap: kept ${s.path}: ${s.reason}\n`);
    process.exit(0);
  }
  if (what === 'rail-runs-dir' && (ensure || check)) {
    // Print-only: the rail ensures its own runs dir; an --ensure here would fall into the tmpdir branch below.
    process.stderr.write('runtime-paths.js: rail-runs-dir takes no --ensure or --check\n');
    process.exit(2);
  }
  if (check) {
    // tmpdir --check: evaluate only (never create or tighten) so a caller can fall back to
    // the next candidate before touching the filesystem.
    const v = evaluateTmpdir(process.env);
    if (v.decision === 'refuse') {
      process.stderr.write(`temp directory unusable: ${v.reason}\n`);
      process.exit(1);
    }
    process.stdout.write(`${v.path}\n`);
    process.exit(0);
  }
  if (!ensure) {
    // runs-dir names the same directory with and without --ensure.
    const printed = what === 'tmpdir' ? tmpdirOf(process.env) : railRunsDir(process.env);
    process.stdout.write(`${printed}\n`);
    process.exit(0);
  }
  let r;
  if (what === 'runs-dir') {
    // Trust-check the rail's runs directory. The rail variant: a fast-root candidate refused by the
    // private-directory walk falls back to the plain chain (the fast-root=off answer), and the
    // fallback is reported on stderr so the operator sees which directory was used and why.
    // An explicit AUTOPILOT_DISPATCH_RUNS_DIR does not depend on TMPDIR and is checked directly.
    r = ensureRailRunsDir(process.env);
  } else {
    r = ensureRailTmpdir(process.env);
  }
  if (r.ok) {
    if (r.fallback) process.stderr.write(`dispatch: ${r.fallback.what || 'fast-root candidate'} ${r.fallback.from} refused by the private-directory check (${r.fallback.why}); using ${r.path} instead\n`);
    process.stdout.write(`${r.path}\n`);
    process.exit(0);
  }
  let msg = `${what === 'runs-dir' ? 'dispatch runs directory' : 'temp directory'} unusable: ${r.reason}`;
  if (r.fallback) msg += ` (the ${r.fallback.what || 'fast-root candidate'} ${r.fallback.from} was also refused: ${r.fallback.why})`;
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}
