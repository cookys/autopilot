#!/usr/bin/env node
'use strict';

// safe-delete.js — the one deletion rule for automatic worktrees and branches.
// A worktree or branch may be deleted ONLY when all three hold:
//   1. merged: every tip (HEAD and its branch tip; the branch tip alone for a
//      branch) is an ancestor of remote origin's develop or main. Remote shas
//      come from `git ls-remote origin refs/heads/develop refs/heads/main`; a
//      missing object is fetched with `--no-tags --no-write-fetch-head --refmap=`.
//      Patch-equivalent, squash and cherry-pick are NOT merged. Unreachable
//      origin, neither branch, or a shallow clone is unknown. A repo with NO
//      origin at all is never deletable (`no_remote_backup`) — a caller's own
//      merge verdict cannot stand in for the remote check (sdgap1-1225).
//   2. clean: `git status --porcelain --ignored --untracked-files=all` has no
//      entry except the root .autopilot-worktree / .autopilot-worktree.lock,
//      an entirely ignored top-level build-output directory (at any depth for
//      `node_modules/` and `target/` only), and IGNORED (`!!`)
//      content inside the explicit build-junk directories — untracked (`??`)
//      content there still counts as dirt (sdgap1-1225). In-progress merge/
//      rebase/cherry-pick/bisect, assume-unchanged/skip-worktree entries still
//      on disk, or a git failure all count as not clean.
//   3. unused: .autopilot-worktree.lock is not held and no process cwd, exe,
//      open fd or mapped file is inside the directory. An unreadable process is
//      not one bucket: kernel threads (stat flags PF_KTHREAD) are skipped; a
//      process of another uid (neither 0 nor ours) is excluded only when a
//      real-path ancestor of the target is owned by us with group/other
//      permissions 0 and no extra ACL, and only after a mountinfo check:
//      that process's mountinfo is compared with this process's (no nsId
//      premise — another account's nsId is unreadable), so a mount on the
//      same device whose filesystem-internal root is the target, inside
//      it, or above it keeps the target even under a private ancestor; an
//      unreadable or unparsable mountinfo on either side, or an alias row
//      in this process's own mountinfo (same device, overlapping root,
//      different mount point), is unknown. A process of another account
//      that already has its working directory inside the target and is
//      unreadable cannot be seen by this tool (known limitation). A root
//      or own-uid process is excluded
//      only when a caller-supplied read-only root query confirms it does not
//      use the target (no query, failure, timeout, malformed output or
//      incomplete coverage all keep it unknown, with needsRootQuery so the
//      reason reports `needs_root_query`); when the only blocker is such an
//      unreadable process, reasons report `needs_root_query` and the output
//      carries `needs_root_query` with the target's full path. Exception
//      (01MB8ZEW5W0N2PQ6699VC4N3CH): the root query command is retired and
//      will not be installed, so `needs_root_query` on its own would keep
//      every tree forever. A tree that is clean, whose commits are on a
//      remote mainline and whose ONLY use reason is `needs_root_query` needs
//      no root process scan: when nothing in it has been written for 24 hours
//      (see idleRemoteBacked) the query is waived — reasons stay empty, the
//      output carries `root_query_waived` instead of `needs_root_query`,
//      deleteWorktree re-runs the same idle test before removing, and a
//      missing-directory registration whose only use reason is
//      `needs_root_query` is pruned as before (no content is left to lose).
//      in_use, use_unknown, a live own-account process and an unreadable
//      mountinfo all keep exactly as before. The root query
//      is one batch per judgment: the command named by the
//      `safe_delete.root_query_command` config key receives the target's
//      symlink-resolved absolute path NUL-separated on stdin (at most 200
//      per batch, 20 s) and answers one JSON line per directory; unset means
//      no query. deleteWorktree judges on a fresh process scan, then —
//      before removing — re-scans the process table and re-checks
//      cleanliness and use on the same context, clearing the cached
//      root-query verdict so the same directory is asked again; the second
//      verdict decides exactly like the first (in_use, unknown, failure,
//      timeout or malformed output all keep) and only clear on BOTH asks
//      deletes. A root or own-uid process that only the re-scan sees is
//      unknown; it is the same process only when pid and start time both
//      match the first snapshot — a reused pid or an unreadable start
//      time is a new process. A
//      process whose mountinfo read fails with ENOENT/ESRCH and whose
//      process directory is gone is treated as not using the target; other
//      read errors stay unknown. A readable process in a different mount
//      namespace keeps the target when a mount on the same device has a
//      filesystem-internal root equal to, under, or above the target's
//      (computed from this process's own mountinfo), or when its mount
//      point sits at or inside the target; rows copied from this
//      process's mountinfo are skipped. An unreadable or unparsable
//      mountinfo on either side, or a
//      target that cannot be converted, is unknown. blockers lists the keeping
//      processes (pid, uid, category).
// Idle days, ticket status and marker contents are never consulted.
//
// CLI (judge only, never deletes):
//   node scripts/lib/safe-delete.js judge --repo <dir>
//        [--worktree <path>]... [--branch <name>]... --json
// Output: one JSON object, schema "autopilot.safe-delete/1".

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { cleanGitEnv } = require('../../src/status/git-env');
const { configPath } = require('./config-path.js');
// Read-only use: checkClean asks worktree-collapse's inspect whether a collapsed
// tree hides a rewritten tracked file behind its skip-worktree bits (strays).
const worktreeCollapse = require('./worktree-collapse.js');
// residuec1-1224 #2: deleteOrphanDir re-verifies the live directory against the
// backup with orphan-backup's own comparison before any removal.
const orphanBackup = require('./orphan-backup.js');
// registered-list mode: the durable removal record goes through the SAME shared
// audit logger every automatic remover uses (worktree-removals.jsonl), extended
// with the registration id this mode ran under.
const { logWorktreeRemoval } = require('./worktree-removal-log.js');
// This seat's own address (FLEET_ADDRESS, else `fleet whoami --session <id>`;
// never guessed). The registration check is judged against it.
const { ownerAddress } = require('./fleet-task.js');

const SCHEMA = 'autopilot.safe-delete/1';
const ROOT_WHITELIST = new Set(['.autopilot-worktree', '.autopilot-worktree.lock']);
// residuec1-1224 #1: the generic build-output directory names whose ENTIRE ignored TOP-LEVEL
// directory is exempt from the dirty judgment. Shared by statusPathExempt — the only copy.
const AUTO_CLEAN_IGNORED_DIRS = new Set(['node_modules', 'target', 'dist', 'build', '.venv', '__pycache__', '.pytest_cache', '.next', 'coverage']);
const DEFAULT_BUILD_JUNK = ['target/', '.target-local/', 'node_modules/', 'build/', 'dist/', '.venv/', '__pycache__', '.pytest_cache/', '.next/', 'coverage/'];
const UNMERGED_LIMIT = 20;
const GONE_CODES = new Set(['ENOENT', 'ESRCH']);
const PF_KTHREAD = 0x00200000;
const ROOT_QUERY_TIMEOUT_MS = 20000;
const ROOT_QUERY_BATCH = 200;
const ROOT_QUERY_CONFIG_KEY = 'safe_delete.root_query_command';
const BLOCKER_LIMIT = 5;
const PROTECTED_BRANCHES = new Set(['develop', 'main']);
// registered-list mode: both fleet asks (task approvals, whoami) sit under the
// same 10 s cap; a failure, a timeout or an unreadable answer fails the
// registration check closed.
const REGISTRATION_TIMEOUT_MS = 10000;
// Taipei is UTC+8 year-round (no DST); the deadline 「到 MM-DD HH:MM」 reads in it.
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const REASON_CODES = new Set([
  'not_merged',
  'merge_unknown',
  // sdgap1-1225 #1: the repo has no origin at all — nothing remote to merge
  // into, so the caller's merge verdict can never stand in (沒有遠端備份).
  'no_remote_backup',
  'dirty',
  'dirty_ignored',
  'collapsed_stray',
  'status_unknown',
  'in_use',
  'use_unknown',
  'partial_removal',
  'needs_root_query',
  'parent_repo_missing',
  'git_metadata_missing',
  'checked_out',
  'main_worktree',
  'head_changed',
  'head_unknown',
  'tampered',
  // residued6-1224: final pre-deletion re-checks.
  'registration_changed',
  'tip_changed',
  'source_changed',
  'backup_changed',
  // registered-list mode (01MAEJYZDRT45WT106MRXJZZ9K): the registered branch
  // leg that REPLACES the merged-to-mainline leg, and the batch-wide gate.
  'not_on_registered_branch',
  'registration_invalid',
  'removal_record_failed',
  // 01MAW5KDN37R35MB6QM8S6RJ79: the ref resolves (rev-parse is happy) but its tip
  // object is not a readable COMMIT — `cat-file -t` fails or answers something
  // else. Deleting such a branch destroys the last record of a commit the main
  // repo can no longer read (same incident family as the dispatch archive loss).
  'commit_unreadable_in_main_repo',
]);

function gitEnv(opts = {}) {
  const env = cleanGitEnv(opts.env || process.env);
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_NO_REPLACE_OBJECTS = '1';
  env.GIT_GRAFT_FILE = '/dev/null';
  // An EMPTY GIT_ALLOW_PROTOCOL means "no transport at all" and outranks every
  // protocol.file.allow config, so a local-path origin could never be judged
  // (ls-remote fails => merge_unknown => nothing is ever deletable). Drop only
  // the empty form; a caller's real restriction (e.g. "https") is kept.
  if (env.GIT_ALLOW_PROTOCOL === '') delete env.GIT_ALLOW_PROTOCOL;
  return env;
}

function gitCeiling(cwd) {
  let real;
  try { real = fs.realpathSync(cwd); } catch { real = path.resolve(cwd); }
  return path.dirname(real);
}

function git(cwd, args, opts = {}) {
  const env = gitEnv(opts);
  env.GIT_CEILING_DIRECTORIES = gitCeiling(cwd);
  const prefix = [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null',
    // A local-path origin (the fixtures and single-host checkouts) is judged by
    // ls-remote like any remote; without this git >= 2.38.1 refuses the file
    // transport and every merge verdict would read merge_unknown. Same flag the
    // sweep's own git() passes.
    '-c', 'protocol.file.allow=always',
  ];
  const extraConfigs = Array.isArray(opts.configs)
    ? opts.configs.flatMap((pair) => ['-c', pair])
    : [];
  const r = spawnSync('git', [...prefix, '-C', cwd, ...extraConfigs, ...args], {
    encoding: 'utf8',
    env,
    timeout: opts.timeout || 30000,
    maxBuffer: 64 << 20,
    input: opts.input,
  });
  return {
    status: r.status == null ? 1 : r.status,
    stdout: opts.raw ? (r.stdout || '') : (r.stdout || '').trim(),
    stderr: (r.stderr || '').trim(),
    error: r.error || null,
  };
}

function normalizeBranch(name) {
  return String(name || '').trim().replace(/^refs\/heads\//, '');
}

function createContext(opts = {}) {
  return {
    procRoot: opts.procRoot || '/proc',
    procSnapshot: opts.procSnapshot || null,
    rootQueryCommand: opts.rootQueryCommand || null,
    rootQueryResults: opts.rootQueryResults || new Map(),
    rootQueryPids: opts.rootQueryPids || null,
    rootQueryBatchCache: new Map(),
    rootQueryCommandCache: new Map(),
    configFile: opts.configFile || null,
    // Test seam for removeWorktreeUnderLock: production default is 60000,
    // tests inject a short value so a hanging git shim times out fast.
    // Not a judgment bypass: it never changes what is deletable.
    removeTimeoutMs: opts.removeTimeoutMs || 60000,
    // Test seam for the registered-list remote leg: a remote URL that
    // resolves to a path on this machine judges NOT backed up. Only direct
    // callers (tests) may set it; no CLI flag turns it on.
    allowLocalRemote: false,
    remoteCache: new Map(),
    defaultBranchCache: new Map(),
    junkCache: new Map(),
    // Test seam: injected re-check delay (called with the resolved ms).
    // Production default waits DEFAULT_RECHECK_DELAY_MS between the first
    // judgment and the pre-delete re-check; see awaitRecheckDelay.
    recheckDelay: typeof opts.recheckDelay === 'function' ? opts.recheckDelay : null,
  };
}

// Seconds-scale gap between the first judgment and the pre-delete
// re-judgment on delete paths only, so a state change (dirty file, new
// process, moved tip) has time to become visible to the second query.
// Judge-only paths never call this. Default 2000ms; override with
// AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS (integer >= 0; 0 disables).
const DEFAULT_RECHECK_DELAY_MS = 2000;

function recheckDelayMs(env = process.env) {
  const raw = env && env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS;
  // Strict decimal only: Number(' ') === 0 would silently disable the gap,
  // and '0x10'/'1e3' are not the documented integer contract.
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return DEFAULT_RECHECK_DELAY_MS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_RECHECK_DELAY_MS;
}

function awaitRecheckDelay(ctx, env = process.env) {
  const ms = recheckDelayMs(env);
  if (ctx && typeof ctx.recheckDelay === 'function') {
    ctx.recheckDelay(ms);
    return ms;
  }
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  return ms;
}

function normalizeCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') return createContext();
  if (!ctx.procRoot) ctx.procRoot = '/proc';
  if (!Object.prototype.hasOwnProperty.call(ctx, 'rootQueryCommand')) ctx.rootQueryCommand = null;
  if (!Object.prototype.hasOwnProperty.call(ctx, 'rootQueryPids')) ctx.rootQueryPids = null;
  if (!(ctx.rootQueryResults instanceof Map)) ctx.rootQueryResults = new Map();
  if (!(ctx.rootQueryBatchCache instanceof Map)) ctx.rootQueryBatchCache = new Map();
  if (!(ctx.rootQueryCommandCache instanceof Map)) ctx.rootQueryCommandCache = new Map();
  if (!Object.prototype.hasOwnProperty.call(ctx, 'configFile')) ctx.configFile = null;
  if (!(ctx.remoteCache instanceof Map)) ctx.remoteCache = new Map();
  if (!(ctx.defaultBranchCache instanceof Map)) ctx.defaultBranchCache = new Map();
  if (!(ctx.junkCache instanceof Map)) ctx.junkCache = new Map();
  if (!Object.prototype.hasOwnProperty.call(ctx, 'procSnapshot')) ctx.procSnapshot = null;
  if (!Object.prototype.hasOwnProperty.call(ctx, 'recheckDelay')) ctx.recheckDelay = null;
  return ctx;
}

function dedupeReasons(reasons) {
  const out = [];
  for (const reason of reasons) {
    if (reason && REASON_CODES.has(reason) && !out.includes(reason)) out.push(reason);
  }
  return out;
}

function finish(result, reasons) {
  const deduped = dedupeReasons(reasons);
  // `needs_root_query` is only the sole reason when it is the one thing
  // blocking the deletion. With any other reason present it falls back to
  // the generic `use_unknown` and carries no needs_root_query list.
  if (deduped.includes('needs_root_query') && deduped.length > 1) {
    result.reasons = dedupeReasons(deduped.map((r) => (r === 'needs_root_query' ? 'use_unknown' : r)));
    delete result.needs_root_query;
  } else {
    result.reasons = deduped;
  }
  result.deletable = result.reasons.length === 0;
  return result;
}

function emptyUnmerged() {
  return { total: 0, commits: [] };
}

function parseWorktreeList(repo) {
  const r = git(repo, ['worktree', 'list', '--porcelain', '-z'], { raw: true });
  if (r.status !== 0) return null;
  const tokens = r.stdout ? r.stdout.split('\0') : [];
  const out = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.path) out.push(cur);
    cur = null;
  };
  for (const token of tokens) {
    if (token === '') {
      flush();
      continue;
    }
    if (token.startsWith('worktree ')) {
      flush();
      cur = {
        path: token.slice(9),
        head: null,
        branch: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
    } else if (cur) {
      if (token.startsWith('HEAD ')) cur.head = token.slice(5);
      else if (token.startsWith('branch ')) cur.branch = normalizeBranch(token.slice(7));
      else if (token === 'detached') cur.detached = true;
      else if (token === 'bare') cur.bare = true;
      else if (token === 'locked' || token.startsWith('locked ')) cur.locked = true;
      else if (token === 'prunable' || token.startsWith('prunable ')) cur.prunable = true;
    }
  }
  flush();
  return out;
}

