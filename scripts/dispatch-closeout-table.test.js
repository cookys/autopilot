'use strict';
// Tests for scripts/dispatch-closeout-table.js (Fleet-Task 01M9J9DD2JRV2SR6NNF9FNSJ6N).
// Everything runs inside fs.mkdtempSync dirs: the fixture git repo, the worktrees, the runs dirs and
// the child env (HOME / XDG_RUNTIME_DIR / TMPDIR all point into the temp dir). The real HOME,
// /run/user and pre-existing /tmp entries are never read or written.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'dispatch-closeout-table.js');

function makeHome(tmp) {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  return home;
}

// Env for git children built by the fixture, and for the script under test: a fake HOME and no
// system/global git config, so nothing outside the temp dir is touched.
function sandboxEnv(tmp) {
  const home = makeHome(tmp);
  return {
    ...process.env,
    HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    XDG_RUNTIME_DIR: path.join(tmp, 'xdg-runtime'), // deliberately NOT created: defaults must never fire
    TMPDIR: tmp,
  };
}

function runScript(args, tmp) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: sandboxEnv(tmp) });
  assert.equal(r.status, 0, `script failed (rc=${r.status})\nstderr:\n${r.stderr}`);
  return r.stdout;
}

// Fixture repo: develop with a merged branch (feat/merged) and an unmerged one (feat/unmerged),
// each checked out in its own worktree whose path basename starts with "hetero-" (dispatch class).
function buildFixtureRepo(tmp) {
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  const env = sandboxEnv(tmp);
  const g = (args, cwd) => {
    const r = spawnSync('git', args, { cwd: cwd || repoDir, encoding: 'utf8', env });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed (rc=${r.status})\n${r.stderr}`);
    return r.stdout;
  };
  g(['init', '-q', '-b', 'develop', '.']);
  g(['config', 'user.email', 'fixture']);
  g(['config', 'user.name', 'fixture']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a\n');
  g(['add', 'a.txt']);
  g(['commit', '-qm', 'c1']);
  g(['checkout', '-qb', 'feat/merged']);
  fs.writeFileSync(path.join(repoDir, 'b.txt'), 'b\n');
  g(['add', 'b.txt']);
  g(['commit', '-qm', 'c2']);
  g(['checkout', '-q', 'develop']);
  g(['merge', '-q', '--no-ff', '-m', 'merge feat/merged', 'feat/merged']);
  g(['checkout', '-qb', 'feat/unmerged']);
  fs.writeFileSync(path.join(repoDir, 'c.txt'), 'c\n');
  g(['add', 'c.txt']);
  g(['commit', '-qm', 'c3']);
  g(['checkout', '-q', 'develop']);
  const wtMerged = path.join(tmp, 'hetero-merged-wt');
  const wtUnmerged = path.join(tmp, 'hetero-unmerged-wt');
  g(['worktree', 'add', '-q', wtMerged, 'feat/merged']);
  g(['worktree', 'add', '-q', wtUnmerged, 'feat/unmerged']);
  return { repoDir, wtMerged, wtUnmerged };
}

function writeManifest(runsDir, name, obj) {
  fs.writeFileSync(path.join(runsDir, name), `${JSON.stringify(obj)}\n`);
}

test('closeout table: runs groups, entry, on-disk+merged counts, disk classes, json output', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dct-table-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoDir, wtMerged, wtUnmerged } = buildFixtureRepo(tmp);
  const runsDir = path.join(tmp, 'runs');
  fs.mkdirSync(runsDir);
  const identity = `git-common-dir:${path.join(repoDir, '.git')}`;
  const now = Math.floor(Date.now() / 1000);

  // 1. committed run, worktree = the main checkout (on disk, develop merged)
  writeManifest(runsDir, 'run-a.manifest.json', {
    run_id: 'run-a',
    repo_identity: identity,
    role: 'implementer',
    runner: 'claude',
    final_status: 'committed',
    worktree: repoDir,
    branch: 'develop',
    parent_run_id: null,
    scope_unit: null,
    session_id: 'sess-a',
    started_epoch: now,
  });
  // 2. verify_failed run whose worktree is still on disk but NOT merged (negative control)
  writeManifest(runsDir, 'run-b.manifest.json', {
    run_id: 'run-b',
    repo_identity: identity,
    role: 'implementer',
    runner: 'claude',
    final_status: 'verify_failed',
    worktree: wtUnmerged,
    branch: 'feat/unmerged',
    parent_run_id: null,
    // dispatch-hetero writes its systemd scope name here on every run: still a direct run
    scope_unit: 'hetero-feat-unmerged-4242.scope',
    session_id: 'sess-b',
    started_epoch: now,
  });
  // 3. child run: parent_run_id set -> foreman/batch-child; final_status absent -> no_end; merged
  writeManifest(runsDir, 'run-c.manifest.json', {
    run_id: 'run-c',
    repo_identity: identity,
    role: 'implementer',
    runner: 'claude',
    final_status: null,
    worktree: wtMerged,
    branch: 'feat/merged',
    parent_run_id: 'run-a',
    scope_unit: null,
    session_id: 'sess-c',
    started_epoch: now,
  });

  // ---- markdown ----
  const md = runScript(['--runs-dir', runsDir], tmp);
  assert.ok(
    md.endsWith(`# manifests_read=3 skipped=0 runs_dirs=${runsDir}\n`),
    `footer line missing; output was:\n${md}`,
  );
  assert.match(md, /\| repo \| role \| runner \| entry \| runs \| final_status 分佈 \| 有記 worktree \| 還在磁碟上 \| 還在且分支已合併 \| sessions \|/);
  assert.match(md, /\| direct \|/);
  assert.match(md, /\| foreman\/batch-child \|/);
  assert.match(md, /committed=1, verify_failed=1/);
  assert.match(md, /no_end=1/);

  // ---- json ----
  const j = JSON.parse(runScript(['--runs-dir', runsDir, '--json'], tmp));
  assert.equal(j.manifests_read, 3);
  assert.equal(j.skipped, 0);
  assert.deepEqual(j.runs_dirs, [runsDir]);
  const totalRuns = j.runs.reduce((s, g) => s + g.runs, 0);
  assert.equal(totalRuns, 3, 'all three manifests count');
  const direct = j.runs.find((g) => g.entry === 'direct');
  const child = j.runs.find((g) => g.entry === 'foreman/batch-child');
  assert.ok(direct && child, 'one direct group and one foreman/batch-child group');
  assert.equal(direct.runs, 2);
  assert.deepEqual(direct.final_status, { committed: 1, verify_failed: 1 });
  assert.equal(direct.worktree_recorded, 2);
  assert.equal(direct.on_disk, 2);
  assert.equal(direct.on_disk_merged, 1, 'only the merged worktree counts');
  assert.equal(direct.sessions, 2);
  assert.equal(child.runs, 1);
  assert.deepEqual(child.final_status, { no_end: 1 });
  assert.equal(child.on_disk, 1);
  assert.equal(child.on_disk_merged, 1);
  assert.equal(child.sessions, 1);
  // sorted by runs desc: the 2-run group comes first
  assert.equal(j.runs[0].entry, 'direct');

  // ---- disk table ----
  assert.equal(j.disk.length, 1);
  assert.equal(j.disk[0].common_dir, path.join(repoDir, '.git'));
  assert.equal(j.disk[0].repo, 'repo');
  assert.equal(j.disk[0].error, null);
  assert.deepEqual(j.disk[0].classes.main, { total: 1, merged: 1 });
  assert.deepEqual(j.disk[0].classes.dispatch, { total: 2, merged: 1 });
  assert.deepEqual(j.disk[0].classes['subagent-rail'], { total: 0, merged: 0 });
  assert.deepEqual(j.disk[0].classes.other, { total: 0, merged: 0 });
});

