'use strict';
require('./lib/test-tmp').isolateTmp('lbrw-');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/land-branch-release-wait.test.js
// Pushed and unpushed merges never register a release wait, including on fleet
// failure, explicit components and remote URLs ending in .git/.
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
function makeRepo(dir, feature = 'b.txt') {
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
  fs.writeFileSync(path.join(work, feature), 'feature\n');
  git(['add', feature], work);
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
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(binDir, 'git'), `#!/bin/sh\nif [ \"$1\" = -C ] && [ -z \"$2\" ]; then exit 1; fi\nexec \"${realGit}\" \"$@\"\n`, { mode: 0o755 });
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
function runLand(work, { fleetBin, binDir, stateDir, push = true, extraArgs = [], cwd = work }) {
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
  // ownerAddress() resolves the seat from the RUNNER's ambient FLEET_ADDRESS /
  // CLAUDE_CODE_SESSION_ID and adds one `fleet whoami --session` call per land — a leak
  // from the process running this suite, not part of the land protocol under test. Drop
  // both so the call count below counts only land's own fleet calls, on every runner.
  delete env.FLEET_ADDRESS;
  delete env.CLAUDE_CODE_SESSION_ID;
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
  return spawnSync('node', args, { cwd, encoding: 'utf8', env, timeout: 60000 });
}

function readRecord(stateDir) {
  const lines = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 1, `expected one record, got ${lines.length}`);
  return JSON.parse(lines[0]);
}

test('(a) landed merge does not register a release wait', (t) => {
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
    assert.strictEqual(out.release_wait, undefined);

    assert.deepStrictEqual(progressCalls(fleet.log).filter((line) => line.includes('--waiting-on release:')), []);
    const record = readRecord(stateDir);
    assert.strictEqual(record.task, TASK_ID);
    assert.strictEqual(record.merge, out.sha.slice(0, 12));
    assert.strictEqual(record.release_wait, undefined);

  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(b) no --push: no release wait', (t) => {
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
    assert.strictEqual(out.release_wait, undefined);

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
    assert.strictEqual(record.release_wait, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(c) fleet refusal: still landed and no release wait', (t) => {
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
    assert.strictEqual(out.release_wait, undefined);
    // No unexpected stderr: the failure is signalled only through the output field.
    assert.ok(!/release/.test(result.stderr || ''), `unexpected stderr: ${result.stderr}`);

    const waits = progressCalls(fleet.log).filter((line) => line.includes('land-branch:'));
    assert.strictEqual(waits.length, 0);

    const record = readRecord(stateDir);
    assert.strictEqual(record.release_wait, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(d) --component foo does not register a release wait', (t) => {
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
    assert.strictEqual(out.release_wait, undefined);

    const merge12 = out.sha.slice(0, 12);
    const logged = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
    const waitingOn = logged.filter((line) => line.includes('--waiting-on release:')).map((line) => {
      const parts = line.split(' ');
      return parts[parts.indexOf('--waiting-on') + 1];
    });
    assert.deepStrictEqual(waitingOn, []);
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
    assert.strictEqual(waits.length, 0);
    assert.strictEqual(out.release_wait, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const [name, feature, subdir, expected] of [
  ['test-only', 'feature.test.js', false, true],
  ['product', 'feature.js', false, false],
  ['test-only from subdirectory', 'feature.test.js', true, true],
]) {
  test(`close hand-in: ${name}`, () => {
    const dir = tempDir();
    try {
      const { work } = makeRepo(dir, feature);
      const fleet = fakeFleet(dir);
      const cwd = subdir ? path.join(work, 'nested') : work;
      fs.mkdirSync(cwd, { recursive: true });
      const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir,
        stateDir: path.join(dir, 'state'), cwd, extraArgs: ['--kind', 'close', '--next', 'done', '--hosts', 'none'] });
      assert.strictEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
      assert.strictEqual(JSON.parse(result.stdout).status, 'landed');
      const handins = callsWith(fleet.log, 'task result');
      assert.strictEqual(handins.length, expected ? 1 : 0);
      if (!expected) assert.ok(callsWith(fleet.log, 'task comment').some(line => line.includes('產品碼')));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('unreadable classification withholds hand-in and explains the failure', () => {
  const dir = tempDir();
  const old = process.env.FLEET_BIN;
  const oldAuto = process.env.AUTOPILOT_FLEET_BIN;
  try {
    const fleet = fakeFleet(dir);
    process.env.FLEET_BIN = fleet.bin;
    process.env.AUTOPILOT_FLEET_BIN = fleet.bin;
    const result = require('./lib/land-writeback').handInClose(TASK_ID, 'bad', 'develop', {}, null, path.join(dir, 'missing'));
    assert.strictEqual(result.withheld, true);
    assert.deepStrictEqual(callsWith(fleet.log, 'task result'), []);
    const comments = callsWith(fleet.log, 'task comment').join('\n');
    assert.match(comments, /分類讀不到/);
    assert.doesNotMatch(comments, /有產品碼/);
  } finally {
    if (old === undefined) delete process.env.FLEET_BIN; else process.env.FLEET_BIN = old;
    if (oldAuto === undefined) delete process.env.AUTOPILOT_FLEET_BIN; else process.env.AUTOPILOT_FLEET_BIN = oldAuto;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
