#!/usr/bin/env node
/**
 * residue-auto-reap — SessionStart startup|resume|clear|compact (hook Tier A default-on; residue auto-reap R3, 3.0.0-alpha.3).
 *
 * When automatic reaping is opted in (residue.auto_reap=true or AUTOPILOT_RESIDUE_AUTO_REAP=1; default false),
 * starts the canonical automatic reaper, `scripts/repo-residue-sweep.js reap --auto --yes --repo <repo>`, DETACHED and
 * without waiting, at most once per repo per 24 h, then returns at once: budget < 50 ms (one git process + a few
 * stats). When disabled it starts no sweep and writes no stamp; the previous round's needs-human reminder still injects. The sweep only removes what the contract allows (missing-dir worktrees, lease-expired
 * or integrated clean marker worktrees, long-idle archived dispatch branches); everything else is listed for the owner.
 * The hook's own stdout is at most ONE injection line: when the previous round left needs_human items it names the
 * repo, the count, the scan command and the repo-hygiene skill (see Injection below).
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
 *     hooks/_shared/advisory-sink.js) pointing at the Hygiene tab.
 *   - Injection (Fleet-Task 01MA45CWV6YNMVG0D1305XGGGF): when the LAST round's result file
 *     (`<git-common-dir>/autopilot-residue-auto.json`, previous round — this round's detached sweep cannot finish
 *     inside the fast budget) carries needs_human_count > 0, the hook injects ONE additionalContext line naming the
 *     repo, the count, the remediation command (`repo-residue-sweep.js scan`) and the repo-hygiene skill (see Injection
 *     below), and starts ONE detached, unref'd child (`node residue-auto-reap.js --needs-human-ticket ...`) that opens
 *     the deduplicated fleet ticket per repo through scripts/lib/fleet-task.js's binary resolution (`fleet tasks
 *     --mine --json` / `fleet task open`, marker `<common>/residue-needs-human-ticket.json`); the SessionStart process
 *     itself NEVER waits on fleet (must-fix 1, 01MA45CWV6YNMVG0D1305XGGGF). fleet unavailable is silent. Opt out with
 *     env AUTOPILOT_RESIDUE_REAP_TICKET=0 (ticket only; the injection stays).
 *   - Skipped when: not a git repo; cwd inside a dispatch worktree (top-level `.autopilot-worktree` marker); the stamp is
 *     younger than 24 h; flock(1) is not on PATH (one stderr line).
 *   - Opt in (default off): ~/.autopilot/config.json {"residue":{"auto_reap":true}} or env AUTOPILOT_RESIDUE_AUTO_REAP=1.
 *     The hook-specific opt-outs env AUTOPILOT_HOOK_RESIDUE_AUTO_REAP=0 and {"hooks":{"residue-auto-reap":false}} also
 *     keep the sweep off; disabling (either knob or residue.auto_reap=false / unset) never suppresses the needs-human
 *     injection and starts no sweep, lock or stamp.
 *   - Test seam: AUTOPILOT_RESIDUE_AUTO_SWEEP names the sweep script to run instead of the shipped one.
 *   - Fail-open: any problem is at most ONE stderr line, exit 0; stdout carries at most the one injection JSON.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const lib = require('./residue-auto-reap-lib.js');
const { additionalContextJson } = require('./_shared/hook-output.js');

const TAG = 'residue-auto-reap';
// Detached needs-human ticket child: the hook itself never waits on fleet (Fleet-Task 01MA45CWV6YNMVG0D1305XGGGF).
const TICKET_MODE = '--needs-human-ticket';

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
  // Detached ticket child (started by needsHumanNotice below): does the fleet work HERE, off the SessionStart budget.
  if (process.argv[2] === TICKET_MODE) {
    runTicketChild();
    return;
  }
  const cwd = path.resolve(typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd());
  const facts = lib.gitFacts(cwd);
  if (!facts) return; // not a git repo
  if (lib.insideDispatchWorktree(facts.toplevel)) return; // a dispatch worktree is a leaf, never the place to sweep from
  // Injection + detached ticket child first: they read the PREVIOUS round's result and must happen even when this
  // round's sweep is throttled, flock(1) is missing, or automatic reaping is disabled. One repo (the cwd repo) per
  // session; fail-open everywhere.
  try {
    needsHumanNotice(facts);
  } catch (_error) {
    // the notice is best-effort: the sweep below still runs
  }
  if (lib.disabled()) return; // disabled: no background sweep, lock or stamp (the reminder above stays)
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

// ONE additionalContext line + ONE detached fleet-ticket child when the previous round's result carries
// needs_human_count > 0. The hook process itself only reads the local result file and writes the ONE injection
// line, then spawns `node <this file> --needs-human-ticket ...` DETACHED and unref'd: the fleet work (open-task
// check + task open, 3 s caps each) happens in the child and NEVER blocks SessionStart (must-fix 1, Fleet-Task
// 01MA45CWV6YNMVG0D1305XGGGF). The child dedupes per repo through the O_EXCL claim file under the repo's
// git-common-dir; every fleet failure is silent. AUTOPILOT_RESIDUE_REAP_TICKET=0 turns the ticket off, the
// injection stays.
function needsHumanNotice(facts) {
  const result = lib.lastResult(facts.common);
  if (!result) return;
  const repo = lib.sweepRepo(facts);
  process.stdout.write(`${additionalContextJson('SessionStart', lib.injectionText(repo, result))}\n`);
  if (isOff(process.env.AUTOPILOT_RESIDUE_REAP_TICKET)) return;
  if (lib.disabled()) return; // disabled: the reminder stays, but no background ticket child starts
  try {
    spawnTicketChild({ repo, common: facts.common, count: result.needs_human_count });
  } catch (_error) {
    // the ticket child is best-effort: the injection already went out
  }
}

// Detached, unref'd child: `node <this file> --needs-human-ticket --repo <repo> --common <common> --count <n>`.
// stdio is fully ignored (the child must never write into the SessionStart pipe), and the hook does not wait:
// unref() lets the hook exit while the child runs. The child inherits the hook's env (default), so it reads
// the same AUTOPILOT_* configuration; FLEET_BIN resolves inside lib.fleetTaskBin.
function spawnTicketChild({ repo, common, count }) {
  const args = [__filename, TICKET_MODE, '--repo', repo, '--common', common, '--count', String(count)];
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', cwd: repo });
  child.on('error', () => { /* the ticket is best-effort: nothing to do when the child cannot start */ });
  child.unref();
}

// The detached ticket child's body: opens (or dedupes away) the ONE fleet ticket for the repo named in argv.
// The result file is NOT re-read (the count comes in argv); `disabled()` is re-checked here so the knob still
// wins when the child runs. Exits with the process so a lingering fleet child cannot hold the parent pipe.
function runTicketChild() {
  const argv = process.argv.slice(3);
  const repo = lib.argValue(argv, '--repo');
  const common = lib.argValue(argv, '--common');
  const count = Number(lib.argValue(argv, '--count'));
  if (!repo || !common || !Number.isInteger(count) || count <= 0) return;
  if (lib.disabled()) return;
  lib.openNeedsHumanTicket({ repo, common, count });
}

function isOff(v) {
  if (v === false || v === 0) return true;
  return typeof v === 'string' && ['0', 'false', 'off', 'no'].includes(v.trim().toLowerCase());
}

module.exports = { run };

if (require.main === module) {
  try {
    run(readPayload());
  } catch (error) {
    process.stderr.write(`${TAG}: ${error.message}\n`);
  }
  // exit explicitly (both modes): the detached ticket child holds no pipe the SessionStart waits on, and
  // no lingering spawnSync'd fleet child should keep anything alive
  process.exit(0);
}
