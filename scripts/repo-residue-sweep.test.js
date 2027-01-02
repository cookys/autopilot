// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');

require('./lib/test-git-env');

// The sandbox ships an ambient EMPTY GIT_ALLOW_PROTOCOL, which makes git refuse every transport
// before any protocol.*.allow config is read (hooks/tests/lib.sh unsets the same injected set for
// the bash suites). Every fixture remote in this file is a local bare repo, so allow exactly the
// file scheme for every child git, including the sweep subprocesses under test.
process.env.GIT_ALLOW_PROTOCOL = 'file';

// The removal record prefers $XDG_RUNTIME_DIR over $HOME/.autopilot (scripts/lib/worktree-removal-log.js).
// An ambient host value would send every child's record into the live runtime dir (residued8-1224:
// thousands of test rows landed there) and would silently un-break the unwritable-record case below.
// Strip it once: every spawn in this file spreads process.env, and the assertions read the record
// under the sandbox HOME — the documented fallback. The sentinel below is a runtime dir the suite
// builds and seeds itself; the caller's own XDG_RUNTIME_DIR is never read or asserted on, so the
// file passes whether the caller's variable is set or unset (residued9-1224).
// residued11-1224: the strip is a named helper so the isolated case below can carry the sentinel
// in its child env and still pass through the SAME strip — removing the strip must turn that
// case red (the record leaks into the sentinel), which an env that never carried it cannot show.
function stripRuntimeDir(env) {
  delete env.XDG_RUNTIME_DIR;
  return env;
}
stripRuntimeDir(process.env);

const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SWEEP = path.join(__dirname, 'repo-residue-sweep.js');
const orphanDirs = require('./lib/orphan-worktree-dirs');

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return (result.stdout || '').trim();
}

function writeConfig(dir, residue) {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, `${JSON.stringify({ residue })}\n`);
  return file;
}

function makeRepo(root, branch = 'side') {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', branch]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  return repo;
}

function addWorktree(repo, root, branch) {
  const wt = path.join(root, `wt-${branch.replace(/[^A-Za-z0-9._-]/g, '-')}`);
  git(repo, ['worktree', 'add', '-q', '-b', branch, wt, 'HEAD']);
  return wt;
}

function fakeFleet(dir, stdout, status = 0) {
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(stdout)}\nexit ${status}\n`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

// The shared deletion rule compares a foreign process's mountinfo with this
// process's own before it excludes that process, and a fake proc root has to
// carry both. A byte copy of the real own table is "identical", so the mount
// check passes and the rest of the rule (private ancestor, root query) decides
// without depending on which processes this host happens to run.
function copyOwnMountinfo(pidDir) {
  fs.mkdirSync(pidDir, { recursive: true });
  fs.writeFileSync(path.join(pidDir, 'mountinfo'), fs.readFileSync('/proc/self/mountinfo'));
}

// A readable process also has stat, cmdline, exe, fd/ and maps; without them
// the rule treats the fake process as unreadable (-> needs_root_query), which
// is the host-dependent outcome these fixtures must not rely on. cwd stays
// whatever the test set, so a test that wants an unreadable cwd still gets one.
function completeFakePid(pidDir) {
  const put = (name, body) => { const f = path.join(pidDir, name); if (!fs.existsSync(f)) fs.writeFileSync(f, body); };
  put('stat', '123 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n');
  put('cmdline', 'node\0fake\0');
  put('maps', '');
  fs.mkdirSync(path.join(pidDir, 'fd'), { recursive: true });
  // Same namespace as this process: the fake proc root identifies a namespace by
  // the ns directory itself, so every fake pid's ns is the one self/ns directory.
  const selfNs = path.join(path.dirname(pidDir), 'self', 'ns');
  fs.mkdirSync(selfNs, { recursive: true });
  const pidNs = path.join(pidDir, 'ns');
  try { fs.lstatSync(pidNs); } catch { fs.symlinkSync(selfNs, pidNs); }
  const exe = path.join(pidDir, 'exe');
  try { fs.lstatSync(exe); } catch { fs.symlinkSync('/bin/true', exe); }
}

// The other-account mount leg stays unknown when this process's own mountinfo
// has two overlapping rows on the target's device (a sandbox tmpdir bind-mounted
// over its parent is exactly that alias shape). A single-row mountinfo — the
// longest mount point that covers `dir` — removes the host topology from the
// verdict: the fake pid carries the same row verbatim, and a row copied
// verbatim from the own table never blocks.
function singleMountinfoCovering(dir) {
  const rows = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean);
  const covering = rows.filter((line) => {
    const mp = line.split(' ')[4];
    return mp === '/' || dir === mp || dir.startsWith(`${mp}/`);
  });
  const best = covering.sort((a, b) => b.split(' ')[4].length - a.split(' ')[4].length)[0];
  return best ? `${best}\n` : `${fs.readFileSync('/proc/self/mountinfo')}`;
}

function fakeProc(dir) {
  const proc = path.join(dir, 'proc');
  const pid = path.join(proc, '1');
  fs.mkdirSync(pid, { recursive: true });
  copyOwnMountinfo(path.join(proc, 'self'));
  copyOwnMountinfo(pid);
  completeFakePid(pid);
  const uid = process.getuid();
  fs.writeFileSync(path.join(pid, 'status'), `Name:\tfake\nState:\tS (sleeping)\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  try { fs.unlinkSync(path.join(pid, 'cwd')); } catch { /* absent */ }
  fs.symlinkSync('/', path.join(pid, 'cwd'));
  return proc;
}

function runReap(repo, args, configFile) {
  const home = path.join(path.dirname(configFile), 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: home, // sandbox HOME: the removal record must land here, never in live ~/.autopilot
    AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
    AUTOPILOT_CONFIG_FILE: configFile,
    AUTOPILOT_FLEET_BIN: fakeFleet(path.dirname(configFile), '{"members":[],"hosts":[]}'),
    AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(path.dirname(configFile)),
  };
  delete env.AUTOPILOT_RESIDUE_DELETE_BRANCHES;
  const result = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', ...args], {
    encoding: 'utf8',
    env,
  });
  return result;
}

function branchExists(repo, branch) {
  const result = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8' });
  return result.status === 0;
}

test('recent clean integrated worktree is classified as reapable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-recent-integrated-'));
  try {
    const repo = makeRepo(root, 'develop');
    const wt = addWorktree(repo, root, 'hetero/lane/recent');
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json'], {
      encoding: 'utf8', env: { ...process.env, AUTOPILOT_RESIDUE_RECENT_HOURS: '24', AUTOPILOT_CONFIG_FILE: writeConfig(root, {}) },
    });
    assert.equal(run.status, 0, run.stderr);
    const row = JSON.parse(run.stdout).worktrees.find((item) => item.path === wt);
    assert.equal(row.class, 'clean-integrated');
    assert.equal(row.integrated, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('superseded predecessor is kept (listed only) after successor merges', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-superseded-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q']);
    git(repo, ['remote', 'add', 'origin', remote]);
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n.autopilot-worktree\n.autopilot-worktree.lock\n');
    const base = git(repo, ['rev-parse', 'HEAD']);
    const wt = addWorktree(repo, root, 'lane/old');
    fs.writeFileSync(path.join(wt, 'old.txt'), 'old\n');
    git(wt, ['add', 'old.txt']);
    git(wt, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'old']);
    const old = git(wt, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(wt, '.autopilot-worktree'), `created_at=${Math.floor(Date.now() / 1000)}\nbranch=lane/old\nbase_sha=${base}\nrun_id=old\nroot_run_id=old\nloop_id=old\nschema=2\nsuperseded_by=lane/new\n`);
    git(repo, ['checkout', '-q', '-b', 'lane/new']);
    fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
    git(repo, ['add', 'new.txt']);
    git(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'new']);
    git(repo, ['checkout', '-q', 'develop']);
    const cfg = writeConfig(root, {});
    const before = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
    assert.equal(before.status, 0, before.stderr);
    assert.equal(fs.existsSync(wt), true);
    git(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'merge', '-q', '--no-ff', 'lane/new', '-m', 'merge']);
    // The successor counts as landed only once the REMOTE mainline has it (shared rule).
    git(repo, ['push', '-q', 'origin', 'develop:refs/heads/develop']);
    const after = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
    assert.equal(after.status, 0, after.stderr);
    // residuec1-1224 #5: superseded-but-unmerged worktrees are listed only.
    assert.equal(fs.existsSync(wt), true, after.stdout);
    assert.equal(fs.readFileSync(path.join(wt, 'old.txt'), 'utf8'), 'old\n');
    assert.match(after.stdout, /superseded commits not on remote mainline/);
    assert.equal(branchExists(repo, 'lane/old'), true);
    assert.equal(git(repo, ['rev-parse', '--verify', `${old}^{commit}`]), old, 'commit still reachable');
    assert.equal(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/archive/']), '', 'no archive refs are created any more');
    assert.equal(git(remote, ['for-each-ref', '--format=%(refname)', 'refs/heads/archive/']), '');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function makeSupersededFixture(root) {
  const repo = makeRepo(root, 'develop');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(remote);
  git(remote, ['init', '--bare', '-q']);
  git(repo, ['remote', 'add', 'origin', remote]);
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n.autopilot-worktree\n.autopilot-worktree.lock\n');
  const base = git(repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(repo, root, 'lane/old');
  fs.writeFileSync(path.join(wt, 'old.txt'), 'old\n');
  git(wt, ['add', 'old.txt']);
  git(wt, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'old']);
  const old = git(wt, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(wt, '.autopilot-worktree'), `created_at=${Math.floor(Date.now() / 1000)}\nbranch=lane/old\nbase_sha=${base}\nrun_id=old\nroot_run_id=old\nloop_id=old\nschema=2\nsuperseded_by=lane/new\n`);
  git(repo, ['checkout', '-q', '-b', 'lane/new']);
  fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
  git(repo, ['add', 'new.txt']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'new']);
  git(repo, ['checkout', '-q', 'develop']);
  const cfg = writeConfig(root, {});
  const before = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
  assert.equal(before.status, 0, before.stderr);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'merge', '-q', '--no-ff', 'lane/new', '-m', 'merge']);
  // The successor counts as landed only once the REMOTE mainline has it (shared rule).
  git(repo, ['push', '-q', 'origin', 'develop:refs/heads/develop']);
  return { repo, remote, wt, base, old, cfg };
}

