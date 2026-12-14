#!/usr/bin/env node
'use strict';
/**
 * intake-stats.js — daily statistics over the automatic intake pipeline's `[intake]`
 * comment lines (the handover records the intake pipeline writes onto the original
 * fleet ticket, one fixed-format line per pipeline step).
 *
 *   node scripts/intake-stats.js [--since today|YYYY-MM-DD|all] [--json]
 *
 * Read path: `fleet tasks --json --envelope` (fleet binary: $FLEET_BIN, else `fleet`;
 * timeout 15 s, maxBuffer 256 MiB — busy seats list hundreds of tickets). stdout may
 * carry warning lines, so the JSON document is sliced from the first `{` to the last
 * `}`; top-level complete !== true (fleet tasks --envelope shape) is refused (exit 3). Read-only: this script never
 * writes to fleet and never reads anything but the task rows.
 *
 * [intake] line format (one per ticket comment, written by the intake pipeline):
 *   [intake] step=<review|gate|merge|live|readback|handin> task=<id> branch=<b>
 *            head=<sha12> hot=<0|1> review=<receipt>:<verdict> gate_run=<id>
 *            load=<n/s> train=<name|-> readback=<rc> next=<owner>
 * Only the fields the statistics need are parsed; unknown fields are ignored. A line
 * counts toward a ticket when its `task=` field equals the ticket's task_id.
 *
 * Window (--since, default today): a comment counts when its timestamp
 * (comment.at: epoch ms or an ISO date string) falls inside the window — today is
 * [today 00:00 UTC, +inf), YYYY-MM-DD is that UTC day. A comment without a parsable
 * timestamp is EXCLUDED from a bounded window and reported in no_timestamp;
 * --since all counts every [intake] line regardless of time.
 *
 * Per ticket, over its counted [intake] lines:
 *   review rounds  step=review lines, oldest first (a second round exists when a
 *                  ticket carries more than one).
 *   first_round_pass  the FIRST review line carries review=...:SHIP-AS-IS.
 *   escalated         a counted line whose next= field is escalated.
 *   handin            the ticket has at least one step=handin line.
 *   no main line      no counted line's next= field names the main line
 *                     (main|main-line|claude, case-insensitive): every step of the
 *                     ticket was a pipeline action. This is the share the intake
 *                     design exists to maximize, so the ratio counts tickets.
 *   hot_auto_merged   a hot=1 line AND a step=merge line whose status is not
 *                     skipped. This must stay 0: hot-path branches are never
 *                     merged by the pipeline.
 *
 * Output (default text; --json prints exactly one JSON object):
 *   tickets=<n> handin=<n>
 *   first_round_pass_rate=<pct> (<pass>/<review tickets>)
 *   two_round_escalation_rate=<pct> (<escalated>/<handin>)
 *   handin_without_main_line_share=<pct> (<k>/<handin>)
 *   hot_auto_merged=<n>            (+ hot_auto_merged_tasks=<ids> when nonzero)
 *   handin_tasks=<id,id,...>
 * A rate with no denominator prints as -.
 *
 * Exit: 0 = statistics printed; 2 = usage error; 3 = fleet call failed or its
 * envelope is unreadable/incomplete.
 * Node >= 20.10, built-ins only.
 */

const { spawnSync } = require('child_process');

const FLEET_TIMEOUT_MS = 15000;
const INTAKE_PREFIX = '[intake]';
const KNOWN_STEPS = new Set(['review', 'gate', 'merge', 'live', 'readback', 'handin']);
const MAIN_LINE_RE = /^(main|main-line|claude)$/i;

function fail(msg, code) {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
}

function usage() {
  fail('usage: node scripts/intake-stats.js [--since today|YYYY-MM-DD|all] [--json]', 2);
}

function parseArgs(argv) {
  const opts = { since: 'today', json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--since') {
      opts.since = argv[++i] || null;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      usage();
    }
  }
  if (!opts.since || !/^(today|all|\d{4}-\d{2}-\d{2})$/.test(opts.since)) usage();
  return opts;
}

