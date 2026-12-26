#!/usr/bin/env node
'use strict';

// Per-run dispatch residue and closeout (plan 2026-12-09 dispatch-closeout P1).
// Records live at <git-common-dir>/autopilot/residue/<run-id>.json.
// A tip-sha index sits beside them. closeout never uses branch -D or
// worktree remove --force, never deletes a remote ref, and fail-opens.
//
// Ticket-aware reclaim (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ): the release condition for a
// kept worktree is "its fleet task already has a merge record AND no process uses the
// worktree" — judged by the `fleet_task` id on the record, never by commit containment or
// branch name (a continuation branch renamed fx-/cf-/-c<nonce> defeats both). `reclaim`
// below is the idempotent one-ticket path; `repo-residue-sweep.js reap --auto` owns the
// repo-wide sweep and the marker grammar. Plan (trio review): project/plans/2026-12-17-worktree-lifecycle.md.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { gitfileIntact, expectedGitdir } = require('./gitfile-intact');

const KEEP_OUTCOMES = new Set([
  'verify_failed',
  'verify_timeout',
  'question_suspected',
  'engine_unavailable',
  'failure',
  'failed',
  'boundary_rejected',
  'target_precommit_failed',
  'dirty',
  'secret_in_diff',
  'scope_violation',
  'detach_keep',
  'lease',
  'reuse',
  'resume',
  'interrupted',
]);

const REMOVE_OUTCOMES = new Set(['committed', 'no_op', 'sealed_no_op']);

// Keep-class outcomes with no commits of their own are removed at closeout.
// lease / reuse / resume / detach_keep / dirty / secret_in_diff / scope_violation stay kept.
// verify_timeout is deliberately absent: it is only ever set on a path that
// already has a commit, so it always keeps the worktree.
const NO_COMMIT_REMOVE_OUTCOMES = new Set([
  'verify_failed',
  'boundary_rejected',
  'failure',
  'failed',
  'question_suspected',
  'engine_unavailable',
  'interrupted',
  'target_precommit_failed',
]);

function gitEnv(base) {
  const env = { ...(base || process.env) };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    delete env[key];
  }
  // GIT_CONFIG_COUNT/KEY_n/VALUE_n are highest-precedence config and would silently rewrite this
  // process's own judgement (e.g. a sandbox that pins protocol.*=never through them — the same
  // class hooks/tests/lib.sh unsets for every suite). Strip the whole set so a git call answers
  // against the repo's own config only.
  const count = Number(env.GIT_CONFIG_COUNT);
  if (Number.isSafeInteger(count) && count >= 0) {
    delete env.GIT_CONFIG_COUNT;
    for (let i = 0; i < count; i += 1) {
      delete env[`GIT_CONFIG_KEY_${i}`];
      delete env[`GIT_CONFIG_VALUE_${i}`];
    }
  } else {
    delete env.GIT_CONFIG_COUNT;
  }
  delete env.GIT_CONFIG;
  delete env.GIT_CONFIG_PARAMETERS;
  // GIT_ALLOW_PROTOCOL is consulted BEFORE any protocol.* config and beats even -c flags: an
  // inherited empty value makes EVERY file-protocol git call fail (ls-remote of the identity
  // remote included), which would read as "no pin = skip" on every reclaim. Clear it here;
  // the -c protocol.file.allow=always in git() then permits exactly the local remotes the
  // identity pin needs, and nothing else is gained or lost (no network remote is ever read).
  env.GIT_ALLOW_PROTOCOL = 'file';
  return env;
}

// The rail (dispatch-hetero.sh _wt_junk_excludes_file) writes core.excludesFile =
// <worktree-gitdir>/autopilot-build-junk-exclude listing the build-junk dirs (target/
// .target-local/ .scratch/ node_modules/) for every wrapper git call, so untracked build
// junk never reads dirty there. Every cleanliness check and worktree-remove in this file
// must pass the SAME file (when it exists) or the two judgements disagree: junk left in a
// kept worktree passes the rail's dirty check but reads dirty here and blocks removal
// (closeout no_op / lane-end / post-merge). Returns null when the file is absent.
function buildJunkExcludes(worktree) {
  if (!worktree || !fs.existsSync(worktree)) return null;
  try {
    // The rail writes the file into the worktree's OWN admin gitdir (WT_GITFILE_EXPECTED, read
    // from the $WT/.git gitfile pointer by wt_gitfile_resolve). Follow that same pointer here so
    // the two never disagree on where the file lives; no basename assumption (git may suffix a
    // collided worktree admin dir name).
    const file = path.join(worktree, '.git');
    if (!fs.lstatSync(file).isFile()) return null;
    const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(fs.readFileSync(file, 'utf8'));
    if (!match) return null;
    const gitdir = path.resolve(worktree, match[1]);
    const f = path.join(gitdir, 'autopilot-build-junk-exclude');
    return fs.existsSync(f) ? f : null;
  } catch { return null; }
}

function git(repo, args, opts = {}) {
  const timeout = opts.timeout || 20000;
  const prefix = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always'];
  // opts.excludesFile mirrors the rail's per-worktree build-junk exclude (buildJunkExcludes):
  // passed to the status/remove calls whose dirtiness verdict must agree with the rail's.
  if (opts.excludesFile) prefix.push('-c', `core.excludesFile=${opts.excludesFile}`);
  const result = spawnSync('git', [...prefix, '-C', repo, ...args], {
    env: gitEnv(opts.env),
    encoding: 'utf8',
    timeout,
    input: opts.input,
  });
  return {
    status: result.status == null ? 1 : result.status,
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim(),
  };
}

function failOpen(message) {
  process.stderr.write(`dispatch-residue: ${message}\n`);
}

function withLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(dir, '.lock'), 'a', 0o600);
  try {
    const lock = spawnSync('flock', ['-x', '-w', '15', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    });
    if (lock.status !== 0) {
      failOpen('flock unavailable; continuing without the residue lock');
    }
    return fn();
  } finally {
    fs.closeSync(fd);
  }
}

function residueDir(repo) {
  const common = git(repo, ['rev-parse', '--git-common-dir']);
  if (common.status !== 0 || !common.stdout) return null;
  const abs = path.isAbsolute(common.stdout)
    ? common.stdout
    : path.resolve(repo, common.stdout);
  return path.join(abs, 'autopilot', 'residue');
}

function isSafeRunId(runId) {
  return typeof runId === 'string'
    && runId !== '.'
    && runId !== '..'
    && /^[A-Za-z0-9._-]+$/.test(runId);
}