function isAbsentPath(p) {
  try {
    fs.lstatSync(p);
    return false;
  } catch (e) {
    const code = codeOf(e);
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

// Missing-dir prune: drop only git's registration for a worktree whose
// directory is genuinely gone. Every leg must read cleanly; any read
// that fails closed (locked marker, in-use process table, unparseable
// registration) keeps the registration untouched. The removal itself is
// `git worktree remove <path>` (residuec1-1224 #3: never --force — a
// directory that reappeared dirty between the checks is kept, and git
// refuses it), which git accepts for a missing directory and which drops
// exactly that registration — never a hand deletion of the admin directory.
// residuec1-1224 #4b: a missing-dir registration may hold the ONLY reference
// to a detached, unmerged commit. Its HEAD — read from the registration's own
// gitdir — must be an ancestor of a remote mainline before the registration
// is dropped; anything else keeps it (not_merged) or stays unknown
// (merge_unknown) and keeps.
// residued7-1224 #1: `tipOverride` lets the prune feed the tip it snapshotted
// BEFORE the judgment ran, so the merge verdict is issued for exactly the
// recorded commit — never for a fresh (possibly moved) read.
function missingDirMergeReasons(repo, adminDir, c, tipOverride) {
  let tip = tipOverride;
  if (tipOverride === undefined) {
    let head;
    try {
      head = fs.readFileSync(path.join(adminDir, 'HEAD'), 'utf8').trim();
    } catch {
      return ['merge_unknown'];
    }
    tip = head;
    if (head.startsWith('ref: ')) {
      const r = git(repo, ['rev-parse', '--verify', '--quiet', `${head.slice(5).trim()}^{commit}`]);
      if (r.status !== 0 || !r.stdout) return ['merge_unknown'];
      tip = r.stdout;
    } else if (!/^[0-9a-f]{7,64}$/i.test(tip)) {
      return ['merge_unknown'];
    }
  }
  if (!tip) return ['merge_unknown'];
  const merge = checkMerged(repo, [tip], c);
  if (merge.status === 'merged') return [];
  if (merge.status === 'not_merged') return ['not_merged'];
  return ['merge_unknown'];
}

// residued6-1224 #1: resolve a registration HEAD (a raw sha or `ref: <ref>`)
// to the commit it names, or null when it cannot be resolved. Mirrors the
// resolution missingDirMergeReasons performs.
function adminHeadTip(repo, headText) {
  const head = String(headText || '').trim();
  if (!head) return null;
  if (!head.startsWith('ref: ')) return /^[0-9a-f]{7,64}$/i.test(head) ? head : null;
  const r = git(repo, ['rev-parse', '--verify', '--quiet', `${head.slice(5).trim()}^{commit}`]);
  return r.status === 0 && r.stdout ? r.stdout : null;
}

// Judgment-only counterpart of pruneMissingWorktree: the same legs,
// minus the git call. deletable reports what prune would do now.
function judgeMissingDir({ repo: repoArg, path: worktreePath, ctx } = {}) {
  const c = normalizeCtx(ctx);
  if (!worktreePath || typeof worktreePath !== 'string'
      || !repoArg || typeof repoArg !== 'string') {
    return { deletable: false, reasons: ['git_metadata_missing'], removed: false };
  }
  const wt = path.resolve(worktreePath);
  const repo = path.resolve(repoArg);
  if (!isAbsentPath(wt)) return { deletable: false, reasons: ['git_metadata_missing'], removed: false };
  if (!gitRepoAvailable(repo)) return { deletable: false, reasons: ['parent_repo_missing'], removed: false };
  const commonDir = gitCommonDir(repo);
  if (!commonDir) return { deletable: false, reasons: ['git_metadata_missing'], removed: false };
  const admin = findWorktreeAdminDir(commonDir, wt);
  if (admin.state === 'unknown') return { deletable: false, reasons: ['status_unknown'], removed: false };
  if (admin.state === 'absent') return { deletable: false, reasons: [], removed: false };
  const reasons = [];
  try {
    fs.statSync(path.join(admin.dir, 'locked'));
    reasons.push('in_use');
  } catch (e) {
    if (codeOf(e) !== 'ENOENT' && codeOf(e) !== 'ENOTDIR') reasons.push('use_unknown');
  }
  // residuec1-1224 #4b: the remote-ancestor leg — same rule as the prune.
  reasons.push(...missingDirMergeReasons(repo, admin.dir, c));
  const use = checkUse(wt, c);
  reasons.push(...use.reasons);
  return {
    deletable: reasons.length === 0,
    reasons: dedupeReasons(reasons),
    removed: false,
    blockers: use.blockers || [],
    blocker_total: use.blockerTotal || 0,
    ...(use.needs_root_query ? { needs_root_query: use.needs_root_query } : {}),
  };
}

// residuec1-1224 #2: re-verify the CURRENT directory against the backup with
// orphan-backup's own comparison before any deletion. The archive is extracted
// and matched path by path against a fresh walk of the live directory (the
// same exclusion rule backupDir used). Anything added, modified or removed
// after the backup — or an archive that is not a valid backup at all — keeps.
function backupMatchesDir(archive, dir) {
  let exclusions;
  try {
    exclusions = orphanBackup.buildExclusions(dir);
  } catch (e) {
    return { ok: false, why: `exclusions:${codeOf(e)}` };
  }
  if (exclusions.issues && exclusions.issues.length) return { ok: false, why: exclusions.issues[0].reason };
  let walk;
  try {
    walk = orphanBackup.walkTree(dir, new Set(exclusions.keys()));
  } catch (e) {
    return { ok: false, why: `walk:${codeOf(e)}` };
  }
  if (walk.issues && walk.issues.length) return { ok: false, why: walk.issues[0].reason };
  if (walk.dirChanged && walk.dirChanged.length) return { ok: false, why: 'changed_during_walk' };
  const verdict = orphanBackup.verifyArchive(archive, dir, walk);
  // residued6-1224 #3: the verified walk doubles as the source listing the
  // final pre-removal re-list is compared against.
  return verdict.ok ? { ok: true, listing: walk } : { ok: false, why: verdict.why || 'archive_mismatch' };
}

// The backup must live OUTSIDE the directory it backs up: an archive inside
// the target is part of what a removal would delete. Both sides are compared
// as REAL paths (a symlinked archive whose target sits inside the target
// counts inside); a side that cannot be resolved may be inside — keep. Only
// `..` or a `../` prefix proves "outside": a name that merely STARTS with two
// dots (`..backup` inside the target) is not an escape.
function backupInsideTarget(archive, dir) {
  let realArchive;
  let realDir;
  try { realArchive = fs.realpathSync(archive); } catch { return true; }
  try { realDir = fs.realpathSync(dir); } catch { return true; }
  const rel = path.relative(realDir, realArchive);
  if (rel === '' || path.isAbsolute(rel)) return rel === '';
  return !(rel === '..' || rel.startsWith(`..${path.sep}`));
}

// Judgment-only counterpart of deleteOrphanDir: same legs, no removal.
function judgeOrphanDir({ path: dirPath, backup, ctx } = {}) {
  const c = normalizeCtx(ctx);
  if (!dirPath || typeof dirPath !== 'string') {
    return { deletable: false, reasons: ['git_metadata_missing'], removed: false };
  }
  const dir = path.resolve(dirPath);
  let st;
  try { st = fs.lstatSync(dir); } catch { return { deletable: false, reasons: ['git_metadata_missing'], removed: false }; }
  if (!st.isDirectory() || st.isSymbolicLink()) return { deletable: false, reasons: ['git_metadata_missing'], removed: false };
  const parsed = parseGitFile(dir);
  if (parsed.kind === 'tampered') return { deletable: false, reasons: ['tampered'], removed: false };
  if (parsed.kind !== 'file') return { deletable: false, reasons: ['git_metadata_missing'], removed: false };
  if (parsed.gitdirExists) return { deletable: false, reasons: ['git_metadata_missing'], removed: false };
  if (parsed.gitdirError) return { deletable: false, reasons: ['status_unknown'], removed: false, error: `gitdir_unreadable:${parsed.gitdirError}` };
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (myUid != null && st.uid !== myUid) return { deletable: false, reasons: ['use_unknown'], removed: false };
  if (!backup || typeof backup !== 'object'
      || typeof backup.archive !== 'string' || !backup.archive
      || typeof backup.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(backup.sha256)) {
    return { deletable: false, reasons: ['status_unknown'], removed: false };
  }
  const archive = path.resolve(backup.archive);
  let archiveStat;
  try { archiveStat = fs.lstatSync(archive); } catch { return { deletable: false, reasons: ['status_unknown'], removed: false }; }
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink()) return { deletable: false, reasons: ['status_unknown'], removed: false };
  if (sha256File(archive) !== String(backup.sha256).toLowerCase()) {
    return { deletable: false, reasons: ['status_unknown'], removed: false };
  }
  if (backupInsideTarget(archive, dir)) {
    return { deletable: false, reasons: ['status_unknown'], removed: false, error: 'backup_inside_target' };
  }
  const match = backupMatchesDir(archive, dir);
  if (!match.ok) {
    return { deletable: false, reasons: ['status_unknown'], removed: false, error: `backup_mismatch:${match.why}` };
  }
  if (parsed.owner) {
    let list = null;
    try { list = parseWorktreeList(parsed.owner); } catch { list = null; }
    if (list) {
      if (list.some((item) => samePath(item.path, dir))) {
        return { deletable: false, reasons: ['git_metadata_missing'], removed: false };
      }
    } else if (gitRepoAvailable(parsed.owner)) {
      return { deletable: false, reasons: ['status_unknown'], removed: false };
    }
  }
  const use = checkUse(dir, c);
  if (use.reasons.length > 0) {
    return {
      deletable: false,
      reasons: dedupeReasons(use.reasons),
      removed: false,
      blockers: use.blockers || [],
      blocker_total: use.blockerTotal || 0,
      ...(use.needs_root_query ? { needs_root_query: use.needs_root_query } : {}),
    };
  }
  return { deletable: true, reasons: [], removed: false };
}

function pruneMissingWorktree({ repo: repoArg, path: worktreePath, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const result = { removed: false, reasons: [] };
  const reasons = [];
  if (!worktreePath || typeof worktreePath !== 'string'
      || !repoArg || typeof repoArg !== 'string') {
    reasons.push('git_metadata_missing');
    return { ...result, reasons, deletable: false };
  }
  const wt = path.resolve(worktreePath);
  const repo = path.resolve(repoArg);
  // Leg 1: the path must actually be absent. A present path is not a
  // missing-dir at all — keep the registration.
  if (!isAbsentPath(wt)) {
    reasons.push('git_metadata_missing');
    return { ...result, reasons, deletable: false };
  }
  // Leg 2: the repo must be a real repo and the registration must point
  // back at this exact path. Anything else is not provably ours to drop.
  if (!gitRepoAvailable(repo)) {
    reasons.push('parent_repo_missing');
    return { ...result, reasons, deletable: false };
  }
  const commonDir = gitCommonDir(repo);
  if (!commonDir) {
    reasons.push('git_metadata_missing');
    return { ...result, reasons, deletable: false };
  }
  const admin = findWorktreeAdminDir(commonDir, wt);
  if (admin.state === 'unknown') {
    reasons.push('status_unknown');
    return { ...result, reasons, deletable: false };
  }
  if (admin.state === 'absent') {
    // No registration exists — nothing to prune, and nothing was deleted.
    return { ...result, reasons: [], deletable: false };
  }
  // residued7-1224 #1: snapshot the registration BEFORE any judgment leg
  // runs — the admin directory's identity (dev, ino) and the exact HEAD
  // content plus the commit it resolves to. The merge judgment below is fed
  // that commit rather than a fresh read, so what is judged is what was
  // recorded here; the re-read right before the removal compares against it.
  let regStat;
  let regHead;
  try {
    regStat = fs.lstatSync(admin.dir);
    regHead = fs.readFileSync(path.join(admin.dir, 'HEAD'), 'utf8');
  } catch {
    return { ...result, reasons: ['status_unknown'], deletable: false };
  }
  const regTip = adminHeadTip(repo, regHead);
  // Leg 3: a locked registration is never pruned. An unreadable marker
  // file (not ENOENT) is unknown, not unlocked.
  try {
    fs.statSync(path.join(admin.dir, 'locked'));
    reasons.push('in_use');
  } catch (e) {
    if (codeOf(e) !== 'ENOENT' && codeOf(e) !== 'ENOTDIR') reasons.push('use_unknown');
  }
  // Leg 3b (residuec1-1224 #4b): the registration's HEAD must be an ancestor
  // of a remote mainline — a detached, unmerged commit's only reference may
  // be this registration. not_merged / merge_unknown both keep. The verdict
  // is issued for the snapshotted tip, not a fresh read.
  reasons.push(...missingDirMergeReasons(repo, admin.dir, c, regTip));
  // Leg 4: no process may have its working directory or an open file
  // under the (absent) path. checkUse on a missing path reads only the
  // process table, the lock file and mounts; any use or unknown keeps.
  // 01MB8ZEW5W0N2PQ6699VC4N3CH: the directory is already gone, so no
  // content can be lost by dropping the registration — an unreadable root
  // process that is the ONLY use reason no longer keeps it. Every other
  // reason (in_use, use_unknown, the merge legs, the lock) keeps exactly
  // as before.
  const use = checkUse(wt, c);
  const onlyRootQuery = use.reasons.length === 1 && use.reasons[0] === 'needs_root_query';
  if (use.reasons.length > 0 && !onlyRootQuery) reasons.push(...use.reasons);
  if (reasons.length > 0) {
    return {
      ...result,
      reasons: dedupeReasons(reasons),
      deletable: false,
      blockers: use.blockers || [],
      blocker_total: use.blockerTotal || 0,
      ...(use.needs_root_query ? { needs_root_query: use.needs_root_query } : {}),
    };
  }
  // Re-verify absence immediately before the git call: a path that came
  // back into existence between the checks is no longer a missing-dir.
  if (!isAbsentPath(wt)) {
    return { ...result, reasons: ['git_metadata_missing'], deletable: false };
  }
  // residued7-1224 #1: every check is done and the removal is the only step
  // left. Only NOW re-read the registration and compare it with the
  // pre-judgment snapshot: a different identity (dev, ino), different HEAD
  // content, a different resolved commit — or any read failure — keeps the
  // registration (registration_changed). No check of any cost runs after
  // this point.
  let nowReg;
  try { nowReg = fs.lstatSync(admin.dir); } catch { nowReg = null; }
  let nowHead = null;
  if (nowReg) {
    try { nowHead = fs.readFileSync(path.join(admin.dir, 'HEAD'), 'utf8'); } catch { nowHead = null; }
  }
  if (!nowReg
      || nowReg.dev !== regStat.dev || nowReg.ino !== regStat.ino
      || nowHead === null
      || nowHead !== regHead
      || adminHeadTip(repo, nowHead) !== regTip) {
    return { ...result, reasons: ['registration_changed'], deletable: false };
  }
  const r = git(repo, ['worktree', 'remove', wt]);
  if (r.status !== 0) {
    return {
      ...result,
      reasons: ['git_metadata_missing'],
      deletable: false,
      error: r.stderr || r.stdout || 'worktree_prune_failed',
    };
  }
  const after = findWorktreeAdminDir(commonDir, wt);
  if (after.state === 'found') {
    return { ...result, reasons: ['git_metadata_missing'], deletable: false, error: 'registration_remains' };
  }
  if (after.state === 'unknown') {
    return { ...result, reasons: ['status_unknown'], deletable: false, error: 'registration_unknown' };
  }
  return { ...result, removed: true, reasons: [], deletable: true };
}

function operationBranchNames(gitDir) {
  const names = [];
  let unknown = false;
  for (const rel of [['rebase-merge', 'head-name'], ['rebase-apply', 'head-name'], ['BISECT_START']]) {
    try {
      const raw = fs.readFileSync(path.join(gitDir, ...rel), 'utf8').trim();
      if (raw) names.push(normalizeBranch(raw));
    } catch (e) {
      const code = codeOf(e);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') unknown = true;
    }
  }
  return { names, unknown };
}

function findWorktreeAdminDir(commonDir, worktreePath) {
  if (!path.isAbsolute(worktreePath)) return { state: 'unknown' };
  if (!commonDir) return { state: 'unknown' };
  const root = path.join(path.resolve(worktreePath), '.git');
  let names;
  try {
    names = fs.readdirSync(path.join(commonDir, 'worktrees'));
  } catch (e) {
    const code = codeOf(e);
    return { state: code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unknown' };
  }
  for (const name of names) {
    const dir = path.join(commonDir, 'worktrees', name);
    let pointer;
    try {
      pointer = fs.readFileSync(path.join(dir, 'gitdir'), 'utf8').trim();
    } catch (e) {
      const code = codeOf(e);
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      return { state: 'unknown' };
    }
    if (samePath(path.resolve(dir, pointer), root)) return { state: 'found', dir };
  }
  return { state: 'absent' };
}

function branchHeldByOperation(list, branch, commonDir) {
  let held = false;
  let unknown = false;
  for (const item of list) {
    if (!item || !item.path) continue;
    // git 2.48+ prints absolute paths here; a relative path is not resolved, the branch is kept.
    if (!path.isAbsolute(item.path)) { unknown = true; continue; }
    const prunableMissing = item.prunable === true && isAbsentPath(item.path);
    let gitDir = null;
    if (prunableMissing) {
      const admin = findWorktreeAdminDir(commonDir, item.path);
      if (admin.state === 'found') gitDir = admin.dir;
      else if (admin.state === 'unknown') unknown = true;
      if (!gitDir) continue;
    } else {
      const parsed = parseGitFile(item.path);
      if (parsed.kind === 'file' && parsed.gitdirExists) gitDir = parsed.gitdir;
      else if (parsed.kind === 'directory') {
        const r = git(item.path, ['rev-parse', '--absolute-git-dir']);
        if (r.status === 0 && r.stdout) gitDir = r.stdout;
      }
      if (!gitDir && item.bare) {
        try { if (fs.statSync(item.path).isDirectory()) gitDir = item.path; } catch { /* unknown below */ }
      }
      if (!gitDir) { unknown = true; continue; }
    }
    const op = operationBranchNames(gitDir);
    if (op.unknown) unknown = true;
    if (op.names.includes(branch)) held = true;
  }
  return { held, unknown };
}

function gitCommonDir(repo) {
  const r = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return r.status === 0 && r.stdout ? r.stdout : null;
}

function samePath(a, b) {
  const canon = (p) => {
    const abs = path.resolve(p);
    try { return fs.realpathSync(abs); } catch {
      try { return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch { return abs; }
    }
  };
  return canon(a) === canon(b);
}

function gitRepoAvailable(repo) {
  if (!repo || !fs.existsSync(repo)) return false;
  try {
    if (!fs.statSync(repo).isDirectory()) return false;
  } catch { return false; }
  const top = git(repo, ['rev-parse', '--show-toplevel']);
  if (top.status === 0 && top.stdout && samePath(top.stdout, repo)) return true;
  const bare = git(repo, ['rev-parse', '--is-bare-repository']);
  if (bare.status === 0 && bare.stdout === 'true') {
    const gd = git(repo, ['rev-parse', '--path-format=absolute', '--git-dir']);
    if (gd.status === 0 && gd.stdout && samePath(gd.stdout, repo)) return true;
  }
  return false;
}

function parseGitFile(worktree) {
  const file = path.join(worktree, '.git');
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    return { kind: 'missing', error: e };
  }
  if (st.isDirectory()) return { kind: 'directory' };
  if (!st.isFile()) return { kind: 'invalid' };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { kind: 'invalid', error: e }; }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return { kind: 'invalid' };
  let realWorktree;
  try { realWorktree = fs.realpathSync(worktree); } catch { realWorktree = path.resolve(worktree); }
  const gitdir = path.resolve(realWorktree, m[1]);
  let gitdirStat = null;
  let gitdirError = null;
  try {
    gitdirStat = fs.statSync(gitdir);
  } catch (e) {
    // residuec1-1224 #2: only ENOENT/ENOTDIR mean the parent repo is gone
    // (the orphan case itself). EACCES and friends mean the gitdir exists
    // but cannot be read — a LIVE worktree whose registration is temporarily
    // unreadable; the orphan path must keep it, never treat it as an orphan.
    if (codeOf(e) !== 'ENOENT' && codeOf(e) !== 'ENOTDIR') gitdirError = codeOf(e);
    // absent: not tampered, parent repo is simply gone
  }
  if (gitdirStat && !gitdirStat.isDirectory()) return { kind: 'tampered', gitdir };
  const gitdirExists = gitdirStat !== null;
  // A .git file that points at a real gitdir whose own `gitdir` pointer
  // does not come back at this worktree has been edited or replaced; git
  // itself would refuse it. Only a readable pointer that resolves away
  // from this worktree counts: an unreadable or missing pointer stays
  // unknown, never tampered.
  if (gitdirStat) {
    let back;
    try { back = fs.readFileSync(path.join(gitdir, 'gitdir'), 'utf8').trim(); } catch { back = null; }
    if (back) {
      const backResolved = path.resolve(gitdir, back);
      let backReal = null;
      try { backReal = fs.realpathSync(backResolved); } catch { backReal = backResolved; }
      if (backReal !== `${realWorktree}${path.sep}.git`) return { kind: 'tampered', gitdir };
    }
  }
  const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
  const idx = gitdir.indexOf(marker);
  const owner = idx === -1 ? null : gitdir.slice(0, idx);
  return { kind: 'file', gitdir, gitdirExists, owner, gitdirError };
}

function originDefaultBranch(repo, ctx) {
  const key = path.resolve(repo);
  if (ctx.defaultBranchCache.has(key)) return ctx.defaultBranchCache.get(key);
  let name = null;
  const remote = git(repo, ['ls-remote', '--symref', 'origin', 'HEAD'], { timeout: 30000 });
  if (remote.status === 0) {
    const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(remote.stdout);
    const hasHead = /^[0-9a-f]{7,64}\s+HEAD$/m.test(remote.stdout);
    if (m && hasHead) name = m[1];
  }
  ctx.defaultBranchCache.set(key, name);
  return name;
}

function getRemoteTrunk(repo, ctx) {
  const key = path.resolve(repo);
  if (ctx.remoteCache.has(key)) return ctx.remoteCache.get(key);
  const result = { ok: false, targets: [], partialUnknown: false, reason: null };
  const shallow = git(repo, ['rev-parse', '--is-shallow-repository']);
  if (shallow.status !== 0) { result.reason = 'shallow_unknown'; ctx.remoteCache.set(key, result); return result; }
  if (shallow.stdout === 'true') { result.reason = 'shallow'; ctx.remoteCache.set(key, result); return result; }
  const origin = git(repo, ['remote', 'get-url', 'origin']);
  if (origin.status !== 0 || !origin.stdout) { result.reason = 'no_origin'; ctx.remoteCache.set(key, result); return result; }
  const ls = git(repo, ['ls-remote', 'origin', 'refs/heads/develop', 'refs/heads/main'], { timeout: 60000 });
  if (ls.status !== 0) { result.reason = 'ls_remote_failed'; ctx.remoteCache.set(key, result); return result; }
  const refs = [];
  for (const line of ls.stdout.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    if (parts[1] === 'refs/heads/develop' || parts[1] === 'refs/heads/main') {
      if (/^[0-9a-f]{7,64}$/i.test(parts[0])) refs.push({ ref: parts[1], sha: parts[0] });
    }
  }
  if (refs.length === 0) { result.reason = 'no_trunk_refs'; ctx.remoteCache.set(key, result); return result; }
  for (const entry of refs) {
    let present = git(repo, ['cat-file', '-e', `${entry.sha}^{commit}`]).status === 0;
    if (!present) {
      const fetched = git(repo, [
        'fetch', '--no-tags', '--no-write-fetch-head', '--refmap=',
        'origin', entry.ref,
      ], { timeout: 120000 });
      if (fetched.status !== 0) {
        result.partialUnknown = true;
        continue;
      }
      present = git(repo, ['cat-file', '-e', `${entry.sha}^{commit}`]).status === 0;
    }
    if (!present) {
      result.partialUnknown = true;
      continue;
    }
    result.targets.push(entry.sha);
  }
  result.targets = [...new Set(result.targets)];
  if (result.targets.length === 0) {
    result.ok = false;
    result.reason = 'trunk_objects_unavailable';
    ctx.remoteCache.set(key, result);
    return result;
  }
  result.ok = true;
  ctx.remoteCache.set(key, result);
  return result;
}

// residued11-1224: the ONE origin-read judgment, shared by judgeWorktree and judgeBranch
// (one copy, one behavior), still in THREE states. 'no': the remote list READS clean (exit 0 —
// the config was readable) and does not list origin — the tree and branch KEEP with
// no_remote_backup (sdgap1-1225: a caller's merge verdict can no longer stand in for the
// remote-mainline legs). 'yes': it reads clean and lists origin — the remote-mainline legs
// decide. 'unknown': the read itself failed, timed out or was otherwise unusable — NOT "has
// origin" and NOT "no origin" — and the caller keeps with merge_unknown. The remote reads
// still happen in the 'yes' state — originDefaultBranch and getRemoteTrunk run their queries
// (judgeBranch asks originDefaultBranch before the state is known; deleteWorktree warms
// getRemoteTrunk unconditionally).
function repoOriginState(repo) {
  const r = git(repo, ['remote']);
  if (r.status !== 0) return 'unknown';
  const names = r.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  return names.includes('origin') ? 'yes' : 'no';
}

function listUnmerged(repo, tips, targets) {
  if (!tips.length || !targets.length) return emptyUnmerged();
  const count = git(repo, ['rev-list', '--count', ...tips, '--not', ...targets], { timeout: 60000 });
  let total = count.status === 0 ? Number.parseInt(count.stdout, 10) : 0;
  if (!Number.isSafeInteger(total) || total < 0) total = 0;
  const log = git(repo, [
    'log', `--max-count=${UNMERGED_LIMIT}`, '--format=%H%x09%s',
    ...tips, '--not', ...targets,
  ], { timeout: 60000 });
  const commits = [];
  if (log.status === 0 && log.stdout) {
    for (const line of log.stdout.split('\n')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab < 0) commits.push({ sha: line, subject: '' });
      else commits.push({ sha: line.slice(0, tab), subject: line.slice(tab + 1) });
    }
  }
  if (total < commits.length) total = commits.length;
  return { total, commits };
}

function checkMerged(repo, tips, ctx) {
  const cleanTips = [...new Set(tips.filter(Boolean))];
  if (cleanTips.length === 0) return { status: 'unknown' };
  const trunk = getRemoteTrunk(repo, ctx);
  if (!trunk.ok || trunk.targets.length === 0) return { status: 'unknown' };
  let allMerged = true;
  let anyUnknown = trunk.partialUnknown === true;
  for (const tip of cleanTips) {
    let mergedForTip = false;
    let unknownForTip = false;
    for (const target of trunk.targets) {
      const r = git(repo, ['merge-base', '--is-ancestor', tip, target]);
      if (r.status === 0) { mergedForTip = true; break; }
      if (r.status !== 1) unknownForTip = true;
    }
    if (mergedForTip) continue;
    allMerged = false;
    if (unknownForTip) anyUnknown = true;
  }
  if (allMerged) return { status: 'merged', targets: trunk.targets };
  if (anyUnknown || trunk.partialUnknown) return { status: 'unknown', targets: trunk.targets };
  return {
    status: 'not_merged',
    targets: trunk.targets,
    unmerged: listUnmerged(repo, cleanTips, trunk.targets),
  };
}

// Junk-exclude lines shipped in the worktree's own gitdir only. A worktree's
// own .autopilot/build-artifacts.json declaration does not widen the
// disposable range. Used by statusPathExempt's anchored leg and by
// buildJunkPatterns below.
//
// residued2-1224: the junk-exclude file is WRITTEN by scripts/dispatch-hetero.sh
// (_wt_junk_excludes_file): a fixed list of directory names, then the user's
// global git excludesFile appended verbatim. Only the names the dispatcher
// itself writes are junk; every other line in the file is a user ignore entry
// and never reads as disposable build output.
const DISPATCH_JUNK_DIRS = Object.freeze(['target/', '.target-local/', 'node_modules/', '.tmp/', '__pycache__/', '.pytest_cache/']);
const DISPATCH_JUNK_DIR_SET = new Set(DISPATCH_JUNK_DIRS);
function customJunkPatterns(worktree) {
  const patterns = [];
  try {
    const parsed = parseGitFile(worktree);
    if (parsed.kind === 'file' && parsed.gitdirExists) {
      const file = path.join(parsed.gitdir, 'autopilot-build-junk-exclude');
      if (fs.existsSync(file)) {
        for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
          const line = raw.trim();
          if (!line || line.startsWith('#') || !line.endsWith('/')) continue;
          if (!DISPATCH_JUNK_DIR_SET.has(line)) continue;
          patterns.push(line);
        }
      }
    }
  } catch { /* keep whatever was collected */ }
  return patterns;
}

function buildJunkPatterns(worktree, ctx) {
  const key = path.resolve(worktree);
  if (ctx.junkCache.has(key)) return ctx.junkCache.get(key);
  const patterns = new Set([...DEFAULT_BUILD_JUNK, ...customJunkPatterns(worktree)]);
  const list = [...patterns];
  ctx.junkCache.set(key, list);
  return list;
}

