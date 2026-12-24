#!/usr/bin/env node
'use strict';

// land-fields-check.js — cross-check every first-parent merge on --target
// after --since against the fleet ticket's [land] comment: did the merge
// write back the four new [land] fields (component/hosts/kind/next)?
//
//   node scripts/land-fields-check.js --repo <dir> --target <branch> \
//     --since <ISO time or commit> [--apply] [--limit <n>] [--json]
//
// Per merge on the target's first-parent line after --since, the ticket ids
// come from the Fleet-Task trailers on the commits the merge brings in
// (merge^1..merge^2); one merge carrying several ids counts once per id,
// and a merge with none is one `no_task` row (not a gap). Each ticket is
// read (fleet task show --json, 5 s each, at most 6 at once) and the
// `[land]` line whose merge equals this merge's first 12 hex decides:
//
//   ok          — line found, parses, and all four new fields are present
//   old_format  — line found, but only the old (v:1) fields
//   missing     — no [land] line for this merge at all
//   unreadable  — the ticket could not be read (never treated as missing,
//                 never backfilled)
//   no_task     — the merge carries no Fleet-Task trailer
//
// Default is read-only: one line per row (task, merge12, merge time,
// status, kind) plus a summary line with every status count and
// gaps=<old_format + missing>. Terminal tickets (done/cancelled/failed)
// with an old_format/missing row become closed_skip instead and are not
// gaps, in read-only mode too. --apply repairs the remaining old_format/
// missing rows by calling the existing lib/land-writeback.js CLI with
// --backfill (never hands the ticket in, kind=close degrades to ask, local
// record deduped); at most --limit repairs (default 20), applied only
// after terminal rows have been classified, so a --limit break cannot
// leave a closed ticket counted as a gap.
//
// Exit: 0 = no gaps; 1 = gaps remain; 2 = usage error; 3 = some ticket
// unreadable (takes precedence over 1). Node >= 20.10, built-ins only.
// Fleet binary: $FLEET_BIN, else lib/fleet-read.js fleetBin().

const { execFile, spawnSync } = require('child_process');
const path = require('path');

const fleetRead = require('./lib/fleet-read');
const landFields = require('./lib/land-fields');

const READ_TIMEOUT_MS = 5000;
const READ_CONCURRENCY = 6;
const WRITEBACK_TIMEOUT_MS = 30000;
const GIT_TIMEOUT_MS = 15000;
const DEFAULT_LIMIT = 20;
const TERMINAL_STATES = new Set(['done', 'cancelled', 'failed']);
const ISO_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function usage(stream) {
  stream.write(
    'Usage: node scripts/land-fields-check.js --repo <dir> --target <branch> --since <ISO time or commit>\n' +
    '  [--apply] [--limit <n>] [--json]\n' +
    'Exit: 0 = no gaps; 1 = gaps remain; 2 = usage error; 3 = some ticket unreadable.\n',
  );
}

