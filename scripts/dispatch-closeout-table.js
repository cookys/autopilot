#!/usr/bin/env node
'use strict';
// scripts/dispatch-closeout-table.js — read-only closeout view over dispatch run manifests (Fleet-Task 01M9J9DD2JRV2SR6NNF9FNSJ6N).
//
// Reads <runs-dir>/*.manifest.json (regular files only), folds them into two tables for the operator/PM:
//   1. runs table   — grouped by (repo, role, runner, entry), most runs first:
//                     repo | role | runner | entry | runs | final_status 分佈 | 有記 worktree |
//                     還在磁碟上 | 還在且分支已合併 | sessions
//   2. disk table   — per common dir, `git worktree list --porcelain` split into main / subagent-rail /
//                     dispatch / other, each with a merged count.
// Ends with the line:  # manifests_read=<n> skipped=<n> runs_dirs=<comma-separated>
//
// Inputs:
//   --runs-dir <dir>   repeatable; REPLACES the default dirs. Default dirs (read only when they exist,
//                      de-duplicated by resolved path, in this order):
//                        $XDG_RUNTIME_DIR/autopilot/autopilot-dispatch-runs
//                          (XDG_RUNTIME_DIR unset -> /run/user/<uid>/autopilot/autopilot-dispatch-runs)
//                        ${TMPDIR:-/tmp}/autopilot-dispatch-runs
//                        $AUTOPILOT_DISPATCH_RUNS_DIR (only when set)
//   --since-hours <N>  default 24. Only manifests whose started_epoch is within N hours of now count.
//                      Missing or unparseable started_epoch (and unreadable/malformed JSON) is skipped
//                      and counted in `skipped`.
//   --json             machine-readable output on stdout instead of the markdown tables.
//   --help             usage.
//
// Manifest fields used: repo_identity ("git-common-dir:<path>" or null), role, runner, final_status
// (absent/null -> "no_end"), worktree, branch, parent_run_id, scope_unit, session_id.
//   repo   = repo_identity minus its prefix; when the path ends in ".git", the parent directory's name,
//            else the path's own basename; "(none)" when repo_identity is missing.
//   entry  = "foreman/batch-child" when parent_run_id is present (non-null, non-empty); scope_unit is the systemd scope name, not a foreman unit,
//            else "direct".
//   merged = `git --git-dir <common-dir> merge-base --is-ancestor <branch> <ref>` returns 0 for any of
//            origin/develop, develop, origin/main, main (first hit wins). One probe per (common-dir,
//            branch), cached. A worktree/branch that cannot be probed counts as NOT merged.
//   disk classes, by worktree path, checked in this order:
//            main           path equals the parent of the common dir
//            subagent-rail  path contains "/.claude/worktrees/"
//            dispatch       path's last segment starts with "hetero-", or path contains "/dispatch"
//            other          anything else
//
// Counting rules:
//   manifests_read = "*.manifest.json" regular files found in the scanned dirs (skipped ones included).
//   skipped        = discovered files that are not valid JSON objects or whose started_epoch is missing
//                    / not a positive finite number.
//   有記 worktree  = manifests with a non-empty worktree string.
//   還在磁碟上     = recorded worktree path still exists on disk (fs.existsSync).
//   還在且分支已合併 = 還在磁碟上 AND the branch probe says merged.
//   sessions       = distinct non-empty session_id values in the group.
//
// READ-ONLY contract: this script never writes, never deletes, never runs `git fetch`, never touches
// ~/.claude. The only git subcommands used are `merge-base --is-ancestor` and `worktree list` (both
// pure reads; GIT_OPTIONAL_LOCKS=0 is exported so git cannot take an opportunistic lock).
//
// Exit codes: 0 ok; 2 bad usage (unknown flag, missing/invalid --since-hours value).
// Node >= 20.10, built-in modules only.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const RUNS_DIR_NAME = 'autopilot-dispatch-runs';
const MERGE_REFS = ['origin/develop', 'develop', 'origin/main', 'main'];
const DISK_CLASSES = ['main', 'subagent-rail', 'dispatch', 'other'];
const USAGE = [
  'usage: node scripts/dispatch-closeout-table.js [--runs-dir <dir>]... [--since-hours <N>] [--json]',
  '',
  '  --runs-dir <dir>    scan this dir instead of the defaults (repeatable)',
  '  --since-hours <N>   only manifests started within the last N hours (default 24)',
  '  --json              JSON output instead of markdown',
  '  -h, --help          this text',
].join('\n');

