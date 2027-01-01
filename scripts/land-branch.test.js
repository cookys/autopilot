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
//   when the fleet CLI fails the merge still lands (exit 0) and the output says writeback spooled
//   (the local record, written first, still lands); when the local record cannot be written
//   no fleet comment is sent and the output says writeback failed
//   target= is the merge target branch (origin/develop -> develop), not the source branch
//   the cleanup field reports the real outcome: partial:not-pushed without --push,
//   cleanup=ok after a clean reap; the [land] line is v:2 (component, hosts, kind, next)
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
const { mkTestTmp } = require('./lib/test-tmp');
// Scripts under test keep their log directories under TMPDIR; give them one that goes away with this file.
process.env.TMPDIR = mkTestTmp('land-test-tmp-');

const LAND_BRANCH = path.join(__dirname, 'land-branch.js');
const TASK_ID = '01TESTTESTTESTTESTTESTTEST';
const TARGET_TASK = '01TESTTESTTESTTESTTESTTES2';

const FAIL_FLEET_DIR = mkTestTmp('land-branch-fail-fleet-');
const FAIL_FLEET = path.join(FAIL_FLEET_DIR, 'fleet');
fs.writeFileSync(FAIL_FLEET, '#!/bin/sh\necho "land-branch test refused a real fleet call" >&2\nexit 1\n', { mode: 0o755 });
const SAVED_FLEET_ENV = {
  FLEET_BIN: process.env.FLEET_BIN,
  AUTOPILOT_FLEET_BIN: process.env.AUTOPILOT_FLEET_BIN,
  PATH: process.env.PATH,
};
process.env.FLEET_BIN = FAIL_FLEET;
process.env.AUTOPILOT_FLEET_BIN = FAIL_FLEET;
process.env.PATH = `${FAIL_FLEET_DIR}:${process.env.PATH || ''}`;
test.after(() => {
  for (const [key, value] of Object.entries(SAVED_FLEET_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(FAIL_FLEET_DIR, { recursive: true, force: true });
});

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
  return mkTestTmp('land-branch-test-');
}

// makeRepo: bare remote + clone, develop pushed, feat/land one commit ahead carrying
// the Fleet-Task trailer (or not, when withTrailer is false). develop optionally gets
// one extra commit with a DIFFERENT Fleet-Task trailer (targetTask): the trailer
// extractor must not pick it up — it lives on HEAD^1, outside HEAD^1..HEAD^2.
// baseFiles/featFiles replace the a.txt/b.txt defaults with the path->content maps
// committed on develop / feat/land (the base-attribution fixture uses a scripts/widget.js
// plus a hooks/tests suite that reads it). Clone left on develop.
function makeRepo(dir, { withTrailer = true, targetTask = null, baseFiles = null, featFiles = null } = {}) {
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  git(['init', '-q', '--bare', bare]);
  git(['clone', '-q', bare, work]);
  git(['checkout', '-q', '-b', 'develop'], work);
  for (const [rel, content] of Object.entries(baseFiles || { 'a.txt': 'base\n' })) {
    fs.mkdirSync(path.join(work, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), content);
  }
  git(['add', '-A'], work);
  git(['commit', '-qm', 'base'], work);
  if (targetTask) {
    fs.writeFileSync(path.join(work, 'target-only.txt'), 'target history\n');
    git(['add', 'target-only.txt'], work);
    git(['commit', '-qm', `target history\n\nFleet-Task: ${targetTask}\n`], work);
  }
  git(['push', '-q', '-u', 'origin', 'develop'], work);
  git(['checkout', '-q', '-b', 'feat/land'], work);
  for (const [rel, content] of Object.entries(featFiles || { 'b.txt': 'feature\n' })) {
    fs.mkdirSync(path.join(work, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), content);
  }
  git(['add', '-A'], work);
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
// non-id token to exercise trailer extraction. suites='none' (default) stubs the
// suites step like every writeback case; suites='affected' runs the script's real
// default affected-suites command (with suitesCmd overriding the argv, for example
// to add --entry-timeout). expectFail keeps a non-zero exit from throwing.
function runLand(work, { fleetBin, binDir, stateDir, fleetTask = TASK_ID, push = true, suites = 'none', suitesCmd = null, expectFail = false, reviewHead = null, bodyText = null, landBranchPath = null, seedChecker = null, mechGateCmd = null, mechGateTimeoutMs = null, mechRecord = null } = {}) {
  const home = path.join(work, '..', 'home');
  fs.mkdirSync(home, { recursive: true });
  const body = path.join(work, '..', 'body.txt');
  const review = path.join(work, '..', 'review.json');
  fs.writeFileSync(body, bodyText || 'land the reviewed branch\n');
  // The review-receipt head pin is fail closed (Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A
  // round 2): the receipt must carry the branch tip it was given, or land-branch refuses
  // with review_head_moved before any merge write. reviewHead pins an earlier reviewed
  // sha so a follow-up commit on feat/land can be judged against that receipt.
  // reviewHead false omits head_sha entirely (the fail-closed refusal). A string
  // pins that sha. Anything else uses the current feat/land tip.
  const headSha = reviewHead === false
    ? null
    : (reviewHead || git(['rev-parse', 'refs/heads/feat/land^{commit}'], work));
  const reviewBody = { verdict: 'SHIP-AS-IS', model: 'grok-4.7', runner: 'test-runner' };
  if (headSha) reviewBody.head_sha = headSha;
  fs.writeFileSync(review, JSON.stringify(reviewBody));
  const env = {
    ...gitEnv(),
    HOME: home,
    FLEET_BIN: fleetBin,
    AUTOPILOT_FLEET_BIN: fleetBin,
    AUTOPILOT_STATE_DIR: stateDir,
    LAND_BRANCH_CHECK_CMDS: '[]',
  };
  if (suites === 'affected') {
    // Unset means the script's own default affected-suites argv runs (that default is
    // under test in the base-attribution cases).
    if (suitesCmd) env.LAND_BRANCH_SUITES_CMD = JSON.stringify(suitesCmd);
  } else {
    env.LAND_BRANCH_SUITES_CMD = '["true"]';
  }
  // The mechanism gate needs scripts/check-phase-review-receipt.js in the fixture
  // repo. Seed it BEFORE any land runs (the tree is clean there) with a fake that
  // inspects the real --base/--tip/--message-file it receives: it proves the
  // land-branch call shape, then decides by the seeded rule. Without a seed the
  // fixture has no checker and the gate skips — the default path every other case
  // here takes, asserted by the skipped case below.
  if (seedChecker) {
    const checkerDir = path.join(work, 'scripts');
    fs.mkdirSync(checkerDir, { recursive: true });
    fs.writeFileSync(path.join(checkerDir, 'check-phase-review-receipt.js'), seedChecker);
    git(['add', 'scripts/check-phase-review-receipt.js'], work);
    git(['commit', '-qm', 'seed fake mechanism gate checker'], work);
    git(['checkout', '-q', 'develop'], work);
    git(['push', '-q', 'origin', 'develop'], work);
  }
  if (mechGateCmd) env.LAND_BRANCH_MECH_GATE_CMD = JSON.stringify(mechGateCmd);
  if (mechGateTimeoutMs !== null) env.LAND_BRANCH_MECH_GATE_TIMEOUT_MS = String(mechGateTimeoutMs);
  if (mechRecord) env.MECH_RECORD = mechRecord;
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
    landBranchPath || LAND_BRANCH,
    '--branch', 'feat/land',
    '--review-json', review,
    '--fleet-task', fleetTask,
    '--body-file', body,
    '--review-generation', '1',
    '--base-ref', 'origin/develop',
    '--suites', suites,
  ];
  if (push) args.push('--push');
  const result = spawnSync('node', args, { cwd: work, encoding: 'utf8', env, timeout: 120000 });
  if (result.status !== 0 && !expectFail) {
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
    assert.strictEqual(out.release_wait, undefined);

    // Exactly one fleet comment, in the fixed one-line format.
    const calls = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(calls.length, 1, `expected one fleet call, got: ${calls.join(' | ')}`);
    // The fake records `task comment <id> <text>`; the text is the last two fields.
    const match = /^01TESTTESTTESTTESTTESTTEST (\[land\] .*)$/.exec(calls[0]);
    assert.ok(match, `unexpected fleet call shape: ${calls[0]}`);
    const text = match[1];
    // target= is the merge target branch (origin/develop -> develop), not feat/land.
    // The v:2 line carries the fixed prefix plus component/hosts/kind/next.
    assert.match(text, /^\[land\] merge=[0-9a-f]{12} target=develop cleanup=ok train=none component=remote hosts=registered kind=ask next=原單沒有寫上線後的下一步，請原席判一次$/);
    const tokens = text.split(' ');
    assert.strictEqual(tokens[1].slice('merge='.length), out.sha.slice(0, 12));

    // Exactly one JSONL record with the same fields (v:2).
    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1, `expected one record, got ${records.length}`);
    const record = JSON.parse(records[0]);
    assert.strictEqual(record.v, 2);
    assert.strictEqual(record.task, TASK_ID);
    assert.strictEqual(record.merge, out.sha.slice(0, 12));
    assert.strictEqual(record.target, 'develop');
    assert.strictEqual(record.cleanup, 'ok');
    assert.strictEqual(record.train, 'none');
    assert.strictEqual(record.release_wait, undefined);
    assert.strictEqual(record.component, 'remote');
    assert.deepStrictEqual(record.hosts, ['registered']);
    assert.strictEqual(record.kind, 'ask');
    assert.strictEqual(record.next, '原單沒有寫上線後的下一步，請原席判一次');
    assert.ok(typeof record.at === 'string' && record.at.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review receipt without head_sha is review_head_moved and does not merge', (t) => {
  // Contrast: restoring a branch-tip fallback, or deleting the unusable-head_sha
  // refusal, merges feat/land and this assertion goes red (status would be landed).
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const before = git(['rev-parse', 'HEAD'], work);
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, reviewHead: false, expectFail: true,
    });
    assert.strictEqual(result.status, 1, `expected refusal, got exit ${result.status}: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'review_head_moved');
    assert.match(out.detail || '', /no usable head_sha/);
    assert.strictEqual(git(['rev-parse', 'HEAD'], work), before, 'refusal must not create a merge commit');
    assert.ok(!fs.existsSync(path.join(stateDir, 'land-records.jsonl')), 'a refused receipt must not write a land record');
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
    const match = /^01TESTTESTTESTTESTTESTTEST (\[land\] merge=[0-9a-f]{12} target=develop cleanup=ok train=none component=remote hosts=registered kind=ask next=.*)$/.exec(calls[0]);
    assert.ok(match, `unexpected fleet call shape: ${calls[0]}`);
    assert.strictEqual(match[1].split(' ')[1].slice('merge='.length), out.sha.slice(0, 12));

    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1);
    const record = JSON.parse(records[0]);
    assert.strictEqual(record.task, TASK_ID);
    assert.strictEqual(record.target, 'develop');
    assert.strictEqual(record.cleanup, 'ok');
    assert.strictEqual(record.kind, 'ask');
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

test('fleet failure does not fail the land: writeback spooled, record still lands (negative control)', (t) => {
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
    assert.strictEqual(out.writeback, 'spooled');
    // No unexpected stderr: the failure is signalled only through the output field.
    assert.ok(!/writeback/.test(result.stderr || ''), `unexpected stderr: ${result.stderr}`);

    // The local record is written BEFORE the comment, so it still lands complete.
    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1);
    const record = JSON.parse(records[0]);
    assert.strictEqual(record.task, TASK_ID);
    assert.strictEqual(record.v, 2);
    assert.strictEqual(record.merge, out.sha.slice(0, 12));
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
    // returns {ok:false}, and writeback must report failed without sending
    // any fleet comment.
    const stateDir = path.join(dir, 'blocked-state');
    fs.writeFileSync(stateDir, 'not a directory\n');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'failed');
    // The local record is written FIRST now, so its failure stops the
    // writeback before the fleet comment is attempted.
    assert.ok(!fs.existsSync(fleet.log), 'no fleet comment may go out when the record write failed');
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
    assert.strictEqual(out.release_wait, undefined);

    const calls = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(calls.length, 1, `expected one fleet call, got: ${calls.join(' | ')}`);
    // cleanup carries the real outcome (reap never ran) with no internal space.
    assert.match(
      calls[0],
      /^01TESTTESTTESTTESTTESTTEST \[land\] merge=[0-9a-f]{12} target=develop cleanup=partial:not-pushed train=none component=remote hosts=registered kind=ask next=.*$/,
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
      AUTOPILOT_FLEET_BIN: fleet.bin,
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

// ---- base attribution (Fleet-Task 01MAANWZ2RCTWB2NGSMHP0N3GJ): before a new_red
// candidate blocks the land, the default affected-suites run re-runs it at the base
// (pre-merge develop) via --attribute. Red at the base too is preexisting: absorbed
// into base_red, the land proceeds (new_red stays empty). Green at the base is a true
// new red and blocks. A base re-run that timed out is unattributed (fail-closed, never
// preexisting) and blocks.
const WIDGET_BASE = 'const widget = 1;\n';
const WIDGET_FEAT = 'const widget = 2;\n// FEATURE_MARKER\n';
// The suite reads scripts/widget.js (the mention edge keeps the change selective);
// the marker it greps decides the suite's outcome per checkout.
const SUITE_ALWAYS_RED = '#!/usr/bin/env bash\ncat scripts/widget.js >/dev/null 2>&1\nexit 1\n';
const SUITE_MARKER_RED = '#!/usr/bin/env bash\nif grep -q FEATURE_MARKER scripts/widget.js; then exit 1; fi\nexit 0\n';
const SUITE_BASE_TIMEOUT = '#!/usr/bin/env bash\nif grep -q FEATURE_MARKER scripts/widget.js; then exit 1; fi\nsleep 300\nexit 1\n';

function widgetRepo(dir, suite) {
  return makeRepo(dir, {
    baseFiles: { 'scripts/widget.js': WIDGET_BASE, 'hooks/tests/widget.test.sh': suite },
    featFiles: { 'scripts/widget.js': WIDGET_FEAT },
  });
}

// The fixture repo does not ship the real scripts/, so the suites step runs the REAL
// affected-suites.js (this repo's copy) against the fixture via --root — the same argv
// the script's default produces, but rooted at the fixture.
function affectedSuitesCmd(work, extra = []) {
  return ['node', path.join(__dirname, 'affected-suites.js'), '--root', work, '--base', 'origin/develop', '--fast', '--run', '--attribute', ...extra];
}

test('default suites command re-attributes reds at the base (--attribute)', () => {
  const { suitesArgv } = require('./land-branch.js');
  assert.deepStrictEqual(
    suitesArgv('origin/develop'),
    ['node', 'scripts/affected-suites.js', '--base', 'origin/develop', '--fast', '--run', '--attribute'],
  );
});

test('new_red candidate red at the base is preexisting: landed, base_red lists it (negative control)', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = widgetRepo(dir, SUITE_ALWAYS_RED);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, suites: 'affected',
      suitesCmd: affectedSuitesCmd(work),
    });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.deepStrictEqual(out.new_red, []);
    assert.deepStrictEqual(out.base_red, ['hooks/tests/widget.test.sh']);
    assert.strictEqual(git(['rev-parse', 'develop'], bare), out.sha);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('new_red candidate green at the base is new red: still blocked', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = widgetRepo(dir, SUITE_MARKER_RED);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const before = git(['rev-parse', 'develop'], bare);
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, suites: 'affected', expectFail: true,
      suitesCmd: affectedSuitesCmd(work),
    });

    assert.strictEqual(result.status, 1, `land must exit non-zero: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'new_red');
    assert.deepStrictEqual(out.new_red, ['hooks/tests/widget.test.sh']);
    assert.strictEqual(out.base_red, undefined);
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before, 'new red does not push');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('suites command without attribution lines: no red is absolved (fail closed, negative control)', (t) => {
  // A custom LAND_BRANCH_SUITES_CMD (the stub shape hooks/tests/land-branch.test.sh
  // uses) reports a red suite but prints no attribution triple: nothing was re-run
  // at the base, so the red still blocks — the --attribute absorption must never
  // apply to evidence it did not produce.
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const stub = path.join(dir, 'fail-suite.sh');
    fs.writeFileSync(stub, '#!/bin/bash\nprintf "rc=1 x.test.sh\\n"\nexit 1\n');
    fs.chmodSync(stub, 0o755);
    const before = git(['rev-parse', 'develop'], bare);
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, suites: 'affected', expectFail: true,
      suitesCmd: [stub],
    });

    assert.strictEqual(result.status, 1, `land must exit non-zero: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'new_red');
    assert.deepStrictEqual(out.new_red, ['x.test.sh']);
    assert.strictEqual(out.base_red, undefined);
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before, 'no attribution: no absorption');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('base re-run timeout is unattributed, never preexisting: still blocked', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = widgetRepo(dir, SUITE_BASE_TIMEOUT);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const before = git(['rev-parse', 'develop'], bare);
    // The explicit argv is the default command plus --entry-timeout 2 so the base
    // re-run (sleep 300 at base) is killed quickly instead of running to its 600s cap.
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, suites: 'affected', expectFail: true,
      suitesCmd: affectedSuitesCmd(work, ['--entry-timeout', '2']),
    });

    assert.strictEqual(result.status, 1, `land must exit non-zero: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'new_red');
    assert.deepStrictEqual(out.new_red, ['hooks/tests/widget.test.sh']);
    assert.strictEqual(out.base_red, undefined);
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before, 'unattributed red does not push');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('same-content regular file replaced by symlink is review_head_moved', (t) => {
  // Negative of mode-stripping: git stores a symlink blob as the target bytes, so a
  // regular file whose content equals that target keeps the same blob OID. Dropping
  // mode from the fingerprint would treat 100644 → 120000 as mode-only and land an
  // unreviewed tip. The pin must refuse.
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const reviewed = git(['rev-parse', 'refs/heads/feat/land^{commit}'], work);
    git(['checkout', '-q', 'feat/land'], work);
    const blobBefore = git(['rev-parse', 'HEAD:b.txt'], work);
    fs.unlinkSync(path.join(work, 'b.txt'));
    fs.symlinkSync('feature\n', path.join(work, 'b.txt'));
    git(['add', 'b.txt'], work);
    git(['commit', '-qm', 'replace b.txt with same-content symlink'], work);
    const tip = git(['rev-parse', 'HEAD'], work);
    assert.notStrictEqual(tip, reviewed, 'symlink follow-up moved the tip');
    assert.strictEqual(git(['rev-parse', 'HEAD:b.txt'], work), blobBefore, 'symlink blob OID matches the regular file');
    assert.strictEqual(git(['ls-tree', 'HEAD', 'b.txt'], work).split(/\s+/)[0], '120000');
    git(['checkout', '-q', 'develop'], work);
    const before = git(['rev-parse', 'develop'], bare);
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, expectFail: true, reviewHead: reviewed,
    });
    assert.strictEqual(result.status, 1, `land must exit non-zero: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'review_head_moved');
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before, 'symlink swap does not push');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('100644 to 100755 chmod follow-up still lands as mode-only', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const reviewed = git(['rev-parse', 'refs/heads/feat/land^{commit}'], work);
    git(['checkout', '-q', 'feat/land'], work);
    const blobBefore = git(['rev-parse', 'HEAD:b.txt'], work);
    fs.chmodSync(path.join(work, 'b.txt'), 0o755);
    git(['add', 'b.txt'], work);
    git(['commit', '-qm', 'mode only: +x on b.txt'], work);
    const tip = git(['rev-parse', 'HEAD'], work);
    assert.notStrictEqual(tip, reviewed, 'chmod follow-up moved the tip');
    assert.strictEqual(git(['rev-parse', 'HEAD:b.txt'], work), blobBefore, 'chmod leaves the blob unchanged');
    assert.strictEqual(git(['ls-tree', 'HEAD', 'b.txt'], work).split(/\s+/)[0], '100755');
    git(['checkout', '-q', 'develop'], work);
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, reviewHead: reviewed,
    });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- new-mechanism gate (M6) on the --no-commit path: `git merge --no-commit`
// plus a separate commit never fires pre-merge-commit, so land-branch runs the
// same checker (scripts/check-phase-review-receipt.js --mech-gate) itself, base
// = the pre-merge HEAD, tip = git write-tree of the merged index, message file
// = the exact merge message, and aborts the merge when it blocks. The fixture
// repos have no real checker, so these cases seed a fake that records the
// --base/--tip/--message-file it received and decides by the same shape (a new
// file under hooks/ or scripts/ needs a Fix-of trailer). No seed = no checker
// = skipped, the default for every case above.
const FAKE_CHECKER = `'use strict';
const fs = require('fs');
const { spawnSync } = require('child_process');
const flags = {};
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i].startsWith('--')) flags[process.argv[i].slice(2)] = process.argv[i + 1];
}
const msg = fs.readFileSync(flags['message-file'], 'utf8');
const tipType = spawnSync('git', ['cat-file', '-t', flags.tip], { encoding: 'utf8' }).stdout.trim();
const added = spawnSync('git', ['diff', '--name-status', '--diff-filter=A', flags.base, flags.tip], { encoding: 'utf8' }).stdout.trim().split('\\n').filter(Boolean);
if (process.env.MECH_RECORD) {
  fs.appendFileSync(process.env.MECH_RECORD, 'base=' + flags.base + ' tip=' + flags.tip + ' tip_type=' + tipType + ' added=' + added.map((l) => l.split('\\t')[1]).join(',') + ' first=' + msg.split('\\n')[0] + '\\n');
}
const isNewMechanism = added.some((line) => /^A\\t(hooks|scripts)\\//.test(line));
if (!isNewMechanism) {
  process.stdout.write(JSON.stringify({ gate: 'm6-merge-gate', result: 'pass', reason: 'no_new_mechanism' }) + '\\n');
  process.exit(0);
}
if (/^Fix-of:[ \\t]*[0-7][0-9A-HJKMNP-TV-Z]{25}[ \\t]*$/m.test(msg)) {
  process.stdout.write(JSON.stringify({ gate: 'm6-merge-gate', result: 'pass', reason: 'fix_of' }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ gate: 'm6-merge-gate', result: 'block', reason: 'no_plan', detail: 'a new mechanism in a managed path needs a Plan: trailer' }) + '\\n');
process.exit(1);
`;

function gateRecord(mechRecord) {
  return fs.readFileSync(mechRecord, 'utf8').trim().split('\n').filter(Boolean).pop();
}

test('mechanism gate blocks a new script file without Plan or Fix-of: merge aborted, target untouched, tree clean', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir, {
      featFiles: { 'scripts/new-thing.js': 'module.exports = {};\n', 'b.txt': 'feature\n' },
    });
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const mechRecord = path.join(dir, 'mech-record.log');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, expectFail: true,
      seedChecker: FAKE_CHECKER, mechRecord,
    });
    assert.strictEqual(result.status, 1, `land must exit non-zero: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'mechanism_gate_failed');
    assert.match(out.detail || '', /no_plan/);
    // The gate really ran with the hook's call shape: base = the pre-merge HEAD
    // (the detached checkout after the abort), tip = a tree, the new file seen.
    const record = gateRecord(mechRecord);
    assert.ok(record, 'checker must have been invoked');
    assert.match(record, new RegExp(`^base=${git(['rev-parse', 'HEAD'], work).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `));
    assert.match(record, / tip_type=tree /);
    assert.match(record, / added=[^ ]*scripts\/new-thing\.js/);
    assert.match(record, / first=Merge feat\/land: /);
    assert.ok(!/mechanism_gate: skipped/.test(result.stderr || ''), 'the gate ran, it did not skip');
    // No commit, no push, no leftover merge state: the bare develop is still
    // exactly the seed commit the work tree sits on, and the tree is clean.
    assert.strictEqual(git(['rev-parse', 'develop'], bare), git(['rev-parse', 'HEAD'], work));
    assert.strictEqual(git(['status', '--porcelain'], work), '');
    assert.notStrictEqual(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: work, encoding: 'utf8', env: gitEnv() }).status, 0, 'MERGE_HEAD must be gone after abort');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mechanism gate passes with Fix-of: <26-char id> in the merge message', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir, {
      featFiles: { 'scripts/new-thing.js': 'module.exports = {};\n', 'b.txt': 'feature\n' },
    });
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const mechRecord = path.join(dir, 'mech-record.log');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      seedChecker: FAKE_CHECKER, mechRecord,
      bodyText: `land the reviewed branch\n\nFix-of: ${TASK_ID}\n`,
    });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'landed');
    assert.ok(gateRecord(mechRecord), 'checker must have been invoked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mechanism gate passes when the branch only modifies existing files', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir, { featFiles: { 'a.txt': 'feature\n' } });
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const mechRecord = path.join(dir, 'mech-record.log');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      seedChecker: FAKE_CHECKER, mechRecord,
    });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'landed');
    assert.match(gateRecord(mechRecord), / added= /);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mechanism gate that cannot run blocks the merge', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, expectFail: true,
      seedChecker: FAKE_CHECKER,
      mechGateCmd: ['definitely-not-a-binary-xyz', '--mech-gate'],
    });
    assert.strictEqual(result.status, 1, `land must exit non-zero: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'mechanism_gate_failed');
    assert.match(out.detail || '', /could not run/);
    assert.strictEqual(git(['rev-parse', 'develop'], bare), git(['rev-parse', 'HEAD'], work));
    assert.strictEqual(git(['status', '--porcelain'], work), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mechanism gate timeout blocks the merge', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, expectFail: true,
      seedChecker: FAKE_CHECKER,
      mechGateCmd: ['sleep', '30'],
      mechGateTimeoutMs: 500,
    });
    assert.strictEqual(result.status, 1, `land must exit non-zero: ${result.stdout}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'mechanism_gate_failed');
    assert.strictEqual(git(['rev-parse', 'develop'], bare), git(['rev-parse', 'HEAD'], work));
    assert.strictEqual(git(['status', '--porcelain'], work), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mechanism gate skipped when the checker is absent from the repo', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'landed');
    assert.match(result.stderr || '', /mechanism_gate: skipped/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reverse control: without the gate call the blocked fixture merges', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir, {
      featFiles: { 'scripts/new-thing.js': 'module.exports = {};\n', 'b.txt': 'feature\n' },
    });
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const mechRecord = path.join(dir, 'mech-record.log');
    // Mutant copy: the gate call replaced by an unconditional pass. Assert the
    // copy really changed before running it — a no-op mutation proves nothing.
    const original = fs.readFileSync(LAND_BRANCH, 'utf8');
    const anchor = 'const gate = mechanismGate(log.logPath, preMergeHead, gateTree.stdout.trim(), messagePath);';
    assert.ok(original.includes(anchor), 'gate call anchor must exist in land-branch.js');
    const mutant = original.replace(anchor, "const gate = { outcome: 'pass' }; // MUTANT: gate call removed");
    assert.notStrictEqual(mutant, original, 'mutant copy must differ from the original');
    assert.ok(!mutant.includes('mechanismGate(log.logPath'), 'mutant must not call the gate');
    const mutantDir = path.join(dir, 'mutant');
    fs.mkdirSync(mutantDir, { recursive: true });
    // The mutant still loads ./lib/land-fields and ./lib/land-writeback, so
    // the lib directory must resolve from the mutant's own location.
    fs.symlinkSync(path.join(__dirname, 'lib'), path.join(mutantDir, 'lib'));
    const mutantPath = path.join(mutantDir, 'land-branch.js');
    fs.writeFileSync(mutantPath, mutant);
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, push: false,
      seedChecker: FAKE_CHECKER, mechRecord, landBranchPath: mutantPath,
    });
    assert.strictEqual(result.status, 0, `mutant land failed: ${result.stderr}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'merged_not_pushed');
    assert.ok(!fs.existsSync(mechRecord), 'checker must not have been invoked by the mutant');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a forwarded commit without a review receipt is not merged', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const before = git(['rev-parse', 'HEAD'], work);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    const body = path.join(dir, 'body.txt');
    fs.writeFileSync(body, 'land the reviewed branch\n');
    const xdg = path.join(home, 'xdg');
    fs.mkdirSync(xdg, { recursive: true });
    const env = {
      ...gitEnv(),
      HOME: home,
      FLEET_BIN: fleet.bin,
      AUTOPILOT_FLEET_BIN: fleet.bin,
      AUTOPILOT_STATE_DIR: stateDir,
      LAND_BRANCH_CHECK_CMDS: '[]',
      LAND_BRANCH_SUITES_CMD: '["true"]',
      AUTOPILOT_SESSION_MODE_DIR: path.join(home, 'session-mode'),
      XDG_RUNTIME_DIR: xdg,
      AUTOPILOT_TASK_FAIL_WRITE: '0',
      PATH: `${fleet.binDir}:${process.env.PATH || ''}`,
    };
    const common = ['--branch', 'feat/land', '--fleet-task', TASK_ID, '--body-file', body, '--review-generation', '1', '--base-ref', 'origin/develop', '--suites', 'none', '--push'];
    // (a) No --review-json at all: usage refusal, exit 2, base unchanged.
    const noReceipt = spawnSync('node', [LAND_BRANCH, ...common], { cwd: work, encoding: 'utf8', env, timeout: 120000 });
    assert.strictEqual(noReceipt.status, 2, `expected exit 2 without --review-json, got ${noReceipt.status}: ${noReceipt.stdout} ${noReceipt.stderr}`);
    assert.strictEqual(git(['rev-parse', 'HEAD'], work), before, 'missing receipt must not move the base');
    // (b) A JSON carrying only head_sha, no verdict: review_not_ship, base unchanged.
    const review = path.join(dir, 'review.json');
    fs.writeFileSync(review, JSON.stringify({ head_sha: git(['rev-parse', 'refs/heads/feat/land^{commit}'], work) }));
    const noVerdict = spawnSync('node', [LAND_BRANCH, '--review-json', review, ...common], { cwd: work, encoding: 'utf8', env, timeout: 120000 });
    assert.strictEqual(JSON.parse(noVerdict.stdout).status, 'review_not_ship', `expected review_not_ship, got ${noVerdict.status}: ${noVerdict.stdout} ${noVerdict.stderr}`);
    assert.strictEqual(git(['rev-parse', 'HEAD'], work), before, 'a receipt without a verdict must not move the base');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
