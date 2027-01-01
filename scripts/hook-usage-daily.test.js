'use strict';
// hook-usage-daily.sh: pull (--task from arg or AUTOPILOT_USAGE_PUSH_TASK) then report, saving a dated copy under
// <state>/usage-inbox/reports/. Cases: a failing pull still prints the report and exits non-zero; a missing task id
// exits non-zero and says so; the happy path is re-runnable (second run: exists, not fetched) and writes the snapshot,
// whose content matches what was printed, with no .partial residue; an unwritable reports path still prints the report.
// Every case runs a fake fleet and a throwaway AUTOPILOT_STATE_DIR — no network, no real files.
// Negative control: the same happy-path command with the pull failure removed (working fleet) exits 0 — the non-zero
// above is the broken pull, not the wrapper plumbing.
require('./lib/test-tmp').isolateTmp('hud-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SH = path.join(__dirname, 'hook-usage-daily.sh');
const REPORT = path.join(__dirname, 'hook-usage-report.js');
const TASK = '01M9DWW1Q36JCQ6TQKVRPDHSE2';
const NOW = Date.UTC(2026, 11, 25, 9, 0, 0);
const HOOK_ROW = { schema: 'hook_usage/1', hour: '2026-12-24T20:00:00Z', host: 'host-a', os_user: 'root', seat: 'a-1', hook: 'prettier', runs: 4, blocked: 0, warned: 0, timeouts: 0, fail_open: 0, cpu_s: 1.5, timed_runs: 4, hist: { 39: 4 }, in_chain: false };

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hook-daily-'));

// fleet.sh: task show answers with one hook-usage comment (or fails when FAKE_FAIL=1); fetch writes a pack row.
function fakeFleet(dir) {
  const fake = path.join(dir, 'fleet.sh');
  fs.writeFileSync(fake, [
    '#!/usr/bin/env bash',
    'if [ "${FAKE_FAIL:-}" = 1 ]; then echo "fleet: broken" >&2; exit 3; fi',
    'if [ "$1" = task ]; then',
    `  printf '%s\\n' '{"task":{"id":"${TASK}","comments":[{"text":"hook-usage host-a 2026-12-24 ref=${'a'.repeat(64)}","at":"2026-12-24T21:00:00Z"}]}}'`,
    '  exit 0',
    'fi',
    'if [ "$1" = fetch ]; then',
    '  i=3; while [ $i -le $# ]; do if [ "${!i}" = --dest ]; then j=$((i+1)); printf \'%s\\n\' "$FAKE_ROW" > "${!j}"; fi; i=$((i+1)); done',
    '  exit 0',
    'fi',
    'echo "fake-fleet: unknown command $1" >&2',
    'exit 2',
    '',
  ].join('\n'), { mode: 0o755 });
  return fake;
}

function envFor(dir, extra) {
  return Object.assign({}, process.env, {
    HOME: path.join(dir, 'home'),
    AUTOPILOT_STATE_DIR: path.join(dir, 'state'),
    FLEET_BIN: fakeFleet(dir),
    FAKE_ROW: JSON.stringify(HOOK_ROW),
    HOOK_USAGE_REPORT_NOW: String(NOW),
    AUTOPILOT_USAGE_PUSH_TASK: TASK,
  }, extra || {});
}

const daily = (env, args) => spawnSync('bash', [SH, ...(args || [])], { encoding: 'utf8', env });

const snapshotName = (dir) => {
  const reports = path.join(dir, 'state', 'usage-inbox', 'reports');
  const names = fs.readdirSync(reports).filter((n) => /^hook-usage-\d{4}-\d{2}-\d{2}\.txt$/.test(n));
  assert.strictEqual(names.length, 1, `exactly one dated snapshot: ${names}`);
  return path.join(reports, names[0]);
};

test('happy path: pull then report, snapshot saved; re-run is idempotent (exists, not fetched)', () => {
  const dir = mk();
  const env = envFor(dir);
  const first = daily(env);
  assert.strictEqual(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes('fetched\thost-a\thook-usage\t2026-12-24'), 'the pull output passes through');
  assert.ok(first.stdout.includes('== host-a =='), 'the report follows');
  const reportFile = snapshotName(dir);
  const snapshot = fs.readFileSync(reportFile, 'utf8');
  assert.ok(first.stdout.endsWith(snapshot), 'snapshot content matches what was printed');
  const second = daily(env);
  assert.strictEqual(second.status, 0, second.stderr);
  assert.ok(second.stdout.includes('exists\thost-a'), 'second run reuses the pulled pack');
  assert.ok(second.stdout.includes('== host-a =='));
  snapshotName(dir); // still exactly one dated snapshot after the re-run
  const leftovers = fs.readdirSync(path.dirname(reportFile)).filter((n) => n.endsWith('.partial'));
  assert.deepStrictEqual(leftovers, [], 'no .partial residue after the runs');
});

test('unwritable reports path: the report is still printed and the save failure only warns', () => {
  const dir = mk();
  const inbox = path.join(dir, 'state', 'usage-inbox');
  fs.mkdirSync(path.join(inbox, 'host-a'), { recursive: true });
  fs.writeFileSync(path.join(inbox, 'host-a', 'hook-usage-2026-12-24-old.jsonl'), `${JSON.stringify(HOOK_ROW)}\n`);
  // A file where the reports directory belongs: mkdir -p and the save both fail, even when running as root.
  fs.writeFileSync(path.join(inbox, 'reports'), 'not a directory');
  const r = daily(envFor(dir));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('== host-a =='), 'the report is still printed');
  assert.ok(r.stdout.includes('root\tprettier\t4'), 'with the full table');
  assert.ok(r.stderr.includes('could not write'), 'the save failure warns on stderr');
  assert.strictEqual(fs.readFileSync(path.join(inbox, 'reports'), 'utf8'), 'not a directory', 'the blocking file is untouched');
});

