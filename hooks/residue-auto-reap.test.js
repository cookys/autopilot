// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
// residue-auto-reap (SessionStart hook, residue auto-reap R3): knobs, skips, throttle + flock, spawn argv, advisory.
// Real hook process against a fixture repo and a STUB sweep script (the real sweep is not run here; hand A owns it).
// HOME, AUTOPILOT_LIVE_DIR and the stub sweep all live under a mktemp dir: nothing touches the real ~/.autopilot.
// Run: node --test hooks/residue-auto-reap.test.js
'use strict';

require('../scripts/lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const HOOK = path.join(__dirname, 'residue-auto-reap.js');
const LIB = require('./residue-auto-reap-lib.js');

function sh(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// The stub sweep writes its result next to the repo's git-common-dir; for a BARE common dir (no worktree
// checked out) `git -C <repo> rev-parse --git-common-dir` would fail, so the result goes to <repo>/.git.
function stubSweep(dir, { needs = 2, bytes = 5 * 1048576, staleRanAt = false } = {}) {
  const file = path.join(dir, 'stub-sweep.js');
  fs.writeFileSync(file, `'use strict';
const fs = require('fs'); const path = require('path'); const cp = require('child_process');
fs.appendFileSync(${JSON.stringify(path.join(dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
const repo = process.argv[process.argv.indexOf('--repo') + 1]; // timeout: 60000 for the rev-parse below (lint charges the stub source)
let common;
try { common = path.resolve(repo, cp.execFileSync('git', ['-C', repo, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim()); }
catch (_e) { common = path.join(repo, '.git'); }
fs.writeFileSync(path.join(common, 'autopilot-residue-auto.json'), JSON.stringify({
  schema: 'autopilot.residue-auto/1', ran_at: ${staleRanAt ? "'2020-01-01T00:00:00.000Z'" : 'new Date().toISOString()'},
  removed: [], archived: [], needs_human: [], needs_human_count: ${needs}, needs_human_bytes: ${bytes},
}));
`);
  return file;
}

function fixture(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rar-'));
  const home = path.join(root, 'home');
  const live = path.join(root, 'live');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.mkdirSync(repo);
  sh('git', ['init', '-q', '-b', 'main'], repo);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], repo);
  const config = opts.config === undefined ? { residue: { auto_reap: true, tmp_prune: true } } : opts.config;
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify(config));
  const sweep = stubSweep(root, opts.sweep);
  const env = {
    PATH: process.env.PATH, HOME: home, AUTOPILOT_LIVE_DIR: live, AUTOPILOT_RESIDUE_AUTO_SWEEP: sweep,
    FLEET_BIN: fakeFleet(root), // rar-default-fake-fleet: never fall through to PATH fleet
    ...(opts.env || {}),
  };
  return { root, home, live, repo, sweep, env, common: path.join(repo, '.git'), argvLog: path.join(root, 'argv.log') };
}

function runHook(fx, payload, cwd) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload), encoding: 'utf8', env: fx.env, cwd: cwd || fx.repo, timeout: 60000,
  });
  return { ...r, ms: Number(process.hrtime.bigint() - t0) / 1e6 };
}

function calls(fx) {
  try { return fs.readFileSync(fx.argvLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (_e) { return []; }
}

function waitFor(pred, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return pred();
}

function advisories(fx, sid) {
  try {
    return fs.readFileSync(path.join(fx.live, 'advisories', `${sid}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (_e) { return []; }
}

const SID = 'sess-1';

// Second repo (B): the manifest repo the cwd repo (A) dispatched into. Same stub sweep; its result and
// stamp land in B's own .git.
function initRepoB(root, name = 'repo-b') {
  const repoB = path.join(root, name);
  fs.mkdirSync(repoB, { recursive: true });
  sh('git', ['init', '-q', '-b', 'main'], repoB);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], repoB);
  return repoB;
}

function writeManifest(runsDir, name, obj) {
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(path.join(runsDir, `${name}.manifest.json`), JSON.stringify(obj));
}

const reposOf = (log) => log.map((c) => c[c.indexOf('--repo') + 1]).filter(Boolean);

test('reap and closeout classify a repointed gitfile without running its fsmonitor', () => {
  const fx = fixture();
  const marker = path.join(fx.root, 'fsmonitor-ran');
  const monitor = path.join(fx.root, 'monitor.sh');
  fs.writeFileSync(monitor, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const fake = path.join(fx.root, 'fake');
  fs.mkdirSync(fake);
  sh('git', ['init', '-q'], fake);
  sh('git', ['config', 'core.fsmonitor', monitor], fake);
  const makeTampered = (name) => {
    const wt = path.join(fx.root, name);
    sh('git', ['worktree', 'add', '-q', '-b', name, wt], fx.repo);
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(fake, '.git')}\n`);
    return wt;
  };
  try {
    const wt = makeTampered('reap-wt');
    const cfg = path.join(fx.root, 'config.json');
    fs.writeFileSync(cfg, '{}');
    const sweep = spawnSync(process.execPath, [path.join(__dirname, '../scripts/repo-residue-sweep.js'), 'reap', '--repo', fx.repo, '--yes', '--worktree', wt], { encoding: 'utf8', env: { ...fx.env, AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_RESIDUE_RECENT_HOURS: '0' }, timeout: 120000 });
    assert.strictEqual(sweep.status, 0, sweep.stderr);
    assert.strictEqual(JSON.parse(sweep.stdout).worktrees.find((w) => w.path === wt).class, 'tampered');
    assert.strictEqual(fs.existsSync(marker), false);
    const wt2 = makeTampered('closeout-wt');
    const closeout = spawnSync(process.execPath, [path.join(__dirname, '../scripts/lib/dispatch-residue.js'), 'closeout', '--repo', fx.repo, '--run', 'tampered-test', '--branch', 'closeout-wt', '--worktree', wt2, '--outcome', 'boundary_rejected', '--base-sha', sh('git', ['rev-parse', 'HEAD'], fx.repo)], { encoding: 'utf8', env: fx.env, timeout: 120000 });
    assert.strictEqual(closeout.status, 0, closeout.stderr);
    assert.ok(JSON.parse(closeout.stdout).reasons.includes('tampered'));
    assert.strictEqual(fs.existsSync(marker), false);
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

test('disabled(): default off; hook knobs switch it off (and cannot turn it on)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rar-home-'));
  assert.strictEqual(LIB.disabled({}, {}, home), true, 'default off');
  assert.strictEqual(LIB.disabled({ AUTOPILOT_HOOK_RESIDUE_AUTO_REAP: '0' }, {}, home), true);
  assert.strictEqual(LIB.disabled({ AUTOPILOT_HOOK_RESIDUE_AUTO_REAP: 'false' }, {}, home), true);
  assert.strictEqual(LIB.disabled({ AUTOPILOT_HOOK_RESIDUE_AUTO_REAP: '1' }, {}, home), true, 'residue.auto_reap default stays off');
  assert.strictEqual(LIB.disabled({ AUTOPILOT_RESIDUE_AUTO_REAP: '0' }, {}, home), true);
  assert.strictEqual(LIB.disabled({}, { hooks: { 'residue-auto-reap': false } }, home), true);
  assert.strictEqual(LIB.disabled({}, { hooks: { 'residue-auto-reap': true } }, home), true, 'hooks.<stem> does not enable the sweep');
  assert.strictEqual(LIB.disabled({}, { hooks: { 'residue-auto-reap': 'garbage' } }, home), true);
});

test('disabled(): residue.auto_reap goes through scripts/lib/residue-config.js (same chain and env as the sweep)', () => {
  const cfgHome = (residue) => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'rar-home-'));
    fs.mkdirSync(path.join(h, '.autopilot'));
    fs.writeFileSync(path.join(h, '.autopilot', 'config.json'), JSON.stringify({ residue }));
    return h;
  };
  const off = cfgHome({ auto_reap: false });
  const on = cfgHome({ auto_reap: true, lease_hours: 72 });
  assert.strictEqual(LIB.disabled({}, {}, off), true, 'user config residue.auto_reap=false');
  assert.strictEqual(LIB.disabled({}, {}, on), false);
  assert.strictEqual(LIB.disabled({ AUTOPILOT_RESIDUE_AUTO_REAP: '1' }, {}, off), false, 'env =1 beats the user config tier, as in the sweep');
  assert.strictEqual(LIB.disabled({ AUTOPILOT_RESIDUE_AUTO_REAP: '0' }, {}, on), true, 'env =0 beats the user config tier');
  // the hook decides exactly what the sweep's resolver decides
  const { loadResidueConfig } = require('../scripts/lib/residue-config.js');
  for (const [env, h] of [[{}, off], [{}, on], [{ AUTOPILOT_RESIDUE_AUTO_REAP: '1' }, off], [{ AUTOPILOT_RESIDUE_AUTO_REAP: '0' }, on]]) {
    assert.strictEqual(LIB.disabled(env, {}, h), !loadResidueConfig({ env, home: h }).auto_reap);
  }
  // 'off' was accepted by the old private reader but is not part of the shared chain: the sweep would still run
  assert.strictEqual(LIB.disabled({ AUTOPILOT_RESIDUE_AUTO_REAP: 'off' }, {}, on), false);
});

