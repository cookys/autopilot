#!/usr/bin/env node
'use strict';

// Per-run dispatch residue and closeout (plan 2026-12-09 dispatch-closeout P1).
// Records live at <git-common-dir>/autopilot/residue/<run-id>.json.
// A tip-sha index sits beside them. closeout never uses branch -D or
// worktree remove --force, never deletes a remote ref, and fail-opens.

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
  return env;
}

function git(repo, args, opts = {}) {
  const timeout = opts.timeout || 20000;
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', repo, ...args], {
    env: gitEnv(opts.env),
    encoding: 'utf8',
    timeout,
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

function livePids(worktree) {
  const root = path.resolve(worktree);
  const hits = [];
  let entries = [];
  try { entries = fs.readdirSync('/proc'); } catch { return hits; }
  const self = new Set([process.pid, process.ppid]);
  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    const pid = Number(ent);
    if (self.has(pid)) continue;
    try {
      const cwd = fs.readlinkSync(path.join('/proc', ent, 'cwd'));
      if (cwd === root || cwd.startsWith(`${root}/`)) hits.push(pid);
    } catch { /* gone or hidden */ }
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
  const status = git(worktree, ['status', '--porcelain', '--ignore-submodules=dirty']);
  return status.status === 0 && status.stdout.length > 0;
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
  if (keep || reuse || outcome === 'reuse') {
    removeWt = false;
    reasons.push(reuse || outcome === 'reuse' ? 'reuse' : 'lease');
  }
  if (resume || outcome === 'resume') {
    removeWt = false;
    reasons.push('resume');
  }
  if (detachKeep || outcome === 'detach_keep') {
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
      && !detachKeep
      && !leaseActive;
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
    const baseSha = String(input.baseSha || '').trim();
    input.baseSha = baseSha;
    input.noNewCommits = tampered ? false : noNewCommits(repo, tip, baseSha, worktree);
    const decision = decide(input, existing);
    const reasons = [...decision.reasons];
    if (tampered) reasons.push('tampered');
    let worktreeKept = true;
    let branchState = existing.branch_state || 'kept';

    if (decision.removeWt && worktree && fs.existsSync(worktree)) {
      const onBranch = tampered ? null : worktreeBranch(repo, worktree);
      if (!gitdir) {
        worktreeKept = true;
        reasons.push('unregistered_worktree');
      } else if (onBranch && branch && onBranch !== branch) {
        worktreeKept = true;
        reasons.push('path_reused');
      } else {
        const pids = livePids(worktree);
        if (pids.length) {
          worktreeKept = true;
          reasons.push('live_pid');
        } else if (tampered && gitdir) {
          fs.rmSync(worktree, { recursive: true, force: true });
          spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', `--git-dir=${path.dirname(path.dirname(dir))}`, 'worktree', 'prune'], { env: gitEnv(), encoding: 'utf8' });
          worktreeKept = fs.existsSync(worktree);
        } else if (dirtyTree(worktree)) {
          worktreeKept = true;
          reasons.push('dirty');
        } else {
          const removed = git(repo, ['worktree', 'remove', '--', worktree]);
          if (removed.status === 0 && !fs.existsSync(worktree)) {
            worktreeKept = false;
          } else {
            worktreeKept = fs.existsSync(worktree);
            reasons.push(removed.stderr || 'worktree_remove_failed');
          }
        }
      }
    } else if (decision.removeWt) {
      worktreeKept = Boolean(worktree && fs.existsSync(worktree));
    } else {
      worktreeKept = Boolean(worktree && fs.existsSync(worktree));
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
      if (isProtected(branch, integrationRef, head.stdout, originBranch)) {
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
    } else if (!worktreeKept && haveBranch) {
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
      state: zero ? 'closed' : (branchState === 'awaiting_merge' ? 'awaiting_merge' : 'open'),
      reasons: uniqueReasons,
      zero_residue: zero,
      outcome: decision.outcome,
      keep: Boolean(decision.keep),
      lease_until: decision.leaseUntil > 0 ? decision.leaseUntil : null,
      reuse: Boolean(decision.reuse),
      resume: Boolean(decision.resume),
      detach_keep: Boolean(decision.detachKeep),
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
      });
      process.stdout.write(`${JSON.stringify(summary)}\n`);
      return 0;
    }
    if (cmd === 'post-merge') {
      const summaries = postMerge(repo);
      process.stdout.write(`${JSON.stringify(summaries)}\n`);
      return 0;
    }
    failOpen('usage: dispatch-residue.js closeout|post-merge --repo <dir> --run <id> ...');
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
  postMerge,
  isAncestor,
  isProtected,
  KEEP_OUTCOMES,
  REMOVE_OUTCOMES,
};