test('superseded worktree is kept when the same ref already points at the old commit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-archive-same-'));
  try {
    const { repo, wt, old, cfg } = makeSupersededFixture(root);
    const ref = `refs/archive/${new Date().toISOString().slice(0, 10)}/lane/old`;
    git(repo, ['update-ref', ref, old]);
    const after = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
    assert.equal(after.status, 0, after.stderr);
    // residuec1-1224 #5: no archive, no removal — the worktree and the ref stay as they are.
    assert.equal(fs.existsSync(wt), true, after.stdout);
    assert.equal(fs.readFileSync(path.join(wt, 'old.txt'), 'utf8'), 'old\n');
    assert.equal(git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]), old);
    assert.equal(git(repo, ['rev-parse', '--verify', `${old}^{commit}`]), old, 'commit still reachable');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('superseded worktree keep leaves an existing different ref untouched and the old commit reachable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-archive-diff-'));
  try {
    const { repo, wt, base, old, cfg } = makeSupersededFixture(root);
    const ref = `refs/archive/${new Date().toISOString().slice(0, 10)}/lane/old`;
    git(repo, ['update-ref', ref, base]);
    const after = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
    assert.equal(after.status, 0, after.stderr);
    assert.equal(fs.existsSync(wt), true, after.stdout);
    assert.equal(git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]), base, 'the existing ref is untouched');
    const rows = git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/archive/']).split('\n').filter(Boolean);
    assert.equal(rows.length, 1, rows.join('\n'));
    assert.equal(rows[0].split(' ')[1], base, 'no secondary ref is created any more');
    assert.equal(git(repo, ['rev-parse', '--verify', `${old}^{commit}`]), old, 'commit still reachable');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('superseded worktree is kept with a keep reason and no remote archive ref', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-archive-fail-'));
  try {
    const { repo, remote, wt, old, cfg } = makeSupersededFixture(root);
    const after = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
    assert.equal(after.status, 0, after.stderr);
    assert.equal(fs.existsSync(wt), true, after.stdout);
    assert.match(after.stdout, /superseded commits not on remote mainline/);
    assert.equal(git(remote, ['for-each-ref', '--format=%(refname)', 'refs/heads/archive/']), '');
    assert.equal(git(repo, ['rev-parse', '--verify', `${old}^{commit}`]), old, 'commit still reachable');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('manual reap writes decision before delete and exactly one result, and refuses when the record is unwritable (autoreapc1222 item 5)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-manual-log-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const configFile = writeConfig(root, {});
  const logFile = path.join(home, '.autopilot', 'autopilot', 'worktree-removals.jsonl');
  try {
    const repo = makeRepo(root);
    const remote = path.join(root, 'manual-remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    git(repo, ['fetch', '-q', 'origin']);
    const wt = addWorktree(repo, root, 'lane/manual-log');
    const run = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--worktree', wt], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: home, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile,
        AUTOPILOT_FLEET_BIN: fakeFleet(root, '{"members":[],"hosts":[]}'), AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
      },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(wt), false);
    const rows = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const dec = rows.filter((r) => r.path === wt && r.phase === 'decision' && r.outcome === 'pending' && r.decision === 'remove');
    const res = rows.filter((r) => r.path === wt && r.phase === 'result' && r.outcome === 'removed');
    assert.equal(dec.length, 1, `exactly one manual decision row: ${JSON.stringify(rows)}`);
    assert.equal(res.length, 1, `exactly one manual result row: ${JSON.stringify(rows)}`);
    assert.ok(rows.indexOf(res[0]) > rows.indexOf(dec[0]), 'the result row follows the decision row');
    assert.ok(Number.isInteger(dec[0].runner.pid) && dec[0].program.script.endsWith('repo-residue-sweep.js'), 'decision carries runner + program');
    for (const [tag, row] of [['decision', dec[0]], ['result', res[0]]]) {
      assert.ok(Number.isInteger(row.runner.pid), `${tag} runner.pid non-null: ${JSON.stringify(row.runner)}`);
      assert.ok(typeof row.program.script === 'string' && row.program.script.endsWith('repo-residue-sweep.js'), `${tag} program.script non-null: ${JSON.stringify(row.program)}`);
      assert.ok(row.mainline, `${tag} mainline non-null: ${JSON.stringify(row.mainline)}`);
      assert.ok(row.mainline_sha, `${tag} mainline_sha non-null: ${JSON.stringify(row.mainline_sha)}`);
      assert.ok(row.basis, `${tag} basis non-null: ${JSON.stringify(row.basis)}`);
      assert.ok(row.tip, `${tag} tip non-null: ${JSON.stringify(row.tip)}`);
    }
    assert.equal(dec[0].basis, 'clean_integrated');
    assert.equal(res[0].basis, 'clean_integrated');
    // Unwritable record (log path is a directory): no delete, kept with removal_log_write_failed.
    const wt2 = addWorktree(repo, root, 'lane/manual-log2');
    fs.rmSync(logFile, { force: true });
    fs.mkdirSync(logFile, { recursive: true });
    const run2 = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--worktree', wt2], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: home, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile,
        AUTOPILOT_FLEET_BIN: fakeFleet(root, '{"members":[],"hosts":[]}'), AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
      },
    });
    assert.equal(run2.status, 1, run2.stderr); // a kept clean-integrated worktree is a reap leftover (exit 1), not a crash
    assert.equal(fs.existsSync(wt2), true, 'an unwritable removal record keeps the worktree');
    assert.ok(JSON.parse(run2.stdout).actions.worktrees_kept.some((k) => k.path === wt2 && k.why === 'removal_log_write_failed'), JSON.stringify(JSON.parse(run2.stdout).actions.worktrees_kept));
    fs.rmdirSync(logFile);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function recordingGitBin(root) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, 'the test needs a real git on PATH to build the recording stub');
  const log = path.join(root, 'git-calls.log');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> ${log}; done\nexec ${realGit} "$@"\n`);
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  return { bin, log };
}

// Parse the one-argument-per-line log into { cwd, argv } calls, keeping -C targets.
// A new invocation starts at a leading -c/-C (every git() call opens with -c pairs
// then -C) or at a bare subcommand after a previous call already has argv.
function parseGitCalls(log) {
  const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  const out = [];
  let cur = null;
  const start = () => { cur = { cwd: null, argv: [] }; out.push(cur); };
  for (let i = 0; i < lines.length; i += 1) {
    const a = lines[i];
    if (!cur) start();
    if ((a === '-c' || a === '-C') && cur.argv.length > 0) start();
    if (cur.argv.length > 0 && (a === 'patch-id' || a === 'check-ref-format')) start();
    if (a === '-C') { cur.cwd = lines[i + 1]; i += 1; continue; }
    if (a === '-c') { i += 1; continue; }
    cur.argv.push(a);
  }
  return out;
}

function runReapRecordingGit(repo, root, args, configFile, bin) {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  return spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home,
      AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile,
      AUTOPILOT_FLEET_BIN: fakeFleet(root, '{"members":[],"hosts":[]}'), AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
    },
  });
}

test('reap --worktree classifies only the named worktree: no git call touches an unnamed tree and no git log -p runs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-worktree-only-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    git(repo, ['fetch', '-q', 'origin']);
    const cfg = writeConfig(root, {});
    const named = addWorktree(repo, root, 'lane/named'); // at base: integrated, reapable
    const other = addWorktree(repo, root, 'lane/other');
    fs.writeFileSync(path.join(other, 'other.txt'), 'other\n');
    git(other, ['add', 'other.txt']);
    git(other, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'other']);
    const { bin, log } = recordingGitBin(root);
    const run = runReapRecordingGit(repo, root, ['--worktree', named, '--integration-ref', 'develop'], cfg, bin);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(named), false, 'the named integrated worktree is still removed');
    assert.equal(fs.existsSync(other), true, 'the unnamed worktree is untouched');
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report.worktrees.map((w) => w.path), [named], 'only the named worktree is classified');
    assert.deepEqual(report.branches, [], 'the branch phase does not run for a named reap');
    assert.deepEqual(report.after.branches, {}, 'report.after has no branch classification');
    const calls = parseGitCalls(log);
    assert.ok(calls.some((c) => c.cwd === named), 'the named worktree was classified');
    assert.equal(calls.filter((c) => c.cwd === other).length, 0, `no git call may target the unnamed worktree: ${JSON.stringify(calls.filter((c) => c.cwd === other))}`);
    assert.equal(calls.filter((c) => c.argv.includes('log') && c.argv.includes('-p')).length, 0, `no git log -p may run: ${JSON.stringify(calls.filter((c) => c.argv.includes('log')))}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reap --worktree keeps a named unmerged worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-worktree-unmerged-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    git(repo, ['fetch', '-q', 'origin']);
    const cfg = writeConfig(root, {});
    const named = addWorktree(repo, root, 'lane/unmerged');
    fs.writeFileSync(path.join(named, 'unmerged.txt'), 'unmerged\n');
    git(named, ['add', 'unmerged.txt']);
    git(named, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'unmerged']);
    const { bin } = recordingGitBin(root);
    const run = runReapRecordingGit(repo, root, ['--worktree', named, '--integration-ref', 'develop'], cfg, bin);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(named), true, 'an unmerged named worktree is kept');
    const report = JSON.parse(run.stdout);
    assert.ok(report.actions.worktrees_kept.some((k) => k.path === named && k.class === 'clean-unintegrated'), JSON.stringify(report.actions.worktrees_kept));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reap --worktree with many other branches runs no branch/seat classification and no cherry or log -p for an ancestor tip', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-worktree-many-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    git(repo, ['fetch', '-q', 'origin']);
    const cfg = writeConfig(root, {});
    // A seat subtree that a full reap would classify: a named reap must not touch it.
    const seatRoot = path.join(repo, '.git', 'autopilot', 'final-panel-seats', 'campaign-x');
    fs.mkdirSync(seatRoot, { recursive: true });
    fs.writeFileSync(path.join(seatRoot, 'artifact.txt'), 'x\n');
    const named = addWorktree(repo, root, 'lane/named-many'); // at base: ancestor of develop
    for (const b of ['lane/other-1', 'lane/other-2', 'lane/other-3']) {
      const wt = addWorktree(repo, root, b);
      const fname = `${b.replace(/\//g, '-')}.txt`;
      fs.writeFileSync(path.join(wt, fname), `${b}\n`);
      git(wt, ['add', fname]);
      git(wt, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', b]);
    }
    const { bin, log } = recordingGitBin(root);
    const run = runReapRecordingGit(repo, root, ['--worktree', named, '--integration-ref', 'develop'], cfg, bin);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(named), false, 'the named ancestor worktree is removed');
    assert.equal(fs.existsSync(seatRoot), true, 'the seat subtree is untouched');
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report.final_panel_seats, [], 'the seat phase does not run for a named reap');
    const calls = parseGitCalls(log);
    assert.equal(calls.filter((c) => c.argv.includes('for-each-ref') && c.argv.includes('refs/heads')).length, 0, `no branch classification (for-each-ref refs/heads): ${JSON.stringify(calls.filter((c) => c.argv.includes('for-each-ref')))}`);
    assert.equal(calls.filter((c) => c.argv.includes('cherry')).length, 0, `an ancestor tip needs no git cherry: ${JSON.stringify(calls.filter((c) => c.argv.includes('cherry')))}`);
    assert.equal(calls.filter((c) => c.argv.includes('log') && c.argv.includes('-p')).length, 0, `an ancestor tip needs no git log -p: ${JSON.stringify(calls.filter((c) => c.argv.includes('log')))}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reap --worktree keeps a named dirty worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-worktree-dirty-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    git(repo, ['fetch', '-q', 'origin']);
    const cfg = writeConfig(root, {});
    const named = addWorktree(repo, root, 'lane/dirty-named'); // ancestor tip, but dirty
    fs.writeFileSync(path.join(named, 'dirty.txt'), 'dirty\n');
    const { bin } = recordingGitBin(root);
    const run = runReapRecordingGit(repo, root, ['--worktree', named, '--integration-ref', 'develop'], cfg, bin);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(named), true, 'a dirty named worktree is kept');
    assert.equal(fs.readFileSync(path.join(named, 'dirty.txt'), 'utf8'), 'dirty\n', 'dirty content is untouched');
    const report = JSON.parse(run.stdout);
    assert.ok(report.actions.worktrees_kept.some((k) => k.path === named && k.class === 'dirty'), JSON.stringify(report.actions.worktrees_kept));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a representative removal never writes into an ambient XDG_RUNTIME_DIR sentinel (residued8-1224)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-xdg-sentinel-'));
  try {
    const repo = makeRepo(root);
    const remote = path.join(root, 'xdg-sentinel-remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    git(repo, ['fetch', '-q', 'origin']);
    const baseEnv = {
      ...process.env,
      AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
      AUTOPILOT_CONFIG_FILE: writeConfig(root, {}),
      AUTOPILOT_FLEET_BIN: fakeFleet(root, '{"members":[],"hosts":[]}'),
      AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
    };
    delete baseEnv.AUTOPILOT_RESIDUE_DELETE_BRANCHES;
    // childXdg set: the given directory stands in for an ambient XDG_RUNTIME_DIR (the isolation
    // removed — the negative control). childXdg undefined: the child inherits this process's env,
    // which the module-level strip above keeps free of XDG_RUNTIME_DIR — the suite's isolation.
    const reap = (wt, home, childXdg) => {
      const env = { ...baseEnv, HOME: home };
      if (childXdg !== undefined) env.XDG_RUNTIME_DIR = childXdg;
      return spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--worktree', wt], { encoding: 'utf8', env });
    };

    // Negative control first (the deliberately un-isolated case, shown red): the sentinel receives
    // the removal record — the exact leak this suite must prevent (residued8-1224).
    const sentinelRed = path.join(root, 'sentinel-red');
    fs.mkdirSync(sentinelRed, { recursive: true });
    const wtRed = addWorktree(repo, root, 'lane/xdg-sentinel-red');
    const runRed = reap(wtRed, path.join(root, 'home-red'), sentinelRed);
    assert.equal(runRed.status, 0, runRed.stderr);
    assert.equal(fs.existsSync(wtRed), false, 'the representative removal does remove the worktree');
    assert.equal(fs.existsSync(path.join(sentinelRed, 'autopilot', 'worktree-removals.jsonl')), true, 'negative control: without the isolation the sentinel gains the removal record');
    assert.equal(fs.existsSync(path.join(root, 'home-red', '.autopilot', 'autopilot', 'worktree-removals.jsonl')), false, 'negative control: the HOME fallback stays empty');

    // Green (the suite's isolation): the same removal with the child inheriting the stripped env —
    // the record lands under the sandbox HOME. The suite's own runtime sentinel (a dir built and
    // seeded here, standing in for an ambient runtime dir that already holds deletion records)
    // must come out of the run byte-identical: nothing under this suite writes into a runtime
    // dir it does not point its children at (residued9-1224). No reference to the caller's
    // XDG_RUNTIME_DIR: the file passes with that variable set or unset.
    const sentinelGreen = path.join(root, 'xdg-runtime-sentinel');
    fs.mkdirSync(path.join(sentinelGreen, 'autopilot'), { recursive: true });
    const seededRecord = '{"seeded":"pre-existing deletion record"}\n';
    fs.writeFileSync(path.join(sentinelGreen, 'autopilot', 'worktree-removals.jsonl'), seededRecord);
    const wtGreen = addWorktree(repo, root, 'lane/xdg-sentinel-green');
    // residued11-1224: the sentinel REALLY rides in the child env this time — the red
    // case's ambient shape, not an env that never carried it — but the env passes through
    // the SAME strip the module applies before the child starts. The child never sees the
    // variable, so the record lands under the sandbox HOME fallback and the sentinel must
    // come out byte-identical. Strip the strip and this leaks into the sentinel (red).
    const runGreen = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--worktree', wtGreen], {
      encoding: 'utf8',
      env: stripRuntimeDir({ ...baseEnv, HOME: path.join(root, 'home-green'), XDG_RUNTIME_DIR: sentinelGreen }),
    });
    assert.equal(runGreen.status, 0, runGreen.stderr);
    assert.equal(fs.existsSync(wtGreen), false, 'the isolated removal still removes the worktree');
    assert.equal(fs.existsSync(path.join(root, 'home-green', '.autopilot', 'autopilot', 'worktree-removals.jsonl')), true, 'the record lands under the sandbox HOME fallback');
    assert.equal(
      fs.readFileSync(path.join(sentinelGreen, 'autopilot', 'worktree-removals.jsonl'), 'utf8'),
      seededRecord,
      'the self-built runtime sentinel keeps its seeded deletion records unchanged',
    );
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


function makeSlowRepo(root, sleepS) {
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, 'the test needs a real git on PATH to build the stub');
  const Q = String.fromCharCode(34);
  const D = String.fromCharCode(36);
  const arms = [' rev-parse --show-toplevel', ' worktree list', ' rev-parse --verify', ' rev-parse --symbolic-full-name', ' rev-parse --abbrev-ref', ' rev-parse --path-format=absolute', ' for-each-ref'];
  const lines = ['#!/bin/sh', `case ${Q} ${D}* ${Q} in`];
  for (const a of arms) lines.push(`  *${Q}${a}${Q}*) exec ${realGit} ${Q}${D}@${Q} ;;`);
  lines.push(`  *) sleep ${sleepS}; exec ${realGit} ${Q}${D}@${Q} ;;`);
  lines.push('esac', '');
  fs.writeFileSync(path.join(bin, 'git'), lines.join('\n'));
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  fs.mkdirSync(repo);
  const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'side');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g('add', 'a.txt');
  g('-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  for (const b of ['slow-one', 'slow-two', 'slow-three']) addWorktree(repo, root, b);
  return { repo, bin };
}

// A recording wrapper stub: every git call is logged (one argument per line) and delegated to the
// real git by absolute path, EXCEPT the Nth call whose arguments match `match`: that call sleeps
// `sleepAfterS` seconds before continuing. The deadline clock starts inside the scan process, so
// the crossing must happen MID-SCAN, on a call the scan itself makes — a sleep before the scan
// would not move the clock at all. `git sleep <secs>` is a bare knob that sleeps without git.
function makeWrapperRepo(root, opts) {
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, 'the test needs a real git on PATH to build the stub');
  const log = path.join(root, 'git-calls.log');
  const counter = path.join(root, 'match-count');
  const Q = String.fromCharCode(34);
  const D = String.fromCharCode(36);
  const sleepAfter = opts.sleepAfterS || '0';
  const lines = [
    '#!/bin/sh',
    `if [ ${Q}${D}1${Q} = sleep ]; then sleep ${Q}${D}2${Q}; exit 0; fi`,
    `for a in ${Q}${D}@${Q}; do printf '%s\n' "$a" >> ${log}; done`,
    `case ${Q}${D}*${Q} in *${Q}${opts.match}${Q}*)`,
    `  n=$(( $(cat ${counter} 2>/dev/null || echo 0) + 1 )); echo $n > ${counter}`,
    `  if [ $n -eq ${opts.nth || 1} ]; then sleep ${sleepAfter}; fi`,
    `  ;; esac`,
    `exec ${realGit} ${Q}${D}@${Q}`,
    '',
  ];
  fs.writeFileSync(path.join(bin, 'git'), lines.join('\n'));
  fs.chmodSync(path.join(bin, 'git'), 0o755); // the stub must be executable or PATH resolution skips it and the scan uses the real git
  fs.mkdirSync(repo);
  const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'side');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g('add', 'a.txt');
  g('-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  for (const b of ['slow-one', 'slow-two', 'slow-three']) addWorktree(repo, root, b);
  fs.rmSync(counter, { force: true }); // the fixture's own git calls must not count towards the scan's nth match
  return { repo, bin, log };
}

const callsOf = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
// The log is one argument per line. Reconstruct each call: split on the `-c <value>` config pairs
// and the `-C <path>` the sweep always passes; drop the bare `git sleep <secs>` knob calls.
const argvOf = (calls) => {
  const out = [];
  for (let i = 0; i < calls.length;) {
    const argv = [];
    while (i < calls.length) {
      const a = calls[i];
      if (a === '-c') { i += 2; continue; }
      argv.push(a);
      i += 1;
      if (a === '-C') { i += 1; break; }
    }
    if (argv[0] === 'sleep') continue;
    out.push(argv);
  }
  return out;
};
const hasWorktreeList = (argv) => argv.some((a, i) => a === 'worktree' && argv[i + 1] === 'list');
const hasHeadsFe = (argv) => argv.some((a, i) => a === 'for-each-ref' && argv.slice(i + 1).includes('refs/heads'));
const hasArchiveFe = (argv) => argv.some((a, i) => a === 'for-each-ref' && argv.slice(i + 1).includes('refs/archive/'));
const callText = (argv) => argv.map((a) => a.join(' '));

test('scan --deadline-ms: a repo slower than the deadline ends within it, partial, and says so on stderr (negative control: without the flag the same repo walks every row)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-'));
  const configFile = writeConfig(root, {});
  try {
    const { repo, bin } = makeSlowRepo(root, 2);
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0' };
    const t0 = Date.now();
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '300'], { encoding: 'utf8', env, timeout: 20000 });
    const wall = Date.now() - t0;
    assert.equal(run.status, 0, run.stderr);
    assert.ok(wall < 15000, `the run ended in ${wall} ms: the deadline passed mid-row, the row in flight finished, and no further row was classified (unbounded it walks every row)`);
    assert.match(run.stderr, /scan deadline 300 ms reached after/);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true);
    assert.ok(report.worktrees.length < 3, `classification stopped early (${report.worktrees.length} of 3 worktrees)`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scan --deadline-ms: the branch phase skips its git calls when the deadline crossed on the last classification row', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-nobranches-'));
  const configFile = writeConfig(root, {});
  try {
    // The crossing must happen INSIDE the scan (the clock starts in the scan process) and land in a
    // deterministic window: the THIRD `git status` sleeps 3 s under a 1000 ms deadline. The rows
    // before it are fast (a few git calls each, well under 1 s), so the deadline cannot expire
    // before the third status starts — the crossing lands deterministically IN that call. The
    // worktree order is `git worktree list`'s (alphabetical: slow-one, slow-three, slow-two), so the
    // third status is the LAST row: after it the loop-top check fires and the process-level git()
    // guard refuses every further call — no isIntegrated/branch-tip/branch-phase/archive call starts
    // on the expired deadline. Removing the loop-top check OR the git() guard lets a post-crossing
    // call through and turns this test red.
    const { repo, bin, log } = makeWrapperRepo(root, { match: ' status --porcelain', nth: 3, sleepAfterS: '3' });
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '1000'], { encoding: 'utf8', env, timeout: 30000 });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true, 'the deadline crossed during classification: partial');
    assert.equal(report.branches.length, 0, 'the branch phase never ran');
    const argv = argvOf(callsOf(log));
    // All three rows ran their status call (the classification reached the last row), and NOTHING
    // ran after the third status: the loop-top check fired before that row's git calls.
    assert.equal(argv.filter((a) => a.includes('status') && a.includes('--porcelain')).length, 3, `all three rows ran their status call before the crossing: ${JSON.stringify(argv.map((a) => a.join(' ')))}`);
    const lastStatus = argv.reduce((acc, a, i) => (a.includes('status') && a.includes('--porcelain') ? i : acc), -1);
    assert.equal(lastStatus, argv.length - 1, `the third status is the last git call of the run (nothing started on the expired deadline): ${JSON.stringify(argv.slice(lastStatus).map((a) => a.join(' ')))}`);
    assert.equal(argv.filter(hasWorktreeList).length, 2, `worktree list ran twice (primary resolution + classification), not the branch phase's third: ${JSON.stringify(argv.map((a) => a.join(' ')))}`);
    assert.equal(argv.filter(hasHeadsFe).length, 0, 'classifyBranches never ran its opening for-each-ref refs/heads');
    assert.equal(argv.filter(hasArchiveFe).length, 0, 'the archive reminder is a git call too: skipped after expiry, not started on the expired deadline');
    assert.match(run.stderr, /scan deadline 1000 ms reached after/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scan --deadline-ms: a deadline crossed after the last row check still prints the one stderr line and marks the report partial', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-late-'));
  const configFile = writeConfig(root, {});
  try {
    // The crossing must happen INSIDE the scan, in the window between the last row-loop check and
    // the post-loop report: the `refs/archive/` reminder for-each-ref (the last git call of the
    // scan, no deadline check around it) sleeps 2 s under a 2000 ms deadline. The whole
    // classification (three fast status calls) finishes in well under 2 s, so the crossing lands
    // deterministically IN the reminder's sleep — an earlier expiry would have skipped the reminder
    // entirely and the assertions below would fail. Only the post-loop deadline.hit can print then,
    // and it must print exactly one line and mark the report partial.
    const { repo, bin, log } = makeWrapperRepo(root, { match: ' refs/archive/', nth: 1, sleepAfterS: '2' });
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '2000'], { encoding: 'utf8', env, timeout: 30000 });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true, 'the late crossing marks the report partial');
    assert.equal(run.stderr.match(/scan deadline/g) ? run.stderr.match(/scan deadline/g).length : 0, 1, `exactly one deadline line: ${run.stderr}`);
    assert.match(run.stderr, /scan deadline 2000 ms reached after/);
    const argv = argvOf(callsOf(log));
    // The classification completed BEFORE the crossing: the reminder ran as the last git call and
    // every row was classified — an earlier expiry would have skipped the reminder entirely.
    assert.equal(argv.filter(hasArchiveFe).length, 1, `the archive reminder ran (the crossing landed in its sleep): ${JSON.stringify(argv.map((a) => a.join(' ')))}`);
    assert.equal(argv.filter((a) => a.includes('status') && a.includes('--porcelain')).length, 3, 'all three rows ran their status call before the crossing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// du -sk under a deadline is spawned with the remaining budget as its `timeout` option (not argv),
// and spawnSync rejects a fractional timeout outright. This stub records every du call it receives
// and prints a fixed size; the test asserts the scan published a report with a measured size — with
// the fractional remainingMs (pre-floor) the spawn was rejected and the run died before its report,
// so the report/size assertions are the negative control.
const makeDuStub = (root) => {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const calls = path.join(root, 'du-calls.log');
  fs.writeFileSync(path.join(bin, 'du'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
    'printf "128\\t%s\\n" "${1:-.}"',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(bin, 'du'), 0o755);
  return { bin, calls };
};

test('scan --deadline-ms --sizes: du is spawned under the deadline and the report publishes with a measured size (negative control: a fractional remainingMs made spawnSync reject the du and the run died)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-sizes-'));
  const configFile = writeConfig(root, {});
  try {
    const repo = makeRepo(root);
    const wt = addWorktree(repo, root, 'sizes-one'); // clean-unintegrated -> a needs_human worktree
    const { bin, calls } = makeDuStub(root);
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--sizes', '--deadline-ms', '60000'], { encoding: 'utf8', env, timeout: 30000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(calls), true, `du ran at least once (the run published a report): ${String(run.stdout).slice(0, 200)}`);
    const report = JSON.parse(run.stdout);
    const entry = report.needs_human.find((e) => e.kind === 'worktree' && e.path === path.resolve(wt));
    assert.ok(entry, `the worktree was measured: ${JSON.stringify(report.needs_human)}`);
    assert.equal(entry.bytes, 128 * 1024, 'du measured the worktree under the deadline (spawn accepted the integer timeout)');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scan without --deadline-ms is unchanged: full report, no partial flag (positive control for the flag)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-nodeadline-'));
  const configFile = writeConfig(root, {});
  try {
    const { repo, bin } = makeSlowRepo(root, 2);
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0' };
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json'], { encoding: 'utf8', env, timeout: 60000 });
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /scan deadline/);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, undefined, 'no partial flag without a deadline');
    assert.equal(report.worktrees.length, 3, 'every worktree is classified');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scan --deadline-ms is rejected on the other commands and on a non-positive value', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-usage-'));
  const configFile = writeConfig(root, {});
  try {
    const repo = makeRepo(root);
    const out = path.join(root, 'out');
    const preserve = spawnSync(process.execPath, [SWEEP, 'preserve', '--repo', repo, '--out', out, '--deadline-ms', '100'], { encoding: 'utf8' });
    assert.equal(preserve.status, 2);
    assert.match(preserve.stderr, /--deadline-ms belongs to scan/);
    const bad = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '0'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--deadline-ms must be a positive number/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- deadline coverage of the setup, the required lookups and the post-expiry phases (RESID4 findings) -------------
// The scan clock and both guards (git() refusal + merged-status guard) are installed BEFORE the first
// repository lookup: a slow setup git call must not burn the budget before the clock starts, and a
// setup call refused by the guard must publish a partial report instead of dying. mustGit's refusal at
// the mandatory lookups (the common-dir rev-parse, the branch phase's worktree listing) is a deadline,
// not a git failure: the completed rows are kept and the report still publishes. After expiry the
// remaining expensive phases (final-panel seats, annotation, campaign/cache reads, dispatch
// partitioning) do not start: the run finalizes with completed data and empty defaults.

// The wrapper repo's setup: three worktrees plus one more, so a crossing in the LAST classification row
// still leaves completed rows to keep. The extra worktree's branch is older than archive_branch_days so
// a completed branch row would reach the partition phase if the deadline had not stopped it.
function makeDeadlineRepo(root) {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => git(repo, a);
  g('init', '-q', '-b', 'side');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g('add', 'a.txt');
  g('-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  for (const b of ['slow-one', 'slow-two', 'slow-three']) addWorktree(repo, root, b);
  // a dispatch branch with a 30-day-old tip: past archive_branch_days (14) and past the integrated
  // idle floor (1 h), so an unbounded scan reaches the partition phase's per-branch reflog read
  // (branchLastActivity) for it — the negative control below asserts no reflog call happens after
  // the crossing, which only binds if the unbounded run WOULD make one.
  const ts = Math.floor(Date.now() / 1000) - 30 * 86400;
  spawnSync('sh', ['-c', `export GIT_COMMITTER_DATE="@${ts} +0000" GIT_AUTHOR_DATE="@${ts} +0000"; git -C ${repo} commit --amend -q --no-edit --allow-empty`], { encoding: 'utf8' });
  spawnSync('git', ['-C', repo, 'update-ref', `refs/heads/side`, 'HEAD'], { encoding: 'utf8' });
  const oldRef = spawnSync('git', ['-C', repo, 'update-ref', 'refs/heads/hands/old-branch', 'HEAD'], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: `@${ts} +0000` } });
  assert.equal(oldRef.status, 0, oldRef.stderr);
  assert.equal(g('rev-parse', 'hands/old-branch'), g('rev-parse', 'HEAD'));
  assert.ok(Number(g('show', '-s', '--format=%ct', 'hands/old-branch')) <= ts + 1);
  return { repo, bin: path.join(root, 'bin') };
}

