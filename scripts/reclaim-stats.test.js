#!/usr/bin/env node
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, 'reclaim-stats.js');
const DAY = 24 * 3600 * 1000;

// Three records for one task, two runners: the second runner is one reopen. Plus one older record outside the
// window and one unrelated task, to prove the window and the grouping.
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reclaim-stats-'));
  const state = path.join(dir, 'fleet-state');
  fs.mkdirSync(path.join(state, 'reclaim'), { recursive: true });
  const now = Date.now();
  const rec = (name, taskId, atMs) => fs.writeFileSync(path.join(state, 'reclaim', `${name}.json`),
    JSON.stringify({ task_id: taskId, reason: 'no_progress', at_ms: atMs, last_progress_ms: atMs - 60000 }));
  const TASK_A = '01M9G8VWFXS9HMZE51VMNN6F2W';
  const TASK_B = '01M8YECCBY1D3TY3K26JRCZN6H';
  rec('claude-runner-one', TASK_A, now - 5 * DAY);
  rec('claude-runner-two', TASK_A, now - 3 * DAY);
  rec('claude-runner-three', TASK_A, now - 1 * DAY); // same task, third runner: two reopens
  rec('claude-runner-old', TASK_B, now - 30 * DAY); // outside a 7-day window
  fs.writeFileSync(path.join(state, 'reclaim-guard.jsonl'),
    [
      JSON.stringify({ at: new Date(now - 2 * DAY).toISOString(), runner_id: 'claude:runner-one', task_id: TASK_A, mode: 'warn', last_progress_ms: now - 5 * DAY, has_live_bg: true }),
      JSON.stringify({ at: new Date(now - 40 * DAY).toISOString(), runner_id: 'claude:stale', task_id: TASK_A, mode: 'warn', last_progress_ms: null, has_live_bg: null }), // outside window; same task as the file runners: no reopen of its own
      'not json', // malformed line: skipped, not fatal
    ].join('\n') + '\n');
  return { dir, state, TASK_A, TASK_B };
}

function run(args, stateDir) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, AUTOPILOT_FLEET_STATE_DIR: stateDir },
  });
  return r;
}

test('two records of one task under two runners count as exactly one reopen', () => {
  // The minimal case the task names: three fixtures, two of them the same task with a different runner.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reclaim-stats-min-'));
  const state = path.join(dir, 'fleet-state');
  fs.mkdirSync(path.join(state, 'reclaim'), { recursive: true });
  const now = Date.now();
  const TASK = '01M9G8VWFXS9HMZE51VMNN6F2W';
  const OTHER = '01M8YECCBY1D3TY3K26JRCZN6H';
  fs.writeFileSync(path.join(state, 'reclaim', 'claude-runner-x.json'),
    JSON.stringify({ task_id: TASK, reason: 'no_progress', at_ms: now - 2 * DAY, last_progress_ms: now - 3 * DAY }));
  fs.writeFileSync(path.join(state, 'reclaim', 'claude-runner-y.json'),
    JSON.stringify({ task_id: TASK, reason: 'no_progress', at_ms: now - 1 * DAY, last_progress_ms: now - 2 * DAY }));
  fs.writeFileSync(path.join(state, 'reclaim', 'claude-runner-z.json'),
    JSON.stringify({ task_id: OTHER, reason: 'no_progress', at_ms: now - 1 * DAY, last_progress_ms: now - 2 * DAY }));
  const r = run(['--days', '7', '--json', '--state-dir', state], state);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.records, 3);
  assert.equal(j.reclaimed_runners, 3);
  assert.equal(j.reopened_tasks, 1); // TASK only
  assert.equal(j.reopens, 1); // runner-y after runner-x: one reopen
  assert.deepEqual(j.top_reopened, [{ task_id: TASK, reopens: 1 }]);
});