function die(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { runsDirs: [], sinceHours: 24, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runs-dir') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) die(`--runs-dir needs a directory argument\n${USAGE}`);
      opts.runsDirs.push(v);
    } else if (a.startsWith('--runs-dir=')) {
      const v = a.slice('--runs-dir='.length);
      if (!v) die(`--runs-dir= needs a directory argument\n${USAGE}`);
      opts.runsDirs.push(v);
    } else if (a === '--since-hours') {
      const v = argv[++i];
      if (v === undefined || v.trim() === '' || v.startsWith('--')) die(`--since-hours needs a number\n${USAGE}`);
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) die(`--since-hours must be a finite number >= 0, got "${v}"`);
      opts.sinceHours = n;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '-h' || a === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      die(`unknown argument "${a}"\n${USAGE}`);
    }
  }
  return opts;
}

function defaultRunsDirs(env) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const dirs = [];
  const xdg = env.XDG_RUNTIME_DIR;
  dirs.push(
    xdg
      ? path.join(xdg, 'autopilot', RUNS_DIR_NAME)
      : path.join('/run/user', String(uid), 'autopilot', RUNS_DIR_NAME),
  );
  dirs.push(path.join(env.TMPDIR || '/tmp', RUNS_DIR_NAME));
  if (env.AUTOPILOT_DISPATCH_RUNS_DIR) dirs.push(env.AUTOPILOT_DISPATCH_RUNS_DIR);
  return dirs;
}

// resolved-path de-duplication, order preserved
function dedupeDirs(dirs) {
  const seen = new Set();
  const out = [];
  for (const d of dirs) {
    const r = path.resolve(d);
    if (!seen.has(r)) {
      seen.add(r);
      out.push(r);
    }
  }
  return out;
}

function toEpoch(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number(v) > 0 && Number.isFinite(Number(v))) return Number(v);
  return null;
}

// Returns { manifests, scannedDirs, explicitMissing, discovered, skipped }.
// A dir that does not exist (or cannot be read) is skipped silently when it came from the defaults,
// and named on stderr when it was passed explicitly via --runs-dir.
function readManifests(dirs, explicitDirs) {
  const manifests = [];
  const scannedDirs = [];
  const explicitMissing = [];
  let discovered = 0;
  let skipped = 0;
  for (const d of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (_e) {
      if (explicitDirs.has(d)) explicitMissing.push(d);
      continue;
    }
    scannedDirs.push(d);
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.manifest.json')) continue;
      discovered++;
      let obj;
      try {
        obj = JSON.parse(fs.readFileSync(path.join(d, e.name), 'utf8'));
      } catch (_e) {
        skipped++;
        continue;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        skipped++;
        continue;
      }
      const epoch = toEpoch(obj.started_epoch);
      if (epoch === null) {
        skipped++;
        continue;
      }
      manifests.push({ file: path.join(d, e.name), obj, epoch });
    }
  }
  return { manifests, scannedDirs, explicitMissing, discovered, skipped };
}

function commonDirOf(identity) {
  if (typeof identity !== 'string' || identity === '') return null;
  const p = identity.startsWith('git-common-dir:') ? identity.slice('git-common-dir:'.length) : identity;
  return p === '' ? null : p;
}

function repoName(commonDir) {
  if (!commonDir) return '(none)';
  const base = path.basename(commonDir);
  if (base === '.git') {
    const parent = path.basename(path.dirname(commonDir));
    return parent || commonDir;
  }
  return base || commonDir;
}

function hasValue(v) {
  return v !== null && v !== undefined && String(v) !== '';
}