test('disabled: no sweep and no stamp, but the previous-round needs-human reminder still injects', () => {
  const cases = [
    ['default-off', { config: {}, env: { AUTOPILOT_RESIDUE_REAP_TICKET: '0' } }],
    ['config residue.auto_reap=false', { config: { residue: { auto_reap: false } }, env: { AUTOPILOT_RESIDUE_REAP_TICKET: '0' } }],
    ['hook knob off', { env: { AUTOPILOT_HOOK_RESIDUE_AUTO_REAP: '0', AUTOPILOT_RESIDUE_REAP_TICKET: '0' } }],
  ];
  for (const [label, opts] of cases) {
    const fx = fixture(opts);
    seedResult(fx, { needs: 2 });
    const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
    assert.strictEqual(r.status, 0, label);
    assert.match(r.stdout, /repo-hygiene/, `${label}: the reminder still injects`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
    assert.strictEqual(calls(fx).length, 0, `${label}: no background sweep`);
    assert.strictEqual(fs.existsSync(path.join(fx.common, 'autopilot-residue-auto.stamp')), false, `${label}: no stamp`);
  }
});

test('fires: spawns the sweep detached with the contract argv, writes the stamp, advisory after the sweep', () => {
  const fx = fixture();
  const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '', 'the hook injects no context');
  assert.ok(waitFor(() => advisories(fx, SID).length === 1), 'advisory appended after the sweep ended');
  const c = calls(fx);
  assert.strictEqual(c.length, 1);
  assert.deepStrictEqual(c[0], ['reap', '--auto', '--yes', '--repo', fs.realpathSync(fx.repo)]);
  assert.ok(fs.existsSync(path.join(fx.common, 'autopilot-residue-auto.stamp')), 'stamp exists');
  const [adv] = advisories(fx, SID);
  assert.strictEqual(adv.kind, 'residue');
  assert.match(adv.text, /2 worktree\/branch leftovers need you, 5 MB/);
  assert.match(adv.text, /Hygiene tab/);
});

test('dispatched repos: the cwd repo AND a repo dispatched into within 7 days are each swept once; the second session is throttled per repo', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  const repoB = initRepoB(fx.root);
  const commonB = path.join(repoB, '.git');
  const runs = path.join(fx.root, 'runs');
  writeManifest(runs, 'run-b1', {
    run_id: 'run-b1', repo_identity: `git-common-dir:${commonB}`, session_id: SID,
    started_epoch: Math.floor(Date.now() / 1000),
  });
  Object.assign(fx.env, { AUTOPILOT_DISPATCH_RUNS_DIR: runs, TMPDIR: path.join(fx.root, 'nonexistent-tmp') });
  const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.strictEqual(r.status, 0);
  assert.ok(waitFor(() => reposOf(calls(fx)).includes(fs.realpathSync(repoB))), 'the dispatched repo B is swept too');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  assert.deepStrictEqual(reposOf(calls(fx)).sort(), [fs.realpathSync(fx.repo), fs.realpathSync(repoB)].sort(), 'exactly one sweep per repo');
  // B keeps its own 24 h stamp: a second session does not trigger it again
  assert.ok(fs.existsSync(path.join(commonB, 'autopilot-residue-auto.stamp')), 'B has its own stamp');
  runHook(fx, { session_id: 'sess-2', cwd: fx.repo });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  assert.strictEqual(calls(fx).length, 2, 'second session within 24 h: neither repo is swept again');
});

test('dispatched repos: a manifest pointing at a non-existent path, a non-git dir, an old run, or the cwd repo itself is skipped', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  const repoB = initRepoB(fx.root);
  const runs = path.join(fx.root, 'runs');
  const notGit = path.join(fx.root, 'not-a-repo');
  fs.mkdirSync(notGit);
  writeManifest(runs, 'run-missing', { repo_identity: 'git-common-dir:/nonexistent-xyz/repo', started_epoch: Math.floor(Date.now() / 1000) });
  writeManifest(runs, 'run-nogit', { repo_identity: `git-common-dir:${notGit}`, started_epoch: Math.floor(Date.now() / 1000) });
  writeManifest(runs, 'run-old', { repo_identity: `git-common-dir:${path.join(repoB, '.git')}`, started_epoch: Math.floor(Date.now() / 1000) - 8 * 86400 });
  writeManifest(runs, 'run-same', { repo_identity: `git-common-dir:${fx.common}`, started_epoch: Math.floor(Date.now() / 1000) });
  Object.assign(fx.env, { AUTOPILOT_DISPATCH_RUNS_DIR: runs, TMPDIR: path.join(fx.root, 'nonexistent-tmp') });
  runHook(fx, { session_id: SID, cwd: fx.repo });
  assert.ok(waitFor(() => calls(fx).length >= 1));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  assert.deepStrictEqual(reposOf(calls(fx)), [fs.realpathSync(fx.repo)], 'only the cwd repo: the manifest repos were skipped');
});

test('dispatched repos: at most 8 manifest repos per session', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  const runs = path.join(fx.root, 'runs');
  const extra = [];
  for (let i = 0; i < 10; i++) {
    const repoX = path.join(fx.root, `repo-x${i}`);
    fs.mkdirSync(repoX);
    sh('git', ['init', '-q', '-b', 'main'], repoX);
    sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], repoX);
    extra.push(repoX);
    writeManifest(runs, `run-x${i}`, { repo_identity: `git-common-dir:${path.join(repoX, '.git')}`, started_epoch: Math.floor(Date.now() / 1000) });
  }
  Object.assign(fx.env, { AUTOPILOT_DISPATCH_RUNS_DIR: runs, TMPDIR: path.join(fx.root, 'nonexistent-tmp') });
  runHook(fx, { session_id: SID, cwd: fx.repo });
  assert.ok(waitFor(() => reposOf(calls(fx)).length >= 9), 'cwd repo + 8 manifest repos');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  assert.strictEqual(calls(fx).length, 9, 'the 9th and 10th manifest repos are not swept');
});

test('dispatched repos: a manifest stamped within 24 h does not consume the cap — the 9th repo still runs', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  const runs = path.join(fx.root, 'runs');
  // 9 repos; the FIRST in enumeration order already carries a fresh 24 h stamp under its common dir
  const commonDirs = [];
  for (let i = 0; i < 9; i++) {
    const repoX = path.join(fx.root, `repo-y${i}`);
    fs.mkdirSync(repoX);
    sh('git', ['init', '-q', '-b', 'main'], repoX);
    sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], repoX);
    const common = path.join(repoX, '.git');
    commonDirs.push(common);
    writeManifest(runs, `run-y${i}`, { repo_identity: `git-common-dir:${common}`, started_epoch: Math.floor(Date.now() / 1000) });
  }
  // fresh stamp on the first manifest repo: reaped within 24 h
  const stampedCommon = commonDirs[0];
  fs.writeFileSync(path.join(stampedCommon, 'autopilot-residue-auto.stamp'), JSON.stringify({ at: new Date().toISOString(), sid: 'old', pid: 1 }) + '\n');
  Object.assign(fx.env, { AUTOPILOT_DISPATCH_RUNS_DIR: runs, TMPDIR: path.join(fx.root, 'nonexistent-tmp') });
  runHook(fx, { session_id: SID, cwd: fx.repo });
  assert.ok(waitFor(() => reposOf(calls(fx)).length >= 9), 'cwd repo + 8 manifest repos (the stamped one is excluded first)');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  const swept = reposOf(calls(fx));
  assert.strictEqual(swept.length, 9, `9 sweeps (cwd + 8), got ${swept.length}`);
  assert.ok(!swept.includes(fs.realpathSync(commonDirs[0])), 'the freshly stamped repo is not swept again');
  assert.ok(swept.includes(fs.realpathSync(path.join(fx.root, 'repo-y8'))), 'the 9th repo runs: fresh repos never consume the cap');
});

