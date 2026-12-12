#!/usr/bin/env node
'use strict';

// check-unmerged-ship.js - flag a branch that got a SHIP-AS-IS review verdict and still is not in the target branch.
//
// Why: two reviewed branches sat unmerged for hours waiting for a batch; nothing noticed (e2e PM order 01M7E183).
//
// usage: check-unmerged-ship.js [--repo <dir>] [--target <ref>] [--max-age <minutes>] [--window-days <n>]
//          [--review-ledger <dir>]... [--runs-dir <dir>] [--notify] [--json] [--now <iso>]
//   --repo          repository to check (default cwd); any worktree of it works
//   --target        branch a reviewed head must reach (default: derived — origin/<integration target> when
//                   that remote ref exists, else the integration target itself; see defaultTarget below)
//   --max-age       minutes after the verdict before an unmerged head is an alert
//                   (default config `unmerged_ship.max_age_minutes`, else 60)
//   --window-days   verdicts newer than this are looked at (default 7)
//   --review-ledger extra hetero-review-loop ledger root (repeatable; the roots `autopilot status events` finds are always read)
//   --runs-dir      dispatch run manifests (default scripts/lib/runtime-paths.js runsDir)
//   --notify        for each alert not yet notified for that head: print the alert line and, when the verdict carries a
//                   fleet task, mark that task blocked (`fleet task progress ... blocked --blocked-on`) (markBlocked below). Dedupe state lives in the live-state dir.
//   --json          print schema autopilot.unmerged-ship/1 on stdout
// exit: 0 nothing to alert, 1 at least one alert, 2 usage.
//
// Verdict sources (the existing records, no second store):
//   review     hetero-review-loop ledgers, read through src/status/events/sources/review.js: review.collected carries the
//              reviewed head and the fleet task, review.finalized carries the verdict and its time; joined on the event id.
//   dispatch   single-seat scripts/dispatch-review.sh runs: the run manifest carries verdict, head (repo HEAD when the run
//              started, with a --diff-file), repo_root, fleet_task and ended_at.
//
// Merged = scripts/lib/merged-status.js's isMerged: head is an ancestor of the target, OR every commit of head
// has a patch-equal commit in the target (`git cherry`), OR the net patch of head against its merge-base equals
// a single commit's patch in the target (a squash re-land). This file no longer spells the rule out.
// A head object missing from the repository is state `unknown`, never an alert.
//
// markBlocked runs `fleet task progress <id> blocked --blocked-on <owner address> "unmerged <branch> <sha12>"` through
// scripts/lib/fleet-task.js; the owner is this session's own address (FLEET_ADDRESS, else `fleet whoami --session $CLAUDE_CODE_SESSION_ID`). A failure
// (incl. blocked_on_invalid, or no owner address) is one stderr line and leaves the head un-deduped, so the next run retries.
// Node built-ins only.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const fleetTask = require('./lib/fleet-task.js');
const mergedStatus = require('./lib/merged-status.js');

const SCHEMA = 'autopilot.unmerged-ship/1';
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DEFAULT_MAX_AGE_MIN = 60;
const DEFAULT_WINDOW_DAYS = 7;

function usage(msg) {
  if (msg) process.stderr.write(`check-unmerged-ship: ${msg}\n`);
  process.stderr.write('usage: check-unmerged-ship.js [--repo dir] [--target ref] [--max-age minutes] [--window-days n] [--review-ledger dir]... [--runs-dir dir] [--notify] [--json] [--now iso]\n');
  process.exit(2);
}

// The default target is DERIVED, not spelled: scripts/lib/merged-status.js's integrationTarget (origin/HEAD's
// name, else local develop, else main, else develop). This script measures a reviewed head against the
// REMOTE-tracking branch when there is one, because a local develop can sit behind what was already pushed;
// that spelling is kept by prefixing the derived name with `origin/` only when the remote ref exists, and
// falling back to the derived name itself otherwise. An explicit --target is always taken literally.
function defaultTarget(repo) {
  const name = mergedStatus.integrationTarget(repo);
  if (!name) return 'origin/develop'; // not a git work tree: the old literal, which then reads as unknown
  return git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]).ok ? `origin/${name}` : name;
}