function hasOperationInProgress(gitDir) {
  if (!gitDir) return { unknown: true };
  const markers = [
    'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'BISECT_LOG', 'BISECT_START', 'rebase-merge', 'rebase-apply', 'sequencer',
  ];
  for (const name of markers) {
    try {
      fs.lstatSync(path.join(gitDir, name));
      return { active: true };
    } catch (e) {
      if (e && e.code && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return { unknown: true };
    }
  }
  return { active: false };
}

function indexFlagsDirty(worktree) {
  const r = git(worktree, ['ls-files', '-v', '-z'], { raw: true });
  if (r.status !== 0) return { unknown: true };
  for (const entry of (r.stdout ? r.stdout.split('\0') : [])) {
    if (!entry) continue;
    const tag = entry[0];
    if (entry.length < 3 || entry[1] !== ' ') continue;
    const rel = entry.slice(2);
    if (rel.includes('\uFFFD')) return { unknown: true };
    const assumeUnchanged = /^[a-z]$/.test(tag);
    const skipWorktree = tag === 'S' || tag === 's';
    if (!assumeUnchanged && !skipWorktree) continue;
    try {
      fs.lstatSync(path.join(worktree, rel));
      return { dirty: true };
    } catch (e) {
      const code = codeOf(e);
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      return { unknown: true };
    }
  }
  return { dirty: false };
}

// residuec1-1224 #1: THE single dirty-exemption rule. checkClean and
// autoCleanStatus both judge every `git status --porcelain` entry through
// this function (both run --ignored=matching, so an entirely ignored
// directory is listed ONCE in directory form). Exempt:
//   · a lifecycle file at the repo root;
//   · an ENTIRE ignored TOP-LEVEL build-output directory (`!! build/`); at
//     any depth for `node_modules/` and `target/` only — `!! pkg/node_modules/`
//     is exempt, while a deep `pkg/build/` still counts as dirt;
//   · IGNORED (`!!`) content of a junk-exclude directory (anchored, real
//     directory required) — an UNTRACKED (`??`) file there is dirt that keeps
//     the tree (sdgap1-1225). A worktree's own build-artifacts.json
//     declaration does not exempt anything.
// Everything else is dirt that keeps the tree — in particular every plain
// untracked (`??`) entry, an individually ignored file such as
// `build/secret.env` (only the file matches `*.env`; the directory is not
// ignored), a deep ignored file such as `pkg/build/secret.env` (top level
// `pkg` is not a build name), and a same-name FILE (`!! target` regular).
function statusPathExempt(worktree, xy, rawPath, patterns) {
  const p = String(rawPath || '');
  const clean = p.replace(/\/+$/, '');
  if (ROOT_WHITELIST.has(clean) && !clean.includes('/')) {
    // residued6-1224 #5: a whitelist entry that cannot be stat'ed is not
    // provably the lifecycle file — never exempt (the entry keeps the tree).
    try {
      const st = fs.lstatSync(path.join(worktree, clean));
      return st.isFile() && !st.isSymbolicLink();
    } catch { return false; }
  }
  if (xy === '!!' && p.endsWith('/')
      && !p.slice(0, -1).includes('/') && AUTO_CLEAN_IGNORED_DIRS.has(p.slice(0, -1))) {
    return true;
  }
  // Deep ignored directories: only node_modules and target are exempt at
  // any depth; other names (build, dist, ...) stay dirt below the top level.
  if (xy === '!!' && p.endsWith('/')) {
    const last = p.slice(0, -1).split('/').pop();
    if (last === 'node_modules' || last === 'target') return true;
  }
  // sdgap1-1225: a junk-exclude directory excuses only IGNORED (`!!`)
  // content — disposable build output git already hides. Every other entry is
  // dirt even when it lives inside such a directory: untracked (`??`)
  // files there can be work in progress, and a TRACKED entry (modified,
  // staged, deleted, renamed) is never whitewashed by a junk-exclude line.
  if (xy !== '!!') return false;
  return underDeclaredJunkDir(worktree, clean, patterns);
}

function isRealDirectory(worktree, rel) {
  if (!worktree) return false;
  try {
    const st = fs.lstatSync(path.join(worktree, rel));
    return st.isDirectory() && !st.isSymbolicLink();
  } catch { return false; }
}

// Anchored match against the junk-exclude lines only. The generic
// DEFAULT_BUILD_JUNK names are deliberately NOT matched here: they
// exempt only an entirely ignored top-level directory (above), never deep
// content.
function underDeclaredJunkDir(worktree, rel, patterns) {
  const clean = String(rel || '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean) return false;
  const segments = clean.split('/');
  for (const raw of patterns) {
    const anchored = raw.startsWith('/');
    const pattern = raw.replace(/^\/+/, '');
    if (!pattern || !pattern.endsWith('/')) continue;
    const core = pattern.replace(/\/+$/, '');
    if (!core) continue;
    if (anchored) {
      if ((clean === core || clean.startsWith(`${core}/`)) && isRealDirectory(worktree, core)) return true;
      continue;
    }
    if (!core.includes('/')) {
      for (let i = 0; i < segments.length; i += 1) {
        if (segments[i] !== core) continue;
        if (isRealDirectory(worktree, segments.slice(0, i + 1).join('/'))) return true;
      }
    } else if ((clean === core || clean.startsWith(`${core}/`)) && isRealDirectory(worktree, core)) {
      return true;
    }
  }
  return false;
}

function checkClean(worktree, ctx) {
  const reasons = [];
  let collapsedStray = null;
  const top = git(worktree, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !samePath(top.stdout, worktree)) reasons.push('status_unknown');
  const absGitDir = git(worktree, ['rev-parse', '--absolute-git-dir']);
  if (absGitDir.status !== 0 || !absGitDir.stdout) {
    reasons.push('status_unknown');
  } else {
    const op = hasOperationInProgress(absGitDir.stdout);
    if (op.unknown) reasons.push('status_unknown');
    else if (op.active) reasons.push('dirty');
  }
  const flags = indexFlagsDirty(worktree);
  if (flags.unknown) reasons.push('status_unknown');
  if (flags.dirty) reasons.push('dirty');
  let statusLegClean = false;
  const status = git(worktree, ['status', '--porcelain=v1', '--ignored=matching', '--untracked-files=all', '-z'], {
    raw: true,
    configs: ['advice.graftFileDeprecated=false'],
    env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
  });
  if (status.status !== 0) {
    reasons.push('status_unknown');
  } else if (/could not open (?:directory|file)|Permission denied/i.test(status.stderr || '')) {
    // git reports an unreadable entry on stderr and still exits 0 with an
    // empty stdout; treating that as clean would delete a tree whose
    // contents were never inspected. Any other warning stays non-blocking.
    reasons.push('status_unknown');
  } else {
    // Collapsed-tree strays are invisible to this loop (a rewritten skip-worktree
    // path prints nothing), so only the porcelain legs gate the inspect call below:
    // a dirty/unknown status leg already keeps the tree on its own.
    const dirtBefore = reasons.filter((r) => r === 'dirty' || r === 'dirty_ignored').length;
    const patterns = customJunkPatterns(worktree);
    const entries = status.stdout ? status.stdout.split('\0') : [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || entry.length < 3) continue;
      const xy = entry.slice(0, 2);
      const rawPath = entry.slice(3);
      const isRenameOrCopy = /[RC]/.test(xy.slice(0, 2));
      let originPath = null;
      if (isRenameOrCopy) {
        if (i + 1 < entries.length) {
          originPath = entries[i + 1];
          i += 1;
        } else {
          reasons.push('dirty');
          continue;
        }
      }
      const destExempt = statusPathExempt(worktree, xy, rawPath, patterns);
      if (isRenameOrCopy) {
        const originExempt = originPath === null
          ? false
          : statusPathExempt(worktree, xy, originPath, patterns);
        if (destExempt && originExempt) continue;
        reasons.push('dirty');
        continue;
      }
      if (destExempt) continue;
      if (xy === '!!') reasons.push('dirty_ignored');
      else reasons.push('dirty');
    }
    statusLegClean = reasons.filter((r) => r === 'dirty' || r === 'dirty_ignored').length === dirtBefore;
  }
  // A collapsed worktree (worktree-collapse.js) hides every tracked file behind a
  // skip-worktree bit: git status cannot see one that was rewritten on disk after the
  // fold. Once the porcelain legs come back clean, ask the collapse marker's inspect
  // once; a non-empty stray is real content the status legs are blind to, so the tree
  // is not clean. inspect failing or answering without a stray list also keeps the
  // tree (fail closed, status_unknown).
  if (statusLegClean) {
    let inspected = null;
    try { inspected = worktreeCollapse.inspect(worktree); } catch { inspected = null; }
    if (!inspected || !Array.isArray(inspected.stray)) {
      reasons.push('status_unknown');
    } else if (inspected.stray.length > 0) {
      reasons.push('collapsed_stray');
      collapsedStray = inspected.stray.slice(0, 5).map((p) => String(p));
    }
  }
  const out = { reasons: [...new Set(reasons)] };
  if (collapsedStray) out.collapsed_stray = collapsedStray;
  return out;
}

// residuec1-1224 #1: the batch form of the SAME rule for whole-tree auto-clean
// decisions. repo-residue-sweep.js delegates its autoCleanStatus here, so both
// sides judge every status entry through statusPathExempt — one copy, one
// behavior. Exempt: the two lifecycle files and an entire ignored top-level
// build-output directory. Everything else (untracked, deep ignored files,
// nested ignored dirs, git failures) is dirt or unreadable and keeps the tree.
function autoCleanStatus(worktree) {
  if (!worktree || !fs.existsSync(worktree)) {
    return { clean: false, why: 'status_unreadable', offenders: ['worktree_absent'] };
  }
  const st = git(worktree, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching'], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
  });
  if (st.status !== 0) {
    return { clean: false, why: 'status_unreadable', offenders: [`git status failed: ${(st.stderr || '').trim().slice(0, 200)}`] };
  }
  const patterns = customJunkPatterns(worktree);
  const offenders = [];
  for (const line of (st.stdout || '').split('\n')) {
    if (!line) continue;
    const code = line.slice(0, 2);
    let p = line.slice(3).trim();
    if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) p = p.slice(1, -1);
    if (statusPathExempt(worktree, code, p, patterns)) continue;
    offenders.push(line); // staged, unstaged, untracked, renamed, submodule-dirty: all dirt
  }
  return { clean: offenders.length === 0, why: offenders.length ? 'dirty' : '', offenders };
}

function readFakeErr(procRoot, pidName, kind) {
  if (procRoot === '/proc') return null;
  const file = path.join(procRoot, pidName, `${kind}.err`);
  if (!fs.existsSync(file)) return null;
  const code = (fs.readFileSync(file, 'utf8').trim() || 'UNKNOWN');
  const err = new Error(`${kind}.err`);
  err.code = code;
  return err;
}

// Read a process's `stat` once and extract only the fields rule 1 and the uid
// split need. Returns null when unreadable or malformed (never a guess: a
// missing flags field cannot prove a kernel thread). For a fake proc root, a
// `<pid>/stat.err` injects a read failure the same way the other legs do.
function readProcStat(procRoot, name) {
  try {
    const fake = readFakeErr(procRoot, name, 'stat');
    if (fake) throw fake;
    const text = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8');
    const close = text.lastIndexOf(')');
    if (close < 0) return null;
    const fields = text.slice(close + 2).trim().split(/\s+/);
    if (fields.length < 8) return null;
    const state = fields[0];
    const ppid = Number(fields[1]);
    const flags = Number(fields[6]);
    if (!Number.isSafeInteger(ppid) || !Number.isSafeInteger(flags) || flags < 0) return null;
    return { state, ppid, flags, kthread: (flags & PF_KTHREAD) !== 0 };
  } catch {
    return null;
  }
}

// Whether a pid from a re-scan is still present, still gone, or cannot be
// told apart. A missing process directory (or a stat read that fails with
// ENOENT/ESRCH) is 'gone'; a readable stat is 'present'; anything else
// (other read errors, a malformed stat) is 'unknown' and must be treated
// as still present by the caller.
function procPresence(procRoot, name) {
  if (!fs.existsSync(path.join(procRoot, name))) return 'gone';
  try {
    const fake = readFakeErr(procRoot, name, 'stat');
    if (fake) throw fake;
    const text = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8');
    const close = text.lastIndexOf(')');
    if (close < 0) return 'unknown';
    const fields = text.slice(close + 2).trim().split(/\s+/);
    if (fields.length < 20) return 'unknown';
    const startTime = Number(fields[19]);
    if (!Number.isSafeInteger(startTime) || startTime < 0) return 'unknown';
    return { state: 'present', startTime };
  } catch (e) {
    return isGone(codeOf(e)) ? 'gone' : 'unknown';
  }
}

// The process's start-time field (field 22 of the post-comm slice, index
// 19 after `)`), or null when unreadable or malformed. A fake proc root
// injects a read failure through `<pid>/stat.err` exactly like
// readProcStat, so a re-read sees the same injected failure.
function readProcStartTime(procRoot, name) {
  const presence = procPresence(procRoot, name);
  return presence && presence.state === 'present' ? presence.startTime : null;
}

// uid from `<pid>/status` (real, effective). null when unreadable or the
// Uid: line is missing or malformed — an unknown uid is never treated as
// "another account". `status.err` injects a failure in fake trees.
function readProcUids(procRoot, name) {
  try {
    const fake = readFakeErr(procRoot, name, 'status');
    if (fake) throw fake;
    const text = fs.readFileSync(path.join(procRoot, name, 'status'), 'utf8');
    const m = /^Uid:\s+(\d+)\s+(\d+)/m.exec(text);
    if (!m) return null;
    const real = Number(m[1]);
    const eff = Number(m[2]);
    if (!Number.isSafeInteger(real) || !Number.isSafeInteger(eff)) return null;
    return { real, eff };
  } catch {
    return null;
  }
}

// The process's working directory, with the same gone/unreadable split the scan uses:
// a gone read (ENOENT/ESRCH) means the process exited mid-check and is NOT unreadable;
// any other read failure (including a fake-tree `<pid>/cwd.err`) is unreadable. Returns
// { state: 'ok', path } | { state: 'gone' } | { state: 'unreadable' }.
function procCwdState(procRoot, pid) {
  const name = String(pid);
  try {
    const fake = readFakeErr(procRoot, name, 'cwd');
    if (fake) throw fake;
    return { state: 'ok', path: fs.readlinkSync(path.join(procRoot, name, 'cwd')) };
  } catch (e) {
    return isGone(codeOf(e)) ? { state: 'gone' } : { state: 'unreadable' };
  }
}

// The process's own mount-namespace identity (device/inode of
// `<pid>/ns/mnt`), or null when unreadable. Comparing against ours tells
// whether rule 4 applies at all. A fake proc tree has no `ns/mnt` file;
// a `<pid>/ns` directory stands in for a namespace identity, keyed by
// that directory's dev:ino so two fake pids sharing one `ns` dir share a
// namespace and different dirs do not.
function readNsId(procRoot, name) {
  try {
    const fake = readFakeErr(procRoot, name, 'ns');
    if (fake) throw fake;
    const st = fs.statSync(path.join(procRoot, name, 'ns', 'mnt'));
    return `${st.dev}:${st.ino}`;
  } catch {
    if (procRoot !== '/proc') {
      try {
        const st = fs.statSync(path.join(procRoot, name, 'ns'));
        if (st.isDirectory()) return `fake:${st.dev}:${st.ino}`;
      } catch { /* no namespace identity */ }
    }
    return null;
  }
}

function readOwnNsId(procRoot) {
  try {
    const st = fs.statSync(path.join(procRoot, 'self', 'ns', 'mnt'));
    return `${st.dev}:${st.ino}`;
  } catch {
    if (procRoot !== '/proc') {
      try {
        const st = fs.statSync(path.join(procRoot, 'self', 'ns'));
        if (st.isDirectory()) return `fake:${st.dev}:${st.ino}`;
      } catch { /* no own namespace identity */ }
    }
    return null;
  }
}

// mountinfo lines for the process, parsed per proc(5) to
// { dev, root, mountPoint, options }. A line is: id, parent, major:minor
// device, root (path inside the filesystem), mount point, mount options,
// zero or more optional fields, '-', filesystem type, source, super
// options. The root and mount point are unescaped (octal escapes, e.g.
// \040 for a space). Namespace pseudo-file rows (root like
// `net:[4026531833]`, a namespace inode rather than a path inside a
// filesystem) are skipped: they describe no bind of a directory. Any
// other line that does not parse makes the whole file unusable: null is
// returned so the caller stays unknown instead of silently skipping a
// row. A read failure returns `{ error }` carrying the code so the caller
// can tell a vanished process (ENOENT/ESRCH, when its directory is gone)
// from any other unreadable leg; an unparsable file stays plain null.
function readMountinfo(procRoot, name) {
  let text;
  try {
    const fake = readFakeErr(procRoot, name, 'mountinfo');
    if (fake) throw fake;
    text = fs.readFileSync(path.join(procRoot, name, 'mountinfo'), 'utf8');
  } catch (e) {
    return { error: codeOf(e) };
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const sep = line.indexOf(' - ');
    if (sep < 0) return null;
    const head = line.slice(0, sep).trim().split(/\s+/);
    const tail = line.slice(sep + 3).trim().split(/\s+/);
    // head: id parent dev root mountpoint options [optional...]
    // tail: type source superoptions (at least two fields)
    if (head.length < 6 || tail.length < 2) return null;
    if (!/^\d+:\d+$/.test(head[2])) return null;
    // A namespace pseudo-file row: root is `name:[<inode>]`, not a
    // filesystem-internal path. Skip it; any other non-slash root
    // still makes the whole file unparsable.
    if (/^[a-z_]+:\[\d+\]$/.test(head[3])) continue;
    if (!head[3].startsWith('/') || !head[4].startsWith('/')) return null;
    out.push({
      dev: head[2],
      root: unescapeMountField(head[3]),
      mountPoint: unescapeMountField(head[4]),
      options: head[5].split(','),
    });
  }
  return out;
}

function unescapeMountField(value) {
  return String(value || '').replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(Number.parseInt(oct, 8)));
}

function codeOf(err) {
  return (err && err.code) || 'UNKNOWN';
}

function isGone(code) {
  return GONE_CODES.has(code);
}

function pathVariants(p) {
  const raw = String(p || '');
  const stripped = raw.replace(/ \(deleted\)$/, '');
  return stripped !== raw ? [raw, stripped] : [raw];
}

function isOwnLockFd(procRoot, pidName, pid, fd, targets, opts) {
  const own = opts && opts.ownLock;
  if (!own) return false;
  const selfPid = opts.selfPid === undefined ? process.pid : opts.selfPid;
  if (pid !== selfPid) return false;
  if (!targets.some((target) => samePath(target.replace(/ \(deleted\)$/, ''), own.path))) return false;
  try {
    const st = fs.statSync(path.join(procRoot, pidName, 'fd', fd));
    if (st.dev !== own.dev || st.ino !== own.ino) return false;
    if (opts.ownLockState && opts.ownLockState.excluded) return false;
    if (opts.ownLockState) opts.ownLockState.excluded = true;
    return true;
  } catch { return false; }
}

