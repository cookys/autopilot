'use strict';

// check-fleet-task-merged.test.js — the registered-merge fallback (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174).
//
// The trailer grep is the original answer and stays untouched: a commit counts only when its message
// carries a line that is exactly `Fleet-Task: <id>`. On top of it, when the caller hands the ticket
// over with --task-show, an UNREGISTERED merge (the sha written only in the progress text) still has
// to read as merged — and a sha that is not on the target, or a line that never says 併/merge, must
// NOT. Every case below is run against a real throwaway repo so "is it on origin/develop" is a git
// answer, never a guess.
//
// Negative controls: dropping the MERGE_WORDING_RE gate, or accepting a sha without the
// merge-base --is-ancestor check, turns the two 反例 cases red. Adding a key to the --json object
// turns every shape assertion here red: hooks/tests/check-fleet-task-merged.test.sh pins the whole
// line, so the fallback must stay invisible to the output shape.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const mod = require('./check-fleet-task-merged.js');
const SCRIPT = path.join(__dirname, 'check-fleet-task-merged.js');
const HOME = mkdtempSync(path.join(tmpdir(), 'autopilot-test-cfm-home-'));
const TASK = '01AAAAAAAAAAAAAAAAAAAAAAAA';
// The --json object is a published shape: exactly these three keys, in this order.
function assertShape(j, merged) {
  assert.deepEqual(Object.keys(j), ['merged', 'task', 'commits']);
  assert.equal(j.merged, merged);
  assert.equal(j.task, TASK);
  assert.ok(Array.isArray(j.commits));
}