function parseArgs(argv) {
  const o = { repo: null, target: null, maxAge: null, windowDays: DEFAULT_WINDOW_DAYS, ledgers: [], runsDir: null, notify: false, json: false, now: null };
  const val = (i) => { if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) usage(`${argv[i]} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo') { o.repo = path.resolve(val(i)); i += 1; }
    else if (a === '--target') { o.target = val(i); i += 1; }
    else if (a === '--max-age') { o.maxAge = Number(val(i)); i += 1; if (!(o.maxAge >= 0)) usage('--max-age must be a number of minutes'); }
    else if (a === '--window-days') { o.windowDays = Number(val(i)); i += 1; if (!(o.windowDays > 0)) usage('--window-days must be positive'); }
    else if (a === '--review-ledger') { o.ledgers.push(path.resolve(val(i))); i += 1; }
    else if (a === '--runs-dir') { o.runsDir = path.resolve(val(i)); i += 1; }
    else if (a === '--now') { o.now = Date.parse(val(i)); i += 1; if (!Number.isFinite(o.now)) usage('--now must be an ISO instant'); }
    else if (a === '--notify') o.notify = true;
    else if (a === '--json') o.json = true;
    else usage(`unknown argument ${a}`);
  }
  o.repo = o.repo || process.cwd();
  o.target = o.target || defaultTarget(o.repo);
  return o;
}

function configMaxAge(env) {
  try {
    const { configPath } = require('./lib/config-path.js');
    const cfg = JSON.parse(fs.readFileSync(configPath({ env }), 'utf8'));
    const v = cfg && cfg.unmerged_ship && cfg.unmerged_ship.max_age_minutes;
    return typeof v === 'number' && v >= 0 ? v : null;
  } catch (_e) { return null; }
}

function git(repo, args, opts = {}) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024 * 1024, input: opts.input });
  return { ok: !r.error && r.status === 0, status: r.status, out: r.stdout || '' };
}

// ---- verdict sources ---------------------------------------------------------------------------------------------------

function fromReviewLedgers(project, o, nowMs, sinceMs) {
  const { read } = require('../src/status/events/sources/review.js');
  const ctx = { project, env: process.env, home: os.homedir(), now: nowMs, reviewLedgers: o.ledgers };
  const res = read(ctx, { sinceTs: sinceMs - 24 * 3600 * 1000, slackMs: 0, hints: {} });
  const collected = new Map();
  for (const e of res.events) if (e.kind === 'review.collected') collected.set(e.id.slice('review.collected:'.length), e);
  const out = [];
  for (const e of res.events) {
    if (e.kind !== 'review.finalized' || !e.data || e.data.verdict !== 'SHIP-AS-IS') continue;
    const at = Date.parse(e.ts);
    if (!(at >= sinceMs)) continue;
    const c = collected.get(e.id.slice('review.finalized:'.length));
    if (!c || !c.data || typeof c.data.head !== 'string') continue;
    out.push({ head: c.data.head, at, fleet_task: e.data.fleet_task || c.data.fleet_task || null, source: 'review' });
  }
  return out;
}

function fromManifests(project, o, sinceMs, env) {
  let dir = o.runsDir;
  if (!dir) { try { dir = require('./lib/runtime-paths.js').runsDir(env); } catch (_e) { return []; } }
  let names;
  try { names = fs.readdirSync(dir); } catch (_e) { return []; }
  const rootReal = project.root ? realOrSelf(project.root) : null;
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.manifest.json') || name.startsWith('panel-')) continue;
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch (_e) { continue; }
    if (!m || m.role !== 'reviewer' || m.verdict !== 'SHIP-AS-IS' || typeof m.head !== 'string') continue;
    const sameRepo = (m.repo_identity && m.repo_identity === project.repo_identity)
      || (rootReal && typeof m.repo_root === 'string' && realOrSelf(m.repo_root) === rootReal);
    if (!sameRepo) continue;
    const at = Number.isFinite(m.ended_epoch) ? m.ended_epoch * 1000 : Date.parse(m.ended_at);
    if (!(at >= sinceMs)) continue;
    out.push({ head: m.head, at, fleet_task: typeof m.fleet_task === 'string' && ULID_RE.test(m.fleet_task) ? m.fleet_task : null, source: 'dispatch' });
  }
  return out;
}

function realOrSelf(p) { try { return fs.realpathSync(p); } catch (_e) { return path.resolve(p); } }

// ---- merged? -----------------------------------------------------------------------------------------------------------

function branchOf(repo, head) {
  const r = git(repo, ['for-each-ref', '--points-at', head, '--format=%(refname:short)', 'refs/heads', 'refs/remotes']);
  const first = r.ok ? r.out.split('\n').find(Boolean) : '';
  return first || '(detached)';
}

// The merged/unmerged judgement is scripts/lib/merged-status.js's isMerged; this only maps its answer
// onto the three states this script reports. The old private spelling here differed from the library in
// one direction that mattered: a git failure inside its patch-id step read as 'unmerged' (an alert on
// something merely unverifiable). The library returns 'unknown' for that, which is the honest reading.
// -> 'merged' | 'unmerged' | 'unknown'
function mergeState(repo, head, target) {
  const r = mergedStatus.isMerged(repo, head, target);
  if (r.how === 'unknown') return 'unknown';
  return r.merged ? 'merged' : 'unmerged';
}

// ---- notify ------------------------------------------------------------------------------------------------------------

// The only fleet call. true when the task update went through.
function markBlocked({ task, note }) {
  const owner = fleetTask.ownerAddress();
  if (!owner) { process.stderr.write(`check-unmerged-ship: fleet task progress skipped for ${task}: own fleet address unknown\n`); return false; }
  const r = fleetTask.blocked(task, owner, note);
  if (!r.ok) process.stderr.write(`check-unmerged-ship: fleet task progress failed for ${task}: ${r.error}\n`);
  return r.ok;
}

function notifiedFile(repo, head) {
  const { resolveLiveDir } = require('./lib/live-state-dir.js');
  const dir = path.join(resolveLiveDir({ warn: () => {} }).base, 'unmerged-ship');
  fs.mkdirSync(dir, { recursive: true });
  const key = crypto.createHash('sha256').update(`${repo}\0${head}`).digest('hex').slice(0, 24);
  return path.join(dir, `notified-${key}`);
}

function isNotified(repo, head) {
  return fs.existsSync(notifiedFile(repo, head));
}

function recordNotice(repo, head) {
  fs.writeFileSync(notifiedFile(repo, head), `${new Date().toISOString()}\n`);
}

// ---- main --------------------------------------------------------------------------------------------------------------

function main() {
  const o = parseArgs(process.argv.slice(2));
  const nowMs = o.now !== null ? o.now : Date.now();
  const maxAge = o.maxAge !== null ? o.maxAge : (configMaxAge(process.env) ?? DEFAULT_MAX_AGE_MIN);
  const { resolveProject } = require('../src/status/events/index.js');
  const project = resolveProject({ cwd: o.repo, env: process.env });
  if (!project || !project.root) usage(`${o.repo} is not inside a git work tree`);
  const repo = project.root;
  const sinceMs = nowMs - o.windowDays * 24 * 3600 * 1000;

  const found = [...fromReviewLedgers(project, o, nowMs, sinceMs), ...fromManifests(project, o, sinceMs, process.env)];
  // one item per head: the earliest SHIP-AS-IS verdict counts (the wait began there)
  const byHead = new Map();
  for (const f of found.sort((a, b) => a.at - b.at)) {
    const prev = byHead.get(f.head);
    if (!prev) byHead.set(f.head, { ...f });
    else if (!prev.fleet_task && f.fleet_task) prev.fleet_task = f.fleet_task;
  }
  const items = [];
  for (const f of byHead.values()) {
    items.push({
      repo, head: f.head, verdict_at: new Date(f.at).toISOString(), age_min: Math.max(0, Math.floor((nowMs - f.at) / 60000)),
      fleet_task: f.fleet_task, source: f.source, state: mergeState(repo, f.head, o.target),
    });
  }
  items.sort((a, b) => a.verdict_at.localeCompare(b.verdict_at));
  const alerts = items.filter((i) => i.state === 'unmerged' && i.age_min > maxAge);
  const line = (i) => `unmerged-ship: ${i.head.slice(0, 12)} reviewed SHIP-AS-IS ${i.age_min}m ago, not in ${o.target} (${path.basename(repo)}${i.fleet_task ? `, task ${i.fleet_task}` : ''}) - merge it now, do not hold it for a batch`;

  if (o.notify) {
    for (const i of alerts) {
      if (isNotified(repo, i.head)) continue;
      if (i.fleet_task && !markBlocked({ task: i.fleet_task, note: `unmerged ${branchOf(repo, i.head)} ${i.head.slice(0, 12)}` })) continue;
      recordNotice(repo, i.head);
      (o.json ? process.stderr : process.stdout).write(`${line(i)}\n`);
    }
  } else if (!o.json) {
    for (const i of alerts) process.stdout.write(`${line(i)}\n`);
  }
  if (o.json) process.stdout.write(`${JSON.stringify({ schema: SCHEMA, target: o.target, max_age_min: maxAge, items })}\n`);
  process.exit(alerts.length > 0 ? 1 : 0);
}

main();
