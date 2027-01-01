'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');
// Scripts under test keep their log directories under TMPDIR; give them one that goes away with this file.
process.env.TMPDIR = mkTestTmp('dispatch-stats-test-tmp-');
const entry = path.join(__dirname, 'dispatch-stats.js');

// Three distinct 26-char ULIDs (Crockford base32) so each task's trip is unambiguous.
const TASK_A = '01MAZ2KH0M8PA7RWEECFH80R8E';
const TASK_B = '01MAZ2KH0M8PA7RWEECFH80R8F';
const TASK_C = '01MAZ2KH0M8PA7RWEECFH80R8G';

// One kept implementer record by default; over() wins.
function baseRecord(over = {}) {
  return {
    run_id: 'run-1',
    fleet_task: TASK_A,
    role: 'implementer',
    branch: 'feat/x',
    runner: 'claude',
    model: 'claude-sonnet-5',
    started_epoch: 1_000,
    ended_epoch: 2_000,
    final_status: 'committed',
    commit: 'a'.repeat(40),
    pin_reason: 'dispatch entry: engine table order',
    repo_identity: 'git-common-dir:/srv/repos/proj/.git',
    tip_verify: 'pass',
    ...over,
  };
}

// files: name -> object (JSON.stringify'd) or raw string. Returns the dir.
function setup(t, files) {
  const dir = mkTestTmp('ds-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  }
  return dir;
}

function run(args) {
  const p = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });
  return p;
}

const last6 = (task) => task.slice(-6);

test('a trip that switched engines is not a first-try delivery', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ started_epoch: 1_000, final_status: 'failure' }),
    'b.manifest.json': baseRecord({ started_epoch: 2_000, runner: 'codex', model: 'gpt-5' }),
  });
  const p = run(['first-try', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 0\/1/);
  assert.match(p.stdout, /first-try=no/);
});

test('a -r2 retry lands in the same trip as its base branch', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ branch: 'feat/x', started_epoch: 1_000, final_status: 'failure' }),
    'b.manifest.json': baseRecord({ branch: 'feat/x-r2', started_epoch: 2_000 }),
  });
  const p = run(['first-try', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 0\/1/);
  assert.match(p.stdout, / feat\/x /);
});

test('a lone -r2 branch is its own trip and counts when committed', t => {
  const dir = setup(t, { 'a.manifest.json': baseRecord({ branch: 'feat/x-r2' }) });
  const p = run(['first-try', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 1\/1/);
  assert.match(p.stdout, /first-try=yes/);
});

const justStarted = () => Math.floor(Date.now() / 1000) - 60;

test('a trip without ended_epoch (still running) does not count', t => {
  const dir = setup(t, { 'a.manifest.json': baseRecord({ started_epoch: justStarted(), ended_epoch: null }) });
  const p = run(['first-try', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 0\/0/);
});

test('one record still running drops the whole trip even if an earlier record ended', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ started_epoch: 1_000, final_status: 'failure' }),
    'b.manifest.json': baseRecord({ started_epoch: justStarted(), ended_epoch: null }),
  });
  const p = run(['first-try', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 0\/0/);
});

test('an old record that never got ended_epoch was killed: counted as not delivered', t => {
  const dir = setup(t, { 'a.manifest.json': baseRecord({ ended_epoch: null, final_status: null }) });
  const p = run(['first-try', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 0\/1/);
});

test('--help as the first argument prints usage and exits 0', () => {
  const p = run(['--help']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /usage: node scripts\/dispatch-stats\.js/);
});

test('--limit keeps the newest trips only', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ fleet_task: TASK_A, started_epoch: 1_000 }),
    'b.manifest.json': baseRecord({ fleet_task: TASK_B, started_epoch: 2_000 }),
    'c.manifest.json': baseRecord({ fleet_task: TASK_C, started_epoch: 3_000 }),
  });
  const p = run(['first-try', '--runs', dir, '--limit', '2']);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 2\/2/);
  assert.ok(!p.stdout.includes(last6(TASK_A)), 'oldest trip must be cut by --limit');
  assert.ok(p.stdout.includes(last6(TASK_B)));
  assert.ok(p.stdout.includes(last6(TASK_C)));
});

test('--since is inclusive and --until exclusive on the trip start', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ fleet_task: TASK_A, started_epoch: 1_000 }),
    'b.manifest.json': baseRecord({ fleet_task: TASK_B, started_epoch: 2_000 }),
    'c.manifest.json': baseRecord({ fleet_task: TASK_C, started_epoch: 3_000 }),
  });
  const since = new Date(1_000 * 1000).toISOString();
  const until = new Date(2_000 * 1000).toISOString();
  const p1 = run(['first-try', '--runs', dir, '--since', since]);
  assert.equal(p1.status, 0, p1.stdout + p1.stderr);
  assert.match(p1.stdout, /第一次就交件 3\/3/, 'since must include the first trip');
  const p2 = run(['first-try', '--runs', dir, '--until', until]);
  assert.equal(p2.status, 0, p2.stdout + p2.stderr);
  assert.match(p2.stdout, /第一次就交件 1\/1/, 'until must exclude the trip started at that instant');
  assert.ok(!p2.stdout.includes(last6(TASK_B)));
});

test('--entry-only keeps only trips whose first record starts with dispatch entry', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ fleet_task: TASK_A, pin_reason: 'manual retry' }),
    'b.manifest.json': baseRecord({ fleet_task: TASK_B, pin_reason: 'dispatch entry: engine table order' }),
  });
  const p = run(['first-try', '--runs', dir, '--entry-only']);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 1\/1/);
  assert.ok(!p.stdout.includes(last6(TASK_A)));
});