test('dispatched repos: a foreign-account manifest is not swept; the closeout table still reports it', () => {
  if (typeof process.getuid !== 'function') return; // no uid information: the filter is a no-op by contract
  const fx = fixture({ sweep: { needs: 0 } });
  const repoB = initRepoB(fx.root);
  const repoC = initRepoB(fx.root, 'repo-c'); // second repo, same shape
  const runs = path.join(fx.root, 'runs');
  const epoch = Math.floor(Date.now() / 1000);
  writeManifest(runs, 'run-own', { repo_identity: `git-common-dir:${path.join(repoB, '.git')}`, started_epoch: epoch });
  // The foreign manifest is faked at the descriptor level: the lib opens each manifest ONCE and takes
  // the uid from the fstat of that descriptor, so the stub records which descriptors opened the
  // foreign path and fstat reports another account's uid for them (only root can really chown, and
  // the lib-level assertions run in-process).
  const foreign = path.join(runs, 'run-foreign.manifest.json');
  writeManifest(runs, 'run-foreign', { repo_identity: `git-common-dir:${path.join(repoC, '.git')}`, started_epoch: epoch });
  const realOpen = fs.openSync;
  const realFstat = fs.fstatSync;
  const realClose = fs.closeSync;
  const foreignUid = process.getuid() + 1;
  const foreignFds = new Set();
  fs.openSync = (p, o) => {
    const r = realOpen(p, o);
    if (typeof p === 'string' && path.resolve(p) === foreign) foreignFds.add(r);
    return r;
  };
  fs.fstatSync = (f) => {
    const st = realFstat(f);
    if (typeof f === 'number' && foreignFds.has(f)) return new Proxy(st, { get: (t, k) => (k === 'uid' ? foreignUid : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
    return st;
  };
  fs.closeSync = (f) => { foreignFds.delete(f); return realClose(f); };
  Object.assign(fx.env, { AUTOPILOT_DISPATCH_RUNS_DIR: runs, TMPDIR: path.join(fx.root, 'nonexistent-tmp') });
  try {
    const got = LIB.dispatchedRepos({ env: fx.env, excludeCommon: fx.common });
    const commons = got.map((r) => r.common);
    assert.ok(commons.includes(path.join(repoB, '.git')), 'the own manifest repo is kept');
    assert.ok(!commons.includes(path.join(repoC, '.git')), 'the foreign-account manifest repo is dropped');
    // the closeout reader keeps its existing reporting behavior: it still counts every manifest
    const closeout = spawnSync(process.execPath, [path.join(__dirname, '../scripts/dispatch-closeout-table.js'), '--runs-dir', runs, '--json'], { encoding: 'utf8', env: fx.env, cwd: fx.root, timeout: 60000 });
    assert.strictEqual(closeout.status, 0, closeout.stderr);
    const j = JSON.parse(closeout.stdout);
    assert.strictEqual(j.manifests_read, 2, 'the closeout table reads both manifests regardless of uid');
  } finally {
    fs.openSync = realOpen;
    fs.fstatSync = realFstat;
    fs.closeSync = realClose;
  }
});

test('readManifests: uid and content come from the same descriptor — a swap between stat and read cannot mix them', () => {
  if (typeof process.getuid !== 'function') return; // no uid information: nothing to pin
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rar-mix-'));
  try {
    const runs = path.join(root, 'runs');
    fs.mkdirSync(runs, { recursive: true });
    const file = path.join(runs, 'swap.manifest.json');
    const ownUid = process.getuid();
    const now = Math.floor(Date.now() / 1000);
    const pre = { uid: ownUid, content: JSON.stringify({ repo_identity: 'git-common-dir:/x/own', started_epoch: now }) };
    const post = { uid: ownUid + 1, content: JSON.stringify({ repo_identity: 'git-common-dir:/x/foreign', started_epoch: now }) };
    fs.writeFileSync(file, pre.content);

    // Torn fake fs: the path-level view is already swapped — statSync sees the pre-swap file (our
    // uid), readFileSync gets the post-swap content (the foreign manifest). A descriptor
    // (openSync/fstatSync/readSync) is bound to the inode it was opened on, so the uid and the
    // bytes read through it can never come from two different files.
    const fds = new Map();
    let nextFd = 1;
    const real = {
      statSync: fs.statSync, readFileSync: fs.readFileSync, openSync: fs.openSync,
      fstatSync: fs.fstatSync, readSync: fs.readSync, closeSync: fs.closeSync,
    };
    fs.statSync = (p, o) => (String(p) === file ? { uid: pre.uid, size: pre.content.length, isFile: () => true } : real.statSync(p, o));
    fs.readFileSync = (p, o) => (String(p) === file ? post.content : real.readFileSync(p, o));
    fs.openSync = (p, o) => (String(p) === file ? (fds.set(nextFd, pre), nextFd++) : real.openSync(p, o));
    fs.fstatSync = (f) => (typeof f === 'number' && fds.has(f) ? { uid: fds.get(f).uid, size: fds.get(f).content.length, isFile: () => true } : real.fstatSync(f));
    fs.readSync = (fd, buf, offset, length, position) => {
      const gen = fds.get(fd);
      if (gen) {
        const n = Math.min(length, gen.content.length - position);
        if (n > 0) Buffer.from(gen.content, 'utf8').subarray(position, position + n).copy(buf, offset);
        return n;
      }
      return real.readSync(fd, buf, offset, length, position);
    };
    fs.closeSync = (fd) => (fds.delete(fd) ? fd : real.closeSync(fd));
    try {
      const { readManifests } = require('../scripts/lib/dispatch-runs-manifests.js');
      const r = readManifests([runs], new Set(), { onlyUid: ownUid });
      assert.strictEqual(r.manifests.length, 1, `one manifest, got ${r.manifests.length} (skipped=${r.skipped})`);
      const m = r.manifests[0];
      assert.strictEqual(m.uid, ownUid, 'the uid is the inode the descriptor was opened on');
      assert.strictEqual(m.obj.repo_identity, 'git-common-dir:/x/own', 'the content is that same inode — the foreign replacement is never read');
    } finally {
      for (const k of Object.keys(real)) fs[k] = real[k];
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readManifests: a FIFO swapped in at the path after readdir does not block the open — it is skipped and the scan finishes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rar-fifo-'));
  try {
    const runs = path.join(root, 'runs');
    fs.mkdirSync(runs);
    sh('mkfifo', [path.join(runs, 'pipe.manifest.json')], root);
    const ok = path.join(runs, 'ok.manifest.json');
    fs.writeFileSync(ok, JSON.stringify({ repo_identity: 'git-common-dir:/x/ok', started_epoch: Math.floor(Date.now() / 1000) }));
    // Run in a child: the race is "regular file at readdir time, FIFO at open time", so the worker
    // fakes the Dirent (isFile true) for the FIFO path — on disk it is a real FIFO. Without
    // O_NONBLOCK the openSync blocks forever with no writer, so a hung worker IS the red case:
    // the test fails on a deadline instead of hanging the suite.
    const lib = path.join(__dirname, '..', 'scripts', 'lib', 'dispatch-runs-manifests.js');
    const worker = path.join(root, 'worker.js');
    fs.writeFileSync(worker, `'use strict';
const fs = require('fs');
const { readManifests } = require(${JSON.stringify(lib)});
const realReaddir = fs.readdirSync;
fs.readdirSync = (p, o) => {
  const entries = realReaddir(p, o);
  if (o && o.withFileTypes) entries.push({ name: 'pipe.manifest.json', isFile: () => true });
  return entries;
};
fs.writeFileSync(${JSON.stringify(path.join(root, 'result.json'))}, JSON.stringify(readManifests(${JSON.stringify([runs])}, new Set())));
`);
    const out = path.join(root, 'result.json');
    const child = spawn(process.execPath, [worker], { stdio: 'ignore', timeout: 60000 });
    const t0 = Date.now();
    while (Date.now() - t0 < 8000 && !fs.existsSync(out)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    child.kill('SIGKILL');
    assert.ok(fs.existsSync(out), 'the scan finished (a blocking open on the FIFO would hang until the deadline)');
    const r = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.strictEqual(r.manifests.length, 1, 'only the regular manifest is read');
    assert.strictEqual(r.manifests[0].file, ok);
    assert.strictEqual(r.skipped, 1, 'the FIFO counts as skipped (the descriptor is not a regular file)');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readManifests: a closeSync failure (e.g. EIO) stays inside the per-manifest boundary — only that manifest is skipped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rar-close-'));
  try {
    const runs = path.join(root, 'runs');
    fs.mkdirSync(runs);
    const now = Math.floor(Date.now() / 1000);
    const bad = path.join(runs, 'bad.manifest.json');
    const good = path.join(runs, 'good.manifest.json');
    fs.writeFileSync(bad, JSON.stringify({ repo_identity: 'git-common-dir:/x/bad', started_epoch: now }));
    fs.writeFileSync(good, JSON.stringify({ repo_identity: 'git-common-dir:/x/good', started_epoch: now }));
    // Injected fake fs: closing the descriptor opened on `bad` fails with EIO. Without the fix the
    // error escapes the finally and aborts the whole scan; with it, `bad` is skipped and `good` is read.
    const fds = new Set();
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    fs.openSync = (p, o) => {
      const fd = realOpen(p, o);
      if (typeof p === 'string' && path.resolve(p) === bad) fds.add(fd);
      return fd;
    };
    fs.closeSync = (fd) => {
      if (fds.has(fd)) {
        const e = new Error(`close ${fd} failed`);
        e.code = 'EIO';
        throw e;
      }
      return realClose(fd);
    };
    try {
      const { readManifests } = require('../scripts/lib/dispatch-runs-manifests.js');
      const r = readManifests([runs], new Set());
      assert.strictEqual(r.manifests.length, 1, 'the scan survives the close failure and keeps the other manifest');
      assert.strictEqual(r.manifests[0].file, good);
      assert.strictEqual(r.skipped, 1, 'the manifest whose close failed is skipped');
    } finally {
      fs.openSync = realOpen;
      fs.closeSync = realClose;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dispatched repos: a millisecond or future started_epoch is never eligible', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  const repoB = initRepoB(fx.root);
  const repoC = initRepoB(path.join(fx.root, 'c'));
  const repoD = initRepoB(path.join(fx.root, 'd'));
  const runs = path.join(fx.root, 'runs');
  const nowSec = Math.floor(Date.now() / 1000);
  writeManifest(runs, 'run-ms', { repo_identity: `git-common-dir:${path.join(repoB, '.git')}`, started_epoch: Date.now() }); // milliseconds
  writeManifest(runs, 'run-future', { repo_identity: `git-common-dir:${path.join(repoC, '.git')}`, started_epoch: nowSec + 3600 }); // one hour ahead
  writeManifest(runs, 'run-ok', { repo_identity: `git-common-dir:${path.join(repoD, '.git')}`, started_epoch: nowSec }); // exactly now, inside the window
  Object.assign(fx.env, { AUTOPILOT_DISPATCH_RUNS_DIR: runs, TMPDIR: path.join(fx.root, 'nonexistent-tmp') });
  const got = LIB.dispatchedRepos({ env: fx.env, excludeCommon: fx.common });
  const commons = got.map((r) => r.common);
  assert.ok(!commons.includes(path.join(repoB, '.git')), 'millisecond epoch excluded');
  assert.ok(!commons.includes(path.join(repoC, '.git')), 'future epoch excluded');
  assert.ok(commons.includes(path.join(repoD, '.git')), 'epoch == now stays eligible (cutoff <= epoch <= now)');
});

test('dispatched repos: a plain directory holding a HEAD file is not a git common dir', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  const runs = path.join(fx.root, 'runs');
  const fake = path.join(fx.root, 'fake-common');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, 'HEAD'), 'ref: refs/heads/main\n');
  writeManifest(runs, 'run-fake', { repo_identity: `git-common-dir:${fake}`, started_epoch: Math.floor(Date.now() / 1000) });
  assert.strictEqual(LIB.isGitCommonDir(fake), false, 'HEAD-only plain dir rejected');
  assert.strictEqual(LIB.isGitCommonDir(path.join(fx.repo, '.git')), true, 'a real git-common-dir passes');
  Object.assign(fx.env, { AUTOPILOT_DISPATCH_RUNS_DIR: runs, TMPDIR: path.join(fx.root, 'nonexistent-tmp') });
  const got = LIB.dispatchedRepos({ env: fx.env, excludeCommon: fx.common });
  assert.deepStrictEqual(got, [], 'the fake common dir is never scheduled');
  assert.ok(!fs.existsSync(path.join(fake, 'autopilot-residue-auto.lock')), 'no lock file written there');
  assert.ok(!fs.existsSync(path.join(fake, 'autopilot-residue-auto.stamp')), 'no stamp file written there');
});

test('the hook returns fast (it never waits for the sweep)', () => {
  const fx = fixture();
  const slow = path.join(fx.root, 'slow-sweep.js');
  fs.writeFileSync(slow, "'use strict';\nsetTimeout(() => {}, 4000);\n");
  fx.env.AUTOPILOT_RESIDUE_AUTO_SWEEP = slow;
  const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.ok(r.ms < 1500, `hook took ${r.ms} ms while the sweep sleeps 4 s`);
});

test('throttle: a second session within 24 h does not run again; a 25 h-old stamp runs again', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  runHook(fx, { session_id: SID, cwd: fx.repo });
  assert.ok(waitFor(() => calls(fx).length === 1));
  assert.ok(waitFor(() => fs.existsSync(path.join(fx.common, 'autopilot-residue-auto.json'))));
  runHook(fx, { session_id: 'sess-2', cwd: fx.repo });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  assert.strictEqual(calls(fx).length, 1, 'second session within 24 h: no second sweep');
  const stamp = path.join(fx.common, 'autopilot-residue-auto.stamp');
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  fs.utimesSync(stamp, old, old);
  runHook(fx, { session_id: 'sess-3', cwd: fx.repo });
  assert.ok(waitFor(() => calls(fx).length === 2), 'stamp older than 24 h: runs again');
});

test('zero needs_human_count writes no advisory; a result file older than the run is ignored', () => {
  const none = fixture({ sweep: { needs: 0 } });
  runHook(none, { session_id: SID, cwd: none.repo });
  assert.ok(waitFor(() => calls(none).length === 1));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  assert.deepStrictEqual(advisories(none, SID), []);

  const stale = fixture({ sweep: { needs: 3, staleRanAt: true } });
  runHook(stale, { session_id: SID, cwd: stale.repo });
  assert.ok(waitFor(() => calls(stale).length === 1));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  assert.deepStrictEqual(advisories(stale, SID), [], 'stale result is not this run');
});

test('flock: while another runner holds the lock no second sweep starts', () => {
  const fx = fixture();
  const holder = spawn('flock', [path.join(fx.common, 'autopilot-residue-auto.lock'), 'sleep', '3'], { stdio: 'ignore', timeout: 60000 });
  try {
    assert.ok(waitFor(() => fs.existsSync(path.join(fx.common, 'autopilot-residue-auto.lock'))));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    runHook(fx, { session_id: SID, cwd: fx.repo });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
    assert.strictEqual(calls(fx).length, 0, 'lock busy: flock -n exits, the sweep never starts');
    assert.ok(!fs.existsSync(path.join(fx.common, 'autopilot-residue-auto.stamp')), 'and no stamp is taken');
  } finally {
    holder.kill('SIGKILL');
  }
});

test('skips: knobs, not a repo, inside a dispatch worktree', () => {
  const skipped = (fx, cwd) => {
    runHook(fx, { session_id: SID, cwd }, cwd);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
    return calls(fx).length === 0 && !fs.existsSync(path.join(fx.common, 'autopilot-residue-auto.stamp'));
  };
  let fx = fixture({ env: { AUTOPILOT_HOOK_RESIDUE_AUTO_REAP: '0' } });
  assert.ok(skipped(fx, fx.repo), 'env knob');
  fx = fixture({ config: { residue: { auto_reap: true }, hooks: { 'residue-auto-reap': false } } });
  assert.ok(skipped(fx, fx.repo), 'hooks config knob');
  fx = fixture({ config: { residue: { auto_reap: false } } });
  assert.ok(skipped(fx, fx.repo), 'residue.auto_reap=false');
  fx = fixture({ config: {} });
  assert.ok(skipped(fx, fx.repo), 'no residue config (default off)');

  fx = fixture();
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'rar-nogit-'));
  runHook(fx, { session_id: SID, cwd: plain }, plain);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  assert.strictEqual(calls(fx).length, 0, 'not a git repo');

  fx = fixture();
  const wt = path.join(fx.root, 'dispatch-wt');
  sh('git', ['worktree', 'add', '-q', '-b', 'hands/x', wt], fx.repo);
  fs.writeFileSync(path.join(wt, '.autopilot-worktree'), JSON.stringify({ schema: 2 }));
  const sub = path.join(wt, 'sub');
  fs.mkdirSync(sub);
  assert.ok(skipped(fx, sub), 'cwd inside a dispatch worktree (subdirectory)');
});

test('from a linked, marker-less worktree the sweep is pointed at the main worktree', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  const wt = path.join(fx.root, 'linked');
  sh('git', ['worktree', 'add', '-q', '-b', 'feature/y', wt], fx.repo);
  runHook(fx, { session_id: SID, cwd: wt }, wt);
  assert.ok(waitFor(() => calls(fx).length === 1));
  assert.strictEqual(calls(fx)[0][4], fs.realpathSync(fx.repo));
});

test('without a session id the sweep still runs and no advisory is written', () => {
  const fx = fixture();
  runHook(fx, { cwd: fx.repo });
  assert.ok(waitFor(() => calls(fx).length === 1));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  assert.ok(!fs.existsSync(path.join(fx.live, 'advisories')) || fs.readdirSync(path.join(fx.live, 'advisories')).length === 0);
});

test('tmp phase: the SessionStart hook\'s detached REAL sweep carries the tmp_prune receipt (aged scratch deleted, live kept)', () => {
  const fx = fixture();
  const tmpRoot = path.join(fx.root, 'tmproot');
  const xdg = path.join(fx.root, 'xdg');
  fs.mkdirSync(tmpRoot);
  fs.mkdirSync(xdg);
  const aged = new Date(Date.now() - 10 * 86400 * 1000);
  // the automatic reaper's prune is --require-dead-owner now (2026-12-22 incident rules): age
  // alone never deletes — a deletable dir needs an owner file naming a PROVABLY dead process,
  // and an ownerless aged dir is kept. Use the real process root: a just-ended child pid with
  // start_time 1 is provably gone (ENOENT, or a reused pid whose real start time differs).
  const ended = spawnSync(process.execPath, ['-e', '']);
  assert.strictEqual(ended.status, 0);
  const mk = (name, owner) => {
    const d = path.join(tmpRoot, name);
    fs.mkdirSync(d);
    if (owner) fs.writeFileSync(path.join(d, '.autopilot-owner'), JSON.stringify(owner));
    fs.utimesSync(d, aged, aged); // AFTER the owner write: writing inside the dir refreshes its mtime
    return d;
  };
  mk('dispatch-review-log-AGED', { pid: ended.pid, start_time: 1 });
  mk('dispatch-review-log-NOOWNER');
  mk('autopilot-dispatch-runs'); // live kind
  delete fx.env.AUTOPILOT_RESIDUE_AUTO_SWEEP; // the shipped sweep, not the stub
  Object.assign(fx.env, { TMPDIR: tmpRoot, XDG_RUNTIME_DIR: xdg });
  const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.strictEqual(r.status, 0);
  const resultFile = path.join(fx.common, 'autopilot-residue-auto.json');
  assert.ok(waitFor(() => fs.existsSync(resultFile) && fs.existsSync(path.join(xdg, 'autopilot-tmp-prune.stamp'))), 'sweep finished');
  const res = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.deepStrictEqual(res.tmp_prune.deleted, ['dispatch-review-log-AGED']);
  assert.ok(!fs.existsSync(path.join(tmpRoot, 'dispatch-review-log-AGED')), 'aged scratch with a dead owner gone');
  assert.ok(fs.existsSync(path.join(tmpRoot, 'dispatch-review-log-NOOWNER')), 'aged scratch WITHOUT an owner file is kept (days alone never delete)');
  assert.ok(fs.existsSync(path.join(tmpRoot, 'autopilot-dispatch-runs')), 'aged live-kind dir kept');
});

test('tmp phase: an empty process root keeps aged scratch as owner_state_unknown', () => {
  const fx = fixture();
  const tmpRoot = path.join(fx.root, 'tmproot');
  const xdg = path.join(fx.root, 'xdg');
  const procRoot = path.join(fx.root, 'proc');
  fs.mkdirSync(tmpRoot);
  fs.mkdirSync(xdg);
  fs.mkdirSync(procRoot);
  const aged = new Date(Date.now() - 10 * 86400 * 1000);
  const dir = path.join(tmpRoot, 'dispatch-review-log-AGED');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.autopilot-owner'), JSON.stringify({ pid: 12345, start_time: 123 }));
  fs.utimesSync(dir, aged, aged);
  delete fx.env.AUTOPILOT_RESIDUE_AUTO_SWEEP; // the shipped sweep, not the stub
  Object.assign(fx.env, { TMPDIR: tmpRoot, XDG_RUNTIME_DIR: xdg, AUTOPILOT_RESIDUE_PROC_ROOT: procRoot });
  const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.strictEqual(r.status, 0);
  const resultFile = path.join(fx.common, 'autopilot-residue-auto.json');
  assert.ok(waitFor(() => fs.existsSync(resultFile) && fs.existsSync(path.join(xdg, 'autopilot-tmp-prune.stamp'))), 'sweep finished');
  const res = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.deepStrictEqual(res.tmp_prune.deleted, []);
  assert.deepStrictEqual(res.tmp_prune.kept.filter((k) => k.name === 'dispatch-review-log-AGED').map((k) => k.why), ['owner_state_unknown']);
  assert.ok(fs.existsSync(dir), 'aged scratch kept when the process root cannot confirm our own pid');
});

test('wiring: hooks.json names the hook under SessionStart, hook-classes lists it', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8'));
  const cmds = hooks.hooks.SessionStart.flatMap((b) => b.hooks.map((h) => h.command));
  assert.ok(cmds.some((c) => /hooks\/residue-auto-reap\.js$/.test(c)));
  const block = hooks.hooks.SessionStart.find((b) => b.hooks.some((h) => /residue-auto-reap/.test(h.command)));
  assert.strictEqual(block.matcher, 'startup|resume|clear|compact');
  const classes = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'profiles', 'hook-classes.json'), 'utf8'));
  assert.ok(classes.hooks.some((h) => h.stem === 'residue-auto-reap'));
});

