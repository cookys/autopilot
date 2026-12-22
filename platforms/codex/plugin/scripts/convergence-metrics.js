#!/usr/bin/env node
'use strict';
/**
 * convergence-metrics.js — four convergence metrics over the last N days (default 7).
 * Fleet task 01M9TXR4T0EH33EPVGK33M28EM (conv-Q3FIX4 campaign). Node >= 20.10, built-ins only.
 *
 * Usage:
 *   node scripts/convergence-metrics.js [--days N] [--since ISO] [--until ISO] [--runs-dir DIR] [--repo DIR] [--seat SEAT]
 *                                        [--tasks-json FILE] [--json] [--reconcile-bin PATH] [--peers-json FILE]
 *
 * Sources (all read-only; unreadable fields are skipped and counted in `skipped`):
 *   1. review_rounds_p90 — review rounds per ticket, grouped by Fleet-Task id (26-char ULID).
 *      Per ticket the round count is the MAX of:
 *        (a) distinct `head` sha values across review-*.manifest.json manifests whose
 *            `fleet_task` equals the ticket id and whose `final_status` is `reviewed` with a
 *            parsed verdict `SHIP-AS-IS` / `FIX-THEN-SHIP` (a repeated review of the same head
 *            is one round; a manifest without `head` or without a usable verdict never counts);
 *        (b) review-family steps (step starts with "review", status not "skipped") across
 *            dispatch-ticket-<id>.json files in the runs dir, each step admitted only when its
 *            own `started_at` falls in the window (a step without `started_at` falls back to
 *            its own file's mtime);
 *        (c) `git log --grep 'Fleet-Task: <id>'` commits in --repo: each merge commit carries
 *            one round (a single-parent receipt commit does not).
 *      The 90th percentile uses nearest-rank: ceil(0.9 * n).
 *   2. no_output_rate — over hetero-*.manifest.json files in the runs dir whose
 *      `fleet_readonly !== true` and `started_epoch` falls in the window and whose status
 *      (the first nonempty string among `status` / `final_status`, trimmed) is non-empty:
 *      the share that are
 *      `final_status=no_op` or (a status other than `committed` AND `commit` null). The manifest
 *      field is `final_status` (the rail's result JSON calls it `status`; both are read).
 *      Manifests without `started_epoch` fall back to file mtime. `fleet_readonly` runs are
 *      excluded (readback: no_op is the normal result there, same rule as lib/dispatch-strike.js).
 *      A run that produced a commit but failed verification (verify_failed, dirty, ...) is NOT
 *      no-output: it has output. A manifest without a usable status is an invalid sample and is
 *      skipped (counted in skipped.hetero_manifests), never counted in the denominator.
 *   3. revert_reopen — merge commits in --repo whose subject starts with `Revert` (the git
 *      revert rail writes `Revert "Merge ..."` / `Revert ...`) plus reopen records read from
 *      --tasks-json. The file may be a JSON array of task rows or an object with a `tasks`
 *      array; a row's reopen count is the MAX-evidence pick: `reopen_count` when a positive
 *      integer, else `reopen_events` length when non-empty, else `reopened === true` as 1
 *      (a row carrying both reopened=true and reopen_count=3 counts 3, not 1). The reopen leg
 *      obeys --since/--until like every other leg: a `reopen_events` entry whose timestamp
 *      (at / at_epoch / opened_at / created_at / timestamp, ms or ISO) falls OUTSIDE the
 *      window is excluded from the length; an entry with no usable timestamp counts
 *      (untimed evidence is still evidence). Without --tasks-json only the git leg is
 *      counted (reopen: undefined, not 0); when --tasks-json IS supplied but unreadable/malformed
 *      — or a nonempty rows array containing no valid task object at all — the combined metric
 *      is null (unknown, not 0) and skipped.tasks_json is set. A genuinely empty rows array
 *      keeps counting 0. Git date bounds round to whole seconds (git resolves dates to the
 *      second): --since up (a commit at 00:00:00Z never counts for a window beginning
 *      00:00:00.500Z), --until down (a commit at 00:00:01Z never counts for a window ending
 *      00:00:01.500Z; a commit inside the truncated second is still in-window either way).
 *   4. handin_ready — `node scripts/ticket-reconcile.js --seat <seat> --json [--repo <repo>]
 *      [--live-ref <ref>]`: rows whose rule is not R5 and whose state is `result_reported`
 *      (merged and handed in = ready to hand in). The reconcile script has no explicit
 *      "ready" field; this definition is printed in `definitions.handin_ready`. Requires --seat;
 *      when reconcile fails (unreadable fleet) the metric is null and skipped.reconcile is set.
 *      ticket-reconcile rejects bare member names, so a --seat without a slash is a member
 *      name and is qualified to ns/courier/member from the fleet's own roster — the same path
 *      lane-switch-preflight.js and usage-week-collect.js use: `fleet peers --json` parsed by
 *      lib/fleet-peers.js (the courier comes from the roster row, never guessed; --peers-json
 *      FILE stands in for the fleet call). Zero or several matching rows, an unreadable
 *      roster, or a row without a courier leave it unqualifiable: the metric is null and
 *      skipped.reconcile_reason is `seat_not_qualified` (never a silent skip).
 *
 * --runs-dir resolution: --runs-dir flag, else $AUTOPILOT_DISPATCH_RUNS_DIR, else
 *   `dispatch_runs_dir` in ~/.autopilot/config.json, else lib/runtime-paths.js runsDir().
 * --repo resolution: --repo flag, else cwd. --seat has no default; metric 4 is null without it.
 * --window: --since/--until (ISO with timezone) decide the window and override --days (a
 *   --since without --until runs to now); both missing falls back to the last --days days.
 *
 * Output (default): a table with one row per metric: name, value, n, skipped.
 *   --json prints exactly one object:
 *   { window_days, review_rounds_p90, no_output_rate, revert_reopen, handin_ready,
 *     n: { review_rounds_tickets, no_output_runs, revert_reopens, handin_rows },
 *     skipped: { review_manifests, dispatch_tickets, git_log, hetero_manifests, tasks_json, reconcile, reconcile_reason },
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
const { fleetBin } = require('./lib/fleet-read.js');
const { parsePeers, matchingSeats } = require('./lib/fleet-peers.js');

const TASK_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DAY_MS = 86400e3;
const GIT_TIMEOUT_MS = 30000;
const RECONCILE_TIMEOUT_MS = 120000;
const PEERS_TIMEOUT_MS = 15000;

const DEFINITIONS = {
  review_rounds_p90: 'per-ticket review rounds = max(distinct review-manifest head shas with a parsed verdict (SHIP-AS-IS / FIX-THEN-SHIP; no_verdict runs did not reach a verdict and never consumed a round), in-window review-family steps (step started_at within the window; step without started_at falls back to its own file mtime) in the dispatch-ticket-<id>.json job file, git merge commits carrying Fleet-Task: <id>); p90 = nearest-rank ceil(0.9*n)',
  no_output_rate: 'share of non-fleet_readonly hetero run manifests in the window with a usable status (first nonempty string among status / final_status) whose status is no_op or (status != committed AND commit is null); statusless manifests are skipped, not counted',
  revert_reopen: 'commits in --repo whose subject starts with Revert (git revert writes single-parent commits, including Revert "Merge ..."), plus reopen records in --tasks-json (reopen_count>0, else non-empty reopen_events length, else reopened===true as 1; reopen_events entries with a timestamp outside the --since/--until window are excluded, untimed entries count; git date bounds round to whole seconds, --since up / --until down; without --tasks-json only the git leg counts; unreadable --tasks-json or a nonempty rows array with no valid task object makes the combined metric null; a genuinely empty rows array counts 0)',
  handin_ready: 'ticket-reconcile rows with rule != R5 and state == result_reported (merged and handed in = ready to hand in; reconcile has no explicit ready field, so merged-and-live-class rows are counted and the definition is printed)',
};

function usage() {
  process.stderr.write(
    'usage: convergence-metrics.js [--days N] [--since ISO] [--until ISO] [--runs-dir DIR] [--repo DIR] [--seat SEAT]\n' +
    '                              [--tasks-json FILE] [--json] [--reconcile-bin PATH] [--peers-json FILE]\n'
  );
}

function fail(msg, code) {
  process.stderr.write(`convergence-metrics: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = {
    days: 7, since: null, until: null, runsDir: null, repo: null, seat: null, tasksJson: null,
    json: false, reconcileBin: null, peersJson: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--days') {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v <= 0) fail('--days requires a positive number', 2);
      opts.days = v;
    } else if (arg === '--since' || arg === '--until') {
      const v = argv[++i];
      if (!v || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v) || !Number.isFinite(Date.parse(v))) fail(`${arg} requires an ISO timestamp with timezone`, 2);
      opts[arg.slice(2)] = Date.parse(v);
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
    } else if (arg === '--peers-json') {
      const v = argv[++i];
      if (!v) {
        // An empty or missing value must not silently fall back to the live fleet roster:
        // the data source has to be explicit. Print usage and refuse.
        process.stderr.write('convergence-metrics: --peers-json requires a FILE path\n');
        usage();
        process.exit(2);
      }
      opts.peersJson = v;
    } else if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    } else {
      fail(`unknown argument: ${arg}`, 2);
    }
  }
  if (opts.since !== null && opts.until !== null && opts.since > opts.until) fail('--since must not be after --until', 2);
  return opts;
}

function resolveRunsDir(opts, env) {
  if (opts.runsDir) return opts.runsDir;
  if (env.AUTOPILOT_DISPATCH_RUNS_DIR) return env.AUTOPILOT_DISPATCH_RUNS_DIR;
  try {
    const cfg = JSON.parse(fs.readFileSync(require('./lib/config-path.js').configPath({ env }), 'utf8'));
    if (typeof cfg.dispatch_runs_dir === 'string' && fs.existsSync(cfg.dispatch_runs_dir)) return cfg.dispatch_runs_dir;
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

// A parsed dispatch-ticket job document must be an object carrying a steps array; JSON `null`,
// strings, arrays and stepless objects are all "not a usable job file" (skip + count).
function hasSteps(doc) {
  return doc !== null && typeof doc === 'object' && !Array.isArray(doc) && Array.isArray(doc.steps);
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return null;
  }
}

// ---- metric 1: review rounds p90 ---------------------------------------------------------

function collectReviewRounds(runsDir, repo, cutoffMs, skipped, untilMs = Infinity) {
  // per-ticket -> { heads:Set, ticketSteps:number, gitCommits:number }
  const perTicket = new Map();
  const bump = (id) => {
    if (!perTicket.has(id)) perTicket.set(id, { heads: new Set(), ticketSteps: 0, gitCommits: 0 });
    return perTicket.get(id);
  };

  // A parsed JSON `null` is valid JSON but not a manifest/job document: every shape guard below
  // must treat it like an unreadable file (skip + count), never let it reach property access.
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  const names = listDir(runsDir);
  if (names === null) {
    skipped.review_manifests += 1;
    skipped.dispatch_tickets += 1;
  } else {
    // (a) review-*.manifest.json with fleet_task attribution
    for (const n of names) {
      if (!/^review-.*\.manifest\.json$/.test(n)) continue;
      const file = path.join(runsDir, n);
      let m;
      try {
        m = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        skipped.review_manifests += 1;
        continue;
      }
      if (!isObject(m)) {
        skipped.review_manifests += 1;
        continue;
      }
      // The file can disappear between read and stat; that is a skip, not a report-killer.
      let mtimeMs = null;
      try {
        mtimeMs = fs.statSync(file).mtimeMs;
      } catch {
        skipped.review_manifests += 1;
        continue;
      }
      const started = Date.parse(String(m.started_at || ''));
      const when = Number.isFinite(started) ? started : mtimeMs;
      if (when < cutoffMs || when > untilMs) continue;
      if (!m.fleet_task || !TASK_ID_RE.test(String(m.fleet_task))) {
        skipped.review_manifests += 1;
        continue;
      }
      // A round counts only when the review REACHED a verdict on a head, so head + verdict are
      // validated BEFORE the ticket is created: a missing-head manifest is skipped without ever
      // introducing the ticket (otherwise it would enter the p90 as a 0-round ticket), and only a
      // parsed verdict (SHIP-AS-IS / FIX-THEN-SHIP on a reviewed run) consumes a round —
      // no_verdict / precondition_failed / aborted runs never judged the head (the same head
      // re-reviewed after a lost run is one round).
      if (!m.head) {
        skipped.review_manifests += 1;
        continue;
      }
      if (m.final_status !== 'reviewed' || (m.verdict !== 'SHIP-AS-IS' && m.verdict !== 'FIX-THEN-SHIP')) {
        skipped.review_manifests += 1;
        continue;
      }
      bump(String(m.fleet_task)).heads.add(String(m.head));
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
    for (const [id, entry] of ticketFiles) {
      const usable = entry.canonical && entry.canonical.r.ok && hasSteps(entry.canonical.r.doc)
        ? [entry.canonical]
        : entry.prevs.filter((p) => p.r.ok && hasSteps(p.r.doc));
      if (!usable.length) {
        skipped.dispatch_tickets += 1;
        continue;
      }
      let best = 0;
      let admitted = false;
      for (const rec of usable) {
        // The cutoff is applied to EACH review step before counting: an old review step is not a
        // round just because another step (impl, or another archive) is recent. Review steps
        // without a parseable started_at fall back to THIS archive's own file mtime — a
        // per-archive fallback, never a timestamp borrowed from another archive.
        let recCount = 0;
        let untimed = 0;
        for (const s of rec.r.doc.steps) {
          if (!s || typeof s !== 'object') { skipped.dispatch_tickets += 1; continue; }
          if (!/^review/.test(String(s.step == null ? '' : s.step))) continue;
          if (String(s.status == null ? '' : s.status) === 'skipped') continue;
          const t = Date.parse(String(s.started_at || ''));
          if (Number.isFinite(t)) {
            if (t >= cutoffMs && t <= untilMs) recCount += 1;
          } else {
            untimed += 1;
          }
        }
        if (untimed > 0) {
          try {
            const mtime = fs.statSync(rec.file).mtimeMs;
            if (mtime >= cutoffMs && mtime <= untilMs) recCount += untimed;
          } catch { /* no time evidence for this archive: its untimed steps stay uncounted */ }
        }
        if (recCount > 0) {
          admitted = true;
          best = Math.max(best, recCount);
        }
      }
      if (!admitted) continue;
      bump(id).ticketSteps = Math.max(bump(id).ticketSteps, best);
    }
  }

  // (c) git log: MERGE commits carrying `Fleet-Task: <id>`. An [m6] conv-* receipt commit is
  // single-parent and follows the merge of the same ticket, so counting it too would double-count
  // the ticket's landing; the merge alone is the round boundary the task names.
  const gitRows = gitCommitsForTickets(repo, cutoffMs, skipped, untilMs);
  for (const { id, isMerge } of gitRows) {
    if (!isMerge) continue;
    bump(id).gitCommits += 1;
  }

  return perTicket;
}