test('the same runner reclaimed twice is not a reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reclaim-stats-same-'));
  const state = path.join(dir, 'fleet-state');
  fs.mkdirSync(path.join(state, 'reclaim'), { recursive: true });
  const now = Date.now();
  const TASK = '01M9G8VWFXS9HMZE51VMNN6F2W';
  // One reclaim file plus a guard-log row for the SAME runner id: one runner, no reopen.
  fs.writeFileSync(path.join(state, 'reclaim', 'claude-runner-x.json'),
    JSON.stringify({ task_id: TASK, reason: 'no_progress', at_ms: now - 2 * DAY, last_progress_ms: now - 3 * DAY }));
  fs.writeFileSync(path.join(state, 'reclaim-guard.jsonl'),
    JSON.stringify({ at: new Date(now - 1 * DAY).toISOString(), runner_id: 'claude-runner-x', task_id: TASK, mode: 'warn', last_progress_ms: null, has_live_bg: null }) + '\n');
  const j = JSON.parse(run(['--days', '7', '--json', '--state-dir', state], state).stdout);
  assert.equal(j.records, 2);
  assert.equal(j.reclaimed_runners, 1);
  assert.equal(j.reopened_tasks, 0);
  assert.equal(j.reopens, 0);
  assert.deepEqual(j.top_reopened, []);
});

test('text report counts reclaims and reopens inside the window', () => {
  const ctx = setup();
  const r = run(['--days', '7', '--state-dir', ctx.state], ctx.state);
  assert.equal(r.status, 0, r.stderr);
  // window records: 3 reclaim files + 1 jsonl row for TASK_A; TASK_B's records are 30/40 days old.
  assert.match(r.stdout, /records: 4/);
  // distinct runners in the window: runner-one, runner-two, runner-three, claude:runner-one = 4.
  assert.match(r.stdout, /reclaimed \(or would-be reclaimed\) subagents: 4/);
  // TASK_A seen by two runner ids (claude-* files and the claude:* jsonl row are different runner strings for the
  // same agent, but they are distinct runner ids to this counter): reopened.
  assert.match(r.stdout, /reopened tasks \(a new runner after the reclaim\): 1 \(\d+ reopens\)/);
  assert.match(r.stdout, new RegExp(`  \\d+  ${ctx.TASK_A}`));
});

test('json report carries the same numbers and the top-5 list', () => {
  const ctx = setup();
  const r = run(['--days', '7', '--json', '--state-dir', ctx.state], ctx.state);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.days, 7);
  assert.equal(j.records, 4);
  assert.equal(j.reclaimed_runners, 4);
  assert.ok(j.reopened_tasks >= 1);
  assert.ok(Array.isArray(j.top_reopened));
  assert.equal(j.top_reopened[0].task_id, ctx.TASK_A);
  assert.ok(j.top_reopened[0].reopens >= 1);
});

test('--days widens the window and picks up the old records', () => {
  const ctx = setup();
  const r = run(['--days', '60', '--json', '--state-dir', ctx.state], ctx.state);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.records, 6); // + TASK_B file (30d) + TASK_B jsonl row (40d)
  assert.ok(j.top_reopened.some((t) => t.task_id === ctx.TASK_B) === false, 'TASK_B has one runner: no reopen');
});

test('an absent state dir is a zero report, not an error; usage errors exit 2', () => {
  const ctx = setup();
  const missing = path.join(ctx.dir, 'no-such-state');
  const r = run(['--state-dir', missing], missing);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(run(['--json', '--state-dir', missing], missing).stdout);
  assert.equal(j.records, 0);
  assert.equal(j.reclaimed_runners, 0);
  assert.equal(j.top_reopened.length, 0);

  const bad = run(['--days', '0'], ctx.state);
  assert.equal(bad.status, 2);
  const bad2 = run(['--nonsense'], ctx.state);
  assert.equal(bad2.status, 2);
});

test('read-only: the state dir is untouched', () => {
  const ctx = setup();
  const before = fs.readdirSync(ctx.state, { recursive: true }).sort().map((f) => `${f}:${fs.statSync(path.join(ctx.state, f)).mtimeMs}`);
  const r = run(['--days', '7', '--state-dir', ctx.state], ctx.state);
  assert.equal(r.status, 0);
  const after = fs.readdirSync(ctx.state, { recursive: true }).sort().map((f) => `${f}:${fs.statSync(path.join(ctx.state, f)).mtimeMs}`);
  assert.deepEqual(after, before);
});