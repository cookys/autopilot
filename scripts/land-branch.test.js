'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/land-branch.test.js
// land-branch.js merge writeback: one fleet comment line + one local JSONL record per landed merge.
// Reverse cases (removing the writeback call or the task-id resolution makes these red):
//   with a Fleet-Task trailer the fleet ticket gets exactly one `[land] merge=...` comment and the
//   state dir gets exactly one land-records.jsonl line with the same fields; the task id comes
//   from the --fleet-task arg, the branch-commit trailer, or a trailer-only merge (extractFleetTask)
//   with no task id at all (arg non-id, no trailer anywhere) the writeback is skipped: no fleet call,
//   no record, output says task unknown; a Fleet-Task commit on the target branch's own history
//   (HEAD^1) must NOT be picked up (range scoped to HEAD^1..HEAD^2)
//   when the fleet CLI fails the merge still lands (exit 0) and the output says writeback failed
//   target= is the merge target branch (origin/develop -> develop), not the source branch
//   the cleanup field reports the real outcome: partial:not-pushed without --push,
//   cleanup=ok with every key=value token space-free after a clean reap
// Fixture remotes are local bare repos; the sandbox lockdown on the file transport is dropped here.
// Every land runs under a temp HOME with the fake fleet dir prepended to PATH (spec: the real
// home's Claude state is never read). FLEET_BIN points at the fake for most cases; one case
// drops it so the fake resolves through `fleet` on PATH, the production resolution path.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LAND_BRANCH = path.join(__dirname, 'land-branch.js');
const TASK_ID = '01M9GB2AN9A20M8P01Z64NRXK9';
const TARGET_TASK = '01M9GB2AN9A20M8P01Z64NRXK7';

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
// the Fleet-Task trailer (or not, when withTrailer is false). develop optionally gets
// one extra commit with a DIFFERENT Fleet-Task trailer (targetTask): the trailer
// extractor must not pick it up — it lives on HEAD^1, outside HEAD^1..HEAD^2.
// Clone left on develop.
function makeRepo(dir, { withTrailer = true, targetTask = null } = {}) {
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  git(['init', '-q', '--bare', bare]);
  git(['clone', '-q', bare, work]);
  git(['checkout', '-q', '-b', 'develop'], work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'base\n');
  git(['add', 'a.txt'], work);
  git(['commit', '-qm', 'base'], work);
  if (targetTask) {
    fs.writeFileSync(path.join(work, 'target-only.txt'), 'target history\n');
    git(['add', 'target-only.txt'], work);
    git(['commit', '-qm', `target history\n\nFleet-Task: ${targetTask}\n`], work);
  }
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
// Other verbs (`task update`, used by the stage-event merged line) exit 0 and
// are not recorded: this suite asserts on the `[land]` comment only. The dir
// holding it is prepended to PATH so the binary is also findable as bare
// `fleet` on PATH (the no-FLEET_BIN case resolves that way).
function fakeFleet(dir, { fail = false } = {}) {
  const log = path.join(dir, 'fleet-calls.log');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = task ] && [ "$2" = comment ]; then
  printf '%s %s %s\\n' "$3" "$4" "$5" >> "${log}"
fi
${fail ? 'exit 1' : 'exit 0'}
`, { mode: 0o755 });
  return { bin, binDir, log };
}

// runLand: temp HOME (land-records.jsonl lands under $HOME/.autopilot when
// AUTOPILOT_STATE_DIR is not set — spec: never the real home), fake fleet dir
// prepended to PATH. fleetTask defaults to the 26-char TASK_ID; pass a
// non-id token to exercise trailer extraction.
function runLand(work, { fleetBin, binDir, stateDir, fleetTask = TASK_ID, push = true } = {}) {
  const home = path.join(work, '..', 'home');
  fs.mkdirSync(home, { recursive: true });
  const body = path.join(work, '..', 'body.txt');
  const review = path.join(work, '..', 'review.json');
  fs.writeFileSync(body, 'land the reviewed branch\n');
  // The review-receipt head pin is fail closed (Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A
  // round 2): the receipt must carry the branch tip it was given, or land-branch refuses
  // with review_head_moved before any merge write.
  const headSha = git(['rev-parse', 'refs/heads/feat/land^{commit}'], work);
  fs.writeFileSync(review, JSON.stringify({ verdict: 'SHIP-AS-IS', model: 'grok-4.7', runner: 'test-runner', head_sha: headSha }));
  const env = {
    ...gitEnv(),
    HOME: home,
    FLEET_BIN: fleetBin,
    AUTOPILOT_STATE_DIR: stateDir,
    LAND_BRANCH_SUITES_CMD: '["true"]',
    LAND_BRANCH_CHECK_CMDS: '[]',
  };
  // Keep the stage-event merged line (task update) and the hub breaker out of
  // the real home/XDG runtime dir: both land under this test's temp dir.
  env.AUTOPILOT_SESSION_MODE_DIR = path.join(home, 'session-mode');
  env.XDG_RUNTIME_DIR = path.join(home, 'xdg');
  fs.mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true });
  // noteTaskFail fires on merged_not_pushed and would add a second `[land]`-shaped
  // fleet comment; the writeback contract under test is the `[land]` line only.
  env.AUTOPILOT_TASK_FAIL_WRITE = '0';
  if (binDir) env.PATH = `${binDir}:${process.env.PATH || ''}`;
  const args = [
    LAND_BRANCH,
    '--branch', 'feat/land',
    '--review-json', review,
    '--fleet-task', fleetTask,
    '--body-file', body,
    '--review-generation', '1',
    '--base-ref', 'origin/develop',
    '--suites', 'none',
  ];
  if (push) args.push('--push');
  const result = spawnSync('node', args, { cwd: work, encoding: 'utf8', env, timeout: 60000 });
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
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });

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
    // target= is the merge target branch (origin/develop -> develop), not feat/land.
    // Every value is space-free: the line parses as whitespace-delimited key=value.
    assert.match(text, /^\[land\] merge=[0-9a-f]{12} target=develop cleanup=ok train=none$/);
    const tokens = text.split(' ');
    assert.strictEqual(tokens.length, 5, `[land] line must be five space-free tokens ([land] + four key=value): ${text}`);
    assert.strictEqual(tokens[1].slice('merge='.length), out.sha.slice(0, 12));

    // Exactly one JSONL record with the same fields.
    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1, `expected one record, got ${records.length}`);
    const record = JSON.parse(records[0]);
    assert.strictEqual(record.task, TASK_ID);
    assert.strictEqual(record.merge, out.sha.slice(0, 12));
    assert.strictEqual(record.target, 'develop');
    assert.strictEqual(record.cleanup, 'ok');
    assert.strictEqual(record.train, 'none');
    assert.ok(typeof record.at === 'string' && record.at.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no --fleet-task id: task id comes from the merged branch trailer', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    // A non-id token exercises extractFleetTask on the positive path: the
    // Fleet-Task trailer on the feat/land commit (inside HEAD^1..HEAD^2) resolves.
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, fleetTask: 'not-an-id',
    });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'ok');
    assert.strictEqual(out.task, undefined);

    const calls = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(calls.length, 1, `expected one fleet call, got: ${calls.join(' | ')}`);
    const match = /^01M9GB2AN9A20M8P01Z64NRXK9 (\[land\] merge=[0-9a-f]{12} target=develop cleanup=ok train=none)$/.exec(calls[0]);
    assert.ok(match, `unexpected fleet call shape: ${calls[0]}`);
    assert.strictEqual(match[1].split(' ')[1].slice('merge='.length), out.sha.slice(0, 12));

    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1);
    const record = JSON.parse(records[0]);
    assert.strictEqual(record.task, TASK_ID);
    assert.strictEqual(record.target, 'develop');
    assert.strictEqual(record.cleanup, 'ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no task id anywhere: writeback skipped, task unknown (negative control)', (t) => {
  const dir = tempDir();
  try {
    // develop carries a DIFFERENT Fleet-Task commit (HEAD^1 side). The trailer
    // search must stay inside HEAD^1..HEAD^2 and skip it: writing back to
    // TARGET_TASK here is the pre-fix leak this control exists to catch.
    const { work } = makeRepo(dir, { withTrailer: false, targetTask: TARGET_TASK });
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    // --fleet-task is required by the contract but may be a non-id token; with no trailer
    // on the merged commits there is nothing to resolve, so the writeback must be skipped.
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, fleetTask: 'not-an-id' });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'skipped');
    assert.strictEqual(out.task, 'unknown');

    // No fleet call and no record file: nothing was written anywhere — in
    // particular not to the target branch's own history task id.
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
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });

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

test('local record failure does not fail the land: writeback failed (negative control)', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    // A file where the state dir must be: mkdirSync fails, appendLandRecord
    // returns {ok:false}, and writeback must report failed even though the
    // fleet comment succeeded.
    const stateDir = path.join(dir, 'blocked-state');
    fs.writeFileSync(stateDir, 'not a directory\n');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'failed');
    // The fleet comment was still attempted and recorded by the fake.
    const calls = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(calls.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no --push: merged_not_pushed with cleanup=partial:not-pushed', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, push: false });

    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'merged_not_pushed');
    assert.strictEqual(out.writeback, 'ok');

    const calls = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(calls.length, 1, `expected one fleet call, got: ${calls.join(' | ')}`);
    // cleanup carries the real outcome (reap never ran) with no internal space.
    assert.match(
      calls[0],
      /^01M9GB2AN9A20M8P01Z64NRXK9 \[land\] merge=[0-9a-f]{12} target=develop cleanup=partial:not-pushed train=none$/,
    );
    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1);
    assert.strictEqual(JSON.parse(records[0]).cleanup, 'partial:not-pushed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no FLEET_BIN: the fake fleet resolves through PATH under a temp HOME', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    // runLand always sets FLEET_BIN; this case deletes it so bin() falls
    // through to `fleet` on PATH — the sandbox HOME proves the real home is
    // never consulted, and PATH proves the fake is the one that ran.
    const home = path.join(work, '..', 'home-path');
    fs.mkdirSync(home, { recursive: true });
    const body = path.join(work, '..', 'body-path.txt');
    const review = path.join(work, '..', 'review-path.json');
    fs.writeFileSync(body, 'land the reviewed branch\n');
    // Same head-pin receipt as runLand: the fail-closed pin needs the branch tip.
    const headSha = git(['rev-parse', 'refs/heads/feat/land^{commit}'], work);
    fs.writeFileSync(review, JSON.stringify({ verdict: 'SHIP-AS-IS', model: 'grok-4.7', runner: 'test-runner', head_sha: headSha }));
    const env = {
      ...gitEnv(),
      HOME: home,
      AUTOPILOT_STATE_DIR: stateDir,
      LAND_BRANCH_SUITES_CMD: '["true"]',
      LAND_BRANCH_CHECK_CMDS: '[]',
      AUTOPILOT_SESSION_MODE_DIR: path.join(home, 'session-mode'),
      XDG_RUNTIME_DIR: path.join(home, 'xdg'),
      AUTOPILOT_TASK_FAIL_WRITE: '0',
    };
    fs.mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true });
    env.PATH = `${fleet.binDir}:${process.env.PATH || ''}`;
    delete env.FLEET_BIN;
    const result = spawnSync('node', [
      LAND_BRANCH,
      '--branch', 'feat/land',
      '--review-json', review,
      '--fleet-task', TASK_ID,
      '--body-file', body,
      '--review-generation', '1',
      '--base-ref', 'origin/develop',
      '--suites', 'none',
      '--push',
    ], { cwd: work, encoding: 'utf8', env, timeout: 60000 });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'ok');
    const calls = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(calls.length, 1, `expected one fleet call via PATH, got: ${calls.join(' | ')}`);
    // The record landed in the explicit state dir, not the real home.
    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1);
    assert.strictEqual(JSON.parse(records[0]).target, 'develop');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});