// --- injection + deduplicated needs-human fleet ticket (Fleet-Task 01MA45CWV6YNMVG0D1305XGGGF) ---
// The notice reads the PREVIOUS round's result file, so these tests write it into the fixture's git-common-dir
// directly and disable the detached sweep (stub with needs 0), keeping the assertion about stdout only.

// The last round left `needs` items; written as the sweep would have written it.
function seedResult(fx, { needs = 2, bytes = 5 * 1048576, schema = 'autopilot.residue-auto/1', ranAt = new Date().toISOString() } = {}) {
  fs.writeFileSync(path.join(fx.common, 'autopilot-residue-auto.json'),
    JSON.stringify({ schema, ran_at: ranAt, removed: [], archived: [], needs_human: [], needs_human_count: needs, needs_human_bytes: bytes }));
}

// A fake fleet binary (the seam the wrapper itself uses: FLEET_BIN). It records every argv line, answers
// `tasks --mine --json` from <root>/open-ids.txt (one task id per line) and answers `task open` with a fresh
// id. opts.listStatus makes the list call fail (hub down); opts.openStatus makes the open call fail;
// opts.listDelayMs makes the list call sleep first (a hung/slow hub — the stub only sleeps or prints fixed
// JSON, it never calls a real command and never recurses).
function fakeFleet(root, opts = {}) {
  const file = path.join(root, 'fake-fleet.js');
  fs.writeFileSync(file, `#!/usr/bin/env node
'use strict';
const fs = require('fs'); const path = require('path');
const root = ${JSON.stringify(root)};
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'fleet.log'), argv.join(' ') + '\\n');
const idsFile = path.join(root, 'open-ids.txt');
if (argv[0] === 'tasks' && argv[1] === '--mine') {
  const delay = ${JSON.stringify(Number(opts.listDelayMs) || 0)};
  if (delay > 0) {
    const until = Date.now() + delay;
    while (Date.now() < until) { /* stub sleep: the hub is hung */ }
  }
  if (${opts.listStatus ? JSON.stringify(opts.listStatus) : 'false'}) process.exit(${opts.listStatus || 1});
  let lines = [];
  try { lines = fs.readFileSync(idsFile, 'utf8').split('\\n').filter(Boolean); } catch (_e) { /* no open tasks */ }
  process.stdout.write(JSON.stringify(lines.map((id) => ({ task_id: id }))) + '\\n');
  process.exit(0);
}
if (argv[0] === 'task' && argv[1] === 'open') {
  if (${opts.openStatus ? JSON.stringify(opts.openStatus) : 'false'}) process.exit(${opts.openStatus || 1});
  const seq = fs.existsSync(path.join(root, 'seq')) ? Number(fs.readFileSync(path.join(root, 'seq'), 'utf8')) : 0;
  fs.writeFileSync(path.join(root, 'seq'), String(seq + 1));
  process.stdout.write('opened task 01MA45CWV6YNMVG0D1305XGGGF' + '\\n');
  process.exit(0);
}
process.exit(0);
`);
  fs.chmodSync(file, 0o755);
  return file;
}

