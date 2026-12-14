#!/usr/bin/env node
'use strict';
/**
 * convergence-metrics.js — four convergence metrics over the last N days (default 7).
 * Fleet task 01M9TXR4T0EH33EPVGK33M28EM (conv-Q3FIX4 campaign). Node >= 20.10, built-ins only.
 *
 * Usage:
 *   node scripts/convergence-metrics.js [--days N] [--runs-dir DIR] [--repo DIR] [--seat SEAT]
 *                                        [--tasks-json FILE] [--json] [--reconcile-bin PATH]
 *
 * Sources (all read-only; unreadable fields are skipped and counted in `skipped`):
 *   1. review_rounds_p90 — review rounds per ticket, grouped by Fleet-Task id (26-char ULID).
 *      Per ticket the round count is the MAX of:
 *        (a) distinct `head` sha values across review-*.manifest.json manifests whose
 *            `fleet_task` equals the ticket id (a repeated review of the same head is one round);
 *        (b) review-family steps (step starts with "review", status not "skipped") across
 *            dispatch-ticket-<id>.json files in the runs dir;
 *        (c) `git log --grep 'Fleet-Task: <id>'` commits in --repo: each merge commit plus each
 *            `[m6] conv-*` receipt commit counts as one round.
 *      The 90th percentile uses nearest-rank: ceil(0.9 * n).
 *   2. no_output_rate — over hetero-*.manifest.json files in the runs dir whose
 *      `fleet_readonly !== true` and `started_epoch` falls in the window: the share that are
 *      `final_status=no_op` or (a status other than `committed` AND `commit` null). The manifest
 *      field is `final_status` (the rail's result JSON calls it `status`; both are read).
 *      Manifests without `started_epoch` fall back to file mtime. `fleet_readonly` runs are
 *      excluded (readback: no_op is the normal result there, same rule as lib/dispatch-strike.js).
 *      A run that produced a commit but failed verification (verify_failed, dirty, ...) is NOT
 *      no-output: it has output.
 *   3. revert_reopen — merge commits in --repo whose subject starts with `Revert` (the git
 *      revert rail writes `Revert "Merge ..."` / `Revert ...`) plus reopen records read from
 *      --tasks-json. The file may be a JSON array of task rows or an object with a `tasks`
 *      array; a row counts as reopened when `reopened === true`, `reopen_count` is a positive
 *      integer, or `reopen_events` is a non-empty array. Without --tasks-json only the git leg
 *      is counted (reopen: undefined, not 0).
 *   4. handin_ready — `node scripts/ticket-reconcile.js --seat <seat> --json [--repo <repo>]
 *      [--live-ref <ref>]`: rows whose rule is not R5 and whose state is `result_reported`
 *      (merged and handed in = ready to hand in). The reconcile script has no explicit
 *      "ready" field; this definition is printed in `definitions.handin_ready`. Requires --seat;
 *      when reconcile fails (unreadable fleet) the metric is null and skipped.reconcile is set.
 *
 * --runs-dir resolution: --runs-dir flag, else $AUTOPILOT_DISPATCH_RUNS_DIR, else
 *   /fast/seats-twgame/tmp/autopilot-dispatch-runs, else lib/runtime-paths.js runsDir().
 * --repo resolution: --repo flag, else cwd. --seat has no default; metric 4 is null without it.
 *
 * Output (default): a table with one row per metric: name, value, n, skipped.
 *   --json prints exactly one object:
 *   { window_days, review_rounds_p90, no_output_rate, revert_reopen, handin_ready,
 *     n: { review_rounds_tickets, no_output_runs, revert_reopens, handin_rows },
 *     skipped: { review_manifests, dispatch_tickets, git_log, hetero_manifests, tasks_json, reconcile },
 *     definitions: { review_rounds_p90, no_output_rate, revert_reopen, handin_ready } }
 *   Values are null when their input is unreadable or absent (never a silent 0).
 *
 * Exit: 0 = computed (some metrics may be null); 2 = usage.
 *
 * Mirror: platforms/codex/plugin/scripts/convergence-metrics.js (sync-codex-plugin-skills.sh).
 * Test: scripts/convergence-metrics.test.js.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TASK_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DAY_MS = 86400e3;
const GIT_TIMEOUT_MS = 30000;
const RECONCILE_TIMEOUT_MS = 120000;
const DEFAULT_RUNS_DIR_FALLBACK = '/fast/seats-twgame/tmp/autopilot-dispatch-runs';

const DEFINITIONS = {
  review_rounds_p90: 'per-ticket review rounds = max(distinct review-manifest head shas with a parsed verdict (SHIP-AS-IS / FIX-THEN-SHIP; no_verdict runs did not reach a verdict and never consumed a round), non-skipped review-family steps in the dispatch-ticket-<id>.json job file, git merge commits carrying Fleet-Task: <id>); p90 = nearest-rank ceil(0.9*n)',
  no_output_rate: 'share of non-fleet_readonly hetero run manifests in the window whose status is no_op or (status != committed AND commit is null)',
  revert_reopen: 'commits in --repo whose subject starts with Revert (git revert writes single-parent commits, including Revert "Merge ..."), plus reopen records in --tasks-json (reopened===true, reopen_count>0, or non-empty reopen_events); without --tasks-json only the git leg counts',
  handin_ready: 'ticket-reconcile rows with rule != R5 and state == result_reported (merged and handed in = ready to hand in; reconcile has no explicit ready field, so merged-and-live-class rows are counted and the definition is printed)',
};

function usage() {
  process.stderr.write(
    'usage: convergence-metrics.js [--days N] [--runs-dir DIR] [--repo DIR] [--seat SEAT]\n' +
    '                              [--tasks-json FILE] [--json] [--reconcile-bin PATH]\n'
  );
}

function fail(msg, code) {
  process.stderr.write(`convergence-metrics: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = {
    days: 7, runsDir: null, repo: null, seat: null, tasksJson: null,
    json: false, reconcileBin: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--days') {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v <= 0) fail('--days requires a positive number', 2);
      opts.days = v;
    } else if (arg === '--runs-dir') {
      opts.runsDir = argv[++i] || null;
    } else if (arg === '--repo') {
      opts.repo = argv[++i] || null;
    } else if (arg === '--seat') {
      opts.seat = argv[++i] || null;
    } else if (arg === '--tasks-json') {
      opts.tasksJson = argv[++i] || null;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--reconcile-bin') {
      opts.reconcileBin = argv[++i] || null;
    } else if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    } else {
      fail(`unknown argument: ${arg}`, 2);
    }
  }
  return opts;
}

function resolveRunsDir(opts, env) {
  if (opts.runsDir) return opts.runsDir;
  if (env.AUTOPILOT_DISPATCH_RUNS_DIR) return env.AUTOPILOT_DISPATCH_RUNS_DIR;
  try {
    if (fs.existsSync(DEFAULT_RUNS_DIR_FALLBACK)) return DEFAULT_RUNS_DIR_FALLBACK;
  } catch { /* fall through */ }
  try {
    // eslint-disable-next-line global-require
    const { runsDir } = require('./lib/runtime-paths.js');
    return runsDir(env);
  } catch {
    return null;
  }
}

