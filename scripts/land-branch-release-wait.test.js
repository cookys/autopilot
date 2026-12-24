'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/land-branch-release-wait.test.js
// land-branch.js release wait: a landed merge parks the ticket on the fleet's
// standing release wait with one extra call —
//   fleet task progress <task> waiting --waiting-on release:<component>@<sha12> land-branch: merged, awaiting rollout readback
// — after the [land] comment, using the same fleet bin and task-id resolution.
// Reverse cases (removing the requestReleaseWait call or gating it on landed makes these red):
//   (a) --push success: the fake fleet records exactly one progress call with
//       release:<repo-name>@<merge12>, the JSON says release_wait ok, and the
//       land-records.jsonl line carries release_wait requested (the intention,
//       written before the call; the file is append-only);
//   (b) no --push (merged_not_pushed): NO progress call at all and
//       release_wait skipped — the negative control;
//   (c) the fake fleet exits 1 on the progress call (for example the caller is
//       not the assignee and the fleet refuses): status stays landed, exit stays
//       0, release_wait failed — the negative control;
//   (d) --component foo: the wait names release:foo@<sha12> instead of the repo name.
// Fixture remotes are local bare repos; the sandbox lockdown on the file transport is dropped here.
// Every land runs under a temp HOME with the fake fleet dir prepended to PATH (spec: the real
// home's Claude state is never read). FLEET_BIN points at the fake.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LAND_BRANCH = path.join(__dirname, 'land-branch.js');
const TASK_ID = '01TESTTESTTESTTESTTESTTEST';

const FAIL_FLEET_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'land-rw-fail-fleet-'));
const FAIL_FLEET = path.join(FAIL_FLEET_DIR, 'fleet');
fs.writeFileSync(FAIL_FLEET, '#!/bin/sh\necho "release-wait test refused a real fleet call" >&2\nexit 1\n', { mode: 0o755 });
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

// Same git env as land-branch.test.js: drop the sandbox protocol lockdowns
// (fixture remotes are local bare repos) and pin a fixed test identity so
// land-branch.js's own merge commit never reads the operator's real git config.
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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'land-branch-rw-test-'));
}

// makeRepo: bare remote named remote.git + clone, develop pushed, feat/land one
// commit ahead carrying the Fleet-Task trailer. The bare remote's name is the
// default release-wait component. Clone left on develop.
function makeRepo(dir) {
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
  git(['commit', '-qm', `feature\n\nFleet-Task: ${TASK_ID}\n`], work);
  git(['checkout', '-q', 'develop'], work);
  return { bare, work };
}

// A fake fleet that records every `task comment` and every `task progress` call
// (one log line each, tagged); fail makes BOTH exit 1 (as when the fleet refuses
// the progress call, for example the caller is not the assignee). The dir
// holding it is prepended to PATH so bare `fleet` also resolves.
function fakeFleet(dir, { fail = false } = {}) {
  const log = path.join(dir, 'fleet-calls.log');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'fleet');
  // One log line per call in a space-free argv-joined form so assertions can
  // match the full token list (the --waiting-on token included).
  fs.writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$*" in
  *"task comment"*)
    if [ -n "$AUTOPILOT_STATE_DIR" ] && [ -f "$AUTOPILOT_STATE_DIR/land-records.jsonl" ]; then
      cp "$AUTOPILOT_STATE_DIR/land-records.jsonl" "$AUTOPILOT_STATE_DIR/land-records.comment.snap"
    fi
    ;;
esac
case "$*" in
  *"--waiting-on release:"*)
    if [ -n "$AUTOPILOT_STATE_DIR" ] && [ -f "$AUTOPILOT_STATE_DIR/land-records.jsonl" ]; then
      cp "$AUTOPILOT_STATE_DIR/land-records.jsonl" "$AUTOPILOT_STATE_DIR/land-records.register.snap"
    fi
    ;;
