'use strict';
require('./lib/test-tmp').isolateTmp('rwb-');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/release-wait-backfill.test.js
// release-wait-backfill.js: five cases over one fake fleet and one fake repo.
//   (1) listing --json: task A is the only candidate, release = release:widget@<merge sha 12>;
//       B/C/D/E skip with handed_in / already_release_wait / has_readback_comment /
//       no_merge_evidence; summary candidates=1 skipped=4.
//   (2) --apply: exactly one progress call in the fake fleet log, carrying A's id and
//       the same release string; exit 0.
//   (3) --apply with the fake fleet failing on progress: exit 1, A's row applied:false.
//   (4) envelope complete:false -> exit 3.
//   (5) missing --seat -> exit 2.
//   (6) fleet tasks output over 1 MiB is read, not ENOBUFS.
//   (7) default --live-ref HEAD: A's merge commit is an ancestor of HEAD -> skip
//       already_live with merge=sha12, candidates=0.
//   (8) negative control for (7): --live-ref HEAD~1 (merge commit not its ancestor) ->
//       A stays a candidate; the skip comes from the live ref, not from the fixture.
// The fake repo's remote ends in a trailing slash (`<bare>/`) so the component rule
// (strip slashes, strip .git, last segment) is exercised: widget.git -> widget.
// Fixture identity stays on the git command line only; the fixture JSON never contains
// an email-style string. Sandbox HOME and GIT_CONFIG_GLOBAL point at the temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'release-wait-backfill.js');
const TASK_A = '01M9K9EM79K96S5PTNVZQ6WQER';
const TASK_B = '01M9K9EM79K96S5PTNVZQ6WQEA';
const TASK_C = '01M9K9EM79K96S5PTNVZQ6WQEB';
const TASK_D = '01M9K9EM79K96S5PTNVZQ6WQEC';
const TASK_E = '01M9K9EM79K96S5PTNVZQ6WQED';
const TASK_F = '01M9K9EM79K96S5PTNVZQ6WQEF'; // merged, but already parked on another typed wait
const SEAT = 'tw/courier/member';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rwb-test-'));
}

// Test env: sandbox HOME and GIT_CONFIG_GLOBAL (both under the temp dir), repo-
// selecting GIT_* variables already dropped by lib/test-git-env.
function testEnv(dir) {
  const env = {
    ...process.env,
    HOME: dir,
    GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file:git+ssh:http:https',
  };
  delete env.GIT_DIR;
  return env;
}

const GIT_ID = ['git', '-c', 'user.name=t', '-c', 'user.email=t@t'];

