'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('wait mode acknowledges by default and --no-ack turns it off', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-ack-'));
  try {
    const key = 'run.implement';
    const exit = path.join(dir, `${key}.exit`);
    fs.writeFileSync(exit, '0');
    fs.writeFileSync(path.join(dir, `${key}.result.json`), '{}');
    const old = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(exit, old, old);
    fs.utimesSync(path.join(dir, `${key}.result.json`), old, old);
    const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'wait-dispatch-results.js'), '--results-dir', dir, '--expect', key, '--timeout', '0', ...args], { encoding: 'utf8' });
    const noAck = run('--no-ack');
    assert.equal(noAck.status, 0, noAck.stderr);
    assert.equal(JSON.parse(noAck.stdout).overdue_unacknowledged, 1);
    assert.equal(fs.existsSync(path.join(dir, `${key}.ack.json`)), false, '--no-ack writes no receipt');
    const acked = run('--ack');
    assert.equal(acked.status, 0, acked.stderr);
    assert.equal(JSON.parse(acked.stdout).overdue_unacknowledged, 0);
    assert.ok(fs.existsSync(path.join(dir, `${key}.ack.json`)), 'compat --ack still writes the receipt');
    const plain = run();
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(JSON.parse(plain.stdout).overdue_unacknowledged, 0);
    assert.ok(fs.existsSync(path.join(dir, `${key}.ack.json`)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('wait mode skips the receipt when the result file has not landed yet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-ack-noresult-'));
  try {
    const key = 'run.implement';
    fs.writeFileSync(path.join(dir, `${key}.exit`), '7');
    const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'wait-dispatch-results.js'), '--results-dir', dir, '--expect', key, '--timeout', '0', ...args], { encoding: 'utf8' });
    const res = run();
    assert.equal(res.status, 0, `default ack must skip a missing result, not throw: ${res.stderr}`);
    assert.equal(JSON.parse(res.stdout).overdue_unacknowledged, 0);
    assert.equal(fs.existsSync(path.join(dir, `${key}.ack.json`)), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('readout counts every source: panel, hetero, foreman across repeated --results-dir', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-readout-sources-'));
  try {
    const dirA = path.join(base, 'a');
    const dirB = path.join(base, 'b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    const key = (d, k) => {
      fs.writeFileSync(path.join(d, `${k}.exit`), '0');
      fs.writeFileSync(path.join(d, `${k}.result.json`), '{}');
    };
    key(dirA, 'r1.foreman');
    key(dirA, 'p.seat-0');
    key(dirB, 'h1.impl');
    const noRuns = path.join(base, 'no-runs');
    const r = spawnSync(process.execPath, [path.join(__dirname, 'wait-dispatch-results.js'), '--readout', '--results-dir', dirA, '--results-dir', dirB], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_DISPATCH_RUNS_DIR: noRuns } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'G2 overdue_unacknowledged=0 總數=3 panel=1 hetero=1 foreman=1 重複派工=0');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('readout counts duplicate dispatches from overlapping manifests with the same fleet task and prompt file', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-readout-dup-'));
  try {
    const dir = path.join(base, 'results');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'h1.impl.result.json'), '{}');
    const runs = path.join(base, 'runs');
    fs.mkdirSync(runs);
    const manifest = (name, task, prompt, start, end) => {
      fs.writeFileSync(path.join(runs, name), JSON.stringify({ fleet_task: task, prompt_file: prompt, started_epoch: start, ended_epoch: end }));
    };
    manifest('a.manifest.json', 'T01M9NKFDRQMBQ0MX6C0AKX3P9', '/tmp/p.txt', 100, 200);
    manifest('b.manifest.json', 'T01M9NKFDRQMBQ0MX6C0AKX3P9', '/tmp/p.txt', 150, 250);
    manifest('c.manifest.json', 'T01M9NKFDRQMBQ0MX6C0AKX3P9', '/tmp/p.txt', 300, 400);
    fs.writeFileSync(path.join(runs, 'broken.manifest.json'), '{not json');
    fs.writeFileSync(path.join(runs, 'not-a-manifest.txt'), 'ignored');
    const r = spawnSync(process.execPath, [path.join(__dirname, 'wait-dispatch-results.js'), '--readout', '--results-dir', dir, '--runs-dir', runs], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_DISPATCH_RUNS_DIR: '' } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'G2 overdue_unacknowledged=0 總數=1 panel=0 hetero=1 foreman=0 重複派工=1');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

// 01M9PJ17: the --runs-dir DEFAULT must be the directory the rails write to (fast-tmp default applied),
// not a bare ${TMPDIR:-/tmp}. Fake env only: HOME and AUTOPILOT_FAST_ROOT point at mktemp directories,
// TMPDIR unset.
test('readout default --runs-dir follows the rail: fast root with TMPDIR unset, AUTOPILOT_DISPATCH_RUNS_DIR wins, off degrades', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-readout-rail-'));
  try {
    const results = path.join(base, 'results');
    fs.mkdirSync(results);
    fs.writeFileSync(path.join(results, 'h1.impl.result.json'), '{}');
    const home = path.join(base, 'home');
    const fast = path.join(base, 'fast');
    fs.mkdirSync(home);
    fs.mkdirSync(fast);
    const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_FAST_ROOT: fast }; // TMPDIR deliberately unset
    // Manifests planted where the RAIL writes: <fast>/tmp/autopilot-dispatch-runs.
    const railRuns = path.join(fast, 'tmp', 'autopilot-dispatch-runs');
    fs.mkdirSync(railRuns, { recursive: true });
    const manifest = (name, task, prompt, start, end) => {
      fs.writeFileSync(path.join(railRuns, name), JSON.stringify({ fleet_task: task, prompt_file: prompt, started_epoch: start, ended_epoch: end }));
    };
    manifest('a.manifest.json', 'T01M9PJ17S9AGZKT9KGARFA7MSH', '/tmp/p.txt', 100, 200);
    manifest('b.manifest.json', 'T01M9PJ17S9AGZKT9KGARFA7MSH', '/tmp/p.txt', 150, 250);
    const readout = (extraEnv = {}) => {
      const r = spawnSync(process.execPath, [path.join(__dirname, 'wait-dispatch-results.js'), '--readout', '--results-dir', results], { encoding: 'utf8', env: { ...env, ...extraEnv } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    // No --runs-dir: the default reads the rail directory => the two overlapping manifests are one dupe group.
    assert.equal(readout(), 'G2 overdue_unacknowledged=0 總數=1 panel=0 hetero=1 foreman=0 重複派工=1');
    // AUTOPILOT_DISPATCH_RUNS_DIR still wins over the fast-tmp default (empty manifests there => 0).
    const other = path.join(base, 'other-runs');
    fs.mkdirSync(other);
    assert.equal(readout({ AUTOPILOT_DISPATCH_RUNS_DIR: other }), 'G2 overdue_unacknowledged=0 總數=1 panel=0 hetero=1 foreman=0 重複派工=0');
    // "off": the plain chain answers (no fast tmp; XDG pinned to an empty dir so the host's real runs dir is not read); the rail manifests are not read => 0.
    assert.equal(readout({ AUTOPILOT_FAST_ROOT: 'off', XDG_RUNTIME_DIR: path.join(base, 'xdg') }), 'G2 overdue_unacknowledged=0 總數=1 panel=0 hetero=1 foreman=0 重複派工=0');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('readout counts overdue missing and stale acknowledgements', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-readout-'));
  try {
    const noRuns = path.join(dir, 'no-runs');
    const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'wait-dispatch-results.js'), '--results-dir', dir, ...args], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_DISPATCH_RUNS_DIR: noRuns } });
    const old = new Date(Date.now() - 11 * 60 * 1000);
    for (const key of ['read.implement', 'unread.implement', 'changed.implement']) {
      fs.writeFileSync(path.join(dir, `${key}.exit`), '0');
      const result = path.join(dir, `${key}.result.json`);
      fs.writeFileSync(result, '{}');
      fs.utimesSync(result, old, old);
    }
    const readout = () => {
      const r = run('--readout');
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    assert.equal(readout(), 'G2 overdue_unacknowledged=3 總數=3 panel=0 hetero=3 foreman=0 重複派工=0');
    for (const key of ['read.implement', 'changed.implement']) {
      const ack = run('--expect', key, '--timeout', '0', '--ack');
      assert.equal(ack.status, 0, ack.stderr);
    }
    assert.equal(readout(), 'G2 overdue_unacknowledged=1 總數=3 panel=0 hetero=3 foreman=0 重複派工=0');
    const changed = path.join(dir, 'changed.implement.result.json');
    fs.writeFileSync(changed, '{"changed":true}');
    fs.utimesSync(changed, old, old);
    assert.equal(readout(), 'G2 overdue_unacknowledged=2 總數=3 panel=0 hetero=3 foreman=0 重複派工=0');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
