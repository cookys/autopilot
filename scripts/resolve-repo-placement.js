#!/usr/bin/env node
'use strict';

// resolve-repo-placement.js — where a repo's worktrees and handoffs live (plan
// project/plans/2026-10-12-worktree-placement.md, D1/D8/D12; the rule: references/worktree-placement.md).
// Node built-ins only: the rails call it on their dispatch path.
//
//   main     [--from <dir>]                         → JSON {main_checkout, repo_identity, fallback, behind}
//   worktree --prefix <p> --slug <s> --from <dir>   → one line: a `mktemp -u -d` template
//   handoff  --route manual|clear [--from <dir>]    → one line: the handoff file path
//
// main_checkout is the dirname of the absolute git common dir, accepted only when that basename is
// `.git` and its parent is a non-bare work tree; otherwise fallback is true and main_checkout is
// null (bare repo, separate --git-dir). `worktree` then answers a temp-dir template and says so on
// stderr; on the normal path it runs `mkdir -p <main>/.claude/worktrees` first, so a rail that
// calls it before its before-fingerprint never sees that directory appear as a mutation. When that
// mkdir fails (read-only checkout, `.claude` is a file) it answers the temp-dir template too.
// `worktree` requires --from: a rail passes its own repo root, never the process cwd.
//
// Handoff keys differ on purpose. manual: one file per repo, shared by its worktrees —
// ~/.autopilot/handoff-manual/<basename>-<sha1(repo_identity)[0:8]>.md. clear: one per worktree —
// ~/.autopilot/handoff/<sha1(realpath toplevel)>.md, consumed by the next session in that same
// worktree (a per-repo key would let a parallel session in a sibling worktree consume it).
//
// Exit: 0 answer printed; 1 --from is not inside a git repo (worktree, handoff clear); 2 usage.

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function git(cwd, args) {
  try {
    return childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (_error) {
    return null;
  }
}

// Repo identity comes from project-key, loaded on first use: the hooks that only need clearHandoffKey
// stay off its require graph.
function repoIdentity(from) {
  return require('../src/status/project-key').scopeFromCwd(from).repo_identity;
}

function realpathOr(dir) {
  try { return fs.realpathSync(dir); } catch (_error) { return dir; }
}

function toplevel(from) {
  const top = git(from, ['rev-parse', '--show-toplevel']);
  return top ? realpathOr(top) : null;
}

function mainCheckout(from) {
  const common = git(from, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) return null;
  const commonReal = realpathOr(common);
  if (path.basename(commonReal) !== '.git') return null;
  const parent = path.dirname(commonReal);
  if (git(parent, ['rev-parse', '--is-bare-repository']) !== 'false') return null;
  if (git(parent, ['rev-parse', '--is-inside-work-tree']) !== 'true') return null;
  return toplevel(parent) === parent ? parent : null;
}

function behindUpstream(dir) {
  const count = git(dir, ['rev-list', '--count', 'HEAD..@{upstream}']);
  return count !== null && /^\d+$/.test(count) ? Number(count) : null;
}

function resolveMain(from) {
  const main = mainCheckout(from);
  return {
    main_checkout: main,
    repo_identity: repoIdentity(from),
    fallback: main === null,
    behind: main === null ? null : behindUpstream(main),
  };
}

// One line for the owner when the main checkout lags its upstream; null when it does not (or cannot be
// measured). The command is the one references/worktree-placement.md gives. BL-0006: printed by
// repo-residue-sweep.js close-session --yes, which finish-flow's close-out row already runs.
function behindHint(from) {
  const r = resolveMain(from);
  if (r.main_checkout === null || !(r.behind > 0)) return null;
  return `main checkout is ${r.behind} commit${r.behind === 1 ? '' : 's'} behind origin; run in the main checkout: git -C ${r.main_checkout} pull --ff-only`;
}

// Worktrees go to the host's fast data disk when it has one, never the small root fs (2026-12-10: seven hetero
// worktrees under <repo>/.claude/worktrees held 3.2G of root). Root: AUTOPILOT_FAST_ROOT (env, "off" disables),
// else the first line of ~/.config/autopilot/fast-root, else /fast/<user> when writable; worktrees live in
// <root>/hetero-wt. null => keep the in-repo placement below. A fast root on the SAME filesystem
// as the main checkout (same stat dev) is not a data disk either, so it is skipped too
// (fleet 01MB30XNN891MBFXA979TJMBB3). And a different device is not by itself a reason to leave:
// the system disk (/) is measured first, and the data disk is only used when / is short of room
// (fleet 01MB3NYYH085V4KM5HTBEFVDEY).
// Test guard: hooks/tests/lib.sh exports AUTOPILOT_TEST_TMP_ROOTS (colon list of the suite's temp dirs).
// When set, a resolved worktree parent outside those dirs would write the real host root (4990 stray
// <fast>/hetero-wt dirs, 2026-12-19) — fail instead of placing it.
function guardTestFastRoot(root) {
  const roots = (process.env.AUTOPILOT_TEST_TMP_ROOTS || '').split(':').filter(Boolean);
  const abs = path.resolve(root);
  if (roots.length === 0) {
    // No explicit roots: a sandbox-looking HOME (/tmp, /var/tmp, /fast/*/tmp, or autopilot-test in the path) is the
    // other test-environment signal. Then the parent must live under that HOME, never the real host tree.
    const home = path.resolve(process.env.HOME || os.homedir());
    const sandboxHome = /^\/(tmp|var\/tmp)(\/|$)/.test(home) || /^\/fast\/[^/]+\/tmp(\/|$)/.test(home) || home.includes('autopilot-test');
    if (!sandboxHome || abs === home || abs.startsWith(home + path.sep)) return;
    process.stderr.write(`resolve-repo-placement: sandbox HOME ${home} but worktree parent ${abs} is outside it; set AUTOPILOT_FAST_ROOT under HOME or off\n`);
    process.exit(3);
  }
  const ok = roots.some((r) => { const b = path.resolve(r); return abs === b || abs.startsWith(b + path.sep); });
  if (!ok) {
    process.stderr.write(`resolve-repo-placement: test sandbox active but worktree parent ${abs} is outside the test temp dirs (${roots.join(':')}); set AUTOPILOT_FAST_ROOT under TEST_TMP or off\n`);
    process.exit(3);
  }
}

function fastWorktreeRoot() {
  let root = process.env.AUTOPILOT_FAST_ROOT || '';
  if (!root) {
    try { root = fs.readFileSync(path.join(os.homedir(), '.config', 'autopilot', 'fast-root'), 'utf8').split('\n')[0].trim(); } catch (_e) { root = ''; }
  }
  if (root === 'off') return null;
  if (!root) root = path.join('/fast', os.userInfo().username);
  guardTestFastRoot(root);
  try { fs.accessSync(root, fs.constants.W_OK); if (!fs.statSync(root).isDirectory()) return null; } catch (_e) { return null; }
  return path.join(root.replace(/\/+$/, ''), 'hetero-wt');
}

// The device of the nearest existing ancestor of p: stat p, else walk up
// (p → dirname(p) → …) until a stat succeeds, else null when even the root
// cannot be stat'd. The worktree dev comparison starts at <root>/hetero-wt,
// which usually does not exist yet — comparing its nearest existing ancestor
// (the root, or higher) instead of dropping the check on a failed stat
// (fleet 01MB30XNN891MBFXA979TJMBB3 review: a not-yet-created fast root must
// not dodge the same-disk comparison).
function devOfNearestExistingAncestor(p) {
  for (;;) {
    try {
      return fs.statSync(p).dev;
    } catch (_e) {
      const parent = path.dirname(p);
      if (parent === p) return null;
      p = parent;
    }
  }
}

// Space floors, duplicated from scripts/lib/disk-guard.js on purpose: it is a standalone CLI
// script, and requiring it here would put a second module on the dispatch path for two numbers.
// disk-guard's rule: a filesystem under 500 GiB total must keep its floor (25 GiB) free, a
// filesystem of 500 GiB or more must keep the large-disk floor (100 GiB) free. Placement uses
// the same lines so it never moves a worktree to a disk the gate would then refuse.
const GIB = 1024 ** 3;
const SMALL_DISK_TOTAL_GIB = 500;
const SMALL_DISK_MIN_FREE_GIB = 25;
const LARGE_DISK_MIN_FREE_GIB = 100;
const SYSTEM_DISK = '/';

// Test seam AUTOPILOT_TEST_FAKE_STATFS points at a JSON file of per-mount readings
// ({"mounts":[{"root":"/","total_bytes":N,"free_bytes":N}, ...]}), answered by longest path
// prefix — the shape of disk-guard's AUTOPILOT_DISK_GUARD_FAKE_STATFS — so a fixture can make
// the system disk read short without filling a real one. Once the seam is set it owns every
// reading: a path no entry covers is unmeasurable (null), never a silent fall back to the host,
// so a fixture that pins one disk cannot have its answer decided by the machine it runs on.
function fakeSpace(p) {
  const seam = process.env.AUTOPILOT_TEST_FAKE_STATFS;
  if (!seam) return { measured: false };
  let fake;
  try { fake = JSON.parse(fs.readFileSync(seam, 'utf8')); } catch (_e) { return { measured: false }; }
  const mounts = Array.isArray(fake && fake.mounts) ? fake.mounts : [];
  const hit = mounts
    .filter((m) => m && typeof m.root === 'string' && Number.isFinite(m.total_bytes) && Number.isFinite(m.free_bytes))
    .filter((m) => p === m.root || p.startsWith(m.root.endsWith('/') ? m.root : `${m.root}/`))
    .sort((a, b) => b.root.length - a.root.length)[0];
  return hit ? { measured: true, total: hit.total_bytes, free: hit.free_bytes } : { measured: false };
}

// {total, free} bytes of the filesystem holding p, or null when it cannot be read. <root>/hetero-wt
// usually does not exist yet, so the real statfs walks up to the nearest existing ancestor — the
// same rule devOfNearestExistingAncestor follows for the device comparison.
function spaceOf(p) {
  const fake = fakeSpace(p);
  if (fake.measured) return { total: fake.total, free: fake.free };
  if (process.env.AUTOPILOT_TEST_FAKE_STATFS) return null; // seam set and unmatched: unmeasurable by decree
  let cur = p;
  for (;;) {
    try {
      const s = fs.statfsSync(cur);
      return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
    } catch (_e) {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
}

// true / false when the filesystem holding p has (or lacks) the room disk-guard demands for its
// size class; null when the space cannot be read, so the caller keeps the device-only answer
// instead of blocking placement on a failed stat (fleet 01MB3NYYH085V4KM5HTBEFVDEY).
function spaceEnough(p) {
  const s = spaceOf(p);
  if (!s || !Number.isFinite(s.total) || !Number.isFinite(s.free)) return null;
  const minGiB = s.total < SMALL_DISK_TOTAL_GIB * GIB ? SMALL_DISK_MIN_FREE_GIB : LARGE_DISK_MIN_FREE_GIB;
  return s.free >= minGiB * GIB;
}

function worktreeTemplate(from, prefix, slug) {
  const name = `${prefix}-${slug.replace(/\//g, '-')}-XXXXXX`;
  const main = mainCheckout(from);
  const temp = path.join(os.tmpdir(), name);
  let fast = fastWorktreeRoot();
  if (fast !== null && main !== null) {
    // fleet 01MB30XNN891MBFXA979TJMBB3: a fast root on the SAME filesystem as the main checkout
    // does not move the worktree off the system disk (a same-disk mount is not a data disk), so it
    // is not chosen — the in-repo / temp placement is kept. The dev comparison runs BEFORE anything
    // is created. A stat failure (no main checkout or an unreadable side) keeps the old behavior.
    // Test seam: AUTOPILOT_TEST_FAST_DEV pins the fast root's dev, because a fixture's "second
    // disk" may live on the same real filesystem as the primary (hooks/tests/resolve-repo-placement.test.sh).
    let fastDev = process.env.AUTOPILOT_TEST_FAST_DEV;
    if (fastDev !== undefined && fastDev !== '') {
      fastDev = Number(fastDev);
      if (!Number.isFinite(fastDev)) fastDev = null;
    } else {
      // <root>/hetero-wt usually does not exist yet: compare the device of its
      // nearest existing ancestor (the root, or higher) instead of dropping the
      // check when the fast root itself is not stat'able.
      fastDev = devOfNearestExistingAncestor(fast);
    }
    let mainDev = null;
    if (fastDev !== null) {
      try { mainDev = fs.statSync(main).dev; } catch (_e) { mainDev = null; }
    }
    if (fastDev !== null && mainDev !== null && fastDev === mainDev) fast = null;
  }
  if (fast !== null && main !== null) {
    // fleet 01MB3NYYH085V4KM5HTBEFVDEY: a different device is not by itself a reason to leave the
    // system disk. Measure `/` (df /) first: when it has room the in-repo placement is kept, and the
    // data disk is only used when `/` is short AND the fast root measurably has room. When both are
    // short the worktree stays in-repo so disk-guard refuses or re-points it explicitly instead of
    // the placement silently filling the data disk. An unreadable side carries no evidence, so it
    // leaves the device-only answer above untouched — a failed stat never blocks placement.
    const systemRoom = spaceEnough(SYSTEM_DISK);
    if (systemRoom === true) fast = null;
    else if (systemRoom === false && spaceEnough(fast) !== true) fast = null;
  }
  if (fast !== null) {
    try {
      fs.mkdirSync(fast, { recursive: true });
      return { template: path.join(fast, name), fallback: false };
    } catch (_err) { /* degrade to the in-repo placement below */ }
  }
  if (main === null) return { template: temp, fallback: true, reason: 'no non-bare main checkout' };
  try {
    fs.mkdirSync(path.join(main, '.claude', 'worktrees'), { recursive: true });
  } catch (err) {
    return { template: temp, fallback: true, reason: `cannot create ${main}/.claude/worktrees (${err.code || err.message})` };
  }
  return { template: path.join(main, '.claude', 'worktrees', name), fallback: false };
}

function sha1(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

// The /clear key: sha1 of the realpath toplevel. hooks/session-handoff.js and session-start.js call
// this instead of hashing on their own.
function clearHandoffKey(repoRoot) {
  return sha1(repoRoot);
}

function handoffPath(from, route, homeDir = os.homedir()) {
  if (route === 'clear') {
    const top = toplevel(from);
    return top ? path.join(homeDir, '.autopilot', 'handoff', `${clearHandoffKey(top)}.md`) : null;
  }
  const identity = repoIdentity(from);
  if (!identity) {
    const cwd = realpathOr(from);
    return path.join(homeDir, '.autopilot', 'handoff-manual', `${path.basename(cwd)}-${sha1(cwd).slice(0, 8)}.md`);
  }
  return path.join(homeDir, '.autopilot', 'handoff-manual', `${repoName(from)}-${sha1(identity).slice(0, 8)}.md`);
}

// The repo's name, the same from every worktree: the main checkout's basename, or for a bare repo
// (no main checkout) the common dir's basename without `.git`.
function repoName(from) {
  const common = realpathOr(git(from, ['rev-parse', '--path-format=absolute', '--git-common-dir']) || from);
  const base = path.basename(common);
  if (base === '.git') return path.basename(path.dirname(common));
  return base.replace(/\.git$/, '') || base;
}

const USAGE = 'usage: resolve-repo-placement.js main [--from <dir>]\n'
  + '       resolve-repo-placement.js worktree --prefix <p> --slug <s> --from <dir>\n'
  + '       resolve-repo-placement.js handoff --route manual|clear [--from <dir>]\n';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!/^--(from|prefix|slug|route)$/.test(key || '') || value === undefined || value === '') return null;
    opts[key.slice(2)] = value;
  }
  return opts;
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }
  const opts = parseArgs(rest);
  if (!opts || !['main', 'worktree', 'handoff'].includes(command)) {
    process.stderr.write(USAGE);
    return 2;
  }
  const from = path.resolve(opts.from || process.cwd());
  if (command === 'main') {
    process.stdout.write(`${JSON.stringify(resolveMain(from))}\n`);
    return 0;
  }
  if (command === 'worktree') {
    if (!opts.from || !opts.prefix || !opts.slug || !/^[A-Za-z0-9._-]+$/.test(opts.prefix)) {
      process.stderr.write(USAGE);
      return 2;
    }
    if (!toplevel(from)) {
      process.stderr.write(`resolve-repo-placement: not inside a git repo: ${from}\n`);
      return 1;
    }
    const answer = worktreeTemplate(from, opts.prefix, opts.slug);
    if (answer.fallback) {
      process.stderr.write(`resolve-repo-placement: ${answer.reason}; worktree stays in the temp dir\n`);
    }
    process.stdout.write(`${answer.template}\n`);
    return 0;
  }
  if (opts.route !== 'manual' && opts.route !== 'clear') {
    process.stderr.write(USAGE);
    return 2;
  }
  const answer = handoffPath(from, opts.route);
  if (answer === null) {
    process.stderr.write(`resolve-repo-placement: not inside a git repo: ${from}\n`);
    return 1;
  }
  process.stdout.write(`${answer}\n`);
  return 0;
}

module.exports = { mainCheckout, resolveMain, behindHint, worktreeTemplate, clearHandoffKey, handoffPath, devOfNearestExistingAncestor };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