test('partition is entered without a deadline and skipped on expiry', () => {
  const Module = require('node:module');
  const source = fs.readFileSync(SWEEP, 'utf8')
    .replace('function partitionDispatchBranches(branches, {', 'function partitionDispatchBranches(branches, {')
    .replace('  const doomedIntegrated = [];', '  globalThis.__partitionEntries++;\n  const doomedIntegrated = [];')
    .replace('module.exports = { parseSchema2Marker', 'module.exports = { parseSchema2Marker, computeNeedsHuman');
  const mod = new Module(SWEEP, module);
  mod.filename = SWEEP;
  mod.paths = module.paths;
  mod._compile(source, SWEEP);
  const ctx = { mainPath: '/unused', cfg: { archive_remind_days: 0 }, nowMs: Date.now(), sig: { unresolved: new Set() }, deleteBranches: false, deadline: null };
  globalThis.__partitionEntries = 0;
  try {
    mod.exports.computeNeedsHuman([], [], ctx);
    assert.equal(globalThis.__partitionEntries, 1, 'unbounded control enters partition');
    ctx.deadline = { over: () => true, hit: () => {} };
    mod.exports.computeNeedsHuman([], [], ctx);
    assert.equal(globalThis.__partitionEntries, 1, 'expired scan does not enter partition');
  } finally { delete globalThis.__partitionEntries; }
});

