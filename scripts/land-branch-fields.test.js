'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/land-branch-fields.test.js
// land-branch.js [land] line fields: a landed merge writes ONE fleet comment in the
// exact v:2 shape —
//   [land] merge=<12> target=<branch> cleanup=<...> train=<...> component=<slug>
//          hosts=<ns/courier,…|registered|none> kind=<...> next=<to end of line>
// — plus one v:2 JSON line in land-records.jsonl, local record FIRST, then the
// [land] comment, then one release wait (`--waiting-on release:<component>@<sha12>`).
// The fields default from
// the ticket's done_when (first `cmd <cmd> =~ <needle>` -> readback) and the
// change set (test/docs-only -> hosts=none, never kind=close); --hosts/--kind/
// --next override them. kind=close + hosts=none hands the ticket in once with
// `fleet task result <task> done` after a successful comment.
// Reverse controls: dropping the release-wait call makes the first case red;
// dropping the local-record-first order makes the spooled case red.
// Fixture remotes are local bare repos. Every land runs under a temp HOME with
// the fake fleet dir prepended to PATH (spec: the real home's Claude state is
// never read). FLEET_BIN points at the fake.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LAND_BRANCH = path.join(__dirname, 'land-branch.js');
const LAND_FIELDS = path.join(__dirname, 'lib', 'land-fields.js');
const LAND_WRITEBACK = path.join(__dirname, 'lib', 'land-writeback.js');
const TASK_ID = '01TESTTESTTESTTESTTESTTEST';

// Load-time guard: a forgotten FLEET_BIN must hit this failing stub, never a
// real fleet. Each test points FLEET_BIN, AUTOPILOT_FLEET_BIN, and PATH at its
// own fake and restores these values when it finishes.
const FAIL_FLEET_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'land-fields-fail-fleet-'));
const FAIL_FLEET = path.join(FAIL_FLEET_DIR, 'fleet');
fs.writeFileSync(FAIL_FLEET, '#!/bin/sh\necho "land-fields test refused a real fleet call" >&2\nexit 1\n', { mode: 0o755 });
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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'land-branch-fields-test-'));
}

// makeRepo: bare remote named remote.git + clone, develop pushed, feat/land one
// commit ahead carrying the Fleet-Task trailer. featFiles replace the b.txt
// default (test/docs-only fixtures). Clone left on develop.
function makeRepo(dir, { featFiles = null } = {}) {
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
  for (const [rel, content] of Object.entries(featFiles || { 'b.txt': 'feature\n' })) {
    fs.mkdirSync(path.join(work, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), content);
  }
  git(['add', '-A'], work);
  git(['commit', '-qm', `feature\n\nFleet-Task: ${TASK_ID}\n`], work);
  git(['checkout', '-q', 'develop'], work);
  return { bare, work };
}

// A fake fleet that records every call (one log line each, argv joined with
// spaces; the comment text is one argv element, so a `next` with spaces stays
// one token). Modes:
//   ok        — every call exits 0; `task show` answers showJson (or {}).
//   failAll   — every call exits 1 (fleet outage).
//   failComment — only `task comment` exits 1 (record-first => spooled).
//   failResult — only `task result` exits 1 (handin: failed).
function fakeFleet(dir, { mode = 'ok', showJson = null } = {}) {
  const log = path.join(dir, 'fleet-calls.log');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'fleet');
  const showBody = showJson ? JSON.stringify(showJson).replace(/'/g, "'\\''") : '';
  fs.writeFileSync(bin, `#!/bin/sh
printf '%s' "$*" | tr '\\n' ' ' >> "${log}"
printf '\\n' >> "${log}"
case "${mode}" in
  failAll) exit 1 ;;
  failComment) [ "$1" = task ] && [ "$2" = comment ] && exit 1 ;;
  failResult) [ "$1" = task ] && [ "$2" = result ] && exit 1 ;;
esac
if [ "$1" = task ] && [ "$2" = show ]; then
  printf '%s\\n' '${showBody}'
fi
exit 0
`, { mode: 0o755 });
  return { bin, binDir, log };
}

function allCalls(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
}

function commentCalls(logPath) {
  return allCalls(logPath).filter((line) => line.startsWith('task comment '));
}

function resultCalls(logPath) {
  return allCalls(logPath).filter((line) => line.startsWith('task result '));
}

function showTask({ done_when_items = [] } = {}) {
  return { task_id: TASK_ID, state: 'running', done_when: { total: done_when_items.length, checked: 0 }, done_when_items };
}

