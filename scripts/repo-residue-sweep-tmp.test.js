'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'repo-residue-sweep.js');
const DAY = 86400000;

function run(args, envExtra = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, ...envExtra } });
}
function mkTmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'residue-sweep-tmp-test-')); }
function put(dir, name, daysAgo, isDir = false) {
  const p = path.join(dir, name);
  if (isDir) { fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, 'inner.txt'), 'x'); }
  else fs.writeFileSync(p, 'x');
  const when = (Date.now() - daysAgo * DAY) / 1000;
  fs.utimesSync(p, when, when);
  return p;
}
function jsonRun(dir, extra = []) {
  const r = run(['tmp', '--tmpdir', dir, '--json', ...extra]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function byName(list) { return Object.fromEntries(list.map((i) => [i.name, i])); }

test('old scratch deletable, recent scratch human/recent_activity, old unregistered human', () => {
  const dir = mkTmp();
  try {
    put(dir, 'dispatch-hetero-old1', 4);
    put(dir, 'dispatch-hetero-new1', 1);
    put(dir, 'totally-unregistered-xyz', 4);
    const out = jsonRun(dir);
    assert.equal(out.schema, 'autopilot.tmp-residue/1');
    assert.equal(out.tmpdir, dir);
    assert.equal(out.olderThanDays, 3);
    assert.deepEqual(out.counts, { deletable: 1, preserve: 0, human: 2 });
    assert.equal(byName(out.deletable)['dispatch-hetero-old1'].kind, 'scratch');
    const human = byName(out.human);
    assert.equal(human['dispatch-hetero-new1'].reason, 'recent_activity');
    assert.equal(human['totally-unregistered-xyz'].reason, 'unregistered');
    for (const item of [...out.deletable, ...out.human]) {
      for (const k of ['name', 'path', 'kind', 'ageDays', 'type', 'reason']) assert.ok(k in item, k);
      assert.ok(!('bytes' in item));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('old worktree, live and lock prefixes go to preserve; test-lockgated to human', () => {
  const dir = mkTmp();
  try {
    put(dir, 'asw-abc123', 10, true);
    put(dir, 'autopilot-local-lease-heartbeats-1', 10);
    put(dir, '.autopilot-gc.lock', 10);
    put(dir, 'autopilot-test-abc', 10);
    const out = jsonRun(dir);
    assert.equal(out.counts.deletable, 0);
    assert.equal(out.counts.preserve, 3);
    assert.equal(out.counts.human, 1);
    const preserve = byName(out.preserve);
    assert.equal(preserve['asw-abc123'].kind, 'worktree');
    assert.equal(preserve['autopilot-local-lease-heartbeats-1'].kind, 'live');
    assert.equal(preserve['.autopilot-gc.lock'].kind, 'lock');
    assert.equal(byName(out.human)['autopilot-test-abc'].kind, 'test-lockgated');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('--sizes adds bytes; --older-than-days and unknown args behave', () => {
  const dir = mkTmp();
  try {
    const p = put(dir, 'dispatch-hetero-old1', 4, true);
    const out = jsonRun(dir, ['--sizes']);
    assert.equal(typeof out.deletable[0].bytes, 'number');
    assert.ok(out.deletable[0].bytes >= 1);
    const recent = jsonRun(dir, ['--older-than-days', '5']);
    assert.equal(recent.counts.deletable, 0);
    assert.equal(byName(recent.human)['dispatch-hetero-old1'].reason, 'recent_activity');
    assert.ok(fs.existsSync(p)); // scan never deletes
    assert.equal(run(['tmp', '--tmpdir', dir, '--bogus']).status, 2);
    assert.equal(run(['tmp', '--tmpdir', dir, '--older-than-days', '-1']).status, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('human-readable output lists three sections and deletes nothing', () => {
  const dir = mkTmp();
  try {
    const p = put(dir, 'dispatch-hetero-old1', 4);
    const r = run(['tmp', '--tmpdir', dir]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /deletable \(1\):/);
    assert.match(r.stdout, /preserve \(0\):/);
    assert.match(r.stdout, /human \(0\):/);
    assert.match(r.stdout, new RegExp(`${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+scratch\\s+4\\s+age_deletable`));
    assert.ok(fs.existsSync(p));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('--apply without --yes exits 2 and keeps files; --apply --yes deletes only deletable', () => {
  const dir = mkTmp();
  try {
    const old = put(dir, 'dispatch-hetero-old1', 4, true);
    const fresh = put(dir, 'dispatch-hetero-new1', 1);
    const wt = put(dir, 'asw-keep', 10, true);
    const unk = put(dir, 'mystery-thing', 10);
    const noYes = run(['tmp', '--tmpdir', dir, '--apply']);
    assert.equal(noYes.status, 2);
    assert.ok(fs.existsSync(old) && fs.existsSync(fresh) && fs.existsSync(wt) && fs.existsSync(unk));
    const r = run(['tmp', '--tmpdir', dir, '--apply', '--yes', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.removed.map((i) => i.name), ['dispatch-hetero-old1']);
    assert.deepEqual(out.failures, []);
    assert.equal(fs.existsSync(old), false);
    assert.ok(fs.existsSync(fresh) && fs.existsSync(wt) && fs.existsSync(unk));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