function entryOf(obj) {
  return hasValue(obj.parent_run_id) ? 'foreman/batch-child' : 'direct';
}

function gitEnv() {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
}

function makeMergeProbe() {
  const cache = new Map();
  return function isMerged(commonDir, branch) {
    if (!commonDir || !branch) return false;
    const key = `${commonDir}\u0000${branch}`;
    if (cache.has(key)) return cache.get(key);
    let merged = false;
    for (const ref of MERGE_REFS) {
      const r = spawnSync('git', ['--git-dir', commonDir, 'merge-base', '--is-ancestor', branch, ref], {
        stdio: 'ignore',
        env: gitEnv(),
      });
      if (r.error) break; // git not runnable at all: stop probing
      if (r.status === 0) {
        merged = true;
        break;
      }
    }
    cache.set(key, merged);
    return merged;
  };
}

// `git --git-dir <dir> worktree list --porcelain` -> { error, worktrees: [{ path, branch }] }
function listWorktrees(commonDir) {
  const r = spawnSync('git', ['--git-dir', commonDir, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
    env: gitEnv(),
  });
  if (r.status !== 0) {
    return { error: (r.stderr || r.error || 'git worktree list failed').toString().trim(), worktrees: [] };
  }
  const worktrees = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) worktrees.push(cur);
      cur = { path: line.slice('worktree '.length), branch: null };
    } else if (cur && line.startsWith('branch ')) {
      const b = line.slice('branch '.length);
      cur.branch = b.startsWith('refs/heads/') ? b.slice('refs/heads/'.length) : b;
    } else if (line.trim() === '') {
      if (cur) {
        worktrees.push(cur);
        cur = null;
      }
    }
  }
  if (cur) worktrees.push(cur);
  return { error: null, worktrees };
}

function classifyWorktree(wtPath, commonDir) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const resolved = real(wtPath);
  if (resolved === real(path.resolve(path.resolve(commonDir), '..'))) return 'main';
  if (resolved.includes('/.claude/worktrees/')) return 'subagent-rail';
  const base = path.basename(resolved);
  if (base.startsWith('hetero-') || resolved.includes('/dispatch')) return 'dispatch';
  return 'other';
}

function cell(v) {
  return String(v === null || v === undefined || v === '' ? '(none)' : v);
}