function fleetCalls(fx) {
  const file = path.join(fx.root, fx.fleetLog || 'fleet.log');
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch (_e) { return []; }
}

// claimTicket creates TICKET_STATE_NAME empty (O_EXCL) before the fleet open is logged; wait until
// writeTicketState has replaced that claim with JSON so the parse below is not racing the child.
function ticketStateReady(fx) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(fx.common, LIB.TICKET_STATE_NAME), 'utf8'));
    return !!(s && typeof s.task_id === 'string');
  } catch (_e) { return false; }
}

const opensOf = (fx) => fleetCalls(fx).filter((c) => c.startsWith('task open'));

test('injection: no needs_human result (file absent, zero count, wrong schema) injects nothing', () => {
  const none = fixture({ sweep: { needs: 0 } });
  const r0 = runHook(none, { hook_event_name: 'SessionStart', session_id: SID, cwd: none.repo });
  assert.strictEqual(r0.status, 0);
  assert.strictEqual(r0.stdout, '', 'no result file at hook time: no injection');

  const zero = fixture({ sweep: { needs: 0 } });
  seedResult(zero, { needs: 0 });
  const r1 = runHook(zero, { hook_event_name: 'SessionStart', session_id: SID, cwd: zero.repo });
  assert.strictEqual(r1.status, 0);
  assert.strictEqual(r1.stdout, '', 'needs_human_count = 0: no injection');

  const wrongSchema = fixture({ sweep: { needs: 2 } });
  seedResult(wrongSchema, { schema: 'autopilot.residue-auto/0', needs: 2 });
  const r2 = runHook(wrongSchema, { hook_event_name: 'SessionStart', session_id: SID, cwd: wrongSchema.repo });
  assert.strictEqual(r2.status, 0);
  assert.strictEqual(r2.stdout, '', 'a foreign schema never injects');
});