test('closeout table: --since-hours window filters, bad epochs are skipped and counted, --runs-dir de-duplicates', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dct-window-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const runsDir = path.join(tmp, 'runs');
  fs.mkdirSync(runsDir);
  const now = Math.floor(Date.now() / 1000);

  // stale but parseable: outside a 24 h window, inside a 72 h one
  writeManifest(runsDir, 'run-old.manifest.json', {
    run_id: 'run-old',
    role: 'implementer',
    runner: 'grok',
    final_status: 'committed',
    worktree: null,
    branch: null,
    parent_run_id: null,
    scope_unit: null,
    session_id: null,
    started_epoch: now - 48 * 3600,
  });
  // no started_epoch at all -> skipped
  writeManifest(runsDir, 'run-noepoch.manifest.json', {
    run_id: 'run-noepoch',
    role: 'implementer',
    runner: 'grok',
    final_status: 'committed',
    worktree: null,
    branch: null,
    session_id: null,
  });
  // unparseable started_epoch -> skipped
  writeManifest(runsDir, 'run-badepoch.manifest.json', {
    run_id: 'run-badepoch',
    role: 'implementer',
    runner: 'grok',
    final_status: 'committed',
    worktree: null,
    branch: null,
    session_id: null,
    started_epoch: 'not-a-number',
  });

  const j24 = JSON.parse(runScript(['--runs-dir', runsDir, '--since-hours', '24', '--json'], tmp));
  assert.equal(j24.manifests_read, 3);
  assert.equal(j24.skipped, 2);
  assert.deepEqual(j24.runs, [], 'stale run is outside the 24 h window');

  const j72 = JSON.parse(runScript(['--runs-dir', runsDir, '--since-hours', '72', '--json'], tmp));
  assert.equal(j72.skipped, 2);
  assert.equal(j72.runs.length, 1);
  assert.equal(j72.runs[0].runs, 1);
  assert.equal(j72.runs[0].repo, '(none)', 'repo_identity missing -> (none)');
  assert.equal(j72.runs[0].on_disk, 0);

  // the same dir passed twice is scanned once
  const jdup = JSON.parse(runScript(['--runs-dir', runsDir, '--runs-dir', runsDir, '--json'], tmp));
  assert.deepEqual(jdup.runs_dirs, [runsDir]);
  assert.equal(jdup.manifests_read, 3);
});