// runLand: temp HOME (land-records.jsonl lands under the explicit state dir),
// fake fleet dir prepended to PATH. Extra argv is appended after the fixed
// args; push=false drops --push. `expectFail` keeps a non-zero exit from
// throwing so usage stops can be asserted.
function runLand(work, { fleetBin, binDir, stateDir, push = true, extraArgs = [], expectFail = false } = {}) {
  const home = path.join(work, '..', 'home');
  fs.mkdirSync(home, { recursive: true });
  const body = path.join(work, '..', 'body.txt');
  const review = path.join(work, '..', 'review.json');
  fs.writeFileSync(body, 'land the reviewed branch\n');
  fs.writeFileSync(review, JSON.stringify({
    verdict: 'SHIP-AS-IS', model: 'grok-4.7', runner: 'test-runner',
    head_sha: git(['rev-parse', 'refs/heads/feat/land^{commit}'], work),
  }));
  const env = {
    ...gitEnv(),
    HOME: home,
    FLEET_BIN: fleetBin,
    AUTOPILOT_FLEET_BIN: fleetBin,
    AUTOPILOT_STATE_DIR: stateDir,
    LAND_BRANCH_SUITES_CMD: '["true"]',
    LAND_BRANCH_CHECK_CMDS: '[]',
    AUTOPILOT_HUB_BREAKER: '0',
    AUTOPILOT_SESSION_MODE_DIR: path.join(home, 'session-mode'),
    XDG_RUNTIME_DIR: path.join(home, 'xdg'),
    AUTOPILOT_TASK_FAIL_WRITE: '0',
  };
  fs.mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true });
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
  const result = spawnSync('node', args, { cwd: work, encoding: 'utf8', env, timeout: 60000 });
  if (result.status !== 0 && !expectFail) {
    let out = {};
    try { out = JSON.parse(result.stdout); } catch { /* not JSON */ }
    let logTail = '';
    if (out.log) { try { logTail = fs.readFileSync(out.log, 'utf8').split('\n').slice(-12).join('\n'); } catch { /* gone */ } }
    throw new Error(`land exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}\nlog tail:\n${logTail}`);
  }
  return result;
}

function readRecord(stateDir) {
  const lines = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 1, `expected one record, got ${lines.length}`);
  return JSON.parse(lines[0]);
}