test('injection: needs_human_count > 0 injects ONE SessionStart line naming repo, count, scan command and skill', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  seedResult(fx, { needs: 3, bytes: 5 * 1048576 });
  const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.strictEqual(r.status, 0);
  const lines = r.stdout.split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 1, 'at most ONE injected line');
  const j = JSON.parse(lines[0]);
  assert.strictEqual(j.hookSpecificOutput.hookEventName, 'SessionStart');
  const text = j.hookSpecificOutput.additionalContext;
  assert.match(text, /repo-hygiene/);
  assert.match(text, /\b3 worktree\/branch leftover/);
  assert.ok(text.includes(fs.realpathSync(fx.repo)), `the repo path is named: ${text}`);
  assert.ok(text.includes('node scripts/repo-residue-sweep.js scan --repo'), 'the remediation scan command is named');
  assert.match(text, /repo-hygiene skill/);
});

test('ticket: one fleet ticket per repo, deduplicated — a still-open ticket is never re-opened', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  seedResult(fx, { needs: 2 });
  const fleet = fakeFleet(fx.root);
  fx.env.FLEET_BIN = fleet;
  const r1 = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.strictEqual(r1.status, 0);
  // the ticket work happens in the DETACHED child now (must-fix 1): wait for it instead of reading
  // fleet.log the instant the hook returns
  assert.ok(waitFor(() => opensOf(fx).length === 1, 15000), `first session with leftovers opens ONE ticket (opens: ${opensOf(fx).length})`);
  assert.ok(waitFor(() => ticketStateReady(fx), 5000), 'ticket marker JSON is written after the open');
  const opens1 = fleetCalls(fx).filter((c) => c.startsWith('task open'));
  const state1 = JSON.parse(fs.readFileSync(path.join(fx.common, LIB.TICKET_STATE_NAME), 'utf8'));
  assert.strictEqual(state1.task_id, '01MA45CWV6YNMVG0D1305XGGGF');
  assert.strictEqual(state1.repo, fs.realpathSync(fx.repo));
  assert.match(opens1[0], /--kind ops/);
  // second session: the marker names the ticket and the fake hub still lists it open -> no second open
  fs.writeFileSync(path.join(fx.root, 'open-ids.txt'), '01MA45CWV6YNMVG0D1305XGGGF\n');
  const r2 = runHook(fx, { hook_event_name: 'SessionStart', session_id: 'sess-2', cwd: fx.repo });
  assert.strictEqual(r2.status, 0);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); // let the second child finish
  assert.strictEqual(fleetCalls(fx).filter((c) => c.startsWith('task open')).length, 1, 'deduped: the open ticket is not re-opened');
  // the ticket is closed on the hub: a NEW round's leftovers may open a fresh one
  fs.writeFileSync(path.join(fx.root, 'open-ids.txt'), '');
  seedResult(fx, { needs: 4 });
  const r3 = runHook(fx, { hook_event_name: 'SessionStart', session_id: 'sess-3', cwd: fx.repo });
  assert.strictEqual(r3.status, 0);
  assert.ok(waitFor(() => opensOf(fx).length === 2, 15000), `a closed ticket does not block the next round (opens: ${opensOf(fx).length})`);
});

test('ticket: AUTOPILOT_RESIDUE_REAP_TICKET=0 keeps the injection, opens no ticket', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  seedResult(fx, { needs: 2 });
  fx.env.AUTOPILOT_RESIDUE_REAP_TICKET = '0';
  const fleet = fakeFleet(fx.root);
  fx.env.FLEET_BIN = fleet;
  const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /repo-hygiene/, 'the injection stays');
  assert.deepStrictEqual(fleetCalls(fx), [], 'no fleet call at all');
  assert.strictEqual(fs.existsSync(path.join(fx.common, LIB.TICKET_STATE_NAME)), false, 'no marker written');
});

test('ticket: a failing or missing fleet is silent — the hook still exits 0 with the injection', () => {
  // hub down: the list call fails; the open call answers with a ticket id (the hook does not fail on it)
  const down = fixture({ sweep: { needs: 0 } });
  seedResult(down, { needs: 2 });
  down.env.FLEET_BIN = fakeFleet(down.root, { listStatus: 1 });
  const r1 = runHook(down, { hook_event_name: 'SessionStart', session_id: SID, cwd: down.repo });
  assert.strictEqual(r1.status, 0);
  assert.match(r1.stdout, /repo-hygiene/, 'the injection survives a fleet failure');

  // fleet binary missing: the spawn fails with ENOENT
  const missing = fixture({ sweep: { needs: 0 } });
  seedResult(missing, { needs: 1 });
  missing.env.FLEET_BIN = path.join(missing.root, 'no-such-fleet');
  const r2 = runHook(missing, { hook_event_name: 'SessionStart', session_id: SID, cwd: missing.repo });
  assert.strictEqual(r2.status, 0);
  assert.match(r2.stdout, /repo-hygiene/);
});