function gitCommitsForTickets(repo, cutoffMs, skipped, untilMs = Infinity) {
  if (!repo) return [];
  let result;
  try {
    // Visit old commits too: timestamps need not be monotonic along the history. The exact trailer must carry the id
    // (a --grep hit alone is not evidence, same rule as ticket-reconcile.js findMerge).
    result = spawnSync('git', [
      '-C', repo, 'log', '--all', gitFilterSinceArg(cutoffMs), '--format=%H%x00%P%x00%ct%x00%(trailers:key=Fleet-Task,valueonly=false,unfold=true)%x1e',
    ], {
      encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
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
    if (!sha || !body || Number(ct) * 1000 < cutoffMs || Number(ct) * 1000 >= untilMs) continue;
    const idLine = body.split('\n').map((l) => l.trim()).find((l) => /^Fleet-Task: [0-9A-HJKMNP-TV-Z]{26}$/.test(l));
    if (!idLine) continue;
    rows.push({
      sha: sha.trim(),
      id: idLine.slice('Fleet-Task: '.length),
      ct: Number(ct),
      isMerge: String(parents).trim().split(/\s+/).length > 1,
    });
  }
  return rows;
}

function p90NearestRank(sorted) {
  if (!sorted.length) return null;
  const rank = Math.ceil(0.9 * sorted.length);
  return sorted[Math.min(rank, sorted.length) - 1];
}

// Select the first nonempty string from `status` / `final_status`: a truthy non-string (e.g. `[]`
// or `0`) must not mask a valid string on the other field, and a non-string must never be
// String()-coerced into a bogus status (`String({})` = "[object Object]" reads as a usable vote).
// Values are trimmed before the emptiness check so whitespace-only statuses never win over a real
// one.
function usableStatus(m) {
  for (const v of [m.status, m.final_status]) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return null;
}

// ---- metric 2: no-output rate --------------------------------------------------------------

function noOutputRate(runsDir, cutoffMs, skipped, untilMs = Infinity) {
  const names = listDir(runsDir);
  if (names === null) {
    skipped.hetero_manifests += 1;
    return { rate: null, n: 0 };
  }
  let total = 0;
  let noOutput = 0;
  for (const n of names) {
    if (!/^hetero-.*\.manifest\.json$/.test(n)) continue;
    const file = path.join(runsDir, n);
    let m;
    try {
      m = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      skipped.hetero_manifests += 1;
      continue;
    }
    // Valid JSON `null` (or any non-object) is not a manifest: skip + count, never crash.
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      skipped.hetero_manifests += 1;
      continue;
    }
    if (m.fleet_readonly === true) continue; // readback: no_op is normal (lib/dispatch-strike.js rule)
    let when = Number.isFinite(m.started_epoch) ? m.started_epoch * 1000 : null;
    if (when === null) {
      try {
        when = fs.statSync(file).mtimeMs;
      } catch {
        skipped.hetero_manifests += 1;
        continue;
      }
    }
    if (when < cutoffMs || when > untilMs) continue;
    // Only manifests with a usable status enter the denominator: a record without a nonempty
    // `status` / `final_status` string (e.g. `{}`) is an invalid sample — skipping it before
    // `total` keeps a statusless run from contributing a bogus no-output vote.
    const status = usableStatus(m);
    if (!status) {
      skipped.hetero_manifests += 1;
      continue;
    }
    total += 1;
    const commit = m.commit || null;
    if (status === 'no_op') noOutput += 1;
    else if (status !== 'committed' && commit === null) noOutput += 1;
  }
  return { rate: total === 0 ? null : noOutput / total, n: total, noOutput };
}

// ---- metric 3: revert + reopen --------------------------------------------------------------

// Git resolves --since/--until dates to whole seconds: a fractional --since (00:00:00.500Z)
// is truncated DOWN by git and would still match a commit at 00:00:00Z the window excludes;
// a fractional --until (00:00:01.500Z) is truncated and would match a commit at 00:00:01Z
// just outside it. Round the lower bound UP and the upper bound DOWN to whole seconds so the
// git filter can never admit a commit the window excludes (a commit inside the truncated
// second stays in-window either way).
function gitSinceArg(ms) {
  return `--since=${new Date(Math.ceil(ms / 1000) * 1000).toISOString()}`;
}

function gitFilterSinceArg(ms) {
  return `--since-as-filter=${new Date(Math.floor(ms / 1000) * 1000).toISOString()}`;
}

function gitUntilArg(ms) {
  return `--until=${new Date(Math.floor(ms / 1000) * 1000).toISOString()}`;
}

function revertCount(repo, cutoffMs, skipped, untilMs = Infinity) {
  if (!repo) return null;
  let result;
  try {
    // `git revert` writes SINGLE-PARENT commits (`Revert "Merge ..."` included — the revert of a
    // merge is itself one commit), so --merges would find zero. Subject-prefix match on all
    // commits in the window.
    result = spawnSync('git', [
      '-C', repo, 'log', '--all', gitFilterSinceArg(cutoffMs), '--format=%ct%x00%s',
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
    const [ct, subject] = line.split('\x00');
    const time = Number(ct) * 1000;
    if (subject && time >= cutoffMs && time < untilMs && /^Revert\b/.test(subject.trim())) count += 1;
  }
  return count;
}

// Reopen legs per row: the explicit numeric/event evidence wins — a row carrying BOTH
// reopened=true and reopen_count=3 was reopened three times, and the boolean must not cap it.
// The reopen leg obeys --since/--until like every other leg: reopen_events entries carrying a
// timestamp OUTSIDE the window do not count (an out-of-window reopen must not inflate
// revert_reopen); an entry with no usable timestamp still counts (untimed evidence is evidence).
const REOPEN_EVENT_TIME_KEYS = ['at', 'at_epoch', 'opened_at', 'created_at', 'timestamp'];

function reopenEventTimeMs(ev) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
  for (const k of REOPEN_EVENT_TIME_KEYS) {
    const v = ev[k];
    if (v === undefined || v === null) continue;
    let ms = null;
    if (typeof v === 'number' && Number.isFinite(v)) {
      // >= 1e11 reads as epoch ms; smaller values read as epoch seconds (the fleet convention
      // everywhere else in this script, e.g. started_epoch).
      ms = v >= 1e11 ? v : v * 1000;
    } else if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) {
      const parsed = Date.parse(v);
      if (Number.isFinite(parsed)) ms = parsed;
    }
    if (ms !== null) return ms;
  }
  return null;
}

function inWindow(ms, cutoffMs, untilMs) {
  return ms >= cutoffMs && ms <= untilMs;
}

function rowReopenCount(t, cutoffMs = -Infinity, untilMs = Infinity) {
  if (Number.isInteger(t.reopen_count) && t.reopen_count > 0) return t.reopen_count;
  if (Array.isArray(t.reopen_events) && t.reopen_events.length > 0) {
    return t.reopen_events.filter((ev) => {
      const ms = reopenEventTimeMs(ev);
      return ms === null || inWindow(ms, cutoffMs, untilMs);
    }).length;
  }
  if (t.reopened === true) return 1;
  return 0;
}

// Returns undefined when no --tasks-json was supplied (reopen unknown, git leg only) and null
// when the file WAS supplied but unreadable/malformed (including a nonempty rows array whose
// entries contain no valid task object at all — there is no evidence to count, so the combined
// metric must be null, never a numeric 0 that reads as "no reopens"): the combined metric must
// be null in that case. An EMPTY rows array keeps returning 0: it is complete evidence of no
// reopens.
function reopenCount(tasksJsonPath, skipped, cutoffMs = -Infinity, untilMs = Infinity) {
  if (!tasksJsonPath) return undefined;
  const r = readJsonFile(tasksJsonPath);
  if (!r.ok) {
    skipped.tasks_json += 1;
    return null;
  }
  const doc = r.doc;
  const rows = Array.isArray(doc) ? doc : (doc && typeof doc === 'object' && !Array.isArray(doc) && Array.isArray(doc.tasks) ? doc.tasks : null);
  if (!rows) {
    skipped.tasks_json += 1;
    return null;
  }
  let count = 0;
  let validRows = 0;
  for (const t of rows) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) { skipped.tasks_json += 1; continue; }
    validRows += 1;
    count += rowReopenCount(t, cutoffMs, untilMs);
  }
  if (rows.length > 0 && validRows === 0) {
    // Nonempty rows array, zero usable task objects: unknown, not 0.
    return null;
  }
  return count;
}