function git(args, cwd, env) {
  const result = spawnSync(GIT_ID[0], [...GIT_ID.slice(1), ...args], {
    cwd, encoding: 'utf8', env, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.strictEqual(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// Fake fleet: `tasks` cats the fixture (wrapped in warning lines to prove the
// JSON slice); `task progress` appends one line to the log and exits 0, or exits 1
// when FAKE_FLEET_FAIL_PROGRESS=1. FLEET_BIN points at it.
function fakeFleet(dir, fixture) {
  const bin = path.join(dir, 'fake-fleet.sh');
  const log = path.join(dir, 'fleet-progress.log');
  fs.writeFileSync(bin, `#!/bin/bash
set -u
cmd="\${1:-}"
if [ "$cmd" = "tasks" ]; then
  echo "warning: something noisy on stderr-ish stdout"
  cat "${fixture}"
  exit 0
fi
if [ "$cmd" = "task" ] && [ "\${2:-}" = "progress" ]; then
  printf '%s\\n' "$*" >> "${log}"
  if [ "\${FAKE_FLEET_FAIL_PROGRESS:-0}" = "1" ]; then
    echo "fleet: refusing progress call" >&2
    exit 1
  fi
  exit 0
fi
echo "unexpected fake fleet call: $*" >&2
exit 1
`, { mode: 0o755 });
  return { bin, log };
}

// Fixture: five tickets. A running with merge evidence; B result_reported; C running
// already on a release wait; D running with a 讀回 comment; E running without a merge.
function fixture(dir) {
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({
    envelope: { complete: true },
    tasks: [
      { task_id: TASK_A, state: 'running' },
      { task_id: TASK_B, state: 'result_reported' },
      { task_id: TASK_C, state: 'running', waiting_on: { raw: 'release:x@abc' } },
      { task_id: TASK_D, state: 'running', comments: [{ text: '等上線後做唯讀讀回' }] },
      { task_id: TASK_E, state: 'running' },
      { task_id: TASK_F, state: 'waiting', waiting_on: 'task:01M9DXZKS1VV12J13N5VJAX1QD' },
    ],
  }, null, 2));
  return p;
}

// Fake repo: bare widget.git + clone, develop with one --no-ff merge carrying
// "Fleet-Task: TASK_A", pushed; origin reset to "<bare>/" (trailing slash) so the
// component rule is exercised. integration-ref stays origin/develop.
function fakeRepo(dir, env) {
  const bare = path.join(dir, 'widget.git');
  const work = path.join(dir, 'widget-work');
  fs.mkdirSync(bare);
  git(['init', '-q', '--bare', bare], dir, env);
  git(['clone', '-q', bare, work], dir, env);
  git(['checkout', '-q', '-b', 'develop'], work, env);
  fs.writeFileSync(path.join(work, 'base.txt'), 'base\n');
  git(['add', 'base.txt'], work, env);
  git(['commit', '-qm', 'base'], work, env);
  git(['push', '-q', '-u', 'origin', 'develop'], work, env);
  git(['checkout', '-q', '-b', 'feat/a'], work, env);
  fs.writeFileSync(path.join(work, 'a.txt'), 'feature\n');
  git(['add', 'a.txt'], work, env);
  git(['commit', '-qm', 'feature\n\nFleet-Task: ' + TASK_A + '\n'], work, env);
  git(['checkout', '-q', 'develop'], work, env);
  git(['merge', '--no-ff', '-m', 'Merge feat/a\n\nFleet-Task: ' + TASK_A + '\nFleet-Task: ' + TASK_F + '\n', 'feat/a'], work, env);
  git(['push', '-q', 'origin', 'develop'], work, env);
  git(['remote', 'set-url', 'origin', bare + '/'], work, env);
  const mergeSha = git(['rev-parse', 'HEAD'], work, env);
  return { work, mergeSha, merge12: mergeSha.slice(0, 12) };
}

function runScript(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env, timeout: 30000 });
}

// Shared setup: temp dir, fixture, fake repo, fake fleet.
function setup() {
  const dir = tempDir();
  const env = testEnv(dir);
  const fixturePath = fixture(dir);
  const repo = fakeRepo(dir, env);
  const fleet = fakeFleet(dir, fixturePath);
  const baseEnv = { ...env, FLEET_BIN: fleet.bin };
  return { dir, env, baseEnv, repo, fleet };
}

test('(1) listing --json: one candidate release:widget@<sha12>, four skips, summary 1/4', () => {
  const { baseEnv, repo } = setup();
  const r = runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', 'HEAD~1', '--json'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.strictEqual(doc.seat, SEAT);
  const byId = Object.fromEntries(doc.rows.map((row) => [row.task_id, row]));
  const a = byId[TASK_A];
  assert.strictEqual(a.action, 'candidate');
  assert.strictEqual(a.release, `release:widget@${repo.merge12}`);
  assert.strictEqual(byId[TASK_B].reason, 'handed_in');
  assert.strictEqual(byId[TASK_C].reason, 'already_release_wait');
  assert.strictEqual(byId[TASK_D].reason, 'has_readback_comment');
  assert.strictEqual(byId[TASK_E].reason, 'no_merge_evidence');
  assert.strictEqual(byId[TASK_F].reason, 'other_wait');
  assert.strictEqual(doc.summary.candidates, 1);
  assert.strictEqual(doc.summary.skipped, 5);
  assert.deepStrictEqual(doc.summary.by_reason, {
    handed_in: 1, already_release_wait: 1, has_readback_comment: 1, no_merge_evidence: 1, other_wait: 1,
  });
  assert.strictEqual(fs.existsSync(path.join(repo.work, '..', 'fleet-progress.log')), false,
    'listing mode must not write to the fleet');
});

test('(2) --apply: exactly one progress call with A id and the release string, exit 0', () => {
  const { baseEnv, repo, fleet } = setup();
  const r = runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', 'HEAD~1', '--apply', '--json'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  const log = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(log.length, 1, `expected exactly one progress call, got: ${log.join('|')}`);
  assert.ok(log[0].includes(`task progress ${TASK_A} waiting --waiting-on release:widget@${repo.merge12}`),
    `unexpected call line: ${log[0]}`);
  const doc = JSON.parse(r.stdout);
  const a = doc.rows.find((row) => row.task_id === TASK_A);
  assert.strictEqual(a.applied, true);
  assert.strictEqual(doc.summary.applied, 1);
  assert.strictEqual(doc.summary.apply_failed, 0);
});

test('(3) --apply with fake fleet failing: exit 1, candidate row applied:false', () => {
  const { baseEnv, repo, fleet } = setup();
  const r = runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', 'HEAD~1', '--apply', '--json'],
    { ...baseEnv, FAKE_FLEET_FAIL_PROGRESS: '1' });
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  const doc = JSON.parse(r.stdout);
  const a = doc.rows.find((row) => row.task_id === TASK_A);
  assert.strictEqual(a.applied, false);
  assert.ok(typeof a.error === 'string' && a.error.length > 0);
  assert.strictEqual(doc.summary.applied, 0);
  assert.strictEqual(doc.summary.apply_failed, 1);
  // The log records the attempted call even on failure.
  const log = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(log.length, 1);
});

