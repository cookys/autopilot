'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/land-branch.test.js
// land-branch.js merge writeback: one fleet comment line + one local JSONL record per landed merge.
// Reverse cases (removing the writeback call or the task-id resolution makes these red):
//   with a Fleet-Task trailer the fleet ticket gets exactly one `[land] merge=...` comment and the
//   state dir gets exactly one land-records.jsonl line with the same fields
//   with no task id at all (arg empty, no trailer) the writeback is skipped: no fleet call, no record,
//   output says task unknown (negative control)
//   when the fleet CLI fails the merge still lands (exit 0) and the output says writeback failed
// Fixture remotes are local bare repos; the sandbox lockdown on the file transport is dropped here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LAND_BRANCH = path.join(__dirname, 'land-branch.js');
const TASK_ID = '01M9GB2AN9A20M8P01Z64NRXK9';

const GIT = ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];

// The sandbox exports protocol.file.allow=never via GIT_CONFIG_* and an empty
// GIT_ALLOW_PROTOCOL; fixture remotes are local bare repos, so drop both lockdowns
// for every git call here (same as land-branch.test.sh / m6-autoplan.test.sh).
// GIT_CONFIG_GLOBAL points at the repo's fixed test identity so land-branch.js's own
// merge commit can be authored without reading the operator's real git config.
function gitEnv() {
  const e = {
    ...process.env,
    GIT_CONFIG_COUNT: '0',
    GIT_CONFIG_GLOBAL: path.join(__dirname, 'lib', 'test-gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  delete e.GIT_ALLOW_PROTOCOL;
  return e;
}

function git(args, cwd) {
  const result = spawnSync(GIT[0], [...GIT.slice(1), ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv(),
  });
  assert.strictEqual(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'land-branch-test-'));
}

// makeRepo: bare remote + clone, develop pushed, feat/land one commit ahead carrying
// the Fleet-Task trailer (or not, when withTrailer is false). Clone left on develop.
function makeRepo(dir, { withTrailer = true } = {}) {
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  git(['init', '-q', '--bare', bare]);
  git(['clone', '-q', bare, work]);
  git(['checkout', '-q', '-b', 'develop'], work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'base\n');
  git(['add', 'a.txt'], work);
  git(['commit', '-qm', 'base'], work);
  git(['push', '-q', '-u', 'origin', 'develop'], work);
  git(['checkout', '-q', '-b', 'feat/land'], work);
  fs.writeFileSync(path.join(work, 'b.txt'), 'feature\n');
  git(['add', 'b.txt'], work);
  const message = withTrailer ? `feature\n\nFleet-Task: ${TASK_ID}\n` : 'feature\n';
  git(['commit', '-qm', message], work);
  git(['checkout', '-q', 'develop'], work);
  return { bare, work };
}

// A fake fleet that records every `task comment` call; fail makes it exit 1.
function fakeFleet(dir, { fail = false } = {}) {
  const log = path.join(dir, 'fleet-calls.log');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = task ] && [ "$2" = comment ]; then
  printf '%s %s %s\\n' "$3" "$4" "$5" >> "${log}"
fi
${fail ? 'exit 1' : 'exit 0'}
`, { mode: 0o755 });
  return { bin, log };
}

function runLand(work, { fleetBin, stateDir, fleetTask = TASK_ID }) {
  const body = path.join(work, '..', 'body.txt');
  const review = path.join(work, '..', 'review.json');
  fs.writeFileSync(body, 'land the reviewed branch\n');
  fs.writeFileSync(review, JSON.stringify({ verdict: 'SHIP-AS-IS', model: 'grok-4.7', runner: 'test-runner' }));
  const env = {
    ...gitEnv(),
    FLEET_BIN: fleetBin,
    AUTOPILOT_STATE_DIR: stateDir,
    LAND_BRANCH_SUITES_CMD: '["true"]',
    LAND_BRANCH_CHECK_CMDS: '[]',
  };
  const result = spawnSync('node', [
    LAND_BRANCH,
    '--branch', 'feat/land',
    '--review-json', review,
    '--fleet-task', fleetTask,
    '--body-file', body,
    '--review-generation', '1',
    '--base-ref', 'origin/develop',
    '--suites', 'none',
    '--push',
  ], { cwd: work, encoding: 'utf8', env, timeout: 60000 });
  if (result.status !== 0) {
    // Print the script's log tail so a failure is diagnosable from the test output.
    let out = {};
    try { out = JSON.parse(result.stdout); } catch { /* not JSON */ }
    let logTail = '';
    if (out.log) { try { logTail = fs.readFileSync(out.log, 'utf8').split('\n').slice(-15).join('\n'); } catch { /* gone */ } }
    throw new Error(`land exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}\nlog tail:\n${logTail}`);
  }
  return result;
}

test('landed merge writes one fleet comment and one local record', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, stateDir });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'ok');

    // Exactly one fleet comment, in the fixed one-line format.
    const calls = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(calls.length, 1, `expected one fleet call, got: ${calls.join(' | ')}`);
    // The fake records `task comment <id> <text>`; the text is the last two fields.
    const match = /^01M9GB2AN9A20M8P01Z64NRXK9 (\[land\] .*)$/.exec(calls[0]);
    assert.ok(match, `unexpected fleet call shape: ${calls[0]}`);
    const text = match[1];
    assert.match(text, /^\[land\] merge=[0-9a-f]{12} target=feat\/land cleanup=ok train=none$/);
    assert.strictEqual(text.split(' ')[1].slice('merge='.length), out.sha.slice(0, 12));

    // Exactly one JSONL record with the same fields.
    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1, `expected one record, got ${records.length}`);
    const record = JSON.parse(records[0]);
    assert.strictEqual(record.task, TASK_ID);
    assert.strictEqual(record.merge, out.sha.slice(0, 12));
    assert.strictEqual(record.target, 'feat/land');
    assert.strictEqual(record.cleanup, 'ok');
    assert.strictEqual(record.train, 'none');
    assert.ok(typeof record.at === 'string' && record.at.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no task id anywhere: writeback skipped, task unknown (negative control)', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir, { withTrailer: false });
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    // --fleet-task is required by the contract but may be a non-id token; with no trailer
    // on the commits there is nothing to resolve, so the writeback must be skipped.
    const result = runLand(work, { fleetBin: fleet.bin, stateDir, fleetTask: 'not-an-id' });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'skipped');
    assert.strictEqual(out.task, 'unknown');

    // No fleet call and no record file: nothing was written anywhere.
    assert.ok(!fs.existsSync(fleet.log), 'fleet must not have been called');
    assert.ok(!fs.existsSync(path.join(stateDir, 'land-records.jsonl')), 'no record must be written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fleet failure does not fail the land: writeback failed (negative control)', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { fail: true });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, stateDir });

    // The merge itself must succeed even when the fleet write fails.
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'failed');
    // No unexpected stderr: the failure is signalled only through the output field.
    assert.ok(!/writeback/.test(result.stderr || ''), `unexpected stderr: ${result.stderr}`);

    // The local record is still written.
    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1);
    assert.strictEqual(JSON.parse(records[0]).task, TASK_ID);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});