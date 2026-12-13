#!/usr/bin/env node
'use strict';

/**
 * reclaim-stats.js — read-only 7-day reclaim / reopen report (Fleet-Task 01M9G8VWFXS9HMZE51VMNN6F2W).
 *
 * Reads the fleet state dir (AUTOPILOT_FLEET_STATE_DIR, default ~/.local/state/fleet):
 *   - reclaim/<runner id>.json files the courier patrol wrote (no_progress records), and
 *   - reclaim-guard.jsonl, one row per would-be reclaim the lease-reclaim-guard hook saw
 *     ({at, runner_id, task_id, mode, last_progress_ms, has_live_bg}).
 * Prints, for the last N days (default 7):
 *   - how many subagents were reclaimed (or would be reclaimed, warn mode),
 *   - how many of those tasks show a NEW runner afterwards = a reopen,
 *   - the top-5 tasks by reopen count.
 * Runner ids are canonicalized to the hyphen form (`claude-<agent_id>`) before grouping or counting: a reclaim file
 * named `claude:<id>` and one named `claude-<id>` are the same runner. A record with a missing or non-finite
 * at_ms is outside every window and never counts as a later runner.
 * Never writes anything and never calls fleet. Contract: script header; tests: scripts/reclaim-stats.test.js.
 *
 * Usage: node scripts/reclaim-stats.js [--days N] [--json] [--state-dir DIR]
 * Exit: 0 ok (an empty/absent state dir is a zero report, not an error); 2 usage error.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DAY_MS = 24 * 3600 * 1000;

function usage() {
  process.stderr.write('Usage: node scripts/reclaim-stats.js [--days N] [--json] [--state-dir DIR]\n');
  process.exit(2);
}

function parseArgs(argv) {
  const o = { days: 7, json: false, stateDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--days') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1) usage();
      o.days = n;
    } else if (a === '--json') o.json = true;
    else if (a === '--state-dir') {
      o.stateDir = argv[++i];
      if (!o.stateDir || !path.isAbsolute(o.stateDir)) usage();
    } else if (a === '-h' || a === '--help') {
      process.stdout.write(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
      process.exit(0);
    } else usage();
  }
  return o;
}

function stateDir(env) {
  const over = env.AUTOPILOT_FLEET_STATE_DIR;
  if (typeof over === 'string' && path.isAbsolute(over)) return over;
  const home = typeof env.HOME === 'string' && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  return path.join(home, '.local', 'state', 'fleet');
}

// One runner id per agent: `claude:<id>` (the fleet-side session id form) and `claude-<id>` (the local file-name
// form) name the same runner, so every runner string is canonicalized to the hyphen form before it is grouped or
// counted. Mirrors hooks/lib/lease-lib.js canonicalRunnerId; kept local so this script stays dependency-free.
function canonicalRunnerId(id) {
  const s = typeof id === 'string' ? id.trim() : '';
  return s.startsWith('claude:') ? `claude-${s.slice('claude:'.length)}` : s;
}

// One row per reclaim record: {runner, task_id, at_ms, source}. Reads reclaim/ files and the jsonl; anything
// unreadable is skipped, never fatal. A reclaim/<name>.json name is a runner id (`claude-<agent_id>` for older
// rows, `claude:<agent_id>` for the fleet-side session id form); the jsonl runner_id is the matched file name.
// Both forms collapse to one canonical id, and a record with a missing or non-finite at_ms is skipped: it is inside
// no window, and letting it in would store Infinity and let it outrank the task's first record as a later runner.
function readRecords(dir, now, sinceMs) {
  const rows = [];
  let reclaimDir;
  try {
    reclaimDir = fs.readdirSync(path.join(dir, 'reclaim'));
  } catch {
    reclaimDir = [];
  }
  for (const name of reclaimDir) {
    if (!name.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, 'reclaim', name), 'utf8'));
      if (!rec || rec.reason !== 'no_progress' || typeof rec.task_id !== 'string' || !rec.task_id) continue;
      const at = Number.isFinite(rec.at_ms) ? rec.at_ms : null;
      if (at === null || at < sinceMs) continue; // no usable timestamp: this record is outside every window
      rows.push({ runner: canonicalRunnerId(name.slice(0, -'.json'.length)), task_id: rec.task_id, at_ms: at, source: 'reclaim-file' });
    } catch { /* unreadable or malformed record: skip */ }
  }
  try {
    const text = fs.readFileSync(path.join(dir, 'reclaim-guard.jsonl'), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      const at = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
      if (!Number.isFinite(at) || at < sinceMs) continue;
      const runner = typeof row.runner_id === 'string' && row.runner_id ? canonicalRunnerId(row.runner_id) : null;
      const task = typeof row.task_id === 'string' && row.task_id ? row.task_id : null;
      if (!runner || !task) continue;
      rows.push({ runner, task_id: task, at_ms: at, source: 'guard-log', has_live_bg: row.has_live_bg === true ? true : row.has_live_bg === false ? false : null, mode: typeof row.mode === 'string' ? row.mode : null });
    }
  } catch { /* no jsonl: nothing logged (yet) */ }
  return rows;
}