function readJsonFile(file) {
  try {
    return { ok: true, doc: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return null;
  }
}

// ---- metric 1: review rounds p90 ---------------------------------------------------------

function collectReviewRounds(runsDir, repo, cutoffMs, skipped) {
  // per-ticket -> { heads:Set, ticketSteps:number, gitCommits:number }
  const perTicket = new Map();
  const bump = (id) => {
    if (!perTicket.has(id)) perTicket.set(id, { heads: new Set(), ticketSteps: 0, gitCommits: 0 });
    return perTicket.get(id);
  };

  const names = listDir(runsDir);
  if (names === null) {
    skipped.review_manifests += 1;
    skipped.dispatch_tickets += 1;
  } else {
    // (a) review-*.manifest.json with fleet_task attribution
    for (const n of names) {
      if (!/^review-.*\.manifest\.json$/.test(n)) continue;
      let m;
      try {
        m = JSON.parse(fs.readFileSync(path.join(runsDir, n), 'utf8'));
      } catch {
        skipped.review_manifests += 1;
        continue;
      }
      const st = fs.statSync(path.join(runsDir, n));
      const started = Date.parse(m.started_at || '');
      const when = Number.isFinite(started) ? started : st.mtimeMs;
      if (when < cutoffMs) continue;
      if (!m.fleet_task || !TASK_ID_RE.test(String(m.fleet_task))) {
        skipped.review_manifests += 1;
        continue;
      }
      const row = bump(String(m.fleet_task));
      // A round counts only when the review REACHED a verdict: final_status no_verdict /
      // precondition_failed / aborted runs never judged the head, and counting their heads would
      // inflate the round count (the same head re-reviewed after a lost run is one round).
      if (!m.head) {
        skipped.review_manifests += 1;
      } else if (m.final_status === 'reviewed' && (m.verdict === 'SHIP-AS-IS' || m.verdict === 'FIX-THEN-SHIP')) {
        row.heads.add(String(m.head));
      } else {
        skipped.review_manifests += 1;
      }
    }
    // (b) dispatch-ticket-<id>.json review-family steps. The canonical file is the CURRENT job
    // state; .prev.<epoch> files are archived earlier invocations of the same ticket-run, which
    // the dispatch-ticket rail refuses to overwrite in place. Count the canonical file when it
    // parses; only when it is unreadable/stepless fall back to the .prev.* archives (max across
    // them), so one broken file never zeroes the ticket and archives never double-count.
    const ticketFiles = new Map(); // id -> { canonical: {file, r} | null, prevs: [{file, r}] }
    for (const n of names) {
      const canonical = /^dispatch-ticket-([0-9A-HJKMNP-TV-Z]{26})\.json$/.exec(n);
      const archived = /^dispatch-ticket-([0-9A-HJKMNP-TV-Z]{26})\.json\.prev\.\d+$/.exec(n);
      if (!canonical && !archived) continue;
      const id = (canonical || archived)[1];
      if (!ticketFiles.has(id)) ticketFiles.set(id, { canonical: null, prevs: [] });
      const entry = ticketFiles.get(id);
      const rec = { file: path.join(runsDir, n), r: readJsonFile(path.join(runsDir, n)) };
      if (canonical) entry.canonical = rec;
      else entry.prevs.push(rec);
    }
    const reviewStepsOf = (doc) => {
      let steps = 0;
      for (const s of doc.steps) {
        if (!s || typeof s !== 'object') { skipped.dispatch_tickets += 1; continue; }
        const step = String(s.step == null ? '' : s.step);
        if (!/^review/.test(step)) continue;
        if (String(s.status == null ? '' : s.status) === 'skipped') continue;
        steps += 1;
      }
      return steps;
    };
    for (const [id, entry] of ticketFiles) {
      const usable = entry.canonical && entry.canonical.r.ok && Array.isArray(entry.canonical.r.doc.steps)
        ? [entry.canonical]
        : entry.prevs.filter((p) => p.r.ok && Array.isArray(p.r.doc.steps));
      if (!usable.length) {
        skipped.dispatch_tickets += 1;
        continue;
      }
      let best = 0;
      let newest = null;
      for (const rec of usable) {
        best = Math.max(best, reviewStepsOf(rec.r.doc));
        for (const s of rec.r.doc.steps) {
          const t = s && typeof s === 'object' ? Date.parse(String(s.started_at || '')) : NaN;
          if (!Number.isFinite(t)) continue;
          if (newest === null || t > newest) newest = t;
        }
        if (newest === null) {
          try {
            const mt = fs.statSync(rec.file).mtimeMs;
            if (newest === null || mt > newest) newest = mt;
          } catch { /* leave newest as-is */ }
        }
      }
      if (newest !== null && newest < cutoffMs) continue;
      bump(id).ticketSteps = Math.max(bump(id).ticketSteps, best);
    }
  }

  // (c) git log: MERGE commits carrying `Fleet-Task: <id>`. An [m6] conv-* receipt commit is
  // single-parent and follows the merge of the same ticket, so counting it too would double-count
  // the ticket's landing; the merge alone is the round boundary the task names.
  const gitRows = gitCommitsForTickets(repo, cutoffMs, skipped);
  for (const { id, isMerge } of gitRows) {
    if (!isMerge) continue;
    bump(id).gitCommits += 1;
  }

  return perTicket;
}

function gitCommitsForTickets(repo, cutoffMs, skipped) {
  if (!repo) return [];
  let result;
  try {
    // One walk of every commit since the cutoff; the exact trailer line must carry the id
    // (a --grep hit alone is not evidence, same rule as ticket-reconcile.js findMerge).
    result = spawnSync('git', [
      '-C', repo, 'log', '--all', '--format=%H%x00%P%x00%ct%x00%B%x1e',
      `--since=${new Date(cutoffMs).toISOString()}`,
    ], {
      encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
      // A week of full commit bodies exceeds spawnSync's 1 MiB default (ENOBUFS on a busy repo).
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    skipped.git_log += 1;
    return [];
  }
  if (!result || result.error || result.status !== 0) {
    skipped.git_log += 1;
    return [];
  }
  const rows = [];
  const records = String(result.stdout).split('\x1e');
  for (const rec of records) {
    const trimmed = rec.replace(/^\n+/, '');
    if (!trimmed) continue;
    const [sha, parents, ct, body] = trimmed.split('\x00');
    if (!sha || !body) continue;
    const subject = body.split('\n')[0].trim();
    const idLine = body.split('\n').map((l) => l.trim()).find((l) => /^Fleet-Task: [0-9A-HJKMNP-TV-Z]{26}$/.test(l));
    if (!idLine) continue;
    rows.push({
      sha: sha.trim(),
      id: idLine.slice('Fleet-Task: '.length),
      ct: Number(ct),
      isMerge: String(parents).trim().split(/\s+/).length > 1,
      isReceipt: /^\[m6\] conv-/.test(subject),
      subject,
    });
  }
  return rows;
}

function p90NearestRank(sorted) {
  if (!sorted.length) return null;
  const rank = Math.ceil(0.9 * sorted.length);
  return sorted[Math.min(rank, sorted.length) - 1];
}

// ---- metric 2: no-output rate --------------------------------------------------------------

function noOutputRate(runsDir, cutoffMs, skipped) {
  const names = listDir(runsDir);
  if (names === null) {
    skipped.hetero_manifests += 1;
    return { rate: null, n: 0 };
  }
  let total = 0;
  let noOutput = 0;
  for (const n of names) {
    if (!/^hetero-.*\.manifest\.json$/.test(n)) continue;
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(runsDir, n), 'utf8'));
    } catch {
      skipped.hetero_manifests += 1;
      continue;
    }
    if (m && m.fleet_readonly === true) continue; // readback: no_op is normal (lib/dispatch-strike.js rule)
    let when = Number.isFinite(m && m.started_epoch) ? m.started_epoch * 1000 : null;
    if (when === null) {
      try {
        when = fs.statSync(path.join(runsDir, n)).mtimeMs;
      } catch {
        skipped.hetero_manifests += 1;
        continue;
      }
    }
    if (when < cutoffMs) continue;
    total += 1;
    const status = String((m && m.status) || (m && m.final_status) || '');
    const commit = (m && m.commit) || null;
    if (status === 'no_op') noOutput += 1;
    else if (status !== 'committed' && commit === null) noOutput += 1;
  }
  return { rate: total === 0 ? null : noOutput / total, n: total, noOutput };
}