test('landed merge posts the exact v:2 [land] line, a v:2 record, and one release wait', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask({ done_when_items: [{ text: 'cmd git log -1 --format=%s =~ feature' }] }) });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'ok');
    assert.strictEqual(out.release_wait, 'ok');

    const merge12 = out.sha.slice(0, 12);
    const expected = `[land] merge=${merge12} target=develop cleanup=ok train=none component=remote hosts=registered kind=readback next=git log -1 --format=%s => feature`;
    const comments = commentCalls(fleet.log);
    assert.strictEqual(comments.length, 1, `expected one comment, got: ${comments.join(' | ')}`);
    assert.strictEqual(comments[0], `task comment ${TASK_ID} ${expected}`);

    const waits = allCalls(fleet.log).filter((call) => call.startsWith('task progress '));
    const landWaits = waits.filter((call) => call.includes('land-branch: merged'));
    assert.strictEqual(landWaits.length, 1, `expected one land-branch release wait, got: ${waits.join(' | ')}`);
    assert.strictEqual(
      landWaits[0],
      `task progress ${TASK_ID} waiting --waiting-on release:remote@${merge12} land-branch: merged, awaiting rollout readback`,
    );
    const releaseWaits = waits.filter((call) => call.includes('--waiting-on release:'));
    assert.strictEqual(
      releaseWaits.length,
      1,
      `expected exactly one --waiting-on release: progress call, got: ${releaseWaits.join(' | ')}`,
    );
    assert.strictEqual(releaseWaits[0], landWaits[0]);
    const stageMerged = allCalls(fleet.log).filter((call) => call.includes('[stage:merged]'));
    assert.strictEqual(
      stageMerged.length,
      1,
      `expected the [stage:merged] stage record, got: ${stageMerged.join(' | ')}`,
    );
    assert.strictEqual(resultCalls(fleet.log).length, 0);

    const record = readRecord(stateDir);
    assert.strictEqual(record.v, 2);
    assert.strictEqual(record.task, TASK_ID);
    assert.strictEqual(record.seat, ''); // FLEET_ADDRESS unset, no session id: unresolvable seat
    assert.strictEqual(record.merge, merge12);
    assert.strictEqual(record.target, 'develop');
    assert.strictEqual(record.cleanup, 'ok');
    assert.strictEqual(record.train, 'none');
    assert.strictEqual(record.component, 'remote');
    assert.deepStrictEqual(record.hosts, ['registered']);
    assert.strictEqual(record.kind, 'readback');
    assert.strictEqual(record.next, 'git log -1 --format=%s => feature');
    assert.strictEqual(record.release_wait, 'requested');
    assert.ok(typeof record.at === 'string' && record.at.length > 0);
    // The v:2 record's fields round-trip through the parser.
    const parsed = require(LAND_FIELDS).parseLandLine(expected);
    assert.strictEqual(parsed.v, 2);
    assert.strictEqual(parsed.component, 'remote');
    assert.deepStrictEqual(parsed.hosts, ['registered']);
    assert.strictEqual(parsed.kind, 'readback');
    assert.strictEqual(parsed.next, 'git log -1 --format=%s => feature');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('comment failure leaves the complete local record and reports spooled', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { mode: 'failComment' });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });

    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'spooled');
    // Record was written before the failed comment: complete v:2 line.
    const record = readRecord(stateDir);
    assert.strictEqual(record.v, 2);
    assert.strictEqual(record.merge, out.sha.slice(0, 12));
    assert.strictEqual(record.target, 'develop');
    assert.strictEqual(record.kind, 'ask');
    assert.strictEqual(record.next, '原單沒有寫上線後的下一步，請原席判一次');
    assert.deepStrictEqual(record.hosts, ['registered']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fleet outage also spools (record first), exit stays 0', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { mode: 'failAll' });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    assert.strictEqual(JSON.parse(result.stdout).writeback, 'spooled');
    assert.strictEqual(readRecord(stateDir).v, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('done_when with no cmd item defaults to kind=ask with the fallback next', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask({ done_when_items: [{ text: 'readback by hand' }] }) });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const record = readRecord(stateDir);
    assert.strictEqual(record.kind, 'ask');
    assert.strictEqual(record.next, '原單沒有寫上線後的下一步，請原席判一次');
    assert.deepStrictEqual(record.hosts, ['registered']); // b.txt is not test/docs
    const comment = commentCalls(fleet.log)[0];
    assert.ok(comment.includes(' kind=ask next=原單沒有寫上線後的下一步，請原席判一次'), comment);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('docs-only change defaults to hosts=none but never kind=close, and no task result', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir, { featFiles: { 'docs/notes.md': 'notes\n' } });
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const record = readRecord(stateDir);
    assert.deepStrictEqual(record.hosts, ['none']);
    assert.notStrictEqual(record.kind, 'close', 'test/docs-only must not auto-close the ticket');
    assert.strictEqual(record.kind, 'ask');
    assert.strictEqual(resultCalls(fleet.log).length, 0, 'no hand-in without an explicit kind=close');
    assert.ok(commentCalls(fleet.log)[0].includes(' hosts=none '), commentCalls(fleet.log)[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit kind=close + hosts=none hands in once with the Used line', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir, { featFiles: { 'docs/notes.md': 'notes\n' } });
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      extraArgs: ['--kind', 'close', '--next', 'docs only; merge is the delivery', '--hosts', 'none'],
    });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'ok');
    assert.strictEqual(out.handin, undefined);
    const results = resultCalls(fleet.log);
    assert.strictEqual(results.length, 1, `expected one task result, got: ${results.join(' | ')}`);
    assert.ok(results[0].startsWith(`task result ${TASK_ID} done `), results[0]);
    assert.ok(results[0].includes(out.sha), `result text must carry the merge sha: ${results[0]}`);
    // The fake joins argv with spaces, so the three-line text is one log line:
    // the Used line must be present and come after the merge-sha line.
    assert.ok(results[0].indexOf('Used: n/a 只改測試或文件，合併進 develop 即生效') > results[0].indexOf(out.sha),
      `result text must end with the Used line: ${results[0]}`);
    const record = readRecord(stateDir);
    assert.strictEqual(record.kind, 'close');
    assert.deepStrictEqual(record.hosts, ['none']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit kind=close + hosts=none with a failing task result reports handin: failed', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir, { featFiles: { 'docs/notes.md': 'notes\n' } });
    const fleet = fakeFleet(dir, { mode: 'failResult', showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      extraArgs: ['--kind', 'close', '--next', 'docs only', '--hosts', 'none'],
    });
    assert.strictEqual(result.status, 0, `handin failure must not fail the land: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'landed');
    assert.strictEqual(out.writeback, 'ok');
    assert.strictEqual(out.handin, 'failed');
    assert.strictEqual(resultCalls(fleet.log).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit hosts list and kind/next land verbatim in the line', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      extraArgs: ['--hosts', 'ns/courier-a,ns/courier-b', '--kind', 'try', '--next', 'run the flow on both hosts'],
    });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const record = readRecord(stateDir);
    assert.deepStrictEqual(record.hosts, ['ns/courier-a', 'ns/courier-b']);
    assert.strictEqual(record.kind, 'try');
    assert.strictEqual(record.next, 'run the flow on both hosts');
    assert.ok(commentCalls(fleet.log)[0].includes(' hosts=ns/courier-a,ns/courier-b kind=try next=run the flow on both hosts'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('next with =, spaces and a newline round-trips through format then parse', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const rawNext = 'git log -1 --format=%s a=1 and b=2\nthen git show --stat HEAD';
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      extraArgs: ['--kind', 'readback', '--next', rawNext],
    });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const record = readRecord(stateDir);
    assert.strictEqual(record.next, 'git log -1 --format=%s a=1 and b=2 then git show --stat HEAD', 'newline collapses to a space');
    const parsed = require(LAND_FIELDS).parseLandLine(commentCalls(fleet.log)[0].slice(`task comment ${TASK_ID} `.length));
    assert.strictEqual(parsed.next, record.next);
    assert.strictEqual(parsed.kind, 'readback');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('illegal --hosts stops before the merge: usage exit 2, target branch unchanged', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const before = git(['rev-parse', 'develop'], bare);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, expectFail: true,
      extraArgs: ['--hosts', 'not-a-courier'],
    });
    assert.strictEqual(result.status, 2, `expected usage exit 2, got ${result.status}: ${result.stdout}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'usage');
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before, 'no merge may land');
    assert.ok(!fs.existsSync(fleet.log), 'fleet must not be called');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('illegal --kind stops before the merge: usage exit 2, target branch unchanged', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const before = git(['rev-parse', 'develop'], bare);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, expectFail: true,
      extraArgs: ['--kind', 'bogus', '--next', 'x'],
    });
    assert.strictEqual(result.status, 2, `expected usage exit 2, got ${result.status}: ${result.stdout}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'usage');
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before, 'no merge may land');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only --kind (no --next) is usage before the merge', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const before = git(['rev-parse', 'develop'], bare);
    const fleet = fakeFleet(dir);
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), expectFail: true,
      extraArgs: ['--kind', 'readback'],
    });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(JSON.parse(result.stdout).status, 'usage');
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('kind=close with hosts=registered is usage before the merge', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const before = git(['rev-parse', 'develop'], bare);
    const fleet = fakeFleet(dir);
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), expectFail: true,
      extraArgs: ['--kind', 'close', '--next', 'x', '--hosts', 'registered'],
    });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(JSON.parse(result.stdout).status, 'usage');
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('kind=close without --hosts is usage before the merge', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const before = git(['rev-parse', 'develop'], bare);
    const fleet = fakeFleet(dir);
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), expectFail: true,
      extraArgs: ['--kind', 'close', '--next', 'x'],
    });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(JSON.parse(result.stdout).status, 'usage');
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--component overrides the remote repo name in the record', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, extraArgs: ['--component', 'autopilot'],
    });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    assert.strictEqual(readRecord(stateDir).component, 'autopilot');
    assert.ok(commentCalls(fleet.log)[0].includes(' component=autopilot '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no --push still writes the v:2 line with cleanup=partial:not-pushed', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask({ done_when_items: [{ text: 'cmd git log -1 --format=%s =~ feature' }] }) });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, push: false });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.status, 'merged_not_pushed');
    assert.strictEqual(out.writeback, 'ok');
    assert.ok(commentCalls(fleet.log)[0].includes(' cleanup=partial:not-pushed '));
    assert.strictEqual(readRecord(stateDir).cleanup, 'partial:not-pushed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Negative control for the module itself: restoring a release-wait shape into
// the shipped line (a --waiting-on call) is exactly what the first case pins
// against; here the pure functions pin the shape directly.
test('land-fields: parseLandLine reads a legacy v:1 line as v:1', () => {
  const lf = require(LAND_FIELDS);
  const parsed = lf.parseLandLine('[land] merge=abcdef012345 target=develop cleanup=ok train=none');
  assert.deepStrictEqual(parsed, {
    v: 1, merge: 'abcdef012345', target: 'develop', cleanup: 'ok', train: 'none', next: '',
  });
});

test('land-fields: formatLandLine rejects an illegal hosts entry', () => {
  const lf = require(LAND_FIELDS);
  assert.throws(() => lf.formatLandLine({
    merge: 'abcdef012345', target: 'develop', cleanup: 'ok', train: 'none',
    component: 'autopilot', hosts: ['no-slash'], kind: 'ask', next: 'x',
  }), /invalid hosts entry/);
});

// --- Points 3, 4, 5 of the second land-fields round: a merge that was not
// pushed never hands kind=close in; a done_when command the receiver may not
// run degrades to kind=ask instead of kind=readback; an over-long derived
// next is truncated instead of dropping the whole writeback. Each case fails
// if its guard is removed (negative control: the unguarded deriveNext emits
// kind=readback / throws on length, and the CLI hands in on --not-pushed).
test('land-writeback CLI: --not-pushed kind=close writes the line but never calls task result', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir, { featFiles: { 'docs/notes.md': 'notes\n' } });
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, push: false,
      extraArgs: ['--kind', 'close', '--next', 'docs only', '--hosts', 'none'] });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'merged_not_pushed');
    assert.strictEqual(resultCalls(fleet.log).length, 0, 'not-pushed must not hand in');
    assert.strictEqual(readRecord(stateDir).kind, 'close');
    assert.ok(commentCalls(fleet.log)[0].includes(' cleanup=partial:not-pushed '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('land-writeback CLI: non-git done_when command degrades to kind=ask with the evidence next', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask({ done_when_items: [{ text: 'cmd curl -s https://example.invalid/hook =~ 200' }] }) });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const record = readRecord(stateDir);
    assert.strictEqual(record.kind, 'ask');
    assert.strictEqual(record.next, 'done_when：curl -s https://example.invalid/hook => 200');
    assert.ok(commentCalls(fleet.log)[0].includes(' kind=ask next=done_when：curl -s https://example.invalid/hook => 200'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('land-writeback CLI: done_when git command with .. degrades to kind=ask', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask({ done_when_items: [{ text: 'cmd git log -- ../outside =~ leak' }] }) });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const record = readRecord(stateDir);
    assert.strictEqual(record.kind, 'ask');
    assert.strictEqual(record.next, 'done_when：git log -- ../outside => leak');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('land-writeback CLI: explicit kind=readback with a non-git next is usage before any git action', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const before = git(['rev-parse', 'develop'], bare);
    const fleet = fakeFleet(dir);
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'),
      expectFail: true, extraArgs: ['--kind', 'readback', '--next', 'curl -s https://example.invalid => 200'] });
    assert.strictEqual(result.status, 2, `expected usage exit 2, got ${result.status}: ${result.stdout}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'usage');
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before, 'no merge may land');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('land-writeback CLI: explicit kind=readback with an absolute path is usage', (t) => {
  const dir = tempDir();
  try {
    const { bare, work } = makeRepo(dir);
    const before = git(['rev-parse', 'develop'], bare);
    const fleet = fakeFleet(dir);
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'),
      expectFail: true, extraArgs: ['--kind', 'readback', '--next', 'git log -- /etc/passwd => x'] });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(JSON.parse(result.stdout).status, 'usage');
    assert.strictEqual(git(['rev-parse', 'develop'], bare), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('land-writeback: invalid [land] line is refused before any local record is written', (t) => {
  const dir = tempDir();
  const previous = process.env.AUTOPILOT_STATE_DIR;
  process.env.AUTOPILOT_STATE_DIR = path.join(dir, 'state');
  try {
    const wb = require(LAND_WRITEBACK);
    const git = () => ({ status: 0, stdout: '', stderr: '' });
    // A target with whitespace passes resolveLandFields but cannot pass
    // formatLandLine; the writeback must return failed without
    // appendLandRecord creating the file.
    const outcome = wb.writebackMergeResult({
      fleetTask: TASK_ID, component: null, hosts: null, kind: null, next: null,
    }, git, { merge: 'a'.repeat(40), cleanup: 'ok', target: 'bad target', checks: {} });
    assert.deepStrictEqual(outcome, { writeback: 'failed' });
    assert.ok(!fs.existsSync(path.join(dir, 'state', 'land-records.jsonl')),
      'format failure must not leave a local record row');
  } finally {
    if (previous === undefined) delete process.env.AUTOPILOT_STATE_DIR;
    else process.env.AUTOPILOT_STATE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('land-fields: isSafeReadbackCommand rejects attached = and -C path values', () => {
  const lf = require(LAND_FIELDS);
  for (const command of [
    'git --git-dir=/abs log -1',
    'git --work-tree=../outside log -1',
    'git -C/abs log -1',
    'git log -- "/abs"',
    'git --git-dir=~/repo log -1',
    'git -C.. log -1',
    'git log -- ../outside',
  ]) {
    assert.strictEqual(lf.isSafeReadbackCommand(command), false, command);
  }
  for (const command of [
    'git log -1 --format=%s',
    'git log --git-dir=. log -1',
    'git -C. log -1',
    'git log -- a..b',
    // Bare flags carry no path value: the `-` check must not skip the whole
    // token, or a value attached to a flag (`-O../outside`) hides a path.
    'git diff -1',
    'git diff --stat',
    'git diff --',
  ]) {
    assert.strictEqual(lf.isSafeReadbackCommand(command), true, command);
  }
});

test('land-fields: isSafeReadbackCommand rejects a path value attached to a flag', () => {
  const lf = require(LAND_FIELDS);
  // The old `token.startsWith('-')` skip let the value glued onto a short
  // flag escape the path check entirely.
  for (const command of [
    'git diff -O/../outside',
    'git diff -O~/orderfile',
  ]) {
    assert.strictEqual(lf.isSafeReadbackCommand(command), false, command);
  }
});

test('land-writeback: component defaults from the named --remote, origin when omitted', (t) => {
  const dir = tempDir();
  const previous = process.env.AUTOPILOT_STATE_DIR;
  process.env.AUTOPILOT_STATE_DIR = path.join(dir, 'state');
  try {
    const wb = require(LAND_WRITEBACK);
    const calls = [];
    const git = (args) => {
      calls.push(args);
      if (args[0] === 'remote') return { status: 0, stdout: args[2] === 'upstream' ? 'git@example.com:team/upstream.git' : 'git@example.com:team/origin.git', stderr: '' };
      if (args[0] === 'diff') return { status: 0, stdout: 'b.txt\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const opts = { fleetTask: TASK_ID, component: null, hosts: null, kind: null, next: null };
    // The fleet helpers are not stubbed here: readDoneWhen fails closed and
    // the comment call fails closed, but the record is written first.
    const named = wb.writebackMergeResult({ ...opts, remote: 'upstream' }, git, { merge: 'a'.repeat(40), cleanup: 'ok', target: 'develop', checks: {} });
    const fallback = wb.writebackMergeResult({ ...opts }, git, { merge: 'b'.repeat(40), cleanup: 'ok', target: 'develop', checks: {} });
    assert.ok(['ok', 'spooled'].includes(named.writeback), named.writeback);
    assert.ok(['ok', 'spooled'].includes(fallback.writeback), fallback.writeback);
    const lines = fs.readFileSync(path.join(dir, 'state', 'land-records.jsonl'), 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 2);
    assert.strictEqual(JSON.parse(lines[0]).component, 'upstream');
    assert.strictEqual(JSON.parse(lines[1]).component, 'origin');
    assert.ok(calls.some((args) => args.join(' ') === 'remote get-url upstream'));
    assert.ok(calls.some((args) => args.join(' ') === 'remote get-url origin'));
  } finally {
    if (previous === undefined) delete process.env.AUTOPILOT_STATE_DIR;
    else process.env.AUTOPILOT_STATE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('land-fields: truncated derived next is kind=ask; under-cap safe command stays readback', () => {
  const lf = require(LAND_FIELDS);
  const long = lf.deriveNext({ doneWhen: [{ text: `cmd git log -1 =~ ${'x'.repeat(500)}` }] });
  assert.strictEqual(long.kind, 'ask');
  assert.ok(long.next.length <= 400 && long.next.startsWith('git log -1 => '), long.next);
  const short = lf.deriveNext({ doneWhen: [{ text: 'cmd git log -1 =~ feature' }] });
  assert.strictEqual(short.kind, 'readback');
  assert.strictEqual(short.next, 'git log -1 => feature');
});

test('land-writeback CLI: over-long done_when next is truncated to 400 and downgraded to ask', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const longNeedle = 'x'.repeat(500);
    const fleet = fakeFleet(dir, { showJson: showTask({ done_when_items: [{ text: `cmd git log -1 =~ ${longNeedle}` }] }) });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    assert.strictEqual(JSON.parse(result.stdout).writeback, 'ok');
    const record = readRecord(stateDir);
    // Truncation loses the tail of the command, so the kind may not stay readback.
    assert.strictEqual(record.kind, 'ask');
    assert.ok(record.next.length <= 400, `next must be at most 400, got ${record.next.length}`);
    assert.ok(record.next.startsWith('git log -1 => '), record.next);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('land-fields: illegal --component name is normalized, never refused', () => {
  const lf = require(LAND_FIELDS);
  assert.strictEqual(lf.normalizeComponent('My_Component/Name'), 'my-component-name');
  assert.strictEqual(lf.normalizeComponent('--Weird__Name--'), 'weird-name');
  assert.strictEqual(lf.normalizeComponent('___'), 'unknown');
  assert.strictEqual(lf.normalizeComponent(''), 'unknown');
});

test('land-writeback CLI: illegal --component is normalized in the record', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      extraArgs: ['--component', 'My_Component/Name'] });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    assert.strictEqual(readRecord(stateDir).component, 'my-component-name');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A git stub that records every invocation and fails every call, so a usage
// refusal is provable to happen before any git action. `git` is resolved from
// PATH by land-writeback's makeGit; the stub shadows the real one.
function gitStub(dir) {
  const log = path.join(dir, 'git-calls.log');
  const binDir = path.join(dir, 'gitbin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'git');
  fs.writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
exit 1
`, { mode: 0o755 });
  return { binDir, log };
}

test('land-writeback CLI: --kind close without --hosts is exit 2 and never calls git', (t) => {
  const dir = tempDir();
  try {
    const stub = gitStub(dir);
    const previous = process.env.AUTOPILOT_STATE_DIR;
    process.env.AUTOPILOT_STATE_DIR = path.join(dir, 'state');
    const result = spawnSync('node', [
      LAND_WRITEBACK, '--repo', dir, '--merge', 'a'.repeat(40), '--target', 'develop',
      '--fleet-task', TASK_ID, '--cleanup', 'ok', '--kind', 'close', '--next', 'docs only',
    ], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${stub.binDir}:${process.env.PATH || ''}` },
      timeout: 60000,
    });
    assert.strictEqual(result.status, 2, `expected usage exit 2, got ${result.status}: ${result.stdout}`);
    assert.strictEqual(JSON.parse(result.stdout).status, 'usage');
    assert.ok(!fs.existsSync(stub.log), 'usage refusal must happen before any git call');
    if (previous === undefined) delete process.env.AUTOPILOT_STATE_DIR;
    else process.env.AUTOPILOT_STATE_DIR = previous;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// makeRepoRemote: like makeRepo, but the bare remote is added as `upstream`
// (not origin) so a land against that remote must derive component=upstream
// from its URL, not from the origin default.
function makeRepoRemote(dir) {
  const bare = path.join(dir, 'upstream.git');
  const work = path.join(dir, 'work');
  git(['init', '-q', '--bare', bare]);
  git(['clone', '-q', bare, work]);
  git(['remote', 'rename', 'origin', 'upstream'], work);
  git(['checkout', '-q', '-b', 'develop'], work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'base\n');
  git(['add', 'a.txt'], work);
  git(['commit', '-qm', 'base'], work);
  git(['push', '-q', '-u', 'upstream', 'develop'], work);
  git(['checkout', '-q', '-b', 'feat/land'], work);
  fs.writeFileSync(path.join(work, 'b.txt'), 'feature\n');
  git(['add', '-A'], work);
  git(['commit', '-qm', `feature\n\nFleet-Task: ${TASK_ID}\n`], work);
  git(['checkout', '-q', 'develop'], work);
  return { bare, work };
}

test('land-branch: non-origin --remote derives component from that remote URL', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepoRemote(dir);
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      extraArgs: ['--remote', 'upstream', '--base-ref', 'upstream/develop'],
    });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    assert.strictEqual(readRecord(stateDir).component, 'upstream');
    assert.ok(commentCalls(fleet.log)[0].includes(' component=upstream '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('land-writeback CLI: prints one JSON line for the same merge as land-branch', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask({ done_when_items: [{ text: 'cmd git log -1 --format=%s =~ feature' }] }) });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, `land failed: ${result.stderr}\nstdout: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    const merge = out.sha;
    // The CLI re-runs against the landed merge: it must emit the same
    // writeback outcome shape (ok) and write a second identical [land] line.
    const env = {
      ...gitEnv(), HOME: path.join(work, '..', 'home'), FLEET_BIN: fleet.bin,
      AUTOPILOT_FLEET_BIN: fleet.bin,
      AUTOPILOT_STATE_DIR: stateDir, AUTOPILOT_TASK_FAIL_WRITE: '0',
      PATH: `${fleet.binDir}:${process.env.PATH || ''}`,
    };
    const cli = spawnSync('node', [
      LAND_WRITEBACK, '--repo', work, '--merge', merge, '--target', 'develop',
      '--fleet-task', TASK_ID, '--cleanup', 'ok',
    ], { cwd: work, encoding: 'utf8', env, timeout: 60000 });
    assert.strictEqual(cli.status, 0, `CLI failed: ${cli.stderr}\n${cli.stdout}`);
    const lines = cli.stdout.trim().split('\n');
    assert.strictEqual(lines.length, 1, `CLI must print one JSON line, got: ${cli.stdout}`);
    assert.strictEqual(JSON.parse(lines[0]).writeback, 'ok');
    assert.strictEqual(commentCalls(fleet.log).length, 2, 'land-branch and CLI each wrote one [land] comment');
    assert.strictEqual(commentCalls(fleet.log)[0], commentCalls(fleet.log)[1]);
    const records = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(records.length, 1, 'land-branch then the writeback CLI still leave one local row');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function useFleet(bin) {
  process.env.FLEET_BIN = bin;
  process.env.AUTOPILOT_FLEET_BIN = bin;
}

test('release wait still registers when the local record cannot be written', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'blocked-state');
    fs.writeFileSync(stateDir, 'not a directory\n');
    const result = runLand(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir });
    assert.strictEqual(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.writeback, 'failed');
    assert.strictEqual(out.release_wait, 'ok');
    const waitingOn = allCalls(fleet.log).filter((line) => line.includes('--waiting-on release:')).map((line) => {
      const parts = line.split(' ');
      return parts[parts.indexOf('--waiting-on') + 1];
    });
    assert.deepStrictEqual(waitingOn, [`release:remote@${out.sha.slice(0, 12)}`]);
    assert.strictEqual(commentCalls(fleet.log).length, 0, 'a failed record still does not send the [land] comment');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second writeback of the same merge appends no second local row and still comments', (t) => {
  const dir = tempDir();
  const previous = process.env.AUTOPILOT_STATE_DIR;
  const stateDir = path.join(dir, 'state');
  process.env.AUTOPILOT_STATE_DIR = stateDir;
  const fleet = fakeFleet(dir, { showJson: showTask() });
  useFleet(fleet.bin);
  const savedPath = process.env.PATH;
  process.env.PATH = `${fleet.binDir}:${savedPath || ''}`;
  try {
    const wb = require(LAND_WRITEBACK);
    const merge = 'c'.repeat(40);
    const git = (args) => {
      if (args[0] === 'remote') return { status: 0, stdout: 'git@example.com:team/widget.git', stderr: '' };
      if (args[0] === 'diff') return { status: 0, stdout: 'b.txt\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const opts = { fleetTask: TASK_ID, component: 'widget', hosts: 'registered', kind: 'ask', next: 'look again' };
    const first = wb.writebackMergeResult(opts, git, { merge, cleanup: 'ok', target: 'develop', checks: {} });
    const second = wb.writebackMergeResult({ ...opts, backfill: true }, git, { merge, cleanup: 'ok', target: 'develop', checks: {} });
    assert.strictEqual(first.writeback, 'ok');
    assert.strictEqual(second.writeback, 'ok');
    const lines = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(commentCalls(fleet.log).length, 2);
  } finally {
    process.env.PATH = savedPath;
    useFleet(FAIL_FLEET);
    if (previous === undefined) delete process.env.AUTOPILOT_STATE_DIR;
    else process.env.AUTOPILOT_STATE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('NO_COMMENT skips the fleet comment and still writes the local record', (t) => {
  const dir = tempDir();
  const previousState = process.env.AUTOPILOT_STATE_DIR;
  const previousNo = process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT;
  const stateDir = path.join(dir, 'state');
  process.env.AUTOPILOT_STATE_DIR = stateDir;
  process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT = '1';
  const fleet = fakeFleet(dir, { showJson: showTask() });
  useFleet(fleet.bin);
  const savedPath = process.env.PATH;
  process.env.PATH = `${fleet.binDir}:${savedPath || ''}`;
  try {
    const wb = require(LAND_WRITEBACK);
    const git = (args) => {
      if (args[0] === 'remote') return { status: 0, stdout: 'git@example.com:team/widget.git', stderr: '' };
      if (args[0] === 'diff') return { status: 0, stdout: 'b.txt\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const outcome = wb.writebackMergeResult(
      { fleetTask: TASK_ID, component: 'widget', hosts: 'registered', kind: 'ask', next: 'look again' },
      git,
      { merge: 'd'.repeat(40), cleanup: 'ok', target: 'develop', checks: {} },
    );
    assert.strictEqual(outcome.writeback, 'ok');
    assert.strictEqual(commentCalls(fleet.log).length, 0);
    const lines = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(JSON.parse(lines[0]).task, TASK_ID);
  } finally {
    process.env.PATH = savedPath;
    useFleet(FAIL_FLEET);
    if (previousState === undefined) delete process.env.AUTOPILOT_STATE_DIR;
    else process.env.AUTOPILOT_STATE_DIR = previousState;
    if (previousNo === undefined) delete process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT;
    else process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT = previousNo;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('kind=close withholds when the merge commit rewrites a product path the branch left untouched', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir, { featFiles: { 'docs/notes.md': 'notes\n' } });
    fs.mkdirSync(path.join(work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(work, 'src/app.js'), 'product\n');
    git(['add', 'src/app.js'], work);
    git(['commit', '-qm', 'product base'], work);
    git(['push', '-q', 'origin', 'develop'], work);
    git(['checkout', '-q', 'feat/land'], work);
    git(['merge', '-q', 'develop'], work);
    git(['checkout', '-q', 'develop'], work);
    git(['merge', '-q', '--no-ff', '--no-commit', 'feat/land'], work);
    git(['mv', 'src/app.js', 'docs/from-product.md'], work);
    git(['commit', '-qm', 'merge with product path rewrite'], work);
    const merge = git(['rev-parse', 'HEAD^{commit}'], work);
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const cli = spawnSync('node', [
      LAND_WRITEBACK, '--repo', work, '--merge', merge, '--target', 'develop',
      '--fleet-task', TASK_ID, '--cleanup', 'ok',
      '--kind', 'close', '--hosts', 'none', '--next', 'docs only',
    ], {
      cwd: work, encoding: 'utf8', timeout: 60000,
      env: {
        ...gitEnv(), HOME: path.join(dir, 'home'), FLEET_BIN: fleet.bin,
        AUTOPILOT_FLEET_BIN: fleet.bin, AUTOPILOT_STATE_DIR: stateDir,
        AUTOPILOT_TASK_FAIL_WRITE: '0',
        PATH: `${fleet.binDir}:${process.env.PATH || ''}`,
      },
    });
    assert.strictEqual(cli.status, 0, `CLI failed: ${cli.stderr}\n${cli.stdout}`);
    assert.strictEqual(resultCalls(fleet.log).length, 0, allCalls(fleet.log).join(' | '));
    assert.ok(commentCalls(fleet.log).some((line) => line.includes('有產品碼，等上線')), commentCalls(fleet.log).join(' | '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit kind=close with product files does not hand in and says 有產品碼，等上線', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      extraArgs: ['--kind', 'close', '--next', 'ship the product', '--hosts', 'none'],
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(JSON.parse(result.stdout).writeback, 'ok');
    assert.strictEqual(resultCalls(fleet.log).length, 0, allCalls(fleet.log).join(' | '));
    assert.ok(commentCalls(fleet.log).some((line) => line.includes('有產品碼，等上線')), commentCalls(fleet.log).join(' | '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('kind=close with an unreadable change list does not hand in', (t) => {
  const dir = tempDir();
  const previous = process.env.AUTOPILOT_STATE_DIR;
  process.env.AUTOPILOT_STATE_DIR = path.join(dir, 'state');
  const fleet = fakeFleet(dir, { showJson: showTask() });
  useFleet(fleet.bin);
  const savedPath = process.env.PATH;
  process.env.PATH = `${fleet.binDir}:${savedPath || ''}`;
  try {
    const wb = require(LAND_WRITEBACK);
    const git = (args) => {
      if (args[0] === 'diff') return { status: 1, stdout: '', stderr: 'no merge' };
      if (args[0] === 'remote') return { status: 0, stdout: 'git@example.com:team/widget.git', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const outcome = wb.writebackMergeResult(
      { fleetTask: TASK_ID, component: 'widget', hosts: 'none', kind: 'close', next: 'docs only' },
      git,
      { merge: 'e'.repeat(40), cleanup: 'ok', target: 'develop', checks: {} },
    );
    assert.strictEqual(outcome.writeback, 'ok');
    assert.strictEqual(outcome.handin, undefined);
    assert.strictEqual(resultCalls(fleet.log).length, 0);
    assert.ok(commentCalls(fleet.log).some((line) => line.includes('有產品碼，等上線')));
  } finally {
    process.env.PATH = savedPath;
    useFleet(FAIL_FLEET);
    if (previous === undefined) delete process.env.AUTOPILOT_STATE_DIR;
    else process.env.AUTOPILOT_STATE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('component unknown is skipped on the record and is not registered', (t) => {
  const dir = tempDir();
  try {
    const { work } = makeRepo(dir);
    const fleet = fakeFleet(dir, { showJson: showTask() });
    const stateDir = path.join(dir, 'state');
    const result = runLand(work, {
      fleetBin: fleet.bin, binDir: fleet.binDir, stateDir,
      extraArgs: ['--component', '___'],
    });
    assert.strictEqual(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.release_wait, 'skipped');
    assert.strictEqual(readRecord(stateDir).release_wait, 'skipped');
    assert.strictEqual(readRecord(stateDir).component, 'unknown');
    const waitingOn = allCalls(fleet.log).filter((line) => line.includes('--waiting-on release:')).map((line) => {
      const parts = line.split(' ');
      return parts[parts.indexOf('--waiting-on') + 1];
    });
    assert.deepStrictEqual(waitingOn, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