test('needs-human deadline reports the active reminder and partition phases', () => {
  const Module = require('node:module');
  const original = fs.readFileSync(SWEEP, 'utf8');
  for (const phase of ['archiveReminders', 'partitionDispatch']) {
    let source = original.replace('module.exports = { parseSchema2Marker', 'module.exports = { parseSchema2Marker, computeNeedsHuman');
    if (phase === 'archiveReminders') source = source.replace("const fe = git(ctx.mainPath, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/archive/']);", "ctx.deadline.expired = true; const fe = { ok: false };");
    else source = source.replace('    const part = partitionDispatchBranches(branches, {', '    ctx.deadline.expired = true; const part = partitionDispatchBranches(branches, {');
    const mod = new Module(SWEEP, module); mod.filename = SWEEP; mod.paths = module.paths; mod._compile(source, SWEEP);
    const hits = [];
    const deadline = { expired: false, over() { return this.expired; }, hit(p) { hits.push(p); }, setPhase() {} };
    mod.exports.computeNeedsHuman([], [], { mainPath: '/unused', cfg: { archive_remind_days: phase === 'archiveReminders' ? 1 : 0 }, nowMs: Date.now(), sig: { unresolved: new Set() }, deleteBranches: false, deadline });
    assert.equal(hits[0], phase);
  }
});