function scanProcesses(procRoot = '/proc', opts = {}) {
  const snapshot = { unknown: false, unknownCode: null, processes: [] };
  if (opts && opts.ownLock) opts = { ...opts, ownLockState: { excluded: false } };
  let names;
  try {
    names = fs.readdirSync(procRoot);
  } catch (e) {
    snapshot.unknown = true;
    snapshot.unknownCode = codeOf(e);
    return snapshot;
  }
  const numeric = names.filter((name) => /^\d+$/.test(name));
  if (numeric.length === 0) {
    snapshot.unknown = true;
    snapshot.unknownCode = 'EMPTY_PROC';
    return snapshot;
  }
  // One stat read per pid, shared by the zombie check, the kernel-thread
  // rule and the uid split. A missing stat is not by itself unknown: the
  // path legs still decide (a fake tree may omit stat entirely).
  for (const name of numeric) {
    const pid = Number(name);
    const stat = readProcStat(procRoot, name);
    if (stat && (stat.state === 'Z' || stat.state === 'X' || stat.state === 'x')) continue;
    // Rule 1: a kernel thread never occupies a directory. Only a valid flags
    // field may prove it; unreadable or malformed stat falls through.
    if (stat && stat.kthread) continue;
    const uids = readProcUids(procRoot, name);
    const paths = [];
    let unreadable = null;
    let hasExe = false;
    let cmdlineEmpty = false;
    let nsId = readNsId(procRoot, name);
    if (nsId === null && procRoot !== '/proc') nsId = null; // fake trees may omit ns entirely

    try {
      const fake = readFakeErr(procRoot, name, 'cwd');
      if (fake) throw fake;
      for (const cwd of pathVariants(fs.readlinkSync(path.join(procRoot, name, 'cwd')))) {
        if (cwd.startsWith('/')) paths.push(cwd);
      }
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    try {
      const fake = readFakeErr(procRoot, name, 'exe');
      if (fake) throw fake;
      for (const exe of pathVariants(fs.readlinkSync(path.join(procRoot, name, 'exe')))) {
        if (exe.startsWith('/')) { paths.push(exe); hasExe = true; }
      }
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    try {
      const fake = readFakeErr(procRoot, name, 'cmdline');
      if (fake) throw fake;
      const raw = fs.readFileSync(path.join(procRoot, name, 'cmdline'), 'utf8');
      cmdlineEmpty = raw.replace(/\0/g, '').trim() === '';
    } catch (e) {
      const code = codeOf(e);
      if (isGone(code)) cmdlineEmpty = true;
      else unreadable = unreadable || code;
    }

    try {
      const fake = readFakeErr(procRoot, name, 'fd');
      if (fake) throw fake;
      for (const fd of fs.readdirSync(path.join(procRoot, name, 'fd'))) {
        try {
          const targets = pathVariants(fs.readlinkSync(path.join(procRoot, name, 'fd', fd)));
          if (isOwnLockFd(procRoot, name, pid, fd, targets, opts)) continue;
          for (const target of targets) {
            if (target.startsWith('/')) paths.push(target);
          }
        } catch (e) {
          const code = codeOf(e);
          if (!isGone(code)) unreadable = unreadable || code;
        }
      }
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    try {
      const fake = readFakeErr(procRoot, name, 'maps');
      if (fake) throw fake;
      const text = fs.readFileSync(path.join(procRoot, name, 'maps'), 'utf8');
      for (const line of text.split('\n')) {
        const m = /^\S+\s+\S+\s+\S+\s+\S+\s+\d+\s+(.+)$/.exec(line);
        if (!m) continue;
        for (const target of pathVariants(m[1].trim())) {
          if (target.startsWith('/')) paths.push(target);
        }
      }
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    // An unreadable or empty-stat entry is carried, not decided here: the
    // classification in processUsesDir splits it by uid, flags and mount
    // namespace. Only a process with nothing at all and no unreadable leg
    // (the legacy kernel-thread shape: no exe, empty cmdline, no paths) is
    // dropped outright.
    if (!unreadable && !hasExe && cmdlineEmpty && paths.length === 0 && !stat) continue;
    snapshot.processes.push({
      pid,
      paths,
      unreadable: unreadable || null,
      uids,
      stat,
      startTime: readProcStartTime(procRoot, name),
      nsId,
    });
  }
  snapshot.ownNsId = readOwnNsId(procRoot);
  return snapshot;
}

function ensureProcSnapshot(ctx) {
  if (!ctx.procSnapshot) {
    ctx.procSnapshot = scanProcesses(ctx.procRoot, {
      ownLock: ctx.ownLock || null,
      selfPid: process.pid,
    });
  }
  return ctx.procSnapshot;
}

// A second, fresh process scan for the check-before-delete re-check (rule
// 6). The fresh snapshot replaces the cached one so every later leg of the
// same call judges the same table; a process that entered the target
// between the first judgment and this one blocks the deletion.
function refreshProcSnapshot(ctx) {
  ctx.procSnapshot = scanProcesses(ctx.procRoot, {
    ownLock: ctx.ownLock || null,
    selfPid: process.pid,
  });
  return ctx.procSnapshot;
}

function targetPrefixes(dir) {
  const out = new Set();
  const abs = path.resolve(dir).replace(/\/+$/, '');
  if (abs && abs !== '/') out.add(abs);
  try {
    const real = fs.realpathSync(abs).replace(/\/+$/, '');
    if (real && real !== '/') out.add(real);
  } catch { /* target may be gone; literal abs still works */ }
  return [...out];
}

function pathUnderOrEqual(p, prefix) {
  // Prefix `/` is the root: every absolute path is under it (`//` never
  // matches, so the plain `${prefix}/` check would always be false).
  if (prefix === '/') return typeof p === 'string' && p.startsWith('/');
  return p === prefix || p.startsWith(`${prefix}/`);
}

// Walk the REAL ancestor chain of the target (every layer resolved, so a
// symlink in the path is checked where it lands) and report whether some
// layer is owned by our uid with group and other permission bits all 0 and
// no extra ACL (a getfacl run is needed only when the permission bits are
// already 700-ish; a missing getfacl, a failure, or any named entry means
// "no"). The target itself counts as a layer. residuec1-1224 #4a: for a
// MISSING path (a missing-dir registration), the judgment starts at the
// nearest EXISTING layer of the path instead of failing on realpath.
function hasPrivateOwnedAncestor(dir) {
  const start = nearestExistingLayer(path.resolve(dir));
  if (!start) return false;
  let real;
  try {
    real = fs.realpathSync(start);
  } catch {
    return false;
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (myUid == null) return false;
  for (;;) {
    let st;
    try { st = fs.statSync(real); } catch { return false; }
    if (st.uid === myUid && (st.mode & 0o077) === 0 && !hasExtraAcl(real)) return true;
    if (real === '/') return false;
    const parent = path.dirname(real);
    if (parent === real) return false;
    real = parent;
  }
}

// The deepest existing layer of an absolute path (the path itself when it
// exists). null when nothing up to the root exists or a non-ENoent error
// is hit — unreadable stays unreadable, never "absent".
function nearestExistingLayer(abs) {
  let cur = abs;
  for (;;) {
    try {
      fs.statSync(cur);
      return cur;
    } catch (e) {
      if (codeOf(e) !== 'ENOENT' && codeOf(e) !== 'ENOTDIR') return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
}

function hasExtraAcl(p) {
  let r;
  try {
    r = spawnSync('getfacl', ['-p', '-c', p], {
      encoding: 'utf8', timeout: 10000, maxBuffer: 1 << 20,
    });
  } catch {
    return true;
  }
  if (r.error || r.status !== 0 || !r.stdout) return true;
  for (const raw of r.stdout.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line === 'default:user::') continue;
    if (/^(user|group|other|mask)::/.test(line)) continue;
    if (/^default:(user|group|other|mask)::/.test(line)) continue;
    return true; // a named user/group entry, or anything unrecognised
  }
  return false;
}

// The root query command is read from the `safe_delete.root_query_command`
// config key (scripts/lib/config-path.js for the file, `configFile` for
// tests). A missing file, a bad parse, a non-object safe_delete block, or a
// non-string/empty value means no query — never a default command.
function readRootQueryCommand(ctx) {
  const cache = ctx && ctx.rootQueryCommandCache;
  if (cache && cache.has('command')) return cache.get('command');
  let command = null;
  try {
    let file = ctx && ctx.configFile ? ctx.configFile : null;
    if (!file) file = configPath();
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const block = cfg && typeof cfg === 'object' ? cfg.safe_delete : null;
    if (block && typeof block === 'object' && !Array.isArray(block)
        && typeof block.root_query_command === 'string' && block.root_query_command.trim() !== '') {
      command = block.root_query_command;
    }
  } catch { command = null; }
  if (cache) cache.set('command', command);
  return command;
}

// One batch: the command gets the given directories NUL-separated on stdin
// and answers one JSON line per directory, in order. Any spawn error,
// timeout, non-zero exit, line-count mismatch, invalid JSON line, or path
// that does not match the directory sent makes the whole batch unknown.
// A parsed `in_use` verdict with no well-formed users list is unknown too.
function runRootQueryBatch(command, dirs) {
  let r;
  try {
    r = spawnSync(command, [], {
      shell: true,
      encoding: 'utf8',
      input: dirs.map((d) => `${d}\0`).join(''),
      timeout: ROOT_QUERY_TIMEOUT_MS,
      maxBuffer: 64 << 20,
    });
  } catch {
    return dirs.map(() => ({ state: 'unknown' }));
  }
  if (r.error || r.status !== 0 || r.timedOut || typeof r.stdout !== 'string') {
    return dirs.map(() => ({ state: 'unknown' }));
  }
  const lines = r.stdout.split('\n').filter((line) => line !== '');
  if (lines.length !== dirs.length) return dirs.map(() => ({ state: 'unknown' }));
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return dirs.map(() => ({ state: 'unknown' }));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || parsed.v !== 1 || parsed.path !== dirs[i]
        || (parsed.state !== 'in_use' && parsed.state !== 'clear' && parsed.state !== 'unknown')) {
      return dirs.map(() => ({ state: 'unknown' }));
    }
    if (parsed.state === 'in_use') {
      const users = parsed.users;
      const ok = Array.isArray(users) && users.every((u) => u && typeof u === 'object'
        && Number.isSafeInteger(u.pid) && typeof u.comm === 'string');
      if (!ok) return dirs.map(() => ({ state: 'unknown' }));
      out.push({ state: 'in_use', users });
    } else {
      out.push({ state: parsed.state });
    }
  }
  return out;
}

// The verdict for one target directory. The context's batch cache answers
// first: one ask per directory per judgment round, until preDeleteRecheck
// clears the cache and the same directory is asked again (residued12-1224).
// On a cache miss an explicit per-directory result (`ctx.rootQueryResults`,
// the test seam) wins without spawning anything — a plain verdict object
// answers every ask unchanged, an array is a queue with one entry per ask
// (the last entry repeats), so the judgment and the pre-delete re-check can
// be given different answers. Otherwise the configured batch command
// answers for the directory and the verdict is cached as above.
function rootQueryVerdict(ctx, queriedDirs, proc) {
  if (!queriedDirs) return { state: 'unknown' };
  const cache = ctx && ctx.rootQueryBatchCache;
  const key = queriedDirs;
  if (cache && cache.has(key)) return cache.get(key);
  // Test-only pid seam (injected by tests via the ctx/procRoot seam):
  // a pid in the set is cleared for every directory. Production callers
  // never set it.
  if (ctx && ctx.rootQueryPids instanceof Set && proc && ctx.rootQueryPids.has(proc.pid)) {
    return { state: 'clear' };
  }
  if (ctx && ctx.rootQueryResults && ctx.rootQueryResults.has(key)) {
    let result = ctx.rootQueryResults.get(key);
    if (Array.isArray(result)) result = result.length > 1 ? result.shift() : result[0];
    if (result && typeof result === 'object') {
      if (cache) cache.set(key, result);
      return result;
    }
    return { state: 'unknown' };
  }
  const result = runRootQueryForDirs(ctx, [key]).get(key) || { state: 'unknown' };
  if (cache) cache.set(key, result);
  return result;
}

// The directory the root query actually asks about: the first prefix's
// symlink-resolved form. Falls back to the resolved literal when the
// target is gone. Returns null when there is no usable prefix.
function queriedDirFor(prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return null;
  const first = prefixes[0];
  try {
    return fs.realpathSync(first);
  } catch {
    return path.resolve(first);
  }
}

  // Ask the configured batch command for every directory in `dirs` (at most
  // ROOT_QUERY_BATCH per invocation, in input order) and return a Map from
  // directory to verdict.
function runRootQueryForDirs(ctx, dirs) {
  const command = ctx && ctx.rootQueryCommand
    ? ctx.rootQueryCommand
    : ctx ? readRootQueryCommand(ctx) : null;
  const out = new Map();
  if (typeof command !== 'string' || command.trim() === '' || !dirs.length) {
    for (const d of dirs) out.set(d, { state: 'unknown' });
    return out;
  }
  for (let start = 0; start < dirs.length; start += ROOT_QUERY_BATCH) {
    const batch = dirs.slice(start, start + ROOT_QUERY_BATCH);
    const verdicts = runRootQueryBatch(command, batch);
    for (let i = 0; i < batch.length; i += 1) out.set(batch[i], verdicts[i]);
  }
  return out;
}

// The target's (device, filesystem-internal path) derived from THIS
// process's mountinfo by the longest mount-point match (the last row wins
// on a tie); the target is first resolved through symlinks, since a bind
// is recorded against the real path. Returns null when the own mountinfo
// cannot be read or parsed, when it has no usable row, or when the target
// cannot be converted — all unknown, never clear.
function targetFilesystemRoot(procRoot, dir) {
  const ownMounts = readMountinfo(procRoot, 'self');
  if (ownMounts === null || (ownMounts && ownMounts.error) || ownMounts.length === 0) return null;
  const target = path.resolve(dir);
  // residuec1-1224 #4a: a missing target (missing-dir registration) resolves
  // through its nearest existing layer; the missing tail is appended so a
  // mount under that ancestor still maps onto the target's filesystem path.
  let realTarget;
  try {
    realTarget = fs.realpathSync(target);
  } catch {
    const base = nearestExistingLayer(target);
    if (!base) return null;
    try {
      realTarget = path.join(fs.realpathSync(base), path.relative(base, target));
    } catch {
      return null;
    }
  }
  const resolvedTarget = realTarget;
  let best = null;
  for (const m of ownMounts) {
    const mp = m.mountPoint.replace(/\/+$/, '') || '/';
    if (mp === '/' || resolvedTarget === mp || resolvedTarget.startsWith(`${mp}/`)) {
      if (!best || mp.length >= best.mountPoint.length) best = m;
    }
  }
  if (!best) return null;
  const suffix = best.mountPoint === '/' ? resolvedTarget : resolvedTarget.slice(best.mountPoint.length);
  return {
    dev: best.dev,
    root: path.posix.join(best.root, suffix === '' ? '' : suffix.replace(/^\//, '')),
    ownMounts,
    best,
    resolvedTarget,
  };
}

// One foreign mount row blocks when its mount point sits at or inside
// the target (in that process's own namespace), or when it is on the
// target's device and its filesystem-internal root is the target, inside
// it, or above it. A row copied verbatim from this process's own
// mountinfo is not a real bind and never blocks: another namespace whose
// mount view is identical to ours sees exactly what we see, and a
// read-only mount of the whole root is still a mount of everything the
// target lives on — the cwd/fd legs do not make it safe to skip.
function mountRowBlocks(m, target, ownMounts) {
  if (ownMounts.some((o) => o.dev === m.dev && o.root === m.root && o.mountPoint === m.mountPoint)) {
    return false;
  }
  // A mount point at or inside the target is a live mount there no matter
  // which device it comes from — an external directory bind-mounted at
  // <target>/node_modules, for example. Removing the target would take
  // the mounted-over content with it.
  if (m.mountPoint === target.resolvedTarget
    || m.mountPoint.startsWith(`${target.resolvedTarget}/`)) {
    return true;
  }
  if (m.dev !== target.dev) return false;
  return pathUnderOrEqual(m.root, target.root) || pathUnderOrEqual(target.root, m.root);
}

// Rule 4: a readable process in a DIFFERENT mount namespace keeps the
// target when one of its mounts is on the same device as the target and
// its filesystem-internal root is the target, inside it, or above it
// (including root `/`) — or when one of its mount points sits at or
// inside the target. A row in the other namespace whose (device, root,
// mount point) all match one of ours is a copy of our own mount and is
// skipped.
// Returns true when the namespace blocks, false when it does not, and null
// when either mountinfo cannot be read or parsed, or the target cannot be
// converted — all unknown, never clear. An ns/mnt that cannot be read
// alone is also null: without a namespace identity the foreign-mount leg
// cannot be ruled out.
function namespaceBlocks(procRoot, proc, dir) {
  if (!proc.nsId || !procRoot) return null;
  const own = readOwnNsId(procRoot);
  if (own && proc.nsId === own) return false;
  const target = targetFilesystemRoot(procRoot, dir);
  if (!target) return null;
  const mounts = readMountinfo(procRoot, String(proc.pid));
  if (mounts === null) return null;
  if (mounts && mounts.error) {
    // The process vanished after the scan: a gone read is only "not using"
    // when the process directory is actually absent; any other error, or a
    // directory still present, stays unknown.
    if (isGone(mounts.error) && !fs.existsSync(path.join(procRoot, String(proc.pid)))) return false;
    return null;
  }
  return mounts.some((m) => mountRowBlocks(m, target, target.ownMounts));
}

// Mount-namespace check for an UNREADABLE process — another account, but
// also a root or own-uid process before a root query's "not in use" is
// accepted. Unlike rule 4 there is no nsId premise: an unreadable
// process's nsId is not usable, so the check runs unconditionally. A
// container can mount the target directly into its own namespace without
// ever passing through a private ancestor, so the private-ancestor
// exclusion must not hide a bind. Returns true when a mount blocks, false
// when the foreign mountinfo is readable, parseable, and has no blocking
// row, and null when either mountinfo cannot be read or parsed or the
// target cannot be converted — all unknown, never clear. `checkAlias`
// adds the other-account conservatism: a mount in THIS process's own
// mountinfo that overlaps the target on the same device but at a
// different mount point (an alias) is unknown, because the alias, not the
// private ancestor, decides whether the foreign mount was visible.
function unreadableMountBlocks(procRoot, proc, dir, checkAlias) {
  const target = targetFilesystemRoot(procRoot, dir);
  if (!target) return null;
  // An own row that overlaps the target on the same device but was NOT
  // the row the target was converted through is an alias: the target is
  // visible at a second mount point, so a foreign mount cannot be ruled
  // out by the canonical mount alone. The canonical row itself is what
  // conversion used, so it never counts as its own alias.
  if (checkAlias) {
    const alias = target.ownMounts.some((o) => o !== target.best && o.dev === target.dev
      && (pathUnderOrEqual(o.root, target.root) || pathUnderOrEqual(target.root, o.root)));
    if (alias) return null;
  }
  const mounts = readMountinfo(procRoot, String(proc.pid));
  if (mounts === null) return null;
  if (mounts && mounts.error) {
    if (isGone(mounts.error) && !fs.existsSync(path.join(procRoot, String(proc.pid)))) return false;
    return null;
  }
  return mounts.some((m) => mountRowBlocks(m, target, target.ownMounts));
}

function privateAncestorExcludes(prefixes) {
  return prefixes.length > 0 && hasPrivateOwnedAncestor(prefixes[0]);
}

// The root-query verdict for a root or own-uid process that cannot be
// decided from its own legs. clear excludes it, in_use blocks with the
// query's users, and unknown / no query / failure stays unknown with
// `needsRootQuery` set so the caller reports `needs_root_query`. A clear
// verdict is path-based and the query cannot see mounts: before it is
// accepted, the SAME mountinfo check the other-account leg uses runs on
// the process's mountinfo — a process holding the target via a bind (a
// container's cwd looks like a different path) blocks as in_use, and an
// unreadable or unparsable mountinfo stays unknown instead of clear.
// The batch cache on the context means one directory is asked at most
// once per judgment round even when several processes need the same
// verdict; preDeleteRecheck clears the cache so the re-check asks again.
function rootQueryDecision(ctx, proc, prefixes, category, procRoot, dir) {
  const queried = queriedDirFor(prefixes);
  const verdict = ctx ? rootQueryVerdict(ctx, queried, proc) : { state: 'unknown' };
  if (verdict.state === 'clear') {
    if (procRoot && dir) {
      const mount = unreadableMountBlocks(procRoot, proc, dir);
      if (mount === true) return { state: 'blocks', category: 'namespace' };
      if (mount === null) return { state: 'unknown', category };
    }
    return { state: 'clear', category: 'root_cleared' };
  }
  if (verdict.state === 'in_use') {
    return {
      state: 'blocks',
      category,
      users: verdict.users || [],
      needsRootQuery: queried,
    };
  }
  return { state: 'unknown', category, needsRootQuery: queried };
}

// The uid split for an UNREADABLE process (rules 2, 3 and 5). Returns
// { state: 'clear'|'unknown'|'blocks', category, needsRootQuery? }. Never
// a bare unknown when a root query can decide: a root or own-uid process
// is decided by the query (clear excludes, in_use blocks, unknown stays
// unknown with needsRootQuery). Another account is excluded only under a
// private owned ancestor AND after a mountinfo check: a mount on the
// same device whose filesystem-internal root is the target, inside it,
// or above it blocks (the private ancestor cannot stop a direct bind),
// and an unreadable or unparsable mountinfo on either side, or an alias
// row in this process's own mountinfo, stays unknown. The mountinfo
// check needs a procRoot; without one (a direct call with no process
// table) the private-ancestor rule alone decides, as before. The query
// result never applies to another account.
function classifyUnreadable(proc, ctx, prefixes, procRoot, dir) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const uids = proc.uids;
  if (uids && myUid != null && (uids.real === myUid || uids.eff === myUid)) {
    return rootQueryDecision(ctx, proc, prefixes, 'own_uid', procRoot, dir);
  }
  if (uids && (uids.real === 0 || uids.eff === 0)) {
    return rootQueryDecision(ctx, proc, prefixes, 'root', procRoot, dir);
  }
  if (uids && myUid != null && uids.real !== 0 && uids.eff !== 0
      && uids.real !== myUid && uids.eff !== myUid) {
    // Another account. Before the private-ancestor exclusion can apply,
    // check the process's mountinfo against this process's: a container
    // can mount the target directly, without passing through the
    // private ancestor. A blocking mount keeps the target; an
    // unreadable or unparsable mountinfo (or an alias in our own) is
    // unknown, not clear.
    if (procRoot && dir) {
      const mount = unreadableMountBlocks(procRoot, proc, dir, true);
      if (mount === true) return { state: 'blocks', category: 'namespace' };
      if (mount === null) return { state: 'unknown', category: 'other_uid' };
    }
    // Excludable only under a private owned ancestor, checked on the
    // real path so symlinks are followed.
    let ok = false;
    if (ctx && ctx.privateAncestorCache) {
      if (ctx.privateAncestorCache.has(prefixes[0])) ok = ctx.privateAncestorCache.get(prefixes[0]);
      else {
        ok = privateAncestorExcludes(prefixes);
        ctx.privateAncestorCache.set(prefixes[0], ok);
      }
    } else {
      ok = privateAncestorExcludes(prefixes);
    }
    return ok
      ? { state: 'clear', category: 'other_uid_private' }
      : { state: 'unknown', category: 'other_uid' };
  }
  return { state: 'unknown', category: 'unreadable' };
}

// Judge one process against the target. Returns
// { state: 'clear'|'blocks'|'unknown', category, alsoUnknown } where
// category is the rule-2/3/4/5 label used in blocker output. A readable
// process with a path inside the target blocks; when such a process is
// ALSO unreadable, the unreadable leg is judged independently and may add
// an unknown (the two reasons are retained, not merged). A readable
// process with no such path is clear, except rule 4 (a namespace mount
// can hide a use the paths cannot see).
function classifyProcess(proc, ctx, prefixes, procRoot, dir) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!proc || typeof proc.pid !== 'number') return { state: 'unknown', category: 'unreadable' };
  // The scan already collected both `path` and `path (deleted)` variants;
  // match them verbatim so a directory literally named "... (deleted)" is
  // still found by its raw path.
  const inUse = (proc.paths || []).some((raw) => {
    const p = String(raw).replace(/\/+$/, '');
    return p && p !== '/' && prefixes.some((prefix) => pathUnderOrEqual(p, prefix));
  });
  if (inUse) {
    const verdict = { state: 'blocks', category: 'readable', alsoUnknown: false };
    if (proc.unreadable) {
      const unreadable = classifyUnreadable(proc, ctx, prefixes, procRoot, dir);
      if (unreadable.state === 'unknown') {
        verdict.alsoUnknown = true;
        verdict.unknownCategory = unreadable.category;
        verdict.unknownNeedsRootQuery = Boolean(unreadable.needsRootQuery);
      } else if (unreadable.state === 'blocks') {
        // processUsesDir reads verdict.users to attach the query's users
        // to the blocker entry; a differently named field is dropped.
        verdict.users = unreadable.users;
      }
    }
    return verdict;
  }
  if (proc.unreadable) {
    const unreadable = classifyUnreadable(proc, ctx, prefixes, procRoot, dir);
    if (unreadable.state === 'blocks') {
      return { state: 'blocks', category: unreadable.category, users: unreadable.users, alsoUnknown: false };
    }
    return { ...unreadable, alsoUnknown: false };
  }
  // Readable and no path inside: rule 4 can still keep the target.
  if (procRoot) {
    const ns = namespaceBlocks(procRoot, proc, dir);
    if (ns === true) return { state: 'blocks', category: 'namespace', alsoUnknown: false };
    if (ns === null) {
      // Mount namespace unknown (own or foreign mountinfo unreadable,
      // unparsable, or the target cannot be converted). For a different
      // namespace this is unknown regardless of uid: the foreign mount
      // cannot be ruled out, and the uid rules only exclude an unreadable
      // process's own legs, not a mount in another namespace. A process
      // with no namespace identity at all is decided by the uid rules.
      const ownNs = readOwnNsId(procRoot);
      if (proc.nsId && (!ownNs || proc.nsId !== ownNs)) {
        return { state: 'unknown', category: 'namespace_unknown', alsoUnknown: false };
      }
      // Same namespace or no identity: fall back to the uid rules. An
      // own-uid or root process whose mountinfo cannot be read is decided
      // by the root query, not assumed clear; another account stays
      // unknown without a mountinfo read (and without a query).
      const uids = proc.uids;
      if (uids && myUid != null && (uids.real === myUid || uids.eff === myUid)) {
        return { ...rootQueryDecision(ctx, proc, prefixes, 'own_uid', procRoot, dir), alsoUnknown: false };
      }
      if (uids && (uids.real === 0 || uids.eff === 0)) {
        return { ...rootQueryDecision(ctx, proc, prefixes, 'root', procRoot, dir), alsoUnknown: false };
      }
      if (uids && myUid != null && uids.real !== myUid && uids.eff !== myUid) {
        return { state: 'unknown', category: 'other_uid', alsoUnknown: false };
      }
      return { state: 'clear', category: 'readable', alsoUnknown: false };
    }
  }
  return { state: 'clear', category: 'readable', alsoUnknown: false };
}

function processUsesDir(dir, snapshot, ctx) {
  if (!snapshot) return { unknown: true, pids: [], blockers: [], total: 0 };
  const prefixes = targetPrefixes(dir);
  const procRoot = ctx && ctx.procRoot ? ctx.procRoot : '/proc';
  const localCtx = { ...(ctx || {}), procRoot, privateAncestorCache: (ctx && ctx.privateAncestorCache) || new Map() };
  const pids = [];
  const blockers = [];
  let unknown = snapshot.unknown === true;
  let needsRootQuery = false;
  let allUnknownsNeedRootQuery = !unknown;
  for (const proc of snapshot.processes || []) {
    const verdict = classifyProcess(proc, localCtx, prefixes, procRoot, dir);
    if (verdict.state === 'blocks') {
      pids.push(proc.pid);
      const entry = { pid: proc.pid, uid: proc.uids ? proc.uids.real : null, category: verdict.category };
      if (Array.isArray(verdict.users)) {
        entry.users = verdict.users.map((u) => ({ pid: u.pid, comm: u.comm }));
      }
      blockers.push(entry);
      if (verdict.alsoUnknown) {
        unknown = true;
        if (!verdict.unknownNeedsRootQuery) allUnknownsNeedRootQuery = false;
        blockers.push({ pid: proc.pid, uid: proc.uids ? proc.uids.real : null, category: verdict.unknownCategory });
      }
    } else if (verdict.state === 'unknown') {
      unknown = true;
      if (verdict.needsRootQuery) needsRootQuery = true;
      else allUnknownsNeedRootQuery = false;
      blockers.push({ pid: proc.pid, uid: proc.uids ? proc.uids.real : null, category: verdict.category });
    }
  }
  pids.sort((a, b) => a - b);
  blockers.sort((a, b) => a.pid - b.pid);
  return {
    unknown,
    pids,
    blockers: blockers.slice(0, BLOCKER_LIMIT),
    total: blockers.length,
    needsRootQuery,
    allUnknownsNeedRootQuery,
  };
}

function checkLock(worktree, ctx) {
  const lockPath = path.join(worktree, '.autopilot-worktree.lock');
  if (ctx && ctx.ownLock && samePath(lockPath, ctx.ownLock.path)) {
    try {
      const own = fs.lstatSync(lockPath);
      if (own.isFile() && !own.isSymbolicLink()
          && own.ino === ctx.ownLock.ino && own.dev === ctx.ownLock.dev) {
        return { state: 'free' };
      }
    } catch { /* replaced or gone */ }
    return { state: 'unknown' };
  }
  let st;
  try { st = fs.lstatSync(lockPath); } catch (e) {
    if (e && e.code === 'ENOENT') return { state: 'free' };
    return { state: 'unknown' };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { state: 'unknown' };
  const r = spawnSync('flock', ['-n', '-E', '75', lockPath, 'true'], { encoding: 'utf8', timeout: 10000 });
  if (r.error) return { state: 'unknown' };
  if (r.status === 0) return { state: 'free' };
  if (r.status === 75) return { state: 'held' };
  return { state: 'unknown' };
}

// Mount check for the TARGET itself against THIS process's mountinfo:
// any mount point equal to the target or inside it keeps the target, no
// matter whose mount it is — deleting the target would take the
// mounted-over content with it (an external directory bind-mounted under
// node_modules, for example). The comparison uses the target's resolved
// real path and the unescaped mount points from mountinfo. Returns true
// when such a mount exists, false when the own mountinfo is readable and
// parseable and has none (or the target does not resolve: nothing to
// protect), and null when the own mountinfo cannot be read or parsed —
// unknown, never clear.
function ownMountInsideTarget(procRoot, dir) {
  const ownMounts = readMountinfo(procRoot || '/proc', 'self');
  if (ownMounts === null || (ownMounts && ownMounts.error)) return null;
  let resolvedTarget;
  try {
    resolvedTarget = fs.realpathSync(path.resolve(dir));
  } catch {
    return false;
  }
  const target = resolvedTarget.replace(/\/+$/, '') || '/';
  return ownMounts.some((m) => {
    const mp = m.mountPoint.replace(/\/+$/, '') || '/';
    return mp === target || mp.startsWith(`${target}/`);
  });
}

// Fast final cwd-only re-scan for the window between the full process
// scans and the removal itself: a process that walks into the target in
// those ~0.5s is invisible to every earlier snapshot. Lists the process
// table once more but reads ONLY each pid's cwd link — no exe/cmdline/fd
// or maps legs here (the open-file scan stays in the full scan). A cwd
// link that cannot be read is skipped: another account's process, or one
// that exited mid-read — the full scan already classified those. Only an
// unreadable or empty process table itself is unknown, never clear.
// Path comparison reuses targetPrefixes/pathUnderOrEqual. Returns true
// when some cwd is the target or inside it, false when the table is
// readable and none is, null when the table cannot be read.
function ownCwdInsideTarget(procRoot, dir) {
  const root = procRoot || '/proc';
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return null;
  }
  const numeric = names.filter((name) => /^\d+$/.test(name));
  if (numeric.length === 0) return null;
  const prefixes = targetPrefixes(dir);
  for (const name of numeric) {
    let cwds;
    try {
      cwds = pathVariants(fs.readlinkSync(path.join(root, name, 'cwd')));
    } catch {
      continue; // gone mid-read, or unreadable by design (another account)
    }
    if (cwds.some((cwd) => cwd.startsWith('/')
        && prefixes.some((prefix) => pathUnderOrEqual(cwd, prefix)))) {
      return true;
    }
  }
  return false;
}

// 01MB8ZEW5W0N2PQ6699VC4N3CH: the idle test behind the root-query waiver.
// A tree nothing has written to for IDLE_REMOTE_BACKED_MS has no live
// writer for an unreadable root process to be hiding, so the retired root
// query no longer has to keep it. The answer is the NEWEST mtime over the
// whole tree — every entry below it at any depth and the `.git` pointer
// file — each read with lstat so a symlink inside the tree is judged by its
// own mtime and its target is never followed. Any entry that cannot be read
// makes the whole answer false — unreadable is never idle.
//
// Two things are deliberately NOT judged by their own mtime, both because
// this tool writes them itself moments before the test runs and a "recently
// written" answer from them would be a false alarm:
//   - the worktree ROOT directory's own mtime. Creating an entry bumps the
//     parent directory's mtime, and deleteWorktree creates
//     `.autopilot-worktree.lock` in the root immediately before every
//     judgment and again before the pre-delete recheck. Judging it would
//     make the waiver unreachable from deleteWorktree — the only caller
//     that actually removes anything. The root's CONTENTS are still all
//     judged entry by entry below, so a file written there in the last 24
//     hours still fails the test; what is lost is the "an entry was removed
//     from the root recently" signal, which only matters for an untracked
//     root-level file in a tree that is otherwise clean and remote-backed.
//   - the tool's own lock file in the root, and only while it is a regular
//     file: a directory or symlink under that name, and every other
//     lifecycle file, is judged like any entry.
const IDLE_REMOTE_BACKED_MS = 24 * 60 * 60 * 1000;

function idleRemoteBacked(wt) {
  const deadline = Date.now() - IDLE_REMOTE_BACKED_MS;
  // Each pending item is [path, judgeMtime]; the worktree root is pushed
  // with judgeMtime false for the reason documented above.
  const pending = [[wt, false]];
  while (pending.length > 0) {
    const [cur, judgeMtime] = pending.pop();
    let st;
    try { st = fs.lstatSync(cur); } catch { return false; }
    const exempt = !judgeMtime && (cur === wt ? st.isDirectory() : st.isFile());
    if (!exempt && st.mtimeMs > deadline) return false;
    if (!st.isDirectory()) continue;
    let names;
    try { names = fs.readdirSync(cur); } catch { return false; }
    const atRoot = cur === wt;
    for (const name of names) {
      const child = path.join(cur, name);
      if (atRoot && name === '.autopilot-worktree.lock') {
        pending.push([child, false]);
        continue;
      }
      pending.push([child, true]);
    }
  }
  return true;
}

function checkUse(worktree, ctx) {
  const reasons = [];
  const lock = checkLock(worktree, ctx);
  if (lock.state === 'held') reasons.push('in_use');
  else if (lock.state === 'unknown') reasons.push('use_unknown');
  const mountInside = ownMountInsideTarget(ctx && ctx.procRoot, worktree);
  if (mountInside === true) reasons.push('in_use');
  else if (mountInside === null) reasons.push('use_unknown');
  const snapshot = ensureProcSnapshot(ctx);
  const usage = processUsesDir(worktree, snapshot, ctx);
  if (usage.pids.length > 0) reasons.push('in_use');
  const onlyRootQuery = usage.unknown === true && usage.needsRootQuery === true
    && usage.allUnknownsNeedRootQuery === true
    && usage.pids.length === 0 && lock.state === 'free';
  if (usage.unknown) {
    reasons.push(onlyRootQuery ? 'needs_root_query' : 'use_unknown');
  }
  const out = { reasons: [...new Set(reasons)], blockers: usage.blockers || [], blockerTotal: usage.total || 0 };
  if (onlyRootQuery) {
    out.needs_root_query = [queriedDirFor(targetPrefixes(worktree)) || path.resolve(worktree)];
  }
  return out;
}

function sha256File(file) {
  try {
    const buf = fs.readFileSync(file);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch { return null; }
}

// Orphan directory: a directory whose `.git` is a file pointing at a
// parent-repo gitdir that no longer exists. Deleting it is only ever
// allowed against a verified archive: the caller supplies the archive
// path and the sha256 it must currently have, and both the initial
// judgment and a re-verification right before removal must agree. Any
// leg that reads dirty, unknown or in use keeps the directory.
function deleteOrphanDir({ path: dirPath, backup, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const result = { removed: false, reasons: [] };
  const fail = (reasons, extra = {}) => ({
    ...result,
    reasons: dedupeReasons(reasons),
    deletable: false,
    ...extra,
  });
  if (!dirPath || typeof dirPath !== 'string') return fail(['git_metadata_missing']);
  const dir = path.resolve(dirPath);
  let st;
  try { st = fs.lstatSync(dir); } catch { return fail(['git_metadata_missing']); }
  if (!st.isDirectory() || st.isSymbolicLink()) return fail(['git_metadata_missing']);
  const parsed = parseGitFile(dir);
  if (parsed.kind === 'tampered') return fail(['tampered']);
  if (parsed.kind !== 'file') return fail(['git_metadata_missing']);
  // Not an orphan when the gitdir still exists: that is a live worktree
  // (or a tampered pointer caught above), never this path.
  if (parsed.gitdirExists) return fail(['git_metadata_missing']);
  // residuec1-1224 #2: an unreadable gitdir (EACCES...) is a LIVE worktree
  // whose registration is temporarily unreadable — never the orphan case.
  if (parsed.gitdirError) return fail(['status_unknown'], { error: `gitdir_unreadable:${parsed.gitdirError}` });
  // The directory must belong to this account; a foreign-owned orphan
  // is not ours to remove.
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (myUid != null && st.uid !== myUid) return fail(['use_unknown']);
  // Backup legs: shape first, then the live hash check.
  if (!backup || typeof backup !== 'object'
      || typeof backup.archive !== 'string' || !backup.archive
      || typeof backup.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(backup.sha256)) {
    return fail(['status_unknown']);
  }
  const archive = path.resolve(backup.archive);
  let archiveStat;
  try { archiveStat = fs.lstatSync(archive); } catch { return fail(['status_unknown']); }
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink()) return fail(['status_unknown']);
  if (sha256File(archive) !== String(backup.sha256).toLowerCase()) return fail(['status_unknown']);
  if (backupInsideTarget(archive, dir)) return fail(['status_unknown'], { error: 'backup_inside_target' });
  const match = backupMatchesDir(archive, dir);
  if (!match.ok) return fail(['status_unknown'], { error: `backup_mismatch:${match.why}` });
  // No registration may claim this directory: if the gitdir file's
  // owner repo still exists, its worktree list must not list the dir.
  // (An owner that no longer exists is the orphan case itself.)
  if (parsed.owner) {
    let list = null;
    try { list = parseWorktreeList(parsed.owner); } catch { list = null; }
    if (list) {
      if (list.some((item) => samePath(item.path, dir))) return fail(['git_metadata_missing']);
    } else if (gitRepoAvailable(parsed.owner)) {
      // Owner exists but its registration could not be read: unknown.
      return fail(['status_unknown']);
    }
  }
  // In-use leg: reuse the established use judgment on the directory.
  const use = checkUse(dir, c);
  if (use.reasons.length > 0) {
    return fail(use.reasons, {
      blockers: use.blockers || [],
      blocker_total: use.blockerTotal || 0,
      ...(use.needs_root_query ? { needs_root_query: use.needs_root_query } : {}),
    });
  }
  // Re-verify the directory's identity right before removal: anything that
  // changed in between keeps it. (The archive hash and content re-verify
  // runs right before the rmSync below.) residued6-1224 #4: the identity
  // re-check also compares the owner uid — a directory that changed hands is
  // no longer ours to remove.
  let nowStat;
  try { nowStat = fs.lstatSync(dir); } catch { return fail(['git_metadata_missing']); }
  if (!nowStat.isDirectory() || nowStat.isSymbolicLink() || nowStat.ino !== st.ino || nowStat.dev !== st.dev) {
    return fail(['status_unknown']);
  }
  if (myUid != null && nowStat.uid !== myUid) return fail(['use_unknown']);
  const parsedAgain = parseGitFile(dir);
  if (parsedAgain.kind !== 'file' || parsedAgain.gitdirExists) {
    return fail(['git_metadata_missing']);
  }
  // residued6-1224 #4: a gitdir that became unreadable (EACCES...) between the
  // judgment and the removal is a LIVE worktree again — never the orphan case.
  if (parsedAgain.gitdirError) {
    return fail(['status_unknown'], { error: `gitdir_unreadable:${parsedAgain.gitdirError}` });
  }
  // residuec1-1224 #2: the directory is re-verified against the backup right
  // before removal — anything that changed since the judgment keeps it.
  if (sha256File(archive) !== String(backup.sha256).toLowerCase()) return fail(['status_unknown']);
  const matchAgain = backupMatchesDir(archive, dir);
  if (!matchAgain.ok) return fail(['status_unknown'], { error: `backup_mismatch:${matchAgain.why}` });
  // residued6-1224 #3: after the last verified comparison, re-list the source
  // and re-check the backup file's identity (dev, ino, size) and digest.
  // Anything that changed since the verification keeps the directory:
  // source_changed / backup_changed.
  let exclFresh;
  try { exclFresh = orphanBackup.buildExclusions(dir); } catch (e) {
    return fail(['status_unknown'], { error: `source_relist:${codeOf(e)}` });
  }
  if (exclFresh.issues && exclFresh.issues.length) {
    return fail(['status_unknown'], { error: `source_relist:${exclFresh.issues[0].reason}` });
  }
  let relist;
  try { relist = orphanBackup.walkTree(dir, new Set(exclFresh.keys())); } catch (e) {
    return fail(['status_unknown'], { error: `source_relist:${codeOf(e)}` });
  }
  if (relist.issues && relist.issues.length) {
    return fail(['status_unknown'], { error: `source_relist:${relist.issues[0].reason}` });
  }
  if (relist.dirChanged && relist.dirChanged.length) {
    return fail(['source_changed'], { error: 'source_relist:changed_during_walk' });
  }
  const listing = (walk) => JSON.stringify(walk.map((e) => [e.rel, e.kind, e.size, e.sha256, e.linkTarget]));
  if (listing(relist) !== listing(matchAgain.listing || [])) {
    return fail(['source_changed'], { error: 'source_changed_since_verify' });
  }
  let archiveNow;
  try { archiveNow = fs.lstatSync(archive); } catch { return fail(['backup_changed'], { error: 'backup_changed:unreadable' }); }
  if (archiveNow.dev !== archiveStat.dev || archiveNow.ino !== archiveStat.ino || archiveNow.size !== archiveStat.size) {
    return fail(['backup_changed'], { error: 'backup_changed:identity' });
  }
  if (sha256File(archive) !== String(backup.sha256).toLowerCase()) {
    return fail(['backup_changed'], { error: 'backup_changed:sha256' });
  }
  // residued6-1224 #2: the recursive removal below must also still see the
  // backup OUTSIDE the target — re-ask right before the rmSync.
  if (backupInsideTarget(archive, dir)) return fail(['status_unknown'], { error: 'backup_inside_target_recheck' });
  // residued2-1224: name what the backup does NOT contain before the delete —
  // the top-level build dirs the backup excluded are gone for good with the tree.
  const excluded = Array.isArray(backup.excluded) ? backup.excluded : [];
  for (const row of excluded) {
    if (!row || typeof row.path !== 'string') continue;
    process.stderr.write(`safe-delete: ${dir}: backup excludes ${row.path} (${row.files} file(s), ${row.bytes} bytes)\n`);
  }
  try {
    fs.rmSync(dir, { recursive: true, force: false });
  } catch (e) {
    return fail(['status_unknown'], { error: `orphan_remove_failed:${codeOf(e)}` });
  }
  if (fs.existsSync(dir)) {
    return fail(['status_unknown'], { error: 'orphan_remove_failed:still_present' });
  }
  return { ...result, removed: true, reasons: [], deletable: true, ...(excluded.length ? { excluded } : {}) };
}

function resolveOwnerRepo(worktree, repoArg) {
  const parsed = parseGitFile(worktree);
  let owner = repoArg ? path.resolve(repoArg) : null;
  if (!owner && parsed.kind === 'file' && parsed.owner) owner = parsed.owner;
  return { parsed, owner };
}

function classifiedRefProbe(cwd, ref) {
  const run = git(cwd, ['rev-parse', '--verify', ref]);
  if (run.status === 0 && run.stdout) return { state: 'ok', sha: run.stdout };
  const message = `${run.stderr || ''}\n${run.stdout || ''}`;
  if (run.status === 1
      || /not a valid object name|Needed a single revision|unknown revision|ambiguous argument/i.test(message)) {
    return { state: 'missing' };
  }
  return { state: 'unknown' };
}

function inspectWorktreeStructure(wt, repoArg) {
  const parsed = parseGitFile(wt);
  let owner = repoArg ? path.resolve(repoArg) : null;
  let repoOk = false;
  const reasons = [];
  if (parsed.kind === 'missing' || parsed.kind === 'invalid') {
    reasons.push('git_metadata_missing');
  } else if (parsed.kind === 'tampered') {
    // A forged .git file is never deletable, whatever else also holds.
    reasons.push('tampered');
  } else if (parsed.kind === 'file' && !parsed.gitdirExists) {
    reasons.push('parent_repo_missing');
  } else {
    if (!owner && parsed.owner) owner = parsed.owner;
    if (!owner || !fs.existsSync(owner)) {
      reasons.push('parent_repo_missing');
    } else if (!gitRepoAvailable(owner)) {
      reasons.push(parsed.kind === 'file' ? 'parent_repo_missing' : 'git_metadata_missing');
    } else {
      repoOk = true;
    }
  }
  if (repoOk) {
    if (parsed.kind === 'directory' || samePath(wt, owner)) {
      reasons.push('main_worktree');
    } else {
      const list = parseWorktreeList(owner);
      if (!list) {
        reasons.push('git_metadata_missing');
      } else {
        const entry = list.find((item) => samePath(item.path, wt));
        if (!entry) reasons.push('git_metadata_missing');
        else if (list[0] && samePath(list[0].path, wt)) reasons.push('main_worktree');
      }
    }
  }
  return { parsed, owner, repoOk, reasons };
}

function judgeWorktree({ path: worktreePath, repo: repoArg, ctx, registeredMode } = {}) {
  const c = normalizeCtx(ctx);
  if (!c.privateAncestorCache) c.privateAncestorCache = new Map();
  const result = {
    deletable: false,
    reasons: [],
    branch: null,
    head: null,
    unmerged: emptyUnmerged(),
    blockers: [],
    blocker_total: 0,
  };
  const reasons = [];
  if (!worktreePath || typeof worktreePath !== 'string') {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  const wt = path.resolve(worktreePath);
  let stat;
  try { stat = fs.lstatSync(wt); } catch { stat = null; }
  if (!stat || !stat.isDirectory()) {
    const parsedMissing = parseGitFile(wt);
    if (parsedMissing.kind === 'file' && !parsedMissing.gitdirExists) reasons.push('parent_repo_missing');
    else if (parsedMissing.kind === 'tampered') reasons.push('tampered');
    else reasons.push('git_metadata_missing');
    const missingUse = checkUse(wt, c);
    reasons.push(...missingUse.reasons);
    result.blockers = missingUse.blockers;
    result.blocker_total = missingUse.blockerTotal;
    if (missingUse.needs_root_query) result.needs_root_query = missingUse.needs_root_query;
    return finish(result, reasons);
  }
  const structure = inspectWorktreeStructure(wt, repoArg);
  const parsed = structure.parsed;
  const owner = structure.owner;
  const repoOk = structure.repoOk;
  reasons.push(...structure.reasons);

  const canProbe = parsed.kind === 'directory'
    || (parsed.kind === 'file' && parsed.gitdirExists);
  if (canProbe) {
    const headRun = git(wt, ['rev-parse', '--verify', 'HEAD']);
    if (headRun.status === 0 && headRun.stdout) {
      result.head = headRun.stdout;
    } else if (repoOk) {
      reasons.push('status_unknown');
    }
    const branchRun = git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (branchRun.status === 0 && branchRun.stdout) {
      result.branch = normalizeBranch(branchRun.stdout);
    } else if (branchRun.status === 1) {
      result.branch = null;
    } else if (repoOk) {
      reasons.push('status_unknown');
    }
  }

  const clean = checkClean(wt, c);
  reasons.push(...clean.reasons);
  if (clean.collapsed_stray) result.collapsed_stray = clean.collapsed_stray;

  // registered-list mode (01MAEJYZDRT45WT106MRXJZZ9K): the merged-to-remote-trunk
  // leg below is REPLACED by the caller's registered-branch check
  // (not_on_registered_branch, judged exactly once per tree outside this
  // function). Every other leg — structure, head, clean, use — is the shared
  // rule, unchanged and unloosened.
  if (repoOk && !registeredMode) {
    // sdgap1-1225 #1: the origin read runs ALWAYS, and the caller's merge verdict
    // (reap judged the head merged against its own --integration-ref) can no
    // longer stand in for the remote-mainline legs: a repo with NO origin keeps
    // with no_remote_backup — nothing remote holds the commits, whatever a local
    // integration branch says. An unreadable read ('unknown') keeps with
    // merge_unknown and the remote legs below never run, even when they would
    // have answered merged. Only a proven origin ('yes') faces checkMerged.
    const originState = repoOriginState(owner);
    const tips = [];
    if (result.head) tips.push(result.head);
    if (result.branch) {
      const tipProbe = classifiedRefProbe(owner, `refs/heads/${result.branch}`);
      if (tipProbe.state === 'ok') {
        tips.push(tipProbe.sha);
      } else if (tipProbe.state === 'missing') {
        reasons.push('git_metadata_missing');
      } else {
        reasons.push('status_unknown');
      }
    }
    if (tips.length === 0) {
      reasons.push('merge_unknown');
    } else if (originState === 'unknown') {
      reasons.push('merge_unknown');
    } else if (originState === 'no') {
      reasons.push('no_remote_backup');
    } else {
      const merge = checkMerged(owner, tips, c);
      if (merge.status === 'not_merged') {
        reasons.push('not_merged');
        result.unmerged = merge.unmerged || emptyUnmerged();
      } else if (merge.status === 'unknown') {
        reasons.push('merge_unknown');
      }
    }
  }

  const use = checkUse(wt, c);
  // 01MB8ZEW5W0N2PQ6699VC4N3CH: the root-query waiver. The root query
  // command is retired, so `needs_root_query` as the ONLY reason would keep
  // every tree forever. When this tree is otherwise deletable — not
  // registered-list mode, no other reason yet (clean, HEAD readable,
  // commits on a remote mainline), the one use reason is exactly
  // `needs_root_query`, and nothing in it has been written for 24 hours —
  // the content is remote-backed and recoverable, so the query is waived:
  // reasons stay empty and the output carries `root_query_waived` instead of
  // `needs_root_query`. Everything else is untouched: in_use, use_unknown,
  // a live own-account process and an unreadable mountinfo all keep as
  // before, and any second reason collapses needs_root_query to
  // use_unknown exactly as finish() always did.
  const waivedRootQuery = !registeredMode
    && reasons.length === 0
    && use.reasons.length === 1 && use.reasons[0] === 'needs_root_query'
    && idleRemoteBacked(wt);
  if (waivedRootQuery) {
    result.root_query_waived = true;
  } else {
    reasons.push(...use.reasons);
    if (use.needs_root_query) result.needs_root_query = use.needs_root_query;
  }
  result.blockers = use.blockers;
  result.blocker_total = use.blockerTotal;
  return finish(result, reasons);
}

function judgeBranch({ repo: repoArg, branch: branchArg, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const result = {
    deletable: false,
    reasons: [],
    branch: normalizeBranch(branchArg) || null,
    head: null,
    unmerged: emptyUnmerged(),
  };
  const reasons = [];
  const branch = result.branch;
  if (!repoArg || typeof repoArg !== 'string') {
    reasons.push('parent_repo_missing');
    return finish(result, reasons);
  }
  const repo = path.resolve(repoArg);
  if (!fs.existsSync(repo)) {
    reasons.push('parent_repo_missing');
    return finish(result, reasons);
  }
  if (!gitRepoAvailable(repo)) {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  if (!branch) {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  if (PROTECTED_BRANCHES.has(branch)) reasons.push('main_worktree');
  // sdgap1-1225 #1: the origin read runs ALWAYS, and a caller's merge verdict
  // (reap judged the tip integrated against its explicit --integration-ref) can
  // no longer stand in for the remote-mainline legs: a repo with NO origin keeps
  // with no_remote_backup — nothing remote holds the commits, whatever a local
  // integration branch says. An unreadable origin ('unknown') keeps the branch
  // with merge_unknown and the remote-mainline leg below never runs, even when
  // it would have answered merged. Every other guard (checked_out, symbolic,
  // status, the caller's own CAS on the same tip) is unchanged.
  const originState = repoOriginState(repo);
  const defaultBranch = originDefaultBranch(repo, c);
  if (originState === 'no') reasons.push('no_remote_backup');
  if (!defaultBranch) {
    // A proven no-origin repo is not an unknown: no_remote_backup above says why.
    if (originState !== 'no') reasons.push('merge_unknown');
  } else if (branch === defaultBranch) {
    reasons.push('main_worktree');
  }

  const list = parseWorktreeList(repo);
  if (!list) {
    reasons.push('git_metadata_missing');
  } else {
    const held = branchHeldByOperation(list, branch, gitCommonDir(repo));
    if (list.some((item) => item.branch === branch) || held.held) reasons.push('checked_out');
    if (held.unknown) reasons.push('status_unknown');
  }

  const symbolic = git(repo, ['symbolic-ref', '--quiet', `refs/heads/${branch}`]);
  const isSymbolic = symbolic.status === 0;
  if (symbolic.status !== 0 && symbolic.status !== 1) reasons.push('status_unknown');
  if (isSymbolic) {
    reasons.push('git_metadata_missing');
    reasons.push('merge_unknown');
  } else {
    const tipProbe = classifiedRefProbe(repo, `refs/heads/${branch}`);
    if (tipProbe.state === 'ok') {
      result.head = tipProbe.sha;
      // 01MAW5KDN37R35MB6QM8S6RJ79: rev-parse can resolve a ref whose tip object
      // is NOT a readable commit (a ref updated to a non-commit object, or an
      // object the store can no longer read). Probe the object directly —
      // `cat-file -t` must answer "commit" — or keep the branch: deleting it
      // would destroy the last record of a commit the main repo cannot read.
      // This narrows deletability only; it relaxes no existing condition.
      const tipType = git(repo, ['cat-file', '-t', result.head]);
      if (tipType.status !== 0 || tipType.stdout !== 'commit') {
        reasons.push('commit_unreadable_in_main_repo');
      }
      // The remote-mainline rule decides only for a proven origin: a no-origin
      // repo already keeps with no_remote_backup above, and an unreadable
      // origin read keeps with merge_unknown (sdgap1-1225).
      if (originState === 'unknown') {
        reasons.push('merge_unknown');
      } else if (originState !== 'no') {
        const merge = checkMerged(repo, [result.head], c);
        if (merge.status === 'not_merged') {
          reasons.push('not_merged');
          result.unmerged = merge.unmerged || emptyUnmerged();
        } else if (merge.status === 'unknown') {
          reasons.push('merge_unknown');
        }
      }
    } else if (tipProbe.state === 'missing') {
      reasons.push('git_metadata_missing');
      reasons.push('merge_unknown');
    } else {
      reasons.push('status_unknown');
      reasons.push('merge_unknown');
    }
  }
  return finish(result, reasons);
}

function escapeGitDirPattern(raw) {
  let pattern = String(raw);
  const dirOnly = pattern.endsWith('/');
  if (dirOnly) pattern = pattern.slice(0, -1);
  const anchored = pattern.startsWith('/');
  if (anchored) pattern = pattern.slice(1);
  let escaped = pattern.replace(/([\\*?\[\]])/g, '\\$1');
  if (escaped.startsWith('#') || escaped.startsWith('!')) escaped = `\\${escaped}`;
  escaped = escaped.replace(/[ \t]+$/, (ws) => ws.split('').map((c) => `\\${c}`).join(''));
  return `${anchored ? '/' : ''}${escaped}${dirOnly ? '/' : ''}`;
}

function writeRemoveExcludes(gitDir, worktree, ctx) {
  const file = path.join(gitDir, 'autopilot-remove-excludes');
  const patterns = [
    ...[...ROOT_WHITELIST].map((name) => `/${name}`),
    ...buildJunkPatterns(worktree, ctx),
  ].map(escapeGitDirPattern);
  try {
    fs.writeFileSync(file, `${patterns.join('\n')}\n`);
    return { file };
  } catch (e) {
    return { error: `exclude_write_failed:${codeOf(e)}` };
  }
}

function createLockIfAbsent(lockPath) {
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile() || st.isSymbolicLink()) return { valid: false, error: 'invalid_lock' };
    return { valid: true, created: false };
  } catch (e) {
    if (!e || e.code !== 'ENOENT') return { valid: false, error: codeOf(e) };
  }
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    return { valid: true, created: true };
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isFile() && !st.isSymbolicLink()) return { valid: true, created: false };
      } catch { /* fall through */ }
    }
    return { valid: false, error: codeOf(e) };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function acquireLifetimeLock(lockPath) {
  let fd;
  try {
    const flags = (fs.constants.O_RDWR || 2) | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(lockPath, flags);
    const st = fs.fstatSync(fd);
    const lst = fs.lstatSync(lockPath);
    if (!st.isFile() || !lst.isFile() || lst.isSymbolicLink()
        || st.ino !== lst.ino || st.dev !== lst.dev) {
      fs.closeSync(fd);
      return { state: 'invalid' };
    }
    const r = spawnSync('flock', ['-n', '-E', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      encoding: 'utf8',
      timeout: 10000,
    });
    if (r.error) { fs.closeSync(fd); return { state: 'unknown', error: codeOf(r.error) }; }
    if (r.status === 75) { fs.closeSync(fd); return { state: 'held' }; }
    if (r.status !== 0) { fs.closeSync(fd); return { state: 'unknown', error: `flock_status_${r.status}` }; }
    return {
      state: 'locked',
      ino: st.ino,
      dev: st.dev,
      release() { try { fs.closeSync(fd); } catch { /* released */ } },
    };
  } catch (e) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* closed */ }
    }
    return { state: 'unknown', error: codeOf(e) };
  }
}

function removeWorktreeUnderLock(owner, wt, excludesFile, ctx) {
  const r = spawnSync('git', [
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', `core.excludesFile=${excludesFile}`,
    '-C', owner, 'worktree', 'remove', wt,
  ], {
    encoding: 'utf8',
    env: gitEnv(),
    timeout: (ctx && ctx.removeTimeoutMs) || 60000,
    maxBuffer: 64 << 20,
  });
  if (r.error) return { state: 'unknown', error: r.error.code || r.error.message };
  if (r.status === 0) return { state: 'removed' };
  return {
    state: 'failed',
    stdout: (r.stdout || '').trim(),
    stderr: (r.stderr || '').trim(),
  };
}

function expectedIdentityMismatch(expect, judgment, worktree) {
  if (!expect || typeof expect !== 'object') return false;
  if (expect.head != null && expect.head !== judgment.head) return true;
  if (expect.branch != null && normalizeBranch(expect.branch) !== judgment.branch) return true;
  if (expect.markerSha256 != null) {
    let sha = null;
    try {
      sha = crypto.createHash('sha256')
        .update(fs.readFileSync(path.join(worktree, '.autopilot-worktree')))
        .digest('hex');
    } catch { /* unreadable marker is an identity mismatch */ }
    if (sha !== String(expect.markerSha256).toLowerCase()) return true;
  }
  return false;
}

// Pre-delete re-check. The root-query verdict cached by the judgment is
// CLEARED after the re-scan (residued12-1224), so the same directory is
// asked again instead of reusing the first answer: a root or own-uid
// process that moved into the target after the first ask gets a fresh
// verdict, and the second answer — in_use, unknown, non-zero exit, timeout,
// malformed output — keeps the target exactly like the first. Only clear on
// BOTH asks deletes. Re-scans the process table, then re-checks
// cleanliness and use. A root or own-uid process that only the re-scan
// sees is treated as unknown; since a bare pid cannot prove identity, it
// is the same process only when pid AND start time match the first
// snapshot — a reused pid, or a start time unreadable on either side, is
// a new process. Returns { ok: true } when every leg still passes, or
// { ok: false, result } carrying the judgment with the new reasons.
function preDeleteRecheck(wt, freshCtx, judgment) {
  const firstSnapshot = freshCtx.procSnapshot;
  // residued12-1224: first-snapshot identity by pid + start time (null
  // when the start time was unreadable). A re-scan pid is the same
  // process only when both sides read the same start time.
  const firstStartByPid = new Map(
    (firstSnapshot && firstSnapshot.processes || []).map((p) => [p.pid, p.startTime == null ? null : p.startTime]),
  );
  refreshProcSnapshot(freshCtx);
  // residued12-1224: drop the judgment's cached root-query verdicts so
  // the query command runs again for the same directory. The
  // per-directory result seam still answers; an array-valued seam entry
  // hands the second ask its own answer.
  if (freshCtx.rootQueryBatchCache) freshCtx.rootQueryBatchCache.clear();
  const clean = checkClean(wt, freshCtx);
  if (clean.reasons.length > 0) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, ...clean.reasons]),
      },
    };
  }
  const lock = checkLock(wt, freshCtx);
  if (lock.state !== 'free') {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, lock.state === 'held' ? 'in_use' : 'use_unknown']),
      },
    };
  }
  // A waived judgment rests on the tree being idle, so ask again whatever the process table
  // says now: the unreadable root process may have written and exited during the gap.
  if (judgment.root_query_waived === true && !idleRemoteBacked(wt)) {
    return {
      ok: false,
      result: { ...judgment, deletable: false, reasons: dedupeReasons([...judgment.reasons, 'use_unknown']) },
    };
  }
  const usage = processUsesDir(wt, freshCtx.procSnapshot, freshCtx);
  if (usage.pids.length > 0 || usage.unknown) {
    // 01MB8ZEW5W0N2PQ6699VC4N3CH: the first judgment waived the retired root
    // query because the tree was idle and remote-backed. The re-scan still
    // sees the unreadable root process and nothing answers for it, so when
    // that is the ONLY use reason left the waiver still holds (the idle
    // test was just re-run above). The reason set is read back through checkUse — the same
    // function judgeWorktree used — so "only needs_root_query" means exactly
    // that across all three of its legs (lock, mountinfo, process table),
    // not just the process table. Any other shape (a live pid, an unknown
    // that is not root-query, a mount that reads in_use or unknown) keeps
    // exactly as before.
    const useNow = checkUse(wt, freshCtx);
    const waived = judgment.root_query_waived === true
      && useNow.reasons.length === 1 && useNow.reasons[0] === 'needs_root_query';
    if (!waived) {
      return {
        ok: false,
        result: {
          ...judgment,
          deletable: false,
          reasons: dedupeReasons([
            ...judgment.reasons,
            ...(usage.pids.length > 0 ? ['in_use'] : []),
            ...(usage.unknown ? ['use_unknown'] : []),
          ]),
          blockers: usage.blockers || [],
          blocker_total: usage.total || 0,
        },
      };
    }
  }
  // A root or own-uid unreadable process that only the re-scan sees keeps
  // the target: identity is pid + start time (residued12-1224), so a pid
  // absent from the first snapshot, a reused pid whose start time differs,
  // and a start time unreadable on either side are all NEW processes the
  // first snapshot never saw. A transient process that has already exited
  // by the time it is re-read is not a blocker: re-read the pid's presence
  // and skip it when it is gone; any other presence keeps the target.
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const proc of freshCtx.procSnapshot.processes || []) {
    if (!proc.unreadable || !proc.uids) continue;
    const firstStart = firstStartByPid.get(proc.pid);
    if (firstStart != null && proc.startTime != null && firstStart === proc.startTime) continue;
    const isRoot = proc.uids.real === 0 || proc.uids.eff === 0;
    const isOwn = myUid != null && (proc.uids.real === myUid || proc.uids.eff === myUid);
    if (!isRoot && !isOwn) continue;
    const presence = procPresence(freshCtx.procRoot, String(proc.pid));
    if (presence === 'gone') continue;
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, 'use_unknown']),
        blockers: [{ pid: proc.pid, uid: proc.uids.real, category: isRoot ? 'root' : 'own_uid' }],
        blocker_total: 1,
      },
    };
  }
  // residued13-1224: the second root query above spends up to
  // ROOT_QUERY_TIMEOUT_MS inside the command, and the cleanliness check ran
  // BEFORE it — a file written into the target during the query would be
  // removed with the tree unseen. After every second-use check has passed,
  // look at the worktree contents once more, before the HEAD re-read: any
  // reason keeps the target and is reported as-is. The removal has not
  // started here, so this keep is never a partial_removal.
  const cleanAfterQuery = checkClean(wt, freshCtx);
  if (cleanAfterQuery.reasons.length > 0) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, ...cleanAfterQuery.reasons]),
      },
    };
  }
  // Last check before any removal step: re-read HEAD and the current
  // branch name, and the branch tip, and require all three to still
  // match the judgment. A commit made during the root query (up to
  // ROOT_QUERY_TIMEOUT_MS) would otherwise be silently lost when a
  // detached HEAD is removed; a read failure is unknown, not a match.
  // This runs after every other check so it sits closest to removal.
  const headNow = git(wt, ['rev-parse', '--verify', 'HEAD']);
  if (headNow.status !== 0 || !headNow.stdout || headNow.stdout !== judgment.head) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([
          ...judgment.reasons,
          headNow.status === 0 && headNow.stdout ? 'head_changed' : 'head_unknown',
        ]),
      },
    };
  }
  const branchNow = git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branchNow.status !== 0 && branchNow.status !== 1) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, 'head_unknown']),
      },
    };
  }
  const branchNameNow = branchNow.status === 1 ? null : normalizeBranch(branchNow.stdout);
  if (branchNameNow !== judgment.branch) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, 'head_changed']),
      },
    };
  }
  if (judgment.branch) {
    const tipNow = git(wt, ['rev-parse', '--verify', `refs/heads/${judgment.branch}`]);
    if (tipNow.status !== 0 || !tipNow.stdout || tipNow.stdout !== headNow.stdout) {
      return {
        ok: false,
        result: {
          ...judgment,
          deletable: false,
          reasons: dedupeReasons([
            ...judgment.reasons,
            tipNow.status === 0 && tipNow.stdout ? 'head_changed' : 'head_unknown',
          ]),
        },
      };
    }
  }
  return { ok: true };
}