test('failing pull: non-zero exit, stderr says so, the report still runs on existing data', () => {
  const dir = mk();
  const inbox = path.join(dir, 'state', 'usage-inbox');
  fs.mkdirSync(path.join(inbox, 'host-a'), { recursive: true });
  fs.writeFileSync(path.join(inbox, 'host-a', 'hook-usage-2026-12-24-old.jsonl'), `${JSON.stringify(HOOK_ROW)}\n`);
  const env = envFor(dir, { FAKE_FAIL: '1' });
  const r = daily(env);
  assert.strictEqual(r.status, 3, 'the pull exit code propagates');
  assert.ok(r.stderr.includes('usage-inbox-pull failed (exit 3)'), 'the failure is printed');
  assert.ok(r.stdout.includes('== host-a =='), 'existing data is still reported');
  assert.ok(r.stdout.includes('root\tprettier\t4'), 'the pre-existing row is in the table');
  assert.ok(fs.existsSync(snapshotName(dir)), 'snapshot still written');
});

test('no task id: non-zero with a clear message, report still printed', () => {
  const dir = mk();
  const env = envFor(dir);
  delete env.AUTOPILOT_USAGE_PUSH_TASK;
  const r = daily(env);
  assert.strictEqual(r.status, 2);
  assert.ok(r.stderr.includes('no fleet task id'), r.stderr);
  assert.ok(r.stdout.includes('無資料'), 'empty state: the report says so');
  const withArg = daily(envFor(dir), [TASK]);
  assert.strictEqual(withArg.status, 0, withArg.stderr);
  assert.ok(withArg.stdout.includes('== host-a =='), 'the task id as first argument drives the pull');
});

test('negative control: the same wrapper with a healthy pull exits 0 (the non-zero above is the broken pull)', () => {
  const dir = mk();
  const r = daily(envFor(dir));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('== host-a =='));
  // And the report CLI alone stays read-only: nothing outside the state dir was touched (HOME only gained nothing).
  assert.ok(!fs.existsSync(path.join(dir, 'home', '.local')), 'report writes nothing under HOME');
});