// A task was "reopened" when, after some reclaim record for it, a DIFFERENT runner id appears for the same task.
// One reopen per (task, later runner): a task reclaimed twice by the same runner counts once.
function reopenCounts(rows) {
  const byTask = new Map();
  for (const r of rows) {
    const runner = canonicalRunnerId(r.runner);
    if (!byTask.has(r.task_id)) byTask.set(r.task_id, []);
    byTask.get(r.task_id).push({ ...r, runner });
  }
  const reopened = new Map(); // task_id -> set of later runner ids
  for (const [task, list] of byTask) {
    // A later runner = a runner whose earliest record for this task is newer than the task's earliest record.
    // A runner without a finite earliest time never counts as later: Infinity would outrank every real record.
    const earliest = new Map();
    for (const r of list) {
      if (!Number.isFinite(r.at_ms)) continue; // no usable timestamp: not evidence of a later runner
      earliest.set(r.runner, Math.min(earliest.has(r.runner) ? earliest.get(r.runner) : Infinity, r.at_ms));
    }
    const atValues = [...earliest.values()].filter((n) => Number.isFinite(n));
    if (earliest.size > 1 && atValues.length) {
      const firstAt = Math.min(...atValues);
      const later = new Set([...earliest.keys()].filter((k) => Number.isFinite(earliest.get(k)) && earliest.get(k) > firstAt));
      if (later.size) reopened.set(task, later);
    }
  }
  return reopened;
}

function report(rows, days) {
  const runners = new Set(rows.map((r) => canonicalRunnerId(r.runner)));
  const tasks = new Set(rows.map((r) => r.task_id));
  const reopened = reopenCounts(rows);
  const reopenTotal = [...reopened.values()].reduce((n, s) => n + s.size, 0);
  const top = [...reopened.entries()]
    .map(([task, s]) => ({ task_id: task, reopens: s.size }))
    .sort((a, b) => b.reopens - a.reopens || a.task_id.localeCompare(b.task_id))
    .slice(0, 5);
  return { days, records: rows.length, reclaimed_runners: runners.size, tasks: tasks.size, reopened_tasks: reopened.size, reopens: reopenTotal, top_reopened: top };
}

function main(argv) {
  const o = parseArgs(argv);
  const dir = o.stateDir || stateDir(process.env);
  const now = Date.now();
  const rows = readRecords(dir, now, now - o.days * DAY_MS);
  const rep = report(rows, o.days);
  if (o.json) {
    process.stdout.write(`${JSON.stringify(rep, null, 2)}\n`);
    return;
  }
  process.stdout.write(`reclaim stats, last ${rep.days} day(s), state dir ${dir}\n`);
  process.stdout.write(`records: ${rep.records}\n`);
  process.stdout.write(`reclaimed (or would-be reclaimed) subagents: ${rep.reclaimed_runners}\n`);
  process.stdout.write(`tasks touched: ${rep.tasks}\n`);
  process.stdout.write(`reopened tasks (a new runner after the reclaim): ${rep.reopened_tasks} (${rep.reopens} reopens)\n`);
  if (!rep.top_reopened.length) {
    process.stdout.write('top reopened tasks: none\n');
    return;
  }
  process.stdout.write('top 5 reopened tasks:\n');
  for (const t of rep.top_reopened) process.stdout.write(`  ${t.reopens}  ${t.task_id}\n`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`reclaim-stats: ${e && e.message ? e.message : String(e)}\n`);
    process.exit(1);
  }
}

module.exports = { readRecords, reopenCounts, report, stateDir, canonicalRunnerId };