#!/usr/bin/env node
/**
 * residue-auto-reap — SessionStart startup|resume|clear|compact (default-on; residue auto-reap R3, 3.0.0-alpha.3).
 *
 * Starts the canonical automatic reaper, `scripts/repo-residue-sweep.js reap --auto --yes --repo <repo>`, DETACHED and
 * without waiting, at most once per repo per 24 h, then returns at once: no stdout, no model context, budget < 50 ms
 * (one git process + a few stats). The sweep only removes what the contract allows (missing-dir worktrees, lease-expired
 * or integrated clean marker worktrees, long-idle archived dispatch branches); everything else is listed for the owner.
 *
 * Repos swept (Fleet-Task 01M9WDS16WZ3Y39S6JA05JB6V0): the repo the session cwd sits in, PLUS every repo this seat
 * dispatched into within the last 7 days — read from the dispatch run manifests through the same runs-dir resolution
 * as scripts/dispatch-closeout-table.js (scripts/lib/dispatch-runs-manifests.js), `repo_identity` deduped by git-common-dir,
 * each pointed at its main worktree. Only manifests belonging to the current account count (manifest file uid ===
 * process.getuid(); the closeout table stays an all-accounts report). Only manifests started within the window count,
 * with `now` captured once and the window closed on both sides (cutoff <= started_epoch <= now, so a millisecond or
 * future epoch is never eligible). A candidate is kept only when `git --git-dir=<dir> rev-parse --git-common-dir`
 * confirms it is a real git common dir (a plain directory with a HEAD file is not). Repos already stamped within
 * 24 h are excluded BEFORE the cap applies, so fresh repos never starve the ones after them; the cwd repo is never
 * swept twice; at most 8 manifest repos per session. Each repo keeps its own 24 h stamp under its own
 * git-common-dir, so a repo stamped recently costs one stat, not one sweep.
 *
 *   - Throttle: `<git-common-dir>/autopilot-residue-auto.stamp`. The hook only reads its mtime; the detached runner
 *     (hooks/residue-auto-reap-lib.js `run`, started under `flock -n <git-common-dir>/autopilot-residue-auto.lock`) re-checks
 *     and writes it under the lock, so two sessions never run two sweeps.
 *   - After the sweep, needs_human_count > 0 appends ONE advisory to `<live>/advisories/<sid>.jsonl` (P7a bridge,
 *     hooks/_shared/advisory-sink.js) pointing at the Hygiene tab. The hook itself never injects context.
 *   - Skipped when: not a git repo; cwd inside a dispatch worktree (top-level `.autopilot-worktree` marker); the stamp is
 *     younger than 24 h; flock(1) is not on PATH (one stderr line).
 *   - Opt out (default-on convention): env AUTOPILOT_HOOK_RESIDUE_AUTO_REAP=0, ~/.autopilot/config.json
 *     {"hooks":{"residue-auto-reap":false}}, or {"residue":{"auto_reap":false}} / env AUTOPILOT_RESIDUE_AUTO_REAP=0.
 *   - Test seam: AUTOPILOT_RESIDUE_AUTO_SWEEP names the sweep script to run instead of the shipped one.
 *   - Fail-open: any problem is at most ONE stderr line, exit 0, no stdout.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const lib = require('./residue-auto-reap-lib.js');

const TAG = 'residue-auto-reap';

function readPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const value = raw.trim() ? JSON.parse(raw) : {};
    return value && typeof value === 'object' ? value : {};
  } catch (_error) {
    return {};
  }
}

function run(payload) {
  if (lib.disabled()) return;
  const cwd = path.resolve(typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd());
  const facts = lib.gitFacts(cwd);
  if (!facts) return; // not a git repo
  if (lib.insideDispatchWorktree(facts.toplevel)) return; // a dispatch worktree is a leaf, never the place to sweep from
  if (!lib.onPath('flock')) {
    process.stderr.write(`${TAG}: not run: flock(1) (util-linux) is not available on PATH\n`);
    return;
  }
  const sweep = process.env.AUTOPILOT_RESIDUE_AUTO_SWEEP || '';
  const sid = typeof payload.session_id === 'string' ? payload.session_id : '';
  const targets = [];
  if (!lib.stampFresh(facts.common)) targets.push({ common: facts.common, repo: lib.sweepRepo(facts), cwd: facts.toplevel });
  // Repos this seat dispatched into within the last 7 days: the updater seat's cwd is not the hangar repo,
  // so merged dispatch worktrees there would never be collected by the cwd-repo sweep alone. Same stamp
  // (one run per repo per 24 h, under each repo's own git-common-dir) and the same detached execution.
  try {
    for (const r of lib.dispatchedRepos({ excludeCommon: facts.common })) {
      if (lib.stampFresh(r.common)) continue;
      targets.push(r);
    }
  } catch (_error) {
    // manifest reading failed: the cwd repo above still gets its sweep, fail-open
  }
  for (const t of targets) {
    const { cmd, args } = lib.buildSpawn({ nodeBin: process.execPath, common: t.common, repo: t.repo, sid, sweep });
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', cwd: t.cwd || t.repo });
    child.on('error', () => { /* flock vanished between probe and spawn: nothing to do */ });
    child.unref();
  }
}

module.exports = { run };

if (require.main === module) {
  try {
    run(readPayload());
  } catch (error) {
    process.stderr.write(`${TAG}: ${error.message}\n`);
  }
  process.exit(0);
}