test('NEG: the injection mutant (notice call removed) leaves stdout empty while the real hook injects', () => {
  // The mutant lives in hooks/ so its relative requires resolve; the test is red when the real hook
  // stops injecting (mutant stdout must stay empty AND the real stdout must carry the line).
  const mutant = path.join(__dirname, `.rar-mutant-${process.pid}.js`);
  const src = fs.readFileSync(HOOK, 'utf8');
  const needle = '  try {\n    needsHumanNotice(facts);';
  assert.ok(src.includes(needle), 'the mutant anchor exists in the hook');
  fs.writeFileSync(mutant, src.replace(needle, '  try {\n    /* mutant: needsHumanNotice removed */ if (false) needsHumanNotice(facts);'));
  try {
    const fx = fixture({ sweep: { needs: 0 } });
    seedResult(fx, { needs: 2 });
    fx.env.AUTOPILOT_RESIDUE_REAP_TICKET = '0'; // stdout only: no fleet in this probe
    const real = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
    const mut = spawnSync(process.execPath, [mutant], { input: JSON.stringify({ cwd: fx.repo }), encoding: 'utf8', env: fx.env, cwd: fx.repo, timeout: 30000 });
    assert.strictEqual(real.status, 0, real.stderr);
    assert.strictEqual(mut.status, 0, mut.stderr);
    assert.strictEqual(mut.stdout, '', 'the mutant (injection removed) injects nothing');
    assert.match(real.stdout, /repo-hygiene/, 'the real hook injects the line — remove it and this test goes red');
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// --- must-fix round 3 (Fleet-Task 01MA45CWV6YNMVG0D1305XGGGF): SessionStart never waits on fleet; no duplicate opens ---

// (a) A hung fleet command (the stub sleeps) must NOT slow the SessionStart hook: it injects and returns
// inside 1 s while the detached ticket child chokes on the hub for as long as the stub makes it.
test('ticket: a hung fleet never blocks SessionStart — the hook injects and returns inside 1 s (must-fix 1)', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  seedResult(fx, { needs: 2 });
  fx.env.FLEET_BIN = fakeFleet(fx.root, { listDelayMs: 5000 }); // the stub only sleeps; no real command, no recursion
  const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.strictEqual(r.status, 0);
  assert.ok(r.ms < 1000, `hook took ${r.ms} ms while the fleet stub sleeps 5 s`);
  assert.match(r.stdout, /repo-hygiene/, 'the injection went out from the hook itself');
  // the detached child still gets its turn at the (hung) fleet: eventually the open happens, off the hook's budget
  assert.ok(waitFor(() => opensOf(fx).length === 1, 15000), 'the detached child opened the ticket after the hub answered');
  assert.ok(waitFor(() => fs.existsSync(path.join(fx.common, LIB.TICKET_STATE_NAME)), 2000), 'the marker was written by the child');
});

// (b) ticketStillOpen returning null (unknown: hub timeout, non-zero exit, non-array JSON) must NOT be
// treated as "closed": a recorded ticket stands, no new one is opened.
test('ticket: an unknown open-state (null) never opens a second ticket — only an explicit false does (must-fix 2)', () => {
  const common = fs.mkdtempSync(path.join(os.tmpdir(), 'rar-unknown-'));
  try {
    const repo = '/x/repo';
    const taskId = '01MA45CWV6YNMVG0D1305XGGGF';
    fs.writeFileSync(path.join(common, LIB.TICKET_STATE_NAME), JSON.stringify({ repo, task_id: taskId, opened_at: new Date().toISOString() }) + '\n');

    // unit level: the list stub prints NON-JSON -> listOpenTasks null -> ticketStillOpen null
    const nullBin = path.join(common, 'null-fleet.js');
    fs.writeFileSync(nullBin, "#!/usr/bin/env node\nprocess.stdout.write('not json at all\\n');\n");
    fs.chmodSync(nullBin, 0o755);
    assert.strictEqual(LIB.ticketStillOpen({ taskId, fleetBin: nullBin, nodeBin: process.execPath }), null, 'non-array JSON is unknown');
    assert.strictEqual(LIB.listOpenTasks({ fleetBin: nullBin, nodeBin: process.execPath }), null);
    // a non-zero exit is unknown too, and so is a timeout (the stub sleeps past the 3 s cap — skipped when
    // the machine is slow enough that the cap itself would fire on a clean answer; the exit-status case
    // above already pins the null contract)
    const failBin = path.join(common, 'fail-fleet.js');
    fs.writeFileSync(failBin, "#!/usr/bin/env node\nprocess.exit(1);\n");
    fs.chmodSync(failBin, 0o755);
    assert.strictEqual(LIB.ticketStillOpen({ taskId, fleetBin: failBin, nodeBin: process.execPath }), null, 'non-zero exit is unknown');

    // integration level: the hook (via its detached child) sees the recorded ticket, the hub answers with
    // garbage, and NO second ticket is opened — the marker stands untouched. The stubs log into the
    // fixture's own root so fleetCalls/opensOf see them.
    const fx = fixture({ sweep: { needs: 0 } });
    seedResult(fx, { needs: 3 });
    const junk = path.join(fx.root, 'junk-fleet.js');
    fs.writeFileSync(junk, `#!/usr/bin/env node
'use strict';
const fs = require('fs'); const path = require('path');
const root = ${JSON.stringify(fx.root)};
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'fleet.log'), argv.join(' ') + '\\n');
if (argv[0] === 'tasks') { process.stdout.write('garbage not json\\n'); process.exit(0); }
if (argv[0] === 'task' && argv[1] === 'open') { process.stdout.write('opened task 01MA45CWV6YNMVG0D1305XGGGF\\n'); process.exit(0); }
process.exit(0);
`);
    fs.chmodSync(junk, 0o755);
    fx.env.FLEET_BIN = junk;
    // first session: no marker yet, the list answer is garbage (unknown) — the claim is taken and the
    // ticket opens (the open call answers with an id regardless of the list)
    const r1 = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
    assert.strictEqual(r1.status, 0);
    assert.ok(waitFor(() => opensOf(fx).length === 1, 15000), 'the first session opens the ticket');
    assert.ok(waitFor(() => ticketStateReady(fx), 5000), 'ticket marker JSON is written after the open');
    const state = JSON.parse(fs.readFileSync(path.join(fx.common, LIB.TICKET_STATE_NAME), 'utf8'));
    assert.strictEqual(state.task_id, '01MA45CWV6YNMVG0D1305XGGGF');
    // second session: the list call answers garbage (unknown). The old code treated null as falsy ->
    // "closed" -> opened a SECOND ticket; the fix keeps the marker. The count must stay 1.
    const r2 = runHook(fx, { hook_event_name: 'SessionStart', session_id: 'sess-2', cwd: fx.repo });
    assert.strictEqual(r2.status, 0);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    assert.strictEqual(opensOf(fx).length, 1, `unknown open-state must not open a second ticket (opens: ${opensOf(fx).length})`);
    // and the explicit-false path still reopens: a clean list WITHOUT the recorded id is a definite close
    const closeBin = path.join(fx.root, 'close-fleet.js');
    fs.writeFileSync(closeBin, `#!/usr/bin/env node
'use strict';
const fs = require('fs'); const path = require('path');
const root = ${JSON.stringify(fx.root)};
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'fleet.log'), argv.join(' ') + '\\n');
if (argv[0] === 'tasks') { process.stdout.write('[]\\n'); process.exit(0); }
if (argv[0] === 'task' && argv[1] === 'open') { process.stdout.write('opened task 01MA45CWV6YNMVG0D1305XGGGF\\n'); process.exit(0); }
process.exit(0);
`);
    fs.chmodSync(closeBin, 0o755);
    fx.env.FLEET_BIN = closeBin;
    seedResult(fx, { needs: 4 });
    const r3 = runHook(fx, { hook_event_name: 'SessionStart', session_id: 'sess-3', cwd: fx.repo });
    assert.strictEqual(r3.status, 0);
    assert.ok(waitFor(() => opensOf(fx).length === 2, 15000), 'an explicit false (clean list without the id) DOES reopen');
  } finally {
    fs.rmSync(common, { recursive: true, force: true });
  }
});

// (c) Two concurrent SessionStart hooks (two children racing for the same repo) open exactly ONE ticket:
// the O_EXCL claim file makes the loser skip silently.
// ASYNC on purpose: the synchronous waitFor/Atomics pattern blocks the event loop, so the spawned hooks'
// exit events (and with them the detached grandchildren's fleet.log writes) are not observed until the
// test returns — the race below needs the loop free to see one open. All three streams stay piped and
// drained: with stdio 'ignore' on stderr the child handle's .stderr is null under node:test and the
// handle is unusable.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForAsync(pred, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(50);
  }
  return pred();
}

