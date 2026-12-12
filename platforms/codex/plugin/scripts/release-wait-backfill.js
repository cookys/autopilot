#!/usr/bin/env node
'use strict';
/**
 * release-wait-backfill.js — read-only listing of this seat's older tickets that carry
 * merge evidence but were never parked on the standing release wait, and (with --apply)
 * the backfill itself: park each candidate on release:<component>@<merge-sha12>.
 *
 * Usage:
 *   node scripts/release-wait-backfill.js --seat <ns/courier/member 或 courier/member> \
 *     --repo <path> [--repo <path> ...] [--integration-ref origin/develop] [--live-ref HEAD] [--apply] [--json]
 *
 * Why: land-branch parks the ticket on the fleet's release wait right after a landed
 * merge push. Tickets merged before that change have merge evidence (a merge commit on
 * --integration-ref whose message carries `Fleet-Task: <id>`) but no wait. This script
 * lists them per ticket and, with --apply, attaches the wait the assignee should have.
 *
 * Read path (default): `fleet tasks --assignee <seat> --json --envelope` (fleet binary:
 * $FLEET_BIN, else `fleet`); stdout may carry warning lines, so the JSON document is
 * sliced from the first `{` to the last `}`. This script reads fleet and git only;
 * --apply is the only write path, and it writes only the caller's own tickets (fleet
 * allows the assignee alone to change a waiting state, so anyone else's progress call
 * fails on the fleet side and the row records applied:false).
 *
 * Per ticket, first match wins:
 *   a. state done | cancelled | failed | result_reported      -> skip handed_in
 *   b. waiting_on.raw starts with "release:"                   -> skip already_release_wait
 *   b2. waiting_on.raw is any other non-empty typed wait          -> skip other_wait
 *   c. any comment text contains 讀回 or readback (case-ins)   -> skip has_readback_comment
 *   (after d) merge commit already an ancestor of --live-ref (default HEAD of the --repo
 *      checkout, i.e. its pinned live sha)                     -> skip already_live
 *      (a release wait would have nothing to wait for: hand the ticket in with its own
 *      done_when readback instead)
 *   d. no merge commit on --integration-ref (any --repo, first
 *      hit wins) carrying `Fleet-Task: <task_id>`              -> skip no_merge_evidence
 *   e. otherwise                                               -> candidate
 *      component = the found repo's `git remote get-url origin` last segment after
 *      stripping trailing slashes and `.git` (dir name when there is no remote);
 *      release = release:<component>@<first 12 chars of the merge sha>.
 *
 * Output: default one tab-separated line per ticket — task_id, action (candidate|skip),
 * release or reason — then `summary candidates=<n> skipped=<n>` plus per-reason counts.
 * --json prints exactly one JSON object:
 *   {seat, rows:[{task_id, action, release?, reason?, repo?}], summary:{candidates, skipped, by_reason:{...}}}
 *
 * --apply: candidates only, each via
 *   fleet task progress <id> waiting --waiting-on <release> release-wait-backfill: merged earlier, awaiting rollout readback
 *   (timeout 8000). Each row gains applied:true|false (false adds error = first stderr
 *   line); summary gains applied and apply_failed counts.
 *
 * Exit: 0 = listing, or --apply with every candidate applied or no candidates at all.
 *   1 = at least one --apply candidate failed.
 *   2 = usage error (missing --seat, no --repo, unknown argument, ...).
 *   3 = fleet envelope unreadable, or its complete flag is not true.
 * Node >= 20.10, built-ins only.
 */

const path = require('path');
const { spawnSync } = require('child_process');

const FLEET_TIMEOUT_MS = 15000;
const APPLY_TIMEOUT_MS = 8000;
const GIT_TIMEOUT_MS = 15000;
const APPLIED_NOTE = 'release-wait-backfill: merged earlier, awaiting rollout readback';
const HANDOFF_STATES = new Set(['done', 'cancelled', 'failed', 'result_reported']);

function fail(msg, code) {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = {
    seat: null,
    repos: [],
    integrationRef: 'origin/develop',
    liveRef: 'HEAD',
    apply: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--seat') {
      opts.seat = argv[++i] || null;
    } else if (arg === '--repo') {
      const repo = argv[++i] || null;
      if (repo) opts.repos.push(repo);
    } else if (arg === '--integration-ref') {
      opts.integrationRef = argv[++i] || null;
    } else if (arg === '--live-ref') {
      opts.liveRef = argv[++i] || null;
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      fail(`unknown argument: ${arg}`, 2);
    }
  }
  if (!opts.seat) fail('--seat is required', 2);
  if (opts.repos.length === 0) fail('at least one --repo is required', 2);
  return opts;
}