test('non-implementer, short-id, probe branch and iso-rb records are excluded', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ role: 'reviewer' }),
    'b.manifest.json': baseRecord({ fleet_task: TASK_A.slice(0, 25) }),
    'c.manifest.json': baseRecord({ branch: 'probe/feat/x' }),
    'd.manifest.json': baseRecord({ repo_identity: 'git-common-dir:/srv/iso-rb/proj/.git' }),
    'e.manifest.json': baseRecord({ fleet_task: TASK_B }),
  });
  const p = run(['first-try', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 1\/1/);
  assert.ok(p.stdout.includes(last6(TASK_B)));
});

test('verify classifies one record into each of the six classes', t => {
  const dir = setup(t, {
    '1.manifest.json': baseRecord({ run_id: 'r1', fleet_task: TASK_A, verify_verdict: { kind: 'tested', cause: null, count: 4, text: 'ok' } }),
    '2.manifest.json': baseRecord({ run_id: 'r2', fleet_task: TASK_A, verify_verdict: { kind: 'syntax_only', cause: 'no_tests', count: 0, text: '' } }),
    '3.manifest.json': baseRecord({ run_id: 'r3', fleet_task: TASK_A, verify_verdict: { kind: 'not_verified', cause: 'not_run', count: 0, text: '' } }),
    '4.manifest.json': baseRecord({ run_id: 'r4', fleet_task: TASK_A, tip_verify: 'no_source' }),
    '5.manifest.json': baseRecord({ run_id: 'r5', fleet_task: TASK_A, verify_verdict: { kind: 'not_verified', cause: 'timeout', count: 0, text: '' } }),
    '6.manifest.json': baseRecord({ run_id: 'r6', fleet_task: TASK_A }),
  });
  const p = run(['verify', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  for (const c of ['跑到測試', '只查語法', '想跑沒跑到', '沒有驗證來源', '沒驗到（其他）', '紀錄沒寫分類']) {
    assert.match(p.stdout, new RegExp(`${c} 1\\b`), `class ${c} must count 1`);
  }
});

test('tip_verify fail without a not_verified verdict counts as 跑到測試', t => {
  const dir = setup(t, { 'a.manifest.json': baseRecord({ tip_verify: 'fail' }) });
  const p = run(['verify', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /跑到測試 1/);
});

test('skipped_by_host tip_verify and a skipped cause count as 沒有驗證來源', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ run_id: 'r1', tip_verify: 'skipped_by_host' }),
    'b.manifest.json': baseRecord({ run_id: 'r2', verify_verdict: { kind: 'not_verified', cause: 'skipped', count: 0, text: '' } }),
  });
  const p = run(['verify', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /沒有驗證來源 2/);
});

test('verify --limit keeps the newest rows', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ run_id: 'r1', ended_epoch: 1_000, verify_verdict: { kind: 'tested', count: 1, text: '' } }),
    'b.manifest.json': baseRecord({ run_id: 'r2', ended_epoch: 2_000, verify_verdict: { kind: 'tested', count: 1, text: '' } }),
    'c.manifest.json': baseRecord({ run_id: 'r3', ended_epoch: 3_000, verify_verdict: { kind: 'tested', count: 1, text: '' } }),
  });
  const p = run(['verify', '--runs', dir, '--limit', '2']);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /跑到測試 2/);
  assert.equal(p.stdout.split('\n').filter((l) => l.startsWith('19')).length, 2, 'two row lines only');
});

test('records without commit or ended_epoch do not reach verify', t => {
  const dir = setup(t, {
    'a.manifest.json': baseRecord({ run_id: 'r1', commit: null }),
    'b.manifest.json': baseRecord({ run_id: 'r2', ended_epoch: null }),
  });
  const p = run(['verify', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /跑到測試 0 只查語法 0 想跑沒跑到 0 沒有驗證來源 0 沒驗到（其他） 0 紀錄沒寫分類 0/);
});

test('malformed manifest files are skipped and counted, good files still count', t => {
  const dir = setup(t, {
    'bad.manifest.json': '{ not json',
    'array.manifest.json': '[1,2]',
    'good.manifest.json': baseRecord({}),
  });
  const p = run(['first-try', '--runs', dir]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /跳過 2/);
  assert.match(p.stdout, /第一次就交件 1\/1/);
  const pj = run(['first-try', '--runs', dir, '--json']);
  assert.equal(pj.status, 0, pj.stdout + pj.stderr);
  const j = JSON.parse(pj.stdout);
  assert.equal(j.mode, 'first-try');
  assert.equal(j.skipped, 2);
  assert.equal(j.total, 1);
  assert.equal(j.first_try, 1);
  assert.equal(j.trips.length, 1);
  assert.equal(j.trips[0].first_try, true);
});

test('multiple --runs dirs are all scanned', t => {
  const d1 = setup(t, { 'a.manifest.json': baseRecord({ fleet_task: TASK_A }) });
  const d2 = mkTestTmp('ds-2-');
  t.after(() => fs.rmSync(d2, { recursive: true, force: true }));
  fs.writeFileSync(path.join(d2, 'b.manifest.json'), JSON.stringify(baseRecord({ fleet_task: TASK_B })));
  const p = run(['first-try', '--runs', d1, '--runs', d2]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /第一次就交件 2\/2/);
});

test('unknown argument exits 2 with usage; missing --runs does too', t => {
  const dir = setup(t, { 'a.manifest.json': baseRecord({}) });
  const p1 = run(['first-try', '--runs', dir, '--bogus']);
  assert.equal(p1.status, 2);
  assert.match(p1.stderr, /usage/);
  const p2 = run(['first-try']);
  assert.equal(p2.status, 2);
  assert.match(p2.stderr, /usage/);
  const p3 = run(['verify', '--runs', dir, '--entry-only']);
  assert.equal(p3.status, 2);
  assert.match(p3.stderr, /usage/);
});