// Pin a detached or non-tip HEAD before a worktree removal. When the
// judgment shows a branch whose tip still equals HEAD, the branch
// itself preserves the commit, so nothing is pinned. In every other
// case (detached HEAD, or HEAD ahead of its branch tip) a create-only
// archive ref under refs/archive/<UTC date>/detached/<name> is created
// first; failure or an existing ref keeps the worktree untouched.
function pinDetachedHead(owner, wt, judgment) {
  if (!judgment || !judgment.head) return { pinned: false, error: 'head_unknown' };
  if (judgment.branch) {
    const tip = git(owner, ['rev-parse', '--verify', `refs/heads/${judgment.branch}`]);
    if (tip.status === 0 && tip.stdout === judgment.head) return { pinned: false };
  }
  const date = new Date().toISOString().slice(0, 10);
  const slug = crypto.createHash('sha256').update(path.resolve(wt)).digest('hex').slice(0, 12);
  const ref = `refs/archive/${date}/detached/${slug}`;
  const r = git(owner, ['update-ref', '-m', 'safe-delete: pin detached head', ref, judgment.head, '0000000000000000000000000000000000000000']);
  if (r.status !== 0) return { pinned: false, error: r.stderr || 'archive_pin_failed' };
  return { pinned: true, ref };
}