esac
${fail ? 'exit 1' : 'exit 0'}
`, { mode: 0o755 });
  return { bin, binDir, log };
}

function callsWith(logPath, kind) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).filter((line) => line.startsWith(`${kind} `));
}

function progressCalls(logPath) {
  return callsWith(logPath, 'task progress');
}

// runLand: temp HOME (land-records.jsonl lands under $HOME/.autopilot when
// AUTOPILOT_STATE_DIR is not set — spec: never the real home), fake fleet dir
// prepended to PATH, temp state dir. Extra argv (for example --component foo)
// is appended after the fixed args.
function runLand(work, { fleetBin, binDir, stateDir, push = true, extraArgs = [] }) {
  const home = path.join(work, '..', 'home');
  fs.mkdirSync(home, { recursive: true });
  const body = path.join(work, '..', 'body.txt');
  const review = path.join(work, '..', 'review.json');
  fs.writeFileSync(body, 'land the reviewed branch\n');
  const headSha = git(['rev-parse', 'refs/heads/feat/land^{commit}'], work);
  fs.writeFileSync(review, JSON.stringify({
    verdict: 'SHIP-AS-IS', model: 'grok-4.7', runner: 'test-runner', head_sha: headSha,
  }));
  const env = {
    ...gitEnv(),
    HOME: home,
    FLEET_BIN: fleetBin,
    AUTOPILOT_FLEET_BIN: fleetBin,
    AUTOPILOT_STATE_DIR: stateDir,
    LAND_BRANCH_SUITES_CMD: '["true"]',
    LAND_BRANCH_CHECK_CMDS: '[]',
  };
  env.AUTOPILOT_SESSION_MODE_DIR = path.join(home, 'session-mode');
  env.XDG_RUNTIME_DIR = path.join(home, 'xdg');
  fs.mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true });
  // noteTaskFail fires on merged_not_pushed and would add a second fleet
  // interaction; this suite asserts on the [land] comment and the progress call only.
  env.AUTOPILOT_TASK_FAIL_WRITE = '0';
  if (binDir) env.PATH = `${binDir}:${process.env.PATH || ''}`;
  const args = [
    LAND_BRANCH,
    '--branch', 'feat/land',
    '--review-json', review,
    '--fleet-task', TASK_ID,
    '--body-file', body,
    '--review-generation', '1',
    '--base-ref', 'origin/develop',
    '--suites', 'none',
    ...extraArgs,
  ];
  if (push) args.push('--push');
  return spawnSync('node', args, { cwd: work, encoding: 'utf8', env, timeout: 60000 });
}

function readRecord(stateDir) {
  const lines = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 1, `expected one record, got ${lines.length}`);
  return JSON.parse(lines[0]);
}

test('(a) landed merge registers release:<repo>@<sha12> on the fleet wait (positive path)', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'ok');
    assert.strictEqual(out.release_wait, 'ok');

    // The progress call carries the same task id and the wait token
    // release:<repo name>@<merge sha first 12>, repo name from origin's URL.
    const waits = progressCalls(fleet.log).filter((line) => line.includes('land-branch:'));
    assert.strictEqual(waits.length, 1, `expected one land-branch progress call, got: ${progressCalls(fleet.log).join(' | ')}`);
    const merge12 = out.sha.slice(0, 12);
    assert.strictEqual(
      waits[0],
      `task progress ${TASK_ID} waiting --waiting-on release:remote@${merge12} land-branch: merged, awaiting rollout readback`,
    );

    // The local record carries the intention, not the call outcome.
    const record = readRecord(stateDir);
    assert.strictEqual(record.task, TASK_ID);
    assert.strictEqual(record.merge, merge12);
    assert.strictEqual(record.release_wait, 'requested');
    const finalRecord = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8');
    for (const name of ['land-records.comment.snap', 'land-records.register.snap']) {
      const snap = fs.readFileSync(path.join(stateDir, name), 'utf8');
      const snapLines = snap.trim().split('\n').filter(Boolean);
      assert.strictEqual(snapLines.length, 1, `${name} has exactly one local record row`);
      assert.strictEqual(JSON.parse(snapLines[0]).release_wait, 'requested');
      assert.strictEqual(finalRecord, snap, `${name} matches the final record byte for byte`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(b) no --push: no progress call, release_wait skipped (negative control)', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, push: false });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'merged_not_pushed');
    assert.strictEqual(out.writeback, 'ok');
    assert.strictEqual(out.release_wait, 'skipped');

    // The [land] comment still goes out; the release wait does NOT. noteMerged
    // adds a `task update [stage:merged]` call on every merged finish; ignore it.
    const all = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean)
      .filter((line) => !line.startsWith('task update ') && !line.includes('stage-event:'));
    assert.strictEqual(all.length, 1, `expected only the [land] comment, got: ${all.join(' | ')}`);
    assert.ok(all[0].startsWith('task comment '), `expected a comment call, got: ${all[0]}`);
    assert.strictEqual(
      progressCalls(fleet.log).filter((line) => line.includes('land-branch:')).length,
      0,
      'land-branch progress must not be called without --push',
    );

    const record = readRecord(stateDir);
    assert.strictEqual(record.release_wait, 'skipped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(c) fleet refuses the progress call: still landed, exit 0, release_wait failed (negative control)', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    // fail=true makes both the comment and the progress call exit 1 — the
    // progress refusal (for example the caller is not the assignee) is the case
    // under test; the comment failing alongside only mirrors a total fleet outage.
    const fleet = fakeFleet(dir, { fail: true });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });

    // The merge itself must succeed and the exit code must not change.
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.release_wait, 'failed');
    // No unexpected stderr: the failure is signalled only through the output field.
    assert.ok(!/release/.test(result.stderr || ''), `unexpected stderr: ${result.stderr}`);

    const waits = progressCalls(fleet.log).filter((line) => line.includes('land-branch:'));
    assert.strictEqual(waits.length, 1, `expected the progress call to be attempted, got: ${progressCalls(fleet.log).join(' | ')}`);

    const record = readRecord(stateDir);
    assert.strictEqual(record.release_wait, 'requested');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(d) --component foo: the wait names release:foo@<sha12>', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, extraArgs: ['--component', 'foo'],
    });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.release_wait, 'ok');

    const merge12 = out.sha.slice(0, 12);
    const logged = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
    const waitingOn = logged.filter((line) => line.includes('--waiting-on release:')).map((line) => {
      const parts = line.split(' ');
      return parts[parts.indexOf('--waiting-on') + 1];
    });
    assert.deepStrictEqual(waitingOn, [`release:foo@${merge12}`]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('(e) a remote URL ending in .git/ still yields the bare repo name (grok g1)', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    git(['remote', 'set-url', 'origin', `${bare}/`], work);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    const waits = progressCalls(fleet.log).filter((line) => line.includes('land-branch:'));
    assert.strictEqual(waits.length, 1);
    assert.match(waits[0], new RegExp(`release:remote@${out.sha.slice(0, 12)} `));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