// ---- metric 3: revert + reopen --------------------------------------------------------------

function revertCount(repo, cutoffMs, skipped) {
  if (!repo) return null;
  let result;
  try {
    // `git revert` writes SINGLE-PARENT commits (`Revert "Merge ..."` included — the revert of a
    // merge is itself one commit), so --merges would find zero. Subject-prefix match on all
    // commits in the window.
    result = spawnSync('git', [
      '-C', repo, 'log', '--all', '--format=%s', `--since=${new Date(cutoffMs).toISOString()}`,
    ], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    skipped.git_log += 1;
    return null;
  }
  if (!result || result.error || result.status !== 0) {
    skipped.git_log += 1;
    return null;
  }
  let count = 0;
  for (const line of String(result.stdout).split('\n')) {
    if (/^Revert\b/.test(line.trim())) count += 1;
  }
  return count;
}

function reopenCount(tasksJsonPath, skipped) {
  if (!tasksJsonPath) return undefined;
  const r = readJsonFile(tasksJsonPath);
  if (!r.ok) {
    skipped.tasks_json += 1;
    return undefined;
  }
  const doc = r.doc;
  const rows = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.tasks) ? doc.tasks : null);
  if (!rows) {
    skipped.tasks_json += 1;
    return undefined;
  }
  let count = 0;
  for (const t of rows) {
    if (!t || typeof t !== 'object') { skipped.tasks_json += 1; continue; }
    if (t.reopened === true) count += 1;
    else if (Number.isInteger(t.reopen_count) && t.reopen_count > 0) count += t.reopen_count;
    else if (Array.isArray(t.reopen_events) && t.reopen_events.length > 0) count += t.reopen_events.length;
  }
  return count;
}