// residuec1-1224 #5: the superseded release exception is GONE. The former
// expect.supersededPin / supersededLandedIn path (verifySupersededPin) let a
// worktree whose commits were NOT on the remote mainline be deleted when a
// pin ref and a merged successor existed. The rule is now unconditional: a
// worktree whose commit is not an ancestor of the remote mainline is judged
// not_merged and kept — listed only, never deleted.

// Post-delay merge re-check for deleteWorktree: re-run the remote-trunk
// merge leg for the FIRST judgment's tips on cleared caches, so a trunk
// moved or force-pushed during the delay keeps the tree. It deliberately
// does not re-read HEAD, branch, cleanliness, use or root queries — those
// are re-checked by preDeleteRecheck, and judging them here would mask
// that guard (and its mutant proofs). Returns a fresh {head, branch} for
// the caller's identity re-check, or {keep} when the merge leg fails.
function recheckMergeAfterDelay(wt, owner, freshCtx, registeredMode, judgment0) {
  if (registeredMode || !judgment0.head) return null;
  const tips = [judgment0.head];
  if (judgment0.branch) {
    const tipProbe = classifiedRefProbe(owner, `refs/heads/${judgment0.branch}`);
    if (tipProbe.state === 'ok') tips.push(tipProbe.sha);
    else if (tipProbe.state === 'missing') {
      return { keep: { ...judgment0, deletable: false, reasons: ['git_metadata_missing'], removed: false } };
    } else {
      return { keep: { ...judgment0, deletable: false, reasons: ['status_unknown'], removed: false } };
    }
  }
  const originState = repoOriginState(owner);
  if (originState === 'unknown') {
    return { keep: { ...judgment0, deletable: false, reasons: ['merge_unknown'], removed: false } };
  }
  if (originState === 'no') {
    return { keep: { ...judgment0, deletable: false, reasons: ['no_remote_backup'], removed: false } };
  }
  const merge = checkMerged(owner, tips, freshCtx);
  if (merge.status === 'not_merged') {
    return {
      keep: {
        ...judgment0,
        deletable: false,
        reasons: ['not_merged'],
        unmerged: merge.unmerged || emptyUnmerged(),
        removed: false,
      },
    };
  }
  if (merge.status !== 'merged') {
    return { keep: { ...judgment0, deletable: false, reasons: ['merge_unknown'], removed: false } };
  }
  // Fresh HEAD/branch for the identity re-check only (no judgment here).
  const headRun = git(wt, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const branchRun = git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return {
    head: headRun.status === 0 && headRun.stdout ? headRun.stdout : judgment0.head,
    branch: branchRun.status === 0 && branchRun.stdout ? normalizeBranch(branchRun.stdout) : judgment0.branch,
  };
}

// Registered-list counterpart of recheckMergeAfterDelay: after the gap,
// re-verify only the registered legs the first judgment proved — live HEAD,
// attached-branch tip, and containment on the registered remote branch.
// A full re-judgment here would spend the root-query two-ask protocol
// preDeleteRecheck still needs; cleanliness/use stay with it.
function recheckRegisteredAfterDelay(wt, registeredItem, judgment0, allowLocalRemote) {
  if (!registeredItem || !judgment0.head) return null;
  const headRun = git(wt, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (headRun.status !== 0 || !headRun.stdout || headRun.stdout !== judgment0.head) {
    return { keep: { ...judgment0, deletable: false, reasons: ['head_changed'], removed: false } };
  }
  const branchRun = git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = branchRun.status === 0 && branchRun.stdout ? normalizeBranch(branchRun.stdout) : null;
  if (branch) {
    const tip = classifiedRefProbe(registeredItem.repo, `refs/heads/${branch}`);
    if (tip.state !== 'ok' || tip.sha !== registeredItem.head) {
      return { keep: { ...judgment0, deletable: false, reasons: ['head_changed'], removed: false } };
    }
  }
  const remote = registeredRemoteLeg({
    repo: registeredItem.repo,
    remote: registeredItem.remote,
    remoteBranch: registeredItem.remote_branch,
    head: registeredItem.head,
    remoteRepo: registeredItem.remote_repo,
    allowLocalRemote: allowLocalRemote === true,
  });
  if (!remote.ok) {
    return { keep: { ...judgment0, deletable: false, reasons: ['not_on_registered_branch'], removed: false } };
  }
  return { head: judgment0.head, branch };
}

function deleteWorktree({ path: worktreePath, repo: repoArg, ctx, expect, registeredMode, registeredItem, registrationCheck } = {}) {
  const c = normalizeCtx(ctx);
  const freshCtx = createContext({
    procRoot: c.procRoot,
    rootQueryCommand: c.rootQueryCommand || null,
    rootQueryResults: c.rootQueryResults || null,
    rootQueryPids: c.rootQueryPids || null,
    configFile: c.configFile || null,
    removeTimeoutMs: c.removeTimeoutMs,
    recheckDelay: c.recheckDelay || null,
  });
  if (!worktreePath || typeof worktreePath !== 'string') {
    return { ...judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx, registeredMode }), removed: false };
  }
  const wt = path.resolve(worktreePath);
  let isDir = false;
  try { isDir = fs.lstatSync(wt).isDirectory(); } catch { isDir = false; }
  if (!isDir) {
    return { ...judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx, registeredMode }), removed: false };
  }
  const structure = inspectWorktreeStructure(wt, repoArg);
  const headAtEntry = git(wt, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const headAtEntrySha = headAtEntry.status === 0 ? headAtEntry.stdout : null;
  if (structure.reasons.length > 0 || !structure.owner) {
    return { ...judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx, registeredMode }), removed: false };
  }
  getRemoteTrunk(structure.owner, freshCtx);
  const lockPath = path.join(wt, '.autopilot-worktree.lock');
  const lockInfo = createLockIfAbsent(lockPath);
  if (!lockInfo.valid) {
    const judgment = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx, registeredMode });
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'use_unknown']),
      removed: false,
      error: `lock_unavailable:${lockInfo.error || 'invalid'}`,
    };
  }
  const held = acquireLifetimeLock(lockPath);
  if (held.state === 'held') {
    const judgment = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx, registeredMode });
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'in_use']),
      removed: false,
      error: 'lock_held',
    };
  }
  if (held.state !== 'locked') {
    const judgment = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx, registeredMode });
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'use_unknown']),
      removed: false,
      error: `lock_unavailable:${held.error || held.state}`,
    };
  }
  try {
    freshCtx.ownLock = { path: lockPath, ino: held.ino, dev: held.dev };
    const owner = structure.owner;
    // HEAD re-read under the lifetime lock: a HEAD moved between the
    // caller's scan and the lock must keep the tree, even when the new
    // HEAD is also merged and clean.
    const headUnderLock = git(wt, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (headAtEntrySha && headUnderLock.status === 0 && headUnderLock.stdout !== headAtEntrySha) {
      const j = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx, registeredMode });
      return { ...j, deletable: false, reasons: ['head_changed'], removed: false };
    }
    // The first judgment uses a snapshot taken before the lock; a process
    // could enter the target between that snapshot and the removal. Rule 6
    // re-scans immediately before deciding, then the judgment is taken on
    // the fresh table (the re-scan replaces the cached snapshot).
    refreshProcSnapshot(freshCtx);
    // sdgap1-1225 #1: the shared rule's own merge verdict is final — the caller's
    // integration-ref verdict is no longer adopted even for a repo with no
    // origin; a no-origin repo keeps with no_remote_backup inside the judgment.
    const judgment0 = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx, registeredMode });
    // The merge leg is the rule's OWN final verdict, never the caller's: not_merged and
    // merge_unknown keep the tree even when the caller (repo-residue-sweep's release
    // condition) already judged the tip against a pinned remote mainline. The caller's
    // verdict is the first gate, not a bypass — a tip that moved or a trunk that moved
    // since the scan is caught here, under the lifetime lock, right before the removal.
    if (!judgment0.deletable) return { ...judgment0, removed: false };
    if (headAtEntrySha && judgment0.head && judgment0.head !== headAtEntrySha) {
      return { ...judgment0, deletable: false, reasons: ['head_changed'], removed: false };
    }
    if (expect && typeof expect.head === 'string' && expect.head && judgment0.head && judgment0.head !== expect.head
        && expect.branch == null && expect.markerSha256 == null && /^0{40,64}$/.test(expect.head) === false) {
      return { ...judgment0, deletable: false, reasons: ['head_changed'], removed: false };
    }
    if (expectedIdentityMismatch(expect, judgment0, wt)) {
      return {
        ...judgment0,
        deletable: false,
        reasons: dedupeReasons([...judgment0.reasons, 'status_unknown']),
        removed: false,
        error: 'identity_changed',
      };
    }
    // Pre-delete re-check: the judgment above may have spent up to
    // ROOT_QUERY_TIMEOUT_MS in the root query, during which an ignored
    // file could appear or a process could enter the target. Re-scan
    // the process table, re-check cleanliness, and re-judge use, all
    // on the SAME freshCtx with the cached root-query verdict cleared,
    // so the same directory is asked again before anything is removed
    // (residued12-1224). A root or own-uid process that was NOT in the
    // first snapshot — or that re-appears on a reused pid — cannot be
    // proven the process the first snapshot saw, so it stays unknown
    // and keeps the target.
    // Gap between the judgment above and the pre-delete re-check below:
    // seconds, not milliseconds, so a state change can surface there.
    // Registered-list callers also re-judge the registered remote leg
    // across their own delay before calling here; the gap below is still
    // paid, so the locked judgment and preDeleteRecheck are never
    // back-to-back, and the registered legs are re-verified after it.
    awaitRecheckDelay(freshCtx);
    // Re-check the merge leg on fresh remote evidence after the gap: the
    // first judgment cached the trunk, and a trunk moved or force-pushed
    // during the delay must keep the tree. Cleanliness, lock and use are
    // re-checked exclusively by preDeleteRecheck below.
    if (freshCtx.remoteCache) freshCtx.remoteCache.clear();
    if (freshCtx.defaultBranchCache) freshCtx.defaultBranchCache.clear();
    const mergeRecheck = recheckMergeAfterDelay(wt, structure.owner, freshCtx, registeredMode, judgment0);
    if (mergeRecheck && mergeRecheck.keep) return { ...mergeRecheck.keep, removed: false };
    // Identity (branch / marker) was checked before the delay; a branch
    // switch at the same commit during the gap must also keep the tree.
    if (mergeRecheck && expectedIdentityMismatch(expect, mergeRecheck, wt)) {
      return {
        ...judgment0,
        deletable: false,
        reasons: dedupeReasons([...judgment0.reasons, 'status_unknown']),
        removed: false,
        error: 'identity_changed',
      };
    }
    if (registeredItem) {
      const regRecheck = recheckRegisteredAfterDelay(wt, registeredItem, judgment0, c.allowLocalRemote);
      if (regRecheck && regRecheck.keep) return { ...regRecheck.keep, removed: false };
    }
    const preDelete = preDeleteRecheck(wt, freshCtx, judgment0);
    if (!preDelete.ok) return { ...preDelete.result, removed: false };
    const gitDirRun = git(wt, ['rev-parse', '--absolute-git-dir']);
    if (gitDirRun.status !== 0 || !gitDirRun.stdout) {
      return { ...judgment0, removed: false, error: 'exclude_unavailable' };
    }
    const exclude = writeRemoveExcludes(gitDirRun.stdout, wt, freshCtx);
    if (exclude.error) return { ...judgment0, removed: false, error: exclude.error };
    let outcome;
    try {
      // Registered-list only: the delays above can outlive the
      // registration deadline. Revalidate it here, with no further wait
      // between this check and the removal, or an expired registration
      // would still authorize the deletion.
      if (typeof registrationCheck === 'function') {
        let reg;
        try { reg = registrationCheck(); } catch { reg = { ok: false }; }
        if (!reg || reg.ok !== true) {
          return {
            ...judgment0,
            deletable: false,
            reasons: dedupeReasons([...judgment0.reasons, 'registration_invalid']),
            removed: false,
          };
        }
      }
      // Final fast cwd re-scan, ahead of the mount check: between the full
      // scans and here a process can still walk into the target. A cwd at
      // or inside the target keeps it; an unreadable process table stays
      // unknown. Both final checks run inside this try so a block still
      // removes the excludes file below — nothing is left behind in the
      // git-managed directory.
      const cwdInside = ownCwdInsideTarget(freshCtx.procRoot, wt);
      if (cwdInside !== false) {
        return {
          ...judgment0,
          deletable: false,
          reasons: dedupeReasons([
            ...judgment0.reasons,
            ...(cwdInside === true ? ['in_use'] : []),
            ...(cwdInside === null ? ['use_unknown'] : []),
          ]),
          removed: false,
        };
      }
      // Last check before the removal itself: any mount point at or inside
      // the target keeps it, an unreadable own mountinfo stays unknown. It
      // runs after the process, cleanliness, lock and commit checks, with
      // nothing between it and the removal.
      const mountInside = ownMountInsideTarget(freshCtx.procRoot, wt);
      if (mountInside === true || mountInside === null) {
        return {
          ...judgment0,
          deletable: false,
          reasons: dedupeReasons([
            ...judgment0.reasons,
            ...(mountInside === true ? ['in_use'] : []),
            ...(mountInside === null ? ['use_unknown'] : []),
          ]),
          removed: false,
        };
      }
      // Pin a detached or non-tip HEAD under a create-only archive ref
      // before anything is removed; a pin failure keeps the worktree.
      const pin = pinDetachedHead(owner, wt, judgment0);
      if (pin.error) {
        return {
          ...judgment0,
          deletable: false,
          reasons: dedupeReasons([...judgment0.reasons, 'status_unknown']),
          removed: false,
          error: `archive_pin_failed:${pin.error}`,
        };
      }
      outcome = removeWorktreeUnderLock(owner, wt, exclude.file, freshCtx);
    } finally {
      try { fs.unlinkSync(exclude.file); } catch { /* removed with admin dir or already gone */ }
    }
    if (outcome.state === 'removed') return { ...judgment0, removed: true };
    // From here on the removal has STARTED: git may already have deleted
    // tracked files or dropped its own registration even when it exits
    // nonzero or is killed on the timeout. A remaining directory must
    // never look untouched — report partial_removal with the path.
    const dirRemains = (() => {
      try { return fs.statSync(wt).isDirectory(); } catch { return false; }
    })();
    if (outcome.state === 'unknown') {
      return {
        ...judgment0,
        deletable: false,
        reasons: dedupeReasons([
          ...judgment0.reasons,
          'use_unknown',
          ...(dirRemains ? ['partial_removal'] : []),
        ]),
        removed: false,
        ...(dirRemains ? { partialPath: wt } : {}),
        error: `lock_unavailable:${outcome.error}`,
      };
    }
    if (dirRemains) {
      return {
        ...judgment0,
        deletable: false,
        reasons: dedupeReasons([...judgment0.reasons, 'partial_removal']),
        removed: false,
        partialPath: wt,
        error: outcome.stderr || outcome.stdout || 'worktree_remove_failed',
      };
    }
    return { ...judgment0, removed: false, error: outcome.stderr || outcome.stdout || 'worktree_remove_failed' };
  } finally {
    held.release();
  }
}

