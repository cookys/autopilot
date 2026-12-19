'use strict';
// refill-completion-redrive.js default mode (no class command, no host config): a re-dispatch of a
// committed/merge-null row reserves (repairs/<task>/ file), then supersedes it once the re-run
// enqueues a new sha. Negative control: REFILL_COMPLETION_REDRIVE=0 leaves no reservation.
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
  delete e.REFILL_REPAIR_CLASS_CMD; delete e.REFILL_COMPLETION_REDRIVE;
  return Object.assign(e, extra || {});
}
function fixture() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'redrive-'));
  const store = path.join(dir, 'claims');
  fs.mkdirSync(path.join(store, 'active', TASK, 'v1'), { recursive: true });
  fs.writeFileSync(path.join(store, 'active', TASK, 'v1', 'claim.json'), '{"fencing":"tok1","fencing_generation":1}\n');
  return { dir, store };
}
function enqueue(store, s) {
  const r = cp.spawnSync(process.execPath, [path.join(S, 'lib/completion-queue.js'), 'enqueue', '--store', store, '--task', TASK,
    '--version', 'v1', '--token', 'tok1', '--sha', s, '--branch', 'feat/x', '--repo', store], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
}
function redrive(store, extra) {
  const r = cp.spawnSync(process.execPath, [path.join(S, 'refill-completion-redrive.js'), '--task', TASK, '--repo', store],
    { encoding: 'utf8', env: env(Object.assign({ REFILL_CLAIM_STORE: store }, extra)) });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}
const resvFiles = (store) => { try { return fs.readdirSync(path.join(store, 'completion', 'repairs', TASK)); } catch { return []; } };
function rowOf(store, s) {
  const r = cp.spawnSync(process.execPath, [path.join(S, 'lib/completion-queue.js'), 'list', '--store', store, '--task', TASK], { encoding: 'utf8' });
  return JSON.parse(r.stdout).rows.find((x) => x.commit_sha === s);
}

test('no env at all: re-dispatching a committed/unmerged row writes a repairs reservation', () => {
  const { store } = fixture();
  enqueue(store, sha('a'));
  const o = redrive(store);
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
  const o2 = redrive(store);
  assert.strictEqual(o2.results[0].rc, 6);
  assert.strictEqual(resvFiles(store).length, 1);
});

test('the re-dispatched run enqueues a new sha: the next pass supersedes the old row', () => {
  const { store } = fixture();
  enqueue(store, sha('a'));
  redrive(store);
  enqueue(store, sha('b'));
  const o = redrive(store);
  assert.deepStrictEqual(o.superseded, [{ rejected_sha: sha('a'), superseded_by: sha('b') }]);
  const old = rowOf(store, sha('a'));
  assert.strictEqual(old.superseded_by, sha('b'));
  assert.strictEqual(old.repair.status, 'redriven');
  assert.strictEqual(resvFiles(store).length, 1); // the new tip is not re-driven
});

test('negative control: REFILL_COMPLETION_REDRIVE=0 leaves no reservation', () => {
  const { store } = fixture();
  enqueue(store, sha('a'));
  const o = redrive(store, { REFILL_COMPLETION_REDRIVE: '0' });
  assert.strictEqual(o.skipped, 'disabled');
  assert.strictEqual(resvFiles(store).length, 0);
});
