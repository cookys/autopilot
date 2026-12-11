#!/usr/bin/env node
'use strict';

// task-attempts.js — read-only count of failure lines per task chain and phase.
//
//   node scripts/task-attempts.js [--since <Nh>] [--task <id>] [--json]
//
// Default window is 24h. Tasks are this seat's `fleet tasks --mine --json` rows whose ULID
// time falls in the window, or the one `--task`. Comments are read from the supersedes chain
// (the chain head is the row key) and from task-failures.jsonl in the stage-event state dir.
// Each listed task has 實作 and 合併: counted = distinct numbered lines (kind + run),
// uncounted = distinct `-` lines, unknown = an unresolved `?` or a chain that could not be read.
// A `?` is resolved when a later numbered line has the same run. An unreadable chain reports
// counted and uncounted as null, never 0. Tasks with no failure line are omitted.
// Exit 0. Bad arguments exit 2. This script never writes fleet.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const fleetTask = require('./lib/fleet-task');
const { stateDir, parseFailLine, loadFailHistory, FAIL_PHASES } = require('./lib/stage-event');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function ulidMs(id) {
  let t = 0;
  const prefix = String(id || '').slice(0, 10);
  if (prefix.length < 10) return null;
  for (const ch of prefix) {
    const i = CROCKFORD.indexOf(ch);
    if (i < 0) return null;
    t = t * 32 + i;
  }
  return t;
}

function readJsonl() {
  const file = path.join(stateDir(), 'task-failures.jsonl');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
    } catch { /* skip a torn row */ }
  }
  return rows;
}

function listMine() {
  const run = spawnSync(fleetTask.bin(), ['tasks', '--mine', '--json'], {
    encoding: 'utf8',
    timeout: 8000,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error || run.status !== 0) return null;
  try {
    const parsed = JSON.parse(run.stdout || '');
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function taskIdOf(row) {
  if (!row || typeof row !== 'object') return '';
  if (typeof row.task_id === 'string') return row.task_id.trim();
  if (typeof row.id === 'string') return row.id.trim();
  return '';
}

function summarize(texts, unreadable) {
  const phases = {};
  for (const phase of FAIL_PHASES) {
    if (unreadable) {
      phases[phase] = { counted: null, uncounted: null, unknown: true };
      continue;
    }
    const numbered = new Set();
    const dashes = new Set();
    const questionAt = new Map();
    const numberAt = new Map();
    let ord = 0;
    for (const text of texts) {
      for (const line of String(text).split('\n')) {
        const parsed = parseFailLine(line);
        if (!parsed || parsed.phase !== phase) continue;
        const key = `${parsed.kind}\n${parsed.eventId}`;
        if (parsed.slot === '-') dashes.add(key);
        else if (parsed.slot === '?') {
          questionAt.set(parsed.eventId, ord);
        } else if (parsed.n != null) {
          numbered.add(key);
          numberAt.set(parsed.eventId, ord);
        }
        ord += 1;
      }
    }
    let unknown = false;
    for (const [run, at] of questionAt) {
      const later = numberAt.get(run);
      if (later == null || later < at) unknown = true;
    }
    phases[phase] = { counted: numbered.size, uncounted: dashes.size, unknown };
  }
  return phases;
}

function interesting(phases) {
  return FAIL_PHASES.some((phase) => {
    const row = phases[phase];
    return row.unknown || row.counted > 0 || row.uncounted > 0;
  });
}

function attempts({ sinceHours, taskId, now }) {
  const windowMs = sinceHours * 60 * 60 * 1000;
  const floor = now - windowMs;
  let ids = [];
  if (taskId) ids = [taskId];
  else {
    const mine = listMine();
    if (!mine) return { ok: false, error: 'tasks-unreadable', since: `${sinceHours}h`, tasks: [] };
    for (const row of mine) {
      const id = taskIdOf(row);
      const ms = ulidMs(id);
      if (id && ms != null && ms >= floor && ms <= now) ids.push(id);
    }
  }

  const jsonl = readJsonl();
  const tasks = [];
  const seenHeads = new Set();
  for (const id of ids) {
    const history = loadFailHistory(id);
    if (seenHeads.has(history.head)) continue;
    seenHeads.add(history.head);
    const member = new Set([history.head, id, ...history.members]);
    const texts = history.texts.slice();
    for (const row of jsonl) {
      if (!member.has(String(row.task || ''))) continue;
      if (typeof row.line === 'string' && row.line) texts.push(row.line);
    }
    const phases = summarize(texts, history.unreadable);
    if (!interesting(phases)) continue;
    tasks.push({ task: history.head, phases });
  }
  tasks.sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0));
  return { ok: true, since: `${sinceHours}h`, tasks };
}

function printHuman(report) {
  for (const task of report.tasks) {
    for (const phase of FAIL_PHASES) {
      const row = task.phases[phase];
      const counted = row.counted == null ? 'unknown' : String(row.counted);
      const uncounted = row.uncounted == null ? 'unknown' : String(row.uncounted);
      process.stdout.write(`${task.task}\t${phase}\tcounted=${counted}\tuncounted=${uncounted}\tunknown=${row.unknown ? 'yes' : 'no'}\n`);
    }
  }
}

function main(argv) {
  let sinceText = '24h';
  let taskId = '';
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') { json = true; continue; }
    if (arg !== '--since' && arg !== '--task') {
      process.stderr.write(`task-attempts: unknown arg ${arg}\n`);
      return 2;
    }
    const next = argv[i + 1];
    if (!next || !next.trim() || next.startsWith('--')) {
      process.stderr.write(`task-attempts: ${arg} needs a value\n`);
      return 2;
    }
    i += 1;
    if (arg === '--since') sinceText = next;
    else taskId = next;
  }
  const match = /^(\d+)h$/.exec(sinceText);
  if (!match || Number(match[1]) <= 0) {
    process.stderr.write('task-attempts: --since must look like 24h\n');
    return 2;
  }
  const report = attempts({ sinceHours: Number(match[1]), taskId, now: Date.now() });
  if (json) process.stdout.write(`${JSON.stringify(report)}\n`);
  else if (!report.ok) process.stdout.write('unknown\n');
  else printHuman(report);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { attempts, ulidMs };
