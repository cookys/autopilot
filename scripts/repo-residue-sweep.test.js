// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');

require('./lib/test-git-env');

// The sandbox ships an ambient EMPTY GIT_ALLOW_PROTOCOL, which makes git refuse every transport
// before any protocol.*.allow config is read (hooks/tests/lib.sh unsets the same injected set for
// the bash suites). Every fixture remote in this file is a local bare repo, so allow exactly the
// file scheme for every child git, including the sweep subprocesses under test.
process.env.GIT_ALLOW_PROTOCOL = 'file';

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

function fakeProc(dir) {
  const proc = path.join(dir, 'proc');
  const pid = path.join(proc, '1');
  fs.mkdirSync(pid, { recursive: true });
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

function reapBranch(repo, root, branch, args, configFile) {
  addWorktree(repo, root, branch);
  const first = runReap(repo, args, configFile);
  assert.equal(first.status, 0, first.stderr);
  const second = runReap(repo, args, configFile);
  assert.equal(second.status, 0, second.stderr);
  return second;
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

test('superseded predecessor is archived and reaped after successor merges', () => {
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
    const after = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
    assert.equal(after.status, 0, after.stderr);
    assert.equal(fs.existsSync(wt), false, after.stdout);
    assert.equal(git(remote, ['for-each-ref', '--format=%(refname)', 'refs/heads/archive/']), '');
    const localArchives = git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/archive/']).split('\n').filter(Boolean);
    assert.equal(localArchives.length, 1, localArchives.join('\n'));
    assert.equal(localArchives[0].split(' ')[1], old);
    assert.equal(git(repo, ['rev-parse', '--verify', `${old}^{commit}`]), old);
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
  return { repo, remote, wt, base, old, cfg };
}

test('superseded archive succeeds when the same ref already points at the old commit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-archive-same-'));
  try {
    const { repo, wt, old, cfg } = makeSupersededFixture(root);
    const ref = `refs/archive/${new Date().toISOString().slice(0, 10)}/lane/old`;
    git(repo, ['update-ref', ref, old]);
    const after = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
    assert.equal(after.status, 0, after.stderr);
    assert.equal(fs.existsSync(wt), false, after.stdout);
    assert.equal(git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]), old);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('superseded archive keeps an existing different ref and preserves the old commit under another name', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-archive-diff-'));
  try {
    const { repo, wt, base, old, cfg } = makeSupersededFixture(root);
    const ref = `refs/archive/${new Date().toISOString().slice(0, 10)}/lane/old`;
    git(repo, ['update-ref', ref, base]);
    const after = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
    assert.equal(after.status, 0, after.stderr);
    assert.equal(fs.existsSync(wt), false, after.stdout);
    assert.equal(git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]), base);
    const rows = git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/archive/']).split('\n').filter(Boolean);
    assert.ok(rows.some((row) => row.startsWith(`${ref}-`) && row.endsWith(` ${old}`)), rows.join('\n'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('superseded archive failure keeps the worktree and pushes no remote ref', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-archive-fail-'));
  try {
    const { repo, remote, wt, cfg } = makeSupersededFixture(root);
    const blocked = path.join(repo, '.git', 'refs', 'archive', new Date().toISOString().slice(0, 10), 'lane', 'old');
    fs.mkdirSync(blocked, { recursive: true });
    fs.writeFileSync(path.join(blocked, 'keep'), 'block\n');
    const after = runReap(repo, ['--worktree', wt, '--integration-ref', 'develop'], cfg);
    assert.equal(fs.existsSync(wt), true, after.stdout);
    assert.match(after.stdout, /archive ref failed/);
    assert.equal(git(remote, ['for-each-ref', '--format=%(refname)', 'refs/heads/archive/']), '');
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

test('reap --delete-branches keeps protected branches and deletes feat/develop', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-protect-'));
  const configFile = writeConfig(root, {});
  try {
    const repo = makeRepo(root);
    const kept = [];
    for (const branch of ['develop', 'main', 'master']) {
      const run = reapBranch(repo, root, branch, ['--delete-branches'], configFile);
      assert.equal(branchExists(repo, branch), true, `${branch} still exists`);
      assert.match(run.stderr, new RegExp(`reap: keep protected branch ${branch}`));
      const report = JSON.parse(run.stdout);
      const entry = report.actions.branches_kept.find((row) => row.branch === branch && row.skipped === 'protected');
      assert.ok(entry, JSON.stringify(report.actions.branches_kept));
      kept.push(branch);
    }
    assert.deepEqual(kept, ['develop', 'main', 'master']);

    const feature = reapBranch(repo, root, 'feat/develop', ['--delete-branches'], configFile);
    assert.equal(branchExists(repo, 'feat/develop'), false);
    assert.equal(feature.stderr.includes('reap: keep protected branch feat/develop'), false);
    const featureReport = JSON.parse(feature.stdout);
    assert.ok(featureReport.actions.branches_deleted.some((row) => row.branch === 'feat/develop'));

    const prefix = reapBranch(repo, root, 'develop-x', ['--delete-branches'], configFile);
    assert.equal(branchExists(repo, 'develop-x'), false);
    assert.equal(prefix.stderr.includes('reap: keep protected branch develop-x'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('residue.delete_branches still keeps develop', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-protect-cfg-'));
  const configFile = writeConfig(root, { delete_branches: true });
  try {
    const repo = makeRepo(root);
    const run = reapBranch(repo, root, 'develop', [], configFile);
    assert.equal(branchExists(repo, 'develop'), true);
    assert.match(run.stderr, /reap: keep protected branch develop/);
    const report = JSON.parse(run.stdout);
    assert.ok(report.actions.branches_kept.some((row) => row.branch === 'develop' && row.skipped === 'protected'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function assertProtectedKept(repo, run, branch) {
  assert.equal(run.status, 0, run.stderr);
  assert.equal(branchExists(repo, branch), true, `${branch} still exists`);
  assert.match(run.stderr, new RegExp(`reap: keep protected branch ${branch}`));
  const report = JSON.parse(run.stdout);
  assert.ok(report.actions.branches_kept.some((row) => row.branch === branch && row.skipped === 'protected'), JSON.stringify(report.actions.branches_kept));
  assert.equal(report.actions.branches_deleted.some((row) => row.branch === branch), false);
}

test('reap --delete-branches reports develop checked out in the main checkout as protected', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-protect-main-develop-'));
  const configFile = writeConfig(root, {});
  try {
    const repo = makeRepo(root);
    git(repo, ['checkout', '-q', '-b', 'develop']);
    const run = runReap(repo, ['--delete-branches'], configFile);
    assertProtectedKept(repo, run, 'develop');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reap --delete-branches reports main checked out in a surviving worktree as protected', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-protect-wt-main-'));
  const configFile = writeConfig(root, {});
  try {
    const repo = makeRepo(root);
    git(repo, ['branch', 'main', 'HEAD']);
    const wt = path.join(root, 'wt-main');
    git(repo, ['worktree', 'add', '-q', wt, 'main']);
    fs.writeFileSync(path.join(wt, 'dirty.txt'), 'dirty\n');
    const run = runReap(repo, ['--delete-branches'], configFile);
    assert.equal(fs.existsSync(wt), true);
    assertProtectedKept(repo, run, 'main');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('integration ref trunk is protected when passed as refs/heads/trunk', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-protect-trunk-'));
  const configFile = writeConfig(root, {});
  try {
    const repo = makeRepo(root);
    git(repo, ['branch', 'trunk', 'HEAD']);
    const run = runReap(repo, ['--delete-branches', '--integration-ref', 'refs/heads/trunk'], configFile);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(branchExists(repo, 'trunk'), true);
    assert.equal(branchExists(repo, 'side'), true);
    assert.match(run.stderr, /reap: keep protected branch trunk/);
    const report = JSON.parse(run.stdout);
    assert.ok(report.actions.branches_kept.some((row) => row.branch === 'trunk' && row.skipped === 'protected'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- scan --deadline-ms (Fleet-Task 01M9SEWDGX2VX7PZHN0W8Q1HAW) -------------------------------------------------
// A scan the watcher spawns must end within its deadline even when the repo makes it slow: the
// classification loops check the clock between rows, print one stderr line and publish a partial report.
//
// The slow repo below is a PATH stub: every git call the sweep makes that is NOT one of the fixed
// setup calls (show-toplevel, worktree list, the verify/abbrev-ref/path-format rev-parse family,
// for-each-ref) sleeps before answering, so the per-worktree classification cannot keep up with a
// tiny deadline and the run must stop between rows instead of walking all of them. The deadline is
// checked BETWEEN rows: one git call may still be in flight when it passes, so the sleep must stay
// well under the test's own timeout (the run ends after the row in flight finishes). The real git is
// reached by absolute path: `command git`/`exec git` would re-resolve through the stubbed PATH.
// The argument is SECONDS (shell `sleep`), not ms. AUTOPILOT_RESIDUE_RECENT_HOURS=0 is set by the
// scan env below: a fresh fixture worktree would otherwise be classed `live` by the 24 h
// recent-activity guard before its status call runs, and the stub would never be hit.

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
function writeMarker(dir, branch, baseSha, runId, expiresAt) {
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(dir, '.autopilot-worktree'), [
    `created_at=${now - 3600}`,
    `branch=${branch}`,
    `base_sha=${baseSha}`,
    `run_id=${runId}`,
    `root_run_id=${runId}`,
    `loop_id=${runId}`,
    'retention_reason=failure',
    `retention_expires_at=${expiresAt}`,
    'schema=2',
    '',
  ].join('\n'));
}

// <repo, runId, worktree> — the residue record of a finished rail: a DEAD registered run family
// (pgid/sid the /proc listing never carries), so the process-group leg reads idle and only the
// cwd legs can keep the tree.
function writeResidueRecord(repo, runId, worktree) {
  const dir = path.join(repo, '.git', 'autopilot', 'residue');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${runId}.json`), `${JSON.stringify({
    run_id: runId, branch: 'b-fx', worktree, state: 'open', run_pgid: 2147483647, run_sid: 2147483646,
  })}\n`);
}

// The auto reap run against the fixture repo: sandbox HOME (the audit log lands under it, never
// in live state), recent-activity guard off, no branch deletion, no ticket reclaim.
// `hookFile` (optional) is passed to the sweep child with --require: the hook runs BEFORE the
// sweep module loads and can wrap the fs functions the sweep's marker re-read uses, injecting a
// state no external fixture can produce deterministically (see the marker re-read tests below).
// `hookEnv` carries the hook's own knobs.
function runAutoReap(repo, root, hookFile, hookEnv) {
  const configFile = writeConfig(root, {});
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
    AUTOPILOT_CONFIG_FILE: configFile,
    AUTOPILOT_RESIDUE_DELETE_BRANCHES: '0',
    AUTOPILOT_RESIDUE_TICKET_RECLAIM: '0',
    AUTOPILOT_RESIDUE_AUTO_REAP: '1', // explicit opt-in: auto reap is off by default
    ...(hookEnv || {}),
  };
  if (!env.AUTOPILOT_FLEET_BIN) env.AUTOPILOT_FLEET_BIN = fakeFleet(root, '{"members":[],"hosts":[]}');
  if (!env.AUTOPILOT_RESIDUE_PROC_ROOT) env.AUTOPILOT_RESIDUE_PROC_ROOT = fakeProc(root);
  const args = [];
  if (hookFile) args.push('--require', hookFile);
  args.push(SWEEP, 'reap', '--repo', repo, '--auto', '--yes', '--integration-ref', 'develop');
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8', env, timeout: 120000,
  });
  assert.equal(result.status, 0, result.stderr);
  return { report: JSON.parse(result.stdout), home };
}

test('auto reap keeps a worktree registered via a symlink path when a process stands inside at the canonical path (sweep-cwd-realpath)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-sym-'));
  let sleeper = null;
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    // 1. Register under a path whose parent does not exist yet: git records the path AS GIVEN,
    //    symlink components and all.
    const regParent = path.join(root, 'reg');
    const listed = path.join(regParent, 'wt');
    git(repo, ['worktree', 'add', '-q', '-b', 'b-fx', listed, base]);
    // 2. Move the real directory aside and put a symlink at the registered parent: git still
    //    lists the SYMLINK path, the canonical directory now lives elsewhere.
    const canParent = path.join(root, 'can');
    const canonical = path.join(canParent, 'wt');
    fs.mkdirSync(canParent, { recursive: true });
    fs.renameSync(listed, canonical);
    fs.rmSync(regParent, { recursive: true, force: true }); // git created reg/ during the add
    fs.symlinkSync(canParent, regParent);
    // 3. The judged shape under the canonical directory (the rail wrote it before the move).
    writeMarker(canonical, 'b-fx', base, 'run-fx', Math.floor(Date.now() / 1000) - 100);
    fs.writeFileSync(path.join(canonical, '.autopilot-worktree.lock'), '');
    writeResidueRecord(repo, 'run-fx', listed);
    // 4. A process stands INSIDE the worktree: its kernel-resolved cwd is the canonical path.
    //    spawnSync blocks, so the sleeper is a detached async child whose cwd is the canonical
    //    directory; its pid is killed in the finally. (timeout: is required by the test lint even
    //    though spawn does not block — the option is inert for a non-blocking call.)
    sleeper = spawn('sleep', ['600'], { cwd: canonical, detached: true, stdio: 'ignore', timeout: 600000 });
    sleeper.unref();
    // Wait for the kernel-resolved cwd of the sleeper to settle on the canonical path.
    const deadline = Date.now() + 5000;
    let cwdRaw = '';
    while (Date.now() < deadline) {
      try { cwdRaw = fs.readlinkSync(`/proc/${sleeper.pid}/cwd`); } catch { cwdRaw = ''; }
      if (cwdRaw === canonical) break;
      spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},200)'], { timeout: 5000 });
    }
    assert.equal(cwdRaw, canonical, `sleeper cwd must be the canonical path, got ${cwdRaw}`);
    const { report, home } = runAutoReap(repo, root, null, { AUTOPILOT_RESIDUE_PROC_ROOT: '/proc' });
    const kept = report.kept.find((k) => k.kind === 'worktree' && k.path === listed);
    assert.ok(kept, `the symlink-listed worktree must be kept, report: ${JSON.stringify(report.kept)}`);
    assert.equal(/^process_/.test(kept.why), true, `kept with a process_* reason, got ${kept.why}`);
    assert.equal(fs.existsSync(canonical), true, 'the canonical directory must survive');
    assert.equal(fs.existsSync(listed), true, 'the symlink-listed path must survive');
    // The audit log names the keep.
    const logFile = path.join(home, '.autopilot', 'autopilot', 'worktree-removals.jsonl');
    const rows = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const skip = rows.find((r) => r.path === listed && r.outcome === 'skipped');
    assert.ok(skip, 'the audit log records the skipped removal');
  } finally {
    if (sleeper && sleeper.pid) { try { process.kill(sleeper.pid, 'SIGKILL'); } catch { /* already gone */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The marker re-read under test is a RACE-WINDOW leg: the scan keeps a worktree whose marker is
// invalid or absent (`marker_invalid` / `no_marker` gates run before the removal decision), so the
// failure can only be injected AT the re-read itself — the marker is valid at scan time and its
// state changes underneath. The injection is a --require hook file that wraps the fs functions
// the sweep's marker re-read calls (readFileSync / lstatSync) and fires on the Nth call for the
// marker file. Measured sequence for one judged worktree (stack-traced): #1 readMarker (age),
// #2 parseSchema2Marker (scan), #3 parseSchema2Marker (the FINAL re-read before removeMarkerWorktree).
// Modes:
//   throw    — the Nth readFileSync throws: parseSchema2Marker catches it and returns
//              {valid:false, why:'marker unreadable'} — the marker EXISTS but cannot be judged.
//   invalid  — the Nth readFileSync returns half-written marker content (no trailing newline):
//              parseSchema2Marker returns {valid:false} — same contract, different injection.
//   absent   — from the Nth lstatSync EVERY call throws ENOENT: parseSchema2Marker returns null
//              (file absent) and the reaper's confirming lstat also fails — the removal must
//              PROCEED. The counter is lstat-only and sticky from the Nth call: sharing one
//              counter with readFileSync (or firing on a single call) let the confirming lstat
//              see the real marker, so the test never proved absent-marker removal — verified by
//              mutant: the old single-shot hook on this fixture keeps the tree (the confirming
//              lstat succeeds, marker_reread_failed) and the test goes red.
//   error    — from the Nth lstatSync EVERY call throws the FX_ERR code (default EACCES): the
//              reaper's confirming lstat fails with a NON-absence error — the marker's state is
//              unknowable, so the tree must be KEPT with why=marker_reread_failed.
function markerHookFile(root, mode) {
  const file = path.join(root, `fx-hook-${mode}.js`);
  fs.writeFileSync(file, `
'use strict';
const fs = require('fs');
const target = process.env.FX_MARKER;
const nth = Number(process.env.FX_NTH || '3');
const errCode = process.env.FX_ERR || 'EACCES';
const mode = ${JSON.stringify(mode)};
const origRead = fs.readFileSync;
const origLstat = fs.lstatSync;
let n = 0;
let m = 0;
fs.readFileSync = function (p, opts) {
  if (String(p) === target && (mode === 'throw' || mode === 'invalid')) {
    n += 1;
    if (n === nth) {
      if (mode === 'throw') throw new Error('fx: injected read failure');
      if (mode === 'invalid') return 'created_at=1700000000\\nbranch=b-x\\n'; // half-written: no schema, no trailing newline
    }
  }
  return origRead.call(this, p, opts);
};
fs.lstatSync = function (p) {
  if (String(p) === target && (mode === 'absent' || mode === 'error')) {
    m += 1;
    if (m >= nth) { const e = new Error('fx: injected ' + mode + ' marker'); e.code = mode === 'absent' ? 'ENOENT' : errCode; throw e; }
  }
  return origLstat.call(this, p);
};
`);
  return file;
}

function runAutoReapMarkerHooked(repo, root, markerFile, mode, nth = 3, hookEnv = {}) {
  const hook = markerHookFile(root, mode);
  return runAutoReap(repo, root, hook, { FX_MARKER: markerFile, FX_NTH: String(nth), ...hookEnv });
}

function auditRowsOf(home) {
  const logFile = path.join(home, '.autopilot', 'autopilot', 'worktree-removals.jsonl');
  return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

test('auto reap keeps a worktree whose marker re-read fails at the last step (lease-reread-fail-open)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-reread-'));
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const wt = path.join(root, 'wt-reread');
    git(repo, ['worktree', 'add', '-q', '-b', 'b-reread', wt, base]);
    writeMarker(wt, 'b-reread', base, 'run-reread', Math.floor(Date.now() / 1000) - 100);
    fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
    writeResidueRecord(repo, 'run-reread', wt);
    const markerFile = path.join(wt, '.autopilot-worktree');
    // One contract, two injections: the marker EXISTS but cannot be judged at the final re-read —
    // a thrown read or half-written content — keeps the tree with reason marker_reread_failed and
    // closes the pending decision row. (Pre-fix code deleted the tree on either.)
    for (const mode of ['throw', 'invalid']) {
      const { report, home } = runAutoReapMarkerHooked(repo, root, markerFile, mode);
      const kept = report.kept.find((k) => k.kind === 'worktree' && k.path === wt);
      assert.ok(kept, `[${mode}] the worktree must be kept, report: ${JSON.stringify(report.kept)}`);
      assert.equal(kept.why, 'marker_reread_failed', `[${mode}] kept with marker_reread_failed, got ${kept.why}`);
      assert.equal(fs.existsSync(wt), true, `[${mode}] the directory must survive`);
      // The pending decision row is closed: a result/skipped row follows the decision row.
      const mine = auditRowsOf(home).filter((r) => r.path === wt);
      const decision = mine.find((r) => r.phase === 'decision' && r.outcome === 'pending' && r.decision === 'remove');
      const result = mine.find((r) => r.phase === 'result' && r.outcome === 'skipped' && r.reason === 'marker_reread_failed');
      assert.ok(decision, `[${mode}] the pending decision row was written before the keep decision`);
      assert.ok(result, `[${mode}] the pending decision row is closed with a skipped result, rows: ${JSON.stringify(mine)}`);
      assert.ok(mine.indexOf(result) > mine.indexOf(decision), `[${mode}] the result row follows the decision row`);
      assert.ok(Number.isInteger(result.runner.pid) && result.program.script.endsWith('repo-residue-sweep.js'), `[${mode}] skipped result carries runner.pid + program.script`);
      assert.ok(result.mainline && result.mainline_sha && result.basis && result.tip, `[${mode}] skipped result carries mainline/mainline_sha/basis/tip: ${JSON.stringify(result)}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auto reap removes a worktree whose marker is absent at the last re-read (lease-reread-fail-open)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-absent-'));
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const wt = path.join(root, 'wt-absent');
    git(repo, ['worktree', 'add', '-q', '-b', 'b-absent', wt, base]);
    writeMarker(wt, 'b-absent', base, 'run-absent', Math.floor(Date.now() / 1000) - 100);
    fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
    writeResidueRecord(repo, 'run-absent', wt);
    const markerFile = path.join(wt, '.autopilot-worktree');
    // The marker is valid at scan time and GONE at the final re-read (the marker may legitimately
    // have been removed between scan and re-read): the removal proceeds as before — the fail-closed
    // rule must not turn an absent marker into a keep. nth=2: the marker-file lstat sequence is
    // #1 scan parseSchema2Marker, #2 the FINAL re-read, #3 the reaper's confirming lstat — sticky
    // ENOENT from #2 makes BOTH the re-read and the confirmation see an absent marker.
    const { report, home } = runAutoReapMarkerHooked(repo, root, markerFile, 'absent', 2);
    const removed = report.removed.find((r) => r.kind === 'worktree' && r.path === wt);
    assert.ok(removed, `the worktree must be removed, report: ${JSON.stringify(report.removed)}/${JSON.stringify(report.kept)}`);
    assert.equal(fs.existsSync(wt), false, 'the directory is gone');
    const mine = auditRowsOf(home).filter((r) => r.path === wt);
    const decision = mine.find((r) => r.phase === 'decision' && r.outcome === 'pending' && r.decision === 'remove');
    const result = mine.find((r) => r.phase === 'result' && r.outcome === 'removed');
    assert.ok(decision && result, `the durable decision/result pair is written, rows: ${JSON.stringify(mine)}`);
    assert.ok(mine.indexOf(result) > mine.indexOf(decision), 'the result row follows the decision row');
    assert.ok(Number.isInteger(result.runner.pid) && result.program.script.endsWith('repo-residue-sweep.js'), 'removed result carries runner.pid + program.script');
    assert.ok(result.mainline && result.mainline_sha && result.basis && result.tip, `removed result carries mainline/mainline_sha/basis/tip: ${JSON.stringify(result)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auto reap keeps a worktree whose marker confirming lstat fails with a non-absence error (lstat-error-as-absent)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-lstat-err-'));
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const wt = path.join(root, 'wt-lstat-err');
    git(repo, ['worktree', 'add', '-q', '-b', 'b-lstat-err', wt, base]);
    writeMarker(wt, 'b-lstat-err', base, 'run-lstat-err', Math.floor(Date.now() / 1000) - 100);
    fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
    writeResidueRecord(repo, 'run-lstat-err', wt);
    const markerFile = path.join(wt, '.autopilot-worktree');
    // The marker is valid at scan time; at the final re-read its lstat fails with EACCES (FX_ERR,
    // default): parseSchema2Marker's internal lstat catches the error and returns null — read as
    // "absent" the reaper would delete a worktree whose lease it could not judge. The confirming
    // lstat hits the same sticky injection and must NOT read EACCES as absence: the tree is kept
    // with why=marker_reread_failed. nth=2: #1 scan lstat (clean), #2 the final re-read lstat and
    // every lstat after it throw. (Pre-fix code deleted the tree on any lstat error.)
    const { report, home } = runAutoReapMarkerHooked(repo, root, markerFile, 'error', 2);
    const kept = report.kept.find((k) => k.kind === 'worktree' && k.path === wt);
    assert.ok(kept, `the worktree must be kept, report: ${JSON.stringify(report.kept)}`);
    assert.equal(kept.why, 'marker_reread_failed', `kept with marker_reread_failed, got ${kept.why}`);
    assert.equal(fs.existsSync(wt), true, 'the directory must survive');
    // The pending decision row is closed: a result/skipped row follows the decision row.
    const mine = auditRowsOf(home).filter((r) => r.path === wt);
    const decision = mine.find((r) => r.phase === 'decision' && r.outcome === 'pending' && r.decision === 'remove');
    const result = mine.find((r) => r.phase === 'result' && r.outcome === 'skipped' && r.reason === 'marker_reread_failed');
    assert.ok(decision, 'the pending decision row was written before the keep decision');
    assert.ok(result, `the pending decision row is closed with a skipped result, rows: ${JSON.stringify(mine)}`);
    assert.ok(mine.indexOf(result) > mine.indexOf(decision), 'the result row follows the decision row');
    assert.ok(Number.isInteger(result.runner.pid) && result.program.script.endsWith('repo-residue-sweep.js'), 'skipped result carries runner.pid + program.script');
    assert.ok(result.mainline && result.mainline_sha && result.basis && result.tip, `skipped result carries mainline/mainline_sha/basis/tip: ${JSON.stringify(result)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeStatus(pidDir, uid, state = 'S (sleeping)', name = 'fake', gid = uid) {
  fs.mkdirSync(pidDir, { recursive: true });
  fs.writeFileSync(path.join(pidDir, 'status'), `Name:\t${name}\nState:\t${state}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t${gid}\t${gid}\t${gid}\t${gid}\n`);
}

function seatFleet(dir, members) {
  return fakeFleet(dir, JSON.stringify({ members, hosts: [] }));
}

function integratedWt(repo, root, name) {
  const wt = path.join(root, name);
  git(repo, ['worktree', 'add', '-q', '-b', `b-${name}`, wt, 'HEAD']);
  return wt;
}

test('auto reap keeps the worktree when this uid cannot read one pid cwd and another pid is readable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-eacces-'));
  try {
    const repo = makeAutoRepo(root);
    const wt = integratedWt(repo, root, 'eacces-wt');
    const proc = fakeProc(root);
    const hidden = path.join(proc, '7');
    writeStatus(hidden, process.getuid());
    fs.symlinkSync(wt, path.join(hidden, 'cwd'));
    fs.chmodSync(hidden, 0);
    const { report } = runAutoReap(repo, root, null, {
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
      AUTOPILOT_RESIDUE_PROC_ROOT: proc,
    });
    const kept = report.kept.find((k) => k.path === wt);
    assert.ok(kept, JSON.stringify(report.kept));
    assert.equal(kept.why, 'proc_unavailable');
    assert.equal(kept.proc_error && kept.proc_error.code, 'EACCES');
    assert.equal(fs.existsSync(wt), true);
    fs.chmodSync(hidden, 0o755);
  } finally { try { fs.chmodSync(path.join(root, 'proc', '7'), 0o755); } catch { /* gone */ } fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto reap writes exactly one durable result row when the removal itself fails (autoreapc1222 item 5)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-single-result-'));
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const wt = path.join(root, 'single-result-wt');
    git(repo, ['worktree', 'add', '-q', '-b', 'b-single-result', wt, base]);
    writeMarker(wt, 'b-single-result', base, 'run-single-result', Math.floor(Date.now() / 1000) - 100);
    fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
    writeResidueRecord(repo, 'run-single-result', wt);
    // Hold the lifetime lock from a child process during the removal attempt so flock -n
    // fails (75): the keep branch must close the pending decision with exactly ONE durable
    // result row, not the old duplicate compensation + result pair.
    const hook = path.join(root, 'hook-hold-lock.js');
    fs.writeFileSync(hook, `'use strict';
const cp = require('child_process');
const fs = require('fs');
const orig = cp.spawnSync;
const wrapped = function (cmd, args, opts) {
  if (cmd === 'flock' && Array.isArray(args) && args[0] === '-n' && args.includes('-E') && String(args[3] || '').endsWith('.autopilot-worktree.lock')) {
    const lock = args[3];
    const holder = cp.spawn('flock', ['-x', lock, 'sleep', '30'], { detached: true, stdio: 'ignore' });
    holder.unref();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); // let the holder take the lock first
    const probe = orig('flock', ['-n', '-E', '75', lock, 'true'], { encoding: 'utf8' });
    if (probe.status === 0) { // holder did not take it yet: wait longer and retry once
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
    setTimeout(() => { try { process.kill(holder.pid, 'SIGKILL'); } catch { /* gone */ } }, 8000);
    return orig.apply(this, arguments);
  }
  return orig.apply(this, arguments);
};
cp.spawnSync = wrapped;
`);
    const { report } = runAutoReap(repo, root, hook, {});
    const kept = report.kept.find((k) => k.path === wt);
    assert.ok(kept, JSON.stringify(report));
    assert.match(kept.why, /lock held \(live\) at removal time/);
    assert.equal(fs.existsSync(wt), true);
    const home = path.join(root, 'home');
    const rows = auditRowsOf(home);
    const dec = rows.filter((r) => r.path === wt && r.phase === 'decision');
    const res = rows.filter((r) => r.path === wt && r.phase === 'result');
    assert.equal(dec.length, 1, `exactly one decision row: ${JSON.stringify(rows)}`);
    assert.equal(res.length, 1, `exactly one result row for one failure: ${JSON.stringify(rows)}`);
    assert.equal(res[0].outcome, 'remove_failed', JSON.stringify(res[0]));
    assert.ok(Number.isInteger(res[0].runner.pid), `result row carries runner.pid: ${JSON.stringify(res[0].runner)}`);
    assert.ok(typeof res[0].program.script === 'string' && res[0].program.script.endsWith('repo-residue-sweep.js'), `result row carries program.script: ${JSON.stringify(res[0].program)}`);
    assert.ok(res[0].mainline, `result row carries mainline: ${JSON.stringify(res[0].mainline)}`);
    assert.ok(res[0].mainline_sha, `result row carries mainline_sha: ${JSON.stringify(res[0].mainline_sha)}`);
    assert.ok(res[0].basis, `result row carries basis: ${JSON.stringify(res[0].basis)}`);
    assert.ok(res[0].tip, `result row carries tip: ${JSON.stringify(res[0].tip)}`);
    assert.ok(res[0].reason, 'result row carries the failure reason');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto reap keeps a worktree whose HEAD moved after the scan (head_changed)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-head-changed-'));
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const wt = path.join(root, 'head-changed-wt');
    git(repo, ['worktree', 'add', '-q', '-b', 'b-head-changed', wt, base]);
    writeMarker(wt, 'b-head-changed', base, 'run-head-changed', Math.floor(Date.now() / 1000) - 100);
    fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
    writeResidueRecord(repo, 'run-head-changed', wt);
    const other = git(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit-tree', base + '^{tree}', '-p', base, '-m', 'other-tip']);
    // The hook fires only on the fresh verdict's rev-parse (the second HEAD read of this
    // worktree's path): before the fix, the new HEAD was accepted when it was on the mainline.
    const hook = path.join(root, 'hook-head-changed.js');
    fs.writeFileSync(hook, `'use strict';
const cp = require('child_process');
const orig = cp.spawnSync;
let n = 0;
cp.spawnSync = function (cmd, args, opts) {
  const r = orig.apply(this, arguments);
  if (cmd === 'git' && Array.isArray(args) && args.includes('rev-parse') && args[args.length - 1] === 'HEAD') {
    const ci = args.indexOf('-C');
    if (ci !== -1 && args[ci + 1] === process.env.FX_WT) {
      n += 1;
      if (n === 1) { r.stdout = process.env.FX_OTHER + '\\n'; r.status = 0; }
    }
  }
  return r;
};
`);
    const { report } = runAutoReap(repo, root, hook, { FX_WT: wt, FX_OTHER: other });
    const kept = report.kept.find((k) => k.path === wt);
    assert.ok(kept, JSON.stringify(report));
    assert.equal(kept.why, 'head_changed', JSON.stringify(report.kept));
    assert.equal(fs.existsSync(wt), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto reap still removes a clean integrated worktree when the only unreadable cwd is a same-uid systemd helper', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-systemd-'));
  try {
    const repo = makeAutoRepo(root);
    const wt = integratedWt(repo, root, 'systemd-wt');
    const proc = fakeProc(root);
    const helper = path.join(proc, '9');
    writeStatus(helper, process.getuid(), 'S (sleeping)', 'systemd', process.getgid());
    fs.symlinkSync('/tmp', path.join(helper, 'cwd'));
    const hook = path.join(root, 'hook-systemd.js');
    fs.writeFileSync(hook, `'use strict';
const fs = require('fs');
const orig = fs.readlinkSync;
fs.readlinkSync = function (p) {
  if (String(p).endsWith('/9/cwd')) { const e = new Error('eacces'); e.code = 'EACCES'; throw e; }
  return orig.apply(this, arguments);
};
`);
    const { report } = runAutoReap(repo, root, hook, {
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
      AUTOPILOT_RESIDUE_PROC_ROOT: proc,
    });
    assert.ok(report.removed.some((r) => r.path === wt), JSON.stringify(report.kept));
    assert.equal(fs.existsSync(wt), false);
    assert.ok(report.proc_unreadable_system >= 1, JSON.stringify(report.proc_unreadable_system));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto reap keeps a worktree when a same-uid agy process has an unreadable cwd', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-agy-'));
  try {
    const repo = makeAutoRepo(root);
    const wt = integratedWt(repo, root, 'agy-wt');
    const proc = fakeProc(root);
    const agy = path.join(proc, '11');
    const otherGid = process.getgid() === 65534 ? 1 : 65534;
    writeStatus(agy, process.getuid(), 'S (sleeping)', 'agy', otherGid);
    fs.symlinkSync('/tmp', path.join(agy, 'cwd'));
    const hook = path.join(root, 'hook-agy.js');
    fs.writeFileSync(hook, `'use strict';
const fs = require('fs');
const orig = fs.readlinkSync;
fs.readlinkSync = function (p) {
  if (String(p).endsWith('/11/cwd')) { const e = new Error('eacces'); e.code = 'EACCES'; throw e; }
  return orig.apply(this, arguments);
};
`);
    const { report } = runAutoReap(repo, root, hook, {
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
      AUTOPILOT_RESIDUE_PROC_ROOT: proc,
    });
    const kept = report.kept.find((k) => k.path === wt);
    assert.equal(kept && kept.why, 'proc_unavailable', JSON.stringify(report.kept));
    assert.equal(fs.existsSync(wt), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto reap still removes a clean integrated worktree when only another uid has an unreadable cwd', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-other-'));
  try {
    const repo = makeAutoRepo(root);
    const wt = integratedWt(repo, root, 'other-wt');
    const proc = fakeProc(root);
    const other = path.join(proc, '8');
    writeStatus(other, 65534);
    fs.symlinkSync('/tmp', path.join(other, 'cwd'));
    const hook = path.join(root, 'hook-other.js');
    fs.writeFileSync(hook, `'use strict';
const fs = require('fs');
const orig = fs.readlinkSync;
fs.readlinkSync = function (p) {
  if (String(p).endsWith('/8/cwd')) { const e = new Error('eacces'); e.code = 'EACCES'; throw e; }
  return orig.apply(this, arguments);
};
`);
    const { report } = runAutoReap(repo, root, hook, {
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
      AUTOPILOT_RESIDUE_PROC_ROOT: proc,
    });
    assert.ok(report.removed.some((r) => r.path === wt), JSON.stringify(report));
    assert.equal(fs.existsSync(wt), false);
    assert.ok(report.proc_unreadable_other_uid >= 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto reap keeps a worktree that is a seat cwd or contains one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-seat-'));
  try {
    const repo = makeAutoRepo(root);
    const eq = integratedWt(repo, root, 'seat-eq');
    const parent = integratedWt(repo, root, 'seat-parent');
    fs.mkdirSync(path.join(parent, 'nested'));
    const fleet = seatFleet(root, [
      { member: 'seat-eq', cwd: eq, host: 'h' },
      { member: 'seat-nested', cwd: path.join(parent, 'nested'), host: 'h' },
    ]);
    const { report } = runAutoReap(repo, root, null, {
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
      AUTOPILOT_FLEET_BIN: fleet,
    });
    for (const [p, member] of [[eq, 'seat-eq'], [parent, 'seat-nested']]) {
      const kept = report.kept.find((k) => k.path === p);
      assert.ok(kept, JSON.stringify(report.kept));
      assert.equal(kept.why, 'seat_cwd');
      assert.equal(kept.member, member);
      assert.equal(fs.existsSync(p), true);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto reap deletes no worktree when the seat table cannot be read', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-noseat-'));
  try {
    const repo = makeAutoRepo(root);
    const wt = integratedWt(repo, root, 'noseat');
    const fleet = fakeFleet(root, 'nope', 1);
    const { report } = runAutoReap(repo, root, null, {
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
      AUTOPILOT_FLEET_BIN: fleet,
    });
    assert.equal(report.removed.filter((r) => r.kind === 'worktree').length, 0);
    const kept = report.kept.find((k) => k.path === wt);
    assert.equal(kept && kept.why, 'seat_table_unavailable');
    assert.equal(fs.existsSync(wt), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto reap keeps a git-locked worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-lock-'));
  try {
    const repo = makeAutoRepo(root);
    const wt = integratedWt(repo, root, 'locked-wt');
    git(repo, ['worktree', 'lock', wt]);
    const { report } = runAutoReap(repo, root, null, { AUTOPILOT_RESIDUE_RECENT_HOURS: '24' });
    const kept = report.kept.find((k) => k.path === wt);
    assert.equal(kept && kept.why, 'git_locked', JSON.stringify(report.kept));
    assert.equal(fs.existsSync(wt), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto reap keeps a worktree when a process appears after the scan and before removal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-late-'));
  try {
    const repo = makeAutoRepo(root);
    const wt = integratedWt(repo, root, 'late-wt');
    const proc = fakeProc(root);
    const late = path.join(proc, '99');
    writeStatus(late, process.getuid());
    fs.symlinkSync(wt, path.join(late, 'cwd'));
    const hook = path.join(root, 'hook-late.js');
    fs.writeFileSync(hook, `'use strict';
const fs = require('fs');
const orig = fs.readdirSync;
let n = 0;
fs.readdirSync = function (p, opts) {
  const names = orig.call(this, p, opts);
  if (String(p) === process.env.AUTOPILOT_RESIDUE_PROC_ROOT) {
    n += 1;
    if (n <= 2) return names.filter((name) => name !== '99');
  }
  return names;
};
`);
    const { report } = runAutoReap(repo, root, hook, {
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
      AUTOPILOT_RESIDUE_PROC_ROOT: proc,
    });
    const kept = report.kept.find((k) => k.path === wt);
    assert.ok(kept, JSON.stringify(report));
    assert.equal(fs.existsSync(wt), true);
    assert.ok(kept.why === 'process_cwd_inside' || kept.why === 'process_in_use', kept.why);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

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
    const swept = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--orphan-root', orphanRoot], { encoding: 'utf8' });
    assert.equal(swept.status, 0, swept.stderr);
    const report = JSON.parse(swept.stdout);
    assert.equal(fs.existsSync(idle), true);
    assert.deepEqual(report.actions.orphan_worktree_dirs_removed, []);
    const kept = report.actions.orphan_worktree_dirs_kept.find((item) => item.path === idle);
    assert.equal(kept && kept.why, 'orphan_listed_gitdir_missing_idle_3d');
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
    const swept = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--yes', '--orphan-root', orphanRoot], { encoding: 'utf8' });
    assert.equal(swept.status, 0, swept.stderr);
    const report = JSON.parse(swept.stdout);
    assert.deepEqual(report.actions.orphan_worktree_dirs_removed, []);
    assert.equal(report.actions.orphan_worktree_dirs_kept.some((item) => item.path === idle), false);
    assert.equal(fs.existsSync(idle), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const name of ['llm-playground-2', 'sandbox-probe-fix', 'llm-playground-3', 'sm120']) {
  test(`mis-deleted ${name} is kept as a seat cwd by reap --auto and close-session --yes`, () => {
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
        AUTOPILOT_RESIDUE_AUTO_REAP: '1', // explicit opt-in: auto reap is off by default
      };
      fs.mkdirSync(env.HOME, { recursive: true });
      const auto = spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--auto', '--yes', '--integration-ref', 'develop'], { encoding: 'utf8', env });
      assert.equal(auto.status, 0, auto.stderr);
      const autoReport = JSON.parse(auto.stdout);
      const kept = autoReport.kept.find((k) => k.path === wt);
      assert.equal(kept && kept.why, 'seat_cwd', JSON.stringify(autoReport.kept));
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


// ------------------------------------------------------------------ reap --auto incremental + deadline + progress (Fleet-Task 01MAD8ATMHYSSD190CVFN15M78)
function autoEnvFor(root, extra = {}) {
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
    AUTOPILOT_RESIDUE_TICKET_RECLAIM: '0',
    AUTOPILOT_RESIDUE_AUTO_REAP: '1', // explicit opt-in: auto reap is off by default
    AUTOPILOT_FLEET_BIN: fleet,
    AUTOPILOT_RESIDUE_PROC_ROOT: proc,
    ...extra,
  };
  return env;
}

function runAutoSpawn(repo, root, args = [], extra = {}) {
  const env = autoEnvFor(root, extra);
  return spawnSync(process.execPath, [SWEEP, 'reap', '--repo', repo, '--auto', '--yes', '--integration-ref', 'develop', ...args], {
    encoding: 'utf8', env, timeout: 120000,
  });
}

function markedWorktree(repo, root, name, base, opts = {}) {
  const wt = path.join(root, name);
  const branch = opts.branch || `b-${name}`;
  git(repo, ['worktree', 'add', '-q', '-b', branch, wt, opts.ref || base]);
  const runId = opts.runId || `run-${name}`;
  const expiresAt = opts.expiresAt !== undefined ? opts.expiresAt : Math.floor(Date.now() / 1000) + 100000;
  writeMarker(wt, branch, base, runId, expiresAt);
  fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
  writeResidueRecord(repo, runId, wt);
  return wt;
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

test('reap --auto --deadline-ms: short deadline is rc 0 with deferred and already deletes candidates judged before it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-deadline-'));
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const wts = ['c1', 'c2', 'c3', 'c4'].map((n) => markedWorktree(repo, root, `wt-${n}`, base));
    const bin = gitWrapper(root, `
is_status=0
for a in "$@"; do [ "$a" = status ] && is_status=1; done
if [ "$is_status" = 1 ]; then sleep 1; fi
exec "$REAL_GIT" "$@"
`);
    const run = runAutoSpawn(repo, root, ['--deadline-ms', '2500'], { PATH: `${bin}:${process.env.PATH}` });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.processed, 1, `one item processed before the deadline: ${JSON.stringify({ processed: report.processed, deferred: report.deferred })}`);
    assert.equal(report.deferred, 3, JSON.stringify({ processed: report.processed, deferred: report.deferred }));
    assert.equal(fs.existsSync(wts[0]), false, 'the candidate judged and deleted before the deadline is gone');
    for (const w of wts.slice(1)) assert.equal(fs.existsSync(w), true, `deferred worktree ${w} stays`);
    const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const resultFile = path.join(common, 'autopilot-residue-auto.json');
    assert.equal(JSON.parse(fs.readFileSync(resultFile, 'utf8')).deferred, 3, 'result file records the deferred count too');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reap --auto progress: second round processes the previous round deferred (unchecked) worktrees first', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-progress-'));
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const names = ['p-a', 'p-b', 'p-c'];
    const wts = names.map((n) => {
      const wt = markedWorktree(repo, root, `wt-${n}`, base);
      fs.writeFileSync(path.join(wt, 'dirty.txt'), 'dirty\n');
      return wt;
    });
    const log = path.join(root, 'status.log');
    const gate = path.join(root, 'slow-gate');
    fs.writeFileSync(gate, '1');
    const slowWt = wts[0];
    const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
    const bin = gitWrapper(root, `
is_status=0
path=""
prev=""
for a in "$@"; do
  [ "$prev" = "-C" ] && path="$a"
  [ "$a" = status ] && is_status=1
  prev="$a"
done
if [ "$is_status" = 1 ]; then
  printf '%s\\n' "$path" >> ${q(log)}
  if [ "$path" = ${q(slowWt)} ] && [ -f ${q(gate)} ]; then sleep 1.5; fi
fi
exec "$REAL_GIT" "$@"
`);
    const extra = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '24' };
    const first = runAutoSpawn(repo, root, ['--deadline-ms', '1200'], extra);
    assert.equal(first.status, 0, first.stderr);
    const r1 = JSON.parse(first.stdout);
    assert.equal(r1.processed, 1, `first round processes one slow worktree: ${JSON.stringify({ processed: r1.processed, deferred: r1.deferred })}`);
    assert.equal(r1.deferred, 2, JSON.stringify({ processed: r1.processed, deferred: r1.deferred }));
    const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const resultFile = path.join(common, 'autopilot-residue-auto.json');
    const r1File = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.ok(Array.isArray(r1File.worktree_checks), 'progress record lives in the existing auto result file');
    assert.equal(r1File.worktree_checks.length, 1, JSON.stringify(r1File.worktree_checks));
    assert.equal(r1File.worktree_checks[0].path, wts[0]);
    assert.equal(r1File.worktree_checks[0].head, git(wts[0], ['rev-parse', 'HEAD']));
    assert.ok(typeof r1File.worktree_checks[0].checked_at === 'string');
    fs.rmSync(gate, { force: true });
    fs.writeFileSync(log, '');
    const second = runAutoSpawn(repo, root, ['--deadline-ms', '60000'], extra);
    assert.equal(second.status, 0, second.stderr);
    const r2 = JSON.parse(second.stdout);
    assert.equal(r2.deferred, 0, JSON.stringify({ processed: r2.processed, deferred: r2.deferred }));
    const order = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(order.slice(0, 3), [wts[1], wts[2], wts[0]], `deferred (unchecked) worktrees go first, then the checked one: ${JSON.stringify(order)}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reap --auto safety: dirty, unmerged, in-use, git-locked and seat-cwd worktrees are kept under short and long deadlines', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-safety-deadline-'));
  let sleeper = null;
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const dirty = integratedWt(repo, root, 'safe-dirty');
    fs.writeFileSync(path.join(dirty, 'dirt.txt'), 'dirt\n');
    const unmerged = integratedWt(repo, root, 'safe-unmerged');
    git(unmerged, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'ahead']);
    const busy = integratedWt(repo, root, 'safe-busy');
    const locked = integratedWt(repo, root, 'safe-locked');
    git(repo, ['worktree', 'lock', locked]);
    const seat = integratedWt(repo, root, 'safe-seat');
    const proc = fakeProc(root);
    const pidDir = path.join(proc, '77');
    fs.mkdirSync(pidDir, { recursive: true });
    const uid = process.getuid();
    fs.writeFileSync(path.join(pidDir, 'status'), `Name:\tsleep\nState:\tS (sleeping)\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    fs.symlinkSync(busy, path.join(pidDir, 'cwd'));
    const fleet = seatFleet(root, [{ member: 'seat-safe', cwd: seat, host: 'h' }]);
    const extra = {
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
      AUTOPILOT_RESIDUE_PROC_ROOT: proc,
      AUTOPILOT_FLEET_BIN: fleet,
    };
    const shortRun = runAutoSpawn(repo, root, ['--deadline-ms', '1'], extra);
    assert.equal(shortRun.status, 0, shortRun.stderr);
    assert.ok(JSON.parse(shortRun.stdout).deferred > 0, 'short deadline defers items');
    for (const w of [dirty, unmerged, busy, locked, seat]) assert.equal(fs.existsSync(w), true, `short deadline keeps ${w}`);
    const longRun = runAutoSpawn(repo, root, ['--deadline-ms', '60000'], extra);
    assert.equal(longRun.status, 0, longRun.stderr);
    const report = JSON.parse(longRun.stdout);
    assert.equal(report.removed.filter((r) => r.kind === 'worktree').length, 0, JSON.stringify(report.removed));
    for (const w of [dirty, unmerged, busy, locked, seat]) assert.equal(fs.existsSync(w), true, `long deadline keeps ${w}`);
    const keptByPath = new Map(report.kept.filter((k) => k.kind === 'worktree').map((k) => [k.path, k]));
    assert.ok(keptByPath.has(dirty));
    assert.ok(keptByPath.has(unmerged));
    assert.equal(keptByPath.get(locked).why, 'git_locked');
    assert.equal(keptByPath.get(seat).why, 'seat_cwd');
    assert.ok(keptByPath.get(busy).why && keptByPath.get(busy).why.startsWith('process'));
  } finally {
    if (sleeper && sleeper.pid) { try { process.kill(sleeper.pid, 'SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reap --auto progress: a corrupt result/progress file does not affect the result', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-corrupt-progress-'));
  try {
    const repo = makeAutoRepo(root);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const candidate = markedWorktree(repo, root, 'wt-corrupt-cand', base);
    const dirty = integratedWt(repo, root, 'corrupt-dirty');
    fs.writeFileSync(path.join(dirty, 'dirt.txt'), 'dirt\n');
    const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const resultFile = path.join(common, 'autopilot-residue-auto.json');
    fs.writeFileSync(resultFile, '{ not json');
    const first = runAutoSpawn(repo, root, ['--deadline-ms', '60000'], { AUTOPILOT_RESIDUE_RECENT_HOURS: '24' });
    assert.equal(first.status, 0, first.stderr);
    const r1 = JSON.parse(first.stdout);
    assert.ok(r1.removed.some((r) => r.kind === 'worktree' && r.path === candidate), JSON.stringify(r1.removed));
    assert.equal(fs.existsSync(candidate), false);
    assert.equal(fs.existsSync(dirty), true);
    const parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(parsed.schema, 'autopilot.residue-auto/1');
    assert.ok(Array.isArray(parsed.worktree_checks));
    // A valid JSON file with a malformed progress entry is also ignored as an ordering hint.
    fs.writeFileSync(resultFile, JSON.stringify({ schema: 'autopilot.residue-auto/1', worktree_checks: [{ path: 42, head: null }, { path: dirty, head: 7 }] }));
    const candidate2 = markedWorktree(repo, root, 'wt-corrupt-cand2', base);
    const second = runAutoSpawn(repo, root, ['--deadline-ms', '60000'], { AUTOPILOT_RESIDUE_RECENT_HOURS: '24' });
    assert.equal(second.status, 0, second.stderr);
    const r2 = JSON.parse(second.stdout);
    assert.ok(r2.removed.some((r) => r.kind === 'worktree' && r.path === candidate2), JSON.stringify(r2.removed));
    assert.equal(fs.existsSync(candidate2), false);
    assert.equal(fs.existsSync(dirty), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reap --auto runs git status only for candidates, not for every worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-status-count-'));
  try {
    const repo = makeAutoRepo(root);
    const candA = integratedWt(repo, root, 'cnt-cand-a');
    fs.writeFileSync(path.join(candA, 'dirt.txt'), 'a\n');
    const candB = integratedWt(repo, root, 'cnt-cand-b');
    fs.writeFileSync(path.join(candB, 'dirt.txt'), 'b\n');
    const unintegrated = integratedWt(repo, root, 'cnt-unintegrated');
    git(unintegrated, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'ahead']);
    const locked = integratedWt(repo, root, 'cnt-locked');
    git(repo, ['worktree', 'lock', locked]);
    const seat = integratedWt(repo, root, 'cnt-seat');
    const missing = integratedWt(repo, root, 'cnt-missing');
    fs.rmSync(missing, { recursive: true, force: true });
    const log = path.join(root, 'status.log');
    const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
    const bin = gitWrapper(root, `
is_status=0
path=""
prev=""
for a in "$@"; do
  [ "$prev" = "-C" ] && path="$a"
  [ "$a" = status ] && is_status=1
  prev="$a"
done
if [ "$is_status" = 1 ]; then printf '%s\\n' "$path" >> ${q(log)}; fi
exec "$REAL_GIT" "$@"
`);
    const fleet = seatFleet(root, [{ member: 'seat-cnt', cwd: seat, host: 'h' }]);
    const run = runAutoSpawn(repo, root, ['--deadline-ms', '60000'], {
      PATH: `${bin}:${process.env.PATH}`,
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
      AUTOPILOT_FLEET_BIN: fleet,
    });
    assert.equal(run.status, 0, run.stderr);
    const statusPaths = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(statusPaths.slice().sort(), [candA, candB].sort(), `status ran only for the two dirty candidate worktrees: ${JSON.stringify(statusPaths)}`);
    const total = git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length;
    assert.ok(total > 2, `fixture has more worktrees than candidates (${total})`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ autoreapc1222 cleanliness + provenance (bare remote)
// Temp repo + bare remote fixtures: every keep case below has a delete counterpart proving the
// assertion is not vacuous.
function makeBareAutoFixture(root, opts = {}) {
  fs.mkdirSync(root, { recursive: true });
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(remote);
  const remoteBranch = opts.remoteBranch || 'develop';
  git(remote, ['init', '--bare', '-q', '-b', remoteBranch]);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'develop']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['config', 'autopilot.identityRemote', 'origin']);
  git(repo, ['config', 'autopilot.identityRemoteUrl', remote]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  if (opts.push !== false) git(repo, ['push', '-q', 'origin', `HEAD:refs/heads/${remoteBranch}`]);
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.autopilot-worktree\n.autopilot-worktree.lock\n');
  return { repo, remote, base, root };
}
function addExcludeRule(repo, line) {
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), `${line}\n`);
}
function markedExpiredCandidate(fixture, name, opts = {}) {
  const wt = path.join(fixture.root, `${name}-wt`);
  const branch = `b-${name}`;
  git(fixture.repo, ['worktree', 'add', '-q', '-b', branch, wt, opts.ref || fixture.base]);
  writeMarker(wt, branch, opts.base || fixture.base, `run-${name}`, Math.floor(Date.now() / 1000) - 100);
  fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
  writeResidueRecord(fixture.repo, `run-${name}`, wt);
  return { wt, branch };
}
function unmarkedAutoCandidate(fixture, name, opts = {}) {
  const wt = path.join(fixture.root, `${name}-wt`);
  const branch = `b-${name}`;
  git(fixture.repo, ['worktree', 'add', '-q', '-b', branch, wt, opts.ref || fixture.base]);
  fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
  return { wt, branch };
}
function preLockHook(root, fileName, matchExpr, actionCode) {
  const file = path.join(root, fileName);
  fs.writeFileSync(file, `'use strict';
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const orig = cp.spawnSync;
cp.spawnSync = function (cmd, args) {
  if (cmd === 'flock' && Array.isArray(args) && args[0] === '-n' && args[1] === '-E' && args[2] === '75' && typeof args[3] === 'string' && args[3].endsWith('.autopilot-worktree.lock')) {
    const wt = path.dirname(args[3]);
    if (${matchExpr}) {
      ${actionCode}
    }
  }
  return orig.apply(this, arguments);
};
`);
  return file;
}

test('autoreapc1222: ignore *.env with build/secret.env and an untracked build/ keeps; whole ignored build/ deletes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-clean-env-'));
  try {
    const keepFixture = makeBareAutoFixture(path.join(root, 'keep'));
    addExcludeRule(keepFixture.repo, '*.env');
    const keepCand = markedExpiredCandidate(keepFixture, 'env-file');
    fs.mkdirSync(path.join(keepCand.wt, 'build'));
    fs.writeFileSync(path.join(keepCand.wt, 'build', 'secret.env'), 'SECRET=1\n');
    const keepRun = runAutoReap(keepFixture.repo, keepFixture.root, null, {});
    const kept = keepRun.report.kept.find((k) => k.kind === 'worktree' && k.path === keepCand.wt);
    assert.ok(kept, `ignored file under build/ must keep the tree: ${JSON.stringify(keepRun.report.kept)}`);
    assert.equal(kept.why, 'unmerged_content', JSON.stringify(kept));
    assert.equal(fs.existsSync(keepCand.wt), true);

    const delFixture = makeBareAutoFixture(path.join(root, 'del'));
    addExcludeRule(delFixture.repo, 'build/');
    const delCand = markedExpiredCandidate(delFixture, 'build-dir');
    fs.mkdirSync(path.join(delCand.wt, 'build'));
    fs.writeFileSync(path.join(delCand.wt, 'build', 'secret.env'), 'SECRET=1\n');
    const delRun = runAutoReap(delFixture.repo, delFixture.root, null, {});
    assert.ok(delRun.report.removed.some((r) => r.kind === 'worktree' && r.path === delCand.wt), `whole ignored build/ may be removed: ${JSON.stringify(delRun.report.kept)}`);
    assert.equal(fs.existsSync(delCand.wt), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('autoreapc1222: untracked node_modules keeps; a whole ignored node_modules/ deletes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-clean-nm-'));
  try {
    const keepFixture = makeBareAutoFixture(path.join(root, 'keep'));
    const keepCand = markedExpiredCandidate(keepFixture, 'nm-untracked');
    fs.mkdirSync(path.join(keepCand.wt, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(keepCand.wt, 'node_modules', 'pkg', 'index.js'), 'x\n');
    const keepRun = runAutoReap(keepFixture.repo, keepFixture.root, null, {});
    const kept = keepRun.report.kept.find((k) => k.kind === 'worktree' && k.path === keepCand.wt);
    assert.ok(kept, `untracked node_modules must keep: ${JSON.stringify(keepRun.report.kept)}`);
    assert.equal(fs.existsSync(keepCand.wt), true);

    const delFixture = makeBareAutoFixture(path.join(root, 'del'));
    addExcludeRule(delFixture.repo, 'node_modules/');
    const delCand = markedExpiredCandidate(delFixture, 'nm-ignored');
    fs.mkdirSync(path.join(delCand.wt, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(delCand.wt, 'node_modules', 'pkg', 'index.js'), 'x\n');
    const delRun = runAutoReap(delFixture.repo, delFixture.root, null, {});
    assert.ok(delRun.report.removed.some((r) => r.kind === 'worktree' && r.path === delCand.wt), `whole ignored node_modules/ may be removed: ${JSON.stringify(delRun.report.kept)}`);
    assert.equal(fs.existsSync(delCand.wt), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('autoreapc1222: ignored .env appearing before the marker lock keeps, while the clean sibling is removed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-lock-env-marker-'));
  try {
    const fixture = makeBareAutoFixture(path.join(root, 'case'));
    addExcludeRule(fixture.repo, '*.env');
    const late = markedExpiredCandidate(fixture, 'mk-lock-env');
    const ok = markedExpiredCandidate(fixture, 'mk-lock-ok');
    const hook = preLockHook(fixture.root, 'hook-ignored-env.js',
      'wt === process.env.FX_LATE_WT',
      "fs.writeFileSync(path.join(wt, '.env'), 'LATE=1\\n');");
    const run = runAutoReap(fixture.repo, fixture.root, hook, { FX_LATE_WT: late.wt });
    const kept = run.report.kept.find((k) => k.kind === 'worktree' && k.path === late.wt);
    assert.ok(kept, `in-lock ignored .env must keep the marked tree: ${JSON.stringify(run.report.kept)}`);
    assert.equal(kept.why, 'became dirty before removal', JSON.stringify(kept));
    assert.equal(fs.existsSync(late.wt), true);
    assert.ok(run.report.removed.some((r) => r.kind === 'worktree' && r.path === ok.wt), `clean sibling must still be removed: ${JSON.stringify(run.report.kept)}`);
    assert.equal(fs.existsSync(ok.wt), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('autoreapc1222: ignored .env appearing before the unmarked lock keeps, while the clean sibling is removed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-lock-env-nomarker-'));
  try {
    const fixture = makeBareAutoFixture(path.join(root, 'case'));
    addExcludeRule(fixture.repo, '*.env');
    const late = unmarkedAutoCandidate(fixture, 'nm-lock-env');
    const moved = unmarkedAutoCandidate(fixture, 'nm-lock-move');
    const ok = unmarkedAutoCandidate(fixture, 'nm-lock-ok');
    const hook = preLockHook(fixture.root, 'hook-ignored-env.js',
      '(wt === process.env.FX_LATE_WT) || (wt === process.env.FX_MOVE_WT)',
      "if (wt === process.env.FX_LATE_WT) fs.writeFileSync(path.join(wt, '.env'), 'LATE=1\\n');\n      if (wt === process.env.FX_MOVE_WT) orig('git', ['-C', wt, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'moved'], { encoding: 'utf8' });");
    const run = runAutoReap(fixture.repo, fixture.root, hook, {
      FX_LATE_WT: late.wt,
      FX_MOVE_WT: moved.wt,
      AUTOPILOT_RESIDUE_RECENT_HOURS: '24',
    });
    const kept = run.report.kept.find((k) => k.kind === 'worktree' && k.path === late.wt);
    assert.ok(kept, `in-lock ignored .env must keep the unmarked tree: ${JSON.stringify(run.report.kept)}`);
    assert.equal(kept.why, 'became dirty', JSON.stringify(kept));
    assert.equal(fs.existsSync(late.wt), true);
    const keptMove = run.report.kept.find((k) => k.kind === 'worktree' && k.path === moved.wt);
    assert.ok(keptMove, `in-lock HEAD move must keep the unmarked tree: ${JSON.stringify(run.report.kept)}`);
    assert.equal(keptMove.why, 'head_changed', JSON.stringify(keptMove));
    assert.equal(fs.existsSync(moved.wt), true);
    assert.ok(run.report.removed.some((r) => r.kind === 'worktree' && r.path === ok.wt), `clean unmarked sibling must still be removed: ${JSON.stringify(run.report.kept)}`);
    assert.equal(fs.existsSync(ok.wt), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('autoreapc1222: in-lock late untracked file and late HEAD move both keep while the clean sibling is removed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-lock-late-state-'));
  try {
    const fixture = makeBareAutoFixture(path.join(root, 'case'));
    const lateFile = markedExpiredCandidate(fixture, 'mk-late-file');
    const moved = markedExpiredCandidate(fixture, 'mk-head-moved');
    const ok = markedExpiredCandidate(fixture, 'mk-late-ok');
    const hook = preLockHook(fixture.root, 'hook-late-state.js',
      '(wt === process.env.FX_LATE_WT) || (wt === process.env.FX_MOVE_WT)',
      "if (wt === process.env.FX_LATE_WT) fs.writeFileSync(path.join(wt, 'late.txt'), 'late\\n');\n      if (wt === process.env.FX_MOVE_WT) orig('git', ['-C', wt, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'moved'], { encoding: 'utf8' });");
    const run = runAutoReap(fixture.repo, fixture.root, hook, {
      FX_LATE_WT: lateFile.wt,
      FX_MOVE_WT: moved.wt,
    });
    const keptFile = run.report.kept.find((k) => k.kind === 'worktree' && k.path === lateFile.wt);
    assert.ok(keptFile, `late untracked file must keep: ${JSON.stringify(run.report.kept)}`);
    assert.equal(keptFile.why, 'became dirty before removal', JSON.stringify(keptFile));
    assert.equal(fs.existsSync(lateFile.wt), true);
    const keptMove = run.report.kept.find((k) => k.kind === 'worktree' && k.path === moved.wt);
    assert.ok(keptMove, `late HEAD move must keep: ${JSON.stringify(run.report.kept)}`);
    assert.equal(keptMove.why, 'head_changed', JSON.stringify(keptMove));
    assert.equal(fs.existsSync(moved.wt), true);
    assert.ok(run.report.removed.some((r) => r.kind === 'worktree' && r.path === ok.wt), `clean sibling must still be removed: ${JSON.stringify(run.report.kept)}`);
    assert.equal(fs.existsSync(ok.wt), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('autoreapc1222: origin with no develop/main/master or a failing fetch keeps, while the healthy remote deletes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-origin-state-'));
  try {
    const missingDir = (fixture, name) => {
      const wt = path.join(fixture.root, `${name}-wt`);
      git(fixture.repo, ['worktree', 'add', '-q', '-b', `b-${name}`, wt, fixture.base]);
      fs.rmSync(wt, { recursive: true, force: true });
      return wt;
    };
    const noMain = makeBareAutoFixture(path.join(root, 'no-mainline'), { remoteBranch: 'trunk' });
    const noMainWt = missingDir(noMain, 'no-mainline');
    const noMainRun = runAutoReap(noMain.repo, noMain.root, null, {});
    const keptNoMain = noMainRun.report.kept.find((k) => k.kind === 'worktree' && k.path === noMainWt);
    assert.ok(keptNoMain, `no remote mainline must keep: ${JSON.stringify(noMainRun.report.kept)}`);
    assert.equal(keptNoMain.why, 'no_remote_mainline', JSON.stringify(keptNoMain));
    assert.equal(noMainRun.report.removed.some((r) => r.kind === 'worktree' && r.path === noMainWt), false);

    const fetchFail = makeBareAutoFixture(path.join(root, 'fetch-fail'));
    const fetchFailWt = missingDir(fetchFail, 'fetch-fail');
    fs.rmSync(fetchFail.remote, { recursive: true, force: true });
    const fetchFailRun = runAutoReap(fetchFail.repo, fetchFail.root, null, {});
    const keptFetchFail = fetchFailRun.report.kept.find((k) => k.kind === 'worktree' && k.path === fetchFailWt);
    assert.ok(keptFetchFail, `failing fetch must keep: ${JSON.stringify(fetchFailRun.report.kept)}`);
    assert.equal(keptFetchFail.why, 'fetch_failed', JSON.stringify(keptFetchFail));
    assert.equal(fetchFailRun.report.removed.some((r) => r.kind === 'worktree' && r.path === fetchFailWt), false);

    const control = makeBareAutoFixture(path.join(root, 'healthy'));
    const controlWt = missingDir(control, 'healthy');
    const controlRun = runAutoReap(control.repo, control.root, null, {});
    assert.ok(controlRun.report.removed.some((r) => r.kind === 'worktree' && r.path === controlWt), `healthy remote control must delete: ${JSON.stringify(controlRun.report.kept)}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('autoreapc1222: merge-base exit 128 keeps a missing-dir registration as origin_unverifiable, while real merge-base drops it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mergebench-128-'));
  try {
    const setup = (dir) => {
      const fixture = makeBareAutoFixture(dir);
      fs.writeFileSync(path.join(fixture.repo, 'b.txt'), 'b\n');
      git(fixture.repo, ['add', 'b.txt']);
      git(fixture.repo, ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'second']);
      git(fixture.repo, ['push', '-q', 'origin', 'develop']);
      const wt = path.join(fixture.root, 'mb-wt');
      git(fixture.repo, ['worktree', 'add', '-q', '-b', 'b-mb', wt, fixture.base]);
      fs.rmSync(wt, { recursive: true, force: true });
      return { fixture, wt };
    };
    const bad = setup(path.join(root, 'bad'));
    const bin = gitWrapper(bad.fixture.root, `
is_mb=0
for a in "$@"; do
  [ "$a" = "merge-base" ] && is_mb=1
done
if [ "$is_mb" = 1 ]; then
  echo "injected merge-base failure" >&2
  exit 128
fi
exec "$REAL_GIT" "$@"
`);
    const badRun = runAutoReap(bad.fixture.repo, bad.fixture.root, null, { PATH: `${bin}:${process.env.PATH}` });
    const kept = badRun.report.kept.find((k) => k.kind === 'worktree' && k.path === bad.wt);
    assert.ok(kept, `merge-base 128 must keep the registration: ${JSON.stringify(badRun.report.kept)}`);
    assert.equal(kept.why, 'origin_unverifiable', JSON.stringify(kept));
    const stillListed = git(bad.fixture.repo, ['worktree', 'list', '--porcelain']).split('\n').some((l) => l.startsWith('worktree ') && path.resolve(l.slice(9)) === path.resolve(bad.wt));
    assert.equal(stillListed, true, 'the kept registration remains listed');

    const good = setup(path.join(root, 'good'));
    const goodRun = runAutoReap(good.fixture.repo, good.fixture.root, null, {});
    assert.ok(goodRun.report.removed.some((r) => r.kind === 'worktree' && r.path === good.wt && r.reason === 'missing_dir'), `real merge-base control must remove the registration: ${JSON.stringify(goodRun.report.kept)}`);
    const goodListed = git(good.fixture.repo, ['worktree', 'list', '--porcelain']).split('\n').some((l) => l.startsWith('worktree ') && path.resolve(l.slice(9)) === path.resolve(good.wt));
    assert.equal(goodListed, false, 'the control registration was dropped');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