test('aged dispatch fixture reaches reflog in an unbounded scan', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-partition-control-'));
  try {
    const { repo, bin } = makeDeadlineRepo(root);
    fs.mkdirSync(bin);
    const log = path.join(root, 'calls');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec "${realGit}" "$@"\n`);
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_CONFIG_FILE: writeConfig(root, {}) }, timeout: 30000 });
    assert.equal(run.status, 0, run.stderr);
    assert.match(fs.readFileSync(log, 'utf8'), /reflog show.*hands\/old-branch/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// A git stub that BLOCKS on its first call matching `pattern` until `signal` (a file path) exists,
// then runs the real git. A background `sh -c 'sleep <ms>; touch <signal>'` releases it, so the
// sweep's own clock is guaranteed to pass while the call is in flight: the crossing lands exactly
// where the test aims it, on a fast machine and a loaded one alike. Without the release the call
// would just sleep a fixed time and the phase it lands in would depend on machine speed.
function makeBlockingGitStub(root, { pattern, releaseAfterMs }) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, 'the test needs a real git on PATH to build the stub');
  const log = path.join(root, 'git-calls.log');
  const signal = path.join(root, 'release');
  const lines = [
    '#!/bin/sh',
    `for a in "$@"; do printf '%s\\n' "$a" >> ${log}; done`,
    'out=""',
    'for a in "$@"; do out="$out$a "; done',
    `case "$out" in`,
    `  *${pattern}*)`,
    `    if [ ! -e "${signal}" ]; then touch "${signal}"; sleep ${releaseAfterMs / 1000}; fi ;;`,
    'esac',
    `exec ${realGit} "$@"`,
    '',
  ];
  fs.writeFileSync(path.join(bin, 'git'), lines.join('\n'));
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  // The releaser must run IN PARALLEL with the sweep, or the signal would already exist before the
  // stub ever blocks and the block would never happen.
  return { bin, log, signal };
}

test('blocking stub waits after invocation even when startup is delayed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stub-start-delay-'));
  try {
    const { bin, signal } = makeBlockingGitStub(root, { pattern: 'version', releaseAfterMs: 2200 });
    spawnSync('sh', ['-c', 'sleep 2.3']);
    const start = Date.now();
    const run = spawnSync(path.join(bin, 'git'), ['--version'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(fs.existsSync(signal));
    assert.ok(Date.now() - start >= 2000, 'the delay starts on invocation');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scan --deadline-ms: the clock starts before the first repository lookup (negative control: a slow setup call is bounded)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-setup-'));
  const configFile = writeConfig(root, {});
  try {
    const { repo } = makeDeadlineRepo(root);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    assert.ok(realGit, 'the test needs a real git on PATH to build the stub');
    const Q = String.fromCharCode(34);
    const D = String.fromCharCode(36);
    // The FIRST `git rev-parse --show-toplevel` — the scan's very first repository lookup — sleeps
    // 3 s. Under a 100 ms deadline every later call is refused by the guard (the clock started
    // BEFORE this lookup), so the run publishes the partial setup report within the bound. With the
    // clock installed after the lookups (the pre-fix placement) the lookup burns the whole budget
    // unchecked and further calls run: wall grows and the partial flag is wrong. Red without the fix.
    const lines = [
      '#!/bin/sh',
      `case ${Q}${D}*${Q} in *${Q} --show-toplevel${Q}*) sleep 3 ;; esac`,
      `exec ${realGit} ${Q}${D}@${Q}`,
      '',
    ];
    fs.writeFileSync(path.join(bin, 'git'), lines.join('\n'));
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
    const t0 = Date.now();
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '100'], { encoding: 'utf8', env, timeout: 20000 });
    const wall = Date.now() - t0;
    assert.equal(run.status, 0, run.stderr);
    assert.ok(wall < 10000, `the setup call in flight finished and the run stopped (wall ${wall} ms): the deadline guarded calls started after the slow setup lookup`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true, 'the run ended on the deadline: partial');
    assert.equal(report.worktrees.length, 0, 'no row was classified: the crossing landed during setup');
    assert.match(run.stderr, /scan deadline 100 ms reached after/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scan --deadline-ms: setup integration lookup refusal publishes JSON', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-setup-refusal-'));
  try {
    const repo = makeRepo(root);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"worktree list"*) sleep 1 ;; esac\nexec "${realGit}" "$@"\n`);
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '100'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, timeout: 10000 });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true);
    assert.deepEqual(report.needs_human, []);
    assert.equal(report.needs_human_count, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scan --deadline-ms: expiry during the branch-phase worktree listing publishes the partial report, not a git failure (negative control)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-reqgit-'));
  const configFile = writeConfig(root, {});
  try {
    // The THIRD `git worktree list` — the branch phase's own listing, a mustGit call — sleeps 3 s
    // under a 2000 ms deadline, so the deadline crosses INSIDE that mandatory lookup. mustGit must
    // treat the refusal as a deadline (partial report, completed rows kept), not as a git failure:
    // with a plain Error the process exits 2 and publishes nothing. Red without the fix.
    // The sweep calls git as `-c v -c v -c v -C <repo> <sub> ...`: a fully quoted `case "$*"` pattern
    // joins the args into one string and never matches " worktree list". Positional indices ($7/$8,
    // $9/$10, ...) are brittle — they shift when git()'s -c prefix grows — so the shim matches by
    // VALUE position instead: the subcommand pair is the only adjacent "worktree"/"list" in argv.
    const { repo, bin } = makeDeadlineRepo(root);
    fs.mkdirSync(bin, { recursive: true });
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const log = path.join(root, 'git-calls.log');
    const Q = String.fromCharCode(34);
    const D = String.fromCharCode(36);
    const lines = [
      '#!/bin/sh',
      `for a in ${Q}${D}@${Q}; do printf '%s\\n' "$a" >> ${log}; done`,
      `prev=; hit=0`,
      `for a in ${Q}${D}@${Q}; do`,
      `  if [ "$prev" = worktree ] && [ "$a" = list ]; then hit=1; fi`,
      `  prev="$a"`,
      `done`,
      `if [ $hit -eq 1 ]; then`,
      `  n=$(( $(cat ${path.join(root, 'match-count')} 2>/dev/null || echo 0) + 1 )); echo $n > ${path.join(root, 'match-count')}`,
      `  if [ $n -eq 3 ]; then sleep 3; fi`,
      `fi`,
      `exec ${realGit} ${Q}${D}@${Q}`,
      '',
    ];
    fs.writeFileSync(path.join(bin, 'git'), lines.join('\n'));
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '2000'], { encoding: 'utf8', env, timeout: 30000 });
    assert.equal(run.status, 0, `a refusal inside a mandatory lookup must publish the partial report, not die as a git failure: exit ${run.status}, stderr: ${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true, 'the deadline crossed inside the mandatory worktree listing: partial report published, exit 0');
    assert.equal(report.worktrees.length, 3, 'all three worktree rows completed before the listing: kept');
    assert.equal(report.branches.length, 0, 'the branch phase did not run');
    assert.equal(report.final_panel_seats.length, 0, 'the seat phase did not run on the expired deadline');
    assert.match(run.stderr, /scan deadline 2000 ms reached after/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scan --deadline-ms: expiry during annotation skips the remaining expensive phases and finalizes (negative control: the partition phase never starts)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-postexpiry-'));
  const configFile = writeConfig(root, {});
  try {
    // The FIRST `git rev-parse --verify --quiet refs/heads/<branch>` inside annotateWorktrees — a row's
    // branch-tip check — blocks until released, and the release fires 2.2 s in under a 1500 ms
    // deadline: the crossing lands DURING the blocked call, so annotation cannot finish before the
    // deadline and the remaining expensive phases (campaign and cache reads, dispatch partitioning
    // with its per-branch reflog calls) must NOT start: the report carries the completed rows, empty
    // defaults for the skipped phases, and publishes. Without the partition guard inside needs-human,
    // the expired-deadline run would still partition and reflog every dispatch branch (the unbounded
    // scan does — verified with the same fixture and no deadline).
    const { repo } = makeDeadlineRepo(root);
    const { bin, log, signal } = makeBlockingGitStub(root, { pattern: 'rev-parse*--verify*--quiet*refs/heads/*', releaseAfterMs: 5000 });
    const probe = path.join(root, 'probe.js');
    const reads = path.join(root, 'reads');
    fs.writeFileSync(probe, `const fs = require('fs'); for (const k of ['readFileSync', 'existsSync']) { const f = fs[k]; fs[k] = function(p, ...a) { if (String(p).includes('implementation-campaign.jsonl') || String(p).includes('registry.json')) fs.appendFileSync(${JSON.stringify(reads)}, String(p) + '\\n'); return f.call(this, p, ...a); }; }`);
    const env = { PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--require=${probe}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '4000'], { encoding: 'utf8', env, timeout: 30000 });
    assert.ok(fs.existsSync(signal), 'annotation stub matched');
    assert.equal(fs.existsSync(reads), false, 'campaign reads skipped after annotation expiry');
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true, 'the deadline crossed during annotation: partial');
    assert.equal(report.worktrees.length, 3, 'the completed classification rows are kept');
    assert.equal(report.branches.length >= 1, true, 'the completed branch rows are kept');
    assert.equal(report.needs_human.length, 0, 'the needs-human phases did not run on the expired deadline');
    assert.equal(report.needs_human_count, 0, 'empty default count');
    const argv = argvOf(callsOf(log));
    assert.equal(argv.filter((a) => a.includes('reflog')).length, 0, `no reflog git call after the crossing (the partition phase never started): ${JSON.stringify(callText(argv))}`);
    assert.match(run.stderr, /scan deadline 4000 ms reached after/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scan --deadline-ms: expiry inside the branch phase skips annotation and partition (negative control)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-postexpiry2-'));
  const configFile = writeConfig(root, {});
  try {
    // The FIRST `for-each-ref ... refs/heads` — the branch phase's opening mandatory lookup — blocks
    // until released, and the release fires 1.2 s in under a 1500 ms deadline: the crossing lands
    // INSIDE classifyBranches, on any machine speed. The post-expiry phases (the rest of the branch
    // rows, annotation's per-row branch-tip checks, campaign and cache reads, dispatch partitioning
    // with its per-branch reflog calls) must NOT start: the report carries the completed rows and
    // empty defaults for the skipped phases. Without the expiry checks the branch loop keeps
    // classifying rows and annotation runs its branch-tip git calls after the crossing.
    const { repo } = makeDeadlineRepo(root);
    const { bin, log, signal } = makeBlockingGitStub(root, { pattern: 'for-each-ref*refs/heads*', releaseAfterMs: 2200 });
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '1500'], { encoding: 'utf8', env, timeout: 30000 });
    assert.ok(fs.existsSync(signal), 'branch stub matched');
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true, 'the deadline crossed inside the branch phase: partial');
    assert.equal(report.worktrees.length, 3, 'the completed classification rows are kept');
    assert.equal(report.needs_human.length, 0, 'the needs-human phases did not run on the expired deadline');
    assert.equal(report.needs_human_count, 0, 'empty default count');
    const argv = argvOf(callsOf(log));
    assert.equal(argv.filter((a) => a.includes('reflog')).length, 0, `no reflog git call after the crossing (the partition phase never started): ${JSON.stringify(callText(argv))}`);
    assert.match(run.stderr, /scan deadline 1500 ms reached after/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ auto-reap process legs (sweep-cwd-realpath / lease-reread-fail-open fixes)
// The auto reaper's cwd legs must canonicalise a /proc/<pid>/cwd string the way
// scripts/lib/dispatch-residue.js's procCwdReal owns: strip a trailing " (deleted)" and realpath
// before the prefix test. A worktree registered through a symlink path is listed by git under
// the SYMLINK path while the kernel-resolved cwd of a process standing inside it is the CANONICAL
// path: comparing the raw strings hides the process, and the reaper deletes the tree under it.
// The judged shape below is the same one hooks/tests/repo-residue-busy.test.sh's auto_case and
// hooks/tests/repo-residue-auto.test.sh use: expired-lease marker + lifetime lock + residue
// record with dead run-family ids + identity-verified remote wiring, so the ONLY thing keeping
// the tree is the process leg under test.

// <root> — a repo whose identity-verified remote is the repo itself (the pin resolves to develop's
// tip) and whose .git/info/exclude whitelists the marker/lock names the release rule re-checks.
function makeAutoRepo(root) {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'develop']);
  git(repo, ['remote', 'add', 'origin', repo]);
  git(repo, ['config', 'autopilot.identityRemote', 'origin']);
  git(repo, ['config', 'autopilot.identityRemoteUrl', repo]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.autopilot-worktree\n.autopilot-worktree.lock\n');
  return repo;
}

// <repo, dir, branch, baseSha, runId, expiresAt> — the judged marker shape: created 1 h ago,
// retention_reason=failure, the lease expired `expiresAt` seconds from now.
function seatFleet(dir, members) {
  return fakeFleet(dir, JSON.stringify({ members, hosts: [] }));
}

function integratedWt(repo, root, name) {
  const wt = path.join(root, name);
  git(repo, ['worktree', 'add', '-q', '-b', `b-${name}`, wt, 'HEAD']);
  return wt;
}

test('missing parent repo idle 10 days stays on disk and is listed in orphan_worktree_dirs_kept', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-idle-'));
  try {
    const repo = makeRepo(root);
    const parent = path.join(root, 'fakeparent');
    fs.mkdirSync(parent);
    git(parent, ['init', '-q', '-b', 'develop']);
    git(parent, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']);
    const orphanRoot = path.join(root, 'orphans');
    fs.mkdirSync(orphanRoot);
    const idle = path.join(orphanRoot, 'old-orphan');
    git(parent, ['worktree', 'add', '-q', idle, '-b', 'o1']);
    fs.rmSync(parent, { recursive: true, force: true });
    const old = new Date(Date.now() - 10 * 86400000);
    const stamp = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory() && !ent.isSymbolicLink()) stamp(p);
        fs.lutimesSync(p, old, old);
      }
      fs.utimesSync(dir, old, old);
    };
    stamp(idle);
    const swept = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--orphan-root', orphanRoot, '--json'], { encoding: 'utf8' });
    assert.equal(swept.status, 0, swept.stderr);
    const report = JSON.parse(swept.stdout);
    assert.equal(fs.existsSync(idle), true);
    const osc = report.orphan_worktree_dirs;
    assert.equal(osc.reapable, 0);
    const kept = osc.items.find((item) => item.path === idle);
    assert.ok(kept, JSON.stringify(osc));
    assert.equal(kept.why, 'orphan_listed_gitdir_missing_idle_3d');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a directory with no .git that has been idle 10 days is not listed and survives reap', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-nogit-'));
  try {
    const orphanRoot = path.join(root, 'orphans');
    const idle = path.join(orphanRoot, 'idle-plain');
    fs.mkdirSync(idle, { recursive: true });
    fs.writeFileSync(path.join(idle, 'x'), 'x');
    const old = new Date(Date.now() - 10 * 86400000);
    fs.utimesSync(path.join(idle, 'x'), old, old);
    fs.utimesSync(idle, old, old);
    const scan = orphanDirs.scanOrphanWorktreeDirs(orphanRoot, { minAgeDays: 3, nowMs: Date.now() });
    assert.equal(scan.items.length, 0);
    assert.equal(scan.reapable, 0);
    assert.equal(scan.items.some((item) => item.path === idle), false);
    const repo = makeRepo(root);
    const swept = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--orphan-root', orphanRoot, '--json'], { encoding: 'utf8' });
    assert.equal(swept.status, 0, swept.stderr);
    const report = JSON.parse(swept.stdout);
    assert.equal(report.orphan_worktree_dirs.items.some((item) => item.path === idle), false);
    assert.equal(fs.existsSync(idle), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const name of ['llm-playground-2', 'sandbox-probe-fix', 'llm-playground-3', 'sm120']) {
  test(`mis-deleted ${name} is kept as a seat cwd by reap --worktree and close-session --yes`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `inc-${name}-`));
    try {
      const repo = makeAutoRepo(root);
      const wt = integratedWt(repo, root, name);
      const fleet = seatFleet(root, [{ member: `seat-${name}`, cwd: wt, host: 'h' }]);
      const env = {
        ...process.env,
        HOME: path.join(root, 'home'),
        AUTOPILOT_CONFIG_FILE: writeConfig(root, {}),
        AUTOPILOT_FLEET_BIN: fleet,
        AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
        AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
        AUTOPILOT_RESIDUE_DELETE_BRANCHES: '0',
      };
      fs.mkdirSync(env.HOME, { recursive: true });
      const named = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--json', '--worktree', wt], { encoding: 'utf8', env });
      assert.equal(named.status, 1, named.stderr);
      const namedReport = JSON.parse(named.stdout);
      const kept = namedReport.actions.worktrees_kept.find((k) => k.path === wt);
      assert.equal(kept && kept.why, 'seat_cwd', JSON.stringify(namedReport.actions.worktrees_kept));
      assert.equal(fs.existsSync(wt), true);
      const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      const ledgerDir = path.join(common, 'autopilot');
      fs.mkdirSync(ledgerDir, { recursive: true });
      const tip = git(repo, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(ledgerDir, 'dispatch-branches.jsonl'), `${JSON.stringify({
        schema: 'autopilot.dispatch-branch/1', branch: `b-${name}`, session_id: 'sess', run_id: 'run', root_run_id: 'run', created_at: Math.floor(Date.now() / 1000), base_sha: tip,
      })}\n`);
      const close = spawnSync(process.execPath, [SWEEP, 'close-session', '--repo', repo, '--session', 'sess', '--yes', '--integration-ref', 'develop'], { encoding: 'utf8', env });
      const closeReport = JSON.parse(close.stdout);
      const row = closeReport.kept.find((k) => k.why === 'seat_cwd' && k.path === wt);
      assert.ok(row, JSON.stringify(closeReport));
      assert.equal(row.member, `seat-${name}`);
      assert.equal(fs.existsSync(wt), true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}


function addExcludeRule(repo, line) {
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), `${line}\n`);
}
// ── residueb2b-1224: static no-native-delete check, reap guards, host-line, --root ──

// String forms ('worktree remove') and array forms ('worktree', 'remove') — the
// sweep must delegate every deletion to the shared tool either way (residuec1-1224 #3).
const DELETION_TOKENS = ['rmSync', 'unlinkSync', 'worktree remove', 'worktree prune', 'branch -d', 'branch -D', 'update-ref -d', "'worktree', 'remove'", "'worktree', 'prune'"];
function nonCommentLines(text) {
  return text.split('\n').filter((l) => !l.trimStart().startsWith('//'));
}

test('residueb2b static: the sweep source has no native deletion tokens outside comments', () => {
  const src = fs.readFileSync(SWEEP, 'utf8');
  // 舊: 整份原始碼非註解行不得出現任何原生刪除 token。
  // 新: 唯一例外是 manifest 暫存檔的清理（fs.unlinkSync(manifestTmp)）——
  // residued6 #7 的原子�入在 rename 失敗時移除的是自己剛寫的暫存檔，
  // 不是 residue；其餘原生刪除 token 維持禁止（負對照仍應紅）。
  // residued9-1224: 只豁免「fs.unlinkSync(manifestTmp)」這一段字，同一行其餘內容照掃——
  // 整行豁免會讓夾帶的原生刪除躲在 manifestTmp 後面。
  const scanHits = (text) => nonCommentLines(text)
    .map((l) => l.split('fs.unlinkSync(manifestTmp)').join(''))
    .filter((l) => DELETION_TOKENS.some((t) => l.includes(t)));
  assert.deepEqual(scanHits(src), []);
  // 負對照：同一行夾帶原生刪除時，去掉豁免段之後仍必須被掃出來（紅）。
  assert.deepEqual(
    scanHits('fs.unlinkSync(manifestTmp); fs.rmSync(leftover);'),
    ['; fs.rmSync(leftover);'],
    'a native deletion bundled onto the exemption must still be scanned (red)',
  );
});

test('residueb2b static negative control: a copy with an injected fs.rmSync goes red', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb2b-static-nc-'));
  try {
    const copy = path.join(dir, 'repo-residue-sweep.copy.js');
    fs.copyFileSync(SWEEP, copy);
    fs.appendFileSync(copy, '\nfs.rmSync(process.argv[1]);\n');
    const hits = nonCommentLines(fs.readFileSync(copy, 'utf8')).filter((l) => DELETION_TOKENS.some((t) => l.includes(t)));
    assert.ok(hits.length > 0, 'injected fs.rmSync must be detected');
    assert.ok(hits.some((l) => l.includes('fs.rmSync')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('residuec1 static negative control: an injected array-form worktree remove goes red', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'residuec1-static-nc-'));
  try {
    const copy = path.join(dir, 'repo-residue-sweep.copy.js');
    fs.copyFileSync(SWEEP, copy);
    fs.appendFileSync(copy, "\nrunGit(repo, ['worktree', 'remove', '--', process.argv[1]]);\n");
    const hits = nonCommentLines(fs.readFileSync(copy, 'utf8')).filter((l) => DELETION_TOKENS.some((t) => l.includes(t)));
    assert.ok(hits.some((l) => l.includes("'worktree', 'remove'")), 'injected array-form worktree remove must be detected');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('residueb2b reap without --yes deletes nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb2b-noyes-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    const wt = addWorktree(repo, root, 'lane/noyes');
    const run = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo], { encoding: 'utf8' });
    assert.notEqual(run.status, 0, 'reap without --yes must refuse');
    assert.match(run.stderr, /requires --yes/);
    assert.equal(fs.existsSync(wt), true, 'nothing deleted without --yes');
    assert.equal(branchExists(repo, 'lane/noyes'), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('residueb2b reap --yes deletes only shared-rule-deletable worktrees', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb2b-yes-only-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    const cfg = writeConfig(root, {});
    const good = addWorktree(repo, root, 'lane/good');
    const dirty = addWorktree(repo, root, 'lane/dirty');
    fs.writeFileSync(path.join(dirty, 'dirty.txt'), 'x\n');
    const unm = addWorktree(repo, root, 'lane/unmerged');
    fs.writeFileSync(path.join(unm, 'u.txt'), 'u\n');
    git(unm, ['add', 'u.txt']);
    git(unm, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'u']);
    const run = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--integration-ref', 'develop',
      '--worktree', good, '--worktree', dirty, '--worktree', unm], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: path.join(root, 'home'), AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
        AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_FLEET_BIN: fakeFleet(root, '{"members":[],"hosts":[]}'),
        AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
      },
    });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    // The fake proc table (completeFakePid) is passed to the sweep via
    // AUTOPILOT_RESIDUE_PROC_ROOT, so the shared rule sees a complete table and
    // the verdict is deterministic: the clean merged tree is deleted, the dirty
    // and unmerged trees stay. needs_root_query is a keep, not a pass.
    assert.equal(fs.existsSync(good), false, 'clean merged worktree must be deleted');
    assert.ok(!report.actions.worktrees_kept.some((k) => k.path === good), JSON.stringify(report.actions.worktrees_kept));
    assert.equal(fs.existsSync(dirty), true, 'dirty worktree stays');
    assert.equal(fs.existsSync(unm), true, 'unmerged worktree stays');
    assert.ok(report.actions.worktrees_kept.some((k) => k.path === dirty), JSON.stringify(report.actions.worktrees_kept));
    assert.ok(report.actions.worktrees_kept.some((k) => k.path === unm), JSON.stringify(report.actions.worktrees_kept));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('residueb2b patch-equivalent branch is not reaped by reap --yes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb2b-patcheq-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    // Cherry-pick the feature commit onto develop: the branch commit is
    // patch-equivalent but not an ancestor. The sweep's own classification
    // calls that integrated_by=patch_id, so the tree is kept by the shared
    // rule's ancestor-only check; the exit code is 1 because a kept
    // clean-integrated tree is a reap leftover.
    const wt = addWorktree(repo, root, 'feat/patched');
    fs.writeFileSync(path.join(wt, 'feat.txt'), 'feat\n');
    git(wt, ['add', 'feat.txt']);
    git(wt, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'feat']);
    const featSha = git(wt, ['rev-parse', 'HEAD']);
    git(repo, ['cherry-pick', featSha]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    const cfg = writeConfig(root, {});
    const run = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--integration-ref', 'develop', '--worktree', wt], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: path.join(root, 'home'), AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
        AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_FLEET_BIN: fakeFleet(root, '{"members":[],"hosts":[]}'),
        AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
      },
    });
    // A kept clean-integrated tree is a reap leftover, so the run exits 1
    // even though the patch-equivalent tree stayed (and was not deleted).
    assert.equal(run.status, 1, run.stderr);
    assert.equal(fs.existsSync(wt), true, 'patch-equivalent worktree must stay');
    assert.equal(branchExists(repo, 'feat/patched'), true);
    const report = JSON.parse(run.stdout);
    const kept = report.actions.worktrees_kept.find((k) => k.path === wt);
    assert.ok(kept && kept.class === 'clean-integrated', JSON.stringify(report.actions.worktrees_kept));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('residueb2b tampered worktree stays under reap --yes with a needs_human reason', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb2b-tampered-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    const wt = addWorktree(repo, root, 'lane/tampered');
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(root, 'nowhere')}\n`);
    const cfg = writeConfig(root, {});
    const run = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--integration-ref', 'develop', '--worktree', wt], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: path.join(root, 'home'), AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
        AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_FLEET_BIN: fakeFleet(root, '{"members":[],"hosts":[]}'),
        AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
      },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(wt), true, 'tampered worktree stays');
    const report = JSON.parse(run.stdout);
    const kept = report.actions.worktrees_kept.find((k) => k.path === wt);
    assert.ok(kept && /tampered/i.test(kept.why || ''), JSON.stringify(report.actions.worktrees_kept));
    const scan = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json'], {
      encoding: 'utf8', env: { ...process.env, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: cfg },
    });
    assert.equal(scan.status, 0, scan.stderr);
    const nh = JSON.parse(scan.stdout).needs_human.find((e) => e.path === wt);
    assert.ok(nh && typeof nh.reason === 'string' && nh.reason.length > 0, `tampered must reach needs_human with a reason: ${JSON.stringify(JSON.parse(scan.stdout).needs_human)}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('residueb2b scan --host-line counts deletable, dirty and unreadable correctly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb2b-hostline-'));
  try {
    const home = path.join(root, 'home');
    const repo = path.join(home, 'nested', 'repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'develop']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    const good = path.join(home, 'wt-good');
    git(repo, ['worktree', 'add', '-q', '-b', 'feat/good', good, 'HEAD']);
    const dirty = path.join(home, 'wt-dirty');
    git(repo, ['worktree', 'add', '-q', '-b', 'feat/dirty', dirty, 'HEAD']);
    fs.writeFileSync(path.join(dirty, 'dirty.txt'), 'x\n');
    const freeMerged = 'feat/free-merged';
    git(repo, ['branch', freeMerged]);
    // The fake checkout directly under home/ is visited first and
    // probe-fails, so it lands in unreadable and never counts as a repo.
    // A `.git` file pointing at a gitdir that does not exist makes
    // `rev-parse --is-inside-work-tree` fail; a `.git` directory is
    // accepted by git even with a bogus HEAD, so it must not be used here.
    const unreadable = path.join(home, 'wt-unreadable');
    fs.mkdirSync(unreadable);
    fs.writeFileSync(path.join(unreadable, '.git'), `gitdir: ${path.join(root, 'no-such-gitdir')}\n`);
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--host-line'], {
      encoding: 'utf8',
      // The fake proc table makes the shared rule's verdict deterministic: on
      // the real /proc an unreadable host process would turn the judgment into
      // needs_root_query and drop the row out of the deletable count.
      env: { ...process.env, HOME: home, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root) },
    });
    assert.equal(run.status, 0, run.stderr);
    const lines = run.stdout.trim().split('\n');
    assert.equal(lines.length, 1, `exactly one JSON line: ${run.stdout}`);
    const line = JSON.parse(lines[0]);
    assert.equal(typeof line.host, 'string');
    // The bare remote lives outside home/, so it is never visited: the
    // fixture has exactly one discoverable repo (the main checkout),
    // plus the two linked worktrees counted from its own worktree list.
    assert.equal(line.repo, 1, JSON.stringify(line));
    assert.equal(line.worktrees, 3, JSON.stringify(line));
    assert.equal(line.branches, 4, JSON.stringify(line));
    // wt-good and feat/free-merged are deletable; the dirty tree and its
    // checked-out branch are not, and the main checkout's develop branch
    // is protected.
    // The fake proc table makes this deterministic: wt-good counts on every
    // host (needs_root_query would keep it out of the count).
    assert.equal(line.deletable, 2, JSON.stringify(line));
    assert.equal(line.worktrees_deletable, 1, JSON.stringify(line));
    assert.equal(line.branches_deletable, 1, JSON.stringify(line));
    assert.equal(typeof line.bytes_total, 'number');
    assert.equal(typeof line.bytes_deletable, 'number');
    assert.ok(line.bytes_deletable <= line.bytes_total);
    assert.ok(line.bytes_deletable > 0, 'the deletable worktree must contribute its size');
    assert.ok(Array.isArray(line.unreadable));
    const un = line.unreadable.find((u) => u.what === unreadable);
    assert.ok(un && typeof un.reason === 'string' && un.reason.length > 0, JSON.stringify(line.unreadable));
    assert.ok(!line.unreadable.some((u) => u.what === good || u.what === dirty), 'good and dirty trees must be judged, not unreadable');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('residueb2b scan --host-line reports an unreadable home subdirectory instead of skipping it', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return; // chmod 000 does not block root
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb2b-hostline-unr-'));
  const locked = path.join(root, 'home', 'locked');
  try {
    fs.mkdirSync(path.join(root, 'home'), { recursive: true });
    fs.mkdirSync(locked);
    // A stale scratch dir left unreadable: the scan must name it, not skip it.
    fs.chmodSync(locked, 0o000);
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--host-line'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: path.join(root, 'home'), AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root) },
    });
    assert.equal(run.status, 0, run.stderr);
    const line = JSON.parse(run.stdout.trim().split('\n')[0]);
    const row = line.unreadable.find((u) => u.what === locked);
    assert.ok(row, `the unreadable subdirectory must be listed: ${JSON.stringify(line.unreadable)}`);
    assert.match(row.reason, /readdir failed/, JSON.stringify(row));
  } finally {
    try { fs.chmodSync(locked, 0o700); } catch { /* already gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  }

  // Negative control: a sweep copy whose readdir failure is swallowed again
  // skips the directory silently — the assertion above goes red.
  const mutRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb2b-hostline-mut-'));
  const mutLocked = path.join(mutRoot, 'home', 'locked');
  try {
    fs.mkdirSync(path.join(mutRoot, 'home'), { recursive: true });
    fs.mkdirSync(mutLocked);
    fs.chmodSync(mutLocked, 0o000);
    const src = fs.readFileSync(SWEEP, 'utf8');
    const needle = 'unreadable.push({ what: dir, reason: `readdir failed: ${String((e && e.code) || e).slice(0, 120)}` });';
    assert.ok(src.includes(needle), 'mutation anchor present in the sweep source');
    const mutDir = path.join(mutRoot, 'scripts');
    fs.mkdirSync(mutDir, { recursive: true });
    const scriptsDir = path.join(SWEEP, '..');
    for (const e of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
      if (e.name === 'repo-residue-sweep.js') continue;
      fs.symlinkSync(path.join(scriptsDir, e.name), path.join(mutDir, e.name));
    }
    // the sweep also reaches ../src relative to its own directory
    fs.symlinkSync(path.join(scriptsDir, '..', 'src'), path.join(mutRoot, 'src'));
    fs.writeFileSync(path.join(mutDir, 'repo-residue-sweep.js'), src.replace(needle, 'void 0;'));
    const mut = spawnSync(process.execPath, [path.join(mutDir, 'repo-residue-sweep.js'), 'scan', '--host-line'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: path.join(mutRoot, 'home'), AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(mutRoot) },
    });
    assert.equal(mut.status, 0, mut.stderr);
    const mutLine = JSON.parse(mut.stdout.trim().split('\n')[0]);
    assert.ok(!mutLine.unreadable.some((u) => u.what === mutLocked), 'the mutant skips the directory: the positive assertion is load-bearing');
  } finally {
    try { fs.chmodSync(mutLocked, 0o700); } catch { /* already gone */ }
    fs.rmSync(mutRoot, { recursive: true, force: true });
  }
});

test('residueb2b scan --root lists worktrees and orphan dirs and deletes nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb2b-root-'));
  try {
    // The orphan and the live linked worktree need separate parents: the
    // orphan's parent gets deleted (its gitdir vanishes), while the live
    // worktree's parent stays, so its gitdir still resolves. The owner is
    // a live repo whose .git is a directory.
    const deadParent = path.join(root, 'dead-parent');
    fs.mkdirSync(deadParent);
    git(deadParent, ['init', '-q', '-b', 'develop']);
    git(deadParent, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']);
    const liveParent = path.join(root, 'live-parent');
    fs.mkdirSync(liveParent);
    git(liveParent, ['init', '-q', '-b', 'develop']);
    git(liveParent, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']);
    const scanRoot = path.join(root, 'scanroot');
    fs.mkdirSync(scanRoot);
    const live = path.join(scanRoot, 'live-wt');
    git(liveParent, ['worktree', 'add', '-q', live, '-b', 'feat/live']);
    const orphan = path.join(scanRoot, 'orphan');
    git(deadParent, ['worktree', 'add', '-q', orphan, '-b', 'feat/orphan']);
    const ownerDir = path.join(scanRoot, 'owner');
    fs.mkdirSync(ownerDir);
    git(ownerDir, ['init', '-q', '-b', 'develop']);
    git(ownerDir, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']);
    fs.rmSync(deadParent, { recursive: true, force: true });
    const before = fs.readdirSync(scanRoot).sort();
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--root', scanRoot], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(fs.readdirSync(scanRoot).sort(), before, 'scan --root must not delete anything');
    assert.equal(fs.existsSync(live), true);
    assert.equal(fs.existsSync(orphan), true);
    const report = JSON.parse(run.stdout);
    assert.equal(report.command, 'scan');
    const ownerItem = report.items.find((i) => i.path === ownerDir);
    assert.ok(ownerItem && ownerItem.kind === 'worktree', JSON.stringify(report.items));
    assert.equal(ownerItem.branch, 'develop');
    const orph = report.items.find((i) => i.path === orphan);
    assert.ok(orph && orph.kind === 'orphan-dir', JSON.stringify(report.items));
    assert.ok(typeof orph.gitdir === 'string' && orph.gitdir.length > 0);
    assert.ok(typeof orph.why === 'string' && orph.why.length > 0);
    // The live linked worktree's .git is a file whose gitdir still exists:
    // it is not an orphan. It is a real worktree, so it is listed in items
    // with kind worktree (its branch is what git reports for it).
    const liveItem = report.items.find((i) => i.path === live);
    assert.ok(liveItem && liveItem.kind === 'worktree', JSON.stringify(report.items));
    assert.equal(liveItem.branch, 'feat/live');
    assert.ok(typeof liveItem.head === 'string' && /^[0-9a-f]{40}$/.test(liveItem.head));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- residueb4-1224
// A collapsed worktree hides its tracked files behind skip-worktree bits: git status
// prints nothing for a tracked file rewritten after the fold. The shared cleanliness
// rule (safe-delete checkClean — the rule the sweep's removal path re-judges with)
// must ask worktree-collapse's inspect once on a porcelain-clean tree and keep the
// tree whenever the stray list is not empty.
const SD4 = require('./lib/safe-delete');
const WC4 = require('./lib/worktree-collapse');

function residueb4Repo(root) {
  const repo = makeRepo(root, 'develop');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(remote);
  git(remote, ['init', '--bare', '-q', '-b', 'develop']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
  const wt = addWorktree(repo, root, 'hetero/lane/residueb4');
  return { repo, wt };
}

function residueb4Judge(repo, wt, root) {
  return SD4.judgeWorktree({
    path: wt,
    repo,
    ctx: SD4.createContext({ procRoot: fakeProc(root), configFile: path.join(root, 'no-such-config.json') }),
  });
}

test('residueb4: collapsed clean worktree judges deletable, never kept for stray', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb4-clean-'));
  try {
    const { repo, wt } = residueb4Repo(root);
    const folded = WC4.collapse(wt);
    assert.equal(folded.ok, true, JSON.stringify(folded));
    const j = residueb4Judge(repo, wt, root);
    // deletable, or kept on this host only because liveness could not be settled;
    // a collapsed tree with nothing rewritten behind the bits is not kept for stray.
    const keepable = ['needs_root_query', 'use_unknown'];
    const cleanVerdict = j.deletable === true || j.reasons.every((r) => keepable.includes(r));
    assert.ok(cleanVerdict, `unexpected verdict: ${JSON.stringify(j)}`);
    assert.ok(!j.reasons.includes('collapsed_stray'), `clean collapsed tree must not read stray: ${JSON.stringify(j)}`);
    assert.ok(!j.reasons.includes('dirty'), `clean collapsed tree must not read dirty: ${JSON.stringify(j)}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('residueb4: file rewritten under skip-worktree after collapse keeps the worktree (stray)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb4-stray-'));
  try {
    const { repo, wt } = residueb4Repo(root);
    const folded = WC4.collapse(wt);
    assert.equal(folded.ok, true, JSON.stringify(folded));
    // rewrite a tracked file whose skip-worktree bit hides it from git status
    fs.writeFileSync(path.join(wt, 'a.txt'), 'rewritten after the fold\n');
    assert.equal(git(wt, ['status', '--porcelain', '--untracked-files=all']), '', 'git status must be blind to the stray for this test to mean anything');
    const j = residueb4Judge(repo, wt, root);
    assert.equal(j.deletable, false, `a stray tree must be kept: ${JSON.stringify(j)}`);
    assert.ok(j.reasons.includes('collapsed_stray'), `the keep reason must name the stray: ${JSON.stringify(j)}`);
    assert.ok(Array.isArray(j.collapsed_stray) && j.collapsed_stray.includes('a.txt'), `the first stray paths must be reported: ${JSON.stringify(j)}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('residueb4: negative control — without the inspect call the stray verdict disappears', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb4-neg-'));
  try {
    const { repo, wt } = residueb4Repo(root);
    const folded = WC4.collapse(wt);
    assert.equal(folded.ok, true, JSON.stringify(folded));
    fs.writeFileSync(path.join(wt, 'a.txt'), 'rewritten after the fold\n');
    const original = WC4.inspect;
    WC4.inspect = () => ({ state: 'none', stray: [] }); // == the inspect call removed
    try {
      const j = residueb4Judge(repo, wt, root);
      assert.ok(!j.reasons.includes('collapsed_stray'), `the stray verdict must come from the inspect call, nothing else: ${JSON.stringify(j)}`);
    } finally { WC4.inspect = original; }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('residueb4: inspect unavailable keeps the worktree conservatively', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residueb4-noinspect-'));
  try {
    const { repo, wt } = residueb4Repo(root);
    const folded = WC4.collapse(wt);
    assert.equal(folded.ok, true, JSON.stringify(folded));
    const original = WC4.inspect;
    WC4.inspect = () => { throw new Error('residueb4: inspect unavailable'); };
    try {
      const j = residueb4Judge(repo, wt, root);
      assert.equal(j.deletable, false, `a tree whose inspect fails must be kept: ${JSON.stringify(j)}`);
      assert.ok(j.reasons.includes('status_unknown'), `fail closed with status_unknown: ${JSON.stringify(j)}`);
      assert.ok(!j.reasons.includes('collapsed_stray'), `no stray verdict without a stray list: ${JSON.stringify(j)}`);
    } finally { WC4.inspect = original; }
    WC4.inspect = () => ({ state: 'collapsed' }); // malformed answer: no stray array
    try {
      const j = residueb4Judge(repo, wt, root);
      assert.ok(j.reasons.includes('status_unknown'), `a malformed inspect answer fails closed too: ${JSON.stringify(j)}`);
    } finally { WC4.inspect = original; }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});



// ── residued7-1224 #6: the branch deletion is bound to the scanned tip ─────

// A git wrapper that moves `hands/tipmove` to `moved` when git rev-parse
// touches the ref: the scan has already read the old tip, the delete-time
// re-read then sees the new one (also merged — the branch must still be kept).
function sweepEnvFor(root, extra = {}) {
  const configFile = writeConfig(root, {});
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const fleet = Object.prototype.hasOwnProperty.call(extra, 'AUTOPILOT_FLEET_BIN')
    ? extra.AUTOPILOT_FLEET_BIN
    : fakeFleet(root, '{"members":[],"hosts":[]}');
  const proc = Object.prototype.hasOwnProperty.call(extra, 'AUTOPILOT_RESIDUE_PROC_ROOT')
    ? extra.AUTOPILOT_RESIDUE_PROC_ROOT
    : fakeProc(root);
  const env = {
    ...process.env,
    HOME: home,
    AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
    AUTOPILOT_CONFIG_FILE: configFile,
    AUTOPILOT_RESIDUE_DELETE_BRANCHES: '0',
    AUTOPILOT_FLEET_BIN: fleet,
    AUTOPILOT_RESIDUE_PROC_ROOT: proc,
    ...extra,
  };
  return env;
}

function gitWrapper(root, body) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, 'test needs real git');
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  const file = path.join(bin, 'git');
  fs.writeFileSync(file, `#!/bin/sh\nREAL_GIT=${q(realGit)}\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return bin;
}

function tipMoveWrapper(root, repo, moved) {
  return gitWrapper(root, `
case "\$* " in
  *" rev-parse "*) ;;
  *) exec "\$REAL_GIT" "\$@" ;;
esac
for a in "\$@"; do
  case "$a" in
    refs/heads/hands/tipmove)
      "$REAL_GIT" -C ${JSON.stringify(repo)} update-ref refs/heads/hands/tipmove ${JSON.stringify(moved)}
      break
      ;;
  esac
done
exec "$REAL_GIT" "$@"
`);
}

// The fixture repo's develop gains two commits; the dispatch branch sits at
// the first (an ancestor of develop = merged, not checked out). With
// { old: true } the branch and its commits are dated 2020 so the auto path's
// integrated-branch idle floor (1 h) is met without sleeps; close-session has
// no idle floor and instead needs a fresh reflog for the ledger-row check.
function tipMoveRepo(root, opts = {}) {
  const repo = makeAutoRepo(root);
  const env = opts.old
    ? { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' }
    : { ...process.env };
  const oldCommit = (msg) => {
    fs.writeFileSync(path.join(repo, 'f.txt'), `${msg}\n`);
    git(repo, ['add', 'f.txt']);
    const r = spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', msg],
      { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    return git(repo, ['rev-parse', 'HEAD']);
  };
  const base = oldCommit('old-base');
  const moved = oldCommit('old-second'); // develop's tip: the branch moves here, still merged
  const br = spawnSync('git', ['-C', repo, 'branch', 'hands/tipmove', base], { encoding: 'utf8', env });
  assert.equal(br.status, 0, br.stderr);
  return { repo, base, moved };
}

test('close-session keeps an integrated branch whose tip moved to another merged commit after the scan (tip_changed)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-tipmove-'));
  try {
    const { repo, moved } = tipMoveRepo(root);
    const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    fs.mkdirSync(path.join(common, 'autopilot'), { recursive: true });
    fs.writeFileSync(path.join(common, 'autopilot', 'dispatch-branches.jsonl'), `${JSON.stringify({
      schema: 'autopilot.dispatch-branch/1',
      branch: 'hands/tipmove',
      session_id: 'sess',
      run_id: 'run',
      root_run_id: 'run',
      created_at: Math.floor(Date.now() / 1000),
      base_sha: moved,
    })}\n`);
    const bin = tipMoveWrapper(root, repo, moved);
    const env = sweepEnvFor(root, { PATH: `${bin}:${process.env.PATH}` });
    const close = spawnSync(process.execPath, [SWEEP, 'close-session', '--repo', repo, '--session', 'sess', '--yes'], { encoding: 'utf8', env, timeout: 120000 });
    assert.equal(close.status, 1, close.stderr);
    const report = JSON.parse(close.stdout);
    const row = report.kept.find((k) => k.branch === 'hands/tipmove' && k.why === 'tip_changed');
    assert.ok(row, JSON.stringify(report));
    assert.equal(report.deleted.length, 0, JSON.stringify(report.deleted));
    assert.equal(git(repo, ['rev-parse', 'refs/heads/hands/tipmove']), moved, 'the branch survives at the moved tip');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


// ── sweepsync 1230: scan/reap consistency, --ignored parity ──
// Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2: scan and reap must speak the same language about
// an unreadable /proc (unknown = keep, never clean), and the ignored-file rule is ONE rule
// (autoCleanStatus) on every path.


test('sweepsync: scan with an unreadable /proc reports a clean-integrated worktree as busy (class_before_busy), the same unknown reap keeps on', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweepsync-proc-unknown-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    const wt = addWorktree(repo, root, 'lane/busyunknown');
    const deadProc = path.join(root, 'deadproc');
    fs.mkdirSync(deadProc); // empty root: no pid rows -> the process table is unreadable (unknown)
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
        AUTOPILOT_CONFIG_FILE: writeConfig(root, {}),
        AUTOPILOT_RESIDUE_PROC_ROOT: deadProc,
      },
    });
    assert.equal(run.status, 0, run.stderr);
    const row = JSON.parse(run.stdout).worktrees.find((item) => item.path === wt);
    assert.ok(row, run.stdout);
    assert.equal(row.class, 'busy', `an unreadable /proc must not read clean-integrated: ${JSON.stringify(row)}`);
    assert.equal(row.class_before_busy, 'clean-integrated', JSON.stringify(row));
    assert.equal(row.cwd_busy, null, 'unknown use stays unknowable (null), not free: ' + JSON.stringify(row));
    assert.match(row.reason, /process table unreadable/);
    // The reap side keeps the same tree on the same unknown (the two legs agree).
    const reap = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--json', '--worktree', wt], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
        AUTOPILOT_CONFIG_FILE: writeConfig(root, {}),
        AUTOPILOT_FLEET_BIN: fakeFleet(root, '{"members":[],"hosts":[]}'),
        AUTOPILOT_RESIDUE_PROC_ROOT: deadProc,
      },
    });
    assert.equal(reap.status, 1, reap.stderr);
    const keptRow = JSON.parse(reap.stdout).actions.worktrees_kept.find((k) => k.path === wt);
    assert.ok(keptRow, JSON.parse(reap.stdout).actions);
    assert.equal(keptRow.why, 'proc_unavailable', JSON.stringify(keptRow));
    assert.equal(fs.existsSync(wt), true, 'the unknown tree is never deleted');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('sweepsync: scan judges an ignored non-build file dirty while a whole ignored top-level build/ stays clean-integrated', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweepsync-scan-ignored-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    addExcludeRule(repo, '*.env');
    addExcludeRule(repo, 'build/');
    const envWt = addWorktree(repo, root, 'lane/ignored-env');
    fs.writeFileSync(path.join(envWt, 'secret.env'), 'S=1\n');
    const buildWt = addWorktree(repo, root, 'lane/ignored-build');
    fs.mkdirSync(path.join(buildWt, 'build'));
    fs.writeFileSync(path.join(buildWt, 'build', 'out'), 'x\n');
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
        AUTOPILOT_CONFIG_FILE: writeConfig(root, {}),
        AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
      },
    });
    assert.equal(run.status, 0, run.stderr);
    const rows = JSON.parse(run.stdout).worktrees;
    const envRow = rows.find((r) => r.path === envWt);
    assert.equal(envRow.class, 'dirty', `an ignored non-build file is dirt, not clean-integrated: ${JSON.stringify(envRow)}`);
    const buildRow = rows.find((r) => r.path === buildWt);
    assert.equal(buildRow.class, 'clean-integrated', `a whole ignored top-level build/ stays exempt: ${JSON.stringify(buildRow)}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


// ── whole-repo sweep removal (Fleet-Task 01MAEJYZDRT45WT106MRXJZZ9K) ──
// reap is named-only (requires --worktree), the auto mode and the whole-repo branch/seat
// phases are gone: a bare `reap --yes` is a usage error, and `--auto` is an unknown argument.
test('reap without --worktree is a usage error and deletes nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-noworktree-'));
  try {
    const repo = makeRepo(root, 'develop');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    const wt = addWorktree(repo, root, 'lane/keep');
    const cfg = writeConfig(root, {});
    const run = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: path.join(root, 'home'), AUTOPILOT_CONFIG_FILE: cfg,
        AUTOPILOT_FLEET_BIN: fakeFleet(root, '{"members":[],"hosts":[]}'),
        AUTOPILOT_RESIDUE_PROC_ROOT: fakeProc(root),
      },
    });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /requires --worktree/);
    assert.equal(fs.existsSync(wt), true, 'the whole-repo sweep is gone: nothing may be deleted');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reap --auto is a usage error (the auto mode was removed)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-noauto-'));
  try {
    const repo = makeRepo(root, 'develop');
    const cfg = writeConfig(root, {});
    const run = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--auto', '--yes', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: path.join(root, 'home'), AUTOPILOT_CONFIG_FILE: cfg },
    });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /unknown argument: --auto/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// scan is the reminder: an unintegrated branch older than residue.archive_branch_days (14)
// reaches needs_human with kind branch, even though nothing in the script deletes it.
test('scan --json needs_human lists an unintegrated branch older than archive_branch_days', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nh-branch-'));
  try {
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(remote);
    git(remote, ['init', '--bare', '-q', '-b', 'develop']);
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    git(repo, ['init', '-q', '-b', 'develop']);
    git(repo, ['remote', 'add', 'origin', remote]);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git(repo, ['add', 'a.txt']);
    const oldEnv = { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' };
    const c1 = spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base'], { encoding: 'utf8', env: oldEnv });
    assert.equal(c1.status, 0, c1.stderr);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
    // An old side branch with a commit the mainline never took: unintegrated, and its last
    // commit is far older than the 14-day archive floor.
    const oldSha = git(repo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    git(repo, ['add', 'b.txt']);
    const c2 = spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'work'], { encoding: 'utf8', env: oldEnv });
    assert.equal(c2.status, 0, c2.stderr);
    const br = spawnSync('git', ['-C', repo, 'branch', 'feature/old', oldSha], { encoding: 'utf8', env: oldEnv });
    assert.equal(br.status, 0, br.stderr);
    fs.writeFileSync(path.join(repo, 'side.txt'), 'side\n');
    const co = spawnSync('git', ['-C', repo, 'checkout', '-q', 'feature/old'], { encoding: 'utf8', env: oldEnv });
    assert.equal(co.status, 0, co.stderr);
    git(repo, ['add', 'side.txt']);
    const c3 = spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'side work'], { encoding: 'utf8', env: oldEnv });
    assert.equal(c3.status, 0, c3.stderr);
    const back = spawnSync('git', ['-C', repo, 'checkout', '-q', 'develop'], { encoding: 'utf8', env: oldEnv });
    assert.equal(back.status, 0, back.stderr);
    const cfg = writeConfig(root, {});
    const scan = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: path.join(root, 'home'), AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: cfg },
    });
    assert.equal(scan.status, 0, scan.stderr);
    const nh = JSON.parse(scan.stdout).needs_human;
    const row = nh.find((e) => e.kind === 'branch' && e.branch === 'feature/old');
    assert.ok(row, JSON.stringify(nh));
    assert.equal(row.class, 'unintegrated', JSON.stringify(row));
    assert.match(String(row.reason), /unintegrated/);
    assert.ok(row.command && String(row.command).includes('feature/old'), JSON.stringify(row));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