// ---- window ----
// today = [today 00:00 UTC, +inf); YYYY-MM-DD = [that day 00:00 UTC, next day 00:00 UTC);
// all = no bound.
function windowBounds(since, nowMs) {
  if (since === 'all') return { start: -Infinity, end: Infinity };
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const day = since === 'today' ? todayUtc : since;
  const start = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(start)) return null;
  if (since === 'today') return { start, end: Infinity };
  const end = Date.parse(`${new Date(start + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)}T00:00:00Z`);
  return { start, end };
}

// ---- fleet read ----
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

function readTasks(fleetBin) {
  const result = spawnSync(fleetBin, ['tasks', '--json', '--envelope'], {
    encoding: 'utf8', timeout: FLEET_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, // busy seats list hundreds of tickets (> 1 MiB default)
  });
  if (result.error) fail(`fleet tasks failed: ${result.error.message}`, 3);
  if (result.status !== 0) fail(`fleet tasks exited ${result.status}`, 3);
  const doc = sliceJson(result.stdout);
  if (!doc) fail('fleet tasks output is not readable JSON', 3);
  if (doc.complete !== true) {
    fail('fleet envelope incomplete: ticket list is not complete', 3);
  }
  return Array.isArray(doc.tasks) ? doc.tasks : [];
}

// ---- [intake] line parsing ----
// "key=value" tokens after the prefix; a value runs to the next whitespace and may
// itself contain '=' (only the first '=' splits a token).
function parseIntakeFields(text) {
  const fields = {};
  for (const tok of text.split(/\s+/)) {
    const eq = tok.indexOf('=');
    if (eq > 0) fields[tok.slice(0, eq)] = tok.slice(eq + 1);
  }
  return fields;
}