function envBase() {
  return {
    ...process.env,
    HOME,
    GIT_CONFIG_GLOBAL: path.join(HOME, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Merged Test',
    GIT_AUTHOR_EMAIL: 'merged@example.com',
    GIT_COMMITTER_NAME: 'Merged Test',
    GIT_COMMITTER_EMAIL: 'merged@example.com',
  };
}

function git(repo, args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: envBase() });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} -> ${r.status}\n${r.stderr}`);
  return r.stdout.trim();
}

// A repo whose `develop` branch stands in for origin/develop: a local branch is what --target
// resolves, and the merge-base question is the same one.
function initRepo(t) {
  const repo = mkdtempSync(path.join(tmpdir(), 'autopilot-test-cfm-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q', '-b', 'develop']);
  writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  return repo;
}

function commitOn(repo, name, message) {
  writeFileSync(path.join(repo, name), `${name}\n`);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}

function commitOffDevelop(repo, name, message) {
  const tip = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-qb', 'feat/unlanded']);
  writeFileSync(path.join(repo, name), `${name}\n`);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', message]);
  const sha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-q', tip]);
  return sha;
}

function run(repo, args) {
  return spawnSync(process.execPath, [SCRIPT, TASK, '--repo-root', repo, '--target', 'develop', '--json', ...args],
    { encoding: 'utf8', env: envBase() });
}

function showJson(over) {
  return JSON.stringify({ task: { task_id: TASK, comments: [], ...over } });
}

// ---- the pure text parsers --------------------------------------------------------------------------------

test('progressMergeShas: 合併提交 is the only sha taken from its line, order is kept, duplicates collapse', () => {
  assert.deepEqual(
    mod.progressMergeShas('已併 develop：50dbb397 → 合併提交 98a083cf'),
    ['98a083cf'],
    'an explicit merge commit is the only claim on its line; the base sha proves nothing',
  );
  assert.deepEqual(mod.progressMergeShas('已併進 develop：abc1234\nmerged as def5678'), ['abc1234', 'def5678']);
  assert.deepEqual(mod.progressMergeShas('merge abc1234 then def5678'), [], 'no claim that it happened');
  // The same sha twice is one candidate; a line without 併/merge contributes nothing.
  assert.deepEqual(mod.progressMergeShas('已併 98a083cf；再次合併提交 98a083cf'), ['98a083cf']);
  assert.deepEqual(mod.progressMergeShas('分支 50dbb397 還在審查'), [], 'no 併/merge wording: nothing counts');
  assert.deepEqual(mod.progressMergeShas(''), []);
});

test('registeredMergeSha: the merge field wins over the [land] line, and an absent field is empty', () => {
  assert.equal(mod.registeredMergeSha({ task: { merge_commit: '98a083cf' } }), '98a083cf');
  assert.equal(
    mod.registeredMergeSha({ task: { comments: [{ text: '[land] merge=98a083cf target=develop cleanup=ok train=none' }] } }),
    '98a083cf',
  );
  // A filled field that is no sha (`pending`) is not a merge, but it is not empty either: no progress fallback.
  assert.equal(mod.registeredMergeSha({ task: { merge_commit: 'not-a-sha' } }), null);
  assert.equal(mod.registeredMergeSha({ task: {} }), '');
  assert.equal(mod.registeredMergeSha(null), '');
});

// ---- the git-backed answer ----------------------------------------------------------------------------------

test('the trailer answer is unchanged: a Fleet-Task commit on the target is merged', (t) => {
  const repo = initRepo(t);
  const sha = commitOn(repo, 'landed.txt', `land it\n\nFleet-Task: ${TASK}\n`);
  const r = run(repo, []);
  assert.equal(r.status, 3);
  const j = JSON.parse(r.stdout);
  assert.equal(j.merged, true);
  assertShape(j, true);
  assert.ok(j.commits.includes(sha.slice(0, 7)), j.commits.join());
});

test('progress text with the merge sha on develop reads merged', (t) => {
  const repo = initRepo(t);
  const sha = commitOn(repo, 'landed.txt', 'land it without any trailer');
  const file = path.join(HOME, 'cfm-progress.json');
  writeFileSync(file, JSON.stringify({
    task: { task_id: TASK, comments: [{ text: `已併 develop：${sha.slice(0, 8)} → 合併提交 ${sha.slice(0, 8)}` }] },
  }));
  t.after(() => rmSync(file, { force: true }));
  const r = run(repo, ['--task-show', file]);
  assert.equal(r.status, 3, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.merged, true);
  assertShape(j, true);
  assert.ok(j.commits.includes(sha), j.commits.join());
});

test('反例 1: a sha the target does not carry is NOT merged', (t) => {
  const repo = initRepo(t);
  const sha = commitOffDevelop(repo, 'unlanded.txt', 'work on a branch that never landed');
  const show = { task_id: TASK, progress: `已併 develop：${sha.slice(0, 8)} → 合併提交 ${sha.slice(0, 8)}` };
  const file = path.join(HOME, `cfm-unlanded-${sha.slice(0, 8)}.json`);
  writeFileSync(file, JSON.stringify({ task: show }));
  t.after(() => rmSync(file, { force: true }));
  const r = run(repo, ['--task-show', file]);
  assert.equal(r.status, 0, r.stdout);
  const j = JSON.parse(r.stdout);
  assertShape(j, false);
  assert.deepEqual(j.commits, []);
});

test('反例 2: a sha with no 併/merge wording is NOT merged even when it is on the target', (t) => {
  const repo = initRepo(t);
  const sha = commitOn(repo, 'landed.txt', 'land it');
  const file = path.join(HOME, 'cfm-nowording.json');
  writeFileSync(file, JSON.stringify({ task: { task_id: TASK, progress: `提交 ${sha.slice(0, 8)} 處理中` } }));
  t.after(() => rmSync(file, { force: true }));
  const r = run(repo, ['--task-show', file]);
  assert.equal(r.status, 0, r.stdout);
  const j = JSON.parse(r.stdout);
  assertShape(j, false);
  assert.deepEqual(j.commits, []);
});

test('a sha that does not resolve at all is NOT merged', (t) => {
  const repo = initRepo(t);
  const file = path.join(HOME, 'cfm-missing.json');
  writeFileSync(file, JSON.stringify({ task: { task_id: TASK, progress: '已併 develop：合併提交 deadbee' } }));
  t.after(() => rmSync(file, { force: true }));
  const r = run(repo, ['--task-show', file]);
  assert.equal(r.status, 0, r.stdout);
  const j = JSON.parse(r.stdout);
  assertShape(j, false);
  assert.deepEqual(j.commits, []);
});

test('the registered merge field counts when it sits on the target', (t) => {
  const repo = initRepo(t);
  const sha = commitOn(repo, 'landed.txt', 'land it');
  const file = path.join(HOME, 'cfm-field.json');
  writeFileSync(file, JSON.stringify({ task: { task_id: TASK, merge_commit: sha } }));
  t.after(() => rmSync(file, { force: true }));
  const r = run(repo, ['--task-show', file]);
  assert.equal(r.status, 3, r.stdout);
  const j = JSON.parse(r.stdout);
  assertShape(j, true);
  assert.ok(j.commits.includes(sha), j.commits.join());
});

test('without --task-show the answer is the trailer grep alone (original flow)', (t) => {
  const repo = initRepo(t);
  commitOn(repo, 'landed.txt', 'land it without any trailer');
  const r = run(repo, []);
  assert.equal(r.status, 0, r.stdout);
  const j = JSON.parse(r.stdout);
  assertShape(j, false);
  assert.deepEqual(j.commits, []);
});

test('an unreadable --task-show is no evidence: the answer stays not merged', (t) => {
  const repo = initRepo(t);
  commitOn(repo, 'landed.txt', 'land it');
  const r = run(repo, ['--task-show', path.join(HOME, 'cfm-does-not-exist.json')]);
  assert.equal(r.status, 0, r.stdout);
  const j = JSON.parse(r.stdout);
  assertShape(j, false);
  assert.deepEqual(j.commits, []);
});

test('shaOnTarget answers yes / no / unknown and never merges on unknown', (t) => {
  const repo = initRepo(t);
  const onSha = commitOn(repo, 'on.txt', 'on develop');
  assert.equal(mod.shaOnTarget(repo, 'develop', onSha.slice(0, 8)).verdict, 'yes');
  // A hit names the resolved FULL object id: the reminder must name one commit, not a prefix.
  assert.equal(mod.shaOnTarget(repo, 'develop', onSha.slice(0, 8)).sha, onSha);
  assert.equal(mod.shaOnTarget(repo, 'develop', 'deadbee').verdict, 'unknown');
  assert.equal(mod.shaOnTarget(repo, 'no-such-ref', onSha).verdict, 'unknown');
  const offSha = commitOffDevelop(repo, 'off.txt', 'off develop');
  assert.equal(mod.shaOnTarget(repo, 'develop', offSha).verdict, 'no');
});

test('a base on develop never stands in for a merge commit that is not there', (t) => {
  const repo = initRepo(t);
  const base = commitOn(repo, 'base.txt', 'base').slice(0, 8);
  const off = commitOffDevelop(repo, 'off.txt', 'off develop').slice(0, 8);
  const file = path.join(HOME, 'cfm-base.json');
  t.after(() => rmSync(file, { force: true }));
  for (const text of [`已併 develop：${base} → 合併提交 ${off}`, `還沒併，底 ${base}`, `預計合併提交 ${base}，等待審查`, `not merged yet, base ${base}`, `merge blocked, base ${base}, branch ${off}`]) {
    writeFileSync(file, JSON.stringify({ task: { task_id: TASK, progress: text } }));
    const r = run(repo, ['--task-show', file]);
    assert.equal(r.status, 0, text);
    assertShape(JSON.parse(r.stdout), false);
  }
});

test('a filled merge field that is not a sha blocks the progress fallback', (t) => {
  const repo = initRepo(t);
  const sha = commitOn(repo, 'landed.txt', 'land it').slice(0, 8);
  const file = path.join(HOME, 'cfm-pending.json');
  t.after(() => rmSync(file, { force: true }));
  writeFileSync(file, JSON.stringify({ task: { task_id: TASK, merge_commit: 'pending', progress: `已併 develop：${sha}` } }));
  const r = run(repo, ['--task-show', file]);
  assert.equal(r.status, 0, r.stdout);
  assertShape(JSON.parse(r.stdout), false);
});