// ---- metric 4: handin ready ------------------------------------------------------------------

// The seat roster for qualification: `fleet peers --json` (the same read as lane-switch-preflight.js
// and usage-week-collect.js: lib/fleet-read.js fleetBin, lib/fleet-peers.js parsePeers), or the
// --peers-json file when given (offline use, tests). Unreadable in any shape -> null.
function peersRoster(opts, env) {
  if (opts.peersJson) {
    const r = readJsonFile(opts.peersJson);
    return r.ok ? parsePeers(JSON.stringify(r.doc)) : null;
  }
  let result;
  try {
    result = spawnSync(fleetBin(env), ['peers', '--json'], {
      encoding: 'utf8', timeout: PEERS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
  if (!result || result.error || result.status !== 0) return null;
  return parsePeers(result.stdout);
}

// Complete a BARE member name (no '/') to ns/courier/member from a roster row. The courier name
// comes from the row, never guessed: zero matching rows (absent) or more than one (ambiguous
// across couriers) leave it unqualifiable, as does a row without a courier or member.
function qualifySeat(name, roster) {
  const rows = matchingSeats(roster, name);
  if (rows.length !== 1) return null;
  const row = rows[0];
  if (typeof row.courier !== 'string' || !row.courier || typeof row.member !== 'string' || !row.member) return null;
  const ns = typeof row.namespace === 'string' && row.namespace ? `${row.namespace}/` : '';
  return `${ns}${row.courier}/${row.member}`;
}

function handinReady(opts, repo, skipped, env = process.env) {
  if (!opts.seat) {
    skipped.reconcile += 1;
    return { count: null, n: 0 };
  }
  // ticket-reconcile.js requires courier/member or ns/courier/member. An address that already
  // carries a slash is passed through EXACTLY as given — no host-suffix stripping, no rewrite
  // (the other metrics' seat handling is unchanged); a bare member name (no slash) is
  // qualified from the roster first.
  const raw = String(opts.seat).trim();
  const seat = raw.includes('/') ? raw : qualifySeat(raw.replace(/@.*$/, ''), peersRoster(opts, env));
  if (!seat) {
    // A bare name that could not be qualified: record the reason, never a silent skip.
    skipped.reconcile += 1;
    skipped.reconcile_reason = 'seat_not_qualified';
    return { count: null, n: 0 };
  }
  const bin = opts.reconcileBin || path.join(__dirname, 'ticket-reconcile.js');
  // Always spawn through node: a --reconcile-bin stub may lack the exec bit, and the real
  // ticket-reconcile.js is a node script either way.
  const cmd = [process.execPath, bin, '--seat', seat, '--json'];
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
    hetero_manifests: 0, tasks_json: 0, reconcile: 0, reconcile_reason: null,
  };
  const now = Date.now();
  const untilMs = opts.until == null ? now : opts.until;
  const cutoffMs = opts.since == null ? untilMs - opts.days * DAY_MS : opts.since;
  if (cutoffMs > untilMs) fail('--since must not be after --until', 2);
  const runsDir = resolveRunsDir(opts, env);
  const repo = opts.repo || process.cwd();

  const perTicket = runsDir ? collectReviewRounds(runsDir, repo, cutoffMs, skipped, untilMs) : new Map();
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

  const noOut = runsDir ? noOutputRate(runsDir, cutoffMs, skipped, untilMs) : { rate: null, n: 0 };
  if (!runsDir) skipped.hetero_manifests += 1;

  const rev = revertCount(repo, cutoffMs, skipped, untilMs);
  const reopen = reopenCount(opts.tasksJson, skipped, cutoffMs, untilMs);
  // An unreadable --tasks-json file makes the reopen leg unknown: the combined metric is null
  // (never a silent 0). Omitted input still counts the git leg alone.
  let revertReopen = null;
  if (rev !== null && reopen !== null) revertReopen = rev + (reopen === undefined ? 0 : reopen);

  const handin = handinReady(opts, repo, skipped, env);

  return {
    window_days: (untilMs - cutoffMs) / DAY_MS,
    window_since: new Date(cutoffMs).toISOString(),
    window_until: new Date(untilMs).toISOString(),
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

module.exports = { compute, parseArgs, p90NearestRank, noOutputRate, revertCount, reopenCount, handinReady, collectReviewRounds, resolveRunsDir, gitSinceArg, gitUntilArg };