test('(4) envelope complete:false -> exit 3', () => {
  const dir = tempDir();
  const env = testEnv(dir);
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({ envelope: { complete: false }, tasks: [] }));
  const fleet = fakeFleet(dir, p);
  const r = runScript(['--seat', SEAT, '--repo', dir, '--json'], { ...env, FLEET_BIN: fleet.bin });
  assert.strictEqual(r.status, 3, r.stdout + r.stderr);
});

test('(5) missing --seat -> exit 2', () => {
  const { baseEnv } = setup();
  const r = runScript(['--repo', baseEnv.HOME, '--json'], baseEnv);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
});
test('(6) fleet tasks output over 1 MiB (a seat with hundreds of tickets) is read, not ENOBUFS', () => {
  const dir = tempDir();
  const env = testEnv(dir);
  const p = path.join(dir, 'tasks-fixture.json');
  const pad = 'x'.repeat(4096);
  const tasks = [];
  for (let i = 0; i < 600; i += 1) tasks.push({ task_id: `01M9K9EM79K96S5PTNVZQ${String(i).padStart(5, '0')}`, state: 'done', title: pad });
  fs.writeFileSync(p, JSON.stringify({ complete: true, tasks }));
  assert.ok(fs.statSync(p).size > 2 * 1024 * 1024);
  const fleet = fakeFleet(dir, p);
  const r = runScript(['--seat', SEAT, '--repo', dir, '--json'], { ...env, FLEET_BIN: fleet.bin });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).summary.skipped, 600);
});

test('(7) default --live-ref HEAD: A is already live -> skip already_live, candidates 0', () => {
  const { baseEnv, repo } = setup();
  const r = runScript(['--seat', SEAT, '--repo', repo.work, '--json'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  const a = doc.rows.find((row) => row.task_id === TASK_A);
  assert.strictEqual(a.action, 'skip');
  assert.strictEqual(a.reason, 'already_live');
  assert.strictEqual(a.merge, repo.mergeSha.slice(0, 12));
  assert.strictEqual(doc.summary.candidates, 0);
});

test('(8) negative control: --live-ref HEAD~1 keeps A a candidate (skip in (7) comes from the live ref)', () => {
  const { baseEnv, repo } = setup();
  const r = runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', 'HEAD~1', '--json'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  const a = doc.rows.find((row) => row.task_id === TASK_A);
  assert.strictEqual(a.action, 'candidate');
  assert.strictEqual(a.release, `release:widget@${repo.merge12}`);
  assert.strictEqual(doc.summary.candidates, 1);
});