// Slice the JSON document out of a possibly warning-decorated stdout:
// first `{` through the last `}`.
function sliceJson(stdout) {
  const s = String(stdout == null ? '' : stdout);
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

function readTasks(fleetBin, seat) {
  const result = spawnSync(fleetBin, ['tasks', '--assignee', seat, '--json', '--envelope'], {
    encoding: 'utf8', timeout: FLEET_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, // busy seats list hundreds of tickets (> 1 MiB default)
  });
  if (result.error) fail(`fleet tasks failed: ${result.error.message}`, 3);
  if (result.status !== 0) fail(`fleet tasks exited ${result.status}`, 3);
  const doc = sliceJson(result.stdout);
  if (!doc) fail('fleet tasks output is not readable JSON', 3);
  if (doc.envelope && doc.envelope.complete !== true) {
    fail('fleet envelope incomplete: ticket list is not complete', 3);
  }
  return Array.isArray(doc.tasks) ? doc.tasks : [];
}

// Repo name from the remote URL: strip every trailing slash, then one trailing
// `.git`, then take the last segment after `/` or `:`.
function componentFromRemote(url) {
  const s = String(url == null ? '' : url).trim().replace(/[\\/]+$/, '').replace(/\.git$/, '');
  const slash = s.lastIndexOf('/');
  const colon = s.lastIndexOf(':');
  const cut = Math.max(slash, colon);
  const name = cut >= 0 ? s.slice(cut + 1) : s;
  return name || null;
}

// True when the merge commit is already contained in the repo's live version (--live-ref,
// default HEAD of the --repo checkout, which for a live checkout is the pinned sha).
function isLive(repo, liveRef, sha) {
  const r = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', sha, liveRef], { stdio: 'ignore', timeout: 30000 });
  return r.status === 0;
}

function findMerge(repo, integrationRef, taskId) {
  const result = spawnSync(
    'git', ['-C', repo, 'log', integrationRef, '--merges', '--format=%H', '--grep', `Fleet-Task: ${taskId}`, '-n', '1'],
    { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (result.error || result.status !== 0) return null;
  const sha = String(result.stdout).trim().split('\n')[0].trim();
  return sha || null;
}

function remoteComponent(repo) {
  const result = spawnSync('git', ['-C', repo, 'remote', 'get-url', 'origin'], {
    encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!result.error && result.status === 0) {
    const component = componentFromRemote(result.stdout);
    if (component) return component;
  }
  return path.basename(path.resolve(repo));
}

function hasReadbackComment(task) {
  const comments = Array.isArray(task.comments) ? task.comments : [];
  return comments.some((c) => c && typeof c === 'object'
    && /讀回|readback/i.test(String(c.text == null ? '' : c.text)));
}

function waitingRaw(task) {
  const w = task.waiting_on;
  if (w && typeof w === 'object') return String(w.raw == null ? '' : w.raw);
  if (typeof w === 'string') return w;
  return '';
}

function classify(tasks, opts) {
  const rows = [];
  for (const task of tasks) {
    const taskId = task && task.task_id != null ? String(task.task_id) : null; // fleet tasks rows carry task_id
    if (!taskId) continue; // not a row this script can act on
    const row = { task_id: taskId, action: 'skip' };
    if (HANDOFF_STATES.has(task.state)) {
      row.reason = 'handed_in';
    } else if (waitingRaw(task).startsWith('release:')) {
      row.reason = 'already_release_wait';
    } else if (waitingRaw(task) !== '') {
      row.reason = 'other_wait'; // a typed wait the assignee set; --apply would overwrite it
    } else if (hasReadbackComment(task)) {
      row.reason = 'has_readback_comment';
    } else {
      let sha = null;
      let repo = null;
      for (const r of opts.repos) {
        const hit = findMerge(r, opts.integrationRef, taskId);
        if (hit) {
          sha = hit;
          repo = r;
          break;
        }
      }
      if (!sha) {
        row.reason = 'no_merge_evidence';
      } else if (opts.liveRef && isLive(repo, opts.liveRef, sha)) {
        row.reason = 'already_live'; // nothing to wait for: hand it in with its own done_when readback
        row.merge = sha.slice(0, 12);
      } else {
        const component = remoteComponent(repo);
        row.action = 'candidate';
        row.release = `release:${component}@${sha.slice(0, 12)}`;
        row.repo = repo;
      }
    }
    rows.push(row);
  }
  return rows;
}

function summarize(rows) {
  const summary = { candidates: 0, skipped: 0, by_reason: {} };
  for (const row of rows) {
    if (row.action === 'candidate') {
      summary.candidates += 1;
    } else {
      summary.skipped += 1;
      if (row.reason) summary.by_reason[row.reason] = (summary.by_reason[row.reason] || 0) + 1;
    }
  }
  return summary;
}

function applyWaits(fleetBin, rows) {
  let applied = 0;
  let applyFailed = 0;
  for (const row of rows) {
    if (row.action !== 'candidate') continue;
    const result = spawnSync(
      fleetBin,
      ['task', 'progress', row.task_id, 'waiting', '--waiting-on', row.release, APPLIED_NOTE],
      { encoding: 'utf8', timeout: APPLY_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (!result.error && result.status === 0) {
      row.applied = true;
      applied += 1;
    } else {
      const detail = result.error
        ? result.error.message
        : String(result.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean)[0]
          || `exit ${result.status}`;
      row.applied = false;
      row.error = detail;
      applyFailed += 1;
    }
  }
  return { applied, applyFailed };
}

function printText(rows, summary) {
  const lines = [];
  for (const row of rows) {
    const third = row.action === 'candidate' ? row.release : row.reason;
    lines.push([row.task_id, row.action, third == null ? '' : third].join('\t'));
  }
  const parts = [`summary candidates=${summary.candidates} skipped=${summary.skipped}`];
  for (const reason of Object.keys(summary.by_reason).sort()) {
    parts.push(`${reason}=${summary.by_reason[reason]}`);
  }
  lines.push(parts.join(' '));
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fleetBin = process.env.FLEET_BIN || 'fleet';
  const tasks = readTasks(fleetBin, opts.seat);
  const rows = classify(tasks, opts);
  const summary = summarize(rows);
  if (opts.apply) {
    const { applied, applyFailed } = applyWaits(fleetBin, rows);
    summary.applied = applied;
    summary.apply_failed = applyFailed;
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ seat: opts.seat, rows, summary })}\n`);
    } else {
      printText(rows, summary);
    }
    process.exit(applyFailed > 0 ? 1 : 0);
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ seat: opts.seat, rows, summary })}\n`);
  } else {
    printText(rows, summary);
  }
  process.exit(0);
}

main();