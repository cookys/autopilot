'use strict';
// refill-completion-redrive.js modes. DEFAULT: no --class-cmd and no REFILL_REPAIR_CLASS_CMD
// runs the default class command scripts/repair-class-ancestry.js — a tip already merged into
// origin/develop reports {"result":"merged",...} and the row gets repair {status:merged} + its
// merge receipt; a not-merged tip lands no_change (row untouched). REFILL_REPAIR_DISABLE=1
// falls back to reserve-only: a re-dispatch of a committed/merge-null row reserves
// (repairs/<task>/ file), then supersedes it once the re-run enqueues a new sha.
// Negative control: REFILL_COMPLETION_REDRIVE=0 leaves no reservation.
require('./lib/test-tmp').isolateTmp('rcr-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const S = __dirname;
const TASK = '01MA5W02MYSEETXQCZ0JQA920E';
const sha = (c) => c.repeat(40);

function env(extra) {
  const e = Object.assign({}, process.env, extra || {});
  delete e.REFILL_REPAIR_CLASS_CMD; delete e.REFILL_COMPLETION_REDRIVE; delete e.REFILL_REPAIR_DISABLE;
  return Object.assign(e, extra || {});
}
function fixture() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'redrive-'));
  const store = path.join(dir, 'claims');
  fs.mkdirSync(path.join(store, 'active', TASK, 'v1'), { recursive: true });
  fs.writeFileSync(path.join(store, 'active', TASK, 'v1', 'claim.json'), '{"fencing":"tok1","fencing_generation":1}\n');
  return { dir, store };
}
function enqueue(store, s, repo) {
  const r = cp.spawnSync(process.execPath, [path.join(S, 'lib/completion-queue.js'), 'enqueue', '--store', store, '--task', TASK,
    '--version', 'v1', '--token', 'tok1', '--sha', s, '--branch', 'feat/x', '--repo', repo || store], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
}
function redrive(store, extra, repo) {
  const r = cp.spawnSync(process.execPath, [path.join(S, 'refill-completion-redrive.js'), '--task', TASK, '--repo', repo || store],
    { encoding: 'utf8', env: env(Object.assign({ REFILL_CLAIM_STORE: store }, extra)) });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}
const resvFiles = (store) => { try { return fs.readdirSync(path.join(store, 'completion', 'repairs', TASK)); } catch { return []; } };
function rowOf(store, s) {
  const r = cp.spawnSync(process.execPath, [path.join(S, 'lib/completion-queue.js'), 'list', '--store', store, '--task', TASK], { encoding: 'utf8' });
  return JSON.parse(r.stdout).rows.find((x) => x.commit_sha === s);
}

// A git world for the default-class-command tests: a repo with a feat/x branch and a bare
// file origin, plus the same claim fixture. The same GIT_CONFIG_* lockdown-strip the
// shipped scripts use — the sandbox forces protocol.*.allow=never through GIT_CONFIG_*
// and that beats both the repo config and -c flags.
function cleanGitEnv() {
  const e = { ...process.env };
  const count = Number(e.GIT_CONFIG_COUNT);
  if (Number.isSafeInteger(count) && count >= 0) {
    for (let i = 0; i < count; i += 1) { delete e[`GIT_CONFIG_KEY_${i}`]; delete e[`GIT_CONFIG_VALUE_${i}`]; }
  }
  delete e.GIT_CONFIG_COUNT;
  delete e.GIT_CONFIG_PARAMETERS;
  delete e.GIT_ALLOW_PROTOCOL;
  e.GIT_CONFIG_NOSYSTEM = '1';
  e.GIT_AUTHOR_NAME = 't'; e.GIT_AUTHOR_EMAIL = 't@t';
  e.GIT_COMMITTER_NAME = 't'; e.GIT_COMMITTER_EMAIL = 't@t';
  return e;
}
function gitC(cwd, args) {
  const r = cp.spawnSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', timeout: 60000, env: cleanGitEnv() });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout || '').trim();
}
function gitWorld() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'redrive-git-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitC(repo, ['init', '-q', '-b', 'develop']);
  gitC(repo, ['config', 'user.name', 't']);
  gitC(repo, ['config', 'user.email', 't@t']);
  gitC(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  gitC(repo, ['checkout', '-q', '-b', 'feat/x']);
  fs.writeFileSync(path.join(repo, 'afile'), 'a\n');
  gitC(repo, ['add', 'afile']);
  gitC(repo, ['commit', '-q', '-m', 'c1']);
  const shaA = gitC(repo, ['rev-parse', 'HEAD']);
  const origin = path.join(dir, 'origin.git');
  gitC(repo, ['init', '-q', '--bare', origin]);
  gitC(repo, ['remote', 'add', 'origin', origin]);
  gitC(repo, ['push', '-q', 'origin', 'develop']);
  const store = path.join(dir, 'claims');
  fs.mkdirSync(path.join(store, 'active', TASK, 'v1'), { recursive: true });
  fs.writeFileSync(path.join(store, 'active', TASK, 'v1', 'claim.json'), '{"fencing":"tok1","fencing_generation":1}\n');
  return { dir, repo, store, shaA };
}

test('REFILL_REPAIR_DISABLE=1 (reserve-only): re-dispatching a committed/unmerged row writes a repairs reservation', () => {
  const { store } = fixture();
  enqueue(store, sha('a'));
  const o = redrive(store, { REFILL_REPAIR_DISABLE: '1' });
  assert.strictEqual(o.candidates, 1);
  assert.strictEqual(o.results[0].mode, 'reserve');
  assert.strictEqual(o.results[0].rc, 0);
  assert.strictEqual(resvFiles(store).length, 1);
  const resv = JSON.parse(fs.readFileSync(path.join(store, 'completion', 'repairs', TASK, resvFiles(store)[0]), 'utf8'));
  assert.strictEqual(resv.rejected_sha, sha('a'));
  assert.match(resv.operation_id, /^rep-/);
  // the old row is untouched until the re-run produces a new sha
  assert.ok(!rowOf(store, sha('a')).superseded_by);
  // a second re-dispatch is refused by the reservation: still one file
  const o2 = redrive(store, { REFILL_REPAIR_DISABLE: '1' });
  assert.strictEqual(o2.results[0].rc, 6);
  assert.strictEqual(resvFiles(store).length, 1);
});

test('REFILL_REPAIR_DISABLE=1: the re-dispatched run enqueues a new sha; the next pass supersedes the old row', () => {
  const { store } = fixture();
  enqueue(store, sha('a'));
  redrive(store, { REFILL_REPAIR_DISABLE: '1' });
  enqueue(store, sha('b'));
  const o = redrive(store, { REFILL_REPAIR_DISABLE: '1' });
  assert.deepStrictEqual(o.superseded, [{ rejected_sha: sha('a'), superseded_by: sha('b') }]);
  const old = rowOf(store, sha('a'));
  assert.strictEqual(old.superseded_by, sha('b'));
  assert.strictEqual(old.repair.status, 'redriven');
  assert.strictEqual(resvFiles(store).length, 1); // the new tip is not re-driven
});

test('default class command: a tip already merged into origin/develop reports merged with the merge sha', () => {
  const w = gitWorld();
  enqueue(w.store, w.shaA, w.repo);
  // The rejected tip IS merged now: a no-ff merge lands it on develop and is pushed —
  // the ancestry check (after its best-effort fetch) must answer merged.
  gitC(w.repo, ['checkout', '-q', 'develop']);
  gitC(w.repo, ['merge', '-q', '--no-ff', 'feat/x', '-m', 'Merge feat/x']);
  gitC(w.repo, ['push', '-q', 'origin', 'develop']);
  const mergeSha = gitC(w.repo, ['rev-parse', 'develop']);
  const o = redrive(w.store, {}, w.repo); // no --class-cmd, no env: the DEFAULT class command runs
  assert.strictEqual(o.candidates, 1);
  assert.strictEqual(o.results[0].mode, 'repair');
  assert.strictEqual(o.results[0].rc, 0, JSON.stringify(o.results[0]));
  const row = rowOf(w.store, w.shaA);
  assert.ok(row.repair, 'the repair record is no longer null');
  assert.strictEqual(row.repair.status, 'merged');
  assert.strictEqual(row.repair.merge_sha, mergeSha, 'the first merge sha on the path is recorded');
  assert.ok(Number.isFinite(row.repair.at), 'the repair record carries its at timestamp');
  // the row's merge receipt under the existing field names
  assert.strictEqual(row.merge.sha, mergeSha);
  assert.strictEqual(row.merge.destination, 'origin/develop');
  // no worktree repair happened: no new sha row, no supersede
  assert.strictEqual(row.superseded_by, null);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(w.store, 'completion', 'repairs', TASK, resvFiles(w.store)[0]), 'utf8')).status, 'merged');
});

test('default class command: a not-merged tip stays unmerged (no_change, row untouched)', () => {
  const w = gitWorld();
  enqueue(w.store, w.shaA, w.repo);
  // origin/develop stays at base: feat/x is NOT an ancestor of it.
  const o = redrive(w.store, {}, w.repo);
  assert.strictEqual(o.results[0].mode, 'repair');
  assert.strictEqual(o.results[0].rc, 0, JSON.stringify(o.results[0]));
  const row = rowOf(w.store, w.shaA);
  assert.ok(!row.repair, 'no repair record: the row stays unmerged');
  assert.ok(!row.merge, 'no merge receipt: the row stays unmerged');
  assert.strictEqual(row.superseded_by, null);
  // the reservation closes no_change — the group is never re-driven
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(w.store, 'completion', 'repairs', TASK, resvFiles(w.store)[0]), 'utf8')).status, 'no_change');
});

test('negative control: REFILL_COMPLETION_REDRIVE=0 leaves no reservation', () => {
  const { store } = fixture();
  enqueue(store, sha('a'));
  const o = redrive(store, { REFILL_COMPLETION_REDRIVE: '0' });
  assert.strictEqual(o.skipped, 'disabled');
  assert.strictEqual(resvFiles(store).length, 0);
});