// Comment timestamp: epoch ms (number or numeric string) or an ISO date string.
function commentMs(c) {
  const at = c && c.at;
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  if (typeof at === 'string' && at) {
    if (/^\d+$/.test(at)) {
      const n = Number(at);
      return Number.isFinite(n) ? n : null;
    }
    const t = Date.parse(at);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

// Every [intake] line in one ticket's comments that belongs to that ticket. The
// prefix must start a line (comments may carry other text around it); a line whose
// task= field names another ticket does not count here.
function collectLines(task) {
  const taskId = task && task.task_id != null ? String(task.task_id) : null;
  if (!taskId) return [];
  const comments = Array.isArray(task.comments) ? task.comments : [];
  const out = [];
  for (const c of comments) {
    if (!c || typeof c !== 'object') continue;
    const text = String(c.text == null ? '' : c.text);
    let pos = text.indexOf(INTAKE_PREFIX);
    while (pos >= 0) {
      const lineStart = text.lastIndexOf('\n', pos) + 1;
      if (text.slice(lineStart, pos) === '') {
        // Slice to the END OF THIS LINE: a comment may carry several [intake] lines,
        // and slicing to the end of the comment would let every later line's
        // key=value tokens overwrite this line's fields (step, hot, task), skewing
        // the rates or hiding a hot_auto_merged violation.
        const nl = text.indexOf('\n', pos);
        const lineEnd = nl < 0 ? text.length : nl;
        const fields = parseIntakeFields(text.slice(pos + INTAKE_PREFIX.length, lineEnd).trim());
        if (fields.task === taskId) out.push({ fields, ms: commentMs(c) });
      }
      pos = text.indexOf(INTAKE_PREFIX, pos + 1);
    }
  }
  return out;
}

function pct(pass, n) {
  return n === 0 ? null : `${((pass / n) * 100).toFixed(1)}%`;
}

// ---- statistics ----
// bounds: {start, end} from windowBounds; includeUntimed: when true (--since all),
// lines without a parsable timestamp count too.
function compute(tasks, bounds, includeUntimed) {
  const records = []; // { taskId, lines: [{fields, ms}] }
  // no_timestamp counts every untimed [intake] line seen, including the lines a
  // bounded window excluded, so it accumulates here rather than with the records:
  // a ticket whose lines were all excluded still reports them.
  let noTimestamp = 0;
  for (const task of tasks) {
    const all = collectLines(task);
    if (all.length === 0) continue;
    const lines = [];
    for (const line of all) {
      if (line.ms === null) {
        noTimestamp += 1;
        if (includeUntimed) lines.push(line);
        continue;
      }
      if (line.ms >= bounds.start && line.ms < bounds.end) lines.push(line);
    }
    // A ticket counts only when at least one line landed in the window. A ticket
    // whose every line the window excluded contributed nothing to the window, so
    // counting it here would inflate `tickets` for every bounded --since.
    if (lines.length > 0) {
      records.push({ taskId: String(task.task_id), lines });
    }
  }

  let reviewTickets = 0;
  let firstRoundPass = 0;
  let handin = 0;
  let escalated = 0;
  let handinWithoutMainLine = 0;
  let hotAutoMerged = 0;
  const hotAutoMergedTasks = [];
  const handinTasks = [];

  for (const rec of records) {
    const reviewLines = rec.lines
      .filter((l) => l.fields.step === 'review')
      .sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
    let isHandin = false;
    let isEscalated = false;
    let touchesMainLine = false;
    let isHot = false;
    let mergeHappened = false;
    for (const line of rec.lines) {
      const step = line.fields.step;
      if (!KNOWN_STEPS.has(step)) continue; // tolerate an unknown step name
      if (step === 'handin') isHandin = true;
      if ((line.fields.next || '') === 'escalated') isEscalated = true;
      if (MAIN_LINE_RE.test(line.fields.next || '')) touchesMainLine = true;
      if (line.fields.hot === '1') isHot = true;
      // A merge line counts as a merge that happened unless it explicitly says
      // skipped; the pipeline writes no status= field on its merge lines, so
      // absence means the step ran.
      if (step === 'merge' && !/^skipped/.test(String(line.fields.status ?? ''))) {
        mergeHappened = true;
      }
    }
    if (reviewLines.length > 0) {
      reviewTickets += 1;
      const verdict = String(reviewLines[0].fields.review || '').split(':').pop();
      if (verdict === 'SHIP-AS-IS') firstRoundPass += 1;
    }
    if (isHandin) {
      handin += 1;
      handinTasks.push(rec.taskId);
      if (isEscalated) escalated += 1;
      if (!touchesMainLine) handinWithoutMainLine += 1;
    }
    if (isHot && mergeHappened) {
      hotAutoMerged += 1;
      hotAutoMergedTasks.push(rec.taskId);
    }
  }

  return {
    tickets: records.length,
    tickets_with_review: reviewTickets,
    first_round_pass: firstRoundPass,
    first_round_pass_rate: pct(firstRoundPass, reviewTickets),
    handin,
    handin_tasks: handinTasks,
    two_round_escalated: escalated,
    two_round_escalation_rate: pct(escalated, handin),
    handin_without_main_line: handinWithoutMainLine,
    handin_without_main_line_share: pct(handinWithoutMainLine, handin),
    hot_auto_merged: hotAutoMerged,
    hot_auto_merged_tasks: hotAutoMergedTasks,
    no_timestamp: noTimestamp,
  };
}

// ---- output ----
function printText(stats) {
  const lines = [
    `tickets=${stats.tickets} handin=${stats.handin}`,
    `first_round_pass_rate=${stats.first_round_pass_rate ?? '-'} (${stats.first_round_pass}/${stats.tickets_with_review})`,
    `two_round_escalation_rate=${stats.two_round_escalation_rate ?? '-'} (${stats.two_round_escalated}/${stats.handin})`,
    `handin_without_main_line_share=${stats.handin_without_main_line_share ?? '-'} (${stats.handin_without_main_line}/${stats.handin})`,
    `hot_auto_merged=${stats.hot_auto_merged}`,
    `handin_tasks=${stats.handin_tasks.join(',') || '-'}`,
  ];
  if (stats.no_timestamp > 0) lines.push(`no_timestamp=${stats.no_timestamp}`);
  if (stats.hot_auto_merged_tasks.length > 0) {
    lines.push(`hot_auto_merged_tasks=${stats.hot_auto_merged_tasks.join(',')}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fleetBin = process.env.FLEET_BIN || 'fleet';
  const bounds = windowBounds(opts.since, Date.now());
  if (!bounds) fail(`--since date not parsable: ${opts.since}`, 2);
  const tasks = readTasks(fleetBin);
  const stats = compute(tasks, bounds, opts.since === 'all');
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ since: opts.since, ...stats })}\n`);
  } else {
    printText(stats);
  }
  process.exit(0);
}

main();