// Dispatch-copy removal: unlike a worktree there is no lock or archive pin,
// so the caller-supplied recheck (fresh remote / task / structure proof) is
// the only git-side guard. Fail closed at every step.
function removeDispatchClone(dir, { ctx, recheck } = {}) {
  const keep = (reasons) => ({ removed: false, reasons: [...new Set(reasons)] });
  if (!dir || typeof dir !== 'string') return keep(['status_unknown']);
  const target = path.resolve(dir);
  let st;
  try { st = fs.lstatSync(target); } catch { return keep(['status_unknown']); }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!st.isDirectory() || st.isSymbolicLink() || myUid === null || st.uid !== myUid) return keep(['status_unknown']);
  let gitSt;
  try { gitSt = fs.lstatSync(path.join(target, '.git')); } catch { return keep(['status_unknown']); }
  if (!gitSt.isDirectory() || gitSt.isSymbolicLink()) return keep(['status_unknown']);
  const c = normalizeCtx(ctx);
  const runRecheck = () => {
    if (typeof recheck !== 'function') return null;
    try {
      const reasons = recheck();
      return Array.isArray(reasons) ? reasons : null;
    } catch { return null; }
  };
  let use = checkUse(target, c);
  if (use.reasons.length) return keep(use.reasons);
  const first = runRecheck();
  if (first === null) return keep(['recheck_failed']);
  if (first.length) return keep(first);
  awaitRecheckDelay(c);
  if (c.rootQueryBatchCache) c.rootQueryBatchCache.clear();
  refreshProcSnapshot(c);
  use = checkUse(target, c);
  if (use.reasons.length) return keep(use.reasons);
  const second = runRecheck();
  if (second === null) return keep(['recheck_failed']);
  if (second.length) return keep(second);
  const cwdInside = ownCwdInsideTarget(c.procRoot, target);
  if (cwdInside === true) return keep(['in_use']);
  if (cwdInside === null) return keep(['use_unknown']);
  try { fs.rmSync(target, { recursive: true, force: false }); } catch { return keep(['partial_removal']); }
  let remains = true;
  try { fs.lstatSync(target); } catch { remains = false; }
  if (remains) return keep(['partial_removal']);
  return { removed: true, reasons: [] };
}

function deleteBranch({ repo: repoArg, branch: branchArg, expect, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const freshCtx = createContext({
    procRoot: c.procRoot,
    rootQueryCommand: c.rootQueryCommand || null,
    rootQueryResults: c.rootQueryResults || null,
    rootQueryPids: c.rootQueryPids || null,
    configFile: c.configFile || null,
    recheckDelay: c.recheckDelay || null,
  });
  // sdgap1-1225 #1: the caller's merge verdict is no longer adopted — the shared
  // rule's remote-mainline legs decide, and a repo with no origin keeps with
  // no_remote_backup. expect.tip still binds the deletion to the scanned tip
  // (tip_changed) exactly as before.
  const expectTip = expect && typeof expect === 'object' && !Array.isArray(expect)
    ? expect.tip
    : undefined;
  let judgment = judgeBranch({
    repo: repoArg,
    branch: branchArg,
    ctx: freshCtx,
  });
  if (!judgment.deletable) return { ...judgment, removed: false };
  // Seconds-scale gap, then re-judge: a tip that moved during the gap
  // (e.g. an unmerged commit landed) must keep the branch.
  awaitRecheckDelay(freshCtx);
  // The second judgment must re-read the remote: the first judgment cached
  // the trunk (remoteCache/defaultBranchCache), and a trunk moved or
  // force-pushed during the delay must not be judged on stale evidence.
  if (freshCtx.remoteCache) freshCtx.remoteCache.clear();
  if (freshCtx.defaultBranchCache) freshCtx.defaultBranchCache.clear();
  judgment = judgeBranch({ repo: repoArg, branch: branchArg, ctx: freshCtx });
  if (!judgment.deletable) return { ...judgment, removed: false };
  // residued6-1224 #6: bind the deletion to the tip the caller scanned. A
  // judgment tip that differs from it keeps the branch (tip_changed), and the
  // final update-ref comparison carries the same original tip.
  if (expectTip !== undefined && expectTip !== judgment.head) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'tip_changed']),
      removed: false,
    };
  }
  const casTip = expectTip !== undefined ? expectTip : judgment.head;
  const repo = path.resolve(repoArg);
  const branch = normalizeBranch(branchArg);
  const list = parseWorktreeList(repo);
  if (!list) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'git_metadata_missing']),
      removed: false,
    };
  }
  const held = branchHeldByOperation(list, branch, gitCommonDir(repo));
  if (list.some((item) => item.branch === branch) || held.held) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'checked_out']),
      removed: false,
    };
  }
  if (held.unknown) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'status_unknown']),
      removed: false,
    };
  }
  const symbolic = git(repo, ['symbolic-ref', '--quiet', `refs/heads/${branch}`]);
  if (symbolic.status === 0) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'git_metadata_missing']),
      removed: false,
    };
  }
  if (symbolic.status !== 1) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'status_unknown']),
      removed: false,
    };
  }
  const r = git(repo, ['update-ref', '--no-deref', '-d', `refs/heads/${branch}`, casTip]);
  if (r.status !== 0) {
    return { ...judgment, removed: false, error: r.stderr || 'branch_delete_failed' };
  }
  return { ...judgment, removed: true };
}

// Validate a --list file before any item is judged or deleted. A
// malformed manifest (not an array, unknown kind, missing required
// field, bad expect) rejects the whole batch with exit 2 and zero
// deletions. Shape checks here are static only; each item is still
// re-judged against the live tree when it is processed.
function parseListManifest(raw) {
  let items;
  const trimmed = String(raw).trim();
  if (!trimmed) return { error: 'list_parse_failed' };
  if (trimmed.startsWith('[')) {
    try { items = JSON.parse(trimmed); } catch { return { error: 'list_parse_failed' }; }
    if (!Array.isArray(items)) return { error: 'list_not_array' };
  } else {
    // JSONL: one JSON object per line (repo-residue-sweep.js preserve --root writes this form);
    // blank lines are ignored.
    items = [];
    for (const line of trimmed.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try { items.push(JSON.parse(t)); } catch { return { error: 'list_parse_failed' }; }
    }
  }
  const KINDS = new Set(['worktree', 'branch', 'missing-dir', 'orphan-dir']);
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { error: 'list_bad_item' };
    if (!KINDS.has(item.kind)) return { error: `list_unknown_kind:${String(item.kind)}` };
    if ((item.kind === 'worktree' || item.kind === 'missing-dir' || item.kind === 'orphan-dir')
        && (typeof item.path !== 'string' || !item.path)) return { error: 'list_missing_path' };
    if (item.kind === 'branch' && (typeof item.branch !== 'string' || !item.branch)) {
      return { error: 'list_missing_branch' };
    }
    if (item.kind === 'orphan-dir') {
      const b = item.backup;
      if (!b || typeof b !== 'object' || typeof b.archive !== 'string' || !b.archive
          || typeof b.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(b.sha256)) {
        return { error: 'list_missing_backup' };
      }
    }
    if (item.expect !== undefined) {
      if (!item.expect || typeof item.expect !== 'object' || Array.isArray(item.expect)) {
        return { error: 'list_bad_expect' };
      }
      for (const key of ['head', 'branch', 'markerSha256']) {
        if (item.expect[key] !== undefined && typeof item.expect[key] !== 'string') {
          return { error: 'list_bad_expect' };
        }
      }
      // residuec1-1224 #5: the superseded release exception is gone — a list
      // file may no longer carry its expectation fields.
      if ('supersededPin' in item.expect || 'supersededLandedIn' in item.expect) {
        return { error: 'list_bad_expect' };
      }
    }
    if (item.repo !== undefined && (typeof item.repo !== 'string' || !item.repo)) {
      return { error: 'list_bad_repo' };
    }
  }
  return { items };
}

function blockedOnlyByUnreadable(items) {
  return items.filter((item) => Array.isArray(item.reasons)
    && item.reasons.length > 0
    && item.reasons.every((r) => r === 'use_unknown')).length;
}

// ── registered-list mode (Fleet-Task 01MAEJYZDRT45WT106MRXJZZ9K) ────────────
// A list already registered and released by its owner (approvals on a fleet
// task, commits on a backup branch on a private remote) is deletable without
// the merged-to-origin-mainline verdict: the registered remote branch leg
// REPLACES it. Without the three mode arguments not one judgment below
// changes — the shared rule keeps its exact shape and output.

// Validate a --registered-list file: a strict JSON array, every row
// {repo, path, head, remote, remote_branch, remote_repo?} — path absolute,
// head 40-hex, remote a remote NAME (never a URL), remote_branch a branch
// name, and the optional remote_repo an absolute path naming ANOTHER repo to
// verify the registered remote from (for worktrees whose own repo cannot
// reach the private hub). One bad row rejects the whole list before a single
// tree is judged.
function parseRegisteredList(raw) {
  let items;
  const trimmed = String(raw).trim();
  if (!trimmed.startsWith('[')) return { error: 'list_parse_failed' };
  try { items = JSON.parse(trimmed); } catch { return { error: 'list_parse_failed' }; }
  if (!Array.isArray(items)) return { error: 'list_not_array' };
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { error: 'list_bad_item' };
    if (typeof item.repo !== 'string' || !item.repo) return { error: 'list_missing_repo' };
    if (typeof item.path !== 'string' || !item.path || !path.isAbsolute(item.path)) return { error: 'list_bad_path' };
    if (typeof item.head !== 'string' || !/^[0-9a-f]{40}$/.test(item.head)) return { error: 'list_bad_head' };
    if (typeof item.remote !== 'string' || !item.remote || /\s/.test(item.remote) || item.remote.includes('://')
      || item.remote.startsWith('-')) {
      return { error: 'list_bad_remote' };
    }
    if (typeof item.remote_branch !== 'string' || !item.remote_branch || /\s/.test(item.remote_branch)
      || item.remote_branch.startsWith('-')) {
      return { error: 'list_bad_remote_branch' };
    }
    if (item.remote_repo !== undefined
      && (typeof item.remote_repo !== 'string' || !item.remote_repo || !path.isAbsolute(item.remote_repo))) {
      return { error: 'list_bad_remote_repo' };
    }
  }
  return { items };
}

function fleetBinary(env = process.env) {
  return (env && (env.AUTOPILOT_FLEET_BIN || env.FLEET_BIN)) || 'fleet';
}

// 「到 MM-DD HH:MM」 in the scope text, Taipei time, 24:00 = next-day 00:00.
// Exactly ONE match must exist; the year is the nearest one whose deadline
// instant sits after the registration time at_ms. Returns {ok, epoch} or
// {ok: false, why}.
function scopeDeadlineEpoch(scope, atMs) {
  const matches = [];
  const re = /到\s*(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/g;
  let m;
  while ((m = re.exec(String(scope))) !== null) matches.push(m);
  if (matches.length === 0) return { ok: false, why: 'scope_deadline_missing' };
  if (matches.length > 1) return { ok: false, why: 'scope_deadline_ambiguous' };
  const [, mmS, ddS, hhS, minS] = matches[0];
  const mm = Number(mmS); const dd = Number(ddS); const hh = Number(hhS); const min = Number(minS);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || hh > 24 || min > 59) return { ok: false, why: 'scope_deadline_invalid' };
  if (hh === 24 && min !== 0) return { ok: false, why: 'scope_deadline_invalid' };
  const epochFor = (year) => Date.UTC(year, mm - 1, dd, hh, min) - TAIPEI_OFFSET_MS;
  let year = new Date(atMs + TAIPEI_OFFSET_MS).getUTCFullYear();
  while (epochFor(year) < atMs) year += 1;
  // Round-trip guard: 02-29 must not silently roll onto 03-01 in a non-leap
  // year. 24:00 legitimately rolls onto the next day and is judged above.
  if (hh < 24) {
    const taipei = new Date(epochFor(year) + TAIPEI_OFFSET_MS);
    if (taipei.getUTCMonth() !== mm - 1 || taipei.getUTCDate() !== dd) return { ok: false, why: 'scope_deadline_invalid' };
  }
  return { ok: true, epoch: epochFor(year) };
}

// The one registration check, run once before the batch and once again before
// every delete. Any failure, timeout or unreadable answer fails it closed.
// fleet answers `task approvals <id> --json` with
//   {"matched": true, "approvals": [{"by", "scope", "at_ms", "msg_id",
//     "executors", "source", "constraints"}]}
// where at_ms is a STRING epoch-ms and executors an array of addresses. Only
// stdout is parsed; a shape that drifts from this, a parse failure, two rows
// sharing the msg_id, or any non-empty constraints all fail closed. There is
// deliberately NO text-format fallback: the imagined key=value rows parsed
// before never matched what fleet actually prints.
function verifyRegistration({ task, msgId, listSha256, env = process.env } = {}) {
  const fail = (why) => ({ ok: false, why });
  if (!task || !msgId || !listSha256) return fail('registration_args_missing');
  const r = spawnSync(fleetBinary(env), ['task', 'approvals', String(task), '--json'], {
    encoding: 'utf8',
    timeout: REGISTRATION_TIMEOUT_MS,
    maxBuffer: 8 << 20,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error || r.status !== 0 || !r.stdout) {
    return fail(r.error && r.error.code === 'ETIMEDOUT' ? 'approvals_timeout' : 'approvals_unavailable');
  }
  let answer;
  try { answer = JSON.parse(String(r.stdout)); } catch { return fail('approvals_parse_failed'); }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) || !Array.isArray(answer.approvals)) {
    return fail('approvals_not_array');
  }
  const want = String(msgId);
  const matched = answer.approvals.filter((row) => row
    && typeof row === 'object'
    && !Array.isArray(row)
    && row.msg_id === want);
  if (matched.length === 0) return fail('approval_not_found');
  // The same msg_id twice is not a registration this tool can read one way.
  if (matched.length > 1) return fail('approval_ambiguous');
  const row = matched[0];
  if (typeof row.source !== 'string' || typeof row.scope !== 'string'
    || typeof row.at_ms !== 'string' || typeof row.constraints !== 'string'
    || !Array.isArray(row.executors) || !row.executors.every((e) => typeof e === 'string' && e)) {
    return fail('approval_bad_row');
  }
  // The approving row carries source=approve (pm_ruling and every other
  // source keep the batch stopped).
  if (row.source !== 'approve') return fail('approval_not_found');
  // This seat's address, from the shared fleet-task helper — unresolvable
  // means unverified.
  const seat = ownerAddress();
  if (!seat) return fail('seat_unresolved');
  if (!row.executors.includes(seat)) return fail('executor_not_seat');
  // The tool cannot read extra conditions; an approval that carries any is
  // not one it may act on.
  if (row.constraints !== '') return fail('constraints_present');
  const sha16 = String(listSha256).toLowerCase().slice(0, 16);
  if (!sha16 || !row.scope.includes(sha16)) return fail('scope_sha_missing');
  const atMs = Number(row.at_ms);
  if (!Number.isFinite(atMs) || atMs <= 0) return fail('at_ms_missing');
  const deadline = scopeDeadlineEpoch(row.scope, atMs);
  if (!deadline.ok) return fail(deadline.why);
  if (Date.now() > deadline.epoch) return fail('registration_expired');
  return { ok: true, why: null, seat, deadline: deadline.epoch };
}