// Fire one hook process, drain its streams, resolve with its exit code.
function fireHook(fx, hookFile, sessionId) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ hook_event_name: 'SessionStart', session_id: sessionId, cwd: fx.repo });
    const h = spawn(process.execPath, [hookFile], { env: fx.env, cwd: fx.repo, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 });
    h.stdout.on('data', () => { /* drained */ });
    h.stderr.on('data', () => { /* drained */ });
    h.stdin.end(payload);
    h.on('exit', (code) => resolve(code));
    h.on('error', () => resolve(null));
  });
}

test('ticket: two concurrent SessionStarts open exactly ONE ticket — the O_EXCL claim serialises them (must-fix 2)', async () => {
  const fx = fixture({ sweep: { needs: 0 } });
  seedResult(fx, { needs: 2 });
  fx.env.FLEET_BIN = fakeFleet(fx.root);
  // fire two hook processes at the same repo at the same moment (both read the same result file, both
  // spawn a detached ticket child; only one may win the claim)
  const codes = await Promise.all([fireHook(fx, HOOK, SID), fireHook(fx, HOOK, 'sess-2')]);
  assert.deepStrictEqual(codes, [0, 0], 'both hooks exited 0');
  // one of them opens the ticket; the loser skips silently
  assert.ok(await waitForAsync(() => opensOf(fx).length === 1), `one open expected, got ${opensOf(fx).length}`);
  await sleep(3000); // give the loser every chance to double-open
  assert.strictEqual(opensOf(fx).length, 1, `exactly one open across two concurrent sessions (opens: ${opensOf(fx).length})`);
  const state = JSON.parse(fs.readFileSync(path.join(fx.common, LIB.TICKET_STATE_NAME), 'utf8'));
  assert.strictEqual(state.task_id, '01MA45CWV6YNMVG0D1305XGGGF');
  assert.strictEqual(state.repo, fs.realpathSync(fx.repo));
});

// NEG for (c): without the O_EXCL claim (mutant: claimTicket always true) two concurrent openers BOTH
// open — the mutant must be red where the real hook is green. The mutant lives in hooks/ so its relative
// requires resolve.
test('NEG: the claim mutant (O_EXCL removed) double-opens while the real hook opens once', async () => {
  const mutant = path.join(__dirname, `.rar-mutant-claim-${process.pid}.js`);
  const mutantLib = path.join(__dirname, `.rar-mutant-lib-${process.pid}.js`);
  const src = fs.readFileSync(HOOK, 'utf8');
  const libSrc = fs.readFileSync(path.join(__dirname, 'residue-auto-reap-lib.js'), 'utf8');
  assert.ok(src.includes("require('./residue-auto-reap-lib.js')"), 'the hook requires the lib');
  fs.writeFileSync(mutant, src.replace("require('./residue-auto-reap-lib.js')", `require(${JSON.stringify(mutantLib)})`));
  // mutant lib: claimTicket always returns true (the O_EXCL create is bypassed) — the pre-fix behaviour
  fs.writeFileSync(mutantLib, libSrc.replace(
    'function claimTicket(common) {\n  try {',
    'function claimTicket(common) {\n  if (true) return true; // mutant: no O_EXCL claim\n  try {'));
  assert.ok(libSrc.includes('function claimTicket(common) {'), 'the mutant anchor exists in the lib');
  try {
    const runOne = async (hookFile) => {
      const fx = fixture({ sweep: { needs: 0 } });
      seedResult(fx, { needs: 2 });
      fx.env.FLEET_BIN = fakeFleet(fx.root);
      const codes = await Promise.all([fireHook(fx, hookFile, SID), fireHook(fx, hookFile, 'sess-2')]);
      assert.deepStrictEqual(codes, [0, 0], 'both hooks exited 0');
      assert.ok(await waitForAsync(() => opensOf(fx).length >= 1, 15000), 'the mutant family also reaches the fleet');
      await sleep(3000);
      return opensOf(fx).length;
    };
    const realOpens = await runOne(HOOK);
    const mutantOpens = await runOne(mutant);
    assert.strictEqual(realOpens, 1, 'the real hook opens exactly once');
    assert.strictEqual(mutantOpens, 2, 'the mutant (no O_EXCL claim) double-opens — remove the claim and this test goes red');
  } finally {
    fs.rmSync(mutant, { force: true });
    fs.rmSync(mutantLib, { force: true });
  }
});

// NEG for (a): the synchronous mutant (the hook calls openNeedsHumanTicket inline, the pre-fix behaviour)
// blocks on the hung fleet stub — its wall time must exceed 1 s where the real hook stays under it.
test('NEG: the inline-fleet mutant (ticket call put back in-process) blocks while the real hook stays fast', () => {
  const mutant = path.join(__dirname, `.rar-mutant-sync-${process.pid}.js`);
  const src = fs.readFileSync(HOOK, 'utf8');
  const needle = '    spawnTicketChild({ repo, common: facts.common, count: result.needs_human_count });';
  assert.ok(src.includes(needle), 'the mutant anchor exists in the hook');
  // mutant: call the lib synchronously in the hook process (must-fix 1 reverted); stdout write stays
  fs.writeFileSync(mutant, src.replace(needle, '    lib.openNeedsHumanTicket({ repo, common: facts.common, count: result.needs_human_count });'));
  try {
    const fx = fixture({ sweep: { needs: 0 } });
    seedResult(fx, { needs: 2 });
    fx.env.FLEET_BIN = fakeFleet(fx.root, { listDelayMs: 4000 }); // the stub sleeps 4 s; the mutant pays it inline
    // Pre-seed a RECORDED, still-open ticket so the inline mutant's first fleet call is the list —
    // which hits the 4 s-delayed stub (its spawnSync cap is 3 s, so the mutant blocks >= 3 s). Without
    // a matching state the mutant would skip the list (state gate) and go straight to an instant open.
    fs.writeFileSync(path.join(fx.common, LIB.TICKET_STATE_NAME),
      JSON.stringify({ repo: fs.realpathSync(fx.repo), task_id: '01MA45CWV6YNMVG0D1305XGGGF', opened_at: new Date().toISOString() }) + '\n');
    const t0 = process.hrtime.bigint();
    const mut = spawnSync(process.execPath, [mutant], { input: JSON.stringify({ cwd: fx.repo }), encoding: 'utf8', env: fx.env, cwd: fx.repo, timeout: 30000 });
    const mutMs = Number(process.hrtime.bigint() - t0) / 1e6;
    fs.rmSync(path.join(fx.common, LIB.TICKET_STATE_NAME), { force: true }); // the real hook below starts clean
    seedResult(fx, { needs: 2 });
    const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
    assert.strictEqual(mut.status, 0, mut.stderr);
    assert.ok(mutMs > 1000, `the inline mutant blocked ${mutMs} ms on the hung fleet — put it back inline and this test goes red`);
    assert.ok(r.ms < 1000, `the real hook stayed fast (${r.ms} ms)`);
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

test('ticket: default fixture invokes the fake fleet (argv log has at least one line)', () => {
  const fx = fixture({ sweep: { needs: 0 } });
  seedResult(fx, { needs: 2 });
  const r = runHook(fx, { hook_event_name: 'SessionStart', session_id: SID, cwd: fx.repo });
  assert.strictEqual(r.status, 0);
  assert.ok(waitFor(() => fleetCalls(fx).length >= 1, 15000),
    `default fixture must call the fake fleet (argv lines: ${fleetCalls(fx).length})`);
});
