'use strict';

require('./lib/test-git-env');

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SWEEP = path.join(__dirname, 'repo-residue-sweep.js');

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

function makeRepo(root) {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'side']);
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

function runReap(repo, args, configFile) {
  const env = { ...process.env, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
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
    // The crossing must happen INSIDE the scan (the clock starts in the scan process): the THIRD
    // `git status` (the last of classifyWorktrees' three rows) sleeps, so the deadline (100 ms) is
    // over when the row loop ends — no between-row check ever sees it — and the branch-phase guard
    // is what must fire: no second `worktree list`, no `for-each-ref ... refs/heads`, empty
    // branches, one stderr line. Without the guard the old code ran both calls unconditionally.
    const { repo, bin, log } = makeWrapperRepo(root, { match: ' status --porcelain', nth: 3, sleepAfterS: '0.3' });
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '100'], { encoding: 'utf8', env, timeout: 30000 });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true, 'the deadline crossed during classification: partial');
    assert.equal(report.branches.length, 0, 'the branch phase never ran');
    const argv = argvOf(callsOf(log));
    assert.equal(argv.filter(hasWorktreeList).length, 2, `worktree list ran twice (primary resolution + classification), not the branch phase's third: ${JSON.stringify(argv.map((a) => a.join(' ')))}`);
    assert.equal(argv.filter(hasHeadsFe).length, 0, 'classifyBranches never ran its opening for-each-ref refs/heads');
    assert.equal(argv.filter(hasArchiveFe).length >= 1, true, 'the archive-ref reminder (not the branch phase) still runs after the deadline');
    assert.match(run.stderr, /scan deadline 100 ms reached after/);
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
    // scan, no deadline check around it) sleeps past the deadline. Only the post-loop
    // deadline.hit can print then — and it must print exactly one line and mark the report partial.
    const { repo, bin, log } = makeWrapperRepo(root, { match: ' refs/archive/', nth: 1, sleepAfterS: '0.3' });
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_CONFIG_FILE: configFile };
    const run = spawnSync(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json', '--deadline-ms', '100'], { encoding: 'utf8', env, timeout: 30000 });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.partial, true, 'the late crossing marks the report partial');
    assert.equal(run.stderr.match(/scan deadline/g) ? run.stderr.match(/scan deadline/g).length : 0, 1, `exactly one deadline line: ${run.stderr}`);
    assert.match(run.stderr, /scan deadline 100 ms reached after/);
    assert.ok(callsOf(log).includes('refs/archive/'), 'the archive reminder ran (the crossing landed in its sleep)');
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