function parseArgs(argv) {
  const opts = { repo: null, target: null, since: null, apply: false, limit: DEFAULT_LIMIT, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--apply') { opts.apply = true; continue; }
    if (flag === '--json') { opts.json = true; continue; }
    if (!flag || !flag.startsWith('--')) throw new Error(`unknown argument: ${flag || '<missing>'}`);
    const name = flag.slice(2);
    if (!['repo', 'target', 'since', 'limit'].includes(name)) throw new Error(`unknown argument: ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    if (name === 'limit') {
      if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error('--limit must be a positive integer');
      opts.limit = Number(value);
    } else {
      opts[name] = value;
    }
    i += 1;
  }
  for (const [flag, key] of [['--repo', 'repo'], ['--target', 'target'], ['--since', 'since']]) {
    if (typeof opts[key] !== 'string' || !opts[key].trim()) throw new Error(`${flag} is required`);
  }
  return opts;
}

function makeGit(repo) {
  return function git(args) {
    const result = spawnSync('git', ['-C', repo, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (!result || result.error) return { status: 1, stdout: '', stderr: result ? result.error.message : 'git failed' };
    return { status: result.status === null ? 1 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
  };
}

// --since is either an ISO time (git log --since) or a commit (exclusive
// range since..target). Anything else is a usage error, checked before any
// ticket read. Returns { kind: 'date', value } or { kind: 'commit', value }.
function resolveSince(git, since, target) {
  if (ISO_RE.test(since) && Number.isFinite(Date.parse(since))) return { kind: 'date', value: since };
  const check = git(['rev-parse', '--verify', `${since}^{commit}`]);
  if (check.status === 0) return { kind: 'commit', value: since };
  throw new Error(`--since must be an ISO time or a commit, got ${JSON.stringify(since)}`);
}

function listMerges(git, target, since) {
  const args = ['log', '--first-parent', '--merges', '--format=%H%x00%cI'];
  if (since.kind === 'date') args.push(target, `--since=${since.value}`);
  else args.push(`${since.value}..${target}`);
  const result = git(args);
  if (result.status !== 0) throw new Error(`git log on ${target} failed: ${(result.stderr || '').trim()}`);
  const merges = [];
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [sha, at] = line.split('\x00');
    if (/^[0-9a-f]{40}$/.test(sha || '')) merges.push({ sha, at: at || '' });
  }
  return merges;
}

// Every Fleet-Task id the merge brings in (merge^1..merge^2), unique and in
// first-appearance order. Scans commit bodies only, never the merge message.
function extractFleetTasks(git, merge) {
  const log = git(['log', `${merge}^1..${merge}^2`, '--format=%B']);
  if (log.status !== 0) return [];
  const seen = new Set();
  const out = [];
  for (const match of String(log.stdout || '').matchAll(/^Fleet-Task:\s*([0-9A-Z]{26})\s*$/gm)) {
    if (!seen.has(match[1])) { seen.add(match[1]); out.push(match[1]); }
  }
  return out;
}

// The ticket's `task show --json` document may nest the row under `task`
// (fleet-task.readComments shape) or carry it flat; unwrap once, here.
function unwrapTask(doc) {
  if (doc && typeof doc === 'object' && doc.task && typeof doc.task === 'object' && !Array.isArray(doc.task)) {
    return doc.task;
  }
  return doc;
}

function taskComments(task) {
  const comments = Array.isArray(task && task.comments) ? task.comments : [];
  return comments.map((c) => (typeof c === 'string' ? c : (c && typeof c.text === 'string' ? c.text : ''))).filter(Boolean);
}

// ok / old_format / missing from the ticket's comments. Every [land] line
// whose merge equals merge12 is considered, because a backfill only appends:
// a stale v:1 line stays ahead of the complete v:2 line, so first-match-wins
// would report old_format forever and re-post on every --apply. Any complete
// (v:2, all four new fields) line is ok; no complete line but at least one
// matching line is old_format; no matching line at all is missing.
function classifyFromComments(comments, merge12) {
  let fallback = null;
  for (const text of comments) {
    for (const line of String(text).split('\n')) {
      const parsed = landFields.parseLandLine(line);
      if (!parsed || parsed.merge !== merge12) continue;
      const complete = parsed.v === 2
        && typeof parsed.component === 'string' && parsed.component !== ''
        && Array.isArray(parsed.hosts) && parsed.hosts.length > 0
        && landFields.KINDS.includes(parsed.kind)
        && typeof parsed.next === 'string' && parsed.next.trim() !== '';
      if (complete) return { status: 'ok', kind: parsed.kind };
      if (!fallback) fallback = { status: 'old_format', kind: parsed.kind || null };
    }
  }
  return fallback || { status: 'missing', kind: null };
}

function readTaskAsync(binary, taskId, timeoutMs) {
  return new Promise((resolve) => {
    execFile(binary, ['task', 'show', String(taskId), '--json'], {
      encoding: 'utf8', timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) return resolve({ ok: false, error: error.message });
      const doc = fleetRead.sliceJson(stdout);
      if (!doc || Array.isArray(doc)) return resolve({ ok: false, error: 'task show output is not readable JSON' });
      return resolve({ ok: true, task: unwrapTask(doc) });
    });
  });
}

// Fixed-size worker pool: at most `concurrency` reads in flight at once,
// results land back in input order.
async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return results;
}

function summarize(rows) {
  const summary = { total: rows.length, ok: 0, old_format: 0, missing: 0, unreadable: 0, no_task: 0, closed_skip: 0, gaps: 0 };
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(summary, row.status)) summary[row.status] += 1;
  }
  summary.gaps = summary.old_format + summary.missing;
  return summary;
}

function printText(rows, summary) {
  const lines = rows.map((row) => [
    row.task || '-', row.merge, row.at || '-', row.status, row.kind || '-',
    row.applied === true ? 'applied' : (row.applied === false ? 'applied_failed' : ''),
  ].filter(Boolean).join('\t'));
  lines.push(
    `total=${summary.total} ok=${summary.ok} old_format=${summary.old_format} `
    + `missing=${summary.missing} unreadable=${summary.unreadable} no_task=${summary.no_task} `
    + `closed_skip=${summary.closed_skip} gaps=${summary.gaps}`,
  );
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printJson(rows, summary) {
  process.stdout.write(`${JSON.stringify({
    rows: rows.map((row) => {
      const out = { task: row.task || null, merge: row.merge, at: row.at || null, status: row.status, kind: row.kind || null };
      if (row.applied !== undefined) out.applied = row.applied;
      return out;
    }),
    summary,
  })}\n`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) { usage(process.stdout); process.exit(0); }
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    usage(process.stderr);
    process.exit(2);
  }
  const git = makeGit(opts.repo);
  let targetCheck;
  try {
    targetCheck = git(['rev-parse', '--verify', `${opts.target}^{commit}`]);
  } catch {
    targetCheck = { status: 1 };
  }
  if (targetCheck.status !== 0) {
    process.stderr.write(`--target does not resolve in ${opts.repo}: ${opts.target}\n`);
    process.exit(2);
  }
  let since;
  try {
    since = resolveSince(git, opts.since.trim(), opts.target);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  let merges;
  try {
    merges = listMerges(git, opts.target, since);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }

  // Build one row per (merge, task); no_task merges get exactly one row.
  const rows = [];
  for (const { sha, at } of merges) {
    const tasks = extractFleetTasks(git, sha);
    if (tasks.length === 0) {
      rows.push({ task: null, merge: sha.slice(0, 12), at, status: 'no_task', kind: null, _full: sha });
    } else {
      for (const task of tasks) rows.push({ task, merge: sha.slice(0, 12), at, status: null, kind: null, _full: sha });
    }
  }
  const binary = fleetRead.fleetBin();
  const readable = rows.filter((row) => row.task !== null);
  const reads = await mapPool(readable, READ_CONCURRENCY, async (row) => {
    const read = await readTaskAsync(binary, row.task, READ_TIMEOUT_MS);
    if (!read.ok) return { row, status: 'unreadable', kind: null, state: null };
    const cls = classifyFromComments(taskComments(read.task), row.merge);
    return { row, ...cls, state: typeof read.task.state === 'string' ? read.task.state : null };
  });
  for (const { row, status, kind, state } of reads) {
    row.status = status;
    row.kind = kind;
    row._state = state;
  }

  // Terminal tickets with a gap row are closed_skip, not gaps, in every
  // mode. This runs before any --limit cap, so a break below cannot leave
  // a closed ticket unclassified and counted as a gap.
  for (const row of rows) {
    if ((row.status === 'old_format' || row.status === 'missing')
      && TERMINAL_STATES.has(row._state)) {
      row.status = 'closed_skip';
    }
  }

  if (opts.apply) {
    // Everything left in old_format/missing goes through the existing
    // writeback CLI with --backfill, which never hands in and dedupes the
    // local record. Repair order is git-log order (newest first, as
    // listed); merge timestamps can share a second.
    const candidates = rows
      .filter((row) => row.status === 'old_format' || row.status === 'missing');
    const writebackCli = path.join(__dirname, 'lib', 'land-writeback.js');
    let attempted = 0;
    for (const row of candidates) {
      if (attempted >= opts.limit) break;
      attempted += 1;
      const result = spawnSync(process.execPath, [
        writebackCli, '--repo', opts.repo, '--merge', row._full, '--target', opts.target,
        '--fleet-task', row.task, '--cleanup', 'ok', '--backfill',
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: WRITEBACK_TIMEOUT_MS });
      let outcome = null;
      if (!result.error && result.status === 0) {
        try { outcome = JSON.parse(String(result.stdout || '').trim().split('\n')[0] || '{}'); } catch { outcome = null; }
      }
      row.applied = Boolean(outcome && outcome.writeback === 'ok');
      if (row.applied) row.status = 'ok';
    }
  }

  const summary = summarize(rows);
  if (opts.json) printJson(rows, summary); else printText(rows, summary);
  if (summary.unreadable > 0) process.exit(3);
  if (summary.gaps > 0) process.exit(1);
  process.exit(0);
}

if (require.main === module) main();

module.exports = {
  parseArgs,
  resolveSince,
  listMerges,
  extractFleetTasks,
  classifyFromComments,
  taskComments,
  summarize,
  TERMINAL_STATES,
};