// Hold the worktree's LIFETIME lock across a release judgement: flock -x -w <wait> on
// <worktree>/.autopilot-worktree.lock, run fn() under it, release on the way out. A rail child
// that takes the lock for its own work makes flock fail: fn() never runs (finding 4: the lock is
// held across the final recheck). A lock file that is ABSENT is never created here
// (lock-missing-created fix): the absence is the verdict — the caller keeps the tree with
// 'lock_missing' (the registration file must be the rail's own, not a by-product of a judgement
// that then force-removes the tree it just "registered"). The file is opened read-write WITHOUT
// O_CREAT, so a vanished file fails closed instead of being born. An unopenable lock answers
// false (fail closed: nothing runs).
function withWorktreeLock(worktree, waitSeconds, fn) {
  if (!worktree || !fs.existsSync(worktree)) return false;
  const lockPath = path.join(worktree, '.autopilot-worktree.lock');
  let fd;
  try { fd = fs.openSync(lockPath, 'r+', 0o600); } catch { return false; } // 'r+': no O_CREAT — an absent lock file is never created
  try {
    const wait = Number.isFinite(waitSeconds) && waitSeconds > 0 ? waitSeconds : 10;
    // The fd must be INHERITED by the flock child: stdio[fd] hands it over at position fd, so the
    // child's fd 3 IS the lock fd. `flock -x -w N <fd>` would make flock open the fd itself —
    // impossible in the child — and fail with "must be specified as an open fd".
    const r = spawnSync('flock', ['-x', '-w', String(wait), '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    });
    if (r.error || r.status !== 0) return false; // cannot hold the lock: fail closed
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* gone */ }
  }
}

function recordPath(dir, runId) {
  if (!isSafeRunId(runId)) return null;
  return path.join(dir, `${runId}.json`);
}

function indexPath(dir) {
  return path.join(dir, 'index.json');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function rememberTip(dir, tip, runId) {
  if (!/^[0-9a-f]{7,64}$/i.test(tip || '')) return;
  const file = indexPath(dir);
  const index = readJson(file, {});
  const list = Array.isArray(index[tip]) ? index[tip] : [];
  if (!list.includes(runId)) list.push(runId);
  index[tip] = list;
  writeJson(file, index);
}

function runsForTip(dir, tip) {
  const index = readJson(indexPath(dir), {});
  return Array.isArray(index[tip]) ? index[tip] : [];
}

function branchShort(name) {
  return String(name || '').replace(/^refs\/heads\//, '');
}

function isProtected(branch, integrationRef, headBranch, originHead) {
  const name = branchShort(branch);
  if (!name) return true;
  if (name === 'develop' || name === 'main' || name === 'master') return true;
  if (name.startsWith('release/')) return true;
  if (headBranch && name === branchShort(headBranch)) return true;
  if (originHead && name === branchShort(originHead)) return true;
  if (integrationRef && name === branchShort(integrationRef)) return true;
  return false;
}

// Returns null when /proc itself cannot be listed (an unreadable process table is UNKNOWN =
// in use, never "no processes": proc-unreadable-idle fix). A list of pids, possibly empty.
// The ONE definition of a process cwd read (sweep-cwd-realpath fix): strip a trailing " (deleted)"
// (the cwd's directory was removed while the process lives) and realpath the result. /proc/<pid>/cwd
// is symlink-resolved by the kernel, so comparing the raw strings against a registered path that
// still carries a symlink component hides a live process standing in the canonical directory.
// Exported so repo-residue-sweep.js's cwd legs judge with the same canonicalisation.
function procCwdReal(cwdRaw) {
  const clean = String(cwdRaw || '').replace(/ \(deleted\)$/, '');
  if (!clean) return '';
  try { return fs.realpathSync(clean); } catch { return clean; }
}

function livePids(worktree) {
  let root;
  try { root = fs.realpathSync(path.resolve(worktree)); } catch { root = path.resolve(worktree); }
  const removal = require('./worktree-removal-log');
  const classified = removal.classifyProc('/proc');
  if (classified.meta.unknown) return null;
  const hits = [];
  const self = new Set([process.pid, process.ppid]);
  for (const [pid, cwdRaw] of classified.cwds.entries()) {
    if (self.has(pid)) continue;
    const cwd = procCwdReal(cwdRaw);
    if (cwd === root || cwd.startsWith(`${root}/`)) hits.push(pid);
  }
  return hits;
}

function worktreeBranch(repo, worktree) {
  const head = git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (head.status === 0 && head.stdout) return head.stdout;
  const listed = git(repo, ['worktree', 'list', '--porcelain']);
  if (listed.status !== 0) return '';
  const blocks = listed.stdout.split('\n\n');
  const want = path.resolve(worktree);
  for (const block of blocks) {
    const lines = block.split('\n');
    const wt = (lines.find((line) => line.startsWith('worktree ')) || '').slice(9);
    if (path.resolve(wt) !== want) continue;
    const br = lines.find((line) => line.startsWith('branch '));
    return br ? branchShort(br.slice(7)) : '';
  }
  return '';
}

function checkedOut(repo, branch) {
  const listed = git(repo, ['worktree', 'list', '--porcelain']);
  if (listed.status !== 0) return false;
  const needle = `refs/heads/${branchShort(branch)}`;
  return listed.stdout.split('\n').some((line) => line === `branch ${needle}`);
}

function upstreamOk(repo, branch, integrationRef) {
  const up = git(repo, ['rev-parse', '--abbrev-ref', `${branchShort(branch)}@{upstream}`]);
  if (up.status !== 0 || !up.stdout || up.stdout === '@{upstream}') {
    return { ok: true, upstream: '' };
  }
  const name = up.stdout.replace(/^origin\//, '');
  const integ = branchShort(integrationRef);
  if (name === integ || up.stdout === integ) return { ok: true, upstream: up.stdout };
  return { ok: false, upstream: up.stdout };
}

function isAncestor(repo, tip, integrationRef) {
  if (!tip || !integrationRef) return false;
  const check = git(repo, ['merge-base', '--is-ancestor', tip, integrationRef]);
  return check.status === 0;
}

function dirtyTree(worktree) {
  if (!worktree || !fs.existsSync(worktree)) return false;
  // Pass the rail's per-worktree build-junk excludes (when present) so untracked target/ etc.
  // do not read dirty here while the rail's own _wt_git calls exclude them (fleet 01MA5P31X7:
  // exclude-file-closeout-mismatch).
  const status = git(worktree, ['status', '--porcelain', '--ignore-submodules=dirty'], { excludesFile: buildJunkExcludes(worktree) });
  return status.status === 0 && status.stdout.length > 0;
}

// The release-condition cleanliness check (unmerged-auto-remove fix, plan §release-condition):
// `git status --ignored` must show NOTHING outside the lifetime-file whitelist. Untracked files
// AND ignored files both count (a git-ignored payload is still a payload — `git status` alone
// would call a tree holding an ignored secret clean). Whitelist = the two lifetime files only:
// `.autopilot-worktree` (schema-2 marker) and `.autopilot-worktree.lock` (lifetime lock), at
// the tree root — exactly the names the rail's own removal check ignores
// (repo-residue-sweep.js removeMarkerWorktree). A non-whitelist line = keep the worktree.
// No --ignore-submodules=dirty here (submodule-dirty-hidden fix): a submodule with uncommitted
// files must still produce a porcelain line so it counts as an offender, not a clean tree.
const RELEASE_WHITELIST = new Set(['.autopilot-worktree', '.autopilot-worktree.lock']);
function statusIgnoredClean(worktree) {
  if (!worktree || !fs.existsSync(worktree)) return { clean: false, lines: [] };
  const status = git(worktree, ['status', '--porcelain=v1', '--ignored=traditional', '--untracked-files=all']);
  if (status.status !== 0) return { clean: false, lines: ['status_failed'] }; // git failed: not clean, keep
  const lines = status.stdout.split('\n').filter(Boolean);
  const offenders = lines.filter((line) => {
    const p = line.slice(3).trim();
    return !RELEASE_WHITELIST.has(p);
  });
  return { clean: offenders.length === 0, lines: offenders };
}

function loadRecord(dir, runId) {
  const file = recordPath(dir, runId);
  if (!file) return null;
  return readJson(file, null);
}

function truthy(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

// A rev has no commits of its own when it is base, or merge-base(rev, base) is rev.
// Any git resolution error fails closed (treat as new commits / do not remove).
function revHasNoNewCommits(repo, rev, resolvedBase) {
  const resolved = git(repo, ['rev-parse', '--verify', `${rev}^{commit}`]);
  if (resolved.status !== 0 || !resolved.stdout) return false;
  if (resolved.stdout === resolvedBase) return true;
  const mb = git(repo, ['merge-base', resolved.stdout, resolvedBase]);
  return mb.status === 0 && mb.stdout === resolved.stdout;
}

// Empty tip is "no new commits" only when baseSha resolves and no worktree is on disk.
// When a worktree exists, its HEAD^{commit} (and any non-empty tip) must match base.
// Missing or invalid base means the caller did not opt in; callers keep the worktree.
function noNewCommits(repo, tip, baseSha, worktree) {
  const base = String(baseSha || '').trim();
  if (!base) return false;
  const resolvedBase = git(repo, ['rev-parse', '--verify', `${base}^{commit}`]);
  if (resolvedBase.status !== 0 || !resolvedBase.stdout) return false;
  const t = String(tip || '').trim();
  const wt = String(worktree || '').trim();
  if (wt && fs.existsSync(wt)) {
    const head = git(wt, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (head.status !== 0 || !head.stdout) return false;
    if (!revHasNoNewCommits(wt, head.stdout, resolvedBase.stdout)) return false;
    if (!t) return true;
    return revHasNoNewCommits(repo, t, resolvedBase.stdout);
  }
  if (!t) return true;
  return revHasNoNewCommits(repo, t, resolvedBase.stdout);
}

function decide(input, existing) {
  const reasons = [];
  const outcome = input.outcome || existing?.outcome || 'interrupted';
  const keep = truthy(input.keep) || truthy(existing?.keep);
  const reuse = truthy(input.reuse) || truthy(existing?.reuse);
  const resume = truthy(input.resume) || truthy(existing?.resume);
  const detachKeep = truthy(input.detachKeep) || truthy(existing?.detach_keep);
  const leaseUntil = Number(input.leaseUntil || existing?.lease_until || 0);
  if (input.parentTransferred) {
    return {
      removeWt: false,
      deleteBranch: false,
      branchState: existing?.branch_state || 'kept',
      reasons: ['parent_transferred'],
      outcome,
      keep,
      reuse,
      resume,
      detachKeep,
      leaseUntil,
    };
  }
  let removeWt = REMOVE_OUTCOMES.has(outcome) && !KEEP_OUTCOMES.has(outcome);
  // A committed tip is kept until the merge (post-merge phase) or the lane's own end removes it:
  // fleet seats used to rebuild the worktree by hand between closeout and merge (fleet task
  // 01MA5P31X7ZBGZS5WVABSE8FGR). no_op / sealed_no_op carry no commit and still go at closeout.
  // verify_failed / verify_timeout that carry a tip hold the same commit, so they get the same guard.
  const tipGuard = (outcome === 'committed'
    || ((outcome === 'verify_failed' || outcome === 'verify_timeout') && String(input.tip || '').trim() !== '' && !input.noNewCommits))
    && input.phase !== 'post-merge' && input.phase !== 'lane-end';
  if (tipGuard) {
    removeWt = false;
    reasons.push('committed_tip');
  }
  if (keep || reuse || outcome === 'reuse') {
    removeWt = false;
    reasons.push(reuse || outcome === 'reuse' ? 'reuse' : 'lease');
  }
  if (resume || outcome === 'resume') {
    removeWt = false;
    reasons.push('resume');
  }
  if ((detachKeep || outcome === 'detach_keep') && input.phase !== 'post-merge') {
    removeWt = false;
    reasons.push('detach_keep');
  }
  if (leaseUntil > Math.floor(Date.now() / 1000) || outcome === 'lease') {
    removeWt = false;
    if (!reasons.includes('lease')) reasons.push('lease');
  }
  if (input.dirty || outcome === 'dirty') {
    removeWt = false;
    if (!reasons.includes('dirty')) reasons.push('dirty');
  }
  if (KEEP_OUTCOMES.has(outcome) && outcome !== 'lease' && outcome !== 'reuse' && outcome !== 'resume' && outcome !== 'detach_keep') {
    const leaseActive = leaseUntil > Math.floor(Date.now() / 1000);
    const dropEmpty = Boolean(input.baseSha)
      && NO_COMMIT_REMOVE_OUTCOMES.has(outcome)
      && input.noNewCommits
      && !input.dirty
      && !keep
      && !reuse
      && !resume
      && !(detachKeep && input.phase !== 'post-merge')
      && !leaseActive
      && !tipGuard;
    if (dropEmpty) {
      removeWt = true;
      if (!reasons.includes('no_commits')) reasons.push('no_commits');
    } else {
      removeWt = false;
      if (!reasons.includes(outcome)) reasons.push(outcome);
    }
  }
  return {
    removeWt,
    deleteBranch: false,
    branchState: 'kept',
    reasons,
    outcome,
    keep,
    reuse,
    resume,
    detachKeep,
    leaseUntil,
  };
}

// One implementation of the release condition (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ):
// "the fleet task already has a merge record AND no process uses the worktree". The task id
// comes from the record (or the closeout input), never from the branch name: a continuation
// branch renamed with fx-/cf-/-c<nonce>, or a seat rebuild that reuses a path under a new
// branch, carries no shape that commit or name judgement can read.
//
// Merge record (weak-merge-proof fix, plan 2026-12-17 worktree-lifecycle §merge-evidence):
// exactly ONE `develop_sha` is pinned from the identity-verified authoritative remote
// (`git ls-remote <remote-identity-ref> refs/heads/develop` — the remote URL is read from the
// repo's OWN config, so an independently cloned repo that never verified its remote has no
// identity ref and gets no pin), and the trailer commit must be reachable FROM that sha:
//   - a merge commit (second parent): the candidate tip is an ancestor of the merge commit
//     and the merge commit is an ancestor of develop_sha;
//   - squash / cherry / rebase re-land (single parent): the trailer commit's own patch
//     (net diff against its parent, via stable patch-id) equals a commit on develop_sha —
//     the binding of the re-land to the exact tip/tree the candidate carries.
// A trailer commit reachable from develop_sha but reverted there (the net diff no longer
// applies in reverse onto the tip tree) is NOT a merge record. A pin that cannot be taken
// (no identity ref, failed query), an unreachable trailer commit, or a binding that cannot
// be drawn is "no verdict" = skip. The OLD judgement — `git branch --contains` on any local
// branch other than the worktree's own — authorized removal from a sibling branch, a
// non-develop ref or a reverted commit, and is gone.
//
// `reclaim` below is the idempotent one-ticket path; `repo-residue-sweep.js reap --auto`
// owns the repo-wide sweep and the marker grammar. Plan (trio review):
// project/plans/2026-12-17-worktree-lifecycle.md.
const TASK_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function normalizeTaskId(value) {
  const t = String(value || '').trim();
  return TASK_ID_RE.test(t) ? t : '';
}

// The repo's own remote-identity ref: `git config --get remote.<name>.url` must equal the
// configured identity URL for the remote to count as identity-verified. Returns null when
// neither is set (no identity verification possible = no pin = skip).
function remoteIdentity(repo) {
  const name = (git(repo, ['config', '--get', 'autopilot.identityRemote']).stdout || '').trim();
  const url = (git(repo, ['config', '--get', 'autopilot.identityRemoteUrl']).stdout || '').trim();
  if (!name || !url) return null;
  const actual = (git(repo, ['config', '--get', `remote.${name}.url`]).stdout || '').trim();
  if (!actual || actual !== url) return null;
  return { name, url };
}

// Pin ONE develop_sha from the identity-verified remote. `git ls-remote` reads the remote
// URL from the repo's own config, so this is the authoritative tip, never a possibly stale
// local origin/develop of an independently cloned repo. null = no usable pin (skip).
// Per-process memo: the repo's develop pin and the trailer search are drawn ONCE per repo, not
// once per judgement. reclaimTicket and repo-residue-sweep's runAuto call taskMergeEvidence in a
// loop over records/worktrees of the SAME repo; each call used to re-draw the identity remote
// (3 git config + ls-remote + cat-file) and re-run `git log --all --grep` — pure cost on a busy
// host (the suite's budget is subprocess-bound). A memoized entry is a COMPLETED judgement:
// null is cached as "no pin could be drawn" (the conservative direction), never as a partial.
const pinMemo = new Map(); // repo -> developSha | null
const trailerMemo = new Map(); // repo -> Map(task -> sha[] | null)
const patchBindMemo = new Map(); // repo -> Map(`${trailerSha}\u0000${developSha}` -> true | false)

function pinnedDevelopSha(repo) {
  if (pinMemo.has(repo)) return pinMemo.get(repo);
  const ident = remoteIdentity(repo);
  if (!ident) { pinMemo.set(repo, null); return null; }
  const ls = git(repo, ['ls-remote', ident.url, 'refs/heads/develop']);
  if (ls.status !== 0) return null; // a failed draw is NOT cached: retry on the next judgement
  const sha = ls.stdout.split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (l.split(/\s+/)[0] || ''))
    .find((s) => /^[0-9a-f]{7,64}$/i.test(s));
  if (!sha) { pinMemo.set(repo, null); return null; }
  const verify = git(repo, ['cat-file', '-e', `${sha}^{commit}`]);
  const out = verify.status === 0 ? sha : null;
  pinMemo.set(repo, out);
  return out;
}

// Every commit whose message carries the exact trailer line `Fleet-Task: <task>`
// (same trailer judgement as scripts/check-fleet-task-merged.js). Search is bounded so a
// huge history cannot stall a reclaim: 200 newest matches across all refs.
// Memoized per (repo, task): the loop callers (reclaimTicket, runAuto's ticket rule) search the
// same repo for the same task repeatedly; a git failure stays uncached (null = no verdict).
function trailerCommits(repo, task) {
  let perRepo = trailerMemo.get(repo);
  if (!perRepo) { perRepo = new Map(); trailerMemo.set(repo, perRepo); }
  if (perRepo.has(task)) return perRepo.get(task);
  const r = git(repo, ['log', '--all', '-n', '200', '--format=%H%x00%B%x01', `--grep=${task}`], { timeout: 60000 });
  if (r.status !== 0) return null; // git failed: no verdict, never a release (not cached)
  const out = [];
  for (const raw of String(r.stdout || '').split('\x01')) {
    const record = raw.replace(/^\n/, '');
    if (!record) continue;
    const sep = record.indexOf('\x00');
    if (sep < 0) continue;
    const sha = record.slice(0, sep);
    const message = record.slice(sep + 1);
    if (!message.split('\n').includes(`Fleet-Task: ${task}`)) continue; // prose is not a trailer
    out.push(sha);
  }
  perRepo.set(task, out);
  return out;
}

// True when sha is an ancestor of (or equal to) ref.
function revIsAncestor(repo, sha, ref) {
  const check = git(repo, ['merge-base', '--is-ancestor', sha, ref]);
  return check.status === 0;
}

// The HEAD-outside-develop check of the release condition (unmerged-auto-remove fix): does the
// candidate tip carry commits of its OWN that did not land on develop? Verdicts:
//   'none'      every commit of the tip landed: the tip IS develop_sha, is an ancestor of it, or
//               its whole tip..develop range is empty (the branch is fully contained);
//   'unlanded'  the tip carries at least one commit outside develop AND no merge record binds the
//               tip ITSELF to develop. A binding only binds the candidate when its TREE equals
//               the landing commit's tree (unbound-squash-tip fix): a single-parent Fleet-Task
//               trailer already on the pinned develop_sha patch-matches its own patch-id, so an
//               unguarded mergeRecorded flag would read 'none' for EVERY candidate tip of that
//               ticket — including a tip carrying later commits on the same ticket, or a second
//               worktree on the same id. Those commits are outside the landed tree: keep;
//   null        git could not answer = unverifiable = keep.
function headOutsideVerdict(repo, tip, developSha, ev) {
  if (!tip || !developSha) return null;
  const verify = git(repo, ['rev-parse', '--verify', '--quiet', `${tip}^{commit}`]);
  if (verify.status !== 0 || !verify.stdout) return null;
  if (verify.stdout === developSha) return 'none';
  if (revIsAncestor(repo, verify.stdout, developSha)) return 'none';
  const range = git(repo, ['rev-list', `${developSha}..${verify.stdout}`], { timeout: 60000 });
  if (range.status !== 0) return null;
  const commits = range.stdout.split('\n').filter(Boolean);
  if (commits.length === 0) return 'none';
  // Commits outside develop: a merge record binding the tip is the landing proof; raw containment
  // alone would call every squash re-land "unlanded". The proof holds only when the evidence was
  // drawn for THIS candidate and its tree equals the landing commit's tree (ev.tipBindsCandidate,
  // set by taskMergeEvidence): the unbound flag must never release a tip whose own tree differs.
  if (ev && ev.mergeRecorded && ev.mergeSource && ev.mergeSha && ev.tipBindsCandidate === true) return 'none';
  return 'unlanded';
}

// The tree of a commit, or '' when git cannot answer (unverifiable = never binds).
function commitTree(repo, sha) {
  const t = git(repo, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`]);
  return t.status === 0 ? t.stdout : '';
}

// True when the candidate tip is an ancestor of (or equal to) mergeSha: the merge commit
// carries the candidate's work.
function tipIsAncestorOfMerge(repo, tip, mergeSha) {
  if (!tip || !mergeSha) return false;
  return revIsAncestor(repo, tip, mergeSha);
}

// Stable patch-id of a commit's own patch (the diff against its first parent). null when
// the commit has no parent or git cannot answer.
function commitPatchId(repo, sha) {
  const parent = git(repo, ['rev-parse', '--verify', '--quiet', `${sha}^`]);
  if (parent.status !== 0 || !parent.stdout) return null; // a root commit carries no patch
  const diff = git(repo, ['diff', parent.stdout, sha], { timeout: 60000 });
  if (diff.status !== 0 || !diff.stdout) return null; // empty diff: nothing to bind
  const pid = git(repo, ['patch-id', '--stable'], { input: diff.stdout });
  if (pid.status !== 0) return null;
  return pid.stdout.split(/\s+/)[0] || null;
}

// The squash/rebase re-land binding: the trailer commit's own patch must equal the patch of
// a commit on develop_sha (the re-land that landed it). null = cannot draw, false = drawn
// and not equal, true = bound.
// Memoized per (repo, trailerSha, developSha): the `git log -p -n 500` + patch-id draw is the
// heaviest call in the evidence chain and the loop callers re-run it for every judgement of the
// same repo/pin. A true/false verdict is cached; a null (cannot draw) stays uncached.
function patchBindsToDevelop(repo, trailerSha, developSha) {
  let perRepo = patchBindMemo.get(repo);
  if (!perRepo) { perRepo = new Map(); patchBindMemo.set(repo, perRepo); }
  const key = `${trailerSha}\u0000${developSha}`;
  if (perRepo.has(key)) return perRepo.get(key);
  const want = commitPatchId(repo, trailerSha);
  if (!want) return null;
  const log = git(repo, ['log', '-p', '--no-merges', '-n', '500', '--format=commit %H', developSha], { timeout: 60000 });
  if (log.status !== 0 || !log.stdout) return null;
  const ids = git(repo, ['patch-id', '--stable'], { input: log.stdout });
  if (ids.status !== 0) return null;
  const have = new Set(ids.stdout.split('\n').map((l) => (l.split(/\s+/)[0] || '')).filter(Boolean));
  const out = have.has(want);
  perRepo.set(key, out);
  return out;
}

// The revert check (the one thing merged-status.js documents it does NOT decide): the
// trailer commit's net change must still be present at the develop tip — a reverse-apply
// onto the tip tree that succeeds. false = reverted at the tip (NOT a merge record).
// null = git could not answer (skip). Reuses repo-residue-sweep.js's changePresentAtTip.
function changePresentAtTipRepo(repo, base, ref, tipSha) {
  try {
    // eslint-disable-next-line global-require
    const sweep = require('../repo-residue-sweep.js');
    if (typeof sweep.changePresentAtTip === 'function') return sweep.changePresentAtTip(repo, base, ref, tipSha);
  } catch { /* fall through */ }
  return null;
}

// { mergeRecorded, mergeSource, mergeSha, developSha, tipBindsCandidate }
// mergeSource: 'develop_sha_ancestor' (merge commit: candidate tip ancestor of the merge,
// merge ancestor of develop_sha) | 'develop_sha_patch' (squash/rebase re-land bound by
// patch-id to a commit on develop_sha) | '' (no verdict). mergeSha is the commit the
// binding was drawn from.
// tipBindsCandidate (unbound-squash-tip fix): true ONLY when a binding was drawn for THIS
// candidate tip and the candidate's TREE equals the landing commit's tree. The old shape let a
// single-parent trailer that is itself ON develop_sha return mergeRecorded for every candidate
// tip (the trailer's own patch matches its own patch-id), which headOutsideVerdict then read as
// "the tip landed" — force-removing a worktree whose tip still carried later commits on the
// same ticket. Trees equal = the tip IS the landed tree (its whole content is on develop):
// safe to short-circuit. Trees differ, or the revert check cannot answer (null), = keep.
function taskMergeEvidence(repo, task, candidateTip) {
  const noEvidence = (developSha) => ({ mergeRecorded: false, mergeSource: '', mergeSha: null, developSha: developSha || null, tipBindsCandidate: false });
  const t = normalizeTaskId(task);
  if (!t) return noEvidence(null);
  const developSha = pinnedDevelopSha(repo);
  if (!developSha) return noEvidence(null);
  const commits = trailerCommits(repo, t);
  if (commits === null || commits.length === 0) return noEvidence(developSha);
  const tip = String(candidateTip || '').trim();
  // The candidate tip's tree, drawn once ('' when there is no tip or git cannot answer:
  // unverifiable = never binds). A merge-commit binding never needs it: the candidate is an
  // ANCESTOR of the merge, so every commit it carries is inside the landed history.
  const tipCommit = tip ? git(repo, ['rev-parse', '--verify', '--quiet', `${tip}^{commit}`]) : null;
  const tipSha = tipCommit && tipCommit.status === 0 ? tipCommit.stdout : '';
  const tipTree = tipSha ? commitTree(repo, tipSha) : '';
  for (const sha of commits) {
    if (!revIsAncestor(repo, sha, developSha)) continue; // the trailer commit never landed
    // Revert check on the landing itself: the trailer commit's change must still be present
    // at the develop tip. false = reverted at the tip: NOT a merge record, keep.
    // null = the check could not answer (unbound-squash-tip fix): the landing is NOT proven —
    // a reverted trailer must never authorize removal through the binding fallback, so this
    // trailer is skipped (no verdict = keep).
    const parent = git(repo, ['rev-parse', '--verify', '--quiet', `${sha}^`]);
    if (parent.status === 0 && parent.stdout) {
      const present = changePresentAtTipRepo(repo, parent.stdout, sha, developSha);
      if (present !== true) continue; // false = reverted; null = cannot answer: both keep
    }
    const parents = git(repo, ['rev-list', '--parents', '-n', '1', sha]);
    const parts = parents.status === 0 ? parents.stdout.trim().split(/\s+/) : [];
    if (parts.length >= 3) {
      // A merge commit: candidate tip is an ancestor of it, and it is an ancestor of develop_sha.
      if (tipSha && tipIsAncestorOfMerge(repo, tipSha, sha)) {
        return { mergeRecorded: true, mergeSource: 'develop_sha_ancestor', mergeSha: sha, developSha, tipBindsCandidate: false };
      }
      continue;
    }
    // Squash / cherry / rebase re-land: bind the trailer commit's patch to develop_sha.
    const binds = patchBindsToDevelop(repo, sha, developSha);
    if (binds === true) {
      // The binding is the candidate's landing proof ONLY when the candidate tip's tree equals
      // the trailer commit's tree (unbound-squash-tip fix): the tip carries exactly what landed.
      // A tip whose tree differs (a later commit on the same ticket, a second worktree on the
      // same id) is NOT bound by this — and never falls back to the trailer's own self-match.
      if (tipSha && tipTree && commitTree(repo, sha) === tipTree) {
        return { mergeRecorded: true, mergeSource: 'develop_sha_patch', mergeSha: sha, developSha, tipBindsCandidate: true };
      }
    }
  }
  return noEvidence(developSha);
}

// Back-compatible yes/no view for callers that only need the verdict.
function taskMergeRecorded(repo, task, excludeBranch) {
  const ev = taskMergeEvidence(repo, task, '');
  return ev.mergeRecorded;
}

// "No process uses the worktree": the lifetime lock is held or MISSING (both in use — a missing
// lock is no registration evidence, finding 4: unregistered-cwd-idle), a process has its cwd inside, a
// process of the run's registered process group/session is still alive (PM ruling g2 (a): the
// registered parent may be dead while a child of the same PGID/SID is still alive), or the tree
// carries content outside the release whitelist. Every unknowable answer fails closed (in use =
// true, kept).
//
// `lockPreCreated`: reclaimTicket creates the lifetime lock BEFORE calling this (withWorktreeLock
// semantics: a registered worktree always carries its lock; its absence at judgement time means
// the registration was destroyed and the tree must be kept — 'lock_missing'). Callers that judge
// a tree WITHOUT creating the lock (the CLI surface, legacy callers) leave it false and keep the
// strict reading.
function worktreeInUse(worktree, registered, opts = {}) {
  const lockPreCreated = opts.lockPreCreated === true;
  if (!worktree || !fs.existsSync(worktree)) return { inUse: false, why: '' };
  const lockState = lockProbe(path.join(worktree, '.autopilot-worktree.lock'));
  if (lockState === 'held') return { inUse: true, why: 'lock_held' };
  if (lockState === 'missing') {
    if (!lockPreCreated) return { inUse: true, why: 'lock_missing' }; // no lifetime lock = no registration (finding 4)
    // lockPreCreated: the lock was just created by the caller's judgement wrapper — a missing
    // probe here means it vanished mid-judgement. Still in use (fail closed).
    return { inUse: true, why: 'lock_missing' };
  }
  if (lockState === 'unavailable') return { inUse: true, why: 'lock_unavailable' };
  const proc = processLegsInUse(worktree, registered);
  if (proc.inUse) return proc;
  // The dirtiness leg of the release condition (unmerged-auto-remove fix): status --ignored with
  // the lifetime-file whitelist, not plain `status --porcelain` — the whitelist files (marker +
  // lock) are untracked-by-design and plain status would read every registered tree as dirty.
  const ignored = statusIgnoredClean(worktree);
  if (!ignored.clean) return { inUse: true, why: 'unmerged_content' };
  return { inUse: false, why: '' };
}

// The process legs alone (cwd inside the tree; the run's registered process group/session alive):
// exact process-table reads, safe to run inside a lock hold whose own fd would poison a flock
// probe. Every unknowable answer fails closed (in use = true, kept).
function processLegsInUse(worktree, registered) {
  if (!worktree || !fs.existsSync(worktree)) return { inUse: false, why: '' };
  const pids = livePids(worktree);
  if (pids === null) return { inUse: true, why: 'proc_unreadable', pids: [] }; // finding 3: unreadable process table = in use
  if (pids.length) return { inUse: true, why: 'live_pid', pids };
  const group = processGroupInUse(worktree, registered);
  if (group.inUse) return { inUse: true, why: group.why, pids: group.pids };
  return { inUse: false, why: '' };
}

// Lock probe with three answers: 'held' (flock conflict), 'free' (flock succeeded), 'missing'
// (no lock file — NOT "unlocked" for the release condition: finding 4, unregistered-cwd-idle),
// 'unavailable' (cannot measure). Missing lock file: a registered worktree always carries its
// .autopilot-worktree.lock; its absence means the registration is gone, so the reclaim must
// skip, never read "free".
function lockProbe(lockPath) {
  if (!lockPath) return 'unavailable';
  let exists;
  try { fs.lstatSync(lockPath); exists = true; } catch (e) { exists = !(e && e.code === 'ENOENT'); }
  if (!exists) return 'missing';
  const fd = fs.openSync(lockPath, 'a');
  try {
    const r = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (r.error) return 'unavailable'; // cannot measure: fail closed
    return r.status !== 0 ? 'held' : 'free';
  } finally {
    try { fs.closeSync(fd); } catch { /* gone */ }
  }
}

// A lock file is held when flock -n on it fails with conflict (1) — or succeeds, which
// means nobody holds it, so NOT held. Unmeasurable (no flock binary) = held (fail closed).
// Kept for the legacy boolean callers: a MISSING file answers false (not held) exactly as before.
function lockHeld(lockPath) {
  const s = lockProbe(lockPath);
  return s === 'held' || s === 'unavailable';
}

// The process-group / session leg of "no process uses the worktree" (PM ruling g2 (a)).
// A rail child dispatched from the worktree shares its PGID (and usually its SID): when the rail
// parent dies but the child lives on inside that group, a pid-cwd-only judgement reads "idle" and
// would delete work under a running child. The group/session identity is the one closeout
// REGISTERED on the residue record (run_pgid / run_sid: closeout runs inside the run's own family,
// and its pgid survives the death of the run parent), so the check is against the recorded ids —
// never against this process's ancestry: reclaim may run from any family (the rail calls it
// detached, the test suite calls it from the runner), and an ancestor walk would make every
// reclaim judge "in use" inside whatever family invoked it.
//
// Fail-closed rules (proc-unreadable-idle + unregistered-cwd-idle fixes, Fleet-Task
// 01MA1SX5R37CNEKBH2T86BMMTQ):
//   - an unreadable /proc is ALWAYS in use, registered ids or not: a group that cannot be
//     measured is a group that may hold a live child;
//   - a record with NO usable run_pgid/run_sid is in use whenever the leg must judge at all:
//     external registration is missing, and "nothing inside, nothing registered" is exactly
//     the unregistered-cwd-idle defect the plan refuses;
//   - /proc/<pid>/stat that cannot be read for a LIVE pid (exists in the listing) is in use:
//     only a gone pid (absent from the listing) is not a liveness signal;
//   - only a FULLY readable /proc with a registered family may answer "not in use".
function processGroupInUse(worktree, registered) {
  // cwd-realpath-miss fix: both sides of every cwd comparison are realpath'd (the kernel already
  // resolves /proc/<pid>/cwd; the recorded path may carry a symlink component) and a trailing
  // " (deleted)" is stripped before the prefix test — procCwdReal below.
  let root;
  try { root = fs.realpathSync(path.resolve(worktree)); } catch { root = path.resolve(worktree); }
  let entries = [];
  let procReadable = true;
  try { entries = fs.readdirSync('/proc'); } catch { procReadable = false; }
  if (!procReadable) return { inUse: true, why: 'proc_unreadable', pids: [] }; // cannot measure the group at all (finding 3)
  const recIds = recordRegisteredFamily({ run_pgid: registered && registered.pgid, run_sid: registered && registered.sid });
  const self = new Set([process.pid, process.ppid]);
  // statOf returns: { pgid, sid } | 'gone' (ENOENT: the pid left the listing) | 'unreadable'.
  // /proc/<pid>/stat fields after the comm field: [0] state, [1] ppid, [2] pgrp, [3] session —
  // a kernel thread carries pgrp=0/sid=0 (legal), so those are NOT parse failures.
  const statOf = (pid) => {
    try {
      const statText = fs.readFileSync(path.join('/proc', String(pid), 'stat'), 'utf8');
      const close = statText.lastIndexOf(')');
      if (close < 0) return 'unreadable'; // malformed: cannot parse, but the pid exists
      const fields = statText.slice(close + 2).trim().split(/\s+/);
      const pgid = Number(fields[2]);
      const sid = Number(fields[3]);
      if (!Number.isSafeInteger(pgid) || pgid < 0 || !Number.isSafeInteger(sid) || sid < 0) return 'unreadable';
      return { pgid, sid };
    } catch (e) {
      return e && e.code === 'ENOENT' ? 'gone' : 'unreadable';
    }
  };
  // 1. every live process standing inside the worktree (its cwd), minus this process family.
  const inside = [];
  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    const pid = Number(ent);
    if (self.has(pid)) continue;
    try {
      const cwd = procCwdReal(fs.readlinkSync(path.join('/proc', ent, 'cwd')));
      if (cwd === root || cwd.startsWith(`${root}/`)) inside.push(pid);
    } catch { /* gone or hidden: not a liveness signal */ }
  }
  // 2. no usable registration: the leg cannot guard the run family (finding 4: a record with
  //    no external registration is never judged idle). In use, always.
  if (!recIds) return { inUse: true, why: 'unregistered_process_group', pids: [] };
  // 3. any live process carrying the registered identity means "in use" (a same-group child
  //    whose cwd is elsewhere still counts: PM ruling g2 (a)). Processes whose cwd stands
  //    inside the worktree are skipped: the cwd leg already judged them (live_pid), and the
  //    family that performs the judgement may itself stand inside the tree (a closeout run
  //    in-tree, a test runner whose worktrees live under its own temp root) — counting it
  //    would read every reclaim as "in use".
  const ids = new Set([`pgid:${recIds.pgid}`, `sid:${recIds.sid}`]);
  const live = [];
  const insideSet = new Set(inside);
  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    const pid = Number(ent);
    if (self.has(pid) || insideSet.has(pid)) continue;
    const st = statOf(pid);
    if (st === 'gone') continue; // the pid left the listing between readdir and stat: not evidence of liveness
    if (st === 'unreadable') return { inUse: true, why: 'proc_unreadable', pids: [] }; // finding 3: a LIVE pid whose stat cannot be read keeps the tree
    if (ids.has(`pgid:${st.pgid}`) || ids.has(`sid:${st.sid}`)) live.push(pid);
  }
  return { inUse: live.length > 0, why: live.length > 0 ? 'live_process_group' : '', pids: live.sort((a, b) => a - b) };
}

// The run family identity registered by closeout (processGroupInUse's source of truth). The
// pgid is the run rail's process-group leader; the pgid number survives the leader's death, so a
// same-group child that outlives its parent is still caught. Returns null when the record carries
// no usable id (a record written before run_pgid/run_sid existed, or a malformed one): the caller
// then falls back to the cwd-based group.
function recordRegisteredFamily(record) {
  const pgid = Number(record && record.run_pgid);
  const sid = Number(record && record.run_sid);
  if (!Number.isSafeInteger(pgid) || pgid <= 0 || !Number.isSafeInteger(sid) || sid <= 0) return null;
  return { pgid, sid };
}

// This process's process-group leader and session id, read from /proc/self/stat (after the comm
// field: state ppid pgrp session → fields[2] pgid, fields[3] sid). closeout registers them on the
// record; 0 when unreadable (the record then carries no registration and the reclaim falls back
// to the cwd-based group — a record without a registration is never judged by an ancestor walk).
function processGroupIds() {
  try {
    const statText = fs.readFileSync('/proc/self/stat', 'utf8');
    const close = statText.lastIndexOf(')');
    if (close < 0) return { pgid: 0, sid: 0 };
    const fields = statText.slice(close + 2).trim().split(/\s+/);
    const pgid = Number(fields[2]);
    const sid = Number(fields[3]);
    return {
      pgid: Number.isSafeInteger(pgid) && pgid > 0 ? pgid : 0,
      sid: Number.isSafeInteger(sid) && sid > 0 ? sid : 0,
    };
  } catch { return { pgid: 0, sid: 0 }; }
}
function processGroupLeaderId() { return processGroupIds().pgid; }
function processGroupSessionId() { return processGroupIds().sid; }

// Idempotent one-ticket reclaim (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ). For every residue record
// carrying the ticket, release its worktree when the release condition holds: the ticket has a
// merge record (pinned develop_sha evidence, see taskMergeEvidence) AND no process uses the
// worktree AND the tree is clean. Only `git worktree remove` without --force — dirty, locked,
// unregistered or path-reused trees are kept with a reason. Every decision is appended to the
// shared audit log (scripts/lib/worktree-removal-log.js). Never deletes a branch.
//
// Durable decision contract (audit-delete-anyway fix, plan §audit-record R6): a remove appends
// the decision line (phase "decision", outcome "pending") and fsyncs it BEFORE the delete via
// logWorktreeRemovalDurable; when that write fails, the delete is refused. The proof fields the
// remove carries (task, develop_sha, merge evidence, lock state, process verdicts) must be
// non-null: a remove missing any of them is refused (decision "error"). After the delete the
// result line (phase "result") is appended; when THAT write fails, later removes stop — the
// audit trail is the sequencer, a missing result is a pending deletion the journal must reconcile.
// Skip decisions keep the legacy line shape (exact legacy key set) plus, when the evidence was
// drawn, the proof fields on phase-bearing lines only.
function reclaimTicket(repo, task, opts = {}) {
  const ticket = normalizeTaskId(task);
  if (!ticket) {
    return { ok: false, error: 'invalid fleet task id', task: String(task || '') };
  }
  const dir = residueDir(repo);
  if (!dir) {
    failOpen(`reclaim: no residue dir for ${repo}`);
    return { ok: false, fail_open: true, task: ticket };
  }
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json'); } catch { names = []; }
  const released = [];
  const kept = [];
  let stopRemoves = false; // a failed result write stops later removes (finding 5)
  const logDurable = (entry) => {
    try {
      const { logWorktreeRemovalDurable } = require('./worktree-removal-log');
      return logWorktreeRemovalDurable({ remover: 'dispatch-residue.js', ...entry }, process.env);
    } catch {
      return false;
    }
  };
  for (const file of names.sort()) {
    const runId = file.slice(0, -'.json'.length);
    if (!isSafeRunId(runId)) continue;
    const record = loadRecord(dir, runId);
    if (!record || String(record.fleet_task || '').trim() !== ticket) continue;
    const worktree = record.worktree || '';
    const branch = record.branch || '';
    // Legacy line shape (exact legacy key set): skips keep it. Defined INSIDE the loop so the
    // closure reads the CURRENT record's worktree/branch.
    const logLegacy = (outcome, reason, pids) => {
      try {
        const { logWorktreeRemoval } = require('./worktree-removal-log');
        logWorktreeRemoval({ remover: 'dispatch-residue.js', path: worktree, branch, reason, lock: 'unavailable', live_pids: pids || [], outcome });
      } catch { /* the audit log never fails the reclaim */ }
    };
    const base = { run_id: runId, repo, path: worktree, branch };
    if (!worktree || !fs.existsSync(worktree)) {
      kept.push({ run_id: runId, branch, why: 'worktree_absent' });
      logLegacy('skipped', 'worktree_absent');
      continue;
    }
    // Hold the worktree's LIFETIME lock across the whole final judgement (finding 4): every
    // re-check below — process legs, path reuse, status --ignored, HEAD-outside-develop, proof —
    // and the delete itself run under flock -x on <worktree>/.autopilot-worktree.lock. A rail
    // child that took the lock in the meantime makes flock fail: nothing is judged, nothing is
    // removed, and the keep is recorded (lock_held). The lock file is NEVER created by the
    // judgement (lock-missing-created fix): an absent lock file means no registration — keep
    // with 'lock_missing' (lockProbe answers 'missing', held stays false) instead of opening the
    // file with 'a', which would register the tree the judgement then force-removes.
    //
    // The lock is held across the final judgement (finding 4): the lock hold serializes against
    // the RAIL — a different process family whose flock on the SAME file genuinely conflicts —
    // which is the race the finding describes. The process legs run INSIDE the hold (their flock
    // probe against our own held fd would share the open-file description and answer 'free', so
    // the lock leg is NOT re-probed inside; the cwd and group legs are process-table reads and
    // are exact there).
    const lockProbeState = lockProbe(path.join(worktree, '.autopilot-worktree.lock'));
    if (lockProbeState === 'missing') {
      // No lock file: no registration evidence. Keep with lock_missing; never create the file.
      kept.push({ run_id: runId, branch, worktree, why: 'lock_missing' });
      logLegacy('skipped', 'lock_missing');
      continue;
    }
    const held = withWorktreeLock(worktree, 10, () => {
    // The lock leg is NOT re-probed inside the hold: our own held fd shares the open-file
    // description, so a flock probe inside would answer 'free' regardless of who holds the lock
    // through us. The lock state IS the hold itself (held === true below); the registration
    // evidence is the record's fleet_task + run family, checked below.
    //
    // MERGE EVIDENCE FIRST (a skip must never be masked by a process leg): an unmerged ticket is
    // 'ticket_not_merged' whatever the tree looks like, exactly as the pre-fix order judged it.
    // Merge evidence pinned to ONE identity-verified develop_sha (weak-merge-proof fix).
    const headSha = git(worktree, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    const candidateTip = (record.recorded_tip && /^([0-9a-f]{7,64})$/i.test(String(record.recorded_tip).trim()))
      ? String(record.recorded_tip).trim()
      : (headSha.status === 0 && headSha.stdout ? headSha.stdout : '');
    const ev = taskMergeEvidence(repo, ticket, candidateTip);
    if (!ev.mergeRecorded) {
      kept.push({ run_id: runId, branch, worktree, why: 'ticket_not_merged' });
      logLegacy('skipped', 'ticket_not_merged');
      return; // sentinel: the record is handled; end the lock-held judgement
    }
    // Process legs, re-read under the held lock (finding 4): cwd and group are process-table
    // reads and are exact inside the hold.
    const registered = recordRegisteredFamily(record);
    const use = processLegsInUse(worktree, registered);
    if (use.inUse) {
      kept.push({ run_id: runId, branch, worktree, why: use.why });
      logLegacy('skipped', use.why, use.pids);
      return; // sentinel: the record is handled; end the lock-held judgement
    }
    if (stopRemoves) {
      kept.push({ run_id: runId, branch, worktree, why: 'audit_result_write_failed' });
      logLegacy('skipped', 'audit_result_write_failed');
      return; // sentinel: the record is handled; end the lock-held judgement
    }
    // The path must still be this worktree's registration, on the recorded branch (or no branch
    // at all): a seat rebuild that re-pointed the path under a new branch is not ours to remove.
    const onBranch = worktreeBranch(repo, worktree);
    if (onBranch && branch && onBranch !== branch) {
      kept.push({ run_id: runId, branch, worktree, why: 'path_reused' });
      logLegacy('skipped', 'path_reused');
      return; // sentinel: the record is handled; end the lock-held judgement
    }
    // Release condition (unmerged-auto-remove fix): status --ignored carries nothing outside the
    // lifetime-file whitelist, AND HEAD carries no commit outside the pinned develop_sha. The
    // unmerged control must fail: a tree with unlanded work is kept even when the ticket has a
    // merge record elsewhere.
    const ignored = statusIgnoredClean(worktree);
    if (!ignored.clean) {
      kept.push({ run_id: runId, branch, worktree, why: 'unmerged_content', offenders: ignored.lines.slice(0, 10) });
      logLegacy('skipped', 'unmerged_content');
      return; // sentinel: the record is handled; end the lock-held judgement
    }
    const headOutside = headOutsideVerdict(repo, candidateTip, ev.developSha, ev);
    if (headOutside === null) {
      kept.push({ run_id: runId, branch, worktree, why: 'develop_sha_unverifiable' });
      logLegacy('skipped', 'develop_sha_unverifiable');
      return; // sentinel: the record is handled; end the lock-held judgement
    }
    if (headOutside === 'unlanded') {
      kept.push({ run_id: runId, branch, worktree, why: 'unmerged_content' });
      logLegacy('skipped', 'unmerged_content');
      return; // sentinel: the record is handled; end the lock-held judgement
    }
    // The proof fields a remove must carry (finding 5): null merge/develop/lock/process fields
    // refuse the remove. lockState is 'held_by_us' BY CONSTRUCTION: withWorktreeLock holds the
    // lifetime lock across this whole judgement, so a probing lock answer would be 'held' —
    // meaningless here. What matters is that the lock WAS holdable (held === true below).
    const lockState = 'held_by_us';
    const proofComplete = Boolean(ev.mergeSource && ev.mergeSha && ev.developSha && candidateTip);
    if (!proofComplete) {
      kept.push({ run_id: runId, branch, worktree, why: 'merge_evidence_incomplete' });
      logLegacy('failed', 'merge_evidence_incomplete');
      const refused = logDurable({ ...base, phase: 'result', decision: 'error', outcome: 'failed', task: ticket, merge_source: ev.mergeSource || null, merge_sha: ev.mergeSha || null, develop_sha: ev.developSha || null, tip: candidateTip || null, reason: 'merge_evidence_incomplete', lock: lockState });
      if (!refused) stopRemoves = true;
      return; // sentinel: the record is handled; end the lock-held judgement
    }
    // Durable decision line FIRST: phase decision, outcome pending, fsynced before the delete.
    const decisionOk = logDurable({
      ...base,
      phase: 'decision', decision: 'remove', outcome: 'pending',
      task: ticket, task_source: 'residue_record',
      merge_source: ev.mergeSource, merge_sha: ev.mergeSha, develop_sha: ev.developSha,
      tip: candidateTip, lock: lockState, pids: [],
      reason: 'ticket_merged', preservation: `branch ${branch} kept at ${candidateTip || 'unknown tip'}`,
    });
    if (!decisionOk) {
      kept.push({ run_id: runId, branch, worktree, why: 'audit_write_failed' });
      logLegacy('failed', 'audit_write_failed');
      return; // sentinel: refuse the delete, the decision was not made durable
    }
    // Stale-pid-lease fix: the LAST re-read before the delete. A process may have entered the
    // tree while the evidence draw, status --ignored, HEAD verdict and the durable fsync above
    // ran. The registered process group is re-read from the record too (the record can change).
    // Busy or newly registered-without-family = keep, and the pending decision row is closed
    // with a durable result row (outcome skipped); a failed close sets stopRemoves.
    const registeredFinal = recordRegisteredFamily(loadRecord(dir, runId) || {});
    const useFinal = processLegsInUse(worktree, registeredFinal);
    if (useFinal.inUse) {
      kept.push({ run_id: runId, branch, worktree, why: useFinal.why });
      logLegacy('skipped', useFinal.why, useFinal.pids);
      const closeOk = logDurable({
        ...base,
        phase: 'result', decision: 'skip', outcome: 'skipped',
        task: ticket, task_source: 'residue_record',
        merge_source: ev.mergeSource, merge_sha: ev.mergeSha, develop_sha: ev.developSha,
        tip: candidateTip, lock: lockState, pids: useFinal.pids || [],
        reason: useFinal.why, preservation: `branch ${branch} kept at ${candidateTip || 'unknown tip'}`,
      });
      if (!closeOk) stopRemoves = true; // the pending decision was never closed
      return; // sentinel: the record is handled; end the lock-held judgement
    }
    // --force is safe HERE and only here: the tree passed status --ignored with the lifetime-file
    // whitelist (nothing outside `.autopilot-worktree`/`.autopilot-worktree.lock`), the path reuse
    // check, the HEAD-outside-develop check, the pre-lock process legs AND the lifetime-lock hold.
    // Plain `git worktree remove` would refuse on the untracked lock file itself (it is not in the
    // repo's exclude when the fixture/rail did not add it), so --force removes exactly the judged
    // tree and nothing else. A dirty or unjudged tree never reaches this line.
    const removed = git(repo, ['worktree', 'remove', '--force', '--', worktree]);
    if (removed.status === 0 && !fs.existsSync(worktree)) {
      released.push({ run_id: runId, branch, worktree });
      logLegacy('removed', 'ticket_merged');
      const resultOk = logDurable({
        ...base,
        phase: 'result', decision: 'remove', outcome: 'removed',
        task: ticket, task_source: 'residue_record',
        merge_source: ev.mergeSource, merge_sha: ev.mergeSha, develop_sha: ev.developSha,
        tip: candidateTip, lock: lockState, pids: [],
        reason: 'ticket_merged', preservation: `branch ${branch} kept at ${candidateTip || 'unknown tip'}`,
      });
      if (!resultOk) stopRemoves = true; // finding 5: a failed result write stops later removes
    } else {
      const why = removed.stderr || 'worktree_remove_failed';
      kept.push({ run_id: runId, branch, worktree, why });
      logLegacy('failed', why);
      const resultOk = logDurable({
        ...base,
        phase: 'result', decision: 'remove', outcome: 'remove_failed',
        task: ticket, task_source: 'residue_record',
        merge_source: ev.mergeSource, merge_sha: ev.mergeSha, develop_sha: ev.developSha,
        tip: candidateTip, lock: lockState, pids: [],
        reason: why, preservation: `branch ${branch} kept at ${candidateTip || 'unknown tip'}`,
      });
      if (!resultOk) stopRemoves = true;
    }
    }); // end withWorktreeLock(body)
    if (held === false) {
      // The lifetime lock could not be held (a rail child holds it, or it cannot be opened):
      // the judgement never ran. Keep, fail closed (finding 4: lock held across final recheck).
      kept.push({ run_id: runId, branch, worktree, why: 'lock_held' });
      logLegacy('skipped', 'lock_held');
    }
  }
  return { ok: true, task: ticket, released, kept };
}

function loadCloseoutRecords(repo) {
  const dir = residueDir(repo);
  if (!dir || !fs.existsSync(dir)) return [];
  let names;
  try { names = fs.readdirSync(dir).sort(); } catch { return []; }
  const records = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const value = readJson(path.join(dir, name), null);
    if (value && typeof value === 'object' && !Array.isArray(value)) records.push(value);
  }
  return records;
}

// Read-only: on-disk worktree paths kept by closeout (worktree_kept, >=1 reason).
// Unreadable records are skipped, so they still block as before.
function keptWorktreePaths(repo) {
  const kept = new Set();
  for (const record of loadCloseoutRecords(repo)) {
    if (record.worktree_kept !== true) continue;
    if (!Array.isArray(record.reasons) || record.reasons.length === 0) continue;
    if (typeof record.worktree !== 'string' || !record.worktree) continue;
    if (!fs.existsSync(record.worktree)) continue;
    kept.add(record.worktree);
  }
  return kept;
}

function applyCloseout(repo, input) {
  const dir = residueDir(repo);
  if (!dir) {
    failOpen(`cannot resolve residue dir for ${repo}`);
    return { ok: false, fail_open: true };
  }
  if (!isSafeRunId(input.runId)) {
    failOpen(`invalid run id; refusing residue path`);
    return { ok: false, fail_open: true };
  }
  return withLock(dir, () => {
    const runId = input.runId;
    const existing = loadRecord(dir, runId) || {};
    const branch = branchShort(input.branch || existing.branch || '');
    const tip = (input.tip || existing.recorded_tip || '').trim();
    const worktree = input.worktree || existing.worktree || '';
    const gitdir = worktree && fs.existsSync(worktree) ? expectedGitdir(path.dirname(path.dirname(dir)), worktree) : null;
    const tampered = Boolean(worktree && fs.existsSync(worktree) && (!gitdir || !gitfileIntact(worktree, gitdir)));
    const integrationRef = branchShort(input.integrationRef || existing.integration_ref || 'develop');
    // The resolved fleet task id (rail passes --fleet-task; the record persists it). Only a
    // 26-char ULID is stored: prose or an unset value never becomes a release key.
    const fleetTask = TASK_ID_RE.test(String(input.fleetTask || '').trim())
      ? String(input.fleetTask).trim()
      : (TASK_ID_RE.test(String(existing.fleet_task || '').trim()) ? String(existing.fleet_task).trim() : null);
    const baseSha = String(input.baseSha || '').trim();
    input.baseSha = baseSha;
    input.noNewCommits = tampered ? false : noNewCommits(repo, tip, baseSha, worktree);
    const decision = decide(input, existing);
    const reasons = [...decision.reasons];
    if (tampered) reasons.push('tampered');
    let worktreeKept = true;
    let branchState = existing.branch_state || 'kept';

    let reapableAfterMerge = false;
    if (input.phase === 'post-merge' && decision.removeWt && worktree && fs.existsSync(worktree)) {
      // Post-merge only re-judges: never delete, mark reapable when the existing checks pass.
      const onBranch = tampered ? null : worktreeBranch(repo, worktree);
      if (!gitdir) {
        reasons.push('unregistered_worktree');
      } else if (onBranch && branch && onBranch !== branch) {
        reasons.push('path_reused');
      } else {
        const pids = livePids(worktree);
        if (pids === null || pids.length) {
          reasons.push('live_pid');
        } else if (!tampered && !dirtyTree(worktree)) {
          reapableAfterMerge = true;
          reasons.push('reapable_after_merge');
        } else if (!tampered) {
          reasons.push('dirty');
        }
      }
      worktreeKept = true;
    } else if (decision.removeWt && worktree && fs.existsSync(worktree)) {
      const onBranch = tampered ? null : worktreeBranch(repo, worktree);
      if (!gitdir) {
        worktreeKept = true;
        reasons.push('unregistered_worktree');
      } else if (onBranch && branch && onBranch !== branch) {
        worktreeKept = true;
        reasons.push('path_reused');
      } else {
        const pids = livePids(worktree);
        if (pids === null || pids.length) {
          worktreeKept = true;
          reasons.push('live_pid');
        } else if (tampered && gitdir) {
          worktreeKept = true;
        } else if (dirtyTree(worktree)) {
          worktreeKept = true;
          reasons.push('dirty');
        } else {
          worktreeKept = true;
          reasons.push('closeout_record_only');
        }
      }
    } else if (decision.removeWt) {
      worktreeKept = Boolean(worktree && fs.existsSync(worktree));
    } else {
      worktreeKept = Boolean(worktree && fs.existsSync(worktree));
    }
    if (decision.removeWt && worktree && worktreeKept && fs.existsSync(worktree)) {
      try {
        const { logWorktreeRemoval } = require('./worktree-removal-log');
        logWorktreeRemoval({ remover: 'dispatch-residue', path: worktree, branch, reason: [...new Set(reasons.filter(Boolean))].join(','), outcome: 'skipped' });
      } catch { /* the audit log never fails the closeout */ }
    }

    const head = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const originHead = git(repo, ['rev-parse', '--abbrev-ref', 'origin/HEAD']);
    const originBranch = originHead.status === 0
      ? originHead.stdout.replace(/^origin\//, '')
      : '';
    const current = branch ? git(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]) : { status: 1, stdout: '' };
    const haveBranch = current.status === 0 && current.stdout;
    const wantDelete = haveBranch && !decision.parentTransferred && !input.parentTransferred
      && (decision.removeWt || input.phase === 'post-merge' || existing.branch_state === 'awaiting_merge');

    if (!haveBranch && (existing.branch_state === 'deleted' || input.phase === 'post-merge')) {
      branchState = 'deleted';
    } else if (wantDelete) {
      if (tampered) {
        branchState = 'kept';
      } else if (worktree && fs.existsSync(worktree)) {
        branchState = existing.branch_state === 'awaiting_merge' ? 'awaiting_merge' : 'kept';
      } else if (isProtected(branch, integrationRef, head.stdout, originBranch)) {
        branchState = 'kept';
        reasons.push('protected');
      } else if (tip && current.stdout !== tip) {
        branchState = 'kept';
        reasons.push('tip_moved');
      } else if (!isAncestor(repo, current.stdout, integrationRef)) {
        if (input.phase === 'post-merge') {
          branchState = 'kept';
          reasons.push('not_ancestor');
        } else {
          branchState = !worktreeKept ? 'awaiting_merge' : (existing.branch_state || 'kept');
        }
      } else if (checkedOut(repo, branch)) {
        branchState = 'kept';
        reasons.push('checked_out');
      } else {
        const up = upstreamOk(repo, branch, integrationRef);
        if (!up.ok) {
          branchState = 'kept';
          reasons.push('upstream_other');
        } else if (input.phase === 'post-merge') {
          branchState = 'kept'; // post-merge never deletes branches; sweep owns removal
        } else {
          const deleted = git(repo, ['branch', '-d', branch]);
          if (deleted.status === 0) {
            branchState = 'deleted';
          } else {
            branchState = 'kept';
            reasons.push(deleted.stderr || 'branch_delete_refused');
          }
        }
      }
    } else if (!worktreeKept && haveBranch && input.phase !== 'post-merge') {
      branchState = 'awaiting_merge';
    } else if (haveBranch) {
      branchState = existing.branch_state || 'kept';
    }

    const remote = git(repo, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`]);
    const remoteKept = remote.status === 0 ? remote.stdout : '';

    const uniqueReasons = [...new Set(reasons.filter(Boolean))];
    const zero = !worktreeKept && branchState === 'deleted' && !fs.existsSync(worktree || '/no/such');
    const record = {
      run_id: runId,
      branch,
      recorded_tip: tip,
      worktree,
      size: input.size || existing.size || null,
      integration_ref: integrationRef,
      fleet_task: fleetTask,
      // The run family identity (PM ruling g2 (a)): closeout runs inside the run's own process
      // group, so this is the group the reclaim's liveness judgement must guard. The pgid number
      // outlives the leader: a same-group child that survives a dead rail parent is still caught.
      // A second closeout of the same run keeps the FIRST registration (existing): the pgid the
      // record carries is the one the run's processes were dispatched under.
      run_pgid: (Number.isSafeInteger(Number(existing.run_pgid)) && Number(existing.run_pgid) > 0)
        ? Number(existing.run_pgid)
        : processGroupLeaderId(),
      run_sid: (Number.isSafeInteger(Number(existing.run_sid)) && Number(existing.run_sid) > 0)
        ? Number(existing.run_sid)
        : processGroupSessionId(),
      state: zero ? 'closed' : (branchState === 'awaiting_merge' ? 'awaiting_merge' : 'open'),
      reasons: uniqueReasons,
      zero_residue: zero,
      outcome: decision.outcome,
      keep: Boolean(decision.keep),
      lease_until: decision.leaseUntil > 0 ? decision.leaseUntil : null,
      reuse: Boolean(decision.reuse),
      resume: Boolean(decision.resume),
      detach_keep: Boolean(decision.detachKeep),
      reapable_after_merge: reapableAfterMerge,
      worktree_kept: worktreeKept,
      branch_state: branchState,
      remote_tip: remoteKept || null,
      updated_at: new Date().toISOString(),
    };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJson(recordPath(dir, runId), record);
    if (tip) rememberTip(dir, tip, runId);
    if (uniqueReasons.length) {
      process.stderr.write(`dispatch-residue: kept=${uniqueReasons.length} run=${runId} reasons=${uniqueReasons.join(',')}\n`);
    }
    return {
      ok: true,
      worktree: { kept: worktreeKept, path: worktree },
      branch: { state: branchState, name: branch },
      zero_residue: zero,
      reasons: uniqueReasons,
      run_id: runId,
      record: recordPath(dir, runId),
    };
  });
}

function postMerge(repo) {
  const dir = residueDir(repo);
  if (!dir) {
    failOpen('post-merge: no residue dir');
    return [];
  }
  const orig = git(repo, ['rev-parse', 'ORIG_HEAD']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  if (orig.status !== 0 || head.status !== 0) {
    failOpen('post-merge: ORIG_HEAD or HEAD unreadable; skipping');
    return [];
  }
  const range = git(repo, ['rev-list', `${orig.stdout}..${head.stdout}`]);
  if (range.status !== 0) {
    failOpen(`post-merge: rev-list failed; skipping (${range.stderr})`);
    return [];
  }
  const shas = range.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const current = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const seen = new Set();
  const results = [];
  for (const sha of shas) {
    for (const runId of runsForTip(dir, sha)) {
      if (seen.has(runId)) continue;
      seen.add(runId);
      const existing = loadRecord(dir, runId);
      if (!existing) continue;
      if (current.stdout && branchShort(existing.integration_ref) !== branchShort(current.stdout)) {
        failOpen(`post-merge: skip ${runId}; integration_ref=${existing.integration_ref} head=${current.stdout}`);
        continue;
      }
      results.push(applyCloseout(repo, {
        runId,
        phase: 'post-merge',
        outcome: existing.outcome || 'committed',
        branch: existing.branch,
        tip: existing.recorded_tip,
        worktree: existing.worktree,
        integrationRef: existing.integration_ref,
        size: existing.size,
        dirty: false,
        keep: existing.keep,
        leaseUntil: existing.lease_until,
        reuse: existing.reuse,
        resume: existing.resume,
        detachKeep: existing.detach_keep,
      }));
    }
  }
  return results;
}

function arg(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return '';
  return argv[index + 1] || '';
}

function flag(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return false;
  const value = argv[index + 1];
  return value === '1' || value === 'true';
}

function main(argv) {
  const cmd = argv[2];
  const repo = path.resolve(arg(argv, '--repo') || process.cwd());
  try {
    if (cmd === 'kept-paths') {
      for (const p of keptWorktreePaths(repo)) {
        if (/[\r\n]/.test(p)) continue;
        process.stdout.write(`${p}\n`);
      }
      return 0;
    }
    if (cmd === 'closeout') {
      const summary = applyCloseout(repo, {
        runId: arg(argv, '--run'),
        branch: arg(argv, '--branch'),
        tip: arg(argv, '--tip'),
        worktree: arg(argv, '--worktree'),
        outcome: arg(argv, '--outcome') || 'interrupted',
        integrationRef: arg(argv, '--integration-ref') || 'develop',
        size: arg(argv, '--size') || null,
        phase: arg(argv, '--phase') || 'dispatch',
        leaseUntil: arg(argv, '--lease-until'),
        keep: flag(argv, '--keep'),
        reuse: flag(argv, '--reuse'),
        resume: flag(argv, '--resume'),
        detachKeep: flag(argv, '--detach-keep'),
        parentTransferred: flag(argv, '--parent-transferred'),
        dirty: flag(argv, '--dirty'),
        baseSha: arg(argv, '--base-sha'),
        fleetTask: arg(argv, '--fleet-task'),
      });
      process.stdout.write(`${JSON.stringify(summary)}\n`);
      return 0;
    }
    if (cmd === 'post-merge') {
      const summaries = postMerge(repo);
      process.stdout.write(`${JSON.stringify(summaries)}\n`);
      return 0;
    }
    if (cmd === 'reclaim') {
      const result = reclaimTicket(repo, arg(argv, '--fleet-task'));
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    failOpen('usage: dispatch-residue.js closeout|post-merge|reclaim --repo <dir> ...');
    return 0;
  } catch (error) {
    failOpen(`fail-open ${error && error.message ? error.message : error}`);
    process.stdout.write(`${JSON.stringify({ ok: false, fail_open: true })}\n`);
    return 0;
  }
}

if (require.main === module) {
  process.exit(main(process.argv));
}

module.exports = {
  applyCloseout,
  keptWorktreePaths,
  loadCloseoutRecords,
  postMerge,
  reclaimTicket,
  taskMergeRecorded,
  taskMergeEvidence,
  pinnedDevelopSha,
  worktreeInUse,
  isAncestor,
  isProtected,
  procCwdReal,
  KEEP_OUTCOMES,
  REMOVE_OUTCOMES,
};