// ---- metric 4: handin ready ------------------------------------------------------------------

function handinReady(opts, repo, skipped) {
  if (!opts.seat) {
    skipped.reconcile += 1;
    return { count: null, n: 0 };
  }
  const bin = opts.reconcileBin || path.join(__dirname, 'ticket-reconcile.js');
  // Always spawn through node: a --reconcile-bin stub may lack the exec bit, and the real
  // ticket-reconcile.js is a node script either way.
  const cmd = [process.execPath, bin, '--seat', opts.seat, '--json'];
  if (repo) cmd.push('--repo', repo);
  let result;
  try {
    result = spawnSync(cmd[0], cmd.slice(1), {
      encoding: 'utf8', timeout: RECONCILE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    skipped.reconcile += 1;
    return { count: null, n: 0 };
  }
  if (!result || result.error || result.status !== 0) {
    skipped.reconcile += 1;
    return { count: null, n: 0 };
  }
  let doc;
  try {
    doc = JSON.parse(String(result.stdout));
  } catch {
    skipped.reconcile += 1;
    return { count: null, n: 0 };
  }
  const rows = doc && Array.isArray(doc.rows) ? doc.rows : null;
  if (!rows) {
    skipped.reconcile += 1;
    return { count: null, n: 0 };
  }
  const ready = rows.filter((r) => r && r.rule !== 'R5' && String(r.state || '') === 'result_reported');
  return { count: ready.length, n: rows.length };
}

// ---- main ------------------------------------------------------------------------------------

function compute(opts, env) {
  const skipped = {
    review_manifests: 0, dispatch_tickets: 0, git_log: 0,
    hetero_manifests: 0, tasks_json: 0, reconcile: 0,
  };
  const now = Date.now();
  const cutoffMs = now - opts.days * DAY_MS;
  const runsDir = resolveRunsDir(opts, env);
  const repo = opts.repo || process.cwd();

  const perTicket = runsDir ? collectReviewRounds(runsDir, repo, cutoffMs, skipped) : new Map();
  if (!runsDir) skipped.review_manifests += 1;
  const rounds = [];
  for (const row of perTicket.values()) {
    const a = row.heads.size;
    const b = row.ticketSteps;
    const c = row.gitCommits;
    rounds.push(Math.max(a, b, c));
  }
  rounds.sort((x, y) => x - y);
  const reviewP90 = p90NearestRank(rounds);

  const noOut = runsDir ? noOutputRate(runsDir, cutoffMs, skipped) : { rate: null, n: 0 };
  if (!runsDir) skipped.hetero_manifests += 1;

  const rev = revertCount(repo, cutoffMs, skipped);
  const reopen = reopenCount(opts.tasksJson, skipped);
  let revertReopen = null;
  if (rev !== null) revertReopen = rev + (reopen === undefined ? 0 : reopen);

  const handin = handinReady(opts, repo, skipped);

  return {
    window_days: opts.days,
    review_rounds_p90: reviewP90,
    no_output_rate: noOut.rate,
    revert_reopen: revertReopen,
    handin_ready: handin.count,
    n: {
      review_rounds_tickets: rounds.length,
      no_output_runs: noOut.n,
      revert_reopens: revertReopen,
      handin_rows: handin.n,
    },
    skipped,
    definitions: DEFINITIONS,
  };
}

function printTable(out) {
  const fmt = (v) => (v === null || v === undefined ? 'n/a' : String(v));
  const rate = (v) => (v === null || v === undefined ? 'n/a' : `${(v * 100).toFixed(1)}%`);
  const lines = [
    `window_days=${out.window_days}`,
    `review_rounds_p90=${fmt(out.review_rounds_p90)} (tickets=${out.n.review_rounds_tickets})`,
    `no_output_rate=${rate(out.no_output_rate)} (runs=${out.n.no_output_runs})`,
    `revert_reopen=${fmt(out.revert_reopen)}`,
    `handin_ready=${fmt(out.handin_ready)} (rows=${out.n.handin_rows})`,
    `skipped=${JSON.stringify(out.skipped)}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const out = compute(opts, process.env);
  if (opts.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  else printTable(out);
}

if (require.main === module) main();

module.exports = { compute, parseArgs, p90NearestRank, noOutputRate, revertCount, reopenCount, handinReady, collectReviewRounds, resolveRunsDir };