function mdEscape(s) {
  return String(s).replace(/\|/g, '\\|');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = process.env;
  const explicit = new Set(opts.runsDirs.map((d) => path.resolve(d)));
  const dirs = dedupeDirs(opts.runsDirs.length > 0 ? opts.runsDirs : defaultRunsDirs(env));

  const { manifests, scannedDirs, explicitMissing, discovered, skipped } = readManifests(dirs, explicit);
  for (const d of explicitMissing) {
    process.stderr.write(`warning: --runs-dir ${d} does not exist or is not readable; skipped\n`);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const cutoff = nowSec - opts.sinceHours * 3600;
  const inWindow = manifests.filter((m) => m.epoch >= cutoff);

  const isMerged = makeMergeProbe();

  // ---- runs table ----
  const groups = new Map();
  for (const m of inWindow) {
    const obj = m.obj;
    const commonDir = commonDirOf(obj.repo_identity);
    const repo = repoName(commonDir);
    const role = hasValue(obj.role) ? String(obj.role) : '';
    const runner = hasValue(obj.runner) ? String(obj.runner) : '';
    const entry = entryOf(obj);
    const key = JSON.stringify([repo, role, runner, entry]);
    let g = groups.get(key);
    if (!g) {
      g = {
        repo,
        role,
        runner,
        entry,
        runs: 0,
        final_status: new Map(),
        worktree_recorded: 0,
        on_disk: 0,
        on_disk_merged: 0,
        sessions: new Set(),
      };
      groups.set(key, g);
    }
    g.runs++;
    const status = hasValue(obj.final_status) ? String(obj.final_status) : 'no_end';
    g.final_status.set(status, (g.final_status.get(status) || 0) + 1);
    const wt = hasValue(obj.worktree) ? String(obj.worktree) : '';
    if (wt) {
      g.worktree_recorded++;
      let exists = false;
      try {
        exists = fs.existsSync(wt);
      } catch (_e) {
        exists = false;
      }
      if (exists) {
        g.on_disk++;
        if (isMerged(commonDir, hasValue(obj.branch) ? String(obj.branch) : null)) g.on_disk_merged++;
      }
    }
    if (hasValue(obj.session_id)) g.sessions.add(String(obj.session_id));
  }

  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const runRows = [...groups.values()].sort(
    (a, b) => b.runs - a.runs || cmp(a.repo, b.repo) || cmp(a.role, b.role) || cmp(a.runner, b.runner) || cmp(a.entry, b.entry),
  );
  const statusString = (g) =>
    [...g.final_status.entries()]
      .sort((x, y) => y[1] - x[1] || cmp(x[0], y[0]))
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');

  // ---- disk table ----
  const commonDirs = [...new Set(inWindow.map((m) => commonDirOf(m.obj.repo_identity)).filter(Boolean))].sort(cmp);
  const diskRows = commonDirs.map((commonDir) => {
    const { error, worktrees } = listWorktrees(commonDir);
    const classes = {};
    for (const c of DISK_CLASSES) classes[c] = { total: 0, merged: 0 };
    for (const wt of worktrees) {
      const cls = classifyWorktree(wt.path, commonDir);
      classes[cls].total++;
      if (wt.branch && isMerged(commonDir, wt.branch)) classes[cls].merged++;
    }
    return { repo: repoName(commonDir), common_dir: commonDir, error, classes };
  });

  const footer = `# manifests_read=${discovered} skipped=${skipped} runs_dirs=${scannedDirs.join(',')}`;

  if (opts.json) {
    const out = {
      schema: 1,
      since_hours: opts.sinceHours,
      generated_epoch: nowSec,
      manifests_read: discovered,
      skipped,
      runs_dirs: scannedDirs,
      runs: runRows.map((g) => ({
        repo: g.repo,
        role: g.role,
        runner: g.runner,
        entry: g.entry,
        runs: g.runs,
        final_status: Object.fromEntries(g.final_status),
        worktree_recorded: g.worktree_recorded,
        on_disk: g.on_disk,
        on_disk_merged: g.on_disk_merged,
        sessions: g.sessions.size,
      })),
      disk: diskRows.map((r) => ({ repo: r.repo, common_dir: r.common_dir, error: r.error, classes: r.classes })),
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return;
  }

  const lines = [];
  lines.push(`# dispatch closeout table (since_hours=${opts.sinceHours})`);
  lines.push('');
  lines.push('## runs');
  lines.push('');
  lines.push('| repo | role | runner | entry | runs | final_status 分佈 | 有記 worktree | 還在磁碟上 | 還在且分支已合併 | sessions |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const g of runRows) {
    lines.push(
      `| ${mdEscape(g.repo)} | ${mdEscape(g.role || '(none)')} | ${mdEscape(g.runner || '(none)')} | ${g.entry} | ${g.runs} | ${mdEscape(statusString(g))} | ${g.worktree_recorded} | ${g.on_disk} | ${g.on_disk_merged} | ${g.sessions.size} |`,
    );
  }
  lines.push('');
  lines.push('## disk');
  lines.push('');
  lines.push('| repo | common_dir | class | worktrees | merged |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const r of diskRows) {
    for (const c of DISK_CLASSES) {
      lines.push(`| ${mdEscape(r.repo)} | ${mdEscape(r.common_dir)} | ${c} | ${r.classes[c].total} | ${r.classes[c].merged} |`);
    }
  }
  if (diskRows.some((r) => r.error)) {
    lines.push('');
    for (const r of diskRows.filter((x) => x.error)) {
      lines.push(`warning: git worktree list failed for ${r.common_dir}: ${r.error}`);
    }
  }
  lines.push('');
  lines.push(footer);
  process.stdout.write(`${lines.join('\n')}\n`);
}

main();