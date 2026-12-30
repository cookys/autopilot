#!/usr/bin/env node
'use strict';
// fleet-rows — the Fleet tab's slim reader for `fleet tasks --tree --json` (Fleet-Task 01MAC952QEF7E4W1HDTNW5MS0W).
// The hub's raw tree is ~20 MB, almost all of it per-task comments, while the pane refuses anything over
// FLEET_MAX_BYTES (2 MB) — so every 30 s poll read nothing and the summary drew zeros. This script runs the
// same command (FLEET_BIN overrides the binary, tests only) and prints one JSON array carrying only the
// fields the pane reads per row; `title` and `progress` keep just their first non-empty line, at most
// 400 characters, cut on code points so a surrogate pair or CJK character is never halved.
// The drop rules mirror mods/live/fleet.ts `parseFleetTasks` exactly, so parsing this output equals
// parsing the raw tree: terminal rows (done, declined, cancelled, canceled) are gone; `observed_run`
// rows keep only task_id / kind / state / parent_task_id — parseFleetTasks still reads live ones as
// wait-on-child evidence, and a live childless row's parent id must survive; failed and lost rows stay.
// Exit codes: the fleet exit code passes through, with the first line of its stderr on our stderr; a
// spawn failure, unparsable output or a non-array is one reason line on stderr and exit 1.
const { spawnSync } = require('node:child_process');

// --no-comments: the pane reads no comment, and without it the hub sends the whole table (25 MB against 1.6 MB with the same rows and fields).
const FLEET_TASKS_ARGV = ['tasks', '--tree', '--json', '--no-comments']; // fixed argv; only the binary is overridable
const TIMEOUT_MS = 20_000;
const MAX_BUFFER = 256 * 1024 * 1024;
const FIELD_MAX_CHARS = 400;
const KEEP = ['task_id', 'kind', 'state', 'parent_task_id', 'assignee', 'title', 'progress', 'observed_at', 'progress_at', 'updated_at', 'activity_at', 'updated_ms', 'watch_ids'];
const OBSERVED_RUN_KEEP = ['task_id', 'kind', 'state', 'parent_task_id'];
const TERMINAL = new Set(['done', 'declined', 'cancelled', 'canceled']);

const bin = process.env.FLEET_BIN || 'fleet'; // the repo's existing fleet-binary override (usage-week-report.js)
const run = spawnSync(bin, FLEET_TASKS_ARGV, { maxBuffer: MAX_BUFFER, timeout: TIMEOUT_MS });
if (run.error) {
  process.stderr.write('fleet-rows: cannot run ' + bin + ': ' + (run.error.message || run.error) + '\n');
  process.exit(1);
}
if (run.status !== 0) {
  const why = String(run.stderr || '').split('\n')[0];
  if (why !== '') process.stderr.write(why + '\n');
  process.exit(run.status === null ? 1 : run.status);
}
let data;
try {
  data = JSON.parse(run.stdout);
} catch (e) {
  process.stderr.write('fleet-rows: fleet tasks output is not JSON: ' + (e && e.message ? e.message : String(e)) + '\n');
  process.exit(1);
}
if (!Array.isArray(data)) {
  process.stderr.write('fleet-rows: fleet tasks output is not a JSON array\n');
  process.exit(1);
}

const firstLine = (s) => s.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
const cap = (s) => { const chars = [...s]; return chars.length <= FIELD_MAX_CHARS ? s : chars.slice(0, FIELD_MAX_CHARS).join(''); };
const out = [];
for (const row of data) {
  if (typeof row !== 'object' || row === null) continue; // parseFleetTasks skips these too
  const state = (typeof row.state === 'string' ? row.state : '').trim().toLowerCase();
  if (TERMINAL.has(state)) continue;
  const observed = row.kind === 'observed_run';
  const slim = {};
  for (const key of (observed ? OBSERVED_RUN_KEEP : KEEP)) {
    if (row[key] !== undefined) slim[key] = row[key]; // a field the row does not carry is not printed
  }
  if (!observed) {
    if (typeof slim.title === 'string') slim.title = cap(firstLine(slim.title));
    if (typeof slim.progress === 'string') slim.progress = cap(firstLine(slim.progress));
  }
  out.push(slim);
}
process.stdout.write(JSON.stringify(out) + '\n');