// The remote leg's precondition, judged BEFORE any network call: the
// registered remote must be a name this repo's `git remote` actually lists
// (never a URL — the list format check refuses one — and never an option, a
// leading '-' the list check also refuses), and the branch must pass git's
// own ref-name check. A miss keeps the tree as not_on_registered_branch.
function registeredRemoteListed(repo, remote, remoteBranch) {
  const ls = git(repo, ['remote']);
  if (ls.status !== 0) return false;
  const names = String(ls.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!names.includes(remote)) return false;
  return git(repo, ['check-ref-format', '--branch', remoteBranch]).status === 0;
}

// Live remote check for one registered row: the list's head must be an
// ancestor of — or exactly — the tip the remote answers for
// refs/heads/<remote_branch> RIGHT NOW. Not found, unreachable, timed out or
// unreadable all fail closed. Missing objects go through the SAME fetch shape
// getRemoteTrunk uses — no ref is ever written.
function registeredBranchContains(repo, remote, remoteBranch, head) {
  const ref = `refs/heads/${remoteBranch}`;
  const ls = git(repo, ['ls-remote', remote, ref], { timeout: 60000 });
  if (ls.status !== 0) return { ok: false, remoteSha: null };
  let remoteSha = null;
  for (const line of ls.stdout.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === ref && /^[0-9a-f]{40}$/i.test(parts[0])) remoteSha = parts[0];
  }
  if (!remoteSha) return { ok: false, remoteSha: null };
  if (remoteSha === head) return { ok: true, remoteSha };
  let anc = git(repo, ['merge-base', '--is-ancestor', head, remoteSha]);
  if (anc.status !== 0 && anc.status !== 1) {
    const fetched = git(repo, [
      'fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', remote, remoteBranch,
    ], { timeout: 120000 });
    if (fetched.status !== 0) return { ok: false, remoteSha };
    anc = git(repo, ['merge-base', '--is-ancestor', head, remoteSha]);
  }
  return { ok: anc.status === 0, remoteSha };
}

// A remote URL that names a path on THIS machine — absolute, relative or
// file:// — means the "backup" lives on the same disk the worktree does: not
// a backup, the leg refuses it. allowLocalRemote is a ctx test seam (the CLI
// has no flag for it): the test fixtures' throwaway remotes are local paths.
function remoteUrlIsLocalPath(url) {
  const u = String(url || '').trim();
  if (!u) return true; // unreadable answers as same-machine, fail closed
  if (/^file:/i.test(u)) return true;
  if (path.isAbsolute(u)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return false; // a real transport: https:, ssh:, ...
  if (/^[^/]*@[^/]*:/.test(u)) return false; // scp-like user@host:path
  if (/^[^/:]+:[^/]/.test(u)) return false; // scp-like host:path
  return true; // a relative path
}

// The row named ANOTHER repo to verify from: it must exist right now as a
// real directory — never through a link — and be a working git repo.
function registeredRemoteRepoUsable(remoteRepo) {
  let st;
  try { st = fs.lstatSync(remoteRepo); } catch { return false; }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  return gitRepoAvailable(remoteRepo);
}

// The whole registered-remote leg for ONE row. When the row carries
// remote_repo, every remote-side step — the remote-name check, the URL
// locality check, ls-remote, the object fetch and the ancestry verdict — runs
// in that other repo; without it, all of them run in repo itself and the
// judgment is exactly what it was before the field existed. Every other leg
// (path, HEAD, branch, clean, processes, mounts) keeps using repo either way.
function registeredRemoteLeg({ repo, remote, remoteBranch, head, remoteRepo, allowLocalRemote } = {}) {
  const legRepo = remoteRepo || repo;
  if (remoteRepo && !registeredRemoteRepoUsable(remoteRepo)) return { ok: false, remoteSha: null };
  if (!registeredRemoteListed(legRepo, remote, remoteBranch)) return { ok: false, remoteSha: null };
  if (!allowLocalRemote) {
    const u = git(legRepo, ['remote', 'get-url', remote]);
    if (u.status !== 0 || remoteUrlIsLocalPath(u.stdout)) return { ok: false, remoteSha: null };
  }
  return registeredBranchContains(legRepo, remote, remoteBranch, head);
}

// The list path must BE the path git registered for the worktree — exactly,
// never through a link — and must be a real directory right now.
function registeredPathExact(repo, itemPath) {
  let st;
  try { st = fs.lstatSync(itemPath); } catch { return { ok: false, why: 'path_missing' }; }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, why: 'path_not_registered' };
  const list = parseWorktreeList(repo);
  if (!list) return { ok: false, why: 'worktree_list_unavailable' };
  const wanted = path.resolve(itemPath);
  if (!list.some((entry) => entry.path === wanted)) return { ok: false, why: 'path_not_registered' };
  return { ok: true };
}

// The registered judgment for ONE row: the exact-path, live-HEAD, branch-tip
// and registered-remote legs of this mode, over the shared rule's structure,
// clean and use legs (judgeWorktree with registeredMode — the merged-mainline
// leg alone is replaced, nothing else is touched).
function judgeRegisteredWorktree({ item, ctx } = {}) {
  const c = normalizeCtx(ctx);
  if (!c.privateAncestorCache) c.privateAncestorCache = new Map();
  const result = {
    deletable: false,
    reasons: [],
    head: null,
    branch: null,
    blockers: [],
    blocker_total: 0,
    unmerged: emptyUnmerged(),
  };
  const reasons = [];
  const exact = registeredPathExact(item.repo, item.path);
  if (!exact.ok) reasons.push('git_metadata_missing');
  const judged = judgeWorktree({ path: item.path, repo: item.repo, ctx: c, registeredMode: true });
  reasons.push(...judged.reasons);
  result.head = judged.head;
  result.branch = judged.branch;
  result.blockers = judged.blockers;
  result.blocker_total = judged.blocker_total;
  // The registered head is the commitment: the live HEAD — and the tip of any
  // branch the worktree still has attached — must both be exactly it.
  if (judged.head && judged.head !== item.head) reasons.push('head_changed');
  if (judged.branch) {
    const tip = classifiedRefProbe(item.repo, `refs/heads/${judged.branch}`);
    if (tip.state !== 'ok' || tip.sha !== item.head) reasons.push('head_changed');
  }
  const remote = registeredRemoteLeg({
    repo: item.repo,
    remote: item.remote,
    remoteBranch: item.remote_branch,
    head: item.head,
    remoteRepo: item.remote_repo,
    allowLocalRemote: c.allowLocalRemote === true,
  });
  if (!remote.ok) reasons.push('not_on_registered_branch');
  return finish(result, reasons);
}

// The registered-list driver: one JSON row per list entry, then a summary
// line. The registration gates the batch up front, and again before EVERY
// delete — a check that stops holding stops the whole rest of the batch.
function runRegisteredList({ items, listSha256, registration, task, repo, yes, ctx } = {}) {
  const printRow = (row) => process.stdout.write(`${JSON.stringify(row)}\n`);
  const rows = [];
  let regOk = true;
  let regWhy = null;
  const first = verifyRegistration({ task, msgId: registration, listSha256 });
  if (!first.ok) { regOk = false; regWhy = first.why; }
  let deleted = 0;
  for (const item of items) {
    const itemRepo = item.repo || repo;
    const row = {
      path: path.resolve(item.path),
      head: item.head,
      // The row echoes the optional second repo it was verified from.
      ...(item.remote_repo !== undefined ? { remote_repo: item.remote_repo } : {}),
      deletable: false,
      reasons: [],
      removed: false,
      registration: regOk
        ? { task, msg_id: registration, valid: true }
        : { task, msg_id: registration, valid: false, why: regWhy },
    };
    if (!regOk) {
      row.reasons = ['registration_invalid'];
    } else if (!yes) {
      const j = judgeRegisteredWorktree({ item: { ...item, repo: itemRepo }, ctx });
      row.deletable = j.deletable;
      row.reasons = j.reasons;
      if (j.head) row.head = j.head;
      row.judged_only = true;
    } else {
      const again = verifyRegistration({ task, msgId: registration, listSha256 });
      if (!again.ok) {
        regOk = false;
        regWhy = again.why;
        row.registration = { task, msg_id: registration, valid: false, why: regWhy };
        row.reasons = ['registration_invalid'];
      } else {
        const j = judgeRegisteredWorktree({ item: { ...item, repo: itemRepo }, ctx });
        if (!j.deletable) {
          row.deletable = false;
          row.reasons = j.reasons;
        } else {
          // Seconds-scale gap, then re-judge the registered remote leg: a
          // remote branch force-pushed away during the delay must keep the
          // tree. deleteWorktree pays its own gap as well, and re-verifies
          // the registered legs after it.
          awaitRecheckDelay(ctx);
          const j2 = judgeRegisteredWorktree({ item: { ...item, repo: itemRepo }, ctx });
          if (!j2.deletable) {
            row.deletable = false;
            row.reasons = j2.reasons;
          } else {
          const j = j2;
          // Record-first: an intent row carrying the pre-delete head must land
          // before deleteWorktree; no readable head or no writable record
          // keeps the tree and reports removal_record_failed.
          const intentHead = typeof j.head === 'string' && /^[0-9a-f]{40}$/.test(j.head) ? j.head
            : (typeof item.head === 'string' && /^[0-9a-f]{40}$/.test(item.head) ? item.head : null);
          const intentOk = Boolean(intentHead) && logWorktreeRemoval({
            remover: 'safe-delete.js',
            repo: itemRepo,
            path: row.path,
            branch: j.branch || null,
            reason: 'registered_list',
            lock: 'held_by_us',
            live_pids: [],
            outcome: 'intent',
            head: intentHead,
            registration,
          });
          if (!intentOk) {
            row.deletable = false;
            row.reasons = dedupeReasons([...j.reasons, 'removal_record_failed']);
            row.removed = false;
          } else {
            const d = deleteWorktree({
              path: item.path,
              repo: itemRepo,
              ctx,
              expect: { head: item.head, branch: null, markerSha256: null },
              registeredMode: true,
              registeredItem: { ...item, repo: itemRepo },
              registrationCheck: () => verifyRegistration({ task, msgId: registration, listSha256 }),
            });
            row.deletable = d.deletable;
            row.reasons = d.reasons;
            row.removed = Boolean(d.removed);
            if (row.removed) {
              deleted += 1;
              logWorktreeRemoval({
                remover: 'safe-delete.js',
                repo: itemRepo,
                path: row.path,
                branch: d.branch || null,
                reason: 'registered_list',
                lock: 'held_by_us',
                live_pids: [],
                outcome: 'removed',
                head: intentHead,
                registration,
              });
            } else {
              logWorktreeRemoval({
                remover: 'safe-delete.js',
                repo: itemRepo,
                path: row.path,
                branch: d.branch || null,
                reason: 'registered_list',
                lock: 'held_by_us',
                live_pids: [],
                outcome: 'failed',
                head: intentHead,
                registration,
              });
            }
          }
          }
        }
      }
    }
    printRow(row);
    rows.push(row);
  }
  const reasons = {};
  let skipped = 0;
  for (const row of rows) {
    if (row.removed) continue;
    skipped += 1;
    for (const r of row.reasons) reasons[r] = (reasons[r] || 0) + 1;
  }
  process.stdout.write(`${JSON.stringify({
    schema: SCHEMA,
    mode: 'registered-list',
    total: rows.length,
    deleted,
    skipped,
    reasons,
  })}\n`);
  return 0;
}


function usage() {
  process.stderr.write(
    'usage: safe-delete.js judge|delete --repo <dir> [--worktree <path>]... [--branch <name>]... '
    + '[--list <file>] [--yes] [--test-proc-root <dir>] --json\n'
    + '       safe-delete.js judge|delete --repo <dir> '
    + '--registered-list <file> --registration <msg-id> --task <id> [--yes] [--test-proc-root <dir>]\n',
  );
}

function main(argv) {
  const command = argv[0];
  if (!argv.length || (command !== 'judge' && command !== 'delete')) {
    usage();
    return 2;
  }
  let repo = null;
  let testProcRoot = null;
  let expectHead = null;
  let expectBranch = null;
  let expectMarkerSha256 = null;
  let listFile = null;
  let registeredListFile = null;
  let registration = null;
  let task = null;
  let yes = false;
  const worktrees = [];
  const branches = [];
  let json = false;
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      repo = argv[++i];
    } else if (a === '--worktree') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      worktrees.push(argv[++i]);
    } else if (a === '--branch') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      branches.push(argv[++i]);
    } else if (a === '--list') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      listFile = argv[++i];
    } else if (a === '--registered-list') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      registeredListFile = argv[++i];
    } else if (a === '--registration') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      registration = argv[++i];
    } else if (a === '--task') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      task = argv[++i];
    } else if (a === '--yes') {
      yes = true;
    } else if (a === '--test-proc-root') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      testProcRoot = argv[++i];
    } else if (a === '--expect-head' || a === '--expect-branch' || a === '--expect-marker-sha256') {
      if (command !== 'delete' || i + 1 >= argv.length) { usage(); return 2; }
      const value = argv[++i];
      if (a === '--expect-head') expectHead = value;
      else if (a === '--expect-branch') expectBranch = value;
      else expectMarkerSha256 = value;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--help' || a === '-h') {
      usage();
      return 0;
    } else {
      usage();
      return 2;
    }
  }
  if (!repo) { usage(); return 2; }
  if (command === 'delete' && branches.length > 0
      && (expectHead !== null || expectBranch !== null || expectMarkerSha256 !== null)) {
    usage();
    return 2;
  }
  if (command !== 'delete' && yes) { usage(); return 2; }
  // registered-list mode: the three arguments are inseparable, and the mode
  // never mixes with the plain --list / --worktree / --branch forms.
  const regArgs = [registeredListFile, registration, task].filter((v) => v !== null);
  if (regArgs.length > 0 && regArgs.length < 3) { usage(); return 2; }
  if (registeredListFile && (listFile || worktrees.length > 0 || branches.length > 0)) {
    usage();
    return 2;
  }
  void json;
  const ctx = createContext(testProcRoot ? { procRoot: testProcRoot } : {});
  if (registeredListFile) {
    // Read ONCE: the sha256 the registration is checked against is computed
    // from exactly these bytes, and the file is never re-read.
    let rawList;
    try { rawList = fs.readFileSync(registeredListFile); } catch {
      process.stderr.write('safe-delete: --registered-list file unreadable\n');
      return 2;
    }
    const parsed = parseRegisteredList(rawList.toString('utf8'));
    if (parsed.error) {
      // One malformed row rejects the whole list: nothing is judged or deleted.
      process.stderr.write(`safe-delete: --registered-list rejected: ${parsed.error}\n`);
      return 2;
    }
    const listSha256 = crypto.createHash('sha256').update(rawList).digest('hex');
    return runRegisteredList({
      items: parsed.items,
      listSha256,
      registration,
      task,
      repo,
      yes,
      ctx,
    });
  }
  if (listFile) {
    let raw;
    try { raw = fs.readFileSync(listFile, 'utf8'); } catch {
      process.stderr.write('safe-delete: --list file unreadable\n');
      return 2;
    }
    const parsed = parseListManifest(raw);
    if (parsed.error) {
      // Whole batch rejected before any item is judged or deleted.
      process.stderr.write(`safe-delete: --list rejected: ${parsed.error}\n`);
      return 2;
    }
    const items = [];
    for (const item of parsed.items) {
      const itemRepo = item.repo || repo;
      const expect = item.expect || null;
      let outcome;
      if (item.kind === 'worktree') {
        outcome = yes
          ? deleteWorktree({ path: item.path, repo: itemRepo, ctx, expect })
          : judgeWorktree({ path: item.path, repo: itemRepo, ctx });
      } else if (item.kind === 'branch') {
        outcome = yes
          ? deleteBranch({ repo: itemRepo, branch: item.branch, ctx })
          : judgeBranch({ repo: itemRepo, branch: item.branch, ctx });
      } else if (item.kind === 'missing-dir') {
        outcome = yes
          ? pruneMissingWorktree({ repo: itemRepo, path: item.path, ctx })
          : judgeMissingDir({ repo: itemRepo, path: item.path, ctx });
      } else if (item.kind === 'orphan-dir') {
        outcome = yes
          ? deleteOrphanDir({ path: item.path, backup: item.backup, ctx })
          : judgeOrphanDir({ path: item.path, backup: item.backup, ctx });
      } else {
        // Unreachable: parseListManifest already rejected unknown kinds.
        outcome = { deletable: false, reasons: ['git_metadata_missing'], removed: false };
      }
      const row = {
        kind: item.kind,
        ...(item.kind === 'branch' ? { branch: normalizeBranch(item.branch) } : { path: path.resolve(item.path) }),
        deletable: Boolean(outcome.deletable),
        reasons: outcome.reasons || [],
        removed: Boolean(outcome.removed),
      };
      if (outcome.error) row.error = outcome.error;
      if (outcome.head) row.head = outcome.head;
      if (Array.isArray(outcome.excluded)) row.excluded = outcome.excluded;
      if (item.kind === 'worktree' && outcome.branch !== undefined) row.branch = outcome.branch;
      if (outcome.blockers) row.blockers = outcome.blockers;
      if (outcome.blocker_total !== undefined) row.blocker_total = outcome.blocker_total;
      if (outcome.needs_root_query) row.needs_root_query = outcome.needs_root_query;
      if (!yes) row.judged_only = true;
      process.stdout.write(`${JSON.stringify(row)}\n`);
      items.push(row);
    }
    void items;
    return 0;
  }
  const expect = command === 'delete'
    && (expectHead !== null || expectBranch !== null || expectMarkerSha256 !== null)
    ? { head: expectHead, branch: expectBranch, markerSha256: expectMarkerSha256 }
    : null;
  const wResults = worktrees.map((wt) => ({
    path: path.resolve(wt),
    ...(command === 'delete'
      ? deleteWorktree({ path: wt, repo, ctx, expect })
      : judgeWorktree({ path: wt, repo, ctx })),
  }));
  const bResults = branches.map((branch) => (
    command === 'delete'
      ? deleteBranch({ repo, branch, ctx })
      : judgeBranch({ repo, branch, ctx })
  ));
  const out = {
    schema: SCHEMA,
    repo: path.resolve(repo),
    worktrees: wResults,
    branches: bResults,
    blocked_only_by_unreadable: blockedOnlyByUnreadable([...wResults, ...bResults]),
  };
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return 0;
}

// The sweep's own scratch cleanup: delete a directory ONLY when it is a
// direct child of the system temp root, owned by the current account,
// and not a symlink (the mkdtemp shape). Anything else stays untouched.
function removeOwnScratch(dir) {
  if (!dir || typeof dir !== 'string') return false;
  let st;
  try { st = fs.lstatSync(dir); } catch { return false; }
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir())) return false;
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (myUid != null && st.uid !== myUid) return false;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { return false; }
  try { fs.lstatSync(dir); return false; } catch { return true; }
}

// ── suggested-command shapes (residued3-1224) ─────────────────────────────
// The needs_human entries print the exact plumbing this rule executes, so a
// person can paste the line into a shell as-is: an archive-pin create-only
// update-ref before a worktree remove, and compare-and-swap update-ref -d
// deletes that carry the old value they judged. The sweep delegates the SHAPES
// here so its own source stays free of native deletion tokens (the static
// residueb2b check) while the wording stays owned by the one shared rule.
function shq(v) { return `'${String(v).replace(/'/g, `'\\''`)}'`; }
function suggestWorktreeRemove(repo, wtPath) {
  return `git -C ${shq(repo)} worktree remove ${shq(wtPath)}`;
}
function suggestWorktreeRemovePinned(repo, wtPath, archiveRef, head) {
  // create-only (empty old-value): a pre-existing ref makes update-ref fail, so `&&` keeps the worktree.
  return `git -C ${shq(repo)} update-ref ${shq(archiveRef)} ${shq(head)} '' && ${suggestWorktreeRemove(repo, wtPath)}`;
}
function suggestBranchDelete(repo, branch, tip) {
  return `git -C ${shq(repo)} update-ref -d ${shq(`refs/heads/${branch}`)} ${tip}`;
}
function suggestBranchArchiveDelete(repo, branch, tip, archiveRef) {
  return `git -C ${shq(repo)} update-ref ${shq(archiveRef)} ${tip} '' && ${suggestBranchDelete(repo, branch, tip)}`;
}
function suggestBranchForceDelete(repo, branch) {
  return `git -C ${shq(repo)} branch -D ${shq(branch)}`;
}
function suggestArchiveRefDelete(repo, ref, oldValue) {
  return `git -C ${shq(repo)} update-ref -d ${shq(ref)} ${oldValue}`;
}

module.exports = {
  SCHEMA,
  DEFAULT_RECHECK_DELAY_MS,
  recheckDelayMs,
  awaitRecheckDelay,
  REASON_CODES,
  DISPATCH_JUNK_DIRS,
  createContext,
  checkClean,
  checkUse,
  removeDispatchClone,
  judgeWorktree,
  judgeBranch,
  deleteWorktree,
  deleteBranch,
  pruneMissingWorktree,
  judgeMissingDir,
  deleteOrphanDir,
  judgeOrphanDir,
  scanProcesses,
  ensureProcSnapshot,
  refreshProcSnapshot,
  processUsesDir,
  classifyProcess,
  targetPrefixes,
  procCwdState,
  hasPrivateOwnedAncestor,
  ownMountInsideTarget,
  buildJunkPatterns,
  autoCleanStatus,
  statusPathExempt,
  backupInsideTarget,
  listUnmerged,
  removeOwnScratch,
  parseRegisteredList,
  verifyRegistration,
  scopeDeadlineEpoch,
  judgeRegisteredWorktree,
  runRegisteredList,
  registeredBranchContains,
  registeredPathExact,
  suggestWorktreeRemove,
  suggestWorktreeRemovePinned,
  suggestBranchDelete,
  suggestBranchArchiveDelete,
  suggestBranchForceDelete,
  suggestArchiveRefDelete,
  main,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));
